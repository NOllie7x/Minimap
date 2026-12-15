import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

function withDb(file, operation) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys = ON');
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

function createHarness(port, dataDir) {
  const dbFile = path.join(dataDir, 'minimap.db');
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  let childExited = true;
  let output = '';

  function spawnChild() {
    child = spawn(process.execPath, ['server/index.js'], {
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
    output = '';
    childExited = false;
    child.once('exit', () => { childExited = true; });
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  }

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
    throw new Error(`server did not start: ${output}`);
  }

  async function start() {
    spawnChild();
    await waitForServer();
  }

  async function stop() {
    if (!child || childExited) return;
    const current = child;
    current.kill();
    await new Promise((resolve) => {
      if (childExited) resolve();
      else current.once('exit', resolve);
    });
  }

  async function restart() {
    await stop();
    await start();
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

  return { base, dbFile, start, stop, restart, api };
}

function createTask(harness, title, options = {}) {
  return harness.api('/tasks', {
    method: 'POST',
    headers: options.key ? { 'idempotency-key': options.key } : {},
    body: { project: 'R3', title, step: options.step || 'request-id' }
  });
}

async function taskEvents(harness, ticket) {
  const response = await harness.api(`/tasks/${ticket}/events`);
  expect(response.status === 200, `Read events for ${ticket}`);
  return response.data.items;
}

try {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-step6-request-id-'));
  const harness = createHarness(24100 + Math.floor(Math.random() * 300), dataDir);
  try {
    await harness.start();
    const project = await harness.api('/projects', {
      method: 'POST',
      body: { prefix: 'R3', title: 'Request ID trace' }
    });
    expect(project.status === 201, 'Create project for request_id tests');

    const createBody = { project: 'R3', title: 'Tracing task', step: 'trace' };
    const created = await harness.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'stage3-create-key' },
      body: createBody
    });
    const ticket = created.data.task.ticket;
    const createRequestId = created.headers.get('x-request-id');
    const createEvent = created.data.task.events.find((event) => event.action === 'add');
    expect(created.status === 201 && createRequestId.startsWith('req_'), 'Task create has an HTTP request_id');
    expect(created.data.request_id === createRequestId && createEvent.request_id === createRequestId, 'Task create response and add event share the HTTP request_id');
    expect(createEvent.id !== createRequestId, 'event_id and request_id remain distinct');
    const idempotencyRow = withDb(harness.dbFile, (database) => database.prepare(
      'SELECT key, request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?'
    ).get('owner', 'owner:stage3-create-key'));
    expect(idempotencyRow.key === 'owner:stage3-create-key' && idempotencyRow.request_id === createRequestId, 'Idempotency key and original request_id remain distinct fields');
    expect(/^[0-9a-f]{64}$/.test(idempotencyRow.request_hash) && idempotencyRow.request_hash !== createRequestId, 'request_hash remains separate from request_id');

    const activity = await harness.api(`/tasks/${ticket}/activity`, {
      method: 'POST',
      body: { action: 'log', note: 'activity trace' }
    });
    const activityRequestId = activity.headers.get('x-request-id');
    expect(activity.status === 201 && activity.data.request_id === activityRequestId && activity.data.event.request_id === activityRequestId, 'Activity response and event share their own request_id');
    expect(activityRequestId !== createRequestId, 'Different activity request has an isolated request_id');

    const started = await harness.api(`/tasks/${ticket}/transitions`, {
      method: 'POST',
      body: { transition: 'start', note: 'transition trace' }
    });
    const transitionRequestId = started.headers.get('x-request-id');
    expect(started.status === 200 && started.data.request_id === transitionRequestId, 'Transition response carries its HTTP request_id');
    expect(started.data.event.request_id === transitionRequestId && started.data.task.events.find((event) => event.id === started.data.event.id).request_id === transitionRequestId, 'Transition event carries its request request_id');
    expect(new Set([createRequestId, activityRequestId, transitionRequestId]).size === 3, 'Distinct HTTP requests never share request_ids');

    const blocker = await createTask(harness, 'Blocker');
    const dependent = await createTask(harness, 'Dependent');
    await harness.api(`/tasks/${dependent.data.task.ticket}/transitions`, { method: 'POST', body: { transition: 'start' } });
    await harness.api(`/tasks/${dependent.data.task.ticket}/transitions`, {
      method: 'POST',
      body: { transition: 'wait', blocked_by: blocker.data.task.ticket }
    });
    await harness.api(`/tasks/${blocker.data.task.ticket}/transitions`, { method: 'POST', body: { transition: 'start' } });
    const done = await harness.api(`/tasks/${blocker.data.task.ticket}/transitions`, {
      method: 'POST',
      body: { transition: 'done', result: 'completed' }
    });
    const multiRequestId = done.headers.get('x-request-id');
    const dependentEvents = await taskEvents(harness, dependent.data.task.ticket);
    const dependencyResolved = dependentEvents.find((event) => event.action === 'dependency_resolved');
    expect(done.status === 200 && done.data.event.request_id === multiRequestId && dependencyResolved?.request_id === multiRequestId, 'Multiple related events from one request share the same request_id');
    expect(done.data.event.id !== dependencyResolved.id, 'Related events keep distinct event_ids');

    const leaseTask = await createTask(harness, 'Lease trace');
    const claim = await harness.api('/leases/claim', {
      method: 'POST',
      body: { ticket: leaseTask.data.task.ticket, workspace: dataDir, ttl_seconds: 120 }
    });
    const claimRequestId = claim.headers.get('x-request-id');
    const claimedEvent = claim.data.task.events.find((event) => event.action === 'lease_acquired');
    expect(claim.status === 200 && claim.data.request_id === claimRequestId && claimedEvent.request_id === claimRequestId, 'Lease claim response and event share request_id');
    const release = await harness.api(`/tasks/${leaseTask.data.task.ticket}/lease/release`, {
      method: 'POST',
      body: { expected_version: claim.data.task.version, note: 'request id release' }
    });
    const releaseRequestId = release.headers.get('x-request-id');
    const releasedEvent = release.data.task.events.find((event) => event.action === 'lease_released');
    expect(release.status === 200 && release.data.request_id === releaseRequestId && releasedEvent.request_id === releaseRequestId, 'Lease release response and event share request_id');
    expect(releaseRequestId !== claimRequestId, 'Lease claim and release use isolated request_ids');

    const expireTask = await createTask(harness, 'Expire via GET');
    await harness.api('/leases/claim', {
      method: 'POST',
      body: { ticket: expireTask.data.task.ticket, workspace: dataDir, ttl_seconds: 1 }
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const mine = await harness.api('/leases/mine');
    const mineRequestId = mine.headers.get('x-request-id');
    expect(mine.status === 200 && mine.data.request_id === mineRequestId && mine.data.recovered.some((item) => item.ticket === expireTask.data.task.ticket), 'GET /leases/mine recovers expired lease under its HTTP request');
    const expiredViaGetEvents = await taskEvents(harness, expireTask.data.task.ticket);
    const expiredViaGetEvent = expiredViaGetEvents.find((event) => event.action === 'lease_expired');
    expect(expiredViaGetEvent?.request_id === mineRequestId, 'lease_expired event uses the triggering GET /leases/mine request_id');

    const expireOnClaimTask = await createTask(harness, 'Expire via claim');
    await harness.api('/leases/claim', {
      method: 'POST',
      body: { ticket: expireOnClaimTask.data.task.ticket, workspace: dataDir, ttl_seconds: 1 }
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const nextClaimTask = await createTask(harness, 'Claim after recovery');
    const recoveryClaim = await harness.api('/leases/claim', {
      method: 'POST',
      body: { ticket: nextClaimTask.data.task.ticket, workspace: dataDir, ttl_seconds: 120 }
    });
    const recoveryClaimRequestId = recoveryClaim.headers.get('x-request-id');
    const expiredViaClaimEvents = await taskEvents(harness, expireOnClaimTask.data.task.ticket);
    const expiredViaClaimEvent = expiredViaClaimEvents.find((event) => event.action === 'lease_expired');
    const acquiredEvent = recoveryClaim.data.task.events.find((event) => event.action === 'lease_acquired');
    expect(recoveryClaim.status === 200 && expiredViaClaimEvent?.request_id === recoveryClaimRequestId && acquiredEvent.request_id === recoveryClaimRequestId, 'Claim-triggered lease recovery and claim events share the claim request_id');

    const askTask = await createTask(harness, 'Ask trace');
    const askResponse = await harness.api(`/tasks/${askTask.data.task.ticket}/peer-asks`, {
      method: 'POST',
      body: { request_type: 'question', recipient_id: 'reviewer', question: 'trace this ask', expected_version: askTask.data.task.version }
    });
    const askRequestId = askResponse.headers.get('x-request-id');
    const askEvent = askResponse.data.task.events.find((event) => event.action === 'question');
    expect(askResponse.status === 201 && askResponse.data.request_id === askRequestId && askEvent.request_id === askRequestId, 'Peer Ask create response and event share request_id');
    const answerResponse = await harness.api(`/peer-asks/${askResponse.data.ask.id}/answer`, {
      method: 'POST',
      actor: 'reviewer',
      body: { answer: 'yes' }
    });
    const answerRequestId = answerResponse.headers.get('x-request-id');
    const answerEvent = answerResponse.data.task.events.find((event) => event.action === 'answer');
    expect(answerResponse.status === 200 && answerResponse.data.request_id === answerRequestId && answerEvent.request_id === answerRequestId, 'Peer Ask answer response and event share request_id');
    expect(answerRequestId !== askRequestId, 'Peer Ask create and answer use isolated request_ids');

    const eventsBeforeReplay = await taskEvents(harness, ticket);
    const replay = await harness.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'stage3-create-key' },
      body: createBody
    });
    const replayHttpRequestId = replay.headers.get('x-request-id');
    expect(replay.status === 201 && replay.headers.get('x-idempotent-replay') === 'true', 'Idempotent replay is marked and uses a new HTTP request');
    expect(replayHttpRequestId !== createRequestId, 'Replay x-request-id identifies the current replay request');
    expect(replay.data.request_id === createRequestId, 'Replay body request_id preserves the original business request');
    expect(replay.data.receipt === created.data.receipt && replay.data.task.id === created.data.task.id && replay.data.task.events[0].id === created.data.task.events[0].id, 'Replay preserves original receipt, task and event_id');
    const eventsAfterReplay = await taskEvents(harness, ticket);
    expect(JSON.stringify(eventsAfterReplay) === JSON.stringify(eventsBeforeReplay), 'Idempotent replay creates no new business event');

    const activityEvent = eventsAfterReplay.find((event) => event.id === activity.data.event.id);
    const validEventsBeforeRestart = Object.fromEntries(eventsAfterReplay.filter((event) => event.id !== activityEvent.id).map((event) => [event.id, event.request_id]));
    withDb(harness.dbFile, (database) => {
      database.prepare('UPDATE task_events SET request_id = ? WHERE id = ?').run('', activityEvent.id);
    });
    await harness.restart();
    const eventsAfterFirstRestart = await taskEvents(harness, ticket);
    const fallbackEvent = eventsAfterFirstRestart.find((event) => event.id === activityEvent.id);
    expect(fallbackEvent.request_id === `legacy_${activityEvent.id}`, 'Empty historical request_id uses a deterministic event-based fallback');
    expect(!fallbackEvent.request_id.startsWith('req_'), 'Historical fallback does not impersonate an HTTP request source');
    expect(JSON.stringify(Object.fromEntries(eventsAfterFirstRestart.filter((event) => event.id !== activityEvent.id).map((event) => [event.id, event.request_id]))) === JSON.stringify(validEventsBeforeRestart), 'Hydration preserves existing valid request_ids');
    const persistedEmpty = withDb(harness.dbFile, (database) => database.prepare('SELECT request_id FROM task_events WHERE id = ?').get(activityEvent.id).request_id);
    expect(persistedEmpty === '', 'Deterministic fallback does not overwrite the historical database value');
    const mappingAfterFirstRestart = Object.fromEntries(eventsAfterFirstRestart.map((event) => [event.id, event.request_id]));
    await harness.restart();
    const eventsAfterSecondRestart = await taskEvents(harness, ticket);
    const mappingAfterSecondRestart = Object.fromEntries(eventsAfterSecondRestart.map((event) => [event.id, event.request_id]));
    expect(JSON.stringify(mappingAfterSecondRestart) === JSON.stringify(mappingAfterFirstRestart), 'Historical event request_ids remain stable across repeated restarts');

    withDb(harness.dbFile, (database) => {
      expect(database.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Database integrity check returns ok');
      expect(database.prepare('PRAGMA foreign_key_check').all().length === 0, 'Foreign key check reports no violations');
    });

    console.log('persistence step 6 stage 3 passed');
  } finally {
    await harness.stop();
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
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
