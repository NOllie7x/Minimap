import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';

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

function createHarness(port, dataDir, dataFileName = 'missing.json') {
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
        MINIMAP_DATA_FILE: path.join(dataDir, dataFileName)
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

  return { base, dbFile, start, stop, restart, api, output: () => output };
}

const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-generation-'));
const harness = createHarness(25100 + Math.floor(Math.random() * 300), dataDir);

async function getTask(ticket) {
  const response = await harness.api(`/tasks/${ticket}`);
  expect(response.status === 200, `Read ${ticket}`);
  return response.data.task;
}

function dbGeneration(taskId) {
  return withDb(harness.dbFile, (database) => database.prepare('SELECT lease_generation FROM tasks WHERE id = ?').get(taskId).lease_generation);
}

try {
  await harness.start();
  const project = await harness.api('/projects', { method: 'POST', body: { prefix: 'GEN', title: 'Lease generations' } });
  const member = await harness.api('/projects/GEN/members', { method: 'POST', body: { subject_id: 'worker-a', role: 'writer' } });
  expect(project.status === 201 && member.status === 201, 'Create project and worker membership');
  const taskResponse = await harness.api('/tasks', { method: 'POST', body: { project: 'GEN', title: 'Generation task', step: 'claim' } });
  const task = taskResponse.data.task;
  const ticket = task.ticket;
  expect(taskResponse.status === 201 && dbGeneration(task.id) === 0, 'New Task starts with lease_generation 0');

  const claimBody = { ticket, workspace: dataDir, ttl_seconds: 120 };
  const claim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    headers: { 'idempotency-key': 'generation-claim-1' },
    body: claimBody
  });
  expect(claim.status === 200 && claim.data.lease.lease_generation === 1 && dbGeneration(task.id) === 1, 'First Claim increments generation to 1');
  expect(!Object.prototype.hasOwnProperty.call(claim.data.task, 'lease_generation'), 'Task payload hides internal lease_generation');
  expect(claim.data.task.events.find((event) => event.action === 'lease_acquired').context.lease.lease_generation === 1, 'Lease event context records generation');

  const heartbeat = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_lease_generation: 1, ttl_seconds: 120 }
  });
  expect(heartbeat.status === 200 && heartbeat.data.lease.lease_generation === 1 && dbGeneration(task.id) === 1, 'Heartbeat does not change generation');

  const activity = await harness.api(`/tasks/${ticket}/activity`, {
    method: 'POST',
    actor: 'worker-a',
    body: { action: 'update', expected_version: heartbeat.data.task.version, next_step: 'version changed', note: 'business update' }
  });
  expect(activity.status === 201, 'Ordinary Task business update commits while Lease is held');
  const heartbeatAfterVersion = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_lease_generation: 1, ttl_seconds: 120 }
  });
  expect(heartbeatAfterVersion.status === 200 && heartbeatAfterVersion.data.task.version === activity.data.task.version && heartbeatAfterVersion.data.lease.lease_generation === 1, 'Task version change does not invalidate legal Heartbeat');

  const explicitStaleVersion = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: heartbeat.data.task.version, expected_lease_generation: 1, ttl_seconds: 120 }
  });
  expect(explicitStaleVersion.status === 409 && explicitStaleVersion.data.error?.code === 'TASK_VERSION_CONFLICT', 'Explicit expected_version is still enforced alongside generation');

  const longHeartbeat = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_lease_generation: 1, ttl_seconds: 600 }
  });
  const shortHeartbeat = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_lease_generation: 1, ttl_seconds: 30 }
  });
  expect(longHeartbeat.status === 200 && shortHeartbeat.status === 200 && shortHeartbeat.data.lease.expires_at === longHeartbeat.data.lease.expires_at, 'Same-generation late Heartbeat cannot shorten expiry');

  let current = await getTask(ticket);
  const release = await harness.api(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: current.version, expected_lease_generation: 1, note: 'generation release' }
  });
  expect(release.status === 200 && release.data.task.state === 'ready' && dbGeneration(task.id) === 1, 'Release keeps generation unchanged');

  const replay = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    headers: { 'idempotency-key': 'generation-claim-1' },
    body: claimBody
  });
  expect(replay.status === 200 && replay.headers.get('x-idempotent-replay') === 'true' && replay.data.lease.lease_generation === 1, 'Idempotent Claim replay returns historical generation');
  let mine = await harness.api('/leases/mine', { actor: 'worker-a' });
  expect(mine.data.items.length === 0 && dbGeneration(task.id) === 1 && (await getTask(ticket)).state === 'ready', 'Claim replay creates no new Lease');

  const reclaim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    headers: { 'idempotency-key': 'generation-claim-2' },
    body: claimBody
  });
  expect(reclaim.status === 200 && reclaim.data.lease.lease_generation === 2 && dbGeneration(task.id) === 2, 'Same-owner reclaim increments generation to 2');
  const oldGenerationRelease = await harness.api(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: reclaim.data.task.version, expected_lease_generation: 1, note: 'old generation release' }
  });
  expect(oldGenerationRelease.status === 409 && oldGenerationRelease.data.error?.code === 'LEASE_NOT_HELD', 'Old generation Release is rejected');
  const replayAfterReclaim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    headers: { 'idempotency-key': 'generation-claim-1' },
    body: claimBody
  });
  mine = await harness.api('/leases/mine', { actor: 'worker-a' });
  expect(replayAfterReclaim.status === 200 && replayAfterReclaim.data.lease.lease_generation === 1 && dbGeneration(task.id) === 2 && mine.data.items[0].lease.lease_generation === 2, 'Old Claim replay does not replace current generation in database or /leases/mine');

  current = await getTask(ticket);
  const releaseSecond = await harness.api(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: current.version, expected_lease_generation: 2 }
  });
  expect(releaseSecond.status === 200, 'Release generation 2 succeeds');
  const archive = await harness.api(`/tasks/${ticket}/archive`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: releaseSecond.data.task.version }
  });
  const restore = await harness.api(`/tasks/${ticket}/restore`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: archive.data.task.version }
  });
  expect(archive.status === 200 && restore.status === 200 && dbGeneration(task.id) === 2, 'Archive and restore do not reset generation');

  const expiringClaim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    body: { ticket, workspace: dataDir, ttl_seconds: 1 }
  });
  expect(expiringClaim.status === 200 && expiringClaim.data.lease.lease_generation === 3, 'Reclaim after archive/restore increments generation to 3');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const recovered = await harness.api('/leases/mine', { actor: 'worker-a' });
  expect(recovered.data.recovered.some((item) => item.ticket === ticket) && dbGeneration(task.id) === 3, 'Expiry recovery does not reset generation');
  const oldAfterExpiry = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_lease_generation: 3, ttl_seconds: 120 }
  });
  expect(oldAfterExpiry.status === 409 && oldAfterExpiry.data.error?.code === 'LEASE_NOT_HELD', 'Old executor cannot renew after expiry recovery');
  const newClaim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    body: { ticket, workspace: dataDir, ttl_seconds: 120 }
  });
  expect(newClaim.status === 200 && newClaim.data.lease.lease_generation === 4, 'Claim after expiry increments generation to 4');

  current = await getTask(ticket);
  const legacyClientRelease = await harness.api(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: current.version }
  });
  const legacyClientClaim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    body: { ticket, workspace: dataDir, ttl_seconds: 120 }
  });
  const legacyClientHeartbeat = await harness.api(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { ttl_seconds: 60 }
  });
  const legacyClientRelease2 = await harness.api(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: legacyClientHeartbeat.data.task.version }
  });
  expect(legacyClientRelease.status === 200 && legacyClientClaim.data.lease.lease_generation === 5 && legacyClientHeartbeat.status === 200 && legacyClientRelease2.status === 200, 'Old clients omitting expected_lease_generation remain compatible');

  const overflowTask = await harness.api('/tasks', { method: 'POST', body: { project: 'GEN', title: 'Overflow guard', step: 'overflow' } });
  const overflowTicket = overflowTask.data.task.ticket;
  const overflowId = overflowTask.data.task.id;
  await harness.stop();
  withDb(harness.dbFile, (database) => {
    database.prepare('UPDATE tasks SET lease_generation = ? WHERE id = ?').run(Number.MAX_SAFE_INTEGER, overflowId);
  });
  await harness.start();
  const overflowClaim = await harness.api('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    body: { ticket: overflowTicket, workspace: dataDir, ttl_seconds: 120 }
  });
  expect(overflowClaim.status === 409 && overflowClaim.data.error?.code === 'LEASE_NOT_HELD' && dbGeneration(overflowId) === Number.MAX_SAFE_INTEGER, 'Claim rejects generation overflow');
  let invalidDatabaseGenerationRejected = false;
  try {
    withDb(harness.dbFile, (database) => {
      database.prepare('UPDATE tasks SET lease_generation = ? WHERE id = ?').run(-1, overflowId);
    });
  } catch {
    invalidDatabaseGenerationRejected = true;
  }
  expect(invalidDatabaseGenerationRejected, 'Database CHECK rejects negative lease_generation');
  let overflowDatabaseGenerationRejected = false;
  try {
    withDb(harness.dbFile, (database) => {
      database.prepare('UPDATE tasks SET lease_generation = ? WHERE id = ?').run(9007199254740992, overflowId);
    });
  } catch {
    overflowDatabaseGenerationRejected = true;
  }
  expect(overflowDatabaseGenerationRejected, 'Database CHECK rejects lease_generation above safe integer range');

  withDb(harness.dbFile, (database) => {
    expect(database.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Generation test database passes integrity_check');
    expect(database.prepare('PRAGMA foreign_key_check').all().length === 0, 'Generation test database passes foreign_key_check');
  });

  const migrationDir = await mkdtemp(path.join(tmpdir(), 'minimap-migration7-'));
  try {
    const migrationDb = path.join(migrationDir, 'v6.db');
    const currentSchema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
    const v6Schema = currentSchema
      .replace(/^\s*lease_generation[^\r\n]*\r?\n/m, '')
      .replace(/CREATE TRIGGER IF NOT EXISTS tasks_lease_generation_integer_insert[\s\S]*?END;\s*/g, '')
      .replace(/CREATE TRIGGER IF NOT EXISTS tasks_lease_generation_integer_update[\s\S]*?END;\s*/g, '');
    const now = new Date();
    const future = new Date(now.getTime() + 60_000).toISOString();
    const past = new Date(now.getTime() - 60_000).toISOString();
    const created = now.toISOString();
    withDb(migrationDb, (database) => {
      database.exec(v6Schema);
      database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      const migration = database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)');
      for (let version = 1; version <= 6; version += 1) migration.run(version, created);
      database.prepare(
        'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('prj_m7', 'M7', 'Migration 7', 'shared', 'owner', created, null);
      const insert = database.prepare(`
        INSERT INTO tasks (
          id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
          priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
          lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, archived_at
        ) VALUES (?, 'prj_m7', 'M7', ?, 'work', ?, '', 'owner', 'normal', NULL, 'step', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)
      `);
      insert.run('t_m7_none', 1, 'No lease', 'ready', 1, created, created, null, null, null, null, null);
      insert.run('t_m7_active', 2, 'Active lease', 'in_progress', 2, created, created, 'worker-a', future, created, '/active', 'active');
      insert.run('t_m7_expired', 3, 'Expired unrecovered', 'in_progress', 2, created, created, 'worker-b', past, created, '/expired', 'expired');
    });

    withDb(migrationDb, (database) => {
      const first = runMigrations(database);
      const rows = database.prepare('SELECT id, state, lease_owner, lease_expires_at, lease_generation FROM tasks ORDER BY id').all();
      expect(first.some((row) => row.version === 7), 'v6 database upgrades to migration 7');
      expect(rows.find((row) => row.id === 't_m7_none').lease_generation === 0, 'Unleased history initializes to generation 0');
      expect(rows.find((row) => row.id === 't_m7_active').lease_generation === 1, 'Active legacy Lease initializes to generation 1');
      expect(rows.find((row) => row.id === 't_m7_expired').lease_generation === 1, 'Expired unrecovered legacy Lease initializes to generation 1');
      expect(rows.find((row) => row.id === 't_m7_expired').state === 'in_progress' && rows.find((row) => row.id === 't_m7_expired').lease_owner === 'worker-b' && rows.find((row) => row.id === 't_m7_expired').lease_expires_at === past, 'Migration 7 preserves legacy Lease state, owner and expiry');
      runMigrations(database);
      const repeated = database.prepare('SELECT id, lease_generation FROM tasks ORDER BY id').all();
      expect(JSON.stringify(repeated) === JSON.stringify(rows.map((row) => ({ id: row.id, lease_generation: row.lease_generation }))), 'Repeated migration 7 does not reset or increment generation');
    });

    const freshDb = path.join(migrationDir, 'fresh.db');
    withDb(freshDb, (database) => {
      database.exec(currentSchema);
      const migrations = runMigrations(database);
      const columns = database.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name);
      expect(migrations.some((row) => row.version === 7) && columns.includes('lease_generation'), 'Fresh database includes migration 7 schema');
    });

    const legacyDir = path.join(migrationDir, 'legacy-json');
    await mkdir(legacyDir, { recursive: true });
    const legacyCreated = new Date().toISOString();
    const legacyExpiry = new Date(Date.now() + 60_000).toISOString();
    await writeFile(path.join(legacyDir, 'minimap.json'), JSON.stringify({
      schema_version: 2,
      projects: [{
        id: 'prj_legacy_lease',
        prefix: 'LEG',
        title: 'Legacy active lease',
        visibility: 'shared',
        owner: 'owner',
        created_at: legacyCreated,
        archived_at: null
      }],
      memberships: [{
        id: 'mem_legacy_lease',
        project_id: 'prj_legacy_lease',
        subject_id: 'owner',
        role: 'manager',
        status: 'active',
        created_at: legacyCreated
      }],
      tasks: [{
        id: 'task_legacy_lease',
        project_id: 'prj_legacy_lease',
        project_prefix: 'LEG',
        project_number: 1,
        record_kind: 'work',
        title: 'Legacy leased task',
        brief: '',
        dri: 'owner',
        priority: 'normal',
        due_at: null,
        current_step: 'legacy lease',
        state: 'in_progress',
        version: 2,
        created_at: legacyCreated,
        updated_at: legacyCreated,
        blocked_by: null,
        lease_owner: 'legacy-worker',
        lease_expires_at: legacyExpiry,
        lease_heartbeat_at: legacyCreated,
        workspace: '/legacy',
        branch: 'legacy',
        archived_at: null
      }],
      events: [],
      asks: [],
      idempotency: {},
      next_numbers: { LEG: 1 }
    }), 'utf8');
    const legacyHarness = createHarness(25900 + Math.floor(Math.random() * 300), legacyDir, 'minimap.json');
    try {
      await legacyHarness.start();
      const imported = withDb(legacyHarness.dbFile, (database) => database.prepare(
        'SELECT state, lease_owner, lease_expires_at, lease_generation FROM tasks WHERE id = ?'
      ).get('task_legacy_lease'));
      expect(imported.lease_generation === 1 && imported.state === 'in_progress' && imported.lease_owner === 'legacy-worker' && imported.lease_expires_at === legacyExpiry, 'Legacy JSON active Lease imports with generation 1 and unchanged Lease state');
    } finally {
      await legacyHarness.stop();
    }
  } finally {
    await rm(migrationDir, { recursive: true, force: true });
  }

  console.log('lease generation passed');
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
