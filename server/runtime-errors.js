const TAXONOMY = Object.freeze({
  MODEL_UNAVAILABLE: { category: 'model_unavailable', retryable: true },
  AUTH_FAILED: { category: 'authentication', retryable: false },
  RATE_LIMITED: { category: 'rate_limit', retryable: true },
  RUN_TIMEOUT: { category: 'timeout', retryable: false },
  RUNTIME_CRASHED: { category: 'crash', retryable: false },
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
  // Existing dispatch/repository codes remain stable and are classified here.
  RUNTIME_BINDING_REQUIRED: { category: 'binding_invalid', retryable: false, status: 409 },
  INVALID_RUNTIME_CAPABILITY: { category: 'binding_invalid', retryable: false, status: 400 },
  RUN_LEASE_NOT_HELD: { category: 'lease', retryable: false, status: 409 },
  RUN_NOT_FOUND: { category: 'not_found', retryable: false, status: 404 }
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

export function classifyRuntimeError(error, fallbackCode = 'RUNTIME_CRASHED', secrets = []) {
  if (error?.code && TAXONOMY[error.code]) return error;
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
