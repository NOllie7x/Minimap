import crypto from 'node:crypto';
import { createTrustedMissionRunContext } from './mission-run-launcher.js';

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
  leaseTtlSeconds = 30
}) {
  if (!repository || !lifecycle || !launcher) {
    throw schedulerError('Scheduler 需要 repository、lifecycle 与 launcher');
  }
  if (typeof actor !== 'string' || !actor.trim() || actor.length > 256) {
    throw schedulerError('Scheduler actor 无效');
  }
  positiveInteger(leaseTtlSeconds, 'leaseTtlSeconds');
  const inflight = new Map();
  const ownedLeases = new Map();
  const failedLaunches = new Map();
  let dispatchAllowed = true;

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

  function stopAtPause(result, mission, task, action) {
    if (dispatchAllowed) return false;
    result.paused = true;
    record(result.skipped, action, {
      projectId: mission.projectId,
      missionId: mission.missionId,
      taskId: task.id,
      reason: 'supervisor_stopped'
    });
    return true;
  }

  function startLaunch({ mission, plan, task, run, contexts, result }) {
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
    const launchPromise = Promise.resolve()
      .then(() => launcher.launch(contexts.worker, {
        runId: run.id,
        expectedGeneration: run.leaseGeneration,
        idempotencyKey: launchKey
      }))
      .then(value => ({ ok: true, value }))
      .catch(error => ({ ok: false, error: issue(error) }))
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
    trackedPromise.then(settled => {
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
    });
    ownedLeases.set(leaseKey, {
      leaseKey,
      launchKey,
      projectId: mission.projectId,
      missionId: mission.missionId,
      runId: run.id,
      generation: run.leaseGeneration
    });
    record(result.started, 'launch_started', {
      projectId: mission.projectId,
      missionId: mission.missionId,
      taskId: task.id,
      runId: run.id,
      generation: run.leaseGeneration
    });
  }

  async function processTask(mission, plan, task, missionContexts, result) {
    if (stopAtPause(result, mission, task, 'dispatch_paused_before_task')) return;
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
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_create')) return;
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
        if (stopAtPause(result, mission, task, 'dispatch_paused_before_prepare')) return;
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
        if (stopAtPause(result, mission, task, 'dispatch_paused_after_prepare')) return;
      }
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_enqueue')) return;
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
      if (stopAtPause(result, mission, task, 'dispatch_paused_after_enqueue')) return;
    }

    let dispatch = repository.getRunDispatch({
      projectId: mission.projectId,
      missionId: mission.missionId,
      runId: run.id
    });
    if (run.state === 'dispatching' && dispatch?.status === 'queued') {
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_claim')) return;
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
      const claimed = await lifecycle.claimExecutionRun(missionContexts.worker, {
        missionId: mission.missionId,
        runId: run.id,
        ttlSeconds: leaseTtlSeconds,
        idempotencyKey: claimKey
      });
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
      if (!dispatchAllowed) {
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
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_launch')) return;
      startLaunch({ mission, plan, task, run, contexts: missionContexts, result });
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
      if (stopAtPause(result, mission, task, 'dispatch_paused_before_verify')) return;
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
        if (['RUN_VERIFIER_UNAVAILABLE', 'RUN_VERIFICATION_UNAVAILABLE'].includes(error?.code)) {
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
    const result = {
      startedAt,
      completedAt: null,
      recoveryMutations: [],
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
      if (!dispatchAllowed) {
        result.paused = true;
        return result;
      }
      result.recoveryMutations = repository.recoverDispatchesOnStartup();
      const missions = repository.listRunningMissionsForDispatch();
      result.scannedMissions = missions.length;
      for (const mission of missions) {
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
          if (stopAtPause(result, mission, task, 'dispatch_paused_before_scan_task')) break;
          try {
            await processTask(mission, plan, task, missionContexts, result);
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
      result.completedAt = currentIso();
    }
  }

  function maintainLeases() {
    const renewed = [];
    const lost = [];
    for (const lease of [...ownedLeases.values()]) {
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
      dispatchAllowed,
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
    return status();
  }

  function resumeDispatch() {
    dispatchAllowed = true;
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
