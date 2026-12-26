import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '../mcp/client.mjs';
import { runWorker } from '../worker/runner.mjs';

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

const port = 25700 + Math.floor(Math.random() * 300);
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-worker-generation-'));
const dbFile = path.join(dataDir, 'minimap.db');
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server/index.js'], {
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
server.stdout.on('data', (chunk) => { output += chunk.toString(); });
server.stderr.on('data', (chunk) => { output += chunk.toString(); });

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
    } catch {
      // Retry while the server starts.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${output}`);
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
  return { status: response.status, headers: response.headers, data: text ? JSON.parse(text) : null };
}

function createEventBus() {
  const events = [];
  const waiters = [];
  function emit(action, data) {
    const event = { action, ...data };
    events.push(event);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (waiters[index].predicate(event)) {
        const waiter = waiters[index];
        waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    }
  }
  function wait(predicate, timeoutMs = 8000) {
    const found = events.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timed out waiting for worker event; saw ${events.map((item) => item.action).join(', ')}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }
  return { emit, wait, events };
}

function recordingClient(actor, options = {}) {
  const baseClient = createClient({ baseUrl: base, actor });
  const recorded = { post: [], claimKeys: [] };
  async function stripLeaseGenerationFromResponse(response) {
    const data = structuredClone(response.data);
    if (data?.lease && typeof data.lease === 'object') delete data.lease.lease_generation;
    return { ...response, data };
  }
  return {
    actor,
    baseUrl: base,
    recorded,
    async getJson(pathName, query) {
      const data = await baseClient.getJson(pathName, query);
      if (options.stripGeneration && pathName === '/api/v1/leases/mine') {
        const cloned = structuredClone(data);
        for (const item of cloned.items || []) {
          if (item.lease) delete item.lease.lease_generation;
        }
        return cloned;
      }
      return data;
    },
    async postJson(pathName, bodyValue, requestOptions = {}) {
      recorded.post.push({ pathName, body: structuredClone(bodyValue) });
      const data = await baseClient.postJson(pathName, bodyValue, requestOptions);
      if (options.stripGeneration && pathName.endsWith('/lease/heartbeat') && data?.lease) {
        const cloned = structuredClone(data);
        delete cloned.lease.lease_generation;
        return cloned;
      }
      return data;
    },
    async postJsonWithMeta(pathName, bodyValue, requestOptions = {}) {
      const request = { ...requestOptions };
      if (options.claimIdempotencyKey && pathName === '/api/v1/leases/claim') {
        request.idempotencyKey = options.claimIdempotencyKey;
        recorded.claimKeys.push(request.idempotencyKey);
      }
      recorded.post.push({ pathName, body: structuredClone(bodyValue) });
      const response = await baseClient.postJsonWithMeta(pathName, bodyValue, request);
      return options.stripGeneration ? stripLeaseGenerationFromResponse(response) : response;
    }
  };
}

function workerOptions(ticket, overrides = {}) {
  return {
    project: 'WRG',
    ticket,
    workspace: process.cwd(),
    branch: 'generation-test',
    executor: process.execPath,
    executorArgs: ['tools/worker-executor-fixture.mjs', '--delay=5000'],
    ttlSeconds: 10,
    heartbeatSeconds: 0.2,
    taskTimeoutSeconds: 30,
    pollSeconds: 0.1,
    maxTasks: 1,
    once: true,
    logDir: path.join(dataDir, 'logs'),
    ...overrides
  };
}

try {
  await waitForServer();
  await api('/projects', { method: 'POST', body: { prefix: 'WRG', title: 'Worker generations' } });
  for (const actor of ['worker-runner', 'worker-cli']) {
    await api('/projects/WRG/members', { method: 'POST', body: { subject_id: actor, role: 'writer' } });
  }

  let sequence = 0;
  async function newTask(title) {
    sequence += 1;
    const response = await api('/tasks', { method: 'POST', body: { project: 'WRG', title, step: `worker ${sequence}` } });
    expect(response.status === 201, `Create worker task ${sequence}`);
    return response.data.task;
  }

  const finishedTask = await newTask('Executor reports done before its process exits');
  const finishedBus = createEventBus();
  const finishedClient = recordingClient('worker-runner');
  const finishedRun = await runWorker(finishedClient, workerOptions(finishedTask.ticket, {
    executorArgs: ['tools/worker-executor-fixture.mjs', '--hold-after-done']
  }), finishedBus.emit);
  expect(finishedClient.recorded.post.some(item => item.pathName.endsWith('/lease/heartbeat'))
    && finishedRun.result?.ok && finishedRun.result.task.state === 'done'
    && !finishedBus.events.some(event => ['lease_lost','heartbeat_error'].includes(event.action)),
    'A heartbeat after this generation completed does not turn success into lease loss');

  const freshTask = await newTask('Runner fresh claim');
  const freshBus = createEventBus();
  const freshClient = recordingClient('worker-runner');
  const freshRun = runWorker(freshClient, workerOptions(freshTask.ticket), freshBus.emit);
  const freshClaimed = await freshBus.wait((event) => event.action === 'claimed');
  expect(freshClaimed.lease_generation === 1, 'Runner stores generation from fresh Claim');
  const freshHeartbeat = await freshBus.wait((event) => event.action === 'heartbeat');
  expect(freshHeartbeat.lease_generation === 1, 'Runner Heartbeat reports immutable generation');
  const recordedFreshHeartbeat = freshClient.recorded.post.find((item) => item.pathName.endsWith('/lease/heartbeat'));
  expect(recordedFreshHeartbeat.body.expected_lease_generation === 1, 'Runner sends expected_lease_generation on Heartbeat after executor version changes');
  process.emit('SIGINT');
  const freshOutcome = await freshRun;
  expect(freshOutcome.result?.stopped === true, 'Runner stops after injected SIGINT');
  const recordedFreshRelease = freshClient.recorded.post.find((item) => item.pathName.endsWith('/lease/release'));
  expect(recordedFreshRelease.body.expected_lease_generation === 1, 'Runner sends original generation on Release');
  const freshAfter = await api(`/tasks/${freshTask.ticket}`);
  expect(freshAfter.data.task.state === 'ready' && withDb(dbFile, (database) => database.prepare('SELECT lease_generation FROM tasks WHERE id = ?').get(freshTask.id).lease_generation) === 1, 'Runner release completes with generation preserved');

  const adoptedTask = await newTask('Runner adopted lease');
  const directClient = createClient({ baseUrl: base, actor: 'worker-runner' });
  const preClaim = await directClient.postJson('/api/v1/leases/claim', {
    ticket: adoptedTask.ticket,
    workspace: process.cwd(),
    branch: 'generation-test',
    ttl_seconds: 10
  });
  expect(preClaim.lease.lease_generation === 1, 'Prepared active Lease for adoption');
  const adoptBus = createEventBus();
  const adoptClient = recordingClient('worker-runner');
  const adoptRun = runWorker(adoptClient, workerOptions(adoptedTask.ticket), adoptBus.emit);
  const adoptedClaim = await adoptBus.wait((event) => event.action === 'claimed');
  expect(adoptedClaim.adopted === true && adoptedClaim.lease_generation === 1, 'Runner adopts existing Lease with its generation');
  await adoptBus.wait((event) => event.action === 'heartbeat');
  process.emit('SIGINT');
  await adoptRun;
  const adoptHeartbeat = adoptClient.recorded.post.find((item) => item.pathName.endsWith('/lease/heartbeat'));
  const adoptRelease = adoptClient.recorded.post.find((item) => item.pathName.endsWith('/lease/release'));
  expect(adoptHeartbeat.body.expected_lease_generation === 1 && adoptRelease.body.expected_lease_generation === 1, 'Adopted Lease sends generation on Heartbeat and Release');

  const legacyShapeTask = await newTask('Runner old server shape');
  const legacyShapeBus = createEventBus();
  const legacyShapeClient = recordingClient('worker-runner', { stripGeneration: true });
  const legacyShapeRun = runWorker(legacyShapeClient, workerOptions(legacyShapeTask.ticket), legacyShapeBus.emit);
  const legacyShapeClaim = await legacyShapeBus.wait((event) => event.action === 'claimed');
  expect(legacyShapeClaim.lease_generation === null, 'Runner visibly falls back when server omits generation');
  expect(legacyShapeBus.events.some((event) => event.action === 'lease_generation_unavailable'), 'Runner emits an explicit legacy-mode event instead of silently degrading');
  await legacyShapeBus.wait((event) => event.action === 'heartbeat');
  process.emit('SIGINT');
  await legacyShapeRun;
  const legacyShapeHeartbeat = legacyShapeClient.recorded.post.find((item) => item.pathName.endsWith('/lease/heartbeat'));
  const legacyShapeRelease = legacyShapeClient.recorded.post.find((item) => item.pathName.endsWith('/lease/release'));
  expect(!Object.prototype.hasOwnProperty.call(legacyShapeHeartbeat.body, 'expected_lease_generation') && !Object.prototype.hasOwnProperty.call(legacyShapeRelease.body, 'expected_lease_generation'), 'New Runner omits generation only for old server response shape');

  const lostTask = await newTask('Runner lease loss');
  const lostBus = createEventBus();
  const lostClient = recordingClient('worker-runner');
  const lostRun = runWorker(lostClient, workerOptions(lostTask.ticket, {
    executorArgs: ['-e', 'setTimeout(() => {}, 10000)']
  }), lostBus.emit);
  await lostBus.wait((event) => event.action === 'claimed');
  const lostBefore = await api(`/tasks/${lostTask.ticket}`);
  const forcedRelease = await api(`/tasks/${lostTask.ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-runner',
    body: { expected_version: lostBefore.data.task.version, expected_lease_generation: 1, note: 'force lease loss' }
  });
  const forcedReclaim = await api('/leases/claim', {
    method: 'POST',
    actor: 'worker-runner',
    body: { ticket: lostTask.ticket, workspace: process.cwd(), branch: 'generation-test', ttl_seconds: 10 }
  });
  expect(forcedRelease.status === 200 && forcedReclaim.status === 200 && forcedReclaim.data.lease.lease_generation === 2, 'External same-owner reclaim creates generation 2');
  const started = Date.now();
  const lostOutcome = await lostRun;
  expect(lostOutcome.result?.leaseLost === true && Date.now() - started < 5000, 'Runner terminates Executor immediately after LEASE_NOT_HELD');
  const eventsAfterReclaim = (await api(`/tasks/${lostTask.ticket}`)).data.task.events;
  const leaseExpiryAfterReclaim = forcedReclaim.data.lease.expires_at;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const afterLeaseLoss = await api(`/tasks/${lostTask.ticket}`);
  expect(afterLeaseLoss.data.task.state === 'in_progress' && afterLeaseLoss.data.task.lease_owner === 'worker-runner' && afterLeaseLoss.data.task.lease_expires_at === leaseExpiryAfterReclaim, 'Lease-lost Runner does not release or renew new generation');
  expect(afterLeaseLoss.data.task.events.length === eventsAfterReclaim.length && !afterLeaseLoss.data.task.events.some((event) => ['checkpoint', 'wait'].includes(event.action)), 'Lease-lost Runner performs no checkpoint or failure writeback');
  const cleanupLostLease = await api(`/tasks/${lostTask.ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-runner',
    body: { expected_version: afterLeaseLoss.data.task.version, expected_lease_generation: 2, note: 'test cleanup' }
  });
  expect(cleanupLostLease.status === 200, 'Clean up generation 2 Lease before replay tests');

  const replayTask = await newTask('Runner stale replay');
  const replayPayload = {
    project: 'WRG',
    ticket: replayTask.ticket,
    workspace: process.cwd(),
    branch: 'generation-test',
    ttl_seconds: 10
  };
  const firstReplayClaim = await directClient.postJsonWithMeta('/api/v1/leases/claim', replayPayload, { idempotencyKey: 'worker-replay-key' });
  expect(firstReplayClaim.data.lease.lease_generation === 1, 'Prepare idempotent Claim response');
  await directClient.postJson(`/api/v1/tasks/${replayTask.ticket}/lease/release`, {
    expected_version: firstReplayClaim.data.task.version,
    expected_lease_generation: 1
  });
  const replayMarker = path.join(dataDir, 'replay-executor-ran');
  const replayBus = createEventBus();
  const replayClient = recordingClient('worker-runner', { claimIdempotencyKey: 'worker-replay-key' });
  let replayError = null;
  try {
    await runWorker(replayClient, workerOptions(replayTask.ticket, {
      executorArgs: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(replayMarker)}, 'ran')`]
    }), replayBus.emit);
  } catch (error) {
    replayError = error;
  }
  expect(replayError?.code === 'LEASE_NOT_HELD' && !existsSync(replayMarker), `Stale idempotent Claim replay does not start Executor: ${replayError?.code || 'no error'} / ${replayError?.message || 'no message'} / marker=${existsSync(replayMarker)}`);

  const legacyReplayTask = await newTask('Runner legacy replay');
  const legacyTaskData = (await directClient.getJson(`/api/v1/tasks/${legacyReplayTask.ticket}`)).task;
  const legacyClaimBody = {
    task: legacyTaskData,
    lease: {
      owner: 'worker-runner',
      expires_at: new Date(Date.now() + 60000).toISOString(),
      heartbeat_at: new Date().toISOString(),
      workspace: process.cwd(),
      branch: 'generation-test'
    },
    recovered: [],
    receipt: 'rcpt_legacy_claim',
    request_id: 'req_legacy_claim'
  };
  withDb(dbFile, (database) => {
    database.prepare(
      'INSERT INTO idempotency_keys(key, actor, status, body_json, created_at, request_hash, request_id) VALUES (?, ?, ?, ?, ?, NULL, NULL)'
    ).run('worker-runner:legacy-claim-replay', 'worker-runner', 200, JSON.stringify(legacyClaimBody), new Date().toISOString());
  });
  const legacyMarker = path.join(dataDir, 'legacy-replay-executor-ran');
  const legacyReplayClient = recordingClient('worker-runner', { claimIdempotencyKey: 'legacy-claim-replay' });
  let legacyReplayError = null;
  try {
    await runWorker(legacyReplayClient, workerOptions(legacyReplayTask.ticket, {
      executorArgs: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(legacyMarker)}, 'ran')`]
    }), createEventBus().emit);
  } catch (error) {
    legacyReplayError = error;
  }
  expect(legacyReplayError?.code === 'LEASE_NOT_HELD' && legacyReplayError.message.includes('lease_generation') && !existsSync(legacyMarker), 'Historical Claim replay missing generation does not bind current Lease or start Executor');

  const validReplayTask = await newTask('Runner valid replay');
  const validReplayPayload = {
    project: 'WRG',
    ticket: validReplayTask.ticket,
    workspace: process.cwd(),
    branch: 'generation-test',
    ttl_seconds: 10
  };
  const validReplayClaim = await directClient.postJsonWithMeta('/api/v1/leases/claim', validReplayPayload, { idempotencyKey: 'worker-valid-replay-key' });
  expect(validReplayClaim.headers.get('x-idempotent-replay') === null && validReplayClaim.data.lease.lease_generation === 1, 'Prepare active Lease for valid replay');
  const validReplayMarker = path.join(dataDir, 'valid-replay-executor-ran');
  const validReplayClient = recordingClient('worker-runner', { claimIdempotencyKey: 'worker-valid-replay-key' });
  const validReplayBus = createEventBus();
  await runWorker(validReplayClient, workerOptions(validReplayTask.ticket, {
    executorArgs: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(validReplayMarker)}, 'ran')`]
  }), validReplayBus.emit);
  expect(validReplayBus.events.some((event) => event.action === 'claimed' && event.lease_generation === 1) && existsSync(validReplayMarker), 'Valid current Lease replay verified through /leases/mine before starting Executor');

  const cliTask = await newTask('Worker CLI compatibility');
  const cliEnv = {
    ...process.env,
    MINIMAP_URL: base,
    MINIMAP_ACTOR: 'worker-cli',
    MINIMAP_TIMEOUT_MS: '5000'
  };
  const cliClaim = JSON.parse(execFileSync(process.execPath, [
    'worker/index.mjs', 'claim', '--ticket', cliTask.ticket, '--workspace', process.cwd(), '--ttl', '60'
  ], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' }));
  expect(cliClaim.lease.lease_generation === 1, 'Worker CLI Claim exposes generation');
  const cliStatus = JSON.parse(execFileSync(process.execPath, ['worker/index.mjs', 'status'], {
    cwd: process.cwd(), env: cliEnv, encoding: 'utf8'
  }));
  expect(cliStatus.items[0].lease.lease_generation === 1, 'Worker CLI status exposes generation');
  execFileSync(process.execPath, ['worker/index.mjs', 'heartbeat', cliTask.ticket, String(cliClaim.task.version), '--ttl', '60'], {
    cwd: process.cwd(), env: cliEnv, encoding: 'utf8'
  });
  execFileSync(process.execPath, ['worker/index.mjs', 'heartbeat', cliTask.ticket, String(cliClaim.task.version), '--lease-generation', '1', '--ttl', '60'], {
    cwd: process.cwd(), env: cliEnv, encoding: 'utf8'
  });
  execFileSync(process.execPath, ['worker/index.mjs', 'release', cliTask.ticket, String(cliClaim.task.version), '--lease-generation', '1'], {
    cwd: process.cwd(), env: cliEnv, encoding: 'utf8'
  });
  expect(true, 'Worker CLI old and new Heartbeat/Release invocations both succeed');

  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    expect(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Worker generation database passes integrity_check');
    expect(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'Worker generation database passes foreign_key_check');
  } finally {
    db.close();
  }

  console.log('worker lease generation passed');
} finally {
  if (server.exitCode === null) {
    server.kill();
    await new Promise((resolve) => server.once('exit', resolve));
  }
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
