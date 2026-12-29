#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnWindowsJobProcess } from '../server/windows-job-runner.js';

const MAX_JOBS = 4;
const DEFAULT_JOBS = 2;
const TERMINATE_GRACE_MS = 3000;
const LOG_CLOSE_TIMEOUT_MS = 5000;
const RESULT_SCHEMA_VERSION = 1;
const VALID_STATUSES = new Set(['passed', 'failed', 'skipped', 'not_run']);

function nowIso() {
  return new Date().toISOString();
}

function elapsedMs(started) {
  return Number(process.hrtime.bigint() - started) / 1e6;
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function onceEvent(emitter, event) {
  return new Promise(resolve => emitter.once(event, (...args) => resolve(args)));
}

async function waitAtMost(promise, timeoutMs, timeoutValue) {
  let timer = null;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(timeoutValue), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runnerError(code, message) {
  return Object.assign(new Error(message), { code });
}

function digestValue(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function digestRegistry(manifest) {
  return digestValue(manifest.map(entry => ({
    id: entry.id,
    name: entry.name,
    script: entry.script,
    args: entry.args || [],
    cwd: entry.cwd || '.',
    timeoutMs: entry.timeoutMs,
    parallelizable: entry.parallelizable === true,
    env: entry.env || null,
    skipReason: entry.skipReason || null
  })));
}

function usageText() {
  return [
    'Usage: node tools/test-all.mjs [options]',
    '',
    'Options:',
    '  --mode=serial|parallel       Run mode (default: serial)',
    '  --mode serial|parallel       Same as --mode=<value>',
    '  --jobs=1..4                  Parallel job limit (parallel mode only)',
    '  --suite=<id>[,<id>...]       Select registered suite IDs; repeatable',
    '  --report=<path>              Write the structured JSON report',
    '  --help                       Show this help',
    '',
    'With no selection, every registered suite must run exactly once and pass.',
    'Partial runs explicitly list out-of-scope suites and never qualify as a',
    'complete regression record.'
  ].join('\n');
}

function takeOptionValue(argv, index, raw) {
  const equal = raw.indexOf('=');
  if (equal >= 0) {
    const value = raw.slice(equal + 1);
    if (!value) throw runnerError('EMPTY_OPTION_VALUE', `${raw.slice(0, equal)} cannot be empty`);
    return { value, nextIndex: index };
  }
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw runnerError('MISSING_OPTION_VALUE', `${raw} requires a value`);
  }
  return { value, nextIndex: index + 1 };
}

export function parseRunnerArgs(argv, {
  defaultMode = 'serial',
  defaultJobs = DEFAULT_JOBS,
  registry = []
} = {}) {
  let mode = defaultMode;
  let modeExplicit = false;
  let jobs = null;
  let reportPath = null;
  const selectors = [];
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--help' || raw === '-h') {
      help = true;
      continue;
    }
    const primary = raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (!['--mode', '--jobs', '--suite', '--report'].includes(primary)) {
      throw runnerError('UNKNOWN_ARGUMENT', `unknown argument: ${raw}`);
    }
    const taken = takeOptionValue(argv, index, raw);
    index = taken.nextIndex;
    if (primary === '--mode') {
      if (modeExplicit) throw runnerError('CONFLICTING_ARGUMENT', '--mode may be specified only once');
      if (!['serial', 'parallel'].includes(taken.value)) {
        throw runnerError('INVALID_MODE', `invalid mode: ${taken.value}`);
      }
      mode = taken.value;
      modeExplicit = true;
    } else if (primary === '--jobs') {
      if (jobs !== null) throw runnerError('CONFLICTING_ARGUMENT', '--jobs may be specified only once');
      if (!/^[1-9]\d*$/.test(taken.value)) {
        throw runnerError('INVALID_JOBS', `invalid jobs value: ${taken.value}`);
      }
      jobs = Number(taken.value);
      if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > MAX_JOBS) {
        throw runnerError('INVALID_JOBS', `--jobs must be between 1 and ${MAX_JOBS}`);
      }
    } else if (primary === '--report') {
      if (reportPath !== null) {
        throw runnerError('CONFLICTING_ARGUMENT', '--report may be specified only once');
      }
      reportPath = taken.value;
    } else {
      for (const item of taken.value.split(',')) {
        if (!item) throw runnerError('EMPTY_SELECTION', '--suite contains an empty ID');
        selectors.push(item);
      }
    }
  }

  if (help) return { help: true, mode, jobs, reportPath, selectors };
  if (mode === 'serial' && jobs !== null) {
    throw runnerError('CONFLICTING_ARGUMENT', '--jobs cannot be combined with serial mode');
  }
  if (new Set(selectors).size !== selectors.length) {
    throw runnerError('CONFLICTING_ARGUMENT', 'duplicate --suite selection');
  }
  if (selectors.length) {
    const known = new Set(registry.map(item => item.id));
    const unknown = selectors.filter(id => !known.has(id));
    if (unknown.length) {
      throw runnerError('UNKNOWN_SUITE', `unknown suite ID: ${unknown.join(', ')}`);
    }
  }
  const resolvedJobs = mode === 'parallel' ? (jobs ?? defaultJobs) : 1;
  if (!Number.isSafeInteger(resolvedJobs) || resolvedJobs < 1 || resolvedJobs > MAX_JOBS) {
    throw runnerError('INVALID_JOBS', `resolved jobs must be between 1 and ${MAX_JOBS}`);
  }
  return {
    help: false,
    mode,
    jobs: resolvedJobs,
    jobsExplicit: jobs !== null,
    reportPath,
    selectors
  };
}

export function validateRegistry(manifest, {
  cwd = process.cwd(),
  selectedIds = null
} = {}) {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    return {
      ok: false,
      errors: [runnerError('REGISTRY_EMPTY', 'test registry is empty')]
    };
  }
  const errors = [];
  const seen = new Set();
  const selected = selectedIds ? new Set(selectedIds) : null;
  for (const [index, item] of manifest.entries()) {
    const label = `registry[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(runnerError('REGISTRY_ENTRY_INVALID', `${label} must be an object`));
      continue;
    }
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(item.id)) {
      errors.push(runnerError('REGISTRY_ID_INVALID', `${label} has an invalid id`));
    } else if (seen.has(item.id)) {
      errors.push(runnerError('REGISTRY_DUPLICATE_ID', `duplicate suite id: ${item.id}`));
    } else {
      seen.add(item.id);
    }
    if (typeof item.name !== 'string' || !item.name.trim()) {
      errors.push(runnerError('REGISTRY_NAME_INVALID', `${item.id || label} has no name`));
    }
    if (typeof item.script !== 'string' || !item.script.trim()) {
      errors.push(runnerError('REGISTRY_SCRIPT_INVALID', `${item.id || label} has no script`));
      continue;
    }
    if (item.args !== undefined
        && (!Array.isArray(item.args) || item.args.some(arg => typeof arg !== 'string'))) {
      errors.push(runnerError('REGISTRY_ARGS_INVALID', `${item.id} args must be strings`));
    }
    if (item.cwd !== undefined && (typeof item.cwd !== 'string' || !item.cwd.trim())) {
      errors.push(runnerError('REGISTRY_CWD_INVALID', `${item.id} cwd must be non-empty`));
    }
    if (!Number.isSafeInteger(item.timeoutMs) || item.timeoutMs < 1) {
      errors.push(runnerError('REGISTRY_TIMEOUT_INVALID', `${item.id} timeoutMs must be a positive integer`));
    }
    if (item.parallelizable !== undefined && typeof item.parallelizable !== 'boolean') {
      errors.push(runnerError('REGISTRY_PARALLEL_FLAG_INVALID', `${item.id} parallelizable must be boolean`));
    }
    if (!selected || selected.has(item.id)) {
      const suiteCwd = path.resolve(cwd, item.cwd || '.');
      const suiteScript = path.resolve(suiteCwd, item.script);
      try {
        if (!statSync(suiteCwd).isDirectory()) {
          errors.push(runnerError('REGISTRY_CWD_MISSING', `${item.id} cwd is not a directory: ${suiteCwd}`));
        }
        if (!existsSync(suiteScript) || !statSync(suiteScript).isFile()) {
          errors.push(runnerError('REGISTRY_SCRIPT_MISSING', `${item.id} script is missing: ${suiteScript}`));
        }
      } catch (error) {
        errors.push(runnerError(
          error?.code === 'ENOENT' ? 'REGISTRY_SCRIPT_MISSING' : 'REGISTRY_PATH_UNREADABLE',
          `${item.id} path is unavailable: ${error.message}`
        ));
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function forwardSuiteOutput(readable, fileStream, terminalTarget, id, terminal, onError) {
  if (!readable) return;
  let buffered = '';
  readable.setEncoding('utf8');
  readable.on('data', chunk => {
    fileStream.write(chunk, 'utf8', error => {
      if (error) onError({ code: 'LOG_WRITE_FAILED', message: error.message });
    });
    if (!terminal) return;
    buffered += chunk;
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      terminalTarget(`[${id}] ${buffered.slice(0, newline + 1)}`);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
    }
  });
  readable.on('error', error => {
    onError({ code: 'SUITE_OUTPUT_READ_FAILED', message: error.message });
  });
  readable.on('end', () => {
    if (terminal && buffered) terminalTarget(`[${id}] ${buffered}\n`);
    buffered = '';
    if (!fileStream.writableEnded) fileStream.end();
  });
}

function activeUnixProcessGroup(pid) {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForUnixGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!activeUnixProcessGroup(pid)) return true;
    await sleep(50);
  }
  return !activeUnixProcessGroup(pid);
}

async function terminateUnixGroup(pid) {
  if (!pid) return { confirmed: false, reason: 'NO_PID' };
  if (!activeUnixProcessGroup(pid)) {
    return { confirmed: true, reason: 'GROUP_ALREADY_GONE' };
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      return { confirmed: false, reason: error?.code || 'SIGTERM_FAILED' };
    }
  }
  if (await waitForUnixGroupExit(pid, TERMINATE_GRACE_MS)) {
    return { confirmed: true, reason: 'SIGTERM_GROUP_STOPPED' };
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      return { confirmed: false, reason: error?.code || 'SIGKILL_FAILED' };
    }
  }
  const stopped = await waitForUnixGroupExit(pid, TERMINATE_GRACE_MS);
  return {
    confirmed: stopped,
    reason: stopped ? 'SIGKILL_GROUP_STOPPED' : 'PROCESS_GROUP_STILL_ACTIVE'
  };
}

async function waitForLogClose(stream, timeoutMs) {
  if (!stream || stream.closed) return true;
  const closed = await waitAtMost(
    onceEvent(stream, 'close').then(() => true),
    timeoutMs,
    false
  );
  return closed;
}

function createSuiteControl() {
  return {
    reason: null,
    kind: null,
    onCancel: null,
    stoppedByControl: false,
    cancel(kind, reason) {
      if (this.reason) return;
      this.kind = kind;
      this.reason = reason;
      this.onCancel?.();
    }
  };
}

export async function launchTestProcess(entry, args, suiteCwd, processDir) {
  const env = { ...process.env, ...(entry.env || {}) };
  if (process.platform === 'win32') {
    const handle = await spawnWindowsJobProcess({
      executable: process.execPath,
      args,
      env,
      cwd: suiteCwd,
      directory: processDir,
      startupTimeoutMs: 5000
    });
    const closed = onceEvent(handle.child, 'close');
    let stopPromise = null;
    const stop = () => {
      if (!stopPromise) stopPromise = handle.stop();
      return stopPromise;
    };
    return {
      kind: 'windows-job',
      child: handle.child,
      pid: handle.pid,
      exited: handle.exited,
      closed,
      stop,
      result: () => handle.result()
    };
  }

  const child = spawn(process.execPath, args, {
    cwd: suiteCwd,
    env,
    shell: false,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = onceEvent(child, 'close');
  let exitInfo = null;
  const exited = new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      exitInfo = value;
      resolve(value);
    };
    child.once('error', error => finish({ code: null, signal: null, error }));
    child.once('exit', (code, signal) => finish({ code, signal, error: null }));
  });
  await onceEvent(child, 'spawn');
  return {
    kind: 'unix-group',
    child,
    pid: child.pid,
    exited,
    closed,
    stop: async () => terminateUnixGroup(child.pid),
    result: () => exitInfo
  };
}

function baseSuiteResult(entry, order) {
  return {
    id: entry.id,
    name: entry.name,
    order,
    status: 'failed',
    completed: true,
    selected: true,
    exit_code: null,
    signal: null,
    failure_kind: null,
    failure_reason: null,
    started_at: null,
    ended_at: null,
    duration_ms: 0,
    timeout_ms: entry.timeoutMs,
    pid: null,
    timed_out: false,
    interrupted_by: null,
    process_result: null,
    logs: null,
    cleanup_events: [],
    cleanup_errors: []
  };
}

async function executeSuite(entry, context) {
  const {
    cwd, logDir, terminalOut, terminalErr, onFailure, control, launchProcessImpl
  } = context;
  const result = baseSuiteResult(entry, entry.order);
  const initialMono = process.hrtime.bigint();
  const suiteCwd = path.resolve(cwd, entry.cwd || '.');
  const suiteScript = path.resolve(suiteCwd, entry.script);
  const args = [suiteScript, ...(entry.args || [])];
  const stdoutFile = path.join(logDir, `${entry.id}.stdout.log`);
  const stderrFile = path.join(logDir, `${entry.id}.stderr.log`);
  const processDir = path.join(logDir, 'processes', entry.id);
  let stdoutStream = null;
  let stderrStream = null;
  let handle = null;
  let timeoutTimer = null;
  let startedMono = initialMono;
  let actualStarted = false;
  let exitObserved = false;
  let stopPromise = null;
  let primaryFailureSet = false;
  const cleanupErrors = result.cleanup_errors;
  const cleanupEvents = result.cleanup_events;

  const addCleanupError = error => {
    if (!error?.code) return;
    if (!cleanupErrors.some(item => item.code === error.code && item.message === error.message)) {
      cleanupErrors.push({ code: error.code, message: error.message || String(error) });
    }
  };

  const markFailure = (kind, reason) => {
    if (primaryFailureSet) return false;
    primaryFailureSet = true;
    result.failure_kind = kind;
    result.failure_reason = reason;
    onFailure?.({
      suiteId: entry.id,
      failureKind: kind,
      reason,
      discoveredAt: nowIso(),
      elapsedMs: round(elapsedMs(initialMono))
    });
    return true;
  };

  const requestStop = () => {
    if (!handle) return;
    control.stoppedByControl = true;
    if (!stopPromise) stopPromise = handle.stop();
  };
  control.onCancel = () => {
    if (!primaryFailureSet) {
      markFailure(control.kind || 'canceled', control.reason || 'suite canceled');
    }
    requestStop();
  };

  try {
    await mkdir(processDir, { recursive: true });
    const stdoutHandle = await open(stdoutFile, 'wx');
    const stderrHandle = await open(stderrFile, 'wx');
    stdoutStream = stdoutHandle.createWriteStream();
    stderrStream = stderrHandle.createWriteStream();
    stdoutStream.on('error', error => addCleanupError({
      code: 'LOG_WRITE_FAILED', message: error.message
    }));
    stderrStream.on('error', error => addCleanupError({
      code: 'LOG_WRITE_FAILED', message: error.message
    }));
    result.logs = { stdout: stdoutFile, stderr: stderrFile };
    result.started_at = nowIso();
    terminalOut(`[test-runner] START ${entry.id} ${entry.name} at=${result.started_at} timeout_ms=${entry.timeoutMs}\n`);

    handle = await launchProcessImpl(entry, args, suiteCwd, processDir);
    result.pid = handle.pid ?? null;
    forwardSuiteOutput(
      handle.child.stdout, stdoutStream, terminalOut, entry.id, context.terminal, addCleanupError
    );
    forwardSuiteOutput(
      handle.child.stderr, stderrStream, terminalErr, entry.id, context.terminal, addCleanupError
    );
    result.started_at = nowIso();
    startedMono = process.hrtime.bigint();
    actualStarted = true;
    handle.exited.then(() => { exitObserved = true; });

    timeoutTimer = setTimeout(() => {
      if (exitObserved || primaryFailureSet) return;
      result.timed_out = true;
      markFailure('timeout', `exceeded ${entry.timeoutMs} ms`);
      requestStop();
    }, entry.timeoutMs);
    if (control.reason) control.onCancel();

    const exit = await handle.exited;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    result.exit_code = Number.isInteger(exit?.code) ? exit.code : null;
    result.signal = exit?.signal || null;

    if (result.timed_out || control.reason) {
      const stopped = stopPromise ? await stopPromise : { confirmed: true, reason: 'ALREADY_EXITED' };
      if (!stopped?.confirmed) {
        addCleanupError({
          code: 'PROCESS_TREE_NOT_CONFIRMED',
          message: stopped?.reason || 'process tree stop was not confirmed'
        });
      }
    }

    if (handle.kind === 'windows-job') {
      result.process_result = handle.result();
      const acceptableResults = result.timed_out || control.reason
        ? new Set(['exited-confirmed', 'stopped-confirmed'])
        : new Set(['exited-confirmed']);
      if (!acceptableResults.has(result.process_result)) {
        addCleanupError({
          code: 'PROCESS_TREE_NOT_CONFIRMED',
          message: `Windows Job runner result: ${result.process_result || 'missing'}`
        });
      }
    } else if (activeUnixProcessGroup(handle.pid)) {
      const stopped = await handle.stop();
      if (stopped.confirmed) {
        cleanupEvents.push('remaining_process_group_stopped');
      } else {
        addCleanupError({
          code: 'PROCESS_TREE_NOT_CONFIRMED',
          message: stopped.reason || 'remaining process group could not be stopped'
        });
      }
    }

    const closed = await waitAtMost(
      handle.closed.then(() => true),
      LOG_CLOSE_TIMEOUT_MS,
      false
    );
    if (!closed) {
      addCleanupError({
        code: 'PROCESS_CLOSE_TIMEOUT',
        message: 'suite process close event was not observed'
      });
    }

    if (control.reason) result.interrupted_by = control.reason;
    if (!primaryFailureSet && control.reason) {
      markFailure(control.kind || 'canceled', control.reason);
    }
    if (!primaryFailureSet && result.exit_code !== null && result.exit_code !== 0) {
      markFailure('nonzero_exit', `exit code ${result.exit_code}`);
    }
    if (!primaryFailureSet && result.signal) {
      markFailure('signal_exit', `terminated by ${result.signal}`);
    }
  } catch (error) {
    if (!primaryFailureSet) {
      markFailure('startup_error', error?.message || 'failed to start suite');
    }
    if (handle) {
      const stopped = await (stopPromise || handle.stop());
      if (!stopped?.confirmed) {
        addCleanupError({
          code: 'PROCESS_TREE_NOT_CONFIRMED',
          message: stopped?.reason || 'failed startup cleanup was not confirmed'
        });
      }
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (stdoutStream && !stdoutStream.writableEnded) stdoutStream.end();
    if (stderrStream && !stderrStream.writableEnded) stderrStream.end();
    const closeTimeout = LOG_CLOSE_TIMEOUT_MS * (stdoutStream && stderrStream ? 2 : 1);
    const [stdoutClosed, stderrClosed] = await Promise.all([
      waitForLogClose(stdoutStream, closeTimeout),
      waitForLogClose(stderrStream, closeTimeout)
    ]);
    if (!stdoutClosed || !stderrClosed) {
      addCleanupError({
        code: 'LOG_STREAM_CLOSE_TIMEOUT',
        message: 'suite log stream did not close within the allowed window'
      });
      try { stdoutStream?.destroy(); } catch { /* best effort */ }
      try { stderrStream?.destroy(); } catch { /* best effort */ }
    }
    try {
      await rm(processDir, { recursive: true, force: true });
    } catch (error) {
      addCleanupError({ code: 'PROCESS_DIR_CLEANUP_FAILED', message: error.message });
    }
  }

  result.ended_at = nowIso();
  result.duration_ms = round(actualStarted ? elapsedMs(startedMono) : elapsedMs(initialMono));
  if (!primaryFailureSet && cleanupErrors.length) {
    markFailure('cleanup_error', cleanupErrors[0].message);
  }
  result.status = primaryFailureSet ? 'failed' : 'passed';
  result.completed = true;
  const reason = result.failure_kind || cleanupErrors[0]?.code || 'exit_zero';
  if (result.status === 'passed') {
    terminalOut(
      `[test-runner] PASS ${entry.id} exit=${result.exit_code ?? 0} signal=${result.signal ?? 'null'} `
      + `duration_ms=${result.duration_ms} started=${result.started_at} ended=${result.ended_at}\n`
    );
  } else {
    terminalOut(
      `[test-runner] FAIL ${entry.id} exit=${result.exit_code ?? 'null'} signal=${result.signal ?? 'null'} `
      + `duration_ms=${result.duration_ms} reason=${reason} started=${result.started_at} ended=${result.ended_at}\n`
    );
  }
  return result;
}

function skippedResult(entry, reason, order) {
  return {
    ...baseSuiteResult(entry, order),
    status: 'skipped',
    completed: false,
    failure_reason: reason,
    duration_ms: 0
  };
}

function notRunResult(entry, order, reason) {
  return {
    ...baseSuiteResult(entry, order),
    status: 'not_run',
    completed: false,
    failure_reason: reason,
    duration_ms: 0
  };
}

export function reconcileTestResults(manifest, selected, results, fullRun) {
  const selectedIds = new Set(selected.map(item => item.id));
  const countsById = new Map();
  const unknownResultIds = [];
  for (const result of results) {
    if (!selectedIds.has(result.id)) unknownResultIds.push(result.id);
    countsById.set(result.id, (countsById.get(result.id) || 0) + 1);
  }
  const duplicateResultIds = [...countsById.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);
  const missingResultIds = selected
    .map(item => item.id)
    .filter(id => !countsById.has(id));
  const invalidStatusIds = results
    .filter(result => !VALID_STATUSES.has(result.status))
    .map(result => result.id);
  const counts = {
    registered: manifest.length,
    selected: selected.length,
    out_of_scope: manifest.length - selected.length,
    passed: results.filter(item => item.status === 'passed').length,
    failed: results.filter(item => item.status === 'failed').length,
    skipped: results.filter(item => item.status === 'skipped').length,
    not_run: results.filter(item => item.status === 'not_run').length,
    completed: results.filter(item => item.completed).length
  };
  const errors = [];
  if (duplicateResultIds.length) {
    errors.push({ code: 'DUPLICATE_RESULT', ids: duplicateResultIds });
  }
  if (missingResultIds.length) {
    errors.push({ code: 'MISSING_RESULT', ids: missingResultIds });
  }
  if (unknownResultIds.length) {
    errors.push({ code: 'UNKNOWN_RESULT', ids: unknownResultIds });
  }
  if (invalidStatusIds.length) {
    errors.push({ code: 'UNKNOWN_RESULT_STATUS', ids: invalidStatusIds });
  }
  if (counts.selected !== counts.passed + counts.failed + counts.skipped + counts.not_run) {
    errors.push({ code: 'SELECTED_RECONCILIATION_FAILED' });
  }
  if (counts.completed !== counts.passed + counts.failed) {
    errors.push({ code: 'COMPLETED_RECONCILIATION_FAILED' });
  }
  if (counts.registered !== counts.selected + counts.out_of_scope) {
    errors.push({ code: 'REGISTERED_RECONCILIATION_FAILED' });
  }
  if (fullRun && results.length !== manifest.length) {
    errors.push({ code: 'FULL_RESULT_COUNT_MISMATCH' });
  }
  if (results.some(item => item.signal)) {
    errors.push({ code: 'SIGNAL_EXIT' });
  }
  if (results.some(item => item.cleanup_errors?.length)) {
    errors.push({ code: 'CLEANUP_FAILED' });
  }
  if (counts.skipped) errors.push({ code: 'SKIPPED_SUITE' });
  if (counts.not_run) errors.push({ code: 'NOT_RUN_SUITE' });
  if (counts.failed) errors.push({ code: 'FAILED_SUITE' });
  return {
    counts,
    duplicate_result_ids: duplicateResultIds,
    missing_result_ids: missingResultIds,
    unknown_result_ids: unknownResultIds,
    errors,
    complete_registry_run: fullRun,
    fully_successful: fullRun && errors.length === 0
  };
}

function computeOverlaps(runs) {
  const intervalRuns = runs.filter(item => Number.isFinite(item.start_offset_ms)
    && Number.isFinite(item.end_offset_ms));
  const pairs = [];
  for (let left = 0; left < intervalRuns.length; left += 1) {
    for (let right = left + 1; right < intervalRuns.length; right += 1) {
      const first = intervalRuns[left];
      const second = intervalRuns[right];
      const overlapMs = Math.min(first.end_offset_ms, second.end_offset_ms)
        - Math.max(first.start_offset_ms, second.start_offset_ms);
      if (overlapMs > 0) {
        pairs.push({
          first: first.id,
          second: second.id,
          overlap_ms: round(overlapMs)
        });
      }
    }
  }
  return pairs;
}

function chooseExitCode(reconciled, firstFailure, reportError, signal) {
  if (reportError) return 1;
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  if (!reconciled.errors.length) return 0;
  if (firstFailure?.failure_kind === 'timeout') return 124;
  if (firstFailure?.failure_kind === 'nonzero_exit'
      && Number.isInteger(firstFailure.exit_code)
      && firstFailure.exit_code > 0
      && firstFailure.exit_code <= 255) {
    return firstFailure.exit_code;
  }
  return 1;
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx'
    });
    renameSync(temporary, file);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

function createSignalReference() {
  return {
    value: null,
    listeners: new Set(),
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
    set(signal) {
      if (this.value) return;
      this.value = signal;
      for (const listener of this.listeners) listener(signal);
    }
  };
}

export async function runRegisteredTests({
  registry,
  argv = [],
  cwd = process.cwd(),
  defaultMode = 'serial',
  defaultJobs = DEFAULT_JOBS,
  terminal = true,
  output = process.stdout,
  errorOutput = process.stderr,
  signalRef = createSignalReference(),
  runnerEnvironment = null,
  launchProcessImpl = launchTestProcess
} = {}) {
  const terminalOut = line => { if (terminal) output.write(line); };
  const terminalErr = line => { if (terminal) errorOutput.write(line); };
  let parsed;
  try {
    parsed = parseRunnerArgs(argv, { defaultMode, defaultJobs, registry });
  } catch (error) {
    terminalErr(`[test-runner] ERROR ${error.code || 'INVALID_ARGUMENT'}: ${error.message}\n`);
    return { exit_code: 1, results: null, report_path: null };
  }
  if (parsed.help) {
    terminalOut(`${usageText()}\n`);
    return { exit_code: 0, results: null, report_path: null };
  }

  const fullRun = parsed.selectors.length === 0;
  const selectedIds = fullRun ? null : new Set(parsed.selectors);
  const validation = validateRegistry(registry, { cwd, selectedIds });
  if (!validation.ok) {
    for (const error of validation.errors) {
      terminalErr(`[test-runner] ERROR ${error.code}: ${error.message}\n`);
    }
    return { exit_code: 1, results: null, report_path: null };
  }

  const selectedOrder = new Map(
    (selectedIds ? registry.filter(item => selectedIds.has(item.id)) : registry)
      .map((item, index) => [item.id, index])
  );
  const selected = registry
    .map((item, registryIndex) => ({
      ...item,
      args: [...(item.args || [])],
      registryIndex,
      order: selectedOrder.get(item.id)
    }))
    .filter(item => item.order !== undefined)
    .sort((left, right) => left.order - right.order);
  const outOfScopeIds = registry
    .filter(item => !selectedIds || !selectedIds.has(item.id))
    .map(item => item.id);

  const runStartedMono = process.hrtime.bigint();
  const runStartedAt = nowIso();
  const runId = `run-${new Date().toISOString().replace(/[-:.TZ]/g, '')}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const explicitReport = parsed.reportPath
    ? path.resolve(cwd, parsed.reportPath)
    : null;
  const runLogDir = explicitReport
    ? path.join(
      path.dirname(explicitReport),
      `${path.basename(explicitReport).replace(/\.json$/i, '')}.logs`,
      runId
    )
    : path.join(os.tmpdir(), 'minimap-test-runner', runId);
  await mkdir(runLogDir, { recursive: true });
  const reportPath = explicitReport || path.join(runLogDir, 'summary.json');

  const results = [];
  const active = new Map();
  const pending = [...selected];
  let nextIndex = 0;
  let concurrencyPeak = 0;
  let stopDispatch = false;
  let cancelReason = null;
  let firstFailure = null;

  const failNow = failure => {
    if (firstFailure) return;
    firstFailure = {
      suite_id: failure.suiteId,
      failure_kind: failure.failureKind,
      failure_reason: failure.reason,
      discovered_at: failure.discoveredAt,
      elapsed_ms: failure.elapsedMs,
      exit_code: null
    };
  };

  const stopForInterrupt = signal => {
    stopDispatch = true;
    cancelReason = `runner_interrupted_${signal}`;
    for (const [id, running] of active) {
      if (id !== firstFailure?.suite_id) {
        running.control.cancel('interrupted', `runner received ${signal}`);
      }
    }
  };
  const unsubscribeSignal = signalRef.subscribe?.(stopForInterrupt) || null;
  if (signalRef.value) stopForInterrupt(signalRef.value);

  const dispatch = entry => {
    const control = createSuiteControl();
    const promise = executeSuite(entry, {
      cwd,
      logDir: runLogDir,
      terminal,
      output,
      errorOutput,
      terminalOut,
      terminalErr,
      control,
      launchProcessImpl,
      onFailure: failure => {
        failNow(failure);
        if (!stopDispatch) {
          stopDispatch = true;
          cancelReason = 'stopped_after_failure';
        }
        for (const [id, running] of active) {
          if (id !== entry.id && id !== failure.suiteId) {
            running.control.cancel('canceled', 'canceled after peer failure');
          }
        }
      }
    }).then(result => ({ entry, result }));
    active.set(entry.id, {
      promise,
      control,
      exclusive: !entry.parallelizable
    });
    concurrencyPeak = Math.max(concurrencyPeak, active.size);
  };

  try {
    while (nextIndex < pending.length || active.size > 0) {
      while (!stopDispatch && nextIndex < pending.length) {
        if (active.size >= parsed.jobs) break;
        const entry = pending[nextIndex];
        const exclusiveActive = [...active.values()].some(item => item.exclusive);
        if (entry.skipReason) {
          results.push(skippedResult(entry, entry.skipReason, entry.order));
          terminalOut(`[test-runner] SKIP ${entry.id} ${entry.skipReason}\n`);
          nextIndex += 1;
          continue;
        }
        if (!entry.parallelizable) {
          if (active.size > 0) break;
        } else if (exclusiveActive) {
          break;
        }
        nextIndex += 1;
        dispatch(entry);
      }

      if (active.size === 0) break;
      const settled = await Promise.race(
        [...active.entries()].map(([id, item]) =>
          item.promise.then(value => ({ id, value })))
      );
      active.delete(settled.id);
      const { entry, result } = settled.value;
      if (result.status === 'failed') {
        stopDispatch = true;
        cancelReason ||= 'stopped_after_failure';
      }
      if (firstFailure?.suite_id === entry.id) {
        firstFailure.exit_code = result.exit_code;
      }
      results.push(result);
    }

    while (nextIndex < pending.length) {
      const entry = pending[nextIndex];
      const reason = signalRef.value
        ? 'not_dispatched_after_interrupt'
        : cancelReason || 'not_dispatched_after_failure';
      results.push(notRunResult(entry, entry.order, reason));
      terminalOut(`[test-runner] NOT_RUN ${entry.id} ${reason}\n`);
      nextIndex += 1;
    }
  } finally {
    unsubscribeSignal?.();
  }

  results.sort((left, right) => left.order - right.order);
  const runEndedAt = nowIso();
  const runStartedWallMs = Date.parse(runStartedAt);
  for (const result of results) {
    result.registry_index = registry.findIndex(item => item.id === result.id);
    result.start_offset_ms = result.started_at
      ? round(Math.max(0, Date.parse(result.started_at) - runStartedWallMs))
      : null;
    result.end_offset_ms = result.ended_at
      ? round(Math.max(0, Date.parse(result.ended_at) - runStartedWallMs))
      : null;
  }

  const reconciled = reconcileTestResults(registry, selected, results, fullRun);
  const overlapPairs = computeOverlaps(results);
  const parallelizableById = new Map(registry.map(item => [item.id, item.parallelizable === true]));
  const exclusiveViolations = overlapPairs.filter(pair =>
    !parallelizableById.get(pair.first) || !parallelizableById.get(pair.second));
  if (exclusiveViolations.length) {
    reconciled.errors.push({ code: 'EXCLUSIVE_OVERLAP', pairs: exclusiveViolations });
    reconciled.fully_successful = false;
  }

  const slowest = [...results]
    .filter(item => Number.isFinite(item.duration_ms))
    .sort((left, right) => right.duration_ms - left.duration_ms)
    .slice(0, 5)
    .map(item => ({
      id: item.id,
      name: item.name,
      duration_ms: item.duration_ms
    }));
  const wallTimeMs = round(elapsedMs(runStartedMono));
  const sumSuiteDurationMs = round(results.reduce(
    (sum, item) => sum + (item.duration_ms || 0), 0
  ));
  const report = {
    schema_version: RESULT_SCHEMA_VERSION,
    run_id: runId,
    runner: 'minimap-test-runner',
    argv: [...argv],
    mode: parsed.mode,
    jobs_requested: parsed.jobs,
    concurrency_limit: parsed.jobs,
    concurrency_peak: concurrencyPeak,
    cwd,
    commit: runnerEnvironment?.commit ?? null,
    registry_sha256: digestRegistry(registry),
    registry_count: registry.length,
    parallelizable_ids: registry
      .filter(item => item.parallelizable === true)
      .map(item => item.id),
    environment_sha256: runnerEnvironment
      ? digestValue(runnerEnvironment) : null,
    environment: runnerEnvironment || {
      node: process.version,
      platform: process.platform,
      release: os.release(),
      arch: process.arch
    },
    started_at: runStartedAt,
    ended_at: runEndedAt,
    wall_time_ms: wallTimeMs,
    sum_suite_duration_ms: sumSuiteDurationMs,
    timing_overhead_ms: round(wallTimeMs - sumSuiteDurationMs),
    first_failure: firstFailure,
    slowest,
    overlaps: overlapPairs,
    scope: {
      selected_ids: selected.map(item => item.id),
      out_of_scope_ids: outOfScopeIds,
      out_of_scope_count: outOfScopeIds.length
    },
    counts: reconciled.counts,
    reconciliation: {
      duplicate_result_ids: reconciled.duplicate_result_ids,
      missing_result_ids: reconciled.missing_result_ids,
      unknown_result_ids: reconciled.unknown_result_ids,
      complete_registry_run: reconciled.complete_registry_run,
      fully_successful: reconciled.fully_successful,
      errors: reconciled.errors
    },
    runs: results,
    logs: {
      directory: runLogDir
    },
    report_path: reportPath,
    exit_code: chooseExitCode(reconciled, firstFailure, null, signalRef.value)
  };

  let reportError = null;
  try {
    writeJsonAtomic(reportPath, report);
  } catch (error) {
    reportError = error;
    reconciled.fully_successful = false;
    reconciled.errors.push({ code: 'REPORT_WRITE_FAILED', message: error.message });
    terminalErr(`[test-runner] ERROR REPORT_WRITE_FAILED: ${error.message}\n`);
  }
  const exitCode = chooseExitCode(reconciled, firstFailure, reportError, signalRef.value);

  terminalOut([
    '',
    '[test-runner] SUMMARY',
    `  result=${exitCode === 0 ? 'passed' : 'failed'} mode=${parsed.mode} jobs=${parsed.jobs} peak=${concurrencyPeak}`,
    `  registered=${reconciled.counts.registered} selected=${reconciled.counts.selected} out_of_scope=${reconciled.counts.out_of_scope}`,
    `  passed=${reconciled.counts.passed} failed=${reconciled.counts.failed} skipped=${reconciled.counts.skipped} not_run=${reconciled.counts.not_run} completed=${reconciled.counts.completed}`,
    `  wall_time_ms=${wallTimeMs} sum_suite_duration_ms=${sumSuiteDurationMs} timing_overhead_ms=${round(wallTimeMs - sumSuiteDurationMs)}`,
    `  slowest=${slowest[0] ? `${slowest[0].id}(${slowest[0].duration_ms}ms)` : 'none'}`,
    `  first_failure=${firstFailure ? `${firstFailure.suite_id}@${firstFailure.elapsed_ms}ms/${firstFailure.failure_kind}` : 'none'}`,
    `  report=${reportPath}${reportError ? ' (write failed)' : ''}`,
    `  complete_registry_run=${reconciled.complete_registry_run} fully_successful=${reconciled.fully_successful}`,
    reconciled.errors.length
      ? `  errors=${reconciled.errors.map(item => item.code).join(',')}`
      : '  errors=none',
    ''
  ].join('\n'));

  return {
    exit_code: exitCode,
    results: report,
    report_path: reportPath
  };
}

export async function runTestManifestCli({
  registry,
  argv = process.argv.slice(2),
  defaultMode = 'serial',
  defaultJobs = DEFAULT_JOBS,
  runnerEnvironment = null
}) {
  const signalRef = createSignalReference();
  const onSigint = () => signalRef.set('SIGINT');
  const onSigterm = () => signalRef.set('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    const outcome = await runRegisteredTests({
      registry,
      argv,
      defaultMode,
      defaultJobs,
      signalRef,
      runnerEnvironment
    });
    return outcome.exit_code;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

export const runnerConstants = Object.freeze({
  schemaVersion: RESULT_SCHEMA_VERSION,
  defaultJobs: DEFAULT_JOBS,
  maxJobs: MAX_JOBS
});
