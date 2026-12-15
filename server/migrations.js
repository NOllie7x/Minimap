// Versioned SQLite migrations. Each migration is idempotent and records its
// completion in schema_migrations. Legacy databases are validated before the
// dependency backfill is committed.
export function runMigrations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((row) => Number(row.version)));
  const mark = (version) => db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());

  if (!applied.has(1)) {
    // Version 1 is the schema shipped before migrations were introduced.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_task_events_task_at ON task_events(task_id, at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_project_state ON tasks(project_prefix, state);
      CREATE INDEX IF NOT EXISTS idx_peer_asks_recipient_status ON peer_asks(recipient_id, status);
    `);
    mark(1);
  }
  if (!applied.has(2)) {
    db.exec(`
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
    `);
    mark(2);
  }
  if (!applied.has(3)) {
    // Create the target table before inspecting legacy rows. This keeps the
    // migration runnable on databases that only have the compatibility column.
    db.exec(`CREATE TABLE IF NOT EXISTS task_dependencies (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      blocked_by_task_id TEXT NOT NULL REFERENCES tasks(id),
      condition TEXT NOT NULL DEFAULT 'done',
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE(task_id, blocked_by_task_id)
    )`);
    const rows = db.prepare(`SELECT t.id, t.project_prefix, t.project_number, t.state, t.blocked_by, d.id AS dependency_id
      FROM tasks t LEFT JOIN task_dependencies d ON d.task_id = t.id`).all();
    const byTicket = new Map(rows.map((row) => [`${row.project_prefix}-${row.project_number}`, row]));
    const errors = [];
    for (const row of rows) {
      if (!row.blocked_by) continue;
      const target = byTicket.get(String(row.blocked_by));
      const ticket = `${row.project_prefix}-${row.project_number}`;
      if (!target) errors.push(`${ticket}: orphan dependency ${row.blocked_by}`);
      else if (target.id === row.id) errors.push(`${ticket}: self dependency`);
    }
    const visit = (row, stack = new Set()) => {
      if (!row?.blocked_by) return;
      const ticket = `${row.project_prefix}-${row.project_number}`;
      if (stack.has(ticket)) { errors.push(`${ticket}: dependency cycle`); return; }
      const next = byTicket.get(String(row.blocked_by));
      if (next) visit(next, new Set([...stack, ticket]));
    };
    for (const row of rows) visit(row);
    if (errors.length) throw new Error(`数据库迁移 3 失败：${errors.join('; ')}`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const insert = db.prepare(`INSERT OR IGNORE INTO task_dependencies
        (id, task_id, blocked_by_task_id, condition, created_at, resolved_at) VALUES (?, ?, ?, 'done', ?, ?)`);
      for (const row of rows) {
        if (!row.blocked_by) continue;
        const target = byTicket.get(String(row.blocked_by));
        insert.run(`dep_${row.id}`, row.id, target.id, new Date().toISOString(), ['done', 'closed'].includes(target.state) ? new Date().toISOString() : null);
      }
      mark(3);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (!applied.has(4)) {
    const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
    const additions = [
      ['lease_owner', 'TEXT'],
      ['lease_expires_at', 'TEXT'],
      ['lease_heartbeat_at', 'TEXT'],
      ['workspace', 'TEXT'],
      ['branch', 'TEXT']
    ];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [name, type] of additions) {
        if (!columns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_lease_expiry ON tasks(state, lease_expires_at)');
      mark(4);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (!applied.has(5)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const projectColumns = new Set(db.prepare('PRAGMA table_info(projects)').all().map((row) => row.name));
      const taskColumns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
      if (!projectColumns.has('archived_at')) db.exec('ALTER TABLE projects ADD COLUMN archived_at TEXT');
      if (!taskColumns.has('archived_at')) db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT');
      mark(5);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (!applied.has(6)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(idempotency_keys)').all().map((row) => row.name));
      if (!columns.has('request_hash')) db.exec('ALTER TABLE idempotency_keys ADD COLUMN request_hash TEXT');
      if (!columns.has('request_id')) db.exec('ALTER TABLE idempotency_keys ADD COLUMN request_id TEXT');
      mark(6);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(7)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
      if (!columns.has('lease_generation')) db.exec('ALTER TABLE tasks ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0 AND lease_generation <= 9007199254740991)');
      // Tasks without a lease remain at generation 0. Tasks with an active or
      // expired-but-unrecovered lease (lease_owner retained) already completed
      // one claim, so initialize their generation to 1 without changing state.
      db.exec('UPDATE tasks SET lease_generation = 1 WHERE lease_owner IS NOT NULL AND lease_generation = 0');
      mark(7);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(8)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const invalid = db.prepare(`
        SELECT id, project_prefix, project_number, lease_generation, typeof(lease_generation) AS storage_type
        FROM tasks
        WHERE typeof(lease_generation) <> 'integer'
           OR lease_generation < 0
           OR lease_generation > 9007199254740991
        ORDER BY id
        LIMIT 10
      `).all();
      if (invalid.length) {
        const details = invalid
          .map((row) => `${row.project_prefix}-${row.project_number} [${row.storage_type}: ${row.lease_generation}]`)
          .join(', ');
        throw new Error(`数据库迁移 8 失败：tasks 存在非法 lease_generation：${details}`);
      }
      db.exec(`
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
      `);
      mark(8);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  return db.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all();
}
