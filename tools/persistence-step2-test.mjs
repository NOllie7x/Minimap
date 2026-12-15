import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createRepository } from '../server/repository.js';

const port = 19765 + Math.floor(Math.random() * 400);
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-step2-'));
const dbFile = path.join(dataDir, 'minimap.db');
const base = `http://127.0.0.1:${port}`;

function startServer() {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), MINIMAP_DATA_DIR: dataDir, MINIMAP_DB_FILE: dbFile, MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

let server = startServer();

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try { const response = await fetch(`${base}/healthz`); if (response.ok) return; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${server.output()}`);
}

async function stopServer() {
  if (server.child.exitCode === null) server.child.kill();
  await new Promise((resolve) => server.child.once('exit', resolve));
}

async function api(pathName, options = {}) {
  const { actor = 'owner', headers = {}, ...rest } = options;
  const response = await fetch(`${base}/api/v1${pathName}`, {
    ...rest,
    headers: { 'content-type': 'application/json', 'x-minimap-actor': actor, ...headers }
  });
  const data = await response.json();
  return { status: response.status, data, headers: response.headers };
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

function withDb(sql) {
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(sql);
  db.close();
}

try {
  await waitForServer();

  const p1 = await api('/projects', { method: 'POST', body: JSON.stringify({ prefix: 'P1', title: 'Project One', visibility: 'private' }) });
  expect(p1.status === 201 && p1.data.project.prefix === 'P1', 'Project create');
  const duplicate = await api('/projects', { method: 'POST', body: JSON.stringify({ prefix: 'P1', title: 'Duplicate' }) });
  expect(duplicate.status === 409 && duplicate.data.error?.code === 'PROJECT_EXISTS', 'Project duplicate prefix rejected');

  const memberAdd = await api('/projects/P1/members', { method: 'POST', body: JSON.stringify({ subject_id: 'reviewer', role: 'viewer' }) });
  expect(memberAdd.status === 201 && memberAdd.data.member.role === 'viewer', 'Membership create');
  const memberUpdate = await api('/projects/P1/members', { method: 'POST', body: JSON.stringify({ subject_id: 'reviewer', role: 'writer' }) });
  expect(memberUpdate.status === 201 && memberUpdate.data.member.role === 'writer', 'Membership update');
  const members = await api('/projects/P1');
  expect(members.data.members.length === 2, 'Project + owner membership cross-entity creation');

  const idemBody = { prefix: 'P2', title: 'Project Two' };
  const idemFirst = await api('/projects', { method: 'POST', headers: { 'idempotency-key': 'proj-key-1' }, body: JSON.stringify(idemBody) });
  const idemReplay = await api('/projects', { method: 'POST', headers: { 'idempotency-key': 'proj-key-1' }, body: JSON.stringify({ title: 'Project Two', prefix: 'P2' }) });
  expect(idemFirst.status === 201 && idemReplay.status === 201 && idemReplay.headers.get('x-idempotent-replay') === 'true' && idemReplay.data.project.prefix === 'P2' && idemReplay.data.project.title === 'Project Two', 'Idempotent project create');
  const idemConflict = await api('/projects', { method: 'POST', headers: { 'idempotency-key': 'proj-key-1' }, body: JSON.stringify({ prefix: 'P2', title: 'Must Not Reuse Key' }) });
  expect(idemConflict.status === 409 && idemConflict.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Reused idempotency key rejects different request content');
  const projectList = await api('/projects?include_archived=1');
  expect(projectList.data.items.filter((item) => item.prefix === 'P2').length === 1, 'Idempotent create kept single project');

  const archive = await api('/projects/P2/archive', { method: 'POST' });
  expect(archive.status === 200 && archive.data.project.archived_at, 'Project archive');
  const restore = await api('/projects/P2/restore', { method: 'POST' });
  expect(restore.status === 200 && !restore.data.project.archived_at, 'Project restore');

  const task = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P1', title: 'FK guard task', step: 'block project delete' }) });
  expect(task.status === 201, 'Task create for FK test');

  await stopServer();
  server = startServer();
  await waitForServer();
  const afterRestart = await api('/projects?include_archived=1');
  expect(afterRestart.data.items.some((item) => item.prefix === 'P1'), 'Restart keeps project');
  const p1AfterRestart = await api('/projects/P1');
  expect(p1AfterRestart.data.members.some((item) => item.subject_id === 'reviewer' && item.role === 'writer'), 'Restart keeps membership');
  await stopServer();

  withDb("CREATE TRIGGER injected_membership_failure BEFORE INSERT ON memberships BEGIN SELECT RAISE(ABORT, 'injected membership failure'); END;");
  server = startServer();
  await waitForServer();
  const failCreate = await api('/projects', { method: 'POST', body: JSON.stringify({ prefix: 'FAIL1', title: 'Should Roll Back' }) });
  expect(failCreate.status === 500, 'Injected membership failure returns server error');
  const failList = await api('/projects?include_archived=1');
  expect(!failList.data.items.some((item) => item.prefix === 'FAIL1'), 'Injected failure leaves no partial project in memory');
  await stopServer();
  const failDb = new DatabaseSync(dbFile);
  const failRow = failDb.prepare("SELECT id FROM projects WHERE prefix = 'FAIL1'").get();
  failDb.close();
  expect(!failRow, 'Injected failure leaves no partial project in database');
  withDb('DROP TRIGGER injected_membership_failure;');
  server = startServer();
  await waitForServer();
  const okCreate = await api('/projects', { method: 'POST', body: JSON.stringify({ prefix: 'FAIL1', title: 'Should Succeed' }) });
  expect(okCreate.status === 201 && okCreate.data.project.prefix === 'FAIL1', 'Project create works after injected failure');
  await stopServer();

  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA foreign_keys = ON');
  const fkCheck = db.prepare('PRAGMA foreign_key_check').all();
  expect(fkCheck.length === 0, 'Foreign key check reports no violations');
  let fkViolation = false;
  try { db.exec("DELETE FROM projects WHERE prefix = 'P1'"); } catch { fkViolation = true; }
  expect(fkViolation, 'Foreign key rejects project delete while tasks exist');
  const p1Row = db.prepare("SELECT id FROM projects WHERE prefix = 'P1'").get();
  expect(Boolean(p1Row), 'Project retained after FK rejection');
  db.close();

  const mem = new DatabaseSync(':memory:');
  mem.exec('PRAGMA foreign_keys = ON');
  mem.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, prefix TEXT NOT NULL UNIQUE, title TEXT NOT NULL, visibility TEXT NOT NULL, owner TEXT NOT NULL, created_at TEXT NOT NULL, archived_at TEXT)');
  mem.exec('CREATE TABLE memberships (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), subject_id TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id, subject_id))');
  const repo = createRepository({ database: mem });
  const project = { id: 'prj_x', prefix: 'X', title: 'X', visibility: 'shared', owner: 'owner', created_at: new Date().toISOString(), archived_at: null };
  const membership = { id: 'mem_x', project_id: 'prj_x', subject_id: 'owner', role: 'manager', status: 'active', created_at: new Date().toISOString() };
  const okUow = repo.begin();
  repo.insertProject(okUow, project);
  repo.insertMembership(okUow, membership);
  okUow.run();
  expect(mem.prepare('SELECT COUNT(*) AS n FROM memberships').get().n === 1, 'Repository membership insert');

  const delUow = repo.begin();
  repo.deleteMembership(delUow, 'mem_x');
  delUow.run();
  expect(mem.prepare('SELECT COUNT(*) AS n FROM memberships').get().n === 0, 'Repository membership remove');

  let duplicateRollback = false;
  const rollbackUow = repo.begin();
  repo.insertMembership(rollbackUow, { id: 'mem_r1', project_id: 'prj_x', subject_id: 'r1', role: 'member', status: 'active', created_at: new Date().toISOString() });
  repo.insertMembership(rollbackUow, { id: 'mem_r2', project_id: 'prj_x', subject_id: 'r1', role: 'member', status: 'active', created_at: new Date().toISOString() });
  try { rollbackUow.run(); } catch { duplicateRollback = true; }
  expect(duplicateRollback, 'Duplicate primary key raises transaction error');
  expect(mem.prepare('SELECT COUNT(*) AS n FROM memberships').get().n === 0, 'Duplicate primary key rollback leaves no partial rows');

  let crossEntityRollback = false;
  const crossUow = repo.begin();
  repo.insertProject(crossUow, { id: 'prj_y', prefix: 'Y', title: 'Y', visibility: 'shared', owner: 'owner', created_at: new Date().toISOString(), archived_at: null });
  repo.insertMembership(crossUow, { id: 'mem_y', project_id: 'prj_y', subject_id: 'owner', role: 'manager', status: 'active', created_at: new Date().toISOString() });
  repo.insertProject(crossUow, { id: 'prj_y', prefix: 'Y', title: 'Y', visibility: 'shared', owner: 'owner', created_at: new Date().toISOString(), archived_at: null });
  try { crossUow.run(); } catch { crossEntityRollback = true; }
  expect(crossEntityRollback, 'Cross-entity transaction raises error');
  expect(mem.prepare('SELECT COUNT(*) AS n FROM projects WHERE prefix = \'Y\'').get().n === 0, 'Cross-entity rollback leaves no partial project');
  expect(mem.prepare('SELECT COUNT(*) AS n FROM memberships WHERE project_id = \'prj_y\'').get().n === 0, 'Cross-entity rollback leaves no partial membership');
  mem.close();

  console.log('persistence step 2 passed');
} finally {
  if (server.child.exitCode === null) server.child.kill();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { await rm(dataDir, { recursive: true, force: true }); break; } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
