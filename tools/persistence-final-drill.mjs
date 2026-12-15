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
const tables = [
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
    ['project_charters', 'SELECT * FROM project_charters ORDER BY id'],
    ['agent_profiles', 'SELECT * FROM agent_profiles ORDER BY id'],
    ['missions', 'SELECT * FROM missions ORDER BY id'],
    ['mission_plans', 'SELECT * FROM mission_plans ORDER BY id'],
    ['human_decisions', 'SELECT * FROM human_decisions ORDER BY id'],
    ['tasks', 'SELECT * FROM tasks ORDER BY id'],
    ['task_dependencies', 'SELECT * FROM task_dependencies ORDER BY id'],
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
  expect(migrations.at(-1)?.version === 9, 'source database must be schema v9');

  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare(
      'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('prj_final', 'FIN', 'Final persistence drill', 'shared', 'owner', baseTime, null);
    database.prepare(
      'INSERT INTO memberships(id, project_id, subject_id, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('mem_final', 'prj_final', 'owner', 'manager', 'active', baseTime);

    database.prepare(`
      INSERT INTO project_charters(
        id, project_id, version, schema_version, charter_json, charter_hash, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'chr_final', 'prj_final', 1, 1,
      '{"goal":"Verify persistence","constraints":[],"acceptance":["restore"],"budget":{}}',
      '1'.repeat(64), 'owner', baseTime
    );
    database.prepare(`
      INSERT INTO agent_profiles(
        id, project_id, name, role, provider, executor_type, model, reasoning_level,
        capabilities_json, permission_scope_json, budget_json, credential_ref,
        version, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'agent_final', 'prj_final', 'Final Agent', 'developer', 'deepseek', 'cli', 'model-final', 'high',
      '{"native_subagents":"unknown"}', '{"write":["src/**"]}', '{"tokens":1000}',
      'env:FINAL_AGENT_KEY', 1, 'active', baseTime, baseTime
    );
    database.prepare(`
      INSERT INTO missions(
        id, project_id, charter_version, goal, state, workspace_root, base_commit,
        lead_agent_id, concurrency_limit, budget_json, created_by, created_at, updated_at,
        started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'mis_final', 'prj_final', 1, 'Verify Mission persistence', 'draft', '/workspace/final',
      null, 'agent_final', 1, '{"tokens":10000}', 'owner', baseTime, baseTime, null, null
    );
    database.prepare(`
      INSERT INTO mission_plans(
        id, project_id, mission_id, version, schema_version, plan_json, plan_hash,
        status, validation_result_json, validated_at, approval_decision_id, approved_by,
        approved_at, created_by, created_at, superseded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'plan_final', 'prj_final', 'mis_final', 1, 1,
      '{"goal":"Verify Mission persistence","workstreams":["alpha","beta"]}',
      '2'.repeat(64), 'valid', '{"valid":true}', baseTime,
      null, null, null, 'owner', baseTime, null
    );
    database.prepare(`
      INSERT INTO human_decisions(
        id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
        type, status, title, question, context_json, options_json, risk_level,
        requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'dec_final', 'prj_final', 'mis_final', 'plan_final', null, null,
      'plan_approval', 'approved', 'Approve final plan', 'Approve the drill plan?',
      '{}', '["approve","reject"]', 'high', 'owner', baseTime, null,
      '{"decision":"approve"}', 'owner', baseTime
    );
    database.prepare(`
      UPDATE mission_plans
      SET status = 'approved', approval_decision_id = ?, approved_by = ?, approved_at = ?
      WHERE id = ?
    `).run('dec_final', 'owner', baseTime, 'plan_final');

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

    const insertMissionTask = database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
        priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
        lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at,
        mission_id, workstream_key, source_plan_id
      ) VALUES (?, 'prj_final', 'FIN', ?, 'work', ?, '', 'agent_final', 'normal', NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, ?, ?, ?)
    `);
    insertMissionTask.run('task_mission_a', 10, 'Alpha workstream', 'alpha', 'ready', 1, baseTime, baseTime, 'mis_final', 'alpha', 'plan_final');
    insertMissionTask.run('task_mission_b', 11, 'Beta workstream', 'beta', 'ready', 1, baseTime, baseTime, 'mis_final', 'beta', 'plan_final');
    database.prepare(`
      INSERT INTO task_dependencies(id, task_id, blocked_by_task_id, condition, created_at, resolved_at)
      VALUES (?, ?, ?, 'done', ?, NULL)
    `).run('dep_final', 'task_mission_b', 'task_mission_a', baseTime);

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
  expect(
    sourceCounts.projects === 1
      && sourceCounts.project_charters === 1
      && sourceCounts.agent_profiles === 1
      && sourceCounts.missions === 1
      && sourceCounts.mission_plans === 1
      && sourceCounts.human_decisions === 1
      && sourceCounts.tasks === 5
      && sourceCounts.task_dependencies === 1
      && sourceCounts.task_events === 4
      && sourceCounts.memberships === 1
      && sourceCounts.peer_asks === 1
      && sourceCounts.idempotency_keys === 1,
    'source database contains representative legacy and v9 Mission data'
  );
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
  expect(drill.status === 'ok' && drill.schema_version === 9 && drill.digests_match === true, 'restore drill reports schema v9 and matching digests');

  const restored = new DatabaseSync(restoredPath, { readOnly: true });
  try {
    const restoredCounts = tableCounts(restored);
    const restoredDigests = tableDigests(restored);
    const restoredMigrations = restored.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
    const restoredTriggers = restored.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tasks_lease_generation_integer_%' ORDER BY name").all().map((row) => row.name);
    const restoredV9Triggers = restored.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '*_v9_*' ORDER BY name").all().map((row) => row.name);
    const leaseRows = restored.prepare('SELECT id, lease_owner, lease_generation FROM tasks ORDER BY id').all();
    const leaseGenerationById = Object.fromEntries(leaseRows.map((row) => [row.id, row.lease_generation]));
    const idempotency = restored.prepare('SELECT key, request_hash, request_id, body_json FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:final-idem');
    const eventRequestIds = restored.prepare('SELECT request_id FROM task_events ORDER BY id').all().map((row) => row.request_id);
    const integrity = restored.prepare('PRAGMA integrity_check').get().integrity_check;
    const fkViolations = restored.prepare('PRAGMA foreign_key_check').all().length;

    expect(integrity === 'ok' && fkViolations === 0, 'restored database passes integrity and foreign key checks');
    expect(JSON.stringify(restoredCounts) === JSON.stringify(sourceCounts), 'restored row counts match source');
    expect(JSON.stringify(restoredDigests) === JSON.stringify(sourceDigests), 'restored table digests match source');
    expect(JSON.stringify(restoredMigrations) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9]), 'restored database has migration versions 1 through 9');
    expect(JSON.stringify(restoredTriggers) === JSON.stringify(['tasks_lease_generation_integer_insert', 'tasks_lease_generation_integer_update']), 'restored database keeps Migration 8 triggers');
    expect(restoredV9Triggers.length === 30, 'restored database keeps all 30 v9 guard triggers');
    expect(leaseGenerationById.task_final_0 === 0 && leaseGenerationById.task_final_lease === 3 && leaseGenerationById.task_final_archive === 7 && leaseGenerationById.task_mission_a === 0 && leaseGenerationById.task_mission_b === 0, 'restored Lease generations are intact');
    expect(idempotency.request_hash.length === 64 && idempotency.request_id === 'req_final_idem' && JSON.parse(idempotency.body_json).receipt === 'rcpt_final', 'restored idempotency record is intact');
    expect(JSON.stringify(eventRequestIds) === JSON.stringify(['req_final_1', 'req_final_2', 'req_final_3', 'req_final_4']), 'restored event request_ids are intact');
    const restoredPlan = restored.prepare('SELECT status, approval_decision_id, plan_hash FROM mission_plans WHERE id = ?').get('plan_final');
    const restoredDecision = restored.prepare('SELECT type, status, resolved_by FROM human_decisions WHERE id = ?').get('dec_final');
    const restoredDependency = restored.prepare('SELECT task_id, blocked_by_task_id, condition FROM task_dependencies WHERE id = ?').get('dep_final');
    expect(restoredPlan.status === 'approved' && restoredPlan.approval_decision_id === 'dec_final' && restoredPlan.plan_hash === '2'.repeat(64), 'restored approved Plan and Decision link are intact');
    expect(restoredDecision.type === 'plan_approval' && restoredDecision.status === 'approved' && restoredDecision.resolved_by === 'owner', 'restored Human Decision is intact');
    expect(restoredDependency.task_id === 'task_mission_b' && restoredDependency.blocked_by_task_id === 'task_mission_a' && restoredDependency.condition === 'done', 'restored Mission dependency is intact');

    const writableRestored = new DatabaseSync(restoredPath);
    writableRestored.exec('PRAGMA foreign_keys = ON');
    try {
      let prefixGuard = false;
      try {
        writableRestored.prepare('UPDATE projects SET prefix = ? WHERE id = ?').run('BAD', 'prj_final');
      } catch {
        prefixGuard = true;
      }
      expect(prefixGuard && writableRestored.prepare('SELECT prefix FROM projects WHERE id = ?').get('prj_final').prefix === 'FIN', 'restored Project immutable guard remains effective');
      let planGuard = false;
      try {
        writableRestored.prepare('UPDATE mission_plans SET plan_json = ? WHERE id = ?').run('{"goal":"changed"}', 'plan_final');
      } catch {
        planGuard = true;
      }
      expect(planGuard && JSON.parse(writableRestored.prepare('SELECT plan_json FROM mission_plans WHERE id = ?').get('plan_final').plan_json).goal === 'Verify Mission persistence', 'restored Plan immutable guard remains effective');
      expect(writableRestored.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'restored database remains intact after negative guard checks');
      expect(writableRestored.prepare('PRAGMA foreign_key_check').all().length === 0, 'restored database remains free of foreign key violations');
    } finally {
      writableRestored.close();
    }

    console.log(JSON.stringify({
      status: 'ok',
      source_schema_version: 9,
      restored_schema_version: 9,
      integrity,
      foreign_key_violations: fkViolations,
      counts: restoredCounts,
      lease_generations: leaseGenerationById,
      triggers: restoredTriggers,
      v9_guard_trigger_count: restoredV9Triggers.length,
      digests_match: true,
      negative_constraints: 'ok',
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
