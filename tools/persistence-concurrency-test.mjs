import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';

function expect(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

const BASE_TIME = '2026-12-15T00:00:00.000Z';
const at = (seconds) => new Date(Date.parse(BASE_TIME) + seconds * 1000).toISOString();
let eventCounter = 0;

function makeEvent(taskId, action = 'concurrency_test', timestamp = at(1)) {
  eventCounter += 1;
  return {
    id: `evt_concurrency_${eventCounter}`,
    task_id: taskId,
    action,
    actor: 'system',
    at: timestamp,
    from_state: null,
    to_state: null,
    note: '',
    context: {},
    request_id: 'req_concurrency'
  };
}

function makeProject(prefix, suffix) {
  const id = `prj_${suffix}`;
  return {
    project: {
      id,
      prefix,
      title: `Project ${suffix}`,
      visibility: 'shared',
      owner: 'owner',
      created_at: BASE_TIME,
      archived_at: null
    },
    member: {
      id: `mem_${suffix}`,
      project_id: id,
      subject_id: 'owner',
      role: 'manager',
      status: 'active',
      created_at: BASE_TIME
    }
  };
}

const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-concurrency-'));
const dbFile = path.join(dataDir, 'minimap.db');
const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const inspector = new DatabaseSync(dbFile);
inspector.exec('PRAGMA foreign_keys = ON');
inspector.exec(schema);
runMigrations(inspector);

const workers = new Set();

async function spawnWorker(busyTimeoutMs = 5000) {
  const child = spawn(process.execPath, ['tools/persistence-concurrency-worker.mjs', dbFile, String(busyTimeoutMs)], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  let output = '';
  let sequence = 0;
  let exited = false;
  const pending = new Map();
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  child.once('exit', () => {
    exited = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`worker exited before response: ${output}`));
    }
    pending.clear();
  });
  child.on('message', (message) => {
    const entry = pending.get(message.id);
    if (!entry) return;
    if (message.phase === 'started') {
      entry.onStarted?.();
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message);
    else entry.reject(Object.assign(new Error(message.error.message), message.error, { workerOutput: () => output }));
  });

  function call(command, payload = {}, options = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`worker ${command} timed out: ${output}`));
      }, 8000);
      pending.set(id, { resolve, reject, timer, onStarted: options.onStarted });
      child.send({ id, command, payload });
    });
  }

  async function close() {
    if (exited) return;
    try { await call('close'); } catch { /* process may already be exiting */ }
    if (!exited) {
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
    }
    if (!exited) child.kill();
    workers.delete(worker);
  }

  const worker = { call, close, child, output: () => output };
  workers.add(worker);
  await call('ping');
  return worker;
}

function seedProject(prefix = 'CON', suffix = 'con') {
  const data = makeProject(prefix, suffix);
  inspector.prepare(
    'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    data.project.id,
    data.project.prefix,
    data.project.title,
    data.project.visibility,
    data.project.owner,
    data.project.created_at,
    data.project.archived_at
  );
  return data.project;
}

const project = seedProject();

function addTask({
  id,
  number,
  title = 'Concurrency task',
  state = 'ready',
  version = 1,
  owner = null,
  expiresAt = null,
  heartbeatAt = null,
  generation = owner ? 1 : 0,
  workspace = null,
  branch = null
}) {
  inspector.prepare(`
    INSERT INTO tasks (
      id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
      priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
      lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
    ) VALUES (?, ?, ?, ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    id,
    project.id,
    project.prefix,
    number,
    title,
    state,
    version,
    BASE_TIME,
    BASE_TIME,
    owner,
    expiresAt,
    heartbeatAt,
    generation,
    workspace,
    branch
  );
}

function readTask(id) {
  return inspector.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}

function readAsk(id) {
  return inspector.prepare('SELECT * FROM peer_asks WHERE id = ?').get(id);
}

function eventExists(id) {
  return Boolean(inspector.prepare('SELECT 1 AS found FROM task_events WHERE id = ?').get(id));
}

async function runSuccess(worker, txId, message) {
  const response = await worker.call('run', { txId });
  expect(response.outcome?.committed === true, message);
}

async function runFailure(worker, txId, expectedStatus, expectedCode, message) {
  let caught = null;
  try {
    await worker.call('run', { txId });
  } catch (error) {
    caught = error;
  }
  expect(caught && caught.status === expectedStatus && (!expectedCode || caught.code === expectedCode), `${message}: ${caught?.message || 'no error'} / ${caught?.code || 'no code'}`);
  return caught;
}

try {
  const w1 = await spawnWorker();
  const w2 = await spawnWorker();
  const w3 = await spawnWorker();
  const w4 = await spawnWorker();

  addTask({ id: 't_opt', number: 1, title: 'Original title' });
  await w1.call('prepare', {
    txId: 'opt-a',
    kind: 'updateTask',
    taskId: 't_opt',
    expectedVersion: 1,
    patch: { title: 'Winner A' },
    event: makeEvent('t_opt', 'edit')
  });
  await w2.call('prepare', {
    txId: 'opt-b',
    kind: 'updateTask',
    taskId: 't_opt',
    expectedVersion: 1,
    patch: { title: 'Loser B' },
    event: makeEvent('t_opt', 'edit')
  });
  await runSuccess(w1, 'opt-a', 'First independent process commits Task optimistic update');
  await runFailure(w2, 'opt-b', 409, 'TASK_VERSION_CONFLICT', 'Second stale process cannot overwrite committed Task fields');
  expect(readTask('t_opt').title === 'Winner A' && readTask('t_opt').version === 2, 'Committed Task state remains authoritative');

  addTask({ id: 't_claim', number: 2, title: 'Claim competition' });
  const claimEventA = makeEvent('t_claim', 'lease_acquired', at(10));
  const claimEventB = makeEvent('t_claim', 'lease_acquired', at(11));
  await w1.call('prepare', {
    txId: 'claim-a',
    kind: 'claimLease',
    taskId: 't_claim',
    expectedVersion: 1,
    expectedGeneration: 0,
    owner: 'worker-a',
    workspace: '/workspace/a',
    branch: 'a',
    expiresAt: at(600),
    heartbeatAt: at(10),
    updatedAt: at(10),
    event: claimEventA
  });
  await w2.call('prepare', {
    txId: 'claim-b',
    kind: 'claimLease',
    taskId: 't_claim',
    expectedVersion: 1,
    expectedGeneration: 0,
    owner: 'worker-b',
    workspace: '/workspace/b',
    branch: 'b',
    expiresAt: at(600),
    heartbeatAt: at(11),
    updatedAt: at(11),
    event: claimEventB
  });
  await runSuccess(w1, 'claim-a', 'First independent process claims Lease');
  await runFailure(w2, 'claim-b', 409, 'TASK_VERSION_CONFLICT', 'Second independent process cannot claim same Task');
  const claimed = readTask('t_claim');
  expect(claimed.state === 'in_progress' && claimed.lease_owner === 'worker-a' && claimed.version === 2 && claimed.lease_generation === 1, 'Lease claim stores one winner with generation 1');
  expect(eventExists(claimEventA.id) && !eventExists(claimEventB.id), 'Claim loser writes no associated event');

  addTask({
    id: 't_hb_first',
    number: 3,
    title: 'Unchanged business fields',
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(10),
    heartbeatAt: at(0),
    workspace: '/old',
    branch: 'old'
  });
  const staleRecoveryEvent = makeEvent('t_hb_first', 'lease_expired', at(20));
  await w1.call('prepare', {
    txId: 'hb-before-expire',
    kind: 'renewLease',
    taskId: 't_hb_first',
    expectedGeneration: 1,
    heartbeatAt: at(10),
    expiresAt: at(600),
    nowIso: at(0)
  });
  await w2.call('prepare', {
    txId: 'expire-after-hb',
    kind: 'recoverLease',
    taskId: 't_hb_first',
    expectedVersion: 2,
    expectedOwner: 'worker-a',
    expectedGeneration: 1,
    expectedExpiresAt: at(10),
    recoveryNow: at(20),
    updatedAt: at(20),
    event: staleRecoveryEvent
  });
  await runSuccess(w1, 'hb-before-expire', 'Heartbeat commits field-level lease extension');
  await runFailure(w2, 'expire-after-hb', 409, 'LEASE_NOT_HELD', 'Old expiry recovery cannot overwrite renewed Lease');
  const renewed = readTask('t_hb_first');
  expect(renewed.state === 'in_progress' && renewed.lease_owner === 'worker-a' && renewed.lease_expires_at === at(600) && renewed.version === 2 && renewed.lease_generation === 1, 'Renewed Lease keeps new expiry, version and generation');
  expect(renewed.title === 'Unchanged business fields' && renewed.current_step === 'step', 'Field-level Heartbeat does not overwrite unrelated Task data');
  expect(!eventExists(staleRecoveryEvent.id), 'Rejected stale recovery writes no lease_expired event');

  addTask({
    id: 't_hb_activity',
    number: 20,
    title: 'Heartbeat and activity isolation',
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(100),
    heartbeatAt: at(0),
    workspace: '/activity',
    branch: 'activity'
  });
  await w1.call('prepare', {
    txId: 'hb-before-activity',
    kind: 'renewLease',
    taskId: 't_hb_activity',
    expectedGeneration: 1,
    heartbeatAt: at(10),
    expiresAt: at(600),
    nowIso: at(10)
  });
  await w2.call('prepare', {
    txId: 'activity-after-hb',
    kind: 'updateActivity',
    taskId: 't_hb_activity',
    expectedVersion: 2,
    currentStep: 'new step after heartbeat',
    updatedAt: at(15),
    event: makeEvent('t_hb_activity', 'update', at(15))
  });
  await runSuccess(w1, 'hb-before-activity', 'Heartbeat commits before stale activity snapshot updates Task');
  await runSuccess(w2, 'activity-after-hb', 'Versioned activity update commits with a stale pre-heartbeat snapshot');
  const heartbeatAndActivity = readTask('t_hb_activity');
  expect(heartbeatAndActivity.version === 3 && heartbeatAndActivity.current_step === 'new step after heartbeat', 'Activity update changes only its own Task fields');
  expect(heartbeatAndActivity.lease_expires_at === at(600) && heartbeatAndActivity.lease_heartbeat_at === at(10), 'Activity update does not overwrite committed Heartbeat fields');

  addTask({
    id: 't_hb_after_version',
    number: 21,
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(100),
    heartbeatAt: at(0)
  });
  await w1.call('prepare', {
    txId: 'version-change-before-hb',
    kind: 'updateActivity',
    taskId: 't_hb_after_version',
    expectedVersion: 2,
    currentStep: 'version changed',
    updatedAt: at(10)
  });
  await runSuccess(w1, 'version-change-before-hb', 'Ordinary Task version change commits while Lease is held');
  await w2.call('prepare', {
    txId: 'hb-after-version',
    kind: 'renewLease',
    taskId: 't_hb_after_version',
    expectedGeneration: 1,
    heartbeatAt: at(20),
    expiresAt: at(700),
    nowIso: at(20)
  });
  await runSuccess(w2, 'hb-after-version', 'Legal Heartbeat succeeds after Task version changes');
  const afterVersionHeartbeat = readTask('t_hb_after_version');
  expect(afterVersionHeartbeat.version === 3 && afterVersionHeartbeat.lease_expires_at === at(700) && afterVersionHeartbeat.lease_generation === 1, 'Heartbeat ignores ordinary version changes but keeps generation');

  addTask({
    id: 't_hb_explicit_version',
    number: 23,
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(100),
    heartbeatAt: at(0)
  });
  await w1.call('prepare', {
    txId: 'version-change-explicit-hb',
    kind: 'updateActivity',
    taskId: 't_hb_explicit_version',
    expectedVersion: 2,
    currentStep: 'explicit version target',
    updatedAt: at(10)
  });
  await runSuccess(w1, 'version-change-explicit-hb', 'Concurrent version update commits before explicit-version Heartbeat');
  await w2.call('prepare', {
    txId: 'explicit-version-hb',
    kind: 'renewLease',
    taskId: 't_hb_explicit_version',
    expectedGeneration: 1,
    expectedVersion: 2,
    heartbeatAt: at(20),
    expiresAt: at(700),
    nowIso: at(20)
  });
  await runFailure(w2, 'explicit-version-hb', 409, 'LEASE_NOT_HELD', 'Explicit expected_version is enforced by the generation-aware Heartbeat update');
  const explicitVersionLease = readTask('t_hb_explicit_version');
  expect(explicitVersionLease.version === 3 && explicitVersionLease.lease_expires_at === at(100), 'Rejected explicit-version Heartbeat does not modify Lease');

  addTask({
    id: 't_hb_monotonic',
    number: 22,
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(100),
    heartbeatAt: at(0)
  });
  await w1.call('prepare', {
    txId: 'hb-long',
    kind: 'renewLease',
    taskId: 't_hb_monotonic',
    expectedGeneration: 1,
    heartbeatAt: at(10),
    expiresAt: at(1000),
    nowIso: at(0)
  });
  await w2.call('prepare', {
    txId: 'hb-short-late',
    kind: 'renewLease',
    taskId: 't_hb_monotonic',
    expectedGeneration: 1,
    heartbeatAt: at(20),
    expiresAt: at(50),
    nowIso: at(10)
  });
  await runSuccess(w1, 'hb-long', 'Long Heartbeat commits first');
  await runSuccess(w2, 'hb-short-late', 'Late shorter Heartbeat is accepted without shortening Lease');
  const monotonicLease = readTask('t_hb_monotonic');
  expect(monotonicLease.lease_expires_at === at(1000) && monotonicLease.lease_heartbeat_at === at(20) && monotonicLease.lease_generation === 1, 'Database keeps maximum expiry for same-generation Heartbeats');

  addTask({
    id: 't_recover_first',
    number: 4,
    title: 'Expired before heartbeat',
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(0),
    heartbeatAt: at(0),
    workspace: '/expired',
    branch: 'expired'
  });
  const recoveryFirstEvent = makeEvent('t_recover_first', 'lease_expired', at(20));
  await w1.call('prepare', {
    txId: 'late-hb',
    kind: 'renewLease',
    taskId: 't_recover_first',
    expectedGeneration: 1,
    heartbeatAt: at(20),
    expiresAt: at(600),
    nowIso: at(20)
  });
  await w2.call('prepare', {
    txId: 'recover-first',
    kind: 'recoverLease',
    taskId: 't_recover_first',
    expectedVersion: 2,
    expectedOwner: 'worker-a',
    expectedGeneration: 1,
    expectedExpiresAt: at(0),
    recoveryNow: at(20),
    updatedAt: at(20),
    event: recoveryFirstEvent
  });
  await runSuccess(w2, 'recover-first', 'Expiry recovery commits before late Heartbeat');
  await runFailure(w1, 'late-hb', 409, 'LEASE_NOT_HELD', 'Late Heartbeat cannot restore expired Lease');
  const recoveredFirst = readTask('t_recover_first');
  expect(recoveredFirst.state === 'ready' && recoveredFirst.lease_owner === null && recoveredFirst.version === 3, 'Expired Lease remains cleared after late Heartbeat');
  expect(eventExists(recoveryFirstEvent.id), 'Successful expiry recovery writes its event');

  addTask({
    id: 't_recover_race',
    number: 5,
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(0),
    heartbeatAt: at(0)
  });
  const raceRecoveryA = makeEvent('t_recover_race', 'lease_expired', at(20));
  const raceRecoveryB = makeEvent('t_recover_race', 'lease_expired', at(21));
  await w1.call('prepare', {
    txId: 'recover-race-a',
    kind: 'recoverLease',
    taskId: 't_recover_race',
    expectedVersion: 2,
    expectedOwner: 'worker-a',
    expectedGeneration: 1,
    expectedExpiresAt: at(0),
    recoveryNow: at(20),
    updatedAt: at(20),
    event: raceRecoveryA
  });
  await w2.call('prepare', {
    txId: 'recover-race-b',
    kind: 'recoverLease',
    taskId: 't_recover_race',
    expectedVersion: 2,
    expectedOwner: 'worker-a',
    expectedGeneration: 1,
    expectedExpiresAt: at(0),
    recoveryNow: at(20),
    updatedAt: at(21),
    event: raceRecoveryB
  });
  await runSuccess(w1, 'recover-race-a', 'First expired-lease recovery commits');
  await runFailure(w2, 'recover-race-b', 409, 'LEASE_NOT_HELD', 'Second expired-lease recovery rolls back');
  const raceRecovered = readTask('t_recover_race');
  expect(raceRecovered.state === 'ready' && raceRecovered.version === 3 && raceRecovered.lease_generation === 1, 'Concurrent recovery produces one state transition without resetting generation');
  expect(Number(eventExists(raceRecoveryA.id)) + Number(eventExists(raceRecoveryB.id)) === 1, 'Concurrent recovery produces exactly one event');

  addTask({
    id: 't_reclaim',
    number: 6,
    state: 'in_progress',
    version: 2,
    owner: 'worker-a',
    expiresAt: at(100),
    heartbeatAt: at(0),
    workspace: '/first',
    branch: 'first'
  });
  const reclaimEvent = makeEvent('t_reclaim', 'lease_acquired', at(30));
  await w1.call('prepare', {
    txId: 'old-heartbeat',
    kind: 'renewLease',
    taskId: 't_reclaim',
    expectedGeneration: 1,
    heartbeatAt: at(10),
    expiresAt: at(1000),
    nowIso: at(10)
  });
  await w2.call('prepare', {
    txId: 'release-before-reclaim',
    kind: 'releaseLease',
    taskId: 't_reclaim',
    expectedVersion: 2,
    expectedOwner: 'worker-a',
    expectedGeneration: 1,
    updatedAt: at(20)
  });
  await w3.call('prepare', {
    txId: 'same-owner-reclaim',
    kind: 'claimLease',
    taskId: 't_reclaim',
    expectedVersion: 3,
    expectedGeneration: 1,
    owner: 'worker-a',
    workspace: '/second',
    branch: 'second',
    expiresAt: at(2000),
    heartbeatAt: at(30),
    updatedAt: at(30),
    event: reclaimEvent
  });
  await w4.call('prepare', {
    txId: 'old-release',
    kind: 'releaseLease',
    taskId: 't_reclaim',
    expectedVersion: 2,
    expectedOwner: 'worker-a',
    expectedGeneration: 1,
    updatedAt: at(15)
  });
  await runSuccess(w2, 'release-before-reclaim', 'Lease release commits for same-owner reclaim test');
  await runSuccess(w3, 'same-owner-reclaim', 'Same owner successfully reclaims released Task');
  await runFailure(w1, 'old-heartbeat', 409, 'LEASE_NOT_HELD', 'Old Heartbeat from prior lease cannot renew same-owner reclaimed Lease');
  await runFailure(w4, 'old-release', 409, 'LEASE_NOT_HELD', 'Old release from prior lease cannot release same-owner reclaimed Lease');
  const reclaimed = readTask('t_reclaim');
  expect(reclaimed.state === 'in_progress' && reclaimed.lease_owner === 'worker-a' && reclaimed.version === 4 && reclaimed.lease_generation === 2, 'Same-owner reclaim increments Lease generation to 2');
  expect(reclaimed.lease_expires_at === at(2000) && reclaimed.lease_heartbeat_at === at(30) && reclaimed.workspace === '/second', 'Stale prior-lease operations do not overwrite new Lease fields');
  expect(eventExists(reclaimEvent.id), 'Same-owner reclaim event remains committed');

  addTask({ id: 't_ask', number: 7, version: 2 });
  inspector.prepare(`
    INSERT INTO peer_asks (
      id, task_id, request_type, recipient_id, question, options_json, answer_json,
      status, created_by, created_at, answered_at
    ) VALUES (?, ?, 'question', 'reviewer', 'Race answer?', '[]', NULL, 'open', 'owner', ?, NULL)
  `).run('ask_race', 't_ask', BASE_TIME);
  const answerEventA = makeEvent('t_ask', 'answer', at(40));
  const answerEventB = makeEvent('t_ask', 'answer', at(41));
  await w1.call('prepare', {
    txId: 'answer-a',
    kind: 'answerAsk',
    askId: 'ask_race',
    taskId: 't_ask',
    expectedVersion: 2,
    answer: 'A',
    answeredAt: at(40),
    event: answerEventA
  });
  await w2.call('prepare', {
    txId: 'answer-b',
    kind: 'answerAsk',
    askId: 'ask_race',
    taskId: 't_ask',
    expectedVersion: 2,
    answer: 'B',
    answeredAt: at(41),
    event: answerEventB
  });
  await runSuccess(w1, 'answer-a', 'First Peer Ask answer commits');
  const answerConflict = await runFailure(w2, 'answer-b', 409, 'ASK_ALREADY_ANSWERED', 'Second Peer Ask answer is rejected by database status condition');
  expect(!answerConflict.message.includes('500'), 'Peer Ask concurrency conflict uses contract error, not HTTP 500 semantics');
  expect(readAsk('ask_race').status === 'answered' && JSON.parse(readAsk('ask_race').answer_json).value === 'A', 'Peer Ask retains first committed answer');
  expect(readTask('t_ask').version === 3, 'Rejected Peer Ask answer leaves Task version unchanged');
  expect(eventExists(answerEventA.id) && !eventExists(answerEventB.id), 'Rejected Peer Ask answer leaves no answer event');

  const sameFingerprint = 'a'.repeat(64);
  const idempotentSameA = makeProject('ID1', 'id1');
  const idempotentSameB = makeProject('ID2', 'id2');
  await w1.call('prepare', {
    txId: 'idem-same-a',
    kind: 'idempotentProject',
    project: idempotentSameA.project,
    member: idempotentSameA.member,
    actor: 'owner',
    key: 'same-fingerprint-key',
    record: { status: 201, body: { project: idempotentSameA.project, request_id: 'req_id1' }, created_at: BASE_TIME, request_hash: sameFingerprint, request_id: 'req_id1' }
  });
  await w2.call('prepare', {
    txId: 'idem-same-b',
    kind: 'idempotentProject',
    project: idempotentSameB.project,
    member: idempotentSameB.member,
    actor: 'owner',
    key: 'same-fingerprint-key',
    record: { status: 201, body: { project: idempotentSameB.project, request_id: 'req_id2' }, created_at: BASE_TIME, request_hash: sameFingerprint, request_id: 'req_id2' }
  });
  await runSuccess(w1, 'idem-same-a', 'First same-key same-fingerprint transaction commits');
  const sameKeyConflict = await runFailure(w2, 'idem-same-b', null, null, 'Second same-key transaction hits database unique constraint');
  expect(/UNIQUE|constraint/i.test(sameKeyConflict.message), 'Database unique constraint is final idempotency guard');
  const sameKeyRow = inspector.prepare('SELECT key, request_hash FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:same-fingerprint-key');
  expect(sameKeyRow?.request_hash === sameFingerprint, 'Committed idempotency row preserves the shared fingerprint');
  expect(Boolean(inspector.prepare('SELECT 1 AS found FROM projects WHERE id = ?').get('prj_id1')), 'Winning idempotent business row exists');
  expect(!inspector.prepare('SELECT 1 AS found FROM projects WHERE id = ?').get('prj_id2'), 'Losing idempotent business row rolls back completely');

  const fingerprintB = 'b'.repeat(64);
  const fingerprintC = 'c'.repeat(64);
  const idempotentDiffA = makeProject('ID3', 'id3');
  const idempotentDiffB = makeProject('ID4', 'id4');
  await w1.call('prepare', {
    txId: 'idem-diff-a',
    kind: 'idempotentProject',
    project: idempotentDiffA.project,
    member: idempotentDiffA.member,
    actor: 'owner',
    key: 'different-fingerprint-key',
    record: { status: 201, body: { project: idempotentDiffA.project, request_id: 'req_id3' }, created_at: BASE_TIME, request_hash: fingerprintB, request_id: 'req_id3' }
  });
  await w2.call('prepare', {
    txId: 'idem-diff-b',
    kind: 'idempotentProject',
    project: idempotentDiffB.project,
    member: idempotentDiffB.member,
    actor: 'owner',
    key: 'different-fingerprint-key',
    record: { status: 201, body: { project: idempotentDiffB.project, request_id: 'req_id4' }, created_at: BASE_TIME, request_hash: fingerprintC, request_id: 'req_id4' }
  });
  await runSuccess(w1, 'idem-diff-a', 'First different-fingerprint idempotency transaction commits');
  await runFailure(w2, 'idem-diff-b', null, null, 'Conflicting fingerprint transaction is blocked by unique constraint');
  const diffRow = inspector.prepare('SELECT request_hash FROM idempotency_keys WHERE actor = ? AND key = ?').get('owner', 'owner:different-fingerprint-key');
  expect(diffRow.request_hash === fingerprintB && diffRow.request_hash !== fingerprintC, 'Committed fingerprint distinguishes replay from 409 conflict after race');
  expect(Boolean(inspector.prepare('SELECT 1 AS found FROM projects WHERE id = ?').get('prj_id3')) && !inspector.prepare('SELECT 1 AS found FROM projects WHERE id = ?').get('prj_id4'), 'Conflicting fingerprint business transaction rolls back');

  const holder = await spawnWorker(5000);
  const busyWaiter = await spawnWorker(1500);
  const busyTimeoutWorker = await spawnWorker(100);
  await holder.call('holdLock');
  const busyWaitProject = makeProject('BWS', 'bws');
  await busyWaiter.call('prepare', {
    txId: 'busy-success',
    kind: 'idempotentProject',
    project: busyWaitProject.project,
    member: busyWaitProject.member,
    actor: 'owner',
    key: 'busy-success-key',
    record: { status: 201, body: { project: busyWaitProject.project, request_id: 'req_bws' }, created_at: BASE_TIME, request_hash: 'd'.repeat(64), request_id: 'req_bws' }
  });
  let waiterStarted;
  const waiterStartedPromise = new Promise((resolve) => { waiterStarted = resolve; });
  const waitStartedAt = Date.now();
  const waitingRun = busyWaiter.call('run', { txId: 'busy-success' }, { onStarted: waiterStarted });
  await waiterStartedPromise;
  await new Promise((resolve) => setTimeout(resolve, 250));
  await holder.call('releaseHold');
  const waited = await waitingRun;
  expect(waited.outcome?.committed === true && Date.now() - waitStartedAt >= 200, 'busy_timeout waits for lock release and then commits');

  await holder.call('holdLock');
  const timeoutProject = makeProject('BTO', 'bto');
  await busyTimeoutWorker.call('prepare', {
    txId: 'busy-timeout',
    kind: 'idempotentProject',
    project: timeoutProject.project,
    member: timeoutProject.member,
    actor: 'owner',
    key: 'busy-timeout-key',
    record: { status: 201, body: { project: timeoutProject.project, request_id: 'req_bto' }, created_at: BASE_TIME, request_hash: 'e'.repeat(64), request_id: 'req_bto' }
  });
  const timeoutResult = await busyTimeoutWorker.call('run', { txId: 'busy-timeout' })
    .then(() => ({ ok: true }))
    .catch((error) => ({ ok: false, error }));
  expect(!timeoutResult.ok && /locked|busy/i.test(timeoutResult.error.message), 'busy_timeout expires with SQLite lock failure');
  await holder.call('releaseHold');
  expect(!inspector.prepare('SELECT 1 AS found FROM projects WHERE id = ?').get('prj_bto'), 'Timed-out transaction leaves no partial project');

  addTask({ id: 't_rollback', number: 8, title: 'Rollback baseline' });
  inspector.exec(`
    CREATE TRIGGER reject_concurrency_event
    BEFORE INSERT ON task_events
    BEGIN
      SELECT RAISE(ABORT, 'injected concurrent rollback');
    END;
  `);
  const rollbackEvent = makeEvent('t_rollback', 'edit');
  await w1.call('prepare', {
    txId: 'cross-connection-rollback',
    kind: 'updateTask',
    taskId: 't_rollback',
    expectedVersion: 1,
    patch: { title: 'Must roll back' },
    event: rollbackEvent
  });
  const rollbackError = await runFailure(w1, 'cross-connection-rollback', null, null, 'Cross-connection task update rolls back when event write fails');
  expect(/injected concurrent rollback/i.test(rollbackError.message), 'Injected trigger failure propagates from independent connection');
  const rolledBack = readTask('t_rollback');
  expect(rolledBack.title === 'Rollback baseline' && rolledBack.version === 1 && !eventExists(rollbackEvent.id), 'Independent connection sees complete rollback of Task and event');
  inspector.exec('DROP TRIGGER reject_concurrency_event;');

  expect(inspector.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Concurrency test database passes integrity_check');
  expect(inspector.prepare('PRAGMA foreign_key_check').all().length === 0, 'Concurrency test database passes foreign_key_check');
  console.log('persistence step 6 stage 4 repository concurrency passed');
} finally {
  for (const worker of [...workers]) {
    try { await worker.close(); } catch { /* best effort cleanup */ }
  }
  inspector.close();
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
