import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalJson, isJsonObject, normalizeStrictPermissionScope, PROFILE_CONFIG_VERSION,
  validateRuntimePolicy, validateStrictBudget
} from './mission-domain.js';
import {
  normalizeAdapterEvents, normalizeAdapterResult
} from './adapter-contract.js';
import { credentialScopeDigest } from './credential-store.js';
import {
  adapterIdentityKey
} from './runtime-adapters.js';
import {
  classifyRuntimeError, createRuntimeError, redactSecrets, serializeRuntimeError
} from './runtime-errors.js';
import { assertWorkspacePermissions } from './security-policy.js';
import { authorizeMissionRunRequest } from './mission-run-access.js';
import {
  classifyAdapterOutcome, runRequiresDependencyProof
} from './run-lifecycle-policy.js';
import {
  inspectRunWorkspaceRoot, sameRunWorkspaceRoot
} from './run-verification-evidence.js';
import {
  createSubagentBudgetController, evaluateSubagentPolicy
} from './subagent-policy.js';
import { normalizeRateLimitPolicy } from './scheduler-policy.js';
import {
  createDispatchControl, DEFAULT_LAUNCH_TIMEOUT_SECONDS
} from './dispatch-control.js';
import {
  createProviderRateLimitObservation, readProviderRateLimitObservation
} from './provider-rate-limit-observation.js';
import {
  BUDGET_LAUNCH_CONTEXT, BUDGET_RESOURCES, BUDGET_USAGE_ALREADY_RECORDED,
  executionBudgetFromCall, executionTimeoutSeconds, requestedLedgerBounds
} from './budget-contract.js';

const TRUSTED_CONTEXTS = new WeakSet();
const TRUSTED_CONTROLS = new WeakMap();
const trustedRoles = new Set(['worker', 'manager', 'admin']);
const requestFields = ['runId', 'expectedGeneration', 'idempotencyKey', 'requestId'];
const cancelRequestFields = ['runId', 'expectedGeneration', 'idempotencyKey', 'requestId'];
const inputDeliveryFields = [
  'runId','expectedGeneration','idempotencyKey','requestId','decisionId','deliveryId'
];
const RATE_LIMIT_SETTLEMENT_MAX_ATTEMPTS = 3;
const PREFLIGHT_FAILURE_WRITE_ATTEMPTS = 3;
const MAX_PROVIDER_GUARD_RECHECKS = 8;
const AUDIT_SUMMARY_LIMIT = 1024;
const CREDENTIAL_INSPECTION_PREPARATION_CODES = new Set([
  'AUTH_FAILED',
  'CREDENTIAL_BACKEND_UNAVAILABLE',
  'CREDENTIAL_SCOPE_MISMATCH'
]);
const WORKTREE_PREPARATION_CODES = new Set([
  'WORKTREE_MANAGER_UNAVAILABLE',
  'WORKTREE_RECOVERY_REQUIRED',
  'PROJECT_REPOSITORY_NOT_AUTHORIZED',
  'BASE_COMMIT_UNAVAILABLE'
]);

export function createTrustedMissionRunContext({ actor, projectId, missionId, role = 'worker',
  grants = [], actions = ['launch', 'cancel', 'status'], control = null }) {
  if (typeof actor !== 'string' || !actor.trim() || actor.length > 256
      || typeof projectId !== 'string' || !projectId || typeof missionId !== 'string' || !missionId
      || !trustedRoles.has(role)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', '受信 Mission Run 上下文无效');
  }
  if (!Array.isArray(grants) || !Array.isArray(actions)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', '受信授权上下文无效');
  }
  const context = Object.freeze({
    actor,
    projectId,
    missionId,
    role,
    grants: Object.freeze([...grants]),
    actions: Object.freeze([...actions])
  });
  TRUSTED_CONTEXTS.add(context);
  if (control !== null) TRUSTED_CONTROLS.set(context, control);
  return context;
}

function requireTrusted(trusted, action) {
  if (!trusted || typeof trusted !== 'object' || !TRUSTED_CONTEXTS.has(trusted)) {
    throw createRuntimeError('PERMISSION_DENIED', '调用方没有服务端生成的受信执行上下文');
  }
  if (!trusted.actions.includes(action)) {
    throw createRuntimeError('PERMISSION_DENIED', '当前受信上下文未授权该入口');
  }
  return trusted;
}

export function requireTrustedMissionRunContext(trusted, action, allowedRoles = null) {
  const context = requireTrusted(trusted, action);
  if (allowedRoles && !allowedRoles.includes(context.role)) {
    throw createRuntimeError('PERMISSION_DENIED',
      `角色 ${context.role} 不允许执行 Mission Run 动作 ${action}`);
  }
  return context;
}

function requireRequest(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.getPrototypeOf(input) !== Object.prototype) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', '执行入口参数必须是普通对象');
  }
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', '执行入口不允许调用方覆盖受信字段：' + key);
    }
  }
  if (typeof input.runId !== 'string' || !input.runId || input.runId.length > 256) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'runId 无效');
  }
  if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'expectedGeneration 无效');
  }
  if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim()
      || input.idempotencyKey.length > 256) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'idempotencyKey 无效');
  }
  if (input.requestId !== undefined && (typeof input.requestId !== 'string'
      || !input.requestId || input.requestId.length > 256)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'requestId 无效');
  }
  return input;
}

function commandKey(operation, runId, generation) {
  const digest = createHash('sha256')
    .update(`${operation}\0${runId}\0${generation}`, 'utf8').digest('hex');
  return `adapter-${operation}-${digest}`;
}

function pickRun(run, snake, camel) {
  return run[camel] ?? run[snake];
}

function pickSnapshot(snapshot, snake, camel) {
  return snapshot[camel] ?? snapshot[snake];
}

function auditFailureSummary(message, code, secrets = []) {
  const redacted = redactSecrets(message ?? '', secrets).trim();
  const fallback = code || 'RUNTIME_CRASHED';
  return (redacted || fallback)
    .slice(0, AUDIT_SUMMARY_LIMIT)
    .toWellFormed();
}

function safeErrorMessage(
  error, secrets = [], { classifyByMessage = false } = {}
) {
  const classified = classifyRuntimeError(
    error, 'RUNTIME_CRASHED', secrets, { classifyByMessage }
  );
  const serialized = serializeRuntimeError(classified);
  return {
    ...serialized,
    message: auditFailureSummary(
      serialized.message, serialized.code, secrets
    )
  };
}

function usageFromEvents(events) {
  let latest = { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 };
  for (const event of events) {
    if (event.type !== 'run.usage' || !event.payload?.usage) continue;
    const usage = event.payload.usage;
    const next = {};
    for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
      next[field] = Number.isSafeInteger(usage[field]) && usage[field] >= 0 ? usage[field] : 0;
    }
    latest = next;
  }
  return latest;
}

function budgetExhausted(details) {
  return createRuntimeError('BUDGET_EXHAUSTED', 'Run 或 Mission 预算已耗尽', { details });
}

function adapterBudgetCapabilities(enforcement = {}) {
  const source = enforcement?.budgetCapabilities || {};
  const legacy = enforcement?.budgetEnforcement === true;
  return Object.fromEntries(BUDGET_RESOURCES.map(resource => {
    const entry = source[resource] || {};
    return [resource, {
      enforce: typeof entry.enforce === 'boolean'
        ? entry.enforce : (resource === 'tool_calls' ? false : legacy),
      report: typeof entry.report === 'boolean'
        ? entry.report : (resource === 'tool_calls' ? false : legacy),
      observable: typeof entry.observable === 'boolean'
        ? entry.observable : (typeof entry.report === 'boolean'
          ? entry.report : (resource === 'tool_calls' ? false : legacy)),
      shrinkable: entry.shrinkable !== false
    }];
  }));
}

function numericExecutionBudget(budget, fallback = {}) {
  if (budget?.schema_version === 2) return {
    tokens:budget.tokens, cost_micros:budget.cost_micros,
    wall_time_seconds:budget.wall_time_seconds, turns:budget.turns
  };
  return Object.fromEntries([
    ['tokens','tokens'], ['cost_micros','cost_micros'],
    ['wall_time_seconds','wall_time_seconds'], ['turns','turns']
  ].map(([field]) => {
    const entry = budget?.resources?.[field];
    return [field, entry?.enforcement === 'hard' ? entry.limit
      : (Number.isSafeInteger(fallback[field]) ? fallback[field] : 0)];
  }));
}

export function createMissionRunLauncher({
  repository,
  runtimeMatrix,
  adapters = [],
  credentialStore = null,
  worktreeManager = null,
  integrationManager = null,
  authorize = null,
  currentTime = () => new Date().toISOString(),
  rateLimitPolicy = {},
  preflightTimeoutSeconds = DEFAULT_LAUNCH_TIMEOUT_SECONDS
}) {
  if (!repository || !runtimeMatrix) throw new Error('launcher 需要 repository 与 runtimeMatrix');
  if (!Number.isSafeInteger(preflightTimeoutSeconds)
      || preflightTimeoutSeconds < 1 || preflightTimeoutSeconds > 86400) {
    throw new Error('preflightTimeoutSeconds 必须是 1..86400 的安全整数');
  }
  const normalizedRateLimitPolicy = normalizeRateLimitPolicy(rateLimitPolicy);
  const adapterMap = new Map();
  for (const adapter of adapters) {
    if (!adapter || !adapter.identity || typeof adapter.execute !== 'function') {
      throw new Error('Adapter 注册项无效');
    }
    const key = adapterIdentityKey(adapter.identity);
    if (adapterMap.has(key)) throw new Error('重复的 Adapter 身份');
    adapterMap.set(key, adapter);
  }
  const active = new Map();
  const budgetStopTargets = new Map();
  const detachedRateLimitSettlementFailures = new Map();
  const rateLimitSettlementResults = new WeakMap();
  const providerGuardResultKey = Symbol('providerGuardResult');
  let settlementFailureSequence = 0;

  function providerGuardOutcome(value) {
    return { [providerGuardResultKey]: value };
  }

  function providerGuardResultOf(value) {
    return value && typeof value === 'object'
      && Object.hasOwn(value, providerGuardResultKey)
      ? value[providerGuardResultKey] : null;
  }

  function settlementFailureKey(observation) {
    const facts = readProviderRateLimitObservation(observation);
    if (!facts) {
      throw createRuntimeError(
        'PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH',
        '限流失败记录缺少受信调用证据'
      );
    }
    return facts.invocationId;
  }

  function rememberDetachedSettlementFailure(input, failure, observation) {
    const key = settlementFailureKey(observation);
    if (detachedRateLimitSettlementFailures.size >= 256
        && !detachedRateLimitSettlementFailures.has(key)) {
      detachedRateLimitSettlementFailures.delete(
        detachedRateLimitSettlementFailures.keys().next().value
      );
    }
    detachedRateLimitSettlementFailures.set(key, {
      invocationId: key,
      runId: input.runId,
      generation: input.expectedGeneration,
      sequence: ++settlementFailureSequence,
      attempts: failure.attempts,
      maximumAttempts: failure.maximumAttempts,
      code: failure.error.code,
      message: failure.error.message,
      retrySettlement: failure.retrySettlement
    });
  }

  function forgetDetachedSettlementFailure(observation) {
    detachedRateLimitSettlementFailures.delete(
      settlementFailureKey(observation)
    );
  }

  function rateLimitSettlementError(
    error, attempts, maximumAttempts
  ) {
    const detail = error?.message || String(error || '未知提交错误');
    const exhausted = attempts >= maximumAttempts;
    return createRuntimeError(
      'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED',
      exhausted
        ? `Provider 限流结算提交失败并达到 ${maximumAttempts} 次上限：${detail}`
        : `Provider 限流结算提交失败（第 ${attempts}/${maximumAttempts} 次）：${detail}`,
      {
        status: 503,
        retryable: !exhausted,
        details: {
          attempts,
          maximumAttempts,
          exhausted,
          originalCode: error?.code ?? null
        }
      }
    );
  }

  function publicSettlementResult(settlementInput, observation, receipt) {
    const facts = readProviderRateLimitObservation(observation);
    const ownReceipt = receipt?.preflightInvocationId === facts?.invocationId;
    const replayInput = {
      projectId: settlementInput.projectId,
      missionId: settlementInput.missionId,
      runId: settlementInput.runId,
      actor: settlementInput.actor,
      expectedGeneration: settlementInput.expectedGeneration,
      idempotencyKey: settlementInput.idempotencyKey,
      ...(settlementInput.requestId
        ? { requestId: settlementInput.requestId } : {})
    };
    let previous = null;
    try {
      previous = repository.assertRunLaunchCommandAvailable(replayInput);
    } catch (error) {
      if (error?.code === 'IDEMPOTENCY_KEY_CONFLICT') {
        return rateLimitLaunchResult(
          replayInput.runId, receipt, receipt?.replayed === true
        );
      }
      throw error;
    }
    if (!previous) {
      return rateLimitLaunchResult(
        replayInput.runId, receipt, receipt?.replayed === true
      );
    }
    if (previous.operation === 'launch') {
      return replayLaunchResult(replayInput.runId, {
        ...previous.receipt,
        replayed: true
      });
    }
    if (previous.operation === 'rate-limit-defer' && ownReceipt
        && previous.receipt?.preflightInvocationId === facts.invocationId) {
      return rateLimitLaunchResult(
        replayInput.runId, receipt, receipt?.replayed === true
      );
    }
    if (['rate-limit-defer', 'rate-limit-requeue']
      .includes(previous.operation)) {
      return rateLimitLaunchResult(
        replayInput.runId, previous.receipt, true
      );
    }
    return rateLimitLaunchResult(
      replayInput.runId, receipt, receipt?.replayed === true
    );
  }

  function createRateLimitSettlementFailure(
    settlementInput, observation, error, attempts, maximumAttempts
  ) {
    const state = {
      attempts,
      maximumAttempts,
      error: rateLimitSettlementError(error, attempts, maximumAttempts),
      retrySettlement: null,
      inFlight: null,
      settledResult: null
    };
    const retrySettlement = async () => {
      if (state.settledResult) {
        return {
          ...state.settledResult,
          replayed: true
        };
      }
      if (state.attempts >= state.maximumAttempts) {
        throw state.error;
      }
      if (state.inFlight) return state.inFlight;
      state.inFlight = Promise.resolve().then(() => {
        state.attempts += 1;
        try {
          // Reuse the exact observed Adapter result and invocation identity.
          // This retry never invokes Credential, Adapter preflight or execute.
          const receipt = repository.deferRateLimitedRun(
            settlementInput, observation
          );
          state.settledResult = publicSettlementResult(
            settlementInput, observation, receipt
          );
          forgetDetachedSettlementFailure(observation);
          return state.settledResult;
        } catch (nextError) {
          state.error = rateLimitSettlementError(
            nextError, state.attempts, state.maximumAttempts
          );
          Object.defineProperty(state.error, 'retrySettlement', {
            value: retrySettlement,
            enumerable: false,
            configurable: true
          });
          rememberDetachedSettlementFailure(
            settlementInput, state, observation
          );
          throw state.error;
        }
      });
      state.inFlight.then(() => {
        state.inFlight = null;
      }, () => {
        state.inFlight = null;
      });
      return state.inFlight;
    };
    state.retrySettlement = retrySettlement;
    Object.defineProperty(state.error, 'retrySettlement', {
      value: retrySettlement,
      enumerable: false,
      configurable: true
    });
    return state;
  }

  function settleAdmittedRateLimit(settlementInput, observation) {
    try {
      const receipt = repository.deferRateLimitedRun(
        settlementInput, observation
      );
      const result = publicSettlementResult(
        settlementInput, observation, receipt
      );
      forgetDetachedSettlementFailure(observation);
      return {
        ok: true,
        receipt,
        result
      };
    } catch (error) {
      if (Number.isSafeInteger(error?.status)
          && error.status >= 400 && error.status < 500) {
        // Repository validation/conflict errors are deterministic. They are
        // reported directly and never spend the transaction-retry budget.
        return { ok: false, error, failure: null, retryable: false };
      }
      const failure = createRateLimitSettlementFailure(
        settlementInput, observation, error, 1,
        RATE_LIMIT_SETTLEMENT_MAX_ATTEMPTS
      );
      rememberDetachedSettlementFailure(
        settlementInput, failure, observation
      );
      return {
        ok: false,
        error: failure.error,
        failure
      };
    }
  }

  async function completeDetachedSettlement(failure) {
    for (let retry = 0;
      retry < RATE_LIMIT_SETTLEMENT_MAX_ATTEMPTS - 1
        && failure.attempts < failure.maximumAttempts;
      retry += 1) {
      try {
        const receipt = await failure.retrySettlement();
        return { ok: true, receipt };
      } catch {
        // The stored failure already records the explicit bounded result.
      }
    }
    return {
      ok: false,
      error: failure.error,
      failure
    };
  }

  function trustedNowMs() {
    const value = currentTime();
    const milliseconds = Date.parse(value);
    if (!Number.isFinite(milliseconds)) {
      throw createRuntimeError('CLOCK_FAILURE', 'Launcher 时钟无效');
    }
    return milliseconds;
  }

  function verifyLaunchWorkspace(input, classification) {
    const classify = error => {
      if (WORKTREE_PREPARATION_CODES.has(error?.code)) {
        classification.source = 'managed-preparation';
      }
      return error;
    };
    try {
      return Promise.resolve(worktreeManager.verifyRunWorkspace(input))
        .catch(error => { throw classify(error); });
    } catch (error) {
      throw classify(error);
    }
  }

  function inspectCredentialBinding(input, classification) {
    const classify = error => {
      if (CREDENTIAL_INSPECTION_PREPARATION_CODES.has(error?.code)) {
        classification.source = 'managed-preparation';
      }
      return error;
    };
    try {
      return Promise.resolve(credentialStore.inspectBinding(input))
        .catch(error => { throw classify(error); });
    } catch (error) {
      throw classify(error);
    }
  }

  function controlError(reason, stage) {
    const code = ['SCHEDULER_DISPATCH_STOPPED',
      'ADAPTER_PREFLIGHT_TIMEOUT', 'ADAPTER_LAUNCH_TIMEOUT'].includes(reason)
      ? reason
      : 'SCHEDULER_DISPATCH_STOPPED';
    const message = code === 'ADAPTER_PREFLIGHT_TIMEOUT'
      ? '启动前外部检查超过受信时间上限'
      : code === 'ADAPTER_LAUNCH_TIMEOUT'
        ? '启动许可发出后、执行前检查超过受信时间上限'
        : '本次自动调度身份已经停止，禁止继续产生新效果';
    return createRuntimeError(code, message, { details: { stage, reason } });
  }

  function assertControlUsable(control, stage) {
    if (!control.active) throw controlError(control.reason, stage);
    if (control.phase === 'executing') return;
    if (trustedNowMs() >= control.deadlineAt) {
      const reason = control.phase === 'pre-permit'
        ? 'ADAPTER_PREFLIGHT_TIMEOUT'
        : 'ADAPTER_LAUNCH_TIMEOUT';
      control.revoke(reason);
      throw controlError(reason, stage);
    }
  }

  async function awaitControlled(control, operation, stage, onUndelivered = null) {
    assertControlUsable(control, stage);
    let timer = null;
    let unsubscribe = () => {};
    const cancelled = new Promise((_, reject) => {
      unsubscribe = control.subscribe(reason => reject(controlError(reason, stage)));
      if (control.phase !== 'executing') {
        const remaining = Math.max(0, control.deadlineAt - trustedNowMs());
        timer = setTimeout(() => {
          if (control.phase !== 'executing'
              && trustedNowMs() >= control.deadlineAt) {
            control.revoke(control.phase === 'pre-permit'
              ? 'ADAPTER_PREFLIGHT_TIMEOUT' : 'ADAPTER_LAUNCH_TIMEOUT');
          }
        }, Math.min(remaining + 1, 2_147_483_647));
        timer?.unref?.();
      }
    });
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
    let observed;
    try {
      // Invoke the operation in this JavaScript turn. A slow operation may
      // still return a Promise, but no extra microtask sits between the
      // synchronous authorization checks and the first external service call.
      observed = Promise.resolve(operation());
    } catch (error) {
      cleanup();
      throw error;
    }
    let decided = false;
    const deliverUndelivered = result => {
      if (typeof onUndelivered !== 'function') return;
      void Promise.resolve()
        .then(() => onUndelivered(result))
        .catch(() => {});
    };
    try {
      return await new Promise((resolve, reject) => {
        observed.then(value => {
          if (decided) {
            deliverUndelivered({ ok: true, value });
            return;
          }
          decided = true;
          resolve(value);
        }, error => {
          if (decided) {
            deliverUndelivered({ ok: false, error });
            return;
          }
          decided = true;
          reject(error);
        });
        cancelled.then(undefined, error => {
          if (decided) return;
          decided = true;
          reject(error);
        });
      });
    } finally {
      cleanup();
    }
  }

  async function assertAuthorized(trusted, run, stage) {
    if (!authorize) return;
    const allowed = await authorize({
      actor: trusted.actor,
      projectId: trusted.projectId,
      missionId: trusted.missionId,
      role: trusted.role,
      run,
      stage
    });
    if (allowed !== true) {
      throw createRuntimeError('PERMISSION_DENIED', '服务端授权拒绝本次 Mission Run 启动', {
        details: { stage }
      });
    }
  }

  async function assertRunBaselineCurrent(trusted, run, stage, classification) {
    if (!run) return;
    const requirement = runRequiresDependencyProof({
      repository,
      worktreeManager,
      projectId: trusted.projectId,
      missionId: trusted.missionId,
      run
    });
    if (!integrationManager) {
      if (requirement.required) {
        classification.source = 'managed-preparation';
        throw createRuntimeError('DEPENDENCY_BASELINE_REQUIRED',
          '依赖前驱的写 Run 需要受信前驱证明服务，当前服务实例未配置', {
            details: {
              stage,
              ...requirement
            }
          });
      }
      return;
    }
    try {
      await integrationManager.assertRunBaselineCurrent({
        projectId: trusted.projectId,
        missionId: trusted.missionId,
        runId: run.id,
        stage
      });
    } catch (error) {
      if (error?.code === 'DEPENDENCY_BASELINE_REQUIRED') {
        classification.source = 'managed-preparation';
      }
      throw error;
    }
  }

  async function preflight(
    trusted, request, control, launchInput, reconcileProviderGuard = null,
    classification
  ) {
    const managedPreparationError = error => {
      classification.source = 'managed-preparation';
      return error;
    };
    function guarded(operation) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return { kind: 'value', value: operation() };
        } catch (error) {
          if (!isProviderGuardError(error)
              || typeof reconcileProviderGuard !== 'function'
              || attempt >= MAX_PROVIDER_GUARD_RECHECKS) {
            throw error;
          }
          const resolution = reconcileProviderGuard();
          if (resolution.kind === 'result') {
            return { kind: 'result', value: resolution.value };
          }
          if (resolution.kind !== 'retry') throw error;
        }
      }
    }
    const ids = {
      projectId: trusted.projectId,
      missionId: trusted.missionId
    };
    const run = repository.getAgentRun({ ...ids, id: request.runId });
    if (!run) throw createRuntimeError('RUN_NOT_FOUND', '当前 Mission 下不存在该 Run');
    const mission = repository.getMission(ids.projectId, ids.missionId);
    if (!mission) throw createRuntimeError('RUN_NOT_FOUND', 'Mission 不存在');
    const dispatch = repository.getRunDispatch({ ...ids, runId: run.id });
    if (!dispatch || !['claimed', 'starting'].includes(dispatch.status)) {
      throw createRuntimeError('RUN_LEASE_NOT_HELD', 'Run 未领取租约或已经结束');
    }
    const now = currentTime();
    if (pickRun(run, 'lease_owner', 'leaseOwner') !== trusted.actor) {
      throw createRuntimeError('PERMISSION_DENIED', '受信执行身份不是当前 Run 租约持有人');
    }
    if (pickRun(run, 'lease_generation', 'leaseGeneration') !== request.expectedGeneration) {
      throw createRuntimeError('RUN_LEASE_NOT_HELD', 'Run 租约代际已过期');
    }
    if (!pickRun(run, 'lease_expires_at', 'leaseExpiresAt')
        || pickRun(run, 'lease_expires_at', 'leaseExpiresAt') <= now) {
      throw createRuntimeError('RUN_LEASE_NOT_HELD', 'Run 租约已过期');
    }
    assertControlUsable(control, 'pre-adapter-authorized');
    await awaitControlled(
      control, () => assertAuthorized(trusted, run, 'pre-adapter'),
      'pre-adapter-authorized'
    );
    assertControlUsable(control, 'pre-adapter-authorized');
    if (repository.budget) {
      try {
        repository.budget.assertBudgetRunAvailableReadOnly({
          projectId: trusted.projectId, missionId: trusted.missionId,
          runId: run.id, consume:false
        });
      } catch (error) {
        if (error?.status === 409) {
          throw createRuntimeError(error.code || 'BUDGET_EXHAUSTED', error.message,
            { details: error.details || {} });
        }
        throw error;
      }
    }
    // Read-only fast check before credentials and Adapter hooks. The same
    // mutable facts are checked again under the write lock in beginRunLaunch.
    const initialEligibility = guarded(() => {
      repository.validateRunDispatchEligibility({ ...ids, runId:run.id });
      repository.validateRunLaunchCurrent({
        ...ids,
        runId: run.id,
        actor: trusted.actor,
        expectedGeneration: request.expectedGeneration
      }, { requireClaimed: true });
    });
    if (initialEligibility.kind === 'result') {
      return providerGuardOutcome(initialEligibility.value);
    }

    // Worktree ownership is part of pre-permit eligibility. Check it before
    // runtime/adapter lookup, credential access and Adapter preflight so an
    // unbound or replaced workspace cannot reach an external runtime boundary.
    let managedWorkspace = null;
    if (worktreeManager) {
      managedWorkspace = await awaitControlled(
        control,
        () => verifyLaunchWorkspace({
          projectId:trusted.projectId,
          missionId:trusted.missionId,
          runId:run.id,
          purpose:'pre-adapter',
          requireClean:run.workspaceMode !== 'read_only',
          expectedHead:run.workspaceMode === 'read_only' ? null : run.baseCommit,
          requireActive:run.workspaceMode !== 'read_only'
        }, classification),
        'pre-adapter-workspace'
      );
      assertControlUsable(control, 'pre-adapter-workspace');
      const current = guarded(() => repository.validateRunLaunchCurrent({
        ...ids,
        runId: run.id,
        actor: trusted.actor,
        expectedGeneration: request.expectedGeneration
      }, { requireClaimed: true }));
      if (current.kind === 'result') {
        return providerGuardOutcome(current.value);
      }
    }
    await awaitControlled(
      control, () => assertRunBaselineCurrent(trusted, run, 'pre-adapter', classification),
      'pre-adapter-baseline'
    );
    assertControlUsable(control, 'pre-adapter-baseline');
    const baselineCurrent = guarded(() => repository.validateRunLaunchCurrent({
      ...ids,
      runId: run.id,
      actor: trusted.actor,
      expectedGeneration: request.expectedGeneration
    }, { requireClaimed: true }));
    if (baselineCurrent.kind === 'result') {
      return providerGuardOutcome(baselineCurrent.value);
    }

    const snapshot = run.profileSnapshot;
    const preInspected = runtimeMatrix.inspectSnapshot(snapshot);
    if (preInspected.reason !== 'matched' || !preInspected.row) {
      throw managedPreparationError(createRuntimeError('RUNTIME_BINDING_INVALID', 'Run 的 Runtime 绑定无效', {
        details: { reason: preInspected.reason }
      }));
    }
    if (!snapshot || snapshot.capabilities?.profile_config_version !== PROFILE_CONFIG_VERSION) {
      throw managedPreparationError(createRuntimeError('PROFILE_CONFIG_REQUIRED', 'Run 快照缺少版本化执行策略'));
    }
    try {
      validateRuntimePolicy(snapshot.capabilities);
    } catch (error) {
      throw managedPreparationError(createRuntimeError('RUNTIME_BINDING_INVALID', error.message || 'Profile 能力策略无效'));
    }
    let permissionScope;
    let budget;
    let boundPolicy = null;
    try {
      if (run.runType === 'execution') {
        boundPolicy = repository.getRunExecutionPolicy({
          ...ids, runId: run.id
        });
        if (!boundPolicy?.policy) {
          throw managedPreparationError(createRuntimeError('RUN_EXECUTION_POLICY_MISSING',
            'execution Run 缺少服务端有效执行策略绑定'));
        }
        permissionScope = normalizeStrictPermissionScope(
          boundPolicy.policy.permissionScope
        );
        validateStrictBudget(boundPolicy.policy.budget);
        budget = structuredClone(boundPolicy.policy.budget);
      } else {
        permissionScope = normalizeStrictPermissionScope(snapshot.permission_scope);
        validateStrictBudget(snapshot.budget);
        budget = structuredClone(snapshot.budget);
      }
    } catch (error) {
      if (['RUN_EXECUTION_POLICY_MISSING','RUN_EXECUTION_POLICY_INVALID'].includes(error?.code)) {
        throw managedPreparationError(error);
      }
      throw managedPreparationError(createRuntimeError('PROFILE_CONFIG_REQUIRED', error.message || 'Profile 权限或预算无效'));
    }
    if (run.agentProfileId !== snapshot.profile_id
        || run.agentProfileVersion !== snapshot.profile_version
        || run.provider !== snapshot.provider
        || run.executorType !== snapshot.executor_type
        || run.model !== snapshot.model
        || (run.reasoningLevel ?? null) !== (snapshot.reasoning_level ?? null)) {
      throw managedPreparationError(createRuntimeError('RUNTIME_BINDING_INVALID', 'Run 身份与不可变快照不一致'));
    }
    const inspected = preInspected;
    const requirements = snapshot.capabilities.requirements;
    const comparison = runtimeMatrix.compareRequirements(snapshot, requirements);
    if (comparison.reason !== 'matched' || comparison.matches !== true) {
      if (comparison.unmet.length) {
        const unmet = comparison.unmet[0];
        throw managedPreparationError(createRuntimeError('RUNTIME_CAPABILITY_UNMET', `Runtime 能力不满足：${unmet.name}`, {
          details: { capability: unmet.name, expected: unmet.expected, actual: unmet.actual,
            reason: comparison.reason }
        }));
      }
      throw managedPreparationError(createRuntimeError('RUNTIME_BINDING_INVALID', 'Runtime 快照未通过受信要求检查', {
        details: { reason: comparison.reason }
      }));
    }

    // Adapter identity must exactly match the reviewed matrix row. A generic
    // model:null row deliberately matches adapter model:null; an exact model
    // row only matches the same exact model.
    const row = inspected.row;
    const adapterIdentity = {
      provider: row.provider,
      executorType: row.executorType,
      runtime: row.runtime,
      version: row.version,
      model: row.model,
      platform: row.platform
    };
    if (row.model !== null && row.model !== run.model) {
      throw managedPreparationError(createRuntimeError('RUNTIME_BINDING_INVALID', '精确模型目录行与 Run 模型不一致'));
    }
    const adapter = adapterMap.get(adapterIdentityKey(adapterIdentity));
    if (!adapter) {
      throw managedPreparationError(createRuntimeError('ADAPTER_UNAVAILABLE', '当前 Run 没有经服务端注册的可信 Adapter', {
        details: { provider: row.provider, executorType: row.executorType, runtime: row.runtime,
          version: row.version }
      }));
    }
    try {
      assertWorkspacePermissions(run.workspaceMode, permissionScope);
    } catch (error) {
      throw managedPreparationError(error);
    }
    const missingTools = (adapter.requiredTools || []).filter(tool => !permissionScope.tools.includes(tool));
    if (missingTools.length) {
      throw managedPreparationError(createRuntimeError('PERMISSION_DENIED', 'Profile 未授权 Adapter 所需工具', {
        details: { tools: missingTools }
      }));
    }
    if (!adapter.enforcement?.workspaceContainment || !adapter.enforcement?.environmentWhitelist
        || !adapter.enforcement?.outputLimit || !adapter.enforcement?.cancellation
        || !adapter.enforcement?.networkDenial) {
      throw managedPreparationError(createRuntimeError('RUNTIME_CAPABILITY_UNMET', 'Adapter 无法强制必要的执行边界', {
        details: {
          capability: 'execution_boundary_enforcement', expected: 'enforced', actual: 'unavailable',
          reason: 'adapter_enforcement_contract'
        }
      }));
    }
    const budgetCapabilities = adapterBudgetCapabilities(adapter.enforcement);
    const hardBudgetResources = budget.schema_version === 2
      ? new Set(['tokens','cost_micros','wall_time_seconds','turns'])
      : new Set(BUDGET_RESOURCES.filter(resource =>
        budget.resources?.[resource]?.enforcement === 'hard'));
    for (const resource of hardBudgetResources) {
      if (budgetCapabilities[resource].enforce !== true) {
        throw managedPreparationError(createRuntimeError(
          'RUNTIME_CAPABILITY_UNMET',
          `Adapter 无法证明可以强制执行预算资源：${resource}`, {
            details: {
              capability: budget.schema_version === 2
                ? 'budget_enforcement' : `budget_enforcement:${resource}`,
              resource,
              expected: 'enforced', actual: 'unavailable',
              reason: 'adapter_enforcement_contract'
            }
          }));
      }
    }
    if (permissionScope.tools.some(tool => tool === 'run_command' || tool === 'run_tests')
        && adapter.enforcement.commandPolicy !== true) {
      throw managedPreparationError(createRuntimeError('RUNTIME_CAPABILITY_UNMET', 'Adapter 无法强制命令策略', {
        details: {
          capability: 'command_policy', expected: 'enforced', actual: 'unavailable',
          reason: 'adapter_enforcement_contract'
        }
      }));
    }
    if (permissionScope.tools.includes('mcp_tool')) {
      const mcp = runtimeMatrix.compareRequirements(snapshot, { supports_mcp: 'supported' });
      if (mcp.reason !== 'matched' || !mcp.matches) {
        const actual = mcp.unmet.find(item => item.name === 'supports_mcp')?.actual ?? 'unknown';
        throw managedPreparationError(createRuntimeError('RUNTIME_CAPABILITY_UNMET', '启用 MCP 工具需要行为级支持证据', {
          details: { capability: 'supports_mcp', expected: 'supported', actual, reason: mcp.reason }
        }));
      }
    }
    if (permissionScope.tools.includes('network_request')
        || permissionScope.network.mode === 'allowlist') {
      const network = runtimeMatrix.compareRequirements(snapshot, { permission_config: 'supported' });
      if (network.reason !== 'matched' || !network.matches) {
        const actual = network.unmet.find(item => item.name === 'permission_config')?.actual ?? 'unknown';
        throw managedPreparationError(createRuntimeError('RUNTIME_CAPABILITY_UNMET', '网络白名单需要可配置权限能力证据', {
          details: {
            capability: 'permission_config', expected: 'supported', actual,
            reason: network.reason
          }
        }));
      }
    }

    if (!repository.budget) {
      const runUsage = usageFromEvents(repository.listRunEventsAfterCursor({
        ...ids, runId: run.id, type: 'run.usage', limit: 200
      }));
      for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
        if (budget[field] === 0 || runUsage[field] >= budget[field]) {
          throw budgetExhausted({ scope: 'run', budget: field, limit: budget[field], used: runUsage[field] });
        }
      }
      const missionUsage = repository.getMissionBudgetUsage(ids);
      const missionBudget = mission.budget && typeof mission.budget === 'object' ? mission.budget : {};
      for (const [budgetField, usageField] of [
        ['tokens', 'tokens'], ['cost_micros', 'costMicros'],
        ['wall_time_seconds', 'wallTimeSeconds'], ['turns', 'turns']
      ]) {
        const limit = missionBudget[budgetField];
        if (limit !== undefined) {
          if (!Number.isSafeInteger(limit) || limit < 0) {
            throw managedPreparationError(createRuntimeError('PROFILE_CONFIG_REQUIRED', 'Mission 预算无效'));
          }
          if (missionUsage[usageField] >= limit) {
            throw budgetExhausted({ scope: 'mission', budget: budgetField, limit,
              used: missionUsage[usageField] });
          }
        }
      }
    }

    const effectiveCapabilities = {
      ...snapshot.capabilities,
      subagent_policy: boundPolicy?.policy?.subagentPolicy
        ?? snapshot.capabilities.subagent_policy,
      execution_policy: boundPolicy?.policy?.executionPolicy
        ?? snapshot.capabilities.execution_policy
    };
    const effectiveSnapshot = { ...snapshot, capabilities: effectiveCapabilities };
    const subagents = evaluateSubagentPolicy({
      snapshot: effectiveSnapshot,
      matrix: runtimeMatrix,
      adapterEnforcement: adapter.enforcement,
      parentBudget: budget,
      parentPermission: permissionScope
    });

    const workspaceObservation = await awaitControlled(
      control,
      () => inspectRunWorkspaceRoot({ mission, run, managedWorkspace }),
      'pre-adapter-workspace-root'
    );
    assertControlUsable(control, 'pre-adapter-workspace-root');
    const workspaceCurrent = guarded(() => repository.validateRunLaunchCurrent({
      ...ids,
      runId: run.id,
      actor: trusted.actor,
      expectedGeneration: request.expectedGeneration
    }, { requireClaimed: true }));
    if (workspaceCurrent.kind === 'result') {
      return providerGuardOutcome(workspaceCurrent.value);
    }
    if (!workspaceObservation.valid) {
      throw createRuntimeError('PATH_OUTSIDE_WORKSPACE', workspaceObservation.message, {
        details: { reason: workspaceObservation.reason }
      });
    }
    const workspacePath = workspaceObservation.path;
    let scopeDigest;
    try {
      scopeDigest = credentialScopeDigest(permissionScope);
    } catch (error) {
      throw managedPreparationError(error);
    }
    const credentialBinding = {
      projectId: trusted.projectId,
      provider: run.provider,
      executorType: run.executorType,
      model: run.model,
      profileId: run.agentProfileId,
      role: snapshot.role,
      scopeDigest,
      workerId: trusted.actor,
      missionId: trusted.missionId
    };
    const credentialRef = snapshot.credential_ref ?? snapshot.credentialRef ?? null;
    if (adapter.requiresCredential && !credentialRef) {
      throw managedPreparationError(createRuntimeError('CREDENTIAL_UNAVAILABLE', 'API Adapter 需要执行凭证引用'));
    }
    if (credentialRef) {
      if (!credentialStore) {
        throw managedPreparationError(createRuntimeError('CREDENTIAL_BACKEND_UNAVAILABLE', '没有可用的安全凭证后端'));
      }
      // A queued Run consumes an approved recovery cycle atomically at claim
      // time. A Run that was already claimed before that approval must consume
      // it before credentials can cross the boundary. Ordinary reads above
      // never consume it.
      const inspection = await awaitControlled(
        control,
        () => {
          assertControlUsable(control, 'pre-adapter-credential');
          const consumed = guarded(() =>
            repository.consumeProviderRateLimitRecoveryForLaunch(
              launchInput, { requireClaimed: true }
            )
          );
          if (consumed.kind === 'result') {
            return providerGuardOutcome(consumed.value);
          }
          assertControlUsable(control, 'pre-adapter-credential');
          return inspectCredentialBinding({
            ref: credentialRef, context: credentialBinding
          }, classification);
        },
        'pre-adapter-credential'
      );
      const guardResult = providerGuardResultOf(inspection);
      if (guardResult) return providerGuardOutcome(guardResult);
      assertControlUsable(control, 'pre-adapter-credential');
    }
    assertControlUsable(control, 'adapter-preflight');
    let preflightStartedAt = null;
    let preflightBudgetCall = null;
    let preflightBudgetController = null;
    if (typeof adapter.preflight === 'function') {
      try {
        const adapterObservation = await awaitControlled(
          control,
          async () => {
            assertControlUsable(control, 'adapter-preflight');
            const consumed = guarded(() => repository
              .consumeProviderRateLimitRecoveryForLaunch(
                launchInput, { requireClaimed: true }
              ));
            if (consumed.kind === 'result') {
              return providerGuardOutcome(consumed.value);
            }
            const preflightCurrent = consumed.value;
            assertControlUsable(control, 'adapter-preflight');
            preflightStartedAt = currentTime();
            // Associate the stable actual-call identity immediately before
            // entering Adapter code. It grants no launch authority and cannot
            // be reconstructed by an authority or scope that did not call
            // this Adapter boundary.
            const observation = createProviderRateLimitObservation({
              invocationId: randomUUID(),
              projectId: trusted.projectId,
              missionId: trusted.missionId,
              actor: trusted.actor,
              runId: run.id,
              expectedGeneration: request.expectedGeneration,
              idempotencyKey: launchInput.idempotencyKey,
              provider: run.provider,
              planId: run.planId,
              taskId: run.taskId,
              attempt: run.attempt,
              cycleRevision: preflightCurrent.rateLimitCycleRevision,
              startedAt: preflightStartedAt,
              policy: normalizedRateLimitPolicy
            });
            const settlementInput = {
              ...launchInput,
              preflightStartedAt,
              preflightRateLimitCycleRevision:
                preflightCurrent.rateLimitCycleRevision,
              baseDelaySeconds:
                normalizedRateLimitPolicy.baseDelaySeconds,
              maxDelaySeconds:
                normalizedRateLimitPolicy.maxDelaySeconds,
              maxAttempts: normalizedRateLimitPolicy.maxAttempts,
              failureCode: 'RATE_LIMITED',
              failureSummary: null
            };
            if (adapter.preflightBilling?.costly === true) {
              if (!repository.budget) {
                throw managedPreparationError(createRuntimeError(
                  'BUDGET_LEDGER_UNAVAILABLE',
                  '可收费预检需要受信预算账本'));
              }
              if (!adapter.preflightBilling.contract || !adapter.preflightBilling.capability) {
                throw managedPreparationError(createRuntimeError(
                  'BUDGET_UPPER_BOUND_REQUIRED',
                  '可收费预检必须声明预算契约和执行器强制能力'));
              }
              preflightBudgetCall = repository.budget.reserveBudgetCall({
                projectId:trusted.projectId, missionId:trusted.missionId, runId:run.id,
                invocationId:`minimap-budget:${run.id}:g${request.expectedGeneration}:preflight:${randomUUID()}`,
                kind:'preflight',
                requested:requestedLedgerBounds(adapter.preflightBilling.contract),
                shrinkable:adapter.preflightBilling.shrinkable || {},
                contract:adapter.preflightBilling.contract,
                capability:adapter.preflightBilling.capability,
                provider:run.provider
              });
              preflightBudgetCall = repository.budget.admitBudgetCall({
                projectId:trusted.projectId, callId:preflightBudgetCall.id,
                invocationId:preflightBudgetCall.invocationId
              });
              preflightBudgetController = new AbortController();
              registerBudgetStopTarget(
                preflightBudgetCall.id, preflightBudgetController
              );
            }
            try {
              const preflightValue = await adapter.preflight({
                runId: run.id,
                projectId: trusted.projectId,
                missionId: trusted.missionId,
                provider: run.provider,
                model: run.model,
                workspaceMode: run.workspaceMode,
                workspacePath,
                budget: structuredClone(budget),
                permissionScope: structuredClone(permissionScope),
                timeoutSeconds: snapshot.capabilities.execution_policy.timeout_seconds,
                ...(preflightBudgetController
                  ? { signal: preflightBudgetController.signal } : {})
              });
              if (preflightBudgetCall) {
                const raw = isJsonObject(preflightValue?.usage) ? preflightValue.usage : {};
                repository.budget.settleBudgetCall({
                  projectId:trusted.projectId, callId:preflightBudgetCall.id,
                  reportId:'preflight-result', sequence:1, kind:'cumulative', final:true,
                  coverage:'exclusive', trustedSource:'adapter_preflight',
                  values:{ tokens:Number.isSafeInteger(raw.tokens) ? raw.tokens : null,
                    cost_micros:Number.isSafeInteger(raw.cost_micros) ? raw.cost_micros : null,
                    wall_time_ms:Number.isSafeInteger(raw.wall_time_seconds)
                      ? raw.wall_time_seconds * 1000 : null,
                    turns:Number.isSafeInteger(raw.turns) ? raw.turns : null,
                    tool_calls:Number.isSafeInteger(raw.tool_calls) ? raw.tool_calls : null },
                  evidence:{ preflight:true }
                });
                if (preflightBudgetController.signal.aborted) {
                  repository.budget.acknowledgeBudgetStop({
                    callId:preflightBudgetCall.id,confirmed:true,
                    evidence:{ preflightReturned:true }
                  });
                }
              }
              return { rateLimited: false };
            } catch (error) {
              if (preflightBudgetCall) {
                repository.budget.settleBudgetCall({
                  projectId:trusted.projectId, callId:preflightBudgetCall.id,
                  reportId:'preflight-result', sequence:1, kind:'cumulative', final:true,
                  coverage:'exclusive', trustedSource:'adapter_preflight',
                  values:{ tokens:null,cost_micros:null,wall_time_ms:null,
                    turns:null,tool_calls:null },
                  evidence:{ errorCode:error?.code || 'ADAPTER_PREFLIGHT_ERROR' }
                });
                if (preflightBudgetController.signal.aborted) {
                  repository.budget.acknowledgeBudgetStop({
                    callId:preflightBudgetCall.id,
                    confirmed:error?.name === 'AbortError' || error?.code === 'ABORT_ERR',
                    evidence:{ preflightReturned:false,
                      errorCode:error?.code || error?.name || 'ADAPTER_PREFLIGHT_ERROR' }
                  });
                }
              }
              if (error?.code !== 'RATE_LIMITED') {
                if (!['SCHEDULER_DISPATCH_STOPPED',
                  'ADAPTER_PREFLIGHT_TIMEOUT',
                  'ADAPTER_LAUNCH_TIMEOUT'].includes(error?.code)) {
                  classification.source = 'adapter';
                }
                throw error;
              }
              settlementInput.failureSummary = safeErrorMessage(
                error, [], { classifyByMessage: false }
              ).message;
              const settlement = settleAdmittedRateLimit(
                settlementInput, observation
              );
              return {
                rateLimited: true,
                settlement
              };
            } finally {
              if (preflightBudgetCall && preflightBudgetController) {
                unregisterBudgetStopTarget(preflightBudgetCall.id);
              }
            }
          },
          'adapter-preflight',
          async delivery => {
            // Delivery is decided by which side actually won the wait, never
            // by a later control.active read. If cancellation won, the
            // observation remains responsible for its bounded retries.
            const settlement = delivery.ok
              ? delivery.value?.settlement : null;
            if (settlement && !settlement.ok && settlement.failure) {
              await completeDetachedSettlement(settlement.failure);
            }
          }
        );
        const adapterGuardResult = providerGuardResultOf(adapterObservation);
        if (adapterGuardResult) {
          return providerGuardOutcome(adapterGuardResult);
        }
        if (adapterObservation.rateLimited) {
          if (!adapterObservation.settlement.ok) {
            throw adapterObservation.settlement.error;
          }
          const limitedError = createRuntimeError(
            'RATE_LIMITED', 'Adapter 预检触发限流', { status: 429 }
          );
          rateLimitSettlementResults.set(
            limitedError, adapterObservation.settlement.result
          );
          throw limitedError;
        }
      } catch (error) {
        throw error;
      }
      assertControlUsable(control, 'adapter-preflight');
      const afterAdapter = guarded(() => repository.validateRunLaunchCurrent({
        ...ids,
        runId: run.id,
        actor: trusted.actor,
        expectedGeneration: request.expectedGeneration
      }, { requireClaimed: true }));
      if (afterAdapter.kind === 'result') {
        return providerGuardOutcome(afterAdapter.value);
      }
    }
    if (typeof adapter.preflight !== 'function') {
      assertControlUsable(control, 'adapter-preflight');
      const consumed = guarded(() => repository
        .consumeProviderRateLimitRecoveryForLaunch(
          launchInput, { requireClaimed: true }
        ));
      if (consumed.kind === 'result') {
        return providerGuardOutcome(consumed.value);
      }
      assertControlUsable(control, 'adapter-preflight');
      preflightStartedAt = currentTime();
    }
    if (worktreeManager) {
      const postAdapterWorkspace = await awaitControlled(
        control,
        () => verifyLaunchWorkspace({
          projectId:trusted.projectId,
          missionId:trusted.missionId,
          runId:run.id,
          purpose:'post-adapter-preflight',
          requireClean:run.workspaceMode !== 'read_only',
          expectedHead:run.workspaceMode === 'read_only' ? null : run.baseCommit,
          requireActive:run.workspaceMode !== 'read_only'
        }, classification),
        'post-adapter-preflight-workspace'
      );
      assertControlUsable(control, 'post-adapter-preflight-workspace');
      const postWorkspace = guarded(() => repository.validateRunLaunchCurrent({
        ...ids,
        runId: run.id,
        actor: trusted.actor,
        expectedGeneration: request.expectedGeneration
      }, { requireClaimed: true }));
      if (postWorkspace.kind === 'result') {
        return providerGuardOutcome(postWorkspace.value);
      }
      if (!sameRunWorkspaceRoot(workspaceObservation, postAdapterWorkspace)) {
        throw createRuntimeError('PATH_OUTSIDE_WORKSPACE',
          'Adapter preflight 期间 Run 工作区被替换，拒绝继续启动', {
            details: { reason:'RUN_ROOT_CHANGED_DURING_ADAPTER_PREFLIGHT' }
          });
      }
    }
    await awaitControlled(
      control,
      () => assertRunBaselineCurrent(
        trusted, run, 'post-adapter-preflight', classification
      ),
      'post-adapter-preflight-baseline'
    );
    assertControlUsable(control, 'post-adapter-preflight-baseline');
    const finalPreflight = guarded(() => repository.validateRunLaunchCurrent({
      ...ids,
      runId: run.id,
      actor: trusted.actor,
      expectedGeneration: request.expectedGeneration
    }, { requireClaimed: true }));
    if (finalPreflight.kind === 'result') {
      return providerGuardOutcome(finalPreflight.value);
    }

    return {
      run, mission, dispatch, adapter, inspected, permissionScope, budget, subagents,
      budgetCapabilities,
      workspacePath, workspaceObservation, credentialBinding, credentialRef,
      policy: effectiveCapabilities,
      boundPolicy, preflightStartedAt
    };
  }

  async function captureOutcomeSnapshot(input, runId, confirmedStopped) {
    if (!worktreeManager) return null;
    let run = null;
    try {
      run = repository.getAgentRun({
        projectId:input.projectId,missionId:input.missionId,id:runId
      });
      if (!run || run.workspaceMode === 'read_only') return null;
      const currentDispatch = repository.getRunDispatch({
        projectId:input.projectId,missionId:input.missionId,runId
      });
      const phase = confirmedStopped
        && ['exited','closed'].includes(currentDispatch?.status)
        && !run.leaseOwner && !run.leaseExpiresAt
        ? 'final' : 'observation';
      return await worktreeManager.recordRunSnapshot({
        projectId:input.projectId,
        missionId:input.missionId,
        runId,
        phase,
        actor:input.actor,
        idempotencyKey:`auto-snapshot:${runId}:${run.attempt}:${run.leaseGeneration}:${phase}`,
        requestId:input.requestId ?? input.request?.requestId ?? null
      });
    } catch (error) {
      try {
        worktreeManager.recordSnapshotFailure({
          projectId:input.projectId,
          missionId:input.missionId,
          runId,
          actor:input.actor,
          error
        });
      } catch {
        // Snapshot/diagnostic failure must not rewrite the authoritative exit.
      }
      return null;
    }
  }

  async function postLaunchFailure(input, plan, error, secrets = []) {
    const serialized = safeErrorMessage(error, secrets);
    let stateRecorded = true;
    let stateRecordErrorCode = null;
    try {
      await Promise.resolve(repository.recordRunLaunchFailure({
        projectId: input.projectId,
        missionId: input.missionId,
        runId: plan.run.id,
        actor: input.actor,
        expectedGeneration: input.generation,
        idempotencyKey: commandKey('start-failed', plan.run.id, input.generation),
        failureCode: serialized.code,
        failureSummary: serialized.message
      }));
    } catch (recordError) {
      stateRecorded = false;
      stateRecordErrorCode = typeof recordError?.code === 'string'
        ? recordError.code : 'STATE_RECORD_FAILED';
      // Preserve the first failure. Lease expiry recovery remains available.
    }
    const result = {
      runId: plan.run.id,
      runtimeSessionId: null,
      processId: null,
      processStatus: 'failed_to_start',
      exitCode: null,
      exitSignal: null,
      started: false,
      stateRecorded,
      stateRecordErrorCode,
      runState: stateRecorded ? 'blocked' : null,
      dispatchStatus: stateRecorded ? 'uncertain' : null,
      error: serialized,
      failureCode: serialized.code,
      verification: { status: 'pending', passed: false, independent: false }
    };
    await captureOutcomeSnapshot(input, plan.run.id, false);
    return result;
  }

  async function postPreflightFailure(input, run, error) {
    const serialized = safeErrorMessage(error);
    for (let attempt = 0;
      attempt < PREFLIGHT_FAILURE_WRITE_ATTEMPTS; attempt += 1) {
      try {
        await Promise.resolve(repository.recordPreflightFailure({
          projectId: input.projectId,
          missionId: input.missionId,
          runId: run.id,
          actor: input.actor,
          expectedGeneration: input.generation,
          idempotencyKey: commandKey(
            'preflight-failed', run.id, input.generation
          ),
          failureCode: serialized.code,
          failureSummary: serialized.message
        }));
        return true;
      } catch (recordError) {
        if (Number.isSafeInteger(recordError?.status)
            && recordError.status >= 400 && recordError.status < 500) {
          // A concurrent cancel, permit, generation change or lease change
          // remains authoritative and is never overwritten by the close.
          return false;
        }
      }
    }
    return false;
  }

  async function markUncertain(
    input, plan, error, visibleResult = null, started = true, secrets = []
  ) {
    const serialized = safeErrorMessage(error, secrets);
    let recorded = true;
    let persistedRunState = null;
    let persistedDispatchStatus = null;
    try {
      await Promise.resolve(repository.markRunUncertain({
        projectId: input.projectId,
        missionId: input.missionId,
        runId: plan.run.id,
        actor: input.actor,
        expectedGeneration: input.generation,
        idempotencyKey: commandKey('uncertain', plan.run.id, input.generation),
        failureCode: serialized.code,
        failureSummary: serialized.message
      }));
    } catch {
      recorded = false;
      try {
        const persistedRun = repository.getAgentRun({
          projectId: input.projectId, missionId: input.missionId, id: plan.run.id
        });
        const persistedDispatch = repository.getRunDispatch({
          projectId: input.projectId, missionId: input.missionId, runId: plan.run.id
        });
        persistedRunState = persistedRun?.state ?? null;
        persistedDispatchStatus = persistedDispatch?.status ?? null;
      } catch {
        // The original write failure remains authoritative.
      }
    }
    const runtimeSessionId = visibleResult?.runtimeSessionId ?? null;
    const processId = visibleResult?.processId ?? null;
    const reportedStarted = visibleResult && Object.hasOwn(visibleResult, 'started')
      ? visibleResult.started === true
      : started === true;
    const result = {
      runId: plan.run.id,
      runtimeSessionId,
      processId,
      processStatus: 'unknown',
      exitCode: null,
      exitSignal: visibleResult?.exitSignal ?? null,
      started: reportedStarted,
      runState: recorded ? 'blocked' : persistedRunState,
      dispatchStatus: recorded ? 'uncertain' : persistedDispatchStatus,
      stateRecorded: recorded,
      availability: {
        processId: processId !== null,
        exitCode: false
      },
      events: (visibleResult?.events || []).map(event => ({
        id:event.id,sequence:event.sequence,type:event.type,summary:event.summary,
        runtimeAgentId:event.runtimeAgentId ?? null
      })),
      error: serialized,
      failureCode: serialized.code,
      usage: visibleResult?.usage ?? null,
      budgetExceeded: visibleResult?.budgetExceeded ?? null,
      logRef: visibleResult?.logRef ?? null,
      verification: { status: 'pending', passed: false, independent: false }
    };
    await captureOutcomeSnapshot(input, plan.run.id, false);
    return result;
  }

  function replayKnownLaunchCommand(launchInput) {
    const previous = repository.assertRunLaunchCommandAvailable(launchInput);
    if (!previous) return null;
    if (previous.operation === 'launch') {
      return replayLaunchResult(launchInput.runId, {
        ...previous.receipt,
        replayed: true
      });
    }
    if (['rate-limit-defer', 'rate-limit-requeue']
      .includes(previous.operation)) {
      return rateLimitLaunchResult(
        launchInput.runId, previous.receipt, true
      );
    }
    throw createRuntimeError(
      'IDEMPOTENCY_KEY_CONFLICT',
      '相同启动请求键已用于其他操作或内容'
    );
  }

  function replayMatchingLaunchCommand(launchInput) {
    try {
      return replayKnownLaunchCommand(launchInput);
    } catch (error) {
      if (error?.code === 'IDEMPOTENCY_KEY_CONFLICT') return null;
      throw error;
    }
  }

  function resolveProviderGuardRequeue(deferred, runId) {
    if (deferred?.command) {
      if (deferred.command.operation === 'launch') {
        return {
          kind: 'result',
          value: replayLaunchResult(runId, {
            ...deferred.command.receipt,
            replayed: true
          })
        };
      }
      if (['rate-limit-defer', 'rate-limit-requeue']
        .includes(deferred.command.operation)) {
        return {
          kind: 'result',
          value: rateLimitLaunchResult(
            runId, deferred.command.receipt, true
          )
        };
      }
      throw createRuntimeError(
        'IDEMPOTENCY_KEY_CONFLICT',
        '相同启动请求键已用于其他操作或内容'
      );
    }
    if (deferred?.requeued === true) {
      return {
        kind: 'result',
        value: rateLimitLaunchResult(
          runId, deferred, deferred.replayed === true
        )
      };
    }
    if (deferred?.retryRequired === true) return { kind: 'retry' };
    throw createRuntimeError(
      'PROVIDER_RATE_LIMITED', '无法确认当前 Provider 守卫结果'
    );
  }

  function isProviderGuardError(error) {
    return ['PROVIDER_RATE_LIMITED', 'RATE_LIMIT_EXHAUSTED']
      .includes(error?.code);
  }

  async function launch(trustedInput, rawRequest) {
    const trusted = requireTrusted(trustedInput, 'launch');
    const request = requireRequest(rawRequest, requestFields);
    const ids = { projectId: trusted.projectId, missionId: trusted.missionId };
    const launchInput = {
      ...ids,
      runId: request.runId,
      actor: trusted.actor,
      expectedGeneration: request.expectedGeneration,
      idempotencyKey: request.idempotencyKey,
      ...(request.requestId ? { requestId: request.requestId } : {})
    };
    const initialRun = repository.getAgentRun({ ...ids, id: request.runId });
    const initialDispatch = initialRun
      ? repository.getRunDispatch({ ...ids, runId: request.runId })
      : null;
    const historical = replayKnownLaunchCommand(launchInput);
    if (historical) return historical;
    // Command replay is checked by the durable repository receipt before any
    // local adapter or credential work. A replay never mints another permit.
    if (initialDispatch && initialDispatch.status !== 'claimed') {
      const replay = repository.beginRunLaunch(launchInput);
      if (replay.launchGranted) {
        throw createRuntimeError('RUN_LEASE_NOT_HELD', 'Run 状态冲突，拒绝重复启动');
      }
      return replayLaunchResult(request.runId, replay);
    }
    const scheduledControl = TRUSTED_CONTROLS.get(trusted) || null;
    const localNow = trustedNowMs();
    const leaseDeadline = initialRun?.leaseExpiresAt
      ? Date.parse(initialRun.leaseExpiresAt) : Number.MAX_SAFE_INTEGER;
    const control = scheduledControl || createDispatchControl({
      deadlineAt: Math.min(
        localNow + preflightTimeoutSeconds * 1000,
        leaseDeadline > localNow ? leaseDeadline - 1 : leaseDeadline
      ),
      label: `manual-launch:${request.runId}:${request.expectedGeneration}`
    });
    const reconcilePrePermitGuard = () => resolveProviderGuardRequeue(
      repository.requeueProviderBlockedClaim(launchInput), request.runId
    );
    function validatePrePermitCurrent(runId) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          repository.validateRunLaunchCurrent({
            ...ids,
            runId,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration
          }, { requireClaimed: true });
          return null;
        } catch (error) {
          if (!isProviderGuardError(error)
              || attempt >= MAX_PROVIDER_GUARD_RECHECKS) throw error;
          const resolution = reconcilePrePermitGuard();
          if (resolution.kind === 'result') return resolution.value;
          if (resolution.kind !== 'retry') throw error;
        }
      }
    }
    function isManagedExecutionAttempt() {
      if (initialRun?.runType !== 'execution') return false;
      try {
        return repository.getRunExecutionPolicy({
          ...ids, runId: initialRun.id
        })?.lifecycleManaged === true;
      } catch {
        return false;
      }
    }
    const classification = { source: null };
    let plan;
    for (let guardAttempt = 0; ; guardAttempt += 1) {
      try {
        const prepared = await preflight(
          trusted, request, control, launchInput, reconcilePrePermitGuard,
          classification
        );
        const guardResult = providerGuardResultOf(prepared);
        if (guardResult) return guardResult;
        plan = prepared;
        break;
      } catch (error) {
        if (error?.code === 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED') {
          // The real Adapter result is held by the retry closure on this error.
          // A later launch request must not disguise the missing settlement as
          // a fresh Adapter call.
          throw error;
        }
        const deferred = error?.code === 'RATE_LIMITED'
          ? rateLimitSettlementResults.get(error) : null;
        if (deferred) {
          return deferred;
        }
        const replay = replayMatchingLaunchCommand(launchInput);
        if (replay) return replay;
        if (['PROVIDER_RATE_LIMITED', 'RATE_LIMIT_EXHAUSTED']
          .includes(error?.code)
            && initialDispatch?.status === 'claimed') {
          const rechecked = resolveProviderGuardRequeue(
            repository.requeueProviderBlockedClaim(launchInput),
            request.runId
          );
          if (rechecked.kind === 'result') return rechecked.value;
          if (rechecked.kind === 'retry'
              && guardAttempt < MAX_PROVIDER_GUARD_RECHECKS) continue;
        }
        const failureSource = classification.source;
        const managedPreparationFailure = failureSource
            === 'managed-preparation'
          && control.active && isManagedExecutionAttempt();
        if (initialDispatch?.status === 'claimed'
            && error?.code !== 'SCHEDULER_DISPATCH_STOPPED'
            && (
              error?.code === 'ADAPTER_PREFLIGHT_TIMEOUT'
              || failureSource === 'adapter'
              || managedPreparationFailure
            )) {
          await postPreflightFailure({
            ...ids,
            actor: trusted.actor,
            generation: request.expectedGeneration
          }, initialRun, error);
        }
        throw error;
      }
    }
    let strictCurrent;
    try {
      assertControlUsable(control, 'pre-permit-workspace');
      strictCurrent = worktreeManager
        ? await awaitControlled(
          control,
          () => verifyLaunchWorkspace({
            projectId:trusted.projectId,
            missionId:trusted.missionId,
            runId:plan.run.id,
            purpose:'pre-permit',
            requireClean:plan.run.workspaceMode !== 'read_only',
            expectedHead:plan.run.workspaceMode === 'read_only'
              ? null : plan.run.baseCommit,
            requireActive:plan.run.workspaceMode !== 'read_only'
          }, classification),
          'pre-permit-workspace'
        )
        : null;
      assertControlUsable(control, 'pre-permit-workspace');
      const guardResult = validatePrePermitCurrent(plan.run.id);
      if (guardResult) return guardResult;
    } catch (error) {
      const replay = replayMatchingLaunchCommand(launchInput);
      if (replay) return replay;
      if (error?.code === 'ADAPTER_PREFLIGHT_TIMEOUT'
          || classification.source === 'adapter') {
        await postPreflightFailure({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan.run, error);
      }
      throw error;
    }
    try {
      const currentWorkspace = await awaitControlled(
        control,
        () => inspectRunWorkspaceRoot({
          mission: plan.mission, run: plan.run,
          managedWorkspace: strictCurrent
        }),
        'pre-permit-workspace-root'
      );
      assertControlUsable(control, 'pre-permit-workspace-root');
      if (!currentWorkspace.valid) {
        throw createRuntimeError('PATH_OUTSIDE_WORKSPACE', currentWorkspace.message, {
          details: { reason: currentWorkspace.reason }
        });
      }
      if (!sameRunWorkspaceRoot(plan.workspaceObservation, currentWorkspace)) {
        throw createRuntimeError('PATH_OUTSIDE_WORKSPACE',
          'Run 工作区在 preflight 期间被替换，拒绝发放启动许可', {
            details: { reason: 'RUN_ROOT_CHANGED_DURING_PREFLIGHT' }
          });
      }
      await awaitControlled(
        control, () => assertRunBaselineCurrent(trusted, plan.run, 'pre-permit', classification),
        'pre-permit-baseline'
      );
      assertControlUsable(control, 'pre-permit-baseline');
      await awaitControlled(
        control, () => assertAuthorized(trusted, plan.run, 'pre-permit'),
        'pre-permit-authorized'
      );
      assertControlUsable(control, 'pre-permit-authorized');
    } catch (error) {
      if (error?.code === 'ADAPTER_PREFLIGHT_TIMEOUT'
          || classification.source === 'adapter') {
        await postPreflightFailure({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan.run, error);
      }
      throw error;
    }

    const budgetInvocationId =
      `minimap-budget:${plan.run.id}:g${request.expectedGeneration}:execution`;
    const budgetShrinkable = Object.fromEntries(BUDGET_RESOURCES.map(resource => [
      resource, plan.budgetCapabilities[resource]?.shrinkable !== false
    ]));
    const budgetPermitInput = repository.budget ? {
      ...launchInput,
      [BUDGET_LAUNCH_CONTEXT]:{
        invocationId:budgetInvocationId,
        requested:requestedLedgerBounds(plan.budget), shrinkable:budgetShrinkable,
        contract:plan.budget, capability:plan.adapter.enforcement,
        provider:plan.run.provider
      }
    } : launchInput;
    let permit;
    for (let guardAttempt = 0; ; guardAttempt += 1) {
      try {
        permit = repository.beginRunLaunch(budgetPermitInput);
        break;
      } catch (error) {
        if (['BUDGET_EXHAUSTED','BUDGET_CONTINUATION_REQUIRED',
          'BUDGET_CONTINUATION_STALE','BUDGET_CURRENCY_CONFLICT',
          'BUDGET_UPPER_BOUND_REQUIRED','BUDGET_ENFORCEMENT_UNPROVEN'].includes(error?.code)) {
          try {
            repository.releaseRunLease({
              projectId:trusted.projectId, missionId:trusted.missionId,
              runId:plan.run.id, actor:trusted.actor,
              expectedGeneration:request.expectedGeneration,
              idempotencyKey:commandKey('budget-blocked-release', plan.run.id,
                request.expectedGeneration)
            });
          } catch { /* original budget refusal remains authoritative */ }
        }
        if (error?.code !== 'IDEMPOTENCY_KEY_CONFLICT') {
          const replay = replayMatchingLaunchCommand(launchInput);
          if (replay) return replay;
        }
        if (['PROVIDER_RATE_LIMITED', 'RATE_LIMIT_EXHAUSTED']
          .includes(error?.code)
            && initialDispatch?.status === 'claimed') {
          const rechecked = resolveProviderGuardRequeue(
            repository.requeueProviderBlockedClaim(launchInput),
            request.runId
          );
          if (rechecked.kind === 'result') return rechecked.value;
          if (rechecked.kind === 'retry'
              && guardAttempt < MAX_PROVIDER_GUARD_RECHECKS) continue;
        }
        throw error;
      }
    }
    if (!permit.launchGranted) {
      return replayLaunchResult(plan.run.id, permit);
    }
    control.setPhase('post-permit');

    const activeKey = `${plan.run.id}\0${request.expectedGeneration}`;
    const controller = new AbortController();
    const activeEntry = {
      controller,
      cancelRequested: false,
      plan,
      started: false,
      processId: null,
      sessionId: null,
      budgetCallId:repository.budget ? budgetInvocationId : null,
      budgetInvocationId:repository.budget ? budgetInvocationId : null,
      budgetAdmitted:false,
      budgetReportSequence:0,
      toolStartEventIds:new Set(),
      waiters: new Map(),
      closed: false
    };
    active.set(activeKey, activeEntry);
    const secrets = [];
    let credential = null;
    let startedConfirmed = false;
    let lastSequence = 0;
    let queuedSubagentSequence = 0;
    let subagentEventQueue = Promise.resolve();
    let subagentEventError = null;
    const emittedById = new Map();

    function settleExecutionBudget(result) {
      if (!repository.budget || !activeEntry.budgetCallId || activeEntry.budgetSettlement) {
        return activeEntry.budgetSettlement || null;
      }
      const usage = result?.usage || {};
      const knownUsage = [usage.tokens, usage.cost_micros, usage.wall_time_seconds, usage.turns]
        .filter(value => value !== null && value !== undefined);
      if (!startedConfirmed && result?.processStatus === 'failed_to_start'
          && knownUsage.length === 0) {
        const released = repository.budget.releaseBudgetCall({
          projectId:trusted.projectId, callId:activeEntry.budgetCallId,
          proof:{ provablyNotSent:true, source:'adapter_result', processStatus:'failed_to_start' }
        });
        activeEntry.budgetSettlement = { released, events:[] };
        return activeEntry.budgetSettlement;
      }
      const values = {
        tokens:Number.isSafeInteger(usage.tokens) ? usage.tokens : null,
        cost_micros:Number.isSafeInteger(usage.cost_micros) ? usage.cost_micros : null,
        turns:Number.isSafeInteger(usage.turns) ? usage.turns : null,
        wall_time_ms:Number.isSafeInteger(usage.wall_time_seconds)
          ? usage.wall_time_seconds * 1000 : null
      };
      const toolEventIds = new Set(activeEntry.toolStartEventIds);
      for (const event of result?.events || []) {
        if (event.type === 'tool.started') toolEventIds.add(event.id);
      }
      const toolReportable = plan.budgetCapabilities?.tool_calls?.report === true;
      values.tool_calls = toolEventIds.size > 0 || toolReportable
        ? toolEventIds.size : null;
      const usagePayload = usage && Object.values(usage).some(value => value !== null)
        ? {
          tokens:usage.tokens ?? null,cost_micros:usage.cost_micros ?? null,
          wall_time_seconds:usage.wall_time_seconds ?? null,turns:usage.turns ?? null
        } : null;
      const usageEvent = usagePayload ? {
        id:commandKey('usage',plan.run.id,request.expectedGeneration),
        type:'run.usage',summary:'记录 Adapter 报告的用量',payload:{ usage:usagePayload }
      } : null;
      const settlementInput = {
        callId:activeEntry.budgetCallId,invocationId:activeEntry.budgetInvocationId,
        reportId:`execution:${request.expectedGeneration}:result`,
        kind:'cumulative', coverage:plan.subagents.mode === 'native'
          ? 'inclusive_children' : 'exclusive', final:true,
        trustedSource:'adapter_result', values,
        evidence:{ runId:plan.run.id, generation:request.expectedGeneration,
          processStatus:result?.processStatus ?? null }
      };
      if (usageEvent) {
        try {
          const combined = repository.recordAdapterExecutionUsage({
            projectId:trusted.projectId,missionId:trusted.missionId,
            runId:plan.run.id,actor:trusted.actor,
            expectedGeneration:request.expectedGeneration,
            event:usageEvent,budget:settlementInput
          });
          activeEntry.budgetSettlement = combined.budget;
          activeEntry.budgetUsageEventRecorded = true;
          return activeEntry.budgetSettlement;
        } catch {
          // The result may have arrived after lease loss. The trusted usage
          // still settles below; the original event stays on the normal path.
        }
      }
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          activeEntry.budgetSettlement = repository.budget.settleBudgetCall({
            projectId:trusted.projectId,...settlementInput
          });
          return activeEntry.budgetSettlement;
        } catch (error) { lastError = error; }
      }
      throw lastError;
    }

    const emitEvents = async (rawEvents, normalized = false) => {
      const incoming = normalized ? rawEvents : (() => {
        const uniqueRaw = [];
        for (const raw of rawEvents || []) {
          const id = raw?.id;
          if (id && emittedById.has(id)) {
            if (canonicalJson(emittedById.get(id)) !== canonicalJson(raw)) {
              throw createRuntimeError('INVALID_ADAPTER_REQUEST', '重复 Adapter 事件内容冲突');
            }
            continue;
          }
          uniqueRaw.push(raw);
        }
        return normalizeAdapterEvents(uniqueRaw, {
          runId: plan.run.id, secrets, lastSequence
        });
      })();
      for (const event of incoming) {
        if (emittedById.has(event.id)) {
          if (canonicalJson(emittedById.get(event.id)) !== canonicalJson(event)) {
            throw createRuntimeError('INVALID_ADAPTER_REQUEST', '重复 Adapter 事件内容冲突');
          }
          continue;
        }
        if (event.sequence <= lastSequence) {
          throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件顺序倒退');
        }
        const payload = {
          ...event.payload,
          ...(event.parentRuntimeAgentId ? { parentRuntimeAgentId: event.parentRuntimeAgentId } : {})
        };
        const written = repository.appendWorkerEvent({
          ...ids,
          runId: plan.run.id,
          actor: trusted.actor,
          expectedGeneration: request.expectedGeneration,
          event: {
            id: event.id,
            type: event.type,
            summary: event.summary,
            payload,
            ...(event.runtimeAgentId ? { runtimeAgentId: event.runtimeAgentId } : {})
          }
        });
        emittedById.set(event.id, event);
        lastSequence = event.sequence;
        if (event.type === 'tool.started') activeEntry.toolStartEventIds.add(event.id);
        if (written.id !== event.id) {
          throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件 ID 冲突');
        }
      }
    };

    try {
      try {
        await awaitControlled(
          control,
          () => assertRunBaselineCurrent(
            trusted, plan.run, 'post-permit', classification
          ),
          'post-permit-baseline'
        );
        assertControlUsable(control, 'post-permit-baseline');
        repository.validateRunLaunchCurrent({
          ...ids,
          runId: plan.run.id,
          actor: trusted.actor,
          expectedGeneration: request.expectedGeneration
        });
      } catch (error) {
        return await markUncertain({
          ...ids, actor:trusted.actor, generation:request.expectedGeneration
        }, plan, error, null, false, secrets);
      }
      if (plan.credentialRef) {
        try {
          credential = await awaitControlled(
            control,
            () => {
              assertControlUsable(control, 'post-permit-credential');
              repository.consumeProviderRateLimitRecoveryForLaunch(launchInput);
              assertControlUsable(control, 'post-permit-credential');
              return credentialStore.resolve({
                ref: plan.credentialRef,
                context: plan.credentialBinding
              });
            },
            'post-permit-credential'
          );
          assertControlUsable(control, 'post-permit-credential');
          repository.consumeProviderRateLimitRecoveryForLaunch(launchInput);
          secrets.push(credential);
        } catch (error) {
          return await markUncertain({
            ...ids, actor:trusted.actor, generation:request.expectedGeneration
          }, plan, error, null, false, secrets);
        }
      }
      let executionWorkspacePath = plan.workspacePath;
      if (worktreeManager) {
        try {
          assertControlUsable(control, 'post-permit-workspace');
          const postPermitWorkspace = await awaitControlled(
            control,
            () => verifyLaunchWorkspace({
              projectId:trusted.projectId,
              missionId:trusted.missionId,
              runId:plan.run.id,
              purpose:'post-permit',
              requireClean:plan.run.workspaceMode !== 'read_only',
              expectedHead:plan.run.workspaceMode === 'read_only'
                ? null : plan.run.baseCommit,
              requireActive:plan.run.workspaceMode !== 'read_only'
            }, classification),
            'post-permit-workspace'
          );
          assertControlUsable(control, 'post-permit-workspace');
          if (!sameRunWorkspaceRoot(plan.workspaceObservation, postPermitWorkspace)) {
            throw createRuntimeError('PATH_OUTSIDE_WORKSPACE',
              '发放启动许可后 Run 工作区被替换，拒绝调用执行器', {
                details:{ reason:'RUN_ROOT_CHANGED_AFTER_PERMIT' }
              });
          }
          executionWorkspacePath = postPermitWorkspace.path;
          repository.validateRunLaunchCurrent({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration
          });
        } catch (error) {
          return await markUncertain({
            ...ids, actor:trusted.actor, generation:request.expectedGeneration
          }, plan, error, null, false, secrets);
        }
      }
      try {
        await awaitControlled(
          control,
          () => assertRunBaselineCurrent(
            trusted, plan.run, 'post-permit-workspace', classification
          ),
          'post-permit-workspace-baseline'
        );
        assertControlUsable(control, 'post-permit-workspace-baseline');
        repository.validateRunLaunchCurrent({
          ...ids,
          runId: plan.run.id,
          actor: trusted.actor,
          expectedGeneration: request.expectedGeneration
        });
      } catch (error) {
        return await markUncertain({
          ...ids, actor:trusted.actor, generation:request.expectedGeneration
        }, plan, error, null, false, secrets);
      }
      const subagentController = plan.subagents.mode === 'native'
        ? createSubagentBudgetController({
          evaluation: plan.subagents,
          parentBudget:numericExecutionBudget(plan.budget, plan.subagents.policy.budget),
          parentSignal: controller.signal,
          budgetLedger:repository.budget || null,
          projectId:trusted.projectId, missionId:trusted.missionId,
          parentCallId:repository.budget ? budgetInvocationId : null,
          contract:plan.budget, capability:plan.adapter.enforcement,
          allocateReportSequence:() => {
            activeEntry.budgetReportSequence += 1;
            return activeEntry.budgetReportSequence;
          },
          onEvent: (type, payload) => {
            const nextSequence = Math.max(lastSequence, queuedSubagentSequence) + 1;
            queuedSubagentSequence = nextSequence;
            const next = {
              id: commandKey('subagent-event', plan.run.id, nextSequence),
              type,
              summary: type === 'run.subagent.aggregate' ? 'Runtime 子 Agent 聚合状态更新' : 'Runtime 子 Agent 状态更新',
              sequence: nextSequence,
              payload
            };
            subagentEventQueue = subagentEventQueue.then(() => {
              if (subagentEventError) return;
              return emitEvents([next], true);
            }).catch((error) => { subagentEventError = error; });
          }
        })
        : null;
      const executionContext = {
        runId: plan.run.id,
        projectId: trusted.projectId,
        missionId: trusted.missionId,
        provider: plan.run.provider,
        model: plan.run.model,
        reasoningLevel: plan.run.reasoningLevel,
        workspaceMode: plan.run.workspaceMode,
        workspacePath: executionWorkspacePath,
        generation: request.expectedGeneration,
        timeoutSeconds: plan.policy.execution_policy.timeout_seconds,
        maxRetries: plan.policy.execution_policy.max_retries,
        cancellation: plan.policy.execution_policy.cancellation,
        permissionScope: plan.permissionScope,
        budget: plan.budget,
        credential,
        signal: controller.signal,
        subagents: subagentController,
        // Assigned only by the final synchronous execution fence below.
        // Adapter callbacks cannot construct or replace this opaque evidence.
        async onStarted({ runtimeSessionId = null, processId = null }) {
          const receipt = repository.confirmRunStarted({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey('started', plan.run.id, request.expectedGeneration),
            executorSessionId: runtimeSessionId,
            processId
          }, executionAdmission);
          activeEntry.started = true;
          activeEntry.processId = processId;
          activeEntry.sessionId = runtimeSessionId;
          startedConfirmed = true;
          return receipt;
        },
        async emitEvent(event) {
          await emitEvents([event]);
        },
        async requestInput(rawInput) {
          if (!isJsonObject(rawInput)) {
            throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'requestInput 必须是对象');
          }
          const allowed = ['requestKey','reason','title','question','options','expiresAt',
            'pauseEvidence'];
          if (Object.keys(rawInput).some(key => !allowed.includes(key))
              || typeof rawInput.requestKey !== 'string' || !rawInput.requestKey.trim()
              || typeof rawInput.reason !== 'string' || !rawInput.reason.trim()
              || typeof rawInput.title !== 'string' || !rawInput.title.trim()
              || typeof rawInput.question !== 'string' || !rawInput.question.trim()
              || !Array.isArray(rawInput.options)) {
            throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'requestInput 参数无效');
          }
          if (rawInput.pauseEvidence !== undefined
              && (!isJsonObject(rawInput.pauseEvidence)
                || rawInput.pauseEvidence.reliablePause !== true
                || rawInput.pauseEvidence.noResourceUse !== true)) {
            throw createRuntimeError('BUDGET_PAUSE_UNPROVEN',
              '等待输入时暂停资源计时必须提供可靠且不继续消耗的证据');
          }
          const result = repository.beginRunInputWait({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey(
              'input-wait-' + rawInput.requestKey,
              plan.run.id,
              request.expectedGeneration
            ),
            requestKey: rawInput.requestKey,
            reason: rawInput.reason,
            title: rawInput.title,
            question: rawInput.question,
            options: rawInput.options,
            expiresAt: rawInput.expiresAt ?? null,
            ...(request.requestId ? { requestId: request.requestId } : {})
          });
          if (activeEntry.waiters.has(result.decisionId)) {
            throw createRuntimeError('RUN_INPUT_WAIT_EXISTS',
              '当前 Attempt 已在等待同一个输入 Decision');
          }
          if (result.replayed === true) {
            throw createRuntimeError('RUN_INPUT_REQUEST_REPLAYED',
              '该输入请求已经结束，Adapter 不能沿用旧 requestKey 重新等待');
          }
          if (rawInput.pauseEvidence && activeEntry.budgetCallId && repository.budget) {
            repository.budget.pauseBudgetTime({
              callId:activeEntry.budgetCallId, evidence:rawInput.pauseEvidence
            });
            activeEntry.budgetPaused = true;
          }
          return await new Promise((resolve, reject) => {
            activeEntry.waiters.set(result.decisionId, {
              resolve,
              reject,
              requestKey: rawInput.requestKey,
              delivery: null
            });
          });
        },
        async acknowledgeInput({ decisionId, deliveryId } = {}) {
          if (typeof decisionId !== 'string' || !decisionId
              || typeof deliveryId !== 'string' || !deliveryId) {
            throw createRuntimeError('INVALID_ADAPTER_REQUEST',
              'acknowledgeInput 需要 decisionId 与 deliveryId');
          }
          let budgetContext = {};
          if (repository.budget && activeEntry.budgetCallId) {
            try {
              if (activeEntry.budgetPaused) {
                repository.budget.resumeBudgetTime({ callId:activeEntry.budgetCallId });
                activeEntry.budgetPaused = false;
              }
              repository.budget.authorizeBudgetCallResume({
                projectId:trusted.projectId, callId:activeEntry.budgetCallId
              });
            } catch (error) {
              budgetContext = { budgetResume:false,
                budgetReason:error.code || 'BUDGET_EXHAUSTED' };
              activeEntry.budgetStopRequested = true;
              controller.abort('budget_exhausted');
            }
          }
          const requestResult = repository.confirmRunInputDelivery({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey(
              `input-delivered-${deliveryId}`,
              plan.run.id,
              request.expectedGeneration
            ),
            decisionId,
            deliveryId
          }, budgetContext);
          activeEntry.waiters.delete(decisionId);
          return requestResult;
        },
        async onLateResult(rawResult) {
          if (!activeEntry.budgetCallId || activeEntry.budgetSettlement) {
            return { recorded:false };
          }
          try {
            const normalized = normalizeAdapterResult(rawResult, {
              runId:plan.run.id, started:true, secrets
            });
            settleExecutionBudget(normalized);
            if (activeEntry.budgetStopRequested && repository.budget) {
              repository.budget.acknowledgeBudgetStop({
                callId:activeEntry.budgetCallId,
                confirmed:!['unknown','failed_to_start'].includes(normalized.processStatus),
                evidence:{ lateResult:true, processStatus:normalized.processStatus }
              });
            }
            return { recorded:true };
          } catch {
            // Keep the unresolved upper bound when late evidence cannot be trusted.
            return { recorded:false };
          }
        },
        async createArtifact(artifact) {
          try {
            const currentRun = repository.getAgentRun({
              projectId:trusted.projectId,missionId:trusted.missionId,id:plan.run.id
            });
            const currentDispatch = repository.getRunDispatch({
              projectId:trusted.projectId,missionId:trusted.missionId,runId:plan.run.id
            });
            const currentMission = repository.getMission(
              trusted.projectId,trusted.missionId
            );
            if (!currentRun || !currentDispatch || !currentMission) {
              throw createRuntimeError('RUN_NOT_FOUND','Run 当前实例不存在');
            }
            const storageKind = artifact?.storageKind ?? 'relative_path';
            const resourcePath = storageKind === 'relative_path'
              ? artifact?.storageRef ?? null : null;
            await authorizeMissionRunRequest({
              run:currentRun,
              dispatch:currentDispatch,
              mission:currentMission,
              actor:trusted.actor,
              expectedGeneration:request.expectedGeneration,
              action:'run.artifact',
              tool:'create_artifact',
              resourcePath,
              now:currentTime(),
              effectivePermissionScope:plan.permissionScope,
              artifactStorageKind:storageKind,
              worktreeManager
            });
            return repository.createWorkerArtifact({
              ...ids,
              runId: plan.run.id,
              actor: trusted.actor,
              expectedGeneration: request.expectedGeneration,
              artifact
            });
          } catch (error) {
            if (['PERMISSION_DENIED','PATH_OUTSIDE_WORKSPACE','RUN_NOT_ACTIVE',
              'RUN_LEASE_NOT_HELD'].includes(error?.code)) {
              try {
                await Promise.resolve(repository.auditSecurityDenial({
                  projectId:trusted.projectId,missionId:trusted.missionId,
                  runId:plan.run.id,action:'run.artifact',
                  reason:`${error.code}:authenticated`,
                  generation:request.expectedGeneration,resource:null
                }));
              } catch {
                // Audit persistence cannot turn a denial into an allow.
              }
            }
            throw error;
          }
        }
      };

      let executionAdmission = null;
      try {
        // This is the final synchronous fence before entering Adapter code.
        // No await is allowed between these checks and execute(), so a stop,
        // cancellation, lease loss, profile change or deadline can no longer
        // race a new child start through this JavaScript turn.
        assertControlUsable(control, 'pre-execute');
        repository.consumeProviderRateLimitRecoveryForLaunch(launchInput);
        assertControlUsable(control, 'pre-execute');
        if (controller.signal.aborted || activeEntry.cancelRequested) {
          throw createRuntimeError(
            'RUN_CANCELLATION_REQUESTED',
            'Run 已收到取消信号，禁止调用执行器'
          );
        }
        assertControlUsable(control, 'pre-execute');
        if (!control.setPhase('executing')) {
          throw controlError(
            control.reason || 'SCHEDULER_DISPATCH_STOPPED',
            'pre-execute'
          );
        }
        executionAdmission = repository.admitRunExecution(launchInput, {
          reservedAtPermit:true,
          invocationId: budgetInvocationId,
          timeoutSeconds: plan.policy.execution_policy.timeout_seconds
        });
        if (repository.budget) {
          const admitted = repository.getExecutionAdmission(executionAdmission);
          const call = admitted?.budgetCallId
            ? repository.budget.getBudgetCall({
              projectId:trusted.projectId, callId:admitted.budgetCallId
            }) : null;
          if (!call) throw createRuntimeError('BUDGET_CALL_NOT_FOUND', '最终执行准入缺少预算调用');
          activeEntry.budgetAdmitted = call.status === 'admitted';
          const effectiveBudget = executionBudgetFromCall(call);
          executionContext.budget = effectiveBudget;
          executionContext.timeoutSeconds = executionTimeoutSeconds(
            effectiveBudget, plan.policy.execution_policy.timeout_seconds
          );
          activeEntry.budgetCallId = call.id;
          activeEntry.budgetInvocationId = call.invocationId;
          activeEntry.budget = effectiveBudget;
        }
        Object.freeze(executionContext);
      } catch (error) {
        return await markUncertain({
          ...ids, actor:trusted.actor, generation:request.expectedGeneration
        }, plan, error, null, false, secrets);
      }

      let rawResult;
      try {
        rawResult = await plan.adapter.execute(executionContext);
      } catch (error) {
        const classified = classifyRuntimeError(
          error, 'RUNTIME_CRASHED', secrets, { classifyByMessage: false }
        );
        const reportedStarted = error?.started === true || startedConfirmed;
        if (!reportedStarted) {
          return await postLaunchFailure({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration, request
          }, plan, classified, secrets);
        }
        const errorStatus = typeof error?.processStatus === 'string'
          ? error.processStatus : 'unknown';
        const errorExitCode = Number.isSafeInteger(error?.exitCode)
          ? error.exitCode : null;
        const errorExitSignal = typeof error?.exitSignal === 'string'
          ? error.exitSignal : null;
        const outcome = classifyAdapterOutcome({
          processStatus: errorStatus,
          exitCode: errorExitCode,
          exitSignal: errorExitSignal,
          error: serializeRuntimeError(classified)
        }, {
          executorType: plan.run.executorType,
          startedConfirmed: reportedStarted
        });
        const outcomeError = outcome.error
          ? createRuntimeError(outcome.error.code, outcome.error.message, {
            details: outcome.error.details
          }) : classified;
        if (outcome.disposition !== 'failed') {
          return await markUncertain({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration
          }, plan, outcomeError, null, reportedStarted, secrets);
        }
        const normalizedError = serializeRuntimeError(outcomeError);
        try {
          const terminal = repository.recordFailedRun({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey('failed', plan.run.id, request.expectedGeneration),
            failureCode: normalizedError.code,
            failureSummary: normalizedError.message,
            exitCode: errorExitCode
          });
          const outcomeResult = clientResult(plan.run.id, {
            started: reportedStarted,
            runtimeSessionId: activeEntry.sessionId,
            processId: activeEntry.processId,
            processStatus: errorStatus,
            exitCode: errorExitCode,
            exitSignal: errorExitSignal,
            error: normalizedError,
            failureCode: normalizedError.code,
            failurePolicy: terminal.failurePolicy ?? null,
            runState: 'failed',
            dispatchStatus: terminal.status
          }, secrets);
          await captureOutcomeSnapshot({
            ...ids, actor:trusted.actor, requestId:request.requestId
          }, plan.run.id, true);
          return outcomeResult;
        } catch (recordError) {
          return await markUncertain({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration
          }, plan, recordError, null, reportedStarted, secrets);
        }
      }
      await subagentEventQueue;
      if (subagentEventError) {
        return await markUncertain({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan, subagentEventError, null, startedConfirmed, secrets);
      }

      let result;
      try {
        result = normalizeAdapterResult(rawResult, {
          runId: plan.run.id,
          started: startedConfirmed,
          secrets
        });
      } catch (error) {
        return await markUncertain({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan, error, null, startedConfirmed, secrets);
      }
      try {
        settleExecutionBudget(result);
      } catch (error) {
        return await markUncertain({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan, error, result, startedConfirmed, secrets);
      }
      if (activeEntry.budgetStopRequested) {
        activeEntry.budgetStopConfirmed = !['unknown','failed_to_start']
          .includes(result.processStatus);
      }
      activeEntry.sessionId = result.runtimeSessionId ?? activeEntry.sessionId;
      activeEntry.processId = result.processId ?? activeEntry.processId;

      if (result.runtimeSessionId !== null || result.processId !== null) {
        try {
          repository.bindRunRuntimeIdentity({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey('late-identity', plan.run.id, request.expectedGeneration),
            executorSessionId: result.runtimeSessionId,
            processId: result.processId
          });
        } catch (error) {
          return await markUncertain({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration
          }, plan, error, result, true, secrets);
        }
      }
      if (result.logRef) {
        try {
          repository.bindRunLogReference({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey('log-ref', plan.run.id, request.expectedGeneration),
            logRef: result.logRef
          });
        } catch (error) {
          return await markUncertain({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration
          }, plan, error, result, true, secrets);
        }
      }

      let budgetExceeded = null;
      try {
        await emitEvents(result.events, true);
        let usage = null;
        if (result.usage && Object.values(result.usage).some(value => value !== null)) {
          usage = {
            tokens: result.usage.tokens,
            cost_micros: result.usage.cost_micros,
            wall_time_seconds: result.usage.wall_time_seconds,
            turns: result.usage.turns
          };
          if (!activeEntry.budgetUsageEventRecorded) {
            repository.appendWorkerEvent({
              ...ids,
              runId: plan.run.id,
              [BUDGET_USAGE_ALREADY_RECORDED]:true,
              actor: trusted.actor,
              expectedGeneration: request.expectedGeneration,
              event: {
                id: commandKey('usage', plan.run.id, request.expectedGeneration),
                type: 'run.usage',
                summary: '记录 Adapter 报告的用量',
                payload: { usage }
              }
            });
          }
          if (!repository.budget) {
            const exceeded = [];
            for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
              if (usage[field] > plan.budget[field]) {
                exceeded.push({
                  scope: 'run', budget: field, limit: plan.budget[field], used: usage[field]
                });
              }
            }
            const missionUsageAfter = repository.getMissionBudgetUsage(ids);
            const missionBudget = plan.mission.budget && typeof plan.mission.budget === 'object'
              ? plan.mission.budget : {};
            for (const [budgetField, usageField] of [
              ['tokens', 'tokens'], ['cost_micros', 'costMicros'],
              ['wall_time_seconds', 'wallTimeSeconds'], ['turns', 'turns']
            ]) {
              const limit = missionBudget[budgetField];
              if (Number.isSafeInteger(limit) && missionUsageAfter[usageField] > limit) {
                exceeded.push({
                  scope: 'mission', budget: budgetField, limit,
                  used: missionUsageAfter[usageField]
                });
              }
            }
            if (exceeded.length) {
              budgetExceeded = { exceeded:true, items:exceeded };
              result.budgetExceeded = budgetExceeded;
              const causeAlreadyLocked = result.error !== null
                || ['timed_out','crashed','cancelled'].includes(result.processStatus);
              if (!causeAlreadyLocked) {
                result.error = serializeRuntimeError(createRuntimeError(
                  'BUDGET_EXHAUSTED', 'Adapter 报告的用量超过 Run 或 Mission 预算',
                  { details: exceeded[0] }
                ));
              }
            }
          }
        }
        if (repository.budget) {
          const items = (activeEntry.budgetSettlement?.events || [])
            .filter(event => event.kind === 'overage')
            .map(event => {
              const payload = JSON.parse(event.payload_json || '{}');
              return {
                scope:event.scope_kind, scopeId:event.scope_id, budget:event.resource,
                limit:payload.limit, used:payload.confirmed,
                overage:payload.overage, limitVersion:event.limit_version
              };
            });
          if (items.length) {
            budgetExceeded = { exceeded:true, items };
            result.budgetExceeded = budgetExceeded;
            const causeAlreadyLocked = result.error !== null
              || ['timed_out','crashed','cancelled'].includes(result.processStatus);
            if (!causeAlreadyLocked) {
              result.error = serializeRuntimeError(createRuntimeError(
                'BUDGET_EXHAUSTED', '可信用量超出分层预算硬限',
                { details: items[0] }
              ));
            }
          }
        }
        if (budgetExceeded === null) result.budgetExceeded = null;
      } catch (error) {
        return await markUncertain({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan, error, result, true, secrets);
      }

      const outcome = classifyAdapterOutcome(result,{
        executorType:plan.run.executorType,
        startedConfirmed
      });
      const outcomeError = outcome.error
        ? createRuntimeError(outcome.error.code,outcome.error.message,{
          details:outcome.error.details
        }) : null;
      if (outcome.disposition === 'uncertain') {
        return await markUncertain({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan, outcomeError, result, true, secrets);
      }
      if (outcome.disposition === 'launch_failure') {
        return await postLaunchFailure({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration, request
        }, plan, outcomeError, secrets);
      }
      if (outcome.disposition === 'cancelled') {
        try {
          const terminal = repository.confirmRunCancellation({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey('cancelled', plan.run.id, request.expectedGeneration)
          });
          const cancelledResult = clientResult(plan.run.id, {
            ...result,
            failureCode:'RUN_CANCELLED',
            runState: 'cancelled',
            dispatchStatus: terminal.status
          }, secrets);
          await captureOutcomeSnapshot({
            ...ids, actor:trusted.actor, requestId:request.requestId
          }, plan.run.id, true);
          return cancelledResult;
        } catch (recordError) {
          return await markUncertain({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration
          }, plan, recordError, result, startedConfirmed, secrets);
        }
      }
      if (outcome.disposition === 'failed') {
        try {
          const terminal = repository.recordFailedRun({
            ...ids,
            runId: plan.run.id,
            actor: trusted.actor,
            expectedGeneration: request.expectedGeneration,
            idempotencyKey: commandKey('failed', plan.run.id, request.expectedGeneration),
            failureCode: outcomeError.code,
            failureSummary: outcomeError.message,
            exitCode: result.exitCode
          });
          const failedResult = clientResult(plan.run.id, {
            ...result,
            error: serializeRuntimeError(outcomeError),
            failureCode: outcomeError.code,
            failurePolicy: terminal.failurePolicy ?? null,
            runState: 'failed',
            dispatchStatus: terminal.status
          }, secrets);
          await captureOutcomeSnapshot({
            ...ids, actor:trusted.actor, requestId:request.requestId
          }, plan.run.id, true);
          return failedResult;
        } catch (recordError) {
          return await markUncertain({
            ...ids, actor: trusted.actor, generation: request.expectedGeneration
          }, plan, recordError, result, startedConfirmed, secrets);
        }
      }

      // Only conforming terminal exit evidence reaches this branch. Exit code 0
      // (or an API's unavailable exit code) still requires independent
      // verification and therefore remains blocked/exited.
      try {
        const terminal = repository.recordRunExit({
          ...ids,
          runId: plan.run.id,
          actor: trusted.actor,
          expectedGeneration: request.expectedGeneration,
          idempotencyKey: commandKey('exit', plan.run.id, request.expectedGeneration),
          exitCode: result.exitCode
        });
        if (terminal.status === 'closed') {
          const exitError = createRuntimeError(
            'EXECUTOR_EXIT', '执行器以非零退出码结束', {
              details: { exitCode: result.exitCode }
            }
          );
          const exitResult = clientResult(plan.run.id, {
            ...result,
            error: serializeRuntimeError(exitError),
            failureCode: 'EXECUTOR_EXIT',
            failurePolicy: terminal.failurePolicy ?? null,
            runState: 'failed',
            dispatchStatus: terminal.status
          }, secrets);
          await captureOutcomeSnapshot({
            ...ids, actor:trusted.actor, requestId:request.requestId
          }, plan.run.id, true);
          return exitResult;
        }
        const blockedResult = clientResult(plan.run.id, {
          ...result,
          runState: 'blocked',
          dispatchStatus: terminal.status
        }, secrets);
        await captureOutcomeSnapshot({
          ...ids, actor:trusted.actor, requestId:request.requestId
        }, plan.run.id, true);
        return blockedResult;
      } catch (recordError) {
        return await markUncertain({
          ...ids, actor: trusted.actor, generation: request.expectedGeneration
        }, plan, recordError, result, startedConfirmed, secrets);
      }
    } finally {
      credential = null;
      secrets.length = 0;
      if (activeEntry.budgetCallId && activeEntry.budgetAdmitted !== true
          && repository.budget) {
        try {
          repository.budget.releaseBudgetCall({
            projectId:trusted.projectId, callId:activeEntry.budgetCallId,
            proof:{ provablyNotSent:true, source:'launcher_stopped_before_execute' }
          });
        } catch {
          // A later admission or recovery fact remains authoritative.
        }
      }
      if (activeEntry.budgetStopRequested && activeEntry.budgetCallId && repository.budget) {
        try {
          repository.budget.acknowledgeBudgetStop({
            callId:activeEntry.budgetCallId,
            confirmed:activeEntry.budgetStopConfirmed === true,
            evidence:{ runId:plan.run.id, generation:request.expectedGeneration,
              confirmedAtCompletion:activeEntry.budgetStopConfirmed === true }
          });
        } catch {
          // The original stop intent and execution result remain authoritative.
        }
      }
      activeEntry.closed = true;
      for (const waiter of activeEntry.waiters.values()) {
        waiter.reject(createRuntimeError('RUN_INPUT_WAIT_CLOSED',
          '执行 Attempt 已结束，等待输入会话不再可用'));
      }
      activeEntry.waiters.clear();
      active.delete(activeKey);
    }
  }

  function replayLaunchResult(runId, receipt) {
    return {
      runId,
      runtimeSessionId: null,
      processId: null,
      processStatus: receipt.status || 'already_launched',
      exitCode: null,
      exitSignal: null,
      started: false,
      replayed: receipt.replayed === true,
      launchGranted: false,
      verification: { status: 'pending', passed: false, independent: false }
    };
  }

  function rateLimitLaunchResult(runId, receipt, replayed = false) {
    const rateLimit = receipt?.rateLimit ?? null;
    return {
      runId,
      runtimeSessionId: null,
      processId: null,
      processStatus: 'rate_limited',
      exitCode: null,
      exitSignal: null,
      started: false,
      replayed,
      launchGranted: false,
      queued: receipt?.queued === true,
      rateLimited: true,
      retryAt: rateLimit?.blockedUntil ?? null,
      decisionId: receipt?.decisionId ?? null,
      rateLimit,
      runState: receipt?.runState ?? 'dispatching',
      dispatchStatus: receipt?.dispatchStatus ?? 'queued',
      verification: { status: 'pending', passed: false, independent: false }
    };
  }

  function clientResult(runId, value, secrets) {
    return {
      runId,
      runtimeSessionId: value.runtimeSessionId ?? null,
      processId: value.processId ?? null,
      processStatus: value.processStatus ?? 'unknown',
      exitCode: value.exitCode ?? null,
      exitSignal: value.exitSignal ?? null,
      started: value.started !== false,
      runState: value.runState,
      dispatchStatus: value.dispatchStatus ?? null,
      availability: {
        processId: (value.processId ?? null) !== null,
        exitCode: (value.exitCode ?? null) !== null
      },
      events: (value.events || []).map(event => ({
        id: event.id,
        sequence: event.sequence,
        type: event.type,
        summary: event.summary,
        runtimeAgentId: event.runtimeAgentId ?? null
      })),
      error: value.error ?? null,
      failureCode: value.failureCode ?? null,
      failurePolicy: value.failurePolicy ?? null,
      usage: value.usage ?? null,
      budgetExceeded: value.budgetExceeded ?? null,
      verification: { status: 'pending', passed: false, independent: false }
    };
  }

  async function cancel(trustedInput, rawRequest) {
    const trusted = requireTrusted(trustedInput, 'cancel');
    const request = requireRequest(rawRequest, cancelRequestFields);
    const ids = { projectId: trusted.projectId, missionId: trusted.missionId };
    const receipt = repository.cancelRunLifecycle({
      ...ids,
      runId: request.runId,
      actor: trusted.actor,
      expectedGeneration: request.expectedGeneration,
      expectedVersion: null,
      idempotencyKey: request.idempotencyKey,
      leaseOwnerOnly: trusted.role === 'worker',
      ...(trusted.role === 'worker' ? { pendingManagerOnly:true } : {}),
      ...(request.requestId ? { requestId: request.requestId } : {})
    });
    const activeKey = `${request.runId}\0${request.expectedGeneration}`;
    const activeEntry = active.get(activeKey);
    if (activeEntry && receipt.replayed !== true && receipt.reused !== true) {
      activeEntry.cancelRequested = true;
      activeEntry.controller.abort('cancel_requested');
      for (const waiter of activeEntry.waiters.values()) {
        waiter.reject(createRuntimeError('RUN_CANCELLED', '执行实例已取消，等待输入结束'));
      }
      activeEntry.waiters.clear();
    }
    return {
      runId: request.runId,
      status: 'cancel_requested',
      confirmed: false,
      activeInvocation: Boolean(activeEntry),
      requestVersion: receipt.version,
      generation: receipt.generation
    };
  }

  function signalCancellation(trustedInput, { runId, expectedGeneration }) {
    const trusted = requireTrusted(trustedInput, 'cancel');
    if (typeof runId !== 'string' || !runId
        || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', '取消信号参数无效');
    }
    if (trusted.role === 'worker') {
      const run = repository.getAgentRun({
        projectId:trusted.projectId, missionId:trusted.missionId, id:runId
      });
      if (!run || run.leaseOwner !== trusted.actor) {
        throw createRuntimeError('PERMISSION_DENIED',
          '只有当前 Run 租约持有人可以发送取消信号');
      }
    }
    const activeKey = `${runId}\0${expectedGeneration}`;
    const activeEntry = active.get(activeKey);
    let signalSent = false;
    if (activeEntry && !activeEntry.cancelRequested) {
      activeEntry.cancelRequested = true;
      activeEntry.controller.abort('cancel_requested');
      for (const waiter of activeEntry.waiters.values()) {
        waiter.reject(createRuntimeError('RUN_CANCELLED', '执行实例已取消，等待输入结束'));
      }
      activeEntry.waiters.clear();
      signalSent = true;
    }
    return {
      runId,
      generation: expectedGeneration,
      activeInvocation: Boolean(activeEntry),
      signalSent,
      confirmed: false,
      trustedActor: trusted.actor
    };
  }

  async function deliverInput(trustedInput, rawRequest) {
    const trusted = requireTrusted(trustedInput, 'input');
    const request = requireRequest(rawRequest, inputDeliveryFields);
    if (typeof request.decisionId !== 'string' || !request.decisionId
        || typeof request.deliveryId !== 'string' || !request.deliveryId) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST',
        '输入投递需要 decisionId 与 deliveryId');
    }
    const ids = { projectId: trusted.projectId, missionId: trusted.missionId };
    const activeKey = `${request.runId}\0${request.expectedGeneration}`;
    const activeEntry = active.get(activeKey);
    const waiter = activeEntry?.waiters.get(request.decisionId) || null;
    if (!activeEntry || activeEntry.closed || !waiter) {
      throw createRuntimeError('RUN_INPUT_SESSION_UNAVAILABLE',
        '当前没有可安全投递的同会话等待实例');
    }
    if (repository.budget && activeEntry.budgetCallId) {
      if (activeEntry.budgetStopRequested) {
        throw createRuntimeError('BUDGET_STOP_REQUESTED',
          '预算停止意图已经生效，不能向该执行实例投递新的唤醒输入');
      }
      try {
        repository.budget.authorizeBudgetCallResume({
          projectId:trusted.projectId, callId:activeEntry.budgetCallId
        });
      } catch (error) {
        throw createRuntimeError(error.code || 'BUDGET_EXHAUSTED', error.message,
          { details:error.details || {} });
      }
    }
    const receipt = repository.beginRunInputDelivery({
      ...ids,
      runId: request.runId,
      actor: trusted.actor,
      expectedGeneration: request.expectedGeneration,
      idempotencyKey: request.idempotencyKey,
      decisionId: request.decisionId,
      deliveryId: request.deliveryId,
      ...(request.requestId ? { requestId: request.requestId } : {})
    });
    const decision = repository.getHumanDecision({
      ...ids, id: request.decisionId
    });
    if (!decision || decision.status !== 'approved'
        || !Object.hasOwn(decision.resolution ?? {}, 'answer')) {
      throw createRuntimeError('RUN_INPUT_NOT_APPROVED',
        '绑定的人工输入已失效');
    }
    if (waiter.delivery && waiter.delivery !== request.deliveryId) {
      throw createRuntimeError('RUN_INPUT_DELIVERY_PENDING',
        '同一等待输入已使用其他投递标识');
    }
    waiter.delivery = request.deliveryId;
    waiter.resolve({
      decisionId: request.decisionId,
      deliveryId: request.deliveryId,
      requestKey: waiter.requestKey,
      answer: structuredClone(decision.resolution.answer)
    });
    return {
      runId: request.runId,
      decisionId: request.decisionId,
      deliveryId: request.deliveryId,
      status: 'delivery_requested',
      generation: receipt.generation,
      answerDigest: receipt.answerDigest,
      confirmed: false,
      activeInvocation: true,
      replayed: receipt.replayed === true
    };
  }

  function status(trustedInput, { runId }) {
    const trusted = requireTrusted(trustedInput, 'status');
    if (typeof runId !== 'string' || !runId) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'runId 无效');
    }
    const ids = { projectId: trusted.projectId, missionId: trusted.missionId };
    const run = repository.getAgentRun({ ...ids, id: runId });
    if (!run) throw createRuntimeError('RUN_NOT_FOUND', '当前 Mission 下不存在该 Run');
    const dispatch = repository.getRunDispatch({ ...ids, runId });
    const activeEntry = active.get(`${runId}\0${run.leaseGeneration}`);
    const budgetCall = repository.budget && activeEntry?.budgetInvocationId
      ? repository.budget.getBudgetCallByInvocation({
        projectId:trusted.projectId, invocationId:activeEntry.budgetInvocationId
      }) : null;
    const settlementFailures = [...detachedRateLimitSettlementFailures.values()]
      .filter(item => item.runId === runId)
      .sort((left, right) => left.sequence - right.sequence)
      .slice(-64)
      .map(item => ({
        invocationId: item.invocationId,
        generation: item.generation,
        attempts: item.attempts,
        maximumAttempts: item.maximumAttempts,
        terminal: item.attempts >= item.maximumAttempts,
        code: item.code,
        message: item.message,
        retryAvailable: Boolean(item.retrySettlement)
          && item.attempts < item.maximumAttempts
      }));
    const settlementFailure = settlementFailures
      .filter(item => item.generation === run.leaseGeneration)
      .at(-1) || null;
    let exitCode = run.exitCode ?? null;
    if (exitCode === null && ['exited', 'closed'].includes(dispatch?.status)) {
      const exitEvents = repository.listRunEventsAfterCursor({
        ...ids, runId, type: 'executor.exited', limit: 10
      });
      const latest = exitEvents.at(-1);
      if (Number.isSafeInteger(latest?.payload?.exitCode)) exitCode = latest.payload.exitCode;
    }
    const verificationEvents = [
      ...repository.listRunEventsAfterCursor({
        ...ids, runId, type: 'run.verified', limit: 200
      }),
      ...repository.listRunEventsAfterCursor({
        ...ids, runId, type: 'run.verification_failed', limit: 200
      })
    ].filter(event => event.payload?.attempt === run.attempt
      && event.payload?.generation === run.leaseGeneration)
      .sort((left,right) => right.sequence - left.sequence);
    const verified = verificationEvents[0] || null;
    const verification = verified
      ? {
        status: verified.type === 'run.verified' ? 'passed' : 'failed',
        passed: verified.type === 'run.verified',
        independent: true,
        verificationId: verified.payload.verificationId ?? null,
        verifierId: verified.payload.verifierId ?? null,
        evidenceDigest: verified.payload.evidenceDigest ?? null,
        verifiedAt: verified.createdAt ?? null
      }
      : {
        status: run.state === 'completed' ? 'integrity_error'
          : ['failed','cancelled'].includes(run.state) ? 'not_applicable' : 'pending',
        passed: false,
        independent: false
      };
    const cancellationEvents = [
      ...repository.listRunEventsAfterCursor({
        ...ids, runId, type: 'run.cancel.requested', limit: 200
      }),
      ...repository.listRunEventsAfterCursor({
        ...ids, runId, type: 'run.cancel.confirmed', limit: 200
      })
    ].filter(event => (event.payload?.generation ?? null) === run.leaseGeneration);
    const cancelRequested = cancellationEvents.some(event =>
      event.type === 'run.cancel.requested');
    const cancelConfirmed = cancellationEvents.some(event =>
      event.type === 'run.cancel.confirmed')
      || run.state === 'cancelled';
    return {
      runId,
      runtimeSessionId: run.executorSessionId ?? null,
      processId: run.processId ?? null,
      processStatus: dispatch?.status ?? 'not_dispatched',
      exitCode,
      runState: run.state,
      leaseGeneration: run.leaseGeneration,
      leaseExpiresAt: run.leaseExpiresAt ?? null,
      activeInvocation: Boolean(activeEntry),
      recoveryRequired: dispatch?.status === 'uncertain',
      awaitingInput: run.state === 'waiting_input',
      pendingInputDecisionIds: repository.listHumanDecisions({
        ...ids, runId, status: 'pending'
      }).map(decision => decision.id),
      cancellation: {
        requested: cancelRequested,
        confirmed: cancelConfirmed,
        status: cancelConfirmed ? 'confirmed' : cancelRequested ? 'requested' : 'none'
      },
      rateLimitSettlementFailure: settlementFailure,
      rateLimitSettlementFailures: settlementFailures,
      budget: budgetCall ? {
        callId:budgetCall.id, status:budgetCall.status,
        deadlineAt:budgetCall.deadlineAt, allowed:budgetCall.allowed,
        stopRequested:activeEntry?.budgetStopRequested === true
      } : null,
      failureCode: run.failureCode ?? null,
      verification
    };
  }

  function enforceBudgetStops({ projectId = null, missionId = null } = {}) {
    if (!repository.budget) return { attempted:0, sent:[], unavailable:[] };
    const intents = repository.budget.listBudgetStops({ projectId, missionId })
      .filter(item => ['pending','sent'].includes(item.state) && item.attempts < 3);
    const sent = [];
    const unavailable = [];
    for (const intent of intents) {
      const activeKey = `${intent.runId}\0${intent.generation}`;
      const entry = active.get(activeKey);
      const target = budgetStopTargets.get(intent.callId) || null;
      if ((!entry || entry.closed || entry.budgetCallId !== intent.callId) && !target) {
        unavailable.push({ intentId:intent.id, callId:intent.callId,
          runId:intent.runId, generation:intent.generation });
        continue;
      }
      if (entry && !entry.closed && entry.budgetCallId === intent.callId) {
        entry.budgetStopRequested = true;
        entry.controller.abort('budget_exhausted');
        for (const waiter of entry.waiters.values()) {
          waiter.reject(createRuntimeError('BUDGET_EXHAUSTED',
            '预算硬限已要求停止当前执行实例'));
        }
        entry.waiters.clear();
      } else {
        target.controller.abort('budget_exhausted');
      }
      const marked = repository.budget.markBudgetStopSent({ intentId:intent.id });
      sent.push({ intentId:intent.id, callId:intent.callId,
        runId:intent.runId, generation:intent.generation,
        attempts:marked.attempts, replayed:marked.replayed === true });
    }
    return { attempted:intents.length, sent, unavailable };
  }

  function registerBudgetStopTarget(callId, controller) {
    if (typeof callId !== 'string' || !callId || !(controller instanceof AbortController)) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', '预算停止目标无效');
    }
    budgetStopTargets.set(callId,{ controller });
  }
  function unregisterBudgetStopTarget(callId) {
    budgetStopTargets.delete(callId);
  }

  function inspectBudgetCapabilities(trustedInput, { runId } = {}) {
    const trusted = requireTrusted(trustedInput, 'status');
    if (!repository.budget) {
      throw createRuntimeError('BUDGET_LEDGER_UNAVAILABLE', '当前服务实例没有预算账本');
    }
    if (typeof runId !== 'string' || !runId) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'runId 无效');
    }
    const run = repository.getAgentRun({
      projectId:trusted.projectId, missionId:trusted.missionId, id:runId
    });
    if (!run) throw createRuntimeError('RUN_NOT_FOUND', 'Run 不存在');
    const inspected = runtimeMatrix.inspectSnapshot(run.profileSnapshot);
    const row = inspected.reason === 'matched' ? inspected.row : null;
    const adapter = row ? adapterMap.get(adapterIdentityKey({
      provider:row.provider,executorType:row.executorType,runtime:row.runtime,
      version:row.version,model:row.model,platform:row.platform
    })) || null : null;
    return {
      adapterAvailable:Boolean(adapter),
      ...repository.budget.getBudgetCapabilities({
        projectId:trusted.projectId, missionId:trusted.missionId, runId,
        capability:adapter?.enforcement || {}
      })
    };
  }

  return Object.freeze({
    launch, cancel, signalCancellation, status, deliverInput,
    enforceBudgetStops, inspectBudgetCapabilities,
    registerBudgetStopTarget, unregisterBudgetStopTarget
  });
}
