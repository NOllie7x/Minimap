import { DatabaseSync } from 'node:sqlite';
import { persistenceSnapshot } from './persistence-snapshot.mjs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const dataDir = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(root, 'var'));
const sourcePath = path.resolve(process.env.MINIMAP_DB_FILE || path.join(dataDir, 'minimap.db'));
const temporaryDir = await mkdtemp(path.join(tmpdir(), 'minimap-restore-drill-'));
const snapshotPath = path.join(temporaryDir, 'backup.sqlite');
const restoredPath = path.join(temporaryDir, 'restored.sqlite');
const validate = (file) => {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').get().integrity_check;
    if (integrity !== 'ok') throw new Error(`integrity_check failed: ${integrity}`);
    const foreignKeyViolations = database.prepare('PRAGMA foreign_key_check').all().length;
    if (foreignKeyViolations !== 0) throw new Error(`foreign_key_check failed with ${foreignKeyViolations} violation(s)`);
    const { version: migrations, counts, digests } = persistenceSnapshot(database);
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
    if (triggers.length !== 2) throw new Error('Missing v8 lease generation guards');
    const v9GuardTriggers = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name GLOB '*_v9_*'
      ORDER BY name
    `).all().map((row) => row.name);
    if (migrations >= 9 && v9GuardTriggers.length !== 30) throw new Error(`expected 30 v9 guard triggers, found ${v9GuardTriggers.length}`);
    const v10GuardTriggers = database.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name GLOB '*_v10_*'
      ORDER BY name
    `).all().map((row) => row.name);
    if (migrations >= 10 && v10GuardTriggers.length !== 17) throw new Error(`expected 17 v10 guard triggers, found ${v10GuardTriggers.length}`);
    const v11GuardTriggers = database.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB '*_v11_*' ORDER BY name")
      .all().map(row => row.name);
    if (migrations >= 11 && v11GuardTriggers.length !== 6) throw new Error('Missing v11 dispatch or receipt guards');
    const v12GuardTriggers = database.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB '*_v12_*' ORDER BY name")
      .all().map(row => row.name);
    if (migrations >= 12 && v12GuardTriggers.length !== 18) {
      throw new Error(`expected 18 v12 Worktree guards, found ${v12GuardTriggers.length}`);
    }
    return {
      integrity,
      foreign_key_violations: foreignKeyViolations,
      migrations,
      counts,
      lease_generation: leaseGeneration,
      triggers,
      v9_guard_triggers: v9GuardTriggers,
      v10_guard_triggers: v10GuardTriggers,
      v11_guard_triggers: v11GuardTriggers,
      v12_guard_triggers: v12GuardTriggers,
      digests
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
  if (JSON.stringify(backup.v12_guard_triggers) !== JSON.stringify(restored.v12_guard_triggers)) throw new Error('restored v12 guard triggers differ from backup');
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
    v12_guard_triggers: restored.v12_guard_triggers,
    digests_match: true,
    note: 'Drill used temporary files; the live database was not replaced.'
  }, null, 2));
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}
