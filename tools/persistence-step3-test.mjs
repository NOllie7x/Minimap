import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createRepository } from '../server/repository.js';

const port = 20100 + Math.floor(Math.random() * 500);
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-step3-'));
const dbFile = path.join(dataDir, 'minimap.db');
const legacyFile = path.join(dataDir, 'missing.json');
const base = `http://127.0.0.1:${port}`;

function startServer(overrides = {}) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), MINIMAP_DATA_DIR: dataDir, MINIMAP_DB_FILE: dbFile, MINIMAP_DATA_FILE: legacyFile, ...overrides },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

let server = startServer();

async function waitForServer() {
  for (let i = 0; i < 80; i += 1) {
    try { const response = await fetch(`${base}/healthz`); if (response.ok) return; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${server.output()}`);
}

async function stopServer() {
  if (server.child.exitCode !== null) return;
  server.child.kill();
  await new Promise((resolve) => server.child.once('exit', resolve));
}

async function restartServer() {
  await stopServer();
  server = startServer();
  await waitForServer();
}

async function api(pathName, options = {}) {
  const { actor = 'owner', headers = {}, ...rest } = options;
  const response = await fetch(`${base}/api/v1${pathName}`, {
    ...rest,
    headers: { 'content-type': 'application/json', 'x-minimap-actor': actor, ...headers }
  });
  const data = await response.json();
  return { status: response.status, data };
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

async function transition(ticket, name, version, extra = {}) {
  return api(`/tasks/${ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: name, expected_version: version, ...extra }) });
}

try {
  await waitForServer();
  const project = await api('/projects', { method: 'POST', body: JSON.stringify({ prefix: 'P3', title: 'Step 3' }) });
  expect(project.status === 201, 'Project create for step 3');
  await api('/projects/P3/members', { method: 'POST', body: JSON.stringify({ subject_id: 'w1', role: 'writer' }) });
  await api('/projects/P3/members', { method: 'POST', body: JSON.stringify({ subject_id: 'w2', role: 'writer' }) });

  const created = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Lifecycle task', step: 'initial step' }) });
  const ticket = created.data.task.ticket;
  expect(created.status === 201 && created.data.task.state === 'ready' && created.data.task.version === 1, 'Task create');

  const activity = await api(`/tasks/${ticket}/activity`, { method: 'POST', body: JSON.stringify({ action: 'update', expected_version: 1, next_step: 'updated step', note: 'progress' }) });
  expect(activity.status === 201 && activity.data.next_step === 'updated step', 'Activity update');

  let version = activity.data.task.version;
  const steps = [
    ['start', {}], ['wait', { waiting_on: 'external input' }], ['resume', {}], ['park', {}], ['unpark', {}],
    ['start', {}], ['transfer', { new_dri: 'reviewer' }], ['start', {}], ['done', { result: 'verified' }],
    ['reopen', {}], ['start', {}], ['done', { result: 'verified again' }], ['close', {}]
  ];
  const expectedStates = ['in_progress', 'waiting', 'in_progress', 'parked', 'ready', 'in_progress', 'ready', 'in_progress', 'done', 'ready', 'in_progress', 'done', 'closed'];
  for (let i = 0; i < steps.length; i += 1) {
    const [name, extra] = steps[i];
    const response = await transition(ticket, name, version, extra);
    expect(response.status === 200 && response.data.task.state === expectedStates[i], `Transition ${name}`);
    version = response.data.task.version;
  }

  const invalid = await transition(ticket, 'start', version);
  expect(invalid.status === 409 && invalid.data.error?.code === 'INVALID_TRANSITION', 'Invalid transition rejected');

  const fresh = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Stale target', step: 's' }) });
  const stale = await transition(fresh.data.task.ticket, 'start', 999);
  expect(stale.status === 409 && stale.data.error?.code === 'TASK_VERSION_CONFLICT', 'Stale version rejected');

  const depA = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Dependent task', step: 'wait' }) });
  const depB = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Blocking task', step: 'do work' }) });
  await transition(depA.data.task.ticket, 'start', depA.data.task.version);
  await transition(depA.data.task.ticket, 'wait', depA.data.task.version + 1, { blocked_by: depB.data.task.ticket });
  await transition(depB.data.task.ticket, 'start', depB.data.task.version);
  const depDone = await transition(depB.data.task.ticket, 'done', depB.data.task.version + 1, { result: 'done' });
  expect(depDone.data.resolved_dependents.includes(depA.data.task.ticket), 'Dependency resolution releases dependent task');

  const leaseTask = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Lease task', step: 'lease work' }) });
  const leaseTicket = leaseTask.data.task.ticket;
  const claim = await api('/leases/claim', { method: 'POST', actor: 'w1', body: JSON.stringify({ ticket: leaseTicket, workspace: dataDir, ttl_seconds: 120 }) });
  expect(claim.status === 200 && claim.data.task.state === 'in_progress' && claim.data.lease?.owner === 'w1', 'Lease claim');
  const heartbeat = await api(`/tasks/${leaseTicket}/lease/heartbeat`, { method: 'POST', actor: 'w1', body: JSON.stringify({ expected_version: claim.data.task.version, ttl_seconds: 120 }) });
  expect(heartbeat.status === 200, 'Lease heartbeat');
  const release = await api(`/tasks/${leaseTicket}/lease/release`, { method: 'POST', actor: 'w1', body: JSON.stringify({ expected_version: claim.data.task.version, note: 'done' }) });
  expect(release.status === 200 && release.data.task.state === 'ready' && release.data.lease === null, 'Lease release');

  await api('/leases/claim', { method: 'POST', actor: 'w1', body: JSON.stringify({ ticket: leaseTicket, workspace: dataDir, ttl_seconds: 1 }) });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const mine = await api('/leases/mine', { actor: 'w1' });
  expect(mine.data.recovered.some((item) => item.ticket === leaseTicket), 'Expired lease recovered via GET /leases/mine');

  const raceTask = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Race task', step: 'race' }) });
  const raceTicket = raceTask.data.task.ticket;
  await api('/leases/claim', { method: 'POST', actor: 'w2', body: JSON.stringify({ ticket: raceTicket, workspace: dataDir, ttl_seconds: 1 }) });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await Promise.all([
    api('/leases/claim', { method: 'POST', actor: 'w2', body: JSON.stringify({ ticket: raceTicket, workspace: dataDir, ttl_seconds: 120 }) }),
    api(`/tasks/${raceTicket}/lease/heartbeat`, { method: 'POST', actor: 'w2', body: JSON.stringify({ expected_version: 1, ttl_seconds: 120 }) }),
    api('/leases/mine', { actor: 'w2' })
  ]);
  const raceAfter = await api(`/tasks/${raceTicket}`);
  expect(['ready', 'in_progress'].includes(raceAfter.data.task.state), 'Concurrent lease race keeps valid state');
  if (raceAfter.data.task.state === 'in_progress') {
    expect(raceAfter.data.task.lease_owner === 'w2', 'Concurrent lease race keeps single owner');
  } else {
    expect(raceAfter.data.task.lease_owner === null, 'Concurrent lease race clears expired lease');
  }

  const askTask = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Ask task', step: 'decide' }) });
  const ask = await api(`/tasks/${askTask.data.task.ticket}/peer-asks`, { method: 'POST', body: JSON.stringify({ request_type: 'decision', recipient_id: 'reviewer', question: 'choose', options: ['a', 'b'], expected_version: askTask.data.task.version }) });
  expect(ask.status === 201 && ask.data.ask.status === 'open', 'Peer ask create');
  const answer = await api(`/peer-asks/${ask.data.ask.id}/answer`, { method: 'POST', actor: 'reviewer', body: JSON.stringify({ answer: 'a' }) });
  expect(answer.status === 200 && answer.data.ask.status === 'answered', 'Peer ask answer');

  const eventFailTask = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Event fail task', step: 's' }) });
  await stopServer();
  withDb("CREATE TRIGGER fail_event BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'injected event failure'); END;");
  server = startServer();
  await waitForServer();
  const eventFail = await transition(eventFailTask.data.task.ticket, 'start', eventFailTask.data.task.version);
  expect(eventFail.status === 500, 'Injected event failure returns server error');
  const eventFailAfter = await api(`/tasks/${eventFailTask.data.task.ticket}`);
  expect(eventFailAfter.data.task.state === 'ready' && eventFailAfter.data.task.events.filter((item) => item.action === 'start').length === 0, 'Task and event atomic rollback');
  await stopServer();
  withDb('DROP TRIGGER fail_event;');

  withDb("CREATE TRIGGER fail_ask BEFORE INSERT ON peer_asks BEGIN SELECT RAISE(ABORT, 'injected ask failure'); END;");
  server = startServer();
  await waitForServer();
  const askFailTask = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Ask fail task', step: 's' }) });
  const askBefore = askFailTask.data.task.version;
  const askFail = await api(`/tasks/${askFailTask.data.task.ticket}/peer-asks`, { method: 'POST', body: JSON.stringify({ request_type: 'question', recipient_id: 'reviewer', question: 'q', expected_version: askBefore }) });
  expect(askFail.status === 500, 'Injected ask failure returns server error');
  const askFailAfter = await api(`/tasks/${askFailTask.data.task.ticket}`);
  expect(askFailAfter.data.task.version === askBefore && askFailAfter.data.task.asks.length === 0, 'Peer ask create cross-entity rollback');
  await stopServer();
  withDb('DROP TRIGGER fail_ask;');

  server = startServer();
  await waitForServer();
  const answerTask = await api('/tasks', { method: 'POST', body: JSON.stringify({ project: 'P3', title: 'Answer fail task', step: 's' }) });
  const createdAsk = await api(`/tasks/${answerTask.data.task.ticket}/peer-asks`, { method: 'POST', body: JSON.stringify({ request_type: 'question', recipient_id: 'reviewer', question: 'q', expected_version: answerTask.data.task.version }) });
  await stopServer();
  withDb("CREATE TRIGGER fail_answer_event BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'injected answer failure'); END;");
  server = startServer();
  await waitForServer();
  const answerBefore = (await api(`/tasks/${answerTask.data.task.ticket}`)).data.task.version;
  const answerFail = await api(`/peer-asks/${createdAsk.data.ask.id}/answer`, { method: 'POST', actor: 'reviewer', body: JSON.stringify({ answer: 'x' }) });
  expect(answerFail.status === 500, 'Injected answer event failure returns server error');
  const answerAskAfter = await api(`/tasks/${answerTask.data.task.ticket}`);
  expect(answerAskAfter.data.task.version === answerBefore && answerAskAfter.data.task.asks[0].status === 'open', 'Peer ask answer cross-entity rollback');
  await stopServer();
  withDb('DROP TRIGGER fail_answer_event;');

  server = startServer();
  await waitForServer();
  const restartTask = await api(`/tasks/${ticket}`);
  expect(restartTask.data.task.state === 'closed', 'Restart keeps task state');
  const restartAsk = await api(`/peer-asks/${ask.data.ask.id}/answer`, { method: 'POST', actor: 'reviewer', body: JSON.stringify({ answer: 'a' }) });
  expect(restartAsk.status === 409, 'Restart keeps answered ask state');
  await stopServer();

  const fkDb = new DatabaseSync(dbFile);
  fkDb.exec('PRAGMA foreign_keys = ON');
  expect(fkDb.prepare('PRAGMA foreign_key_check').all().length === 0, 'Foreign key check no violations');
  fkDb.close();

  const mem = new DatabaseSync(':memory:');
  mem.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, mission_id TEXT, project_id TEXT NOT NULL, project_prefix TEXT NOT NULL, project_number INTEGER NOT NULL, record_kind TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL, dri TEXT NOT NULL, priority TEXT NOT NULL, due_at TEXT, current_step TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, blocked_by TEXT, lease_owner TEXT, lease_expires_at TEXT, lease_heartbeat_at TEXT, lease_generation INTEGER NOT NULL DEFAULT 0, workspace TEXT, branch TEXT, archived_at TEXT)');
  const repo = createRepository({ database: mem });
  const baseTask = { id: 't_v', project_id: 'p', project_prefix: 'P', project_number: 1, record_kind: 'work', title: 'T', brief: '', dri: 'owner', priority: 'normal', due_at: null, current_step: 's', state: 'ready', version: 1, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', blocked_by: null, lease_owner: null, lease_expires_at: null, lease_heartbeat_at: null, workspace: null, branch: null, archived_at: null };
  const insertUow = repo.begin();
  repo.insertTask(insertUow, baseTask);
  insertUow.run();
  let versionConflict = false;
  const staleUow = repo.begin();
  repo.updateTask(staleUow, { ...baseTask, state: 'in_progress', version: 2 }, 2);
  try { staleUow.run(); } catch (error) { versionConflict = error.status === 409 && error.code === 'TASK_VERSION_CONFLICT'; }
  expect(versionConflict, 'Repository version-conditioned update rejects stale version');
  const okUow = repo.begin();
  repo.updateTask(okUow, { ...baseTask, state: 'in_progress', version: 2 }, 1);
  okUow.run();
  expect(mem.prepare('SELECT state FROM tasks WHERE id = ?').get('t_v').state === 'in_progress', 'Repository version-conditioned update succeeds with matching version');
  mem.close();

  const nowIso = '2026-12-14T00:00:00.000Z';
  const legacyProject = (id, prefix, title) => ({ id, prefix, title, visibility: 'shared', owner: 'owner', created_at: nowIso, archived_at: null });
  const legacyTask = (id, projectId, prefix, number) => ({ id, project_id: projectId, project_prefix: prefix, project_number: number, record_kind: 'work', title: `Task ${number}`, brief: '', dri: 'owner', priority: 'normal', due_at: null, current_step: 'step', state: 'ready', version: 1, created_at: nowIso, updated_at: nowIso, blocked_by: null, lease_owner: null, lease_expires_at: null, lease_heartbeat_at: null, workspace: null, branch: null, archived_at: null });
  const legacyEvent = (id, taskId) => ({ id, task_id: taskId, action: 'add', actor: 'system', at: nowIso, from_state: null, to_state: 'ready', note: '', context: {}, request_id: 'req_legacy' });
  const legacyMembership = (id, projectId) => ({ id, project_id: projectId, subject_id: 'owner', role: 'manager', status: 'active', created_at: nowIso });
  const validLegacy = { schema_version: 2, projects: [legacyProject('prj_i', 'IMP', 'Import')], tasks: [legacyTask('task_i', 'prj_i', 'IMP', 1)], events: [legacyEvent('evt_i', 'task_i')], memberships: [legacyMembership('mem_i', 'prj_i')], asks: [], idempotency: {}, next_numbers: { IMP: 1 } };

  const importDir = await mkdtemp(path.join(tmpdir(), 'minimap-import-'));
  const importPort = port + 1000;
  await writeFile(path.join(importDir, 'minimap.json'), JSON.stringify(validLegacy), 'utf8');
  let importServer = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(importPort), MINIMAP_DATA_DIR: importDir, MINIMAP_DB_FILE: path.join(importDir, 'minimap.db'), MINIMAP_DATA_FILE: path.join(importDir, 'minimap.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let importOutput = '';
  importServer.stdout.on('data', (chunk) => { importOutput += chunk.toString(); });
  importServer.stderr.on('data', (chunk) => { importOutput += chunk.toString(); });
  for (let i = 0; i < 80; i += 1) {
    try { const response = await fetch(`http://127.0.0.1:${importPort}/healthz`); if (response.ok) break; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const importProjects = await (await fetch(`http://127.0.0.1:${importPort}/api/v1/projects`, { headers: { 'x-minimap-actor': 'owner' } })).json();
  const importTasks = await (await fetch(`http://127.0.0.1:${importPort}/api/v1/tasks?limit=100`, { headers: { 'x-minimap-actor': 'owner' } })).json();
  expect(importProjects.items.some((item) => item.prefix === 'IMP'), 'Legacy import creates project');
  expect(importTasks.items.some((item) => item.ticket === 'IMP-1'), 'Legacy import creates task');
  importServer.kill();
  await new Promise((resolve) => importServer.once('exit', resolve));

  importServer = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(importPort), MINIMAP_DATA_DIR: importDir, MINIMAP_DB_FILE: path.join(importDir, 'minimap.db'), MINIMAP_DATA_FILE: path.join(importDir, 'minimap.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 80; i += 1) {
    try { const response = await fetch(`http://127.0.0.1:${importPort}/healthz`); if (response.ok) break; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const importProjectsReplay = await (await fetch(`http://127.0.0.1:${importPort}/api/v1/projects?include_archived=1`, { headers: { 'x-minimap-actor': 'owner' } })).json();
  expect(importProjectsReplay.items.filter((item) => item.prefix === 'IMP').length === 1, 'Legacy import does not duplicate on restart');
  importServer.kill();
  await new Promise((resolve) => importServer.once('exit', resolve));
  await rm(importDir, { recursive: true, force: true });

  const badImportDir = await mkdtemp(path.join(tmpdir(), 'minimap-badimport-'));
  const badLegacy = { schema_version: 2, projects: [legacyProject('prj_b', 'BAD', 'Bad')], tasks: [legacyTask('task_b', 'prj_orphan', 'BAD', 1)], events: [], memberships: [], asks: [], idempotency: {}, next_numbers: { BAD: 1 } };
  await writeFile(path.join(badImportDir, 'minimap.json'), JSON.stringify(badLegacy), 'utf8');
  const badImportServer = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(importPort + 1), MINIMAP_DATA_DIR: badImportDir, MINIMAP_DB_FILE: path.join(badImportDir, 'minimap.db'), MINIMAP_DATA_FILE: path.join(badImportDir, 'minimap.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const badExit = await new Promise((resolve) => { badImportServer.once('exit', (code) => resolve(code)); setTimeout(() => { badImportServer.kill(); resolve(null); }, 5000); });
  expect(badExit !== 0 && badExit !== null, 'Legacy import with orphan reference fails startup');
  const badDb = new DatabaseSync(path.join(badImportDir, 'minimap.db'));
  const badCount = badDb.prepare('SELECT (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM tasks) AS tasks').get();
  badDb.close();
  expect(badCount.projects === 0 && badCount.tasks === 0, 'Legacy import failure leaves no partial rows');
  await rm(badImportDir, { recursive: true, force: true });

  console.log('persistence step 3 passed');
} finally {
  if (server.child.exitCode === null) server.child.kill();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { await rm(dataDir, { recursive: true, force: true }); break; } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
