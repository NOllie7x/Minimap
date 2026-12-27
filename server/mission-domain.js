import crypto from 'node:crypto';
import {
  capabilityNames, externalSideEffects as externalEffectNames, highRiskOperations,
  PROFILE_CONFIG_VERSION, strictOperations, strictToolNames
} from './runtime-definitions.js';
export { PROFILE_CONFIG_VERSION };

const MISSION_PLAN_HASH_PREFIX = 'minimap-mission-plan-v1\n';
const PROJECT_CHARTER_HASH_PREFIX = 'minimap-project-charter-v1\n';
const CREDENTIAL_REFERENCE_PATTERN = /^(?:env:[A-Za-z_][A-Za-z0-9_]*|(?:keychain|secret|vault):[A-Za-z0-9._~:/+-]+)$/;

function domainError(code, message) {
  return Object.assign(new TypeError(message), { code });
}

export function isJsonObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isValidCredentialReference(value) {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && CREDENTIAL_REFERENCE_PATTERN.test(value);
}

function invalidJson(path, reason, code = 'INVALID_JSON_VALUE') {
  return domainError(code, `${path}: ${reason}`);
}

function serializeJson(value, ancestors, path) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw invalidJson(path, 'non-finite numbers are not valid JSON');
    return JSON.stringify(value);
  }
  if (type === 'undefined' || type === 'bigint' || type === 'function' || type === 'symbol') {
    throw invalidJson(path, `${type} is not a JSON value`);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw invalidJson(path, 'circular reference detected', 'CIRCULAR_JSON_REFERENCE');
    if (Object.getOwnPropertySymbols(value).length) throw invalidJson(path, 'symbol-keyed array properties are not supported');
    const keys = Object.keys(value);
    for (const key of keys) {
      if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) {
        throw invalidJson(path, 'arrays cannot contain non-index properties');
      }
    }
    if (keys.length !== value.length) throw invalidJson(path, 'sparse arrays are not valid JSON');
    ancestors.add(value);
    try {
      const items = [];
      for (let index = 0; index < value.length; index += 1) {
        items.push(serializeJson(value[index], ancestors, `${path}[${index}]`));
      }
      return `[${items.join(',')}]`;
    } finally {
      ancestors.delete(value);
    }
  }
  if (type === 'object') {
    if (!isJsonObject(value)) throw invalidJson(path, 'object must be a plain JSON object', 'UNSUPPORTED_JSON_OBJECT');
    if (Object.getOwnPropertySymbols(value).length) throw invalidJson(path, 'symbol-keyed properties are not supported');
    if (ancestors.has(value)) throw invalidJson(path, 'circular reference detected', 'CIRCULAR_JSON_REFERENCE');
    ancestors.add(value);
    try {
      const keys = Object.keys(value).sort();
      const entries = keys.map((key) => `${JSON.stringify(key)}:${serializeJson(value[key], ancestors, `${path}.${key}`)}`);
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(value);
    }
  }
  throw invalidJson(path, `unsupported type ${type}`);
}

export function canonicalJson(value) {
  return serializeJson(value, new Set(), '$');
}

function assertSchemaVersion(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw domainError('INVALID_SCHEMA_VERSION', `${label} must be a positive safe integer`);
  }
  return value;
}

export function hashMissionPlan({ schema_version: schemaVersion, plan } = {}) {
  assertSchemaVersion(schemaVersion, 'schema_version');
  if (!isJsonObject(plan)) throw domainError('INVALID_PLAN', 'plan must be a JSON object');
  const structured = canonicalJson({ schema_version: schemaVersion, plan });
  return crypto.createHash('sha256').update(`${MISSION_PLAN_HASH_PREFIX}${structured}`, 'utf8').digest('hex');
}

export function hashProjectCharter({ schema_version: schemaVersion, charter } = {}) {
  assertSchemaVersion(schemaVersion, 'schema_version');
  if (!isJsonObject(charter)) throw domainError('INVALID_CHARTER', 'charter must be a JSON object');
  const structured = canonicalJson({ schema_version: schemaVersion, charter });
  return crypto.createHash('sha256').update(`${PROJECT_CHARTER_HASH_PREFIX}${structured}`, 'utf8').digest('hex');
}

function pick(profile, camelKey, snakeKey) {
  if (Object.prototype.hasOwnProperty.call(profile, camelKey)) return profile[camelKey];
  if (Object.prototype.hasOwnProperty.call(profile, snakeKey)) return profile[snakeKey];
  return undefined;
}

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw domainError('INVALID_PROFILE_SNAPSHOT', `${label} must be a non-empty string`);
  }
  return value;
}

function optionalString(value, label) {
  if (value === null || value === undefined) return null;
  return requiredString(value, label);
}

function cloneJsonObject(value, label) {
  if (!isJsonObject(value)) {
    throw domainError('INVALID_PROFILE_SNAPSHOT', `${label} must be a JSON object`);
  }
  return JSON.parse(canonicalJson(value));
}

const runtimePolicyFields = [
  'profile_config_version', 'requirements', 'subagent_policy', 'execution_policy'
];
const subagentPolicyFields = [
  'schema_version', 'enabled', 'required', 'max_depth', 'max_concurrent', 'max_total',
  'allow_writes', 'allow_parallel_writes', 'model_override', 'event_visibility', 'tools', 'budget'
];
const executionPolicyFields = [
  'schema_version', 'timeout_seconds', 'max_retries', 'retry_backoff_seconds', 'cancellation'
];
const permissionScopeFields = [
  'schema_version', 'tools', 'read', 'write', 'deny', 'network', 'external_side_effects'
];
const budgetFields = ['schema_version', 'tokens', 'cost_micros', 'wall_time_seconds', 'turns'];

function policyError(message, code = 'INVALID_PROFILE') {
  return domainError(code, message);
}

function strictObject(value, allowed, label) {
  if (!isJsonObject(value)) throw policyError(`${label} 必须是 JSON 对象`);
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw policyError(`${label} 包含未知字段：${unknown.join(', ')}`);
}

function boundedStringArray(value, label, allowed, maxItems, allowEmpty = true) {
  if (!Array.isArray(value) || value.length > maxItems
      || (!allowEmpty && value.length === 0)) {
    throw policyError(`${label} 必须是字符串数组`);
  }
  const strings = value.map((item, index) => {
    if (typeof item !== 'string' || !item || item.trim() !== item || item.length > 256
        || item.includes('\0') || !item.isWellFormed()) {
      throw policyError(`${label}[${index}] 必须是有效字符串`);
    }
    if (allowed && !allowed.includes(item)) throw policyError(`${label} 包含未知值：${item}`);
    return item;
  });
  if (new Set(strings).size !== strings.length) throw policyError(`${label} 不能包含重复值`);
  return strings;
}

function relativePolicyPath(value, label) {
  if (typeof value !== 'string' || !value || value.length > 512 || value.trim() !== value
      || value.includes('\0') || !value.isWellFormed()) {
    throw policyError(`${label} 必须是受支持的非空相对路径`);
  }
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)
      || normalized.split('/').some(part => part === '..' || part === '.' || part === '')) {
    throw policyError(`${label} 必须是规范化相对路径`);
  }
  return normalized;
}

function safeIntegerField(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw policyError(`${label} 超出允许的整数范围`);
  }
  return value;
}

function defaultSubagentBudget() {
  return { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 };
}

export function defaultSubagentPolicy() {
  return {
    schema_version: PROFILE_CONFIG_VERSION,
    enabled: false,
    required: false,
    max_depth: 0,
    max_concurrent: 0,
    max_total: 0,
    allow_writes: false,
    allow_parallel_writes: false,
    model_override: null,
    event_visibility: 'aggregate',
    tools: [],
    budget: defaultSubagentBudget()
  };
}

function defaultExecutionPolicy() {
  return {
    schema_version: PROFILE_CONFIG_VERSION,
    timeout_seconds: 300,
    max_retries: 0,
    retry_backoff_seconds: 0,
    cancellation: 'graceful'
  };
}

function normalizeSubagentPolicy(input) {
  if (input === undefined) return defaultSubagentPolicy();
  strictObject(input, subagentPolicyFields, 'capabilities.subagent_policy');
  const schema = input.schema_version ?? PROFILE_CONFIG_VERSION;
  if (schema !== PROFILE_CONFIG_VERSION) throw policyError('subagent_policy.schema_version 必须为 2');
  const policy = { ...defaultSubagentPolicy(), ...input, schema_version: PROFILE_CONFIG_VERSION };
  validateSubagentPolicy(policy);
  return policy;
}

function validateSubagentPolicy(policy) {
  strictObject(policy, subagentPolicyFields, 'capabilities.subagent_policy');
  if (policy.schema_version !== PROFILE_CONFIG_VERSION) throw policyError('subagent_policy.schema_version 必须为 2');
  for (const field of ['enabled', 'required', 'allow_writes', 'allow_parallel_writes']) {
    if (typeof policy[field] !== 'boolean') throw policyError(`subagent_policy.${field} 必须是布尔值`);
  }
  safeIntegerField(policy.max_depth, 'subagent_policy.max_depth', 0, 3);
  safeIntegerField(policy.max_concurrent, 'subagent_policy.max_concurrent', 0, 8);
  safeIntegerField(policy.max_total, 'subagent_policy.max_total', 0, 64);
  if (policy.enabled) {
    if (policy.max_depth < 1 || policy.max_concurrent < 1 || policy.max_total < 1) {
      throw policyError('显式开启原生 Subagent 时必须声明正数深度、并发和总数上限');
    }
  } else if (policy.max_depth || policy.max_concurrent || policy.max_total
      || policy.allow_writes || policy.allow_parallel_writes || policy.model_override
      || policy.required || policy.event_visibility !== 'aggregate' || policy.tools.length) {
    throw policyError('关闭原生 Subagent 时不能声明委派权限或资源上限');
  }
  if (policy.required && !policy.enabled) throw policyError('required=true 时必须显式开启 Subagent');
  if (policy.allow_parallel_writes && !policy.allow_writes) {
    throw policyError('allow_parallel_writes=true 需要先声明 allow_writes=true');
  }
  if (policy.model_override !== null && (typeof policy.model_override !== 'string'
      || !policy.model_override.trim() || policy.model_override.length > 256)) {
    throw policyError('subagent_policy.model_override 必须为 null 或模型 ID');
  }
  if (!['aggregate', 'detailed'].includes(policy.event_visibility)) {
    throw policyError('subagent_policy.event_visibility 只能为 aggregate 或 detailed');
  }
  policy.tools = boundedStringArray(policy.tools, 'subagent_policy.tools', strictToolNames, 32);
  strictObject(policy.budget, ['tokens', 'cost_micros', 'wall_time_seconds', 'turns'],
    'subagent_policy.budget');
  safeIntegerField(policy.budget.tokens, 'subagent_policy.budget.tokens', 0, Number.MAX_SAFE_INTEGER);
  safeIntegerField(policy.budget.cost_micros, 'subagent_policy.budget.cost_micros', 0,
    Number.MAX_SAFE_INTEGER);
  safeIntegerField(policy.budget.wall_time_seconds, 'subagent_policy.budget.wall_time_seconds', 0, 604800);
  safeIntegerField(policy.budget.turns, 'subagent_policy.budget.turns', 0, 10000);
  if (policy.enabled && (policy.budget.tokens === 0 || policy.budget.cost_micros === 0
      || policy.budget.wall_time_seconds === 0 || policy.budget.turns === 0)) {
    throw policyError('开启 Subagent 时需要四项正数子预算上限；0 表示没有额度');
  }
}

function normalizeExecutionPolicy(input) {
  if (input === undefined) return defaultExecutionPolicy();
  strictObject(input, executionPolicyFields, 'capabilities.execution_policy');
  if ((input.schema_version ?? PROFILE_CONFIG_VERSION) !== PROFILE_CONFIG_VERSION) {
    throw policyError('execution_policy.schema_version 必须为 2');
  }
  const policy = { ...defaultExecutionPolicy(), ...input, schema_version: PROFILE_CONFIG_VERSION };
  safeIntegerField(policy.timeout_seconds, 'execution_policy.timeout_seconds', 1, 604800);
  safeIntegerField(policy.max_retries, 'execution_policy.max_retries', 0, 5);
  safeIntegerField(policy.retry_backoff_seconds, 'execution_policy.retry_backoff_seconds', 0, 3600);
  if (!['graceful', 'immediate'].includes(policy.cancellation)) {
    throw policyError('execution_policy.cancellation 只能为 graceful 或 immediate');
  }
  return policy;
}

function validateRequirements(requirements) {
  strictObject(requirements, capabilityNames, 'capabilities.requirements');
  for (const [name, value] of Object.entries(requirements)) {
    if (value !== 'supported' && value !== 'unsupported') {
      throw policyError(`capabilities.requirements.${name} 只能声明 supported 或 unsupported`);
    }
  }
}

// Profile contract v2 is opt-in so historical profiles remain readable. Once
// selected, every policy field is validated before persistence or launch.
export function normalizeRuntimePolicy(capabilities) {
  if (!isJsonObject(capabilities)) throw policyError('Profile 能力必须是 JSON 对象');
  const hasPolicyField = runtimePolicyFields.some(field => Object.hasOwn(capabilities, field));
  if (!hasPolicyField) return capabilities;
  if (capabilities.profile_config_version !== PROFILE_CONFIG_VERSION) {
    throw policyError(`profile_config_version 必须为 ${PROFILE_CONFIG_VERSION}`);
  }
  const result = { ...capabilities };
  result.requirements = result.requirements === undefined ? {} : result.requirements;
  result.subagent_policy = normalizeSubagentPolicy(result.subagent_policy);
  result.execution_policy = normalizeExecutionPolicy(result.execution_policy);
  validateRequirements(result.requirements);
  return result;
}

export function validateRuntimePolicy(capabilities) {
  if (!isJsonObject(capabilities)) throw policyError('Profile 能力必须是 JSON 对象');
  const hasPolicyField = runtimePolicyFields.some(field => Object.hasOwn(capabilities, field));
  if (!hasPolicyField) return;
  if (capabilities.profile_config_version !== PROFILE_CONFIG_VERSION) {
    throw policyError(`profile_config_version 必须为 ${PROFILE_CONFIG_VERSION}`);
  }
  for (const key of Object.keys(capabilities)) {
    if (runtimePolicyFields.includes(key) || key === 'runtime_name' || key === 'runtime_version'
        || key === 'runtime_platform' || key === 'runtime_capability_version'
        || key === 'runtime_status') continue;
    throw policyError(`Profile 能力包含未知字段：${key}`);
  }
  validateRequirements(capabilities.requirements);
  validateSubagentPolicy(capabilities.subagent_policy);
  normalizeExecutionPolicy(capabilities.execution_policy);
}

function normalizeHostList(input, label) {
  return boundedStringArray(input, label, null, 32, false).map((host) => {
    if (!/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::[1-9][0-9]{0,4})?$/.test(host)) {
      throw policyError(`${label} 包含无效主机名`);
    }
    const port = host.includes(':') ? Number(host.slice(host.lastIndexOf(':') + 1)) : null;
    if (port !== null && (port < 1 || port > 65535)) throw policyError(`${label} 包含无效端口`);
    return host.toLowerCase();
  });
}

export function normalizeStrictPermissionScope(input = {}) {
  strictObject(input, permissionScopeFields, 'permissionScope');
  if ((input.schema_version ?? PROFILE_CONFIG_VERSION) !== PROFILE_CONFIG_VERSION) {
    throw policyError('permissionScope.schema_version 必须为 2');
  }
  const tools = boundedStringArray(input.tools ?? [], 'permissionScope.tools',
    strictToolNames, 64);
  const read = boundedStringArray(input.read ?? [], 'permissionScope.read', null, 128)
    .map((item, index) => relativePolicyPath(item, `permissionScope.read[${index}]`));
  const write = boundedStringArray(input.write ?? [], 'permissionScope.write', null, 128)
    .map((item, index) => relativePolicyPath(item, `permissionScope.write[${index}]`));
  const deny = new Set(input.deny === undefined
    ? highRiskOperations
    : boundedStringArray(input.deny, 'permissionScope.deny', strictOperations, 64));
  const networkInput = input.network ?? { mode: 'deny', hosts: [] };
  strictObject(networkInput, ['mode', 'hosts'], 'permissionScope.network');
  if (!['deny', 'allowlist'].includes(networkInput.mode)) {
    throw policyError('permissionScope.network.mode 只能为 deny 或 allowlist');
  }
  const hosts = networkInput.mode === 'deny'
    ? []
    : normalizeHostList(networkInput.hosts ?? [], 'permissionScope.network.hosts');
  if (networkInput.mode === 'deny' && Array.isArray(networkInput.hosts) && networkInput.hosts.length) {
    throw policyError('network.mode=deny 时不能声明 hosts');
  }
  const effectsInput = input.external_side_effects ?? { mode: 'deny', allow: [] };
  strictObject(effectsInput, ['mode', 'allow'], 'permissionScope.external_side_effects');
  if (!['deny', 'allowlist'].includes(effectsInput.mode)) {
    throw policyError('permissionScope.external_side_effects.mode 只能为 deny 或 allowlist');
  }
  const allow = effectsInput.mode === 'deny'
    ? []
    : boundedStringArray(effectsInput.allow ?? [], 'permissionScope.external_side_effects.allow',
      externalEffectNames, externalEffectNames.length, false);
  if (effectsInput.mode === 'deny' && Array.isArray(effectsInput.allow) && effectsInput.allow.length) {
    throw policyError('external_side_effects.mode=deny 时不能声明 allow');
  }
  return {
    schema_version: PROFILE_CONFIG_VERSION,
    tools,
    read,
    write,
    deny: [...deny].sort(),
    network: { mode: networkInput.mode, hosts: [...new Set(hosts)] },
    external_side_effects: { mode: effectsInput.mode, allow }
  };
}

export function validateStrictBudget(budget) {
  strictObject(budget, budgetFields, 'budget');
  if (budget.schema_version !== PROFILE_CONFIG_VERSION) throw policyError('budget.schema_version 必须为 2');
  safeIntegerField(budget.tokens, 'budget.tokens', 0, Number.MAX_SAFE_INTEGER);
  safeIntegerField(budget.cost_micros, 'budget.cost_micros', 0, Number.MAX_SAFE_INTEGER);
  safeIntegerField(budget.wall_time_seconds, 'budget.wall_time_seconds', 0, 604800);
  safeIntegerField(budget.turns, 'budget.turns', 0, 10000);
}

export function normalizeProfileConfig(capabilities, permissionScope, budget) {
  if (!isJsonObject(capabilities)) return { capabilities, permissionScope, budget };
  if (capabilities.profile_config_version !== PROFILE_CONFIG_VERSION) {
    return { capabilities, permissionScope, budget };
  }
  const normalizedCapabilities = normalizeRuntimePolicy(capabilities);
  const normalizedPermission = normalizeStrictPermissionScope(permissionScope);
  validateStrictBudget(budget);
  return {
    capabilities: normalizedCapabilities,
    permissionScope: normalizedPermission,
    budget: JSON.parse(canonicalJson(budget))
  };
}

// These are JSON-normalized objects. Credential references belong only in
// credential_ref, never in nested provider options copied into Run history.
export function validateProfileConfig(capabilities, permissionScope, budget) {
  const pending = [capabilities, permissionScope, budget];
  while (pending.length) {
    for (const [key, value] of Object.entries(pending.pop())) {
      const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (/(apikey|accesskey|accesstoken|refreshtoken|password|authorization|privatekey|clientsecret)$/.test(name)
          || ['secret', 'token', 'credentials', 'credentialref'].includes(name)) {
        throw domainError('INVALID_CREDENTIAL_REFERENCE', '配置中禁止嵌套凭据，请使用 credentialRef');
      }
      if (value && typeof value === 'object') pending.push(value);
    }
  }
  const version = capabilities.runtime_capability_version;
  if (version != null && (typeof version !== 'string' || !version.trim())) {
    throw domainError('INVALID_PROFILE', 'runtime_capability_version 必须是非空版本字符串或 null');
  }
  for (const field of ['tools', 'read', 'write']) {
    const values = permissionScope[field];
    if (values !== undefined && (!Array.isArray(values) || values.some(item => typeof item !== 'string' || !item.trim()))) {
      throw domainError('INVALID_PROFILE', 'permissionScope.' + field + ' 必须是非空字符串组成的数组');
    }
  }
  if (budget.tokens !== undefined && (!Number.isSafeInteger(budget.tokens) || budget.tokens < 0)) {
    throw domainError('INVALID_PROFILE', 'budget.tokens 必须是非负安全整数');
  }
  if (capabilities.profile_config_version === PROFILE_CONFIG_VERSION) {
    validateRuntimePolicy(capabilities);
    normalizeStrictPermissionScope(permissionScope);
    validateStrictBudget(budget);
  } else if (runtimePolicyFields.some(field => Object.hasOwn(capabilities, field))) {
    throw domainError('INVALID_RUNTIME_POLICY', 'Profile 策略字段必须使用 profile_config_version=2');
  }
}

export function buildAgentProfileSnapshot(profile) {
  if (!isJsonObject(profile)) {
    throw domainError('INVALID_PROFILE_SNAPSHOT', 'profile must be a JSON object');
  }
  const profileId = requiredString(pick(profile, 'id', 'profile_id'), 'profile.id');
  const profileVersion = pick(profile, 'version', 'profile_version');
  if (!Number.isSafeInteger(profileVersion) || profileVersion < 1) {
    throw domainError('INVALID_PROFILE_SNAPSHOT', 'profile.version must be a positive safe integer');
  }
  const credentialRef = pick(profile, 'credentialRef', 'credential_ref') ?? null;
  if (!isValidCredentialReference(credentialRef)) {
    throw domainError('INVALID_CREDENTIAL_REFERENCE', 'credential_ref must be an opaque credential reference, not credential content');
  }
  const rawCapabilities = pick(profile, 'capabilities', 'capabilities');
  const rawPermissionScope = pick(profile, 'permissionScope', 'permission_scope');
  const rawBudget = pick(profile, 'budget', 'budget');
  const snapshot = {
    snapshot_schema_version: 1,
    profile_id: profileId,
    profile_version: profileVersion,
    name: requiredString(pick(profile, 'name', 'name'), 'profile.name'),
    role: requiredString(pick(profile, 'role', 'role'), 'profile.role'),
    provider: requiredString(pick(profile, 'provider', 'provider'), 'profile.provider'),
    executor_type: requiredString(pick(profile, 'executorType', 'executor_type'), 'profile.executor_type'),
    model: requiredString(pick(profile, 'model', 'model'), 'profile.model'),
    reasoning_level: optionalString(pick(profile, 'reasoningLevel', 'reasoning_level'), 'profile.reasoning_level'),
    capabilities: cloneJsonObject(rawCapabilities === undefined ? {} : rawCapabilities, 'profile.capabilities'),
    permission_scope: cloneJsonObject(
      rawPermissionScope === undefined ? {} : rawPermissionScope,
      'profile.permission_scope'
    ),
    budget: cloneJsonObject(rawBudget === undefined ? {} : rawBudget, 'profile.budget'),
    credential_ref: credentialRef
  };
  validateProfileConfig(snapshot.capabilities, snapshot.permission_scope, snapshot.budget);
  return snapshot;
}
