#!/usr/bin/env node
import { access, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = process.argv[2] && path.resolve(process.argv[2]);
const dataDir = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(root, 'var'));
const minimapDb = path.join(dataDir, 'minimap.db');
const target = path.resolve(process.env.MINIMAP_DB_FILE || minimapDb);
const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
const staged = `${target}.restore-${process.pid}`;

function validate(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const check = db.prepare('PRAGMA integrity_check').get().integrity_check;
    if (check !== 'ok') throw new Error(`SQLite 完整性检查失败：${check}`);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    if (!tables.has('projects') || !tables.has('tasks') || !tables.has('task_events')) throw new Error('文件不是有效的 Minimap 数据库备份');
  } finally { db.close(); }
}

try {
  if (!source) throw new Error('用法：node tools/restore.mjs <备份文件.sqlite>');
  if (source === target) throw new Error('备份文件与目标数据库不能相同');
  await access(source);
  validate(source);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, staged);
  validate(staged);
  let previous;
  try { await access(target); previous = `${target}.pre-restore-${stamp}`; await rename(target, previous); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try {
    await rename(staged, target);
  } catch (error) {
    if (previous) await rename(previous, target);
    throw error;
  }
  await Promise.all(['-wal', '-shm'].map(suffix => rm(`${target}${suffix}`, { force: true })));
  console.log(`恢复完成：${target}${previous ? `；恢复前数据库保存在 ${previous}` : ''}`);
  console.log('请在恢复前停止 Minimap 服务，并在恢复后重新启动。');
} catch (error) {
  await rm(staged, { force: true });
  console.error(`restore: ${error.message}`);
  process.exitCode = 1;
}
