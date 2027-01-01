import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, isJsonObject } from './mission-domain.js';
import {
  BUDGET_RESOURCES, LEDGER_RESOURCES, RESOURCE_UNITS, budgetFieldValue,
  budgetResource, ledgerResource, normalizeBudgetContract, requestedLedgerBounds
} from './budget-contract.js';

const MAX = Number.MAX_SAFE_INTEGER;
const HARD_STATES = new Set(['reserved', 'admitted', 'uncertain']);
const ROLES = new Set(['owner', 'manager', 'admin']);

function error(status, code, message, details = {}) {
  return Object.assign(new Error(message), { status, code, details });
}
function invalid(message, code = 'INVALID_BUDGET_INPUT') {
  throw error(400, code, message);
}
function conflict(code, message, details = {}) {
  throw error(409, code, message, details);
}
function text(value, field, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed()) {
    return invalid(`${field} 必须是非空文本`);
  }
  return value;
}
function optionalText(value, field, max = 256) {
  return value === null || value === undefined ? null : text(value, field, max);
}
function integer(value, field, min = 0, max = MAX) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return invalid(`${field} 必须是 ${min}..${max} 的安全整数`);
  }
  return value;
}
function digest(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
function json(value) { return canonicalJson(value); }
function parse(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}
function zeroResources() {
  return Object.fromEntries(LEDGER_RESOURCES.map(resource => [resource, 0]));
}
function unitFor(resource) { return RESOURCE_UNITS[resource] || resource; }

export function createMissionBudgetRepository({
  database: db, currentTime, runTransaction, generatedId
}) {
  function makeId(prefix, seed = undefined) {
    const value = typeof generatedId === 'function' ? generatedId(prefix, seed) : `${prefix}_${randomUUID()}`;
    return text(value, 'id', 256);
  }
  function directTransaction(work) {
    if (typeof runTransaction !== 'function') throw new Error('budget ledger needs runTransaction');
    return runTransaction(work);
  }
  function currentIso() {
    const value = currentTime();
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw error(500, 'CLOCK_FAILURE', '预算账本时钟无效');
    return new Date(time).toISOString();
  }
  function laterIso(left, right) {
    if (!right) return left;
    return Date.parse(right) > Date.parse(left) ? right : left;
  }
  function callDeadline(call, nowIso, pausedAt = null) {
    let wallAt = call.wall_deadline_at;
    if (!wallAt && !call.timeout_deadline_at && call.deadline_at) wallAt = call.deadline_at;
    if (wallAt && pausedAt) {
      wallAt = new Date(Date.parse(wallAt)
        + Math.max(0, Date.parse(nowIso) - Date.parse(pausedAt))).toISOString();
    }
    let timeoutAt = call.timeout_deadline_at;
    if (!wallAt) return { deadlineAt:timeoutAt, kind:timeoutAt ? 'execution_timeout' : null,
      expired:Boolean(timeoutAt && Date.parse(timeoutAt) <= Date.parse(nowIso)) };
    if (!timeoutAt || wallAt <= timeoutAt) return {
      deadlineAt:wallAt, kind:'wall_time',
      expired:Date.parse(wallAt) <= Date.parse(nowIso)
    };
    return { deadlineAt:timeoutAt, kind:'execution_timeout',
      expired:Date.parse(timeoutAt) <= Date.parse(nowIso) };
  }
  function loadLimit(projectId, missionId, scopeKind, scopeId, resource) {
    return db.prepare(`SELECT * FROM budget_limits
      WHERE project_id=? AND mission_id IS ? AND scope_kind=? AND scope_id=? AND resource=?
      ORDER BY version DESC LIMIT 1`).get(
      projectId, missionId, scopeKind, scopeId, resource) || null;
  }
  function requireGovernance(projectId, actor) {
    const project = db.prepare(`SELECT id,owner FROM projects WHERE id=?`).get(projectId);
    if (!project) throw error(404, 'PROJECT_NOT_FOUND', 'Project 不存在');
    if (project.owner === actor) return project;
    const membership = db.prepare(`SELECT role FROM memberships
      WHERE project_id=? AND subject_id=? AND status='active'`).get(projectId, actor);
    if (!membership || !ROLES.has(membership.role)) {
      throw error(403, 'PERMISSION_DENIED', '当前项目治理身份无权调整预算或批准继续授权');
    }
    return project;
  }
  function scopeMission(projectId, missionId) {
    if (!missionId) return null;
    const mission = db.prepare(`SELECT * FROM missions WHERE project_id=? AND id=?`)
      .get(projectId, missionId);
    if (!mission) throw error(404, 'MISSION_NOT_FOUND', 'Mission 不存在');
    return mission;
  }
  function runContext(input) {
    const projectId = text(input.projectId, 'projectId');
    const missionId = text(input.missionId, 'missionId');
    const runId = text(input.runId, 'runId');
    const run = db.prepare(`SELECT * FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`)
      .get(projectId, missionId, runId);
    if (!run) throw error(404, 'RUN_NOT_FOUND', 'Run 不存在');
    return { projectId, missionId, runId, run };
  }
  function boundPolicy(run) {
    const row = db.prepare(`SELECT payload_json FROM run_events
      WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
        AND type='run.execution_policy_bound'
      ORDER BY sequence DESC,id DESC LIMIT 1`).get(run.project_id, run.mission_id, run.id);
    const parsed = row ? parse(row.payload_json, {}) : {};
    if (isJsonObject(parsed.policy?.budget)) return parsed.policy.budget;
    const snapshot = parse(run.profile_snapshot_json, {});
    return isJsonObject(snapshot.budget) ? snapshot.budget : null;
  }
  function workstreamKey(run) {
    return run.logical_run_key || `workstream:${run.task_id}`;
  }
  function insertLimitVersion({
    projectId, missionId = null, scopeKind, scopeId, resource, enforcement, value,
    initial = false, priorVersion = null, version = 1, reason, authorizedBy,
    decisionId = null, source, currency = null, contractVersion = 2
  }) {
    const at = currentIso();
    const existing = db.prepare(`SELECT initial_value FROM budget_limits
      WHERE project_id=? AND scope_kind=? AND scope_id=? AND resource=? AND version=1`)
      .get(projectId, scopeKind, scopeId, resource);
    const initialValue = initial ? value : (existing?.initial_value ?? null);
    return db.prepare(`INSERT INTO budget_limits
      (id,project_id,mission_id,scope_kind,scope_id,resource,enforcement,limit_value,initial_value,
       version,prior_version,reason,authorized_by,decision_id,source,currency,unit,
       contract_version,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(
      makeId('limit', `${projectId}:${scopeKind}:${scopeId}:${resource}:${version}`),
      projectId, missionId, scopeKind, scopeId, resource, enforcement,
      enforcement === 'hard' ? value : null, initialValue, version, priorVersion,
      text(reason, 'reason', 2048), text(authorizedBy, 'authorizedBy'), decisionId,
      text(source, 'source', 128), optionalText(currency, 'currency', 64),
      unitFor(resource), contractVersion, at);
  }
  function ensureContractBaseline({ projectId, missionId, scopeKind, scopeId, contract,
    authorizedBy, source }) {
    for (const resource of BUDGET_RESOURCES) {
      const entry = contract.resources[resource];
      if (!entry) continue;
      const storedResource = ledgerResource(resource);
      if (loadLimit(projectId, missionId, scopeKind, scopeId, storedResource)) continue;
      const value = resource === 'wall_time_seconds'
        ? entry.limit * 1000 : entry.limit;
      insertLimitVersion({
        projectId, missionId, scopeKind, scopeId, resource: storedResource,
        enforcement: entry.enforcement, value, initial: true,
        reason: source === 'mission_baseline'
          ? 'Mission 创建时的初始预算授权'
          : '批准 Plan/Profile 派生的逻辑 Run 初始预算',
        authorizedBy, source, currency: contract.currency,
        contractVersion: contract.schema_version
      });
    }
  }
  function ensureBaselines(input) {
    const projectId = text(input.projectId, 'projectId');
    const missionId = optionalText(input.missionId, 'missionId');
    const runId = optionalText(input.runId, 'runId');
    const mission = missionId ? scopeMission(projectId, missionId) : null;
    if (mission) {
      const raw = parse(mission.budget_json, {});
      let contract;
      try {
        contract = normalizeBudgetContract(raw, {
          label: 'mission.budget', allowImplicitV2: true
        });
      } catch { contract = null; }
      if (contract) ensureContractBaseline({
        projectId, missionId, scopeKind: 'mission', scopeId: missionId,
        contract, authorizedBy: mission.created_by, source: 'mission_baseline'
      });
    }
    if (runId) {
      const { run } = runContext({ projectId, missionId, runId });
      const raw = boundPolicy(run);
      let contract;
      try {
        contract = raw ? normalizeBudgetContract(raw, { label: 'run.budget' }) : null;
      } catch { contract = null; }
      const plan = run.plan_id ? db.prepare(`SELECT approved_by FROM mission_plans
        WHERE project_id=? AND mission_id=? AND id=?`).get(projectId, missionId, run.plan_id) : null;
      if (contract) ensureContractBaseline({
        projectId, missionId, scopeKind: 'workstream', scopeId: workstreamKey(run),
        contract, authorizedBy: plan?.approved_by || 'system:mission-plan',
        source: 'workstream_baseline'
      });
    }
  }
  function aggregate(projectId, missionId, scopeKind, scopeId, resource) {
    const row = db.prepare(`SELECT
        COALESCE(SUM(confirmed_amount),0) AS confirmed,
        COALESCE(SUM(CASE WHEN status IN ('reserved','settled') THEN reserved_amount ELSE 0 END),0) AS held,
        COALESCE(MAX(unknown),0) AS unknown,
        COUNT(*) AS allocations
      FROM budget_allocations
      WHERE project_id=? AND mission_id IS ? AND scope_kind=? AND scope_id=? AND resource=?`).get(
      projectId, missionId, scopeKind, scopeId, resource);
    if (!Number.isSafeInteger(Number(row.confirmed || 0))
        || !Number.isSafeInteger(Number(row.held || 0))) {
      conflict('BUDGET_AMOUNT_OVERFLOW', '预算汇总超过安全整数范围');
    }
    return {
      confirmed: Number(row.confirmed || 0),
      held: Number(row.held || 0),
      unknown: Number(row.unknown || 0) === 1,
      allocations: Number(row.allocations || 0)
    };
  }
  function resourceView(projectId, missionId, scopeKind, scopeId, resource, limitRow = null) {
    const sum = aggregate(projectId, missionId, scopeKind, scopeId, resource);
    const hard = limitRow?.enforcement === 'hard';
    const limit = hard ? Number(limitRow.limit_value) : null;
    return {
      resource,
      unit: unitFor(resource),
      currency: limitRow?.currency ?? null,
      enforcement: limitRow?.enforcement ?? 'unset',
      initial: limitRow?.initial_value === null || limitRow?.initial_value === undefined
        ? null : Number(limitRow.initial_value),
      limit,
      version: limitRow ? Number(limitRow.version) : 0,
      source: limitRow?.source ?? 'unset',
      authorizedBy: limitRow?.authorized_by ?? null,
      updatedAt: limitRow?.created_at ?? null,
      confirmed: sum.confirmed,
      held: sum.held,
      available: hard ? Math.max(0, limit - sum.confirmed - sum.held) : null,
      overage: hard ? Math.max(0, sum.confirmed - limit) : null,
      fundingGap: hard ? Math.max(0, sum.confirmed + sum.held - limit) : null,
      unknown: sum.unknown || (sum.allocations === 0 && !limitRow ? true : false)
    };
  }
  function scopeStatus(projectId, missionId, scopeKind, scopeId) {
    const resources = {};
    for (const resource of LEDGER_RESOURCES) {
      resources[resource] = resourceView(
        projectId, missionId, scopeKind, scopeId, resource,
        loadLimit(projectId, missionId, scopeKind, scopeId, resource)
      );
    }
    return { scopeKind, scopeId, missionId, resources };
  }
  function recordEvent({
    projectId, missionId = null, scopeKind = null, scopeId = null, resource = null,
    callId = null, runId = null, kind, threshold = null, limitVersion = null,
    reason, payload = {}, dedupeKey
  }) {
    const at = currentIso();
    const key = text(dedupeKey, 'dedupeKey', 2000);
    const prior = db.prepare(`SELECT * FROM budget_events WHERE dedupe_key=?`).get(key);
    if (prior) return { ...prior, replayed: true };
    const id = makeId('budget_event', key);
    return db.prepare(`INSERT INTO budget_events
      (id,project_id,mission_id,scope_kind,scope_id,resource,call_id,run_id,kind,threshold,
       limit_version,reason,payload_json,dedupe_key,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(
      id, projectId, missionId, scopeKind, scopeId, resource, callId, runId, kind,
      threshold, limitVersion, text(reason, 'reason', 2048), json(payload), key, at);
  }
  function activeBlock(projectId, missionId, logicalKey, planId) {
    return db.prepare(`SELECT * FROM budget_blocks
      WHERE project_id=? AND mission_id=? AND logical_run_key=? AND plan_id IS ?
        AND state='active'
      ORDER BY created_at DESC,id DESC LIMIT 1`).get(
      projectId, missionId, logicalKey, planId ?? null) || null;
  }
  function upsertBlock({ run, kind, reasons, callId = null }) {
    const logicalKey = workstreamKey(run);
    const existing = activeBlock(run.project_id, run.mission_id, logicalKey, run.plan_id);
    const at = currentIso();
    if (existing) {
      const merged = [...(parse(existing.reasons_json, []) || []), ...reasons];
      const unique = [...new Map(merged.map(item => [json(item), item])).values()];
      db.prepare(`UPDATE budget_blocks SET reasons_json=?, generation=?, run_id=?,
        call_id=COALESCE(?,call_id), updated_at=? WHERE id=?`).run(
        json(unique), run.lease_generation, run.id, callId, at, existing.id);
      return db.prepare(`SELECT * FROM budget_blocks WHERE id=?`).get(existing.id);
    }
    const id = makeId('budget_block');
    return db.prepare(`INSERT INTO budget_blocks
      (id,project_id,mission_id,run_id,logical_run_key,plan_id,call_id,generation,kind,
       reasons_json,state,continuation_required,dedupe_key,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?) RETURNING *`).get(
      id, run.project_id, run.mission_id, run.id, logicalKey, run.plan_id ?? null,
      callId, run.lease_generation, kind, json(reasons), kind === 'hard_limit' ? 1 : 0,
      id, at, at);
  }
  function createStopIntent({ call, reason }) {
    const existing = db.prepare(`SELECT * FROM budget_stop_intents WHERE call_id=?`).get(call.id);
    const at = currentIso();
    if (existing) {
      const reasons = [...(parse(existing.reasons_json, []) || [])];
      if (!reasons.some(item => json(item) === json(reason))) reasons.push(reason);
      db.prepare(`UPDATE budget_stop_intents SET reasons_json=?, updated_at=? WHERE id=?`)
        .run(json(reasons), at, existing.id);
      return db.prepare(`SELECT * FROM budget_stop_intents WHERE id=?`).get(existing.id);
    }
    const id = makeId('budget_stop', call.id);
    return db.prepare(`INSERT INTO budget_stop_intents
      (id,project_id,mission_id,run_id,call_id,generation,reasons_json,state,attempts,
       created_at,updated_at) VALUES (?,?,?,?,?,?,?,'pending',0,?,?) RETURNING *`).get(
      id, call.project_id, call.mission_id, call.run_id, call.id, call.generation,
      json([reason]), at, at);
  }
  function stopActiveCallsForScope({
    projectId, missionId, scopeKind, scopeId, resource, reason, excludeCallId = null
  }) {
    const rows = db.prepare(`SELECT DISTINCT c.* FROM budget_calls c
      JOIN budget_allocations a ON a.call_id=c.id
      WHERE a.project_id=? AND a.mission_id IS ? AND a.scope_kind=? AND a.scope_id=?
        AND a.resource=? AND a.enforcement='hard'
        AND c.status IN ('reserved','admitted','uncertain') AND c.id<>?
      ORDER BY c.created_at,c.id`).all(
      projectId, missionId, scopeKind, scopeId, resource, excludeCallId ?? '');
    return rows.map(call => createStopIntent({
      call,
      reason: {
        code: 'budget_hard_limit', scopeKind, scopeId, resource,
        ...reason
      }
    }));
  }
  function adapterCapabilities(value) {
    const source = value?.budgetCapabilities || value || {};
    const legacy = value?.budgetEnforcement === true;
    return Object.fromEntries(BUDGET_RESOURCES.map(resource => {
      const entry = source[resource] || {};
      return [resource, {
        enforce: typeof entry.enforce === 'boolean'
          ? entry.enforce : (resource === 'tool_calls' ? false : legacy),
        report: typeof entry.report === 'boolean'
          ? entry.report : (resource === 'tool_calls' ? false : legacy),
        observable: typeof entry.observable === 'boolean'
          ? entry.observable : (typeof entry.report === 'boolean'
            ? entry.report : (resource === 'tool_calls' ? false : legacy)),
        shrinkable: entry.shrinkable !== false
      }];
    }));
  }
  function rootScopes(run, kind) {
    const scopes = [
      { scopeKind: 'project', scopeId: run.project_id, countsUpward: 1 },
      { scopeKind: 'mission', scopeId: run.mission_id, countsUpward: 1 }
    ];
    if (kind !== 'verification') scopes.push({
      scopeKind: 'workstream', scopeId: workstreamKey(run), countsUpward: 1
    });
    return scopes;
  }
  function evaluateForRun(run, requested, shrinkable, contract, capabilities, kind = 'execution') {
    const scopes = rootScopes(run, kind);
    const allowed = {};
    const modes = {};
    const reasons = [];
    const layers = {};
    for (const resource of LEDGER_RESOURCES) {
      const requestedAmount = Number.isSafeInteger(requested?.[resource]) ? requested[resource] : null;
      const layerRows = scopes.map(scope => ({
        ...scope,
        limit: loadLimit(run.project_id, scope.scopeKind === 'project' ? null : run.mission_id,
          scope.scopeKind, scope.scopeId, resource)
      }));
      const hardLayers = layerRows.filter(item => item.limit?.enforcement === 'hard');
      layers[resource] = layerRows;
      if (resource === 'cost_micros') {
        const currencies = new Set([
          contract.currency,
          ...layerRows.map(item => item.limit?.currency)
        ].filter(value => value !== null && value !== undefined));
        if (currencies.size > 1) {
          conflict('BUDGET_CURRENCY_CONFLICT',
            '预算层级使用不同币种，缺少受权换算规则', {
              currencies:[...currencies]
            });
        }
      }
      if (hardLayers.length) {
        if (requestedAmount === null) {
          conflict('BUDGET_UPPER_BOUND_REQUIRED',
            '上层存在硬预算，但本次调用没有提供该资源的可证上界', { resource });
        }
        const budgetContractResource = budgetResource(resource);
        const capability = capabilities?.[budgetContractResource] || capabilities?.[resource];
        if (!capability?.enforce) {
          conflict('BUDGET_ENFORCEMENT_UNPROVEN',
            '执行器不能证明可以强制该资源的本次上界', {
              resource: budgetContractResource,
              capability: capability || null
            });
        }
        let limit = requestedAmount;
        for (const layer of hardLayers) {
          const value = Number(layer.limit.limit_value);
          const sum = aggregate(run.project_id,
            layer.scopeKind === 'project' ? null : run.mission_id,
            layer.scopeKind, layer.scopeId, resource);
          const remaining = Math.max(0, value - sum.confirmed - sum.held);
          if (value === 0 || sum.confirmed >= value) {
            reasons.push({
              layer: layer.scopeKind, scopeId: layer.scopeId, resource,
              reason: 'hard_limit_reached', limit: value, confirmed: sum.confirmed,
              held: sum.held, available: remaining, version: Number(layer.limit.version)
            });
          } else if (remaining === 0) {
            reasons.push({
              layer: layer.scopeKind, scopeId: layer.scopeId, resource,
              reason: 'capacity_held', limit: value, confirmed: sum.confirmed,
              held: sum.held, available: 0, version: Number(layer.limit.version)
            });
          } else if (shrinkable?.[resource] === false && requestedAmount > remaining) {
            reasons.push({
              layer: layer.scopeKind, scopeId: layer.scopeId, resource,
              reason: 'upper_bound_not_shrinkable', limit: value,
              confirmed: sum.confirmed, held: sum.held, available: remaining,
              requested: requestedAmount, version: Number(layer.limit.version)
            });
          }
          limit = Math.min(limit, remaining);
        }
        allowed[resource] = limit;
        modes[resource] = 'hard';
      } else {
        const contractResource = budgetResource(resource);
        const entry = contract.resources[contractResource];
        allowed[resource] = entry?.enforcement === 'hard'
          ? requestedAmount : (requestedAmount ?? null);
        modes[resource] = entry?.enforcement || (requestedAmount === null ? 'unbounded' : 'observe');
      }
    }
    if (!Object.values(modes).some(mode => mode === 'hard')
        && !Object.values(modes).some(mode => mode === 'observe' || mode === 'unsupported')) {
      conflict('BUDGET_UNBOUNDED_EXECUTION', '没有明确选择任何可执行预算约束');
    }
    return { scopes, allowed, modes, reasons, layers };
  }
  function reserveBudgetCall(input) {
    return directTransaction(() => reserveBudgetCallInTransaction(input));
  }
  function reserveBudgetCallInTransaction(input) {
    const projectId = text(input.projectId, 'projectId');
    const missionId = optionalText(input.missionId, 'missionId');
    let runId = optionalText(input.runId, 'runId');
    const invocationId = text(input.invocationId, 'invocationId', 512);
    const kind = input.kind || 'execution';
    if (!['preflight', 'execution', 'verification', 'subagent', 'planning'].includes(kind)) {
      invalid('unknown budget call kind');
    }
    const requested = zeroResources();
    for (const [resource, value] of Object.entries(input.requested || {})) {
      if (!LEDGER_RESOURCES.includes(resource)) invalid('预算请求包含未知资源：' + resource);
      requested[resource] = integer(value, `requested.${resource}`);
    }
    const shrinkable = Object.fromEntries(LEDGER_RESOURCES.map(resource =>
      [resource, input.shrinkable?.[resource] !== false]));
    const contractSource = input.contract || input.budget || (runId ? boundPolicy(
      db.prepare(`SELECT * FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`)
        .get(projectId, missionId, runId) || {}) : { schema_version: 2, tokens: 0,
      cost_micros: 0, wall_time_seconds: 0, turns: 0 });
    const contract = isJsonObject(contractSource) && [2,3].includes(contractSource.schema_version)
      && contractSource.mode && isJsonObject(contractSource.resources) && contractSource.source
      ? contractSource : normalizeBudgetContract(contractSource, { label:'call.budget' });
    const capabilities = adapterCapabilities(input.capability || input.adapter?.enforcement || input.capability);
    const fingerprint = digest({ projectId, missionId, runId, invocationId, kind,
      requested, shrinkable, contract, capabilities, parentCallId: input.parentCallId || null });
    const existing = db.prepare(`SELECT * FROM budget_calls
      WHERE project_id=? AND invocation_id=?`).get(projectId, invocationId);
    if (existing) {
      if (existing.project_id !== projectId || existing.invocation_id !== invocationId
          || existing.kind !== kind
          || parse(existing.capability_json, {})?.requestFingerprint !== fingerprint) {
        conflict('BUDGET_CALL_ID_CONFLICT', '同一真实调用标识已用于不同预算请求');
      }
      return { ...decodeCall(existing), replayed: true };
    }
    ensureBaselines({ projectId, missionId, runId });
    let run = null;
    let parent = null;
    let scopes;
    if (input.parentCallId) {
      parent = db.prepare(`SELECT * FROM budget_calls WHERE id=? AND project_id=?`)
        .get(text(input.parentCallId, 'parentCallId'), projectId);
      if (!parent || parent.status === 'released' || parent.status === 'settled') {
        conflict('BUDGET_PARENT_CALL_UNAVAILABLE', '子级预算预留没有有效父调用');
      }
      runId = parent.run_id;
      run = runId ? db.prepare(`SELECT * FROM agent_runs
        WHERE project_id=? AND mission_id=? AND id=?`).get(projectId, missionId, runId) : null;
      scopes = [{ scopeKind: 'subagent', scopeId: parent.id, countsUpward: 0 }];
    } else {
      if (!runId || !missionId) conflict('BUDGET_RUN_REQUIRED', '根预算调用必须绑定 Run');
      run = db.prepare(`SELECT * FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`)
        .get(projectId, missionId, runId);
      if (!run) throw error(404, 'RUN_NOT_FOUND', 'Run 不存在');
      scopes = rootScopes(run, kind);
    }
    let allowed;
    let modes;
    let reasons = [];
    if (parent) {
      allowed = {};
      modes = {};
      const parentAllowed = parse(parent.allowed_json, {});
      const parentModes = parse(parent.modes_json, {});
      for (const resource of LEDGER_RESOURCES) {
        const ceiling = Number.isSafeInteger(parentAllowed[resource]) ? parentAllowed[resource] : null;
        const request = requested[resource];
        const sum = aggregate(projectId, missionId, 'subagent', parent.id, resource);
        const parentDirect = directUsage(parent.id)[resource];
        const directKnown = parentDirect.known ? parentDirect.value : 0;
        if (ceiling !== null && request > ceiling - directKnown - sum.confirmed - sum.held) {
          reasons.push({ layer: 'subagent', scopeId: parent.id, resource,
            reason: 'parent_remaining_insufficient', limit: ceiling,
            confirmed: directKnown + sum.confirmed, held: sum.held, requested: request });
        }
        allowed[resource] = ceiling === null ? request : Math.min(request, ceiling);
        modes[resource] = parentModes[resource] || 'observe';
      }
    } else {
      const evaluated = evaluateForRun(run, requested, shrinkable, contract, capabilities, kind);
      allowed = evaluated.allowed;
      modes = evaluated.modes;
      reasons = evaluated.reasons;
    }
    if (reasons.length) {
      const hard = reasons.some(item => item.reason === 'hard_limit_reached');
      if (run) upsertBlock({ run, kind: hard ? 'hard_limit' : 'capacity', reasons });
      conflict('BUDGET_EXHAUSTED', '预算余额不足以授权本次调用', {
        scope: reasons[0].layer, budget: reasons[0].resource, reasons: reasons[0]
      });
    }
    const at = currentIso();
    const callId = makeId('budget_call', invocationId);
    const allAllowedHard = Object.fromEntries(LEDGER_RESOURCES.map(resource => [
      resource, modes[resource] === 'hard' ? allowed[resource] : null
    ]));
    const storedCapability = { ...capabilities, requestFingerprint: fingerprint };
    const call = db.prepare(`INSERT INTO budget_calls
      (id,project_id,mission_id,run_id,attempt,generation,logical_run_key,plan_id,task_id,
       parent_call_id,invocation_id,kind,status,possible_external_action,reservation_json,
       allowed_json,modes_json,contract_version,capability_json,provider,version,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'reserved',0,?,?,?,?,?,?,1,?,?) RETURNING *`).get(
      callId, projectId, missionId, runId, run?.attempt ?? null, run?.lease_generation ?? null,
      run?.logical_run_key ?? null, run?.plan_id ?? null, run?.task_id ?? null,
      parent?.id ?? null, invocationId, kind, json(requested), json(allAllowedHard),
      json(modes), contract.schema_version, json(storedCapability), input.provider ?? null,
      at, at);
    for (const scope of scopes) {
      const scopeMissionId = scope.scopeKind === 'project' ? null : missionId;
      for (const resource of LEDGER_RESOURCES) {
        const limit = loadLimit(projectId, scopeMissionId, scope.scopeKind, scope.scopeId, resource);
        const enforcement = limit?.enforcement || modes[resource] || 'unbounded';
        const amount = modes[resource] === 'hard'
          ? (allowed[resource] ?? 0)
          : (Number.isSafeInteger(requested[resource]) ? requested[resource] : 0);
        db.prepare(`INSERT INTO budget_allocations
          (id,call_id,project_id,mission_id,scope_kind,scope_id,resource,enforcement,
           limit_version,reserved_amount,confirmed_amount,unknown,counts_upward,status,
           created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,0,?,'reserved',?,?)`).run(
          makeId('budget_allocation', `${callId}:${scope.scopeKind}:${scope.scopeId}:${resource}`),
          callId, projectId, scopeMissionId, scope.scopeKind, scope.scopeId, resource,
          enforcement, limit ? Number(limit.version) : 0, amount, scope.countsUpward, at, at);
      }
    }
    recordEvent({ projectId, missionId, scopeKind: scopes.at(-1).scopeKind,
      scopeId: scopes.at(-1).scopeId, callId, runId, kind: 'recovery',
      reason: '预算调用已占用', payload: { invocationId, requested, allowed: allAllowedHard },
      dedupeKey: 'call-reserved:' + callId });
    if (run && kind !== 'verification') validateRunBlockInTransaction(run, false);
    return { ...decodeCall(call), replayed: false };
  }
  function decodeCall(row) {
    if (!row) return null;
    return {
      id: row.id, projectId: row.project_id, missionId: row.mission_id,
      runId: row.run_id, attempt: row.attempt, generation: row.generation,
      logicalRunKey: row.logical_run_key, planId: row.plan_id, taskId: row.task_id,
      parentCallId: row.parent_call_id, invocationId: row.invocation_id, kind: row.kind,
      status: row.status, possibleExternalAction: row.possible_external_action === 1,
      reservation: parse(row.reservation_json, {}), allowed: parse(row.allowed_json, {}),
      modes: parse(row.modes_json, {}), contractVersion: row.contract_version,
      capability: parse(row.capability_json, {}), provider: row.provider,
      startedAt: row.started_at, endedAt: row.ended_at, deadlineAt: row.deadline_at,
      wallDeadlineAt:row.wall_deadline_at, timeoutDeadlineAt:row.timeout_deadline_at,
      deadlineKind:row.deadline_kind, timeoutSeconds:row.timeout_seconds,
      version: row.version, createdAt: row.created_at, updatedAt: row.updated_at
    };
  }
  function admitBudgetCallInTransaction(input) {
      const call = db.prepare(`SELECT * FROM budget_calls WHERE id=? AND project_id=?`)
        .get(text(input.callId, 'callId'), text(input.projectId, 'projectId'));
      if (!call) throw error(404, 'BUDGET_CALL_NOT_FOUND', '预算调用不存在');
      if (input.invocationId !== undefined && input.invocationId !== call.invocation_id) {
        conflict('BUDGET_INVOCATION_MISMATCH', '预算调用身份不一致');
      }
      if (call.run_id && input.actor && input.expectedGeneration !== undefined) {
        const run = db.prepare(`SELECT * FROM agent_runs WHERE id=?`).get(call.run_id);
        const at = laterIso(currentIso(), call.updated_at);
        const cancelled = db.prepare(`SELECT 1 FROM run_events WHERE project_id=? AND mission_id=?
          AND run_id=? AND source='server' AND type='run.cancel.requested'
          AND json_extract(payload_json,'$.generation')=? LIMIT 1`).get(
          call.project_id, call.mission_id, call.run_id, input.expectedGeneration);
        if (!run || run.state !== 'dispatching'
            || run.lease_generation !== input.expectedGeneration
            || run.lease_owner !== input.actor || !run.lease_expires_at
            || run.lease_expires_at <= at || cancelled) {
          conflict('BUDGET_CALL_EXECUTION_INELIGIBLE',
            '预算调用对应的租约、代际或取消事实已变化');
        }
      }
      if (call.status === 'admitted') return { ...decodeCall(call), replayed: true };
      if (call.status !== 'reserved') {
        conflict('BUDGET_CALL_NOT_RESERVED', '只有尚未发许可的调用可以进入可能发出状态');
      }
      const stop = db.prepare(`SELECT 1 FROM budget_stop_intents
        WHERE call_id=? AND state IN ('pending','sent','unconfirmed')`).get(call.id);
      if (stop) conflict('BUDGET_STOP_REQUESTED', '预算已要求停止该调用');
      const at = laterIso(currentIso(), call.updated_at);
      const allowed = parse(call.allowed_json, {});
      const modes = parse(call.modes_json, {});
      let wallDeadline = null;
      if (modes.wall_time_ms === 'hard' && Number.isSafeInteger(allowed.wall_time_ms)) {
        wallDeadline = new Date(Date.parse(at) + allowed.wall_time_ms).toISOString();
      }
      const timeoutSeconds = Number.isSafeInteger(input.timeoutSeconds)
        && input.timeoutSeconds >= 1 ? input.timeoutSeconds : null;
      const timeoutDeadline = timeoutSeconds === null ? null
        : new Date(Date.parse(at) + timeoutSeconds * 1000).toISOString();
      let deadline = wallDeadline;
      let deadlineKind = wallDeadline ? 'wall_time' : null;
      if (timeoutDeadline && (!deadline || timeoutDeadline < deadline)) {
        deadline = timeoutDeadline;
        deadlineKind = 'execution_timeout';
      }
      const updated = db.prepare(`UPDATE budget_calls SET status='admitted',
        possible_external_action=1,started_at=?,deadline_at=?,wall_deadline_at=?,
        timeout_deadline_at=?,deadline_kind=?,timeout_seconds=?,version=version+1,updated_at=?
        WHERE id=? AND status='reserved' RETURNING *`).get(
        at, deadline, wallDeadline, timeoutDeadline, deadlineKind, timeoutSeconds,
        at, call.id);
      if (!updated) conflict('BUDGET_CALL_VERSION_CONFLICT', '预算调用状态已变化');
      db.prepare(`INSERT INTO budget_execution_intervals
        (id,call_id,run_id,state,started_at,ended_at,paused_at,duration_ms,evidence_json,
         created_at,updated_at) VALUES (?,?,?,'active',?,NULL,NULL,NULL,'{}',?,?)`).run(
        makeId('budget_interval', call.id), call.id, call.run_id, at, at, at);
      recordEvent({ projectId: call.project_id, missionId: call.mission_id,
        callId: call.id, runId: call.run_id, kind: 'capability',
        reason: '调用已取得可能发出的执行准入', payload: { deadlineAt: deadline },
        dedupeKey: 'call-admitted:' + call.id });
      return { ...decodeCall(updated), replayed: false };
  }
  function admitBudgetCall(input) {
    return directTransaction(() => admitBudgetCallInTransaction(input));
  }
  function reserveAndAdmitBudgetCall(input) {
    return directTransaction(() => {
      const reserved = reserveBudgetCallInTransaction(input);
      if (reserved.runId) {
        const run = db.prepare(`SELECT * FROM agent_runs WHERE id=?`).get(reserved.runId);
        validateRunBlockInTransaction(run, true);
      }
      if (reserved.status === 'admitted') return { ...reserved, replayed:true };
      const admitted = admitBudgetCallInTransaction({
        projectId:reserved.projectId, callId:reserved.id,
        invocationId:reserved.invocationId, timeoutSeconds:input.timeoutSeconds
      });
      return { ...admitted, replayed:reserved.replayed || admitted.replayed };
    });
  }
  function admitReservedExecutionCall(input) {
    return directTransaction(() => {
      const { projectId, missionId, runId, run } = runContext(input);
      const call = db.prepare(`SELECT * FROM budget_calls
        WHERE project_id=? AND mission_id=? AND run_id=? AND generation=? AND kind='execution'`)
        .get(projectId, missionId, runId, run.lease_generation);
      if (!call) conflict('BUDGET_CALL_NOT_FOUND', '执行准入缺少已持久化的预算占用');
      return admitBudgetCallInTransaction({
        projectId, callId:call.id, invocationId:call.invocation_id,
        actor:input.actor, expectedGeneration:run.lease_generation,
        timeoutSeconds:input.timeoutSeconds
      });
    });
  }
  function authorizeBudgetCallResume(input) {
    return directTransaction(() => {
      const call = db.prepare(`SELECT * FROM budget_calls WHERE id=? AND project_id=?`).get(
        text(input.callId, 'callId'), text(input.projectId, 'projectId'));
      if (!call) throw error(404, 'BUDGET_CALL_NOT_FOUND', '预算调用不存在');
      if (call.status !== 'admitted') conflict('BUDGET_CALL_NOT_ADMITTED', '调用不再具备新增消耗资格');
      const stop = db.prepare(`SELECT 1 FROM budget_stop_intents WHERE call_id=?
        AND state IN ('pending','sent','unconfirmed')`).get(call.id);
      if (stop) conflict('BUDGET_STOP_REQUESTED', '预算停止意图尚未解除');
      const at = laterIso(currentIso(), call.updated_at);
      if (at !== call.updated_at) db.prepare(`UPDATE budget_calls SET updated_at=? WHERE id=?`)
        .run(at, call.id);
      const interval = db.prepare(`SELECT * FROM budget_execution_intervals
        WHERE call_id=? AND state='paused'`).get(call.id);
      const deadline = callDeadline(call, at, interval?.paused_at ?? null);
      if (deadline.expired) {
        const reason = { code:deadline.kind === 'execution_timeout'
          ? 'execution_timeout' : 'budget_time_exhausted', deadlineAt:deadline.deadlineAt };
        createStopIntent({ call, reason });
        conflict(deadline.kind === 'execution_timeout' ? 'RUN_TIMEOUT' : 'BUDGET_TIME_EXHAUSTED',
          deadline.kind === 'execution_timeout'
            ? '单次执行超时已经到期' : '预算累计执行时间已经到期');
      }
      const allocations = db.prepare(`SELECT * FROM budget_allocations
        WHERE call_id=? AND enforcement='hard'`).all(call.id);
      for (const allocation of allocations) {
        const limit = loadLimit(call.project_id, allocation.mission_id,
          allocation.scope_kind, allocation.scope_id, allocation.resource);
        if (limit?.enforcement !== 'hard') continue;
        const sum = aggregate(call.project_id, allocation.mission_id,
          allocation.scope_kind, allocation.scope_id, allocation.resource);
        if (Number(limit.limit_value) === 0 || sum.confirmed >= Number(limit.limit_value)
            || sum.confirmed + sum.held > Number(limit.limit_value)) {
          conflict('BUDGET_EXHAUSTED', '等待结束后的当前限额不再覆盖本次调用',
            { scope:allocation.scope_kind, budget:allocation.resource });
        }
      }
      return { callId:call.id, checkedAt:at, deadlineAt:deadline.deadlineAt,
        deadlineKind:deadline.kind };
    });
  }
  function elapsedInterval(row, at) {
    const base = Number(parse(row.evidence_json, {}).accumulatedMs || 0);
    if (row.state === 'paused') return base;
    return base + Math.max(0, Date.parse(at) - Date.parse(row.started_at));
  }
  function pauseBudgetTime(input) {
    return directTransaction(() => {
      const callId = text(input.callId, 'callId');
      const call = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(callId);
      if (!call || call.status !== 'admitted') conflict('BUDGET_CALL_NOT_ADMITTED', '调用不在计时状态');
      if (input.evidence?.reliablePause !== true || input.evidence?.noResourceUse !== true) {
        conflict('BUDGET_PAUSE_UNPROVEN', '缺少可靠暂停且不继续消耗资源的证据');
      }
      const row = db.prepare(`SELECT * FROM budget_execution_intervals
        WHERE call_id=? AND state='active'`).get(callId);
      if (!row) return { callId, status: 'not_active', duplicate: true };
      const at = laterIso(currentIso(), call.updated_at);
      const deadline = callDeadline(call, at);
      if (deadline.expired) {
        createStopIntent({ call, reason:deadline.kind === 'execution_timeout'
          ? { code:'execution_timeout',deadlineAt:deadline.deadlineAt }
          : { code:'budget_time_exhausted',deadlineAt:deadline.deadlineAt } });
        conflict(deadline.kind === 'execution_timeout' ? 'RUN_TIMEOUT' : 'BUDGET_TIME_EXHAUSTED',
          '执行时间已经到期，不能从未到期状态暂停');
      }
      const evidence = { ...parse(row.evidence_json, {}), accumulatedMs: elapsedInterval(row, at),
        pause: structuredClone(input.evidence) };
      db.prepare(`UPDATE budget_calls SET updated_at=? WHERE id=?`).run(at, callId);
      db.prepare(`UPDATE budget_execution_intervals SET state='paused',paused_at=?,
        evidence_json=?,updated_at=? WHERE id=?`).run(at, json(evidence), at, row.id);
      return { callId, status: 'paused', pausedAt: at, elapsedMs: evidence.accumulatedMs };
    });
  }
  function resumeBudgetTime(input) {
    return directTransaction(() => {
      const callId = text(input.callId, 'callId');
      const call = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(callId);
      if (!call || call.status !== 'admitted') conflict('BUDGET_CALL_NOT_ADMITTED', '调用不在运行状态');
      const stop = db.prepare(`SELECT 1 FROM budget_stop_intents
        WHERE call_id=? AND state IN ('pending','sent','unconfirmed')`).get(callId);
      if (stop) conflict('BUDGET_STOP_REQUESTED', '停止意图未解除，不能恢复执行');
      const row = db.prepare(`SELECT * FROM budget_execution_intervals
        WHERE call_id=? AND state='paused'`).get(callId);
      if (!row) return { callId, status: 'not_paused', duplicate: true };
      const at = laterIso(currentIso(), call.updated_at);
      const pausedMs = Math.max(0, Date.parse(at) - Date.parse(row.paused_at));
      const wallAt = call.wall_deadline_at ?? (call.timeout_deadline_at ? null : call.deadline_at);
      const nextWall = wallAt
        ? new Date(Date.parse(wallAt) + pausedMs).toISOString() : null;
      const nextTimeout = call.timeout_deadline_at;
      let nextDeadline = nextWall;
      let deadlineKind = nextWall ? 'wall_time' : null;
      if (nextTimeout && (!nextDeadline || nextTimeout <= nextDeadline)) {
        nextDeadline = nextTimeout; deadlineKind = 'execution_timeout';
      }
      if (nextDeadline && Date.parse(at) >= Date.parse(nextDeadline)) {
        conflict(deadlineKind === 'execution_timeout' ? 'RUN_TIMEOUT' : 'BUDGET_TIME_EXHAUSTED',
          '累计执行时间已经到期');
      }
      if (nextDeadline) db.prepare(`UPDATE budget_calls SET deadline_at=?,wall_deadline_at=?,
        deadline_kind=?,updated_at=? WHERE id=?`).run(
        nextDeadline, nextWall, deadlineKind, at, callId);
      else db.prepare(`UPDATE budget_calls SET updated_at=? WHERE id=?`).run(at, callId);
      db.prepare(`UPDATE budget_execution_intervals SET state='active',started_at=?,
        paused_at=NULL,updated_at=? WHERE id=?`).run(at, at, row.id);
      return { callId, status: 'active', resumedAt: at };
    });
  }
  function closeInterval(callId, at) {
    const row = db.prepare(`SELECT * FROM budget_execution_intervals
      WHERE call_id=? AND state IN ('active','paused')`).get(callId);
    if (!row) return Number(db.prepare(`SELECT COALESCE(SUM(duration_ms),0) AS n
      FROM budget_execution_intervals WHERE call_id=?`).get(callId).n || 0);
    const duration = elapsedInterval(row, at);
    db.prepare(`UPDATE budget_execution_intervals SET state='closed',ended_at=?,
      paused_at=NULL,duration_ms=?,updated_at=? WHERE id=?`).run(at, duration, at, row.id);
    return duration;
  }
  function normalizeUsageValues(values) {
    if (!isJsonObject(values)) invalid('values 必须是对象');
    const result = {};
    for (const [resource, raw] of Object.entries(values)) {
      if (!LEDGER_RESOURCES.includes(resource)) invalid('用量包含未知资源：' + resource);
      if (raw === null) { result[resource] = { known:false, value:null }; continue; }
      if (isJsonObject(raw)) {
        if (raw.known === false) { result[resource] = { known:false, value:null }; continue; }
        result[resource] = { known:true, value:integer(raw.value, `values.${resource}.value`) };
        continue;
      }
      result[resource] = { known:true, value:integer(raw, `values.${resource}`) };
    }
    return result;
  }
  function directUsage(callId) {
    const reports = db.prepare(`SELECT * FROM budget_usage_reports
      WHERE call_id=? ORDER BY sequence,created_at,id`).all(callId);
    const state = Object.fromEntries(LEDGER_RESOURCES.map(resource =>
      [resource, { known:false, value:0, coverage:'exclusive', finalUnknown:false }]));
    for (const report of reports) {
      const values = parse(report.values_json, {});
      for (const resource of LEDGER_RESOURCES) {
        if (!Object.hasOwn(values, resource)) continue;
        const item = values[resource];
        const current = state[resource];
        if (item.known) {
          if (report.kind === 'incremental') {
            const next = current.value + item.value;
            if (!Number.isSafeInteger(next)) conflict('BUDGET_USAGE_OVERFLOW', '累计用量超过安全整数范围');
            current.value = next;
          } else if (report.kind === 'revision'
              || !current.known || item.value >= current.value) {
            current.value = item.value;
          }
          current.known = true;
        } else if (report.kind === 'revision') {
          current.known = false;
          current.value = 0;
        }
        if (report.final === 1) current.finalUnknown = !item.known;
        else if (item.known) current.finalUnknown = false;
        current.coverage = report.coverage;
      }
    }
    return state;
  }
  function effectiveUsage(callId, visiting = new Set()) {
    if (visiting.has(callId)) conflict('BUDGET_CALL_TREE_CYCLE', '预算调用父子关系形成环');
    visiting.add(callId);
    const direct = directUsage(callId);
    const children = db.prepare(`SELECT id FROM budget_calls WHERE parent_call_id=? ORDER BY created_at,id`)
      .all(callId).map(row => row.id);
    const result = {};
    for (const resource of LEDGER_RESOURCES) {
      const own = direct[resource];
      const childValues = children.map(id => effectiveUsage(id, visiting)[resource]);
      const ownUnknown = !own.known || own.finalUnknown;
      if (own.coverage === 'inclusive_children' || children.length === 0) {
        result[resource] = {
          known:!ownUnknown, value:own.known ? own.value : 0, unknown:ownUnknown
        };
        continue;
      }
      let value = own.known ? own.value : 0;
      let unknown = ownUnknown;
      for (const child of childValues) {
        value += child.known ? child.value : child.value;
        if (!Number.isSafeInteger(value)) conflict('BUDGET_USAGE_OVERFLOW', '累计用量超过安全整数范围');
        if (!child.known) unknown = true;
      }
      result[resource] = { known: !unknown, value, unknown };
    }
    visiting.delete(callId);
    return result;
  }
  function updateCallAllocations(callId) {
    const call = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(callId);
    const effective = effectiveUsage(callId);
    const allowed = parse(call.allowed_json, {});
    const modes = parse(call.modes_json, {});
    const requested = parse(call.reservation_json, {});
    const allocations = db.prepare(`SELECT * FROM budget_allocations WHERE call_id=?`).all(callId);
    const at = currentIso();
    for (const allocation of allocations) {
      if (allocation.status === 'released' && call.status !== 'settled') continue;
      const resource = allocation.resource;
      const usage = effective[resource];
      const cap = modes[resource] === 'hard'
        ? (Number.isSafeInteger(allowed[resource]) ? allowed[resource] : 0)
        : (Number.isSafeInteger(requested[resource]) ? requested[resource] : 0);
      const confirmed = Math.min(MAX, usage.value);
      const reserved = call.status === 'settled' && usage.known
        ? 0 : Math.max(0, cap - confirmed);
      db.prepare(`UPDATE budget_allocations SET confirmed_amount=?,reserved_amount=?,
        unknown=?,status=?,updated_at=? WHERE id=?`).run(
        confirmed, reserved, usage.unknown ? 1 : 0,
        call.status === 'settled' || call.status === 'released' ? call.status : 'reserved',
        at, allocation.id);
    }
    return effective;
  }
  function updateWithAncestors(callId) {
    let current = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(callId);
    const seen = new Set();
    let effective = null;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      effective = updateCallAllocations(current.id);
      current = current.parent_call_id
        ? db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(current.parent_call_id) : null;
    }
    return effective;
  }
  function thresholdReached(confirmed, limit, numerator, denominator) {
    return BigInt(confirmed) * BigInt(denominator) >= BigInt(limit) * BigInt(numerator);
  }
  function evaluateThresholds(rootCall) {
    if (!rootCall || rootCall.parent_call_id) return [];
    const allocations = db.prepare(`SELECT DISTINCT scope_kind,scope_id,resource,mission_id
      FROM budget_allocations WHERE call_id=? AND counts_upward=1`).all(rootCall.id);
    const emitted = [];
    for (const item of allocations) {
      const limit = loadLimit(rootCall.project_id, item.mission_id, item.scope_kind,
        item.scope_id, item.resource);
      if (limit?.enforcement !== 'hard') continue;
      const value = Number(limit.limit_value);
      const version = Number(limit.version);
      const sum = aggregate(rootCall.project_id, item.mission_id,
        item.scope_kind, item.scope_id, item.resource);
      const base = {
        projectId: rootCall.project_id, missionId: item.mission_id,
        scopeKind: item.scope_kind, scopeId: item.scope_id, resource: item.resource,
        callId: rootCall.id, runId: rootCall.run_id, limitVersion: version
      };
      const threshold80 = value > 0 && thresholdReached(sum.confirmed, value, 4, 5);
      if (threshold80) {
        emitted.push(recordEvent({ ...base, kind: 'warning', threshold: 80,
          reason: '预算实耗达到 80% 预警阈值',
          payload: { limit: value, confirmed: sum.confirmed, held: sum.held },
          dedupeKey: `warn:${base.projectId}:${base.missionId ?? '-'}:${item.scope_kind}:${item.scope_id}:${item.resource}:v${version}:80` }));
      }
      if (value === 0 || sum.confirmed >= value) {
        emitted.push(recordEvent({ ...base, kind: 'exhausted', threshold: 100,
          reason: '预算实耗达到硬性上限',
          payload: { limit: value, confirmed: sum.confirmed, held: sum.held },
          dedupeKey: `exhausted:${base.projectId}:${base.missionId ?? '-'}:${item.scope_kind}:${item.scope_id}:${item.resource}:v${version}:100` }));
          stopActiveCallsForScope({
            projectId: base.projectId, missionId: item.mission_id,
            scopeKind: item.scope_kind, scopeId: item.scope_id,
            resource: item.resource, excludeCallId: rootCall.id,
            reason: { limit: value, limitVersion: version, confirmed: sum.confirmed }
          });
        if (rootCall.run_id) {
          const run = db.prepare(`SELECT * FROM agent_runs WHERE id=?`).get(rootCall.run_id);
          if (run) upsertBlock({ run, kind: 'hard_limit', callId: rootCall.id, reasons: [{
            layer: item.scope_kind, scopeId: item.scope_id, resource: item.resource,
            reason: 'hard_limit_reached', limit: value, limitVersion: version,
            confirmed: sum.confirmed
          }] });
        }
      }
      if (sum.confirmed > value) emitted.push(recordEvent({ ...base, kind: 'overage',
        reason: '可信证据确认预算超支，保留真实用量',
        payload: { limit: value, confirmed: sum.confirmed, overage: sum.confirmed - value },
        dedupeKey: `overage:${base.projectId}:${base.missionId ?? '-'}:${item.scope_kind}:${item.scope_id}:${item.resource}:v${version}:${sum.confirmed}` }));
    }
    return emitted;
  }
  function rootCallFor(callId) {
    let row = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(callId);
    const seen = new Set();
    while (row?.parent_call_id && !seen.has(row.id)) {
      seen.add(row.id);
      row = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(row.parent_call_id);
    }
    return row;
  }
  function recordBudgetUsage(input) {
    return directTransaction(() => recordBudgetUsageInTransaction(input));
  }
  function recordBudgetUsageInTransaction(input) {
      const projectId = text(input.projectId, 'projectId');
      const call = db.prepare(`SELECT * FROM budget_calls WHERE id=? AND project_id=?`)
        .get(text(input.callId, 'callId'), projectId);
      if (!call) throw error(404, 'BUDGET_CALL_NOT_FOUND', '预算调用不存在');
      if (input.invocationId !== undefined && input.invocationId !== call.invocation_id) {
        conflict('BUDGET_INVOCATION_MISMATCH', '用量报告不属于该真实调用');
      }
      const reportId = text(input.reportId, 'reportId', 256);
      const prior = db.prepare(`SELECT * FROM budget_usage_reports WHERE call_id=? AND report_id=?`)
        .get(call.id, reportId);
      const sequence = prior ? Number(prior.sequence)
        : (input.sequence === undefined
          ? Number(db.prepare(`SELECT COALESCE(MAX(sequence),0) AS n FROM budget_usage_reports
            WHERE call_id=?`).get(call.id).n) + 1
          : integer(input.sequence, 'sequence', 1));
      if (prior && input.sequence !== undefined
          && integer(input.sequence, 'sequence', 1) !== Number(prior.sequence)) {
        conflict('BUDGET_USAGE_REPORT_CONFLICT', '同一报告 ID 不能改换序号');
      }
      const kind = input.kind || 'cumulative';
      if (!['cumulative', 'incremental', 'revision'].includes(kind)) invalid('未知用量报告类型');
      const coverage = input.coverage || 'exclusive';
      if (!['exclusive', 'inclusive_children'].includes(coverage)) invalid('未知用量覆盖范围');
      const final = input.final === true;
      const source = text(input.trustedSource || input.source || 'trusted', 'trustedSource', 128);
      const values = normalizeUsageValues(input.values || {});
      const evidence = isJsonObject(input.evidence) ? input.evidence : {};
      const revisionOf = kind === 'revision'
        ? text(input.revisionOf, 'revisionOf', 256) : null;
      if (kind === 'revision') {
        const referenced = db.prepare(`SELECT 1 FROM budget_usage_reports
          WHERE call_id=? AND report_id=?`).get(call.id, revisionOf);
        if (!referenced) conflict('BUDGET_REVISION_TARGET_MISSING', '用量修订必须引用原报告');
      }
      const reportIdValue = makeId('budget_usage', `${call.id}:${reportId}`);
      const signature = { sequence, kind, revisionOf, coverage, final, source, values, evidence };
      if (prior) {
        const oldSignature = {
          sequence: prior.sequence, kind: prior.kind, revisionOf: prior.revision_of,
          coverage: prior.coverage, final: prior.final === 1, source: prior.trusted_source,
          values: parse(prior.values_json, {}), evidence: parse(prior.evidence_json, {})
        };
        if (digest(oldSignature) !== digest(signature)) {
          conflict('BUDGET_USAGE_REPORT_CONFLICT', '同一报告 ID 已用于不同用量内容');
        }
        return { report: { ...prior, replayed: true }, call: decodeCall(call),
          effective: effectiveUsage(call.id), replayed: true };
      }
      const duplicateSequence = db.prepare(`SELECT report_id FROM budget_usage_reports
        WHERE call_id=? AND sequence=?`).get(call.id, sequence);
      if (duplicateSequence) conflict('BUDGET_USAGE_SEQUENCE_CONFLICT', '用量序号已用于其他报告');
      const at = laterIso(currentIso(), call.updated_at);
      if (call.status === 'reserved' && !db.prepare(`SELECT 1 FROM budget_execution_intervals
        WHERE call_id=? AND state IN ('active','paused')`).get(call.id)) {
        db.prepare(`INSERT INTO budget_execution_intervals
          (id,call_id,run_id,state,started_at,ended_at,paused_at,duration_ms,
           evidence_json,created_at,updated_at)
          VALUES (?,?,?,'active',?,NULL,NULL,NULL,'{}',?,?)`).run(
          makeId('budget_interval', call.id), call.id, call.run_id, at, at, at);
      }
      if (final && call.status === 'released') {
        // A trusted late bill is stronger than the earlier no-send proof.
        db.prepare(`UPDATE budget_calls SET possible_external_action=1,updated_at=?
          WHERE id=?`).run(at, call.id);
      }
      if (final) {
        const measured = closeInterval(call.id, at);
        const wall = values.wall_time_ms;
        if (!wall?.known) values.wall_time_ms = { known:true, value:measured };
        else if (measured > wall.value) values.wall_time_ms = { known:true, value:measured };
      }
      const inserted = db.prepare(`INSERT INTO budget_usage_reports
        (id,call_id,report_id,sequence,kind,revision_of,coverage,final,trusted_source,
         values_json,evidence_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(
        reportIdValue, call.id, reportId, sequence, kind, revisionOf, coverage, final ? 1 : 0,
        source, json(values), json(evidence), at);
      const nextStatus = final ? 'settled' : (call.status === 'reserved' ? 'admitted' : call.status);
      db.prepare(`UPDATE budget_calls SET status=?,possible_external_action=1,
        started_at=?,ended_at=?,version=version+1,updated_at=? WHERE id=?`).run(
        nextStatus, final ? (call.started_at || at) : (call.started_at || at),
        final ? at : call.ended_at, at, call.id);
      updateWithAncestors(call.id);
      const updated = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(call.id);
      const events = evaluateThresholds(rootCallFor(call.id));
      return { report: { ...inserted, replayed:false }, call: decodeCall(updated),
        effective: effectiveUsage(call.id), events };
  }
  function settleBudgetCall(input) {
    return recordBudgetUsage({ ...input, final: true });
  }
  function recordWorkerUsageInTransaction(input) {
    const { projectId, missionId, runId, run } = runContext(input);
    let call = db.prepare(`SELECT * FROM budget_calls
      WHERE project_id=? AND mission_id=? AND run_id=? AND generation=? AND kind='execution'`)
      .get(projectId, missionId, runId, run.lease_generation);
    if (!call) {
      const contract = normalizeBudgetContract(boundPolicy(run), { label:'worker.budget' });
      const reserved = reserveBudgetCallInTransaction({
        projectId, missionId, runId, kind:'execution',
        invocationId:`minimap-budget:${runId}:g${run.lease_generation}:worker-usage`,
        requested:requestedLedgerBounds(contract), shrinkable:{}, contract,
        capability:{ budgetEnforcement:true }, provider:run.provider
      });
      call = db.prepare(`SELECT * FROM budget_calls WHERE id=?`).get(reserved.id);
    }
    if (call.status === 'reserved') {
      admitBudgetCallInTransaction({
        projectId, callId:call.id, invocationId:call.invocation_id
      });
    }
    const usage = isJsonObject(input.usage) ? input.usage : {};
    const values = {
      tokens:Number.isSafeInteger(usage.tokens) ? usage.tokens : null,
      cost_micros:Number.isSafeInteger(usage.cost_micros) ? usage.cost_micros : null,
      wall_time_ms:Number.isSafeInteger(usage.wall_time_seconds)
        ? usage.wall_time_seconds * 1000 : null,
      turns:Number.isSafeInteger(usage.turns) ? usage.turns : null,
      tool_calls:Number.isSafeInteger(usage.tool_calls) ? usage.tool_calls : null
    };
    const reportId = text(input.eventId, 'eventId', 256);
    const prior = db.prepare(`SELECT sequence FROM budget_usage_reports
      WHERE call_id=? AND report_id=?`).get(call.id, reportId);
    const sequence = prior?.sequence ?? (Number(db.prepare(`SELECT COALESCE(MAX(sequence),0) AS n
      FROM budget_usage_reports WHERE call_id=?`).get(call.id).n) + 1);
    return recordBudgetUsageInTransaction({
      projectId, callId:call.id, reportId, sequence, kind:'cumulative', final:false,
      coverage:'exclusive', trustedSource:'trusted_worker_event', values,
      evidence:{ eventId:reportId }
    });
  }
  function releaseBudgetCall(input) {
    return directTransaction(() => {
      const call = db.prepare(`SELECT * FROM budget_calls WHERE id=? AND project_id=?`)
        .get(text(input.callId, 'callId'), text(input.projectId, 'projectId'));
      if (!call) throw error(404, 'BUDGET_CALL_NOT_FOUND', '预算调用不存在');
      if (call.status === 'released') return { callId: call.id, released:true, replayed:true };
      if (call.status === 'admitted' && input.proof?.provablyNotSent !== true) {
        conflict('BUDGET_RELEASE_UNPROVEN', '无法证明可能发出的调用没有发生，不能释放上界');
      }
      if (!['reserved','admitted'].includes(call.status)) {
        conflict('BUDGET_RELEASE_NOT_ALLOWED', '调用已结算或结果待核，不能按未发释放');
      }
      const at = currentIso();
      db.prepare(`UPDATE budget_calls SET status='released',ended_at=?,version=version+1,
        updated_at=? WHERE id=?`).run(at, at, call.id);
      db.prepare(`UPDATE budget_allocations SET reserved_amount=0,status='released',updated_at=?
        WHERE call_id=? AND status='reserved'`).run(at, call.id);
      closeInterval(call.id, at);
      recordEvent({ projectId: call.project_id, missionId: call.mission_id, callId: call.id,
        runId: call.run_id, kind: 'recovery', reason: '已证实未发，按原身份释放未用占额',
        payload: { proof: input.proof || {} }, dedupeKey: 'call-released:' + call.id });
      return { callId: call.id, released:true, replayed:false };
    });
  }
  function receiptFor(projectId, actor, key) {
    return db.prepare(`SELECT * FROM budget_command_receipts
      WHERE project_id=? AND actor=? AND command_key=?`).get(projectId, actor, key) || null;
  }
  function replayReceipt(row, operation, requestHash) {
    if (!row) return null;
    if (row.operation !== operation || row.request_hash !== requestHash) {
      conflict('IDEMPOTENCY_KEY_CONFLICT', '相同幂等键已用于其他预算命令');
    }
    return { ...parse(row.receipt_json, {}), replayed: true };
  }
  function storeReceipt(projectId, actor, key, operation, hash, receipt, at) {
    db.prepare(`INSERT INTO budget_command_receipts
      (project_id,actor,command_key,operation,request_hash,receipt_json,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(projectId, actor, key, operation, hash, json(receipt), at);
    return receipt;
  }
  function ledgerTarget(resource) {
    if (resource === 'wall_time_seconds') return 'wall_time_ms';
    if (!LEDGER_RESOURCES.includes(resource)) invalid('未知预算资源');
    return resource;
  }
  function targetValue(resource, value) {
    const amount = integer(value, 'targetValue');
    if (resource === 'wall_time_seconds') {
      const converted = amount * 1000;
      if (!Number.isSafeInteger(converted)) invalid('时间预算换算超过安全整数范围');
      return converted;
    }
    return amount;
  }
  function beginBudgetAdjustment(input) {
    return directTransaction(() => beginBudgetAdjustmentInTransaction(input));
  }
  function beginBudgetAdjustmentInTransaction(input) {
    const projectId = text(input.projectId, 'projectId');
    const actor = text(input.actor, 'actor');
    requireGovernance(projectId, actor);
    const key = text(input.idempotencyKey, 'idempotencyKey');
    const scopeKind = input.scopeKind;
    if (!['project', 'mission', 'workstream'].includes(scopeKind)) invalid('scopeKind 无效');
    const missionId = scopeKind === 'project' ? null : text(input.missionId, 'missionId');
    if (missionId) scopeMission(projectId, missionId);
    const scopeId = scopeKind === 'project' ? projectId
      : scopeKind === 'mission' ? missionId : text(input.scopeId, 'scopeId');
    const inputResource = input.resource;
    const resource = ledgerTarget(inputResource);
    const target = targetValue(inputResource, input.targetValue);
    let expiresAt = null;
    if (input.expiresAt != null) {
      const parsed = Date.parse(input.expiresAt);
      if (!Number.isFinite(parsed)) invalid('expiresAt 无效');
      expiresAt = new Date(parsed).toISOString();
    }
    const request = { type:'adjustment', projectId, missionId, scopeKind, scopeId,
      resource, targetValue:target, expectedVersion:integer(input.expectedVersion,
        'expectedVersion', 0), reason:text(input.reason, 'reason', 4096),
      expiresAt };
    const hash = digest(request);
    const replay = replayReceipt(receiptFor(projectId, actor, key), 'budget-adjustment-begin', hash);
    if (replay) return replay;
    if (missionId) ensureBaselines({ projectId, missionId });
    const current = loadLimit(projectId, missionId, scopeKind, scopeId, resource);
    const currentVersion = current ? Number(current.version) : 0;
    if (request.expectedVersion !== currentVersion) {
      conflict('BUDGET_LIMIT_VERSION_CONFLICT', '调额申请基于的限额版本已经变化', {
        expectedVersion:request.expectedVersion, currentVersion
      });
    }
    const at = currentIso();
    const id = makeId('budget_decision', `${projectId}:${actor}:${key}`);
    const currentValue = current ? Number(current.limit_value) : null;
    const decision = db.prepare(`INSERT INTO budget_decisions
      (id,project_id,mission_id,type,scope_kind,scope_id,resource,expected_version,
       current_value,target_value,reason,requested_by,requested_at,expires_at,status,
       request_hash,created_at,updated_at) VALUES (?,?,?,'adjustment',?,?,?,?,?,?,?,?,?,?,
       'pending',?,?,?) RETURNING *`).get(
      id, projectId, missionId, scopeKind, scopeId, resource, currentVersion, currentValue,
      target, request.reason, actor, at, request.expiresAt, hash, at, at);
    const receipt = storeReceipt(projectId, actor, key, 'budget-adjustment-begin', hash,
      { decision: mapDecision(decision), replayed:false }, at);
    return receipt;
  }
  function mapDecision(row) {
    if (!row) return null;
    return {
      id: row.id, projectId: row.project_id, missionId: row.mission_id, type: row.type,
      scopeKind: row.scope_kind, scopeId: row.scope_id, resource: row.resource,
      expectedVersion: row.expected_version, currentValue: row.current_value,
      targetValue: row.target_value, targetRunId: row.target_run_id,
      targetCallId: row.target_call_id, targetGeneration: row.target_generation,
      planId: row.plan_id, binding: parse(row.binding_json, {}), reason: row.reason,
      requestedBy: row.requested_by, requestedAt: row.requested_at,
      expiresAt: row.expires_at, status: row.status, resolvedBy: row.resolved_by,
      resolvedAt: row.resolved_at, appliedVersion: row.applied_version,
      applied: row.applied === 1, result: parse(row.result_json, {}),
      createdAt: row.created_at, updatedAt: row.updated_at
    };
  }
  function resolveBudgetAdjustment(input) {
    return directTransaction(() => {
      const projectId = text(input.projectId, 'projectId');
      const actor = text(input.actor, 'actor');
      requireGovernance(projectId, actor);
      const key = text(input.idempotencyKey, 'idempotencyKey');
      const decisionId = text(input.decisionId, 'decisionId');
      const outcome = input.outcome;
      if (!['approved', 'rejected'].includes(outcome)) invalid('outcome 只能为 approved 或 rejected');
      const request = { decisionId, outcome };
      const hash = digest(request);
      const replay = replayReceipt(receiptFor(projectId, actor, key),
        'budget-adjustment-resolve', hash);
      if (replay) return replay;
      const decision = db.prepare(`SELECT * FROM budget_decisions
        WHERE id=? AND project_id=? AND type='adjustment'`).get(decisionId, projectId);
      if (!decision) throw error(404, 'BUDGET_DECISION_NOT_FOUND', '预算决定不存在');
      if (decision.status !== 'pending') {
        conflict('DECISION_ALREADY_RESOLVED', '预算决定已经处理');
      }
      const at = currentIso();
      if (decision.expires_at && Date.parse(decision.expires_at) <= Date.parse(at)) {
        db.prepare(`UPDATE budget_decisions SET status='expired',resolved_at=?,updated_at=?
          WHERE id=?`).run(at, at, decision.id);
        const receipt = { decision: mapDecision(db.prepare(`SELECT * FROM budget_decisions
          WHERE id=?`).get(decision.id)), status:'expired', applied:false, replayed:false };
        return storeReceipt(projectId, actor, key, 'budget-adjustment-resolve', hash, receipt, at);
      }
      if (outcome === 'rejected') {
        const changed = db.prepare(`UPDATE budget_decisions SET status='rejected',resolved_by=?,
          resolved_at=?,result_json=?,updated_at=? WHERE id=? AND status='pending' RETURNING *`)
          .get(actor, at, json({ outcome:'rejected' }), at, decision.id);
        if (!changed) conflict('DECISION_ALREADY_RESOLVED', '预算决定已经处理');
        const receipt = { decision:mapDecision(changed), status:'rejected', applied:false, replayed:false };
        return storeReceipt(projectId, actor, key, 'budget-adjustment-resolve', hash, receipt, at);
      }
      const current = loadLimit(projectId, decision.mission_id, decision.scope_kind,
        decision.scope_id, decision.resource);
      const currentVersion = current ? Number(current.version) : 0;
      const currentValue = current ? Number(current.limit_value) : null;
      if (currentVersion !== Number(decision.expected_version)
          || currentValue !== decision.current_value) {
        const stale = db.prepare(`UPDATE budget_decisions SET status='stale',resolved_by=?,
          resolved_at=?,result_json=?,updated_at=? WHERE id=? AND status='pending' RETURNING *`)
          .get(actor, at, json({ outcome:'approved', staleReason:'limit_version_changed',
            currentVersion, currentValue }), at, decision.id);
        if (!stale) conflict('DECISION_ALREADY_RESOLVED', '预算决定已经处理');
        const receipt = { decision:mapDecision(stale), status:'stale', applied:false, replayed:false };
        return storeReceipt(projectId, actor, key, 'budget-adjustment-resolve', hash, receipt, at);
      }
      if (decision.scope_kind === 'workstream'
          && (currentValue === null || Number(decision.target_value) > currentValue)) {
        const taskId = decision.scope_id.startsWith('workstream:')
          ? decision.scope_id.slice('workstream:'.length) : null;
        const task = taskId ? db.prepare(`SELECT workstream_key,source_plan_id FROM tasks
          WHERE project_id=? AND mission_id=? AND id=?`).get(
          projectId, decision.mission_id, taskId) : null;
        const planRow = task ? db.prepare(`SELECT plan_json FROM mission_plans
          WHERE project_id=? AND mission_id=? AND id=? AND status='approved'`).get(
          projectId, decision.mission_id, task.source_plan_id) : null;
        const plan = planRow ? parse(planRow.plan_json, {}) : {};
        const workstream = plan.workstreams?.find(item =>
          item?.key === task?.workstream_key);
        let plannedCeiling = null;
        try {
          const contract = normalizeBudgetContract(workstream?.budget, {
            label:'approved.workstream.budget', allowImplicitV2:true
          });
          const entry = contract.resources[budgetResource(decision.resource)];
          if (entry?.enforcement === 'hard') {
            plannedCeiling = budgetResource(decision.resource) === 'wall_time_seconds'
              ? entry.limit * 1000 : entry.limit;
          }
        } catch { plannedCeiling = null; }
        if (plannedCeiling === null || Number(decision.target_value) > plannedCeiling) {
          conflict('BUDGET_PLAN_REAPPROVAL_REQUIRED',
            '提高 Workstream 限额会突破已批准 Plan，必须重验并重批计划', {
              targetValue:Number(decision.target_value), plannedCeiling
            });
        }
      }
      const nextVersion = currentVersion + 1;
      const inserted = insertLimitVersion({
        projectId, missionId:decision.mission_id, scopeKind:decision.scope_kind,
        scopeId:decision.scope_id, resource:decision.resource, enforcement:'hard',
        value:Number(decision.target_value), initial:current ? false : true,
        priorVersion:current ? currentVersion : null, version:nextVersion,
        reason:decision.reason, authorizedBy:actor, decisionId:decision.id,
        source:'governance_adjustment', currency:current?.currency ?? null,
        contractVersion:current?.contract_version ?? 3
      });
      const result = { outcome:'approved', previousValue:currentValue,
        targetValue:Number(decision.target_value), version:nextVersion };
      const changed = db.prepare(`UPDATE budget_decisions SET status='approved',resolved_by=?,
        resolved_at=?,applied_version=?,applied=1,result_json=?,updated_at=?
        WHERE id=? AND status='pending' RETURNING *`).get(
        actor, at, nextVersion, json(result), at, decision.id);
      if (!changed) conflict('DECISION_ALREADY_RESOLVED', '预算决定已经处理');
      const sum = aggregate(projectId, decision.mission_id, decision.scope_kind,
        decision.scope_id, decision.resource);
      const value = Number(inserted.limit_value);
      recordEvent({ projectId, missionId:decision.mission_id,
        scopeKind:decision.scope_kind, scopeId:decision.scope_id,
        resource:decision.resource, kind:'adjustment', limitVersion:nextVersion,
        reason:decision.reason, payload:{ decisionId:decision.id, requestedBy:decision.requested_by,
          authorizedBy:actor, previousValue:currentValue, targetValue:value,
          confirmed:sum.confirmed, held:sum.held },
        dedupeKey:'adjustment:' + decision.id });
      if (value > 0 && thresholdReached(sum.confirmed, value, 4, 5)) {
        recordEvent({ projectId, missionId:decision.mission_id,
          scopeKind:decision.scope_kind, scopeId:decision.scope_id,
          resource:decision.resource, kind:'warning', threshold:80,
          limitVersion:nextVersion, reason:'调额后实耗达到 80% 预警阈值',
          payload:{ limit:value, confirmed:sum.confirmed, held:sum.held },
          dedupeKey:`warn:${projectId}:${decision.mission_id ?? '-'}:${decision.scope_kind}:${decision.scope_id}:${decision.resource}:v${nextVersion}:80` });
      }
      if (value === 0 || sum.confirmed >= value) {
        recordEvent({ projectId, missionId:decision.mission_id,
          scopeKind:decision.scope_kind, scopeId:decision.scope_id,
          resource:decision.resource, kind:'exhausted', threshold:100,
          limitVersion:nextVersion, reason:'调额后实耗达到硬性上限',
          payload:{ limit:value, confirmed:sum.confirmed, held:sum.held },
          dedupeKey:`exhausted:${projectId}:${decision.mission_id ?? '-'}:${decision.scope_kind}:${decision.scope_id}:${decision.resource}:v${nextVersion}:100` });
      }
      if ((currentValue !== null && value < currentValue)
          || sum.confirmed + sum.held > value) {
        stopActiveCallsForScope({
          projectId, missionId:decision.mission_id, scopeKind:decision.scope_kind,
          scopeId:decision.scope_id, resource:decision.resource,
          reason:{ limitVersion:nextVersion, limit:value, adjustmentDecisionId:decision.id }
        });
      }
      const receipt = { decision:mapDecision(changed), status:'approved', applied:true,
        version:nextVersion, limit:{ ...resourceView(projectId, decision.mission_id,
          decision.scope_kind, decision.scope_id, decision.resource, inserted) }, replayed:false };
      return storeReceipt(projectId, actor, key, 'budget-adjustment-resolve', hash, receipt, at);
    });
  }
  function blockLimitVersions(run, reasons) {
    const resources = [...new Set((reasons || []).map(item => item.resource)
      .filter(resource => LEDGER_RESOURCES.includes(resource)))];
    if (!resources.length) resources.push(...LEDGER_RESOURCES);
    const result = [];
    for (const resource of resources) {
      for (const [scopeKind, missionId, scopeId] of [
        ['project', null, run.project_id], ['mission', run.mission_id, run.mission_id],
        ['workstream', run.mission_id, workstreamKey(run)]
      ]) {
        const row = loadLimit(run.project_id, missionId, scopeKind, scopeId, resource);
        if (row) result.push({ scopeKind, resource, version:Number(row.version),
          limit:Number(row.limit_value) });
      }
    }
    return result.sort((a,b) => json(a).localeCompare(json(b)));
  }
  function beginBudgetContinuation(input) {
    return directTransaction(() => {
      const projectId = text(input.projectId, 'projectId');
      const actor = text(input.actor, 'actor');
      requireGovernance(projectId, actor);
      const missionId = text(input.missionId, 'missionId');
      const runId = text(input.runId, 'runId');
      scopeMission(projectId, missionId);
      const run = db.prepare(`SELECT * FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`)
        .get(projectId, missionId, runId);
      if (!run) throw error(404, 'RUN_NOT_FOUND', 'Run 不存在');
      const block = activeBlock(projectId, missionId, workstreamKey(run), run.plan_id);
      if (!block || block.kind !== 'hard_limit') {
        conflict('BUDGET_CONTINUATION_NOT_REQUIRED', '当前执行没有需要人工继续授权的硬限阻塞');
      }
      const key = text(input.idempotencyKey, 'idempotencyKey');
      const request = { type:'continuation', projectId, missionId, runId:block.run_id,
        callId:block.call_id, generation:Number(block.generation), planId:block.plan_id,
        blockId:block.id, reason:text(input.reason, 'reason', 4096),
        expiresAt:input.expiresAt ? input.expiresAt : null };
      if (request.expiresAt && !Number.isFinite(Date.parse(request.expiresAt))) invalid('expiresAt 无效');
      const hash = digest(request);
      const replay = replayReceipt(receiptFor(projectId, actor, key),
        'budget-continuation-begin', hash);
      if (replay) return replay;
      const binding = { blockId:block.id, runId:block.run_id, callId:block.call_id,
        generation:Number(block.generation),
        planId:block.plan_id, limitVersions:blockLimitVersions(run, parse(block.reasons_json, [])) };
      const at = currentIso();
      const id = makeId('budget_decision', `${projectId}:${actor}:${key}`);
      const decision = db.prepare(`INSERT INTO budget_decisions
        (id,project_id,mission_id,type,target_run_id,target_call_id,target_generation,plan_id,
         binding_json,reason,requested_by,requested_at,expires_at,status,request_hash,
         created_at,updated_at) VALUES (?,?,?,'continuation',?,?,?,?,?,?,?,?,?,'pending',?,?,?)
        RETURNING *`).get(
        id, projectId, missionId, block.run_id, block.call_id, Number(block.generation),
        block.plan_id, json(binding), request.reason, actor, at,
        request.expiresAt ? new Date(request.expiresAt).toISOString() : null, hash, at, at);
      return storeReceipt(projectId, actor, key, 'budget-continuation-begin', hash,
        { decision:mapDecision(decision), replayed:false }, at);
    });
  }
  function bindingCurrent(binding) {
    const block = db.prepare(`SELECT * FROM budget_blocks WHERE id=?`).get(binding.blockId);
    if (!block || block.state !== 'active') return false;
    const run = db.prepare(`SELECT * FROM agent_runs WHERE id=?`).get(binding.runId);
    if (!run) return false;
    const versions = blockLimitVersions(run, parse(block.reasons_json, []));
    if (versions.length !== binding.limitVersions.length) return false;
    return versions.every((item, index) => json(item) === json(binding.limitVersions[index]));
  }
  function resolveBudgetContinuation(input) {
    return directTransaction(() => {
      const projectId = text(input.projectId, 'projectId');
      const actor = text(input.actor, 'actor');
      requireGovernance(projectId, actor);
      const key = text(input.idempotencyKey, 'idempotencyKey');
      const decisionId = text(input.decisionId, 'decisionId');
      const outcome = input.outcome;
      if (!['approved','rejected'].includes(outcome)) invalid('outcome 无效');
      const hash = digest({ decisionId, outcome });
      const replay = replayReceipt(receiptFor(projectId, actor, key),
        'budget-continuation-resolve', hash);
      if (replay) return replay;
      const decision = db.prepare(`SELECT * FROM budget_decisions
        WHERE id=? AND project_id=? AND type='continuation'`).get(decisionId, projectId);
      if (!decision) throw error(404, 'BUDGET_DECISION_NOT_FOUND', '继续授权决定不存在');
      if (decision.status !== 'pending') conflict('DECISION_ALREADY_RESOLVED', '继续授权决定已经处理');
      const at = currentIso();
      if (decision.expires_at && Date.parse(decision.expires_at) <= Date.parse(at)) {
        db.prepare(`UPDATE budget_decisions SET status='expired',resolved_at=?,updated_at=?
          WHERE id=?`).run(at, at, decision.id);
        const receipt = { decision:mapDecision(db.prepare(`SELECT * FROM budget_decisions
          WHERE id=?`).get(decision.id)), status:'expired', applied:false, replayed:false };
        return storeReceipt(projectId, actor, key, 'budget-continuation-resolve', hash, receipt, at);
      }
      if (outcome === 'approved' && !bindingCurrent(parse(decision.binding_json, {}))) {
        const stale = db.prepare(`UPDATE budget_decisions SET status='stale',resolved_by=?,
          resolved_at=?,result_json=?,updated_at=? WHERE id=? RETURNING *`).get(
          actor, at, json({ outcome:'approved', staleReason:'continuation_binding_changed' }),
          at, decision.id);
        const receipt = { decision:mapDecision(stale), status:'stale', applied:false, replayed:false };
        return storeReceipt(projectId, actor, key, 'budget-continuation-resolve', hash, receipt, at);
      }
      const changed = db.prepare(`UPDATE budget_decisions SET status=?,resolved_by=?,resolved_at=?,
        applied=?,result_json=?,updated_at=? WHERE id=? RETURNING *`).get(
        outcome, actor, at, outcome === 'approved' ? 1 : 0,
        json({ outcome }), at, decision.id);
      if (outcome === 'approved') {
        db.prepare(`UPDATE budget_blocks SET continuation_decision_id=?,updated_at=?
          WHERE id=? AND state='active'`).run(decision.id, at,
          parse(decision.binding_json, {}).blockId);
        recordEvent({ projectId, missionId:decision.mission_id,
          scopeId:decision.target_run_id, callId:decision.target_call_id,
          runId:decision.target_run_id, kind:'adjustment', reason:decision.reason,
          payload:{ decisionId:decision.id, outcome, approvedBy:actor },
          dedupeKey:'continuation:' + decision.id });
      }
      const receipt = { decision:mapDecision(changed), status:outcome,
        applied:outcome === 'approved', replayed:false };
      return storeReceipt(projectId, actor, key, 'budget-continuation-resolve', hash, receipt, at);
    });
  }
  function validateRunBlockInTransaction(run, consume) {
    const block = activeBlock(run.project_id, run.mission_id,
      workstreamKey(run), run.plan_id);
    if (!block) return { continuationConsumed:false };
    if (block.kind === 'capacity') {
      db.prepare(`UPDATE budget_blocks SET state='cleared',updated_at=? WHERE id=? AND state='active'`)
        .run(currentIso(), block.id);
      return { continuationConsumed:false };
    }
    if (!block.continuation_decision_id) {
      conflict('BUDGET_CONTINUATION_REQUIRED', '硬性预算限制后的执行需要单独批准继续', {
        blockId:block.id, reasons:parse(block.reasons_json, [])
      });
    }
    const decision = db.prepare(`SELECT * FROM budget_decisions WHERE id=?`).get(
      block.continuation_decision_id);
    if (!decision || decision.status !== 'approved'
        || !bindingCurrent(parse(decision.binding_json, {}))) {
      if (decision?.status === 'approved') {
        db.prepare(`UPDATE budget_decisions SET status='stale',result_json=?,updated_at=?
          WHERE id=?`).run(json({ outcome:'approved', staleReason:'continuation_binding_changed' }),
          currentIso(), decision.id);
      }
      conflict('BUDGET_CONTINUATION_STALE', '继续授权绑定的执行或限额版本已经变化');
    }
    if (consume) {
      const at = currentIso();
      db.prepare(`UPDATE budget_blocks SET state='continued',consumed_at=?,updated_at=?
        WHERE id=? AND state='active'`).run(at, at, block.id);
      recordEvent({ projectId:run.project_id, missionId:run.mission_id, runId:run.id,
        scopeKind:'workstream', scopeId:workstreamKey(run), kind:'recovery',
        reason:'继续授权在真实动作中消费一次',
        payload:{ decisionId:decision.id, blockId:block.id },
        dedupeKey:'continuation-consumed:' + decision.id });
    }
    return { continuationConsumed:consume };
  }
  function assertBudgetRunForClaimInTransaction(input) {
    const { projectId, missionId, runId, run } = runContext(input);
    ensureBaselines({ projectId, missionId, runId });
    const contract = normalizeBudgetContract(boundPolicy(run), { label:'run.budget' });
    const requested = requestedLedgerBounds(contract);
    const capabilities = Object.fromEntries(BUDGET_RESOURCES.map(resource =>
      [resource, { enforce:true, report:true, observable:true }]));
    const evaluated = evaluateForRun(run, requested,
      input.shrinkable || {}, contract, capabilities);
    if (evaluated.reasons.length) {
      const hard = evaluated.reasons.some(item => item.reason === 'hard_limit_reached');
      upsertBlock({ run, kind:hard ? 'hard_limit' : 'capacity', reasons:evaluated.reasons });
      conflict('BUDGET_EXHAUSTED', '预算余额不足以领取执行资格', {
        scope:evaluated.reasons[0].layer, budget:evaluated.reasons[0].resource,
        limit:evaluated.reasons[0].limit, used:evaluated.reasons[0].confirmed,
        available:evaluated.reasons[0].available,
        reason:evaluated.reasons[0], blockKind:hard ? 'hard_limit' : 'capacity'
      });
    }
    const blockResult = validateRunBlockInTransaction(run, input.consume !== false);
    return { available:true, evaluated,
      continuationConsumed:blockResult.continuationConsumed };
  }
  function assertBudgetRunForClaim(input) {
    return directTransaction(() => assertBudgetRunForClaimInTransaction(input));
  }
  function assertBudgetRunAvailableReadOnly(input) {
    const { projectId, missionId, runId, run } = runContext(input);
    const contract = normalizeBudgetContract(boundPolicy(run), { label:'run.budget' });
    const capabilities = Object.fromEntries(BUDGET_RESOURCES.map(resource =>
      [resource, { enforce:true, report:true, observable:true }]));
    const evaluated = evaluateForRun(run, requestedLedgerBounds(contract),
      input.shrinkable || {}, contract, capabilities);
    if (evaluated.reasons.length) {
      conflict('BUDGET_EXHAUSTED', '预算余额不足，不能在此时启动', {
        scope:evaluated.reasons[0].layer, budget:evaluated.reasons[0].resource,
        limit:evaluated.reasons[0].limit, used:evaluated.reasons[0].confirmed,
        available:evaluated.reasons[0].available, reason:evaluated.reasons[0]
      });
    }
    const block = activeBlock(projectId, missionId, workstreamKey(run), run.plan_id);
    if (block?.kind === 'hard_limit') {
      if (!block.continuation_decision_id) conflict('BUDGET_CONTINUATION_REQUIRED',
        '硬性预算限制后的执行需要单独批准继续');
      const decision = db.prepare(`SELECT status FROM budget_decisions WHERE id=?`).get(
        block.continuation_decision_id);
      if (decision?.status !== 'approved'
          || !bindingCurrent(parse(db.prepare(`SELECT binding_json FROM budget_decisions
            WHERE id=?`).get(block.continuation_decision_id)?.binding_json, {}))) {
        conflict('BUDGET_CONTINUATION_STALE', '继续授权绑定的执行或限额版本已经变化');
      }
    }
    return { runId, evaluated };
  }
  function authorizeExecutionPermitInTransaction(input) {
    const { projectId, missionId, runId, run } = runContext(input);
    const existing = db.prepare(`SELECT id,status FROM budget_calls
      WHERE project_id=? AND mission_id=? AND run_id=? AND generation=? AND kind='execution'`)
      .get(projectId, missionId, runId, run.lease_generation);
    if (existing && ['reserved','admitted'].includes(existing.status)) {
      return { runId, existingCallId:existing.id, reserved:true };
    }
    ensureBaselines({ projectId, missionId, runId });
    const contract = normalizeBudgetContract(boundPolicy(run), { label:'run.budget' });
    const capabilities = Object.fromEntries(BUDGET_RESOURCES.map(resource =>
      [resource, { enforce:true, report:true, observable:true }]));
    const evaluated = evaluateForRun(run, requestedLedgerBounds(contract),
      input.shrinkable || {}, contract, capabilities);
    if (evaluated.reasons.length) {
      conflict('BUDGET_EXHAUSTED', '预算余额不足以发放执行许可', {
        scope:evaluated.reasons[0].layer, budget:evaluated.reasons[0].resource,
        limit:evaluated.reasons[0].limit, used:evaluated.reasons[0].confirmed,
        available:evaluated.reasons[0].available, reason:evaluated.reasons[0]
      });
    }
    validateRunBlockInTransaction(run, false);
    const reserved = reserveBudgetCallInTransaction({
      projectId, missionId, runId, kind:'execution',
      invocationId:`minimap-budget:${runId}:g${run.lease_generation}:direct-permit`,
      requested:requestedLedgerBounds(contract), shrinkable:input.shrinkable || {},
      contract, capability:{ budgetEnforcement:true }, provider:run.provider
    });
    return { runId, existingCallId:reserved.id, reserved:true, created:true };
  }
  function evaluateBudgetForRun(input) {
    return directTransaction(() => evaluateBudgetForRunInTransaction(input));
  }
  function evaluateBudgetForRunInTransaction(input) {
    const { projectId, missionId, runId, run } = runContext(input);
    ensureBaselines({ projectId, missionId, runId });
    const contract = normalizeBudgetContract(boundPolicy(run), { label:'run.budget' });
    const requested = requestedLedgerBounds(contract);
    const capabilities = Object.fromEntries(BUDGET_RESOURCES.map(resource =>
      [resource, { enforce:true, report:true, observable:true }]));
    return {
      runId, contract,
      ...evaluateForRun(run, requested, input.shrinkable || {}, contract, capabilities)
    };
  }
  function mapVerificationRound(row) {
    if (!row) return null;
    return {
      id:row.id, projectId:row.project_id, missionId:row.mission_id, runId:row.run_id,
      attempt:row.attempt, generation:row.generation,
      evidenceDigest:row.evidence_digest, verifierId:row.verifier_id, round:row.round,
      rerunReason:row.rerun_reason, status:row.status,
      result:parse(row.result_json, null), outcome:row.verified_outcome,
      resultReceipt:parse(row.result_receipt_json, null), callId:row.call_id,
      ownerActor:row.owner_actor, ownerIdempotencyKey:row.owner_idempotency_key,
      claimedAt:row.claimed_at, completedAt:row.completed_at, updatedAt:row.updated_at
    };
  }
  function claimVerificationRound(input) {
    return directTransaction(() => {
      const { projectId, missionId, runId, run } = runContext(input);
      const attempt = integer(input.attempt, 'attempt', 1);
      const generation = integer(input.generation, 'generation', 0);
      const evidenceDigest = text(input.evidenceDigest, 'evidenceDigest', 64);
      if (!/^[a-f0-9]{64}$/.test(evidenceDigest)) invalid('evidenceDigest 必须是 SHA-256');
      const verifierId = text(input.verifierId, 'verifierId', 256);
      const actor = text(input.actor, 'actor');
      const idempotencyKey = text(input.idempotencyKey, 'idempotencyKey');
      const rerunReason = input.rerunReason == null ? null
        : text(input.rerunReason, 'rerunReason', 1024);
      if (attempt !== run.attempt || generation !== run.lease_generation) {
        conflict('RUN_VERIFICATION_EVIDENCE_INVALID', '验证轮次与当前 Attempt/代际不一致');
      }
      const priorRows = db.prepare(`SELECT * FROM budget_verification_runs
        WHERE project_id=? AND mission_id=? AND run_id=? AND attempt=? AND generation=?
          AND evidence_digest=? AND verifier_id=? ORDER BY round`).all(
        projectId, missionId, runId, attempt, generation, evidenceDigest, verifierId);
      const prior = priorRows.at(-1) || null;
      if (!rerunReason && prior) {
        return { owner:false, round:mapVerificationRound(prior),
          inProgress:['claimed','running','uncertain'].includes(prior.status) };
      }
      if (rerunReason && (!prior || !['completed','rejected'].includes(prior.status))) {
        conflict('RUN_VERIFICATION_RECONCILIATION_REQUIRED',
          '前一轮验证尚未明确完成，不能通过新原因重复执行');
      }
      const roundNumber = prior ? Number(prior.round) + 1 : 1;
      let call = null;
      if (input.costly === true) {
        if (!input.requested || !input.contract || !input.capability) {
          conflict('VERIFIER_BUDGET_UPPER_BOUND_REQUIRED',
            '会产生成本的验证必须声明可证上界和执行器强制能力');
        }
        const invocationId = `minimap-budget:${runId}:a${attempt}:g${generation}`
          + `:verification:${verifierId}:r${roundNumber}`;
        call = reserveBudgetCallInTransaction({
          projectId, missionId, runId, invocationId, kind:'verification',
          requested:input.requested, shrinkable:input.shrinkable || {},
          contract:input.contract, capability:input.capability, provider:input.provider ?? null
        });
        if (call.status !== 'admitted') {
          call = admitBudgetCallInTransaction({ projectId, callId:call.id,
            invocationId:call.invocationId });
        }
      }
      const at = currentIso();
      const id = makeId('budget_verification', `${runId}:${attempt}:${generation}:${evidenceDigest}:${verifierId}:${roundNumber}`);
      const row = db.prepare(`INSERT INTO budget_verification_runs
        (id,project_id,mission_id,run_id,attempt,generation,evidence_digest,verifier_id,round,
         rerun_reason,status,result_json,verified_outcome,result_receipt_json,call_id,
         owner_actor,owner_idempotency_key,claimed_at,completed_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'claimed',NULL,NULL,NULL,?,?,?,?,NULL,?) RETURNING *`).get(
        id, projectId, missionId, runId, attempt, generation, evidenceDigest, verifierId,
        roundNumber, rerunReason, call?.id ?? null, actor, idempotencyKey, at, at);
      return { owner:true, round:mapVerificationRound(row), inProgress:false };
    });
  }
  function startVerificationRound(input) {
    return directTransaction(() => {
      const row = db.prepare(`SELECT * FROM budget_verification_runs WHERE id=?`).get(
        text(input.verificationRunId, 'verificationRunId'));
      if (!row) throw error(404, 'VERIFICATION_ROUND_NOT_FOUND', '验证轮次不存在');
      if (row.status === 'running') return mapVerificationRound(row);
      if (row.status !== 'claimed') conflict('RUN_VERIFICATION_ROUND_CONFLICT', '验证轮次已不再可开始');
      const at = currentIso();
      const updated = db.prepare(`UPDATE budget_verification_runs SET status='running',updated_at=?
        WHERE id=? AND status='claimed' RETURNING *`).get(at, row.id);
      if (!updated) conflict('RUN_VERIFICATION_ROUND_CONFLICT', '验证轮次状态已变化');
      return mapVerificationRound(updated);
    });
  }
  function storeVerificationResult(input) {
    return directTransaction(() => {
      const row = db.prepare(`SELECT * FROM budget_verification_runs WHERE id=?`).get(
        text(input.verificationRunId, 'verificationRunId'));
      if (!row) throw error(404, 'VERIFICATION_ROUND_NOT_FOUND', '验证轮次不存在');
      if (!['claimed','running'].includes(row.status)) {
        conflict('RUN_VERIFICATION_ROUND_CONFLICT', '验证轮次当前状态不能保存结果');
      }
      if (row.result_json) return mapVerificationRound(row);
      const at = currentIso();
      const updated = db.prepare(`UPDATE budget_verification_runs SET status='running',
        result_json=?,verified_outcome=?,updated_at=? WHERE id=? AND result_json IS NULL
        RETURNING *`).get(json(input.result), text(input.outcome, 'outcome', 64), at, row.id);
      return mapVerificationRound(updated || db.prepare(`SELECT * FROM budget_verification_runs
        WHERE id=?`).get(row.id));
    });
  }
  function completeVerificationRoundInTransaction(input) {
    const row = db.prepare(`SELECT * FROM budget_verification_runs WHERE id=?`).get(
      text(input.verificationRunId, 'verificationRunId'));
    if (!row) throw error(404, 'VERIFICATION_ROUND_NOT_FOUND', '验证轮次不存在');
    if (row.status === 'completed') return mapVerificationRound(row);
    if (!['claimed','running'].includes(row.status)) {
      conflict('RUN_VERIFICATION_ROUND_CONFLICT', '验证轮次当前状态不能完成');
    }
    const at = currentIso();
    const updated = db.prepare(`UPDATE budget_verification_runs SET status='completed',
      result_receipt_json=?,verified_outcome=?,completed_at=?,updated_at=?
      WHERE id=? RETURNING *`).get(json(input.receipt), input.outcome, at, at, row.id);
    return mapVerificationRound(updated);
  }
  function markVerificationUncertain(input) {
    return directTransaction(() => {
      const row = db.prepare(`SELECT * FROM budget_verification_runs WHERE id=?`).get(
        text(input.verificationRunId, 'verificationRunId'));
      if (!row) throw error(404, 'VERIFICATION_ROUND_NOT_FOUND', '验证轮次不存在');
      if (row.status === 'completed') return mapVerificationRound(row);
      const at = currentIso();
      const updated = db.prepare(`UPDATE budget_verification_runs SET status='uncertain',
        updated_at=? WHERE id=? RETURNING *`).get(at, row.id);
      return mapVerificationRound(updated);
    });
  }
  function markVerificationRejected(input) {
    return directTransaction(() => {
      const row = db.prepare(`SELECT * FROM budget_verification_runs WHERE id=?`).get(
        text(input.verificationRunId, 'verificationRunId'));
      if (!row) throw error(404, 'VERIFICATION_ROUND_NOT_FOUND', '验证轮次不存在');
      if (row.status === 'completed') return mapVerificationRound(row);
      const at = currentIso();
      const updated = db.prepare(`UPDATE budget_verification_runs SET status='rejected',
        updated_at=? WHERE id=? AND status IN ('claimed','running','uncertain') RETURNING *`)
        .get(at, row.id);
      return mapVerificationRound(updated || db.prepare(`SELECT * FROM budget_verification_runs
        WHERE id=?`).get(row.id));
    });
  }
  function listBudgetStops(input = {}) {
    const rows = db.prepare(`SELECT s.*,c.kind AS call_kind,c.logical_run_key,c.plan_id
      FROM budget_stop_intents s JOIN budget_calls c ON c.id=s.call_id
      WHERE (? IS NULL OR s.project_id=?) AND (? IS NULL OR s.mission_id=?)
      ORDER BY s.created_at,s.id`).all(
      input.projectId ?? null, input.projectId ?? null,
      input.missionId ?? null, input.missionId ?? null);
    return rows.map(row => ({
      id:row.id, projectId:row.project_id, missionId:row.mission_id,
      runId:row.run_id, callId:row.call_id, callKind:row.call_kind,
      generation:row.generation,
      reasons:parse(row.reasons_json, []), state:row.state, attempts:row.attempts,
      createdAt:row.created_at, updatedAt:row.updated_at
    }));
  }
  function markBudgetStopSent(input) {
    return directTransaction(() => {
      const row = db.prepare(`SELECT * FROM budget_stop_intents WHERE id=?`).get(
        text(input.intentId, 'intentId'));
      if (!row) throw error(404, 'BUDGET_STOP_NOT_FOUND', '预算停止意图不存在');
      if (row.state === 'confirmed' || row.attempts >= 3) return { intentId:row.id,
        state:row.state, attempts:row.attempts, replayed:true };
      if (!['pending','sent'].includes(row.state)) {
        conflict('BUDGET_STOP_NOT_RETRYABLE', '停止意图当前状态不能再次发送');
      }
      const at = currentIso();
      const updated = db.prepare(`UPDATE budget_stop_intents SET state='sent',
        attempts=attempts+1,updated_at=? WHERE id=? RETURNING *`).get(at, row.id);
      recordEvent({ projectId:row.project_id, missionId:row.mission_id,
        runId:row.run_id, callId:row.call_id, kind:'stop',
        reason:'已向原执行实例发送预算停止意图',
        payload:{ intentId:row.id, attempt:updated.attempts },
        dedupeKey:`stop-sent:${row.id}:${updated.attempts}` });
      return { intentId:row.id, state:'sent', attempts:updated.attempts, replayed:false };
    });
  }
  function acknowledgeBudgetStop(input) {
    return directTransaction(() => {
      const callId = text(input.callId, 'callId');
      const row = db.prepare(`SELECT * FROM budget_stop_intents WHERE call_id=?`).get(callId);
      if (!row) throw error(404, 'BUDGET_STOP_NOT_FOUND', '预算停止意图不存在');
      const state = input.confirmed === true ? 'confirmed' : 'unconfirmed';
      if (row.state === state) return { intentId:row.id, state, duplicate:true };
      const at = currentIso();
      db.prepare(`UPDATE budget_stop_intents SET state=?,updated_at=? WHERE id=?`)
        .run(state, at, row.id);
      recordEvent({ projectId:row.project_id, missionId:row.mission_id,
        runId:row.run_id, callId:row.call_id, kind:'stop',
        reason:input.confirmed === true ? '执行器确认预算停止' : '执行器尚未确认预算停止',
        payload:{ intentId:row.id, evidence:isJsonObject(input.evidence) ? input.evidence : {} },
        dedupeKey:`stop-ack:${row.id}:${state}` });
      return { intentId:row.id, state, duplicate:false };
    });
  }
  function runBudgetMaintenance() {
    const pending = db.prepare(`SELECT 1 AS found FROM budget_calls
      WHERE status IN ('reserved','admitted','uncertain') LIMIT 1`).get();
    if (!pending) return {
      checkedAt:currentIso(), dueCalls:0, recoveredReservations:[],
      createdOrExistingStops:[]
    };
    return directTransaction(() => runBudgetMaintenanceInTransaction());
  }
  function runBudgetMaintenanceInTransaction() {
      let at = currentIso();
      const activeCalls = db.prepare(`SELECT id,updated_at FROM budget_calls
        WHERE status IN ('reserved','admitted','uncertain')`).all();
      for (const active of activeCalls) at = laterIso(at, active.updated_at);
      for (const active of activeCalls) if (active.updated_at !== at) {
        db.prepare(`UPDATE budget_calls SET updated_at=? WHERE id=?`).run(at, active.id);
      }
      const recoveredReservations = [];
      const reserved = db.prepare(`SELECT * FROM budget_calls
        WHERE status='reserved' AND possible_external_action=0
        ORDER BY created_at,id`).all();
      for (const call of reserved) {
        const run = call.run_id ? db.prepare(`SELECT * FROM agent_runs WHERE id=?`).get(call.run_id) : null;
        const dispatch = call.run_id ? db.prepare(`SELECT status FROM run_dispatches WHERE run_id=?`)
          .get(call.run_id) : null;
        const stillHeld = run && run.state === 'dispatching'
          && run.lease_generation === call.generation && run.lease_owner
          && run.lease_expires_at && run.lease_expires_at > at
          && ['claimed','starting'].includes(dispatch?.status);
        if (stillHeld) continue;
        db.prepare(`UPDATE budget_calls SET status='released',ended_at=?,version=version+1,
          updated_at=? WHERE id=? AND status='reserved'`).run(at, at, call.id);
        db.prepare(`UPDATE budget_allocations SET reserved_amount=0,status='released',updated_at=?
          WHERE call_id=? AND status='reserved'`).run(at, call.id);
        recordEvent({ projectId:call.project_id, missionId:call.mission_id,
          runId:call.run_id, callId:call.id, kind:'recovery',
          reason:'重启恢复确认调用尚未取得可能发出的执行准入，释放未用占额',
          payload:{ possibleExternalAction:false },
          dedupeKey:'call-recovered-unadmitted:' + call.id });
        recoveredReservations.push(call.id);
      }
      const due = db.prepare(`SELECT * FROM budget_calls
        WHERE deadline_at IS NOT NULL AND status IN ('admitted','uncertain')
        ORDER BY deadline_at,id`).all().map(call => {
          const paused = db.prepare(`SELECT paused_at FROM budget_execution_intervals
            WHERE call_id=? AND state='paused'`).get(call.id);
          return { call, deadline:callDeadline(call, at, paused?.paused_at ?? null) };
        }).filter(item => item.deadline.expired).map(item => ({
          ...item.call, deadline_kind:item.deadline.kind,
          deadline_at:item.deadline.deadlineAt
        }));
      const stops = [];
      for (const call of due) {
        const timedOut = call.deadline_kind === 'execution_timeout';
        const reason = { code:timedOut ? 'execution_timeout' : 'budget_time_exhausted',
          deadlineAt:call.deadline_at };
        const existing = db.prepare(`SELECT * FROM budget_stop_intents WHERE call_id=?`).get(call.id);
        if (!existing) stops.push(createStopIntent({ call, reason }));
        if (call.run_id) {
          const run = db.prepare(`SELECT * FROM agent_runs WHERE id=?`).get(call.run_id);
          if (run) upsertBlock({ run, kind:'hard_limit', callId:call.id,
            reasons:[{ layer:'time', resource:'wall_time_ms',
              reason:timedOut ? 'execution_timeout' : 'deadline_reached',
              deadlineAt:call.deadline_at }] });
        }
      }
      return { checkedAt:at, dueCalls:due.length, recoveredReservations,
        createdOrExistingStops:stops.map(row => ({ intentId:row.id, callId:row.call_id })) };
  }
  function initializeBudgetLimit(input) {
    return directTransaction(() => {
      const projectId = text(input.projectId, 'projectId');
      const actor = text(input.actor, 'actor');
      requireGovernance(projectId, actor);
      const scopeKind = input.scopeKind;
      if (!['project','mission','workstream'].includes(scopeKind)) invalid('scopeKind 无效');
      const missionId = scopeKind === 'project' ? null : text(input.missionId, 'missionId');
      if (missionId) scopeMission(projectId, missionId);
      const scopeId = scopeKind === 'project' ? projectId
        : scopeKind === 'mission' ? missionId : text(input.scopeId, 'scopeId');
      const resource = ledgerTarget(input.resource);
      const value = targetValue(input.resource, input.targetValue);
      if (loadLimit(projectId, missionId, scopeKind, scopeId, resource)) {
        conflict('BUDGET_LIMIT_ALREADY_CONFIGURED', '该层该资源已经有初始限额');
      }
      const at = currentIso();
      const row = insertLimitVersion({ projectId, missionId, scopeKind, scopeId, resource,
        enforcement:'hard', value, initial:true, reason:text(input.reason, 'reason', 4096),
        authorizedBy:actor, source:'initial_configuration',
        currency:optionalText(input.currency, 'currency', 64), contractVersion:3 });
      recordEvent({ projectId, missionId, scopeKind, scopeId, resource,
        kind:'adjustment', limitVersion:1, reason:row.reason,
        payload:{ initial:true, targetValue:value, authorizedBy:actor },
        dedupeKey:'initial-limit:' + row.id });
      return { configVersion:1, createdAt:at,
        limit:{ ...resourceView(projectId, missionId, scopeKind, scopeId, resource, row) } };
    });
  }
  function getBudgetStatus(input) {
    return directTransaction(() => {
      const projectId = text(input.projectId, 'projectId');
      const missionId = optionalText(input.missionId, 'missionId');
      const runId = optionalText(input.runId, 'runId');
      if (missionId) scopeMission(projectId, missionId);
      ensureBaselines({ projectId, missionId, runId });
      const layers = [scopeStatus(projectId, null, 'project', projectId)];
      if (missionId) layers.push(scopeStatus(projectId, missionId, 'mission', missionId));
      if (runId) {
        const { run } = runContext({ projectId, missionId, runId });
        layers.push(scopeStatus(projectId, missionId, 'workstream', workstreamKey(run)));
      }
      const calls = db.prepare(`SELECT * FROM budget_calls WHERE project_id=?
        AND (? IS NULL OR mission_id IS ?) AND (? IS NULL OR run_id IS ?)
        ORDER BY created_at,id LIMIT 500`).all(
        projectId, missionId, missionId, runId, runId).map(decodeCall);
      const events = db.prepare(`SELECT * FROM budget_events WHERE project_id=?
        AND (? IS NULL OR mission_id IS ?) ORDER BY created_at,id LIMIT 500`).all(
        projectId, missionId, missionId).map(row => ({
          id:row.id, projectId:row.project_id, missionId:row.mission_id,
          scopeKind:row.scope_kind, scopeId:row.scope_id, resource:row.resource,
          callId:row.call_id, runId:row.run_id, kind:row.kind,
          threshold:row.threshold, limitVersion:row.limit_version,
          reason:row.reason, payload:parse(row.payload_json, {}), createdAt:row.created_at
        }));
      const blocks = db.prepare(`SELECT * FROM budget_blocks WHERE project_id=?
        AND (? IS NULL OR mission_id=?) AND state='active'
        ORDER BY created_at,id`).all(projectId, missionId, missionId).map(row => ({
          id:row.id, missionId:row.mission_id, runId:row.run_id,
          logicalRunKey:row.logical_run_key, kind:row.kind, state:row.state,
          continuationRequired:row.continuation_required === 1,
          continuationDecisionId:row.continuation_decision_id,
          reasons:parse(row.reasons_json, []), updatedAt:row.updated_at
        }));
      return { projectId, missionId, runId, generatedAt:currentIso(), layers, calls, events, blocks };
    });
  }
  function getBudgetCapabilities(input) {
    return directTransaction(() => {
      const { projectId, missionId, runId, run } = runContext(input);
      ensureBaselines({ projectId, missionId, runId });
      const contract = normalizeBudgetContract(input.contract || boundPolicy(run),
        { label:'run.budget' });
      const capabilities = adapterCapabilities(input.capability || {});
      const snapshot = parse(run.profile_snapshot_json, {});
      const requirements = [];
      const resourceViews = {};
      const layers = [
        scopeStatus(projectId, null, 'project', projectId),
        scopeStatus(projectId, missionId, 'mission', missionId),
        scopeStatus(projectId, missionId, 'workstream', workstreamKey(run))
      ];
      for (const resource of BUDGET_RESOURCES) {
        const ledger = ledgerResource(resource);
        const entry = contract.resources[resource];
        const capability = capabilities[resource];
        const layerStates = layers.map(layer => ({
          scopeKind:layer.scopeKind, scopeId:layer.scopeId,
          ...layer.resources[ledger]
        }));
        const ancestorHard = layerStates.some(layer => layer.enforcement === 'hard');
        const hard = entry.enforcement === 'hard' || ancestorHard;
        const upperBoundPresent = entry.enforcement === 'hard';
        const enforceable = !hard || (upperBoundPresent && capability.enforce === true);
        if (hard && !upperBoundPresent) requirements.push({
          resource, reason:'lower_contract_does_not_bound_ancestor_hard_limit',
          hardLayers:layerStates.filter(layer => layer.enforcement === 'hard')
        });
        else if (hard && !capability.enforce) requirements.push({
          resource, reason:'adapter_budget_enforcement_missing', capability
        });
        resourceViews[resource] = {
          selectedMode:entry.enforcement,
          observable:capability.observable === true || capability.report === true,
          enforceable, upperBoundPresent, shrinkable:capability.shrinkable !== false,
          capability, layers:layerStates,
          selectionExplicit:contract.schema_version === 3
        };
      }
      return {
        projectId, missionId, runId, queriedAt:currentIso(),
        contract, capabilityVersion:capabilities.tokens.version
          || input.capability?.budgetCapabilities?.version || 'adapter-budget-capabilities-v1',
        runtimeCapabilityVersion:snapshot.runtime_capability_version ?? null,
        resources:resourceViews, requirements,
        policyCompatible:requirements.length === 0,
        selectedMode:contract.mode,
        options:requirements.length
          ? ['change_executor','adjust_budget','select_alternative_budget_mode']
          : ['launch_or_queue']
      };
    });
  }
  function getBudgetCall(input) {
    const row = db.prepare(`SELECT * FROM budget_calls WHERE id=? AND project_id=?`).get(
      text(input.callId, 'callId'), text(input.projectId, 'projectId'));
    return decodeCall(row);
  }
  function getBudgetCallByInvocation(input) {
    const row = db.prepare(`SELECT * FROM budget_calls WHERE project_id=? AND invocation_id=?`).get(
      text(input.projectId, 'projectId'), text(input.invocationId, 'invocationId', 512));
    return decodeCall(row);
  }
  function listBudgetEvents(input) {
    return getBudgetStatus(input).events.filter(event =>
      !input.kind || event.kind === input.kind);
  }
  return {
    getBudgetStatus, getBudgetCapabilities, initializeBudgetLimit,
    reserveBudgetCall, reserveBudgetCallInTransaction, admitBudgetCall,
    admitBudgetCallInTransaction, reserveAndAdmitBudgetCall,
    admitReservedExecutionCall,
    authorizeBudgetCallResume,
    recordBudgetUsage, recordBudgetUsageInTransaction, settleBudgetCall, releaseBudgetCall,
    recordWorkerUsageInTransaction,
    pauseBudgetTime, resumeBudgetTime,
    beginBudgetAdjustment, resolveBudgetAdjustment,
    beginBudgetContinuation, resolveBudgetContinuation,
    assertBudgetRunForClaim, assertBudgetRunForClaimInTransaction,
    assertBudgetRunAvailableReadOnly,
    authorizeExecutionPermitInTransaction,
    evaluateBudgetForRun, evaluateBudgetForRunInTransaction,
    listBudgetStops, markBudgetStopSent, acknowledgeBudgetStop, runBudgetMaintenance,
    getBudgetCall, getBudgetCallByInvocation, listBudgetEvents
    , claimVerificationRound, startVerificationRound, storeVerificationResult,
    completeVerificationRoundInTransaction, markVerificationUncertain,
    markVerificationRejected
  };
}
