export const BUDGET_CONTRACT_VERSION = 3;
export const BUDGET_USAGE_ALREADY_RECORDED = Symbol('minimap-budget-usage-recorded');
export const BUDGET_LAUNCH_CONTEXT = Symbol('minimap-budget-launch-context');
export const CORE_BUDGET_RESOURCES = Object.freeze([
  'tokens', 'cost_micros', 'wall_time_seconds', 'turns'
]);
export const BUDGET_RESOURCES = Object.freeze([
  ...CORE_BUDGET_RESOURCES, 'tool_calls'
]);
export const LEDGER_RESOURCES = Object.freeze([
  'tokens', 'cost_micros', 'wall_time_ms', 'turns', 'tool_calls'
]);
export const RESOURCE_UNITS = Object.freeze({
  tokens: 'token',
  cost_micros: 'currency_micros',
  wall_time_seconds: 'second',
  wall_time_ms: 'millisecond',
  turns: 'turn',
  tool_calls: 'call'
});
const MAX_LIMIT = Object.freeze({
  tokens: Number.MAX_SAFE_INTEGER,
  cost_micros: Number.MAX_SAFE_INTEGER,
  wall_time_seconds: 604800,
  turns: 10000,
  tool_calls: 100000
});
const ENFORCEMENTS = new Set(['hard', 'observe', 'unsupported']);

function isJsonObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isJsonObject(value)) {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError('not JSON');
  return encoded;
}

function contractError(message, code = 'INVALID_BUDGET_CONTRACT') {
  return Object.assign(new Error(message), { status: 400, code });
}

function integer(value, label, max) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw contractError(`${label} 必须是非负安全整数`);
  }
  return value;
}

function strictKeys(value, allowed, label) {
  if (!isJsonObject(value)) throw contractError(`${label} 必须是对象`);
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw contractError(`${label} 包含未知字段：${unknown.join(', ')}`);
}

function v2Contract(value, { label, implicit = false } = {}) {
  const allowed = ['schema_version', 'tokens', 'cost_micros', 'wall_time_seconds', 'turns'];
  const input = { ...value };
  if (implicit && input.schema_version === undefined) input.schema_version = 2;
  strictKeys(input, allowed, label);
  if (input.schema_version !== 2) throw contractError(`${label}.schema_version 必须为 2`);
  const resources = {};
  for (const resource of CORE_BUDGET_RESOURCES) {
    resources[resource] = {
      enforcement: 'hard',
      limit: integer(input[resource], `${label}.${resource}`, MAX_LIMIT[resource])
    };
  }
  return {
    schema_version: 2,
    mode: 'enforced',
    currency: null,
    resources,
    source: JSON.parse(canonicalJson(input))
  };
}

export function normalizeBudgetContract(value, {
  label = 'budget', allowImplicitV2 = false, allowV3 = true
} = {}) {
  if (!isJsonObject(value)) throw contractError(`${label} 必须是对象`);
  if (value.schema_version === undefined && allowImplicitV2) {
    return v2Contract(value, { label, implicit: true });
  }
  if (value.schema_version === 2) return v2Contract(value, { label });
  if (!allowV3 || value.schema_version !== BUDGET_CONTRACT_VERSION) {
    throw contractError(`${label}.schema_version 必须为 2${allowV3 ? ' 或 3' : ''}`);
  }
  strictKeys(value, ['schema_version', 'mode', 'currency', 'resources', 'subagents'], label);
  if (!['enforced', 'alternative'].includes(value.mode)) {
    throw contractError(`${label}.mode 只能为 enforced 或 alternative`);
  }
  if (value.currency !== undefined && value.currency !== null
      && (typeof value.currency !== 'string' || !value.currency.trim() || value.currency.length > 32)) {
    throw contractError(`${label}.currency 无效`);
  }
  strictKeys(value.resources, BUDGET_RESOURCES, `${label}.resources`);
  const resources = {};
  for (const resource of BUDGET_RESOURCES) {
    if (!Object.hasOwn(value.resources, resource)) {
      throw contractError(`${label}.resources.${resource} 必须显式声明`);
    }
    const entry = value.resources[resource];
    strictKeys(entry, ['enforcement', 'limit'], `${label}.resources.${resource}`);
    if (!ENFORCEMENTS.has(entry.enforcement)) {
      throw contractError(`${label}.resources.${resource}.enforcement 无效`);
    }
    if (entry.enforcement === 'hard') {
      resources[resource] = {
        enforcement: 'hard',
        limit: integer(entry.limit, `${label}.resources.${resource}.limit`, MAX_LIMIT[resource])
      };
    } else {
      if (Object.hasOwn(entry, 'limit') && entry.limit !== null) {
        throw contractError(`${label}.resources.${resource} 非强制模式不能声明硬上限`);
      }
      resources[resource] = { enforcement: entry.enforcement, limit: null };
    }
  }
  const hardCount = Object.values(resources).filter(item => item.enforcement === 'hard').length;
  if (hardCount === 0) throw contractError(`${label} 至少要有一项可强制执行上限`);
  if (value.mode === 'enforced' && CORE_BUDGET_RESOURCES.some(
    resource => resources[resource].enforcement !== 'hard')) {
    throw contractError(`${label}.mode=enforced 时四项核心资源必须全部强制`);
  }
  let subagents = null;
  if (value.subagents !== undefined) {
    strictKeys(value.subagents, ['max_concurrent', 'max_depth', 'max_total'], `${label}.subagents`);
    subagents = {
      max_concurrent: integer(value.subagents.max_concurrent, `${label}.subagents.max_concurrent`, 8),
      max_depth: integer(value.subagents.max_depth, `${label}.subagents.max_depth`, 3),
      max_total: integer(value.subagents.max_total, `${label}.subagents.max_total`, 64)
    };
  }
  return {
    schema_version: 3,
    mode: value.mode,
    currency: value.currency ?? null,
    resources,
    subagents,
    source: JSON.parse(canonicalJson(value))
  };
}

export function intersectBudgetContracts(contracts, { label = 'budget intersection' } = {}) {
  if (!Array.isArray(contracts) || contracts.length === 0) {
    throw contractError(`${label} 缺少预算契约`);
  }
  const currencies = new Set(contracts.map(item => item.currency).filter(value => value !== null));
  if (currencies.size > 1) {
    throw contractError('不同预算层使用了不一致的币种，缺少受权换算规则', 'BUDGET_CURRENCY_CONFLICT');
  }
  const resources = {};
  for (const resource of BUDGET_RESOURCES) {
    const entries = contracts.map(item => item.resources?.[resource]).filter(Boolean);
    if (!entries.length) {
      resources[resource] = { enforcement: 'unbounded', limit: null };
      continue;
    }
    const hard = entries.filter(item => item.enforcement === 'hard');
    if (hard.length) {
      resources[resource] = {
        enforcement: 'hard',
        limit: Math.min(...hard.map(item => item.limit))
      };
    } else if (entries.some(item => item.enforcement === 'observe')) {
      resources[resource] = { enforcement: 'observe', limit: null };
    } else {
      resources[resource] = { enforcement: 'unsupported', limit: null };
    }
  }
  const subagentEntries = contracts.map(item => item.subagents).filter(Boolean);
  const subagents = subagentEntries.length ? {
    max_concurrent: Math.min(...subagentEntries.map(item => item.max_concurrent)),
    max_depth: Math.min(...subagentEntries.map(item => item.max_depth)),
    max_total: Math.min(...subagentEntries.map(item => item.max_total))
  } : null;
  const coreAllHard = CORE_BUDGET_RESOURCES.every(
    resource => resources[resource].enforcement === 'hard');
  return {
    schema_version: 3,
    mode: coreAllHard ? 'enforced' : 'alternative',
    currency: currencies.size === 1 ? [...currencies][0] : null,
    resources,
    subagents
  };
}

export function executionBudgetFromContracts(contracts) {
  if (contracts.every(item => item.schema_version === 2)) {
    return {
      schema_version: 2,
      tokens: Math.min(...contracts.map(item => item.resources.tokens.limit)),
      cost_micros: Math.min(...contracts.map(item => item.resources.cost_micros.limit)),
      wall_time_seconds: Math.min(...contracts.map(item => item.resources.wall_time_seconds.limit)),
      turns: Math.min(...contracts.map(item => item.resources.turns.limit))
    };
  }
  const effective = intersectBudgetContracts(contracts);
  const result = {
    schema_version: 3,
    mode: effective.mode,
    currency: effective.currency,
    resources: effective.resources
  };
  if (effective.subagents) result.subagents = effective.subagents;
  return result;
}

export function requestedLedgerBounds(budget) {
  const contract = isJsonObject(budget) && budget.mode && isJsonObject(budget.resources)
    ? budget : normalizeBudgetContract(budget, { label: 'execution budget' });
  const bounds = {};
  for (const resource of BUDGET_RESOURCES) {
    const entry = contract.resources[resource];
    if (!entry || entry.enforcement !== 'hard') continue;
    const ledgerResource = resource === 'wall_time_seconds' ? 'wall_time_ms' : resource;
    const value = resource === 'wall_time_seconds' ? entry.limit * 1000 : entry.limit;
    if (!Number.isSafeInteger(value)) throw contractError('预算换算超过安全整数范围');
    bounds[ledgerResource] = value;
  }
  return bounds;
}

export function ledgerResource(resource) {
  return resource === 'wall_time_seconds' ? 'wall_time_ms' : resource;
}

export function budgetResource(resource) {
  return resource === 'wall_time_ms' ? 'wall_time_seconds' : resource;
}

export function budgetContractSummary(budget) {
  const contract = normalizeBudgetContract(budget, { label: 'budget summary' });
  return {
    version: contract.schema_version,
    mode: contract.mode,
    currency: contract.currency,
    resources: contract.resources,
    subagents: contract.subagents
  };
}

export function budgetFieldValue(budget, field) {
  if (!isJsonObject(budget)) return null;
  if (budget.schema_version === 3) {
    const resource = field === 'wall_time_ms' ? 'wall_time_seconds' : field;
    const entry = budget.resources?.[resource];
    if (!entry || entry.enforcement !== 'hard') return null;
    return field === 'wall_time_ms' ? entry.limit * 1000 : entry.limit;
  }
  if (field === 'wall_time_ms') return budget.wall_time_seconds * 1000;
  if (field === 'tool_calls') return null;
  return budget[field] ?? null;
}

export function executionTimeoutSeconds(budget, configuredSeconds) {
  const remainingMs = budgetFieldValue(budget, 'wall_time_ms');
  if (remainingMs === null) return configuredSeconds;
  return Math.min(configuredSeconds, remainingMs / 1000);
}

export function executionBudgetFromCall(call) {
  const allowed = call?.allowed || {};
  if (call?.contractVersion === 2) {
    return {
      schema_version: 2,
      tokens: allowed.tokens,
      cost_micros: allowed.cost_micros,
      wall_time_seconds: allowed.wall_time_ms / 1000,
      turns: allowed.turns
    };
  }
  const resources = {};
  for (const resource of BUDGET_RESOURCES) {
    const ledger = resource === 'wall_time_seconds' ? 'wall_time_ms' : resource;
    const mode = call?.modes?.[ledger] || 'observe';
    resources[resource] = {
      enforcement: mode,
      limit: mode === 'hard' ? (resource === 'wall_time_seconds'
        ? allowed[ledger] / 1000 : allowed[ledger]) : null
    };
  }
  return {
    schema_version: 3,
    mode: CORE_BUDGET_RESOURCES.every(resource =>
      resources[resource].enforcement === 'hard') ? 'enforced' : 'alternative',
    currency: null,
    resources
  };
}

export function isBudgetContractError(error) {
  return error?.code === 'INVALID_BUDGET_CONTRACT';
}
