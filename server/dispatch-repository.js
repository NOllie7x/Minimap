import { createHash } from 'node:crypto';
import {
  canonicalJson, isJsonObject, normalizeStrictPermissionScope
} from './mission-domain.js';
import {
  ACTIVE_MISSION_STATES, PLAN_VALIDATOR_VERSION
} from './mission-plan-validator.js';
import {
  authorizeFileAccess, authorizeTool, validateRelativeAgentPath
} from './security-policy.js';
import {
  acceptanceEvidenceProblem, assessFailurePolicy, digestJson, resolveRequiredArtifact,
  verificationArtifactSetDigest, verifyBoundExecutionPolicy
} from './run-lifecycle-policy.js';
import { rateLimitDelaySeconds } from './scheduler-policy.js';
import {
  BUDGET_LAUNCH_CONTEXT, BUDGET_USAGE_ALREADY_RECORDED, requestedLedgerBounds
} from './budget-contract.js';
import {
  PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
  PROVIDER_RATE_LIMIT_EVENT,
  PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND,
  providerRateLimitDispositionChain,
  providerRateLimitDecisions,
  providerRateLimitCycleRevision,
  providerRateLimitRecoveryRunIsWaiting,
  providerRateLimitWaitingState,
  readProviderRateLimitState
} from './provider-rate-limit-state.js';
import {
  readProviderRateLimitObservation
} from './provider-rate-limit-observation.js';

const ELIGIBILITY_ERROR_CODES = new Set([
  'MISSION_NOT_READY', 'WORKSPACE_REQUIRED', 'READ_ONLY_REQUIRED',
  'RUN_PROFILE_CHANGED', 'RUN_PLAN_NOT_APPROVED', 'TASK_UNAVAILABLE',
  'PROJECT_ACTIVE_MISSION_CONFLICT', 'DISPATCH_CONFLICT',
  'MISSION_CONCURRENCY_LIMIT', 'PLAN_CONCURRENCY_LIMIT',
  'WORKSTREAM_SERIAL_CONFLICT', 'PROVIDER_RATE_LIMITED',
  'RATE_LIMIT_EXHAUSTED', 'BUDGET_EXHAUSTED'
]);
const LAUNCH_COMMAND_FIELDS = 'runId expectedGeneration';
const RATE_LIMIT_OBSERVATION_EVENT = 'run.provider_rate_limit_observed';
const executionAdmissions = new WeakMap();

// Trust boundary: actor is the authenticated principal supplied by the service.
// A command returns only after COMMIT. The launch permit is never persisted.
export function createDispatchRepository({
  db, currentTime, runTransaction, scope, requireRun, text, integer, fail, generatedId,
  createAgentRun, appendRunEvent, createArtifact, getApprovedMissionPlan, budget = null
}) {
  const conflict = (code, message, details = {}) => fail(409, code, message, details);
  const invalid = message => fail(400, 'INVALID_DISPATCH', message);
  function taskRow(ids, taskId) {
    return taskId ? db.prepare(`SELECT * FROM tasks
      WHERE project_id=? AND mission_id=? AND id=?`).get(...ids, taskId) ?? null : null;
  }

  function executionPolicyRows(ids, runId) {
    return db.prepare(`SELECT id,payload_json FROM run_events
      WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
        AND type='run.execution_policy_bound'
      ORDER BY sequence DESC,id DESC`).all(...ids, runId);
  }

  function loadBoundExecutionPolicy(run) {
    if (run.run_type !== 'execution') return null;
    const ids = [run.project_id, run.mission_id];
    const plan = getApprovedMissionPlan(...ids);
    const task = taskRow(ids, run.task_id);
    if (!plan || !task) {
      conflict('RUN_EXECUTION_POLICY_INVALID', 'execution Run 缺少当前批准 Plan 或 Task');
    }
    const rows = executionPolicyRows(ids, run.id);
    let sawEvidence = false;
    for (const row of rows) {
      let payload;
      try { payload = JSON.parse(row.payload_json); }
      catch { conflict('RUN_EXECUTION_POLICY_INVALID', '有效执行策略事件损坏'); }
      sawEvidence = true;
      const verified = verifyBoundExecutionPolicy(payload, {
        run, approvedPlan: plan, task
      });
      if (verified.valid) {
        return {
          ...verified,
          eventId: row.id,
          approvedPlan: plan,
          task,
          lifecycleManaged: payload.lifecycleManaged === true
        };
      }
    }
    conflict(sawEvidence ? 'RUN_EXECUTION_POLICY_INVALID' : 'RUN_EXECUTION_POLICY_MISSING',
      sawEvidence ? 'execution Run 的有效策略绑定已失效' : 'execution Run 缺少服务端有效策略绑定');
  }

  function artifactPermissionScope(run) {
    if (run.run_type !== 'execution'
        || executionPolicyRows([run.project_id,run.mission_id],run.id).length === 0) {
      // Legacy v10/dispatch fixtures predate the immutable policy event.
      return null;
    }
    const bound = loadBoundExecutionPolicy(run);
    return normalizeStrictPermissionScope(bound.policy.permissionScope);
  }

  function latestUsageByRun(ids, logicalRunKey = null) {
    const rows = logicalRunKey === null
      ? db.prepare(`SELECT r.id AS run_id,e.payload_json
          FROM agent_runs r JOIN run_events e
            ON e.project_id=r.project_id AND e.mission_id=r.mission_id AND e.run_id=r.id
          WHERE r.project_id=? AND r.mission_id=? AND e.type='run.usage'
          ORDER BY r.logical_run_key,r.attempt,e.sequence`).all(...ids)
      : db.prepare(`SELECT r.id AS run_id,e.payload_json
          FROM agent_runs r JOIN run_events e
            ON e.project_id=r.project_id AND e.mission_id=r.mission_id AND e.run_id=r.id
          WHERE r.project_id=? AND r.mission_id=? AND r.logical_run_key=? AND e.type='run.usage'
          ORDER BY r.attempt,e.sequence`).all(...ids, logicalRunKey);
    const latest = new Map();
    for (const row of rows) {
      try {
        const usage = JSON.parse(row.payload_json)?.usage;
        if (!isJsonObject(usage)) continue;
        const clean = {};
        for (const field of ['tokens','cost_micros','wall_time_seconds','turns']) {
          const value = usage[field];
          clean[field] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
        }
        latest.set(row.run_id, clean);
      } catch {
        // Corrupt usage never grants budget or makes a failure retryable.
      }
    }
    const total = { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 };
    for (const usage of latest.values()) {
      for (const field of Object.keys(total)) total[field] += usage[field];
    }
    return total;
  }

  function latestUsageForRun(ids, runId) {
    const row = db.prepare(`SELECT payload_json FROM run_events
      WHERE project_id=? AND mission_id=? AND run_id=? AND type='run.usage'
      ORDER BY sequence DESC,id DESC LIMIT 1`).get(...ids, runId);
    const total = {
      tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0
    };
    if (!row) return total;
    try {
      const usage = JSON.parse(row.payload_json)?.usage;
      if (!isJsonObject(usage)) return total;
      for (const field of Object.keys(total)) {
        const value = usage[field];
        total[field] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
      }
    } catch {
      // Corrupt usage never grants launch eligibility.
    }
    return total;
  }

  function missionBudget(ids) {
    const row = db.prepare(`SELECT budget_json FROM missions
      WHERE project_id=? AND id=?`).get(...ids);
    try { return row ? JSON.parse(row.budget_json) : {}; }
    catch { return {}; }
  }

  function launchBudgetPolicy(run) {
    const ids = [run.project_id, run.mission_id];
    let runBudget;
    if (run.run_type === 'execution'
        && executionPolicyRows(ids, run.id).length > 0) {
      runBudget = loadBoundExecutionPolicy(run).policy.budget;
    } else {
      try {
        runBudget = JSON.parse(run.profile_snapshot_json)?.budget;
      } catch {
        conflict('RUN_LAUNCH_BUDGET_INVALID', 'Run 预算快照无法解析');
      }
    }
    return {
      runBudget: isJsonObject(runBudget) ? runBudget : {},
      missionBudget: missionBudget(ids)
    };
  }

  function assertRunBudgetCurrent(run) {
    if (budget) return;
    const ids = [run.project_id, run.mission_id];
    const { runBudget, missionBudget: limits } = launchBudgetPolicy(run);
    const runUsage = latestUsageForRun(ids, run.id);
    for (const field of [
      'tokens', 'cost_micros', 'wall_time_seconds', 'turns'
    ]) {
      if (runBudget[field] === undefined) continue;
      const limit = runBudget[field];
      if (!Number.isSafeInteger(limit) || limit < 0) {
        conflict('RUN_LAUNCH_BUDGET_INVALID', 'Run 预算无效', {
          scope: 'run',
          budget: field
        });
      }
      if (limit === 0 || runUsage[field] >= limit) {
        conflict('BUDGET_EXHAUSTED', 'Run 或 Mission 预算已耗尽', {
          scope: 'run',
          budget: field,
          limit,
          used: runUsage[field]
        });
      }
    }
    const missionUsage = latestUsageByRun(ids);
    for (const field of [
      'tokens', 'cost_micros', 'wall_time_seconds', 'turns'
    ]) {
      if (limits[field] === undefined) continue;
      const limit = limits[field];
      if (!Number.isSafeInteger(limit) || limit < 0) {
        conflict('RUN_LAUNCH_BUDGET_INVALID', 'Mission 预算无效', {
          scope: 'mission',
          budget: field
        });
      }
      if (missionUsage[field] >= limit) {
        conflict('BUDGET_EXHAUSTED', 'Run 或 Mission 预算已耗尽', {
          scope: 'mission',
          budget: field,
          limit,
          used: missionUsage[field]
        });
      }
    }
  }

  function failurePolicyContext(run) {
    if (run.run_type !== 'execution'
        || executionPolicyRows([run.project_id,run.mission_id],run.id).length === 0) return null;
    const policyRow = loadBoundExecutionPolicy(run);
    if (!policyRow?.lifecycleManaged) return null;
    const planRow = db.prepare(`SELECT plan_json FROM mission_plans
      WHERE project_id=? AND mission_id=? AND id=?`).get(run.project_id, run.mission_id, run.plan_id);
    if (!planRow) return null;
    let plan;
    let snapshot;
    try {
      plan = JSON.parse(planRow.plan_json);
      snapshot = JSON.parse(run.profile_snapshot_json);
      snapshot = {
        ...snapshot,
        budget: policyRow.policy.budget,
        permission_scope: policyRow.policy.permissionScope
      };
    } catch {
      return null;
    }
    const workstream = plan.workstreams?.find(item =>
      item?.key === policyRow.binding.workstreamKey) || null;
    if (!workstream) return null;
    const ids = [run.project_id, run.mission_id];
    const attempts = db.prepare(`SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=? AND logical_run_key=?`)
      .get(...ids, run.logical_run_key).n;
    let budgetAvailability = null;
    if (budget) {
      try {
        const evaluated = budget.evaluateBudgetForRunInTransaction({
          projectId:run.project_id, missionId:run.mission_id, runId:run.id
        });
        budgetAvailability = {
          ok:evaluated.reasons.length === 0,
          logicalBudget:{ ok:evaluated.reasons.every(item => item.layer !== 'workstream'),
            field:evaluated.reasons.find(item => item.layer === 'workstream')?.resource ?? null },
          missionBudget:{ ok:evaluated.reasons.every(item =>
            !['mission','project'].includes(item.layer)),
            field:evaluated.reasons.find(item =>
              ['mission','project'].includes(item.layer))?.resource ?? null }
        };
      } catch { budgetAvailability = { ok:false,
        logicalBudget:{ ok:false, field:'budget_evaluation' },
        missionBudget:{ ok:false, field:'budget_evaluation' } }; }
    }
    return {
      run, snapshot, workstream, attempts,
      logicalUsage: latestUsageByRun(ids, run.logical_run_key),
      missionUsage: latestUsageByRun(ids),
      missionBudget: missionBudget(ids), budgetAvailability
    };
  }

  function failureAssessment(run, failureCode, now) {
    const context = failurePolicyContext(run);
    if (!context) return null;
    return assessFailurePolicy({
      ...context, failureCode, now
    });
  }
  function get(ids, id) {
    return db.prepare(`SELECT * FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND run_id=?`).get(...ids, id);
  }

  function load(input) {
    const ids = [input.projectId, input.missionId];
    const run = requireRun(ids, input.runId);
    return { run, dispatch: get(ids, run.id), now: currentTime() };
  }

  function assertLease(input, row, phases) {
    const {run, dispatch, now} = row;
    if (!dispatch || !phases.includes(dispatch.status) ||
        run.lease_owner !== text(input.actor, 'actor', 256) ||
        run.lease_generation !== integer(input.expectedGeneration, 'expectedGeneration') ||
        !run.lease_expires_at || run.lease_expires_at <= now) {
      conflict('RUN_LEASE_NOT_HELD', 'Run 租约无效、已过期或执行阶段不符');
    }
  }

  function occupiedSlots(run) {
    return db.prepare(`SELECT a.id,a.task_id,a.run_type,a.state,a.logical_run_key,
        d.status AS dispatch_status
      FROM agent_runs a LEFT JOIN run_dispatches d ON d.run_id=a.id
      WHERE a.project_id=? AND a.mission_id=? AND a.id<>?
        AND (
          d.status IN ('claimed','starting','running','uncertain')
          OR (
            d.run_id IS NULL
            AND a.state NOT IN ('pending','completed','failed','cancelled')
          )
        )
      ORDER BY a.created_at,a.id`).all(run.project_id, run.mission_id, run.id);
  }

  function providerRateLimitState(provider) {
    return readProviderRateLimitState(db, provider);
  }

  function appendProviderRateLimitState(input, run, state) {
    const event = appendRunEvent({
      projectId: run.project_id,
      missionId: run.mission_id,
      runId: run.id,
      source: 'server',
      type: PROVIDER_RATE_LIMIT_EVENT,
      summary: state.status === 'exhausted'
        ? 'Provider 限流自动重试额度已耗尽'
        : state.status === 'cleared'
          ? 'Provider 限流限制已解除'
          : '记录 Provider 限流冷却窗口',
      payload: { ...state, actor: input.actor },
      requestId: input.requestId
    });
    return { ...state, eventId: event.id };
  }

  function providerRateLimitGuard(
    run, now, stage, currentState = undefined
  ) {
    const state = currentState === undefined
      ? providerRateLimitState(run.provider)
      : currentState;
    if (!state || state.status === 'cleared') return null;
    if (state.status === 'cooldown') {
      if (!state.blockedUntil || Date.parse(state.blockedUntil) > Date.parse(now)) {
        fail(429, 'PROVIDER_RATE_LIMITED', 'Provider 正在限流冷却窗口内', {
          source: 'provider_rate_limit_guard',
          stage,
          provider: run.provider,
          blockedUntil: state.blockedUntil ?? null,
          failureCount: state.failureCount ?? null,
          maxAttempts: state.maxAttempts ?? null,
          revision: state.revision
        });
      }
      return null;
    }
    if (state.status === 'exhausted') {
      const decisions = providerRateLimitDecisions(db, state, now);
      if (decisions.conflict) {
        fail(409, 'PROVIDER_RATE_LIMIT_STATE_CONFLICT',
          'Provider 限流耗尽状态对应多个当前人工处置事实，保守停止自动恢复', {
            source: 'provider_rate_limit_guard',
            stage,
            provider: run.provider,
            revision: state.revision,
            reason: decisions.conflict,
            recoveryAction: 'audit_provider_rate_limit_decisions',
            pendingDecisionIds: decisions.pending.map(item => item.id),
            effectiveDecisionIds: decisions.effective.map(item => item.id)
          });
      }
      if (decisions.effective.length === 1) {
        const decision = decisions.effective[0];
        return { state, reason: 'manual_retry_authorized', decisionId: decision.id };
      }
      const evidenceDecisionId = decisions.pending[0]?.id
        ?? decisions.blocking?.id ?? null;
      const decision = evidenceDecisionId
        ? db.prepare(`SELECT id,project_id,mission_id,plan_id,task_id,run_id,
              status,context_json,resolution_json
            FROM human_decisions WHERE id=? AND type='clarification'`).get(
            evidenceDecisionId)
        : null;
      const bindingMatches = Boolean(decision && evidenceDecisionId
        && (decisions.pending.some(item => item.id === evidenceDecisionId)
          || decisions.blocking?.id === evidenceDecisionId));
      fail(429, 'RATE_LIMIT_EXHAUSTED', 'Provider 限流自动重试已耗尽，需要人工批准重试', {
        source: 'provider_rate_limit_guard',
        stage,
        provider: run.provider,
        decisionId: evidenceDecisionId,
        decisionStatus: decision?.status ?? null,
        decisionBindingValid: Boolean(bindingMatches),
        failureCount: state.failureCount ?? null,
        maxAttempts: state.maxAttempts ?? null,
        revision: state.revision
      });
    }
    fail(429, 'PROVIDER_RATE_LIMITED', 'Provider 限流状态无法确认，保守阻止领取', {
      source: 'provider_rate_limit_guard',
      stage,
      provider: run.provider,
      status: state.status
    });
  }

  function appendClearedProviderRateLimit(input, run, current, reason, decisionId = null) {
    if (!current || current.status === 'cleared') return current;
    return appendProviderRateLimitState(input, run, {
      schemaVersion: 1,
      revision: current.revision + 1,
      provider: run.provider,
      status: 'cleared',
      failureCount: 0,
      maxAttempts: current.maxAttempts,
      baseDelaySeconds: current.baseDelaySeconds,
      maxDelaySeconds: current.maxDelaySeconds,
      blockedUntil: null,
      decisionId,
      reason
    });
  }

  function currentExecutionWorkstream(run) {
    const plan = getApprovedMissionPlan(run.project_id, run.mission_id);
    if (!plan || plan.id !== run.plan_id) {
      conflict('RUN_PLAN_NOT_APPROVED', '来源计划已失效');
    }
    const task = taskRow([run.project_id, run.mission_id], run.task_id);
    if (!task || task.source_plan_id !== plan.id) {
      conflict('TASK_UNAVAILABLE', '执行 Task 不属于当前批准 Plan');
    }
    const workstream = plan.plan?.workstreams?.find(item =>
      item?.key === task.workstream_key) || null;
    const legacy = plan.schemaVersion === 1;
    const maxParallel = plan.plan?.max_parallel ?? (legacy ? 1 : null);
    const parallelizable = workstream?.parallelizable ?? (legacy ? false : null);
    if (!workstream || !Number.isSafeInteger(maxParallel)
        || maxParallel < 1 || maxParallel > 3
        || typeof parallelizable !== 'boolean') {
      conflict('RUN_PLAN_NOT_APPROVED',
        '当前批准 Plan 缺少可用的顶层执行并发与串行标记', {
          planId: plan.id,
          taskId: run.task_id
        });
    }
    return { plan, task, workstream, maxParallel, parallelizable };
  }

  function checkEligibility(run, {
    reserveSlot = false, stage = 'queue', allowUnboundWorkspace = false,
    includeProviderLimit = true
  } = {}) {
    const now = currentTime();
    const mission = db.prepare(`SELECT m.state, m.concurrency_limit, p.archived_at
      FROM missions m JOIN projects p ON p.id=m.project_id WHERE m.id=? AND m.project_id=?`)
      .get(run.mission_id, run.project_id);
    if (!mission) conflict('MISSION_NOT_READY', 'Mission 或 Project 不存在');
    const allowed = {
      planner: ['planning'], reviewer: ['planning', 'awaiting_plan_approval'],
      execution: ['running'], integration: ['synthesizing'], synthesis: ['synthesizing'],
      verification: ['running', 'synthesizing']
    };
    if (mission.archived_at || !allowed[run.run_type].includes(mission.state)) {
      conflict('MISSION_NOT_READY', '项目已归档或 Mission 阶段不允许派发');
    }
    if (!allowUnboundWorkspace
        && run.workspace_mode !== 'read_only'
        && (!run.worktree_path || !run.base_commit || !run.branch)) {
      conflict('WORKSPACE_REQUIRED', '派发写入任务前必须绑定独立工作区');
    }
    if (['planner', 'reviewer'].includes(run.run_type) && run.workspace_mode !== 'read_only') {
      conflict('READ_ONLY_REQUIRED', '规划和审查只能使用只读工作区');
    }
    if (!db.prepare(`SELECT 1 FROM agent_profiles WHERE project_id=? AND id=? AND status='active' AND version=?`)
      .get(run.project_id, run.agent_profile_id, run.agent_profile_version)) {
      conflict('RUN_PROFILE_CHANGED', '执行配置已更新或停用');
    }
    if (run.run_type === 'execution') {
      currentExecutionWorkstream(run);
    }
    if (run.task_id && !db.prepare(`SELECT 1 FROM tasks t WHERE t.id=? AND t.mission_id=?
          AND t.lease_owner IS NULL AND t.archived_at IS NULL AND t.state IN ('ready','in_progress')
          AND NOT EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id=t.id AND d.resolved_at IS NULL)`)
      .get(run.task_id, run.mission_id)) conflict('TASK_UNAVAILABLE', '任务不可用或仍有旧租约');
    const otherActiveMission = db.prepare(`SELECT id,state FROM missions
      WHERE project_id=? AND id<>? AND state IN (${ACTIVE_MISSION_STATES.map(() => '?').join(',')})
      ORDER BY created_at,id LIMIT 1`).get(
      run.project_id, run.mission_id, ...ACTIVE_MISSION_STATES
    );
    if (otherActiveMission) {
      conflict('PROJECT_ACTIVE_MISSION_CONFLICT', '当前 Project 已有其他活动 Mission', {
        stage,
        projectId: run.project_id,
        activeMissionId: otherActiveMission.id,
        activeMissionState: otherActiveMission.state
      });
    }
    // Include v10 records with no outbox. Never assume an older process has exited.
    const occupied = db.prepare(`SELECT 1 FROM agent_runs a LEFT JOIN run_dispatches d ON d.run_id=a.id
      WHERE a.mission_id=? AND a.id<>?
      AND (a.logical_run_key=? OR (a.task_id=? AND a.workspace_mode<>'read_only' AND ?<>'read_only'))
      AND (d.status<>'closed' OR (d.run_id IS NULL AND a.state NOT IN ('pending','completed','failed','cancelled')))`)
      .get(run.mission_id, run.id, run.logical_run_key, run.task_id, run.workspace_mode);
    if (occupied) conflict('DISPATCH_CONFLICT', '已有未结束的执行尝试');
    // The write lock spans counting and acquisition. A lost process may still
    // be running, so keep its slot until recovery confirms it has stopped.
    let providerLimitReset = null;
    let providerLimitState = null;
    if (reserveSlot) {
      assertRunBudgetCurrent(run);
      const slots = occupiedSlots(run);
      if (slots.length >= mission.concurrency_limit) {
        conflict('MISSION_CONCURRENCY_LIMIT', 'Mission 并发名额已满', {
          stage,
          limitKind: 'mission',
          limit: mission.concurrency_limit,
          used: slots.length
        });
      }
      if (run.run_type === 'execution') {
        const {
          plan, workstream, maxParallel, parallelizable
        } = currentExecutionWorkstream(run);
        const activeExecutions = slots.filter(slot => slot.run_type === 'execution');
        const activeWorkstreams = activeExecutions.map(slot => {
          const task = taskRow([run.project_id, run.mission_id], slot.task_id);
          return plan.plan.workstreams.find(item =>
            item?.key === task?.workstream_key) || null;
        });
        const serialConflict = activeExecutions.length > 0 && (
          parallelizable === false
          || activeWorkstreams.some(item => !item || item.parallelizable === false)
        );
        if (serialConflict) {
          conflict('WORKSTREAM_SERIAL_CONFLICT', '不可并行的 Workstream 独占执行名额', {
            stage,
            limitKind: 'workstream_serial',
            activeExecutionIds: activeExecutions.map(item => item.id),
            candidateTaskId: run.task_id,
            blockedByTaskIds: activeExecutions.some((slot, index) =>
              !activeWorkstreams[index]
                || activeWorkstreams[index].parallelizable === false)
              ? activeExecutions
                .filter((slot, index) => !activeWorkstreams[index]
                  || activeWorkstreams[index].parallelizable === false)
                .map(slot => slot.task_id)
              : [],
            parallelizable
          });
        }
        if (activeExecutions.length >= maxParallel) {
          conflict('PLAN_CONCURRENCY_LIMIT', '当前批准 Plan 的并发名额已满', {
            stage,
            limitKind: 'plan',
            limit: maxParallel,
            used: activeExecutions.length,
            planId: plan.id
          });
        }
      }
      if (includeProviderLimit) {
        providerLimitState = providerRateLimitState(run.provider);
        providerLimitReset = providerRateLimitGuard(
          run, now, stage, providerLimitState
        );
      }
    }
    return { providerLimitReset, providerLimitState };
  }

  function emit(input, type, summary, payload) {
    return appendRunEvent({
      projectId: input.projectId, missionId: input.missionId, runId: input.runId,
      source: 'server', requestId: input.requestId, type, summary, payload: { ...payload, actor: input.actor }
    });
  }

  function cancellationRequested(row) {
    return Boolean(db.prepare(`SELECT 1 AS found FROM run_events
      WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
        AND type='run.cancel.requested'
        AND json_extract(payload_json,'$.generation')=?
      LIMIT 1`).get(row.run.project_id, row.run.mission_id, row.run.id,
      row.run.lease_generation));
  }

  function recordFailurePolicy(input, row, receipt, failureCode) {
    const assessment = failureAssessment(row.run, failureCode, row.now);
    if (!assessment) return null;
    let decisionId = null;
    if (assessment.requiresHumanDecision) {
      decisionId = generatedId('decision');
      const context = {
        kind: 'run_failure_policy',
        runId: row.run.id,
        attempt: row.run.attempt,
        generation: row.run.lease_generation,
        failureCode,
        assessment
      };
      const inserted = db.prepare(`INSERT INTO human_decisions
        (id,project_id,mission_id,plan_id,task_id,run_id,type,status,title,question,
         context_json,options_json,risk_level,requested_by,requested_at)
        VALUES (?,?,?,?,?,?,'clarification','pending',?,?,?,?, 'low', 'system:supervisor', ?)`).run(
        decisionId,row.run.project_id,row.run.mission_id,row.run.plan_id,row.run.task_id,
        row.run.id,'Run 失败需要人工决定','当前失败策略不允许自动重试，请确定后续处理。',
        canonicalJson(context),canonicalJson(['retry','keep_blocked','abandon_attempt']),row.now
      );
      if (inserted.changes !== 1) conflict('RUN_FAILURE_POLICY_FAILED','无法保存失败人工决定');
      appendRunEvent({
        projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id,
        source:'server',type:'human_decision.requested',summary:'记录 Run 失败策略决定',
        payload:{decisionId,type:'clarification',status:'pending',
          generation:row.run.lease_generation,kind:'run_failure_policy'},
        requestId:input.requestId
      });
    }
    const event = appendRunEvent({
      projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id,
      source:'server',type:'run.failure_policy_evaluated',
      summary:'根据失败策略评估后续动作',
      payload:{
        ...assessment,
        failureCode,
        decisionId,
        generation:receipt.generation
      },
      requestId:input.requestId
    });
    return {...assessment,decisionId,eventId:event.id};
  }

  // All field names below come from internal state transitions. Never spread a request into SQL.
  function change(row, changes, status, decisionId = null) {
    const {run, dispatch, now} = row;
    if (run.version >= Number.MAX_SAFE_INTEGER) conflict('RUN_VERSION_EXHAUSTED', 'Run 版本已达上限');
    const assignments = Object.keys(changes).map(k => k + '=?').join(',');
    const result = db.prepare(`UPDATE agent_runs SET ` + assignments + `,updated_at=?,version=version+1
      WHERE id=? AND version=? AND lease_generation=? AND lease_owner IS ? AND lease_expires_at IS ?
      RETURNING version, lease_generation, lease_expires_at`)
      .get(...Object.values(changes), now, run.id, run.version, run.lease_generation, run.lease_owner, run.lease_expires_at);
    if (!result) conflict('RUN_VERSION_CONFLICT', '执行状态已变化');
    if (dispatch && dispatch.status !== status) {
      const update = db.prepare(`UPDATE run_dispatches SET status=?, updated_at=?,
        recovery_decision_id=COALESCE(?,recovery_decision_id) WHERE run_id=? AND status=?`)
        .run(status, now, decisionId, run.id, dispatch.status);
      if (update.changes !== 1) conflict('DISPATCH_CONFLICT', '派发状态已变化');
    }
    return { runId:run.id, status, version:result.version, generation:result.lease_generation,
      expiresAt:result.lease_expires_at };
  }

  function commandIdentity(operation, fields, input) {
    const ids = scope(input, 'actor idempotencyKey requestId ' + fields);
    const actor = text(input.actor, 'actor', 256);
    const key = text(input.idempotencyKey, 'idempotencyKey', 256);
    const {requestId, ...body} = input;
    if (requestId != null) text(requestId, 'requestId');
    const hash = createHash('sha256')
      .update(canonicalJson({operation, body:Object.fromEntries(Object.entries(body))}))
      .digest('hex');
    return { ids, actor, key, hash };
  }

  function storedExecutionCommand(identity) {
    return db.prepare(`SELECT operation,request_hash,receipt_json
      FROM execution_commands
      WHERE project_id=? AND mission_id=? AND actor=? AND command_key=?`)
      .get(...identity.ids, identity.actor, identity.key) ?? null;
  }

  function assertRunLaunchCommandAvailable(input) {
    const identity = commandIdentity(
      'launch', LAUNCH_COMMAND_FIELDS, input
    );
    const previous = storedExecutionCommand(identity);
    if (!previous) return null;
    if (previous.operation === 'launch'
        && previous.request_hash === identity.hash) {
      return {
        operation: previous.operation,
        requestHash: previous.request_hash,
        receipt: JSON.parse(previous.receipt_json)
      };
    }
    if (['rate-limit-defer', 'rate-limit-requeue']
      .includes(previous.operation)) {
      let receipt = null;
      try { receipt = JSON.parse(previous.receipt_json); }
      catch { receipt = null; }
      if (receipt?.runId === input.runId
          && (receipt.requestGeneration
            ?? receipt.generation) === input.expectedGeneration) {
        return {
          operation: previous.operation,
          requestHash: previous.request_hash,
          receipt
        };
      }
    }
    conflict(
      'IDEMPOTENCY_KEY_CONFLICT',
      '相同请求键已用于其他操作或内容'
    );
  }

  function storeExecutionCommand(identity, operation, receipt) {
    const { ids, actor, key, hash } = identity;
    const written = db.prepare(`INSERT INTO execution_commands
      (project_id, mission_id, actor, command_key, operation, request_hash, run_id, receipt_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(...ids, actor, key, operation, hash, receipt.runId,
        canonicalJson(receipt), currentTime());
    if (written.changes !== 1) conflict('COMMAND_NOT_RECORDED', '无法保存操作回执');
  }

  function executeDurableCommand(identity, operation, input, apply, context = null) {
    const { hash } = identity;
    const previous = storedExecutionCommand(identity);
    if (previous) {
      if (previous.request_hash !== hash) conflict('IDEMPOTENCY_KEY_CONFLICT', '相同请求键已用于其他操作或内容');
      return { ...JSON.parse(previous.receipt_json), replayed:true, launchGranted:false };
    }
    const receipt = apply(input, ['create', 'create-execution'].includes(operation)
      ? null : load(input), context);
    storeExecutionCommand(identity, operation, receipt);
    return { ...receipt, replayed:false, launchGranted:operation === 'launch' };
  }

  function command(operation, fields, apply) {
    return (input, context = null) => runTransaction(() => executeDurableCommand(
      commandIdentity(operation, fields, input), operation, input, apply, context
    ));
  }

  const createAgentRunOnce = command('create', 'run', input => {
    if (!input.run || Object.getPrototypeOf(input.run) !== Object.prototype ||
        ['missionId','projectId','requestId'].some(field => Object.hasOwn(input.run, field))) {
      invalid('run 参数不能覆盖请求作用域');
    }
    const run = createAgentRun({ ...input.run, projectId:input.projectId, missionId:input.missionId, requestId:input.requestId });
    return { runId:run.id, attempt:run.attempt, version:run.version };
  });

  const createPreparedExecutionRun = command('create-execution',
    'run binding policy policyDigest', input => {
      if (!isJsonObject(input.run) || !isJsonObject(input.binding) || !isJsonObject(input.policy)
          || typeof input.policyDigest !== 'string'
          || ['missionId','projectId','requestId'].some(field => Object.hasOwn(input.run, field))) {
        invalid('execution Run 创建参数或受信策略绑定无效');
      }
      if (input.binding.validatorVersion !== PLAN_VALIDATOR_VERSION
          || input.binding.runType !== 'execution'
          || input.policyDigest !== digestJson(input.policy)) {
        conflict('PLAN_EVIDENCE_STALE', 'execution Run 必须绑定当前 validator 与有效策略');
      }
      const taskId = input.run.taskId;
      if (typeof taskId !== 'string' || !taskId) invalid('execution Run 需要 taskId');
      const priorAttempts = db.prepare(`SELECT r.id,r.state,d.status AS dispatch_status
        FROM agent_runs r LEFT JOIN run_dispatches d ON d.run_id=r.id
        WHERE r.project_id=? AND r.mission_id=? AND r.logical_run_key=?
        ORDER BY r.attempt,r.id`).all(
        input.projectId,input.missionId,`workstream:${taskId}`);
      if (priorAttempts.some(attempt => !['completed','failed','cancelled'].includes(attempt.state)
          || (attempt.dispatch_status && attempt.dispatch_status !== 'closed'))) {
        conflict('RUN_ATTEMPT_CONFLICT','同一 Task 已有未结束的执行 Attempt');
      }
      if (priorAttempts.length > 0) {
        conflict('RUN_RETRY_REQUIRED','该 Task 的后续执行必须通过显式 Retry 命令创建');
      }
      const run = createAgentRun({
        ...input.run, projectId: input.projectId, missionId: input.missionId,
        requestId: input.requestId, runType: 'execution'
      });
      const ids = [input.projectId, input.missionId];
      const task = taskRow(ids, run.taskId);
      const approvedPlan = getApprovedMissionPlan(...ids);
      const verified = verifyBoundExecutionPolicy({
        binding: input.binding,
        policy: input.policy,
        policyDigest: input.policyDigest
      }, { run, approvedPlan, task });
      if (!verified.valid) {
        conflict('RUN_EXECUTION_POLICY_INVALID',
          `execution Run 策略与当前 Plan/Task/Profile 不一致：${verified.reason}`);
      }
      const policyEvent = appendRunEvent({
        projectId: input.projectId,
        missionId: input.missionId,
        runId: run.id,
        source: 'server',
        type: 'run.execution_policy_bound',
        summary: '固化批准 Plan 对应的有效执行策略',
        payload: {
          binding: input.binding,
          policy: input.policy,
          policyDigest: input.policyDigest,
          lifecycleManaged: true
        },
        requestId: input.requestId
      });
      return {
        runId: run.id,
        attempt: run.attempt,
        version: run.version,
        logicalRunKey: run.logicalRunKey,
        policyEventId: policyEvent.id,
        policyDigest: input.policyDigest
      };
    });

  const enqueueRunDispatch = command('enqueue', 'runId expectedVersion', (input, row) => {
    const {run, dispatch, now} = row;
    if (dispatch || run.state !== 'pending' || run.lease_owner || run.process_id || run.executor_session_id ||
        run.version !== integer(input.expectedVersion,'expectedVersion')) {
      conflict('DISPATCH_CONFLICT', 'Run 已派发或版本不匹配');
    }
    checkEligibility(run, { stage: 'enqueue' });
    const receipt = change(row, {state:'dispatching'}, 'queued');
    const inserted = db.prepare(`INSERT INTO run_dispatches
      (run_id, project_id, mission_id, logical_run_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)`).run(run.id, run.project_id, run.mission_id, run.logical_run_key, now, now);
    if (inserted.changes !== 1) conflict('DISPATCH_CONFLICT', '无法保存派发记录');
    emit(input, 'run.queued', '已写入派发队列', {attempt:run.attempt});
    return receipt;
  });

  const bindRunWorkspaceCommand = command('bind-workspace',
    'runId expectedVersion worktreePath branch baseCommit', (input,row) => {
      const {run,dispatch} = row;
      const version = integer(input.expectedVersion,'expectedVersion');
      if (!['pending','dispatching'].includes(run.state)
          || run.worktree_path !== null || run.version !== version
          || (dispatch && dispatch.status !== 'queued')) {
        conflict('RUN_VERSION_CONFLICT','Run 状态、版本或工作区绑定已发生变化');
      }
      const workspacePath = text(input.worktreePath,'worktreePath',2048);
      const branch = input.branch == null ? null : text(input.branch,'branch',256);
      const baseCommit = text(input.baseCommit,'baseCommit',256);
      if (run.workspace_mode !== 'read_only' && !branch) {
        invalid('可写或集成工作区必须提供分支');
      }
      if (db.prepare(`SELECT 1 AS found FROM agent_runs
        WHERE id<>? AND (worktree_path=? OR (? IS NOT NULL AND branch=?))`).get(
        run.id,workspacePath,branch,branch)) {
        conflict('WORKSPACE_CONFLICT','工作区或分支已绑定到其他 Run');
      }
      const receipt = change(row,{
        worktree_path:workspacePath,branch,base_commit:baseCommit
      },dispatch?.status ?? 'queued');
      emit(input,'run.workspace_bound','记录工作区绑定',{
        workspaceRef:digestJson(workspacePath),branch,baseCommit
      });
      return receipt;
    });

  function expiry(now, input) {
    return new Date(Date.parse(now) + integer(input.ttlSeconds, 'ttlSeconds', 1, 86400) * 1000).toISOString();
  }

  const claimRunLease = command('claim', 'runId ttlSeconds', (input, row) => {
    const {run, dispatch, now} = row;
    if (dispatch?.status !== 'queued' || run.state !== 'dispatching' || run.lease_owner) {
      conflict('DISPATCH_NOT_QUEUED', 'Run 不在待领取队列');
    }
    const eligibility = checkEligibility(run, { reserveSlot: true, stage: 'claim' });
    if (budget) {
      budget.assertBudgetRunForClaimInTransaction({
        projectId:run.project_id, missionId:run.mission_id, runId:run.id
      });
    }
    if (run.lease_generation >= Number.MAX_SAFE_INTEGER) conflict('RUN_LEASE_EXHAUSTED', '租约代际已达上限');
    const receipt = change(row, { lease_owner:input.actor, worker_id:input.actor,
      lease_expires_at:expiry(now,input), lease_generation:run.lease_generation+1, last_heartbeat_at:now }, 'claimed');
    if (eligibility.providerLimitReset) {
      appendClearedProviderRateLimit(
        input, run, eligibility.providerLimitReset.state,
        eligibility.providerLimitReset.reason,
        eligibility.providerLimitReset.decisionId
      );
    }
    emit(input, 'run.lease_claimed', '已领取执行租约', {generation:receipt.generation});
    return {
      ...receipt,
      ...(eligibility.providerLimitReset ? {
        rateLimitReset: true,
        rateLimitDecisionId: eligibility.providerLimitReset.decisionId
      } : {})
    };
  });

  const fenced = LAUNCH_COMMAND_FIELDS;
  const clearLease = {lease_owner:null, lease_expires_at:null};
  function renewRunLease(input) {
    return runTransaction(() => {
      scope(input, 'actor runId expectedGeneration ttlSeconds');
      const row = load(input);
      assertLease(input, row, ['claimed','starting','running']);
      if (row.dispatch.status === 'running'
          && !['running','waiting_input'].includes(row.run.state)) {
        conflict('RUN_NOT_ACTIVE', 'Run 当前阶段不允许续租');
      }
      const proposed = expiry(row.now,input);
      return change(row, {last_heartbeat_at:row.now,
        lease_expires_at:proposed > row.run.lease_expires_at ? proposed : row.run.lease_expires_at}, row.dispatch.status);
    });
  }

  function requeue(input, row, expired) {
    const receipt = change(row, {...clearLease, worker_id:null}, 'queued');
    emit(input, expired ? 'run.lease_expired' : 'run.lease_released', '启动前租约结束，重新排队',
      {generation:receipt.generation, previousOwner:row.run.lease_owner});
    return receipt;
  }

  const releaseRunLease = command('release', fenced, (input,row) => {
    assertLease(input,row,['claimed']);
    return requeue(input,row,false);
  });

  const cancelQueuedDispatch = command('cancel', 'runId expectedVersion', (input,row) => {
    if (row.dispatch?.status !== 'queued' || row.run.version !== integer(input.expectedVersion,'expectedVersion')) {
      conflict('DISPATCH_CONFLICT', '只能取消当前版本的待领取记录');
    }
    const receipt = change(row,{state:'cancelled',ended_at:row.now},'closed');
    emit(input,'run.cancelled','取消待领取记录',{});
    return receipt;
  });

  const cancelPendingRun = command('cancel-pending', 'runId expectedVersion', (input,row) => {
    const {run,dispatch,now} = row;
    if (dispatch || run.state !== 'pending'
        || run.version !== integer(input.expectedVersion,'expectedVersion')) {
      conflict('DISPATCH_CONFLICT', '只能按版本取消尚未入队的 pending Run');
    }
    const receipt = change(row,{
      state:'cancelled',ended_at:now,failure_code:'RUN_CANCELLED',
      failure_summary:'取消尚未入队的 Attempt'
    },'closed');
    emit(input,'run.cancelled','取消尚未入队的 Attempt',{priorStatus:'pending',confirmed:true});
    return receipt;
  });

  const cancelClaimedRun = command('cancel-claimed',
    'runId expectedVersion expectedGeneration', (input,row) => {
      const {run,dispatch,now} = row;
      const version = integer(input.expectedVersion,'expectedVersion');
      const generation = integer(input.expectedGeneration,'expectedGeneration',0);
      if (dispatch?.status !== 'claimed' || run.state !== 'dispatching'
          || run.version !== version || run.lease_generation !== generation) {
        conflict('DISPATCH_CONFLICT', '只能取消版本与代际一致的 claimed Run');
      }
      if (run.lease_owner !== input.actor || !run.lease_expires_at
          || run.lease_expires_at <= now) {
        conflict('RUN_LEASE_NOT_HELD','claimed Run 只能由有效租约持有人取消');
      }
      if (run.version >= Number.MAX_SAFE_INTEGER) conflict('RUN_VERSION_EXHAUSTED','Run 版本已达上限');
      const updated = db.prepare(`UPDATE agent_runs
        SET state='cancelled',version=version+1,updated_at=?,ended_at=?,
          lease_owner=NULL,lease_expires_at=NULL,worker_id=NULL,
          failure_code='RUN_CANCELLED',failure_summary='取消尚未发出启动许可的 Attempt'
        WHERE project_id=? AND mission_id=? AND id=? AND version=?
          AND state='dispatching' AND lease_generation=? AND lease_owner IS NOT NULL
          AND lease_owner=? AND lease_expires_at IS NOT NULL AND lease_expires_at>?
        RETURNING version`).get(
        now,now,run.project_id,run.mission_id,run.id,version,generation,
        input.actor,now);
      if (!updated) conflict('RUN_VERSION_CONFLICT','Run 状态或版本已变化');
      const movedToQueue = db.prepare(`UPDATE run_dispatches
        SET status='queued',updated_at=? WHERE run_id=? AND status='claimed'`).run(now,run.id);
      if (movedToQueue.changes !== 1) conflict('DISPATCH_CONFLICT','claimed 派发状态已变化');
      const closed = db.prepare(`UPDATE run_dispatches
        SET status='closed',updated_at=? WHERE run_id=? AND status='queued'`).run(now,run.id);
      if (closed.changes !== 1) conflict('DISPATCH_CONFLICT','queued 派发状态已变化');
      const receipt = {
        runId:run.id,status:'closed',version:updated.version,
        generation:run.lease_generation,expiresAt:null
      };
      emit(input,'run.cancel.confirmed','已确认取消尚未发出许可的 Attempt',
        {generation:run.lease_generation,priorStatus:'claimed',confirmed:true});
      return receipt;
    });

  const cancelRunLifecycle = command('cancel-flow',
    'runId expectedGeneration expectedVersion leaseOwnerOnly pendingManagerOnly', (input,row) => {
      const {run,dispatch,now} = row;
      const expectedVersion = input.expectedVersion == null
        ? null : integer(input.expectedVersion,'expectedVersion');
      const expectedGeneration = input.expectedGeneration == null
        ? null : integer(input.expectedGeneration,'expectedGeneration',0);
      const leaseOwnerOnly = input.leaseOwnerOnly === true;
      const pendingManagerOnly = input.pendingManagerOnly === true;
      if (leaseOwnerOnly && dispatch
          && ['claimed','starting','running'].includes(dispatch.status)
          && run.lease_owner !== input.actor) {
        fail(403,'PERMISSION_DENIED','只有当前 Run 租约持有人可以取消该活动尝试');
      }
      if (!dispatch) {
        if (run.state === 'pending' && pendingManagerOnly) {
          fail(403,'PERMISSION_DENIED','无派发 pending Run 只能由 manager/admin 取消');
        }
        if (['completed','failed','cancelled','rejected'].includes(run.state)) {
          conflict('RUN_ALREADY_TERMINAL','Run 已结束，不能再次取消');
        }
        if (run.state !== 'pending' || expectedVersion === null || run.version !== expectedVersion) {
          conflict('DISPATCH_CONFLICT','只能按版本取消尚未入队的 pending Run');
        }
        const receipt = change(row,{
          state:'cancelled',ended_at:now,failure_code:'RUN_CANCELLED',
          failure_summary:'取消尚未入队的 Attempt'
        },'closed');
        emit(input,'run.cancelled','取消尚未入队的 Attempt',{priorStatus:'pending',confirmed:true});
        return receipt;
      }
      if (dispatch.status === 'queued') {
        if (expectedVersion === null || run.version !== expectedVersion) {
          conflict('DISPATCH_CONFLICT','排队 Run 取消需要匹配的版本');
        }
        const receipt = change(row,{state:'cancelled',ended_at:now},'closed');
        emit(input,'run.cancelled','取消待领取记录',{confirmed:true,priorStatus:'queued'});
        return receipt;
      }
      if (dispatch.status === 'claimed') {
        if (expectedVersion === null || expectedGeneration === null
            || run.version !== expectedVersion || run.lease_generation !== expectedGeneration) {
          conflict('DISPATCH_CONFLICT','claimed Run 取消需要匹配的版本与租约代际');
        }
        if (leaseOwnerOnly && (!run.lease_expires_at || run.lease_expires_at <= now)) {
          conflict('RUN_LEASE_NOT_HELD','claimed Run 租约已过期，必须走恢复路径');
        }
        if (run.version >= Number.MAX_SAFE_INTEGER) {
          conflict('RUN_VERSION_EXHAUSTED','Run 版本已达上限');
        }
        const updated = db.prepare(`UPDATE agent_runs
          SET state='cancelled',version=version+1,updated_at=?,ended_at=?,
            lease_owner=NULL,lease_expires_at=NULL,worker_id=NULL,
            failure_code='RUN_CANCELLED',failure_summary='取消尚未发出启动许可的 Attempt'
          WHERE project_id=? AND mission_id=? AND id=? AND version=?
            AND state='dispatching' AND lease_generation=?
            AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
          RETURNING version`).get(
          now,now,run.project_id,run.mission_id,run.id,run.version,run.lease_generation);
        if (!updated) conflict('RUN_VERSION_CONFLICT','Run 状态或版本已变化');
        const movedToQueue = db.prepare(`UPDATE run_dispatches
          SET status='queued',updated_at=? WHERE run_id=? AND status='claimed'`).run(now,run.id);
        if (movedToQueue.changes !== 1) conflict('DISPATCH_CONFLICT','claimed 派发状态已变化');
        const closed = db.prepare(`UPDATE run_dispatches
          SET status='closed',updated_at=? WHERE run_id=? AND status='queued'`).run(now,run.id);
        if (closed.changes !== 1) conflict('DISPATCH_CONFLICT','queued 派发状态已变化');
        const receipt = {
          runId:run.id,status:'closed',version:updated.version,
          generation:run.lease_generation,expiresAt:null
        };
        emit(input,'run.cancel.confirmed','已确认取消尚未发出许可的 Attempt',
          {generation:run.lease_generation,priorStatus:'claimed',confirmed:true});
        return receipt;
      }
      if (!['starting','running'].includes(dispatch.status)
          || (dispatch.status === 'starting' && run.state !== 'dispatching')
          || (dispatch.status === 'running'
            && !['running','waiting_input'].includes(run.state))) {
        conflict('RUN_ALREADY_TERMINAL','Run 已结束或当前状态不能取消');
      }
      if (expectedGeneration === null || expectedGeneration !== run.lease_generation
          || !run.lease_owner || !run.lease_expires_at || run.lease_expires_at <= now) {
        conflict('RUN_RECOVERY_REQUIRED',
          '活动 Run 的租约已过期或代际不一致，不能继续发出在线取消请求');
      }
      if (cancellationRequested(row)) {
        return {
          runId:run.id,status:'cancel_requested',version:run.version,
          generation:run.lease_generation,expiresAt:run.lease_expires_at,
          phase:dispatch.status,confirmed:false,reused:true
        };
      }
      emit(input,'run.cancel.requested','已记录取消请求，等待确认执行停止',
        {generation:run.lease_generation,phase:dispatch.status,runState:run.state});
      return {
        runId:run.id,status:'cancel_requested',version:run.version,
        generation:run.lease_generation,expiresAt:run.lease_expires_at,
        phase:dispatch.status,confirmed:false
      };
    });

  function inspectRunLaunchAction(input, { requireClaimed = false } = {}) {
    // Reject a durable command collision before checking or mutating any
    // Provider-cycle fact. This read-only pass is safe to use on ordinary
    // boundaries that do not need to consume a newly approved recovery.
    const previous = assertRunLaunchCommandAvailable(input);
    if (previous && requireClaimed) {
      // A matching receipt means another invocation has already completed
      // this command. A collision was rejected above. Either way, this
      // invocation may not consume an approval or repeat the external action.
      conflict('RUN_LEASE_NOT_HELD', '启动命令已由另一调用完成');
    }
    const row = load(input);
    assertLease(
      input,
      row,
      requireClaimed ? ['claimed'] : ['claimed', 'starting']
    );
    if (cancellationRequested(row)) {
      conflict('RUN_CANCELLATION_REQUESTED', 'Run 已收到取消请求，不能继续启动');
    }
    const eligibility = checkEligibility(row.run, {
      reserveSlot: true,
      stage: 'launch-action'
    });
    assertRunBudgetCurrent(row.run);
    return {
      row,
      eligibility,
      rateLimit: eligibility.providerLimitState
    };
  }

  function consumeProviderRateLimitRecoveryForLaunch(
    input, { requireClaimed = false } = {}
  ) {
    const initial = inspectRunLaunchAction(input, { requireClaimed });
    if (!initial.eligibility.providerLimitReset) {
      return {
        runId: initial.row.run.id,
        consumed: false,
        decisionId: null,
        rateLimit: initial.rateLimit,
        rateLimitCycleRevision: providerRateLimitCycleRevision(
          initial.rateLimit
        ),
        dispatchStatus: initial.row.dispatch.status
      };
    }
    return runTransaction(() => {
      // Only a boundary that may consume an approval takes the write lock.
      // Re-read every mutable fact under BEGIN IMMEDIATE before appending the
      // one cleared event; concurrent consumers re-evaluate current facts.
      const current = inspectRunLaunchAction(input, { requireClaimed });
      if (!current.eligibility.providerLimitReset) {
        return {
          runId: current.row.run.id,
          consumed: false,
          decisionId: null,
          rateLimit: current.rateLimit,
          rateLimitCycleRevision: providerRateLimitCycleRevision(
            current.rateLimit
          ),
          dispatchStatus: current.row.dispatch.status
        };
      }
      const cleared = appendClearedProviderRateLimit(
        input,
        current.row.run,
        current.eligibility.providerLimitReset.state,
        current.eligibility.providerLimitReset.reason,
        current.eligibility.providerLimitReset.decisionId
      );
      return {
        runId: current.row.run.id,
        consumed: true,
        decisionId: current.eligibility.providerLimitReset.decisionId,
        rateLimit: cleared,
        rateLimitCycleRevision: cleared.revision,
        dispatchStatus: current.row.dispatch.status
      };
    });
  }

  const beginRunLaunch = command('launch', fenced, (input,row) => {
    assertLease(input,row,['claimed']);
    if (budget) {
      const context = input[BUDGET_LAUNCH_CONTEXT];
      if (context) {
        budget.reserveBudgetCallInTransaction({
          ...context, projectId:row.run.project_id,
          missionId:row.run.mission_id, runId:row.run.id,
          kind:'execution'
        });
      } else {
        budget.authorizeExecutionPermitInTransaction({
          projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id
        });
      }
    }
    const eligibility = checkEligibility(
      row.run, { reserveSlot: true, stage: 'launch' }
    );
    assertRunBudgetCurrent(row.run);
    let providerLimitReset = null;
    if (eligibility.providerLimitReset) {
      providerLimitReset = appendClearedProviderRateLimit(
        input,
        row.run,
        eligibility.providerLimitReset.state,
        eligibility.providerLimitReset.reason,
        eligibility.providerLimitReset.decisionId
      );
    }
    const receipt = change(row,{state:'dispatching'},'starting');
    emit(input,'run.launch_requested','已记录启动意图，尚未确认进程启动',{generation:receipt.generation});
    return {
      ...receipt,
      ...(providerLimitReset ? {
        rateLimitReset: true,
        rateLimitDecisionId: eligibility.providerLimitReset.decisionId,
        rateLimit: providerLimitReset
      } : {})
    };
  });

  const rateLimitDeferFields = fenced
    + ' preflightStartedAt preflightRateLimitCycleRevision baseDelaySeconds'
    + ' maxDelaySeconds maxAttempts failureCode failureSummary'
    + ' preflightInvocationId';
  const SETTLEMENT_ELIGIBILITY_ERROR_CODES = new Set([
    ...ELIGIBILITY_ERROR_CODES,
    'BUDGET_EXHAUSTED',
    'BUDGET_CONTINUATION_REQUIRED',
    'BUDGET_CONTINUATION_STALE',
    'RUN_CANCELLATION_REQUESTED'
  ]);

  function snapshotSettlementReceipt(row, observation) {
    return {
      runId: row.run.id,
      status: row.dispatch?.status ?? null,
      version: row.run.version,
      generation: row.run.lease_generation,
      requestGeneration: observation.expectedGeneration,
      observedGeneration: row.run.lease_generation,
      expiresAt: row.run.lease_expires_at,
      runState: row.run.state
    };
  }

  function claimMayRequeueAfterObservation(row, observation) {
    if (row.dispatch?.status !== 'claimed'
        || row.run.state !== 'dispatching'
        || row.run.lease_owner !== observation.actor
        || row.run.lease_generation !== observation.expectedGeneration
        || !row.run.lease_expires_at
        || row.run.lease_expires_at <= row.now
        || cancellationRequested(row)) {
      return false;
    }
    try {
      // Settlement itself supplies the Provider limit. All other current
      // authority still has to hold before this call may change the Run to
      // queued; otherwise only the observed Provider effect is reconciled.
      checkEligibility(row.run, {
        reserveSlot: true,
        stage: 'rate-limit-defer',
        includeProviderLimit: false
      });
      assertRunBudgetCurrent(row.run);
      if (budget) budget.assertBudgetRunForClaimInTransaction({
        projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id,
        consume:false
      });
      return true;
    } catch (error) {
      if (SETTLEMENT_ELIGIBILITY_ERROR_CODES.has(error?.code)) return false;
      throw error;
    }
  }

  function rateLimitSettlementReceipt(input, row, observation, canRequeue) {
    if (!canRequeue) {
      return {
        receipt: snapshotSettlementReceipt(row, observation),
        queued: false,
        dispatchStatus: row.dispatch?.status ?? null
      };
    }
    const receipt = change(
      row, { ...clearLease, worker_id: null }, 'queued'
    );
    return {
      receipt: {
        ...receipt,
        requestGeneration: observation.expectedGeneration,
        observedGeneration: receipt.generation,
        runState: row.run.state
      },
      queued: true,
      dispatchStatus: 'queued'
    };
  }

  function emitRateLimitObservation(
    input, row, observation, settled, rateLimit, {
      incremented,
      staleCycle = false,
      decisionId = null,
      observedDecisionId = null,
      decisionConflict = false
    } = {}
  ) {
    const eventType = settled.queued
      ? 'run.rate_limited'
      : RATE_LIMIT_OBSERVATION_EVENT;
    const summary = settled.queued
      ? (staleCycle
        ? '跨 Provider 周期的迟到预检仍属于当前有效领取，已真实回队'
        : incremented
          ? 'Adapter 预检触发限流，Run 回队并持久化限制'
          : '并发预检命中现有 Provider 限制，当前领取仅回队一次')
      : '已发生的 Adapter 限流只作历史对账，不改写当前 Run 状态或等待转换';
    return emit(input, eventType, summary, {
      generation: observation.expectedGeneration,
      currentGeneration: row.run.lease_generation,
      dispatchStatus: settled.dispatchStatus,
      queued: settled.queued,
      incremented,
      staleCycle,
      decisionConflict,
      decisionId,
      observedDecisionId,
      rateLimit
    });
  }

  function createExhaustedProviderDecision(
    input, row, observation, {
      decisionId,
      failureCount,
      maxAttempts,
      revision,
      policy,
      failureCode,
      failureSummary,
      waitingEvent
    }
  ) {
    const decisionContext = {
      kind: PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
      provider: row.run.provider,
      runId: row.run.id,
      attempt: row.run.attempt,
      generation: observation.expectedGeneration,
      failureCount,
      maxAttempts,
      rateLimitRevision: revision,
      policy,
      failureCode,
      failureSummary,
      predecessorDecisionId: null,
      waitingStateSequence: waitingEvent.sequence,
      waitingStateEventId: waitingEvent.id,
      waitingStateEventType: waitingEvent.type,
      manualAction: '以 outcome=approved 和 resolution.action=retry 显式授权新的自动重试周期'
    };
    const inserted = db.prepare(`INSERT INTO human_decisions
      (id,project_id,mission_id,plan_id,task_id,run_id,type,status,title,question,
       context_json,options_json,risk_level,requested_by,requested_at)
      VALUES (?,?,?,?,?,?,'clarification','pending',?,?,?,?, 'low','system:scheduler',?)`).run(
      decisionId, row.run.project_id, row.run.mission_id, row.run.plan_id,
      row.run.task_id, row.run.id,
      'Provider 限流自动重试已耗尽',
      '请核查 Provider 限流状态，并决定是否授权新的重试周期。',
      canonicalJson(decisionContext),
      canonicalJson([
        { action: 'retry', label: '授权新的有界重试周期' },
        { action: 'abort', label: '保持排队且不重试' }
      ]),
      row.now
    );
    if (inserted.changes !== 1) {
      conflict('RATE_LIMIT_DECISION_FAILED', '无法记录限流耗尽的人工决定');
    }
    appendRunEvent({
      projectId: row.run.project_id, missionId: row.run.mission_id,
      runId: row.run.id, source: 'server',
      type: 'human_decision.requested',
      summary: '记录 Provider 限流耗尽的人工决定',
      payload: {
        decisionId, type: 'clarification', status: 'pending',
        generation: observation.expectedGeneration,
        kind: 'provider_rate_limit_exhausted'
      },
      requestId: input.requestId
    });
  }

  const deferRateLimitedRunApply = (
    input, row, observation
  ) => {
    if (row.run.provider !== observation.provider
        || row.run.plan_id !== observation.planId
        || row.run.task_id !== observation.taskId
        || row.run.attempt !== observation.attempt
        || row.run.id !== observation.runId
        || row.run.project_id !== observation.projectId
        || row.run.mission_id !== observation.missionId) {
      conflict(
        'PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH',
        'Provider 限流证据与实际 Run 调用不一致'
      );
    }
    const policy = observation.policy;
    const failureCode = text(input.failureCode, 'failureCode', 128);
    const failureSummary = text(
      input.failureSummary, 'failureSummary', 1024
    );
    if (failureCode !== 'RATE_LIMITED') {
      invalid('只有受信 Adapter 的真实 RATE_LIMITED 结果可以按限流结算');
    }
    const previous = providerRateLimitState(row.run.provider);
    const currentCycleRevision = providerRateLimitCycleRevision(previous);
    const canRequeue = claimMayRequeueAfterObservation(
      row, observation
    );
    const staleCycle = observation.cycleRevision !== currentCycleRevision;

    if (staleCycle) {
      const decisions = previous
        ? providerRateLimitDecisions(db, previous, row.now)
        : { pending: [], effective: [], conflict: null };
      const decisionId = decisions.conflict
        ? null
        : decisions.effective[0]?.id
          ?? decisions.pending[0]?.id
          ?? decisions.blocking?.id
          ?? null;
      const settled = rateLimitSettlementReceipt(
        input, row, observation, canRequeue
      );
      const observedDecisionId = decisionId;
      emitRateLimitObservation(
        input, row, observation, settled, previous, {
          incremented: false,
          staleCycle: true,
          decisionId: settled.queued ? null : decisionId,
          observedDecisionId,
          decisionConflict: Boolean(decisions.conflict)
        }
      );
      const currentDecisions = settled.queued && previous
        ? providerRateLimitDecisions(db, previous, row.now)
        : decisions;
      const currentDecisionId = currentDecisions.effective[0]?.id
        ?? currentDecisions.pending[0]?.id
        ?? null;
      return {
        ...settled.receipt,
        rateLimited: true,
        queued: settled.queued,
        dispatchStatus: settled.dispatchStatus,
        incremented: false,
        staleCycle: true,
        decisionId: currentDecisionId,
        observedDecisionId,
        rateLimit: previous
      };
    }

    const activeIncident = previous && previous.status !== 'cleared' && (
      previous.status === 'exhausted'
      || (
        previous.status === 'cooldown'
        && (!previous.blockedUntil
          || Date.parse(previous.blockedUntil)
            > Date.parse(observation.startedAt))
      )
    );
    if (activeIncident) {
      const decisions = providerRateLimitDecisions(db, previous, row.now);
      const settled = rateLimitSettlementReceipt(
        input, row, observation, canRequeue
      );
      const decisionId = decisions.conflict
        ? null
        : decisions.effective[0]?.id
          ?? decisions.pending[0]?.id
          ?? decisions.blocking?.id
          ?? null;
      const observedDecisionId = decisionId;
      emitRateLimitObservation(
        input, row, observation, settled, previous, {
          incremented: false,
          decisionId: settled.queued ? null : decisionId,
          observedDecisionId,
          decisionConflict: Boolean(decisions.conflict)
        }
      );
      const currentDecisions = settled.queued
        ? providerRateLimitDecisions(db, previous, row.now)
        : decisions;
      const currentDecisionId = currentDecisions.effective[0]?.id
        ?? currentDecisions.pending[0]?.id
        ?? null;
      return {
        ...settled.receipt,
        rateLimited: true,
        queued: settled.queued,
        dispatchStatus: settled.dispatchStatus,
        incremented: false,
        decisionId: currentDecisionId,
        observedDecisionId,
        rateLimit: previous
      };
    }

    const priorCount = previous?.status === 'cleared'
      ? 0 : Number(previous?.failureCount ?? 0);
    const failureCount = Math.min(32, priorCount + 1);
    const exhausted = failureCount >= policy.maxAttempts;
    const delaySeconds = exhausted
      ? null
      : rateLimitDelaySeconds(failureCount, policy);
    const blockedUntil = exhausted
      ? null
      : new Date(Date.parse(row.now) + delaySeconds * 1000).toISOString();
    const revision = (Number.isSafeInteger(previous?.revision)
      ? previous.revision : 0) + 1;
    const decisionId = exhausted && canRequeue
      ? generatedId('decision') : null;
    const state = {
      schemaVersion: 1,
      revision,
      provider: row.run.provider,
      status: exhausted ? 'exhausted' : 'cooldown',
      failureCount,
      maxAttempts: policy.maxAttempts,
      baseDelaySeconds: policy.baseDelaySeconds,
      maxDelaySeconds: policy.maxDelaySeconds,
      blockedUntil,
      decisionId,
      cycleRevision: currentCycleRevision,
      reason: 'adapter_preflight_rate_limited',
      runId: row.run.id,
      projectId: row.run.project_id,
      missionId: row.run.mission_id,
      planId: row.run.plan_id,
      taskId: row.run.task_id,
      attempt: row.run.attempt,
      generation: observation.expectedGeneration,
      failureCode,
      failureSummary
    };
    const persisted = appendProviderRateLimitState(
      input, row.run, state
    );
    const settled = rateLimitSettlementReceipt(
      input, row, observation, canRequeue
    );
    const waitingEvent = emitRateLimitObservation(
      input, row, observation, settled, persisted, {
        incremented: true,
        decisionId
      }
    );
    if (decisionId !== null) {
      createExhaustedProviderDecision(input, row, observation, {
        decisionId,
        failureCount,
        maxAttempts: policy.maxAttempts,
        revision,
        policy,
        failureCode,
        failureSummary,
        waitingEvent
      });
    }
    return {
      ...settled.receipt,
      rateLimited: true,
      queued: settled.queued,
      dispatchStatus: settled.dispatchStatus,
      incremented: true,
      decisionId,
      rateLimit: persisted
    };
  };

  const deferRateLimitedRun = (input, observation) => {
    const facts = readProviderRateLimitObservation(observation);
    if (!facts) {
      invalid('Provider 限流结算缺少来自真实 Adapter 预检的受信调用证据');
    }
    const ids = scope(
      input,
      'actor runId expectedGeneration idempotencyKey requestId '
      + 'preflightStartedAt preflightRateLimitCycleRevision '
      + 'baseDelaySeconds maxDelaySeconds maxAttempts '
      + 'failureCode failureSummary'
    );
    const actor = text(input.actor, 'actor', 256);
    const expectedGeneration = integer(
      input.expectedGeneration, 'expectedGeneration'
    );
    const idempotencyKey = text(
      input.idempotencyKey, 'idempotencyKey', 256
    );
    const preflightStartedAt = text(
      input.preflightStartedAt, 'preflightStartedAt', 64
    );
    if (!Number.isFinite(Date.parse(preflightStartedAt))) {
      invalid('preflightStartedAt 必须是有效时间');
    }
    const cycleRevision = integer(
      input.preflightRateLimitCycleRevision,
      'preflightRateLimitCycleRevision', 0
    );
    const baseDelaySeconds = integer(
      input.baseDelaySeconds, 'baseDelaySeconds', 1, 86400
    );
    const maxDelaySeconds = integer(
      input.maxDelaySeconds, 'maxDelaySeconds', baseDelaySeconds, 86400
    );
    const maxAttempts = integer(
      input.maxAttempts, 'maxAttempts', 1, 32
    );
    if (ids[0] !== facts.projectId || ids[1] !== facts.missionId
        || actor !== facts.actor || input.runId !== facts.runId
        || expectedGeneration !== facts.expectedGeneration
        || idempotencyKey !== facts.idempotencyKey
        || Date.parse(preflightStartedAt) !== Date.parse(facts.startedAt)
        || cycleRevision !== facts.cycleRevision
        || baseDelaySeconds !== facts.policy.baseDelaySeconds
        || maxDelaySeconds !== facts.policy.maxDelaySeconds
        || maxAttempts !== facts.policy.maxAttempts) {
      conflict(
        'PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH',
        'Provider 限流证据的作用域、代际、周期或策略不匹配'
      );
    }
    const aliasInput = {
      ...input,
      preflightInvocationId: facts.invocationId
    };
    const aliasIdentity = commandIdentity(
      'rate-limit-defer', rateLimitDeferFields, aliasInput
    );
    const internalIdentity = {
      ids: aliasIdentity.ids,
      actor: aliasIdentity.actor,
      key: `internal:rate-limit-defer:${facts.invocationId}`,
      hash: createHash('sha256').update(canonicalJson({
        operation: 'rate-limit-defer-settlement',
        invocationId: facts.invocationId,
        projectId: facts.projectId,
        missionId: facts.missionId,
        actor: facts.actor,
        runId: facts.runId,
        generation: facts.expectedGeneration,
        idempotencyKey: facts.idempotencyKey,
        provider: facts.provider,
        planId: facts.planId,
        taskId: facts.taskId,
        attempt: facts.attempt,
        cycleRevision: facts.cycleRevision,
        startedAt: facts.startedAt,
        policy: facts.policy
      })).digest('hex')
    };
    return runTransaction(() => {
      const internalPrevious = storedExecutionCommand(internalIdentity);
      if (internalPrevious) {
        if (internalPrevious.request_hash !== internalIdentity.hash) {
          conflict(
            'PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH',
            '同一真实预检调用不能以不同输入重复结算'
          );
        }
        return {
          ...JSON.parse(internalPrevious.receipt_json),
          replayed: true,
          launchGranted: false
        };
      }
      const aliasPrevious = storedExecutionCommand(aliasIdentity);
      if (aliasPrevious?.operation === 'rate-limit-defer') {
        let receipt = null;
        try { receipt = JSON.parse(aliasPrevious.receipt_json); }
        catch { receipt = null; }
        if (receipt?.preflightInvocationId === facts.invocationId) {
          return {
            ...receipt,
            replayed: true,
            launchGranted: false
          };
        }
      }
      const row = load(input);
      const receipt = deferRateLimitedRunApply(input, row, facts);
      const storedReceipt = {
        ...receipt,
        preflightInvocationId: facts.invocationId
      };
      if (aliasPrevious === null) {
        storeExecutionCommand(
          aliasIdentity, 'rate-limit-defer', storedReceipt
        );
      } else {
        storeExecutionCommand(
          internalIdentity, 'rate-limit-defer', storedReceipt
        );
      }
      return {
        ...storedReceipt,
        replayed: false,
        launchGranted: false
      };
    });
  };

  function requeueProviderBlockedClaim(input) {
    const identity = commandIdentity('rate-limit-requeue', fenced, input);
    return runTransaction(() => {
      const previous = storedExecutionCommand(identity);
      if (previous) {
        if (previous.request_hash === identity.hash) {
          return {
            ...JSON.parse(previous.receipt_json),
            replayed: true,
            launchGranted: false
          };
        }
        const compatible = assertRunLaunchCommandAvailable(input);
        return {
          requeued: false,
          retryRequired: false,
          command: compatible,
          dispatchStatus: compatible.receipt.dispatchStatus
            ?? compatible.receipt.status
            ?? null
        };
      }
      const compatible = assertRunLaunchCommandAvailable(input);
      if (compatible) {
        return {
          requeued: false,
          retryRequired: false,
          command: compatible,
          dispatchStatus: compatible.receipt.dispatchStatus
            ?? compatible.receipt.status
            ?? null
        };
      }
      const row = load(input);
      assertLease(input, row, ['claimed']);
      if (cancellationRequested(row)) {
        conflict('RUN_CANCELLATION_REQUESTED', 'Run 已收到取消请求，不能继续启动');
      }
      // A rejected guard only stays a requeue while every hard condition and
      // the latest Provider disposition still support that transition. No
      // approval is consumed by this check.
      checkEligibility(row.run, {
        reserveSlot: true,
        stage: 'rate-limit-requeue',
        includeProviderLimit: false
      });
      if (budget) budget.assertBudgetRunForClaimInTransaction({
        projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id,
        consume:false
      });
      const state = providerRateLimitState(row.run.provider);
      const stateBlocks = state && state.status !== 'cleared'
        && !(state.status === 'cooldown'
          && state.blockedUntil
          && Date.parse(state.blockedUntil) <= Date.parse(row.now));
      if (!stateBlocks) {
        return {
          requeued: false,
          retryRequired: true,
          dispatchStatus: row.dispatch.status,
          decisionId: null,
          rateLimit: state ?? null
        };
      }
      const decisions = providerRateLimitDecisions(db, state, row.now);
      if (decisions.conflict) {
        conflict('PROVIDER_RATE_LIMIT_STATE_CONFLICT',
          'Provider 限流耗尽状态对应多个当前人工处置事实');
      }
      if (decisions.effective.length === 1) {
        return {
          requeued: false,
          retryRequired: true,
          dispatchStatus: row.dispatch.status,
          decisionId: decisions.effective[0].id,
          rateLimit: state
        };
      }
      const observedDecisionId = decisions.pending[0]?.id
        ?? decisions.blocking?.id ?? null;
      const receipt = change(row, { ...clearLease, worker_id: null }, 'queued');
      const event = emit(input, 'run.rate_limited',
        'Provider 限制仍有效，未发许可的领取已回队', {
        generation: receipt.generation,
        rateLimit: state,
        observedDecisionId,
        incremented: false
      });
      // The waiting event just written invalidates any approval bound only to
      // this claim. Re-read after it commits so the returned current ID never
      // points at the decision that this same requeue made historical.
      const current = providerRateLimitDecisions(db, state, row.now);
      const decisionId = current.effective[0]?.id
        ?? current.pending[0]?.id ?? null;
      const result = {
        ...receipt,
        requestGeneration: input.expectedGeneration,
        observedGeneration: receipt.generation,
        rateLimited: true,
        queued: true,
        requeued: true,
        retryRequired: false,
        decisionId,
        observedDecisionId,
        eventId: event.id,
        rateLimit: state,
        replayed: false,
        launchGranted: false
      };
      storeExecutionCommand(identity, 'rate-limit-requeue', result);
      return result;
    });
  }

  const createProviderRateLimitRecoveryDecision = command(
    'rate-limit-recovery-decision',
    'runId title question provider expectedRateLimitRevision options riskLevel expiresAt',
    (input, row) => {
      const provider = text(input.provider, 'provider', 256);
      const revision = integer(
        input.expectedRateLimitRevision, 'expectedRateLimitRevision', 1
      );
      if (row.run.run_type !== 'execution' || row.run.provider !== provider) {
        conflict('PROVIDER_RATE_LIMIT_RUN_MISMATCH',
          '限流恢复申请必须绑定使用当前 Provider 的 execution Run');
      }
      if (!providerRateLimitRecoveryRunIsWaiting(db, {
        projectId: row.run.project_id,
        missionId: row.run.mission_id,
        planId: row.run.plan_id,
        taskId: row.run.task_id,
        runId: row.run.id,
        provider,
        attempt: row.run.attempt,
        generation: row.run.lease_generation,
        now: row.now
      })) {
        conflict('PROVIDER_RATE_LIMIT_RUN_NOT_WAITING',
          '只有仍在排队的 Run 可以申请 Provider 限流恢复');
      }
      const state = providerRateLimitState(provider);
      if (!state || state.status !== 'exhausted') {
        conflict('PROVIDER_RATE_LIMIT_NOT_EXHAUSTED',
          '当前 Provider 不在耗尽状态，无需申请恢复');
      }
      if (state.revision !== revision) {
        conflict('RATE_LIMIT_DECISION_STALE',
          'Provider 限流状态版本已变化，请刷新后重新申请', {
            expectedRateLimitRevision: revision,
            currentRevision: state.revision
          });
      }
      const disposition = providerRateLimitDispositionChain(db, state);
      if (disposition.conflict) {
        conflict('PROVIDER_RATE_LIMIT_STATE_CONFLICT',
          'Provider 限流耗尽处置顺序不可信，拒绝创建新的决定', {
            reason: disposition.conflict
          });
      }
      const decisions = providerRateLimitDecisions(db, state, row.now);
      if (decisions.pending.length === 1) {
        conflict('PROVIDER_RATE_LIMIT_DECISION_ACTIVE',
          '当前 Provider 限流处置已有待处理决定', {
            decisionId: decisions.pending[0].id
          });
      }
      if (decisions.effective.length === 1) {
        conflict('PROVIDER_RATE_LIMIT_RECOVERY_ALREADY_AUTHORIZED',
          '当前 Provider 限流状态已有尚未消费的重试授权', {
            decisionId: decisions.effective[0].id
          });
      }
      if (decisions.blocking?.id) {
        conflict(
          disposition.tip?.status === 'approved'
            ? 'PROVIDER_RATE_LIMIT_RECOVERY_ALREADY_AUTHORIZED'
            : 'PROVIDER_RATE_LIMIT_DECISION_ACTIVE',
          disposition.tip?.status === 'approved'
            ? '当前 Provider 限流恢复批准仍被临时阻塞，不能创建替代授权'
            : '当前 Provider 限流处置仍被临时阻塞，不能被新申请替代',
          { decisionId: decisions.blocking.id }
        );
      }
      const waitingState = providerRateLimitWaitingState(db, {
        projectId: row.run.project_id,
        missionId: row.run.mission_id,
        runId: row.run.id
      });
      const options = input.options;
      const optionActions = Array.isArray(options)
        ? options.map(item => item && typeof item === 'object' ? item.action : null)
        : [];
      if (optionActions.length !== 2
          || optionActions.some(action => !['retry', 'abort'].includes(action))
          || new Set(optionActions).size !== 2) {
        invalid('Provider 限流恢复决定必须明确提供 retry 与 abort 两项动作');
      }
      const riskLevel = text(input.riskLevel, 'riskLevel', 16);
      if (!['low', 'medium', 'high', 'critical'].includes(riskLevel)) {
        invalid('riskLevel 无效');
      }
      const expiresAt = input.expiresAt == null
        ? null : text(input.expiresAt, 'expiresAt', 64);
      if (expiresAt !== null) {
        if (!Number.isFinite(Date.parse(expiresAt))
            || Date.parse(expiresAt) <= Date.parse(row.now)) {
          conflict('DECISION_ALREADY_EXPIRED',
            'Provider 限流恢复决定截止时间必须晚于当前受信时钟');
        }
      }
      if (['high', 'critical'].includes(riskLevel) && expiresAt === null) {
        invalid('高风险 Provider 限流恢复决定必须声明截止时间');
      }
      const decisionId = generatedId('decision');
      const context = {
        kind: PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND,
        provider,
        rateLimitRevision: state.revision,
        runId: row.run.id,
        attempt: row.run.attempt,
        generation: row.run.lease_generation,
        predecessorDecisionId: disposition.tip?.id ?? null,
        waitingStateSequence: waitingState?.sequence ?? 0,
        waitingStateEventId: waitingState?.eventId ?? null,
        waitingStateEventType: waitingState?.eventType ?? null,
        requestedBy: input.actor
      };
      const title = text(input.title, 'title', 512);
      const question = text(input.question, 'question', 4096);
      const inserted = db.prepare(`INSERT INTO human_decisions
        (id,project_id,mission_id,plan_id,task_id,run_id,type,status,title,question,
         context_json,options_json,risk_level,requested_by,requested_at,expires_at,
         resolution_json,resolved_by,resolved_at)
        VALUES (?,?,?,?,?,?,'clarification','pending',?,?,?,?,?,?,?,?,NULL,NULL,NULL)`).run(
        decisionId, row.run.project_id, row.run.mission_id, row.run.plan_id,
        row.run.task_id, row.run.id, title, question, canonicalJson(context),
        canonicalJson(options), riskLevel, input.actor, row.now, expiresAt
      );
      if (inserted.changes !== 1) {
        conflict('RATE_LIMIT_DECISION_FAILED',
          '无法记录 Provider 限流恢复决定');
      }
      emit(input, 'human_decision.requested',
        '为当前 Provider 限流耗尽状态申请新的有界处置', {
          decisionId,
          type: 'clarification',
          status: 'pending',
          kind: PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND,
          provider,
          rateLimitRevision: state.revision,
          generation: row.run.lease_generation
        });
      return {
        runId: row.run.id,
        decision: {
          id: decisionId,
          projectId: row.run.project_id,
          missionId: row.run.mission_id,
          planId: row.run.plan_id,
          taskId: row.run.task_id,
          runId: row.run.id,
          relatedPeerAskId: null,
          type: 'clarification',
          status: 'pending',
          title,
          question,
          context,
          options,
          riskLevel,
          requestedBy: input.actor,
          requestedAt: row.now,
          expiresAt,
          resolution: null,
          resolvedBy: null,
          resolvedAt: null,
          planBinding: null
        },
        decisionId,
        provider,
        rateLimitRevision: state.revision,
        status: 'pending'
      };
    }
  );

  const bindRunRuntimeIdentity = command('identity',
    fenced+' executorSessionId processId', (input,row) => {
      assertLease(input,row,['starting','running']);
      const session = input.executorSessionId == null
        ? null : text(input.executorSessionId,'executorSessionId',512);
      const pid = input.processId == null ? null : integer(input.processId,'processId');
      if (session === null && pid === null) {
        invalid('至少需要 Runtime Session 或进程身份之一');
      }
      if (row.run.executor_session_id && session
          && row.run.executor_session_id !== session) {
        conflict('RUN_SESSION_IDENTITY_CONFLICT','Runtime Session 与当前 Attempt 已绑定身份不一致');
      }
      if (row.run.process_id && pid && row.run.process_id !== pid) {
        conflict('RUN_PROCESS_IDENTITY_CONFLICT','进程身份与当前 Attempt 已绑定 PID 不一致');
      }
      const changes = {};
      if (!row.run.executor_session_id && session) changes.executor_session_id = session;
      if (!row.run.process_id && pid) changes.process_id = pid;
      if (Object.keys(changes).length === 0) {
        return {
          runId:row.run.id,status:row.dispatch.status,version:row.run.version,
          generation:row.run.lease_generation,expiresAt:row.run.lease_expires_at
        };
      }
      const receipt = change(row,changes,row.dispatch.status);
      emit(input,'run.identity_bound','补充记录同一 Attempt 的 Runtime 会话或进程身份',
        {generation:receipt.generation,sessionId:session,processId:pid});
      return receipt;
    });

  function admitRunExecution(input, budgetContext = null) {
    const ids = scope(
      input, 'actor runId expectedGeneration idempotencyKey requestId'
    );
    const actor = text(input.actor, 'actor', 256);
    const expectedGeneration = integer(
      input.expectedGeneration, 'expectedGeneration'
    );
    const idempotencyKey = text(
      input.idempotencyKey, 'idempotencyKey', 256
    );
    const permitIdentity = commandIdentity(
      'launch', LAUNCH_COMMAND_FIELDS, {
        projectId: ids[0],
        missionId: ids[1],
        actor,
        runId: input.runId,
        expectedGeneration,
        idempotencyKey
      }
    );
    const permit = storedExecutionCommand(permitIdentity);
    if (!permit || permit.operation !== 'launch'
        || permit.request_hash !== permitIdentity.hash) {
      conflict(
        'RUN_LAUNCH_PERMIT_MISSING',
        '执行准入缺少本次调用取得的真实启动许可'
      );
    }
    let current = inspectRunLaunchAction(input);
    assertLease(input, current.row, ['starting']);
    if (current.eligibility.providerLimitReset) {
      consumeProviderRateLimitRecoveryForLaunch(input);
      current = inspectRunLaunchAction(input);
      assertLease(input, current.row, ['starting']);
    }
    if (current.eligibility.providerLimitReset) {
      conflict(
        'PROVIDER_RATE_LIMIT_RECOVERY_NOT_CONSUMED',
        '执行准入前出现并发恢复授权，消费竞争后仍无法建立唯一执行事实'
      );
    }
    const row = current.row;
    const currentProviderState = current.rateLimit
      ?? providerRateLimitState(row.run.provider);
    let budgetCall = null;
    if (budget) {
      if (!budgetContext || budgetContext.reservedAtPermit === true) {
        budgetCall = budget.admitReservedExecutionCall({
          projectId:ids[0], missionId:ids[1], runId:row.run.id,
          actor, generation:expectedGeneration,
          timeoutSeconds:budgetContext?.timeoutSeconds
        });
      } else {
        const invocationId = budgetContext.invocationId
          || `minimap-budget:${row.run.id}:g${expectedGeneration}:execution`;
        if (!budgetContext.contract || !budgetContext.capability) {
          conflict('BUDGET_ENFORCEMENT_UNPROVEN',
            '最终执行准入缺少受信预算契约或执行器能力证据');
        }
        const requested = requestedLedgerBounds(budgetContext.contract);
        budgetCall = budget.reserveAndAdmitBudgetCall({
          projectId:ids[0], missionId:ids[1], runId:row.run.id,
          actor, expectedGeneration, invocationId, kind:'execution', requested,
          shrinkable:budgetContext.shrinkable || {},
          contract:budgetContext.contract, capability:budgetContext.capability,
          provider:row.run.provider, timeoutSeconds:budgetContext.timeoutSeconds
        });
      }
    }
    const admission = Object.freeze({});
    executionAdmissions.set(admission, Object.freeze({
      projectId: ids[0],
      missionId: ids[1],
      actor,
      runId: row.run.id,
      expectedGeneration,
      provider: row.run.provider,
      permitKey: idempotencyKey,
      permitRequestHash: permit.request_hash,
      budgetCallId: budgetCall?.id ?? null,
      budgetInvocationId: budgetCall?.invocationId ?? null,
      admittedAt: row.now,
      providerLimitState: currentProviderState ? Object.freeze({
        status: currentProviderState.status,
        revision: currentProviderState.revision,
        blockedUntil: currentProviderState.blockedUntil ?? null
      }) : null
    }));
    return admission;
  }

  function launchPermitIdentityForAdmission(admission) {
    return commandIdentity(
      'launch', LAUNCH_COMMAND_FIELDS, {
        projectId: admission.projectId,
        missionId: admission.missionId,
        actor: admission.actor,
        runId: admission.runId,
        expectedGeneration: admission.expectedGeneration,
        idempotencyKey: admission.permitKey
      }
    );
  }

  const confirmRunStarted = command('started', fenced+' executorSessionId processId', (
    input, row, executionAdmission
  ) => {
    assertLease(input,row,['starting']);
    const actor = text(input.actor, 'actor', 256);
    const session = input.executorSessionId == null ? null : text(input.executorSessionId,'executorSessionId',512);
    const pid = input.processId == null ? null : integer(input.processId,'processId');
    if (row.run.executor_session_id && session
        && row.run.executor_session_id !== session) {
      conflict('RUN_SESSION_IDENTITY_CONFLICT','Runtime Session 与当前 Attempt 已绑定身份不一致');
    }
    if (row.run.process_id && pid && row.run.process_id !== pid) {
      conflict('RUN_PROCESS_IDENTITY_CONFLICT','进程身份与当前 Attempt 已绑定 PID 不一致');
    }
    const admission = executionAdmission == null
      ? null : executionAdmissions.get(executionAdmission);
    if (executionAdmission != null && (
      !admission
      || admission.projectId !== row.run.project_id
      || admission.missionId !== row.run.mission_id
      || admission.actor !== actor
      || admission.runId !== row.run.id
      || admission.expectedGeneration !== row.run.lease_generation
      || admission.provider !== row.run.provider
    )) {
      conflict(
        'RUN_EXECUTION_ADMISSION_INVALID',
        '执行启动确认缺少与本次许可匹配的真实执行准入证据'
      );
    }
    if (admission) {
      const permit = storedExecutionCommand(
        launchPermitIdentityForAdmission(admission)
      );
      if (!permit || permit.operation !== 'launch'
          || permit.request_hash !== admission.permitRequestHash) {
        conflict(
          'RUN_EXECUTION_ADMISSION_INVALID',
          '执行准入所绑定的启动许可已失效'
        );
      }
    }
    const receipt = change(row,{
      state:'running',started_at:row.now,
      executor_session_id:row.run.executor_session_id ?? session,
      process_id:row.run.process_id ?? pid
    },'running');
    const limit = providerRateLimitState(row.run.provider);
    const observed = admission?.providerLimitState ?? null;
    let cleared = null;
    if (limit && limit.status === 'cooldown'
        && observed?.status === 'cooldown'
        && observed.revision === limit.revision
        && observed.blockedUntil === (limit.blockedUntil ?? null)
        && limit.blockedUntil
        && Date.parse(limit.blockedUntil) <= Date.parse(row.now)) {
      cleared = appendClearedProviderRateLimit(
        input, row.run, limit, 'provider_execution_confirmed'
      );
    }
    emit(input,'run.started','执行器已确认启动',
      {generation:receipt.generation,
        processId:row.run.process_id ?? pid,
        sessionId:row.run.executor_session_id ?? session,
        providerRateLimitCleared: Boolean(cleared),
        providerRateLimitClearedRevision: cleared?.revision ?? null});
    return receipt;
  });

  const bindRunLogReference = command('log-ref', fenced+' logRef', (input,row) => {
    assertLease(input,row,['starting','running']);
    let logRef;
    try { logRef = validateRelativeAgentPath(input.logRef,'logRef'); }
    catch { invalid('logRef 必须是受管目录内的相对路径'); }
    if (row.run.execution_log_ref && row.run.execution_log_ref !== logRef) {
      conflict('RUN_LOG_REFERENCE_CONFLICT','当前 Attempt 已绑定不同日志引用');
    }
    if (row.run.execution_log_ref === logRef) {
      return {
        runId:row.run.id,status:row.dispatch.status,version:row.run.version,
        generation:row.run.lease_generation,expiresAt:row.run.lease_expires_at
      };
    }
    const receipt = change(row,{execution_log_ref:logRef},row.dispatch.status);
    emit(input,'run.log_reference_bound','记录当前 Attempt 的脱敏日志引用',
      {generation:receipt.generation,logRefDigest:digestJson(logRef)});
    return receipt;
  });

  const beginRunInputWait = command('input-wait',
    fenced+' requestKey reason title question options expiresAt', (input,row) => {
      assertLease(input,row,['running']);
      if (row.run.state !== 'running' || row.dispatch.status !== 'running') {
        conflict('RUN_NOT_ACTIVE', '只有正在运行的 Attempt 可以请求输入');
      }
      if (cancellationRequested(row)) {
        conflict('RUN_CANCELLATION_REQUESTED', '取消请求已提交，不能再建立新的等待输入');
      }
      const requestKey = text(input.requestKey,'requestKey',128);
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(requestKey)) {
        invalid('requestKey 含非法字符');
      }
      const reason = text(input.reason,'reason',1024);
      const title = text(input.title,'title',512);
      const question = text(input.question,'question',4096);
      if (!Array.isArray(input.options) || input.options.length < 1 || input.options.length > 8
          || input.options.some(option => typeof option !== 'string' || !option.trim()
            || option.length > 256 || !option.isWellFormed())) {
        invalid('等待输入必须提供 1 到 8 个显式字符串选项');
      }
      const options = input.options.map(option => option.trim());
      const expiresAt = input.expiresAt == null ? null : text(input.expiresAt,'expiresAt',128);
      if (expiresAt !== null
          && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.parse(row.now))) {
        conflict('DECISION_ALREADY_EXPIRED', '等待输入截止时间必须晚于当前可信时钟');
      }
      const decisionId = generatedId('decision');
      const context = {
        kind: 'run_input',
        runId: row.run.id,
        attempt: row.run.attempt,
        generation: row.run.lease_generation,
        requestKey,
        reason
      };
      const inserted = db.prepare(`INSERT INTO human_decisions
        (id,project_id,mission_id,plan_id,task_id,run_id,type,status,title,question,
         context_json,options_json,risk_level,requested_by,requested_at,expires_at)
        VALUES (?,?,?,?,?,?,'clarification','pending',?,?,?,?,?,?,?,?)`).run(
        decisionId, row.run.project_id, row.run.mission_id, row.run.plan_id, row.run.task_id,
        row.run.id, title, question, canonicalJson(context), canonicalJson(options),
        'low', input.actor, row.now, expiresAt
      );
      if (inserted.changes !== 1) conflict('RUN_INPUT_WAIT_FAILED', '无法保存输入请求');
      const receipt = change(row,{state:'waiting_input'},'running');
      appendRunEvent({
        projectId: row.run.project_id, missionId: row.run.mission_id, runId: row.run.id,
        source: 'server', type: 'human_decision.requested', summary: '记录 Run 输入请求',
        payload: { decisionId, type: 'clarification', status: 'pending',
          generation: row.run.lease_generation, requestKey },
        requestId: input.requestId
      });
      emit(input,'run.waiting_input','Run 等待绑定的人工输入',
        {decisionId,requestKey,generation:receipt.generation});
      return {
        runId: row.run.id, status: 'waiting_input', decisionId, requestKey,
        generation: receipt.generation, version: receipt.version, expiresAt
      };
    });

  const beginRunInputDelivery = command('input-delivery',
    fenced+' decisionId deliveryId', (input,row) => {
      assertLease(input,row,['running']);
      if (row.run.state !== 'waiting_input' || row.dispatch.status !== 'running') {
        conflict('RUN_NOT_WAITING_INPUT', 'Run 当前不在等待输入阶段');
      }
      if (cancellationRequested(row)) {
        conflict('RUN_CANCELLATION_REQUESTED', 'Run 已有取消请求，不能投递输入');
      }
      const decisionId = text(input.decisionId,'decisionId',256);
      const deliveryId = text(input.deliveryId,'deliveryId',256);
      const decision = db.prepare(`SELECT * FROM human_decisions
        WHERE project_id=? AND mission_id=? AND run_id=? AND id=?
          AND type='clarification'`).get(
        row.run.project_id,row.run.mission_id,row.run.id,decisionId);
      if (!decision || decision.status !== 'approved' || !decision.resolution_json) {
        conflict('RUN_INPUT_NOT_APPROVED', '输入 Decision 尚未批准或不属于当前 Run');
      }
      let context;
      let resolution;
      try {
        context = JSON.parse(decision.context_json);
        resolution = JSON.parse(decision.resolution_json);
      } catch {
        conflict('RUN_INPUT_DECISION_INVALID', '输入 Decision 持久化内容无效');
      }
      if (context?.kind !== 'run_input' || context.runId !== row.run.id
          || context.attempt !== row.run.attempt
          || context.generation !== row.run.lease_generation
          || !Object.hasOwn(resolution,'answer')) {
        conflict('RUN_INPUT_DECISION_INVALID', '输入 Decision 与当前 Attempt/代际不一致');
      }
      const answerJson = canonicalJson(resolution.answer);
      if (Buffer.byteLength(answerJson,'utf8') > 32768) {
        conflict('RUN_INPUT_TOO_LARGE', '人工输入载荷超过 32 KiB');
      }
      const pending = db.prepare(`SELECT id FROM human_decisions
        WHERE project_id=? AND mission_id=? AND run_id=? AND status='pending'
        ORDER BY requested_at,id LIMIT 1`).get(
        row.run.project_id,row.run.mission_id,row.run.id);
      if (pending) {
        conflict('RUN_INPUT_BLOCKED', '仍有关联当前 Run 的未解决人工决定');
      }
      const priorRows = db.prepare(`SELECT payload_json FROM run_events
        WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
          AND type='run.input_delivery_requested' ORDER BY sequence`).all(
        row.run.project_id,row.run.mission_id,row.run.id);
      let prior = null;
      for (const event of priorRows) {
        let payload;
        try { payload = JSON.parse(event.payload_json); }
        catch {
          conflict('RUN_INPUT_DECISION_INVALID','历史输入投递事件内容损坏');
        }
        if (payload.decisionId === decisionId) { prior = payload; break; }
      }
      if (prior) {
        if (prior.deliveryId !== deliveryId) {
          conflict('RUN_INPUT_DELIVERY_PENDING',
            '该输入已有不可确认的投递标识，不能自动重发或替换标识');
        }
        return {
          runId: row.run.id, status: 'waiting_input', decisionId, deliveryId,
          generation: row.run.lease_generation, answerDigest: prior.answerDigest,
          reusedDelivery: true
        };
      }
      const answerDigest = digestJson(resolution.answer);
      const event = emit(input,'run.input_delivery_requested','已发出输入投递，等待适配器确认',
        {decisionId,deliveryId,answerDigest,generation:row.run.lease_generation});
      return {
        runId: row.run.id, status: 'waiting_input', decisionId, deliveryId,
        generation: row.run.lease_generation, answerDigest,
        deliveryEventId: event.id, reusedDelivery: false
      };
    });

  const confirmRunInputDelivery = command('input-delivered',
    fenced+' decisionId deliveryId', (input,row,commandContext) => {
      assertLease(input,row,['running']);
      if (row.run.state !== 'waiting_input' || row.dispatch.status !== 'running') {
        conflict('RUN_NOT_WAITING_INPUT', 'Run 已离开等待输入阶段');
      }
      if (cancellationRequested(row)) {
        conflict('RUN_CANCELLATION_REQUESTED', '取消请求已提交，不能确认输入并恢复运行');
      }
      const decisionId = text(input.decisionId,'decisionId',256);
      const deliveryId = text(input.deliveryId,'deliveryId',256);
      const deliveryRows = db.prepare(`SELECT type,payload_json FROM run_events
        WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
          AND type IN ('run.input_delivery_requested','run.input_delivered')
        ORDER BY sequence`).all(row.run.project_id,row.run.mission_id,row.run.id);
      let requested = null;
      let delivered = null;
      for (const event of deliveryRows) {
        let payload;
        try { payload = JSON.parse(event.payload_json); }
        catch {
          conflict('RUN_INPUT_DECISION_INVALID','历史输入投递事件内容损坏');
        }
        if (payload.decisionId !== decisionId || payload.deliveryId !== deliveryId) continue;
        if (event.type === 'run.input_delivery_requested') requested = payload;
        else delivered = payload;
      }
      if (!requested || delivered) {
        conflict(delivered ? 'RUN_INPUT_ALREADY_DELIVERED' : 'RUN_INPUT_DELIVERY_REQUIRED',
          '输入投递确认缺少匹配的持久投递事实');
      }
      const decision = db.prepare(`SELECT status,context_json FROM human_decisions
        WHERE project_id=? AND mission_id=? AND run_id=? AND id=?
          AND type='clarification'`).get(
        row.run.project_id,row.run.mission_id,row.run.id,decisionId);
      if (decision?.status !== 'approved') {
        conflict('RUN_INPUT_NOT_APPROVED', '输入 Decision 已失效，不能确认恢复');
      }
      let decisionContext;
      try { decisionContext = JSON.parse(decision.context_json || 'null'); }
      catch { conflict('RUN_INPUT_DECISION_INVALID','输入 Decision 内容损坏'); }
      if (decisionContext?.kind !== 'run_input' || decisionContext.runId !== row.run.id
          || decisionContext.attempt !== row.run.attempt
          || decisionContext.generation !== row.run.lease_generation) {
        conflict('RUN_INPUT_DECISION_INVALID',
          '输入 Decision 与当前 Run / Attempt / 代际不一致');
      }
      const pending = db.prepare(`SELECT 1 AS found FROM human_decisions
        WHERE project_id=? AND mission_id=? AND run_id=? AND status='pending' LIMIT 1`).get(
        row.run.project_id,row.run.mission_id,row.run.id);
      if (pending) {
        conflict('RUN_INPUT_BLOCKED','仍有关联当前 Run 的未解决人工决定');
      }
      const resumeAllowed = commandContext?.budgetResume !== false;
      const receipt = resumeAllowed
        ? change(row,{state:'running'},'running')
        : {version:row.run.version,generation:row.run.lease_generation,
          status:row.dispatch.status,runId:row.run.id,expiresAt:row.run.lease_expires_at};
      const event = emit(input,'run.input_delivered',
        resumeAllowed
          ? '适配器已确认收到绑定输入并恢复运行'
          : '适配器已确认收到绑定输入，但预算或期限不允许恢复新增消耗',
        {decisionId,deliveryId,generation:receipt.generation,
          answerDigest:requested.answerDigest,resumed:resumeAllowed,
          ...(resumeAllowed ? {} : {budgetBlocked:true,
            reason:commandContext?.budgetReason || 'BUDGET_EXHAUSTED'})});
      return {
        runId: row.run.id, status: resumeAllowed ? 'running' : 'waiting_input',
        resumed: resumeAllowed, decisionId, deliveryId,
        generation: receipt.generation, version: receipt.version, eventId: event.id
      };
    });

  const requestRunCompletion = command('completion-request',
    fenced+' completionId summary artifactIds', (input,row) => {
      assertLease(input,row,['running']);
      if (row.run.state !== 'running' || row.dispatch.status !== 'running') {
        conflict('RUN_NOT_ACTIVE', '只有运行中的 Attempt 可以提交完成请求');
      }
      if (cancellationRequested(row)) {
        conflict('RUN_CANCELLATION_REQUESTED', '取消请求已提交，不能请求完成');
      }
      const completionId = text(input.completionId,'completionId',128);
      const summary = text(input.summary,'summary',2048);
      const artifactIds = input.artifactIds === undefined ? [] : input.artifactIds;
      if (!Array.isArray(artifactIds) || artifactIds.length > 64
          || artifactIds.some(id => typeof id !== 'string' || !id || id.length > 256)
          || new Set(artifactIds).size !== artifactIds.length) {
        invalid('artifactIds 必须是有界唯一字符串数组');
      }
      for (const artifactId of artifactIds) {
        if (!db.prepare(`SELECT 1 AS found FROM artifacts
          WHERE project_id=? AND mission_id=? AND run_id=? AND id=?`).get(
          row.run.project_id,row.run.mission_id,row.run.id,artifactId)) {
          conflict('RUN_COMPLETION_ARTIFACT_INVALID',
            '完成请求引用了不属于当前 Attempt 的产物');
        }
      }
      const eventId = 'completion-' + digestJson({
        runId: row.run.id,
        generation: row.run.lease_generation,
        completionId
      }).slice(0, 48);
      let event;
      try {
        event = appendRunEvent({
          id: eventId,
          projectId: row.run.project_id,
          missionId: row.run.mission_id,
          runId: row.run.id,
          source: 'worker',
          type: 'run.completion_requested',
          summary,
          payload: {
            completionId,
            artifactIds,
            generation: row.run.lease_generation,
            actor: input.actor
          },
          requestId: input.requestId
        });
      } catch (error) {
        if (error?.code === 'EVENT_ID_CONFLICT') {
          conflict('RUN_COMPLETION_CONFLICT',
            '相同 completionId 已用于不同的完成请求内容');
        }
        throw error;
      }
      return {
        runId: row.run.id,
        status: 'running',
        completionId,
        eventId: event.id,
        artifactIds,
        generation: row.run.lease_generation,
        verificationRequired: true
      };
    });

  const recordRunLaunchFailure = command('launch-failed',
    fenced+' failureCode failureSummary', (input,row) => {
      assertLease(input,row,['starting']);
      const code = text(input.failureCode,'failureCode',128);
      const summary = text(input.failureSummary,'failureSummary',1024);
      emit(input,'run.launch_failed','启动许可已发出，但执行器未创建进程',
        {generation:row.run.lease_generation,failureCode:code,requiresRecovery:true});
      // v11 deliberately has no starting -> closed transition. After a permit
      // exists, retain the slot and recovery evidence until a human confirms
      // that no process or session survived.
      const receipt = markUncertainRow(input,row,{
        priorStatus:row.dispatch.status,generation:row.run.lease_generation,
        workerId:row.run.worker_id,processId:row.run.process_id,
        sessionId:row.run.executor_session_id,worktree:row.run.worktree_path,
        branch:row.run.branch,baseCommit:row.run.base_commit,mode:'launch_failed',
        failureCode:code
      },code,summary);
      return receipt;
    });

  const recordPreflightFailure = command('preflight-failed',
    fenced+' failureCode failureSummary', (input,row) => {
      assertLease(input,row,['claimed']);
      if (cancellationRequested(row)) {
        conflict('RUN_CANCELLATION_REQUESTED',
          'Run 已收到取消请求，启动前失败不能覆盖取消事实');
      }
      if (row.run.process_id || row.run.executor_session_id || row.run.started_at) {
        conflict('RUN_LAUNCH_EVIDENCE_CONFLICT',
          '未发许可的 claimed Run 不应已有进程或启动证据');
      }
      const code = text(input.failureCode,'failureCode',128);
      const summary = text(input.failureSummary,'failureSummary',1024);
      const queued = change(row,{
        ...clearLease,
        worker_id:null,
        state:'failed',
        ended_at:row.now,
        failure_code:code,
        failure_summary:summary
      },'queued');
      const closed = db.prepare(`UPDATE run_dispatches
        SET status='closed',updated_at=?
        WHERE run_id=? AND status='queued'`).run(row.now,row.run.id);
      if (closed.changes !== 1) {
        conflict('DISPATCH_CONFLICT','无法关闭启动前失败的派发记录');
      }
      const receipt = {...queued,status:'closed'};
      emit(input,'run.preflight_failed','启动许可前失败，关闭当前 Attempt 并等待显式处理',{
        generation:receipt.generation,
        failureCode:code
      });
      const failurePolicy = recordFailurePolicy(input,row,receipt,code);
      return {...receipt,failurePolicy};
    });

  const recordRunExit = command('exit', fenced+' exitCode', (input,row) => {
    assertLease(input,row,['running']);
    const code = input.exitCode == null
      ? null
      : integer(input.exitCode,'exitCode',-Number.MAX_SAFE_INTEGER);
    // A clean process exit still requires independent verification.
    const receipt = code === 0 || code === null
      ? change(row,{...clearLease,state:'blocked'},'exited')
      : change(row,{...clearLease,state:'failed',exit_code:code,ended_at:row.now,failure_code:'EXECUTOR_EXIT'},'closed');
    emit(input,'executor.exited','记录执行器退出结果',
      {exitCode:code,outcome:code === 0 || code === null ? 'awaiting_verification' : 'failed',
        generation:receipt.generation});
    if (code === 0 || code === null) return receipt;
    const failurePolicy = recordFailurePolicy(input,row,receipt,'EXECUTOR_EXIT');
    return {...receipt,failurePolicy};
  });

  const recordFailedRun = command('failed', fenced+' failureCode failureSummary exitCode', (input,row) => {
    assertLease(input,row,['running']);
    const code = text(input.failureCode,'failureCode',128);
    const summary = text(input.failureSummary,'failureSummary',1024);
    const exitCode = input.exitCode == null ? null
      : integer(input.exitCode,'exitCode',-Number.MAX_SAFE_INTEGER);
    const receipt = change(row,{...clearLease,state:'failed',ended_at:row.now,
      failure_code:code,failure_summary:summary,...(exitCode === null ? {} : {exit_code:exitCode})},'closed');
    emit(input,'executor.exited','记录执行器失败退出',
      {exitCode,failureCode:code,outcome:'failed',generation:receipt.generation});
    const failurePolicy = recordFailurePolicy(input,row,receipt,code);
    return {...receipt,failurePolicy};
  });

  const recordRunVerification = command('verify',
    fenced+' expectedAttempt verificationId verifierId outcome evidenceDigest evidence '
      + 'artifactChecks workspaceSummary exitEventId verificationBaseline snapshotId snapshotDigest '
      + 'verificationRunId',
    (input,row) => {
      const {run,dispatch,now} = row;
      if (run.state !== 'blocked' || dispatch?.status !== 'exited') {
        conflict('RUN_NOT_AWAITING_VERIFICATION', '只有已退出且待验证的 Attempt 可以独立验证');
      }
      if (integer(input.expectedGeneration,'expectedGeneration') !== run.lease_generation
          || integer(input.expectedAttempt,'expectedAttempt') !== run.attempt) {
        conflict('RUN_ATTEMPT_MISMATCH', '验证请求的 Attempt 或执行代际不一致');
      }
      const baseline = input.verificationBaseline;
      const baselineFields = [
        'schemaVersion','runId','runVersion','runState','attempt','generation',
        'dispatchStatus','exitEventId','artifactsDigest'
      ];
      if (!isJsonObject(baseline)
          || Object.keys(baseline).length !== baselineFields.length
          || Object.keys(baseline).some(key => !baselineFields.includes(key))
          || baseline.schemaVersion !== 1
          || typeof baseline.runId !== 'string'
          || !Number.isSafeInteger(baseline.runVersion)
          || typeof baseline.runState !== 'string'
          || !Number.isSafeInteger(baseline.attempt)
          || !Number.isSafeInteger(baseline.generation)
          || typeof baseline.dispatchStatus !== 'string'
          || typeof baseline.exitEventId !== 'string'
          || !/^[a-f0-9]{64}$/.test(baseline.artifactsDigest || '')) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID','独立验证缺少有效的服务端证据基线');
      }
      if (baseline.runId !== run.id
          || baseline.runVersion !== run.version
          || baseline.runState !== run.state
          || baseline.attempt !== run.attempt
          || baseline.generation !== run.lease_generation
          || baseline.dispatchStatus !== dispatch.status) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
          '验证回调期间 Run、Attempt、代际或派发事实已经变化');
      }
      if (!['passed','failed'].includes(input.outcome)) invalid('验证 outcome 无效');
      const verificationId = text(input.verificationId,'verificationId',256);
      const verifierId = text(input.verifierId,'verifierId',256);
      if (!isJsonObject(input.evidence) || typeof input.evidenceDigest !== 'string'
          || input.evidenceDigest !== digestJson(input.evidence)
          || Buffer.byteLength(canonicalJson(input.evidence),'utf8') > 49152) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID','独立验证证据或摘要无效');
      }
      if (!isJsonObject(input.workspaceSummary)
          || Buffer.byteLength(canonicalJson(input.workspaceSummary),'utf8') > 16384) {
        conflict('RUN_VERIFICATION_WORKSPACE_INVALID','工作区验证摘要无效');
      }
      let snapshot = null;
      if (input.snapshotId !== undefined || input.snapshotDigest !== undefined) {
        const snapshotId = text(input.snapshotId,'snapshotId',256);
        if (typeof input.snapshotDigest !== 'string'
            || !/^[a-f0-9]{64}$/.test(input.snapshotDigest)) {
          conflict('RUN_VERIFICATION_EVIDENCE_INVALID','验证快照摘要无效');
        }
        const finalSnapshots = db.prepare(`SELECT * FROM run_snapshots
          WHERE project_id=? AND mission_id=? AND run_id=?
            AND workspace_id IN (SELECT id FROM managed_worktrees
              WHERE project_id=? AND mission_id=? AND run_id=?)
            AND attempt=? AND generation=? AND phase='final'
          ORDER BY created_at,id`).all(
          run.project_id,run.mission_id,run.id,
          run.project_id,run.mission_id,run.id,run.attempt,run.lease_generation
        );
        snapshot = finalSnapshots.length === 1 ? finalSnapshots[0] : null;
        if (finalSnapshots.length > 1 || !snapshot
            || snapshot.id !== snapshotId
            || snapshot.verification_status !== 'pending'
            || snapshot.evidence_digest !== input.snapshotDigest) {
          conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
            '独立验证未绑定当前 Attempt 唯一的未决最终快照');
        }
      }
      const exitCandidate = input.exitEventId == null
        ? null
        : db.prepare(`SELECT * FROM run_events
            WHERE project_id=? AND mission_id=? AND run_id=? AND id=?`).get(
            run.project_id,run.mission_id,run.id,text(input.exitEventId,'exitEventId',256));
      const exitEvents = db.prepare(`SELECT * FROM run_events
        WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
          AND type='executor.exited' ORDER BY sequence DESC`).all(
        run.project_id,run.mission_id,run.id);
      const exitEvent = exitCandidate
        || exitEvents.find(event => {
          try {
            const payload = JSON.parse(event.payload_json);
            return payload.generation === run.lease_generation
              && payload.outcome === 'awaiting_verification';
          } catch { return false; }
        }) || null;
      if (!exitEvent || exitEvent.source !== 'server' || exitEvent.type !== 'executor.exited') {
        conflict('RUN_EXIT_EVIDENCE_REQUIRED','独立验证缺少当前 Attempt 的可信退出事件');
      }
      let exitPayload;
      try { exitPayload = JSON.parse(exitEvent.payload_json); }
      catch { conflict('RUN_EXIT_EVIDENCE_INVALID','可信退出事件损坏'); }
      if (exitPayload.generation !== run.lease_generation
          || exitPayload.outcome !== 'awaiting_verification'
          || (exitPayload.exitCode !== 0 && exitPayload.exitCode !== null)) {
        conflict('RUN_EXIT_EVIDENCE_INVALID','退出事件不属于当前 Attempt 或不是待验证退出');
      }
      if (exitEvent.id !== baseline.exitEventId) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
          '验证基准未绑定当前 Attempt 的可信退出事件');
      }
      const planRow = db.prepare(`SELECT plan_json FROM mission_plans
        WHERE project_id=? AND mission_id=? AND id=?`).get(
        run.project_id,run.mission_id,run.plan_id);
      const task = taskRow([run.project_id,run.mission_id],run.task_id);
      if (!planRow || !task) conflict('RUN_VERIFICATION_PLAN_REQUIRED','验证缺少来源 Plan 或 Task');
      let plan;
      try { plan = JSON.parse(planRow.plan_json); }
      catch { conflict('RUN_VERIFICATION_PLAN_REQUIRED','来源 Plan 内容损坏'); }
      const workstream = plan.workstreams?.find(item => item?.key === task.workstream_key);
      if (!workstream) {
        conflict('RUN_VERIFICATION_PLAN_REQUIRED','来源 Workstream 不存在');
      }
      if (input.evidence.schemaVersion !== 1
          || input.evidence.verifierId !== verifierId
          || input.evidence.runId !== run.id
          || input.evidence.attempt !== run.attempt
          || input.evidence.generation !== run.lease_generation
          || input.evidence.exitEventId !== exitEvent.id
          || input.evidence.exitCode !== exitPayload.exitCode
          || input.evidence.outcome !== input.outcome
          || canonicalJson(input.evidence.artifactChecks ?? null)
            !== canonicalJson(input.artifactChecks)
          || canonicalJson(input.evidence.workspace ?? null)
            !== canonicalJson(input.workspaceSummary)) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
          '独立验证证据与当前 Run、退出事实或提交结果不一致');
      }
      const acceptanceProblem = acceptanceEvidenceProblem(
        input.evidence.acceptance,{
          requiredTests:workstream.acceptance_tests || [],
          outcome:input.outcome,
          failureReason:input.evidence.failureReason ?? null
        }
      );
      if (acceptanceProblem) {
        conflict(acceptanceProblem.code,acceptanceProblem.message);
      }
      const artifacts = db.prepare(`SELECT * FROM artifacts
        WHERE project_id=? AND mission_id=? AND run_id=? ORDER BY id`).all(
        run.project_id,run.mission_id,run.id);
      if (verificationArtifactSetDigest(artifacts) !== baseline.artifactsDigest) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
          '验证回调期间 Artifact 集合或验证状态已经变化');
      }
      if (input.outcome === 'passed'
          && artifacts.some(artifact => artifact.verification_status !== 'pending')) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
          '拟通过的验证发现 Artifact 已被提前写入非 pending 状态');
      }
      const artifactById = new Map(artifacts.map(artifact => [artifact.id,artifact]));
      if (!Array.isArray(input.artifactChecks) || input.artifactChecks.length > 64) {
        invalid('artifactChecks 必须是有界数组');
      }
      const checks = [];
      const checkedIds = new Set();
      for (const check of input.artifactChecks) {
        if (!isJsonObject(check)
            || Object.keys(check).some(key =>
              !['artifactId','passed','checksum','observedChecksum'].includes(key))
            || typeof check.artifactId !== 'string' || checkedIds.has(check.artifactId)
            || typeof check.passed !== 'boolean'
            || typeof check.checksum !== 'string'
            || !/^[a-f0-9]{64}$/.test(check.checksum)
            || (check.observedChecksum != null
              && (typeof check.observedChecksum !== 'string'
                || !/^[a-f0-9]{64}$/.test(check.observedChecksum)))) {
          invalid('artifactChecks 含畸形或重复项');
        }
        const artifact = artifactById.get(check.artifactId);
        if (!artifact || artifact.checksum !== check.checksum) {
          conflict('RUN_VERIFICATION_ARTIFACT_MISMATCH',
            '验证产物不属于当前 Attempt 或校验值不一致');
        }
        checkedIds.add(check.artifactId);
        checks.push({ ...check, artifact });
      }
      const requiredArtifacts = workstream.expected_artifacts || [];
      const requiredIds = [];
      const requiredIdSet = new Set();
      for (const required of requiredArtifacts) {
        const resolution = resolveRequiredArtifact(artifacts,required);
        if (resolution.matches.length > 1) {
          conflict('RUN_REQUIRED_ARTIFACT_AMBIGUOUS',
            `必需产物 ${required} 在当前 Attempt 中存在多个候选`);
        }
        if (resolution.invalid && input.outcome === 'passed') {
          conflict('RUN_REQUIRED_ARTIFACT_INVALID',
            `必需产物 ${required} 不是可证明的受管相对路径`);
        }
        const artifact = resolution.matches[0] || null;
        if (!artifact && input.outcome === 'passed') {
          conflict('RUN_REQUIRED_ARTIFACT_MISSING','完成验证缺少 Workstream 必需产物');
        }
        if (artifact) {
          if (!requiredIdSet.has(artifact.id)) {
            requiredIdSet.add(artifact.id);
            requiredIds.push(artifact.id);
          }
          const check = checks.find(item => item.artifactId === artifact.id);
          if (input.outcome === 'passed'
              && (!check || check.passed !== true
                || check.observedChecksum !== artifact.checksum)) {
            conflict('RUN_ARTIFACT_VERIFICATION_FAILED','必需产物未通过独立校验');
          }
        }
      }
      if (input.outcome === 'passed'
          && (input.workspaceSummary.available !== true
            || input.workspaceSummary.accepted !== true
            || !/^[a-f0-9]{64}$/.test(input.workspaceSummary.snapshotDigest || ''))) {
        conflict('RUN_WORKSPACE_VERIFICATION_FAILED','工作区不可用或独立验证未接受');
      }
      for (const check of checks) {
        const result = {
          verifierId,
          verificationId,
          evidenceDigest: input.evidenceDigest,
          checksumPassed: check.passed
        };
        const updated = db.prepare(`UPDATE artifacts
          SET verification_status=?, verified_at=?, verification_result_json=?
          WHERE project_id=? AND mission_id=? AND run_id=? AND id=?
            AND verification_status IN ('pending','verified','failed')
            AND (verified_at IS NULL OR verified_at < ?)`).run(
          check.passed ? 'verified' : 'failed', now, canonicalJson(result),
          run.project_id,run.mission_id,run.id,check.artifactId,now
        );
        if (updated.changes !== 1) {
          conflict('ARTIFACT_VERIFICATION_CONFLICT','产物验证状态已变化或验证时钟未前进');
        }
        appendRunEvent({
          projectId:run.project_id,missionId:run.mission_id,runId:run.id,
          source:'server',type:'artifact.verification_recorded',
          summary:'独立验证器记录产物校验结果',
          payload:{artifactId:check.artifactId,outcome:check.passed ? 'verified' : 'failed',
            verificationId,verifierId,evidenceDigest:input.evidenceDigest},
          requestId:input.requestId
        });
      }
      if (snapshot) {
        const verifiedSnapshot = db.prepare(`UPDATE run_snapshots SET
          verification_status=?,verification_id=?,verified_at=?
          WHERE id=? AND verification_status='pending'`).run(
          input.outcome,verificationId,now,snapshot.id
        );
        if (verifiedSnapshot.changes !== 1) {
          conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
            'Run 最终快照验证状态已变化');
        }
        appendRunEvent({
          projectId:run.project_id,missionId:run.mission_id,runId:run.id,
          source:'server',type:'run.workspace_snapshot_verified',
          summary:'独立验证结果与 Run 最终工作区快照原子绑定',
          payload:{
            snapshotId:snapshot.id,verificationId,outcome:input.outcome,
            evidenceDigest:snapshot.evidence_digest,
            deliveryState:snapshot.delivery_state,generation:run.lease_generation
          },
          requestId:input.requestId
        });
      }
      let dependencyDelivery = null;
      if (snapshot && input.outcome === 'passed'
          && snapshot.delivery_state === 'deliverable') {
        const currentTask = db.prepare(`SELECT * FROM tasks
          WHERE project_id=? AND mission_id=? AND id=? AND source_plan_id=?`).get(
          run.project_id,run.mission_id,run.task_id,run.plan_id
        );
        if (!currentTask) {
          conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
            '已交付 Run 的 Mission Task 归属已变化');
        }
        if (currentTask.lease_owner !== null
            || !['ready','in_progress'].includes(currentTask.state)) {
          conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
            '已交付 Run 对应的 Task 状态或租约不允许写入完成事实');
        }
        const taskUpdate = db.prepare(`UPDATE tasks SET
          state='done',version=version+1,updated_at=?,current_step=?
          WHERE project_id=? AND mission_id=? AND id=? AND source_plan_id=?
            AND version=? AND state=? AND lease_owner IS NULL`).run(
          now,'Workstream 执行与独立验证已完成',
          run.project_id,run.mission_id,run.task_id,run.plan_id,
          currentTask.version,currentTask.state
        );
        if (taskUpdate.changes !== 1) {
          conflict('RUN_VERIFICATION_EVIDENCE_INVALID',
            '交付 Task 在验证提交前发生变化');
        }
        const resolvedEdges = db.prepare(`UPDATE task_dependencies SET resolved_at=?
          WHERE task_id IN (
            SELECT id FROM tasks WHERE project_id=? AND mission_id=? AND source_plan_id=?
          ) AND blocked_by_task_id=? AND resolved_at IS NULL`).run(
          now,run.project_id,run.mission_id,run.plan_id,run.task_id
        ).changes;
        const dependentRows = db.prepare(`SELECT t.id,t.version FROM tasks t
          WHERE t.project_id=? AND t.mission_id=? AND t.source_plan_id=?
            AND t.state='waiting'
            AND NOT EXISTS (
              SELECT 1 FROM task_dependencies d
              WHERE d.task_id=t.id AND d.resolved_at IS NULL
            ) ORDER BY t.id`).all(run.project_id,run.mission_id,run.plan_id);
        for (const dependent of dependentRows) {
          db.prepare(`UPDATE tasks SET state='ready',version=version+1,updated_at=?,
            current_step=? WHERE project_id=? AND mission_id=? AND id=?
            AND version=? AND state='waiting'`).run(
            now,'全部前驱工作流已通过独立验证',
            run.project_id,run.mission_id,dependent.id,dependent.version
          );
        }
        db.prepare(`INSERT INTO task_events
          (id,task_id,action,actor,at,from_state,to_state,note,context_json,request_id)
          VALUES (?,?,'delivery_verified','system',?,?, 'done',?,?,?)`).run(
          generatedId('event'),run.task_id,now,currentTask.state,
          '独立验证通过且工作区快照可交付',
          canonicalJson({
            runId:run.id,snapshotId:snapshot.id,
            evidenceDigest:snapshot.evidence_digest,
            verificationId,resolvedEdges,
            readyDependentTaskIds:dependentRows.map(item => item.id)
          }),
          input.requestId ?? generatedId('request')
        );
        dependencyDelivery = {
          taskId:run.task_id,
          taskState:'done',
          resolvedEdges,
          readyDependentTaskIds:dependentRows.map(item => item.id)
        };
      }
      const changes = input.outcome === 'passed'
        ? {
          state:'completed', ended_at:now, exit_code:exitPayload.exitCode,
          workspace_summary_json:canonicalJson(input.workspaceSummary),
          ...(input.workspaceSummary.headCommit
            ? { head_commit:text(input.workspaceSummary.headCommit,'headCommit',256) } : {})
        }
        : {
          state:'failed', ended_at:now, exit_code:exitPayload.exitCode,
          failure_code:'RUN_VERIFICATION_FAILED',
          failure_summary:'独立验证未接受当前 Attempt 的执行证据',
          workspace_summary_json:canonicalJson(input.workspaceSummary)
        };
      const receipt = change(row,changes,'closed');
      const terminalEvent = appendRunEvent({
        projectId:run.project_id,missionId:run.mission_id,runId:run.id,
        source:'server',
        type:input.outcome === 'passed' ? 'run.verified' : 'run.verification_failed',
        summary:input.outcome === 'passed' ? '独立验证通过并关闭 Run' : '独立验证失败并关闭 Run',
        payload:{
          verificationId,verifierId,outcome:input.outcome,
          evidenceDigest:input.evidenceDigest,evidence:input.evidence,
          artifactIds:requiredIds,workspace:input.workspaceSummary,
          exitEventId:exitEvent.id,attempt:run.attempt,
          generation:receipt.generation
        },
        requestId:input.requestId
      });
      const failurePolicy = input.outcome === 'failed'
        ? recordFailurePolicy(input,row,receipt,'RUN_VERIFICATION_FAILED') : null;
      const finalReceipt = {
        runId:run.id, status:receipt.status, runState:changes.state,
        verificationId,verifierId,outcome:input.outcome,
        evidenceDigest:input.evidenceDigest,artifactIds:requiredIds,
        eventId:terminalEvent.id,failurePolicy,
        attempt:run.attempt,generation:receipt.generation,
        ...(snapshot ? { snapshotId:snapshot.id,
          snapshotDigest:snapshot.evidence_digest,
          snapshotVerificationStatus:input.outcome } : {}),
        ...(dependencyDelivery ? { dependencyDelivery } : {})
      };
      if (input.verificationRunId && budget) {
        budget.completeVerificationRoundInTransaction({
          verificationRunId:input.verificationRunId,
          outcome:input.outcome, receipt:finalReceipt
        });
      }
      return finalReceipt;
    });

  const requestRunCancellation = command('cancel-requested', fenced, (input,row) => {
    assertLease(input,row,['starting','running']);
    if ((row.dispatch.status === 'starting' && row.run.state !== 'dispatching')
        || (row.dispatch.status === 'running'
          && !['running','waiting_input'].includes(row.run.state))) {
      conflict('RUN_NOT_ACTIVE', 'Run 当前状态不允许请求取消');
    }
    emit(input,'run.cancel.requested','已记录取消请求，等待确认执行停止',
      {generation:row.run.lease_generation});
    return {runId:row.run.id,status:'cancel_requested',version:row.run.version,
      generation:row.run.lease_generation,expiresAt:row.run.lease_expires_at};
  });

  const confirmRunCancellation = command('cancel-confirmed', fenced, (input,row) => {
    if (row.dispatch?.status === 'starting') {
      conflict('CANCEL_CONFIRMATION_REQUIRES_RECOVERY',
        '启动许可发出后不能直接写 closed，必须保留启动事实并进入恢复核实');
    }
    assertLease(input,row,['running']);
    if (!['running','waiting_input'].includes(row.run.state)) {
      conflict('RUN_NOT_ACTIVE', 'Run 当前阶段不允许确认取消');
    }
    const pendingDecisions = db.prepare(`SELECT id,type FROM human_decisions
      WHERE project_id=? AND mission_id=? AND run_id=? AND status='pending'`).all(
      row.run.project_id,row.run.mission_id,row.run.id);
    for (const pending of pendingDecisions) {
      db.prepare(`UPDATE human_decisions
        SET status='cancelled',resolved_by=?,resolved_at=?,resolution_json=NULL
        WHERE project_id=? AND mission_id=? AND run_id=? AND id=? AND status='pending'`).run(
        input.actor,row.now,row.run.project_id,row.run.mission_id,row.run.id,pending.id);
      appendRunEvent({
        projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id,
        source:'server',type:'human_decision.resolved',summary:'取消 Run 同时关闭待处理输入',
        payload:{decisionId:pending.id,type:pending.type,status:'cancelled',
          generation:row.run.lease_generation,actor:input.actor},
        requestId:input.requestId
      });
    }
    const receipt = change(row,{...clearLease,state:'cancelled',ended_at:row.now,
      failure_code:'RUN_CANCELLED',failure_summary:'执行器已确认停止'},'closed');
    emit(input,'run.cancel.confirmed','已确认取消并停止执行',{generation:receipt.generation});
    return receipt;
  });

  // Only worker writes pass through this interface. Generic 1.4 writes are
  // restricted to runs that have not entered the dispatch lifecycle.
  function workerWrite(input, field, apply) {
    return runTransaction(() => {
      scope(input,'actor runId expectedGeneration '+field);
      const row = load(input);
      assertLease(input,row,['running']);
      if (row.run.state !== 'running') {
        conflict('RUN_NOT_ACTIVE', '等待输入或其他非运行阶段不允许普通 Worker 写入');
      }
      const data = input[field];
      if (!data || Object.getPrototypeOf(data) !== Object.prototype ||
          ['runId','missionId','projectId','createdBy','source'].some(key => Object.hasOwn(data,key))) {
        invalid('Worker 不能覆盖执行身份');
      }
      // Callers must supply stable IDs even when the first response is lost.
      text(data.id, field + '.id');
      let workerData = data;
      if (field === 'artifact') {
        const scope = artifactPermissionScope(row.run);
        if (scope) {
          if (row.run.workspace_mode === 'read_only') {
            fail(403,'PERMISSION_DENIED','只读 Run 不能登记可写产物');
          }
          authorizeTool(scope,'create_artifact','create_artifact');
          const storageKind = data.storageKind ?? 'relative_path';
          if (storageKind !== 'relative_path') {
            fail(403,'PERMISSION_DENIED',
              'opaque_ref 不能证明产物路径在当前写范围内');
          }
          const storageRef = authorizeFileAccess(scope,'write',data.storageRef);
          workerData = { ...data,storageKind:'relative_path',storageRef };
        }
      }
      if (field === 'event' && workerData.type === 'run.usage' && budget
          && input[BUDGET_USAGE_ALREADY_RECORDED] !== true) {
        budget.recordWorkerUsageInTransaction({
          projectId:input.projectId,missionId:input.missionId,runId:input.runId,
          eventId:workerData.id,usage:workerData.payload?.usage,
          actor:input.actor,generation:row.run.lease_generation
        });
      }
      return apply({...workerData,projectId:input.projectId,missionId:input.missionId,runId:input.runId,
        ...(field === 'event' ? {source:'worker'} : {createdBy:input.actor})}, true);
    });
  }

  function recoverExpiredRunLeases(input) {
    return runTransaction(() => {
      const ids = scope(input,'');
      const now = currentTime();
      const expired = db.prepare(`SELECT d.run_id FROM run_dispatches d JOIN agent_runs r ON d.run_id=r.id
        WHERE d.project_id=? AND d.mission_id=? AND d.status IN ('claimed','starting','running')
        AND (r.lease_expires_at IS NULL OR r.lease_expires_at<=?) ORDER BY d.run_id`).all(...ids,now);
      return expired.map(({run_id:runId}) => {
        const target = {...input,runId,actor:'system:recovery'};
        const row = load(target);
        const {run,dispatch} = row;
        if (dispatch.status === 'claimed' && !run.process_id && !run.executor_session_id && !run.started_at) {
          return requeue(target,row,true);
        }
        return markUncertainRow(target,row,{
          priorStatus:dispatch.status,generation:run.lease_generation,
          workerId:run.worker_id,processId:run.process_id,sessionId:run.executor_session_id,
          worktree:run.worktree_path,branch:run.branch,baseCommit:run.base_commit,mode:'lease_expired'
        },'EXECUTION_UNCERTAIN','Lease expired after launch intent');
      });
    });
  }

  function markUncertainRow(input,row,evidence,failureCode,failureSummary) {
    const pendingInputs = db.prepare(`SELECT id,type FROM human_decisions
      WHERE project_id=? AND mission_id=? AND run_id=? AND status='pending'
        AND type='clarification'`).all(
      row.run.project_id,row.run.mission_id,row.run.id);
    for (const pending of pendingInputs) {
      db.prepare(`UPDATE human_decisions
        SET status='cancelled',resolved_by='system:recovery',resolved_at=?,
          resolution_json=NULL
        WHERE project_id=? AND mission_id=? AND run_id=? AND id=? AND status='pending'`)
        .run(row.now,row.run.project_id,row.run.mission_id,row.run.id,pending.id);
      appendRunEvent({
        projectId:row.run.project_id,missionId:row.run.mission_id,runId:row.run.id,
        source:'server',type:'human_decision.resolved',
        summary:'执行结果不明时关闭失效输入请求',
        payload:{decisionId:pending.id,type:pending.type,status:'cancelled',
          generation:row.run.lease_generation,reason:'RUN_RECOVERY_REQUIRED'},
        requestId:input.requestId
      });
    }
    const decisionId = generatedId('decision');
    const recoveryEvidence = {
      ...evidence,
      failureCode,
      stopConfirmed:false
    };
    const decision = db.prepare(`INSERT INTO human_decisions
      (id,project_id,mission_id,run_id,task_id,plan_id,type,title,question,context_json,requested_by,requested_at)
      VALUES (?,?,?,?,?,?,'run_recovery','执行状态待核实','确认旧进程和会话均已停止，且工作区已保留？',?,'system:recovery',?)`)
      .run(decisionId,input.projectId,input.missionId,row.run.id,row.run.task_id,row.run.plan_id,
        canonicalJson(recoveryEvidence),row.now);
    if (decision.changes !== 1) conflict('RECOVERY_FAILED','未创建恢复决策');
    const receipt = change(row,{...clearLease,state:'blocked',failure_code:failureCode,
      failure_summary:failureSummary},'uncertain',decisionId);
    emit(input,'run.recovery_required','执行结果不明，等待人工核实',
      {decisionId,generation:receipt.generation});
    return {...receipt,decisionId};
  }

  const markRunUncertain = command('uncertain',
    fenced+' failureCode failureSummary', (input,row) => {
      assertLease(input,row,['starting','running']);
      const code = text(input.failureCode,'failureCode',128);
      const summary = text(input.failureSummary,'failureSummary',1024);
      return markUncertainRow(input,row,{
        priorStatus:row.dispatch.status,generation:row.run.lease_generation,
        workerId:row.run.worker_id,processId:row.run.process_id,
        sessionId:row.run.executor_session_id,worktree:row.run.worktree_path,
        branch:row.run.branch,baseCommit:row.run.base_commit,mode:'adapter_connection_lost'
      },code,summary);
    });

  const retireUncertainRun = command('retire','runId decisionId', (input,row) => {
    const {run,dispatch} = row;
    const decision = db.prepare(`SELECT resolution_json FROM human_decisions
      WHERE project_id=? AND mission_id=? AND run_id=? AND id=? AND type='run_recovery' AND status='approved'`)
      .get(run.project_id,run.mission_id,run.id,text(input.decisionId,'decisionId'));
    let resolution = null;
    if (decision) {
      try { resolution = JSON.parse(decision.resolution_json); }
      catch { conflict('RECOVERY_NOT_CONFIRMED','恢复决定内容损坏'); }
    }
    if (dispatch?.status !== 'uncertain' || dispatch.recovery_decision_id !== input.decisionId ||
        resolution?.stopped !== true || resolution?.workspacePreserved !== true ||
        typeof resolution.evidence !== 'string' || !resolution.evidence.trim()) {
      conflict('RECOVERY_NOT_CONFIRMED','需要已批准的停止证据和工作区保留确认');
    }
    const receipt = change(row,{state:'failed',ended_at:row.now,failure_code:'RECOVERY_RETIRED',
      failure_summary:'Stopped execution confirmed during recovery'},'closed');
    emit(input,'run.retired','已核实旧执行停止，保留本次历史',{decisionId:input.decisionId});
    return receipt;
  });

  const retryFailedRun = command('retry',
    'runId expectedGeneration expectedAttempt run binding policy policyDigest', (input,row) => {
      const previous = row.run;
      if (row.dispatch?.status !== 'closed' || previous.state !== 'failed') {
        conflict('RUN_RETRY_NOT_ALLOWED','只有已失败并关闭的 Attempt 可以显式重试');
      }
      if (integer(input.expectedGeneration,'expectedGeneration') !== previous.lease_generation
          || integer(input.expectedAttempt,'expectedAttempt') !== previous.attempt) {
        conflict('RUN_ATTEMPT_MISMATCH','Retry 请求的 Attempt 或执行代际不一致');
      }
      const ids = [previous.project_id,previous.mission_id];
      const approvedPlan = getApprovedMissionPlan(...ids);
      if (!approvedPlan || approvedPlan.id !== previous.plan_id) {
        conflict('RUN_PLAN_SUPERSEDED','任务当前批准 Plan 已变化，不能复用旧 Attempt 重试');
      }
      const latest = db.prepare(`SELECT MAX(attempt) AS attempt FROM agent_runs
        WHERE project_id=? AND mission_id=? AND logical_run_key=?`).get(
        ...ids,previous.logical_run_key);
      if (Number(latest.attempt) > Number(previous.attempt)) {
        conflict('RUN_RETRY_ALREADY_CREATED','该逻辑执行身份已有后继 Attempt');
      }
      if (Number(latest.attempt) !== Number(previous.attempt)) {
        conflict('RUN_RETRY_STATE_INVALID','逻辑执行身份的 Attempt 序列不一致');
      }
      const assessment = failureAssessment(
        previous,
        previous.failure_code,
        previous.ended_at || previous.updated_at
      );
      let humanAuthorization = null;
      if (!assessment || assessment.recommendedAction !== 'retry') {
        const policyEvent = db.prepare(`SELECT payload_json
          FROM run_events
          WHERE project_id=? AND mission_id=? AND run_id=?
            AND source='server' AND type='run.failure_policy_evaluated'
          ORDER BY sequence DESC,id DESC LIMIT 1`).get(
          previous.project_id,previous.mission_id,previous.id
        );
        let eventPayload = null;
        try {
          eventPayload = policyEvent ? JSON.parse(policyEvent.payload_json) : null;
        } catch {
          eventPayload = null;
        }
        const decision = typeof eventPayload?.decisionId === 'string'
          ? db.prepare(`SELECT * FROM human_decisions
              WHERE project_id=? AND mission_id=? AND run_id=? AND id=?
                AND type='clarification'`).get(
              previous.project_id,previous.mission_id,previous.id,
              eventPayload.decisionId
            )
          : null;
        let context = null;
        let resolution = null;
        try {
          context = decision ? JSON.parse(decision.context_json) : null;
          resolution = decision?.resolution_json
            ? JSON.parse(decision.resolution_json) : null;
        } catch {
          context = null;
          resolution = null;
        }
        if (decision?.status === 'approved'
            && context?.kind === 'run_failure_policy'
            && context.runId === previous.id
            && context.attempt === previous.attempt
            && context.generation === previous.lease_generation
            && context.failureCode === previous.failure_code
            && resolution?.action === 'retry') {
          humanAuthorization = decision.id;
        } else {
          conflict('RUN_RETRY_NOT_ALLOWED',
            '当前失败策略、副作用或预算不允许重试');
        }
      }
      if (!assessment?.retryConditions?.attemptAvailable) {
        conflict('RUN_RETRY_NOT_ALLOWED',
          '当前 Attempt 已达到批准策略允许的重试次数上限', {
            reason: 'RETRY_LIMIT_REACHED',
            attempt: previous.attempt,
            maxRetries: assessment?.maxRetries ?? null,
            maxAttempts: assessment?.maxAttempts ?? null
          });
      }
      if (assessment.earliestRetryAt
          && Date.parse(row.now) < Date.parse(assessment.earliestRetryAt)) {
        conflict('RUN_RETRY_BACKOFF_PENDING','尚未到达策略允许的最早重试时间');
      }
      if (!assessment.retryConditions?.budgetAvailable) {
        conflict('RUN_RETRY_NOT_ALLOWED',
          '逻辑累计用量或 Mission 剩余预算已用尽，普通 Retry 决定不能扩大预算', {
            reason: 'BUDGET_EXHAUSTED',
            logicalBudget: assessment.retryConditions?.logicalBudget ?? null,
            missionBudget: assessment.retryConditions?.missionBudget ?? null
          });
      }
      if (!assessment.retryConditions?.sideEffectsDenied) {
        conflict('RUN_RETRY_NOT_ALLOWED',
          '外部副作用未被证明已停止，普通 Retry 决定不能覆盖该条件', {
            reason: 'SIDE_EFFECTS_UNKNOWN'
          });
      }
      if (!isJsonObject(input.run) || !isJsonObject(input.binding) || !isJsonObject(input.policy)
          || typeof input.policyDigest !== 'string'
          || ['missionId','projectId','requestId'].some(field => Object.hasOwn(input.run,field))) {
        invalid('Retry 参数无效或包含受信字段覆盖');
      }
      const created = createAgentRun({
        ...input.run,
        projectId:previous.project_id,
        missionId:previous.mission_id,
        requestId:input.requestId,
        runType:'execution'
      });
      if (created.taskId !== previous.task_id
          || created.logicalRunKey !== previous.logical_run_key
          || Number(created.attempt) !== Number(previous.attempt) + 1) {
        conflict('RUN_RETRY_STATE_INVALID','新 Attempt 没有保持 Task 与逻辑身份');
      }
      checkEligibility(requireRun(ids, created.id), {
        reserveSlot: true,
        stage: 'retry',
        allowUnboundWorkspace: true
      });
      const task = taskRow(ids,created.taskId);
      const verified = verifyBoundExecutionPolicy({
        binding:input.binding,policy:input.policy,policyDigest:input.policyDigest
      },{run:created,approvedPlan,task});
      if (!verified.valid || input.binding.validatorVersion !== PLAN_VALIDATOR_VERSION
          || input.policyDigest !== digestJson(input.policy)) {
        conflict('RUN_EXECUTION_POLICY_INVALID',
          `Retry 有效策略与当前批准事实不一致：${verified.reason || 'validator'}`);
      }
      const policyEvent = appendRunEvent({
        projectId:previous.project_id,missionId:previous.mission_id,runId:created.id,
        source:'server',type:'run.execution_policy_bound',
        summary:'固化 Retry 对应的有效执行策略',
        payload:{binding:input.binding,policy:input.policy,policyDigest:input.policyDigest,
          lifecycleManaged:true},
        requestId:input.requestId
      });
      const retryEvent = appendRunEvent({
        projectId:previous.project_id,missionId:previous.mission_id,runId:created.id,
        source:'server',type:'run.attempt_retried',summary:'显式创建可追溯的新 Attempt',
        payload:{previousRunId:previous.id,previousAttempt:previous.attempt,
          attempt:created.attempt,logicalRunKey:created.logicalRunKey,
          previousGeneration:previous.lease_generation,
          reason:humanAuthorization ? 'HUMAN_AUTHORIZED_RETRY' : assessment.reason,
          humanDecisionId:humanAuthorization,
          policyDigest:input.policyDigest},
        requestId:input.requestId
      });
      return {
        runId:created.id,previousRunId:previous.id,attempt:created.attempt,
        version:created.version,logicalRunKey:created.logicalRunKey,
        policyEventId:policyEvent.id,retryEventId:retryEvent.id,
        previousGeneration:previous.lease_generation,policyDigest:input.policyDigest,
        failurePolicy:assessment,
        humanDecisionId:humanAuthorization
      };
    });

  function inspectRunRecovery(input) {
    const ids = scope(input,'');
    const now = currentTime();
    return db.prepare(`SELECT r.id AS runId,r.state,r.lease_generation AS generation,r.lease_expires_at AS expiresAt,
      r.executor_session_id AS sessionId,r.process_id AS processId,r.worktree_path AS worktreePath,
      d.status,d.recovery_decision_id AS decisionId
      FROM agent_runs r LEFT JOIN run_dispatches d ON d.run_id=r.id
      WHERE r.project_id=? AND r.mission_id=? AND r.state NOT IN ('completed','failed','cancelled')
      ORDER BY r.created_at,r.id`).all(...ids).map(row => {
        let action;
        if (!row.status) action = row.state === 'pending' ? 'not_queued' : 'inspect_unmanaged';
        else if (row.status === 'queued') action = 'queued';
        else if (row.status === 'uncertain') action = 'manual_review';
        else if (row.status === 'exited') action = 'verify';
        else if (row.expiresAt && row.expiresAt > now) action = 'lease_active';
        else action = row.status === 'claimed' && !row.processId && !row.sessionId ? 'requeue' : 'manual_review';
        return {...row,action};
      });
  }

  function getRunDispatch(input) {
    const ids = scope(input,'runId');
    requireRun(ids, text(input.runId,'runId'));
    const row = get(ids,input.runId);
    return row ? {
      ...row,
      recoveryDecisionId:row.recovery_decision_id ?? null
    } : null;
  }

  function recoverDispatchesOnStartup() {
    const missions = db.prepare(`SELECT DISTINCT d.project_id AS projectId,d.mission_id AS missionId
      FROM run_dispatches d JOIN agent_runs r ON r.id=d.run_id
      WHERE d.status IN ('claimed','starting','running')
      AND (r.lease_expires_at IS NULL OR r.lease_expires_at<=?)`).all(currentTime());
    return missions.flatMap(recoverExpiredRunLeases);
  }

  function listQueuedDispatches(input) {
    const ids = scope(input,'limit');
    return db.prepare(`SELECT run_id AS runId,created_at AS createdAt FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND status='queued' ORDER BY created_at,run_id LIMIT ?`)
      .all(...ids, integer(input.limit ?? 50,'limit',1,200));
  }

  function validateRunLaunchCurrent(input, { requireClaimed = false } = {}) {
    const ids = scope(input, 'actor runId expectedGeneration');
    const row = load(input);
    assertLease(
      input,
      row,
      requireClaimed ? ['claimed'] : ['claimed', 'starting']
    );
    if (cancellationRequested(row)) {
      conflict('RUN_CANCELLATION_REQUESTED', 'Run 已收到取消请求，不能继续启动');
    }
    const eligibility = checkEligibility(
      row.run, { reserveSlot: true, stage: 'launch-current' }
    );
    assertRunBudgetCurrent(row.run);
    return {
      runId: row.run.id,
      version: row.run.version,
      generation: row.run.lease_generation,
      expiresAt: row.run.lease_expires_at,
      dispatchStatus: row.dispatch.status,
      rateLimitCycleRevision: providerRateLimitCycleRevision(
        eligibility.providerLimitState
      )
    };
  }

  function listMissionProviderRateLimits(input) {
    const ids = scope(input, '');
    const now = currentTime();
    const providers = db.prepare(`SELECT DISTINCT provider FROM agent_runs
      WHERE project_id=? AND mission_id=? AND run_type='execution'
      ORDER BY provider`).all(...ids).map(row => row.provider);
    return providers.map(provider => {
      const state = providerRateLimitState(provider);
      const decisions = state ? providerRateLimitDecisions(db, state, now)
        : { pending: [], effective: [], blocking: null, conflict: null };
      const disposition = state
        ? providerRateLimitDispositionChain(db, state) : { tip: null };
      const waitingRuns = db.prepare(`SELECT r.id AS runId,
          r.plan_id AS planId,r.task_id AS taskId,
          r.attempt,r.lease_generation AS generation
        FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
        WHERE r.project_id=? AND r.mission_id=? AND r.provider=?
          AND r.run_type='execution' AND d.status IN ('queued','claimed')
        ORDER BY r.created_at,r.id`).all(...ids, provider);
      const hasWaitingRun = waitingRuns.some(run =>
        providerRateLimitRecoveryRunIsWaiting(db, {
          projectId: ids[0],
          missionId: ids[1],
          planId: run.planId,
          taskId: run.taskId,
          runId: run.runId,
          provider,
          attempt: run.attempt,
          generation: run.generation,
          now
        })
      );
      return {
        provider,
        status: state?.status ?? 'clear',
        revision: state?.revision ?? 0,
        failureCount: state?.failureCount ?? 0,
        maxAttempts: state?.maxAttempts ?? null,
        blockedUntil: state?.blockedUntil ?? null,
        decisionId: decisions.effective[0]?.id
          ?? decisions.pending[0]?.id
          ?? null,
        currentDispositionDecisionId: disposition.tip?.id ?? null,
        temporarilyBlockedDecisionId: decisions.blocking?.id ?? null,
        pendingDecisionIds: decisions.pending.map(item => item.id),
        effectiveDecisionIds: decisions.effective.map(item => item.id),
        conflict: decisions.conflict,
        recoveryAction: decisions.conflict
          ? 'audit_provider_rate_limit_decisions' : null,
        canRequestRecovery: Boolean(
          state?.status === 'exhausted'
          && !decisions.conflict
          && decisions.pending.length === 0
          && decisions.effective.length === 0
          && !decisions.blocking
          && hasWaitingRun
        )
      };
    });
  }

  function listRunRecoveryRecords(input = {}) {
    if (!isJsonObject(input)) invalid('恢复查询参数必须是对象');
    const allowed = new Set(['projectId','missionId','limit','afterRunId']);
    if (Object.keys(input).some(key => !allowed.has(key))) invalid('恢复查询包含未知字段');
    const limit = integer(input.limit ?? 100,'limit',1,200);
    const clauses = [];
    const values = [];
    if (input.projectId != null) {
      clauses.push('r.project_id=?');
      values.push(text(input.projectId,'projectId',256));
    }
    if (input.missionId != null) {
      clauses.push('r.mission_id=?');
      values.push(text(input.missionId,'missionId',256));
    }
    if (input.projectId != null && input.missionId == null
        || input.projectId == null && input.missionId != null) {
      invalid('恢复查询的 projectId 与 missionId 必须同时提供或同时省略');
    }
    if (input.afterRunId != null) {
      const after = db.prepare(`SELECT created_at,id FROM agent_runs WHERE id=?`).get(
        text(input.afterRunId,'afterRunId',256)
      );
      if (!after) invalid('恢复分页游标不存在');
      clauses.push('(r.created_at>? OR (r.created_at=? AND r.id>?))');
      values.push(after.created_at,after.created_at,after.id);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return db.prepare(`SELECT r.id,r.project_id,r.mission_id,r.task_id,r.plan_id,
      r.agent_profile_id,r.run_type,r.attempt,r.logical_run_key,r.state,r.version,
      r.created_at,r.updated_at,r.started_at,r.ended_at,r.last_heartbeat_at,
      r.exit_code,r.failure_code,r.failure_summary,r.executor_session_id,r.process_id,
      r.worker_id,r.lease_owner,r.lease_expires_at,r.lease_generation,r.workspace_mode,
      r.worktree_path,r.branch,r.base_commit,r.head_commit,r.workspace_summary_json,
      r.execution_log_ref,d.status AS dispatch_status,
      d.recovery_decision_id AS recovery_decision_id
      FROM agent_runs r LEFT JOIN run_dispatches d ON d.run_id=r.id
      ${where} ORDER BY r.created_at,r.id LIMIT ?`).all(...values,limit);
  }

  function recordRecoveryEvent(input) {
    return runTransaction(() => {
      scope(input,'runId eventType eventKey summary payload requestId');
      const runId = input.runId == null ? null : text(input.runId,'runId',256);
      if (runId) requireRun([input.projectId,input.missionId],runId);
      const eventType = text(input.eventType,'eventType',128);
      const eventKey = text(input.eventKey,'eventKey',512);
      if (!['run.recovery_observed','run.recovery.diagnostic'].includes(eventType)
          || !isJsonObject(input.payload)) {
        invalid('恢复证据类型或载荷无效');
      }
      const payloadJson = canonicalJson(input.payload);
      if (Buffer.byteLength(payloadJson,'utf8') > 49152) {
        invalid('恢复证据载荷超过 48 KiB');
      }
      const id = 'recovery-' + digestJson([eventType,eventKey]).slice(0,48);
      const prior = db.prepare(`SELECT * FROM run_events
        WHERE project_id=? AND mission_id=? AND id=?`).get(
        input.projectId,input.missionId,id);
      if (prior) return {
        id:prior.id,
        projectId:prior.project_id,
        missionId:prior.mission_id,
        runId:prior.run_id,
        runtimeAgentId:prior.runtime_agent_id,
        type:prior.type,
        source:prior.source,
        sourceRuntime:prior.source_runtime,
        summary:prior.summary,
        payload:(() => {
          try { return JSON.parse(prior.payload_json); }
          catch { conflict('RECOVERY_FAILED','已有恢复证据内容损坏'); }
        })(),
        requestId:prior.request_id,
        sequence:prior.sequence,
        createdAt:prior.created_at
      };
      return appendRunEvent({
        id,
        projectId:input.projectId,
        missionId:input.missionId,
        runId,
        source:'system',
        type:eventType,
        summary:text(input.summary,'summary',2048),
        payload:{...input.payload,eventKey},
        requestId:input.requestId ?? null
      });
    });
  }

  function recordAdapterExecutionUsage(input) {
    if (!budget) conflict('BUDGET_LEDGER_UNAVAILABLE', '当前服务实例没有预算账本');
    return runTransaction(() => {
      const ids = scope(input,'actor expectedGeneration event budget');
      const runId = text(input.runId,'runId');
      const row = load({...input,runId});
      assertLease(input,row,['running']);
      if (row.run.state !== 'running') {
        conflict('RUN_NOT_ACTIVE','只有运行中的 Attempt 可以合并结算 Adapter 用量');
      }
      const event = input.event;
      if (!isJsonObject(event) || Object.getPrototypeOf(event) !== Object.prototype
          || ['runId','missionId','projectId','createdBy','source'].some(key =>
            Object.hasOwn(event,key))
          || event.type !== 'run.usage') {
        invalid('Adapter 用量事件无效');
      }
      const budgetResult = budget.recordBudgetUsageInTransaction({
        ...input.budget,projectId:ids[0],missionId:ids[1]
      });
      const written = appendRunEvent({
        ...event,projectId:ids[0],missionId:ids[1],runId,source:'worker'
      },true);
      return { event:written, budget:budgetResult };
    });
  }

  return {
    createAgentRunOnce, bindRunWorkspaceCommand, enqueueRunDispatch, listQueuedDispatches,
    cancelQueuedDispatch,
    cancelPendingRun, cancelClaimedRun, cancelRunLifecycle,
    claimRunLease, renewRunLease, releaseRunLease, beginRunLaunch,
    admitRunExecution, bindRunRuntimeIdentity,
    getExecutionAdmission: admission => executionAdmissions.get(admission) ?? null,
    confirmRunStarted, bindRunLogReference, recordRunExit,
    recordFailedRun, recordRunLaunchFailure, recordPreflightFailure,
    requestRunCancellation, confirmRunCancellation,
    markRunUncertain, getRunDispatch,
    assertRunLaunchCommandAvailable,
    consumeProviderRateLimitRecoveryForLaunch,
    createPreparedExecutionRun, beginRunInputWait, beginRunInputDelivery,
    confirmRunInputDelivery, requestRunCompletion, recordRunVerification, retryFailedRun,
    getRunExecutionPolicy(input) {
      const ids = [input.projectId,input.missionId];
      scope(input,'runId');
      const run = requireRun(ids,text(input.runId,'runId'));
      return loadBoundExecutionPolicy(run);
    },
    validateRunDispatchEligibility(input) {
      const ids = scope(input,'runId');
      const run = requireRun(ids,text(input.runId,'runId'));
      checkEligibility(run, { reserveSlot: true, stage: 'preflight' });
      return true;
    },
    validateRunLaunchCurrent,
    assessRunDispatchEligibility(input) {
      const ids = scope(input,'runId');
      const run = requireRun(ids,text(input.runId,'runId'));
      try {
        checkEligibility(run, { reserveSlot: true, stage: 'assess' });
        return { eligible: true, code: null, message: null, details: {} };
      } catch (error) {
        if (!ELIGIBILITY_ERROR_CODES.has(error?.code)) throw error;
        return {
          eligible: false,
          code: error.code,
          message: error.message,
          details: error.details || {}
        };
      }
    },
    getExecutionCommandReceipt(input) {
      scope(input,'actor idempotencyKey');
      const row = db.prepare(`SELECT operation,receipt_json,request_hash
        FROM execution_commands
        WHERE project_id=? AND mission_id=? AND actor=? AND command_key=?`).get(
        input.projectId,input.missionId,text(input.actor,'actor',256),
        text(input.idempotencyKey,'idempotencyKey',256));
      return row ? {
        operation:row.operation,
        requestHash:row.request_hash,
        receipt:JSON.parse(row.receipt_json)
      } : null;
    },
    recordRecoveryEvent,
    listRunRecoveryRecords,
    recoverExpiredRunLeases, recoverDispatchesOnStartup, inspectRunRecovery, retireUncertainRun,
    deferRateLimitedRun, requeueProviderBlockedClaim,
    createProviderRateLimitRecoveryDecision,
    listMissionProviderRateLimits,
    appendWorkerEvent: input => workerWrite(input,'event',appendRunEvent),
    createWorkerArtifact: input => workerWrite(input,'artifact',createArtifact),
    recordAdapterExecutionUsage
  };
}
