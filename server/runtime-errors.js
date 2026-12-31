const TAXONOMY = Object.freeze({
  MODEL_UNAVAILABLE: { category: 'model_unavailable', retryable: true },
  AUTH_FAILED: { category: 'authentication', retryable: false },
  RATE_LIMITED: { category: 'rate_limit', retryable: true },
  PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED: {
    category: 'provider_rate_limit', retryable: true, status: 503
  },
  RUN_TIMEOUT: { category: 'timeout', retryable: false },
  ADAPTER_PREFLIGHT_TIMEOUT: { category: 'timeout', retryable: false, status: 504 },
  ADAPTER_LAUNCH_TIMEOUT: { category: 'timeout', retryable: false, status: 504 },
  RUNTIME_CRASHED: { category: 'crash', retryable: false },
  EXECUTOR_EXIT: { category: 'execution_exit', retryable: false, status: 409 },
  RUNTIME_CAPABILITY_UNMET: { category: 'capability_unmet', retryable: false, status: 409 },
  RUNTIME_BINDING_INVALID: { category: 'binding_invalid', retryable: false, status: 409 },
  RUNTIME_REQUIREMENTS_REQUIRED: { category: 'capability_unmet', retryable: false, status: 400 },
  PROFILE_CONFIG_REQUIRED: { category: 'binding_invalid', retryable: false, status: 409 },
  PERMISSION_DENIED: { category: 'permission_denied', retryable: false, status: 403 },
  BUDGET_EXHAUSTED: { category: 'budget_exhausted', retryable: false, status: 409 },
  CANCEL_REQUESTED: { category: 'cancel_requested', retryable: false },
  CANCEL_NOT_CONFIRMED: { category: 'cancel_unconfirmed', retryable: true },
  RUN_CANCELLED: { category: 'cancelled', retryable: false, status: 409 },
  EXECUTION_UNCERTAIN: { category: 'uncertain', retryable: false, status: 409 },
  CREDENTIAL_UNAVAILABLE: { category: 'credential', retryable: false, status: 409 },
  CREDENTIAL_SCOPE_MISMATCH: { category: 'credential', retryable: false, status: 403 },
  CREDENTIAL_BACKEND_UNAVAILABLE: { category: 'credential', retryable: false, status: 503 },
  PATH_OUTSIDE_WORKSPACE: { category: 'permission_denied', retryable: false, status: 403 },
  COMMAND_POLICY_DENIED: { category: 'permission_denied', retryable: false, status: 403 },
  HIGH_RISK_ACTION_UNAUTHORIZED: { category: 'permission_denied', retryable: false, status: 403 },
  RUNTIME_OUTPUT_LIMIT: { category: 'runtime_output_limit', retryable: false },
  ADAPTER_UNAVAILABLE: { category: 'adapter_unavailable', retryable: false, status: 503 },
  INVALID_ADAPTER_REQUEST: { category: 'invalid_request', retryable: false, status: 400 },
  START_CONFIRMATION_FAILED: { category: 'start_confirmation', retryable: false, status: 409 },
  WORKSPACE_REQUIRED: { category: 'workspace', retryable: false, status: 409 },
  // Worktree Manager and trusted Git boundary.
  GIT_EXECUTABLE_UNAVAILABLE: { category: 'git', retryable: false, status: 503 },
  GIT_VERSION_UNSUPPORTED: { category: 'git', retryable: false, status: 409 },
  GIT_CAPABILITY_UNAVAILABLE: { category: 'git', retryable: false, status: 409 },
  GIT_CONFIG_UNSAFE: { category: 'git', retryable: false, status: 409 },
  GIT_TIMEOUT: { category: 'git', retryable: true, status: 504 },
  GIT_OUTPUT_LIMIT: { category: 'git', retryable: false, status: 409 },
  GIT_LOCKED: { category: 'git', retryable: true, status: 409 },
  GIT_COMMAND_FAILED: { category: 'git', retryable: false, status: 500 },
  GIT_COMMAND_INVALID: { category: 'git', retryable: false, status: 400 },
  NOT_GIT_REPOSITORY: { category: 'git', retryable: false, status: 409 },
  PROJECT_REPOSITORY_NOT_AUTHORIZED: { category: 'permission_denied', retryable: false, status: 403 },
  WORKSPACE_NOT_REPOSITORY_ROOT: { category: 'workspace', retryable: false, status: 409 },
  WORKSPACE_UNSAFE: { category: 'workspace', retryable: false, status: 409 },
  WORKSPACE_NOT_CLEAN: { category: 'workspace', retryable: false, status: 409 },
  WORKSPACE_UNSUPPORTED_CONTENT: { category: 'workspace', retryable: false, status: 409 },
  BASE_COMMIT_UNAVAILABLE: { category: 'workspace', retryable: false, status: 409 },
  DEFAULT_BRANCH_UNKNOWN: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_ROOT_UNAVAILABLE: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_ROOT_WRITE_DENIED: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_ROOT_LOW_SPACE: { category: 'workspace', retryable: false, status: 507 },
  WORKTREE_ROOT_OVERLAP: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_PATH_CONFLICT: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_BRANCH_CONFLICT: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_IDENTITY_MISMATCH: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_BINDING_MISSING: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_RECOVERY_REQUIRED: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_NOT_CLEAN: { category: 'workspace', retryable: false, status: 409 },
  WORKTREE_CLEANUP_UNAVAILABLE: { category: 'workspace', retryable: false, status: 409 },
  SNAPSHOT_INVALID: { category: 'snapshot', retryable: false, status: 409 },
  INTEGRATION_INPUT_INVALID: { category: 'integration', retryable: false, status: 409 },
  INTEGRATION_CONFLICT: { category: 'integration', retryable: false, status: 409 },
  INTEGRATION_CHECK_FAILED: { category: 'integration', retryable: false, status: 409 },
  INTEGRATION_NOT_READY: { category: 'integration', retryable: false, status: 409 },
  INTEGRATION_ALREADY_ACTIVE: { category: 'integration', retryable: false, status: 409 },
  WORKTREE_MANAGER_UNAVAILABLE: { category: 'workspace', retryable: false, status: 503 },
  DEPENDENCY_BASELINE_REQUIRED: { category: 'integration', retryable: false, status: 409 },
  // Existing dispatch/repository codes remain stable and are classified here.
  RUNTIME_BINDING_REQUIRED: { category: 'binding_invalid', retryable: false, status: 409 },
  INVALID_RUNTIME_CAPABILITY: { category: 'binding_invalid', retryable: false, status: 400 },
  RUN_LEASE_NOT_HELD: { category: 'lease', retryable: false, status: 409 },
  RUN_LAUNCH_PERMIT_MISSING: { category: 'lease', retryable: false, status: 409 },
  RUN_EXECUTION_ADMISSION_INVALID: { category: 'lease', retryable: false, status: 409 },
  PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH:
    { category: 'invalid_request', retryable: false, status: 409 },
  PROVIDER_RATE_LIMIT_RECOVERY_NOT_CONSUMED:
    { category: 'provider_rate_limit', retryable: false, status: 409 },
  RUN_NOT_FOUND: { category: 'not_found', retryable: false, status: 404 },
  // Run lifecycle, retry, input and verification domain codes.
  INVALID_RUN_LIFECYCLE_COMMAND: { category: 'invalid_request', retryable: false, status: 400 },
  INVALID_VERIFICATION_EVIDENCE: { category: 'verification', retryable: false, status: 409 },
  RUN_VERIFIER_UNAVAILABLE: { category: 'verification_unavailable', retryable: false, status: 503 },
  RUN_VERIFICATION_UNAVAILABLE: { category: 'verification_unavailable', retryable: false, status: 503 },
  RUN_ACCEPTANCE_EVIDENCE_INCOMPLETE: { category: 'verification', retryable: false, status: 409 },
  RUN_ACCEPTANCE_EVIDENCE_CONFLICT: { category: 'verification', retryable: false, status: 409 },
  RUN_VERIFICATION_EVIDENCE_INVALID: { category: 'verification', retryable: false, status: 409 },
  RUN_VERIFICATION_WORKSPACE_INVALID: { category: 'verification', retryable: false, status: 409 },
  RUN_VERIFICATION_ARTIFACT_MISMATCH: { category: 'verification', retryable: false, status: 409 },
  RUN_REQUIRED_ARTIFACT_MISSING: { category: 'verification', retryable: false, status: 409 },
  RUN_REQUIRED_ARTIFACT_AMBIGUOUS: { category: 'verification', retryable: false, status: 409 },
  RUN_REQUIRED_ARTIFACT_INVALID: { category: 'verification', retryable: false, status: 409 },
  RUN_ARTIFACT_VERIFICATION_FAILED: { category: 'verification', retryable: false, status: 409 },
  RUN_WORKSPACE_VERIFICATION_FAILED: { category: 'verification', retryable: false, status: 409 },
  RUN_VERIFICATION_PLAN_REQUIRED: { category: 'verification', retryable: false, status: 409 },
  RUN_EXIT_EVIDENCE_REQUIRED: { category: 'verification', retryable: false, status: 409 },
  RUN_EXIT_EVIDENCE_INVALID: { category: 'verification', retryable: false, status: 409 },
  RUN_NOT_AWAITING_VERIFICATION: { category: 'execution_state', retryable: false, status: 409 },
  RUN_INPUT_SESSION_UNAVAILABLE: { category: 'input_unavailable', retryable: false, status: 409 },
  RUN_INPUT_REQUEST_REPLAYED: { category: 'input_conflict', retryable: false, status: 409 },
  RUN_INPUT_WAIT_CLOSED: { category: 'input_unavailable', retryable: false, status: 409 },
  RUN_INPUT_WAIT_EXISTS: { category: 'input_conflict', retryable: false, status: 409 },
  RUN_INPUT_DELIVERY_PENDING: { category: 'input_pending', retryable: false, status: 409 },
  RUN_INPUT_NOT_APPROVED: { category: 'input_unavailable', retryable: false, status: 409 },
  RUN_INPUT_BLOCKED: { category: 'input_blocked', retryable: false, status: 409 },
  RUN_INPUT_WAIT_FAILED: { category: 'input_unavailable', retryable: false, status: 409 },
  RUN_INPUT_TOO_LARGE: { category: 'input_invalid', retryable: false, status: 409 },
  RUN_INPUT_ALREADY_DELIVERED: { category: 'input_conflict', retryable: false, status: 409 },
  RUN_INPUT_DECISION_INVALID: { category: 'input_invalid', retryable: false, status: 409 },
  RUN_INPUT_DELIVERY_REQUIRED: { category: 'input_invalid', retryable: false, status: 409 },
  RUN_NOT_ACTIVE: { category: 'execution_state', retryable: false, status: 409 },
  RUN_NOT_WAITING_INPUT: { category: 'execution_state', retryable: false, status: 409 },
  RUN_ATTEMPT_CONFLICT: { category: 'execution_conflict', retryable: false, status: 409 },
  RUN_ATTEMPT_MISMATCH: { category: 'execution_conflict', retryable: false, status: 409 },
  RUN_EXECUTION_POLICY_MISSING: { category: 'binding_invalid', retryable: false, status: 409 },
  RUN_EXECUTION_POLICY_INVALID: { category: 'binding_invalid', retryable: false, status: 409 },
  RUN_PROCESS_IDENTITY_CONFLICT: { category: 'binding_invalid', retryable: false, status: 409 },
  RUN_SESSION_IDENTITY_CONFLICT: { category: 'binding_invalid', retryable: false, status: 409 },
  RUN_LOG_REFERENCE_CONFLICT: { category: 'execution_conflict', retryable: false, status: 409 },
  RUN_CANCELLATION_REQUESTED: { category: 'cancel_requested', retryable: false, status: 409 },
  CANCEL_CONFIRMATION_REQUIRES_RECOVERY: { category: 'cancel_unconfirmed', retryable: false, status: 409 },
  RUN_ALREADY_TERMINAL: { category: 'execution_state', retryable: false, status: 409 },
  RUN_RETRY_REQUIRED: { category: 'retry', retryable: false, status: 409 },
  RUN_RETRY_NOT_ALLOWED: { category: 'retry', retryable: false, status: 409 },
  RUN_RETRY_BACKOFF_PENDING: { category: 'retry', retryable: true, status: 409 },
  RUN_RETRY_ALREADY_CREATED: { category: 'retry', retryable: false, status: 409 },
  RUN_RETRY_STATE_INVALID: { category: 'retry', retryable: false, status: 409 },
  RUN_COMPLETION_CONFLICT: { category: 'idempotency_conflict', retryable: false, status: 409 },
  RUN_COMPLETION_ARTIFACT_INVALID: { category: 'execution_conflict', retryable: false, status: 409 },
  RUN_PLAN_NOT_APPROVED: { category: 'plan_invalid', retryable: false, status: 409 },
  RUN_PLAN_SUPERSEDED: { category: 'plan_invalid', retryable: false, status: 409 },
  PLAN_EVIDENCE_STALE: { category: 'plan_invalid', retryable: false, status: 409 },
  PLAN_WORKSTREAM_MISSING: { category: 'plan_invalid', retryable: false, status: 409 },
  RUN_PROFILE_CHANGED: { category: 'binding_invalid', retryable: false, status: 409 },
  RUN_PROFILE_MISMATCH: { category: 'binding_invalid', retryable: false, status: 409 },
  PROFILE_VERSION_CONFLICT: { category: 'binding_invalid', retryable: false, status: 409 },
  RUN_TASK_NOT_READY: { category: 'task', retryable: false, status: 409 },
  RUN_TASK_DEPENDENCY_UNRESOLVED: { category: 'task', retryable: false, status: 409 },
  TASK_NOT_FOUND: { category: 'not_found', retryable: false, status: 404 },
  TASK_UNAVAILABLE: { category: 'task', retryable: false, status: 409 },
  MISSION_NOT_READY: { category: 'mission', retryable: false, status: 409 },
  MISSION_CONCURRENCY_LIMIT: { category: 'concurrency', retryable: false, status: 409 },
  PLAN_CONCURRENCY_LIMIT: { category: 'concurrency', retryable: false, status: 409 },
  WORKSTREAM_SERIAL_CONFLICT: { category: 'concurrency', retryable: false, status: 409 },
  PROJECT_ACTIVE_MISSION_CONFLICT: { category: 'mission', retryable: false, status: 409 },
  PROVIDER_RATE_LIMITED: { category: 'rate_limit', retryable: true, status: 429 },
  RATE_LIMIT_EXHAUSTED: { category: 'rate_limit', retryable: false, status: 429 },
  RATE_LIMIT_DECISION_FAILED: { category: 'rate_limit', retryable: false, status: 409 },
  RUN_RECOVERY_REQUIRED: { category: 'uncertain', retryable: false, status: 409 },
  SCHEDULER_DISPATCH_STOPPED: { category: 'stopped', retryable: false, status: 409 },
  RECOVERY_NOT_CONFIRMED: { category: 'recovery', retryable: false, status: 409 },
  RECOVERY_FAILED: { category: 'recovery', retryable: false, status: 409 },
  DISPATCH_CONFLICT: { category: 'execution_conflict', retryable: false, status: 409 },
  DISPATCH_NOT_QUEUED: { category: 'execution_state', retryable: false, status: 409 },
  RUN_VERSION_CONFLICT: { category: 'execution_conflict', retryable: false, status: 409 },
  RUN_VERSION_EXHAUSTED: { category: 'execution_conflict', retryable: false, status: 409 },
  RUN_LEASE_EXHAUSTED: { category: 'lease', retryable: false, status: 409 },
  COMMAND_NOT_RECORDED: { category: 'persistence', retryable: false, status: 409 },
  EVENT_ID_CONFLICT: { category: 'idempotency_conflict', retryable: false, status: 409 },
  ARTIFACT_VERIFICATION_CONFLICT: { category: 'verification', retryable: false, status: 409 },
  IDEMPOTENCY_KEY_CONFLICT: { category: 'idempotency_conflict', retryable: false, status: 409 },
  WORKSPACE_CONFLICT: { category: 'workspace', retryable: false, status: 409 },
  READ_ONLY_REQUIRED: { category: 'permission_denied', retryable: false, status: 409 }
});

const secretPatterns = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*[^\s,;]{4,}/gi
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactSecrets(value, secrets = []) {
  let text = String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      text = text.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]');
    }
  }
  for (const pattern of secretPatterns) text = text.replace(pattern, '[REDACTED]');
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function safeDetailValue(value, secrets = [], depth = 0) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return redactSecrets(value, secrets).slice(0, 512);
  if (depth >= 2 || !value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 16).map(item => safeDetailValue(item, secrets, depth + 1))
      .filter(item => item !== undefined);
  }
  return Object.fromEntries(Object.entries(value).slice(0, 24).map(([key, item]) => {
    const cleanKey = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) ? key : 'field';
    const cleanValue = safeDetailValue(item, secrets, depth + 1);
    return cleanValue === undefined ? null : [cleanKey, cleanValue];
  }).filter(Boolean));
}

export function safeDetails(details, secrets = []) {
  const value = safeDetailValue(details, secrets);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function createRuntimeError(code, message, options = {}) {
  const entry = TAXONOMY[code] ?? { category: 'runtime', retryable: Boolean(options.retryable) };
  const error = new Error(redactSecrets(message || code, options.secrets || []));
  error.code = code;
  error.category = options.category || entry.category;
  error.retryable = options.retryable ?? entry.retryable;
  error.status = options.status ?? entry.status;
  error.details = safeDetails(options.details || {}, options.secrets || []);
  return error;
}

export function classifyRuntimeError(
  error, fallbackCode = 'RUNTIME_CRASHED', secrets = [],
  { classifyByMessage = true } = {}
) {
  if (error?.code && TAXONOMY[error.code]) return error;
  if (!classifyByMessage) {
    return createRuntimeError(fallbackCode, 'Runtime 执行失败', { secrets });
  }
  const message = redactSecrets(error?.message || String(error || ''), secrets);
  if (/timeout|timed out|etimedout/i.test(message)) return createRuntimeError('RUN_TIMEOUT', '执行超时');
  if (/rate.?limit|\b429\b/i.test(message)) return createRuntimeError('RATE_LIMITED', 'Provider 触发限流');
  if (/unauthori[sz]ed|forbidden|\b401\b|\b403\b|authentication/i.test(message)) {
    return createRuntimeError('AUTH_FAILED', 'Provider 认证失败');
  }
  if (/model.*(?:not found|unavailable)|model_not_found/i.test(message)) {
    return createRuntimeError('MODEL_UNAVAILABLE', '模型不可用');
  }
  return createRuntimeError(fallbackCode, 'Runtime 执行失败', { secrets });
}

export function serializeRuntimeError(error) {
  const code = error?.code && TAXONOMY[error.code] ? error.code : 'RUNTIME_CRASHED';
  const entry = TAXONOMY[code];
  return {
    code,
    category: error?.category || entry.category,
    message: redactSecrets(error?.message || code),
    retryable: error?.retryable ?? entry.retryable,
    details: safeDetails(error?.details || {})
  };
}

export function runtimeErrorTaxonomy() {
  return structuredClone(TAXONOMY);
}
