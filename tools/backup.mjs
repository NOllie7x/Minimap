#!/usr/bin/env node
import { mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(root, 'var'));
const minimapDb = path.join(dataDir, 'minimap.db');
const source = path.resolve(process.env.MINIMAP_DB_FILE || minimapDb);
const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
const destination = path.resolve(process.argv[2] || path.join(root, 'backups', `minimap-${stamp}.sqlite`));

try {
  await access(source);
  if (source === destination) throw new Error('备份路径不能与运行中的数据库相同');
  await mkdir(path.dirname(destination), { recursive: true });
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA wal_checkpoint(FULL)');
    const escaped = destination.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally { db.close(); }
  const check = new DatabaseSync(destination, { readOnly: true });
  try {
    const result = check.prepare('PRAGMA integrity_check').get();
    if (result.integrity_check !== 'ok') throw new Error(`备份完整性检查失败：${result.integrity_check}`);
  } finally { check.close(); }
  console.log(`备份已验证：${destination}`);
} catch (error) {
  console.error(`backup: ${error.message}`);
  process.exitCode = 1;
}
