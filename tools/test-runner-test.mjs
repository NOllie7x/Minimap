#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import net from 'node:net';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  reconcileTestResults
} from './test-runner.mjs';
import {
  createEvidenceRecord, evaluateReuse
} from './test-evidence.mjs';

const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-test-runner-selftest-'));
const fixtureCli = path.resolve('tools/test-runner-fixture-cli.mjs');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function parseReport(file) {
  assert.equal(existsSync(file), true, `missing runner report: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function runFixture(scenario, args = [], {
  env = {},
  reportName = `${scenario}.json`
} = {}) {
  const report = path.join(ROOT, reportName);
  const result = spawnSync(process.execPath, [
    fixtureCli,
    scenario,
    ...args,
    `--report=${report}`
  ], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024
  });
  return {
    ...result,
    reportPath: report,
    report: existsSync(report) && !result.error ? parseReport(report) : null
  };
}

function runPreflight(scenario, args) {
  return spawnSync(process.execPath, [
    fixtureCli,
    scenario,
    ...args
  ], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  });
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function canBind(port) {
  return await new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(error => resolve(!error));
    });
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForProcessExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(50);
  }
  return !isAlive(pid);
}

async function assertManagedResourcesReleased(label, fixtureDirectory, report) {
  const readyFile = path.join(fixtureDirectory, 'ready.json');
  assert.equal(existsSync(readyFile), true, `${label}: fixture did not become ready`);
  const ready = JSON.parse(readFileSync(readyFile, 'utf8'));
  const heartbeatBefore = readFileSync(ready.heartbeat_file, 'utf8');
  await sleep(250);
  assert.equal(
    readFileSync(ready.heartbeat_file, 'utf8'),
    heartbeatBefore,
    `${label}: descendant heartbeat continued`
  );
  assert.equal(await waitForProcessExit(ready.parent_pid), true, `${label}: suite root remains`);
  assert.equal(await waitForProcessExit(ready.child_pid), true, `${label}: descendant remains`);
  assert.equal(await canBind(ready.port), true, `${label}: timeout port could not be rebound`);

  const databaseFile = path.join(fixtureDirectory, 'handles.db');
  const database = new DatabaseSync(databaseFile);
  try {
    database.exec('BEGIN IMMEDIATE; INSERT INTO held(value) VALUES (\'released\'); COMMIT;');
  } finally {
    database.close();
  }
  rmSync(fixtureDirectory, { recursive: true, force: true });
  assert.equal(existsSync(fixtureDirectory), false, `${label}: fixture directory remains`);
  assert.deepEqual(report.runs[0].cleanup_errors, [], `${label}: unexpected cleanup errors`);
}

async function cleanupCase() {
  const fixtureDirectory = path.join(ROOT, 'timeout-fixture');
  mkdirSync(fixtureDirectory, { recursive: true });
  const sentinelDirectory = path.join(ROOT, 'sentinel');
  mkdirSync(sentinelDirectory, { recursive: true });
  const sentinelFile = path.join(sentinelDirectory, 'sentinel.txt');
  writeFileSync(sentinelFile, 'unrelated sentinel\n', 'utf8');
  const sentinelBefore = digest(sentinelFile);
  const sentinel = spawn(process.execPath, [
    '-e', 'setInterval(() => {}, 1000)'
  ], {
    cwd: sentinelDirectory,
    stdio: 'ignore',
    windowsHide: true
  });
  try {
    await sleep(100);
    assert.equal(isAlive(sentinel.pid), true, 'unrelated sentinel did not start');
    const port = await freePort();
    const result = runFixture('timeout', ['--mode=serial'], {
      reportName: 'timeout.json',
      env: {
        MINIMAP_FIXTURE_DIR: fixtureDirectory,
        MINIMAP_FIXTURE_PORT: String(port)
      }
    });
    assert.equal(result.status, 124, result.stderr);
    assert.equal(result.report.first_failure.suite_id, 'A');
    assert.equal(result.report.first_failure.failure_kind, 'timeout');
    assert.equal(result.report.counts.failed, 1);
    assert.equal(result.report.counts.not_run, 1);
    assert.equal(result.report.runs[0].timed_out, true);
    assert.equal(result.report.runs[1].status, 'not_run');
    await assertManagedResourcesReleased('timeout', fixtureDirectory, result.report);
    assert.equal(isAlive(sentinel.pid), true, 'runner terminated unrelated sentinel');
    assert.equal(digest(sentinelFile), sentinelBefore, 'runner modified unrelated sentinel');
  } finally {
    if (isAlive(sentinel.pid)) {
      sentinel.kill();
      await waitForProcessExit(sentinel.pid);
    }
  }
}

async function interruptCase() {
  const fixtureDirectory = path.join(ROOT, 'interrupt-fixture');
  mkdirSync(fixtureDirectory, { recursive: true });
  const port = await freePort();
  const result = runFixture('interrupt', ['--mode=serial'], {
    reportName: 'interrupt.json',
    env: {
      MINIMAP_FIXTURE_DIR: fixtureDirectory,
      MINIMAP_FIXTURE_PORT: String(port)
    }
  });
  assert.equal(result.status, 143, result.stderr);
  assert.equal(result.report.first_failure.suite_id, 'A');
  assert.equal(result.report.first_failure.failure_kind, 'interrupted');
  assert.equal(result.report.runs[1].status, 'not_run');
  assert.equal(result.report.runs[1].failure_reason, 'not_dispatched_after_interrupt');
  await assertManagedResourcesReleased('interrupt', fixtureDirectory, result.report);
}

async function main() {
  {
    const result = runFixture('success', ['--mode=serial']);
    assert.equal(result.status, 0, result.stderr);
    const report = result.report;
    assert.equal(report.mode, 'serial');
    assert.equal(report.concurrency_limit, 1);
    assert.equal(report.concurrency_peak, 1);
    assert.deepEqual(report.counts, {
      registered: 2,
      selected: 2,
      out_of_scope: 0,
      passed: 2,
      failed: 0,
      skipped: 0,
      not_run: 0,
      completed: 2
    });
    assert.equal(report.reconciliation.complete_registry_run, true);
    assert.equal(report.reconciliation.fully_successful, true);
    assert.deepEqual(report.reconciliation.errors, []);
    assert.equal(report.first_failure, null);
    assert.equal(report.runs.every(item => item.status === 'passed'), true);
    assert.equal(report.runs.every(item => item.logs?.stdout && existsSync(item.logs.stdout)), true);
    assert.equal(report.runs.every(item => item.logs?.stderr && existsSync(item.logs.stderr)), true);
    assert.match(readFileSync(report.runs[0].logs.stdout, 'utf8'), /fixture pass:A/);
    assert.match(readFileSync(report.runs[1].logs.stdout, 'utf8'), /fixture pass:B/);
    assert.equal(report.wall_time_ms > 0, true);
    assert.equal(report.sum_suite_duration_ms > 0, true);
    assert.equal(report.slowest.length, 2);
    const evidence = createEvidenceRecord(report, {
      executedBy: 'runner fixture',
      command: 'fixture success',
      reason: 'same-version comparison'
    });
    const current = {
      commit: report.commit,
      git: report.environment.git,
      registry_sha256: report.registry_sha256,
      config_sha256: report.environment.config_sha256,
      runtime: report.environment.runtime,
      environment_sha256: report.environment_sha256,
      execution: {
        mode: report.mode,
        jobs_requested: report.jobs_requested,
        selected_ids: report.scope.selected_ids
      }
    };
    assert.equal(evaluateReuse(evidence, current).reusable, true);
    const registryChanged = evaluateReuse(evidence, {
      ...current,
      registry_sha256: 'f'.repeat(64)
    });
    assert.equal(registryChanged.reusable, false);
    assert.equal(registryChanged.reasons.some(item => item.code === 'REGISTRY_CHANGED'), true);
    const environmentChanged = evaluateReuse(evidence, {
      ...current,
      runtime: { ...current.runtime, node: 'v0.0.0' }
    });
    assert.equal(environmentChanged.reasons.some(item => item.code === 'NODE_CHANGED'), true);
    console.log('ok: runner serial full pass, timing, logs, structured summary and stale-evidence rejection');
  }

  {
    const result = runFixture('exit7', ['--mode=serial']);
    assert.equal(result.status, 7, result.stderr);
    const report = result.report;
    assert.equal(report.counts.passed, 1);
    assert.equal(report.counts.failed, 1);
    assert.equal(report.counts.not_run, 1);
    assert.equal(report.counts.completed, 2);
    assert.deepEqual(report.runs.map(item => item.status), ['passed', 'failed', 'not_run']);
    assert.equal(report.runs[1].exit_code, 7);
    assert.equal(report.runs[1].failure_kind, 'nonzero_exit');
    assert.equal(report.runs[2].logs, null);
    assert.equal(report.first_failure.suite_id, 'B');
    assert.equal(report.first_failure.failure_kind, 'nonzero_exit');
    assert.equal(report.first_failure.exit_code, 7);
    assert.equal(Number.isFinite(report.first_failure.elapsed_ms), true);
    assert.equal(report.reconciliation.errors.some(item => item.code === 'FAILED_SUITE'), true);
    assert.equal(report.reconciliation.errors.some(item => item.code === 'NOT_RUN_SUITE'), true);
    console.log('ok: nonzero exit propagates, stops dispatch and preserves first cause');
  }

  {
    const result = runFixture('startup-error', ['--mode=serial']);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.report.first_failure.failure_kind, 'startup_error');
    assert.equal(result.report.counts.failed, 1);
    assert.equal(result.report.counts.not_run, 1);
    assert.equal(result.report.runs[1].status, 'not_run');
    console.log('ok: startup error is classified as failure and later suite is not run');
  }

  {
    const result = runFixture('signal-exit', ['--mode=serial']);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.report.first_failure.failure_kind, 'signal_exit');
    assert.equal(result.report.runs[0].signal, 'SIGTERM');
    assert.equal(result.report.reconciliation.errors.some(item => item.code === 'SIGNAL_EXIT'), true);
    console.log('ok: signal result is never treated as success');
  }

  {
    const result = runFixture('skip-fail', ['--mode=serial']);
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(result.report.runs.map(item => item.status), ['skipped', 'failed', 'not_run']);
    assert.equal(result.report.counts.skipped, 1);
    assert.equal(result.report.counts.failed, 1);
    assert.equal(result.report.counts.not_run, 1);
    assert.equal(
      result.report.reconciliation.errors.some(item => item.code === 'SKIPPED_SUITE'),
      true
    );
    console.log('ok: skipped and undispatched suites are reported separately');
  }

  {
    const result = runFixture('success', ['--suite=A']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.report.counts.selected, 1);
    assert.equal(result.report.counts.out_of_scope, 1);
    assert.deepEqual(result.report.scope.out_of_scope_ids, ['B']);
    assert.equal(result.report.reconciliation.complete_registry_run, false);
    assert.equal(result.report.reconciliation.fully_successful, false);
    assert.throws(
      () => createEvidenceRecord(result.report, { executedBy: 'fixture' }),
      { code: 'EVIDENCE_REPORT_NOT_REUSABLE' }
    );
    console.log('ok: partial selection exposes out-of-scope IDs and cannot be a full record');
  }

  {
    const result = runFixture('parallel', ['--mode=parallel', '--jobs=2']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.report.mode, 'parallel');
    assert.equal(result.report.concurrency_limit, 2);
    assert.equal(result.report.concurrency_peak, 2);
    assert.equal(result.report.overlaps.some(item =>
      item.first === 'A' && item.second === 'B'), true);
    assert.equal(result.report.overlaps.some(item => item.first === 'C' || item.second === 'C'), false);
    assert.equal(result.report.overlaps.some(item => item.first === 'D' || item.second === 'D'), false);
    assert.equal(result.report.reconciliation.errors.some(item =>
      item.code === 'EXCLUSIVE_OVERLAP'), false);
    console.log('ok: whitelist tasks overlap, job limit holds and exclusive barriers do not overlap');
  }

  {
    const result = runFixture('parallel-fail', ['--mode=parallel', '--jobs=2']);
    assert.equal(result.status, 7, result.stderr);
    assert.equal(result.report.counts.passed, 0);
    assert.equal(result.report.counts.failed, 2);
    assert.equal(result.report.counts.not_run, 1);
    assert.equal(result.report.runs[0].status, 'failed');
    assert.equal(result.report.runs[0].failure_kind, 'canceled');
    assert.equal(result.report.runs[1].status, 'failed');
    assert.equal(result.report.runs[1].failure_kind, 'nonzero_exit');
    assert.equal(result.report.runs[2].status, 'not_run');
    assert.equal(result.report.first_failure.suite_id, 'B');
    assert.equal(result.report.overlaps.some(item =>
      item.first === 'A' && item.second === 'B'), true);
    console.log('ok: parallel first failure cancels an active peer and never dispatches later suites');
  }

  {
    const empty = runPreflight('empty', []);
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /REGISTRY_EMPTY/);
    const duplicate = runPreflight('duplicate', []);
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /REGISTRY_DUPLICATE_ID/);
    const missing = runPreflight('missing', []);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /REGISTRY_SCRIPT_MISSING/);
    const unknown = runPreflight('success', ['--suite=Z']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /UNKNOWN_SUITE/);
    const emptySelection = runPreflight('success', ['--suite=']);
    assert.equal(emptySelection.status, 1);
    assert.match(emptySelection.stderr, /EMPTY_OPTION_VALUE/);
    const conflict = runPreflight('success', ['--mode=serial', '--jobs=2']);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /CONFLICTING_ARGUMENT/);
    const badJobs = runPreflight('success', ['--mode=parallel', '--jobs=0']);
    assert.equal(badJobs.status, 1);
    assert.match(badJobs.stderr, /INVALID_JOBS/);
    console.log('ok: empty, duplicate, missing, unknown and conflicting options fail before launch');
  }

  {
    const reportDirectory = path.join(ROOT, 'report-is-directory');
    mkdirSync(reportDirectory, { recursive: true });
    const result = runFixture('success', ['--mode=serial'], {
      reportName: 'will-not-exist.json'
    });
    assert.equal(result.status, 0);
    const failedWrite = runPreflight(
      'success',
      ['--report', reportDirectory]
    );
    assert.equal(failedWrite.status, 1);
    assert.match(failedWrite.stderr, /REPORT_WRITE_FAILED/);
    assert.match(failedWrite.stdout, /fully_successful=false/);
    console.log('ok: report write failure turns an otherwise passing run nonzero');
  }

  await cleanupCase();
  console.log('ok: timeout kills owned process tree, releases port, SQLite/WAL and temp files');
  await interruptCase();
  console.log('ok: controlled interruption cancels owned process tree and never dispatches later suites');

  {
    const manifest = [
      { id: 'A', name: 'A', script: 'a.mjs', args: [], cwd: '.', timeoutMs: 1000 },
      { id: 'B', name: 'B', script: 'b.mjs', args: [], cwd: '.', timeoutMs: 1000 }
    ];
    const selected = [...manifest];
    const reconciled = reconcileTestResults(manifest, selected, [
      { id: 'A', status: 'mystery', completed: true },
      { id: 'A', status: 'passed', completed: true },
      { id: 'X', status: 'passed', completed: true, signal: 'SIGTERM' }
    ], true);
    const codes = new Set(reconciled.errors.map(item => item.code));
    assert.equal(codes.has('DUPLICATE_RESULT'), true);
    assert.equal(codes.has('UNKNOWN_RESULT'), true);
    assert.equal(codes.has('UNKNOWN_RESULT_STATUS'), true);
    assert.equal(codes.has('MISSING_RESULT'), true);
    assert.equal(codes.has('SIGNAL_EXIT'), true);
    assert.equal(reconciled.fully_successful, false);
    console.log('ok: reconciliation rejects duplicate, missing, unknown and invalid result records');
  }

  console.log('Test runner self-tests passed');
}

try {
  await main();
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
