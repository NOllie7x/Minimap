import { DatabaseSync } from 'node:sqlite';
import { createRepository } from '../server/repository.js';

const dbFile = process.argv[2];
const busyTimeoutMs = Number(process.argv[3] || 5000);
if (!dbFile) throw new Error('database path is required');

const database = new DatabaseSync(dbFile);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = ${busyTimeoutMs};
`);
const repository = createRepository({ database });
const transactions = new Map();
let holdingLock = false;

function loadTask(taskId) {
  const row = database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) throw new Error(`Task not found: ${taskId}`);
  return {
    ...row,
    ticket: `${row.project_prefix}-${row.project_number}`,
    blocked_by: row.blocked_by ?? null
  };
}

function loadAsk(askId) {
  const row = database.prepare('SELECT * FROM peer_asks WHERE id = ?').get(askId);
  if (!row) throw new Error(`Ask not found: ${askId}`);
  return {
    ...row,
    options: JSON.parse(row.options_json || '[]'),
    answer: row.answer_json ? JSON.parse(row.answer_json) : null
  };
}

function serializeError(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error),
    code: error?.code || null,
    status: error?.status || null,
    details: error?.details || null
  };
}

function insertOptionalEvent(uow, event) {
  if (event) repository.insertTaskEvent(uow, event);
}

function prepareTransaction(txId, payload) {
  const uow = repository.begin();
  if (payload.kind === 'updateTask') {
    const task = loadTask(payload.taskId);
    Object.assign(task, payload.patch || {});
    task.version = payload.nextVersion ?? payload.expectedVersion + 1;
    repository.updateTask(uow, task, payload.expectedVersion);
    insertOptionalEvent(uow, payload.event);
  } else if (payload.kind === 'updateActivity') {
    const task = loadTask(payload.taskId);
    task.current_step = payload.currentStep;
    task.dri = payload.dri ?? task.dri;
    task.version = payload.expectedVersion + 1;
    task.updated_at = payload.updatedAt;
    repository.updateTaskActivity(uow, task, payload.expectedVersion);
    insertOptionalEvent(uow, payload.event);
  } else if (payload.kind === 'claimLease') {
    const task = loadTask(payload.taskId);
    const expectedGeneration = payload.expectedGeneration ?? task.lease_generation ?? 0;
    Object.assign(task, {
      state: 'in_progress',
      version: payload.expectedVersion + 1,
      updated_at: payload.updatedAt,
      lease_owner: payload.owner,
      lease_expires_at: payload.expiresAt,
      lease_heartbeat_at: payload.heartbeatAt,
      lease_generation: expectedGeneration + 1,
      workspace: payload.workspace ?? null,
      branch: payload.branch ?? null
    });
    repository.claimLease(uow, task, payload.expectedVersion, expectedGeneration);
    insertOptionalEvent(uow, payload.event);
  } else if (payload.kind === 'renewLease') {
    const task = loadTask(payload.taskId);
    task.lease_heartbeat_at = payload.heartbeatAt;
    task.lease_expires_at = payload.expiresAt;
    repository.renewLease(uow, task, payload.expectedGeneration, payload.nowIso, payload.expectedVersion ?? null);
  } else if (payload.kind === 'releaseLease') {
    const task = loadTask(payload.taskId);
    task.updated_at = payload.updatedAt;
    repository.releaseLease(uow, task, payload.expectedVersion, payload.expectedOwner, payload.expectedGeneration);
  } else if (payload.kind === 'recoverLease') {
    const task = loadTask(payload.taskId);
    task.updated_at = payload.updatedAt;
    repository.recoverLease(
      uow,
      task,
      payload.expectedVersion,
      payload.expectedOwner,
      payload.expectedGeneration,
      payload.expectedExpiresAt,
      payload.recoveryNow
    );
    insertOptionalEvent(uow, payload.event);
  } else if (payload.kind === 'answerAsk') {
    const ask = loadAsk(payload.askId);
    const task = loadTask(payload.taskId);
    ask.answer = { value: payload.answer, note: payload.note || '' };
    ask.status = 'answered';
    ask.answered_at = payload.answeredAt;
    task.version = payload.expectedVersion + 1;
    task.updated_at = payload.answeredAt;
    repository.updateAsk(uow, ask, 'open');
    repository.updateTask(uow, task, payload.expectedVersion);
    insertOptionalEvent(uow, payload.event);
  } else if (payload.kind === 'idempotentProject') {
    repository.insertProject(uow, payload.project);
    repository.insertMembership(uow, payload.member);
    repository.insertIdempotency(uow, payload.actor, payload.key, payload.record);
  } else {
    throw new Error(`Unknown transaction kind: ${payload.kind}`);
  }
  transactions.set(txId, uow);
}

process.on('message', (message) => {
  const { id, command, payload = {} } = message || {};
  try {
    if (command === 'ping') {
      process.send({ id, ok: true });
      return;
    }
    if (command === 'prepare') {
      prepareTransaction(payload.txId, payload);
      process.send({ id, ok: true, ready: true });
      return;
    }
    if (command === 'run') {
      const uow = transactions.get(payload.txId);
      if (!uow) throw new Error(`Unknown transaction: ${payload.txId}`);
      process.send({ id, phase: 'started' });
      try {
        const outcome = uow.run();
        transactions.delete(payload.txId);
        process.send({ id, ok: true, outcome });
      } catch (error) {
        transactions.delete(payload.txId);
        process.send({ id, ok: false, error: serializeError(error) });
      }
      return;
    }
    if (command === 'holdLock') {
      database.exec('BEGIN IMMEDIATE');
      holdingLock = true;
      process.send({ id, ok: true, held: true });
      return;
    }
    if (command === 'releaseHold') {
      database.exec('COMMIT');
      holdingLock = false;
      process.send({ id, ok: true, released: true });
      return;
    }
    if (command === 'close') {
      if (holdingLock) {
        try { database.exec('ROLLBACK'); } catch { /* best effort */ }
        holdingLock = false;
      }
      database.close();
      process.send({ id, ok: true });
      setImmediate(() => process.exit(0));
      return;
    }
    throw new Error(`Unknown command: ${command}`);
  } catch (error) {
    process.send({ id, ok: false, error: serializeError(error) });
  }
});
