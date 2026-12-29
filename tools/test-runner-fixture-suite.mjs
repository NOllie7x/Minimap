#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const mode = process.argv[2] || 'pass';
const delay = Number(process.argv[3] || 0);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

if (mode === 'pass') {
  console.log(`fixture pass:${process.argv[3] || ''}`);
} else if (mode === 'exit7') {
  console.error('fixture intentional exit 7');
  process.exitCode = 7;
} else if (mode === 'wait') {
  await sleep(delay);
  console.log(`fixture wait complete:${delay}`);
} else if (mode === 'timeout' || mode === 'interrupt') {
  const directory = process.env.MINIMAP_FIXTURE_DIR;
  const port = Number(process.env.MINIMAP_FIXTURE_PORT);
  if (!directory || !Number.isSafeInteger(port) || port < 1) {
    throw new Error('fixture timeout requires MINIMAP_FIXTURE_DIR and MINIMAP_FIXTURE_PORT');
  }
  mkdirSync(directory, { recursive: true });
  const heartbeatFile = path.join(directory, 'heartbeat.txt');
  const readyFile = path.join(directory, 'ready.json');
  const databaseFile = path.join(directory, 'handles.db');
  const heartbeatChildCode = `
    const fs = require('node:fs');
    const file = ${JSON.stringify(heartbeatFile)};
    let count = 0;
    fs.writeFileSync(file, '0', 'utf8');
    setInterval(() => {
      count += 1;
      fs.writeFileSync(file, String(count), 'utf8');
    }, 25);
  `;
  const heartbeat = spawn(process.execPath, ['-e', heartbeatChildCode], {
    cwd: directory,
    stdio: 'ignore',
    windowsHide: true
  });
  const database = new DatabaseSync(databaseFile);
  database.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS held(id INTEGER PRIMARY KEY, value TEXT);');
  database.prepare('INSERT INTO held(value) VALUES (?)').run(`started:${process.pid}`);
  const server = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  writeFileSync(readyFile, JSON.stringify({
    parent_pid: process.pid,
    child_pid: heartbeat.pid,
    port,
    heartbeat_file: heartbeatFile
  }), 'utf8');
  process.stdin.resume();
  setInterval(() => {
    database.prepare('SELECT 1').get();
  }, 100);
} else {
  throw new Error(`unknown fixture mode: ${mode}`);
}
