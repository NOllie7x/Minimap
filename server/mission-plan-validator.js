import { createHash } from 'node:crypto';
import {
  buildAgentProfileSnapshot, canonicalJson, isJsonObject, PROFILE_CONFIG_VERSION
} from './mission-domain.js';
import { capabilityNames, strictToolNames } from './runtime-definitions.js';
import {
  BUDGET_RESOURCES, CORE_BUDGET_RESOURCES, normalizeBudgetContract
} from './budget-contract.js';

export const PLAN_SCHEMA_VERSION = 2;
export const PLAN_VALIDATOR_VERSION = 'mission-plan-validator-v2.3';
export const ACTIVE_MISSION_STATES = Object.freeze([
  'planning', 'awaiting_plan_approval', 'running', 'blocked', 'synthesizing', 'awaiting_review'
]);

const PLAN_FIELDS = [
  'schema_version', 'goal', 'acceptance_criteria', 'assumptions', 'workstreams',
  'integration_strategy', 'integration_order', 'interfaces', 'shared_files',
  'risks', 'open_questions', 'max_parallel', 'planning'
];
const WORKSTREAM_FIELDS = [
  'key', 'title', 'goal', 'agent_profile_id', 'role', 'required', 'inputs',
  'depends_on', 'parallelizable', 'read_only_scope', 'write_scope',
  'acceptance_tests', 'expected_artifacts', 'budget', 'failure_strategy',
  'tools', 'runtime_requirements', 'interface_contracts', 'shared_files'
];
const BUDGET_FIELDS = ['tokens', 'cost_micros', 'wall_time_seconds', 'turns'];
const FAILURE_STRATEGIES = new Set(['fail_fast', 'retry_then_block', 'block_on_failure']);
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const INTERFACE_MODES = new Set(['read_only', 'coordinated_write']);
const PLANNING_FIELDS = ['revision', 'planner_profile_id', 'proposal_id'];

function digest(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function boundedString(value, max = 4096) {
  return typeof value === 'string' && value.trim() === value && value.length > 0
    && value.length <= max && value.isWellFormed() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function identifier(value, max = 128) {
  return typeof value === 'string' && value.length <= max && value.isWellFormed()
    && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
}

function stringArray(value, maxItems, maxLength = 1024, allowEmpty = true) {
  return Array.isArray(value) && value.length <= maxItems && (allowEmpty || value.length > 0)
    && value.every(item => boundedString(item, maxLength));
}

function safeInteger(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function normalizePattern(value, label, errors, path) {
  if (!boundedString(value, 512)) {
    errors.push({ code: 'INVALID_PLAN_PATH_SCOPE', path, message: `${label} 必须是有效路径模式` });
    return null;
  }
  const normalized = value.replaceAll('\\', '/').toLowerCase();
  const segments = normalized.split('/');
  if (normalized.startsWith('/') || /^[a-z]:/.test(normalized)
      || segments.some((segment, index) => !segment || segment === '.' || segment === '..'
        || /[<>:"|]/.test(segment) || /[. ]$/.test(segment)
        || (segment.includes('**') && (segment !== '**' || index !== segments.length - 1))
        || /[\[\]{}]/.test(segment))) {
    errors.push({ code: 'INVALID_PLAN_PATH_SCOPE', path, message: `${label} 不是可证明的相对路径模式` });
    return null;
  }
  for (const segment of segments) {
    const stem = segment.replace(/\.[^.]*$/, '').replaceAll('*', '').toUpperCase();
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
      errors.push({ code: 'INVALID_PLAN_PATH_SCOPE', path, message: `${label} 包含 Windows 设备名` });
      return null;
    }
  }
  return normalized;
}

function concretePath(value, label, errors, path) {
  const normalized = normalizePattern(value, label, errors, path);
  if (normalized === null) return null;
  if (normalized.includes('*') || normalized.includes('?')) {
    errors.push({ code: 'INVALID_PLAN_PATH_SCOPE', path, message: `${label} 必须是具体路径` });
    return null;
  }
  return normalized;
}

function segmentNfa(pattern) {
  function closure(states) {
    const result = new Set(states);
    const pending = [...result];
    while (pending.length) {
      const state = pending.pop();
      if (pattern[state] === '*' && !result.has(state + 1)) {
        result.add(state + 1);
        pending.push(state + 1);
      }
    }
    return result;
  }
  function move(states, character) {
    const next = new Set();
    for (const state of states) {
      if (state >= pattern.length) continue;
      const token = pattern[state];
      if (token === '*') next.add(state);
      else if (token === '?' || token === character) next.add(state + 1);
    }
    return closure(next);
  }
  return { length: pattern.length, start: closure([0]), accept: pattern.length, move };
}

function segmentAlphabet(left, right) {
  const literals = new Set();
  for (const pattern of [left, right]) {
    for (let index = 0; index < pattern.length; index += 1) {
      const character = pattern[index];
      if (character !== '*' && character !== '?') literals.add(character);
    }
  }
  return [...literals, '\u0001'];
}

function segmentLanguagesIntersect(left, right) {
  if (left === right) return true;
  const a = segmentNfa(left);
  const b = segmentNfa(right);
  const alphabet = segmentAlphabet(left, right);
  const queue = [{ a: a.start, b: b.start, consumed: false }];
  const seen = new Set();
  for (let index = 0; index < queue.length && seen.size < 8192; index += 1) {
    const state = queue[index];
    const key = `${[...state.a].sort((x, y) => x - y).join(',')}|`
      + `${[...state.b].sort((x, y) => x - y).join(',')}|${state.consumed ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (state.consumed && state.a.has(a.accept) && state.b.has(b.accept)) return true;
    for (const character of alphabet) {
      const nextA = a.move(state.a, character);
      const nextB = b.move(state.b, character);
      if (nextA.size && nextB.size) {
        queue.push({ a: nextA, b: nextB, consumed: true });
      }
    }
  }
  // A bounded analysis that cannot prove disjointness must remain conservative.
  return seen.size >= 8192;
}

function segmentLanguageCovers(broad, narrow) {
  if (broad === narrow || broad === '*') return true;
  if (!/[?*]/.test(broad) && !/[?*]/.test(narrow)) return broad === narrow;
  const wide = segmentNfa(broad);
  const small = segmentNfa(narrow);
  const alphabet = segmentAlphabet(broad, narrow);
  const queue = [{ wide: wide.start, small: small.start, consumed: false }];
  const seen = new Set();
  for (let index = 0; index < queue.length && seen.size < 8192; index += 1) {
    const state = queue[index];
    const key = `${[...state.wide].sort((x, y) => x - y).join(',')}|`
      + `${[...state.small].sort((x, y) => x - y).join(',')}|${state.consumed ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (state.consumed && state.small.has(small.accept) && !state.wide.has(wide.accept)) {
      return false;
    }
    for (const character of alphabet) {
      const nextWide = wide.move(state.wide, character);
      const nextSmall = small.move(state.small, character);
      if (nextSmall.size) {
        queue.push({ wide: nextWide, small: nextSmall, consumed: true });
      }
    }
  }
  return seen.size < 8192;
}

function pathPatternParts(pattern) {
  const segments = pattern.split('/');
  const recursive = segments.at(-1) === '**';
  return {
    prefix: recursive ? segments.slice(0, -1) : segments,
    recursive
  };
}

function segmentMatches(pattern, value) {
  const nfa = segmentNfa(pattern);
  let states = nfa.start;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    states = nfa.move(states, character);
    if (states.size === 0) return false;
  }
  return states.has(nfa.accept);
}

function concreteMatches(pattern, concrete) {
  const wildcard = pathPatternParts(pattern);
  const path = concrete.split('/');
  if (wildcard.recursive) {
    return path.length > wildcard.prefix.length
      && wildcard.prefix.every((segment, index) => segmentMatches(segment, path[index]));
  }
  return path.length === wildcard.prefix.length
    && wildcard.prefix.every((segment, index) => segmentMatches(segment, path[index]));
}

function scopeCovers(broad, narrow) {
  const wide = pathPatternParts(broad);
  const small = pathPatternParts(narrow);
  if (!wide.recursive) {
    if (small.recursive || wide.prefix.length !== small.prefix.length) return false;
    return wide.prefix.every((segment, index) =>
      segmentLanguageCovers(segment, small.prefix[index]));
  }
  const wideMinimumSegments = wide.prefix.length + 1;
  const narrowMinimumSegments = small.prefix.length + (small.recursive ? 1 : 0);
  if (narrowMinimumSegments < wideMinimumSegments) return false;
  return wide.prefix.every((segment, index) =>
    segmentLanguageCovers(segment, small.prefix[index]));
}

function scopesOverlap(left, right) {
  if (left === right || left === '**' || right === '**') return true;
  const a = pathPatternParts(left);
  const b = pathPatternParts(right);
  const common = Math.min(a.prefix.length, b.prefix.length);
  for (let index = 0; index < common; index += 1) {
    if (!segmentLanguagesIntersect(a.prefix[index], b.prefix[index])) return false;
  }
  if (!a.recursive && !b.recursive) return a.prefix.length === b.prefix.length;
  if (!a.recursive) return b.recursive && a.prefix.length >= b.prefix.length;
  if (!b.recursive) return a.recursive && b.prefix.length >= a.prefix.length;
  return true;
}

function arraysEqual(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function validatePlannerProfile(profile) {
  if (!profile || profile.status !== 'active') {
    throw Object.assign(new Error('Lead Planner Profile 不存在或未启用'), {
      status: 409, code: 'MISSION_PLANNER_REQUIRED'
    });
  }
  const capabilities = profile.capabilities;
  const permissionScope = profile.permissionScope;
  if (capabilities?.profile_config_version !== PROFILE_CONFIG_VERSION
      || permissionScope?.schema_version !== PROFILE_CONFIG_VERSION) {
    throw Object.assign(new Error('Planner 必须使用版本化只读 Profile'), {
      status: 409, code: 'PLANNER_PROFILE_REQUIRED'
    });
  }
  if (!Array.isArray(permissionScope.write) || permissionScope.write.length > 0
      || !Array.isArray(permissionScope.tools)
      || permissionScope.tools.some(tool => tool === 'write_file' || tool === 'edit_file')) {
    throw Object.assign(new Error('Planner Profile 不允许写入路径或文件写入工具'), {
      status: 403, code: 'PLANNER_PROFILE_WRITABLE'
    });
  }
  return {
    profileId: profile.id,
    profileVersion: profile.version,
    runtimeCapabilityRevision: capabilities.runtime_capability_version ?? null
  };
}

function evidenceFingerprint(snapshot) {
  return digest(snapshot);
}

function profileEvidenceRecord(profile) {
  const capabilities = profile.capabilities ?? {};
  return {
    id: profile.id,
    role: profile.role,
    version: profile.version,
    status: profile.status,
    identity: {
      provider: profile.provider,
      executorType: profile.executorType,
      model: profile.model,
      reasoningLevel: profile.reasoningLevel ?? null
    },
    runtime: {
      name: capabilities.runtime_name ?? null,
      version: capabilities.runtime_version ?? null,
      capabilityRevision: capabilities.runtime_capability_version ?? null,
      requirementsDigest: digest(capabilities.requirements ?? {}),
      capabilitiesDigest: digest(capabilities)
    },
    permissionDigest: digest(profile.permissionScope ?? null),
    budgetDigest: digest(profile.budget ?? null)
  };
}

function checkProfileRuntimeRequirements({
  runtimeMatrix, snapshot, requirements, path, label, push, workstreamKey = null
}) {
  if (!snapshot || !isJsonObject(requirements)) return;
  for (const [name, expected] of Object.entries(requirements)) {
    if (!capabilityNames.includes(name)
        || !['supported', 'unsupported'].includes(expected)) continue;
    const comparison = runtimeMatrix.compareRequirements(snapshot, { [name]: expected });
    if (comparison.reason !== 'matched' || comparison.matches !== true) {
      const actual = comparison.unmet.find(item => item.name === name)?.actual ?? 'unknown';
      push('PLAN_RUNTIME_REQUIREMENT_UNMET', path,
        `${label} 自身要求 Runtime ${name}=${expected}，实际 ${actual}，绑定原因 ${comparison.reason}`,
        workstreamKey);
    }
  }
}

export function validateMissionPlan({ mission, project, charter, latestCharter, profiles,
  plan, runtimeMatrix }) {
  const errors = [];
  const warnings = [];
  const reviewTriggers = [];
  const push = (code, path, message, workstreamKey = null) => {
    errors.push({ code, path, message, ...(workstreamKey ? { workstreamKey } : {}) });
  };
  if (!isJsonObject(plan)) {
    push('INVALID_PLAN', '$', 'Plan 必须是对象');
    return {
      outcome: 'invalid', errors, warnings, reviewTriggers, topology: { order: [], batches: [] },
      evidence: null
    };
  }
  for (const key of Object.keys(plan)) {
    if (!PLAN_FIELDS.includes(key)) push('UNKNOWN_PLAN_FIELD', `$.${key}`, `不支持的 Plan 字段：${key}`);
  }
  if (plan.schema_version !== PLAN_SCHEMA_VERSION) {
    push('UNSUPPORTED_PLAN_SCHEMA_VERSION', '$.schema_version',
      `业务校验只支持 schema_version=${PLAN_SCHEMA_VERSION}`);
  }
  if (!boundedString(plan.goal, 4096)) push('INVALID_PLAN_GOAL', '$.goal', 'plan.goal 必须是非空字符串');
  else if (plan.goal !== mission.goal) push('PLAN_GOAL_MISMATCH', '$.goal', 'Plan 目标必须与 Mission 目标一致');
  if (!stringArray(plan.acceptance_criteria, 32, 4096, false)) {
    push('INVALID_ACCEPTANCE_CRITERIA', '$.acceptance_criteria', '验收标准必须是非空字符串数组');
  }
  for (const field of ['assumptions', 'open_questions']) {
    if (!stringArray(plan[field], 64, 4096)) push('INVALID_PLAN_LIST', `$.${field}`, `${field} 必须是字符串数组`);
  }
  if (!Array.isArray(plan.risks) || plan.risks.length > 64
      || plan.risks.some(risk => !boundedString(risk, 4096) && !(isJsonObject(risk)
        && boundedString(risk.description, 4096) && SEVERITIES.has(risk.severity)
        && Object.keys(risk).every(key => ['description', 'severity'].includes(key))))) {
    push('INVALID_PLAN_RISKS', '$.risks', 'risks 必须是字符串或 {description,severity} 对象');
  }
  if (!isJsonObject(plan.integration_strategy) || plan.integration_strategy.mode !== 'topological'
      || Object.keys(plan.integration_strategy).some(key => key !== 'mode')) {
    push('INVALID_INTEGRATION_STRATEGY', '$.integration_strategy', 'integrations_strategy.mode 必须为 topological');
  }
  if (!Array.isArray(plan.interfaces)) {
    push('PLAN_INTERFACES_REQUIRED', '$.interfaces', '必须显式声明 interfaces 数组');
  }
  if (!Array.isArray(plan.shared_files)) {
    push('PLAN_SHARED_FILES_REQUIRED', '$.shared_files', '必须显式声明 shared_files 数组');
  }
  if (!Array.isArray(plan.workstreams) || plan.workstreams.length < 1 || plan.workstreams.length > 3) {
    push('PLAN_WORKSTREAM_COUNT', '$.workstreams', 'Plan 必须恰好包含 1 到 3 个 Workstream');
  }
  if (!safeInteger(plan.max_parallel, 1, 3)
      || (Array.isArray(plan.workstreams) && plan.max_parallel > plan.workstreams.length)
      || plan.max_parallel > mission.concurrencyLimit) {
    push('PLAN_CONCURRENCY_EXCEEDED', '$.max_parallel', 'max_parallel 必须在 1..3 且不超过 Mission 并发上限');
  }
  if (!isJsonObject(plan.planning)) {
    push('INVALID_PLAN_METADATA', '$.planning', 'planning 元数据缺失');
  } else {
    for (const key of Object.keys(plan.planning)) {
      if (!PLANNING_FIELDS.includes(key)) {
        push('UNKNOWN_PLAN_FIELD', `$.planning.${key}`, 'planning 包含不支持字段');
      }
    }
    if (![0, 1].includes(plan.planning.revision)) {
      push('INVALID_PLAN_REVISION', '$.planning.revision', '自动修订编号只能为 0 或 1');
    }
    if (!identifier(plan.planning.planner_profile_id)
        || plan.planning.planner_profile_id !== mission.leadAgentId) {
      push('PLAN_PLANNER_MISMATCH', '$.planning.planner_profile_id', 'Plan 必须由 Mission Lead Planner 提交');
    }
    if (!identifier(plan.planning.proposal_id)) {
      push('INVALID_PLAN_PROPOSAL', '$.planning.proposal_id', 'proposal_id 无效');
    }
  }
  if (project.archivedAt ?? project.archived_at) {
    push('PLAN_PROJECT_ARCHIVED', '$', '项目已归档，不能校验 Plan');
  }
  if (!charter || !latestCharter || latestCharter.version !== mission.charterVersion
      || charter.version !== mission.charterVersion) {
    push('PLAN_CHARTER_STALE', '$.charter_version', 'Mission 绑定章程不是项目当前版本或章程缺失');
  }

  const profileMap = new Map((profiles || []).map(profile => [profile.id, profile]));
  const planner = profileMap.get(mission.leadAgentId);
  let plannerEvidence = null;
  if (!planner) {
    push('PLAN_PLANNER_PROFILE_INVALID', '$.planning.planner_profile_id',
      'Lead Planner Profile 不存在或不属于本项目');
  } else {
    plannerEvidence = profileEvidenceRecord(planner);
    try {
      validatePlannerProfile(planner);
      const plannerSnapshot = buildAgentProfileSnapshot(planner);
      const inspected = runtimeMatrix.inspectSnapshot(plannerSnapshot);
      if (inspected.reason !== 'matched') {
        push('PLAN_PLANNER_RUNTIME_UNBOUND', '$.planning.planner_profile_id',
          `Lead Planner Runtime 绑定无效：${inspected.reason}`);
      }
      checkProfileRuntimeRequirements({
        runtimeMatrix,
        snapshot: plannerSnapshot,
        requirements: planner.capabilities?.requirements,
        path: '$.planning.planner_profile_id',
        label: 'Lead Planner Profile',
        push
      });
    } catch (error) {
      push('PLAN_PLANNER_PROFILE_INVALID', '$.planning.planner_profile_id',
        error.message || 'Lead Planner Profile 配置无效');
    }
  }
  const workstreams = Array.isArray(plan.workstreams) ? plan.workstreams : [];
  const normalizedWorkstreams = new Map();
  const workstreamOrder = [];
  const workstreamEvidence = [];
  const profileEvidence = new Map();
  const riskTrigger = Array.isArray(plan.risks) && plan.risks.some(risk =>
    isJsonObject(risk) && ['high', 'critical'].includes(risk.severity));
  if (riskTrigger) reviewTriggers.push({ code: 'high_risk', workstreams: [] });

  for (const [index, workstream] of workstreams.entries()) {
    const base = `$.workstreams[${index}]`;
    if (!isJsonObject(workstream)) {
      push('INVALID_WORKSTREAM', base, 'Workstream 必须是对象');
      continue;
    }
    const key = workstream.key;
    if (!identifier(key, 64) || /:/.test(key)) {
      push('INVALID_WORKSTREAM_KEY', `${base}.key`, 'Workstream key 必须是项目内可定位的短标识', key);
      continue;
    }
    if (normalizedWorkstreams.has(key)) {
      push('DUPLICATE_WORKSTREAM_KEY', `${base}.key`, `Workstream key 重复：${key}`, key);
      continue;
    }
    workstreamOrder.push(key);
    for (const field of Object.keys(workstream)) {
      if (!WORKSTREAM_FIELDS.includes(field)) {
        push('UNKNOWN_WORKSTREAM_FIELD', `${base}.${field}`, `不支持的 Workstream 字段：${field}`, key);
      }
    }
    if (!boundedString(workstream.title, 512)) push('INVALID_WORKSTREAM_TITLE', `${base}.title`, 'title 无效', key);
    if (!boundedString(workstream.goal, 4096)) push('INVALID_WORKSTREAM_GOAL', `${base}.goal`, 'goal 无效', key);
    if (!identifier(workstream.agent_profile_id)) {
      push('WORKSTREAM_PROFILE_REQUIRED', `${base}.agent_profile_id`, '必须指定 Agent Profile', key);
    }
    if (!boundedString(workstream.role, 256)) push('INVALID_WORKSTREAM_ROLE', `${base}.role`, 'role 无效', key);
    if (typeof workstream.required !== 'boolean') {
      push('INVALID_REQUIRED_FLAG', `${base}.required`, 'required 必须是布尔值', key);
    }
    if (typeof workstream.parallelizable !== 'boolean') {
      push('INVALID_PARALLEL_FLAG', `${base}.parallelizable`, 'parallelizable 必须是布尔值', key);
    }
    if (!stringArray(workstream.inputs, 32, 2048, false)) {
      push('INVALID_WORKSTREAM_INPUTS', `${base}.inputs`, 'inputs 必须是非空字符串数组', key);
    }
    for (const field of ['read_only_scope', 'write_scope']) {
      if (!Array.isArray(workstream[field]) || workstream[field].length > 32) {
        push('INVALID_PLAN_PATH_SCOPE', `${base}.${field}`, `${field} 必须是最多 32 项的数组`, key);
      }
    }
    const scopes = {};
    for (const field of ['read_only_scope', 'write_scope']) {
      scopes[field] = (Array.isArray(workstream[field]) ? workstream[field] : [])
        .map((value, scopeIndex) => normalizePattern(value, field,
          errors, `${base}.${field}[${scopeIndex}]`))
        .filter(Boolean);
    }
    if (!stringArray(workstream.acceptance_tests, 32, 4096, false)) {
      push('INVALID_ACCEPTANCE_TESTS', `${base}.acceptance_tests`, 'acceptance_tests 必须非空', key);
    }
    if (!stringArray(workstream.expected_artifacts, 32, 512, false)) {
      push('INVALID_EXPECTED_ARTIFACTS', `${base}.expected_artifacts`, 'expected_artifacts 必须非空', key);
    }
    if (!FAILURE_STRATEGIES.has(workstream.failure_strategy)) {
      push('INVALID_FAILURE_STRATEGY', `${base}.failure_strategy`, 'failure_strategy 无效', key);
    }
    const workstreamTools = Array.isArray(workstream.tools) ? workstream.tools : [];
    if (!Array.isArray(workstream.tools) || workstream.tools.length > strictToolNames.length
        || workstreamTools.some(tool => !strictToolNames.includes(tool))
        || new Set(workstreamTools).size !== workstreamTools.length) {
      push('INVALID_WORKSTREAM_TOOLS', `${base}.tools`, 'tools 必须是允许的唯一工具列表', key);
    }
    if (!isJsonObject(workstream.runtime_requirements)) {
      push('INVALID_RUNTIME_REQUIREMENTS', `${base}.runtime_requirements`, 'runtime_requirements 必须是对象', key);
    } else {
      for (const [name, expected] of Object.entries(workstream.runtime_requirements)) {
        if (!capabilityNames.includes(name) || !['supported', 'unsupported'].includes(expected)) {
          push('INVALID_RUNTIME_REQUIREMENTS', `${base}.runtime_requirements.${name}`,
            'Runtime 要求只能使用已登记能力及 supported/unsupported', key);
        }
      }
    }
    let workstreamBudgetContract = null;
    try {
      workstreamBudgetContract = normalizeBudgetContract(workstream.budget, {
        label: `${base}.budget`, allowImplicitV2: true
      });
    } catch (error) {
      push('INVALID_WORKSTREAM_BUDGET', `${base}.budget`,
        error.message || 'Workstream 预算契约无效', key);
    }
    if (!Array.isArray(workstream.depends_on) || workstream.depends_on.some(dep => !identifier(dep, 64))
        || new Set(workstream.depends_on).size !== workstream.depends_on.length) {
      push('INVALID_WORKSTREAM_DEPENDENCIES', `${base}.depends_on`, 'depends_on 必须是唯一 key 数组', key);
    }
    if (!Array.isArray(workstream.interface_contracts)
        || workstream.interface_contracts.some(item => !identifier(item))
        || new Set(workstream.interface_contracts).size !== workstream.interface_contracts.length) {
      push('INVALID_INTERFACE_REFERENCES', `${base}.interface_contracts`, 'interface_contracts 无效', key);
    }
    if (!Array.isArray(workstream.shared_files)
        || workstream.shared_files.some(item => typeof item !== 'string')
        || new Set(workstream.shared_files).size !== workstream.shared_files.length) {
      push('INVALID_SHARED_FILE_REFERENCES', `${base}.shared_files`, 'shared_files 无效', key);
    }

    const profile = profileMap.get(workstream.agent_profile_id);
    if (!profile) {
      push('WORKSTREAM_PROFILE_NOT_FOUND', `${base}.agent_profile_id`, 'Profile 不属于当前项目', key);
    } else {
      if (profile.status !== 'active') {
        push('WORKSTREAM_PROFILE_INACTIVE', `${base}.agent_profile_id`, 'Profile 未启用', key);
      }
      if (workstream.role !== profile.role) {
        push('WORKSTREAM_ROLE_MISMATCH', `${base}.role`, 'Workstream role 与 Profile 不一致', key);
      }
      let snapshot = null;
      try {
        snapshot = buildAgentProfileSnapshot(profile);
        const inspected = runtimeMatrix.inspectSnapshot(snapshot);
        if (inspected.reason !== 'matched') {
          push('PLAN_PROFILE_RUNTIME_UNBOUND', `${base}.agent_profile_id`,
            `Profile Runtime 绑定无效：${inspected.reason}`, key);
        }
        checkProfileRuntimeRequirements({
          runtimeMatrix,
          snapshot,
          requirements: profile.capabilities?.requirements,
          path: `${base}.agent_profile_id`,
          label: 'Profile',
          push,
          workstreamKey: key
        });
      } catch (error) {
        push('PLAN_PROFILE_CONFIG_INVALID', `${base}.agent_profile_id`,
          error.message || 'Profile 配置无效', key);
      }
      const permission = profile.permissionScope;
      const allowedTools = Array.isArray(permission?.tools) ? permission.tools : [];
      for (const tool of workstreamTools) {
        if (!allowedTools.includes(tool)) {
          push('PLAN_TOOL_NOT_AUTHORIZED', `${base}.tools`, `Profile 未授权工具 ${tool}`, key);
        }
      }
      const allowedRead = Array.isArray(permission?.read) ? permission.read : [];
      const allowedWrite = Array.isArray(permission?.write) ? permission.write : [];
      const normalizedAllowedRead = allowedRead.map(value => normalizePattern(value, 'profile.read', [], ''))
        .filter(Boolean);
      const normalizedAllowedWrite = allowedWrite.map(value => normalizePattern(value, 'profile.write', [], ''))
        .filter(Boolean);
      for (const readScope of scopes.read_only_scope) {
        if (![...normalizedAllowedRead, ...normalizedAllowedWrite].some(allowed =>
          scopeCovers(allowed, readScope))) {
          push('PLAN_READ_SCOPE_NOT_AUTHORIZED', `${base}.read_only_scope`,
            `读取范围 ${readScope} 超出 Profile 权限`, key);
        }
      }
      for (const writeScope of scopes.write_scope) {
        if (!normalizedAllowedWrite.some(allowed => scopeCovers(allowed, writeScope))) {
          push('PLAN_WRITE_SCOPE_NOT_AUTHORIZED', `${base}.write_scope`,
            `写入范围 ${writeScope} 超出 Profile 权限`, key);
        }
      }
      if (scopes.write_scope.length === 0
          && workstreamTools.some(tool => tool === 'write_file' || tool === 'edit_file')) {
        push('PLAN_WRITE_SCOPE_REQUIRED', `${base}.write_scope`,
          '声明文件写入工具时必须提供写范围', key);
      }
      let profileBudgetContract = null;
      try {
        profileBudgetContract = normalizeBudgetContract(profile.budget, {
          label: `${base}.profile.budget`
        });
      } catch { /* Profile validity is reported by its own contract check. */ }
      if (workstreamBudgetContract && profileBudgetContract) {
        if (workstreamBudgetContract.currency && profileBudgetContract.currency
            && workstreamBudgetContract.currency !== profileBudgetContract.currency) {
          push('PLAN_BUDGET_CURRENCY_CONFLICT', `${base}.budget.currency`,
            'Workstream 与 Profile 使用了不同币种且没有受权换算规则', key);
        }
        for (const resource of BUDGET_RESOURCES) {
          const requested = workstreamBudgetContract.resources[resource];
          const ceiling = profileBudgetContract.resources[resource];
          if (!requested || !ceiling) continue;
          if (ceiling.enforcement === 'hard' && requested.enforcement !== 'hard') {
            push('PLAN_PROFILE_BUDGET_MODE_CONFLICT', `${base}.budget.${resource}`,
              `Profile 强制 ${resource}，Workstream 不能静默选择非强制模式`, key);
          } else if (requested.enforcement === 'hard' && ceiling.enforcement === 'hard'
              && requested.limit > ceiling.limit) {
            push('PLAN_PROFILE_BUDGET_EXCEEDED', `${base}.budget.${resource}`,
              `Workstream 预算超过 Profile 上限：${resource}`, key);
          }
        }
      }
      const declaredRuntimeRequirements = isJsonObject(workstream.runtime_requirements)
        ? { ...workstream.runtime_requirements } : {};
      const effectiveRuntimeRequirements = { ...declaredRuntimeRequirements };
      const implicitRuntimeRequirements = {};
      if (workstreamTools.includes('mcp_tool')) {
        implicitRuntimeRequirements.supports_mcp = {
          expected: 'supported',
          source: 'mcp_tool'
        };
      }
      for (const [name, implicit] of Object.entries(implicitRuntimeRequirements)) {
        if (Object.hasOwn(declaredRuntimeRequirements, name)
            && declaredRuntimeRequirements[name] !== implicit.expected) {
          push('PLAN_RUNTIME_REQUIREMENT_CONFLICT',
            `${base}.runtime_requirements.${name}`,
            `工作项显式要求 ${name}=${declaredRuntimeRequirements[name]}，`
              + `但工具 ${implicit.source} 隐含要求 ${name}=${implicit.expected}`,
            key);
          continue;
        }
        effectiveRuntimeRequirements[name] = implicit.expected;
      }
      for (const [name, expected] of Object.entries(effectiveRuntimeRequirements)) {
        if (!capabilityNames.includes(name) || !['supported', 'unsupported'].includes(expected)) continue;
        const profileExpected = profile.capabilities?.requirements?.[name];
        if (profileExpected === undefined) {
          push('PLAN_PROFILE_REQUIREMENT_MISSING', `${base}.runtime_requirements.${name}`,
            `Profile 未声明能力要求 ${name}=${expected}`, key);
        } else if (profileExpected !== expected) {
          push('PLAN_PROFILE_REQUIREMENT_CONFLICT', `${base}.runtime_requirements.${name}`,
            `Profile 已要求 ${name}=${profileExpected}，工作项不能改为 ${expected}`, key);
        }
        if (snapshot) {
          const comparison = runtimeMatrix.compareRequirements(snapshot, { [name]: expected });
          if (comparison.reason !== 'matched' || comparison.matches !== true) {
            const actual = comparison.unmet.find(item => item.name === name)?.actual ?? 'unknown';
            push('PLAN_RUNTIME_REQUIREMENT_UNMET', `${base}.runtime_requirements.${name}`,
              `Runtime ${name} 期望 ${expected}，实际 ${actual}，绑定原因 ${comparison.reason}`, key);
          }
        }
      }
      if (effectiveRuntimeRequirements.native_subagents === 'supported'
          && profile.capabilities?.subagent_policy?.enabled !== true) {
        push('PLAN_SUBAGENT_POLICY_MISMATCH', `${base}.runtime_requirements.native_subagents`,
          'Plan 要求原生 Subagent，但 Profile 未显式开启', key);
      }
      if (!profileEvidence.has(profile.id)) {
        profileEvidence.set(profile.id, profileEvidenceRecord(profile));
      }
    }
    normalizedWorkstreams.set(key, {
      ...workstream,
      scopes
    });
    workstreamEvidence.push({
      key,
      profileId: typeof workstream.agent_profile_id === 'string' ? workstream.agent_profile_id : null,
      profileVersion: profile?.version ?? null,
      readOnlyScope: scopes.read_only_scope,
      writeScope: scopes.write_scope,
      budget: isJsonObject(workstream.budget) ? workstream.budget : null,
      required: typeof workstream.required === 'boolean' ? workstream.required : null
    });
  }

  if (Array.isArray(plan.workstreams)
      && !plan.workstreams.some(workstream => isJsonObject(workstream) && workstream.required === true)) {
    push('PLAN_REQUIRED_WORKSTREAM_MISSING', '$.workstreams', '至少需要一个 required=true 的 Workstream');
  }

  const keys = new Set(workstreamOrder);
  const dependencyMap = new Map();
  for (const key of workstreamOrder) {
    const workstream = normalizedWorkstreams.get(key);
    const dependencies = Array.isArray(workstream?.depends_on) ? workstream.depends_on : [];
    const valid = [];
    for (const dependency of dependencies) {
      if (dependency === key) {
        push('PLAN_SELF_DEPENDENCY', `$.workstreams[${indexOfKey(workstreams, key)}].depends_on`,
          'Workstream 不能依赖自己', key);
      } else if (!keys.has(dependency)) {
        push('PLAN_UNKNOWN_DEPENDENCY', `$.workstreams[${indexOfKey(workstreams, key)}].depends_on`,
          `未知依赖：${dependency}`, key);
      } else valid.push(dependency);
    }
    dependencyMap.set(key, [...new Set(valid)]);
  }
  const indegree = new Map([...keys].map(key => [key, dependencyMap.get(key).filter(dep => keys.has(dep)).length]));
  const dependents = new Map([...keys].map(key => [key, []]));
  for (const [key, dependencies] of dependencyMap) {
    for (const dependency of dependencies) {
      if (dependents.has(dependency)) dependents.get(dependency).push(key);
    }
  }
  const topo = [];
  const available = workstreamOrder.filter(key => indegree.get(key) === 0);
  while (available.length) {
    const key = available.shift();
    topo.push(key);
    for (const child of dependents.get(key) || []) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) {
        available.push(child);
        available.sort((left, right) => workstreamOrder.indexOf(left) - workstreamOrder.indexOf(right));
      }
    }
  }
  if (topo.length !== workstreamOrder.length) {
    push('PLAN_DEPENDENCY_CYCLE', '$.workstreams', 'Workstream 依赖图存在环');
  }
  if (Array.isArray(plan.integration_order)) {
    if (!arraysEqual(plan.integration_order, topo)
        || new Set(plan.integration_order).size !== plan.integration_order.length) {
      push('PLAN_INTEGRATION_ORDER_INVALID', '$.integration_order',
        'integration_order 必须是确定性的完整拓扑顺序');
    }
  } else {
    push('PLAN_INTEGRATION_ORDER_REQUIRED', '$.integration_order', '必须提供 integration_order');
  }

  const reachability = new Map();
  for (const start of workstreamOrder) {
    const seen = new Set();
    const stack = [...(dependencyMap.get(start) || [])];
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...(dependencyMap.get(current) || []));
    }
    reachability.set(start, seen);
  }
  const ordered = (left, right) => reachability.get(left)?.has(right)
    || reachability.get(right)?.has(left);

  for (let leftIndex = 0; leftIndex < workstreamOrder.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < workstreamOrder.length; rightIndex += 1) {
      const leftKey = workstreamOrder[leftIndex];
      const rightKey = workstreamOrder[rightIndex];
      const left = normalizedWorkstreams.get(leftKey);
      const right = normalizedWorkstreams.get(rightKey);
      if (!left || !right) continue;
      const writeConflict = left.scopes.write_scope.some(a =>
        right.scopes.write_scope.some(b => scopesOverlap(a, b)));
      if (writeConflict) {
        if (!ordered(leftKey, rightKey)) {
          push('PLAN_WRITE_CONFLICT', '$.workstreams', `并行 Workstream 写范围重叠：${leftKey}/${rightKey}`, leftKey);
        } else {
          reviewTriggers.push({ code: 'sequential_write_overlap', workstreams: [leftKey, rightKey] });
        }
      }
      const readWriteConflict = left.scopes.write_scope.some(a =>
        right.scopes.read_only_scope.some(b => scopesOverlap(a, b)))
        || right.scopes.write_scope.some(a =>
          left.scopes.read_only_scope.some(b => scopesOverlap(a, b)));
      if (readWriteConflict) {
        if (!ordered(leftKey, rightKey)) {
          push('PLAN_READ_WRITE_CONFLICT', '$.workstreams',
            `并行 Workstream 读写时序冲突：${leftKey}/${rightKey}`, leftKey);
        } else {
          reviewTriggers.push({ code: 'sequential_read_write_overlap', workstreams: [leftKey, rightKey] });
        }
      }
    }
  }

  const interfaces = Array.isArray(plan.interfaces) ? plan.interfaces : [];
  const interfaceMap = new Map();
  if (interfaces.length > 32) push('PLAN_INTERFACE_LIMIT', '$.interfaces', '接口契约数量超过上限');
  for (const [index, contract] of interfaces.entries()) {
    const path = `$.interfaces[${index}]`;
    if (!isJsonObject(contract) || Object.keys(contract).some(key =>
      !['id', 'version', 'description', 'producers', 'consumers'].includes(key))
        || !identifier(contract.id) || !boundedString(contract.description, 2048)
        || !safeInteger(contract.version, 1, Number.MAX_SAFE_INTEGER)
        || !stringArray(contract.producers, 3, 64, false)
        || !stringArray(contract.consumers, 3, 64)
        || contract.producers.some(key => !keys.has(key))
        || contract.consumers.some(key => !keys.has(key))
        || new Set(contract.producers).size !== contract.producers.length
        || new Set(contract.consumers).size !== contract.consumers.length) {
      push('INVALID_INTERFACE_CONTRACT', path, '接口契约结构或引用无效');
      continue;
    }
    if (interfaceMap.has(contract.id)) {
      push('PLAN_DUPLICATE_INTERFACE', path, `接口 ID 重复：${contract.id}`);
      continue;
    }
    interfaceMap.set(contract.id, contract);
    if (contract.producers.length !== 1 || contract.producers.some(key => contract.consumers.includes(key))) {
      reviewTriggers.push({ code: 'interface_conflict', interfaces: [contract.id],
        workstreams: [...contract.producers, ...contract.consumers] });
    }
    for (const key of [...contract.producers, ...contract.consumers]) {
      const declared = normalizedWorkstreams.get(key)?.interface_contracts;
      if (!Array.isArray(declared) || !declared.includes(contract.id)) {
        push('INTERFACE_REFERENCE_MISMATCH', path, `Workstream ${key} 未声明接口 ${contract.id}`, key);
      }
    }
  }
  for (const [key, workstream] of normalizedWorkstreams) {
    for (const interfaceId of Array.isArray(workstream.interface_contracts)
      ? workstream.interface_contracts : []) {
      const contract = interfaceMap.get(interfaceId);
      if (!contract
          || ![contract.producers, contract.consumers].some(items => items.includes(key))) {
        push('INTERFACE_REFERENCE_MISMATCH',
          `$.workstreams[${indexOfKey(workstreams, key)}].interface_contracts`,
          `接口引用 ${interfaceId} 不存在或未包含当前 Workstream`, key);
      }
    }
  }

  const sharedFiles = Array.isArray(plan.shared_files) ? plan.shared_files : [];
  const sharedPathMap = new Map();
  if (sharedFiles.length > 32) push('PLAN_SHARED_FILE_LIMIT', '$.shared_files', '共享文件数量超过上限');
  for (const [index, shared] of sharedFiles.entries()) {
    const path = `$.shared_files[${index}]`;
    if (!isJsonObject(shared) || Object.keys(shared).some(key =>
      !['path', 'access', 'writers', 'readers'].includes(key))
        || !INTERFACE_MODES.has(shared.access)
        || !stringArray(shared.writers, 3, 64)
        || !stringArray(shared.readers, 3, 64)
        || shared.writers.some(key => !keys.has(key))
        || shared.readers.some(key => !keys.has(key))) {
      push('INVALID_SHARED_FILE_CONTRACT', path, '共享文件契约结构或引用无效');
      continue;
    }
    const normalizedPath = concretePath(shared.path, 'shared_files.path', errors, `${path}.path`);
    if (!normalizedPath) continue;
    if (sharedPathMap.has(normalizedPath)) {
      push('PLAN_DUPLICATE_SHARED_FILE', path, `共享文件路径重复：${normalizedPath}`);
      continue;
    }
    sharedPathMap.set(normalizedPath, { ...shared, normalizedPath });
    if (shared.access === 'read_only' && shared.writers.length > 0) {
      push('PLAN_SHARED_FILE_CONFLICT', path, 'read_only 共享文件不能声明 writer');
    }
    if (shared.access === 'coordinated_write' && shared.writers.length !== 1) {
      push('PLAN_SHARED_FILE_CONFLICT', path, 'coordinated_write 必须恰好有一个 writer');
    }
    for (const key of shared.writers) {
      const scopes = normalizedWorkstreams.get(key)?.scopes.write_scope || [];
      if (!scopes.some(pattern => concreteMatches(pattern, normalizedPath))) {
        push('PLAN_SHARED_FILE_SCOPE_MISMATCH', path, `共享文件不在 writer 写范围内：${key}`, key);
      }
    }
    for (const key of shared.readers) {
      const workstream = normalizedWorkstreams.get(key);
      const scopes = [...(workstream?.scopes.read_only_scope || []),
        ...(workstream?.scopes.write_scope || [])];
      if (!scopes.some(pattern => concreteMatches(pattern, normalizedPath))) {
        push('PLAN_SHARED_FILE_SCOPE_MISMATCH', path, `共享文件不在 reader 范围内：${key}`, key);
      }
    }
    if (shared.access === 'coordinated_write') {
      reviewTriggers.push({ code: 'shared_file_conflict', paths: [normalizedPath],
        workstreams: [...shared.writers, ...shared.readers] });
    }
  }
  for (const [key, workstream] of normalizedWorkstreams) {
    for (const sharedPath of Array.isArray(workstream.shared_files) ? workstream.shared_files : []) {
      const normalizedPath = concretePath(sharedPath, 'workstream.shared_files', errors, key);
      if (!normalizedPath) continue;
      const shared = sharedPathMap.get(normalizedPath);
      if (!shared) {
        push('SHARED_FILE_REFERENCE_MISSING', `$.workstreams[${indexOfKey(workstreams, key)}].shared_files`,
          `未在顶层声明共享文件：${normalizedPath}`, key);
      } else if (!shared.writers.includes(key) && !shared.readers.includes(key)) {
        push('SHARED_FILE_REFERENCE_MISMATCH', `$.workstreams[${indexOfKey(workstreams, key)}].shared_files`,
          `当前 Workstream 未声明为共享文件参与者：${normalizedPath}`, key);
      }
    }
  }

  const missionBudget = mission.budget;
  let missionBudgetContract = null;
  try {
    missionBudgetContract = normalizeBudgetContract(missionBudget, {
      label: 'mission.budget', allowImplicitV2: true
    });
  } catch (error) {
    push('MISSION_BUDGET_REQUIRED', '$.budget', error.message || 'Mission 预算契约无效');
  }
  const totals = Object.fromEntries(BUDGET_RESOURCES.map(resource => [resource, 0]));
  const totalHard = Object.fromEntries(BUDGET_RESOURCES.map(resource => [resource, false]));
  const streamContracts = workstreams.map(workstream => {
    try {
      return normalizeBudgetContract(workstream?.budget, {
        label: 'workstream.budget', allowImplicitV2: true
      });
    } catch { return null; }
  });
  for (const contract of streamContracts) {
    if (!contract) continue;
    if (contract.currency && missionBudgetContract?.currency
        && contract.currency !== missionBudgetContract.currency) {
      push('PLAN_BUDGET_CURRENCY_CONFLICT', '$.workstreams',
        'Workstream 与 Mission 使用了不同币种且没有受权换算规则');
    }
    for (const resource of BUDGET_RESOURCES) {
      const entry = contract.resources[resource];
      if (!entry) continue;
      if (entry.enforcement !== 'hard') {
        const missionEntry = missionBudgetContract?.resources?.[resource];
        if (missionEntry?.enforcement === 'hard') {
          push('PLAN_MISSION_BUDGET_MODE_CONFLICT', '$.workstreams',
            `Mission 强制 ${resource}，Workstream 不能选择非强制模式`);
        }
        continue;
      }
      if (totals[resource] > Number.MAX_SAFE_INTEGER - entry.limit) {
        push('PLAN_BUDGET_OVERFLOW', '$.workstreams', '预算合计超过安全整数范围');
        continue;
      }
      totals[resource] += entry.limit;
      totalHard[resource] = true;
    }
  }
  for (const resource of BUDGET_RESOURCES) {
    const ceiling = missionBudgetContract?.resources?.[resource];
    if (!totalHard[resource]) totals[resource] = null;
    if (ceiling?.enforcement === 'hard' && totalHard[resource]
        && totals[resource] > ceiling.limit) {
      push('PLAN_MISSION_BUDGET_EXCEEDED', '$.workstreams',
        `Workstream ${resource} 预算合计超过 Mission 上限`);
    }
  }

  const batches = [];
  const placed = new Set();
  const remaining = [...topo];
  while (remaining.length) {
    const ready = remaining.filter(key => (dependencyMap.get(key) || []).every(dep => placed.has(dep)));
    const layer = workstreamOrder.filter(key => ready.includes(key));
    let batch = [];
    for (const key of layer) {
      const parallelizable = normalizedWorkstreams.get(key)?.parallelizable !== false;
      if (!parallelizable && batch.length) {
        batches.push(batch);
        batch = [];
      }
      if (parallelizable) {
        if (batch.length >= plan.max_parallel) {
          batches.push(batch);
          batch = [];
        }
        batch.push(key);
      } else {
        batches.push([key]);
      }
    }
    if (batch.length) batches.push(batch);
    for (const key of ready) {
      placed.add(key);
      remaining.splice(remaining.indexOf(key), 1);
    }
  }

  const evidence = {
    validatorVersion: PLAN_VALIDATOR_VERSION,
    project: { id: project.id, prefix: project.prefix, archivedAt: project.archivedAt ?? project.archived_at ?? null },
    mission: {
      id: mission.id,
      goal: mission.goal,
      charterVersion: mission.charterVersion,
      leadAgentId: mission.leadAgentId,
      concurrencyLimit: mission.concurrencyLimit,
      budget: missionBudget
    },
    charter: charter ? { version: charter.version, hash: charter.charterHash ?? charter.charter_hash } : null,
    planner: plannerEvidence,
    profiles: [...profileEvidence.values()].sort((left, right) => left.id.localeCompare(right.id)),
    workstreams: workstreamEvidence
  };
  return {
    outcome: errors.length ? 'invalid' : 'valid',
    errors,
    warnings,
    reviewTriggers: dedupeTriggers(reviewTriggers),
    topology: { order: topo, batches },
    budgetTotals: totals,
    evidence: { ...evidence, fingerprint: evidenceFingerprint(evidence) }
  };
}

function indexOfKey(workstreams, key) {
  const index = workstreams.findIndex(workstream => workstream?.key === key);
  return index < 0 ? 0 : index;
}

function dedupeTriggers(triggers) {
  const result = [];
  const seen = new Set();
  for (const trigger of triggers) {
    const normalized = {
      code: trigger.code,
      workstreams: [...new Set(trigger.workstreams || [])].sort(),
      ...(trigger.interfaces ? { interfaces: [...new Set(trigger.interfaces)].sort() } : {}),
      ...(trigger.paths ? { paths: [...new Set(trigger.paths)].sort() } : {})
    };
    const key = canonicalJson(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
}

export function planEvidenceFingerprint(evidence) {
  const { fingerprint, ...rest } = evidence || {};
  return evidenceFingerprint(rest);
}
