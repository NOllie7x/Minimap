import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const dataDir = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(root, 'var'));
const sourcePath = path.resolve(process.env.MINIMAP_DB_FILE || path.join(dataDir, 'minimap.db'));
const temporaryDir = await mkdtemp(path.join(tmpdir(), 'minimap-restore-drill-'));
const snapshotPath = path.join(temporaryDir, 'backup.sqlite');
const restoredPath = path.join(temporaryDir, 'restored.sqlite');
const tables = ['projects', 'tasks', 'task_events', 'memberships', 'peer_asks', 'idempotency_keys'];

const counts = (database) => Object.fromEntries(tables.map((table) => [table, database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]));
const validate = (file) => {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = database.prepare('PRAGMA integrity_check').get().integrity_check;
    if (integrity !== 'ok') throw new Error(`integrity_check failed: ${integrity}`);
    const migrations = database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version;
    return { integrity, migrations, counts: counts(database) };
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
  console.log(JSON.stringify({
    status: 'ok',
    source: sourcePath,
    schema_version: restored.migrations,
    integrity: restored.integrity,
    counts: restored.counts,
    note: 'Drill used temporary files; the live database was not replaced.'
  }, null, 2));
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}
