const MAX_SAFE_SECONDS = 86400;

export const DEFAULT_RATE_LIMIT_POLICY = Object.freeze({
  baseDelaySeconds: 30,
  maxDelaySeconds: 300,
  maxAttempts: 3
});

function positiveInteger(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${field} 必须是 ${min}..${max} 的安全整数`);
  }
  return value;
}

export function normalizeRateLimitPolicy(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key =>
        !['baseDelaySeconds', 'maxDelaySeconds', 'maxAttempts'].includes(key))) {
    throw new Error('限流策略字段无效');
  }
  const baseDelaySeconds = positiveInteger(
    input.baseDelaySeconds ?? DEFAULT_RATE_LIMIT_POLICY.baseDelaySeconds,
    'baseDelaySeconds', 1, MAX_SAFE_SECONDS
  );
  const maxDelaySeconds = positiveInteger(
    input.maxDelaySeconds ?? DEFAULT_RATE_LIMIT_POLICY.maxDelaySeconds,
    'maxDelaySeconds', baseDelaySeconds, MAX_SAFE_SECONDS
  );
  const maxAttempts = positiveInteger(
    input.maxAttempts ?? DEFAULT_RATE_LIMIT_POLICY.maxAttempts,
    'maxAttempts', 1, 32
  );
  return Object.freeze({ baseDelaySeconds, maxDelaySeconds, maxAttempts });
}

export function rateLimitDelaySeconds(failureCount, policy) {
  const attempt = positiveInteger(failureCount, 'failureCount', 1, 32);
  const multiplier = 2 ** Math.min(attempt - 1, 20);
  return Math.min(policy.maxDelaySeconds, policy.baseDelaySeconds * multiplier);
}
