import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const T0 = '2026-12-15T00:00:00.000Z';
const T1 = '2026-12-15T01:00:00.000Z';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const MAX_SAFE_INTEGER = 9007199254740991;
const OVERFLOW_INTEGER = 9007199254740992;
const V9_TABLES = ['project_charters', 'agent_profiles', 'missions', 'mission_plans', 'human_decisions'];
const V9_TRIGGERS = [
  'projects_v9_identity_insert',
  'projects_v9_identity_immutable_update',
  'tasks_v9_identity_insert',
  'tasks_v9_immutable_update',
  'tasks_v9_mission_blocked_by_update',
  'peer_asks_v9_no_replace_insert',
  'peer_asks_v9_identity_immutable_update',
  'project_charters_v9_no_replace_insert',
  'project_charters_v9_immutable_update',
  'project_charters_v9_no_delete',
  'agent_profiles_v9_no_replace_insert',
  'agent_profiles_v9_identity_immutable_update',
  'missions_v9_no_replace_insert',
  'missions_v9_identity_immutable_update',
  'mission_plans_v9_no_replace_insert',
  'mission_plans_v9_insert_unapproved',
  'mission_plans_v9_content_immutable_update',
  'mission_plans_v9_validation_immutable_update',
  'mission_plans_v9_history_guard',
  'mission_plans_v9_superseded_guard',
  'mission_plans_v9_approval_guard',
  'mission_plans_v9_delete_guard',
  'human_decisions_v9_no_replace_insert',
  'human_decisions_v9_relations_insert',
  'human_decisions_v9_immutable_update',
  'human_decisions_v9_delete_guard',
  'task_dependencies_v9_no_replace_insert',
  'task_dependencies_v9_mission_insert',
  'task_dependencies_v9_immutable_update',
  'task_dependencies_v9_no_delete'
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

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function normalizeSql(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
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
      sql: V9_TABLES.includes(table.name) ? normalizeSql(table.sql) : null
    };
  }
  const triggers = objects.filter((row) => row.type === 'trigger').map((row) => ({
    name: row.name,
    table: row.tbl_name,
    sql: normalizeSql(row.sql)
  }));
  return { tables, triggers };
}

function assertSchemaEquivalent(left, right, label) {
  expect(JSON.stringify(left) === JSON.stringify(right), label);
}

function assertForeignKeysResolvable(database) {
  const tableNames = new Set(database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
  `).all().map((row) => row.name));
  for (const table of tableNames) {
    const foreignKeys = database.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all();
    for (const foreignKey of foreignKeys) {
      if (!tableNames.has(foreignKey.table)) {
        throw new Error(`${table}.${foreignKey.from} references missing table ${foreignKey.table}`);
      }
    }
  }
}

function addProject(database, id, prefix, title = `Project ${prefix}`) {
  database.prepare(`
    INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at)
    VALUES (?, ?, ?, 'shared', 'owner', ?, NULL)
  `).run(id, prefix, title, T0);
}

function addCharter(database, options = {}) {
  const {
    id = 'chr1',
    projectId = 'prj1',
    version = 1,
    schemaVersion = 1,
    charterJson = '{"goal":"build","constraints":[],"acceptance":[],"budget":{}}',
    charterHash = HASH_A,
    createdBy = 'owner',
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO project_charters(id, project_id, version, schema_version, charter_json, charter_hash, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, projectId, version, schemaVersion, charterJson, charterHash, createdBy, T0);
}

function addProfile(database, options = {}) {
  const {
    id = 'agent1',
    projectId = 'prj1',
    name = 'Primary Agent',
    role = 'developer',
    provider = 'deepseek',
    executorType = 'cli',
    model = 'model-a',
    reasoningLevel = 'high',
    capabilitiesJson = '{"native_subagents":"unknown"}',
    permissionScopeJson = '{"write":["src/**"]}',
    budgetJson = '{"tokens":1000}',
    credentialRef = 'env:AGENT_KEY',
    version = 1,
    status = 'active',
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO agent_profiles(
      id, project_id, name, role, provider, executor_type, model, reasoning_level,
      capabilities_json, permission_scope_json, budget_json, credential_ref,
      version, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, projectId, name, role, provider, executorType, model, reasoningLevel,
    capabilitiesJson, permissionScopeJson, budgetJson, credentialRef,
    version, status, T0, T0
  );
}

function addMission(database, options = {}) {
  const {
    id = 'mis1',
    projectId = 'prj1',
    charterVersion = 1,
    goal = 'Deliver the milestone',
    state = 'draft',
    workspaceRoot = '/workspace/project',
    baseCommit = null,
    leadAgentId = 'agent1',
    concurrencyLimit = 1,
    budgetJson = '{"tokens":10000}',
    createdBy = 'owner',
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO missions(
      id, project_id, charter_version, goal, state, workspace_root, base_commit,
      lead_agent_id, concurrency_limit, budget_json, created_by, created_at, updated_at,
      started_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
  `).run(
    id, projectId, charterVersion, goal, state, workspaceRoot, baseCommit,
    leadAgentId, concurrencyLimit, budgetJson, createdBy, T0, T0
  );
}

function addPlan(database, options = {}) {
  const {
    id = 'plan1',
    projectId = 'prj1',
    missionId = 'mis1',
    version = 1,
    schemaVersion = 1,
    planJson = '{"goal":"deliver","workstreams":[]}',
    planHash = HASH_A,
    status = 'valid',
    validationResultJson = status === 'draft' ? null : '{"valid":true}',
    validatedAt = status === 'draft' ? null : T0,
    approvalDecisionId = null,
    approvedBy = null,
    approvedAt = null,
    supersededAt = null,
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO mission_plans(
      id, project_id, mission_id, version, schema_version, plan_json, plan_hash,
      status, validation_result_json, validated_at, approval_decision_id, approved_by,
      approved_at, created_by, created_at, superseded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner', ?, ?)
  `).run(
    id, projectId, missionId, version, schemaVersion, planJson, planHash,
    status, validationResultJson, validatedAt, approvalDecisionId, approvedBy,
    approvedAt, T0, supersededAt
  );
}

function addDecision(database, options = {}) {
  const {
    id = 'dec1',
    projectId = 'prj1',
    missionId = 'mis1',
    planId = 'plan1',
    taskId = null,
    relatedPeerAskId = null,
    type = 'plan_approval',
    status = 'pending',
    title = 'Approve plan',
    question = 'Approve this plan?',
    contextJson = '{}',
    optionsJson = '["approve","reject"]',
    riskLevel = 'medium',
    requestedBy = 'owner',
    expiresAt = null,
    resolutionJson = status === 'approved' || status === 'rejected' ? '{"decision":"approve"}' : null,
    resolvedBy = status === 'approved' || status === 'rejected' ? 'owner' : null,
    resolvedAt = status === 'pending' ? null : T0,
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO human_decisions(
      id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
      type, status, title, question, context_json, options_json, risk_level,
      requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, projectId, missionId, planId, taskId, relatedPeerAskId,
    type, status, title, question, contextJson, optionsJson, riskLevel,
    requestedBy, T0, expiresAt, resolutionJson, resolvedBy, resolvedAt
  );
}

function resolveDecision(database, id, status = 'approved', resolvedBy = 'owner', resolvedAt = T0) {
  database.prepare(`
    UPDATE human_decisions
    SET status = ?, resolution_json = '{"decision":"approve"}', resolved_by = ?, resolved_at = ?
    WHERE id = ? AND status = 'pending'
  `).run(status, resolvedBy, resolvedAt, id);
}

function approvePlan(database, planId, decisionId, approvedBy = 'owner', approvedAt = T0) {
  database.prepare(`
    UPDATE mission_plans
    SET status = 'approved', approval_decision_id = ?, approved_by = ?, approved_at = ?
    WHERE id = ? AND status = 'valid'
  `).run(decisionId, approvedBy, approvedAt, planId);
}

function supersedePlan(database, id, at = T1) {
  database.prepare(`
    UPDATE mission_plans SET status = 'superseded', superseded_at = ? WHERE id = ? AND status = 'approved'
  `).run(at, id);
}

function addApprovedPlan(database, options = {}) {
  const {
    id = 'plan1',
    projectId = 'prj1',
    missionId = 'mis1',
    version = 1,
    planJson = '{"goal":"deliver","workstreams":[]}',
    planHash = HASH_A,
    decisionId = `dec_${id}`,
    approvedBy = 'owner',
    approvedAt = T0
  } = options;
  addPlan(database, { id, projectId, missionId, version, planJson, planHash });
  addDecision(database, {
    id: decisionId,
    projectId,
    missionId,
    planId: id,
    type: 'plan_approval',
    status: 'approved',
    title: `Approve ${id}`,
    question: `Approve ${id}?`,
    resolvedBy: approvedBy,
    resolvedAt: approvedAt
  });
  approvePlan(database, id, decisionId, approvedBy, approvedAt);
  return decisionId;
}

function addLegacyTask(database, options = {}) {
  const {
    id = 'task1',
    projectId = 'prj1',
    prefix = 'P1',
    number = 1,
    state = 'ready',
    blockedBy = null,
    version = 1,
    title = `Task ${id}`,
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO tasks(
      id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
      priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
      lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
    ) VALUES (?, ?, ?, ?, 'work', ?, '', 'owner', 'normal', NULL, 'next', ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL)
  `).run(id, projectId, prefix, number, title, state, version, T0, T0, blockedBy);
}

function addMissionTask(database, options = {}) {
  const {
    id = 'mtask1',
    projectId = 'prj1',
    prefix = 'P1',
    number = 10,
    missionId = 'mis1',
    workstreamKey = 'backend',
    sourcePlanId = 'plan1',
    blockedBy = null,
    state = 'ready',
    title = `Mission task ${id}`,
    version = 1,
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO tasks(
      id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
      priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
      lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at,
      mission_id, workstream_key, source_plan_id
    ) VALUES (?, ?, ?, ?, 'work', ?, '', 'agent1', 'normal', NULL, 'next', ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, ?, ?, ?)
  `).run(
    id, projectId, prefix, number, title, state, version, T0, T0, blockedBy,
    missionId, workstreamKey, sourcePlanId
  );
}

function addDependency(database, options = {}) {
  const {
    id = 'dep1',
    taskId = 'mtask2',
    blockerId = 'mtask1',
    condition = 'done',
    createdAt = T0,
    resolvedAt = null
  } = options;
  database.prepare(`
    INSERT INTO task_dependencies(id, task_id, blocked_by_task_id, condition, created_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, taskId, blockerId, condition, createdAt, resolvedAt);
}

function addPeerAsk(database, options = {}) {
  const {
    id = 'ask1',
    taskId = 'task1',
    requestType = 'decision',
    recipientId = 'reviewer',
    question = 'Proceed?',
    createdBy = 'owner',
    replace = false
  } = options;
  database.prepare(`
    INSERT${replace ? ' OR REPLACE' : ''} INTO peer_asks(
      id, task_id, request_type, recipient_id, question, options_json, answer_json,
      status, created_by, created_at, answered_at
    ) VALUES (?, ?, ?, ?, ?, '["yes","no"]', NULL, 'open', ?, ?, NULL)
  `).run(id, taskId, requestType, recipientId, question, createdBy, T0);
}

function addMembership(database, options = {}) {
  const { id = 'mem1', projectId = 'prj1', subjectId = 'owner', role = 'manager' } = options;
  database.prepare(`
    INSERT INTO memberships(id, project_id, subject_id, role, status, created_at)
    VALUES (?, ?, ?, ?, 'active', ?)
  `).run(id, projectId, subjectId, role, T0);
}

function addTaskEvent(database, options = {}) {
  const { id = 'evt1', taskId = 'task1', action = 'add', actor = 'owner', requestId = 'req1' } = options;
  database.prepare(`
    INSERT INTO task_events(id, task_id, action, actor, at, from_state, to_state, note, context_json, request_id)
    VALUES (?, ?, ?, ?, ?, NULL, 'ready', '', '{}', ?)
  `).run(id, taskId, action, actor, T0, requestId);
}

function addIdempotency(database, options = {}) {
  const { key = 'key1', actor = 'owner', status = 201, body = '{"ok":true}', hash = null, requestId = null } = options;
  database.prepare(`
    INSERT INTO idempotency_keys(key, actor, status, body_json, created_at, request_hash, request_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(`${actor}:${key}`, actor, status, body, T0, hash, requestId);
}

function seedValidDomain(database, options = {}) {
  const { prefix = 'P1', projectId = 'prj1', missionId = 'mis1', planId = 'plan1', charterVersion = 1 } = options;
  addProject(database, projectId, prefix);
  addCharter(database, { id: `chr_${projectId}`, projectId, version: charterVersion });
  addProfile(database, { id: `agent_${projectId}`, projectId, name: `Agent ${prefix}` });
  addMission(database, {
    id: missionId,
    projectId,
    charterVersion,
    leadAgentId: `agent_${projectId}`,
    goal: `Mission ${missionId}`
  });
  addApprovedPlan(database, {
    id: planId,
    projectId,
    missionId,
    version: 1,
    decisionId: `dec_${planId}`,
    planJson: '{"goal":"deliver","workstreams":["alpha","beta"]}'
  });
  addMissionTask(database, {
    id: `${missionId}_task_a`,
    projectId,
    prefix,
    number: 10,
    missionId,
    workstreamKey: 'alpha',
    sourcePlanId: planId
  });
  addMissionTask(database, {
    id: `${missionId}_task_b`,
    projectId,
    prefix,
    number: 11,
    missionId,
    workstreamKey: 'beta',
    sourcePlanId: planId
  });
  addDependency(database, {
    id: `dep_${missionId}`,
    taskId: `${missionId}_task_b`,
    blockerId: `${missionId}_task_a`
  });
  return { projectId, missionId, planId, prefix };
}

function legacyBusinessSnapshot(database) {
  return {
    projects: database.prepare(`
      SELECT id, prefix, title, visibility, owner, created_at, archived_at
      FROM projects ORDER BY id
    `).all(),
    tasks: database.prepare(`
      SELECT id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
      FROM tasks ORDER BY id
    `).all(),
    taskEvents: database.prepare(`
      SELECT id, task_id, action, actor, at, from_state, to_state, note, context_json, request_id
      FROM task_events ORDER BY id
    `).all(),
    memberships: database.prepare(`
      SELECT id, project_id, subject_id, role, status, created_at
      FROM memberships ORDER BY id
    `).all(),
    peerAsks: database.prepare(`
      SELECT id, task_id, request_type, recipient_id, question, options_json, answer_json,
        status, created_by, created_at, answered_at
      FROM peer_asks ORDER BY id
    `).all(),
    idempotency: database.prepare(`
      SELECT key, actor, status, body_json, created_at, request_hash, request_id
      FROM idempotency_keys ORDER BY actor, key
    `).all(),
    dependencies: database.prepare(`
      SELECT id, task_id, blocked_by_task_id, condition, created_at, resolved_at
      FROM task_dependencies ORDER BY id
    `).all()
  };
}

function rowSnapshot(database, table, id) {
  return JSON.stringify(database.prepare(`SELECT * FROM ${quoteIdentifier(table)} WHERE id = ?`).get(id));
}

function expectReplacePreserves(database, table, id, label, operation, includes = 'already exists') {
  const before = rowSnapshot(database, table, id);
  expectThrows(label, operation, includes);
  expect(rowSnapshot(database, table, id) === before, `${label} preserves original row content`);
}

// A. Migration correctness and independently usable v9 schema.
withDb((database) => {
  const runtimeVersions = createRuntimeFreshDb(database);
  expect(runtimeVersions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11', 'Runtime base schema migrates through v11 while preserving v9');
  assertForeignKeysResolvable(database);
  const runtimeSnapshot = schemaSnapshot(database);
  expect(
    Object.keys(runtimeSnapshot.tables).includes('agent_runs')
      && Object.keys(runtimeSnapshot.tables).includes('run_events')
      && Object.keys(runtimeSnapshot.tables).includes('artifacts'),
    'full migration reaches v10 and establishes execution tables after v9'
  );
  expect(Object.keys(runtimeSnapshot.tables).some((name) => name === 'agent_run_attempts') === false, 'execution attempts remain in agent_runs without a redundant agent_run_attempts table');
  expect(V9_TRIGGERS.every((name) => runtimeSnapshot.triggers.some((trigger) => trigger.name === name)), 'Runtime migration installs all v9 triggers');
  const domain = seedValidDomain(database);
  expect(database.prepare('SELECT COUNT(*) AS count FROM project_charters').get().count === 1, 'v9 DML inserts project_charters');
  expect(database.prepare('SELECT COUNT(*) AS count FROM agent_profiles').get().count === 1, 'v9 DML inserts agent_profiles');
  expect(database.prepare('SELECT COUNT(*) AS count FROM missions').get().count === 1, 'v9 DML inserts missions');
  expect(database.prepare('SELECT COUNT(*) AS count FROM mission_plans').get().count === 1, 'v9 DML inserts mission_plans');
  expect(database.prepare('SELECT COUNT(*) AS count FROM human_decisions').get().count === 1, 'v9 DML inserts human_decisions without Run/Attempt tables');
  expect(database.prepare('SELECT COUNT(*) AS count FROM task_dependencies WHERE id = ?').get(`dep_${domain.missionId}`).count === 1, 'v9 DML inserts Mission task_dependencies');

  const schemaDb = new DatabaseSync(':memory:');
  schemaDb.exec('PRAGMA foreign_keys = ON');
  try {
    const schemaVersions = createSchemaPathDb(schemaDb);
    expect(schemaVersions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11', 'schema.sql build path migrates through v11 while preserving v9');
    assertForeignKeysResolvable(schemaDb);
    assertSchemaEquivalent(schemaSnapshot(schemaDb), runtimeSnapshot, 'schema.sql path and runtime migration chain have equivalent v9 Schema');
  } finally {
    schemaDb.close();
  }

  const upgraded = new DatabaseSync(':memory:');
  upgraded.exec('PRAGMA foreign_keys = ON');
  try {
    createV8Db(upgraded);
    const upgradedVersions = runMigrations(upgraded);
    expect(upgradedVersions.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11', 'v8 database upgrades through v9, v10 and v11');
    assertForeignKeysResolvable(upgraded);
    assertSchemaEquivalent(schemaSnapshot(upgraded), runtimeSnapshot, 'v8 upgrade and runtime migration chain have equivalent v9 Schema');
  } finally {
    upgraded.close();
  }
});

// schema.sql path: v9 triggers exist before Migration 3, while the version gate
// permits the one-time Legacy dependency backfill and closes after Migration 9.
withDb((database) => {
  database.exec(schema);
  addProject(database, 'prj_backfill', 'BK');
  addLegacyTask(database, { id: 'task_backfill_a', projectId: 'prj_backfill', prefix: 'BK', number: 1 });
  addLegacyTask(database, { id: 'task_backfill_b', projectId: 'prj_backfill', prefix: 'BK', number: 2, state: 'waiting', blockedBy: 'BK-1' });
  addLegacyTask(database, { id: 'task_backfill_c', projectId: 'prj_backfill', prefix: 'BK', number: 3 });
  const migrations = runMigrations(database);
  expect(migrations.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11', 'schema.sql + full Migration chain completes through v11');
  const backfilled = database.prepare(`
    SELECT id, task_id, blocked_by_task_id, condition, resolved_at
    FROM task_dependencies WHERE id = ?
  `).get('dep_task_backfill_b');
  expect(
    Boolean(backfilled)
      && backfilled.task_id === 'task_backfill_b'
      && backfilled.blocked_by_task_id === 'task_backfill_a'
      && backfilled.condition === 'done',
    'Migration 3 Legacy dependency backfill runs under schema.sql v9 triggers'
  );
  expect(Boolean(database.prepare('SELECT 1 AS found FROM schema_migrations WHERE version = 9').get()), 'Migration 9 version marks the one-time dependency gate closed');
  expectThrows(
    'New Legacy dependency after Migration 9',
    () => addDependency(database, {
      id: 'dep_after_v9',
      taskId: 'task_backfill_c',
      blockerId: 'task_backfill_a'
    }),
    'must share'
  );
  expect(database.prepare('SELECT COUNT(*) AS count FROM task_dependencies').get().count === 1, 'Rejected post-v9 Legacy dependency leaves only the historical row');
});

// Migration v9 requires the real v5/v8 dependency table and must not recreate it.
withDb((database) => {
  createV8Db(database);
  addProject(database, 'prj_no_dep', 'ND');
  addLegacyTask(database, { id: 'task_no_dep', projectId: 'prj_no_dep', prefix: 'ND', number: 1 });
  database.exec('DROP TABLE task_dependencies');
  const error = expectThrows(
    'Incomplete v8 migration',
    () => runMigrations(database),
    'task_dependencies'
  );
  expect(error.message.includes('数据库迁移 9 失败'), 'Incomplete v8 migration reports Migration 9 precondition failure');
  expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 8, 'Incomplete v8 migration leaves schema version at 8');
  const taskColumns = database.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name);
  expect(!taskColumns.includes('mission_id') && !taskColumns.includes('workstream_key') && !taskColumns.includes('source_plan_id'), 'Incomplete v8 migration leaves Task columns unchanged');
  expect(!database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'project_charters'").get(), 'Incomplete v8 migration creates no v9 tables');
  expect(!database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'trigger' AND name GLOB '*_v9_*'").get(), 'Incomplete v8 migration creates no v9 triggers');
  expect(database.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('task_no_dep').count === 1, 'Incomplete v8 migration preserves existing data');
});

// B. Legacy history is preserved without backfilling Mission fields or repairing blocked_by.
withDb((database) => {
  createV8Db(database);
  addProject(database, 'prj_hist', 'HIS', 'Historical project');
  addLegacyTask(database, { id: 'task_a', projectId: 'prj_hist', prefix: 'HIS', number: 1 });
  addLegacyTask(database, { id: 'task_b', projectId: 'prj_hist', prefix: 'HIS', number: 2, state: 'waiting', blockedBy: 'HIS-1' });
  addLegacyTask(database, { id: 'task_bad', projectId: 'prj_hist', prefix: 'HIS', number: 3, state: 'waiting', blockedBy: 'MISSING-9' });
  addMembership(database, { id: 'mem_hist', projectId: 'prj_hist' });
  addTaskEvent(database, { id: 'evt_hist', taskId: 'task_a', requestId: 'req_hist' });
  addPeerAsk(database, { id: 'ask_hist', taskId: 'task_a' });
  addIdempotency(database, { key: 'hist-key', body: '{"hist":true}', hash: HASH_A, requestId: 'req_hist' });
  addDependency(database, {
    id: 'dep_hist',
    taskId: 'task_b',
    blockerId: 'task_a',
    createdAt: T0,
    resolvedAt: '2026-12-14T12:00:00.000Z'
  });
  const before = legacyBusinessSnapshot(database);

  runMigrations(database);
  const after = legacyBusinessSnapshot(database);
  expect(JSON.stringify(after) === JSON.stringify(before), 'v9 preserves all pre-existing business and v3 dependency rows byte-for-byte');
  const tasks = database.prepare(`
    SELECT id, mission_id, workstream_key, source_plan_id, blocked_by
    FROM tasks ORDER BY id
  `).all();
  expect(tasks.every((task) => task.mission_id === null && task.workstream_key === null && task.source_plan_id === null), 'Legacy Task v9 fields remain NULL');
  expect(tasks.find((task) => task.id === 'task_bad').blocked_by === 'MISSING-9', 'Legacy blocked_by anomaly is preserved and does not block v9');
  expect(database.prepare('SELECT COUNT(*) AS count FROM project_charters').get().count === 0, 'v9 does not fabricate historical charters');
  expect(database.prepare('SELECT COUNT(*) AS count FROM missions').get().count === 0, 'v9 does not fabricate historical missions');

  const firstSchema = schemaSnapshot(database);
  const migratedAgain = runMigrations(database);
  expect(migratedAgain.map((row) => row.version).join(',') === '1,2,3,4,5,6,7,8,9,10,11', 'Repeated migration keeps one version record per migration through v11');
  assertSchemaEquivalent(schemaSnapshot(database), firstSchema, 'Repeated v9 migration leaves Schema unchanged');
  expect(JSON.stringify(legacyBusinessSnapshot(database)) === JSON.stringify(after), 'Repeated v9 migration leaves historical data unchanged');

  expectThrows(
    'New Legacy dependency after v8 upgrade',
    () => addDependency(database, {
      id: 'dep_legacy_after_upgrade',
      taskId: 'task_bad',
      blockerId: 'task_a'
    }),
    'must share'
  );
  expect(database.prepare('SELECT COUNT(*) AS count FROM task_dependencies').get().count === 1, 'Post-v9 Legacy dependency rejection preserves existing dependency rows');
  expectThrows(
    'Legacy dependency resolved_at update',
    () => database.prepare('UPDATE task_dependencies SET resolved_at = ? WHERE id = ?').run(T1, 'dep_hist'),
    'immutable'
  );
  expectThrows(
    'Legacy dependency delete',
    () => database.prepare('DELETE FROM task_dependencies WHERE id = ?').run('dep_hist'),
    'cannot be deleted'
  );
  expectReplacePreserves(
    database,
    'task_dependencies',
    'dep_hist',
    'Legacy dependency INSERT OR REPLACE',
    () => database.prepare(`
      INSERT OR REPLACE INTO task_dependencies(id, task_id, blocked_by_task_id, condition, created_at, resolved_at)
      VALUES ('dep_hist', 'task_b', 'task_a', 'done', ?, NULL)
    `).run(T0),
    'must share'
  );
  database.prepare('UPDATE tasks SET blocked_by = ? WHERE id = ?').run('HIS-1', 'task_a');
  expect(database.prepare('SELECT blocked_by FROM tasks WHERE id = ?').get('task_a').blocked_by === 'HIS-1', 'Legacy Task blocked_by remains writable in v9');
});

// C. Cross-project ownership preflight fails atomically with no silent repair.
withDb((database) => {
  createV8Db(database);
  addProject(database, 'prj_mismatch', 'MM');
  addLegacyTask(database, {
    id: 'task_mismatch',
    projectId: 'prj_mismatch',
    prefix: 'WRONG',
    number: 1
  });
  const before = legacyBusinessSnapshot(database);
  const error = expectThrows(
    'Project/Task ownership mismatch migration',
    () => runMigrations(database),
    '数据库迁移 9 失败'
  );
  expect(error.message.includes('task_mismatch') && error.message.includes('WRONG') && error.message.includes('MM'), 'Migration error identifies mismatched task, prefix, and expected project');
  expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 8, 'Failed ownership preflight leaves schema at v8');
  const taskColumns = database.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name);
  expect(!taskColumns.includes('mission_id') && !taskColumns.includes('workstream_key') && !taskColumns.includes('source_plan_id'), 'Failed preflight leaves tasks without v9 columns');
  expect(!database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'project_charters'").get(), 'Failed preflight leaves no v9 tables');
  expect(JSON.stringify(legacyBusinessSnapshot(database)) === JSON.stringify(before), 'Failed preflight leaves historical rows unchanged');
});

// D. Failure after partial DDL rolls back all v9 schema objects and can be retried.
withDb((database) => {
  createV8Db(database);
  addProject(database, 'prj_rollback', 'RB');
  addLegacyTask(database, { id: 'task_rollback', projectId: 'prj_rollback', prefix: 'RB', number: 1 });
  database.exec('CREATE TABLE idx_human_decisions_mission_status (sentinel TEXT)');
  const error = expectThrows('Fault-injected v9 migration', () => runMigrations(database), 'already');
  expect(Boolean(error), 'Fault injection surfaces SQLite namespace failure');
  expect(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version === 8, 'Fault-injected migration keeps schema version 8');
  const v9Object = database.prepare(`
    SELECT name FROM sqlite_master
    WHERE name IN ('project_charters', 'agent_profiles', 'missions', 'mission_plans', 'human_decisions')
    LIMIT 1
  `).get();
  expect(!v9Object, 'Fault-injected migration rolls back every v9 table');
  const taskColumns = database.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name);
  expect(!taskColumns.includes('mission_id'), 'Fault-injected migration rolls back tasks ALTER');
  expect(!database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_v9_%'").get(), 'Fault-injected migration leaves no v9 triggers');
  expect(Boolean(database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'idx_human_decisions_mission_status'").get()), 'Fault-injected migration keeps pre-existing sentinel object');
  database.exec('DROP TABLE idx_human_decisions_mission_status');
  const retried = runMigrations(database);
  expect(
    retried.some((row) => row.version === 9) && retried.at(-1).version === 11,
    'v9 and v10 migrations succeed after removing the injected conflict'
  );
  assertForeignKeysResolvable(database);
});

// E. Ownership, identity, and same-value update behavior.
withDb((database) => {
  createRuntimeFreshDb(database);
  addProject(database, 'prj1', 'P1');
  addProject(database, 'prj2', 'P2');
  addCharter(database, { id: 'chr1', projectId: 'prj1', version: 1 });
  addCharter(database, { id: 'chr2_v2', projectId: 'prj2', version: 2, charterHash: HASH_B });
  addProfile(database, { id: 'agent1', projectId: 'prj1', name: 'Agent 1' });
  addProfile(database, { id: 'agent2', projectId: 'prj2', name: 'Agent 2' });
  addMission(database, { id: 'mis1', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1' });
  expectReplacePreserves(
    database,
    'project_charters',
    'chr1',
    'Project Charter natural-key INSERT OR REPLACE',
    () => addCharter(database, { id: 'chr_duplicate_version', projectId: 'prj1', version: 1, charterHash: HASH_B, replace: true }),
    'already exists'
  );
  expectReplacePreserves(
    database,
    'agent_profiles',
    'agent1',
    'Agent Profile natural-key INSERT OR REPLACE',
    () => addProfile(database, { id: 'agent_duplicate_name', projectId: 'prj1', name: 'Agent 1', replace: true }),
    'already exists'
  );

  expectThrows(
    'NULL Project primary key',
    () => database.prepare(`
      INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at)
      VALUES (NULL, 'NULLP', 'Null project', 'shared', 'owner', ?, NULL)
    `).run(T0),
    'project identity'
  );
  expectThrows(
    'Empty Project prefix',
    () => database.prepare(`
      INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at)
      VALUES ('prj_empty', '', 'Empty prefix', 'shared', 'owner', ?, NULL)
    `).run(T0),
    'project identity'
  );
  expectReplacePreserves(
    database,
    'projects',
    'prj1',
    'Project primary-key INSERT OR REPLACE',
    () => database.prepare(`
      INSERT OR REPLACE INTO projects(id, prefix, title, visibility, owner, created_at, archived_at)
      VALUES ('prj1', 'P1_REPLACED', 'Replaced', 'shared', 'owner', ?, NULL)
    `).run(T0),
    'already exists'
  );
  expectReplacePreserves(
    database,
    'projects',
    'prj1',
    'Project prefix INSERT OR REPLACE',
    () => database.prepare(`
      INSERT OR REPLACE INTO projects(id, prefix, title, visibility, owner, created_at, archived_at)
      VALUES ('prj_replace_prefix', 'P1', 'Replaced', 'shared', 'owner', ?, NULL)
    `).run(T0),
    'already exists'
  );
  expectThrows(
    'Project id update',
    () => database.prepare('UPDATE projects SET id = ? WHERE id = ?').run('prj1_new', 'prj1'),
    'immutable'
  );
  expectThrows(
    'Project prefix update',
    () => database.prepare('UPDATE projects SET prefix = ? WHERE id = ?').run('P1X', 'prj1'),
    'immutable'
  );
  database.prepare('UPDATE projects SET id = id, prefix = prefix, title = ? WHERE id = ?').run('Updated title', 'prj1');
  expect(database.prepare('SELECT title FROM projects WHERE id = ?').get('prj1').title === 'Updated title', 'Same-value Project immutable UPDATE remains legal');

  expectThrows(
    'Cross-project Charter reference',
    () => addMission(database, { id: 'mis_bad_charter', projectId: 'prj1', charterVersion: 2, leadAgentId: 'agent1' }),
    'FOREIGN KEY'
  );
  expectThrows(
    'Cross-project Lead Agent reference',
    () => addMission(database, { id: 'mis_bad_lead', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent2' }),
    'FOREIGN KEY'
  );
  expectThrows(
    'Mission Project update',
    () => database.prepare('UPDATE missions SET project_id = ? WHERE id = ?').run('prj2', 'mis1'),
    'immutable'
  );
  expectThrows(
    'Mission Charter version update',
    () => database.prepare('UPDATE missions SET charter_version = ? WHERE id = ?').run(2, 'mis1'),
    'immutable'
  );
  database.prepare('UPDATE missions SET id = id, project_id = project_id, charter_version = charter_version, goal = ?, updated_at = ? WHERE id = ?').run('Updated goal', T1, 'mis1');
  expect(database.prepare('SELECT goal FROM missions WHERE id = ?').get('mis1').goal === 'Updated goal', 'Same-value Mission ownership UPDATE remains legal');
  expectReplacePreserves(
    database,
    'missions',
    'mis1',
    'Mission primary-key INSERT OR REPLACE',
    () => addMission(database, { id: 'mis1', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1', goal: 'Replacement goal', replace: true }),
    'already exists'
  );

  expectThrows(
    'Agent Profile Project update',
    () => database.prepare('UPDATE agent_profiles SET project_id = ? WHERE id = ?').run('prj2', 'agent1'),
    'immutable'
  );
  database.prepare('UPDATE agent_profiles SET project_id = project_id, model = ?, version = ?, updated_at = ? WHERE id = ?').run('model-b', 2, T1, 'agent1');
  expect(database.prepare('SELECT model, version FROM agent_profiles WHERE id = ?').get('agent1').version === 2, 'Agent Profile mutable fields update while Project stays fixed');
  expectReplacePreserves(
    database,
    'agent_profiles',
    'agent1',
    'Agent Profile primary-key INSERT OR REPLACE',
    () => addProfile(database, { id: 'agent1', projectId: 'prj1', name: 'Replacement Agent', replace: true }),
    'already exists'
  );

  addPlan(database, { id: 'plan1', projectId: 'prj1', missionId: 'mis1', version: 1, status: 'valid' });
  expectReplacePreserves(
    database,
    'mission_plans',
    'plan1',
    'Mission Plan natural-key INSERT OR REPLACE',
    () => addPlan(database, { id: 'plan_duplicate_version', projectId: 'prj1', missionId: 'mis1', version: 1, status: 'valid', planHash: HASH_B, replace: true }),
    'already exists'
  );
  expectThrows(
    'Cross-project Plan ownership',
    () => addPlan(database, { id: 'plan_bad_project', projectId: 'prj2', missionId: 'mis1', version: 2, status: 'valid' }),
    'FOREIGN KEY'
  );
  expectThrows(
    'Mission Plan content update',
    () => database.prepare('UPDATE mission_plans SET plan_json = ? WHERE id = ?').run('{"goal":"changed"}', 'plan1'),
    'immutable'
  );
  database.prepare(`
    UPDATE mission_plans
    SET id = id, project_id = project_id, mission_id = mission_id, version = version,
      schema_version = schema_version, plan_json = plan_json, plan_hash = plan_hash,
      validation_result_json = validation_result_json, validated_at = validated_at,
      created_by = created_by, created_at = created_at
    WHERE id = 'plan1'
  `).run();
  expect(Boolean(database.prepare('SELECT 1 AS found FROM mission_plans WHERE id = ?').get('plan1')), 'Same-value Plan content UPDATE remains legal');
  expectReplacePreserves(
    database,
    'mission_plans',
    'plan1',
    'Mission Plan primary-key INSERT OR REPLACE',
    () => addPlan(database, { id: 'plan1', projectId: 'prj1', missionId: 'mis1', version: 99, status: 'valid', replace: true }),
    'already exists'
  );
  expectThrows(
    'Null/empty Charters primary key',
    () => addCharter(database, { id: '', projectId: 'prj1', version: 3, charterHash: HASH_B }),
    'CHECK constraint'
  );
  expectThrows(
    'Project Charter update',
    () => database.prepare('UPDATE project_charters SET charter_json = ? WHERE id = ?').run('{"goal":"changed"}', 'chr1'),
    'immutable'
  );
  database.prepare(`
    UPDATE project_charters SET id = id, project_id = project_id, version = version,
      schema_version = schema_version, charter_json = charter_json, charter_hash = charter_hash,
      created_by = created_by, created_at = created_at
    WHERE id = 'chr1'
  `).run();
  expect(Boolean(database.prepare('SELECT 1 AS found FROM project_charters WHERE id = ?').get('chr1')), 'Same-value Charter UPDATE remains legal');
  expectReplacePreserves(
    database,
    'project_charters',
    'chr1',
    'Project Charter primary-key INSERT OR REPLACE',
    () => addCharter(database, { id: 'chr1', projectId: 'prj1', version: 5, replace: true }),
    'already exists'
  );
  expectThrows(
    'Project Charter delete',
    () => database.prepare('DELETE FROM project_charters WHERE id = ?').run('chr1'),
    'cannot be deleted'
  );

  expectThrows(
    'NULL Task identity',
    () => database.prepare(`
      INSERT INTO tasks(
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
      ) VALUES (NULL, 'prj1', 'P1', 99, 'work', 'Null id', '', 'owner', 'normal', NULL, 'next', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL)
    `).run(T0, T0),
    'task identity'
  );
  expectThrows(
    'Task Project/Prefix mismatch',
    () => addLegacyTask(database, { id: 'task_bad_prefix', projectId: 'prj1', prefix: 'P2', number: 98 }),
    'task identity'
  );
  expectThrows(
    'Cross-project Mission Task',
    () => addMissionTask(database, {
      id: 'task_bad_mission_project',
      projectId: 'prj2',
      prefix: 'P2',
      number: 98,
      missionId: 'mis1',
      workstreamKey: 'bad',
      sourcePlanId: 'plan1'
    }),
    'invalid'
  );
  expectThrows(
    'Mission Task with partial Mission fields',
    () => database.prepare(`
      INSERT INTO tasks(
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at,
        mission_id, workstream_key, source_plan_id
      ) VALUES ('task_partial_mission', 'prj1', 'P1', 97, 'work', 'Partial', '', 'owner', 'normal', NULL, 'next', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, 'mis1', NULL, 'plan1')
    `).run(T0, T0),
    'invalid'
  );
  expectThrows(
    'Mission Task with blocked_by',
    () => addMissionTask(database, {
      id: 'task_bad_blocked',
      projectId: 'prj1',
      prefix: 'P1',
      number: 96,
      missionId: 'mis1',
      workstreamKey: 'blocked',
      sourcePlanId: 'plan1',
      blockedBy: 'P1-1'
    }),
    'invalid'
  );
  addLegacyTask(database, { id: 'task_legacy', projectId: 'prj1', prefix: 'P1', number: 1 });
  expectThrows(
    'Legacy Task Mission transition via UPDATE',
    () => database.prepare('UPDATE tasks SET mission_id = ?, workstream_key = ?, source_plan_id = ? WHERE id = ?').run('mis1', 'alpha', 'plan1', 'task_legacy'),
    'immutable'
  );
  expectReplacePreserves(
    database,
    'tasks',
    'task_legacy',
    'Task primary-key INSERT OR REPLACE',
    () => addLegacyTask(database, { id: 'task_legacy', projectId: 'prj1', prefix: 'P1', number: 50, title: 'Replacement', replace: true }),
    'invalid'
  );
  expectReplacePreserves(
    database,
    'tasks',
    'task_legacy',
    'Task ticket natural-key INSERT OR REPLACE',
    () => addLegacyTask(database, { id: 'task_legacy_same_ticket', projectId: 'prj1', prefix: 'P1', number: 1, title: 'Replacement', replace: true }),
    'invalid'
  );
  expectThrows(
    'Task id update',
    () => database.prepare('UPDATE tasks SET id = ? WHERE id = ?').run('task_legacy_new', 'task_legacy'),
    'immutable'
  );
  expectThrows(
    'Task Project update',
    () => database.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run('prj2', 'task_legacy'),
    'immutable'
  );
  expectThrows(
    'Task prefix update',
    () => database.prepare('UPDATE tasks SET project_prefix = ? WHERE id = ?').run('P2', 'task_legacy'),
    'immutable'
  );
  expectThrows(
    'Task number update',
    () => database.prepare('UPDATE tasks SET project_number = ? WHERE id = ?').run(99, 'task_legacy'),
    'immutable'
  );
  database.prepare(`
    UPDATE tasks
    SET project_id = project_id, project_prefix = project_prefix, project_number = project_number,
      record_kind = record_kind, title = ?, brief = brief, dri = dri, priority = priority,
      due_at = due_at, current_step = current_step, state = state, version = version + 1,
      created_at = created_at, updated_at = ?, blocked_by = blocked_by,
      lease_owner = lease_owner, lease_expires_at = lease_expires_at,
      lease_heartbeat_at = lease_heartbeat_at, workspace = workspace, branch = branch,
      archived_at = archived_at
    WHERE id = 'task_legacy'
  `).run('Same-value legacy Task update', T1);
  expect(
    database.prepare('SELECT title, version FROM tasks WHERE id = ?').get('task_legacy').title === 'Same-value legacy Task update',
    'Existing Repository-style legacy Task full UPDATE remains legal'
  );
  database.prepare('UPDATE tasks SET blocked_by = ? WHERE id = ?').run('P1-2', 'task_legacy');
  expect(database.prepare('SELECT blocked_by FROM tasks WHERE id = ?').get('task_legacy').blocked_by === 'P1-2', 'Legacy Task blocked_by remains mutable');
});

// F. Plan approval, decision immutability, and optional Human Decision relations.
withDb((database) => {
  createRuntimeFreshDb(database);
  addProject(database, 'prj1', 'P1');
  addProject(database, 'prj2', 'P2');
  addCharter(database, { id: 'chr1', projectId: 'prj1', version: 1 });
  addCharter(database, { id: 'chr2', projectId: 'prj2', version: 1, charterHash: HASH_B });
  addProfile(database, { id: 'agent1', projectId: 'prj1', name: 'Agent 1' });
  addProfile(database, { id: 'agent2', projectId: 'prj2', name: 'Agent 2' });
  addMission(database, { id: 'mis1', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1' });
  addMission(database, { id: 'mis2', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1' });
  addPlan(database, { id: 'plan1', projectId: 'prj1', missionId: 'mis1', version: 1, status: 'valid' });
  addPlan(database, { id: 'plan2', projectId: 'prj1', missionId: 'mis1', version: 2, status: 'valid', planHash: HASH_B });

  expectThrows(
    'Direct approved Plan INSERT',
    () => addPlan(database, {
      id: 'plan_bad_approved',
      projectId: 'prj1',
      missionId: 'mis1',
      version: 3,
      status: 'approved',
      validationResultJson: '{"valid":true}',
      validatedAt: T0,
      approvalDecisionId: 'dec_missing',
      approvedBy: 'owner',
      approvedAt: T0
    }),
    'must be inserted unapproved'
  );
  expectThrows(
    'Direct superseded Plan INSERT',
    () => addPlan(database, {
      id: 'plan_bad_superseded',
      projectId: 'prj1',
      missionId: 'mis1',
      version: 3,
      status: 'superseded',
      validationResultJson: '{"valid":true}',
      validatedAt: T0,
      approvalDecisionId: 'dec_missing',
      approvedBy: 'owner',
      approvedAt: T0,
      supersededAt: T1
    }),
    'must be inserted unapproved'
  );
  expectThrows(
    'Draft Plan with validation result',
    () => addPlan(database, {
      id: 'plan_bad_draft',
      projectId: 'prj1',
      missionId: 'mis1',
      version: 3,
      status: 'draft',
      validationResultJson: '{"valid":true}',
      validatedAt: T0
    }),
    'CHECK constraint'
  );

  addDecision(database, {
    id: 'dec1',
    projectId: 'prj1',
    missionId: 'mis1',
    planId: 'plan1',
    type: 'plan_approval',
    status: 'pending'
  });
  expectThrows(
    'Plan approval with pending Decision',
    () => approvePlan(database, 'plan1', 'dec1'),
    'matching plan approval decision'
  );
  resolveDecision(database, 'dec1');

  addDecision(database, {
    id: 'dec2',
    projectId: 'prj1',
    missionId: 'mis1',
    planId: 'plan2',
    type: 'plan_approval',
    status: 'approved'
  });
  addDecision(database, {
    id: 'dec_wrong_type',
    projectId: 'prj1',
    missionId: 'mis1',
    planId: 'plan1',
    type: 'clarification',
    status: 'approved'
  });
  addDecision(database, {
    id: 'dec_rejected_plan1',
    projectId: 'prj1',
    missionId: 'mis1',
    planId: 'plan1',
    type: 'plan_approval',
    status: 'rejected',
    resolutionJson: '{"decision":"reject"}'
  });
  expectThrows(
    'Plan approval with wrong-version Decision',
    () => approvePlan(database, 'plan1', 'dec2'),
    'matching plan approval decision'
  );
  expectThrows(
    'Plan approval with wrong Decision type',
    () => approvePlan(database, 'plan1', 'dec_wrong_type'),
    'matching plan approval decision'
  );
  expectThrows(
    'Plan approval with rejected Decision',
    () => approvePlan(database, 'plan1', 'dec_rejected_plan1'),
    'matching plan approval decision'
  );
  expectThrows(
    'Plan approval with mismatched approver',
    () => approvePlan(database, 'plan1', 'dec1', 'someone-else', T0),
    'matching plan approval decision'
  );
  expectThrows(
    'Plan approval with mismatched timestamp',
    () => approvePlan(database, 'plan1', 'dec1', 'owner', T1),
    'matching plan approval decision'
  );
  approvePlan(database, 'plan1', 'dec1');
  expect(database.prepare('SELECT status, approval_decision_id FROM mission_plans WHERE id = ?').get('plan1').status === 'approved', 'approved Plan binds its exact approved Decision');
  expectThrows(
    'Alternative approved Plan in same Mission',
    () => approvePlan(database, 'plan2', 'dec2'),
    'UNIQUE constraint'
  );
  expectThrows(
    'Second approved Decision for same Plan',
    () => addDecision(database, {
      id: 'dec_duplicate_approval',
      projectId: 'prj1',
      missionId: 'mis1',
      planId: 'plan1',
      type: 'plan_approval',
      status: 'approved'
    }),
    'already exists'
  );
  expectReplacePreserves(
    database,
    'human_decisions',
    'dec1',
    'Approved Decision INSERT OR REPLACE via partial unique key',
    () => addDecision(database, {
      id: 'dec_replace_approved_plan',
      projectId: 'prj1',
      missionId: 'mis1',
      planId: 'plan1',
      type: 'plan_approval',
      status: 'approved',
      replace: true
    }),
    'already exists'
  );
  expectReplacePreserves(
    database,
    'mission_plans',
    'plan1',
    'Approved Plan INSERT OR REPLACE via one-approved partial unique key',
    () => addPlan(database, {
      id: 'plan_replace_partial',
      projectId: 'prj1',
      missionId: 'mis1',
      version: 60,
      status: 'approved',
      validationResultJson: '{"valid":true}',
      validatedAt: T0,
      approvalDecisionId: 'dec_placeholder',
      approvedBy: 'owner',
      approvedAt: T0,
      replace: true
    }),
    'must be inserted unapproved'
  );
  expectReplacePreserves(
    database,
    'mission_plans',
    'plan1',
    'Plan INSERT OR REPLACE with duplicate approval_decision_id',
    () => addPlan(database, {
      id: 'plan_replace_approval_ref',
      projectId: 'prj1',
      missionId: 'mis2',
      version: 1,
      status: 'approved',
      validationResultJson: '{"valid":true}',
      validatedAt: T0,
      approvalDecisionId: 'dec1',
      approvedBy: 'owner',
      approvedAt: T0,
      replace: true
    }),
    'must be inserted unapproved'
  );
  expectThrows(
    'Approved Plan content update',
    () => database.prepare('UPDATE mission_plans SET plan_json = ? WHERE id = ?').run('{"goal":"changed"}', 'plan1'),
    'immutable'
  );
  expectThrows(
    'Approved Plan validation update',
    () => database.prepare('UPDATE mission_plans SET validation_result_json = ? WHERE id = ?').run('{"valid":false}', 'plan1'),
    'immutable'
  );
  expectThrows(
    'Approved Plan approval field update',
    () => database.prepare('UPDATE mission_plans SET approved_by = ? WHERE id = ?').run('other', 'plan1'),
    'history'
  );
  expectThrows(
    'Superseding a valid Plan',
    () => database.prepare('UPDATE mission_plans SET status = ?, superseded_at = ? WHERE id = ?').run('superseded', T1, 'plan2'),
    'only approved'
  );
  supersedePlan(database, 'plan1');
  expect(database.prepare('SELECT status, approval_decision_id FROM mission_plans WHERE id = ?').get('plan1').status === 'superseded', 'Approved Plan can transition to superseded');
  expectThrows(
    'Changing superseded Plan status',
    () => database.prepare('UPDATE mission_plans SET status = ? WHERE id = ?').run('approved', 'plan1'),
    'approved plan'
  );
  expectThrows(
    'Changing superseded Plan approval evidence',
    () => database.prepare('UPDATE mission_plans SET approval_decision_id = ? WHERE id = ?').run('dec2', 'plan1'),
    'history'
  );
  approvePlan(database, 'plan2', 'dec2');
  expect(database.prepare('SELECT status FROM mission_plans WHERE id = ?').get('plan2').status === 'approved', 'New Plan version can become approved after old Plan supersede');
  expectThrows(
    'Deleting approved Plan',
    () => database.prepare('DELETE FROM mission_plans WHERE id = ?').run('plan2'),
    'cannot be deleted'
  );
  expectThrows(
    'Updating resolved Decision',
    () => database.prepare('UPDATE human_decisions SET resolved_by = ? WHERE id = ?').run('other', 'dec1'),
    'immutable'
  );
  expectThrows(
    'Deleting resolved Decision',
    () => database.prepare('DELETE FROM human_decisions WHERE id = ?').run('dec1'),
    'cannot be deleted'
  );
  expectReplacePreserves(
    database,
    'mission_plans',
    'plan2',
    'Approved Mission Plan primary-key INSERT OR REPLACE',
    () => addPlan(database, { id: 'plan2', projectId: 'prj1', missionId: 'mis1', version: 77, status: 'valid', replace: true }),
    'already exists'
  );
  expectReplacePreserves(
    database,
    'human_decisions',
    'dec2',
    'Human Decision primary-key INSERT OR REPLACE',
    () => addDecision(database, {
      id: 'dec2',
      projectId: 'prj1',
      missionId: 'mis1',
      planId: 'plan2',
      type: 'clarification',
      status: 'pending',
      replace: true
    }),
    'already exists'
  );

  addMissionTask(database, {
    id: 'task_plan2_a',
    projectId: 'prj1',
    prefix: 'P1',
    number: 20,
    missionId: 'mis1',
    workstreamKey: 'alpha-v2',
    sourcePlanId: 'plan2'
  });
  addMissionTask(database, {
    id: 'task_plan2_b',
    projectId: 'prj1',
    prefix: 'P1',
    number: 21,
    missionId: 'mis1',
    workstreamKey: 'beta-v2',
    sourcePlanId: 'plan2'
  });
  addLegacyTask(database, { id: 'task_legacy_1', projectId: 'prj1', prefix: 'P1', number: 30 });
  addPeerAsk(database, { id: 'ask_plan2_a', taskId: 'task_plan2_a' });
  addPeerAsk(database, { id: 'ask_legacy_1', taskId: 'task_legacy_1' });
  addPeerAsk(database, { id: 'ask_plan2_b', taskId: 'task_plan2_b' });

  addDecision(database, {
    id: 'dec_relation_ok',
    projectId: 'prj1',
    missionId: 'mis1',
    planId: 'plan2',
    taskId: 'task_plan2_a',
    relatedPeerAskId: 'ask_plan2_a',
    type: 'clarification',
    status: 'pending'
  });
  expect(Boolean(database.prepare('SELECT 1 AS found FROM human_decisions WHERE id = ?').get('dec_relation_ok')), 'Human Decision valid Plan/Task/Peer Ask relation is accepted');
  expectThrows(
    'Human Decision Plan/Task version mismatch',
    () => addDecision(database, {
      id: 'dec_relation_plan_mismatch',
      projectId: 'prj1',
      missionId: 'mis1',
      planId: 'plan1',
      taskId: 'task_plan2_a',
      type: 'clarification',
      status: 'pending'
    }),
    'relations are inconsistent'
  );
  expectThrows(
    'Human Decision Peer Ask/Task mismatch',
    () => addDecision(database, {
      id: 'dec_relation_ask_task_mismatch',
      projectId: 'prj1',
      missionId: 'mis1',
      planId: 'plan2',
      taskId: 'task_plan2_b',
      relatedPeerAskId: 'ask_plan2_a',
      type: 'clarification',
      status: 'pending'
    }),
    'relations are inconsistent'
  );
  expectThrows(
    'Human Decision Legacy Peer Ask in Mission',
    () => addDecision(database, {
      id: 'dec_relation_legacy_ask',
      projectId: 'prj1',
      missionId: 'mis1',
      planId: 'plan2',
      relatedPeerAskId: 'ask_legacy_1',
      type: 'clarification',
      status: 'pending'
    }),
    'relations are inconsistent'
  );
  addDecision(database, {
    id: 'dec_project_peer_ask',
    projectId: 'prj1',
    missionId: null,
    planId: null,
    relatedPeerAskId: 'ask_legacy_1',
    type: 'clarification',
    status: 'pending'
  });
  expect(Boolean(database.prepare('SELECT 1 AS found FROM human_decisions WHERE id = ?').get('dec_project_peer_ask')), 'Project-level Decision can relate to same-project Legacy Peer Ask');
  expectThrows(
    'Empty Peer Ask id',
    () => addPeerAsk(database, { id: '', taskId: 'task_plan2_a' }),
    'invalid'
  );
  expectThrows(
    'Empty Peer Ask task_id',
    () => addPeerAsk(database, { id: 'ask_empty_task', taskId: '' }),
    'invalid'
  );
  expectThrows(
    'Peer Ask target update',
    () => database.prepare('UPDATE peer_asks SET task_id = ? WHERE id = ?').run('task_plan2_b', 'ask_plan2_a'),
    'immutable'
  );
  expectReplacePreserves(
    database,
    'peer_asks',
    'ask_plan2_a',
    'Peer Ask INSERT OR REPLACE',
    () => addPeerAsk(database, { id: 'ask_plan2_a', taskId: 'task_plan2_a', replace: true }),
    'already exists'
  );
  expectThrows(
    'Human Decision target update',
    () => database.prepare('UPDATE human_decisions SET task_id = ? WHERE id = ?').run('task_plan2_b', 'dec_relation_ok'),
    'immutable'
  );
});

// G. Workstream/plan version ownership, Mission-only dependencies, and SQLite type guards.
withDb((database) => {
  createRuntimeFreshDb(database);
  addProject(database, 'prj1', 'P1');
  addProject(database, 'prj2', 'P2');
  addCharter(database, { id: 'chr1', projectId: 'prj1', version: 1 });
  addCharter(database, { id: 'chr2', projectId: 'prj2', version: 1, charterHash: HASH_B });
  addProfile(database, { id: 'agent1', projectId: 'prj1', name: 'Agent 1' });
  addProfile(database, { id: 'agent2', projectId: 'prj2', name: 'Agent 2' });
  addMission(database, { id: 'mis1', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1' });
  addMission(database, { id: 'mis2', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1' });
  addMission(database, { id: 'mis3', projectId: 'prj2', charterVersion: 1, leadAgentId: 'agent2' });
  addApprovedPlan(database, { id: 'plan1', projectId: 'prj1', missionId: 'mis1', version: 1 });
  addApprovedPlan(database, { id: 'plan_mis2', projectId: 'prj1', missionId: 'mis2', version: 1 });
  addApprovedPlan(database, { id: 'plan_mis3', projectId: 'prj2', missionId: 'mis3', version: 1, planHash: HASH_B, decisionId: 'dec_plan_mis3' });
  addMissionTask(database, {
    id: 'task_a',
    projectId: 'prj1',
    prefix: 'P1',
    number: 10,
    missionId: 'mis1',
    workstreamKey: 'alpha',
    sourcePlanId: 'plan1'
  });
  addMissionTask(database, {
    id: 'task_b',
    projectId: 'prj1',
    prefix: 'P1',
    number: 11,
    missionId: 'mis1',
    workstreamKey: 'beta',
    sourcePlanId: 'plan1'
  });
  addDependency(database, { id: 'dep_ab', taskId: 'task_b', blockerId: 'task_a' });
  expect(Boolean(database.prepare('SELECT 1 AS found FROM task_dependencies WHERE id = ?').get('dep_ab')), 'Mission Task dependency with same Project/Mission/Plan is accepted');
  database.prepare('UPDATE task_dependencies SET resolved_at = ? WHERE id = ?').run(T0, 'dep_ab');
  expect(database.prepare('SELECT resolved_at FROM task_dependencies WHERE id = ?').get('dep_ab').resolved_at === T0, 'Mission dependency resolved_at can be set once');
  expectThrows(
    'Mission dependency resolved_at rewrite',
    () => database.prepare('UPDATE task_dependencies SET resolved_at = ? WHERE id = ?').run(T1, 'dep_ab'),
    'immutable'
  );
  expectThrows(
    'Mission dependency resolved_at clear',
    () => database.prepare('UPDATE task_dependencies SET resolved_at = NULL WHERE id = ?').run('dep_ab'),
    'immutable'
  );
  expectThrows(
    'Mission dependency delete',
    () => database.prepare('DELETE FROM task_dependencies WHERE id = ?').run('dep_ab'),
    'cannot be deleted'
  );
  expectReplacePreserves(
    database,
    'task_dependencies',
    'dep_ab',
    'Task dependency natural-key INSERT OR REPLACE',
    () => database.prepare(`
      INSERT OR REPLACE INTO task_dependencies(id, task_id, blocked_by_task_id, condition, created_at, resolved_at)
      VALUES ('dep_ab_natural_replacement', 'task_b', 'task_a', 'done', ?, NULL)
    `).run(T0),
    'already exists'
  );
  expectThrows(
    'Self dependency',
    () => addDependency(database, { id: 'dep_self', taskId: 'task_a', blockerId: 'task_a' }),
    'must share'
  );
  expectThrows(
    'Mission dependency with non-done condition',
    () => addDependency(database, { id: 'dep_condition', taskId: 'task_b', blockerId: 'task_a', condition: 'closed' }),
    'must share'
  );
  expectReplacePreserves(
    database,
    'tasks',
    'task_b',
    'Task workstream natural-key INSERT OR REPLACE',
    () => addMissionTask(database, {
      id: 'task_duplicate_key',
      projectId: 'prj1',
      prefix: 'P1',
      number: 12,
      missionId: 'mis1',
      workstreamKey: 'beta',
      sourcePlanId: 'plan1',
      replace: true
    }),
    'invalid'
  );
  addLegacyTask(database, { id: 'legacy_1', projectId: 'prj1', prefix: 'P1', number: 20 });
  addLegacyTask(database, { id: 'legacy_2', projectId: 'prj1', prefix: 'P1', number: 21 });
  expectThrows(
    'Post-v9 Legacy dependency insert',
    () => addDependency(database, { id: 'dep_legacy_new', taskId: 'legacy_2', blockerId: 'legacy_1' }),
    'must share'
  );
  expect(!database.prepare('SELECT 1 AS found FROM task_dependencies WHERE id = ?').get('dep_legacy_new'), 'Post-v9 Legacy dependency insert leaves no row');
  expectThrows(
    'Mission and Legacy mixed dependency',
    () => addDependency(database, { id: 'dep_mixed', taskId: 'task_a', blockerId: 'legacy_1' }),
    'must share'
  );

  supersedePlan(database, 'plan1');
  addApprovedPlan(database, { id: 'plan2', projectId: 'prj1', missionId: 'mis1', version: 2, planHash: HASH_B });
  addMissionTask(database, {
    id: 'task_c',
    projectId: 'prj1',
    prefix: 'P1',
    number: 13,
    missionId: 'mis1',
    workstreamKey: 'beta',
    sourcePlanId: 'plan2'
  });
  expect(Boolean(database.prepare('SELECT 1 AS found FROM tasks WHERE id = ?').get('task_c')), 'New Plan version may materialize same workstream key without overwriting old Task');
  addMissionTask(database, {
    id: 'task_d',
    projectId: 'prj1',
    prefix: 'P1',
    number: 15,
    missionId: 'mis1',
    workstreamKey: 'delta',
    sourcePlanId: 'plan2'
  });
  expectReplacePreserves(
    database,
    'task_dependencies',
    'dep_ab',
    'Task dependency primary-key INSERT OR REPLACE',
    () => database.prepare(`
      INSERT OR REPLACE INTO task_dependencies(id, task_id, blocked_by_task_id, condition, created_at, resolved_at)
      VALUES ('dep_ab', 'task_d', 'task_c', 'done', ?, NULL)
    `).run(T0),
    'already exists'
  );
  expectThrows(
    'Dependency across Plan versions',
    () => addDependency(database, { id: 'dep_cross_plan', taskId: 'task_c', blockerId: 'task_a' }),
    'must share'
  );
  addMissionTask(database, {
    id: 'task_mis2',
    projectId: 'prj1',
    prefix: 'P1',
    number: 30,
    missionId: 'mis2',
    workstreamKey: 'other',
    sourcePlanId: 'plan_mis2'
  });
  expectThrows(
    'Dependency across Missions',
    () => addDependency(database, { id: 'dep_cross_mission', taskId: 'task_mis2', blockerId: 'task_a' }),
    'must share'
  );
  addMissionTask(database, {
    id: 'task_mis3',
    projectId: 'prj2',
    prefix: 'P2',
    number: 10,
    missionId: 'mis3',
    workstreamKey: 'other',
    sourcePlanId: 'plan_mis3'
  });
  expectThrows(
    'Dependency across Projects',
    () => addDependency(database, { id: 'dep_cross_project', taskId: 'task_mis3', blockerId: 'task_a' }),
    'must share'
  );
  addPlan(database, { id: 'plan_unapproved', projectId: 'prj1', missionId: 'mis1', version: 3, status: 'valid', planHash: HASH_A });
  expectThrows(
    'Mission Task materialization from unapproved Plan',
    () => addMissionTask(database, {
      id: 'task_unapproved',
      projectId: 'prj1',
      prefix: 'P1',
      number: 14,
      missionId: 'mis1',
      workstreamKey: 'unapproved',
      sourcePlanId: 'plan_unapproved'
    }),
    'invalid'
  );
  expectThrows(
    'Mission Task source Plan update',
    () => database.prepare('UPDATE tasks SET source_plan_id = ? WHERE id = ?').run('plan1', 'task_c'),
    'immutable'
  );
  expectThrows(
    'Mission Task blocked_by update',
    () => database.prepare('UPDATE tasks SET blocked_by = ? WHERE id = ?').run('P1-1', 'task_c'),
    'must not use blocked_by'
  );
  expectReplacePreserves(
    database,
    'tasks',
    'task_c',
    'Mission Task primary-key INSERT OR REPLACE',
    () => addMissionTask(database, {
      id: 'task_c',
      projectId: 'prj1',
      prefix: 'P1',
      number: 14,
      missionId: 'mis1',
      workstreamKey: 'gamma',
      sourcePlanId: 'plan2',
      replace: true
    }),
    'invalid'
  );
  database.prepare(`
    UPDATE tasks
    SET id = id, project_id = project_id, project_prefix = project_prefix,
      project_number = project_number, mission_id = mission_id,
      workstream_key = workstream_key, source_plan_id = source_plan_id,
      created_at = created_at, title = ?, version = version + 1, updated_at = ?
    WHERE id = 'task_c'
  `).run('Same-value ownership update', T1);
  expect(database.prepare('SELECT title FROM tasks WHERE id = ?').get('task_c').title === 'Same-value ownership update', 'Same-value full Task UPDATE with immutable fields in SET remains legal');

  const invalidIntegers = [-1, 0, 1.5, OVERFLOW_INTEGER, null];
  for (const value of invalidIntegers) {
    expectThrows(
      `Project Charter invalid version ${String(value)}`,
      () => addCharter(database, { id: `chr_bad_${String(value)}`, projectId: 'prj1', version: value, charterHash: HASH_B }),
      'constraint'
    );
    expectThrows(
      `Project Charter invalid schema_version ${String(value)}`,
      () => addCharter(database, { id: `chr_bad_schema_${String(value)}`, projectId: 'prj1', version: 90 + invalidIntegers.indexOf(value), schemaVersion: value, charterHash: HASH_B }),
      'constraint'
    );
    expectThrows(
      `Agent Profile invalid version ${String(value)}`,
      () => addProfile(database, { id: `agent_bad_${String(value)}`, projectId: 'prj1', name: `Bad ${String(value)}`, version: value }),
      'constraint'
    );
    expectThrows(
      `Mission invalid charter_version ${String(value)}`,
      () => addMission(database, { id: `mis_bad_charter_${String(value)}`, projectId: 'prj1', charterVersion: value, leadAgentId: 'agent1' }),
      'constraint'
    );
    expectThrows(
      `Mission Plan invalid version ${String(value)}`,
      () => addPlan(database, { id: `plan_bad_version_${String(value)}`, projectId: 'prj1', missionId: 'mis1', version: value, status: 'valid' }),
      'constraint'
    );
    expectThrows(
      `Mission Plan invalid schema_version ${String(value)}`,
      () => addPlan(database, { id: `plan_bad_schema_${String(value)}`, projectId: 'prj1', missionId: 'mis1', version: 400 + invalidIntegers.indexOf(value), schemaVersion: value, status: 'valid' }),
      'constraint'
    );
  }
  for (const value of [0, 4, 1.5, null, OVERFLOW_INTEGER]) {
    expectThrows(
      `Mission invalid concurrency_limit ${String(value)}`,
      () => addMission(database, { id: `mis_bad_concurrency_${String(value)}`, projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1', concurrencyLimit: value }),
      'constraint'
    );
  }
  expectThrows(
    'Project Charter empty id',
    () => addCharter(database, { id: '', projectId: 'prj1', version: 200, charterHash: HASH_B }),
    'constraint'
  );
  expectThrows(
    'Mission empty id',
    () => addMission(database, { id: '', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1' }),
    'constraint'
  );
  expectThrows(
    'Human Decision Plan without Mission',
    () => addDecision(database, { id: 'dec_null_mission_plan', projectId: 'prj1', missionId: null, planId: 'plan2', type: 'clarification', status: 'pending' }),
    'constraint'
  );
  expectThrows(
    'Human Decision Task without Mission',
    () => addDecision(database, { id: 'dec_null_mission_task', projectId: 'prj1', missionId: null, planId: null, taskId: 'task_c', type: 'clarification', status: 'pending' }),
    'constraint'
  );
  expectThrows(
    'Human Decision plan_approval without Plan',
    () => addDecision(database, { id: 'dec_plan_approval_no_plan', projectId: 'prj1', missionId: 'mis1', planId: null, type: 'plan_approval', status: 'pending' }),
    'constraint'
  );
  expectThrows(
    'Human Decision invalid JSON options',
    () => addDecision(database, { id: 'dec_bad_json', projectId: 'prj1', missionId: 'mis1', planId: 'plan2', optionsJson: '{}', type: 'clarification', status: 'pending' }),
    'constraint'
  );
  expectThrows(
    'Agent Profile invalid JSON capabilities',
    () => addProfile(database, { id: 'agent_bad_json', projectId: 'prj1', name: 'Bad JSON', capabilitiesJson: '[]' }),
    'constraint'
  );
  expectThrows(
    'Mission invalid JSON budget',
    () => addMission(database, { id: 'mis_bad_budget', projectId: 'prj1', charterVersion: 1, leadAgentId: 'agent1', budgetJson: '[]' }),
    'constraint'
  );
  expectThrows(
    'Mission Plan invalid JSON plan',
    () => addPlan(database, { id: 'plan_bad_json', projectId: 'prj1', missionId: 'mis1', version: 300, status: 'valid', planJson: '[]' }),
    'constraint'
  );
  expectThrows(
    'Mission Plan invalid hash',
    () => addPlan(database, { id: 'plan_bad_hash', projectId: 'prj1', missionId: 'mis1', version: 301, status: 'valid', planHash: 'z'.repeat(64) }),
    'constraint'
  );
});

console.log('migration 9 passed');
