import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';
import { UnitOfWork } from '../server/repository.js';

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
    const { method = 'GET', actor = 'owner', headers = {}, body, rawBody } = options;
    const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
    const response = await fetch(`${base}/api/v1${pathName}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-minimap-actor': actor,
        ...headers
      },
      ...(payload === undefined ? {} : { body: payload })
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: response.status, data, headers: response.headers };
  }

  return { base, dbFile, start, stop, restart, api };
}

function count(database, table) {
  return database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

try {
  {
    const calls = [];
    const database = {
      exec(sql) {
        calls.push(sql);
        if (sql === 'BEGIN IMMEDIATE') throw new Error('injected begin busy');
      },
      prepare() {
        throw new Error('prepare must not be called when BEGIN fails');
      }
    };
    const uow = new UnitOfWork(database);
    uow.add('INSERT INTO tasks VALUES (1)');
    let caught = null;
    try { uow.run(); } catch (error) { caught = error; }
    expect(caught?.message === 'injected begin busy' && calls.join(',') === 'BEGIN IMMEDIATE', 'UnitOfWork does not roll back before BEGIN succeeds');
  }

  {
    const calls = [];
    const database = {
      exec(sql) { calls.push(sql); },
      prepare() {
        return {
          run() {
            throw new Error('injected operation failure');
          }
        };
      }
    };
    const uow = new UnitOfWork(database);
    uow.add('INSERT INTO tasks VALUES (1)');
    let caught = null;
    try { uow.run(); } catch (error) { caught = error; }
    expect(caught?.message === 'injected operation failure' && calls.join(',') === 'BEGIN IMMEDIATE,ROLLBACK', 'UnitOfWork rolls back exactly once after an operation failure');
  }

  {
    const calls = [];
    const database = {
      exec(sql) { calls.push(sql); },
      prepare() {
        return { run() { return { changes: 1 }; } };
      }
    };
    const uow = new UnitOfWork(database);
    uow.add('INSERT INTO tasks VALUES (1)');
    const outcome = uow.run();
    expect(outcome.committed === true && calls.join(',') === 'BEGIN IMMEDIATE,COMMIT', 'UnitOfWork does not roll back after COMMIT succeeds');
  }

  {
    const calls = [];
    const database = {
      exec(sql) { calls.push(sql); },
      prepare() {
        throw new Error('guarded transaction must not run operations');
      }
    };
    const uow = new UnitOfWork(database);
    uow.guard(() => ({ status: 201 }));
    uow.add('INSERT INTO tasks VALUES (1)');
    const outcome = uow.run();
    expect(outcome.committed === false && outcome.value.status === 201 && calls.join(',') === 'BEGIN IMMEDIATE,ROLLBACK', 'UnitOfWork guard aborts before business operations');
  }

  const mainDir = await mkdtemp(path.join(tmpdir(), 'minimap-step6-fingerprint-'));
  const main = createHarness(23100 + Math.floor(Math.random() * 300), mainDir);
  try {
    await main.start();

    withDb(main.dbFile, (database) => {
      const versions = database.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
      const columns = new Set(database.prepare('PRAGMA table_info(idempotency_keys)').all().map((row) => row.name));
      expect(versions.includes(6), 'Fresh database records migration 6');
      expect(columns.has('request_hash') && columns.has('request_id'), 'Fresh database has request_hash and request_id columns');
    });

    const project = await main.api('/projects', { method: 'POST', body: { prefix: 'P7', title: 'Fingerprint tests' } });
    expect(project.status === 201, 'Create project for fingerprint tests');

    const orderedBody = {
      project: 'P7',
      title: 'Canonical task',
      step: 'canonical',
      metadata: { z: 2, a: { y: 1, x: 0 } },
      tags: ['alpha', 'beta']
    };
    const canonical = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: orderedBody
    });
    expect(canonical.status === 201, 'Keyed task create stores a fingerprint');
    const canonicalRow = withDb(main.dbFile, (database) => database.prepare(
      'SELECT request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?'
    ).get('owner', 'owner:fingerprint-canonical'));
    expect(/^[0-9a-f]{64}$/.test(canonicalRow.request_hash), 'Request fingerprint is stored as SHA-256 hex');
    expect(canonicalRow.request_id === canonical.data.request_id, 'Idempotency row records the original request_id');

    const reordered = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: {
        tags: ['alpha', 'beta'],
        metadata: { a: { x: 0, y: 1 }, z: 2 },
        step: 'canonical',
        title: 'Canonical task',
        project: 'P7'
      }
    });
    expect(reordered.status === 201 && reordered.headers.get('x-idempotent-replay') === 'true', 'JSON property order does not change the fingerprint');
    expect(reordered.data.task.ticket === canonical.data.task.ticket && reordered.data.receipt === canonical.data.receipt, 'Canonical replay returns the original response');

    const reorderedArray = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: { ...orderedBody, tags: ['beta', 'alpha'] }
    });
    expect(reorderedArray.status === 409 && reorderedArray.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Array order is significant in request fingerprints');

    const changedNested = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: { ...orderedBody, metadata: { z: 2, a: { y: 9, x: 0 } } }
    });
    expect(changedNested.status === 409 && changedNested.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Nested object changes are detected');

    const ticket = canonical.data.task.ticket;
    const activityBody = {
      action: 'log',
      note: 'query canonical',
      details: 'fingerprint',
      links: ['first', 'second']
    };
    const queryFirst = await main.api(`/tasks/${ticket}/activity?b=2&a=1`, {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-query' },
      body: activityBody
    });
    expect(queryFirst.status === 201, 'Keyed query request succeeds');
    const queryReplay = await main.api(`/tasks/${ticket}/activity?a=1&b=2`, {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-query' },
      body: { links: ['first', 'second'], details: 'fingerprint', note: 'query canonical', action: 'log' }
    });
    expect(queryReplay.status === 201 && queryReplay.headers.get('x-idempotent-replay') === 'true' && queryReplay.data.event.id === queryFirst.data.event.id, 'Query parameter order does not change the fingerprint');
    const queryConflict = await main.api(`/tasks/${ticket}/activity?a=1&b=3`, {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-query' },
      body: activityBody
    });
    expect(queryConflict.status === 409 && queryConflict.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Changed query parameter is rejected');
    const queryArrayConflict = await main.api(`/tasks/${ticket}/activity?a=1&b=2`, {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-query' },
      body: { ...activityBody, links: ['second', 'first'] }
    });
    expect(queryArrayConflict.status === 409 && queryArrayConflict.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Array order conflict is rejected on activity requests');

    const crossEndpoint = await main.api('/projects', {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: { prefix: 'BAD', title: 'Must not create' }
    });
    expect(crossEndpoint.status === 409 && crossEndpoint.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Same key on a different endpoint returns conflict');
    const crossMethod = await main.api('/tasks', {
      method: 'PUT',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: orderedBody
    });
    expect(crossMethod.status === 409 && crossMethod.data.error?.code === 'IDEMPOTENCY_KEY_CONFLICT', 'Same key with a different HTTP method returns conflict');

    const memberAdd = await main.api('/projects/P7/members', {
      method: 'POST',
      body: { subject_id: 'writer', role: 'writer' }
    });
    expect(memberAdd.status === 201, 'Add writer membership');
    const writerBody = { project: 'P7', title: 'Writer keyed task', step: 'writer' };
    const writerCreate = await main.api('/tasks', {
      method: 'POST',
      actor: 'writer',
      headers: { 'idempotency-key': 'writer-replay-key' },
      body: writerBody
    });
    expect(writerCreate.status === 201, 'Writer can create keyed task');
    const memberRevoke = await main.api('/projects/P7/members', {
      method: 'POST',
      body: { subject_id: 'writer', role: 'viewer' }
    });
    expect(memberRevoke.status === 201, 'Revoke writer permission');
    const revokedReplay = await main.api('/tasks', {
      method: 'POST',
      actor: 'writer',
      headers: { 'idempotency-key': 'writer-replay-key' },
      body: writerBody
    });
    expect(revokedReplay.status === 403 && revokedReplay.data.error?.code === 'FORBIDDEN' && !revokedReplay.headers.get('x-idempotent-replay'), 'Replay does not bypass revoked resource write permission');

    const replayTask = await main.api('/tasks', { method: 'POST', body: { project: 'P7', title: 'State replay task', step: 'state' } });
    const replayTicket = replayTask.data.task.ticket;
    const transitionBody = { transition: 'start', expected_version: 1, note: 'replay started' };
    const transitionOriginal = await main.api(`/tasks/${replayTicket}/transitions`, {
      method: 'POST',
      headers: { 'idempotency-key': 'state-replay-key' },
      body: transitionBody
    });
    expect(transitionOriginal.status === 200, 'Keyed transition succeeds');
    const laterTransition = await main.api(`/tasks/${replayTicket}/transitions`, {
      method: 'POST',
      body: { transition: 'wait', expected_version: 2, waiting_on: 'later change' }
    });
    expect(laterTransition.status === 200 && laterTransition.data.task.version === 3, 'Task state changes after original request');
    const stateReplay = await main.api(`/tasks/${replayTicket}/transitions`, {
      method: 'POST',
      headers: { 'idempotency-key': 'state-replay-key' },
      body: transitionBody
    });
    expect(stateReplay.status === 200 && stateReplay.headers.get('x-idempotent-replay') === 'true' && stateReplay.data.receipt === transitionOriginal.data.receipt, 'Replay ignores changed Task version and state preconditions');

    const noopProject = await main.api('/projects', { method: 'POST', body: { prefix: 'P8', title: 'No-op claim' } });
    expect(noopProject.status === 201, 'Create no-op lease project');
    const noopBody = { project: 'P8', workspace: mainDir, ttl_seconds: 120 };
    const noopClaim = await main.api('/leases/claim', {
      method: 'POST',
      headers: { 'idempotency-key': 'claim-noop-key' },
      body: noopBody
    });
    expect(noopClaim.status === 200 && noopClaim.data.task === null, 'Keyed no-op claim succeeds');
    const noopTask = await main.api('/tasks', { method: 'POST', body: { project: 'P8', title: 'Ready after no-op', step: 'ready' } });
    expect(noopTask.status === 201, 'Create task after no-op claim');
    const noopReplay = await main.api('/leases/claim', {
      method: 'POST',
      headers: { 'idempotency-key': 'claim-noop-key' },
      body: noopBody
    });
    expect(noopReplay.status === 200 && noopReplay.headers.get('x-idempotent-replay') === 'true' && noopReplay.data.task === null, 'Keyed no-op response is recorded and replayed');
    const noopTaskAfter = await main.api(`/tasks/${noopTask.data.task.ticket}`);
    expect(noopTaskAfter.data.task.state === 'ready' && noopTaskAfter.data.task.lease_owner === null, 'Replayed no-op claim does not claim a later task');

    const heartbeatTask = await main.api('/tasks', { method: 'POST', body: { project: 'P7', title: 'Heartbeat task', step: 'heartbeat' } });
    const heartbeatTicket = heartbeatTask.data.task.ticket;
    const claimHeartbeat = await main.api('/leases/claim', {
      method: 'POST',
      body: { ticket: heartbeatTicket, workspace: mainDir, ttl_seconds: 120 }
    });
    expect(claimHeartbeat.status === 200 && claimHeartbeat.data.task.version === 2, 'Claim heartbeat task');
    const heartbeatKey = 'heartbeat-repeat-key';
    const heartbeatBody = { expected_version: 2, ttl_seconds: 600 };
    const heartbeatCountBefore = withDb(main.dbFile, (database) => count(database, 'idempotency_keys'));
    const heartbeatOne = await main.api(`/tasks/${heartbeatTicket}/lease/heartbeat`, {
      method: 'POST',
      headers: { 'idempotency-key': heartbeatKey },
      body: heartbeatBody
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const heartbeatTwo = await main.api(`/tasks/${heartbeatTicket}/lease/heartbeat`, {
      method: 'POST',
      headers: { 'idempotency-key': heartbeatKey },
      body: heartbeatBody
    });
    expect(heartbeatOne.status === 200 && heartbeatTwo.status === 200, 'Repeated keyed heartbeats succeed');
    expect(!heartbeatOne.headers.get('x-idempotent-replay') && !heartbeatTwo.headers.get('x-idempotent-replay'), 'Keyed heartbeats are not replayed');
    expect(heartbeatTwo.data.lease.expires_at > heartbeatOne.data.lease.expires_at && heartbeatTwo.data.task.version === 2, 'Repeated keyed heartbeat performs a real renewal');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const heartbeatNoKey = await main.api(`/tasks/${heartbeatTicket}/lease/heartbeat`, { method: 'POST', body: heartbeatBody });
    expect(heartbeatNoKey.status === 200 && heartbeatNoKey.data.lease.expires_at > heartbeatTwo.data.lease.expires_at, 'Heartbeat without key keeps existing renewal behavior');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const businessRecordBefore = withDb(main.dbFile, (database) => database.prepare(
      'SELECT request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?'
    ).get('owner', 'owner:fingerprint-canonical'));
    const heartbeatBusinessKey = await main.api(`/tasks/${heartbeatTicket}/lease/heartbeat`, {
      method: 'POST',
      headers: { 'idempotency-key': 'fingerprint-canonical' },
      body: heartbeatBody
    });
    expect(heartbeatBusinessKey.status === 200 && !heartbeatBusinessKey.headers.get('x-idempotent-replay') && heartbeatBusinessKey.data.lease.expires_at > heartbeatNoKey.data.lease.expires_at, 'Heartbeat does not replay an existing business key from another endpoint');
    const heartbeatCountAfter = withDb(main.dbFile, (database) => count(database, 'idempotency_keys'));
    const businessRecordAfter = withDb(main.dbFile, (database) => database.prepare(
      'SELECT request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?'
    ).get('owner', 'owner:fingerprint-canonical'));
    expect(heartbeatCountAfter === heartbeatCountBefore, 'Heartbeat writes no idempotency records');
    expect(JSON.stringify(businessRecordAfter) === JSON.stringify(businessRecordBefore), 'Heartbeat does not modify existing business idempotency records');

    const concurrentTask = await main.api('/tasks', { method: 'POST', body: { project: 'P7', title: 'Concurrent idempotency', step: 'concurrent' } });
    const concurrentTicket = concurrentTask.data.task.ticket;
    const concurrentBody = { transition: 'start', expected_version: 1, note: 'same request' };
    const concurrentRequests = [0, 1].map(() => main.api(`/tasks/${concurrentTicket}/transitions`, {
      method: 'POST',
      headers: { 'idempotency-key': 'concurrent-same-key' },
      body: concurrentBody
    }));
    const [concurrentA, concurrentB] = await Promise.all(concurrentRequests);
    expect(concurrentA.status === 200 && concurrentB.status === 200, 'Concurrent same-key requests both return success');
    expect(concurrentA.data.receipt === concurrentB.data.receipt && concurrentA.data.event.id === concurrentB.data.event.id, 'Concurrent same-key requests replay the same committed result');
    const concurrentAfter = await main.api(`/tasks/${concurrentTicket}`);
    expect(concurrentAfter.data.task.version === 2 && concurrentAfter.data.task.events.filter((event) => event.action === 'start').length === 1, 'Concurrent same-key requests create one transition and one event');

    const invalidJson = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'invalid-json-key' },
      rawBody: '{invalid'
    });
    expect(invalidJson.status === 400 && invalidJson.data.error?.code === 'INVALID_JSON', 'Cached body reader preserves invalid JSON handling');
    const oversizedBody = JSON.stringify({ project: 'P7', title: 'x'.repeat(2_000_100), step: 'too large' });
    const tooLarge = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'too-large-key' },
      rawBody: oversizedBody
    });
    expect(tooLarge.status === 413 && tooLarge.data.error?.code === 'PAYLOAD_TOO_LARGE', 'Cached body reader preserves payload size limit');

    const privateProject = await main.api('/projects', {
      method: 'POST',
      body: { prefix: 'PV', title: 'Private project', visibility: 'private' }
    });
    const privateTask = await main.api('/tasks', {
      method: 'POST',
      body: { project: 'PV', title: 'Private response data', step: 'private' }
    });
    expect(privateProject.status === 201 && privateTask.status === 201, 'Create private resource for legacy replay boundary test');
    const privateTaskRecord = await main.api(`/tasks/${privateTask.data.task.ticket}`);
    withDb(main.dbFile, (database) => {
      database.prepare(
        'INSERT INTO idempotency_keys(key, actor, status, body_json, created_at, request_hash, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'viewer:legacy-private-cross',
        'viewer',
        200,
        JSON.stringify({ task: privateTaskRecord.data.task, receipt: 'rcpt_private_legacy', request_id: 'req_private_legacy' }),
        '2026-12-14T00:00:00.000Z',
        null,
        null
      );
    });
    const legacyCrossResource = await main.api('/projects', {
      method: 'POST',
      actor: 'viewer',
      headers: { 'idempotency-key': 'legacy-private-cross' },
      body: { prefix: 'BADV', title: 'Must not see private response' }
    });
    expect(legacyCrossResource.status === 404 && legacyCrossResource.data.error?.code === 'NOT_FOUND' && !legacyCrossResource.headers.get('x-idempotent-replay'), 'Legacy replay checks permissions on the saved response resource');
    expect(!JSON.stringify(legacyCrossResource.data).includes('Private response data') && !JSON.stringify(legacyCrossResource.data).includes('rcpt_private_legacy'), 'Legacy replay does not leak unauthorized saved response data');
    const projectsAfterLegacyDenial = await main.api('/projects?include_archived=1');
    expect(!projectsAfterLegacyDenial.data.items.some((item) => item.prefix === 'BADV'), 'Denied legacy replay does not execute the current request');

    const askTask = await main.api('/tasks', { method: 'POST', body: { project: 'P7', title: 'Hydrate failure task', step: 'hydrate' } });
    const ask = await main.api(`/tasks/${askTask.data.task.ticket}/peer-asks`, {
      method: 'POST',
      body: { request_type: 'question', recipient_id: 'reviewer', question: 'hydrate failure?', expected_version: 1 }
    });
    expect(ask.status === 201, 'Create Peer Ask for hydration failure test');
    await main.stop();
    withDb(main.dbFile, (database) => {
      database.exec("CREATE TRIGGER fail_hydrate_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'hydrate failure trigger'); END;");
    });
    await main.start();
    withDb(main.dbFile, (database) => {
      database.prepare('UPDATE peer_asks SET options_json = ? WHERE id = ?').run('not-json', ask.data.ask.id);
    });
    const countsBeforeRecoveryFailure = withDb(main.dbFile, (database) => ({
      tasks: count(database, 'tasks'),
      events: count(database, 'task_events'),
      idempotency: count(database, 'idempotency_keys')
    }));
    const hydratedFailure = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'hydrate-failure-key' },
      body: { project: 'P7', title: 'Should trigger hydrate failure', step: 'failure' }
    });
    expect(hydratedFailure.status === 503 && hydratedFailure.data.error?.code === 'STATE_RECOVERY_FAILED', 'hydrateState failure returns service unavailable');
    const blockedWrite = await main.api('/tasks', {
      method: 'POST',
      headers: { 'idempotency-key': 'after-hydrate-failure-key' },
      body: { project: 'P7', title: 'Blocked after hydrate failure', step: 'blocked' }
    });
    expect(blockedWrite.status === 503 && blockedWrite.data.error?.code === 'STATE_RECOVERY_FAILED', 'Writes stay blocked after state recovery fails');
    const blockedRead = await main.api('/tasks');
    expect(blockedRead.status === 503 && blockedRead.data.error?.code === 'STATE_RECOVERY_FAILED', 'State-dependent reads are blocked after hydrate failure');
    const blockedContext = await main.api('/context');
    expect(blockedContext.status === 503 && blockedContext.data.error?.code === 'STATE_RECOVERY_FAILED', 'Permission-filtered context is blocked after hydrate failure');
    const failedReady = await fetch(`${main.base}/readyz`);
    const failedReadyBody = await failedReady.json();
    expect(failedReady.status === 503 && failedReadyBody.error?.code === 'STATE_RECOVERY_FAILED', 'Readiness probe fails after hydrate failure');
    const liveHealth = await fetch(`${main.base}/healthz`);
    expect(liveHealth.status === 200, 'Liveness probe remains available after hydrate failure');
    const countsAfterRecoveryFailure = withDb(main.dbFile, (database) => ({
      tasks: count(database, 'tasks'),
      events: count(database, 'task_events'),
      idempotency: count(database, 'idempotency_keys')
    }));
    expect(JSON.stringify(countsAfterRecoveryFailure) === JSON.stringify(countsBeforeRecoveryFailure), 'Blocked writes do not leave partial rows');
  } finally {
    await main.stop();
    await rm(mainDir, { recursive: true, force: true });
  }

  const legacyDir = await mkdtemp(path.join(tmpdir(), 'minimap-migration6-'));
  const legacyHarness = createHarness(23600 + Math.floor(Math.random() * 300), legacyDir);
  try {
    withDb(legacyHarness.dbFile, (database) => {
      database.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          prefix TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          visibility TEXT NOT NULL DEFAULT 'shared',
          owner TEXT NOT NULL,
          created_at TEXT NOT NULL,
          archived_at TEXT
        );
        CREATE TABLE idempotency_keys (
          key TEXT NOT NULL,
          actor TEXT NOT NULL,
          status INTEGER NOT NULL,
          body_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(key, actor)
        );
        CREATE TABLE task_steps (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          position INTEGER NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done', 'skipped')),
          started_at TEXT,
          completed_at TEXT,
          completed_by TEXT,
          result TEXT,
          UNIQUE(task_id, position)
        );
        CREATE TABLE task_goals (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          metric TEXT NOT NULL,
          target_value TEXT NOT NULL,
          target_at TEXT,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'met', 'missed', 'cancelled')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE task_dependencies (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          blocked_by_task_id TEXT NOT NULL REFERENCES tasks(id),
          condition TEXT NOT NULL DEFAULT 'done',
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          UNIQUE(task_id, blocked_by_task_id)
        );
      `);
      const insertMigration = database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)');
      for (let version = 1; version <= 5; version += 1) insertMigration.run(version, '2026-12-14T00:00:00.000Z');
      database.prepare(
        'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('prj_legacy', 'LG', 'Legacy', 'shared', 'owner', '2026-12-14T00:00:00.000Z', null);
      database.prepare(
        'INSERT INTO idempotency_keys(key, actor, status, body_json, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(
        'owner:legacy-key',
        'owner',
        201,
        JSON.stringify({
          project: { id: 'prj_legacy', prefix: 'LG', title: 'Legacy', visibility: 'shared', owner: 'owner', created_at: '2026-12-14T00:00:00.000Z', archived_at: null },
          receipt: 'rcpt_legacy',
          request_id: 'req_legacy'
        }),
        '2026-12-14T00:00:00.000Z'
      );
    });

    await legacyHarness.start();
    const migrated = withDb(legacyHarness.dbFile, (database) => ({
      versions: database.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version),
      columns: database.prepare('PRAGMA table_info(idempotency_keys)').all().map((row) => row.name),
      row: database.prepare('SELECT request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:legacy-key')
    }));
    expect(JSON.stringify(migrated.versions) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'v5 database upgrades through migration 12 while preserving 1-11 history');
    expect(migrated.columns.includes('request_hash') && migrated.columns.includes('request_id'), 'Migration 6 adds both idempotency columns');
    expect(migrated.row.request_hash === null && migrated.row.request_id === null, 'Migration 6 preserves legacy rows without fabricating fingerprints');

    const legacyReplay = await legacyHarness.api('/projects', {
      method: 'POST',
      headers: { 'idempotency-key': 'legacy-key' },
      body: { prefix: 'NEW', title: 'Unverifiable legacy replay' }
    });
    expect(legacyReplay.status === 201 && legacyReplay.headers.get('x-idempotent-replay') === 'true' && legacyReplay.data.receipt === 'rcpt_legacy', 'Legacy idempotency rows remain replayable without a request hash');
    const legacyAfterReplay = withDb(legacyHarness.dbFile, (database) => ({
      projects: count(database, 'projects'),
      newProjects: database.prepare("SELECT COUNT(*) AS count FROM projects WHERE prefix = 'NEW'").get().count,
      rows: count(database, 'idempotency_keys'),
      legacy: database.prepare('SELECT request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:legacy-key')
    }));
    expect(legacyAfterReplay.projects === 1 && legacyAfterReplay.newProjects === 0 && legacyAfterReplay.rows === 1, 'Legacy replay does not execute the new request');
    expect(legacyAfterReplay.legacy.request_hash === null && legacyAfterReplay.legacy.request_id === null, 'Legacy replay does not backfill an unverified fingerprint');

    await legacyHarness.stop();
    withDb(legacyHarness.dbFile, (database) => {
      runMigrations(database);
      runMigrations(database);
      const versions = database.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
      const legacy = database.prepare('SELECT request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:legacy-key');
      expect(JSON.stringify(versions) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'Repeated migration execution is idempotent through migration 12');
      expect(legacy.request_hash === null && legacy.request_id === null, 'Repeated migration preserves legacy row data');
      expect(database.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Migrated v5 database passes integrity_check');
      expect(database.prepare('PRAGMA foreign_key_check').all().length === 0, 'Migrated v5 database passes foreign_key_check');
    });
  } finally {
    await legacyHarness.stop();
    await rm(legacyDir, { recursive: true, force: true });
  }

  console.log('persistence step 6 stage 2 passed');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
