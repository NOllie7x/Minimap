import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const dataDir = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(root, 'var'));
const sourcePath = path.resolve(process.env.MINIMAP_DB_FILE || path.join(dataDir, 'minimap.db'));
const temporaryDir = await mkdtemp(path.join(tmpdir(), 'minimap-restore-drill-'));
const snapshotPath = path.join(temporaryDir, 'backup.sqlite');
const restoredPath = path.join(temporaryDir, 'restored.sqlite');
const tables = [
  'projects',
  'project_charters',
  'agent_profiles',
  'missions',
  'mission_plans',
  'human_decisions',
  'agent_runs',
  'run_events',
  'artifacts',
  'run_dispatches',
  'execution_commands',
  'tasks',
  'task_dependencies',
  'task_events',
  'memberships',
  'peer_asks',
  'idempotency_keys'
];
const digestQueries = {
  projects: 'SELECT * FROM projects ORDER BY id',
  project_charters: 'SELECT * FROM project_charters ORDER BY id',
  agent_profiles: 'SELECT * FROM agent_profiles ORDER BY id',
  missions: 'SELECT * FROM missions ORDER BY id',
  mission_plans: 'SELECT * FROM mission_plans ORDER BY id',
  human_decisions: 'SELECT * FROM human_decisions ORDER BY id',
  agent_runs: 'SELECT * FROM agent_runs ORDER BY id',
  run_events: 'SELECT * FROM run_events ORDER BY mission_id, sequence',
  run_dispatches: 'SELECT * FROM run_dispatches ORDER BY run_id',
  execution_commands: 'SELECT * FROM execution_commands ORDER BY project_id, mission_id, actor, command_key',
  artifacts: 'SELECT * FROM artifacts ORDER BY id',
  tasks: 'SELECT * FROM tasks ORDER BY id',
  task_dependencies: 'SELECT * FROM task_dependencies ORDER BY id',
  task_events: 'SELECT * FROM task_events ORDER BY id',
  memberships: 'SELECT * FROM memberships ORDER BY id',
  peer_asks: 'SELECT * FROM peer_asks ORDER BY id',
  idempotency_keys: 'SELECT * FROM idempotency_keys ORDER BY actor, key'
};

const counts = (database, names) => Object.fromEntries(names.map((table) => [table, database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]));
const digests = (database, names) => Object.fromEntries(names.map(table => [
  table,
  crypto.createHash('sha256').update(JSON.stringify(database.prepare(digestQueries[table]).all()), 'utf8').digest('hex')
]));
const validate = (file) => {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').get().integrity_check;
    if (integrity !== 'ok') throw new Error(`integrity_check failed: ${integrity}`);
    const foreignKeyViolations = database.prepare('PRAGMA foreign_key_check').all().length;
    if (foreignKeyViolations !== 0) throw new Error(`foreign_key_check failed with ${foreignKeyViolations} violation(s)`);
    const migrations = database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version;
    if (migrations < 10) throw new Error(`schema v10 is required for execution restore drill; found v${migrations}`);
    const names = migrations >= 11 ? tables : tables.filter(t => !['run_dispatches','execution_commands'].includes(t));
    const leaseGeneration = database.prepare(`
      SELECT
        COUNT(*) AS count,
        MIN(lease_generation) AS min,
        MAX(lease_generation) AS max,
        COALESCE(SUM(CASE WHEN typeof(lease_generation) <> 'integer'
                  OR lease_generation < 0
                  OR lease_generation > 9007199254740991 THEN 1 ELSE 0 END), 0) AS invalid
      FROM tasks
    `).get();
    if (leaseGeneration.invalid !== 0) throw new Error(`invalid lease_generation values: ${leaseGeneration.invalid}`);
    const triggers = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger'
        AND name IN ('tasks_lease_generation_integer_insert', 'tasks_lease_generation_integer_update')
      ORDER BY name
    `).all().map((row) => row.name);
    const v9GuardTriggers = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name GLOB '*_v9_*'
      ORDER BY name
    `).all().map((row) => row.name);
    if (v9GuardTriggers.length !== 30) throw new Error(`expected 30 v9 guard triggers, found ${v9GuardTriggers.length}`);
    const v10GuardTriggers = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name GLOB '*_v10_*'
      ORDER BY name
    `).all().map((row) => row.name);
    if (v10GuardTriggers.length !== 17) throw new Error(`expected 17 v10 guard triggers, found ${v10GuardTriggers.length}`);
    const v11GuardTriggers = database.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB '*_v11_*' ORDER BY name")
      .all().map(row => row.name);
    if (migrations >= 11 && v11GuardTriggers.length !== 6) throw new Error('Missing v11 dispatch or receipt guards');
    return {
      integrity,
      foreign_key_violations: foreignKeyViolations,
      migrations,
      counts: counts(database, names),
      lease_generation: leaseGeneration,
      triggers,
      v9_guard_triggers: v9GuardTriggers,
      v10_guard_triggers: v10GuardTriggers,
      v11_guard_triggers: v11GuardTriggers,
      digests: digests(database, names)
    };
  } finally {
    database.close();
  }
};

try {
  const source = new DatabaseSync(sourcePath);
  try {
    source.exec('PRAGMA wal_checkpoint(FULL)');
    source.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
  } finally {
    source.close();
  }
  await copyFile(snapshotPath, restoredPath);
  const backup = validate(snapshotPath);
  const restored = validate(restoredPath);
  if (JSON.stringify(backup.counts) !== JSON.stringify(restored.counts)) throw new Error('restored row counts differ from backup');
  if (JSON.stringify(backup.lease_generation) !== JSON.stringify(restored.lease_generation)) throw new Error('restored lease generation summary differs from backup');
  if (JSON.stringify(backup.triggers) !== JSON.stringify(restored.triggers)) throw new Error('restored migration triggers differ from backup');
  if (JSON.stringify(backup.v9_guard_triggers) !== JSON.stringify(restored.v9_guard_triggers)) throw new Error('restored v9 guard triggers differ from backup');
  if (JSON.stringify(backup.v10_guard_triggers) !== JSON.stringify(restored.v10_guard_triggers)) throw new Error('restored v10 guard triggers differ from backup');
  if (JSON.stringify(backup.v11_guard_triggers) !== JSON.stringify(restored.v11_guard_triggers)) throw new Error('restored v11 guard triggers differ from backup');
  if (JSON.stringify(backup.digests) !== JSON.stringify(restored.digests)) throw new Error('restored table digests differ from backup');
  console.log(JSON.stringify({
    status: 'ok',
    source: sourcePath,
    schema_version: restored.migrations,
    integrity: restored.integrity,
    foreign_key_violations: restored.foreign_key_violations,
    counts: restored.counts,
    lease_generation: restored.lease_generation,
    triggers: restored.triggers,
    v9_guard_triggers: restored.v9_guard_triggers,
    v10_guard_triggers: restored.v10_guard_triggers,
    v11_guard_triggers: restored.v11_guard_triggers,
    digests_match: true,
    note: 'Drill used temporary files; the live database was not replaced.'
  }, null, 2));
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}
