import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const directory = await mkdtemp(path.join(tmpdir(), 'minimap-final-drill-'));
const sourcePath = path.join(directory, 'source.db');
const backupPath = path.join(directory, 'backup.sqlite');
const restoredPath = path.join(directory, 'restored.db');
const baseTime = '2026-01-01T00:00:00.000Z';
const future = new Date(Date.now() + 3_600_000).toISOString();
const tables = ['projects', 'tasks', 'task_events', 'memberships', 'peer_asks', 'idempotency_keys'];

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function tableCounts(database) {
  return Object.fromEntries(tables.map((table) => [
    table,
    database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count
  ]));
}

function tableDigests(database) {
  return Object.fromEntries([
    ['projects', 'SELECT * FROM projects ORDER BY id'],
    ['tasks', 'SELECT * FROM tasks ORDER BY id'],
    ['task_events', 'SELECT * FROM task_events ORDER BY id'],
    ['memberships', 'SELECT * FROM memberships ORDER BY id'],
    ['peer_asks', 'SELECT * FROM peer_asks ORDER BY id'],
    ['idempotency_keys', 'SELECT * FROM idempotency_keys ORDER BY actor, key']
  ].map(([table, sql]) => [
    table,
    crypto.createHash('sha256').update(JSON.stringify(database.prepare(sql).all()), 'utf8').digest('hex')
  ]));
}

try {
  const database = new DatabaseSync(sourcePath);
  database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  database.exec(schema);
  const migrations = runMigrations(database);
  expect(migrations.at(-1)?.version === 8, 'source database must be schema v8');

  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare(
      'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('prj_final', 'FIN', 'Final persistence drill', 'shared', 'owner', baseTime, null);
    database.prepare(
      'INSERT INTO memberships(id, project_id, subject_id, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('mem_final', 'prj_final', 'owner', 'manager', 'active', baseTime);

    const insertTask = database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
      ) VALUES (?, 'prj_final', 'FIN', ?, 'work', ?, '', 'owner', 'normal', NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertTask.run('task_final_0', 1, 'Ready task', 'ready', 'ready', 1, baseTime, baseTime, null, null, null, 0, null, null, null);
    insertTask.run('task_final_lease', 2, 'Leased task', 'leased', 'in_progress', 4, baseTime, baseTime, 'worker-a', future, baseTime, 3, '/workspace/final', 'final', null);
    insertTask.run('task_final_archive', 3, 'Archived task', 'archived', 'done', 2, baseTime, baseTime, null, null, null, 7, null, null, baseTime);

    const insertEvent = database.prepare(
      'INSERT INTO task_events(id, task_id, action, actor, at, from_state, to_state, note, context_json, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    insertEvent.run('evt_final_1', 'task_final_0', 'add', 'owner', baseTime, null, 'ready', 'created', '{}', 'req_final_1');
    insertEvent.run('evt_final_2', 'task_final_lease', 'lease_acquired', 'worker-a', baseTime, 'ready', 'in_progress', 'claimed', '{"lease":{"lease_generation":3}}', 'req_final_2');
    insertEvent.run('evt_final_3', 'task_final_lease', 'checkpoint', 'worker-a', baseTime, 'in_progress', 'in_progress', 'checkpoint', '{"details":"final drill"}', 'req_final_3');
    insertEvent.run('evt_final_4', 'task_final_archive', 'done', 'owner', baseTime, 'in_progress', 'done', 'done', '{}', 'req_final_4');

    database.prepare(`
      INSERT INTO peer_asks(id, task_id, request_type, recipient_id, question, options_json, answer_json, status, created_by, created_at, answered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('ask_final', 'task_final_0', 'question', 'reviewer', 'Proceed?', '["yes","no"]', '{"value":"yes","note":"ok"}', 'answered', 'owner', baseTime, baseTime);

    const idempotencyBody = JSON.stringify({ task: { id: 'task_final_0', ticket: 'FIN-1' }, receipt: 'rcpt_final', request_id: 'req_final_idem' });
    database.prepare(
      'INSERT INTO idempotency_keys(key, actor, status, body_json, created_at, request_hash, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('owner:final-idem', 'owner', 201, idempotencyBody, baseTime, crypto.createHash('sha256').update('final-idem').digest('hex'), 'req_final_idem');
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const sourceCounts = tableCounts(database);
  const sourceDigests = tableDigests(database);
  database.close();

  const childEnv = {
    ...process.env,
    MINIMAP_DATA_DIR: directory,
    MINIMAP_DB_FILE: sourcePath,
    MINIMAP_DATA_FILE: path.join(directory, 'missing.json')
  };
  const runTool = (script, args, env = childEnv) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
      timeout: 30000
    });
    if (result.status !== 0) throw new Error(`${script} failed: ${result.stderr || result.stdout}`);
    return result.stdout.trim();
  };

  runTool('tools/backup.mjs', [backupPath], childEnv);
  runTool('tools/restore.mjs', [backupPath], { ...childEnv, MINIMAP_DB_FILE: restoredPath });
  const drillOutput = runTool('tools/restore-drill.mjs', [], { ...childEnv, MINIMAP_DB_FILE: restoredPath });
  const drill = JSON.parse(drillOutput);
  expect(drill.status === 'ok' && drill.schema_version === 8 && drill.digests_match === true, 'restore drill reports schema v8 and matching digests');

  const restored = new DatabaseSync(restoredPath, { readOnly: true });
  try {
    const restoredCounts = tableCounts(restored);
    const restoredDigests = tableDigests(restored);
    const restoredMigrations = restored.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
    const restoredTriggers = restored.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tasks_lease_generation_integer_%' ORDER BY name").all().map((row) => row.name);
    const leaseRows = restored.prepare('SELECT id, lease_owner, lease_generation FROM tasks ORDER BY id').all();
    const leaseGenerationById = Object.fromEntries(leaseRows.map((row) => [row.id, row.lease_generation]));
    const idempotency = restored.prepare('SELECT key, request_hash, request_id, body_json FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:final-idem');
    const eventRequestIds = restored.prepare('SELECT request_id FROM task_events ORDER BY id').all().map((row) => row.request_id);
    const integrity = restored.prepare('PRAGMA integrity_check').get().integrity_check;
    const fkViolations = restored.prepare('PRAGMA foreign_key_check').all().length;

    expect(integrity === 'ok' && fkViolations === 0, 'restored database passes integrity and foreign key checks');
    expect(JSON.stringify(restoredCounts) === JSON.stringify(sourceCounts), 'restored row counts match source');
    expect(JSON.stringify(restoredDigests) === JSON.stringify(sourceDigests), 'restored table digests match source');
    expect(JSON.stringify(restoredMigrations) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8]), 'restored database has migration versions 1 through 8');
    expect(JSON.stringify(restoredTriggers) === JSON.stringify(['tasks_lease_generation_integer_insert', 'tasks_lease_generation_integer_update']), 'restored database keeps Migration 8 triggers');
    expect(leaseGenerationById.task_final_0 === 0 && leaseGenerationById.task_final_lease === 3 && leaseGenerationById.task_final_archive === 7, 'restored Lease generations are intact');
    expect(idempotency.request_hash.length === 64 && idempotency.request_id === 'req_final_idem' && JSON.parse(idempotency.body_json).receipt === 'rcpt_final', 'restored idempotency record is intact');
    expect(JSON.stringify(eventRequestIds) === JSON.stringify(['req_final_1', 'req_final_2', 'req_final_3', 'req_final_4']), 'restored event request_ids are intact');

    console.log(JSON.stringify({
      status: 'ok',
      source_schema_version: 8,
      restored_schema_version: 8,
      integrity,
      foreign_key_violations: fkViolations,
      counts: restoredCounts,
      lease_generations: leaseGenerationById,
      triggers: restoredTriggers,
      digests_match: true,
      backup_tool: 'tools/backup.mjs',
      restore_tool: 'tools/restore.mjs',
      restore_drill: 'tools/restore-drill.mjs'
    }, null, 2));
  } finally {
    restored.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
