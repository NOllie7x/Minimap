import crypto from 'node:crypto';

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
