import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const port = 20265 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-worker-'));
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: path.resolve('.'),
  env: {
    ...process.env,
    PORT: String(port),
    MINIMAP_DATA_DIR: dataDir,
    MINIMAP_DB_FILE: path.join(dataDir, 'minimap.db'),
    MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json')
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
let output = '';
server.stdout.on('data', (chunk) => { output += chunk.toString(); });
server.stderr.on('data', (chunk) => { output += chunk.toString(); });

const waitForExit = async (child, timeoutMs = 3000) => {
  if (child.exitCode !== null) return;
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
};

const waitForServer = async () => {
  let lastError;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
      lastError = new Error(`healthz returned ${response.status}`);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`server did not start: ${output}${lastError ? `; ${lastError.message}` : ''}`);
};

const request = async (pathName, { method = 'GET', actor = 'owner', body } = {}) => {
  const response = await fetch(`${base}/api/v1${pathName}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-minimap-actor': actor },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data)}`);
  return data;
};

const expectError = async (pathName, code, options) => {
  try {
    await request(pathName, options);
    throw new Error(`expected ${code}`);
  } catch (error) {
    if (!String(error.message).includes(code)) throw error;
  }
};

try {
  await waitForServer();
  await request('/projects', { method: 'POST', body: { prefix: 'WORK', title: 'Worker integration', visibility: 'shared' } });
  for (const actor of ['worker-a', 'worker-b', 'worker-cli', 'worker-runner']) {
    await request('/projects/WORK/members', { method: 'POST', body: { subject_id: actor, role: 'writer' } });
  }
  const created = await request('/tasks', {
    method: 'POST',
    body: { project: 'WORK', title: 'Test lease ownership', step: 'Claim this task safely.' }
  });
  const ticket = created.task.ticket;
  const workspace = path.resolve('.');

  const first = await request('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    body: { ticket, workspace, branch: 'main', ttl_seconds: 30 }
  });
  if (first.task?.version !== 2 || first.task?.state !== 'in_progress' || first.lease?.owner !== 'worker-a') throw new Error('first lease claim mismatch');

  const blocked = await request('/leases/claim', {
    method: 'POST',
    actor: 'worker-b',
    body: { ticket, workspace, branch: 'main', ttl_seconds: 30 }
  });
  if (blocked.task !== null) throw new Error('active lease was claimed twice');
  await expectError(`/tasks/${ticket}/lease/heartbeat`, 'LEASE_NOT_HELD', {
    method: 'POST',
    actor: 'worker-b',
    body: { expected_version: 2, ttl_seconds: 30 }
  });

  const heartbeat = await request(`/tasks/${ticket}/lease/heartbeat`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: 2, ttl_seconds: 30 }
  });
  if (heartbeat.task.version !== 2 || heartbeat.lease.owner !== 'worker-a') throw new Error('lease heartbeat mismatch');

  const released = await request(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: 2, note: 'Integration release' }
  });
  if (released.task.state !== 'ready' || released.task.version !== 3 || released.lease !== null) throw new Error('lease release mismatch');

  const expiring = await request('/leases/claim', {
    method: 'POST',
    actor: 'worker-b',
    body: { ticket, workspace, branch: 'main', ttl_seconds: 1 }
  });
  if (expiring.task?.version !== 4) throw new Error('expiring lease claim mismatch');
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const recovered = await request('/leases/claim', {
    method: 'POST',
    actor: 'worker-a',
    body: { ticket, workspace, branch: 'main', ttl_seconds: 30 }
  });
  if (recovered.task?.version !== 6 || recovered.recovered.length !== 1 || recovered.recovered[0].ticket !== ticket) throw new Error('expired lease recovery mismatch');
  await request(`/tasks/${ticket}/lease/release`, {
    method: 'POST',
    actor: 'worker-a',
    body: { expected_version: 6, note: 'Recovery release' }
  });

  const cliEnv = {
    ...process.env,
    MINIMAP_URL: base,
    MINIMAP_ACTOR: 'worker-cli',
    MINIMAP_TIMEOUT_MS: '5000'
  };
  const cliClaim = JSON.parse(execFileSync(process.execPath, ['worker/index.mjs', 'claim', '--ticket', ticket, '--workspace', workspace, '--ttl', '60'], {
    cwd: path.resolve('.'),
    env: cliEnv,
    encoding: 'utf8'
  }));
  if (cliClaim.task?.version !== 8 || cliClaim.lease?.owner !== 'worker-cli') throw new Error('worker CLI claim mismatch');

  const status = JSON.parse(execFileSync(process.execPath, ['worker/index.mjs', 'status'], {
    cwd: path.resolve('.'),
    env: cliEnv,
    encoding: 'utf8'
  }));
  if (!status.items.some((item) => item.task.ticket === ticket)) throw new Error('worker CLI status mismatch');

  execFileSync(process.execPath, ['worker/index.mjs', 'heartbeat', ticket, '8', '--ttl', '60'], {
    cwd: path.resolve('.'),
    env: cliEnv,
    encoding: 'utf8'
  });
  const cliRelease = JSON.parse(execFileSync(process.execPath, ['worker/index.mjs', 'release', ticket, '8', '--note', 'CLI release'], {
    cwd: path.resolve('.'),
    env: cliEnv,
    encoding: 'utf8'
  }));
  if (cliRelease.task?.state !== 'ready' || cliRelease.task?.version !== 9) throw new Error('worker CLI release mismatch');

  const successTask = await request('/tasks', {
    method: 'POST',
    body: { project: 'WORK', title: 'Automatic worker success', step: 'Execute through the worker runner.' }
  });
  const runnerEnv = {
    ...process.env,
    MINIMAP_URL: base,
    MINIMAP_ACTOR: 'worker-runner',
    MINIMAP_TIMEOUT_MS: '5000'
  };
  const successRun = spawnSync(process.execPath, [
    'worker/index.mjs', 'run',
    '--ticket', successTask.task.ticket,
    '--workspace', workspace,
    '--executor', process.execPath,
    '--executor-arg=tools/worker-executor-fixture.mjs',
    '--executor-arg=--delay=700',
    '--once',
    '--ttl', '10',
    '--heartbeat-seconds', '0.3',
    '--task-timeout', '10'
  ], {
    cwd: path.resolve('.'),
    env: runnerEnv,
    encoding: 'utf8',
    timeout: 15000
  });
  if (successRun.status !== 0) throw new Error(`worker runner success failed: ${successRun.stdout}\n${successRun.stderr}`);
  if (!successRun.stdout.includes('"action":"heartbeat"')) throw new Error('worker runner did not heartbeat during execution');
  if (successRun.stdout.includes('"action":"heartbeat_error"')) throw new Error('worker heartbeat failed after the task version changed');
  const successFinal = await request(`/tasks/${successTask.task.ticket}`);
  if (successFinal.task.state !== 'done') throw new Error('worker runner did not complete the task');

  const failureTask = await request('/tasks', {
    method: 'POST',
    body: { project: 'WORK', title: 'Automatic worker failure', step: 'Fail and write back the blocker.' }
  });
  const failureRun = spawnSync(process.execPath, [
    'worker/index.mjs', 'run',
    '--ticket', failureTask.task.ticket,
    '--workspace', workspace,
    '--executor', process.execPath,
    '--executor-arg=tools/worker-executor-fixture.mjs',
    '--executor-arg=--fail',
    '--once',
    '--ttl', '10',
    '--heartbeat-seconds', '1',
    '--task-timeout', '10'
  ], {
    cwd: path.resolve('.'),
    env: runnerEnv,
    encoding: 'utf8',
    timeout: 15000
  });
  if (failureRun.status !== 1) throw new Error(`worker runner failure expected exit 1, got ${failureRun.status}`);
  const failureFinal = await request(`/tasks/${failureTask.task.ticket}`);
  if (failureFinal.task.state !== 'waiting' || failureFinal.task.lease_owner) throw new Error('worker runner failure was not written back');
  if (!failureFinal.task.events.some((event) => event.action === 'wait' && event.note.includes('Worker execution failed'))) throw new Error('worker runner failure event missing');

  const timeoutTask = await request('/tasks', {
    method: 'POST',
    body: { project: 'WORK', title: 'Automatic worker timeout', step: 'Terminate after the configured timeout.' }
  });
  const timeoutRun = spawnSync(process.execPath, [
    'worker/index.mjs', 'run',
    '--ticket', timeoutTask.task.ticket,
    '--workspace', workspace,
    '--executor', process.execPath,
    '--executor-arg=tools/worker-executor-fixture.mjs',
    '--executor-arg=--delay=3000',
    '--once',
    '--ttl', '10',
    '--heartbeat-seconds', '1',
    '--task-timeout', '1'
  ], {
    cwd: path.resolve('.'),
    env: runnerEnv,
    encoding: 'utf8',
    timeout: 15000
  });
  if (timeoutRun.status !== 1) throw new Error(`worker runner timeout expected exit 1, got ${timeoutRun.status}`);
  const timeoutFinal = await request(`/tasks/${timeoutTask.task.ticket}`);
  if (timeoutFinal.task.state !== 'waiting' || timeoutFinal.task.lease_owner) throw new Error('worker runner timeout was not written back');
  if (!timeoutFinal.task.events.some((event) => event.action === 'wait' && event.note.includes('timeout after 1s'))) throw new Error('worker runner timeout event missing');

  const final = await request(`/tasks/${ticket}`);
  const actions = final.task.events.map((event) => event.action);
  for (const action of ['lease_acquired', 'lease_released', 'lease_expired']) {
    if (!actions.includes(action)) throw new Error(`missing lease event ${action}`);
  }

  console.log(`worker integration passed: ${ticket}, lease recovery, CLI lifecycle, automatic success/failure/timeout, ${actions.length} events`);
} finally {
  server.kill();
  await waitForExit(server);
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
