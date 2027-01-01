import { isJsonObject } from './mission-domain.js';
import {
  PLAN_SCHEMA_VERSION, validateMissionPlan, validatePlannerProfile
} from './mission-plan-validator.js';
import {
  PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND
} from './provider-rate-limit-state.js';

const TRUSTED_CONTEXTS = new WeakSet();
const MANAGEMENT_ROLES = new Set(['owner', 'manager']);
const TRUSTED_ROLES = new Set(['owner', 'manager', 'planner', 'member', 'system']);
const RISK_LEVELS = new Set(['low', 'medium', 'high', 'critical']);

export const MISSION_TRANSITIONS = Object.freeze({
  draft: ['planning'],
  planning: ['awaiting_plan_approval', 'blocked', 'cancelled', 'failed'],
  awaiting_plan_approval: ['planning', 'running', 'blocked', 'cancelled', 'failed'],
  running: ['planning', 'blocked', 'synthesizing', 'cancelled', 'failed'],
  blocked: ['planning', 'awaiting_plan_approval', 'running', 'synthesizing', 'awaiting_review', 'cancelled', 'failed'],
  synthesizing: ['awaiting_review', 'blocked', 'cancelled', 'failed'],
  awaiting_review: ['completed', 'rejected', 'blocked', 'cancelled', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  rejected: []
});

function serviceError(code, status, message, details = {}) {
  return Object.assign(new Error(message), { code, status, details });
}

export function createTrustedMissionContext({
  actor, projectId, role = 'manager', plannerProfileId = null
}) {
  if (typeof actor !== 'string' || !actor.trim() || actor.length > 256
      || typeof projectId !== 'string' || !projectId || projectId.length > 256
      || !TRUSTED_ROLES.has(role)) {
    throw serviceError('INVALID_MISSION_CONTEXT', 400, '受信 Mission 上下文无效');
  }
  if (role === 'planner' && (typeof plannerProfileId !== 'string' || !plannerProfileId)) {
    throw serviceError('INVALID_MISSION_CONTEXT', 400, 'Planner 上下文需要 plannerProfileId');
  }
  const context = Object.freeze({ actor, projectId, role, plannerProfileId });
  TRUSTED_CONTEXTS.add(context);
  return context;
}

function requireTrusted(trusted, roles = MANAGEMENT_ROLES) {
  if (!trusted || typeof trusted !== 'object' || !TRUSTED_CONTEXTS.has(trusted)) {
    throw serviceError('PERMISSION_DENIED', 403, '缺少服务端生成的受信 Mission 上下文');
  }
  if (!roles.has(trusted.role)) {
    throw serviceError('PERMISSION_DENIED', 403, `角色 ${trusted.role} 不允许执行该 Mission 命令`);
  }
  return trusted;
}

function pick(input, allowed, required = []) {
  if (!isJsonObject(input)) throw serviceError('INVALID_MISSION_COMMAND', 400, '命令参数必须是 JSON 对象');
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key) && !required.includes(key)) {
      throw serviceError('INVALID_MISSION_COMMAND', 400, `不支持的命令字段：${key}`);
    }
  }
  return Object.fromEntries([...required, ...allowed]
    .filter((key, index, list) => list.indexOf(key) === index && Object.hasOwn(input, key))
    .map(key => [key, input[key]]));
}

function commandFields(extra = []) {
  return ['missionId', 'idempotencyKey', 'requestId', ...extra];
}

export function createMissionGovernanceService({
  repository, runtimeMatrix, reviewers = [], revisePlanner = null,
  worktreeManager = null,
  clock = () => new Date()
}) {
  if (!repository || !runtimeMatrix) throw new Error('Mission 服务需要 repository 与 runtimeMatrix');
  if (!Array.isArray(reviewers) || reviewers.length > 2) {
    throw new Error('Reviewer 注册最多 2 名');
  }
  const reviewerIds = new Set();
  for (const reviewer of reviewers) {
    if (!reviewer || typeof reviewer.id !== 'string' || !reviewer.id.trim()
        || typeof reviewer.review !== 'function' || reviewerIds.has(reviewer.id)) {
      throw new Error('Reviewer 注册必须有唯一 ID 和同步 review 函数');
    }
    reviewerIds.add(reviewer.id);
  }
  if (revisePlanner !== null && typeof revisePlanner?.revise !== 'function') {
    throw new Error('revisePlanner 必须提供同步 revise 函数');
  }

  const validate = context => validateMissionPlan({ ...context, runtimeMatrix });

  function currentIso() {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw serviceError('CLOCK_FAILURE', 500, 'Mission 服务时钟无效');
    return date.toISOString();
  }

  function invokeReviewers(context) {
    const prior = new Set(context.priorReviewerIds || []);
    const available = reviewers.filter(reviewer => !prior.has(reviewer.id))
      .slice(0, context.allowedReviewerCount);
    return available.map((reviewer) => {
      const planRecord = context.plan;
      let result;
      try {
        result = reviewer.review({
          mission: context.mission,
          project: context.project,
          charter: context.charter,
          latestCharter: context.latestCharter,
          profiles: context.profiles,
          plan: planRecord.plan,
          planRecord,
          triggers: context.triggers,
          evidence: planRecord.validationResult?.evidence ?? context.evidence
        });
      } catch (error) {
        return {
          reviewerId: reviewer.id,
          verdict: 'reject',
          findings: [{
            id: `REVIEWER_FAILURE_${reviewer.id.replace(/[^A-Za-z0-9_.:-]/g, '_')}`,
            code: 'REVIEWER_FAILED',
            severity: 'high',
            evidence: `reviewer_error:${typeof error?.code === 'string' ? error.code : 'UNKNOWN'}`,
            recommendation: '升级人工决定，不自动假定审查通过'
          }],
          evidence: {
            failed: true,
            code: typeof error?.code === 'string' ? error.code : 'REVIEWER_ERROR'
          }
        };
      }
      if (typeof result?.then === 'function') return result;
      if (!isJsonObject(result)) {
        throw serviceError('INVALID_PLAN_REVIEW', 400, `Reviewer ${reviewer.id} 没有返回结构化意见`);
      }
      if (result.reviewerId !== undefined && result.reviewerId !== reviewer.id) {
        throw serviceError('PLAN_REVIEWER_IDENTITY_MISMATCH', 403,
          'Reviewer 返回值不能伪造或覆盖注册身份');
      }
      return { ...result, reviewerId: reviewer.id };
    });
  }

  function revision(context) {
    if (!revisePlanner) return null;
    const planRecord = context.plan;
    const result = revisePlanner.revise({
      mission: context.mission,
      project: context.project,
      charter: context.charter,
      latestCharter: context.latestCharter,
      profiles: context.profiles,
      plan: planRecord.plan,
      planRecord,
      changes: context.changes,
      findingIds: context.findingIds,
      evidence: context.evidence
    });
    if (typeof result?.then === 'function') return result;
    return result;
  }

  function command(trusted, input, roles, allowed, apply) {
    requireTrusted(trusted, roles);
    const picked = pick(input, allowed);
    if (typeof picked.missionId !== 'string' || !picked.missionId) {
      throw serviceError('INVALID_MISSION_COMMAND', 400, 'missionId 为必填参数');
    }
    return apply({
      ...picked,
      projectId: trusted.projectId,
      actor: trusted.actor
    });
  }

  function createMission(trusted, input) {
    requireTrusted(trusted, MANAGEMENT_ROLES);
    const picked = pick(input, [
      'id', 'charterVersion', 'goal', 'workspaceRoot', 'baseCommit',
      'leadAgentId', 'concurrencyLimit', 'budget'
    ], ['charterVersion', 'goal', 'workspaceRoot']);
    return repository.createMission({
      ...picked,
      projectId: trusted.projectId,
      createdBy: trusted.actor
    });
  }

  function startPlanning(trusted, input) {
    if (!worktreeManager) {
      return command(trusted, input, MANAGEMENT_ROLES,
        commandFields(['reason']), repository.startMissionPlanning);
    }
    requireTrusted(trusted, MANAGEMENT_ROLES);
    const picked = pick(input, commandFields(['reason']));
    if (typeof picked.missionId !== 'string' || !picked.missionId) {
      throw serviceError('INVALID_MISSION_COMMAND', 400, 'missionId 为必填参数');
    }
    const repositoryInput = {
      ...picked,
      projectId: trusted.projectId,
      actor: trusted.actor
    };
    return (async () => {
      try {
        await worktreeManager.assertMissionRepositoryAuthorized({
          projectId: trusted.projectId,
          missionId: repositoryInput.missionId,
          action: 'start-planning'
        });
        const prior = repository.peekMissionCommand({
          operation: 'startPlanning',
          input: repositoryInput,
          actor: trusted.actor
        });
        if (prior) return prior;
        const preflight = await worktreeManager.preflightMission({
          projectId: trusted.projectId,
          missionId: repositoryInput.missionId,
          phase: 'planning'
        });
        const gate = worktreeManager.planningGate({
          preflight,
          phase: 'planning',
          actor: trusted.actor,
          idempotencyKey: repositoryInput.idempotencyKey
        });
        return repository.startMissionPlanning(repositoryInput, gate);
      } catch (error) {
        try {
          worktreeManager.recordPreflightRejection({
            projectId: trusted.projectId,
            missionId: repositoryInput.missionId,
            phase: 'planning',
            actor: trusted.actor,
            idempotencyKey: repositoryInput.idempotencyKey,
            error
          });
        } catch {
          // Preflight failure remains authoritative; audit is best effort.
        }
        throw error;
      }
    })();
  }

  function reopenPlanning(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields(['reason']), repository.reopenMissionPlanning);
  }

  function submitPlanDraft(trusted, input) {
    requireTrusted(trusted, new Set(['owner', 'manager', 'planner']));
    const picked = pick(input, commandFields([
      'schemaVersion', 'plan', 'expectedLatestVersion'
    ]), ['missionId', 'idempotencyKey', 'schemaVersion', 'plan', 'expectedLatestVersion']);
    if (picked.schemaVersion !== PLAN_SCHEMA_VERSION) {
      throw serviceError('UNSUPPORTED_PLAN_SCHEMA_VERSION', 400,
        `业务入口只支持 schema_version=${PLAN_SCHEMA_VERSION}`);
    }
    if (trusted.role === 'planner'
        && picked.plan?.planning?.planner_profile_id !== trusted.plannerProfileId) {
      throw serviceError('PERMISSION_DENIED', 403, 'Planner 只能提交其自身 Profile 的提案');
    }
    return repository.submitMissionPlanDraft({
      ...picked,
      projectId: trusted.projectId,
      actor: trusted.actor
    }, validate);
  }

  function proposePlan(trusted, { missionId, plan, expectedLatestVersion,
    idempotencyKey, requestId }) {
    return submitPlanDraft(trusted, {
      missionId, schemaVersion: PLAN_SCHEMA_VERSION, plan,
      expectedLatestVersion, idempotencyKey, requestId
    });
  }

  function reviewPlan(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields(['planId', 'expectedPlanVersion', 'expectedPlanHash']),
      value => repository.runPlanReview(value, {
        invokeReviewers,
        revisePlan: revision,
        validate
      }));
  }

  function requestPlanApproval(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields([
        'planId', 'expectedPlanVersion', 'expectedPlanHash',
        'title', 'question', 'context', 'options', 'riskLevel', 'expiresAt'
      ]), value => repository.requestPlanApproval(value, validate));
  }

  function resolvePlanApproval(trusted, input) {
    const allowed = commandFields([
      'decisionId', 'expectedPlanId', 'expectedPlanVersion', 'expectedPlanHash',
      'expectedCurrentApprovedPlanId', 'outcome', 'resolution'
    ]);
    if (!worktreeManager) {
      return command(trusted, input, MANAGEMENT_ROLES, allowed,
        value => repository.resolvePlanApprovalAndMaterialize(value, validate));
    }
    requireTrusted(trusted, MANAGEMENT_ROLES);
    const picked = pick(input, allowed);
    if (typeof picked.missionId !== 'string' || !picked.missionId) {
      throw serviceError('INVALID_MISSION_COMMAND', 400, 'missionId 为必填参数');
    }
    if (picked.outcome !== 'approved') {
      return repository.resolvePlanApprovalAndMaterialize({
        ...picked,
        projectId: trusted.projectId,
        actor: trusted.actor
      }, validate);
    }
    const repositoryInput = {
      ...picked,
      projectId: trusted.projectId,
      actor: trusted.actor
    };
    return (async () => {
      try {
        await worktreeManager.assertMissionRepositoryAuthorized({
          projectId: trusted.projectId,
          missionId: repositoryInput.missionId,
          action: 'resolve-plan-approval'
        });
        const prior = repository.peekMissionCommand({
          operation: 'resolvePlanApproval',
          input: repositoryInput,
          actor: trusted.actor
        });
        if (prior) return prior;
        const preflight = await worktreeManager.preflightMission({
          projectId: trusted.projectId,
          missionId: repositoryInput.missionId,
          phase: 'approval'
        });
        const gate = worktreeManager.planningGate({
          preflight,
          phase: 'approval',
          actor: trusted.actor,
          idempotencyKey: repositoryInput.idempotencyKey
        });
        return repository.resolvePlanApprovalAndMaterialize(
          repositoryInput, validate, gate
        );
      } catch (error) {
        try {
          worktreeManager.recordPreflightRejection({
            projectId: trusted.projectId,
            missionId: repositoryInput.missionId,
            phase: 'approval',
            actor: trusted.actor,
            idempotencyKey: repositoryInput.idempotencyKey,
            error
          });
        } catch {
          // Preflight failure remains authoritative; audit is best effort.
        }
        throw error;
      }
    })();
  }

  function blockMission(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields(['reason', 'blockerType', 'decisionId']), repository.blockMission);
  }

  function resumeMission(trusted, input) {
    if (!worktreeManager) {
      return command(trusted, input, MANAGEMENT_ROLES,
        commandFields(['reason', 'evidence']),
        value => repository.resumeMission(value, validate));
    }
    requireTrusted(trusted, MANAGEMENT_ROLES);
    const picked = pick(input, commandFields(['reason', 'evidence']));
    if (typeof picked.missionId !== 'string' || !picked.missionId) {
      throw serviceError('INVALID_MISSION_COMMAND', 400, 'missionId 为必填参数');
    }
    const repositoryInput = {
      ...picked,
      projectId: trusted.projectId,
      actor: trusted.actor
    };
    return (async () => {
      try {
        await worktreeManager.assertMissionRepositoryAuthorized({
          projectId: trusted.projectId,
          missionId: repositoryInput.missionId,
          action: 'resume-mission'
        });
        const prior = repository.peekMissionCommand({
          operation: 'resumeMission',
          input: repositoryInput,
          actor: trusted.actor
        });
        if (prior) return prior;
        const blocker = repository.getMissionResumeBlocker(
          trusted.projectId, repositoryInput.missionId
        );
        if (blocker?.blockedFrom === 'running') {
          await worktreeManager.preflightMission({
            projectId: trusted.projectId,
            missionId: repositoryInput.missionId,
            phase: 'resume'
          });
        }
        return repository.resumeMission(repositoryInput, validate, () => {
          worktreeManager.assertMissionRepositoryAuthorizationSync({
            projectId: trusted.projectId,
            missionId: repositoryInput.missionId,
            action: 'resume-mission-commit'
          });
        });
      } catch (error) {
        try {
          worktreeManager.recordPreflightRejection({
            projectId: trusted.projectId,
            missionId: repositoryInput.missionId,
            phase: 'resume',
            actor: trusted.actor,
            idempotencyKey: repositoryInput.idempotencyKey,
            error
          });
        } catch {
          // Preflight failure remains authoritative; audit is best effort.
        }
        throw error;
      }
    })();
  }

  function cancelMission(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields(['reason']), repository.cancelMission);
  }

  function failMission(trusted, input) {
    return command(trusted, input, new Set(['system']),
      commandFields(['reason', 'failureCode']), repository.failMission);
  }

  function enterSynthesis(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields(['reason']), repository.enterMissionSynthesis);
  }

  function rejectFinalMission(trusted, input) {
    return command(trusted, input, MANAGEMENT_ROLES,
      commandFields(['decisionId', 'reason']), repository.rejectFinalMission);
  }

  function expireDecisions(trusted, input) {
    return command(trusted, input, new Set(['owner', 'manager', 'system']),
      commandFields([]), repository.expireDueHumanDecisions);
  }

  function createHumanDecision(trusted, input) {
    requireTrusted(trusted, MANAGEMENT_ROLES);
    const picked = pick(input, [
      'missionId', 'planId', 'taskId', 'runId', 'relatedPeerAskId', 'type',
      'title', 'question', 'context', 'options', 'riskLevel', 'expiresAt',
      'idempotencyKey', 'requestId'
    ], ['type', 'title', 'question']);
    if (!Array.isArray(picked.options) || picked.options.length === 0 || picked.options.length > 12) {
      throw serviceError('INVALID_DECISION', 400, 'Decision 必须声明 1 到 12 个显式选项');
    }
    if (!RISK_LEVELS.has(picked.riskLevel)) {
      throw serviceError('INVALID_DECISION', 400, 'Decision 必须声明风险等级');
    }
    if (['high', 'critical'].includes(picked.riskLevel) && !picked.expiresAt) {
      throw serviceError('DECISION_DEADLINE_REQUIRED', 400, '高风险 Decision 必须声明截止时间');
    }
    if (['high', 'critical'].includes(picked.riskLevel)) {
      const deadline = Date.parse(String(picked.expiresAt));
      if (!Number.isFinite(deadline) || deadline <= Date.parse(currentIso())) {
        throw serviceError('DECISION_ALREADY_EXPIRED', 400, '高风险 Decision 截止时间必须晚于当前可信时钟');
      }
    }
    if (isJsonObject(picked.context)
        && picked.context.kind === PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND) {
      if (picked.type !== 'clarification' || !picked.missionId
          || typeof picked.runId !== 'string' || !picked.runId) {
        throw serviceError('INVALID_PROVIDER_RATE_LIMIT_RECOVERY',
          400, 'Provider 限流恢复申请必须绑定 clarification、Mission 与 Run');
      }
      const contextKeys = Object.keys(picked.context).sort();
      if (contextKeys.join(',') !== 'kind,provider,rateLimitRevision'
          || typeof picked.context.provider !== 'string'
          || !picked.context.provider.trim()
          || !Number.isSafeInteger(picked.context.rateLimitRevision)
          || picked.context.rateLimitRevision < 1) {
        throw serviceError('INVALID_PROVIDER_RATE_LIMIT_RECOVERY',
          400, 'Provider 限流恢复申请必须声明准确的 Provider 与限流版本');
      }
      const result = repository.createProviderRateLimitRecoveryDecision({
        projectId: trusted.projectId,
        missionId: picked.missionId,
        runId: picked.runId,
        actor: trusted.actor,
        idempotencyKey: picked.idempotencyKey,
        ...(picked.requestId ? { requestId: picked.requestId } : {}),
        title: picked.title,
        question: picked.question,
        provider: picked.context.provider,
        expectedRateLimitRevision: picked.context.rateLimitRevision,
        options: picked.options,
        riskLevel: picked.riskLevel,
        expiresAt: picked.expiresAt ?? null
      });
      return result.decision;
    }
    return repository.createHumanDecision({
      ...picked,
      missionId: picked.missionId ?? null,
      projectId: trusted.projectId,
      requestedBy: trusted.actor
    });
  }

  function resolveHumanDecision(trusted, input) {
    requireTrusted(trusted, MANAGEMENT_ROLES);
    const picked = pick(input, [
      'missionId', 'decisionId', 'runId', 'outcome', 'resolution',
      'idempotencyKey', 'requestId'
    ], ['decisionId', 'outcome']);
    if (!Object.hasOwn(picked, 'missionId')) {
      throw serviceError('INVALID_DECISION', 400, 'missionId 必须显式提供；项目级决策使用 null');
    }
    return repository.resolveHumanDecision({
      ...picked,
      projectId: trusted.projectId,
      resolvedBy: trusted.actor
    });
  }

  function requireBudgetLedger() {
    if (!repository.budget) {
      throw serviceError('BUDGET_LEDGER_UNAVAILABLE', 503, '当前服务实例未安装预算账本');
    }
    return repository.budget;
  }

  function budgetCommand(trusted, input, roles, allowed, required, apply) {
    requireTrusted(trusted, roles);
    const picked = pick(input, allowed, required);
    return apply({
      ...picked,
      projectId: trusted.projectId,
      actor: trusted.actor
    });
  }

  function initializeBudgetLimit(trusted, input) {
    return budgetCommand(trusted, input, MANAGEMENT_ROLES,
      ['missionId','scopeKind','scopeId','resource','targetValue','reason','currency'],
      ['scopeKind','resource','targetValue','reason'],
      value => requireBudgetLedger().initializeBudgetLimit(value));
  }

  function beginBudgetAdjustment(trusted, input) {
    return budgetCommand(trusted, input, MANAGEMENT_ROLES,
      ['missionId','scopeKind','scopeId','resource','targetValue','expectedVersion',
        'reason','expiresAt','idempotencyKey'],
      ['scopeKind','resource','targetValue','expectedVersion','reason','idempotencyKey'],
      value => requireBudgetLedger().beginBudgetAdjustment(value));
  }

  function resolveBudgetAdjustment(trusted, input) {
    return budgetCommand(trusted, input, MANAGEMENT_ROLES,
      ['decisionId','outcome','idempotencyKey'],
      ['decisionId','outcome','idempotencyKey'],
      value => requireBudgetLedger().resolveBudgetAdjustment(value));
  }

  function beginBudgetContinuation(trusted, input) {
    return budgetCommand(trusted, input, MANAGEMENT_ROLES,
      ['missionId','runId','reason','expiresAt','idempotencyKey'],
      ['missionId','runId','reason','idempotencyKey'],
      value => requireBudgetLedger().beginBudgetContinuation(value));
  }

  function resolveBudgetContinuation(trusted, input) {
    return budgetCommand(trusted, input, MANAGEMENT_ROLES,
      ['decisionId','outcome','idempotencyKey'],
      ['decisionId','outcome','idempotencyKey'],
      value => requireBudgetLedger().resolveBudgetContinuation(value));
  }

  function readMission(trusted, { missionId }) {
    requireTrusted(trusted, TRUSTED_ROLES);
    if (typeof missionId !== 'string' || !missionId) {
      throw serviceError('INVALID_MISSION_COMMAND', 400, 'missionId 无效');
    }
    const mission = repository.getMission(trusted.projectId, missionId);
    if (!mission) throw serviceError('MISSION_NOT_FOUND', 404, 'Mission 不存在');
    return {
      mission,
      plans: repository.listMissionPlans(trusted.projectId, missionId),
      approvedPlan: repository.getApprovedMissionPlan(trusted.projectId, missionId),
      decisions: repository.listHumanDecisions({ projectId: trusted.projectId, missionId }),
      tasks: repository.listMissionTasks(trusted.projectId, missionId),
      dependencies: repository.listMissionTaskDependencies(trusted.projectId, missionId),
      providerRateLimits: repository.listMissionProviderRateLimits({
        projectId: trusted.projectId,
        missionId
      })
    };
  }

  function markAwaitingReview() {
    throw serviceError('MISSION_EVIDENCE_UNAVAILABLE', 409,
      '独立验证与 Synthesis 证据尚未接入，不能伪造 awaiting_review');
  }

  function completeMission() {
    throw serviceError('MISSION_EVIDENCE_UNAVAILABLE', 409,
      '独立验证与最终验收证据尚未接入，不能伪造 completed');
  }

  return Object.freeze({
    transitionTable: () => structuredClone(MISSION_TRANSITIONS),
    createMission,
    startPlanning,
    reopenPlanning,
    submitPlanDraft,
    proposePlan,
    reviewPlan,
    requestPlanApproval,
    resolvePlanApproval,
    blockMission,
    resumeMission,
    cancelMission,
    failMission,
    enterSynthesis,
    rejectFinalMission,
    expireDecisions,
    createHumanDecision,
    resolveHumanDecision,
    initializeBudgetLimit,
    beginBudgetAdjustment,
    resolveBudgetAdjustment,
    beginBudgetContinuation,
    resolveBudgetContinuation,
    markAwaitingReview,
    completeMission,
    readMission,
    validatePlannerProfile
  });
}
