import { canonicalJson, isJsonObject } from './mission-domain.js';
import {
  createRuntimeError, redactSecrets, safeDetails, serializeRuntimeError
} from './runtime-errors.js';

export const adapterStatuses = Object.freeze([
  'started', 'running', 'exited', 'timed_out', 'cancelled', 'failed_to_start',
  'crashed', 'unknown'
]);

// These are Minimanp event names produced by trusted adapters. Provider-specific
// names and raw payloads must be translated before entering this boundary.
export const adapterEventTypes = Object.freeze([
  'run.progress', 'run.output', 'run.heartbeat', 'tool.started', 'tool.completed',
  'run.subagent.started', 'run.subagent.progress', 'run.subagent.waiting',
  'run.subagent.completed', 'run.subagent.failed', 'run.subagent.cancelled',
  'run.subagent.updated', 'run.subagent.aggregate'
]);

const reservedLifecycleTypes = new Set([
  'run.created', 'run.queued', 'run.lease_claimed', 'run.launch_requested', 'run.started',
  'run.execution_policy_bound', 'run.identity_bound', 'run.completion_requested',
  'run.waiting_input', 'run.input_delivery_requested', 'run.input_delivered',
  'run.failure_policy_evaluated', 'run.attempt_retried',
  'run.verified', 'run.verification_failed',
  'executor.exited', 'run.recovery_required', 'run.retired', 'artifact.created',
  'artifact.verification_recorded', 'human_decision.requested', 'human_decision.resolved'
]);

function eventId(value) {
  if (typeof value === 'string' && value.length >= 1 && value.length <= 128
      && /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/.test(value) && value.isWellFormed()) return value;
  throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件 ID 无效或缺失');
}

function cleanJson(value, secrets, depth = 0) {
  if (depth > 4) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件载荷嵌套过深');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件包含非有限数字');
    return value;
  }
  if (typeof value === 'string') return redactSecrets(value, secrets).slice(0, 2048);
  if (Array.isArray(value)) {
    if (value.length > 64) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件数组过长');
    return value.map(item => cleanJson(item, secrets, depth + 1));
  }
  if (!isJsonObject(value)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 载荷必须是 JSON');
  const entries = Object.entries(value);
  if (entries.length > 64) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件对象字段过多');
  return Object.fromEntries(entries.map(([key, item]) => {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件包含非法字段名');
    }
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (/(apikey|accesskey|accesstoken|refreshtoken|password|authorization|privatekey|clientsecret)$/.test(normalized)
        || ['secret', 'token', 'credentials', 'credentialref'].includes(normalized)) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件不得携带凭据字段');
    }
    return [key, cleanJson(item, secrets, depth + 1)];
  }));
}

export function validateAdapterEvent(value, context) {
  if (!isJsonObject(value)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件必须是对象');
  const allowed = ['id', 'sequence', 'type', 'summary', 'payload', 'runtimeAgentId', 'parentRuntimeAgentId'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件包含私有或未知字段');
  }
  if (reservedLifecycleTypes.has(value.type)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 不能伪造服务端生命周期事件');
  }
  if (!adapterEventTypes.includes(value.type)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件类型不在规范白名单内');
  }
  if (!Number.isSafeInteger(value.sequence) || value.sequence < 1) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件 sequence 必须是正安全整数');
  }
  if (context.lastSequence !== null && value.sequence <= context.lastSequence) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件顺序必须严格递增');
  }
  if (typeof value.summary !== 'string' || !value.summary.trim()
      || Buffer.byteLength(value.summary, 'utf8') > 2048) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件摘要无效或过长');
  }
  const runtimeAgentId = value.runtimeAgentId ?? null;
  if (runtimeAgentId !== null && (typeof runtimeAgentId !== 'string' || runtimeAgentId.length > 128
      || !/^[A-Za-z0-9][A-Za-z0-9:_.-]*$/.test(runtimeAgentId))) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 子 Agent 身份无效');
  }
  const parentRuntimeAgentId = value.parentRuntimeAgentId ?? null;
  if (parentRuntimeAgentId !== null && (typeof parentRuntimeAgentId !== 'string'
      || parentRuntimeAgentId.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9:_.-]*$/.test(parentRuntimeAgentId))) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 父 Agent 身份无效');
  }
  const normalized = {
    id: eventId(value.id),
    sequence: value.sequence,
    type: value.type,
    summary: redactSecrets(value.summary, context.secrets || []),
    payload: cleanJson(value.payload === undefined ? {} : value.payload, context.secrets || []),
    runtimeAgentId,
    parentRuntimeAgentId
  };
  if (Buffer.byteLength(canonicalJson(normalized.payload), 'utf8') > 32768) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件载荷超过 32 KiB');
  }
  return normalized;
}

export function normalizeAdapterEvents(events, context) {
  if (events === undefined) return [];
  if (!Array.isArray(events) || events.length > 1000) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 事件集合无效或超过上限');
  }
  const result = [];
  const byId = new Map();
  let lastSequence = null;
  for (const raw of events) {
    const prior = raw?.id && byId.get(raw.id);
    if (prior) {
      const duplicate = validateAdapterEvent(raw, { ...context, lastSequence: null });
      if (prior.sequence !== duplicate.sequence || canonicalJson(prior) !== canonicalJson(duplicate)) {
        throw createRuntimeError('INVALID_ADAPTER_REQUEST', '重复 Adapter 事件内容冲突');
      }
      continue;
    }
    const event = validateAdapterEvent(raw, { ...context, lastSequence });
    byId.set(event.id, event);
    result.push(event);
    lastSequence = event.sequence;
  }
  return result;
}

function normalizeUsage(input) {
  if (input === undefined || input === null) {
    return { tokens: null, cost_micros: null, wall_time_seconds: null, turns: null };
  }
  if (!isJsonObject(input)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter usage 必须是对象');
  const allowed = ['tokens', 'cost_micros', 'wall_time_seconds', 'turns'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter usage 包含未知字段');
  }
  const result = {};
  for (const key of allowed) {
    const value = input[key] ?? null;
    if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
      throw createRuntimeError('INVALID_ADAPTER_REQUEST', `Adapter usage.${key} 必须是非负安全整数或 null`);
    }
    result[key] = value;
  }
  return result;
}

function normalizeError(error, secrets) {
  if (error === undefined || error === null) return null;
  if (!isJsonObject(error) || typeof error.code !== 'string') {
    return serializeRuntimeError(createRuntimeError('RUNTIME_CRASHED', 'Runtime 执行失败', { secrets }));
  }
  const created = createRuntimeError(error.code, error.message || error.code, {
    retryable: typeof error.retryable === 'boolean' ? error.retryable : undefined,
    details: safeDetails(error.details || {}),
    secrets
  });
  return serializeRuntimeError(created);
}

export function normalizeAdapterResult(raw, { runId, started, secrets = [] }) {
  if (!isJsonObject(raw)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 返回值必须是对象');
  const allowed = [
    'runId', 'runtimeSessionId', 'processId', 'processStatus', 'exitCode', 'exitSignal',
    'events', 'usage', 'error', 'verification', 'logRef'
  ];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 返回值包含未知字段');
  }
  if (raw.runId !== runId) throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter 返回了其他 Run ID');
  const runtimeSessionId = raw.runtimeSessionId ?? null;
  if (runtimeSessionId !== null && (typeof runtimeSessionId !== 'string' || !runtimeSessionId.trim()
      || runtimeSessionId.length > 512)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter Runtime Session ID 无效');
  }
  const processId = raw.processId ?? null;
  if (processId !== null && (!Number.isSafeInteger(processId) || processId < 1)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter processId 无效');
  }
  if (!adapterStatuses.includes(raw.processStatus)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter processStatus 无效');
  }
  const exitCode = raw.exitCode ?? null;
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter exitCode 必须是安全整数或 null');
  }
  const exitSignal = raw.exitSignal ?? null;
  if (exitSignal !== null && (typeof exitSignal !== 'string' || exitSignal.length > 64)) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter exitSignal 无效');
  }
  const logRef = raw.logRef ?? null;
  if (logRef !== null && (typeof logRef !== 'string' || !logRef || logRef.length > 1024
      || logRef.includes('\0') || !logRef.isWellFormed()
      || logRef.replaceAll('\\','/').split('/').some(part =>
        !part || part === '.' || part === '..')
      || /^[A-Za-z]:/.test(logRef) || logRef.startsWith('/') || logRef.startsWith('\\\\'))) {
    throw createRuntimeError('INVALID_ADAPTER_REQUEST', 'Adapter logRef 必须是受管相对路径');
  }
  const events = normalizeAdapterEvents(raw.events, { runId, secrets });
  return {
    runId,
    started: Boolean(started),
    runtimeSessionId,
    processId,
    processStatus: raw.processStatus,
    exitCode,
    exitSignal,
    logRef,
    availability: {
      processId: processId !== null,
      exitCode: exitCode !== null
    },
    events,
    usage: normalizeUsage(raw.usage),
    error: normalizeError(raw.error, secrets),
    verification: {
      // Adapter self-report is not an acceptance result. An independent
      // verifier must later record pass/fail.
      status: 'pending',
      passed: false,
      independent: false
    }
  };
}

export function adapterFailureResult({ runId, code, message, details, retryable, started = false,
  runtimeSessionId = null, processId = null, exitCode = null, processStatus = 'failed_to_start' }) {
  return {
    runId,
    started,
    runtimeSessionId,
    processId,
    processStatus,
    exitCode,
    exitSignal: null,
    logRef: null,
    availability: { processId: processId !== null, exitCode: exitCode !== null },
    events: [],
    usage: { tokens: null, cost_micros: null, wall_time_seconds: null, turns: null },
    error: serializeRuntimeError(createRuntimeError(code, message, { retryable, details })),
    verification: { status: 'pending', passed: false, independent: false }
  };
}
