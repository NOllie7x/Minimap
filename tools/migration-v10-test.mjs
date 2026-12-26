import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';
import { buildAgentProfileSnapshot, canonicalJson } from '../server/mission-domain.js';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const T0 = '2026-12-26T00:00:00.000Z';
const T1 = '2026-12-26T01:00:00.000Z';
const T2 = '2026-12-26T02:00:00.000Z';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const MAX_SAFE_INTEGER = 9007199254740991;
const OVERFLOW_INTEGER = 9007199254740992;
const V10_TABLES = ['agent_runs', 'run_events', 'artifacts'];
const V10_TRIGGERS = [
  'agent_runs_v10_no_replace_insert',
  'agent_runs_v10_identity_insert',
  'agent_runs_v10_profile_snapshot_insert',
  'agent_runs_v10_identity_immutable_update',
  'agent_runs_v10_workspace_identity_immutable_update',
  'agent_runs_v10_no_delete',
  'run_events_v10_no_replace_insert',
  'run_events_v10_runtime_relation_insert',
  'run_events_v10_no_update',
  'run_events_v10_no_delete',
  'artifacts_v10_no_replace_insert',
  'artifacts_v10_storage_ref_insert',
  'artifacts_v10_content_immutable_update',
  'artifacts_v10_no_delete',
  'human_decisions_v10_run_relation_insert',
  'human_decisions_v10_run_immutable_update',
  'human_decisions_v10_run_delete_guard'
];
const V10_INDEX_NAMES = [
  'idx_agent_runs_mission_state',
  'idx_agent_runs_mission_task',
  'idx_agent_runs_agent_profile',
  'idx_agent_runs_lease_expiry',
  'idx_agent_runs_worktree_path',
  'idx_agent_runs_branch',
  'idx_agent_runs_plan',
  'idx_run_events_run_sequence',
  'idx_run_events_mission_type_sequence',
  'idx_artifacts_mission_created',
  'idx_artifacts_run_created',
  'idx_artifacts_mission_type_created',
  'idx_artifacts_verification',
  'idx_human_decisions_run_status'
];

const RUNTIME_BASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    prefix TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'private')),
    owner TEXT NOT NULL,
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    project_prefix TEXT NOT NULL,
    project_number INTEGER NOT NULL CHECK (project_number > 0),
    record_kind TEXT NOT NULL DEFAULT 'work' CHECK (record_kind IN ('work', 'knowledge')),
    title TEXT NOT NULL,
    brief TEXT NOT NULL DEFAULT '',
    dri TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    due_at TEXT,
    current_step TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'in_progress', 'waiting', 'parked', 'done', 'closed')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    blocked_by TEXT,
    lease_owner TEXT,
    lease_expires_at TEXT,
    lease_heartbeat_at TEXT,
    lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0 AND lease_generation <= 9007199254740991),
    workspace TEXT,
    branch TEXT,
    archived_at TEXT,
    UNIQUE(project_prefix, project_number)
  );
  CREATE TABLE IF NOT EXISTS task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    at TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT,
    note TEXT NOT NULL DEFAULT '',
    context_json TEXT NOT NULL DEFAULT '{}',
    request_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memberships (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    subject_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'writer', 'manager', 'admin')),
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    UNIQUE(project_id, subject_id)
  );
  CREATE TABLE IF NOT EXISTS peer_asks (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    request_type TEXT NOT NULL CHECK (request_type IN ('question', 'decision', 'fyi')),
    recipient_id TEXT NOT NULL,
    question TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '[]',
    answer_json TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    answered_at TEXT
  );
  CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT NOT NULL,
    actor TEXT NOT NULL,
    status INTEGER NOT NULL,
    body_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    request_hash TEXT,
    request_id TEXT,
    PRIMARY KEY(key, actor)
  );
  CREATE INDEX IF NOT EXISTS idx_task_events_task_at ON task_events(task_id, at DESC);
  CREATE INDEX IF NOT EXISTS idx_tasks_project_state ON tasks(project_prefix, state);
  CREATE INDEX IF NOT EXISTS idx_peer_asks_recipient_status ON peer_asks(recipient_id, status);
`;

const V8_EXTRA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS task_steps (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done', 'skipped')),
    started_at TEXT,
    completed_at TEXT,
    completed_by TEXT,
    result TEXT,
    UNIQUE(task_id, position)
  );
  CREATE TABLE IF NOT EXISTS task_goals (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    metric TEXT NOT NULL,
    target_value TEXT NOT NULL,
    target_at TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'met', 'missed', 'cancelled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_dependencies (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    blocked_by_task_id TEXT NOT NULL REFERENCES tasks(id),
    condition TEXT NOT NULL DEFAULT 'done',
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    UNIQUE(task_id, blocked_by_task_id)
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_lease_expiry ON tasks(state, lease_expires_at);
  CREATE TRIGGER IF NOT EXISTS tasks_lease_generation_integer_insert
  BEFORE INSERT ON tasks
  WHEN typeof(NEW.lease_generation) <> 'integer'
  BEGIN
    SELECT RAISE(ABORT, 'lease_generation must be an integer');
  END;
  CREATE TRIGGER IF NOT EXISTS tasks_lease_generation_integer_update
  BEFORE UPDATE OF lease_generation ON tasks
  WHEN typeof(NEW.lease_generation) <> 'integer'
  BEGIN
    SELECT RAISE(ABORT, 'lease_generation must be an integer');
  END;
`;

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

function expectThrows(label, operation, includes = null) {
  let caught = null;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  expect(Boolean(caught), `${label} is rejected`);
  if (caught && includes) {
    expect(caught.message.includes(includes), `${label} reports ${includes}`);
  }
  return caught;
}

function withDb(operation) {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function normalizeSql(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().replace(/;$/, '');
}

function createRuntimeFreshDb(database) {
  database.exec(RUNTIME_BASE_SCHEMA);
  return runMigrations(database);
}

function createSchemaPathDb(database) {
  database.exec(schema);
  return runMigrations(database);
}

function createV8Db(database) {
  database.exec(RUNTIME_BASE_SCHEMA);
  database.exec(V8_EXTRA_SCHEMA);
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const insert = database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)');
  for (let version = 1; version <= 8; version += 1) insert.run(version, T0);
}

function createV9Db(database) {
  database.exec('PRAGMA foreign_keys = OFF');
  database.exec(schema.split('-- Migration 11:')[0]);
  database.exec(V8_EXTRA_SCHEMA);
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const v10Triggers = database.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'trigger' AND name GLOB '*_v10_*'
    ORDER BY name
  `).all();
  for (const trigger of v10Triggers) {
    database.exec(`DROP TRIGGER ${quoteIdentifier(trigger.name)}`);
  }
  database.exec(`
    DROP INDEX IF EXISTS idx_human_decisions_run_status;
    DROP TABLE artifacts;
    DROP TABLE run_events;
    ALTER TABLE human_decisions DROP COLUMN run_id;
    DROP TABLE agent_runs;
  `);
  const insert = database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)');
  for (let version = 1; version <= 9; version += 1) insert.run(version, T0);
  database.exec('PRAGMA foreign_keys = ON');
}

function schemaSnapshot(database) {
  const objects = database.prepare(`
    SELECT type, name, tbl_name, sql
    FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'
    ORDER BY type, name
  `).all();
  const tables = {};
  for (const table of objects.filter((row) => row.type === 'table')) {
    const quoted = quoteIdentifier(table.name);
    const columns = database.prepare(`PRAGMA table_info(${quoted})`).all().map((row) => ({
      name: row.name,
      type: row.type,
      notnull: row.notnull,
      dflt_value: row.dflt_value,
      pk: row.pk
    }));
    const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${quoted})`).all().map((row) => ({
      table: row.table,
      from: row.from,
      to: row.to,
      on_update: row.on_update,
      on_delete: row.on_delete,
      match: row.match
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    const indexes = database.prepare(`PRAGMA index_list(${quoted})`).all().map((row) => ({
      name: row.name,
      unique: row.unique,
      origin: row.origin,
      partial: row.partial,
      columns: database.prepare(`PRAGMA index_info(${quoteIdentifier(row.name)})`).all()
        .map((column) => ({ seqno: column.seqno, cid: column.cid, name: column.name }))
        .sort((left, right) => left.seqno - right.seqno)
    })).sort((left, right) => left.name.localeCompare(right.name));
    tables[table.name] = {
      columns,
      foreignKeys,
      indexes,
      sql: V10_TABLES.includes(table.name) || table.name === 'human_decisions' ? normalizeSql(table.sql) : null
    };
  }
  const indexes = objects.filter((row) => row.type === 'index' && row.sql).map((row) => ({
    name: row.name,
    table: row.tbl_name,
    sql: normalizeSql(row.sql)
  }));
  const triggers = objects.filter((row) => row.type === 'trigger').map((row) => ({
    name: row.name,
    table: row.tbl_name,
    sql: normalizeSql(row.sql)
  }));
  return { tables, indexes, triggers };
}

function assertSchemaEquivalent(left, right, label) {
  const difference = firstDifference(left, right);
  expect(difference === null, difference ? `${label} (difference at ${difference})` : label);
}

function firstDifference(left, right, pathName = '$') {
  if (Object.is(left, right)) return null;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return `${pathName}.length (${left.length} != ${right.length})`;
    for (let index = 0; index < left.length; index += 1) {
      const difference = firstDifference(left[index], right[index], `${pathName}[${index}]`);
      if (difference) return difference;
    }
    return null;
  }
  if (
    left && right
    && typeof left === 'object'
    && typeof right === 'object'
    && !Array.isArray(left)
    && !Array.isArray(right)
  ) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.join('\u0000') !== rightKeys.join('\u0000')) {
      return `${pathName}.keys (${leftKeys.join(',')} != ${rightKeys.join(',')})`;
    }
    for (const key of leftKeys) {
      const difference = firstDifference(left[key], right[key], `${pathName}.${key}`);
      if (difference) return difference;
    }
    return null;
  }
  return `${pathName} (${JSON.stringify(left)} != ${JSON.stringify(right)})`;
}

function integrityClean(database, label) {
  const integrity = database.prepare('PRAGMA integrity_check').all();
  expect(integrity.length === 1 && integrity[0].integrity_check === 'ok', `${label}: integrity_check is ok`);
  expect(database.prepare('PRAGMA foreign_key_check').all().length === 0, `${label}: foreign_key_check is clean`);
}

function addProject(database, id = 'prj1', prefix = 'P1') {
  database.prepare(`
    INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at)
    VALUES (?, ?, ?, 'shared', 'owner', ?, NULL)
  `).run(id, prefix, `Project ${prefix}`, T0);
}

function addCharter(database, {
  id = 'chr1',
  projectId = 'prj1',
  version = 1
} = {}) {
  database.prepare(`
    INSERT INTO project_charters(
      id, project_id, version, schema_version, charter_json, charter_hash, created_by, created_at
    ) VALUES (?, ?, ?, 1, ?, ?, 'owner', ?)
  `).run(id, projectId, version, '{"goal":"Migration v10 fixture"}', HASH_A, T0);
}

function addProfile(database, {
  id = 'agent1',
  projectId = 'prj1',
  name = 'Agent One',
  role = 'developer',
  provider = 'openai',
  executorType = 'cli',
  model = 'gpt-test',
  reasoningLevel = 'high',
  capabilities = { fs: 'unknown' },
  permissionScope = { workspace: 'project' },
  budget = { tokens: 1000 },
  credentialRef = 'env:AGENT_KEY',
  version = 1,
  status = 'active'
} = {}) {
  database.prepare(`
    INSERT INTO agent_profiles(
      id, project_id, name, role, provider, executor_type, model, reasoning_level,
      capabilities_json, permission_scope_json, budget_json, credential_ref,
      version, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, projectId, name, role, provider, executorType, model, reasoningLevel,
    JSON.stringify(capabilities), JSON.stringify(permissionScope), JSON.stringify(budget),
    credentialRef, version, status, T0, T0
  );
}

function addMission(database, {
  id = 'mis1',
  projectId = 'prj1',
  leadAgentId = 'agent1',
  charterVersion = 1,
  state = 'draft'
} = {}) {
  database.prepare(`
    INSERT INTO missions(
      id, project_id, charter_version, goal, state, workspace_root, base_commit,
      lead_agent_id, concurrency_limit, budget_json, created_by, created_at,
      updated_at, started_at, ended_at
    ) VALUES (?, ?, ?, 'Migration v10 mission', ?, '/workspace/project', ?, ?, 2, '{}',
      'owner', ?, ?, NULL, NULL)
  `).run(id, projectId, charterVersion, state, 'base-commit', leadAgentId, T0, T0);
}

function addPlan(database, {
  id = 'plan1',
  projectId = 'prj1',
  missionId = 'mis1',
  version = 1,
  status = 'valid',
  planHash = HASH_A
} = {}) {
  const validation = status === 'draft' ? null : JSON.stringify({
    plan_id: id,
    plan_hash: planHash,
    schema_version: 1,
    validator_version: 'schema-v10-fixture',
    outcome: 'valid',
    errors: [],
    warnings: [],
    validated_at: T0
  });
  database.prepare(`
    INSERT INTO mission_plans(
      id, project_id, mission_id, version, schema_version, plan_json, plan_hash,
      status, validation_result_json, validated_at, approval_decision_id, approved_by,
      approved_at, created_by, created_at, superseded_at
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'owner', ?, NULL)
  `).run(
    id, projectId, missionId, version,
    '{"goal":"fixture","acceptance_criteria":[],"assumptions":[],"risks":[],"open_questions":[],"integration_strategy":"merge","workstreams":[]}',
    planHash, status, validation, status === 'draft' ? null : T0, T0
  );
}

function addPlanApprovalDecision(database, {
  id,
  projectId = 'prj1',
  missionId = 'mis1',
  planId
}) {
  database.prepare(`
    INSERT INTO human_decisions(
      id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
      type, status, title, question, context_json, options_json, risk_level,
      requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
    ) VALUES (?, ?, ?, ?, NULL, NULL, 'plan_approval', 'approved', 'Approve plan',
      'Approve the fixture plan?', '{}', '[]', 'medium', 'planner', ?, NULL,
      '{"approved":true}', 'owner', ?)
  `).run(id, projectId, missionId, planId, T0, T0);
}

function approvePlan(database, {
  planId,
  projectId = 'prj1',
  missionId = 'mis1',
  decisionId = `dec_${planId}`,
  supersedePlanId = null
}) {
  addPlanApprovalDecision(database, { id: decisionId, projectId, missionId, planId });
  if (supersedePlanId) {
    database.prepare(`
      UPDATE mission_plans SET status = 'superseded', superseded_at = ? WHERE id = ?
    `).run(T1, supersedePlanId);
  }
  database.prepare(`
    UPDATE mission_plans
    SET status = 'approved', approval_decision_id = ?, approved_by = 'owner', approved_at = ?
    WHERE id = ?
  `).run(decisionId, T0, planId);
}

function addApprovedPlan(database, {
  id = 'plan1',
  projectId = 'prj1',
  missionId = 'mis1',
  version = 1,
  planHash = HASH_A,
  supersedePlanId = null
} = {}) {
  addPlan(database, { id, projectId, missionId, version, status: 'valid', planHash });
  approvePlan(database, { planId: id, projectId, missionId, supersedePlanId });
  return { planId: id, decisionId: `dec_${id}` };
}

function addTask(database, {
  id,
  projectId = 'prj1',
  prefix = 'P1',
  number,
  missionId = null,
  workstreamKey = null,
  sourcePlanId = null,
  blockedBy = null
}) {
  database.prepare(`
    INSERT INTO tasks(
      id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
      priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
      lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace,
      branch, archived_at, mission_id, workstream_key, source_plan_id
    ) VALUES (?, ?, ?, ?, 'work', ?, '', 'owner', 'normal', NULL, 'work', 'ready', 1, ?, ?, ?,
      NULL, NULL, NULL, 0, NULL, NULL, NULL, ?, ?, ?)
  `).run(
    id, projectId, prefix, number, `Task ${id}`, T0, T0, blockedBy,
    missionId, workstreamKey, sourcePlanId
  );
}

function makeProfileSnapshot({
  profileId = 'agent1',
  profileVersion = 1,
  name = 'Agent One',
  role = 'developer',
  provider = 'openai',
  executorType = 'cli',
  model = 'gpt-test',
  reasoningLevel = 'high',
  capabilities = { fs: 'unknown' },
  permissionScope = { workspace: 'project' },
  budget = { tokens: 1000 },
  credentialRef = 'env:AGENT_KEY'
} = {}) {
  return {
    snapshot_schema_version: 1,
    profile_id: profileId,
    profile_version: profileVersion,
    name,
    role,
    provider,
    executor_type: executorType,
    model,
    reasoning_level: reasoningLevel,
    capabilities,
    permission_scope: permissionScope,
    budget,
    credential_ref: credentialRef
  };
}

function addRun(database, overrides = {}) {
  const runType = overrides.runType ?? 'planner';
  const taskId = overrides.taskId ?? null;
  const id = overrides.id ?? 'run1';
  const projectId = overrides.projectId ?? 'prj1';
  const missionId = overrides.missionId ?? 'mis1';
  const agentProfileId = overrides.agentProfileId ?? 'agent1';
  const agentProfileVersion = overrides.agentProfileVersion ?? 1;
  const profile = database.prepare(`
    SELECT * FROM agent_profiles WHERE id = ? AND project_id = ?
  `).get(agentProfileId, projectId);
  const provider = overrides.provider ?? profile?.provider ?? 'openai';
  const executorType = overrides.executorType ?? profile?.executor_type ?? 'cli';
  const model = overrides.model ?? profile?.model ?? 'gpt-test';
  const reasoningLevel = overrides.reasoningLevel === undefined
    ? (profile?.reasoning_level ?? null)
    : overrides.reasoningLevel;
  const row = {
    id,
    projectId,
    missionId,
    taskId,
    planId: overrides.planId ?? null,
    agentProfileId,
    runType,
    attempt: overrides.attempt === undefined ? 1 : overrides.attempt,
    logicalRunKey: overrides.logicalRunKey
      ?? (runType === 'execution' ? `workstream:${taskId}` : `${runType}:${id}`),
    provider,
    executorType,
    model,
    reasoningLevel,
    agentProfileVersion,
    profileSnapshotJson: overrides.profileSnapshotJson ?? JSON.stringify(makeProfileSnapshot({
      profileId: agentProfileId,
      profileVersion: agentProfileVersion,
      name: profile?.name ?? 'Agent One',
      role: profile?.role ?? 'developer',
      provider,
      executorType,
      model,
      reasoningLevel,
      capabilities: profile ? JSON.parse(profile.capabilities_json) : { fs: 'unknown' },
      permissionScope: profile ? JSON.parse(profile.permission_scope_json) : { workspace: 'project' },
      budget: profile ? JSON.parse(profile.budget_json) : { tokens: 1000 },
      credentialRef: overrides.credentialRef ?? profile?.credential_ref ?? 'env:AGENT_KEY'
    })),
    state: overrides.state ?? 'pending',
    version: overrides.version ?? 1,
    createdAt: overrides.createdAt ?? T0,
    updatedAt: overrides.updatedAt ?? T0,
    startedAt: overrides.startedAt ?? null,
    endedAt: overrides.endedAt ?? null,
    lastHeartbeatAt: overrides.lastHeartbeatAt ?? null,
    exitCode: overrides.exitCode ?? null,
    failureCode: overrides.failureCode ?? null,
    failureSummary: overrides.failureSummary ?? null,
    executorSessionId: overrides.executorSessionId ?? null,
    processId: overrides.processId ?? null,
    workerId: overrides.workerId ?? null,
    leaseOwner: overrides.leaseOwner ?? null,
    leaseExpiresAt: overrides.leaseExpiresAt ?? null,
    leaseGeneration: overrides.leaseGeneration === undefined ? 0 : overrides.leaseGeneration,
    workspaceMode: overrides.workspaceMode ?? (runType === 'execution' ? 'write' : 'read_only'),
    worktreePath: overrides.worktreePath ?? null,
    branch: overrides.branch ?? null,
    baseCommit: overrides.baseCommit ?? null,
    headCommit: overrides.headCommit ?? null,
    workspaceSummaryJson: overrides.workspaceSummaryJson ?? '{}',
    executionLogRef: overrides.executionLogRef ?? null
  };
  database.prepare(`
    INSERT INTO agent_runs(
      id, project_id, mission_id, task_id, plan_id, agent_profile_id, run_type,
      attempt, logical_run_key, provider, executor_type, model, reasoning_level,
      agent_profile_version, profile_snapshot_json, state, version, created_at,
      updated_at, started_at, ended_at, last_heartbeat_at, exit_code, failure_code,
      failure_summary, executor_session_id, process_id, worker_id, lease_owner,
      lease_expires_at, lease_generation, workspace_mode, worktree_path, branch,
      base_commit, head_commit, workspace_summary_json, execution_log_ref
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.projectId, row.missionId, row.taskId, row.planId, row.agentProfileId,
    row.runType, row.attempt, row.logicalRunKey, row.provider, row.executorType,
    row.model, row.reasoningLevel, row.agentProfileVersion, row.profileSnapshotJson,
    row.state, row.version, row.createdAt, row.updatedAt, row.startedAt, row.endedAt,
    row.lastHeartbeatAt, row.exitCode, row.failureCode, row.failureSummary,
    row.executorSessionId, row.processId, row.workerId, row.leaseOwner,
    row.leaseExpiresAt, row.leaseGeneration, row.workspaceMode, row.worktreePath,
    row.branch, row.baseCommit, row.headCommit, row.workspaceSummaryJson,
    row.executionLogRef
  );
  return row;
}

function addRunEvent(database, overrides = {}) {
  const row = {
    id: overrides.id ?? 'event1',
    projectId: overrides.projectId ?? 'prj1',
    missionId: overrides.missionId ?? 'mis1',
    runId: overrides.runId === undefined ? null : overrides.runId,
    runtimeAgentId: overrides.runtimeAgentId ?? null,
    type: overrides.type ?? 'mission.created',
    sequence: overrides.sequence === undefined ? 1 : overrides.sequence,
    source: overrides.source ?? 'server',
    sourceRuntime: overrides.sourceRuntime ?? null,
    summary: overrides.summary ?? 'Fixture event',
    payloadJson: overrides.payloadJson ?? '{}',
    createdAt: overrides.createdAt ?? T0,
    requestId: overrides.requestId ?? null
  };
  database.prepare(`
    INSERT INTO run_events(
      id, project_id, mission_id, run_id, runtime_agent_id, type, sequence,
      source, source_runtime, summary, payload_json, created_at, request_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.projectId, row.missionId, row.runId, row.runtimeAgentId, row.type,
    row.sequence, row.source, row.sourceRuntime, row.summary, row.payloadJson,
    row.createdAt, row.requestId
  );
  return row;
}

function addArtifact(database, overrides = {}) {
  const row = {
    id: overrides.id ?? 'artifact1',
    projectId: overrides.projectId ?? 'prj1',
    missionId: overrides.missionId ?? 'mis1',
    runId: overrides.runId === undefined ? null : overrides.runId,
    artifactType: overrides.artifactType ?? 'implementation',
    name: overrides.name ?? 'Implementation artifact',
    storageKind: overrides.storageKind ?? 'relative_path',
    storageRef: overrides.storageRef ?? 'artifacts/run1/change.patch',
    checksumAlgorithm: overrides.checksumAlgorithm ?? 'sha256',
    checksum: overrides.checksum === undefined ? HASH_A : overrides.checksum,
    sizeBytes: overrides.sizeBytes === undefined ? 128 : overrides.sizeBytes,
    mimeType: overrides.mimeType ?? 'text/plain',
    commitId: overrides.commitId ?? null,
    metadataJson: overrides.metadataJson ?? '{}',
    verificationStatus: overrides.verificationStatus ?? 'pending',
    verificationResultJson: overrides.verificationResultJson ?? null,
    verifiedAt: overrides.verifiedAt ?? null,
    createdBy: overrides.createdBy ?? 'worker-1',
    createdAt: overrides.createdAt ?? T0
  };
  database.prepare(`
    INSERT INTO artifacts(
      id, project_id, mission_id, run_id, artifact_type, name, storage_kind,
      storage_ref, checksum_algorithm, checksum, size_bytes, mime_type, commit_id,
      metadata_json, verification_status, verification_result_json, verified_at,
      created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id, row.projectId, row.missionId, row.runId, row.artifactType, row.name,
    row.storageKind, row.storageRef, row.checksumAlgorithm, row.checksum,
    row.sizeBytes, row.mimeType, row.commitId, row.metadataJson,
    row.verificationStatus, row.verificationResultJson, row.verifiedAt,
    row.createdBy, row.createdAt
  );
  return row;
}

function addRunDecision(database, {
  id = 'decision_run1',
  projectId = 'prj1',
  missionId = 'mis1',
  runId = 'run1',
  type = 'run_recovery',
  status = 'pending'
} = {}) {
  const resolved = status !== 'pending';
  database.prepare(`
    INSERT INTO human_decisions(
      id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
      type, status, title, question, context_json, options_json, risk_level,
      requested_by, requested_at, expires_at, resolution_json, resolved_by,
      resolved_at, run_id
    ) VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, 'Run decision', 'Resolve run?',
      '{}', '[]', 'high', 'supervisor', ?, NULL, ?, ?, ?, ?)
  `).run(
    id, projectId, missionId, type, status, T0,
    resolved ? '{"decision":"retry"}' : null,
    resolved ? 'owner' : null,
    resolved ? T1 : null,
    runId
  );
}

function seedDomain(database) {
  addProject(database, 'prj1', 'P1');
  addProject(database, 'prj2', 'P2');
  addCharter(database, { id: 'chr1', projectId: 'prj1', version: 1 });
  addCharter(database, { id: 'chr2', projectId: 'prj2', version: 1 });
  addProfile(database, { id: 'agent1', projectId: 'prj1', name: 'Agent One' });
  addProfile(database, {
    id: 'agent1b',
    projectId: 'prj1',
    name: 'Agent One B',
    provider: 'openai',
    model: 'gpt-test'
  });
  addProfile(database, {
    id: 'agent2',
    projectId: 'prj2',
    name: 'Agent Two',
    provider: 'anthropic',
    model: 'claude-test'
  });
  addMission(database, { id: 'mis1', projectId: 'prj1', leadAgentId: 'agent1' });
  addMission(database, { id: 'mis2', projectId: 'prj1', leadAgentId: 'agent1' });
  addMission(database, { id: 'mis3', projectId: 'prj2', leadAgentId: 'agent2' });
  addApprovedPlan(database, { id: 'plan1', projectId: 'prj1', missionId: 'mis1', version: 1 });
  addPlan(database, { id: 'plan2', projectId: 'prj1', missionId: 'mis1', version: 2, status: 'draft', planHash: HASH_B });
  addPlan(database, { id: 'plan_mis2', projectId: 'prj1', missionId: 'mis2', version: 1, status: 'draft', planHash: HASH_B });
  addTask(database, {
    id: 'task1',
    number: 1,
    missionId: 'mis1',
    workstreamKey: 'alpha',
    sourcePlanId: 'plan1'
  });
  addTask(database, {
    id: 'task2',
    number: 2,
    missionId: 'mis1',
    workstreamKey: 'beta',
    sourcePlanId: 'plan1'
  });
  return {
    projectId: 'prj1',
    otherProjectId: 'prj2',
    missionId: 'mis1',
    otherMissionId: 'mis2',
    foreignMissionId: 'mis3',
    agentProfileId: 'agent1',
    otherProfileId: 'agent1b',
    foreignProfileId: 'agent2',
    planId: 'plan1',
    draftPlanId: 'plan2',
    otherMissionPlanId: 'plan_mis2',
    taskId: 'task1',
    secondTaskId: 'task2'
  };
}

function rowSnapshot(database, table, id) {
  return JSON.stringify(database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id));
}

function expectRowPreserved(database, table, id, label, operation, includes = null) {
  const before = rowSnapshot(database, table, id);
  expectThrows(label, operation, includes);
  expect(rowSnapshot(database, table, id) === before, `${label} preserves original row content`);
}

function expectReplacePreserved(database, table, id, label, operation, includes = null) {
  const before = rowSnapshot(database, table, id);
  expectThrows(label, operation, includes);
  expect(rowSnapshot(database, table, id) === before, `${label} preserves original row content`);
}

const BUSINESS_TABLES = [
  'projects',
  'project_charters',
  'agent_profiles',
  'missions',
  'mission_plans',
  'human_decisions',
  'tasks',
  'task_dependencies',
  'task_events',
  'memberships',
  'peer_asks',
  'idempotency_keys'
];

function businessSnapshot(database) {
  return JSON.stringify(Object.fromEntries(BUSINESS_TABLES.map((table) => {
    if (table === 'human_decisions') {
      return [table, database.prepare(`
        SELECT id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
               type, status, title, question, context_json, options_json, risk_level,
               requested_by, requested_at, expires_at, resolution_json, resolved_by,
               resolved_at
        FROM human_decisions
        ORDER BY rowid
      `).all()];
    }
    const order = table === 'idempotency_keys' ? 'actor, key' : 'rowid';
    return [table, database.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()];
  })));
}

function assertV10SchemaObjects(database, label) {
  const objects = database.prepare(`
    SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'
  `).all();
  for (const table of V10_TABLES) {
    expect(
      objects.some((object) => object.type === 'table' && object.name === table),
      `${label}: ${table} table exists`
    );
  }
  for (const index of V10_INDEX_NAMES) {
    expect(
      objects.some((object) => object.type === 'index' && object.name === index),
      `${label}: ${index} index exists`
    );
  }
  for (const trigger of V10_TRIGGERS) {
    expect(
      objects.some((object) => object.type === 'trigger' && object.name === trigger),
      `${label}: ${trigger} trigger exists`
    );
  }
  const columns = database.prepare('PRAGMA table_info(human_decisions)').all().map((row) => row.name);
  expect(columns.includes('run_id'), `${label}: human_decisions.run_id exists`);
}

function assertNoV10SchemaObjects(database, label) {
  const objects = database.prepare(`
    SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'
  `).all();
  expect(V10_TABLES.every((table) => !objects.some((object) => object.type === 'table' && object.name === table)), `${label}: no v10 tables exist`);
  expect(V10_TRIGGERS.every((trigger) => !objects.some((object) => object.type === 'trigger' && object.name === trigger)), `${label}: no v10 triggers exist`);
  expect(V10_INDEX_NAMES.every((index) => !objects.some((object) => object.type === 'index' && object.name === index)), `${label}: no v10 indexes exist`);
  const columns = database.prepare('PRAGMA table_info(human_decisions)').all().map((row) => row.name);
  expect(!columns.includes('run_id'), `${label}: human_decisions.run_id is absent`);
}

function runMigrationCorrectnessTests() {
  let runtimeSnapshot = null;
  withDb((database) => {
    const versions = createRuntimeFreshDb(database);
    expect(
      versions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11',
      'Runtime base schema migrates through v11'
    );
    assertV10SchemaObjects(database, 'Runtime fresh v10');
    integrityClean(database, 'Runtime fresh v10');
    runtimeSnapshot = schemaSnapshot(database);
  });

  withDb((database) => {
    const versions = createSchemaPathDb(database);
    expect(
      versions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11',
      'schema.sql build path migrates through v11'
    );
    assertV10SchemaObjects(database, 'schema.sql v10');
    assertSchemaEquivalent(schemaSnapshot(database), runtimeSnapshot, 'schema.sql and Runtime migration chains produce equivalent v10 Schema');
    integrityClean(database, 'schema.sql v10');
  });

  withDb((database) => {
    createV8Db(database);
    addProject(database, 'prj_v8', 'V8');
    database.prepare(`
      INSERT INTO tasks(
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace,
        branch, archived_at
      ) VALUES ('task_v8', 'prj_v8', 'V8', 1, 'work', 'Legacy v8 task', '', 'owner',
        'normal', NULL, 'work', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL)
    `).run(T0, T0);
    const versions = runMigrations(database);
    expect(
      versions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11',
      'v8 database upgrades through the complete migration chain to v10'
    );
    const task = database.prepare(`
      SELECT mission_id, workstream_key, source_plan_id FROM tasks WHERE id = 'task_v8'
    `).get();
    expect(
      task.mission_id === null && task.workstream_key === null && task.source_plan_id === null,
      'v8 upgrade preserves Legacy Task compatibility fields as NULL'
    );
    assertV10SchemaObjects(database, 'v8 upgrade to v10');
    integrityClean(database, 'v8 upgrade to v10');
  });

  withDb((database) => {
    createV9Db(database);
    const domain = seedDomain(database);
    const before = businessSnapshot(database);
    const versions = runMigrations(database);
    expect(
      versions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11',
      'v9 database upgrades to v10'
    );
    assertV10SchemaObjects(database, 'v9 upgrade to v10');
    expect(businessSnapshot(database) === before, 'v9 upgrade preserves all existing business data');
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM agent_runs').get().count === 0
        && database.prepare('SELECT COUNT(*) AS count FROM run_events').get().count === 0
        && database.prepare('SELECT COUNT(*) AS count FROM artifacts').get().count === 0,
      'v9 upgrade creates empty execution tables without fabricating history'
    );
    expect(
      database.prepare('SELECT run_id FROM human_decisions WHERE id = ?').get(`dec_${domain.planId}`).run_id === null,
      'historical Human Decisions receive NULL run_id'
    );
    assertSchemaEquivalent(schemaSnapshot(database), runtimeSnapshot, 'upgraded v9 and fresh Runtime schema are equivalent at v10');
    integrityClean(database, 'v9 upgrade to v10');
  });

  withDb((database) => {
    createV9Db(database);
    seedDomain(database);
    runMigrations(database);
    const firstSchema = schemaSnapshot(database);
    const firstData = businessSnapshot(database);
    const repeated = runMigrations(database);
    expect(
      repeated.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11'
        && database.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count === 11,
      'Repeated v10 migration keeps exactly one version record per migration'
    );
    assertSchemaEquivalent(schemaSnapshot(database), firstSchema, 'Repeated v10 migration leaves Schema unchanged');
    expect(businessSnapshot(database) === firstData, 'Repeated v10 migration leaves business data unchanged');
    integrityClean(database, 'Repeated v10 migration');
  });
}

function runMigrationFaultTests() {
  for (const statement of [
    'CREATE TRIGGER RUN_EVENTS_V10_NO_DELETE BEFORE DELETE ON tasks BEGIN SELECT 1; END',
    'CREATE INDEX IDX_AGENT_RUNS_MISSION_STATE ON tasks(state)'
  ]) {
    withDb((db) => {
      createV9Db(db);
      db.exec(statement);
      const original = schemaSnapshot(db);
      expectThrows('Case-insensitive object collision', () => runMigrations(db), '前置校验失败');
      assertSchemaEquivalent(schemaSnapshot(db), original, 'Collision preserves the original schema');
      expect(db.prepare('SELECT max(version) v FROM schema_migrations').get().v === 9, 'Collision retains v9');
      db.exec(statement.startsWith('CREATE INDEX') ? 'DROP INDEX IDX_AGENT_RUNS_MISSION_STATE' : 'DROP TRIGGER RUN_EVENTS_V10_NO_DELETE');
      expect(runMigrations(db).at(-1).version === 11, 'Migration can retry after resolving case collision');
    });
  }
  withDb((database) => {
    createV9Db(database);
    seedDomain(database);
    const before = businessSnapshot(database);
    database.exec('CREATE TABLE agent_runs (id TEXT PRIMARY KEY, wrong_column TEXT)');
    expectThrows(
      'Conflicting agent_runs table',
      () => runMigrations(database),
      '数据库迁移 10 前置校验失败'
    );
    expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 9, 'Table conflict keeps schema version at 9');
    expect(businessSnapshot(database) === before, 'Table conflict preserves all v9 business data');
    expect(!database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'").get(), 'Table conflict creates no later v10 tables');
    database.exec('DROP TABLE agent_runs');
    const retried = runMigrations(database);
    expect(retried.at(-1)?.version === 11, 'Migration succeeds after removing the conflicting table');
    assertV10SchemaObjects(database, 'Table conflict retry');
  });

  withDb((database) => {
    createV9Db(database);
    database.exec('CREATE TABLE idx_agent_runs_mission_state (sentinel TEXT)');
    expectThrows(
      'Conflicting index namespace',
      () => runMigrations(database),
      '数据库迁移 10 前置校验失败'
    );
    expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 9, 'Index conflict keeps schema version at 9');
    database.exec('DROP TABLE idx_agent_runs_mission_state');
    database.exec(`
      CREATE TRIGGER run_events_v10_no_update
      BEFORE INSERT ON projects
      BEGIN
        SELECT RAISE(ABORT, 'wrong trigger definition');
      END
    `);
    expectThrows(
      'Conflicting trigger namespace',
      () => runMigrations(database),
      '数据库迁移 10 前置校验失败'
    );
    expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 9, 'Trigger conflict keeps schema version at 9');
    database.exec('DROP TRIGGER run_events_v10_no_update');
    const retried = runMigrations(database);
    expect(retried.at(-1)?.version === 11, 'Migration succeeds after removing conflicting index and trigger objects');
    assertV10SchemaObjects(database, 'Index and trigger conflict retry');
  });

  withDb((database) => {
    createV9Db(database);
    seedDomain(database);
    const before = businessSnapshot(database);
    database.exec(`
      CREATE TRIGGER fault_abort_v10_version_mark
      BEFORE INSERT ON schema_migrations
      WHEN NEW.version = 10
      BEGIN
        SELECT RAISE(ABORT, 'injected v10 version mark failure');
      END
    `);
    const error = expectThrows(
      'Fault-injected v10 migration after DDL',
      () => runMigrations(database),
      'injected v10 version mark failure'
    );
    expect(Boolean(error), 'Fault-injected v10 migration surfaces the injected error');
    expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 9, 'Fault-injected v10 migration keeps schema version at 9');
    assertNoV10SchemaObjects(database, 'Fault-injected v10 rollback');
    expect(businessSnapshot(database) === before, 'Fault-injected v10 migration preserves v9 business data');
    database.exec('DROP TRIGGER fault_abort_v10_version_mark');
    const retried = runMigrations(database);
    expect(retried.at(-1)?.version === 11, 'Migration succeeds after removing the injected failure');
    assertV10SchemaObjects(database, 'Fault-injected migration retry');
    integrityClean(database, 'Fault-injected migration retry');
  });
}

function runAgentRunTests() {
  withDb((database) => {
    createRuntimeFreshDb(database);
    const domain = seedDomain(database);

    addRun(database, {
      id: 'run_exec',
      runType: 'execution',
      taskId: domain.taskId,
      planId: domain.planId
    });
    addRun(database, {
      id: 'run_exec_attempt2',
      runType: 'execution',
      taskId: domain.taskId,
      planId: domain.planId,
      attempt: 2,
      agentProfileId: domain.otherProfileId
    });
    addRun(database, {
      id: 'run_exec_second_task',
      runType: 'execution',
      taskId: domain.secondTaskId,
      planId: domain.planId
    });
    addRun(database, {
      id: 'run_planner_no_plan',
      missionId: domain.otherMissionId,
      runType: 'planner',
      logicalRunKey: 'planner:initial'
    });
    addRun(database, {
      id: 'run_reviewer_a',
      runType: 'reviewer',
      logicalRunKey: 'reviewer:security'
    });
    addRun(database, {
      id: 'run_reviewer_b',
      runType: 'reviewer',
      logicalRunKey: 'reviewer:interface'
    });
    addRun(database, {
      id: 'run_reviewer_task',
      runType: 'reviewer',
      taskId: domain.taskId,
      planId: domain.planId,
      logicalRunKey: 'reviewer:task-alpha'
    });
    for (const [runType, id] of [
      ['synthesis', 'run_synthesis'],
      ['integration', 'run_integration'],
      ['verification', 'run_verification']
    ]) {
      addRun(database, {
        id,
        runType,
        logicalRunKey: `${runType}:main`
      });
    }
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM agent_runs').get().count === 10,
      'All supported Run types and multiple taskless logical Run groups can be stored'
    );
    expect(
      Boolean(database.prepare('SELECT 1 AS found FROM agent_runs WHERE id = ?').get('run_planner_no_plan')),
      'Planner Run is allowed when Mission has no approved Plan yet'
    );
    expect(
      database.prepare(`
        SELECT COUNT(*) AS count FROM agent_runs
        WHERE mission_id = ? AND run_type = 'reviewer' AND task_id IS NULL
      `).get(domain.missionId).count === 2,
      'Same Mission supports multiple Reviewer Runs with distinct logical keys'
    );
    expect(
      database.prepare(`
        SELECT logical_run_key, attempt, agent_profile_id FROM agent_runs
        WHERE id = 'run_exec_attempt2'
      `).get().logical_run_key === `workstream:${domain.taskId}`
        && database.prepare('SELECT agent_profile_id FROM agent_runs WHERE id = ?').get('run_exec_attempt2').agent_profile_id === domain.otherProfileId,
      'Execution retry keeps the same workstream logical key after changing Agent Profile'
    );

    expectThrows(
      'Duplicate Execution attempt with a different Profile',
      () => addRun(database, {
        id: 'run_duplicate_attempt',
        runType: 'execution',
        taskId: domain.taskId,
        planId: domain.planId,
        attempt: 1,
        agentProfileId: domain.otherProfileId
      }),
      'already exists'
    );
    expectThrows(
      'Execution logical key replacement attempt',
      () => addRun(database, {
        id: 'run_changed_logical_key',
        runType: 'execution',
        taskId: domain.taskId,
        planId: domain.planId,
        attempt: 3,
        logicalRunKey: 'workstream:other-task'
      }),
      'logical identity'
    );
    expectThrows(
      'Planner without run-type logical prefix',
      () => addRun(database, {
        id: 'run_bad_planner_key',
        runType: 'planner',
        logicalRunKey: 'random-key'
      }),
      'logical identity'
    );
    expectThrows(
      'Execution Run without Task',
      () => addRun(database, {
        id: 'run_execution_no_task',
        runType: 'execution',
        planId: domain.planId
      }),
      'logical identity'
    );
    expectThrows(
      'Execution Run Task from another Plan version',
      () => addRun(database, {
        id: 'run_execution_wrong_plan',
        runType: 'execution',
        taskId: domain.taskId,
        planId: domain.draftPlanId
      })
    );

    for (const state of ['ready', 'queued', 'unknown']) {
      expectThrows(
        `Agent Run invalid state ${state}`,
        () => addRun(database, { id: `run_bad_state_${state}`, state })
      );
    }
    for (const attempt of [0, 1.5, OVERFLOW_INTEGER, null]) {
      expectThrows(
        `Agent Run invalid attempt ${String(attempt)}`,
        () => addRun(database, {
          id: `run_bad_attempt_${String(attempt)}`,
          runType: 'reviewer',
          logicalRunKey: 'reviewer:invalid',
          attempt
        })
      );
    }
    for (const leaseGeneration of [-1, 1.5, OVERFLOW_INTEGER, null]) {
      expectThrows(
        `Agent Run invalid lease_generation ${String(leaseGeneration)}`,
        () => addRun(database, {
          id: `run_bad_lease_${String(leaseGeneration)}`,
          runType: 'reviewer',
          logicalRunKey: 'reviewer:invalid-lease',
          leaseGeneration
        })
      );
    }
    expectThrows(
      'Write Run workspace without branch',
      () => addRun(database, {
        id: 'run_bad_workspace',
        runType: 'execution',
        taskId: domain.secondTaskId,
        planId: domain.planId,
        attempt: 4,
        workspaceMode: 'write',
        worktreePath: '/workspace/worktrees/bad',
        baseCommit: 'base-123'
      })
    );
    expectThrows(
      'Agent Run profile snapshot with plaintext credential',
      () => addRun(database, {
        id: 'run_bad_credential',
        runType: 'verification',
        logicalRunKey: 'verification:bad-credential',
        credentialRef: 'sk-plaintext-must-not-be-stored'
      }),
      'profile snapshot'
    );
    expectThrows(
      'Agent Run profile snapshot provider mismatch',
      () => addRun(database, {
        id: 'run_bad_snapshot',
        runType: 'reviewer',
        logicalRunKey: 'reviewer:bad-snapshot',
        profileSnapshotJson: JSON.stringify(makeProfileSnapshot({ provider: 'other-provider' }))
      }),
      'profile snapshot'
    );
    expectThrows(
      'Agent Run invalid profile snapshot JSON',
      () => addRun(database, {
        id: 'run_bad_json_snapshot',
        runType: 'reviewer',
        logicalRunKey: 'reviewer:bad-json',
        profileSnapshotJson: '[]'
      })
    );

    expectThrows(
      'Agent Run cross-project Mission relation',
      () => addRun(database, {
        id: 'run_cross_mission',
        runType: 'reviewer',
        projectId: domain.otherProjectId,
        missionId: domain.missionId,
        agentProfileId: domain.foreignProfileId,
        logicalRunKey: 'reviewer:cross-mission'
      }),
      'FOREIGN KEY'
    );
    expectThrows(
      'Agent Run cross-project Agent Profile',
      () => addRun(database, {
        id: 'run_cross_profile',
        runType: 'reviewer',
        agentProfileId: domain.foreignProfileId,
        logicalRunKey: 'reviewer:cross-profile'
      }),
      'profile snapshot'
    );
    expectThrows(
      'Agent Run cross-Mission Task relation',
      () => addRun(database, {
        id: 'run_cross_task',
        runType: 'execution',
        missionId: domain.otherMissionId,
        taskId: domain.taskId,
        planId: domain.planId
      }),
      'logical identity'
    );
    expectThrows(
      'Agent Run cross-Mission Plan relation',
      () => addRun(database, {
        id: 'run_cross_plan',
        runType: 'reviewer',
        logicalRunKey: 'reviewer:cross-plan',
        planId: domain.otherMissionPlanId
      }),
      'FOREIGN KEY'
    );

    for (const lifecycle of [
      {
        label: 'completed without ended_at',
        overrides: { state: 'completed', startedAt: T0 }
      },
      {
        label: 'running without started_at',
        overrides: { state: 'running' }
      },
      {
        label: 'failed without failure_code',
        overrides: { state: 'failed', endedAt: T1 }
      },
      {
        label: 'pending with started_at',
        overrides: { state: 'pending', startedAt: T0 }
      },
      {
        label: 'terminal state with active lease',
        overrides: {
          state: 'cancelled',
          endedAt: T1,
          leaseOwner: 'worker-a',
          leaseExpiresAt: T2,
          leaseGeneration: 1
        }
      }
    ]) {
      expectThrows(
        `Agent Run lifecycle ${lifecycle.label}`,
        () => addRun(database, {
          id: `run_bad_lifecycle_${lifecycle.label.replaceAll(' ', '_')}`,
          runType: 'reviewer',
          logicalRunKey: `reviewer:${lifecycle.label}`,
          ...lifecycle.overrides
        })
      );
    }

    addRun(database, {
      id: 'run_running_valid',
      runType: 'reviewer',
      logicalRunKey: 'reviewer:running-valid',
      state: 'running',
      startedAt: T0,
      leaseOwner: 'worker-a',
      leaseExpiresAt: T2,
      leaseGeneration: 1
    });
    expect(
      database.prepare('SELECT state, lease_generation FROM agent_runs WHERE id = ?').get('run_running_valid').lease_generation === 1,
      'Running Run with a valid independent Run Lease is accepted'
    );

    expectRowPreserved(
      database,
      'agent_runs',
      'run_exec',
      'Agent Run configuration update',
      () => database.prepare('UPDATE agent_runs SET provider = ? WHERE id = ?').run('other-provider', 'run_exec'),
      'immutable'
    );
    expectRowPreserved(
      database,
      'agent_runs',
      'run_exec',
      'Agent Run snapshot update',
      () => database.prepare('UPDATE agent_runs SET profile_snapshot_json = ? WHERE id = ?').run('{}', 'run_exec'),
      'immutable'
    );
    expectRowPreserved(
      database,
      'agent_runs',
      'run_exec',
      'Agent Run logical identity update',
      () => database.prepare('UPDATE agent_runs SET logical_run_key = ? WHERE id = ?').run('workstream:changed', 'run_exec'),
      'immutable'
    );
    database.prepare("UPDATE agent_runs SET provider = provider WHERE id = 'run_exec'").run();
    expect(
      database.prepare('SELECT provider FROM agent_runs WHERE id = ?').get('run_exec').provider === 'openai',
      'Same-value Agent Run immutable-field UPDATE remains legal'
    );
    expectThrows(
      'Agent Run delete',
      () => database.prepare('DELETE FROM agent_runs WHERE id = ?').run('run_exec'),
      'cannot be deleted'
    );
    expectReplacePreserved(
      database,
      'agent_runs',
      'run_exec',
      'Agent Run INSERT OR REPLACE',
      () => addRun(database, {
        id: 'run_exec',
        runType: 'execution',
        taskId: domain.taskId,
        planId: domain.planId
      }),
      'already exists'
    );

    const beforeProfileChange = database.prepare('SELECT * FROM agent_runs WHERE id = ?').get('run_exec');
    database.prepare(`
      UPDATE agent_profiles
      SET provider = 'anthropic', model = 'claude-later', version = version + 1,
          status = 'archived', updated_at = ?
      WHERE id = ?
    `).run(T1, 'agent1');
    const afterProfileChange = database.prepare('SELECT * FROM agent_runs WHERE id = ?').get('run_exec');
    expect(
      afterProfileChange.provider === beforeProfileChange.provider
        && afterProfileChange.model === beforeProfileChange.model
        && afterProfileChange.profile_snapshot_json === beforeProfileChange.profile_snapshot_json
        && afterProfileChange.agent_profile_version === beforeProfileChange.agent_profile_version,
      'Updating Agent Profile does not alter an existing Run configuration snapshot'
    );

    addRun(database, {
      id: 'run_worktree_a',
      runType: 'execution',
      taskId: domain.secondTaskId,
      planId: domain.planId,
      agentProfileId: domain.otherProfileId,
      attempt: 7,
      state: 'dispatching',
      worktreePath: '/workspace/worktrees/run-a',
      branch: 'minimap/run-a',
      baseCommit: 'base-commit-a'
    });
    expectThrows(
      'Duplicate write worktree path',
      () => addRun(database, {
        id: 'run_worktree_duplicate',
        runType: 'execution',
        taskId: domain.secondTaskId,
        planId: domain.planId,
        agentProfileId: domain.otherProfileId,
        attempt: 8,
        worktreePath: '/workspace/worktrees/run-a',
        branch: 'minimap/run-b',
        baseCommit: 'base-commit-a'
      }),
      'already exists'
    );
    expectThrows(
      'Duplicate write branch',
      () => addRun(database, {
        id: 'run_branch_duplicate',
        runType: 'execution',
        taskId: domain.secondTaskId,
        planId: domain.planId,
        agentProfileId: domain.otherProfileId,
        attempt: 9,
        worktreePath: '/workspace/worktrees/run-b',
        branch: 'minimap/run-a',
        baseCommit: 'base-commit-a'
      }),
      'already exists'
    );
    expectRowPreserved(
      database,
      'agent_runs',
      'run_worktree_a',
      'Assigned worktree identity update',
      () => database.prepare('UPDATE agent_runs SET worktree_path = ? WHERE id = ?')
        .run('/workspace/worktrees/changed', 'run_worktree_a'),
      'immutable'
    );
    database.prepare('UPDATE agent_runs SET head_commit = ? WHERE id = ?').run('head-commit-a', 'run_worktree_a');
    expect(
      database.prepare('SELECT head_commit FROM agent_runs WHERE id = ?').get('run_worktree_a').head_commit === 'head-commit-a',
      'Agent Run allows one-time head_commit assignment'
    );
    expectThrows(
      'Assigned head_commit update',
      () => database.prepare('UPDATE agent_runs SET head_commit = ? WHERE id = ?')
        .run('head-commit-b', 'run_worktree_a'),
      'immutable'
    );

    addApprovedPlan(database, {
      id: 'plan3',
      projectId: domain.projectId,
      missionId: domain.missionId,
      version: 3,
      planHash: HASH_C,
      supersedePlanId: domain.planId
    });
    expect(
      Boolean(database.prepare('SELECT 1 AS found FROM agent_runs WHERE id = ?').get('run_exec')),
      'Superseding a historical Plan preserves existing Agent Runs'
    );
    expectThrows(
      'New Execution Run against a superseded Plan',
      () => addRun(database, {
        id: 'run_after_supersede',
        runType: 'execution',
        taskId: domain.taskId,
        planId: domain.planId,
        agentProfileId: domain.otherProfileId,
        attempt: 6
      }),
      'logical identity'
    );

    const missionStatePlan = explainPlan(
      database,
      'SELECT id FROM agent_runs WHERE mission_id = ? AND state = ?',
      domain.missionId,
      'pending'
    );
    expect(missionStatePlan.includes('idx_agent_runs_mission_state'), 'Agent Run Mission/state query uses idx_agent_runs_mission_state');
    const leasePlan = explainPlan(
      database,
      'SELECT id FROM agent_runs WHERE state = ? AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ORDER BY lease_expires_at',
      'running',
      T2
    );
    expect(leasePlan.includes('idx_agent_runs_lease_expiry'), 'Agent Run lease expiry scan uses idx_agent_runs_lease_expiry');
    const attemptPlan = explainPlan(
      database,
      'SELECT id FROM agent_runs WHERE mission_id = ? AND logical_run_key = ? AND attempt = ?',
      domain.missionId,
      `workstream:${domain.taskId}`,
      1
    );
    expect(attemptPlan.includes('USING INDEX'), 'Agent Run logical identity/attempt lookup uses the unique attempt index');
    const profilePlan = explainPlan(
      database,
      'SELECT id FROM agent_runs WHERE project_id = ? AND agent_profile_id = ?',
      domain.projectId,
      domain.agentProfileId
    );
    expect(profilePlan.includes('idx_agent_runs_agent_profile'), 'Agent Run Profile lookup uses idx_agent_runs_agent_profile');

    integrityClean(database, 'Agent Run constraints');
  });
}

function explainPlan(database, sql, ...values) {
  return database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map((row) => row.detail).join(' ');
}

function runRunEventTests() {
  withDb((database) => {
    createRuntimeFreshDb(database);
    const domain = seedDomain(database);
    addRun(database, {
      id: 'run_event_parent',
      runType: 'execution',
      taskId: domain.taskId,
      planId: domain.planId
    });
    addRun(database, {
      id: 'run_event_other_mission',
      missionId: domain.otherMissionId,
      runType: 'planner',
      logicalRunKey: 'planner:other-mission'
    });

    addRunEvent(database, {
      id: 'event_mission',
      missionId: domain.missionId,
      type: 'mission.created',
      sequence: 1,
      source: 'server',
      summary: 'Mission created'
    });
    addRunEvent(database, {
      id: 'event_run',
      missionId: domain.missionId,
      runId: 'run_event_parent',
      type: 'run.started',
      sequence: 2,
      source: 'worker',
      summary: 'Run started'
    });
    addRunEvent(database, {
      id: 'event_subagent',
      missionId: domain.missionId,
      runId: 'run_event_parent',
      runtimeAgentId: 'native-subagent-1',
      type: 'subagent.created',
      sequence: 3,
      source: 'runtime_subagent',
      sourceRuntime: 'codex',
      summary: 'Native subagent created',
      payloadJson: '{"depth":1}'
    });
    addRunEvent(database, {
      id: 'event_future',
      missionId: domain.missionId,
      runId: 'run_event_parent',
      type: 'future.custom.event',
      sequence: 4,
      source: 'server',
      summary: 'Future event type remains extensible'
    });
    addRunEvent(database, {
      id: 'event_other_mission_same_sequence',
      missionId: domain.otherMissionId,
      type: 'mission.created',
      sequence: 1,
      source: 'server',
      summary: 'Other mission sequence namespace'
    });

    const cursorRows = database.prepare(`
      SELECT id, sequence FROM run_events
      WHERE mission_id = ? AND sequence > ?
      ORDER BY sequence
    `).all(domain.missionId, 1);
    expect(
      cursorRows.map((row) => row.sequence).join(',') === '2,3,4',
      'Mission cursor query returns subsequent events in deterministic sequence order'
    );
    expect(
      database.prepare(`
        SELECT sequence FROM run_events WHERE run_id = ? ORDER BY sequence
      `).all('run_event_parent').map((row) => row.sequence).join(',') === '2,3,4',
      'Run event history can be queried independently of Mission order'
    );
    expect(
      database.prepare(`
        SELECT id FROM run_events WHERE mission_id = ? AND type = ? ORDER BY sequence
      `).all(domain.missionId, 'subagent.created')[0]?.id === 'event_subagent',
      'Mission events can be filtered by extensible event type'
    );
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM run_events').get().count === 5,
      'Different Missions can reuse the same event sequence number'
    );

    expectThrows(
      'Duplicate Run Event ID',
      () => addRunEvent(database, {
        id: 'event_mission',
        sequence: 5,
        type: 'mission.created',
        summary: 'duplicate id'
      }),
      'already exists'
    );
    expectThrows(
      'Duplicate Mission event sequence',
      () => addRunEvent(database, {
        id: 'event_duplicate_sequence',
        missionId: domain.missionId,
        sequence: 2,
        type: 'mission.blocked',
        summary: 'duplicate sequence'
      }),
      'already exists'
    );
    for (const sequence of [0, 1.5, OVERFLOW_INTEGER, null]) {
      expectThrows(
        `Run Event invalid sequence ${String(sequence)}`,
        () => addRunEvent(database, {
          id: `event_bad_sequence_${String(sequence)}`,
          missionId: domain.missionId,
          sequence,
          type: 'mission.blocked',
          summary: 'invalid sequence'
        })
      );
    }
    expectThrows(
      'Run Event cross-Mission Run relation',
      () => addRunEvent(database, {
        id: 'event_cross_mission_run',
        missionId: domain.missionId,
        runId: 'run_event_other_mission',
        sequence: 6,
        type: 'run.started',
        summary: 'cross mission'
      }),
      'FOREIGN KEY'
    );
    expectThrows(
      'Runtime Subagent event without parent Run',
      () => addRunEvent(database, {
        id: 'event_runtime_without_run',
        missionId: domain.missionId,
        runtimeAgentId: 'orphan-subagent',
        sequence: 6,
        type: 'subagent.created',
        summary: 'missing parent run'
      }),
      'require a parent run'
    );
    for (const [index, payloadJson] of [
      '{',
      '[]',
      'null',
      JSON.stringify({ text: 'x'.repeat(65536) })
    ].entries()) {
      expectThrows(
        `Run Event invalid payload ${payloadJson.slice(0, 12)}`,
        () => addRunEvent(database, {
          id: `event_bad_payload_${index}`,
          missionId: domain.missionId,
          sequence: 20 + index,
          type: 'future.invalid',
          summary: 'invalid payload',
          payloadJson
        })
      );
    }

    expectRowPreserved(
      database,
      'run_events',
      'event_run',
      'Run Event update',
      () => database.prepare('UPDATE run_events SET summary = ? WHERE id = ?').run('changed', 'event_run'),
      'append-only'
    );
    expectRowPreserved(
      database,
      'run_events',
      'event_run',
      'Run Event delete',
      () => database.prepare('DELETE FROM run_events WHERE id = ?').run('event_run'),
      'append-only'
    );
    expectReplacePreserved(
      database,
      'run_events',
      'event_run',
      'Run Event INSERT OR REPLACE',
      () => addRunEvent(database, {
        id: 'event_run',
        missionId: domain.missionId,
        runId: 'run_event_parent',
        sequence: 50,
        type: 'run.failed',
        summary: 'replacement'
      }),
      'already exists'
    );

    const missionCursorPlan = explainPlan(
      database,
      'SELECT id FROM run_events WHERE mission_id = ? AND sequence > ? ORDER BY sequence',
      domain.missionId,
      1
    );
    expect(missionCursorPlan.includes('USING INDEX'), 'Mission cursor query uses the Mission sequence unique index');
    const runHistoryPlan = explainPlan(
      database,
      'SELECT id FROM run_events WHERE run_id = ? ORDER BY sequence',
      'run_event_parent'
    );
    expect(runHistoryPlan.includes('idx_run_events_run_sequence'), 'Run event history query uses idx_run_events_run_sequence');
    const typePlan = explainPlan(
      database,
      'SELECT id FROM run_events WHERE mission_id = ? AND type = ? ORDER BY sequence',
      domain.missionId,
      'run.started'
    );
    expect(typePlan.includes('idx_run_events_mission_type_sequence'), 'Mission event type query uses idx_run_events_mission_type_sequence');
    integrityClean(database, 'Run Event constraints');
  });
}

function runArtifactTests() {
  withDb((database) => {
    createRuntimeFreshDb(database);
    const domain = seedDomain(database);
    addRun(database, {
      id: 'run_artifact_parent',
      runType: 'execution',
      taskId: domain.taskId,
      planId: domain.planId
    });
    addRun(database, {
      id: 'run_artifact_other_mission',
      missionId: domain.otherMissionId,
      runType: 'planner',
      logicalRunKey: 'planner:artifact-other'
    });

    addArtifact(database, {
      id: 'artifact_impl',
      runId: 'run_artifact_parent',
      artifactType: 'implementation',
      name: 'Implementation patch',
      storageRef: 'artifacts/run_artifact_parent/change.patch',
      checksum: HASH_A,
      sizeBytes: 2048,
      commitId: 'commit-a'
    });
    addArtifact(database, {
      id: 'artifact_mission_report',
      runId: null,
      artifactType: 'test_report',
      name: 'Mission test report',
      storageRef: 'artifacts/mission/test-report.json',
      checksum: HASH_B,
      sizeBytes: 512
    });
    addArtifact(database, {
      id: 'artifact_custom',
      runId: 'run_artifact_parent',
      artifactType: 'future.custom_artifact',
      name: 'Future artifact type',
      storageKind: 'opaque_ref',
      storageRef: 's3://bucket/key',
      checksum: HASH_C,
      sizeBytes: 0
    });
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM artifacts').get().count === 3,
      'Artifact supports file, Mission-level, zero-byte, opaque-reference, and future artifact types'
    );

    const contentBeforeVerification = database.prepare(`
      SELECT checksum, size_bytes, storage_ref, metadata_json, commit_id
      FROM artifacts WHERE id = 'artifact_mission_report'
    `).get();
    database.prepare(`
      UPDATE artifacts
      SET verification_status = 'verified',
          verification_result_json = '{"ok":true}',
          verified_at = ?
      WHERE id = 'artifact_mission_report'
    `).run(T1);
    const verified = database.prepare(`
      SELECT verification_status, verification_result_json, verified_at
      FROM artifacts WHERE id = 'artifact_mission_report'
    `).get();
    expect(
      verified.verification_status === 'verified'
        && JSON.parse(verified.verification_result_json).ok === true
        && verified.verified_at === T1,
      'Artifact verification result can be updated independently of content identity'
    );
    database.prepare(`
      UPDATE artifacts
      SET verification_status = 'failed',
          verification_result_json = '{"ok":false,"reason":"fixture"}'
      WHERE id = 'artifact_mission_report'
    `).run();
    expect(
      database.prepare('SELECT verification_status FROM artifacts WHERE id = ?').get('artifact_mission_report').verification_status === 'failed',
      'Artifact verification result supports explicit failed re-verification'
    );
    const contentAfterVerification = database.prepare(`
      SELECT checksum, size_bytes, storage_ref, metadata_json, commit_id
      FROM artifacts WHERE id = 'artifact_mission_report'
    `).get();
    expect(
      JSON.stringify(contentAfterVerification) === JSON.stringify(contentBeforeVerification),
      'Updating Artifact verification fields does not change immutable content identity'
    );

    for (const [index, checksum] of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), null].entries()) {
      expectThrows(
        `Artifact invalid checksum ${String(checksum)}`,
        () => addArtifact(database, {
          id: `artifact_bad_checksum_${index}`,
          checksum
        })
      );
    }
    expectThrows(
      'Artifact unsupported checksum algorithm',
      () => addArtifact(database, { id: 'artifact_bad_algorithm', checksumAlgorithm: 'md5' })
    );
    for (const sizeBytes of [-1, 1.5, OVERFLOW_INTEGER, null]) {
      expectThrows(
        `Artifact invalid size_bytes ${String(sizeBytes)}`,
        () => addArtifact(database, {
          id: `artifact_bad_size_${String(sizeBytes)}`,
          sizeBytes
        })
      );
    }
    for (const [index, metadataJson] of [
      '{',
      '[]',
      'null',
      JSON.stringify({ text: 'x'.repeat(65536) })
    ].entries()) {
      expectThrows(
        `Artifact invalid metadata ${metadataJson.slice(0, 12)}`,
        () => addArtifact(database, {
          id: `artifact_bad_metadata_${index}`,
          metadataJson
        })
      );
    }
    expectThrows(
      'Artifact invalid verification status',
      () => addArtifact(database, { id: 'artifact_bad_status', verificationStatus: 'unknown' })
    );
    expectThrows(
      'Pending Artifact with verification evidence',
      () => addArtifact(database, {
        id: 'artifact_pending_with_evidence',
        verificationStatus: 'pending',
        verifiedAt: T1,
        verificationResultJson: '{"ok":true}'
      })
    );
    for (const [index, storageRef] of [
      '../secret',
      'a/../secret',
      '/etc/passwd',
      'C:\\secret.txt',
      '\\\\server\\share',
      '..'
    ].entries()) {
      expectThrows(
        `Artifact unsafe relative path ${storageRef}`,
        () => addArtifact(database, {
          id: `artifact_bad_path_${index}`,
          storageRef
        }),
        'escapes'
      );
    }
    expectThrows(
      'Artifact cross-Mission Run relation',
      () => addArtifact(database, {
        id: 'artifact_cross_run',
        missionId: domain.missionId,
        runId: 'run_artifact_other_mission'
      }),
      'FOREIGN KEY'
    );
    expectThrows(
      'Artifact cross-project Mission relation',
      () => addArtifact(database, {
        id: 'artifact_cross_project',
        projectId: domain.projectId,
        missionId: domain.foreignMissionId
      }),
      'FOREIGN KEY'
    );

    for (const [label, sql, value] of [
      ['checksum', 'UPDATE artifacts SET checksum = ? WHERE id = ?', HASH_C],
      ['storage ref', 'UPDATE artifacts SET storage_ref = ? WHERE id = ?', 'artifacts/changed.patch'],
      ['metadata', 'UPDATE artifacts SET metadata_json = ? WHERE id = ?', '{"changed":true}'],
      ['commit', 'UPDATE artifacts SET commit_id = ? WHERE id = ?', 'commit-changed'],
      ['size', 'UPDATE artifacts SET size_bytes = ? WHERE id = ?', 999]
    ]) {
      expectRowPreserved(
        database,
        'artifacts',
        'artifact_impl',
        `Artifact immutable content ${label}`,
        () => database.prepare(sql).run(value, 'artifact_impl'),
        'immutable'
      );
    }
    database.prepare('UPDATE artifacts SET checksum = checksum WHERE id = ?').run('artifact_impl');
    expect(
      database.prepare('SELECT checksum FROM artifacts WHERE id = ?').get('artifact_impl').checksum === HASH_A,
      'Same-value Artifact content UPDATE remains legal'
    );
    expectThrows(
      'Artifact delete',
      () => database.prepare('DELETE FROM artifacts WHERE id = ?').run('artifact_impl'),
      'cannot be deleted'
    );
    expectReplacePreserved(
      database,
      'artifacts',
      'artifact_impl',
      'Artifact INSERT OR REPLACE',
      () => addArtifact(database, {
        id: 'artifact_impl',
        runId: 'run_artifact_parent',
        checksum: HASH_C
      }),
      'already exists'
    );
    const missionArtifactPlan = explainPlan(
      database,
      'SELECT id FROM artifacts WHERE mission_id = ? ORDER BY created_at, id',
      domain.missionId
    );
    expect(missionArtifactPlan.includes('idx_artifacts_mission_created'), 'Artifact Mission query uses idx_artifacts_mission_created');
    const runArtifactPlan = explainPlan(
      database,
      'SELECT id FROM artifacts WHERE run_id = ? ORDER BY created_at, id',
      'run_artifact_parent'
    );
    expect(runArtifactPlan.includes('idx_artifacts_run_created'), 'Artifact Run query uses idx_artifacts_run_created');
    const artifactTypePlan = explainPlan(
      database,
      'SELECT id FROM artifacts WHERE mission_id = ? AND artifact_type = ? ORDER BY created_at, id',
      domain.missionId,
      'implementation'
    );
    expect(artifactTypePlan.includes('idx_artifacts_mission_type_created'), 'Artifact Mission/type query uses idx_artifacts_mission_type_created');
    const verificationPlan = explainPlan(
      database,
      'SELECT id FROM artifacts WHERE mission_id = ? AND verification_status = ? ORDER BY created_at',
      domain.missionId,
      'verified'
    );
    expect(verificationPlan.includes('idx_artifacts_verification'), 'Artifact verification query uses idx_artifacts_verification');
    integrityClean(database, 'Artifact constraints');
  });
}

function runHumanDecisionRunTests() {
  withDb((database) => {
    createRuntimeFreshDb(database);
    const domain = seedDomain(database);
    addRun(database, {
      id: 'run_decision_parent',
      runType: 'execution',
      taskId: domain.taskId,
      planId: domain.planId
    });
    addRun(database, {
      id: 'run_decision_reviewer',
      runType: 'reviewer',
      logicalRunKey: 'reviewer:decision-fixture'
    });
    addRun(database, {
      id: 'run_decision_other_mission',
      missionId: domain.otherMissionId,
      runType: 'planner',
      logicalRunKey: 'planner:decision-other'
    });

    addRunDecision(database, {
      id: 'decision_pending_run',
      runId: 'run_decision_parent',
      status: 'pending'
    });
    addRunDecision(database, {
      id: 'decision_resolved_run',
      runId: 'run_decision_parent',
      status: 'rejected'
    });
    expect(
      database.prepare(`
        SELECT COUNT(*) AS count FROM human_decisions
        WHERE run_id = ? AND status IN ('pending', 'rejected')
      `).get('run_decision_parent').count === 2,
      'Human Decisions can optionally link to a same-Mission Agent Run'
    );
    expect(
      database.prepare('SELECT run_id FROM human_decisions WHERE id = ?').get(`dec_${domain.planId}`).run_id === null,
      'Existing Mission decisions can keep run_id NULL'
    );
    expectThrows(
      'Human Decision cross-Mission Run relation',
      () => addRunDecision(database, {
        id: 'decision_cross_run',
        runId: 'run_decision_other_mission'
      }),
      'relation is inconsistent'
    );
    expectThrows(
      'run_recovery Human Decision without Run',
      () => addRunDecision(database, {
        id: 'decision_run_recovery_without_run',
        runId: null
      }),
      'relation is inconsistent'
    );
    expectRowPreserved(
      database,
      'human_decisions',
      'decision_pending_run',
      'Human Decision run_id update',
      () => database.prepare('UPDATE human_decisions SET run_id = ? WHERE id = ?')
        .run('run_decision_reviewer', 'decision_pending_run'),
      'immutable'
    );
    expectRowPreserved(
      database,
      'human_decisions',
      'decision_pending_run',
      'Pending Human Decision linked to a Run delete',
      () => database.prepare('DELETE FROM human_decisions WHERE id = ?').run('decision_pending_run'),
      'cannot be deleted'
    );
    expectReplacePreserved(
      database,
      'human_decisions',
      'decision_pending_run',
      'Human Decision linked to Run INSERT OR REPLACE',
      () => database.prepare(`
        INSERT OR REPLACE INTO human_decisions(
          id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
          type, status, title, question, context_json, options_json, risk_level,
          requested_by, requested_at, expires_at, resolution_json, resolved_by,
          resolved_at, run_id
        ) VALUES (?, ?, ?, NULL, NULL, NULL, 'run_recovery', 'pending', 'Replacement',
          'Replace?', '{}', '[]', 'medium', 'supervisor', ?, NULL, NULL, NULL, NULL, ?)
      `).run(
        'decision_pending_run', domain.projectId, domain.missionId, T0, 'run_decision_reviewer'
      ),
      'already exists'
    );
    integrityClean(database, 'Human Decision run_id constraints');
  });
}

function runAuditRegressions() {
  withDb((db) => {
    createRuntimeFreshDb(db);
    db.exec('PRAGMA recursive_triggers=OFF');
    seedDomain(db);
    addRun(db, { runType: 'execution', taskId: 'task1', planId: 'plan1' });
    addRun(db, { id: 'run2' });
    addRunEvent(db);
    addArtifact(db);
    addRunDecision(db);
    for (const table of V10_TABLES) {
      expect(db.prepare('SELECT wr FROM pragma_table_list WHERE name = ?').get(table).wr === 1,
        table + ' has no implicit replacement key');
    }
    expectRowPreserved(db, 'human_decisions', 'decision_run1', 'Explicit rowid replacement',
      () => db.exec(`INSERT OR REPLACE INTO human_decisions
        (rowid, id, project_id, mission_id, type, title, question, requested_by, requested_at)
        SELECT rowid, 'replacement', project_id, mission_id, 'clarification', title, question, requested_by, requested_at
        FROM human_decisions WHERE id='decision_run1'`), 'inconsistent');
    expectRowPreserved(db, 'human_decisions', 'decision_run1', 'Update rowid collision',
      () => db.exec(`UPDATE OR REPLACE human_decisions SET rowid =
        (SELECT rowid FROM human_decisions WHERE id='decision_run1') WHERE id='dec_plan1'`), 'immutable');
    db.exec("UPDATE agent_runs SET branch='main1', worktree_path='wt1', base_commit='abc' WHERE id='run1'");
    for (const [branch, path] of [['main1','wt2'], ['other','wt1']]) {
      expectRowPreserved(db, 'agent_runs', 'run1', 'Worktree collision ' + path + '/' + branch,
        () => db.prepare("UPDATE OR REPLACE agent_runs SET branch=?, worktree_path=?, base_commit='abc' WHERE id='run2'")
          .run(branch, path), 'workspace');
      expect(JSON.parse(rowSnapshot(db, 'agent_runs', 'run2')).worktree_path === null, 'Failed allocation stays unassigned');
    }
    db.exec("UPDATE agent_runs SET branch='other', worktree_path='wt2', base_commit='abc' WHERE id='run2'");

    const profile = { ...makeProfileSnapshot(), id: 'agent1', version: 1 };
    const raw = canonicalJson(buildAgentProfileSnapshot(profile));
    for (const json of [
      raw.slice(0,-1) + ',"model":"different"}',
      raw.slice(0,-1) + ',"mo\\u0064el":"different"}',
      raw.replace('"tokens":1000', '"tokens":1000,"tokens":1000'),
      raw.replace('"tokens":1000', '"tokens":"1000"')
    ]) {
      expectThrows('Ambiguous or changed profile', () => addRun(db, {id: 'bad', profileSnapshotJson: json}), 'profile snapshot');
    }
    addProfile(db, { id: 'unordered', name: 'Legacy', capabilities: { z: ['one','two'], a: true } });
    const ordered = buildAgentProfileSnapshot({ ...profile, id: 'unordered', name: 'Legacy', capabilities: { a: true, z: ['one','two'] } });
    addRun(db, { id: 'current', agentProfileId: 'unordered', profileSnapshotJson: canonicalJson(ordered) });
    ordered.capabilities.z.reverse();
    expectThrows('Array order remains significant', () => addRun(db, {
      id: 'reversed', agentProfileId: 'unordered', profileSnapshotJson: canonicalJson(ordered)
    }), 'profile snapshot');
    const recover = db.prepare(`INSERT INTO human_decisions
      (id,project_id,mission_id,run_id,task_id,plan_id,type,title,question,requested_by,requested_at)
      VALUES (?, 'prj1', 'mis1', 'run1', ?, ?, 'run_recovery', 'Retry', 'Retry?', 'user', ?)`);
    expectThrows('Recovery on another task', () => recover.run('bad_task','task2','plan1',T0), 'inconsistent');
    expectThrows('Recovery on another plan', () => recover.run('bad_plan',null,'plan2',T0), 'inconsistent');
    recover.run('matched', 'task1', 'plan1', T0);
    for (const checksum of [HASH_A + '\0unexpected', HASH_A.slice(1) + '\0', Buffer.from(HASH_A)]) {
      expectThrows('Invalid checksum representation', () => addArtifact(db, { id: 'bad_digest', checksum }), 'CHECK');
    }
    integrityClean(db, 'Audit regressions');
  });
}

function runMain() {
  console.log('Migration v10 correctness...');
  runMigrationCorrectnessTests();
  console.log('Migration v10 fault injection...');
  runMigrationFaultTests();
  console.log('Agent Run schema...');
  runAgentRunTests();
  console.log('Run Event schema...');
  runRunEventTests();
  console.log('Artifact schema...');
  runArtifactTests();
  console.log('Human Decision run relation...');
  runHumanDecisionRunTests();
  runAuditRegressions();
  console.log('migration 10 passed');
}

runMain();
