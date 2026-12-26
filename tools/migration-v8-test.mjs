import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const MAX_GENERATION = Number.MAX_SAFE_INTEGER;
const OVERFLOW_GENERATION = 9007199254740992;
const BASE_TIME = '2026-01-01T00:00:00.000Z';

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

function withDb(file, operation) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys = ON');
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

function installV7Base(database) {
  database.exec(schema);
  database.exec(`
    DROP TRIGGER IF EXISTS tasks_lease_generation_integer_insert;
    DROP TRIGGER IF EXISTS tasks_lease_generation_integer_update;
  `);
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const insertMigration = database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)');
  for (let version = 1; version <= 7; version += 1) insertMigration.run(version, BASE_TIME);
  database.prepare(
    'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run('prj_v7', 'V7', 'Version 7 database', 'shared', 'owner', BASE_TIME, null);
}

function insertTaskStatement(database, includeGeneration = true) {
  if (!includeGeneration) {
    return database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, archived_at
      ) VALUES (?, 'prj_v7', 'V7', ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
    `);
  }
  return database.prepare(`
    INSERT INTO tasks (
      id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
      priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
      lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
    ) VALUES (?, 'prj_v7', 'V7', ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL)
  `);
}

function tryInsertTask(database, { id, number, generation, includeGeneration = true }) {
  const statement = insertTaskStatement(database, includeGeneration);
  try {
    if (includeGeneration) statement.run(id, number, `Task ${id}`, BASE_TIME, BASE_TIME, generation);
    else statement.run(id, number, `Task ${id}`, BASE_TIME, BASE_TIME);
    return { accepted: true, error: null };
  } catch (error) {
    return { accepted: false, error };
  }
}

function tryUpdateGeneration(database, id, generation) {
  try {
    database.prepare('UPDATE tasks SET lease_generation = ? WHERE id = ?').run(generation, id);
    return { accepted: true, error: null };
  } catch (error) {
    return { accepted: false, error };
  }
}

const directory = await mkdtemp(path.join(tmpdir(), 'minimap-migration8-'));
try {
  const validV7 = path.join(directory, 'valid-v7.db');
  withDb(validV7, (database) => {
    installV7Base(database);
    database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
      ) VALUES (?, 'prj_v7', 'V7', ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL)
    `).run('task_zero', 1, 'Zero generation', BASE_TIME, BASE_TIME, 0);
    database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
      ) VALUES (?, 'prj_v7', 'V7', ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL)
    `).run('task_seven', 2, 'Seven generation', BASE_TIME, BASE_TIME, 7);
    database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
      ) VALUES (?, 'prj_v7', 'V7', ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL)
    `).run('task_max', 3, 'Max generation', BASE_TIME, BASE_TIME, MAX_GENERATION);
  });

  withDb(validV7, (database) => {
    const migrated = runMigrations(database);
    const versions = migrated.map((row) => row.version);
    const triggers = database.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tasks_lease_generation_integer_%' ORDER BY name").all().map((row) => row.name);
    const values = database.prepare('SELECT id, lease_generation FROM tasks ORDER BY id').all();
    expect(JSON.stringify(versions) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), 'v7 database upgrades through migration 11 with Migration 8 guards');
    expect(JSON.stringify(triggers) === JSON.stringify(['tasks_lease_generation_integer_insert', 'tasks_lease_generation_integer_update']), 'Migration 8 creates insert and update type triggers');
    expect(values.find((row) => row.id === 'task_zero').lease_generation === 0 && values.find((row) => row.id === 'task_seven').lease_generation === 7 && values.find((row) => row.id === 'task_max').lease_generation === MAX_GENERATION, 'Valid historical generations remain unchanged');
    const repeated = runMigrations(database);
    expect(JSON.stringify(repeated.map((row) => row.version)) === JSON.stringify(versions), 'Repeated migration 8 is idempotent');
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tasks_lease_generation_integer_%'").get().count === 2, 'Repeated migration keeps exactly two triggers');
  });

  withDb(validV7, (database) => {
    for (const [number, value] of [[10, 0], [11, 42], [12, MAX_GENERATION]]) {
      const result = tryInsertTask(database, { id: `insert_${number}`, number, generation: value });
      const stored = database.prepare('SELECT lease_generation, typeof(lease_generation) AS storage_type FROM tasks WHERE id = ?').get(`insert_${number}`);
      expect(result.accepted && stored.lease_generation === value && stored.storage_type === 'integer', `Direct INSERT accepts integer generation ${value}`);
    }
    for (const [number, value] of [[20, -1], [21, 1.5], [22, OVERFLOW_GENERATION], [23, null]]) {
      const result = tryInsertTask(database, { id: `insert_bad_${number}`, number, generation: value });
      expect(!result.accepted, `Direct INSERT rejects invalid generation ${String(value)}`);
    }
    const omitted = tryInsertTask(database, { id: 'insert_default', number: 24, includeGeneration: false });
    const defaultRow = database.prepare('SELECT lease_generation FROM tasks WHERE id = ?').get('insert_default');
    expect(omitted.accepted && defaultRow.lease_generation === 0, 'Direct INSERT omitting generation uses integer default 0');

    for (const value of [0, 17, MAX_GENERATION]) {
      const result = tryUpdateGeneration(database, 'task_seven', value);
      const stored = database.prepare('SELECT lease_generation, typeof(lease_generation) AS storage_type FROM tasks WHERE id = ?').get('task_seven');
      expect(result.accepted && stored.lease_generation === value && stored.storage_type === 'integer', `Direct UPDATE accepts integer generation ${value}`);
    }
    for (const [index, value] of [-1, 1.5, OVERFLOW_GENERATION, null].entries()) {
      const before = database.prepare('SELECT lease_generation FROM tasks WHERE id = ?').get('task_seven').lease_generation;
      const result = tryUpdateGeneration(database, 'task_seven', value);
      const after = database.prepare('SELECT lease_generation FROM tasks WHERE id = ?').get('task_seven').lease_generation;
      expect(!result.accepted && after === before, `Direct UPDATE rejects invalid generation ${String(value)} and keeps prior value (${index + 1})`);
    }

    const affinity = tryInsertTask(database, { id: 'insert_affinity', number: 25, generation: '9' });
    const affinityRow = database.prepare('SELECT lease_generation, typeof(lease_generation) AS storage_type FROM tasks WHERE id = ?').get('insert_affinity');
    expect(affinity.accepted && affinityRow.lease_generation === 9 && affinityRow.storage_type === 'integer', 'SQLite INTEGER affinity converts integer-looking text to stored integer before trigger validation');
    const fractionalAffinity = tryInsertTask(database, { id: 'insert_affinity_bad', number: 26, generation: '1.5' });
    expect(!fractionalAffinity.accepted, 'SQLite affinity does not allow fractional text to bypass integer storage guard');
  });

  const invalidV7 = path.join(directory, 'invalid-v7.db');
  withDb(invalidV7, (database) => {
    installV7Base(database);
    const inserted = tryInsertTask(database, { id: 'task_invalid', number: 1, generation: 1.5 });
    expect(inserted.accepted, 'Prepare v7 database with fractional historical generation');
  });
  let migrationError = null;
  withDb(invalidV7, (database) => {
    try {
      runMigrations(database);
    } catch (error) {
      migrationError = error;
    }
    const versions = database.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
    const triggers = database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tasks_lease_generation_integer_%'").get().count;
    const row = database.prepare('SELECT lease_generation, typeof(lease_generation) AS storage_type FROM tasks WHERE id = ?').get('task_invalid');
    expect(Boolean(migrationError) && migrationError.message.includes('非法 lease_generation') && migrationError.message.includes('V7-1'), 'Migration 8 aborts and reports illegal historical generation');
    expect(JSON.stringify(versions) === JSON.stringify([1, 2, 3, 4, 5, 6, 7]) && triggers === 0, 'Failed migration 8 rolls back version and trigger creation');
    expect(row.lease_generation === 1.5 && row.storage_type === 'real', 'Failed migration 8 preserves illegal historical value without rounding or rewriting');
  });

  const freshDb = path.join(directory, 'fresh-v8.db');
  withDb(freshDb, (database) => {
    database.exec(schema);
    const migrations = runMigrations(database);
    const triggers = database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tasks_lease_generation_integer_%'").get().count;
    expect(JSON.stringify(migrations.map((row) => row.version)) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), 'Fresh database initializes through migration 11 with Migration 8 guards');
    expect(triggers === 2, 'Fresh database has the same two generation type triggers');
  });

  console.log('migration 8 passed');
} finally {
  await rm(directory, { recursive: true, force: true });
}
