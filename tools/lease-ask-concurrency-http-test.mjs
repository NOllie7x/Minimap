import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const port = 24700 + Math.floor(Math.random() * 300);
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-http-concurrency-'));
const dbFile = path.join(dataDir, 'minimap.db');
const base = `http://127.0.0.1:${port}`;
let server = spawn(process.execPath, ['server/index.js'], {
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

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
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

try {
  await waitForServer();

  const project = await api('/projects', {
    method: 'POST',
    body: { prefix: 'HC', title: 'HTTP concurrency', visibility: 'shared' }
  });
  expect(project.status === 201, 'Create HTTP concurrency project');
  for (const [actor, role] of [['worker-a', 'writer'], ['worker-b', 'writer'], ['reviewer-a', 'manager'], ['reviewer-b', 'manager']]) {
    const member = await api('/projects/HC/members', {
      method: 'POST',
      body: { subject_id: actor, role }
    });
    expect(member.status === 201, `Add ${actor} membership`);
  }

  const claimTarget = await api('/tasks', {
    method: 'POST',
    body: { project: 'HC', title: 'Concurrent claim', step: 'claim' }
  });
  expect(claimTarget.status === 201, 'Create task for concurrent HTTP claim');
  const claimBody = { ticket: claimTarget.data.task.ticket, workspace: dataDir, ttl_seconds: 120 };
  const [claimA, claimB] = await Promise.all([
    api('/leases/claim', { method: 'POST', actor: 'worker-a', body: claimBody }),
    api('/leases/claim', { method: 'POST', actor: 'worker-b', body: claimBody })
  ]);
  const claimResults = [
    { actor: 'worker-a', response: claimA },
    { actor: 'worker-b', response: claimB }
  ];
  const winners = claimResults.filter((item) => item.response.status === 200 && item.response.data.task);
  expect(winners.length === 1 && claimResults.every((item) => item.response.status === 200), 'Concurrent HTTP claims produce exactly one Lease owner');
  const winner = winners[0].actor;
  const claimVersion = winners[0].response.data.task.version;
  expect(winners[0].response.data.lease.lease_generation === 1, 'Claim response exposes lease generation 1 in the lease object');
  expect(!Object.prototype.hasOwnProperty.call(winners[0].response.data.task, 'lease_generation'), 'General Task response hides lease_generation');
  const claimEvent = winners[0].response.data.task.events.find((event) => event.action === 'lease_acquired');
  expect(claimEvent.context.lease.lease_generation === 1, 'Lease event context records the acquired generation');
  const mineAfterClaim = await api('/leases/mine', { actor: winner });
  expect(mineAfterClaim.status === 200 && mineAfterClaim.data.items[0].lease.lease_generation === 1, '/leases/mine exposes the active lease generation');

  const updated = await api(`/tasks/${claimTarget.data.task.ticket}/activity`, {
    method: 'POST',
    actor: winner,
    body: { action: 'update', expected_version: claimVersion, next_step: 'executor changed version', note: 'version change' }
  });
  expect(updated.status === 201 && updated.data.task.version === claimVersion + 1, 'Executor-style activity changes Task version while Lease remains held');
  const expiryBeforeHeartbeat = updated.data.task.lease_expires_at;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const runnerHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: winner,
    body: { ttl_seconds: 300 }
  });
  expect(runnerHeartbeat.status === 200 && runnerHeartbeat.data.task.version === claimVersion + 1 && runnerHeartbeat.data.lease.expires_at > expiryBeforeHeartbeat, 'Worker-style Heartbeat without expected_version still renews after Task version changes');

  const release = await api(`/tasks/${claimTarget.data.task.ticket}/lease/release`, {
    method: 'POST',
    actor: winner,
    body: { expected_version: runnerHeartbeat.data.task.version, note: 'release before reclaim' }
  });
  expect(release.status === 200 && release.data.task.state === 'ready', 'Lease release succeeds');
  const oldVersion = updated.data.task.version;
  const reclaim = await api('/leases/claim', {
    method: 'POST',
    actor: winner,
    body: { ticket: claimTarget.data.task.ticket, workspace: dataDir, ttl_seconds: 120 }
  });
  expect(reclaim.status === 200 && reclaim.data.lease.owner === winner && reclaim.data.task.version === release.data.task.version + 1, 'Same owner reclaims released Task');
  expect(reclaim.data.lease.lease_generation === 2, 'Same-owner reclaim increments lease_generation to 2');
  const oldGenerationHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: winner,
    body: { expected_lease_generation: 1, ttl_seconds: 600 }
  });
  expect(oldGenerationHeartbeat.status === 409 && oldGenerationHeartbeat.data.error?.code === 'LEASE_NOT_HELD', 'Old generation Heartbeat is rejected with LEASE_NOT_HELD');
  const oldGenerationRelease = await api(`/tasks/${claimTarget.data.task.ticket}/lease/release`, {
    method: 'POST',
    actor: winner,
    body: { expected_version: reclaim.data.task.version, expected_lease_generation: 1, note: 'stale generation release' }
  });
  expect(oldGenerationRelease.status === 409 && oldGenerationRelease.data.error?.code === 'LEASE_NOT_HELD', 'Old generation Release is rejected with LEASE_NOT_HELD');
  const currentGenerationHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: winner,
    body: { expected_lease_generation: 2, ttl_seconds: 600 }
  });
  expect(currentGenerationHeartbeat.status === 200 && currentGenerationHeartbeat.data.lease.lease_generation === 2, 'Current generation Heartbeat renews successfully without changing generation');
  const reclaimedExpiry = currentGenerationHeartbeat.data.lease.expires_at;
  for (const invalidGeneration of [-1, 1.5, 9007199254740992, '2', null]) {
    const invalidHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}/lease/heartbeat`, {
      method: 'POST',
      actor: winner,
      body: { expected_lease_generation: invalidGeneration, ttl_seconds: 60 }
    });
    expect(invalidHeartbeat.status === 400 && invalidHeartbeat.data.error?.code === 'INVALID_LEASE', `Invalid lease generation ${String(invalidGeneration)} is rejected`);
  }
  const oldHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: winner,
    body: { expected_version: oldVersion, ttl_seconds: 600 }
  });
  expect(oldHeartbeat.status === 409 && oldHeartbeat.data.error?.code === 'TASK_VERSION_CONFLICT', 'Old Heartbeat with prior expected_version is rejected after same-owner reclaim');
  const oldRelease = await api(`/tasks/${claimTarget.data.task.ticket}/lease/release`, {
    method: 'POST',
    actor: winner,
    body: { expected_version: release.data.task.version, note: 'stale release' }
  });
  expect(oldRelease.status === 409 && oldRelease.data.error?.code === 'TASK_VERSION_CONFLICT', 'Old release with prior expected_version is rejected after reclaim');
  const afterStaleLeaseOps = await api(`/tasks/${claimTarget.data.task.ticket}`);
  expect(afterStaleLeaseOps.data.task.state === 'in_progress' && afterStaleLeaseOps.data.task.lease_owner === winner && afterStaleLeaseOps.data.task.lease_expires_at === reclaimedExpiry, 'Stale Lease operations leave reclaimed Lease unchanged');

  const shortRelease = await api(`/tasks/${claimTarget.data.task.ticket}/lease/release`, {
    method: 'POST',
    actor: winner,
    body: { expected_version: reclaim.data.task.version, note: 'prepare expiry' }
  });
  const shortClaim = await api('/leases/claim', {
    method: 'POST',
    actor: winner,
    body: { ticket: claimTarget.data.task.ticket, workspace: dataDir, ttl_seconds: 1 }
  });
  expect(shortRelease.status === 200 && shortClaim.status === 200, 'Prepare short-lived Lease for expiry rejection');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const expiredHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: winner,
    body: { expected_version: shortClaim.data.task.version, ttl_seconds: 600 }
  });
  expect(expiredHeartbeat.status === 409 && expiredHeartbeat.data.error?.code === 'LEASE_EXPIRED', 'Heartbeat cannot revive an expired Lease');
  const afterExpiredHeartbeat = await api(`/tasks/${claimTarget.data.task.ticket}`);
  expect(afterExpiredHeartbeat.data.task.lease_expires_at === shortClaim.data.lease.expires_at, 'Rejected expired Heartbeat does not change expiry');

  const askTask = await api('/tasks', {
    method: 'POST',
    body: { project: 'HC', title: 'Concurrent Peer Ask', step: 'ask' }
  });
  const ask = await api(`/tasks/${askTask.data.task.ticket}/peer-asks`, {
    method: 'POST',
    body: { request_type: 'question', recipient_id: 'reviewer-a', question: 'Pick one', expected_version: askTask.data.task.version }
  });
  expect(ask.status === 201, 'Create Peer Ask for HTTP answer race');
  const [answerA, answerB] = await Promise.all([
    api(`/peer-asks/${ask.data.ask.id}/answer`, { method: 'POST', actor: 'reviewer-a', body: { answer: 'alpha' } }),
    api(`/peer-asks/${ask.data.ask.id}/answer`, { method: 'POST', actor: 'reviewer-b', body: { answer: 'beta' } })
  ]);
  const answerResponses = [answerA, answerB];
  const answerWinners = answerResponses.filter((response) => response.status === 200);
  const answerConflicts = answerResponses.filter((response) => response.status === 409 && response.data.error?.code === 'ASK_ALREADY_ANSWERED');
  expect(answerWinners.length === 1 && answerConflicts.length === 1, 'Concurrent HTTP Peer Ask answers produce one success and one contract conflict');
  const taskAfterAnswers = await api(`/tasks/${askTask.data.task.ticket}`);
  const answerEvents = taskAfterAnswers.data.task.events.filter((event) => event.action === 'answer');
  expect(taskAfterAnswers.data.task.version === ask.data.task.version + 1 && answerEvents.length === 1, 'Rejected Peer Ask answer leaves one Task version increment and one event');

  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    expect(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'HTTP concurrency database passes integrity_check');
    expect(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'HTTP concurrency database passes foreign_key_check');
  } finally {
    db.close();
  }

  console.log('lease and peer ask HTTP concurrency passed');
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
