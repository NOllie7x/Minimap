import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function validLeaseGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function leaseLostError(message, code = 'LEASE_NOT_HELD') {
  return Object.assign(new Error(message), { code });
}

async function verifyCurrentLease(client, ticket, generation) {
  const mine = await client.getJson('/api/v1/leases/mine');
  const current = mine.items.find((item) => item.task?.ticket === ticket);
  return Boolean(
    current
    && current.lease
    && current.lease.owner === client.actor
    && current.lease.lease_generation === generation
  );
}

function failureDetails(stderr, stdout, fallback) {
  const text = `${stderr}\n${stdout}`.trim() || fallback;
  return text.slice(-4000);
}

function buildPrompt(task, context, workspace) {
  return `You are executing Minimap ticket ${task.ticket} in workspace ${workspace}.

Use the minimap MCP tools. Read ${task.ticket} before changing code. Work only on this ticket.
Record meaningful checkpoints with evidence. Run the relevant verification.
When verification passes, call minimap_done with the result and evidence.
If blocked on external input, use minimap_ask and then minimap_wait.
If the task is already complete, do not repeat the work.

Current handoff:
${context?.resume?.resume_summary || `${task.ticket} · ${task.title}\nNext step: ${task.current_step}`}
`;
}

async function terminateProcessTree(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.once('exit', resolve);
      killer.once('error', resolve);
    });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
}

async function latestTask(client, ticket) {
  try {
    return (await client.getJson(`/api/v1/tasks/${encodeURIComponent(ticket)}`)).task;
  } catch (error) {
    if (error.code === 'TASK_NOT_FOUND') return null;
    throw error;
  }
}

// A successful transition clears the lease before the executor process exits.
// Match the transition to this exact acquisition, never just the owner's name.
function finishedUnderLease(task, actor, generation) {
  if (!generation || task?.lease_owner || !['done', 'waiting', 'parked'].includes(task?.state)) return false;
  const changes = task.events?.filter(event => event.from_state !== event.to_state) ?? [];
  const [finish, claim] = changes;
  return finish?.actor === actor && finish.from_state === 'in_progress' && finish.to_state === task.state
    && claim?.action === 'lease_acquired' && claim.actor === actor
    && claim.context?.lease?.lease_generation === generation;
}

async function releaseIfHeld(client, task, leaseGeneration, note) {
  if (!task || task.state !== 'in_progress' || !task.lease_owner) return null;
  const payload = { expected_version: task.version, note };
  if (validLeaseGeneration(leaseGeneration)) payload.expected_lease_generation = leaseGeneration;
  try {
    return await client.postJson(`/api/v1/tasks/${encodeURIComponent(task.ticket)}/lease/release`, {
      ...payload
    });
  } catch (error) {
    if (['VERSION_CONFLICT', 'LEASE_NOT_HELD', 'LEASE_EXPIRED'].includes(error.code)) return null;
    throw error;
  }
}

async function recordFailure(client, task, ticker, reason, details, emit, leaseGeneration) {
  if (!task || task.state !== 'in_progress') return;
  const note = `Worker execution failed: ${reason}`;
  let current = task;
  try {
    const checkpoint = await client.postJson(`/api/v1/tasks/${encodeURIComponent(current.ticket)}/activity`, {
      action: 'checkpoint',
      expected_version: current.version,
      note,
      details: `${ticker}: ${details}`,
      links: []
    });
    current = checkpoint.task;
    const waiting = await client.postJson(`/api/v1/tasks/${encodeURIComponent(current.ticket)}/transitions`, {
      transition: 'wait',
      expected_version: current.version,
      waiting_on: 'Worker execution failed',
      note
    });
    emit('failed', { ticket: current.ticket, reason, state: waiting.task.state, version: waiting.task.version });
  } catch (error) {
    emit('failure_writeback_error', { ticket: task.ticket, code: error.code || 'WORKER_ERROR', message: error.message });
    await releaseIfHeld(client, await latestTask(client, task.ticket), leaseGeneration, `Failure writeback failed: ${reason}`);
  }
}

async function executeTask(client, claim, options, emit) {
  let currentTask = claim.task;
  let lease = claim.lease;
  const leaseGeneration = validLeaseGeneration(claim.leaseGeneration)
    ? claim.leaseGeneration
    : validLeaseGeneration(lease?.lease_generation) ? lease.lease_generation : null;
  const prompt = buildPrompt(currentTask, claim.context, options.workspace);
  const logDir = path.resolve(options.logDir || path.join(process.cwd(), 'var', 'worker'));
  await mkdir(logDir, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const logPath = path.join(logDir, `${currentTask.ticket}-${stamp}.log`);
  const stdoutChunks = [];
  const stderrChunks = [];
  let heartbeatError = null;
  let heartbeatInFlight = null;
  let leaseLost = false;
  let child;

  const childEnv = {
    ...process.env,
    MINIMAP_URL: client.baseUrl,
    MINIMAP_ACTOR: client.actor,
    MINIMAP_WORKER_TICKET: currentTask.ticket,
    MINIMAP_WORKER_WORKSPACE: options.workspace,
    MINIMAP_WORKER_BRANCH: currentTask.branch || '',
    MINIMAP_WORKER_TASK_VERSION: String(currentTask.version)
  };
  emit('executor_started', { ticket: currentTask.ticket, executor: options.executor, log_path: logPath });
  child = spawn(options.executor, options.executorArgs || [], {
    cwd: options.workspace,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32'
  });
  child.stdout.on('data', (chunk) => stdoutChunks.push(chunk.toString()));
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString()));
  options.control.child = child;
  child.stdin.end(prompt);

  async function heartbeatOnce() {
    try {
      const heartbeatPayload = { ttl_seconds: options.ttlSeconds };
      if (leaseGeneration !== null) heartbeatPayload.expected_lease_generation = leaseGeneration;
      const heartbeat = await client.postJson(`/api/v1/tasks/${encodeURIComponent(currentTask.ticket)}/lease/heartbeat`, heartbeatPayload);
      if (leaseGeneration !== null && heartbeat.lease?.lease_generation !== leaseGeneration) {
        throw leaseLostError('Heartbeat 返回的 lease_generation 与当前执行不一致');
      }
      currentTask = heartbeat.task;
      lease = heartbeat.lease;
      emit('heartbeat', { ticket: currentTask.ticket, version: currentTask.version, expires_at: lease.expires_at, lease_generation: leaseGeneration });
    } catch (error) {
      heartbeatError = error;
      if (error.code === 'LEASE_NOT_HELD' || error.code === 'LEASE_EXPIRED') {
        leaseLost = true;
        clearInterval(heartbeatTimer);
        await terminateProcessTree(child);
      } else {
        emit('heartbeat_error', { ticket: currentTask.ticket, code: error.code || 'WORKER_ERROR', message: error.message });
      }
    }
  }
  const heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight || options.control.stopping || heartbeatError || leaseLost || child.exitCode !== null) return;
    heartbeatInFlight = heartbeatOnce().finally(() => { heartbeatInFlight = null; });
  }, options.heartbeatSeconds * 1000);

  let timedOut = false;
  const timeout = setTimeout(async () => {
    timedOut = true;
    emit('timeout', { ticket: currentTask.ticket, seconds: options.taskTimeoutSeconds });
    await terminateProcessTree(child);
  }, options.taskTimeoutSeconds * 1000);

  const exit = await new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ code: 1, signal: null, error }));
  });
  clearTimeout(timeout);
  clearInterval(heartbeatTimer);
  options.control.child = null;
  await heartbeatInFlight;

  const stdout = stdoutChunks.join('');
  const stderr = stderrChunks.join('');
  await writeFile(logPath, `# ticket ${currentTask.ticket}\n# executor ${options.executor}\n# exit ${JSON.stringify(exit)}\n\n## stdout\n${stdout}\n\n## stderr\n${stderr}`, 'utf8');

  const finalTask = await latestTask(client, currentTask.ticket);
  if (leaseLost && !(heartbeatError.code === 'LEASE_NOT_HELD' && finishedUnderLease(finalTask, client.actor, leaseGeneration))) {
    emit('heartbeat_error', { ticket: currentTask.ticket, code: heartbeatError.code, message: heartbeatError.message });
    emit('lease_lost', { ticket: currentTask.ticket, code: heartbeatError.code });
    return { ok: false, task: finalTask, logPath, leaseLost: true };
  }
  if (finalTask && ['done', 'waiting', 'parked'].includes(finalTask.state)) {
    emit('completed', { ticket: finalTask.ticket, state: finalTask.state, version: finalTask.version, log_path: logPath });
    return { ok: true, task: finalTask, logPath };
  }

  if (options.control.stopping) {
    await releaseIfHeld(client, finalTask, leaseGeneration, 'Worker interrupted; lease released');
    emit('stopped', { ticket: currentTask.ticket, log_path: logPath });
    return { ok: false, stopped: true, task: finalTask, logPath };
  }

  let reason = timedOut ? `timeout after ${options.taskTimeoutSeconds}s` : `executor exited ${exit.code ?? exit.signal}`;
  if (heartbeatError) reason = `heartbeat failed: ${heartbeatError.message}`;
  await recordFailure(client, finalTask, currentTask.ticket, reason, failureDetails(stderr, stdout, exit.error?.message || 'no executor output'), emit, leaseGeneration);
  return { ok: false, task: await latestTask(client, currentTask.ticket), logPath, reason };
}

async function acquire(client, options) {
  const mine = await client.getJson('/api/v1/leases/mine');
  const existing = mine.items.find((item) => item.task.project_prefix === options.project) || mine.items[0];
  if (existing) {
    const rawGeneration = existing.lease?.lease_generation;
    if (rawGeneration !== undefined && !validLeaseGeneration(rawGeneration)) {
      throw leaseLostError('当前 Lease 包含非法 lease_generation');
    }
    const context = (await client.getJson(`/api/v1/tasks/${encodeURIComponent(existing.task.ticket)}/context-pack`, {
      version: 2,
      activity_limit: 10,
      request_limit: 20,
      dependency_depth: 1
    })).context;
    return {
      task: existing.task,
      lease: existing.lease,
      context,
      adopted: true,
      leaseGeneration: rawGeneration ?? null,
      replayed: false
    };
  }
  const claimPayload = {
    project: options.project || undefined,
    ticket: options.ticket || undefined,
    workspace: options.workspace,
    branch: options.branch,
    ttl_seconds: options.ttlSeconds
  };
  let claim;
  let replayed = false;
  if (typeof client.postJsonWithMeta === 'function') {
    const result = await client.postJsonWithMeta('/api/v1/leases/claim', claimPayload);
    claim = result.data;
    replayed = String(result.headers?.get?.('x-idempotent-replay') || '').toLowerCase() === 'true';
  } else {
    claim = await client.postJson('/api/v1/leases/claim', claimPayload);
  }
  if (!claim.task) return null;
  if (!claim.lease) throw leaseLostError('Claim 响应缺少有效 Lease');
  const rawGeneration = claim.lease.lease_generation;
  if (rawGeneration !== undefined && !validLeaseGeneration(rawGeneration)) {
    throw leaseLostError('Claim 返回了非法 lease_generation');
  }
  const leaseGeneration = rawGeneration ?? null;
  if (replayed) {
    if (leaseGeneration === null) {
      throw leaseLostError('历史幂等 Claim 响应缺少 lease_generation，拒绝启动执行器');
    }
    if (!(await verifyCurrentLease(client, claim.task.ticket, leaseGeneration))) {
      throw leaseLostError('幂等 Claim 对应的 Lease 当前已不再有效');
    }
  }
  const context = (await client.getJson(`/api/v1/tasks/${encodeURIComponent(claim.task.ticket)}/context-pack`, {
    version: 2,
    activity_limit: 10,
    request_limit: 20,
    dependency_depth: 1
  })).context;
  return { ...claim, context, adopted: false, leaseGeneration, replayed };
}

export async function runWorker(client, options, emit = (action, data) => console.log(JSON.stringify({ action, ...data }))) {
  let processed = 0;
  const control = { stopping: false, child: null };
  const stop = () => {
    control.stopping = true;
    if (control.child) terminateProcessTree(control.child).catch(() => {});
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    while (!control.stopping && processed < options.maxTasks) {
      const claim = await acquire(client, options);
      if (!claim) {
        emit('idle', { project: options.project || null, wait_seconds: options.pollSeconds });
        if (options.once) return { processed, idle: true };
        await sleep(options.pollSeconds * 1000);
        continue;
      }
      if (claim.leaseGeneration === null) {
        emit('lease_generation_unavailable', { ticket: claim.task.ticket, adopted: claim.adopted });
      }
      emit('claimed', { ticket: claim.task.ticket, version: claim.task.version, adopted: claim.adopted, lease_expires_at: claim.lease.expires_at, lease_generation: claim.leaseGeneration });
      const result = await executeTask(client, claim, { ...options, control }, emit);
      processed += 1;
      if (options.once) return { processed, result };
      if (!result.ok && !result.leaseLost && result.task?.state === 'in_progress') await releaseIfHeld(client, result.task, claim.leaseGeneration, 'Worker stopping after failure');
      if (!control.stopping) await sleep(options.pollSeconds * 1000);
    }
    return { processed, stopped: control.stopping };
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
