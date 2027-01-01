import { createRuntimeError } from './runtime-errors.js';
import { budgetFieldValue } from './budget-contract.js';

function capabilityUnmet(name, expected, actual, reason = 'unmet') {
  return createRuntimeError('RUNTIME_CAPABILITY_UNMET', `Subagent 能力不满足：${name}`, {
    details: { capability: name, expected, actual, reason }
  });
}

function requireFeature(matrix, snapshot, name, expected = 'supported') {
  const comparison = matrix.compareRequirements(snapshot, { [name]: expected });
  if (comparison.reason === 'matched' && comparison.matches) return;
  const actual = comparison.unmet.find(item => item.name === name)?.actual ?? 'unknown';
  throw capabilityUnmet(name, expected, actual, comparison.reason);
}

function allPositiveIntegers(value) {
  return Number.isSafeInteger(value.tokens) && value.tokens >= 0
    && Number.isSafeInteger(value.cost_micros) && value.cost_micros >= 0
    && Number.isSafeInteger(value.wall_time_seconds) && value.wall_time_seconds >= 0
    && Number.isSafeInteger(value.turns) && value.turns >= 0;
}

export function evaluateSubagentPolicy({ snapshot, matrix, adapterEnforcement, parentBudget, parentPermission }) {
  const policy = snapshot.capabilities.subagent_policy;
  const requirements = snapshot.capabilities.requirements;
  if (!policy || policy.schema_version !== 2 || !requirements) {
    throw createRuntimeError('PROFILE_CONFIG_REQUIRED', '缺少版本化 Subagent 策略');
  }
  const requiredByProfile = policy.required || requirements.native_subagents === 'supported';
  const inspected = matrix.inspectSnapshot(snapshot);
  if (inspected.reason !== 'matched' || !inspected.row) {
    throw capabilityUnmet('native_subagents', 'supported', 'unknown', inspected.reason);
  }
  const facts = Object.fromEntries([
    'native_subagents', 'subagent_model_override', 'subagent_event_stream',
    'context_isolation', 'shared_filesystem', 'supports_interrupt'
  ].map(name => [name, inspected.row.features[name].status]));

  if (!policy.enabled) {
    if (requiredByProfile) {
      throw capabilityUnmet('native_subagents', 'supported', 'disabled', 'subagent_policy_disabled');
    }
    return {
      mode: 'single_agent',
      required: false,
      policy,
      facts,
      observability: 'none',
      isolation: { context: facts.context_isolation, filesystem: facts.shared_filesystem }
    };
  }

  if (adapterEnforcement?.subagentBounds !== true || adapterEnforcement?.cancellation !== true) {
    throw capabilityUnmet('subagent_bound_enforcement', 'enforced', 'unavailable', 'adapter_cannot_enforce');
  }
  requireFeature(matrix, snapshot, 'native_subagents', 'supported');
  // Independent context is mandatory before Minimap opens native delegation.
  // Unknown or shared context is not treated as isolation.
  requireFeature(matrix, snapshot, 'context_isolation', 'supported');
  if (policy.model_override !== null) {
    requireFeature(matrix, snapshot, 'subagent_model_override', 'supported');
  }
  if (policy.event_visibility === 'detailed') {
    requireFeature(matrix, snapshot, 'subagent_event_stream', 'supported');
  }
  requireFeature(matrix, snapshot, 'supports_interrupt', 'supported');

  // shared_filesystem=supported means parent and children share one workspace.
  // Unknown isolation also blocks writes. Such runs stay read-only.
  if (policy.allow_writes) {
    if (facts.shared_filesystem !== 'unsupported') {
      throw capabilityUnmet('shared_filesystem', 'unsupported', facts.shared_filesystem,
        'filesystem_isolation_unverified');
    }
    if (policy.allow_parallel_writes && policy.max_concurrent < 2) {
      throw createRuntimeError('INVALID_PROFILE', '并行写配置与并发上限不一致');
    }
  }
  if (!allPositiveIntegers(policy.budget) || !parentBudget || typeof parentBudget !== 'object') {
    throw createRuntimeError('BUDGET_EXHAUSTED', 'Subagent 或父级预算未声明');
  }
  for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
    let parentMaximum;
    try { parentMaximum = budgetFieldValue(parentBudget, field); }
    catch { parentMaximum = null; }
    if (parentMaximum === null) continue;
    if (policy.budget[field] > parentMaximum) {
      throw createRuntimeError('BUDGET_EXHAUSTED', 'Subagent 预算不能超过父级 Run 总预算', {
        details: { budget: field, childMaximum: policy.budget[field], parentMaximum }
      });
    }
  }
  const parentTools = new Set(parentPermission.tools);
  const escalated = policy.tools.filter(tool => !parentTools.has(tool));
  if (escalated.length) {
    throw createRuntimeError('PERMISSION_DENIED', 'Subagent 工具范围只能是父级工具的子集', {
      details: { tools: escalated }
    });
  }
  if (policy.allow_writes && !parentPermission.write.length) {
    throw createRuntimeError('PERMISSION_DENIED', '父级没有可写入路径，子级不能扩权');
  }
  return {
    mode: 'native',
    required: requiredByProfile,
    policy,
    facts,
    observability: policy.event_visibility === 'detailed' ? 'detailed' : 'aggregate',
    isolation: { context: facts.context_isolation, filesystem: facts.shared_filesystem }
  };
}

function normalizeRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw createRuntimeError('BUDGET_EXHAUSTED', '子 Agent 预算请求无效');
  }
  const result = {};
  for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
    const item = value[field];
    if (!Number.isSafeInteger(item) || item < 0) {
      throw createRuntimeError('BUDGET_EXHAUSTED', `子 Agent 预算 ${field} 无效`);
    }
    result[field] = item;
  }
  return result;
}

function sumInto(target, source, sign = 1) {
  for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
    target[field] += sign * source[field];
  }
}

// Local reservation controller for native subagents exposed through a trusted
// adapter. It enforces depth, concurrency, total count, parent-remaining budget,
// idempotent commit/release and cancellation. Persistence across a scheduler
// restart belongs to the later scheduler stage.
export function createSubagentBudgetController({
  evaluation, parentBudget, parentSignal, onEvent = () => {}, budgetLedger = null,
  projectId = null, missionId = null, parentCallId = null, contract = null,
  capability = null, parentUsed = {}, allocateReportSequence = null
}) {
  if (evaluation.mode !== 'native') throw createRuntimeError('PERMISSION_DENIED', 'Subagent 未启用');
  const policy = evaluation.policy;
  const fields = ['tokens', 'cost_micros', 'wall_time_seconds', 'turns'];
  const reservations = new Map();
  const totalChildren = { value: 0 };
  const reserved = { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 };
  const confirmed = { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 };
  const parentDirect = Object.fromEntries(fields.map(field => [
    field, Number.isSafeInteger(parentUsed[field]) && parentUsed[field] >= 0
      ? parentUsed[field] : 0
  ]));
  let parentReportSequence = 0;
  if (budgetLedger && (!projectId || !missionId || !parentCallId || !contract)) {
    throw new Error('接入账本的 Subagent 控制器需要 parentCallId、projectId、missionId 与 contract');
  }

  function normalizeActual(value) {
    if (value === undefined || value === null) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw createRuntimeError('BUDGET_EXHAUSTED', '子 Agent 实际用量报告无效');
    }
    const result = {};
    for (const [field, raw] of Object.entries(value)) {
      if (!fields.includes(field)) {
        throw createRuntimeError('BUDGET_EXHAUSTED', `子 Agent 实际用量包含未知字段：${field}`);
      }
      if (raw === null) { result[field] = null; continue; }
      if (!Number.isSafeInteger(raw) || raw < 0) {
        throw createRuntimeError('BUDGET_EXHAUSTED', `子 Agent 实际用量 ${field} 无效`);
      }
      result[field] = raw;
    }
    return result;
  }

  function ledgerRequest(budget) {
    return {
      tokens:budget.tokens,
      cost_micros:budget.cost_micros,
      wall_time_ms:budget.wall_time_seconds * 1000,
      turns:budget.turns,
      tool_calls:0
    };
  }

  function remaining() {
    const result = {};
    for (const field of fields) {
      const ceiling = Math.min(parentBudget[field], policy.budget[field]);
      result[field] = Math.max(0, ceiling - parentDirect[field]
        - confirmed[field] - reserved[field]);
    }
    return result;
  }

  function useParentBudget(actual) {
    const used = normalizeActual(actual);
    if (!Object.keys(used).length) {
      throw createRuntimeError('BUDGET_EXHAUSTED', '父级自身用量至少需要一个有效字段');
    }
    if (budgetLedger && parentCallId) {
      const sequence = typeof allocateReportSequence === 'function'
        ? allocateReportSequence() : ++parentReportSequence;
      const values = {};
      for (const [field, value] of Object.entries(used)) {
        if (value === null) continue;
        if (field === 'wall_time_seconds') values.wall_time_ms = value * 1000;
        else values[field] = value;
      }
      budgetLedger.recordBudgetUsage({
        projectId, callId:parentCallId, reportId:`subagent-parent:${sequence}`,
        sequence, kind:'incremental', coverage:'exclusive', final:false,
        trustedSource:'subagent_parent_usage', values, evidence:{ childId:null }
      });
    }
    for (const [field, value] of Object.entries(used)) {
      if (value === null) continue;
      const next = parentDirect[field] + value;
      if (!Number.isSafeInteger(next)) {
        throw createRuntimeError('BUDGET_EXHAUSTED', '父级自身用量超过安全整数范围');
      }
      parentDirect[field] = next;
    }
    return { ...parentDirect };
  }

  function reserve({ childId, parentId = null, depth = 1, budget }) {
    if (parentSignal?.aborted) {
      throw createRuntimeError('RUN_CANCELLED', '父级 Run 已取消，不能创建新的子 Agent');
    }
    if (typeof childId !== 'string' || !childId || childId.length > 128) {
      throw createRuntimeError('INVALID_PROFILE', '子 Agent ID 无效');
    }
    const requested = normalizeRequest(budget);
    const prior = reservations.get(childId);
    if (prior) {
      const normalizedParentId = depth === 1 ? null : parentId;
      if (prior.parentId === normalizedParentId && prior.depth === depth
          && prior.requested.tokens === requested.tokens
          && prior.requested.cost_micros === requested.cost_micros
          && prior.requested.wall_time_seconds === requested.wall_time_seconds
          && prior.requested.turns === requested.turns) return { ...prior, duplicate: true };
      throw createRuntimeError('BUDGET_EXHAUSTED', '同一子 Agent ID 不能重复预留不同预算');
    }
    if (!Number.isSafeInteger(depth) || depth < 1 || depth > policy.max_depth) {
      throw createRuntimeError('PERMISSION_DENIED', 'Subagent 深度超过上限', {
        details: { depth, maxDepth: policy.max_depth }
      });
    }
    if (depth > 1) {
      const parent = reservations.get(parentId);
      if (!parent || parent.status !== 'active' || depth !== parent.depth + 1) {
        throw createRuntimeError('PERMISSION_DENIED', '子 Agent 父级归属或深度不合法');
      }
    } else if (parentId !== null && parentId !== 'root') {
      throw createRuntimeError('PERMISSION_DENIED', '一级子 Agent 的父级必须为 root');
    }
    const active = [...reservations.values()].filter(item =>
      item.status === 'active' || item.status === 'cancelling').length;
    if (active >= policy.max_concurrent) {
      throw createRuntimeError('BUDGET_EXHAUSTED', 'Subagent 并发额度已满', {
        details: { active, maxConcurrent: policy.max_concurrent }
      });
    }
    if (totalChildren.value >= policy.max_total) {
      throw createRuntimeError('BUDGET_EXHAUSTED', 'Subagent 总数达到上限', {
        details: { total: totalChildren.value, maxTotal: policy.max_total }
      });
    }
    const available = remaining();
    for (const field of Object.keys(requested)) {
      if (requested[field] > available[field]) {
        throw createRuntimeError('BUDGET_EXHAUSTED', '子 Agent 预算超过父级剩余额度', {
          details: { budget: field, requested: requested[field], remaining: available[field] }
        });
      }
    }
    let ledgerCall = null;
    if (budgetLedger) {
      try {
        ledgerCall = budgetLedger.reserveBudgetCall({
          projectId, missionId, parentCallId,
          invocationId:`subagent:${parentCallId}:${childId}`,
          kind:'subagent', requested:ledgerRequest(requested),
          shrinkable:Object.fromEntries(fields.map(field => [field, false])),
          contract, capability
        });
        ledgerCall = budgetLedger.admitBudgetCall({
          projectId, callId:ledgerCall.id, invocationId:ledgerCall.invocationId
        });
      } catch (error) {
        throw createRuntimeError(error.code || 'BUDGET_EXHAUSTED', error.message || '子级预算预留失败',
          { details:error.details || {} });
      }
    }
    const controller = new AbortController();
    const item = {
      childId,
      parentId: depth === 1 ? null : parentId,
      depth,
      status: 'active',
      requested,
      consumed: { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 },
      held: { ...requested },
      accountingComplete: false,
      ledgerCallId: ledgerCall?.id || null,
      signal: controller.signal,
      abort: reason => controller.abort(reason),
      duplicate: false
    };
    reservations.set(childId, item);
    totalChildren.value += 1;
    sumInto(reserved, requested, 1);
    if (evaluation.observability === 'detailed') {
      onEvent('run.subagent.started', { childId, parentId: item.parentId, depth });
    } else {
      onEvent('run.subagent.aggregate', { active: active + 1, total: totalChildren.value });
    }
    return item;
  }

  function finish(childId, { actual, cancelled = false, failed = false, released = false } = {}) {
    const item = reservations.get(childId);
    if (!item) throw createRuntimeError('INVALID_PROFILE', '未知子 Agent 预留');
    const used = normalizeActual(actual);
    const terminal = ['completed','released','cancelled','failed'].includes(item.status);
    if (terminal) {
      if (item.status === 'released' || Object.keys(used).length === 0
          || item.accountingComplete) {
        return { ...item.consumed, duplicate:true, status:item.status };
      }
      for (const [field, value] of Object.entries(used)) {
        if (item.consumed[field] > 0 && item.consumed[field] !== value) {
          throw createRuntimeError('BUDGET_EXHAUSTED', '终态后的迟到账单与原已确认值冲突');
        }
      }
      if (item.ledgerCallId && budgetLedger) {
        const values = {};
        for (const [field, value] of Object.entries(used)) {
          if (field === 'wall_time_seconds') values.wall_time_ms = value * 1000;
          else values[field] = value;
        }
        budgetLedger.recordBudgetUsage({
          projectId, callId:item.ledgerCallId, reportId:`subagent:${childId}:final`,
          sequence:2, kind:'revision', revisionOf:`subagent:${childId}:final`, final:true,
          coverage:'inclusive_children', trustedSource:'subagent_settlement', values,
          evidence:{ childId, lateUsage:true }
        });
      }
      for (const [field, value] of Object.entries(used)) {
        const held = item.held[field] || 0;
        const nextHeld = Math.max(0, held - value);
        item.held[field] = nextHeld;
        reserved[field] += nextHeld - held;
        confirmed[field] += value;
        item.consumed[field] = value;
      }
      item.accountingComplete = fields.every(field => Object.hasOwn(used, field));
      return { ...item.consumed, duplicate:true, lateUsage:true, status:item.status };
    }
    if (item.ledgerCallId && budgetLedger) {
      if (released) {
        budgetLedger.releaseBudgetCall({
          projectId, callId:item.ledgerCallId,
          proof:{ provablyNotSent:true, source:'subagent_controller', childId }
        });
      } else {
        const values = {
          tokens:Object.hasOwn(used,'tokens') ? used.tokens : null,
          cost_micros:Object.hasOwn(used,'cost_micros') ? used.cost_micros : null,
          wall_time_ms:Object.hasOwn(used,'wall_time_seconds')
            ? used.wall_time_seconds * 1000 : null,
          turns:Object.hasOwn(used,'turns') ? used.turns : null,
          tool_calls:null
        };
        budgetLedger.settleBudgetCall({
          projectId, callId:item.ledgerCallId, reportId:`subagent:${childId}:final`,
          sequence:1, kind:'cumulative', final:true, coverage:'inclusive_children',
          trustedSource:'subagent_settlement', values, evidence:{ childId, released:false }
        });
      }
    }
    sumInto(reserved, item.requested, -1);
    for (const field of fields) {
      const held = item.held[field];
      if (released) item.held[field] = 0;
      else if (Object.hasOwn(used,field) && Number.isSafeInteger(used[field])) {
        item.held[field] = 0;
        item.consumed[field] = used[field];
        confirmed[field] += used[field];
      } else {
        item.held[field] = held;
        reserved[field] += held;
      }
    }
    item.accountingComplete = released
      || fields.every(field => Object.hasOwn(used,field) && Number.isSafeInteger(used[field]));
    item.status = released ? 'released' : cancelled ? 'cancelled'
      : failed ? 'failed' : 'completed';
    if (evaluation.observability === 'detailed') {
      onEvent(cancelled ? 'run.subagent.cancelled' : failed ? 'run.subagent.failed'
        : 'run.subagent.completed', { childId, status: item.status });
    } else {
      onEvent('run.subagent.aggregate', { total: totalChildren.value, active: remainingActive() });
    }
    return { ...item.consumed, status: item.status, duplicate: false,
      accountingComplete:item.accountingComplete };
  }

  function remainingActive() {
    return [...reservations.values()].filter(item =>
      item.status === 'active' || item.status === 'cancelling').length;
  }

  function cancelAll(reason = 'parent_cancelled') {
    let count = 0;
    for (const item of reservations.values()) {
      if (item.status === 'active') {
        item.status = 'cancelling';
        item.abort(reason);
        count += 1;
      }
    }
    return count;
  }

  const parentAbort = () => cancelAll('parent_cancelled');
  if (parentSignal) {
    if (parentSignal.aborted) parentAbort();
    else parentSignal.addEventListener('abort', parentAbort, { once: true });
  }

  function snapshot() {
    return {
      mode: evaluation.observability,
      active: remainingActive(),
      total: totalChildren.value,
      maxConcurrent: policy.max_concurrent,
      maxDepth: policy.max_depth,
      remaining: remaining(),
      children: evaluation.observability === 'detailed'
        ? [...reservations.values()].map(item => ({
          childId: item.childId,
          parentId: item.parentId,
          depth: item.depth,
          status: item.status,
          accountingComplete:item.accountingComplete,
          ledgerCallId:item.ledgerCallId,
          held:{ ...item.held }
        }))
        : null,
      held:{ ...reserved },
      parentUsed:{ ...parentDirect }
    };
  }

  function dispose() {
    parentSignal?.removeEventListener?.('abort', parentAbort);
  }

  return { reserve, finish, useParentBudget, cancelAll, remaining, snapshot, dispose };
}
