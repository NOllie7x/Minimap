import { canonicalJson, isJsonObject } from './mission-domain.js';
import { snapshotForRun } from './runtime-catalog.js';
import { createDispatchRepository } from './dispatch-repository.js';
import { validateRelativeAgentPath } from './security-policy.js';

const RUN_TYPES = new Set(['planner', 'reviewer', 'execution', 'integration', 'synthesis', 'verification']);
const MAX = Number.MAX_SAFE_INTEGER;
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;
const RESERVED_WORKER_EVENT_TYPES = new Set([
  'run.created', 'run.queued', 'run.lease_claimed', 'run.launch_requested', 'run.started',
  'run.execution_policy_bound', 'run.identity_bound', 'run.completion_requested',
  'run.waiting_input', 'run.input_delivery_requested', 'run.input_delivered',
  'run.failure_policy_evaluated', 'run.attempt_retried',
  'run.verified', 'run.verification_failed',
  'executor.exited', 'run.recovery_required', 'run.retired', 'run.launch_failed',
  'run.preflight_failed',
  'run.provider_rate_limit_observed', 'run.rate_limited',
  'run.cancel.requested', 'run.cancel.confirmed', 'run.cancelled', 'artifact.created',
  'artifact.verification_recorded', 'human_decision.requested', 'human_decision.resolved',
  'run.worktree_ready', 'run.read_only_access_bound', 'run.workspace_snapshot_recorded',
  'run.workspace_snapshot_verified', 'run.workspace_observation_recorded',
  'run.workspace_snapshot_failed', 'worktree.cleaned',
  'scheduler.provider_rate_limit'
]);

function fail(status, code, message, details = {}) {
  throw Object.assign(new Error(message), { status, code, details });
}

function invalid(message) {
  fail(400, 'INVALID_EXECUTION_INPUT', message);
}

function text(value, field, max = Infinity) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')
      || !value.isWellFormed() || value.length > max) invalid(field + ' 必须是有效的非空文本');
  return value;
}

function optional(value, field, max) {
  return value == null ? null : text(value, field, max);
}

function integer(value, field, min = 1, max = MAX) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(field + ' 超出整数范围');
  return value;
}

function encode(value, field) {
  if (!isJsonObject(value)) invalid(field + ' 必须是 JSON 对象');
  let result;
  try { result = canonicalJson(value); }
  catch { invalid(field + ' 不是有效的 JSON'); }
  if (Buffer.byteLength(result) > 65536) invalid(field + ' 超过 64 KiB');
  return result;
}

function decode(row) {
  if (!row) return null;
  const result = {};
  for (const [column, value] of Object.entries(row)) {
    const name = column.replace(/_json$/, '').replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    result[name] = column.endsWith('_json') && value !== null ? JSON.parse(value) : value;
  }
  return result;
}

function pageSize(input) {
  return integer(input.limit === undefined ? 50 : input.limit, 'limit', 1, 200);
}

// Only internal column lists reach SQL. Callers supply values, never identifiers.
export function createExecutionRepository({
  database: db, currentTime, runTransaction, requireMission, getAgentProfile, getApprovedMissionPlan,
  generatedId, budget = null, snapshotForRun: buildRunSnapshot = snapshotForRun
}) {
  function scope(input, fields) {
    if (!isJsonObject(input)) invalid('必须提供参数对象');
    const projectId = text(input.projectId, 'projectId');
    const missionId = text(input.missionId, 'missionId');
    if (fields) {
      const allowed = new Set(['projectId', 'missionId', ...fields.split(' ')]);
      for (const key of Object.keys(input)) if (!allowed.has(key)) invalid('不支持的字段 ' + key);
    }
    requireMission(projectId, missionId);
    return [projectId, missionId];
  }

  function insert(table, row) {
    const keys = Object.keys(row);
    const sql = 'INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES ('
      + keys.map(() => '?').join(',') + ') RETURNING *';
    const result = db.prepare(sql).get(...Object.values(row));
    if (!result) fail(409, 'EXECUTION_WRITE_FAILED', '写入没有产生记录');
    return decode(result);
  }

  function scopedRow(table, ids, id) {
    return db.prepare('SELECT * FROM ' + table + ' WHERE project_id=? AND mission_id=? AND id=?')
      .get(...ids, text(id, 'id'));
  }

  function requireRun(ids, id) {
    const row = scopedRow('agent_runs', ids, id);
    if (!row) fail(404, 'RUN_NOT_FOUND', '当前 Mission 下不存在该 Run');
    return row;
  }

  function taskFor(ids, taskId) {
    const task = db.prepare(`SELECT source_plan_id FROM tasks
      WHERE project_id=? AND mission_id=? AND id=?`).get(...ids, text(taskId, 'taskId'));
    if (!task) fail(404, 'TASK_NOT_FOUND', '当前 Mission 下不存在该 Task');
    return task;
  }

  function allocate(sql, params, code) {
    const last = db.prepare(sql).get(...params).last ?? 0;
    if (last >= MAX) fail(409, code, '已达到安全整数上限');
    return last + 1;
  }

  function appendRunEvent(input, workerReplay = false) {
    const ids = scope(input, 'id runId runtimeAgentId type source sourceRuntime summary payload requestId');
    const id = text(generatedId('event', input.id), 'id');
    const runId = optional(input.runId, 'runId');
    const runtimeAgentId = optional(input.runtimeAgentId, 'runtimeAgentId');
    if (runId) requireRun(ids, runId);
    if (runtimeAgentId && !runId) invalid('Runtime 子 Agent 必须绑定 Run');
    const summary = text(input.summary, 'summary');
    if (Buffer.byteLength(summary) > 4096) invalid('summary 超过 4096 字节');
    const type = text(input.type, 'type', 128);
    if (workerReplay && (RESERVED_WORKER_EVENT_TYPES.has(type)
        || type.startsWith('mission.')
        || type.startsWith('plan.')
        || type.startsWith('human_decision.')
        || !/^[a-z][a-z0-9_.-]{0,127}$/.test(type))) {
      invalid('Worker 或 Adapter 不能写入服务端生命周期事件或非法事件类型');
    }
    const fact = {
      project_id: ids[0], mission_id: ids[1], run_id: runId, runtime_agent_id: runtimeAgentId,
      type, source: text(input.source, 'source', 64),
      source_runtime: optional(input.sourceRuntime, 'sourceRuntime', 128), summary,
      payload_json: encode(input.payload === undefined ? {} : input.payload, 'payload'),
      request_id: optional(input.requestId, 'requestId')
    };
    const prior = db.prepare('SELECT * FROM run_events WHERE id=?').get(id);
    if (prior) {
      if (!Object.keys(fact).every(key => {
        if (workerReplay && key === 'request_id') return true;
        if (key === 'payload_json') return canonicalJson(JSON.parse(prior[key])) === fact[key];
        return prior[key] === fact[key];
      })) {
        fail(409, 'EVENT_ID_CONFLICT', '事件 ID 已用于其他事实');
      }
      return decode(prior);
    }
    const sequence = allocate('SELECT MAX(sequence) AS last FROM run_events WHERE mission_id=?',
      [ids[1]], 'EVENT_SEQUENCE_EXHAUSTED');
    return insert('run_events', { id, ...fact, sequence, created_at: currentTime() });
  }

  function record(input, runId, type, summary, payload) {
    appendRunEvent({
      projectId: input.projectId, missionId: input.missionId, runId, type, summary, payload,
      source: 'server', requestId: input.requestId
    });
  }

  function createAgentRun(input) {
    const ids = scope(input, 'id runType taskId planId agentProfileId expectedProfileVersion logicalRunKey workspaceMode requestId');
    const id = text(generatedId('run', input.id), 'id');
    const runType = input.runType;
    if (!RUN_TYPES.has(runType)) invalid('未知 Run 类型');
    const taskId = optional(input.taskId, 'taskId');
    const task = taskId ? taskFor(ids, taskId) : null;
    const planId = optional(input.planId, 'planId') ?? task?.source_plan_id ?? null;
    if (task && task.source_plan_id !== planId) fail(409, 'RUN_PLAN_MISMATCH', 'Task 与 Plan 不匹配');
    let key;
    if (runType === 'execution') {
      if (!task) invalid('执行 Run 必须绑定 Task');
      const approved = getApprovedMissionPlan(...ids);
      if (!approved || approved.id !== planId) fail(409, 'RUN_PLAN_NOT_APPROVED', '执行需要当前已批准的来源 Plan');
      key = text('workstream:' + taskId, 'logicalRunKey', 256);
      if (input.logicalRunKey !== undefined && input.logicalRunKey !== key) invalid('执行身份由 Task 决定');
    } else {
      if (planId && !scopedRow('mission_plans', ids, planId)) fail(404, 'PLAN_NOT_FOUND', '当前 Mission 下不存在该 Plan');
      key = text(input.logicalRunKey, 'logicalRunKey', 256);
      if (!key.startsWith(runType + ':') || !key.slice(runType.length + 1).trim()) invalid('逻辑身份与 Run 类型不符');
    }
    const profile = getAgentProfile(ids[0], text(input.agentProfileId, 'agentProfileId'));
    if (!profile) fail(404, 'AGENT_PROFILE_NOT_FOUND', '该项目没有此 Agent');
    if (profile.status !== 'active') fail(409, 'PROFILE_INACTIVE', '该 Agent 不可用');
    if (integer(input.expectedProfileVersion, 'expectedProfileVersion') !== profile.version) {
      fail(409, 'PROFILE_VERSION_CONFLICT', 'Agent 配置已更新');
    }
    if (db.prepare('SELECT 1 FROM agent_runs WHERE id=?').get(id)) fail(409, 'RUN_ID_CONFLICT', 'Run ID 已使用');
    const mode = input.workspaceMode ?? (runType === 'execution' ? 'write' : runType === 'integration' ? 'integration' : 'read_only');
    if (!['read_only', 'write', 'integration'].includes(mode)) invalid('未知工作区模式');
    const attempt = allocate(`SELECT MAX(attempt) AS last FROM agent_runs
      WHERE mission_id=? AND logical_run_key=?`, [ids[1], key], 'RUN_ATTEMPT_EXHAUSTED');
    const now = currentTime();
    const run = insert('agent_runs', {
      id, project_id: ids[0], mission_id: ids[1], task_id: taskId, plan_id: planId,
      agent_profile_id: profile.id, run_type: runType, logical_run_key: key, attempt,
      provider: profile.provider, executor_type: profile.executorType, model: profile.model,
      reasoning_level: profile.reasoningLevel, agent_profile_version: profile.version,
      profile_snapshot_json: encode(buildRunSnapshot(profile), 'profileSnapshot'),
      workspace_mode: mode, created_at: now, updated_at: now
    });
    record(input, id, 'run.created', '创建执行记录', { runType, attempt, logicalRunKey: key });
    return run;
  }

  function bindRunWorkspace(input) {
    const ids = scope(input, 'runId expectedVersion worktreePath branch baseCommit requestId');
    const run = requireRun(ids, input.runId);
    const path = text(input.worktreePath, 'worktreePath');
    const branch = optional(input.branch, 'branch');
    const base = text(input.baseCommit, 'baseCommit');
    if (run.workspace_mode !== 'read_only' && !branch) invalid('可写工作区必须提供分支');
    const version = integer(input.expectedVersion, 'expectedVersion', 1, MAX - 1);
    if (db.prepare('SELECT 1 FROM agent_runs WHERE worktree_path=? OR branch=?').get(path, branch)) {
      fail(409, 'WORKSPACE_CONFLICT', '工作区或分支已绑定');
    }
    const updated = db.prepare(`UPDATE agent_runs SET worktree_path=?, branch=?, base_commit=?,
      updated_at=?, version=version+1 WHERE project_id=? AND mission_id=? AND id=? AND version=?
      AND state IN ('pending','dispatching') AND worktree_path IS NULL
      AND (base_commit IS NULL OR base_commit=?) RETURNING *`)
      .get(path, branch, base, currentTime(), ...ids, run.id, version, base);
    if (!updated) fail(409, 'RUN_VERSION_CONFLICT', 'Run 状态、版本或工作区已变化');
    record(input, run.id, 'run.workspace_bound', '记录工作区绑定', { branch, baseCommit: base });
    return decode(updated);
  }

  function createArtifact(input, workerReplay = false) {
    const ids = scope(input, 'id runId artifactType name storageKind storageRef checksum sizeBytes mimeType commitId metadata createdBy requestId');
    const id = text(generatedId('artifact', input.id), 'id');
    const runId = optional(input.runId, 'runId');
    if (runId) requireRun(ids, runId);
    const ref = text(input.storageRef, 'storageRef', 2048);
    const kind = input.storageKind ?? 'relative_path';
    if (!['relative_path', 'opaque_ref'].includes(kind)) invalid('未知存储类型');
    if (kind === 'relative_path') {
      try { validateRelativeAgentPath(ref, 'storageRef'); }
      catch { invalid('请提供受管目录内的相对路径'); }
    }
    if (!/^[a-f0-9]{64}$/.test(text(input.checksum, 'checksum'))) invalid('摘要格式错误');
    const fact = {
      id, project_id: ids[0], mission_id: ids[1], run_id: runId,
      artifact_type: text(input.artifactType, 'artifactType', 64), name: text(input.name, 'name', 256),
      storage_kind: kind, storage_ref: ref, checksum: input.checksum,
      size_bytes: integer(input.sizeBytes, 'sizeBytes', 0, MAX_ARTIFACT_BYTES),
      mime_type: optional(input.mimeType, 'mimeType', 255),
      commit_id: optional(input.commitId, 'commitId'),
      metadata_json: encode(input.metadata === undefined ? {} : input.metadata, 'metadata'),
      created_by: text(input.createdBy, 'createdBy')
    };
    const prior = db.prepare('SELECT * FROM artifacts WHERE id=?').get(id);
    if (prior) {
      // Verification can advance between retries. Compare immutable content only.
      if (workerReplay && Object.keys(fact).every(key => key === 'metadata_json'
        ? canonicalJson(JSON.parse(prior[key])) === fact[key] : prior[key] === fact[key])) {
        return decode(prior);
      }
      fail(409, 'ARTIFACT_ID_CONFLICT', '产物 ID 已使用');
    }
    const artifact = insert('artifacts', { ...fact, created_at: currentTime() });
    record(input, runId, 'artifact.created', '记录产物元数据', { artifactId: id, artifactType: artifact.artifactType });
    return artifact;
  }

  function recordArtifactVerification(input) {
    const ids = scope(input, 'artifactId expectedStatus expectedVerifiedAt outcome result requestId');
    const artifact = scopedRow('artifacts', ids, input.artifactId);
    if (!artifact) fail(404, 'ARTIFACT_NOT_FOUND', '当前 Mission 下不存在该产物');
    if (!['verified','failed'].includes(input.outcome)) invalid('未知验证结果');
    if (!['pending','verified','failed'].includes(input.expectedStatus)) invalid('缺少有效的预期验证状态');
    const before = input.expectedStatus === 'pending' ? null : text(input.expectedVerifiedAt, 'expectedVerifiedAt');
    if (before === null && input.expectedVerifiedAt != null) invalid('待验证产物没有验证时间');
    const now = currentTime();
    const result = encode(input.result, 'result');
    // The v10 table has no version column. Require a strictly newer timestamp on re-verification.
    const updated = db.prepare(`UPDATE artifacts SET verification_status=?, verified_at=?, verification_result_json=?
      WHERE project_id=? AND mission_id=? AND id=? AND verification_status=? AND verified_at IS ?
        AND (verified_at IS NULL OR verified_at < ?) RETURNING *`)
      .get(input.outcome, now, result, ...ids, artifact.id, input.expectedStatus, before, now);
    if (!updated) fail(409, 'ARTIFACT_VERIFICATION_CONFLICT', '验证状态已变化或时钟未前进');
    record(input, artifact.run_id, 'artifact.verification_recorded', '记录产物验证结果',
      { artifactId: artifact.id, outcome: input.outcome });
    return decode(updated);
  }

  function listRunEventsAfterCursor(input) {
    const ids = scope(input, 'runId type cursor limit');
    const cursor = integer(input.cursor === undefined ? 0 : input.cursor, 'cursor', 0);
    const args = [...ids, cursor];
    let sql = 'SELECT * FROM run_events WHERE project_id=? AND mission_id=? AND sequence>?';
    if (input.runId !== undefined) {
      if (input.runId !== null) requireRun(ids, input.runId);
      sql += ' AND run_id IS ?';
      args.push(input.runId);
    }
    if (input.type !== undefined) {
      sql += ' AND type=?';
      args.push(text(input.type, 'type', 128));
    }
    return db.prepare(sql + ' ORDER BY sequence LIMIT ?').all(...args, pageSize(input)).map(decode);
  }

  function getRunEvent(input) {
    const ids = scope(input, 'id');
    const row = db.prepare(`SELECT * FROM run_events
      WHERE project_id=? AND mission_id=? AND id=?`).get(...ids, text(input.id, 'id'));
    return row ? decode(row) : null;
  }

  function getLatestAdapterSequence(input) {
    const ids = scope(input, 'runId');
    const runId = text(input.runId, 'runId');
    requireRun(ids, runId);
    const row = db.prepare(`SELECT COALESCE(MAX(
      CASE WHEN typeof(json_extract(payload_json, '$.adapter_sequence')) = 'integer'
        THEN json_extract(payload_json, '$.adapter_sequence') END
    ), 0) AS last FROM run_events WHERE project_id=? AND mission_id=? AND run_id=?`)
      .get(...ids, runId);
    return row?.last ?? 0;
  }

  function getMissionBudgetUsage(input) {
    const ids = scope(input, '');
    if (budget) {
      const status = budget.getBudgetStatus({ projectId:ids[0], missionId:ids[1] });
      const mission = status.layers.find(layer => layer.scopeKind === 'mission');
      return {
        tokens:mission?.resources.tokens.confirmed ?? 0,
        costMicros:mission?.resources.cost_micros.confirmed ?? 0,
        wallTimeSeconds:(mission?.resources.wall_time_ms.confirmed ?? 0) / 1000,
        turns:mission?.resources.turns.confirmed ?? 0,
        toolCalls:mission?.resources.tool_calls.confirmed ?? 0
      };
    }
    const rows = db.prepare(`SELECT run_id,payload_json FROM run_events
      WHERE project_id=? AND mission_id=? AND type='run.usage'
      ORDER BY run_id,sequence`).all(...ids);
    const latest = new Map();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json);
        const usage = parsed?.usage;
        if (!isJsonObject(usage)) continue;
        const clean = {};
        for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns']) {
          const value = usage[field];
          clean[field] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
        }
        latest.set(row.run_id, clean);
      } catch {
        // Corrupt legacy usage events are ignored and never grant extra budget.
      }
    }
    const total = { tokens: 0, costMicros: 0, wallTimeSeconds: 0, turns: 0 };
    for (const usage of latest.values()) {
      total.tokens += usage.tokens;
      total.costMicros += usage.cost_micros;
      total.wallTimeSeconds += usage.wall_time_seconds;
      total.turns += usage.turns;
    }
    return total;
  }

  // Security rejections are recorded outside the denied business transaction.
  // Failure to write this audit is handled by the caller without turning a
  // denial into an allow.
  function auditSecurityDenial(input) {
    return runTransaction(() => {
      const ids = scope(input, 'action reason runId generation resource');
      const action = text(input.action, 'action', 128);
      const reason = text(input.reason, 'reason', 128);
      const runId = optional(input.runId, 'runId', 256);
      const generation = input.generation == null
        ? null
        : integer(input.generation, 'generation', 0);
      const resource = optional(input.resource, 'resource', 512);
      return appendRunEvent({
        projectId: ids[0], missionId: ids[1], runId: null, type: 'security.permission_denied',
        source: 'security', summary: '拒绝越权的 Mission Run 操作',
        payload: { action, reason, runId, generation, resource }
      });
    });
  }

  function listByCreation(input, table) {
    const runs = table === 'agent_runs';
    const ids = scope(input, runs ? 'taskId state after limit' : 'runId artifactType after limit');
    let sql = 'SELECT * FROM ' + table + ' WHERE project_id=? AND mission_id=?';
    const args = [...ids];
    if (runs && input.taskId !== undefined) {
      if (input.taskId !== null) taskFor(ids, input.taskId);
      sql += ' AND task_id IS ?';
      args.push(input.taskId);
    }
    if (!runs && input.runId !== undefined) {
      if (input.runId !== null) requireRun(ids, input.runId);
      sql += ' AND run_id IS ?';
      args.push(input.runId);
    }
    const filter = runs ? input.state : input.artifactType;
    if (filter !== undefined) {
      sql += runs ? ' AND state=?' : ' AND artifact_type=?';
      args.push(text(filter, 'filter', 64));
    }
    if (input.after !== undefined) {
      const anchor = scopedRow(table, ids, input.after);
      if (!anchor) invalid('无效的分页游标');
      sql += ' AND (created_at,id) > (?,?)';
      args.push(anchor.created_at, anchor.id);
    }
    return db.prepare(sql + ' ORDER BY created_at,id LIMIT ?').all(...args, pageSize(input)).map(decode);
  }

  function listRunAttempts(input) {
    const ids = scope(input, 'logicalRunKey afterAttempt limit');
    return db.prepare(`SELECT * FROM agent_runs WHERE project_id=? AND mission_id=? AND logical_run_key=?
      AND attempt>? ORDER BY attempt LIMIT ?`).all(...ids, text(input.logicalRunKey, 'logicalRunKey', 256),
      integer(input.afterAttempt ?? 0, 'afterAttempt', 0), pageSize(input)).map(decode);
  }

  // Run synchronously under the existing UnitOfWork write lock. Each statement is
  // visible to the next one, including event allocation and read-after-write.
  function beforeDispatch(write) {
    return input => {
      if (typeof input?.runId === 'string' && typeof input.projectId === 'string' && typeof input.missionId === 'string' &&
          db.prepare('SELECT 1 FROM run_dispatches WHERE run_id=? AND project_id=? AND mission_id=?')
            .get(input.runId, input.projectId, input.missionId)) {
        fail(409, 'RUN_LEASE_REQUIRED', '已派发的 Run 必须通过受租约保护的执行入口写入');
      }
      return write(input);
    };
  }
  const writes = {
    createAgentRun, recordArtifactVerification,
    bindRunWorkspace: beforeDispatch(bindRunWorkspace),
    appendRunEvent: beforeDispatch(appendRunEvent),
    createArtifact: beforeDispatch(createArtifact)
  };
  function withExecutionTransaction(work) {
    if (typeof work !== 'function') invalid('必须提供同步事务函数');
    return runTransaction(() => {
      let active = true;
      let failure;
      const tx = Object.fromEntries(Object.entries(writes).map(([name, write]) => [name, input => {
        if (!active) invalid('事务已结束');
        if (failure) throw failure.error;
        try { return write(input); }
        catch (error) { failure = { error }; throw error; }
      }]));
      try {
        const result = work(tx);
        if (typeof result?.then === 'function') {
          Promise.resolve(result).catch(() => {});
          invalid('写事务不允许异步回调');
        }
        if (failure) throw failure.error;
        return result;
      } finally {
        active = false;
      }
    });
  }

  return {
    ...createDispatchRepository({
      db, currentTime, runTransaction, scope, requireRun, text, integer, fail, generatedId,
      createAgentRun, appendRunEvent, createArtifact, getApprovedMissionPlan, budget
    }),
    ...Object.fromEntries(Object.keys(writes).map(name => [name, input =>
      withExecutionTransaction(tx => tx[name](input))])),
    withExecutionTransaction,
    getAgentRun: input => decode(scopedRow('agent_runs', scope(input, 'id'), input.id)),
    listMissionRuns: input => listByCreation(input, 'agent_runs'),
    listRunAttempts,
    listRunEventsAfterCursor,
    getRunEvent,
    getLatestAdapterSequence,
    getMissionBudgetUsage,
    auditSecurityDenial,
    getArtifact: input => decode(scopedRow('artifacts', scope(input, 'id'), input.id)),
    listMissionArtifacts: input => listByCreation(input, 'artifacts'),
    listRunArtifacts(input) {
      text(input?.runId, 'runId');
      return listByCreation(input, 'artifacts');
    }
  };
}
