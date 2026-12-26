// Fixed Migration 11 definitions. Keep schema.sql in sync for standalone snapshots.
const definitions = [
  `CREATE TABLE IF NOT EXISTS run_dispatches (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  logical_run_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','claimed','starting','running','uncertain','exited','closed')),
  recovery_decision_id TEXT REFERENCES human_decisions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT,
  CHECK (status <> 'uncertain' OR recovery_decision_id IS NOT NULL)
) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_active
  ON run_dispatches(mission_id, logical_run_key) WHERE status <> 'closed'`,
  `CREATE INDEX IF NOT EXISTS idx_dispatch_queue
  ON run_dispatches(project_id, mission_id, status, created_at, run_id)`,
  `CREATE TABLE IF NOT EXISTS execution_commands (
  project_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  command_key TEXT NOT NULL CHECK (length(trim(command_key)) BETWEEN 1 AND 256),
  operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  run_id TEXT NOT NULL,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json) AND json_type(receipt_json) = 'object'),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, mission_id, actor, command_key),
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT
) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS dispatch_v11_insert
BEFORE INSERT ON run_dispatches
WHEN EXISTS (SELECT 1 FROM run_dispatches WHERE run_id=NEW.run_id OR
       (mission_id=NEW.mission_id AND logical_run_key=NEW.logical_run_key AND status<>'closed'))
  OR NOT EXISTS (SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND project_id=NEW.project_id
       AND mission_id=NEW.mission_id AND logical_run_key=NEW.logical_run_key)
  OR NEW.status <> 'queued' OR NEW.recovery_decision_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'invalid or duplicate dispatch');
END`,
  `CREATE TRIGGER IF NOT EXISTS dispatch_v11_update
BEFORE UPDATE ON run_dispatches
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id OR NEW.logical_run_key IS NOT OLD.logical_run_key
  OR NEW.created_at IS NOT OLD.created_at
  OR NOT (
    (OLD.status='queued' AND NEW.status IN ('claimed','closed')) OR
    (OLD.status='claimed' AND NEW.status IN ('queued','starting')) OR
    (OLD.status='starting' AND NEW.status IN ('running','uncertain')) OR
    (OLD.status='running' AND NEW.status IN ('exited','closed','uncertain')) OR
    (OLD.status IN ('uncertain','exited') AND NEW.status='closed')
  )
  OR (NEW.status<>'uncertain' AND NEW.recovery_decision_id IS NOT OLD.recovery_decision_id)
  OR (NEW.status='uncertain' AND NOT EXISTS (
    SELECT 1 FROM human_decisions WHERE id=NEW.recovery_decision_id AND run_id=NEW.run_id
      AND type='run_recovery' AND status='pending'
  ))
  OR (OLD.status='uncertain' AND NOT EXISTS (
    SELECT 1 FROM human_decisions WHERE id=OLD.recovery_decision_id AND run_id=OLD.run_id
      AND type='run_recovery' AND status='approved'
  ))
BEGIN
  SELECT RAISE(ABORT, 'invalid dispatch transition');
END`,
  `CREATE TRIGGER IF NOT EXISTS dispatch_v11_delete
BEFORE DELETE ON run_dispatches BEGIN SELECT RAISE(ABORT, 'dispatch history is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS commands_v11_insert
BEFORE INSERT ON execution_commands
WHEN EXISTS (SELECT 1 FROM execution_commands WHERE project_id=NEW.project_id
  AND mission_id=NEW.mission_id AND actor=NEW.actor AND command_key=NEW.command_key)
BEGIN SELECT RAISE(ABORT, 'command already recorded'); END`,
  `CREATE TRIGGER IF NOT EXISTS commands_v11_update
BEFORE UPDATE ON execution_commands BEGIN SELECT RAISE(ABORT, 'command history is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS commands_v11_delete
BEFORE DELETE ON execution_commands BEGIN SELECT RAISE(ABORT, 'command history is immutable'); END`
];

export function installDispatchSchema(db) {
  for (const sql of definitions) {
    const [, name] = /IF NOT EXISTS (\w+)/.exec(sql);
    db.exec(sql);
    const rows = db.prepare('SELECT sql FROM sqlite_master WHERE name=? COLLATE NOCASE').all(name);
    const expected = sql.replace(' IF NOT EXISTS', '');
    if (rows.length !== 1 || rows[0].sql?.replaceAll('\r\n', '\n') !== expected) {
      throw new Error('Migration 11 incompatible object: ' + name);
    }
  }
  if (db.prepare('PRAGMA foreign_key_check').get() ||
      db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
    throw new Error('Migration 11 integrity check failed');
  }
}
