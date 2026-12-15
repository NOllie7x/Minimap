import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const port = 21300 + Math.floor(Math.random() * 400);
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-step6-'));
const dbFile = path.join(dataDir, 'minimap.db');
const base = `http://127.0.0.1:${port}`;

function spawnServer() {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      MINIMAP_DATA_DIR: dataDir,
      MINIMAP_DB_FILE: dbFile,
      MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

let server = spawnServer();

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
    } catch {
      // Retry while the child process starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${server.output()}`);
}

async function startServer() {
  server = spawnServer();
  await waitForServer();
}

async function stopServer() {
  if (server.child.exitCode !== null) return;
  server.child.kill();
  await new Promise((resolve) => server.child.once('exit', resolve));
}

async function restartServer() {
  await stopServer();
  await startServer();
}

async function api(pathName, options = {}) {
  const { method = 'GET', actor = 'owner', headers = {}, body } = options;
  const response = await fetch(`${base}/api/v1${pathName}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-minimap-actor': actor,
      ...headers
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    data: text ? JSON.parse(text) : null
  };
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

function withDb(operation) {
  const database = new DatabaseSync(dbFile);
  database.exec('PRAGMA foreign_keys = ON');
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

function snapshot() {
  return withDb((database) => {
    const count = (table) => database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
    return {
      projects: count('projects'),
      tasks: count('tasks'),
      events: count('task_events'),
      asks: count('peer_asks'),
      idempotency: count('idempotency_keys')
    };
  });
}

function expectSameSnapshot(actual, expected, message) {
  expect(JSON.stringify(actual) === JSON.stringify(expected), `${message}: ${JSON.stringify({ actual, expected })}`);
}

async function installTrigger(name, table) {
  await stopServer();
  withDb((database) => {
    database.exec(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, '${name}'); END;`);
  });
  await startServer();
}

async function dropTrigger(name) {
  await stopServer();
  withDb((database) => database.exec(`DROP TRIGGER ${name};`));
  await startServer();
}

async function createTask(title, key) {
  return api('/tasks', {
    method: 'POST',
    headers: key ? { 'idempotency-key': key } : {},
    body: { project: 'P6', title, step: 'stage1' }
  });
}

async function getTask(ticket) {
  const response = await api(`/tasks/${ticket}`);
  expect(response.status === 200, `Read ${ticket}`);
  return response.data.task;
}

async function claimTask(ticket) {
  return api('/leases/claim', {
    method: 'POST',
    body: { ticket, workspace: dataDir, ttl_seconds: 120 }
  });
}

async function sendWithDroppedResponse(pathName, { actor = 'owner', idempotencyKey, body }) {
  const payload = JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proxy.close();
      if (error) reject(error);
      else resolve();
    };
    const proxy = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', async () => {
        try {
          const upstream = await fetch(`${base}/api/v1${pathName}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-minimap-actor': actor,
              'idempotency-key': idempotencyKey
            },
            body: Buffer.concat(chunks)
          });
          await upstream.arrayBuffer();
          response.destroy();
          finish();
        } catch (error) {
          response.destroy();
          finish(error);
        }
      });
    });
    const timer = setTimeout(() => finish(new Error('dropped-response proxy timed out')), 5000);
    proxy.on('error', finish);
    proxy.listen(0, '127.0.0.1', () => {
      const request = http.request({
        hostname: '127.0.0.1',
        port: proxy.address().port,
        path: `/api/v1${pathName}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-minimap-actor': actor,
          'idempotency-key': idempotencyKey,
          'content-length': Buffer.byteLength(payload)
        }
      }, (response) => {
        response.resume();
        finish(new Error('dropped-response proxy unexpectedly delivered a response'));
      });
      request.on('error', () => finish());
      request.end(payload);
    });
  });
}

try {
  await waitForServer();

  const project = await api('/projects', {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-project' },
    body: { prefix: 'P6', title: 'Stage 1 atomicity' }
  });
  expect(project.status === 201, 'Project create succeeds');

  const atomicBody = { project: 'P6', title: 'Atomic task', step: 'stage1' };
  const created = await api('/tasks', {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-atomic-task' },
    body: atomicBody
  });
  expect(created.status === 201 && created.data.task.ticket === 'P6-1', 'Keyed task create succeeds');
  expect(!created.headers.get('x-idempotent-replay'), 'First response is not marked as replay');
  const afterCreate = snapshot();
  const replay = await api('/tasks', {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-atomic-task' },
    body: atomicBody
  });
  expect(replay.status === 201 && replay.headers.get('x-idempotent-replay') === 'true', 'Repeated request replays the committed response');
  expect(replay.data.receipt === created.data.receipt && replay.data.request_id === created.data.request_id, 'Replay preserves original receipt and request_id');
  expectSameSnapshot(snapshot(), afterCreate, 'Replay creates no duplicate rows');

  const activityTarget = await createTask('Activity target');
  const transitionTarget = await createTask('Transition target');
  const archiveTarget = await createTask('Archive target');
  const restoreTarget = await createTask('Restore target');
  const claimTarget = await createTask('Claim target');
  const leasedTarget = await createTask('Leased target');
  const askTarget = await createTask('Ask target');
  const answerTarget = await createTask('Answer target');

  const archiveSetup = await api(`/tasks/${restoreTarget.data.task.ticket}/archive`, {
    method: 'POST',
    body: { expected_version: 1 }
  });
  expect(archiveSetup.status === 200 && archiveSetup.data.task.version === 2, 'Prepare archived task');
  const leaseSetup = await claimTask(leasedTarget.data.task.ticket);
  expect(leaseSetup.status === 200 && leaseSetup.data.task.version === 2, 'Prepare leased task');
  const askSetup = await api(`/tasks/${answerTarget.data.task.ticket}/peer-asks`, {
    method: 'POST',
    body: { request_type: 'question', recipient_id: 'reviewer', question: 'answer target?', expected_version: 1 }
  });
  expect(askSetup.status === 201 && askSetup.data.ask.id, 'Prepare open Peer Ask');
  const answerTaskTicket = answerTarget.data.task.ticket;

  await stopServer();
  withDb((database) => {
    database.exec("CREATE TRIGGER fail_task_insert BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'injected task failure'); END;");
  });
  await startServer();
  const beforeTaskFailure = snapshot();
  const taskFailure = await createTask('Task insert must rollback', 'fail-task-insert');
  expect(taskFailure.status === 500, 'Task insert failure returns server error');
  expectSameSnapshot(snapshot(), beforeTaskFailure, 'Task insert failure rolls back task, event and idempotency rows');
  const tasksAfterFailure = await api('/tasks?limit=100');
  expect(!tasksAfterFailure.data.items.some((task) => task.title === 'Task insert must rollback'), 'Task insert failure restores memory state');
  await dropTrigger('fail_task_insert');

  await installTrigger('fail_event_insert', 'task_events');
  const beforeEventFailure = snapshot();
  const eventFailure = await createTask('Event insert must rollback', 'fail-event-insert');
  expect(eventFailure.status === 500, 'Event insert failure returns server error');
  expectSameSnapshot(snapshot(), beforeEventFailure, 'Event insert failure rolls back task and idempotency rows');
  await dropTrigger('fail_event_insert');

  await installTrigger('fail_idempotency_insert', 'idempotency_keys');
  const beforeIdempotencyFailure = snapshot();

  const projectFailure = await api('/projects', {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-project-idem' },
    body: { prefix: 'P6X', title: 'Must rollback' }
  });
  expect(projectFailure.status === 500, 'Idempotency insert failure rejects project create');
  expectSameSnapshot(snapshot(), beforeIdempotencyFailure, 'Project and membership roll back with idempotency insert');

  const createFailure = await createTask('Create must rollback', 'fail-create-idem');
  expect(createFailure.status === 500, 'Idempotency insert failure rejects task create');
  expectSameSnapshot(snapshot(), beforeIdempotencyFailure, 'Task and initial event roll back with idempotency insert');

  const activityFailure = await api(`/tasks/${activityTarget.data.task.ticket}/activity`, {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-activity-idem' },
    body: { action: 'update', expected_version: 1, next_step: 'never', note: 'must rollback' }
  });
  expect(activityFailure.status === 500, 'Idempotency insert failure rejects activity');
  const activityAfter = await getTask(activityTarget.data.task.ticket);
  expect(activityAfter.version === 1 && activityAfter.current_step === 'stage1' && activityAfter.events.length === 1, 'Activity state, task and event roll back together');

  const transitionFailure = await api(`/tasks/${transitionTarget.data.task.ticket}/transitions`, {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-transition-idem' },
    body: { transition: 'start', expected_version: 1, note: 'must rollback' }
  });
  expect(transitionFailure.status === 500, 'Idempotency insert failure rejects transition');
  const transitionAfter = await getTask(transitionTarget.data.task.ticket);
  expect(transitionAfter.state === 'ready' && transitionAfter.version === 1 && transitionAfter.events.length === 1, 'Transition state, task and event roll back together');

  const archiveFailure = await api(`/tasks/${archiveTarget.data.task.ticket}/archive`, {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-archive-idem' },
    body: { expected_version: 1 }
  });
  expect(archiveFailure.status === 500, 'Idempotency insert failure rejects archive');
  const archiveAfter = await getTask(archiveTarget.data.task.ticket);
  expect(archiveAfter.archived_at === null && archiveAfter.version === 1 && archiveAfter.events.length === 1, 'Archive state, task and event roll back together');

  const restoreFailure = await api(`/tasks/${restoreTarget.data.task.ticket}/restore`, {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-restore-idem' },
    body: { expected_version: 2 }
  });
  expect(restoreFailure.status === 500, 'Idempotency insert failure rejects restore');
  const restoreAfter = await getTask(restoreTarget.data.task.ticket);
  expect(Boolean(restoreAfter.archived_at) && restoreAfter.version === 2 && restoreAfter.events.length === 2, 'Restore state, task and event roll back together');

  const claimFailure = await api('/leases/claim', {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-claim-idem' },
    body: { ticket: claimTarget.data.task.ticket, workspace: dataDir, ttl_seconds: 120 }
  });
  expect(claimFailure.status === 500, 'Idempotency insert failure rejects lease claim');
  const claimAfter = await getTask(claimTarget.data.task.ticket);
  expect(claimAfter.state === 'ready' && claimAfter.version === 1 && claimAfter.lease_owner === null && claimAfter.events.length === 1, 'Lease claim rolls back task and event together');

  const askFailure = await api(`/tasks/${askTarget.data.task.ticket}/peer-asks`, {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-ask-create-idem' },
    body: { request_type: 'question', recipient_id: 'reviewer', question: 'must rollback', expected_version: 1 }
  });
  expect(askFailure.status === 500, 'Idempotency insert failure rejects Peer Ask create');
  const askAfter = await getTask(askTarget.data.task.ticket);
  expect(askAfter.version === 1 && askAfter.asks.length === 0 && askAfter.events.length === 1, 'Peer Ask create rolls back ask, task and event together');

  const answerFailure = await api(`/peer-asks/${askSetup.data.ask.id}/answer`, {
    method: 'POST',
    actor: 'reviewer',
    headers: { 'idempotency-key': 'fail-answer-idem' },
    body: { answer: 'must rollback' }
  });
  expect(answerFailure.status === 500, 'Idempotency insert failure rejects Peer Ask answer');
  const answerAfter = await getTask(answerTaskTicket);
  expect(answerAfter.version === 2 && answerAfter.asks[0].status === 'open' && answerAfter.asks[0].answer === null && answerAfter.events.length === 2, 'Peer Ask answer rolls back ask, task and event together');

  const leaseBeforeHeartbeat = await getTask(leasedTarget.data.task.ticket);
  const heartbeat = await api(`/tasks/${leasedTarget.data.task.ticket}/lease/heartbeat`, {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-heartbeat' },
    body: { expected_version: 2, ttl_seconds: 600 }
  });
  expect(heartbeat.status === 200 && heartbeat.data.task.version === 2, 'Heartbeat keeps non-idempotent lease renewal semantics');
  expect(heartbeat.data.lease.expires_at !== leaseBeforeHeartbeat.lease_expires_at, 'Heartbeat extends lease expiry');
  expectSameSnapshot(snapshot(), beforeIdempotencyFailure, 'Heartbeat writes no idempotency record');

  const releaseFailure = await api(`/tasks/${leasedTarget.data.task.ticket}/lease/release`, {
    method: 'POST',
    headers: { 'idempotency-key': 'fail-release-idem' },
    body: { expected_version: 2, note: 'must rollback' }
  });
  expect(releaseFailure.status === 500, 'Idempotency insert failure rejects lease release');
  const releaseAfter = await getTask(leasedTarget.data.task.ticket);
  expect(releaseAfter.state === 'in_progress' && releaseAfter.lease_owner === 'owner' && releaseAfter.version === 2 && releaseAfter.events.length === 2, 'Lease release rolls back task and event together');

  expectSameSnapshot(snapshot(), beforeIdempotencyFailure, 'All failed keyed writes leave database counts unchanged');
  await dropTrigger('fail_idempotency_insert');

  const restartReplay = await api('/tasks', {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-atomic-task' },
    body: atomicBody
  });
  expect(restartReplay.status === 201 && restartReplay.headers.get('x-idempotent-replay') === 'true', 'Idempotent replay survives service restart');
  expect(restartReplay.data.task.id === created.data.task.id && restartReplay.data.receipt === created.data.receipt, 'Restart replay preserves task id and receipt');
  expectSameSnapshot(snapshot(), beforeIdempotencyFailure, 'Restart replay creates no duplicate rows');

  const droppedBody = { project: 'P6', title: 'Commit before lost response', step: 'lost response' };
  const beforeDroppedRequest = snapshot();
  await sendWithDroppedResponse('/tasks', { idempotencyKey: 'stage1-lost-response', body: droppedBody });
  const afterDroppedRequest = snapshot();
  expect(afterDroppedRequest.tasks === beforeDroppedRequest.tasks + 1, 'Server commits task before client loses response');
  expect(afterDroppedRequest.events === beforeDroppedRequest.events + 1, 'Server commits event before client loses response');
  expect(afterDroppedRequest.idempotency === beforeDroppedRequest.idempotency + 1, 'Server commits idempotency record before client loses response');

  const retried = await api('/tasks', {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-lost-response' },
    body: droppedBody
  });
  expect(retried.status === 201 && retried.headers.get('x-idempotent-replay') === 'true', 'Retry after lost response replays committed result');
  expectSameSnapshot(snapshot(), afterDroppedRequest, 'Retry after lost response creates no second business mutation');

  await restartServer();
  const persistedRetry = await api('/tasks', {
    method: 'POST',
    headers: { 'idempotency-key': 'stage1-lost-response' },
    body: droppedBody
  });
  expect(persistedRetry.status === 201 && persistedRetry.data.task.id === retried.data.task.id && persistedRetry.data.receipt === retried.data.receipt, 'Committed result and idempotency record remain replayable after restart');
  expectSameSnapshot(snapshot(), afterDroppedRequest, 'Persisted replay creates no duplicate rows');

  withDb((database) => {
    expect(database.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Database integrity check returns ok');
    expect(database.prepare('PRAGMA foreign_key_check').all().length === 0, 'Foreign key check reports no violations');
  });

  console.log('persistence step 6 stage 1 passed');
} finally {
  if (server.child.exitCode === null) server.child.kill();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(dataDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
