const OBSERVATIONS = new WeakMap();
const INVOCATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function nonEmptyString(value, field, maximum = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new TypeError(`${field} 必须是有效字符串`);
  }
  return value;
}

function positiveInteger(value, field, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${field} 必须是有效正整数`);
  }
  return value;
}

function nonNegativeInteger(value, field, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new TypeError(`${field} 必须是非负安全整数`);
  }
  return value;
}

function nullableIdentifier(value, field) {
  if (value == null) return null;
  return nonEmptyString(value, field);
}

export function createProviderRateLimitObservation({
  invocationId,
  projectId,
  missionId,
  actor,
  runId,
  expectedGeneration,
  idempotencyKey,
  provider,
  planId,
  taskId,
  attempt,
  cycleRevision,
  startedAt,
  policy
}) {
  if (typeof invocationId !== 'string'
      || !INVOCATION_ID_PATTERN.test(invocationId)) {
    throw new TypeError('invocationId 必须是受信 UUID');
  }
  if (typeof startedAt !== 'string'
      || !Number.isFinite(Date.parse(startedAt))) {
    throw new TypeError('startedAt 必须是受信时间');
  }
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new TypeError('policy 必须是规范化的限流策略');
  }
  const facts = Object.freeze({
    invocationId,
    projectId: nonEmptyString(projectId, 'projectId'),
    missionId: nonEmptyString(missionId, 'missionId'),
    actor: nonEmptyString(actor, 'actor'),
    runId: nonEmptyString(runId, 'runId'),
    expectedGeneration: positiveInteger(
      expectedGeneration, 'expectedGeneration'
    ),
    idempotencyKey: nonEmptyString(idempotencyKey, 'idempotencyKey'),
    provider: nonEmptyString(provider, 'provider'),
    planId: nullableIdentifier(planId, 'planId'),
    taskId: nullableIdentifier(taskId, 'taskId'),
    attempt: positiveInteger(attempt, 'attempt'),
    cycleRevision: nonNegativeInteger(cycleRevision, 'cycleRevision'),
    startedAt: new Date(Date.parse(startedAt)).toISOString(),
    policy: Object.freeze({
      baseDelaySeconds: positiveInteger(
        policy.baseDelaySeconds, 'baseDelaySeconds', 86400
      ),
      maxDelaySeconds: positiveInteger(
        policy.maxDelaySeconds, 'maxDelaySeconds', 86400
      ),
      maxAttempts: positiveInteger(policy.maxAttempts, 'maxAttempts', 32)
    })
  });
  if (facts.policy.maxDelaySeconds < facts.policy.baseDelaySeconds) {
    throw new TypeError('maxDelaySeconds 不能小于 baseDelaySeconds');
  }
  const observation = Object.freeze({});
  OBSERVATIONS.set(observation, facts);
  return observation;
}

export function readProviderRateLimitObservation(observation) {
  if (!observation || typeof observation !== 'object') return null;
  return OBSERVATIONS.get(observation) || null;
}
