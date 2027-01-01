import crypto from 'node:crypto';
import { createTrustedMissionRunContext } from './mission-run-launcher.js';
import {
  createDispatchControl, DEFAULT_LAUNCH_TIMEOUT_SECONDS
} from './dispatch-control.js';

const RUNNABLE_TASK_STATES = new Set(['ready', 'in_progress']);
const TERMINAL_RUN_STATES = new Set(['completed', 'failed', 'cancelled']);

function schedulerError(message, code = 'SCHEDULER_CONFIGURATION_INVALID') {
  return Object.assign(new Error(message), {
    status: 500,
    code
  });
}

function positiveInteger(value, field, max = 86400) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw schedulerError(`${field} 必须是 1..${max} 的安全整数`);
  }
  return value;
}

function stableCommandKey(action, fields) {
  const ordered = [
    action,
    fields.projectId ?? null,
    fields.missionId ?? null,
    fields.planId ?? null,
    fields.taskId ?? null,
    fields.runId ?? null,
    fields.attempt ?? null,
    fields.generation ?? null,
    fields.version ?? null,
    fields.planHash ?? null
  ];
  return `scheduler-${crypto.createHash('sha256')
    .update(JSON.stringify(ordered), 'utf8').digest('hex')}`;
}

function issue(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'SCHEDULER_ERROR',
    status: Number.isSafeInteger(error?.status) ? error.status : 500,
    message: typeof error?.message === 'string' ? error.message : String(error),
    details: error?.details && typeof error.details === 'object'
      ? structuredClone(error.details) : {}
  };
}

export function createMissionScheduler({
  repository,
  lifecycle,
  launcher,
  clock = () => new Date(),
  actor = `system:scheduler:${process.pid}:${crypto.randomUUID()}`,
  leaseTtlSeconds = 30,
  preflightTimeoutSeconds = DEFAULT_LAUNCH_TIMEOUT_SECONDS
}) {
  if (!repository || !lifecycle || !launcher) {
    throw schedulerError('Scheduler 需要 repository、lifecycle 与 launcher');
  }
  if (typeof actor !== 'string' || !actor.trim() || actor.length > 256) {
    throw schedulerError('Scheduler actor 无效');
  }
  positiveInteger(leaseTtlSeconds, 'leaseTtlSeconds');
  positiveInteger(preflightTimeoutSeconds, 'preflightTimeoutSeconds');
  const inflight = new Map();
  const ownedLeases = new Map();
  const failedLaunches = new Map();
  let dispatchAllowed = true;
  let dispatchEpoch = { active: true, id: 0 };
  let activeScans = 0;

  function currentIso() {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw schedulerError('Scheduler 时钟无效', 'CLOCK_FAILURE');
    }
    return date.toISOString();
  }

  function contexts(projectId, missionId) {
    const manager = createTrustedMissionRunContext({
      actor,
      projectId,
      missionId,
      role: 'manager',
      actions: [
        'create-run', 'bind-workspace', 'enqueue-run', 'verify-run',
        'recovery-scan'
      ]
    });
    const worker = createTrustedMissionRunContext({
      actor,
      projectId,
      missionId,
      role: 'worker',
      actions: ['claim-run', 'launch', 'status']
    });
    return { manager, worker };
  }

  function launchContext(projectId, missionId, control) {
    return createTrustedMissionRunContext({
      actor,
      projectId,
      missionId,
      role: 'worker',
      actions: ['launch', 'status'],
      control
    });
  }

  function keyFor(action, mission, plan, task, run = null, extra = {}) {
    const version = Object.hasOwn(extra, 'version')
      ? extra.version
      : action === 'launch' ? null : run?.version ?? null;
    return stableCommandKey(action, {
      projectId: mission.projectId,
      missionId: mission.missionId,
      planId: plan?.id ?? null,
      planHash: plan?.planHash ?? null,
      taskId: task?.id ?? null,
      runId: run?.id ?? run?.runId ?? null,
      attempt: extra.attempt ?? run?.attempt ?? null,
      generation: extra.generation ?? run?.leaseGeneration ?? null,
      version
    });
  }

  function reloadRun(projectId, missionId, runId) {
    return repository.getAgentRun({ projectId, missionId, id: runId });
  }

  function record(activity, action, details) {
    activity.push({ action, ...details });
  }

  function trackWaiting(result, action, details) {
    record(result.waiting, action, details);
  }

  function stopAtPause(result, mission, task, action, epoch = dispatchEpoch) {
    if (dispatchAllowed && epoch.active && epoch === dispatchEpoch) return false;
    result.paused = true;
    record(result.skipped, action, {
      projectId: mission.projectId,
      missionId: mission.missionId,
      taskId: task.id,
      reason: 'supervisor_stopped'
    });
    return true;
  }

  function startLaunch({ mission, plan, task, run, result, epoch }) {
    if (!epoch.active || epoch !== dispatchEpoch) {
      result.paused = true;
      record(result.skipped, 'launch_discarded_after_stop', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        generation: run.leaseGeneration
      });
      return;
    }
    const launchKey = keyFor('launch', mission, plan, task, run);
    const leaseKey = `${run.id}\0${run.leaseGeneration}`;
    if (inflight.has(launchKey)) {
      record(result.tracked, 'launch_inflight', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        generation: run.leaseGeneration
      });
      return;
    }
    if (failedLaunches.has(launchKey)) {
      record(result.tracked, 'launch_failed_awaiting_lease_recovery', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        generation: run.leaseGeneration,
        failure: failedLaunches.get(launchKey)
      });
      return;
    }
    const control = createDispatchControl({
      deadlineAt: Date.parse(currentIso()) + preflightTimeoutSeconds * 1000,
      label: `scheduler-launch:${run.id}:${run.leaseGeneration}`
    });
    const launchTrusted = launchContext(
      mission.projectId, mission.missionId, control
    );
    const launchPromise = Promise.resolve()
      .then(() => launcher.launch(launchTrusted, {
        runId: run.id,
        expectedGeneration: run.leaseGeneration,
        idempotencyKey: launchKey
      }))
      .then(value => ({ ok: true, value }))
      .catch(async error => {
        let settlementError = error;
        for (let retry = 0; retry < 2
          && settlementError?.code
            === 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
          && typeof settlementError.retrySettlement === 'function';
        retry += 1) {
          try {
            // The automatic caller still holds the Adapter's observed result.
            // Spend the remaining bounded settlement attempts before
            // converting the failure to the serializable scheduler record.
            const receipt = await settlementError.retrySettlement();
            return {
              ok: true,
              value: {
                ...receipt,
                retryAt: receipt.retryAt
                  ?? receipt.rateLimit?.blockedUntil
                  ?? null
              }
            };
          } catch (retryError) {
            settlementError = retryError;
          }
        }
        return { ok: false, error: issue(settlementError) };
      })
      .finally(() => {
        if (inflight.get(launchKey)?.promise === trackedPromise) {
          inflight.delete(launchKey);
        }
        ownedLeases.delete(leaseKey);
      });
    const entry = {
      launchKey,
      leaseKey,
      runId: run.id,
      generation: run.leaseGeneration,
      promise: null,
      startedAt: currentIso()
    };
    const trackedPromise = launchPromise;
    entry.promise = trackedPromise;
    inflight.set(launchKey, entry);
    trackedPromise.then(async settled => {
      if (settled.ok) {
        const value = settled.value;
        if (value?.rateLimited === true) {
          record(result.rateLimited, 'launch_rate_limited', {
            projectId: mission.projectId,
            missionId: mission.missionId,
            taskId: task.id,
            runId: run.id,
            generation: run.leaseGeneration,
            retryAt: value.retryAt ?? null,
            decisionId: value.decisionId ?? null
          });
        } else {
          record(result.completedLaunches, 'launch_settled', {
            projectId: mission.projectId,
            missionId: mission.missionId,
            taskId: task.id,
            runId: run.id,
            generation: run.leaseGeneration,
            runState: value?.runState ?? null,
            dispatchStatus: value?.dispatchStatus ?? null,
            failureCode: value?.failureCode ?? null
          });
        }
      } else {
        if (settled.error.code === 'SCHEDULER_DISPATCH_STOPPED') {
          try {
            const currentRun = reloadRun(
              mission.projectId, mission.missionId, run.id
            );
            const currentDispatch = repository.getRunDispatch({
              projectId: mission.projectId,
              missionId: mission.missionId,
              runId: run.id
            });
            if (currentDispatch?.status === 'claimed'
                && currentRun.leaseOwner === actor
                && currentRun.leaseGeneration === run.leaseGeneration) {
              repository.releaseRunLease({
                projectId: mission.projectId,
                missionId: mission.missionId,
                runId: run.id,
                actor,
                expectedGeneration: run.leaseGeneration,
                idempotencyKey: keyFor(
                  'release-stopped', mission, plan, task, currentRun, {
                    generation: run.leaseGeneration
                  }
                )
              });
            }
          } catch {
            // Lease expiry recovery remains authoritative when release races.
          }
          record(result.skipped, 'launch_revoked_after_stop', {
            projectId: mission.projectId,
            missionId: mission.missionId,
            taskId: task.id,
            runId: run.id,
            generation: run.leaseGeneration
          });
          return;
        }
        try {
          const currentRun = reloadRun(
            mission.projectId, mission.missionId, run.id
          );
          const currentDispatch = repository.getRunDispatch({
            projectId: mission.projectId,
            missionId: mission.missionId,
            runId: run.id
          });
          if (settled.error.code === 'ADAPTER_PREFLIGHT_TIMEOUT'
              && currentRun.state === 'dispatching'
              && currentDispatch?.status === 'claimed'
              && currentRun.leaseOwner === actor
              && currentRun.leaseGeneration === run.leaseGeneration) {
            repository.recordPreflightFailure({
              projectId: mission.projectId,
              missionId: mission.missionId,
              runId: run.id,
              actor,
              expectedGeneration: run.leaseGeneration,
              idempotencyKey: keyFor(
                'preflight-failed', mission, plan, task, currentRun, {
                  generation: run.leaseGeneration
                }
              ),
              failureCode: settled.error.code,
              failureSummary: settled.error.message
            });
          }
        } catch {
          // The Launcher or lease recovery may already have settled this claim.
        }
        if (failedLaunches.size >= 256) {
          failedLaunches.delete(failedLaunches.keys().next().value);
        }
        failedLaunches.set(launchKey, settled.error);
        record(result.errors, 'launch_rejected', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          runId: run.id,
          generation: run.leaseGeneration,
          error: settled.error
        });
      }
    }).catch(() => {});
    ownedLeases.set(leaseKey, {
      leaseKey,
      launchKey,
      projectId: mission.projectId,
      missionId: mission.missionId,
      runId: run.id,
      generation: run.leaseGeneration,
      control
    });
    record(result.started, 'launch_started', {
      projectId: mission.projectId,
      missionId: mission.missionId,
      taskId: task.id,
      runId: run.id,
      generation: run.leaseGeneration
    });
  }

  async function processTask(mission, plan, task, missionContexts, result, epoch) {
    if (stopAtPause(result, mission, task, 'dispatch_paused_before_task', epoch)) return;
    if (!RUNNABLE_TASK_STATES.has(task.state)) {
      if (task.state !== 'done') {
        record(result.skipped, 'task_not_runnable', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          taskState: task.state
        });
      }
      return;
    }
    const logicalRunKey = `workstream:${task.id}`;
    const attempts = repository.listRunAttempts({
      projectId: mission.projectId,
      missionId: mission.missionId,
      logicalRunKey,
      afterAttempt: 0,
      limit: 200
    });
    let run = attempts.at(-1) || null;
    if (!run) {
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_create', epoch)) return;
      const attempt = 1;
      const createKey = keyFor('create', mission, plan, task, null, { attempt });
      const created = lifecycle.createExecutionRun(missionContexts.manager, {
        missionId: mission.missionId,
        taskId: task.id,
        idempotencyKey: createKey
      });
      run = reloadRun(mission.projectId, mission.missionId, created.runId);
      record(result.created, 'run_created', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        attempt: run.attempt
      });
    }
    if (TERMINAL_RUN_STATES.has(run.state)) {
      trackWaiting(result, 'terminal_attempt_requires_explicit_action', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        runState: run.state,
        failureCode: run.failureCode ?? null
      });
      return;
    }

    if (run.state === 'pending') {
      if (!run.worktreePath) {
        if (stopAtPause(result, mission, task, 'dispatch_paused_before_prepare', epoch)) return;
        const prepareKey = keyFor('prepare', mission, plan, task, run);
        await lifecycle.prepareExecutionWorkspace(missionContexts.manager, {
          missionId: mission.missionId,
          runId: run.id,
          expectedVersion: run.version,
          idempotencyKey: prepareKey
        });
        run = reloadRun(mission.projectId, mission.missionId, run.id);
        record(result.prepared, 'workspace_prepared', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          runId: run.id,
          version: run.version
        });
        if (stopAtPause(result, mission, task, 'dispatch_paused_after_prepare', epoch)) return;
      }
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_enqueue', epoch)) return;
      const enqueueKey = keyFor('enqueue', mission, plan, task, run);
      await lifecycle.enqueueExecutionRun(missionContexts.manager, {
        missionId: mission.missionId,
        runId: run.id,
        expectedVersion: run.version,
        idempotencyKey: enqueueKey
      });
      run = reloadRun(mission.projectId, mission.missionId, run.id);
      record(result.queued, 'run_queued', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        version: run.version
      });
      if (stopAtPause(result, mission, task, 'dispatch_paused_after_enqueue', epoch)) return;
    }

    let dispatch = repository.getRunDispatch({
      projectId: mission.projectId,
      missionId: mission.missionId,
      runId: run.id
    });
    if (run.state === 'dispatching' && dispatch?.status === 'queued') {
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_claim', epoch)) return;
      const assessment = repository.assessRunDispatchEligibility({
        projectId: mission.projectId,
        missionId: mission.missionId,
        runId: run.id
      });
      if (!assessment.eligible) {
        trackWaiting(result, 'claim_not_eligible', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          runId: run.id,
          code: assessment.code,
          message: assessment.message,
          details: assessment.details
        });
        return;
      }
      const claimKey = keyFor('claim', mission, plan, task, run);
      let claimed;
      try {
        claimed = await lifecycle.claimExecutionRun(missionContexts.worker, {
          missionId: mission.missionId,
          runId: run.id,
          ttlSeconds: leaseTtlSeconds,
          idempotencyKey: claimKey
        });
      } catch (error) {
        if (['BUDGET_EXHAUSTED','BUDGET_CONTINUATION_REQUIRED',
          'BUDGET_CONTINUATION_STALE'].includes(error?.code)) {
          trackWaiting(result, 'budget_blocked', {
            projectId:mission.projectId, missionId:mission.missionId,
            taskId:task.id, runId:run.id, code:error.code,
            message:error.message, details:error.details || {}
          });
          return;
        }
        throw error;
      }
      run = reloadRun(mission.projectId, mission.missionId, run.id);
      dispatch = repository.getRunDispatch({
        projectId: mission.projectId,
        missionId: mission.missionId,
        runId: run.id
      });
      record(result.claimed, 'run_claimed', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        generation: claimed.generation
      });
      if (!dispatchAllowed || !epoch.active || epoch !== dispatchEpoch) {
        const releaseKey = keyFor('release-paused', mission, plan, task, run, {
          generation: claimed.generation
        });
        try {
          repository.releaseRunLease({
            projectId: mission.projectId,
            missionId: mission.missionId,
            runId: run.id,
            actor,
            expectedGeneration: claimed.generation,
            idempotencyKey: releaseKey
          });
          record(result.skipped, 'claimed_released_after_stop', {
            projectId: mission.projectId,
            missionId: mission.missionId,
            taskId: task.id,
            runId: run.id,
            generation: claimed.generation
          });
        } catch (error) {
          record(result.errors, 'claimed_release_after_stop_failed', {
            projectId: mission.projectId,
            missionId: mission.missionId,
            taskId: task.id,
            runId: run.id,
            generation: claimed.generation,
            error: issue(error)
          });
        }
        result.paused = true;
        return;
      }
    }

    if (run.state === 'dispatching' && dispatch?.status === 'claimed') {
      const expiresAt = run.leaseExpiresAt ?? run.lease_expires_at ?? null;
      if (run.leaseOwner !== actor) {
        record(result.tracked, 'claimed_by_other_instance', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          runId: run.id,
          generation: run.leaseGeneration,
          leaseOwner: run.leaseOwner
        });
        return;
      }
      if (!expiresAt || expiresAt <= currentIso()) {
        trackWaiting(result, 'owned_claim_expired', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          runId: run.id,
          generation: run.leaseGeneration,
          expiresAt
        });
        return;
      }
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_launch', epoch)) return;
      startLaunch({ mission, plan, task, run, result, epoch });
      return;
    }

    if (['starting', 'running', 'waiting_input'].includes(run.state)) {
      record(result.tracked, 'run_active', {
        projectId: mission.projectId,
        missionId: mission.missionId,
        taskId: task.id,
        runId: run.id,
        runState: run.state,
        dispatchStatus: dispatch?.status ?? null,
        generation: run.leaseGeneration
      });
      return;
    }

    if (run.state === 'blocked' && dispatch?.status === 'exited') {
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_verify', epoch)) return;
      const verificationId = `scheduler-verify-${run.id}-a${run.attempt}-g${run.leaseGeneration}`;
      const verifyKey = keyFor('verify', mission, plan, task, run, {
        generation: run.leaseGeneration,
        attempt: run.attempt
      });
      try {
        const verified = await lifecycle.verifyRun(missionContexts.manager, {
          missionId: mission.missionId,
          runId: run.id,
          expectedGeneration: run.leaseGeneration,
          expectedAttempt: run.attempt,
          verificationId,
          idempotencyKey: verifyKey
        });
        record(result.verified, 'run_verified', {
          projectId: mission.projectId,
          missionId: mission.missionId,
          taskId: task.id,
          runId: run.id,
          generation: run.leaseGeneration,
          outcome: verified.outcome ?? null
        });
      } catch (error) {
        if (['RUN_VERIFIER_UNAVAILABLE', 'RUN_VERIFICATION_UNAVAILABLE',
          'RUN_VERIFICATION_IN_PROGRESS', 'RUN_VERIFICATION_UNCERTAIN',
          'RUN_VERIFICATION_REJECTED_REQUIRES_RERUN',
          'BUDGET_EXHAUSTED', 'BUDGET_CONTINUATION_REQUIRED',
          'VERIFIER_BUDGET_ENFORCEMENT_UNPROVEN',
          'VERIFIER_BUDGET_UPPER_BOUND_REQUIRED'].includes(error?.code)) {
          trackWaiting(result, 'verification_unavailable', {
            projectId: mission.projectId,
            missionId: mission.missionId,
            taskId: task.id,
            runId: run.id,
            generation: run.leaseGeneration,
            code: error.code,
            message: error.message
          });
          return;
        }
        throw error;
      }
      return;
    }

    trackWaiting(result, 'run_requires_recovery_or_manual_action', {
      projectId: mission.projectId,
      missionId: mission.missionId,
      taskId: task.id,
      runId: run.id,
      runState: run.state,
      dispatchStatus: dispatch?.status ?? null,
      failureCode: run.failureCode ?? null
    });
  }

  async function scanOnce() {
    const startedAt = currentIso();
    const epoch = dispatchEpoch;
    activeScans += 1;
    const result = {
      startedAt,
      completedAt: null,
      recoveryMutations: [],
      budgetMaintenance: null,
      budgetStops: null,
      scannedMissions: 0,
      scannedTasks: 0,
      created: [],
      prepared: [],
      queued: [],
      claimed: [],
      started: [],
      tracked: [],
      waiting: [],
      verified: [],
      rateLimited: [],
      completedLaunches: [],
      skipped: [],
      errors: [],
      paused: false
    };
    try {
      if (!dispatchAllowed || !epoch.active || epoch !== dispatchEpoch) {
        result.paused = true;
        return result;
      }
      result.recoveryMutations = repository.recoverDispatchesOnStartup();
      if (repository.budget) {
        result.budgetMaintenance = repository.budget.runBudgetMaintenance();
        result.budgetStops = typeof launcher.enforceBudgetStops === 'function'
          ? launcher.enforceBudgetStops() : null;
        if (result.budgetMaintenance.dueCalls > 0) {
          trackWaiting(result, 'budget_time_exhausted', {
            dueCalls:result.budgetMaintenance.dueCalls,
            stops:result.budgetStops?.sent || []
          });
        }
      }
      const missions = repository.listRunningMissionsForDispatch();
      result.scannedMissions = missions.length;
      for (const mission of missions) {
        if (!dispatchAllowed || !epoch.active || epoch !== dispatchEpoch) break;
        const plan = repository.getApprovedMissionPlan(
          mission.projectId, mission.missionId
        );
        if (!plan) {
          result.errors.push({
            action: 'mission_plan_missing',
            projectId: mission.projectId,
            missionId: mission.missionId,
            error: {
              code: 'RUN_PLAN_NOT_APPROVED',
              status: 409,
              message: 'running Mission 缺少当前批准 Plan',
              details: {}
            }
          });
          continue;
        }
        const missionContexts = contexts(mission.projectId, mission.missionId);
        const tasks = repository.listMissionTasks(
          mission.projectId, mission.missionId, plan.id
        ).sort((left, right) =>
          left.projectNumber - right.projectNumber || left.id.localeCompare(right.id)
        );
        for (const task of tasks) {
          result.scannedTasks += 1;
          if (stopAtPause(
            result, mission, task, 'dispatch_paused_before_scan_task', epoch
          )) break;
          try {
            await processTask(
              mission, plan, task, missionContexts, result, epoch
            );
          } catch (error) {
            result.errors.push({
              action: 'task_schedule_failed',
              projectId: mission.projectId,
              missionId: mission.missionId,
              taskId: task.id,
              error: issue(error)
            });
          }
        }
      }
      return result;
    } finally {
      activeScans = Math.max(0, activeScans - 1);
      result.completedAt = currentIso();
    }
  }

  function maintainLeases() {
    const renewed = [];
    const lost = [];
    const now = currentIso();
    const nowMs = Date.parse(now);
    for (const lease of [...ownedLeases.values()]) {
      if (lease.control) {
        if (!lease.control.active) {
          ownedLeases.delete(lease.leaseKey);
          lost.push({
            runId: lease.runId,
            generation: lease.generation,
            error: {
              code: lease.control.reason || 'SCHEDULER_DISPATCH_STOPPED',
              message: '本次自动调度身份已失效，停止续租'
            }
          });
          continue;
        }
        if (lease.control.phase !== 'executing' && nowMs >= lease.control.deadlineAt) {
          const reason = lease.control.phase === 'pre-permit'
            ? 'ADAPTER_PREFLIGHT_TIMEOUT'
            : 'ADAPTER_LAUNCH_TIMEOUT';
          lease.control.revoke(reason);
          ownedLeases.delete(lease.leaseKey);
          lost.push({
            runId: lease.runId,
            generation: lease.generation,
            error: {
              code: reason,
              message: '启动前检查超过受信时间上限，停止续租'
            }
          });
          continue;
        }
      }
      try {
        const receipt = repository.renewRunLease({
          projectId: lease.projectId,
          missionId: lease.missionId,
          runId: lease.runId,
          actor,
          expectedGeneration: lease.generation,
          ttlSeconds: leaseTtlSeconds
        });
        renewed.push({
          runId: lease.runId,
          generation: receipt.generation,
          expiresAt: receipt.expiresAt,
          status: receipt.status
        });
      } catch (error) {
        ownedLeases.delete(lease.leaseKey);
        lost.push({
          runId: lease.runId,
          generation: lease.generation,
          error: issue(error)
        });
      }
    }
    return { renewed, lost };
  }

  async function waitForIdle() {
    const settled = [];
    while (inflight.size > 0) {
      const pending = [...inflight.values()];
      const values = await Promise.all(pending.map(item => item.promise));
      settled.push(...values);
    }
    return settled;
  }

  function status() {
    return {
      actor,
      leaseTtlSeconds,
      preflightTimeoutSeconds,
      dispatchAllowed,
      scanInFlight: activeScans,
      inFlight: [...inflight.values()].map(item => ({
        runId: item.runId,
        generation: item.generation,
        startedAt: item.startedAt
      })),
      ownedLeases: [...ownedLeases.values()].map(item => ({
        runId: item.runId,
        generation: item.generation
      })),
      failedLaunches: failedLaunches.size
    };
  }

  function pauseDispatch() {
    dispatchAllowed = false;
    dispatchEpoch.active = false;
    for (const lease of ownedLeases.values()) {
      lease.control?.revoke('SCHEDULER_DISPATCH_STOPPED');
    }
    return status();
  }

  function resumeDispatch() {
    dispatchAllowed = true;
    dispatchEpoch = {
      active: true,
      id: dispatchEpoch.id + 1
    };
    return status();
  }

  return Object.freeze({
    scanOnce,
    maintainLeases,
    waitForIdle,
    pauseDispatch,
    resumeDispatch,
    status
  });
}
