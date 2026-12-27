import { createHash } from 'node:crypto';
import {
  canonicalJson, isJsonObject, normalizeRuntimePolicy, validateRuntimePolicy
} from './mission-domain.js';
import { capabilityNames } from './runtime-definitions.js';

// A capability describes a runtime, never an authorization or a live Run.
export { capabilityNames };

const identityFields = ['provider', 'executorType', 'runtime', 'version', 'model', 'platform'];
const states = ['supported', 'unsupported', 'unknown'];
const profilePolicyFields = [
  'profile_config_version', 'requirements', 'subagent_policy', 'execution_policy'
];

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_RUNTIME_CAPABILITY', status: 400 });
}

function fields(value, allowed) {
  if (!isJsonObject(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    invalid('Runtime 能力声明包含非法字段');
  }
}

function label(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > 256 ||
      !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) invalid('Runtime 身份或证据标识无效');
  return value;
}

function identity(input) {
  fields(input, identityFields);
  const { provider, executorType, runtime, version, model = null, platform = null } = input;
  return { provider: label(provider), executorType: label(executorType), runtime: label(runtime),
    version: label(version), model: model === null ? null : label(model),
    platform: platform === null ? null : label(platform) };
}

function observation(source, kind) {
  if (source === undefined) return null;
  const docs = kind === 'documentation';
  fields(source, docs ? ['url', 'status', 'at'] : ['check', 'level', 'status', 'at']);
  const { status, at } = source;
  if (!states.includes(status) || typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at) invalid('能力证据需要三态值和 UTC 时间');
  if (docs) {
    const url = label(source.url);
    if (!URL.canParse(url)) invalid('无效的文档地址');
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search) {
      invalid('文档证据需要不含凭据和查询参数的 HTTPS 地址');
    }
    return { status, at, url };
  }
  if (!['interface', 'behavior'].includes(source.level)) invalid('无效的探测级别');
  return { status, at, level: source.level, check: label(source.check) };
}

function evaluate(claim) {
  fields(claim, ['documentation', 'probe']);
  const documentation = observation(claim.documentation, 'documentation');
  const probe = observation(claim.probe, 'probe');
  let status = 'unknown';
  let reason = 'no_evidence';
  if (documentation || probe) {
    if (!documentation || documentation.status === 'unknown') reason = 'unconfirmed_reference';
    else if (!probe || probe.status === 'unknown') reason = 'unverified';
    else if (documentation.status !== probe.status) reason = 'conflict';
    else if (probe.level !== 'behavior') reason = 'interface_only';
    else {
      status = probe.status;
      reason = 'verified';
    }
  }
  return { status, reason, documentation, probe };
}

function compile(id, claims, matched) {
  fields(claims, capabilityNames);
  const features = Object.fromEntries(capabilityNames.map(name =>
    [name, evaluate(Object.hasOwn(claims, name) ? claims[name] : {})]));
  const revision = matched ? 'rc1-' + createHash('sha256').update(canonicalJson({ id, features })).digest('hex') : null;
  return { ...id, revision, features };
}

// Only reviewed server-side declarations enter this registry. Profile JSON,
// CLI output and provider responses must never be registered directly.
export function createRuntimeMatrix(declarations) {
  if (!Array.isArray(declarations)) invalid('Runtime 声明必须为数组');
  const entries = new Map();
  for (const declaration of declarations) {
    fields(declaration, ['identity', 'claims']);
    const id = identity(declaration.identity);
    const key = canonicalJson(id);
    if (entries.has(key)) invalid('重复的 Runtime 身份');
    entries.set(key, compile(id, declaration.claims, true));
  }
  function resolve(input) {
    const id = identity(input);
    const match = entries.get(canonicalJson(id)) ?? entries.get(canonicalJson({ ...id, model: null }));
    return match ? structuredClone(match) : compile(id, {}, false);
  }

  // Opt-in binding. Old arbitrary capabilities are preserved as metadata,
  // but never used as verified results. A change of identity requires rebinding.
  function bind({ provider, executorType, model, capabilities }) {
    if (!isJsonObject(capabilities)) invalid('需要 Profile 能力对象');
    if (!Object.hasOwn(capabilities, 'runtime_name') && !Object.hasOwn(capabilities, 'runtime_version')) {
      if (Object.hasOwn(capabilities, 'runtime_status')) invalid('不能自行提供 Runtime 探测结果');
      return normalizeRuntimePolicy(capabilities);
    }
    fields(capabilities, [
      'runtime_name', 'runtime_version', 'runtime_platform', 'runtime_capability_version',
      'runtime_status', ...profilePolicyFields
    ]);
    const policy = normalizeRuntimePolicy(capabilities);
    validateRuntimePolicy(policy);
    const { runtime_name: runtime, runtime_version: version } = capabilities;
    const platform = executorType === 'cli' ? process.platform : null;
    const row = resolve({ provider, executorType, model, runtime, version, platform });
    const status = Object.fromEntries(capabilityNames.map(name => [name, row.features[name].status]));
    if ((Object.hasOwn(capabilities, 'runtime_platform') && capabilities.runtime_platform !== platform) ||
        (Object.hasOwn(capabilities, 'runtime_capability_version') &&
        capabilities.runtime_capability_version !== row.revision) ||
        (Object.hasOwn(capabilities, 'runtime_status') &&
        canonicalJson(capabilities.runtime_status) !== canonicalJson(status))) {
      invalid('能力版本或结果与当前 Runtime 不一致，请重新绑定');
    }
    return {
      ...Object.fromEntries(profilePolicyFields
        .filter(field => Object.hasOwn(policy, field))
        .map(field => [field, policy[field]])),
      runtime_name: runtime, runtime_version: version, runtime_platform: platform,
      runtime_capability_version: row.revision, runtime_status: status
    };
  }

  function inspectSnapshot(snapshot) {
    try {
      if (!isJsonObject(snapshot)) return { reason: 'invalid_snapshot', row: null };
      const { provider, executor_type: executorType, model, capabilities } = snapshot;
      if (!isJsonObject(capabilities) || !Object.hasOwn(capabilities, 'runtime_name') ||
          !Object.hasOwn(capabilities, 'runtime_version')) return { reason: 'unbound', row: null };
      const platform = executorType === 'cli' ? process.platform : null;
      if (capabilities.runtime_platform !== platform) return { reason: 'platform_mismatch', row: null };
      const row = resolve({ provider, executorType, model, runtime: capabilities.runtime_name, platform,
        version: capabilities.runtime_version });
      if (!row.revision) return { reason: 'unknown_runtime', row: null };
      if (row.revision !== capabilities.runtime_capability_version) return { reason: 'stale', row: null };
      if (Object.hasOwn(capabilities, 'runtime_status')) {
        const trusted = Object.fromEntries(capabilityNames.map(name => [name, row.features[name].status]));
        if (canonicalJson(capabilities.runtime_status) !== canonicalJson(trusted)) {
          return { reason: 'forged_status', row: null };
        }
      }
      return { reason: 'matched', row };
    } catch (error) {
      if (error.code === 'INVALID_RUNTIME_CAPABILITY') return { reason: 'invalid_snapshot', row: null };
      throw error;
    }
  }

  function compareRequirements(snapshot, requirements) {
    fields(requirements, capabilityNames);
    const { row, reason } = inspectSnapshot(snapshot);
    const unmet = [];
    for (const [name, expected] of Object.entries(requirements)) {
      if (expected !== 'supported' && expected !== 'unsupported') invalid('能力要求必须明确为支持或不支持');
      const actual = row?.features[name].status ?? 'unknown';
      if (actual !== expected) unmet.push({ name, expected, actual });
    }
    return { reason, matches: unmet.length === 0, unmet };
  }

  return Object.freeze({ resolve, bind, inspectSnapshot, compareRequirements,
    list: () => structuredClone([...entries.values()]) });
}
