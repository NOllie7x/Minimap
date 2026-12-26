export const RUNTIME_BASE_SCHEMA = `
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

export function createV8Db(database, appliedAt = '2026-12-15T00:00:00.000Z') {
  database.exec(RUNTIME_BASE_SCHEMA);
  database.exec(V8_EXTRA_SCHEMA);
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const insert = database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)');
  for (let version = 1; version <= 8; version += 1) insert.run(version, appliedAt);
}
