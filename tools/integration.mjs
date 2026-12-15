import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const port = 18765 + Math.floor(Math.random() * 500);
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-'));
const child = spawn(process.execPath, ['server/index.js'], { cwd: path.resolve('.'), env: { ...process.env, PORT: String(port), MINIMAP_DATA_DIR: dataDir, MINIMAP_DB_FILE: path.join(dataDir, 'minimap.db'), MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (chunk) => { output += chunk.toString(); });
child.stderr.on('data', (chunk) => { output += chunk.toString(); });
const base = `http://127.0.0.1:${port}`;
const waitForExit = () => child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve));
const removeTemporaryData = async () => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(dataDir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
};
const waitForServer = async () => { let lastError = null; for (let i = 0; i < 50; i++) { try { const response = await fetch(`${base}/healthz`); if (response.ok) return; lastError = new Error(`healthz returned ${response.status}`); } catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 50)); } } throw new Error(`server did not start: ${output}${lastError ? `; last request error: ${lastError.message}` : ''}`); };
const request = async (pathName, options = {}) => { const response = await fetch(`${base}/api/v1${pathName}`, { headers: { 'content-type': 'application/json', 'x-minimap-actor': options.actor || 'integration' }, ...options }); const data = await response.json(); if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data)}`); return data; };
const expectError = async (pathName, expectedCode, options = {}) => { const response = await fetch(`${base}/api/v1${pathName}`, { headers: { 'content-type': 'application/json', 'x-minimap-actor': options.actor || 'integration' }, ...options }); const data = await response.json(); if (response.ok || data.error?.code !== expectedCode) throw new Error(`expected ${expectedCode}, got ${response.status}: ${JSON.stringify(data)}`); return data; };
const hasKeys = (value, keys) => value && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
const assertV2Shape = (payload) => {
  const context = payload?.context;
  if (!hasKeys(payload, ['context', 'request_id']) || !hasKeys(context, ['schema_version', 'meta', 'task', 'resume', 'blockers', 'requests', 'activity', 'related', 'steps', 'goals', 'evidence', 'coverage', 'extensions'])) throw new Error('v2 schema required fields missing');
  if (context.schema_version !== 2 || !hasKeys(context.resume, ['next_step', 'last_checkpoint', 'last_handoff', 'summary', 'resume_summary']) || !hasKeys(context.requests, ['open', 'recent_answered']) || !hasKeys(context.activity, ['recent', 'last_checkpoint', 'last_handoff']) || !hasKeys(context.related, ['depends_on', 'blocking']) || !hasKeys(context.coverage, ['included', 'limits', 'omitted', 'unsupported'])) throw new Error('v2 schema nested fields mismatch');
};
try {
  await waitForServer();
  const project = await request('/projects', { method: 'POST', body: JSON.stringify({ prefix: 'OPS', title: 'Operations', visibility: 'private' }), headers: { 'content-type': 'application/json', 'x-minimap-actor': 'integration' } });
  const createBody = { project: 'OPS', title: 'Dependency task', step: 'collect evidence', priority: 'high' };
  const created = await request('/tasks', { method: 'POST', headers: { 'content-type': 'application/json', 'x-minimap-actor': 'integration', 'idempotency-key': 'create-1' }, body: JSON.stringify(createBody) });
  const replay = await request('/tasks', { method: 'POST', headers: { 'content-type': 'application/json', 'x-minimap-actor': 'integration', 'idempotency-key': 'create-1' }, body: JSON.stringify({ priority: 'high', step: 'collect evidence', title: 'Dependency task', project: 'OPS' }) });
  if (replay.task.ticket !== created.task.ticket) throw new Error('idempotency replay mismatch');
  await expectError('/tasks', 'IDEMPOTENCY_KEY_CONFLICT', { method: 'POST', headers: { 'content-type': 'application/json', 'x-minimap-actor': 'integration', 'idempotency-key': 'create-1' }, body: JSON.stringify({ ...createBody, title: 'must not reuse key' }) });
  await request(`/tasks/${created.task.ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'start', note: 'started' }) });
  const dependent = await request('/tasks', { method: 'POST', body: JSON.stringify({ project: 'OPS', title: 'Dependent task', step: 'wait for dependency' }) });
  await request(`/tasks/${dependent.task.ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'start', note: 'started' }) });
  await expectError(`/tasks/${dependent.task.ticket}/transitions`, 'DEPENDENCY_NOT_FOUND', { method: 'POST', body: JSON.stringify({ transition: 'wait', note: 'missing dependency', blocked_by: 'OPS-999999' }) });
  await expectError(`/tasks/${dependent.task.ticket}/transitions`, 'SELF_DEPENDENCY', { method: 'POST', body: JSON.stringify({ transition: 'wait', note: 'self dependency', blocked_by: dependent.task.ticket }) });
  await request(`/tasks/${dependent.task.ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'wait', note: 'blocked', blocked_by: created.task.ticket }) });
  const waitingPack = await request(`/tasks/${dependent.task.ticket}/context-pack?version=2&activity_limit=1&request_limit=0&dependency_depth=1`);
  assertV2Shape(waitingPack);
  if (waitingPack.context.schema_version !== 2 || !waitingPack.context.task || !waitingPack.context.resume.next_step || waitingPack.context.blockers[0]?.kind !== 'task') throw new Error('v2 dependency pack shape mismatch');
  if (waitingPack.context.coverage.limits.activity !== 1 || waitingPack.context.coverage.limits.requests !== 0) throw new Error('v2 limits mismatch');
  const omittedPack = await request(`/tasks/${dependent.task.ticket}/context-pack?version=2&dependency_depth=0`);
  if (omittedPack.context.related.depends_on.length !== 0 || omittedPack.context.coverage.omitted.dependencies < 1) throw new Error('v2 dependency omission mismatch');
  const external = await request('/tasks', { method: 'POST', body: JSON.stringify({ project: 'OPS', title: 'External wait', step: 'receive input' }) });
  await request(`/tasks/${external.task.ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'start', note: 'started' }) });
  await request(`/tasks/${external.task.ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'wait', note: 'waiting for owner', waiting_on: 'owner' }) });
  const externalPack = await request(`/tasks/${external.task.ticket}/context-pack?version=2`);
  assertV2Shape(externalPack);
  if (externalPack.context.blockers[0]?.kind !== 'external' || externalPack.context.blockers[0]?.waiting_on !== 'owner') throw new Error('v2 external blocker mismatch');
  await expectError('/tasks', 'INVALID_TASK', { method: 'POST', body: JSON.stringify({ project: 'OPS', title: 'Bad due date', step: 'reject', due_at: 'tomorrow' }) });
  await request(`/tasks/${created.task.ticket}/activity`, { method: 'POST', body: JSON.stringify({ action: 'checkpoint', note: 'evidence found', details: 'logs and sample data' }) });
  await request(`/tasks/${created.task.ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'done', note: 'verified', result: 'evidence attached' }) });
  const after = await request(`/tasks/${dependent.task.ticket}`);
  if (after.task.state !== 'ready' || !after.task.events.some((event) => event.action === 'dependency_resolved')) throw new Error('dependency was not resolved');
  const hidden = await fetch(`${base}/api/v1/tasks/${created.task.ticket}`, { headers: { 'x-minimap-actor': 'outsider' } });
  if (hidden.status !== 404) throw new Error(`private task leaked with status ${hidden.status}`);
  await request('/projects/OPS/members', { method: 'POST', body: JSON.stringify({ subject_id: 'reviewer', role: 'viewer' }) });
  const ask = await request(`/tasks/${dependent.task.ticket}/peer-asks`, { method: 'POST', body: JSON.stringify({ request_type: 'decision', recipient_id: 'reviewer', question: 'Choose rollout window', options: ['today', 'tomorrow'] }) });
  const inbox = await request('/notifications/inbox', { headers: { 'content-type': 'application/json', 'x-minimap-actor': 'reviewer' } });
  if (!inbox.items.some((item) => item.id === ask.ask.id)) throw new Error('inbox missing ask');
  await request(`/peer-asks/${ask.ask.id}/answer`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-minimap-actor': 'reviewer' }, body: JSON.stringify({ answer: 'tomorrow' }) });
  const report = await request('/reports');
  if (report.counts.ready < 1) throw new Error('report missing ready task');
  const beforeArchive = await request(`/tasks/${created.task.ticket}`);
  const archivedTask = await request(`/tasks/${created.task.ticket}/archive`, { method: 'POST', body: JSON.stringify({ expected_version: beforeArchive.task.version }) });
  if (!archivedTask.task.archived_at) throw new Error('task archive failed');
  const activeTaskList = await request('/tasks?limit=100');
  if (activeTaskList.items.some((task) => task.ticket === created.task.ticket)) throw new Error('archived task remained in active list');
  const allTaskList = await request('/tasks?limit=100&include_archived=1');
  if (!allTaskList.items.some((task) => task.ticket === created.task.ticket)) throw new Error('archived task missing from maintenance list');
  const restoredTask = await request(`/tasks/${created.task.ticket}/restore`, { method: 'POST', body: JSON.stringify({ expected_version: archivedTask.task.version }) });
  if (restoredTask.task.archived_at) throw new Error('task restore failed');
  await request('/projects/OPS/archive', { method: 'POST' });
  const activeProjects = await request('/projects');
  if (activeProjects.items.some((project) => project.prefix === 'OPS')) throw new Error('archived project remained in active list');
  const allProjects = await request('/projects?include_archived=1');
  if (!allProjects.items.some((project) => project.prefix === 'OPS' && project.archived_at)) throw new Error('archived project missing from maintenance list');
  await request('/projects/OPS/restore', { method: 'POST' });
  console.log(`integration passed: ${created.task.ticket}, ${dependent.task.ticket}, ${after.task.events.length} events`);
} finally {
  child.kill();
  await waitForExit();
  await removeTemporaryData();
}
