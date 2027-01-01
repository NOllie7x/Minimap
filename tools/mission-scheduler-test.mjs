import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  createWorktreeFixture, deterministicVerifier, planV2, workstream
} from './worktree-test-fixture.mjs';
import { createMissionScheduler } from '../server/mission-scheduler.js';
import {
  createRunSupervisor, evaluateRunSchedulerActivation
} from '../server/run-supervisor.js';
import { createControllableClock } from './controllable-clock.mjs';
import { createRuntimeError } from '../server/runtime-errors.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import { createRepository } from '../server/repository.js';
import {
  createRunFixture, workstream as lifecycleWorkstream
} from './run-lifecycle-fixture.mjs';
import {
  createMissionGovernanceService, createTrustedMissionContext
} from '../server/mission-governance-service.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import {
  providerRateLimitDecisions, providerRateLimitWaitingState,
  readProviderRateLimitState
} from '../server/provider-rate-limit-state.js';
import {
  createProviderRateLimitObservation, readProviderRateLimitObservation
} from '../server/provider-rate-limit-observation.js';
import { createDispatchControl } from '../server/dispatch-control.js';
import {
  baseBudget, baseCapabilities, basePermission, completeSupportedStatuses,
  createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';
import { productionAdapters } from '../server/runtime-adapter-registry.js';

function row(setup, sql, ...params) {
  return setup.database.prepare(sql).get(...params);
}

function rows(setup, sql, ...params) {
  return setup.database.prepare(sql).all(...params);
}

function gate() {
  let resolve;
  const promise = new Promise(resolver => { resolve = resolver; });
  return { promise, open: () => resolve() };
}

async function withDeadline(promise, label, timeoutMs = 120000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForCondition(read, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function runWorkers(entries) {
  const workers = entries.map(entry => new Worker(
    new URL('./mission-scheduler-claim-worker.mjs', import.meta.url),
    { workerData: entry }
  ));
  try {
    return await new Promise((resolve, reject) => {
      const results = new Array(workers.length);
      let ready = 0;
      let completed = 0;
      let released = false;
      let settled = false;
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(results);
      };
      const timer = setTimeout(() => {
        finish(new Error('scheduler claim workers timed out at barrier'));
      }, 30000);
      workers.forEach((worker, index) => {
        worker.on('message', message => {
          if (message?.type === 'ready') {
            ready += 1;
            if (ready === workers.length) {
              released = true;
              for (const target of workers) target.postMessage({ type: 'go' });
            }
            return;
          }
          if (message?.type === 'result' && released) {
            results[index] = message.result;
            completed += 1;
            if (completed === workers.length) finish();
          }
        });
        worker.once('error', error => finish(error));
        worker.once('exit', code => {
          if (!settled && code !== 0) {
            finish(new Error(`scheduler claim worker exited with ${code}`));
          }
        });
      });
    });
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

function createAutomation(setup, {
  actor = `scheduler-${setup.name}`, leaseTtlSeconds = 30,
  supervisorOptions = {}, schedulerOptions = {}
} = {}) {
  const scheduler = createMissionScheduler({
    repository: setup.repository,
    lifecycle: setup.lifecycle,
    launcher: setup.launcher,
    clock: setup.clock,
    actor,
    leaseTtlSeconds,
    ...schedulerOptions
  });
  const supervisor = createRunSupervisor({
    scheduler,
    worktreeManager: setup.manager,
    integrationManager: setup.integration,
    runRecoveryService: setup.recovery,
    ...supervisorOptions
  });
  return { scheduler, supervisor };
}

async function runAndDrain(supervisor, scheduler, recover = false) {
  const cycle = await supervisor.runOnce({ recover });
  await scheduler.waitForIdle();
  return cycle;
}

function claimReceiptCount(setup) {
  return row(setup, `SELECT count(*) AS n FROM execution_commands
    WHERE project_id=? AND mission_id=? AND operation='claim'`,
  setup.projectId, setup.missionId).n;
}

function leaseClaimedEventCount(setup) {
  return row(setup, `SELECT count(*) AS n FROM run_events
    WHERE project_id=? AND mission_id=? AND type='run.lease_claimed'`,
  setup.projectId, setup.missionId).n;
}

async function prepareTwoQueued(setup, { aParallelizable, bParallelizable }) {
  const tasks = setup.tasks;
  const taskA = tasks.find(task => task.workstreamKey === 'A');
  const taskB = tasks.find(task => task.workstreamKey === 'B');
  assert.ok(taskA && taskB, 'two-workstream fixture must materialize A and B');
  taskA.parallelizable = aParallelizable;
  taskB.parallelizable = bParallelizable;
  const runA = await setup.createRun(taskA);
  const runB = await setup.createRun(taskB);
  const preparedA = await setup.prepareRun(runA);
  const preparedB = await setup.prepareRun(runB);
  await setup.enqueueRun(runA, preparedA.version);
  await setup.enqueueRun(runB, preparedB.version);
  return { taskA, taskB, runA, runB };
}

async function releaseClaimed(setup, runId, generation, key) {
  return setup.repository.releaseRunLease({
    projectId: setup.projectId,
    missionId: setup.missionId,
    runId,
    actor: 'worker',
    expectedGeneration: generation,
    idempotencyKey: key,
    requestId: `request-${key}`
  });
}

async function configureFixture({
  name, maxParallel, aParallelizable = true, bParallelizable = true
}) {
  return createWorktreeFixture({
    name,
    workstreams: setup => [
      workstream(setup, 'A', { parallelizable: aParallelizable }),
      workstream(setup, 'B', { parallelizable: bParallelizable })
    ],
    planBuilder: (setup, streams) => planV2(setup, streams, {
      max_parallel: maxParallel
    })
  });
}

async function verifyClaimRejection({
  name, maxParallel, aParallelizable, bParallelizable,
  firstKey, secondKey, expectedCode
}) {
  const setup = await configureFixture({
    name, maxParallel, aParallelizable, bParallelizable
  });
  try {
    const { runA, runB } = await prepareTwoQueued(setup, {
      aParallelizable, bParallelizable
    });
    const runs = new Map([['A', runA], ['B', runB]]);
    const first = await setup.claimRun(runs.get(firstKey));
    const secondRunId = runs.get(secondKey).runId;
    const before = row(setup,
      'SELECT version,lease_generation,lease_owner,lease_expires_at FROM agent_runs WHERE id=?',
      secondRunId);
    await assert.rejects(
      () => setup.claimRun(runs.get(secondKey)),
      error => error?.code === expectedCode
        && Boolean(error?.details?.limitKind)
    );
    const after = row(setup,
      'SELECT version,lease_generation,lease_owner,lease_expires_at FROM agent_runs WHERE id=?',
      secondRunId);
    assert.deepEqual(after, before);
    assert.equal(claimReceiptCount(setup), 1);
    assert.equal(leaseClaimedEventCount(setup), 1);
    await releaseClaimed(setup, runs.get(firstKey).runId, first.generation,
      `${name}-release`);
    const reclaimed = await setup.claimRun(runs.get(secondKey));
    assert.equal(reclaimed.generation, 1);
    assert.equal(claimReceiptCount(setup), 2);
    assert.equal(leaseClaimedEventCount(setup), 2);
  } finally {
    await setup.cleanup();
  }
}

async function d01aConcurrencyRegression() {
  const parallel = await configureFixture({
    name: 'scheduler-d01-d02-parallel',
    maxParallel: 2
  });
  try {
    const { runA, runB } = await prepareTwoQueued(parallel, {
      aParallelizable: true, bParallelizable: true
    });
    const claimedA = await parallel.claimRun(runA);
    const claimedB = await parallel.claimRun(runB);
    assert.equal(claimedA.generation, 1);
    assert.equal(claimedB.generation, 1);
    assert.equal(claimReceiptCount(parallel), 2);
    assert.equal(leaseClaimedEventCount(parallel), 2);
    const otherProject = await createProviderBQueuedRun(parallel);
    const otherProjectClaim = await otherProject.lifecycle.claimExecutionRun(
      otherProject.workerContext,
      {
        missionId: otherProject.missionId,
        runId: otherProject.runId,
        ttlSeconds: 30,
        idempotencyKey: 'other-project-claim-while-mission-full'
      }
    );
    assert.equal(otherProjectClaim.generation, 1);
  } finally {
    await parallel.cleanup();
  }

  const three = await createWorktreeFixture({
    name: 'scheduler-d01-d02-limit-three',
    workstreams: fixture => [
      workstream(fixture, 'A'),
      workstream(fixture, 'B'),
      workstream(fixture, 'C')
    ],
    planBuilder: (fixture, streams) => planV2(fixture, streams, {
      max_parallel: 3
    })
  });
  try {
    const prepared = [];
    for (const task of three.tasks) {
      const run = await three.createRun(task);
      const workspace = await three.prepareRun(run);
      await three.enqueueRun(run, workspace.version);
      prepared.push(run);
    }
    for (const run of prepared) {
      const claimed = await three.claimRun(run);
      assert.equal(claimed.generation, 1);
    }
    assert.equal(claimReceiptCount(three), 3);
    assert.equal(leaseClaimedEventCount(three), 3);
    assert.equal(row(three, `SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=? AND state='dispatching' AND lease_generation=1`,
    three.projectId, three.missionId).n, 3);
  } finally {
    await three.cleanup();
  }

  await verifyClaimRejection({
    name: 'scheduler-d01-d02-plan-limit',
    maxParallel: 1,
    aParallelizable: true,
    bParallelizable: true,
    firstKey: 'A',
    secondKey: 'B',
    expectedCode: 'PLAN_CONCURRENCY_LIMIT'
  });

  await verifyClaimRejection({
    name: 'scheduler-d01-d02-a-serial',
    maxParallel: 2,
    aParallelizable: false,
    bParallelizable: true,
    firstKey: 'A',
    secondKey: 'B',
    expectedCode: 'WORKSTREAM_SERIAL_CONFLICT'
  });

  await verifyClaimRejection({
    name: 'scheduler-d01-d02-b-serial-after-parallel',
    maxParallel: 2,
    aParallelizable: true,
    bParallelizable: false,
    firstKey: 'A',
    secondKey: 'B',
    expectedCode: 'WORKSTREAM_SERIAL_CONFLICT'
  });

  await verifyClaimRejection({
    name: 'scheduler-d01-d02-b-serial-first',
    maxParallel: 2,
    aParallelizable: true,
    bParallelizable: false,
    firstKey: 'B',
    secondKey: 'A',
    expectedCode: 'WORKSTREAM_SERIAL_CONFLICT'
  });

  console.log('ok: D01-A claim enforces Plan, Mission, and bidirectional Workstream concurrency');
}

async function d02StateOccupancyAndRetirement() {
  const setup = await createWorktreeFixture({
    name: 'scheduler-d02-state-occupancy',
    workstreams: fixture => [
      workstream(fixture, 'A'),
      workstream(fixture, 'B')
    ],
    planBuilder: (fixture, streams) => planV2(fixture, streams, {
      max_parallel: 1
    })
  });
  try {
    const runA = await setup.createRun(setup.taskByKey('A'));
    const runB = await setup.createRun(setup.taskByKey('B'));
    const preparedA = await setup.prepareRun(runA);
    const preparedB = await setup.prepareRun(runB);
    await setup.enqueueRun(runA, preparedA.version);
    await setup.enqueueRun(runB, preparedB.version);

    const claimedA = await setup.claimRun(runA);
    const rejectUnavailable = async label => {
      await assert.rejects(
        () => setup.claimRun(runB),
        error => error?.code === 'PLAN_CONCURRENCY_LIMIT'
          && error?.details?.limitKind === 'plan',
        label
      );
      assert.equal(row(setup, `SELECT lease_generation AS generation
        FROM agent_runs WHERE id=?`, runB.runId).generation, 0);
    };
    await rejectUnavailable('claimed must occupy the only plan slot');

    const common = {
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: runA.runId,
      actor: 'worker',
      expectedGeneration: claimedA.generation
    };
    setup.repository.beginRunLaunch({
      ...common,
      idempotencyKey: 'd02-begin-launch'
    });
    setup.repository.confirmRunStarted({
      ...common,
      idempotencyKey: 'd02-confirm-started',
      executorSessionId: 'd02-session',
      processId: null
    });
    setup.repository.beginRunInputWait({
      ...common,
      idempotencyKey: 'd02-begin-input-wait',
      requestKey: 'd02-input',
      reason: 'operator input required',
      title: 'Waiting input',
      question: 'Continue?',
      options: ['yes', 'no'],
      expiresAt: null
    });
    assert.equal(row(setup, 'SELECT state FROM agent_runs WHERE id=?',
      runA.runId).state, 'waiting_input');
    await rejectUnavailable('waiting_input must keep its execution slot');

    const uncertain = setup.repository.markRunUncertain({
      ...common,
      idempotencyKey: 'd02-mark-uncertain',
      failureCode: 'EXECUTION_UNCERTAIN',
      failureSummary: 'fixture stop evidence unavailable'
    });
    assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
      runA.runId).status, 'uncertain');
    await rejectUnavailable('uncertain must keep its execution slot');

    setup.repository.resolveHumanDecision({
      projectId: setup.projectId,
      missionId: setup.missionId,
      decisionId: uncertain.decisionId,
      outcome: 'approved',
      resolvedBy: 'owner',
      resolution: {
        stopped: true,
        workspacePreserved: true,
        evidence: 'fixture process and session stopped'
      },
      idempotencyKey: 'd02-resolve-recovery'
    });
    setup.repository.retireUncertainRun({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: runA.runId,
      decisionId: uncertain.decisionId,
      actor: 'owner',
      idempotencyKey: 'd02-retire-uncertain'
    });
    assert.equal(row(setup, 'SELECT state FROM agent_runs WHERE id=?',
      runA.runId).state, 'failed');
    assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
      runA.runId).status, 'closed');
    const claimedB = await setup.claimRun(runB);
    assert.equal(claimedB.generation, 1);
    assert.equal(claimReceiptCount(setup), 2);
    assert.equal(leaseClaimedEventCount(setup), 2);
  } finally {
    await setup.cleanup();
  }
  console.log('ok: D02 waiting_input and uncertain retain the slot; explicit retirement releases it once');
}

async function d02IndependentConnectionRace() {
  const setup = await createWorktreeFixture({
    name: 'scheduler-d02-independent-connections',
    workstreams: fixture => [
      workstream(fixture, 'A'),
      workstream(fixture, 'B'),
      workstream(fixture, 'C')
    ],
    planBuilder: (fixture, streams) => planV2(fixture, streams, {
      max_parallel: 2
    })
  });
  try {
    const runs = [];
    for (const task of setup.tasks) {
      const run = await setup.createRun(task);
      const prepared = await setup.prepareRun(run);
      await setup.enqueueRun(run, prepared.version);
      runs.push(run);
    }
    await setup.claimRun(runs[0]);
    const beforeClaims = claimReceiptCount(setup);
    const beforeEvents = leaseClaimedEventCount(setup);
    const results = await runWorkers([
      {
        kind: 'manual',
        file: setup.databaseFile,
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runs[1].runId,
        actor: 'manual-race-worker',
        idempotencyKey: 'manual-race-claim',
        now: setup.clock().toISOString(),
        identity: setup.identity,
        leaseTtlSeconds: 30
      },
      {
        kind: 'auto',
        file: setup.databaseFile,
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'automatic-race-scheduler',
        idempotencyKey: null,
        now: setup.clock().toISOString(),
        identity: setup.identity,
        leaseTtlSeconds: 30
      }
    ]);
    assert.equal(results.length, 2);
    assert.equal(claimReceiptCount(setup), beforeClaims + 1);
    assert.equal(leaseClaimedEventCount(setup), beforeEvents + 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND status='claimed'`,
    setup.projectId, setup.missionId).n, 2);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND status='queued'`,
    setup.projectId, setup.missionId).n, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n, 3);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
    setup.projectId, setup.missionId).n, 0);
    assert.equal(setup.adapterCounter.calls, 0);
  } finally {
    await setup.cleanup();
  }
  console.log('ok: D02 independent SQLite connections let one manual/auto caller win the last Plan slot');
}

async function d02RetryKeepsConcurrencyLimits() {
  const setup = await createWorktreeFixture({
    name: 'scheduler-d02-retry-limit',
    workstreams: fixture => [
      workstream(fixture, 'A'),
      workstream(fixture, 'B')
    ],
    planBuilder: (fixture, streams) => planV2(fixture, streams, {
      max_parallel: 1
    })
  });
  try {
    const runA = await setup.createRun(setup.taskByKey('A'));
    const preparedA = await setup.prepareRun(runA);
    await setup.enqueueRun(runA, preparedA.version);
    const claimedA = await setup.claimRun(runA);
    const commonA = {
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: runA.runId,
      actor: 'worker',
      expectedGeneration: claimedA.generation
    };
    setup.repository.beginRunLaunch({
      ...commonA,
      idempotencyKey: 'd02-retry-begin-launch'
    });
    setup.repository.confirmRunStarted({
      ...commonA,
      idempotencyKey: 'd02-retry-confirm-started',
      executorSessionId: 'd02-retry-session',
      processId: null
    });
    const failed = setup.repository.recordFailedRun({
      ...commonA,
      idempotencyKey: 'd02-retry-source-failure',
      failureCode: 'RATE_LIMITED',
      failureSummary: 'fixture retryable failure',
      exitCode: null
    });
    assert.equal(failed.status, 'closed');
    assert.equal(failed.failurePolicy.recommendedAction, 'retry');

    const runB = await setup.createRun(setup.taskByKey('B'));
    const preparedB = await setup.prepareRun(runB);
    await setup.enqueueRun(runB, preparedB.version);
    const claimedB = await setup.claimRun(runB);
    const manager = createTrustedMissionRunContext({
      actor: 'owner',
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'manager',
      actions: ['retry-run']
    });
    assert.throws(() => setup.lifecycle.retryRun(manager, {
      missionId: setup.missionId,
      runId: runA.runId,
      expectedGeneration: claimedA.generation,
      expectedAttempt: 1,
      idempotencyKey: 'retry-while-plan-full'
    }), error => error?.code === 'PLAN_CONCURRENCY_LIMIT'
      && error?.details?.limitKind === 'plan');
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=? AND logical_run_key=?`,
    setup.projectId, setup.missionId, `workstream:${setup.taskByKey('A').id}`).n, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE project_id=? AND mission_id=? AND operation='retry'`,
    setup.projectId, setup.missionId).n, 0);

    setup.repository.releaseRunLease({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: runB.runId,
      actor: 'worker',
      expectedGeneration: claimedB.generation,
      idempotencyKey: 'd02-retry-release-slot'
    });
    const retried = setup.lifecycle.retryRun(manager, {
      missionId: setup.missionId,
      runId: runA.runId,
      expectedGeneration: claimedA.generation,
      expectedAttempt: 1,
      idempotencyKey: 'retry-after-slot-release'
    });
    assert.equal(retried.attempt, 2);
    assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
      retried.runId).state, 'pending');
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_dispatches
      WHERE run_id=?`, retried.runId).n, 0);
  } finally {
    await setup.cleanup();
  }
  console.log('ok: D02 explicit Retry enforces the unified slot limits and pending creation grants no slot');
}

async function d03DependencyDrivenProgress() {
  const bothStarted = gate();
  const releaseLaunch = gate();
  const bVerifyEntered = gate();
  const releaseBVerify = gate();
  const startedKeys = [];
  const baseVerifier = deterministicVerifier();
  let scheduler;
  let setup;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d03-dependencies',
      clock: createControllableClock('2026-12-27T12:00:00.000Z').clock,
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B'),
        workstream(fixture, 'C', { depends_on: ['A', 'B'] })
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      verifier: {
        id: 'scheduler-d03-verifier',
        async verify(context) {
          if (context.task.workstreamKey === 'B') {
            bVerifyEntered.open();
            await releaseBVerify.promise;
          }
          return baseVerifier.verify(context);
        }
      },
      adapterOptions: {
        barrier: async ({ key }) => {
          startedKeys.push(key);
          if (startedKeys.includes('A') && startedKeys.includes('B')) {
            bothStarted.open();
          }
          if (key !== 'C') await releaseLaunch.promise;
        }
      }
    });
    const automation = createAutomation(setup);
    scheduler = automation.scheduler;
    const { supervisor } = automation;
    const firstCycle = await supervisor.runOnce();
    assert.equal(firstCycle.scan.errors.length, 0);
    await withDeadline(bothStarted.promise, 'A and B overlap');

    const active = rows(setup, `SELECT t.workstream_key AS workstreamKey,
        r.id AS runId,r.state AS runState,r.worktree_path AS worktreePath,
        d.status AS dispatchStatus
      FROM agent_runs r JOIN tasks t ON t.id=r.task_id
      JOIN run_dispatches d ON d.run_id=r.id
      WHERE r.project_id=? AND r.mission_id=? ORDER BY t.project_number`,
    setup.projectId, setup.missionId);
    assert.deepEqual(active.map(item => item.workstreamKey), ['A', 'B']);
    assert.ok(active.every(item => active.every(other =>
      item.runId === other.runId || item.worktreePath !== other.worktreePath)));
    assert.ok(active.every(item => ['starting', 'running'].includes(item.runState)));
    assert.ok(active.every(item => ['starting', 'running'].includes(item.dispatchStatus)));
    assert.equal(setup.adapterCounter.calls, 2);
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs r
      JOIN tasks t ON t.id=r.task_id WHERE t.workstream_key='C'`).n, 0);
    const activeA = row(setup, `SELECT r.id,r.lease_generation AS generation
      FROM agent_runs r JOIN tasks t ON t.id=r.task_id
      WHERE t.workstream_key='A'`);
    assert.throws(() => setup.repository.appendWorkerEvent({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: activeA.id,
      actor: automation.scheduler.status().actor,
      id: 'forged-provider-rate-limit',
      type: 'scheduler.provider_rate_limit',
      summary: 'forged',
      payload: { provider: 'fixture' }
    }), { code: 'INVALID_EXECUTION_INPUT' });

    releaseLaunch.open();
    await scheduler.waitForIdle();
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND status='exited'`,
    setup.projectId, setup.missionId).n, 2);

    const verificationCycle = supervisor.runOnce({ recover: false });
    await withDeadline(bVerifyEntered.promise, 'B verification');
    assert.equal(row(setup, `SELECT state FROM tasks WHERE id=?`,
      setup.taskByKey('A').id).state, 'done');
    assert.notEqual(row(setup, `SELECT state FROM tasks WHERE id=?`,
      setup.taskByKey('B').id).state, 'done');
    assert.equal(row(setup, `SELECT state FROM tasks WHERE id=?`,
      setup.taskByKey('C').id).state, 'waiting');
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs r
      JOIN tasks t ON t.id=r.task_id WHERE t.workstream_key='C'`).n, 0);
    assert.equal(setup.adapterCounter.calls, 2);
    releaseBVerify.open();
    await verificationCycle;
    assert.equal(row(setup, `SELECT state FROM tasks WHERE id=?`,
      setup.taskByKey('C').id).state, 'ready');

    const cCycle = await runAndDrain(supervisor, scheduler, false);
    assert.equal(cCycle.scan.errors.length, 0);
    assert.equal(setup.adapterCounter.calls, 3);
    const runC = row(setup, `SELECT r.id AS runId,r.worktree_path AS worktreePath,
        mw.baseline_kind AS baselineKind,mw.baseline_integration_id AS baselineIntegrationId,
        mw.base_commit AS baseCommit,ib.current_commit AS integrationCommit
      FROM agent_runs r JOIN tasks t ON t.id=r.task_id
      JOIN managed_worktrees mw ON mw.run_id=r.id
      JOIN integration_bindings ib ON ib.id=mw.baseline_integration_id
      WHERE t.workstream_key='C'`);
    assert.equal(runC.baselineKind, 'dependency_integration');
    assert.equal(runC.baseCommit, runC.integrationCommit);
    assert.ok(runC.baselineIntegrationId);
    assert.equal(rows(setup, `SELECT workstream_key FROM integration_commits
      WHERE integration_id=? ORDER BY sequence`, runC.baselineIntegrationId)
      .map(item => item.workstream_key).join(','), 'A,B');

    const finalCycle = await runAndDrain(supervisor, scheduler, false);
    assert.equal(finalCycle.scan.errors.length, 0);
    assert.deepEqual(rows(setup, `SELECT workstream_key,state FROM tasks
      ORDER BY project_number`).map(item => [item.workstream_key, item.state]),
    [['A', 'done'], ['B', 'done'], ['C', 'done']]);
    const before = {
      runs: row(setup, `SELECT count(*) AS n FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n,
      permits: row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n,
      calls: setup.adapterCounter.calls
    };
    await runAndDrain(supervisor, scheduler, false);
    await runAndDrain(supervisor, scheduler, false);
    assert.deepEqual({
      runs: row(setup, `SELECT count(*) AS n FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n,
      permits: row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n,
      calls: setup.adapterCounter.calls
    }, before);
    assert.deepEqual(before, { runs: 3, permits: 3, calls: 3 });
  } finally {
    releaseLaunch.open();
    releaseBVerify.open();
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }
  console.log('ok: D03 scheduler overlaps independent work, gates C on both verified baselines, and dedupes rescans');
}

function providerRateLimitSnapshot(setup, provider = 'fixture') {
  return rows(setup, `SELECT payload_json FROM run_events
    WHERE type='scheduler.provider_rate_limit'
      AND json_extract(payload_json,'$.provider')=?
    ORDER BY created_at,id`, provider)
    .map(item => JSON.parse(item.payload_json))
    .sort((left, right) => left.revision - right.revision);
}

function providerRateLimitObservationFor(setup, input) {
  const run = setup.repository.getAgentRun({
    projectId: input.projectId,
    missionId: input.missionId,
    id: input.runId
  });
  return createProviderRateLimitObservation({
    invocationId: randomUUID(),
    projectId: input.projectId,
    missionId: input.missionId,
    actor: input.actor,
    runId: input.runId,
    expectedGeneration: input.expectedGeneration,
    idempotencyKey: input.idempotencyKey,
    provider: run.provider,
    planId: run.planId,
    taskId: run.taskId,
    attempt: run.attempt,
    cycleRevision: input.preflightRateLimitCycleRevision,
    startedAt: input.preflightStartedAt,
    policy: {
      baseDelaySeconds: input.baseDelaySeconds,
      maxDelaySeconds: input.maxDelaySeconds,
      maxAttempts: input.maxAttempts
    }
  });
}

async function createProviderBQueuedRun(setup, {
  identity = fixtureIdentity({
    provider: 'fixture-b',
    runtime: 'fixture-runtime-b'
  }),
  suffix = 'provider_b',
  prefix = 'FBPROV',
  workstreamKeys = ['A'],
  missionBudget = null
} = {}) {
  const runtimeMatrix = createFixtureRuntimeMatrix({
    identity,
    statuses: completeSupportedStatuses()
  });
  const repository = createRepository({
    database: setup.database,
    clock: setup.clock,
    runtimeMatrix
  });
  const projectId = `${setup.projectId}_${suffix}`;
  const missionId = `${projectId}_mission`;
  const now = setup.clock().toISOString();
  setup.database.prepare(`INSERT INTO projects
    (id,prefix,title,visibility,owner,created_at) VALUES (?,?,?,'shared','owner',?)`)
    .run(projectId, prefix, 'Provider B fixture', now);
  repository.createProjectCharterVersion({
    projectId,
    expectedCurrentVersion: null,
    schemaVersion: 1,
    charter: { goal: 'provider b isolation' },
    createdBy: 'owner'
  });
  const planner = repository.createAgentProfile({
    id: `${projectId}_planner`,
    projectId,
    name: 'Provider B Planner',
    role: 'planner',
    provider: identity.provider,
    executorType: identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'high',
    capabilities: baseCapabilities(identity),
    permissionScope: basePermission({
      tools: ['read_file'],
      read: ['**'],
      write: []
    }),
    budget: baseBudget()
  });
  const worker = repository.createAgentProfile({
    id: `${projectId}_worker`,
    projectId,
    name: 'Provider B Worker',
    role: 'developer',
    provider: identity.provider,
    executorType: identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'medium',
    capabilities: baseCapabilities(identity),
    permissionScope: basePermission({
      tools: ['read_file', 'write_file', 'run_tests', 'create_artifact'],
      read: ['src/**'],
      write: ['src/**']
    }),
    budget: baseBudget({
      tokens: 20000,
      cost_micros: 20000,
      wall_time_seconds: 300,
      turns: 100
    })
  });
  const mission = repository.createMission({
    id: missionId,
    projectId,
    charterVersion: 1,
    goal: 'Provider B mission',
    workspaceRoot: setup.root,
    baseCommit: 'b'.repeat(40),
    leadAgentId: planner.id,
    concurrencyLimit: Math.max(1, Math.min(3, workstreamKeys.length)),
    budget: missionBudget || {
      tokens: 100000,
      cost_micros: 100000,
      wall_time_seconds: 1800,
      turns: 500
    },
    createdBy: 'owner'
  });
  const governance = createMissionGovernanceService({
    repository,
    runtimeMatrix,
    clock: setup.clock
  });
  const missionContext = createTrustedMissionContext({
    actor: 'owner',
    projectId,
    role: 'manager'
  });
  governance.startPlanning(missionContext, {
    missionId,
    idempotencyKey: 'provider-b-start-planning',
    reason: 'provider isolation fixture'
  });
  const setupForPlan = {
    name: 'provider-b',
    mission,
    planner,
    worker
  };
  const streams = workstreamKeys.map(key => workstream(setupForPlan, key));
  const submitted = governance.submitPlanDraft(missionContext, {
    missionId,
    schemaVersion: 2,
    plan: planV2(setupForPlan, streams, {
      max_parallel: Math.max(1, Math.min(3, streams.length))
    }),
    expectedLatestVersion: null,
    idempotencyKey: 'provider-b-submit-plan'
  });
  assert.equal(submitted.plan.status, 'valid');
  const requested = governance.requestPlanApproval(missionContext, {
    missionId,
    idempotencyKey: 'provider-b-request-approval',
    planId: submitted.plan.id,
    expectedPlanVersion: submitted.plan.version,
    expectedPlanHash: submitted.plan.planHash,
    title: 'Approve Provider B fixture',
    question: 'Approve Provider B fixture?',
    context: { fixture: true },
    options: ['approve'],
    riskLevel: 'low',
    expiresAt: '2099-01-01T00:00:00.000Z'
  });
  governance.resolvePlanApproval(missionContext, {
    missionId,
    idempotencyKey: 'provider-b-approve-plan',
    decisionId: requested.decision.id,
    expectedPlanId: submitted.plan.id,
    expectedPlanVersion: submitted.plan.version,
    expectedPlanHash: submitted.plan.planHash,
    expectedCurrentApprovedPlanId: null,
    outcome: 'approved',
    resolution: { reason: 'provider isolation fixture' }
  });
  const tasks = repository.listMissionTasks(projectId, missionId);
  const task = tasks[0];
  const lifecycle = createMissionRunLifecycleService({
    repository,
    runtimeMatrix,
    clock: setup.clock
  });
  const manager = createTrustedMissionRunContext({
    actor: 'provider-b-manager',
    projectId,
    missionId,
    role: 'manager',
    actions: ['create-run', 'bind-workspace', 'enqueue-run']
  });
  const workerContext = createTrustedMissionRunContext({
    actor: 'provider-b-worker',
    projectId,
    missionId,
    role: 'worker',
    actions: ['claim-run']
  });
  const created = lifecycle.createExecutionRun(manager, {
    missionId,
    taskId: task.id,
    idempotencyKey: 'provider-b-create-run'
  });
  const workspacePath = path.join(setup.root, `${suffix}-workspace`);
  mkdirSync(workspacePath, { recursive: true });
  const bound = await lifecycle.bindWorkspace(manager, {
    missionId,
    runId: created.runId,
    expectedVersion: created.version,
    worktreePath: workspacePath,
    branch: `${suffix}-run-a`,
    baseCommit: 'b'.repeat(40),
    idempotencyKey: 'provider-b-bind-workspace'
  });
  await lifecycle.enqueueExecutionRun(manager, {
    missionId,
    runId: created.runId,
    expectedVersion: bound.version,
    idempotencyKey: 'provider-b-enqueue-run'
  });
  return {
    projectId,
    missionId,
    governance,
    missionContext,
    lifecycle,
    manager,
    workerContext,
    tasks,
    runId: created.runId
  };
}

async function d04RateLimitBackoffAndManualRecovery() {
  const clock = createControllableClock('2026-12-27T12:00:00.000Z');
  let limited = true;
  let preflightCalls = 0;
  let setup;
  let scheduler;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d04-rate-limit',
      clock: clock.clock,
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      }),
      rateLimitPolicy: {
        baseDelaySeconds: 10,
        maxDelaySeconds: 15,
        maxAttempts: 3
      },
      adapterOptions: {
        preflight: async () => {
          preflightCalls += 1;
          if (limited) {
            throw createRuntimeError('RATE_LIMITED', 'fixture Provider preflight rate limit');
          }
        }
      }
    });
    const first = createAutomation(setup, { actor: 'scheduler-rate-first' });
    scheduler = first.scheduler;
    await runAndDrain(first.supervisor, scheduler, true);

    let run = row(setup, `SELECT id,state,version,lease_generation,lease_owner,
        lease_expires_at FROM agent_runs WHERE project_id=? AND mission_id=?`,
    setup.projectId, setup.missionId);
    let dispatch = row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`, run.id);
    assert.equal(run.state, 'dispatching');
    assert.equal(dispatch.status, 'queued');
    assert.equal(run.lease_owner, null);
    assert.equal(run.lease_generation, 1);
    assert.equal(preflightCalls, 1);
    assert.equal(setup.adapterCounter.calls, 0);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
    let limits = providerRateLimitSnapshot(setup);
    assert.equal(limits.length, 1);
    assert.equal(limits[0].status, 'cooldown');
    assert.equal(limits[0].failureCount, 1);
    assert.equal(limits[0].blockedUntil, '2026-12-27T12:00:10.000Z');
    const rateDeferCommand = row(setup, `SELECT actor,command_key
      FROM execution_commands WHERE project_id=? AND mission_id=?
        AND operation='rate-limit-defer'`, setup.projectId, setup.missionId);
    const rateReplayContext = createTrustedMissionRunContext({
      actor: rateDeferCommand.actor,
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'worker',
      actions: ['launch']
    });
    const rateReplay = await setup.launcher.launch(rateReplayContext, {
      runId: run.id,
      expectedGeneration: 1,
      idempotencyKey: rateDeferCommand.command_key
    });
    assert.equal(rateReplay.replayed, true);
    assert.equal(rateReplay.rateLimited, true);
    assert.equal(rateReplay.launchGranted, false);
    assert.equal(preflightCalls, 1);
    assert.equal(row(setup, `SELECT lease_generation AS generation
      FROM agent_runs WHERE id=?`, run.id).generation, 1);

    clock.advance(9999);
    const early = await runAndDrain(first.supervisor, scheduler, false);
    assert.equal(early.scan.claimed.length, 0);
    assert.ok(early.scan.waiting.some(item =>
      item.runId === run.id && item.code === 'PROVIDER_RATE_LIMITED'));
    assert.equal(preflightCalls, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE run_id=? AND operation='claim'`, run.id).n, 1);

    const directWorker = createTrustedMissionRunContext({
      actor: 'direct-worker',
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'worker',
      actions: ['claim-run']
    });
    await assert.rejects(
      () => setup.lifecycle.claimExecutionRun(directWorker, {
        missionId: setup.missionId,
        runId: run.id,
        ttlSeconds: 30,
        idempotencyKey: 'direct-claim-during-cooldown'
      }),
      { code: 'PROVIDER_RATE_LIMITED' }
    );
    assert.equal(preflightCalls, 1);

    clock.advance(1);
    const restartOne = createAutomation(setup, { actor: 'scheduler-rate-restart-1' });
    scheduler = restartOne.scheduler;
    await runAndDrain(restartOne.supervisor, scheduler, false);
    assert.equal(preflightCalls, 2);
    limits = providerRateLimitSnapshot(setup);
    assert.equal(limits.at(-1).failureCount, 2);
    assert.equal(limits.at(-1).blockedUntil, '2026-12-27T12:00:25.000Z');

    clock.advance(14999);
    const restartTwo = createAutomation(setup, { actor: 'scheduler-rate-restart-2' });
    scheduler = restartTwo.scheduler;
    const beforeBoundary = await runAndDrain(restartTwo.supervisor, scheduler, false);
    assert.equal(preflightCalls, 2);
    assert.ok(beforeBoundary.scan.waiting.some(item =>
      item.runId === run.id && item.code === 'PROVIDER_RATE_LIMITED'));

    clock.advance(1);
    await runAndDrain(restartTwo.supervisor, scheduler, false);
    assert.equal(preflightCalls, 3);
    limits = providerRateLimitSnapshot(setup);
    assert.equal(limits.at(-1).status, 'exhausted');
    assert.equal(limits.at(-1).failureCount, 3);
    assert.equal(limits.at(-1).blockedUntil, null);
    const decisionId = limits.at(-1).decisionId;
    assert.ok(decisionId);
    const decision = setup.repository.getHumanDecision({
      projectId: setup.projectId,
      missionId: setup.missionId,
      id: decisionId
    });
    assert.equal(decision.status, 'pending');
    assert.equal(decision.runId, run.id);
    assert.equal(decision.context.kind, 'provider_rate_limit_exhausted');
    assert.equal(setup.adapterCounter.calls, 0);

    const memberContext = createTrustedMissionContext({
      actor: 'read-only-member',
      projectId: setup.projectId,
      role: 'member'
    });
    assert.throws(() => setup.governance.resolveHumanDecision(memberContext, {
      missionId: setup.missionId,
      decisionId,
      outcome: 'approved',
      resolution: { action: 'retry', reason: 'unauthorized attempt' },
      idempotencyKey: 'member-cannot-clear-rate-limit'
    }), { code: 'PERMISSION_DENIED' });
    assert.equal(setup.repository.getHumanDecision({
      projectId: setup.projectId,
      missionId: setup.missionId,
      id: decisionId
    }).status, 'pending');

    const unrelated = setup.governance.createHumanDecision(setup.missionContext, {
      missionId: setup.missionId,
      type: 'clarification',
      title: 'Unrelated clarification',
      question: 'Does an unrelated approval clear the limit?',
      options: ['retry'],
      riskLevel: 'low',
      idempotencyKey: 'unrelated-rate-limit-decision'
    });
    const unrelatedResolved = setup.governance.resolveHumanDecision(
      setup.missionContext,
      {
        missionId: setup.missionId,
        decisionId: unrelated.id,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'unrelated approval' },
        idempotencyKey: 'resolve-unrelated-rate-limit-decision'
      }
    );
    assert.equal(unrelatedResolved.id, unrelated.id);
    await assert.rejects(
      () => setup.lifecycle.claimExecutionRun(directWorker, {
        missionId: setup.missionId,
        runId: run.id,
        ttlSeconds: 30,
        idempotencyKey: 'direct-claim-after-unrelated-approval'
      }),
      { code: 'RATE_LIMIT_EXHAUSTED' }
    );

    const expiring = setup.governance.createHumanDecision(setup.missionContext, {
      missionId: setup.missionId,
      type: 'clarification',
      title: 'Expiring unrelated clarification',
      question: 'Can an expired decision clear the limit?',
      options: ['retry'],
      riskLevel: 'low',
      expiresAt: new Date(clock.read().getTime() + 1000).toISOString(),
      idempotencyKey: 'expiring-rate-limit-decision'
    });
    clock.advance(1000);
    setup.governance.expireDecisions(setup.missionContext, {
      missionId: setup.missionId,
      idempotencyKey: 'expire-unrelated-rate-limit-decision'
    });
    assert.equal(setup.repository.getHumanDecision({
      projectId: setup.projectId,
      missionId: setup.missionId,
      id: expiring.id
    }).status, 'expired');
    await assert.rejects(
      () => setup.lifecycle.claimExecutionRun(directWorker, {
        missionId: setup.missionId,
        runId: run.id,
        ttlSeconds: 30,
        idempotencyKey: 'direct-claim-after-expired-decision'
      }),
      { code: 'RATE_LIMIT_EXHAUSTED' }
    );

    clock.advance(59000);
    await assert.rejects(
      () => setup.lifecycle.claimExecutionRun(directWorker, {
        missionId: setup.missionId,
        runId: run.id,
        ttlSeconds: 30,
        idempotencyKey: 'direct-claim-after-exhaustion'
      }),
      { code: 'RATE_LIMIT_EXHAUSTED' }
    );
    assert.equal(preflightCalls, 3);
    const sameProviderOtherMission = await createProviderBQueuedRun(setup, {
      identity: setup.identity,
      suffix: 'provider_a_second',
      prefix: 'FA2PRV'
    });
    await assert.rejects(
      async () => sameProviderOtherMission.lifecycle.claimExecutionRun(
        sameProviderOtherMission.workerContext,
        {
          missionId: sameProviderOtherMission.missionId,
          runId: sameProviderOtherMission.runId,
          ttlSeconds: 30,
          idempotencyKey: 'same-provider-other-mission-claim'
        }
      ),
      { code: 'RATE_LIMIT_EXHAUSTED' }
    );
    sameProviderOtherMission.governance.blockMission(
      sameProviderOtherMission.missionContext,
      {
        missionId: sameProviderOtherMission.missionId,
        reason: 'isolate auxiliary Provider A mission from main scheduler scans',
        blockerType: 'external_dependency',
        idempotencyKey: 'block-same-provider-auxiliary'
      }
    );
    const providerB = await createProviderBQueuedRun(setup);
    const providerBClaim = await providerB.lifecycle.claimExecutionRun(
      providerB.workerContext,
      {
        missionId: providerB.missionId,
        runId: providerB.runId,
        ttlSeconds: 30,
        idempotencyKey: 'provider-b-claim-during-provider-a-limit'
      }
    );
    assert.equal(providerBClaim.generation, 1);
    assert.equal(row(setup, `SELECT lease_generation AS generation
      FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`,
    providerB.projectId, providerB.missionId, providerB.runId).generation, 1);
    providerB.governance.blockMission(providerB.missionContext, {
      missionId: providerB.missionId,
      reason: 'different-provider isolation verified',
      blockerType: 'external_dependency',
      idempotencyKey: 'block-provider-b-auxiliary'
    });

    limited = false;
    const resolved = setup.governance.resolveHumanDecision(setup.missionContext, {
      missionId: setup.missionId,
      decisionId,
      outcome: 'approved',
      resolution: {
        action: 'retry',
        reason: 'Provider quota restored'
      },
      idempotencyKey: 'manual-rate-limit-retry'
    });
    assert.equal(resolved.status, 'approved');
    sameProviderOtherMission.governance.resumeMission(
      sameProviderOtherMission.missionContext,
      {
        missionId: sameProviderOtherMission.missionId,
        reason: 'verify valid decision clears provider restriction across Missions',
        evidence: { providerRecoveryVerified: true },
        idempotencyKey: 'resume-same-provider-auxiliary'
      }
    );
    const sameProviderClaim = await sameProviderOtherMission.lifecycle.claimExecutionRun(
      sameProviderOtherMission.workerContext,
      {
        missionId: sameProviderOtherMission.missionId,
        runId: sameProviderOtherMission.runId,
        ttlSeconds: 30,
        idempotencyKey: 'same-provider-other-mission-after-manual-retry'
      }
    );
    assert.equal(sameProviderClaim.generation, 1);
    sameProviderOtherMission.governance.blockMission(
      sameProviderOtherMission.missionContext,
      {
        missionId: sameProviderOtherMission.missionId,
        reason: 'cross-Mission Provider recovery verified',
        blockerType: 'external_dependency',
        idempotencyKey: 'reblock-same-provider-auxiliary'
      }
    );
    const restartThree = createAutomation(setup, { actor: 'scheduler-rate-restart-3' });
    scheduler = restartThree.scheduler;
    await runAndDrain(restartThree.supervisor, scheduler, false);
    assert.equal(preflightCalls, 4);
    assert.equal(setup.adapterCounter.calls, 1);
    await runAndDrain(restartThree.supervisor, scheduler, false);
    assert.equal(row(setup, 'SELECT state FROM tasks WHERE id=?',
      setup.taskByKey('A').id).state, 'done');

    limits = providerRateLimitSnapshot(setup);
    assert.equal(limits.at(-1).status, 'cleared');
    assert.equal(limits.at(-1).decisionId, decisionId);
    assert.equal(limits.filter(item => item.status === 'cleared').length, 1);
    run = row(setup, `SELECT id,state,version,lease_generation,lease_owner,
        lease_expires_at FROM agent_runs WHERE id=?`, run.id);
    dispatch = row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`, run.id);
    assert.equal(run.state, 'completed');
    assert.equal(dispatch.status, 'closed');
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.verified'`, run.id).n, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE run_id=? AND operation='claim'`, run.id).n, 4);
  } finally {
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }
  console.log('ok: D04 rate limits persist across scans/restarts, stop at exhaustion, and recover only by explicit authorized retry');
}

async function d04LeaseOwnershipAndStopBoundary() {
  const clock = createControllableClock('2026-12-27T12:00:00.000Z');
  const enteredAdapter = gate();
  const releaseAdapter = gate();
  const timerTrace = [];
  const timers = {
    setTimeout(callback, delay) {
      const handle = { kind: 'timeout', callback, delay, cleared: false };
      timerTrace.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
    setInterval(callback, delay) {
      const handle = { kind: 'interval', callback, delay, cleared: false };
      timerTrace.push(handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) handle.cleared = true;
    }
  };
  let setup;
  let scheduler;
  let supervisor;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d04-lease-owner',
      clock: clock.clock,
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      }),
      adapterOptions: {
        barrier: async () => {
          enteredAdapter.open();
          await releaseAdapter.promise;
        }
      }
    });
    ({ scheduler, supervisor } = createAutomation(setup, {
      actor: 'scheduler-lease-owner',
      leaseTtlSeconds: 10,
      supervisorOptions: {
        scanIntervalMs: 1000,
        heartbeatIntervalMs: 5000,
        timers
      }
    }));
    await supervisor.runOnce();
    await withDeadline(enteredAdapter.promise, 'long-running adapter');
    const runId = row(setup, `SELECT id FROM agent_runs
      WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).id;
    let lease = row(setup, `SELECT lease_owner,lease_expires_at,lease_generation,
        version FROM agent_runs WHERE id=?`, runId);
    assert.equal(lease.lease_owner, 'scheduler-lease-owner');
    assert.equal(lease.lease_generation, 1);
    assert.equal(lease.lease_expires_at, '2026-12-27T12:00:10.000Z');

    clock.advance(6000);
    const renewed = await supervisor.heartbeatOnce();
    assert.equal(renewed.renewed.length, 1);
    assert.equal(renewed.lost.length, 0);
    lease = row(setup, `SELECT lease_owner,lease_expires_at,lease_generation,
        version,last_heartbeat_at FROM agent_runs WHERE id=?`, runId);
    assert.equal(lease.lease_owner, 'scheduler-lease-owner');
    assert.equal(lease.lease_expires_at, '2026-12-27T12:00:16.000Z');
    assert.equal(lease.last_heartbeat_at, '2026-12-27T12:00:06.000Z');

    clock.advance(6000);
    await supervisor.runOnce({ recover: false });
    lease = row(setup, `SELECT lease_owner,lease_expires_at,lease_generation,
        version,last_heartbeat_at FROM agent_runs WHERE id=?`, runId);
    assert.equal(lease.lease_owner, 'scheduler-lease-owner');
    assert.equal(lease.lease_expires_at, '2026-12-27T12:00:22.000Z');
    assert.equal(setup.adapterCounter.calls, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE run_id=? AND operation='claim'`, runId).n, 1);

    setup.database.prepare(`UPDATE agent_runs
      SET lease_owner='replacement-owner',version=version+1,updated_at=?
      WHERE id=?`).run(clock.readIso(), runId);
    const lost = await supervisor.heartbeatOnce();
    assert.equal(lost.renewed.length, 0);
    assert.equal(lost.lost.length, 1);
    assert.equal(lost.lost[0].error.code, 'RUN_LEASE_NOT_HELD');
    const frozen = row(setup, `SELECT lease_owner,lease_expires_at,lease_generation,
        version,last_heartbeat_at FROM agent_runs WHERE id=?`, runId);
    clock.advance(5000);
    const afterLoss = await supervisor.heartbeatOnce();
    assert.deepEqual(afterLoss, { renewed: [], lost: [] });
    assert.deepEqual(row(setup, `SELECT lease_owner,lease_expires_at,lease_generation,
        version,last_heartbeat_at FROM agent_runs WHERE id=?`, runId), frozen);
    assert.equal(scheduler.status().ownedLeases.length, 0);

    clock.advance(6000);
    await supervisor.runOnce({ recover: false });
    const recovered = row(setup, `SELECT state,lease_owner,lease_expires_at,
        lease_generation,failure_code FROM agent_runs WHERE id=?`, runId);
    const recoveredDispatch = row(setup, `SELECT status,recovery_decision_id
        FROM run_dispatches WHERE run_id=?`, runId);
    assert.equal(recovered.state, 'blocked');
    assert.equal(recovered.lease_owner, null);
    assert.equal(recovered.lease_expires_at, null);
    assert.equal(recovered.lease_generation, 1);
    assert.equal(recovered.failure_code, 'EXECUTION_UNCERTAIN');
    assert.equal(recoveredDispatch.status, 'uncertain');
    assert.ok(recoveredDispatch.recovery_decision_id);
    assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
      WHERE run_id=? AND type='run_recovery' AND status='pending'`, runId).n, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, runId).n, 1);
    assert.equal(setup.adapterCounter.calls, 1);

    const started = supervisor.start();
    assert.equal(started.running, true);
    assert.equal(started.scanScheduled, true);
    assert.equal(started.heartbeatScheduled, true);
    const stopped = supervisor.stop();
    assert.equal(stopped.running, false);
    assert.equal(stopped.scanScheduled, false);
    assert.equal(stopped.heartbeatScheduled, false);
    assert.equal(stopped.processStopConfirmed, false);
    assert.equal(stopped.inFlight.length, 1);
    assert.ok(timerTrace.every(item => item.cleared));

    releaseAdapter.open();
    await scheduler.waitForIdle();
    assert.equal(setup.adapterCounter.calls, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE run_id=? AND operation='claim'`, runId).n, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.verified'`, runId).n, 0);
  } finally {
    releaseAdapter.open();
    if (supervisor) supervisor.stop();
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }
  console.log('ok: D04 only the owning Supervisor renews leases; loss stops renewal and expires conservatively without resurrection');
}

async function d04ClaimedPreflightDedupeAcrossRenewal() {
  const clock = createControllableClock('2026-12-27T12:00:00.000Z');
  const enteredPreflight = gate();
  const releasePreflight = gate();
  let preflightCalls = 0;
  let setup;
  let scheduler;
  let supervisor;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d04-preflight-renewal-dedupe',
      clock: clock.clock,
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      }),
      adapterOptions: {
        preflight: async () => {
          preflightCalls += 1;
          enteredPreflight.open();
          await releasePreflight.promise;
        }
      }
    });
    ({ scheduler, supervisor } = createAutomation(setup, {
      actor: 'scheduler-preflight-dedupe',
      leaseTtlSeconds: 10
    }));
    await supervisor.runOnce();
    await withDeadline(enteredPreflight.promise, 'claimed preflight');
    const runId = row(setup, `SELECT id FROM agent_runs
      WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).id;
    const before = row(setup, `SELECT version,lease_expires_at FROM agent_runs
      WHERE id=?`, runId);
    clock.advance(6000);
    const renewed = await supervisor.heartbeatOnce();
    assert.equal(renewed.renewed.length, 1);
    const afterRenew = row(setup, `SELECT version,lease_expires_at FROM agent_runs
      WHERE id=?`, runId);
    assert.ok(afterRenew.version > before.version);
    assert.ok(afterRenew.lease_expires_at > before.lease_expires_at);

    const repeated = await supervisor.runOnce({ recover: false });
    assert.equal(preflightCalls, 1);
    assert.equal(repeated.scan.started.length, 0);
    assert.ok(repeated.scan.tracked.some(item =>
      item.runId === runId && item.action === 'launch_inflight'));
    assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE run_id=? AND operation='claim'`, runId).n, 1);

    releasePreflight.open();
    await scheduler.waitForIdle();
    assert.equal(preflightCalls, 1);
    assert.equal(setup.adapterCounter.calls, 1);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, runId).n, 1);
  } finally {
    releasePreflight.open();
    supervisor?.stop();
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }
  console.log('ok: D04 lease renewal changes version without duplicating an in-flight claimed preflight');
}

async function d04RateLimitRaceAndCommitRecovery() {
  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const releaseFirst = gate();
    let setup;
    let scheduler;
    let preflightCalls = 0;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-d04-preflight-race',
        clock: clock.clock,
        workstreams: fixture => [
          workstream(fixture, 'A'),
          workstream(fixture, 'B')
        ],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 2
        }),
        rateLimitPolicy: {
          baseDelaySeconds: 10,
          maxDelaySeconds: 40,
          maxAttempts: 3
        },
        adapterOptions: {
          preflight: async () => {
            const call = ++preflightCalls;
            if (call === 1) {
              await releaseFirst.promise;
              throw createRuntimeError(
                'RATE_LIMITED',
                'fixture first concurrent preflight hit rate limit'
              );
            }
            if (call === 2) {
              releaseFirst.open();
              await waitForCondition(
                () => providerRateLimitSnapshot(setup).length === 1,
                'persisted rate-limit state before second preflight returns'
              );
              return;
            }
            throw new Error(`unexpected preflight call ${call}`);
          }
        }
      });
      const automation = createAutomation(setup);
      scheduler = automation.scheduler;
      await automation.supervisor.runOnce();
      await scheduler.waitForIdle();
      assert.equal(preflightCalls, 2);
      assert.equal(setup.adapterCounter.calls, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
        WHERE project_id=? AND mission_id=? AND state='dispatching'
          AND lease_owner IS NULL`, setup.projectId, setup.missionId).n, 2);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_dispatches
        WHERE project_id=? AND mission_id=? AND status='queued'`,
      setup.projectId, setup.missionId).n, 2);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE project_id=? AND mission_id=? AND operation='claim'`,
      setup.projectId, setup.missionId).n, 2);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE project_id=? AND mission_id=? AND operation='rate-limit-requeue'`,
      setup.projectId, setup.missionId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n, 0);
      const limits = providerRateLimitSnapshot(setup);
      assert.equal(limits.length, 1);
      assert.equal(limits[0].failureCount, 1);
      assert.equal(limits[0].blockedUntil, '2026-12-27T12:00:10.000Z');
      const repeated = await runAndDrain(automation.supervisor, scheduler, false);
      assert.equal(repeated.scan.claimed.length, 0);
      assert.equal(preflightCalls, 2);
    } finally {
      releaseFirst.open();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    let preflightCalls = 0;
    let setup;
    let scheduler;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-d04-defer-commit-failure',
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        rateLimitPolicy: {
          baseDelaySeconds: 10,
          maxDelaySeconds: 40,
          maxAttempts: 3
        },
        adapterOptions: {
          preflight: async () => {
            preflightCalls += 1;
            throw createRuntimeError('RATE_LIMITED', 'fixture commit failure rate limit');
          }
        }
      });
      setup.database.exec(`CREATE TRIGGER scheduler_rate_limit_commit_failure
        BEFORE INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
        BEGIN SELECT RAISE(ABORT,'injected_rate_limit_event_failure'); END;`);
      const first = createAutomation(setup, {
        actor: 'scheduler-defer-failure',
        leaseTtlSeconds: 10
      });
      scheduler = first.scheduler;
      await runAndDrain(first.supervisor, scheduler, true);
      let run = row(setup, `SELECT id,state,attempt,version,lease_generation,
          lease_owner,lease_expires_at FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId);
      let dispatch = row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id);
      assert.equal(run.state, 'dispatching');
      assert.equal(dispatch.status, 'claimed');
      assert.equal(run.attempt, 1);
      assert.equal(run.lease_generation, 1);
      assert.equal(run.lease_owner, 'scheduler-defer-failure');
      assert.equal(providerRateLimitSnapshot(setup).length, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
      assert.equal(setup.adapterCounter.calls, 0);
      assert.equal(preflightCalls, 1);
      assert.equal(scheduler.status().failedLaunches, 1);

      setup.database.exec('DROP TRIGGER scheduler_rate_limit_commit_failure;');
      clock.advance(10000);
      const restarted = createAutomation(setup, {
        actor: 'scheduler-defer-recovered',
        leaseTtlSeconds: 10
      });
      scheduler = restarted.scheduler;
      await runAndDrain(restarted.supervisor, scheduler, false);
      run = row(setup, `SELECT id,state,attempt,version,lease_generation,
          lease_owner,lease_expires_at FROM agent_runs WHERE id=?`, run.id);
      dispatch = row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id);
      assert.equal(run.state, 'dispatching');
      assert.equal(dispatch.status, 'queued');
      assert.equal(run.attempt, 1);
      assert.equal(run.lease_generation, 2);
      assert.equal(run.lease_owner, null);
      assert.equal(preflightCalls, 2);
      assert.equal(setup.adapterCounter.calls, 0);
      const limits = providerRateLimitSnapshot(setup);
      assert.equal(limits.length, 1);
      assert.equal(limits[0].status, 'cooldown');
      assert.equal(limits[0].failureCount, 1);
      assert.equal(limits[0].blockedUntil, '2026-12-27T12:00:20.000Z');
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE project_id=? AND mission_id=? AND operation='claim'`,
      setup.projectId, setup.missionId).n, 2);
      const oldClaim = row(setup, `SELECT actor,command_key FROM execution_commands
        WHERE project_id=? AND mission_id=? AND operation='claim'
        ORDER BY created_at,command_key LIMIT 1`,
      setup.projectId, setup.missionId);
      const replayedClaim = setup.repository.claimRunLease({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: oldClaim.actor,
        idempotencyKey: oldClaim.command_key,
        runId: run.id,
        ttlSeconds: 10
      });
      assert.equal(replayedClaim.replayed, true);
      assert.equal(replayedClaim.generation, 1);
      assert.equal(row(setup, `SELECT lease_generation AS generation
        FROM agent_runs WHERE id=?`, run.id).generation, 2);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
    } finally {
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }
  console.log('ok: D04 concurrent preflight cannot bypass committed cooldown, and COMMIT failure rolls back then recovers once');
}

async function d03FailureIsolationAndControlBoundaries() {
  const bothStarted = gate();
  const failRunIds = new Set();
  const started = new Map();
  let setup;
  let scheduler;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d03-failure-isolation',
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      adapterOptions: {
        failRunIds,
        barrier: async ({ key, runId }) => {
          started.set(key, runId);
          if (started.has('A') && started.has('B')) {
            failRunIds.add(started.get('A'));
            bothStarted.open();
          }
          await bothStarted.promise;
        }
      }
    });
    const automation = createAutomation(setup);
    scheduler = automation.scheduler;
    await automation.supervisor.runOnce();
    await withDeadline(bothStarted.promise, 'failing and healthy branches to start');
    await scheduler.waitForIdle();
    await runAndDrain(automation.supervisor, scheduler, false);

    const taskStates = rows(setup, `SELECT workstream_key AS workstreamKey,state
      FROM tasks ORDER BY project_number`);
    assert.deepEqual(taskStates.map(item => [item.workstreamKey, item.state]),
      [['A', 'ready'], ['B', 'done']]);
    assert.equal(row(setup, `SELECT r.state AS state FROM agent_runs r JOIN tasks t ON t.id=r.task_id
      WHERE t.workstream_key='A'`).state, 'failed');
    assert.equal(row(setup, `SELECT state FROM missions WHERE id=?`,
      setup.missionId).state, 'running');
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n, 2);
    assert.equal(setup.adapterCounter.calls, 2);
    const beforeRescan = {
      runs: row(setup, `SELECT count(*) AS n FROM agent_runs
        WHERE project_id=? AND mission_id=?`,
      setup.projectId, setup.missionId).n,
      calls: setup.adapterCounter.calls
    };
    await runAndDrain(automation.supervisor, scheduler, false);
    await runAndDrain(automation.supervisor, scheduler, false);
    assert.deepEqual({
      runs: row(setup, `SELECT count(*) AS n FROM agent_runs
        WHERE project_id=? AND mission_id=?`,
      setup.projectId, setup.missionId).n,
      calls: setup.adapterCounter.calls
    }, beforeRescan);
  } finally {
    bothStarted.open();
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }

  setup = null;
  scheduler = null;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d03-cancelled-branch',
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      })
    });
    const runA = await setup.createRun(setup.taskByKey('A'));
    const preparedA = await setup.prepareRun(runA);
    const queuedA = await setup.enqueueRun(runA, preparedA.version);
    const manager = createTrustedMissionRunContext({
      actor: 'owner',
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'manager',
      actions: ['cancel']
    });
    await setup.lifecycle.cancelRun(manager, {
      missionId: setup.missionId,
      runId: runA.runId,
      expectedVersion: queuedA.version,
      idempotencyKey: 'cancel-queued-branch-before-scan'
    });
    const automation = createAutomation(setup);
    scheduler = automation.scheduler;
    await runAndDrain(automation.supervisor, scheduler, true);
    await runAndDrain(automation.supervisor, scheduler, false);
    assert.deepEqual(rows(setup, `SELECT workstream_key AS workstreamKey,state
      FROM tasks ORDER BY project_number`).map(item => [item.workstreamKey, item.state]),
    [['A', 'ready'], ['B', 'done']]);
    assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
      runA.runId).state, 'cancelled');
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n, 2);
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
    assert.equal(setup.adapterCounter.calls, 1);
  } finally {
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }

  setup = null;
  scheduler = null;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d03-permission-revoked',
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      })
    });
    const runA = await setup.createRun(setup.taskByKey('A'));
    const preparedA = await setup.prepareRun(runA);
    await setup.enqueueRun(runA, preparedA.version);
    const profile = setup.repository.getAgentProfile(setup.projectId, setup.worker.id);
    setup.repository.updateAgentProfile(setup.projectId, profile.id, {
      expectedVersion: profile.version,
      permissionScope: basePermission({
        tools: ['read_file'],
        read: ['src/**'],
        write: []
      })
    });
    const automation = createAutomation(setup);
    scheduler = automation.scheduler;
    const cycle = await runAndDrain(automation.supervisor, scheduler, true);
    assert.ok(cycle.scan.waiting.some(item =>
      item.runId === runA.runId && item.code === 'RUN_PROFILE_CHANGED'));
    assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
      runA.runId).state, 'dispatching');
    assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
      runA.runId).status, 'queued');
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.lease_claimed'`, runA.runId).n, 0);
    assert.equal(setup.adapterCounter.calls, 0);
  } finally {
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }

  setup = null;
  scheduler = null;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d03-paused-mission',
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      })
    });
    setup.governance.blockMission(setup.missionContext, {
      missionId: setup.missionId,
      reason: 'operator paused dispatch',
      blockerType: 'external_dependency',
      idempotencyKey: 'pause-before-scheduler-scan'
    });
    const automation = createAutomation(setup);
    scheduler = automation.scheduler;
    const cycle = await runAndDrain(automation.supervisor, scheduler, true);
    assert.equal(cycle.scan.scannedMissions, 0);
    assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
      WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n, 0);
    assert.equal(setup.adapterCounter.calls, 0);
  } finally {
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }
  console.log('ok: D03 isolates failed/cancelled/revoked branches, respects Mission pause, and never auto-retries');
}

async function d03StartupRecoveryOrderAndDedupe() {
  const order = [];
  const scheduler = {
    maintainLeases() {
      order.push('leases');
      return { renewed: [], lost: [] };
    },
    async scanOnce() {
      order.push('scan');
      return { errors: [], waiting: [] };
    },
    async waitForIdle() {
      return [];
    },
    status() {
      return { inFlight: [], ownedLeases: [] };
    }
  };
  const supervisor = createRunSupervisor({
    scheduler,
    worktreeManager: {
      async recoverOnStartup() {
        order.push('worktree');
        return { recoveredCount: 0 };
      }
    },
    integrationManager: {
      async recoverOnStartup() {
        order.push('integration');
        return { recoveredCount: 0 };
      }
    },
    runRecoveryService: {
      async recoverOnStartup() {
        order.push('run');
        return { startedProcesses: 0 };
      }
    }
  });
  const cycle = await supervisor.runOnce({ recover: false });
  assert.deepEqual(order, ['worktree', 'integration', 'run', 'leases', 'scan']);
  assert.equal(cycle.recovery.startedProcesses, 0);
  order.length = 0;
  await supervisor.runOnce();
  assert.deepEqual(order, ['leases', 'scan']);
  console.log('ok: D03 startup recovery runs Worktree → Integration → Run before first scheduling and is not repeated');
}

async function d03WakeDuringRecoveryAndStopTimers() {
  const recoveryEntered = gate();
  const releaseRecovery = gate();
  const timerTrace = [];
  const timers = {
    setTimeout(callback, delay) {
      const handle = { kind: 'timeout', callback, delay, cleared: false };
      timerTrace.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
    setInterval(callback, delay) {
      const handle = { kind: 'interval', callback, delay, cleared: false };
      timerTrace.push(handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) handle.cleared = true;
    }
  };
  let scans = 0;
  let scanGate = null;
  const scheduler = {
    maintainLeases() {
      return { renewed: [], lost: [] };
    },
    async scanOnce() {
      scans += 1;
      if (scanGate) {
        const current = scanGate;
        current.entered.open();
        await current.release.promise;
      }
      return { errors: [], waiting: [] };
    },
    async waitForIdle() {
      return [];
    },
    pauseDispatch() {
      return { dispatchAllowed: false };
    },
    resumeDispatch() {
      return { dispatchAllowed: true };
    },
    status() {
      return { dispatchAllowed: true, inFlight: [], ownedLeases: [] };
    }
  };
  const supervisor = createRunSupervisor({
    scheduler,
    worktreeManager: {
      async recoverOnStartup() {
        recoveryEntered.open();
        await releaseRecovery.promise;
        return { recoveredCount: 0 };
      }
    },
    scanIntervalMs: 1000,
    heartbeatIntervalMs: 5000,
    timers
  });
  supervisor.start();
  const initialTimeout = timerTrace.find(item =>
    item.kind === 'timeout' && item.cleared === false);
  assert.ok(initialTimeout);
  initialTimeout.cleared = true;
  initialTimeout.callback();
  await withDeadline(recoveryEntered.promise, 'startup recovery gate');
  assert.equal(supervisor.wake(), true);
  assert.equal(supervisor.wake(), true);
  assert.equal(supervisor.wake(), true);
  assert.equal(scans, 0);
  assert.equal(timerTrace.filter(item =>
    item.kind === 'timeout' && item.cleared === false).length, 0);
  releaseRecovery.open();
  await waitForCondition(() => scans === 1, 'first scan after startup recovery');
  await waitForCondition(() => timerTrace.some(item =>
    item.kind === 'timeout' && item.cleared === false), 'deduped wake scan timer');
  assert.equal(timerTrace.filter(item =>
    item.kind === 'timeout' && item.cleared === false).length, 1);

  scanGate = { entered: gate(), release: gate() };
  const nextTimeout = timerTrace.find(item =>
    item.kind === 'timeout' && item.cleared === false);
  nextTimeout.cleared = true;
  nextTimeout.callback();
  await withDeadline(scanGate.entered.promise, 'second scan gate');
  supervisor.stop();
  scanGate.release.open();
  await waitForCondition(() => scans === 2, 'second scan finish after stop');
  assert.equal(timerTrace.filter(item =>
    item.kind === 'timeout' && item.cleared === false).length, 0);
  assert.equal(timerTrace.filter(item =>
    item.kind === 'interval' && item.cleared === false).length, 0);
  assert.equal(supervisor.status().running, false);
  console.log('ok: D03 wake dedupes during startup recovery and scan, and stop clears all timers without dispatching');
}

async function d03AsyncGuardsAndStopBoundary() {
  {
    assert.deepEqual(productionAdapters, []);
    const blocked = evaluateRunSchedulerActivation({
      requested: true,
      adapters: productionAdapters,
      verifier: null
    });
    assert.equal(blocked.allowed, false);
    assert.deepEqual(blocked.blockers, [
      'reviewed_adapter_unavailable',
      'independent_verifier_unavailable'
    ]);
    assert.equal(evaluateRunSchedulerActivation({
      requested: false,
      adapters: [{ identity: {} }],
      verifier: { id: 'test', verify() {} }
    }).allowed, false);
  }

  {
    const enteredPrepare = gate();
    const releasePrepare = gate();
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-d03-stop-during-scan',
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        })
      });
      const lifecycle = {
        ...setup.lifecycle,
        async prepareExecutionWorkspace(trusted, input) {
          enteredPrepare.open();
          await releasePrepare.promise;
          return setup.lifecycle.prepareExecutionWorkspace(trusted, input);
        }
      };
      scheduler = createMissionScheduler({
        repository: setup.repository,
        lifecycle,
        launcher: setup.launcher,
        clock: setup.clock,
        actor: 'scheduler-stop-scan'
      });
      supervisor = createRunSupervisor({
        scheduler,
        worktreeManager: setup.manager,
        integrationManager: setup.integration,
        runRecoveryService: setup.recovery
      });
      const scan = supervisor.runOnce();
      await withDeadline(enteredPrepare.promise, 'workspace preparation');
      const stopped = supervisor.stop();
      assert.equal(stopped.running, false);
      assert.equal(stopped.processStopConfirmed, false);
      releasePrepare.open();
      const cycle = await scan;
      assert.equal(cycle.scan.paused, true);
      let run = row(setup, `SELECT id,state,version FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId);
      assert.equal(run.state, 'pending');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_dispatches
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId).n, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n, 0);
      assert.equal(setup.adapterCounter.calls, 0);

      scheduler.resumeDispatch();
      const resumed = await supervisor.runOnce();
      await scheduler.waitForIdle();
      assert.equal(resumed.scan.paused, false);
      run = row(setup, `SELECT id,state FROM agent_runs WHERE id=?`, run.id);
      assert.equal(run.state, 'blocked');
      assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id).status, 'exited');
      assert.equal(setup.adapterCounter.calls, 1);
    } finally {
      releasePrepare.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    const enteredPreflight = gate();
    const releasePreflight = gate();
    let preflightCalls = 0;
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-d03-preflight-revoke',
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            preflightCalls += 1;
            enteredPreflight.open();
            await releasePreflight.promise;
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation(setup));
      await supervisor.runOnce();
      await withDeadline(enteredPreflight.promise, 'preflight before profile revoke');
      const run = row(setup, `SELECT id FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId);
      const profile = setup.repository.getAgentProfile(setup.projectId, setup.worker.id);
      setup.repository.updateAgentProfile(setup.projectId, profile.id, {
        expectedVersion: profile.version,
        permissionScope: basePermission({
          tools: ['read_file'],
          read: ['src/**'],
          write: []
        })
      });
      releasePreflight.open();
      await scheduler.waitForIdle();
      assert.equal(preflightCalls, 1);
      assert.equal(setup.adapterCounter.calls, 0);
      assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
        run.id).state, 'dispatching');
      assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id).status, 'claimed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
      assert.equal(scheduler.status().failedLaunches, 1);
    } finally {
      releasePreflight.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    const enteredPreflight = gate();
    const releasePreflight = gate();
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-d03-preflight-cancel',
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            enteredPreflight.open();
            await releasePreflight.promise;
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation(setup));
      await supervisor.runOnce();
      await withDeadline(enteredPreflight.promise, 'preflight before cancellation');
      const run = row(setup, `SELECT id,version,lease_generation FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId);
      const cancelContext = createTrustedMissionRunContext({
        actor: 'owner',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'manager',
        actions: ['cancel']
      });
      const cancelled = await setup.lifecycle.cancelRun(cancelContext, {
        missionId: setup.missionId,
        runId: run.id,
        expectedVersion: run.version,
        expectedGeneration: run.lease_generation,
        idempotencyKey: 'cancel-during-adapter-preflight'
      });
      assert.equal(cancelled.status, 'closed');
      releasePreflight.open();
      await scheduler.waitForIdle();
      assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
        run.id).state, 'cancelled');
      assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id).status, 'closed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      releasePreflight.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }
  console.log('ok: D03 production scheduling fails closed, stop halts in-flight scan dispatch, and async revoke/cancel cannot mint a permit or process');
}

async function d03PredecessorInvalidatedDuringPreflight() {
  const cPreflightEntered = gate();
  const releaseCPreflight = gate();
  let cRunId = null;
  let setup;
  let scheduler;
  let supervisor;
  try {
    setup = await createWorktreeFixture({
      name: 'scheduler-d03-predecessor-preflight',
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B'),
        workstream(fixture, 'C', { depends_on: ['A', 'B'] })
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      adapterOptions: {
        preflight: async ({ runId }) => {
          const task = setup.database.prepare(`SELECT t.workstream_key AS key
            FROM agent_runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=?`)
            .get(runId);
          if (task?.key === 'C') {
            cRunId = runId;
            cPreflightEntered.open();
            await releaseCPreflight.promise;
          }
        }
      }
    });
    ({ scheduler, supervisor } = createAutomation(setup));
    await runAndDrain(supervisor, scheduler, true);
    await runAndDrain(supervisor, scheduler, false);
    assert.equal(setup.adapterCounter.calls, 2);

    await supervisor.runOnce({ recover: false });
    await withDeadline(cPreflightEntered.promise, 'successor C adapter preflight');
    assert.ok(cRunId);
    const predecessorWorkspace = row(setup, `SELECT w.path
      FROM managed_worktrees w JOIN tasks t ON t.id=w.task_id
      WHERE w.project_id=? AND w.mission_id=? AND t.workstream_key='A'`,
    setup.projectId, setup.missionId).path;
    writeFileSync(
      path.join(predecessorWorkspace, 'preflight-drift.txt'),
      'predecessor changed during successor preflight\n'
    );
    releaseCPreflight.open();
    await scheduler.waitForIdle();

    const cRun = row(setup, `SELECT state,lease_owner,lease_generation
      FROM agent_runs WHERE id=?`, cRunId);
    assert.equal(cRun.state, 'dispatching');
    assert.equal(cRun.lease_owner, 'scheduler-scheduler-d03-predecessor-preflight');
    assert.equal(cRun.lease_generation, 1);
    assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
      cRunId).status, 'claimed');
    assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, cRunId).n, 0);
    assert.equal(setup.adapterCounter.calls, 2);
    assert.equal(row(setup, `SELECT state FROM tasks WHERE id=?`,
      setup.taskByKey('C').id).state, 'ready');
    await waitForCondition(() => scheduler.status().failedLaunches === 1,
      'rejected successor launch');
  } finally {
    releaseCPreflight.open();
    supervisor?.stop();
    if (scheduler) await scheduler.waitForIdle().catch(() => {});
    if (setup) await setup.cleanup();
  }
  console.log('ok: D03 predecessor workspace drift during successor preflight prevents permit and execution');
}

async function r1EntrySelectionRules() {
  const inherited = { ...process.env };
  delete inherited.MINIMAP_SCHEDULER_TEST_CASE;
  const legacy = spawnSync(
    process.execPath,
    ['tools/mission-scheduler-test.mjs'],
    {
      cwd: process.cwd(),
      env: { ...inherited, MINIMAP_SCHEDULER_TEST_CASE: 'd03-startup' },
      encoding: 'utf8',
      timeout: 30000
    }
  );
  assert.equal(legacy.status, 1);
  assert.match(legacy.stderr, /MINIMAP_SCHEDULER_TEST_CASE is retired/);
  assert.doesNotMatch(legacy.stdout, /PASS S46/);

  const unknown = spawnSync(
    process.execPath,
    ['tools/mission-scheduler-test.mjs', '--case=arch-unknown'],
    {
      cwd: process.cwd(),
      env: inherited,
      encoding: 'utf8',
      timeout: 30000
    }
  );
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown developer case: arch-unknown/);
  assert.equal((unknown.stdout.match(/^ok:/gm) || []).length, 0);

  const valid = spawnSync(
    process.execPath,
    ['tools/mission-scheduler-test.mjs', '--case=d03-startup'],
    {
      cwd: process.cwd(),
      env: inherited,
      encoding: 'utf8',
      timeout: 120000
    }
  );
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal((valid.stdout.match(/^ok:/gm) || []).length, 1);
  assert.match(valid.stdout, /D03 startup recovery/);
  console.log('ok: R1-04 retired environment selection cannot silently trim registered S46 execution');
}

async function r1PreflightDeadlineFailureAndDrain() {
  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const entered = gate();
    const release = gate();
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-preflight-timeout',
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            entered.open();
            await release.promise;
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation(setup, {
        actor: 'scheduler-r1-timeout',
        leaseTtlSeconds: 30,
        schedulerOptions: { preflightTimeoutSeconds: 30 }
      }));
      const cycle = supervisor.runOnce();
      await withDeadline(entered.promise, 'stalled preflight');
      clock.advance(29999);
      const first = await supervisor.heartbeatOnce();
      assert.equal(first.renewed.length, 1);
      assert.equal(scheduler.status().inFlight.length, 1);
      assert.equal(row(setup, `SELECT state FROM agent_runs
        WHERE project_id=? AND mission_id=?`,
      setup.projectId, setup.missionId).state, 'dispatching');
      clock.advance(1);
      const second = await supervisor.heartbeatOnce();
      assert.equal(second.renewed.length, 0);
      await withDeadline(scheduler.waitForIdle(), 'timed-out launch settlement');
      await cycle;

      const run = row(setup, `SELECT id,state,attempt,lease_owner,lease_generation
        FROM agent_runs WHERE project_id=? AND mission_id=?`,
      setup.projectId, setup.missionId);
      assert.equal(run.state, 'failed');
      assert.equal(run.attempt, 1);
      assert.equal(run.lease_owner, null);
      assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id).status, 'closed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, run.id).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
      assert.equal(setup.adapterCounter.calls, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE run_id=? AND status='pending'`, run.id).n, 1);

      release.open();
      clock.advance(60000);
      supervisor.stop();
      const restarted = createAutomation(setup, {
        actor: 'scheduler-r1-timeout-restarted',
        leaseTtlSeconds: 30,
        schedulerOptions: { preflightTimeoutSeconds: 30 }
      });
      scheduler = restarted.scheduler;
      supervisor = restarted.supervisor;
      await runAndDrain(supervisor, scheduler, false);
      assert.equal(row(setup, `SELECT lease_generation AS generation
        FROM agent_runs WHERE id=?`, run.id).generation, 1);
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const entered = gate();
    const release = gate();
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-preflight-timeout-after',
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            entered.open();
            await release.promise;
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation(setup, {
        actor: 'scheduler-r1-timeout-after',
        leaseTtlSeconds: 30,
        schedulerOptions: { preflightTimeoutSeconds: 30 }
      }));
      const cycle = supervisor.runOnce();
      await withDeadline(entered.promise, 'post-deadline stalled preflight');
      clock.advance(15000);
      const renewed = await supervisor.heartbeatOnce();
      assert.equal(renewed.renewed.length, 1);
      clock.advance(15001);
      const heartbeat = await supervisor.heartbeatOnce();
      assert.equal(heartbeat.renewed.length, 0);
      await withDeadline(
        scheduler.waitForIdle(), 'post-deadline launch settlement'
      );
      await cycle;
      const run = row(setup, `SELECT id,state,lease_owner FROM agent_runs
        WHERE project_id=? AND mission_id=?`,
      setup.projectId, setup.missionId);
      assert.equal(run.state, 'failed');
      assert.equal(run.lease_owner, null);
      assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.id).status, 'closed');
      release.open();
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    let aRunId = null;
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-independent-slot',
        workstreams: fixture => [
          workstream(fixture, 'A'),
          workstream(fixture, 'B')
        ],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async ({ runId }) => {
            if (runId === aRunId) {
              throw createRuntimeError('AUTH_FAILED', 'fixture authentication failure');
            }
          }
        }
      });
      const { runA } = await prepareTwoQueued(setup, {
        aParallelizable: true,
        bParallelizable: true
      });
      aRunId = runA.runId;
      ({ scheduler, supervisor } = createAutomation(setup, {
        actor: 'scheduler-r1-slot'
      }));
      await runAndDrain(supervisor, scheduler, true);
      await runAndDrain(supervisor, scheduler, false);

      const states = rows(setup, `SELECT t.workstream_key AS workstreamKey,
          a.state,d.status,a.attempt,a.lease_generation AS generation
        FROM agent_runs a JOIN run_dispatches d ON d.run_id=a.id
        JOIN tasks t ON t.id=a.task_id ORDER BY t.workstream_key`);
      const a = states.find(item => item.workstreamKey === 'A');
      const b = states.find(item => item.workstreamKey === 'B');
      assert.equal(a.state, 'failed');
      assert.equal(a.status, 'closed');
      assert.equal(a.attempt, 1);
      assert.equal(a.generation, 1);
      assert.equal(b.generation, 1);
      assert.ok(['blocked', 'completed'].includes(b.state));
      assert.notEqual(b.status, 'queued');
      assert.equal(setup.adapterCounter.calls, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, aRunId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, aRunId).n, 0);
      const failureDecision = row(setup, `SELECT id,context_json
        FROM human_decisions
        WHERE run_id=? AND status='pending'
          AND json_extract(context_json,'$.kind')='run_failure_policy'
        ORDER BY requested_at DESC,id DESC LIMIT 1`, aRunId);
      assert.ok(failureDecision);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: failureDecision.id,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'credential repaired' },
        idempotencyKey: 'r1-authorize-retry-after-auth'
      });
      const retryContext = createTrustedMissionRunContext({
        actor: 'owner',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'manager',
        actions: ['retry-run']
      });
      const retried = await setup.lifecycle.retryRun(retryContext, {
        missionId: setup.missionId,
        runId: aRunId,
        expectedGeneration: a.generation,
        expectedAttempt: a.attempt,
        idempotencyKey: 'r1-explicit-retry-after-auth'
      });
      assert.equal(retried.attempt, 2);
      assert.equal(retried.humanDecisionId, failureDecision.id);
    } finally {
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    const entered = gate();
    const release = gate();
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-drain-preparation',
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        })
      });
      const lifecycle = {
        ...setup.lifecycle,
        async prepareExecutionWorkspace(trusted, input) {
          entered.open();
          await release.promise;
          return setup.lifecycle.prepareExecutionWorkspace(trusted, input);
        }
      };
      ({ scheduler, supervisor } = createAutomation({ ...setup, lifecycle }, {
        actor: 'scheduler-r1-drain'
      }));
      const cycle = supervisor.runOnce();
      await withDeadline(entered.promise, 'delayed workspace preparation');
      supervisor.stop();
      let drained = false;
      const draining = supervisor.drain().then(value => {
        drained = true;
        return value;
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(drained, false);
      assert.equal(supervisor.status().cycleInFlight, true);
      release.open();
      await cycle;
      const result = await withDeadline(draining, 'drain after preparation');
      assert.equal(result.inFlight, 0);
      assert.equal(result.scanInFlight, 0);
      const run = row(setup, `SELECT id,state FROM agent_runs
        WHERE project_id=? AND mission_id=?`, setup.projectId, setup.missionId);
      assert.equal(run.state, 'pending');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.id).n, 0);
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }
  console.log('ok: R1-02 preflight timeout persists bounded failure, frees ready slots, and drain waits for scan work');
}

async function r1LaunchFinalGuardsAcrossAsyncWaits() {
  const createGuardedAutomation = (setup, worktreeManager, actor) => {
    const launcher = createMissionRunLauncher({
      repository: setup.repository,
      runtimeMatrix: setup.runtimeMatrix,
      adapters: [setup.adapter],
      worktreeManager,
      integrationManager: setup.integration,
      currentTime: () => setup.clock().toISOString()
    });
    const lifecycle = createMissionRunLifecycleService({
      repository: setup.repository,
      runtimeMatrix: setup.runtimeMatrix,
      launcher,
      verifier: deterministicVerifier(),
      worktreeManager,
      integrationManager: setup.integration,
      clock: setup.clock
    });
    const scheduler = createMissionScheduler({
      repository: setup.repository,
      lifecycle,
      launcher,
      clock: setup.clock,
      actor,
      leaseTtlSeconds: 30
    });
    const supervisor = createRunSupervisor({
      scheduler,
      worktreeManager,
      integrationManager: setup.integration,
      runRecoveryService: setup.recovery
    });
    return { launcher, lifecycle, scheduler, supervisor };
  };
  const pausedManager = (setup, purpose, entered, release) => {
    let paused = false;
    return new Proxy({ ...setup.manager }, {
      get(target, property) {
        if (property !== 'verifyRunWorkspace') return target[property];
        return async input => {
          const value = await target.verifyRunWorkspace(input);
          if (!paused && input.purpose === purpose) {
            paused = true;
            entered.open();
            await release.promise;
          }
          return value;
        };
      }
    });
  };
  const cancelRun = async (setup, lifecycle, idempotencyKey) => {
    const run = row(setup, `SELECT id,version,lease_generation
      FROM agent_runs WHERE project_id=? AND mission_id=?`,
    setup.projectId, setup.missionId);
    return lifecycle.cancelRun(createTrustedMissionRunContext({
      actor: 'owner',
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'manager',
      actions: ['cancel']
    }), {
      missionId: setup.missionId,
      runId: run.id,
      expectedVersion: run.version,
      expectedGeneration: run.lease_generation,
      idempotencyKey
    });
  };
  const narrowProfile = setup => {
    const profile = setup.repository.getAgentProfile(
      setup.projectId, setup.worker.id
    );
    setup.repository.updateAgentProfile(setup.projectId, profile.id, {
      expectedVersion: profile.version,
      permissionScope: basePermission({
        tools: ['read_file'],
        read: ['src/**'],
        write: []
      })
    });
  };

  {
    const entered = gate();
    const release = gate();
    let preflightCalls = 0;
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-stop-before-permit',
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            preflightCalls += 1;
          }
        }
      });
      const manager = pausedManager(setup, 'pre-adapter', entered, release);
      ({ scheduler, supervisor } = createGuardedAutomation(
        setup, manager, 'scheduler-r1-stop-before-permit'
      ));
      const cycle = supervisor.runOnce();
      await withDeadline(entered.promise, 'pre-adapter workspace pause');
      supervisor.stop();
      await withDeadline(scheduler.waitForIdle(), 'stopped preflight');
      assert.equal(preflightCalls, 0);

      release.open();
      await new Promise(resolve => setTimeout(resolve, 30));
      scheduler.resumeDispatch();
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(preflightCalls, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n, 0);

      await cycle;
      const resumed = await supervisor.runOnce();
      await scheduler.waitForIdle();
      assert.equal(resumed.scan.paused, false);
      assert.equal(preflightCalls, 1);
      assert.equal(setup.adapterCounter.calls, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n, 1);
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const entered = gate();
    const release = gate();
    let hooks = 0;
    let setup;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-manual-post-permit',
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            hooks += 1;
          }
        }
      });
      const manager = pausedManager(setup, 'post-permit', entered, release);
      const { launcher, supervisor } = createGuardedAutomation(
        setup, manager, 'unused-manual-scheduler'
      );
      const created = await setup.createRun(setup.taskByKey('A'));
      const prepared = await setup.prepareRun(created);
      await setup.enqueueRun(created, prepared.version);
      const claimed = await setup.claimRun(created);
      const launch = launcher.launch(createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      }), {
        runId: created.runId,
        expectedGeneration: claimed.generation,
        idempotencyKey: 'r1-manual-post-permit-launch'
      });
      await withDeadline(entered.promise, 'manual post-permit pause');
      narrowProfile(setup);
      release.open();
      const result = await withDeadline(launch, 'manual launch settlement');
      assert.equal(hooks, 1);
      assert.equal(result.dispatchStatus, 'uncertain');
      assert.equal(setup.adapterCounter.calls, 0);
      assert.equal(setup.adapterCounter.observations.length, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, created.runId).n, 1);
      supervisor.stop();
    } finally {
      release.open();
      if (setup) await setup.cleanup();
    }
  }

  for (const mode of ['cancel', 'expired', 'profile']) {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const entered = gate();
    const release = gate();
    let hooks = 0;
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: `scheduler-r1-pre-${mode}`,
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            hooks += 1;
          }
        }
      });
      const manager = pausedManager(setup, 'pre-adapter', entered, release);
      let lifecycle;
      ({ lifecycle, scheduler, supervisor } = createGuardedAutomation(
        setup, manager, `scheduler-r1-pre-${mode}`
      ));
      const cycle = supervisor.runOnce();
      await withDeadline(entered.promise, `pre-adapter ${mode}`);
      if (mode === 'cancel') {
        await cancelRun(setup, lifecycle, 'r1-pre-cancel');
      } else if (mode === 'expired') {
        clock.advance(30000);
        setup.repository.recoverDispatchesOnStartup();
      } else {
        narrowProfile(setup);
      }
      release.open();
      await cycle;
      await scheduler.waitForIdle();
      assert.equal(hooks, 0, `${mode} must not reach Adapter preflight`);
      assert.equal(setup.adapterCounter.calls, 0, `${mode} must not execute`);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n, 0);
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  for (const mode of ['cancel', 'expired', 'profile', 'stop']) {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const entered = gate();
    const release = gate();
    let hooks = 0;
    let setup;
    let lifecycle;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: `scheduler-r1-post-${mode}`,
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        adapterOptions: {
          preflight: async () => {
            hooks += 1;
          }
        }
      });
      const manager = pausedManager(setup, 'post-permit', entered, release);
      ({ lifecycle, scheduler, supervisor } = createGuardedAutomation(
        setup, manager, `scheduler-r1-post-${mode}`
      ));
      const cycle = supervisor.runOnce();
      await withDeadline(entered.promise, `post-permit ${mode}`);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE project_id=? AND mission_id=? AND type='run.launch_requested'`,
      setup.projectId, setup.missionId).n, 1);
      assert.equal(setup.adapterCounter.calls, 0);
      if (mode === 'cancel') {
        await cancelRun(setup, lifecycle, 'r1-post-cancel');
      } else if (mode === 'expired') {
        clock.advance(30000);
        setup.repository.recoverDispatchesOnStartup();
      } else if (mode === 'profile') {
        narrowProfile(setup);
      } else {
        supervisor.stop();
      }
      release.open();
      await cycle;
      await withDeadline(scheduler.waitForIdle(), `post-permit ${mode} idle`);
      assert.equal(hooks, 1);
      assert.equal(setup.adapterCounter.calls, 0, `${mode} must not start execution`);
      assert.equal(setup.adapterCounter.observations.length, 0);
      const state = row(setup, `SELECT d.status
        FROM run_dispatches d WHERE d.project_id=? AND d.mission_id=?`,
      setup.projectId, setup.missionId);
      assert.equal(state.status, 'uncertain');
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }
  console.log('ok: R1-01 stop identity, pre-adapter invalidation, and post-permit races cannot create new permits or children');
}

async function r1ProviderRateLimitRecoveryAndConcurrency() {
  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    let preflightCalls = 0;
    let setup;
    let scheduler;
    let supervisor;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r1-rate-recovery',
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 2,
          maxAttempts: 1
        },
        adapterOptions: {
          preflight: async () => {
            preflightCalls += 1;
            throw createRuntimeError('RATE_LIMITED', 'fixture provider limit');
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation(setup, {
        actor: 'scheduler-r1-rate-recovery'
      }));
      await runAndDrain(supervisor, scheduler, true);
      const initial = providerRateLimitSnapshot(setup).at(-1);
      assert.equal(initial.status, 'exhausted');
      assert.equal(initial.failureCount, 1);
      assert.equal(providerRateLimitSnapshot(setup).length, 1);

      const other = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'same_provider',
        prefix: 'SAMEP'
      });
      const provider = setup.identity.provider;
      const claimOther = async key => await other.lifecycle.claimExecutionRun(
        other.workerContext,
        {
          missionId: other.missionId,
          runId: other.runId,
          ttlSeconds: 30,
          idempotencyKey: key
        }
      );
      await assert.rejects(
        () => claimOther('r1-other-before'),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );

      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: initial.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort', reason: 'operator declined retry' },
        idempotencyKey: 'r1-reject-initial'
      });
      await assert.rejects(
        () => claimOther('r1-other-after-reject'),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );

      let read = other.governance.readMission(other.missionContext, {
        missionId: other.missionId
      });
      let limit = read.providerRateLimits.find(item => item.provider === provider);
      assert.equal(limit.status, 'exhausted');
      assert.equal(limit.revision, initial.revision);
      assert.equal(limit.canRequestRecovery, true);

      const member = createTrustedMissionContext({
        actor: 'read-only-member',
        projectId: other.projectId,
        role: 'member'
      });
      assert.throws(() => other.governance.createHumanDecision(member, {
        missionId: other.missionId,
        runId: other.runId,
        type: 'clarification',
        title: 'Unauthorized recovery',
        question: 'Should this fail?',
        context: {
          kind: 'provider_rate_limit_reauthorization',
          provider,
          rateLimitRevision: limit.revision
        },
        options: [
          { action: 'retry', label: 'Retry' },
          { action: 'abort', label: 'Abort' }
        ],
        riskLevel: 'low',
        idempotencyKey: 'r1-member-recovery'
      }), { code: 'PERMISSION_DENIED' });

      const createRecovery = (revision, key, expiresAt = null) =>
        other.governance.createHumanDecision(other.missionContext, {
          missionId: other.missionId,
          runId: other.runId,
          type: 'clarification',
          title: 'Authorize a new Provider limit cycle',
          question: 'Has the Provider limit been reviewed?',
          context: {
            kind: 'provider_rate_limit_reauthorization',
            provider,
            rateLimitRevision: revision
          },
          options: [
            { action: 'retry', label: 'Authorize one new cycle' },
            { action: 'abort', label: 'Keep blocked' }
          ],
          riskLevel: 'low',
          ...(expiresAt ? { expiresAt } : {}),
          idempotencyKey: key
        });

      const expiring = createRecovery(
        limit.revision,
        'r1-expiring-recovery',
        new Date(clock.read().getTime() + 1000).toISOString()
      );
      assert.throws(() => setup.governance.resolveHumanDecision(
        setup.missionContext,
        {
          missionId: other.missionId,
          decisionId: expiring.id,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: 'r1-wrong-scope-resolve'
        }
      ), { code: 'MISSION_NOT_FOUND' });
      clock.advance(1000);
      other.governance.expireDecisions(other.missionContext, {
        missionId: other.missionId,
        idempotencyKey: 'r1-expire-recovery'
      });
      assert.equal(setup.repository.getHumanDecision({
        projectId: other.projectId,
        missionId: other.missionId,
        id: expiring.id
      }).status, 'expired');
      await assert.rejects(
        () => claimOther('r1-other-after-expiry'),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );

      const recovery = createRecovery(
        limit.revision,
        'r1-valid-recovery'
      );
      assert.throws(() => createRecovery(
        limit.revision,
        'r1-duplicate-recovery'
      ), { code: 'PROVIDER_RATE_LIMIT_DECISION_ACTIVE' });
      assert.throws(() => other.governance.resolveHumanDecision(member, {
        missionId: other.missionId,
        decisionId: recovery.id,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: 'r1-member-resolve'
      }), { code: 'PERMISSION_DENIED' });
      assert.throws(() => other.governance.resolveHumanDecision(
        other.missionContext,
        {
          missionId: other.missionId,
          decisionId: recovery.id,
          outcome: 'approved',
          resolution: { action: 'abort' },
          idempotencyKey: 'r1-wrong-recovery-action'
        }
      ), { code: 'INVALID_PROVIDER_RATE_LIMIT_RESOLUTION' });
      other.governance.resolveHumanDecision(other.missionContext, {
        missionId: other.missionId,
        decisionId: recovery.id,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'Provider quota reviewed' },
        idempotencyKey: 'r1-approve-recovery'
      });

      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        assert.equal(reopenedRepository.assessRunDispatchEligibility({
          projectId: other.projectId,
          missionId: other.missionId,
          runId: other.runId
        }).eligible, true);
      } finally {
        reopened.close();
      }

      setup.database.exec(`CREATE TRIGGER r1_clear_commit_failure
        BEFORE INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
        BEGIN SELECT RAISE(ABORT,'r1_clear_failure'); END;`);
      await assert.rejects(
        () => claimOther('r1-claim-after-approval'),
        error => error?.code === 'ERR_SQLITE_ERROR'
      );
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE type='scheduler.provider_rate_limit'
          AND json_extract(payload_json,'$.status')='cleared'`
      ).n, 0);
      assert.equal(row(setup, `SELECT lease_generation AS generation
        FROM agent_runs WHERE id=?`, other.runId).generation, 0);
      setup.database.exec('DROP TRIGGER r1_clear_commit_failure;');

      const claimedB = await claimOther('r1-claim-after-approval');
      assert.equal(claimedB.generation, 1);
      let limits = providerRateLimitSnapshot(setup, provider);
      assert.equal(limits.at(-1).status, 'cleared');
      assert.equal(limits.filter(item => item.status === 'cleared').length, 1);

      const requeueInput = {
        projectId: other.projectId,
        missionId: other.missionId,
        runId: other.runId,
        actor: 'provider-b-worker',
        expectedGeneration: claimedB.generation,
        idempotencyKey: 'r1-second-exhaustion',
        preflightStartedAt: clock.read().toISOString(),
        preflightRateLimitCycleRevision: limits.at(-1).revision,
        baseDelaySeconds: 1,
        maxDelaySeconds: 2,
        maxAttempts: 1,
        failureCode: 'RATE_LIMITED',
        failureSummary: 'fixture second Provider exhaustion'
      };
      const requeued = setup.repository.deferRateLimitedRun(
        requeueInput,
        providerRateLimitObservationFor(setup, requeueInput)
      );
      assert.equal(requeued.rateLimited, true);
      limits = providerRateLimitSnapshot(setup, provider);
      assert.equal(limits.at(-1).status, 'exhausted');
      assert.equal(limits.at(-1).failureCount, 1);
      await assert.rejects(
        () => claimOther('r1-other-after-second-exhaustion'),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );

      const secondInitial = limits.at(-1);
      other.governance.resolveHumanDecision(other.missionContext, {
        missionId: other.missionId,
        decisionId: secondInitial.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r1-reject-second-initial'
      });
      const secondRecovery = createRecovery(
        secondInitial.revision,
        'r1-second-recovery'
      );
      other.governance.resolveHumanDecision(other.missionContext, {
        missionId: other.missionId,
        decisionId: secondRecovery.id,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: 'r1-approve-second-recovery'
      });
      const claimedAgain = await claimOther('r1-other-recovered-again');
      assert.equal(claimedAgain.generation, 2);
      limits = providerRateLimitSnapshot(setup, provider);
      assert.equal(limits.filter(item => item.status === 'cleared').length, 2);
      assert.equal(preflightCalls, 1);
    } finally {
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      if (setup) await setup.cleanup();
    }
  }

  for (const mode of ['second-before-hook', 'both-in-hook']) {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const entered = gate();
    const release = gate();
    const calls = [];
    let aId = null;
    let bId = null;
    let setup;
    try {
      setup = await createWorktreeFixture({
        name: `scheduler-r1-dual-${mode}`,
        clock: clock.clock,
        workstreams: fixture => [
          workstream(fixture, 'A'),
          workstream(fixture, 'B')
        ],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 2
        }),
        adapterOptions: {
          preflight: async ({ runId }) => {
            calls.push(runId);
            if (mode === 'both-in-hook') {
              if (calls.length === 2) entered.open();
              await release.promise;
            }
            throw createRuntimeError('RATE_LIMITED', 'fixture dual limit');
          }
        }
      });
      const { runA, runB } = await prepareTwoQueued(setup, {
        aParallelizable: true,
        bParallelizable: true
      });
      aId = runA.runId;
      bId = runB.runId;
      const pausedManager = mode === 'second-before-hook'
        ? new Proxy({ ...setup.manager }, {
          get(target, property) {
            if (property !== 'verifyRunWorkspace') return target[property];
            return async input => {
              const value = await target.verifyRunWorkspace(input);
              if (input.purpose === 'pre-adapter' && input.runId === bId) {
                entered.open();
                await release.promise;
              }
              return value;
            };
          }
        })
        : setup.manager;
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [setup.adapter],
        worktreeManager: pausedManager,
        integrationManager: setup.integration,
        currentTime: () => setup.clock().toISOString(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      const claimA = await setup.claimRun(runA);
      const claimB = await setup.claimRun(runB);
      const worker = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const launch = (run, generation, key) => launcher.launch(worker, {
        runId: run.runId,
        expectedGeneration: generation,
        idempotencyKey: key
      });

      let aPending = null;
      let bPending = null;
      if (mode === 'second-before-hook') {
        bPending = launch(runB, claimB.generation, 'r1-dual-b');
        await withDeadline(entered.promise, 'dual second before hook');
        aPending = launch(runA, claimA.generation, 'r1-dual-a');
        await aPending;
        release.open();
        await bPending;
      } else {
        aPending = launch(runA, claimA.generation, 'r1-dual-a');
        bPending = launch(runB, claimB.generation, 'r1-dual-b');
        await withDeadline(entered.promise, 'dual both in adapter preflight');
        release.open();
        await Promise.all([aPending, bPending]);
      }

      const limits = providerRateLimitSnapshot(setup);
      assert.equal(limits.length, 1);
      assert.equal(limits[0].status, 'exhausted');
      assert.equal(limits[0].failureCount, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE project_id=? AND mission_id=? AND status='pending'`,
      setup.projectId, setup.missionId).n, 1);
      assert.equal(setup.adapterCounter.calls, 0);
      if (mode === 'second-before-hook') {
        assert.deepEqual(calls, [aId]);
      } else {
        assert.deepEqual(new Set(calls), new Set([aId, bId]));
      }
    } finally {
      release.open();
      if (setup) await setup.cleanup();
    }
  }
  console.log('ok: R1-03 current Provider revision has one effective disposition, explicit recovery across projects, and detached replay');
}

function capturedError(run) {
  try {
    run();
    return null;
  } catch (error) {
    return error;
  }
}

async function capturedRejection(run) {
  try {
    await run();
    return null;
  } catch (error) {
    return error;
  }
}

async function startTrackedAttempt(setup, run, {
  tokens = 0,
  failureCode = null,
  usage = null
} = {}) {
  const prepared = await setup.prepareRun(run);
  await setup.enqueueRun(run, prepared.version);
  const claim = await setup.claimRun(run);
  const worker = {
    projectId: setup.projectId,
    missionId: setup.missionId,
    runId: run.runId,
    actor: 'worker',
    expectedGeneration: claim.generation
  };
  setup.repository.beginRunLaunch({
    ...worker,
    idempotencyKey: `${setup.name}-${run.runId}-launch`
  });
  setup.repository.confirmRunStarted({
    ...worker,
    executorSessionId: `${setup.name}-${run.runId}-session`,
    processId: null,
    idempotencyKey: `${setup.name}-${run.runId}-started`
  });
  const reportedUsage = usage || (tokens > 0 ? {
    tokens,
    cost_micros: 0,
    wall_time_seconds: 1,
    turns: 1
  } : null);
  if (reportedUsage) {
    setup.repository.appendWorkerEvent({
      ...worker,
      event: {
        id: `${setup.name}-${run.runId}-usage`,
        type: 'run.usage',
        summary: 'R2 budget fixture usage',
        payload: { usage: reportedUsage }
      }
    });
  }
  const closed = failureCode === null ? null : setup.repository.recordFailedRun({
    ...worker,
    idempotencyKey: `${setup.name}-${run.runId}-failed`,
    failureCode,
    failureSummary: `R2 ${failureCode} fixture`,
    exitCode: null
  });
  return { worker, claim, closed };
}

function retryBoundarySnapshot(setup) {
  return {
    runs: rows(setup, `SELECT id,attempt,state,version,lease_generation AS generation,
        lease_owner AS leaseOwner
      FROM agent_runs ORDER BY id`),
    dispatches: rows(setup, `SELECT run_id AS runId,status
      FROM run_dispatches ORDER BY run_id`),
    policyBindings: row(setup, `SELECT count(*) AS n FROM run_events
      WHERE type='run.execution_policy_bound'`).n,
    retryEvents: row(setup, `SELECT count(*) AS n FROM run_events
      WHERE type='run.attempt_retried'`).n,
    permits: row(setup, `SELECT count(*) AS n FROM run_events
      WHERE type='run.launch_requested'`).n,
    retryReceipts: row(setup, `SELECT count(*) AS n FROM execution_commands
      WHERE operation='retry'`).n,
    failurePolicies: row(setup, `SELECT count(*) AS n FROM run_events
      WHERE type='run.failure_policy_evaluated'`).n
  };
}

async function r2RetryHardLimits() {
  for (const tokens of [999, 1000, 1001]) {
    const setup = await createWorktreeFixture({
      name: `scheduler-r2-budget-${tokens}`,
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      })
    });
    let supervisor = null;
    let scheduler = null;
    try {
      const run = await setup.createRun(setup.tasks.find(task =>
        task.workstreamKey === 'A'));
      const { claim, closed } = await startTrackedAttempt(setup, run, {
        tokens,
        failureCode: 'RATE_LIMITED'
      });
      const retryContext = createTrustedMissionRunContext({
        actor: 'owner',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'manager',
        actions: ['retry-run']
      });
      const retry = key => setup.lifecycle.retryRun(retryContext, {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: claim.generation,
        expectedAttempt: 1,
        idempotencyKey: key
      });
      if (tokens < 1000) {
        assert.equal(closed.failurePolicy.reason, 'RETRY_ALLOWED');
        const first = retry('r2-retry-success');
        assert.equal(first.attempt, 2);
        const replay = retry('r2-retry-success');
        assert.equal(replay.attempt, 2);
        assert.equal(replay.replayed, true);
        assert.throws(() => retry('r2-retry-competing-key'), {
          code: 'RUN_RETRY_ALREADY_CREATED'
        });
        assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs`).n, 2);

        ({ scheduler, supervisor } = createAutomation(setup, {
          actor: `scheduler-r2-budget-${tokens}`
        }));
        await runAndDrain(supervisor, scheduler, true);
        assert.equal(setup.adapterCounter.calls, 1);
        assert.equal(row(setup, `SELECT state FROM agent_runs WHERE attempt=2`).state,
          'blocked');
      } else {
        assert.equal(closed.failurePolicy.reason, 'BUDGET_EXHAUSTED');
        assert.ok(closed.failurePolicy.decisionId);
        assert.throws(() => retry('r2-retry-before-decision'), {
          code: 'RUN_RETRY_NOT_ALLOWED'
        });
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: closed.failurePolicy.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry', reason: 'operator cannot expand budget' },
          idempotencyKey: 'r2-approve-budget-retry'
        });
        const before = retryBoundarySnapshot(setup);
        const rejected = capturedError(() => retry('r2-retry-after-decision'));
        assert.equal(rejected?.code, 'RUN_RETRY_NOT_ALLOWED');
        assert.equal(rejected?.details?.reason, 'BUDGET_EXHAUSTED');
        assert.deepEqual(retryBoundarySnapshot(setup), before);
        assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
          run.runId).state, 'failed');
        assert.equal(setup.adapterCounter.calls, 0);
      }
    } finally {
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }

  {
    const setup = await createWorktreeFixture({
      name: 'scheduler-r2-retry-budget-change',
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      })
    });
    try {
      const runA = await setup.createRun(setup.tasks.find(task =>
        task.workstreamKey === 'A'));
      const { claim: claimA, closed } = await startTrackedAttempt(setup, runA, {
        tokens: 1,
        failureCode: 'AUTH_FAILED'
      });
      assert.equal(closed.failurePolicy.reason, 'FAILURE_NOT_RETRYABLE');
      assert.ok(closed.failurePolicy.decisionId);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: closed.failurePolicy.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'credentials repaired' },
        idempotencyKey: 'r2-approve-before-budget-change'
      });

      const runB = await setup.createRun(setup.tasks.find(task =>
        task.workstreamKey === 'B'));
      await startTrackedAttempt(setup, runB, { tokens: 100000 });
      const retryContext = createTrustedMissionRunContext({
        actor: 'owner',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'manager',
        actions: ['retry-run']
      });
      const before = retryBoundarySnapshot(setup);
      const rejected = capturedError(() => setup.lifecycle.retryRun(retryContext, {
        missionId: setup.missionId,
        runId: runA.runId,
        expectedGeneration: claimA.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r2-retry-after-mission-budget-change'
      }));
      assert.equal(rejected?.code, 'RUN_RETRY_NOT_ALLOWED');
      assert.equal(rejected?.details?.reason, 'BUDGET_EXHAUSTED');
      assert.deepEqual(retryBoundarySnapshot(setup), before);
      assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
        runA.runId).state, 'failed');
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = await createWorktreeFixture({
      name: 'scheduler-r2-retry-side-effects',
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      }),
      workerPermissionOverrides: {
        deny: ['delete_file', 'push_protected_branch'],
        external_side_effects: {
          mode: 'allowlist',
          allow: ['deploy']
        }
      }
    });
    try {
      const run = await setup.createRun(setup.tasks[0]);
      const { claim, closed } = await startTrackedAttempt(setup, run, {
        tokens: 1,
        failureCode: 'AUTH_FAILED'
      });
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: closed.failurePolicy.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'credentials repaired' },
        idempotencyKey: 'r2-approve-side-effect-retry'
      });
      const retryContext = createTrustedMissionRunContext({
        actor: 'owner',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'manager',
        actions: ['retry-run']
      });
      const before = retryBoundarySnapshot(setup);
      const rejected = capturedError(() => setup.lifecycle.retryRun(retryContext, {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r2-retry-with-unknown-side-effects'
      }));
      assert.equal(rejected?.code, 'RUN_RETRY_NOT_ALLOWED');
      assert.equal(rejected?.details?.reason, 'SIDE_EFFECTS_UNKNOWN');
      assert.deepEqual(retryBoundarySnapshot(setup), before);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R2-01 explicit retry cannot override exhausted budget or unknown side effects, while bounded retry replay and normal execution remain');
}

async function r2ProviderRateLimitCycleFence() {
  for (const mode of ['before-clear', 'after-clear']) {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const ready = gate();
    const release = gate();
    const calls = [];
    let runAId = null;
    let runBId = null;
    let setup;
    try {
      setup = await createWorktreeFixture({
        name: `scheduler-r2-cycle-${mode}`,
        clock: clock.clock,
        workstreams: fixture => [
          workstream(fixture, 'A'),
          workstream(fixture, 'B')
        ],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 2
        }),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        adapterOptions: {
          preflight: async ({ runId }) => {
            calls.push(runId === runAId ? 'A' : 'B');
            if (runId === runBId) {
              ready.open();
              await release.promise;
            }
            throw createRuntimeError('RATE_LIMITED', 'fixture cycle limit');
          }
        }
      });
      const { runA, runB } = await prepareTwoQueued(setup, {
        aParallelizable: true,
        bParallelizable: true
      });
      runAId = runA.runId;
      runBId = runB.runId;
      const claimA = await setup.claimRun(runA);
      const claimB = await setup.claimRun(runB);
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [setup.adapter],
        worktreeManager: setup.manager,
        integrationManager: setup.integration,
        currentTime: () => setup.clock().toISOString(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      const worker = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const launch = (runId, generation, key) => launcher.launch(worker, {
        runId,
        expectedGeneration: generation,
        idempotencyKey: key
      });
      const oldBKey = `r2-cycle-${mode}-b`;
      const pendingB = launch(runBId, claimB.generation, oldBKey);
      await withDeadline(ready.promise, 'R2-02 B preflight gate');
      const firstA = await launch(
        runAId, claimA.generation, `r2-cycle-${mode}-a`
      );
      assert.equal(firstA.rateLimited, true);
      assert.equal(firstA.queued, true);
      assert.equal(firstA.incremented ?? firstA.rateLimit?.failureCount, 1);
      let limits = providerRateLimitSnapshot(setup);
      assert.equal(limits.length, 1);
      assert.equal(limits[0].status, 'exhausted');
      assert.equal(limits[0].revision, 1);
      assert.equal(limits[0].cycleRevision, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE json_extract(context_json,'$.kind')='provider_rate_limit_exhausted'
          AND status='pending'`).n, 1);

      if (mode === 'before-clear') {
        release.open();
        const lateB = await pendingB;
        assert.equal(lateB.rateLimited, true);
        assert.equal(lateB.queued, true);
        assert.equal(lateB.replayed, false);
        limits = providerRateLimitSnapshot(setup);
        assert.equal(limits.length, 1);
        assert.equal(limits.at(-1).revision, 1);
        assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
          WHERE json_extract(context_json,'$.kind')='provider_rate_limit_exhausted'
            AND status='pending'`).n, 1);
      }

      // Approval and the next claim create revision 2 / a new Provider cycle.
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: limits[0].decisionId,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: `r2-cycle-${mode}-approve`
      });
      const nextA = await setup.claimRun({ runId: runAId });
      assert.equal(nextA.generation, 2);
      limits = providerRateLimitSnapshot(setup);
      assert.equal(limits.length, 2);
      assert.equal(limits.at(-1).status, 'cleared');
      assert.equal(limits.at(-1).revision, 2);
      assert.equal(limits.at(-1).failureCount, 0);
      assert.equal(setup.repository.validateRunLaunchCurrent({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runAId,
        actor: 'worker',
        expectedGeneration: 2
      }).rateLimitCycleRevision, 2);

      if (mode === 'after-clear') {
        const reopened = new DatabaseSync(setup.databaseFile);
        try {
          const reopenedRepository = createRepository({
            database: reopened,
            clock: setup.clock,
            runtimeMatrix: setup.runtimeMatrix
          });
          assert.equal(reopenedRepository.validateRunLaunchCurrent({
            projectId: setup.projectId,
            missionId: setup.missionId,
            runId: runAId,
            actor: 'worker',
            expectedGeneration: 2
          }).rateLimitCycleRevision, 2);
        } finally {
          reopened.close();
        }
        release.open();
        const lateB = await pendingB;
        assert.equal(lateB.rateLimited, true);
        assert.equal(lateB.queued, true);
        assert.equal(lateB.replayed, false);
        limits = providerRateLimitSnapshot(setup);
        assert.equal(limits.length, 2);
        assert.equal(limits.at(-1).status, 'cleared');
        assert.equal(limits.at(-1).revision, 2);
        assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
          WHERE json_extract(context_json,'$.kind')='provider_rate_limit_exhausted'
            AND status='pending'`).n, 0);
        assert.equal(setup.repository.validateRunLaunchCurrent({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runAId,
          actor: 'worker',
          expectedGeneration: 2
        }).rateLimitCycleRevision, 2);
      }

      const beforeReplay = {
        limits: providerRateLimitSnapshot(setup),
        a: row(setup, `SELECT version,lease_generation AS generation
          FROM agent_runs WHERE id=?`, runAId),
        b: row(setup, `SELECT version,lease_generation AS generation
          FROM agent_runs WHERE id=?`, runBId)
      };
      const replay = await launch(runBId, claimB.generation, oldBKey);
      assert.equal(replay.replayed, true);
      assert.equal(replay.started, false);
      assert.deepEqual({
        limits: providerRateLimitSnapshot(setup),
        a: row(setup, `SELECT version,lease_generation AS generation
          FROM agent_runs WHERE id=?`, runAId),
        b: row(setup, `SELECT version,lease_generation AS generation
          FROM agent_runs WHERE id=?`, runBId)
      }, beforeReplay);

      const claimBAgain = await setup.claimRun({ runId: runBId });
      assert.equal(claimBAgain.generation, 2);
      await assert.rejects(
        () => launch(runBId, claimBAgain.generation, oldBKey),
        { code: 'IDEMPOTENCY_KEY_CONFLICT' }
      );
      assert.equal(row(setup, `SELECT lease_generation AS generation
        FROM agent_runs WHERE id=?`, runBId).generation, claimBAgain.generation);
      assert.equal(providerRateLimitSnapshot(setup).at(-1).revision, 2);

      // A request that starts in cycle 2 is a real new failure and counts.
      const newFailure = await launch(
        runBId, claimBAgain.generation, `r2-cycle-${mode}-new-request`
      );
      assert.equal(newFailure.rateLimited, true);
      assert.equal(newFailure.queued, true);
      limits = providerRateLimitSnapshot(setup);
      assert.equal(limits.at(-1).status, 'exhausted');
      assert.equal(limits.at(-1).revision, 3);
      assert.equal(limits.at(-1).cycleRevision, 2);
      assert.equal(limits.at(-1).failureCount, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE json_extract(context_json,'$.kind')='provider_rate_limit_exhausted'
          AND status='pending'`).n, 1);
    } finally {
      release.open();
      await setup?.cleanup();
    }
  }

  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    let setup;
    try {
      setup = await createWorktreeFixture({
        name: 'scheduler-r2-cycle-transaction',
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        })
      });
      const run = await setup.createRun(setup.tasks[0]);
      const prepared = await setup.prepareRun(run);
      await setup.enqueueRun(run, prepared.version);
      const claim = await setup.claimRun(run);
      const launchInput = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: run.runId,
        actor: 'worker',
        expectedGeneration: claim.generation,
        preflightStartedAt: clock.read().toISOString(),
        preflightRateLimitCycleRevision: 0,
        baseDelaySeconds: 1,
        maxDelaySeconds: 2,
        maxAttempts: 1,
        failureCode: 'RATE_LIMITED',
        failureSummary: 'R2 cycle transaction fixture'
      };
      const deferInput = {
        ...launchInput,
        idempotencyKey: 'r2-cycle-defer'
      };
      const deferObservation = providerRateLimitObservationFor(
        setup, deferInput
      );
      const transactionSnapshot = () => ({
        run: row(setup, `SELECT state,version,lease_owner AS leaseOwner,
            lease_generation AS generation,lease_expires_at AS expiresAt
          FROM agent_runs WHERE id=?`, run.runId),
        limits: providerRateLimitSnapshot(setup),
        providerDecisions: row(setup, `SELECT count(*) AS n FROM human_decisions
          WHERE json_extract(context_json,'$.kind')='provider_rate_limit_exhausted'`).n,
        receipts: row(setup, `SELECT count(*) AS n FROM execution_commands
          WHERE operation='rate-limit-defer'`).n
      });
      const before = transactionSnapshot();
      setup.database.exec(`CREATE TRIGGER r2_rate_limit_statement_failure
        BEFORE INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
        BEGIN SELECT RAISE(ABORT,'r2 provider rate-limit statement rollback'); END;`);
      assert.throws(
        () => setup.repository.deferRateLimitedRun(
          deferInput, deferObservation
        ),
        /r2 provider rate-limit statement rollback/
      );
      assert.deepEqual(transactionSnapshot(), before);
      setup.database.exec('DROP TRIGGER r2_rate_limit_statement_failure;');

      setup.database.exec(`CREATE TABLE r2_late_failure(
          bad_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER r2_rate_limit_commit_failure
        AFTER INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
        BEGIN INSERT INTO r2_late_failure(bad_id) VALUES('missing-project'); END;`);
      assert.throws(
        () => setup.repository.deferRateLimitedRun(
          deferInput, deferObservation
        ),
        /FOREIGN KEY constraint failed/
      );
      assert.equal(setup.database.isTransaction, false);
      assert.deepEqual(transactionSnapshot(), before);
      setup.database.exec('DROP TRIGGER r2_rate_limit_commit_failure;');

      const committed = setup.repository.deferRateLimitedRun(
        deferInput, deferObservation
      );
      assert.equal(committed.rateLimited, true);
      assert.equal(committed.queued, true);
      assert.equal(committed.incremented, true);
      assert.equal(committed.rateLimit.revision, 1);
      assert.equal(committed.rateLimit.cycleRevision, 0);
      assert.equal(row(setup, `SELECT state FROM agent_runs WHERE id=?`,
        run.runId).state, 'dispatching');
      assert.equal(row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
        run.runId).status, 'queued');
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE json_extract(context_json,'$.kind')='provider_rate_limit_exhausted'
          AND status='pending'`).n, 1);

      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const limit = reopenedRepository.listMissionProviderRateLimits({
          projectId: setup.projectId,
          missionId: setup.missionId
        }).find(item => item.provider === setup.identity.provider);
        assert.equal(limit.status, 'exhausted');
        assert.equal(limit.revision, 1);
      } finally {
        reopened.close();
      }
    } finally {
      await setup?.cleanup();
    }
  }
  console.log('ok: R2-02 Provider cycles fence late preflight results while preserving replay, reopen, new failures and transaction rollback');
}

async function createExtraProviderQueuedRun(setup, providerFixture, taskIndex, suffix) {
  const task = providerFixture.tasks[taskIndex];
  assert.ok(task, `missing Provider fixture task ${taskIndex}`);
  const created = providerFixture.lifecycle.createExecutionRun(
    providerFixture.manager,
    {
      missionId: providerFixture.missionId,
      taskId: task.id,
      idempotencyKey: `r2-${suffix}-create`
    }
  );
  const workspacePath = path.join(setup.root, `r2-${suffix}-workspace`);
  mkdirSync(workspacePath, { recursive: true });
  const bound = await providerFixture.lifecycle.bindWorkspace(
    providerFixture.manager,
    {
      missionId: providerFixture.missionId,
      runId: created.runId,
      expectedVersion: created.version,
      worktreePath: workspacePath,
      branch: `r2-${suffix}-branch`,
      baseCommit: 'b'.repeat(40),
      idempotencyKey: `r2-${suffix}-bind`
    }
  );
  await providerFixture.lifecycle.enqueueExecutionRun(
    providerFixture.manager,
    {
      missionId: providerFixture.missionId,
      runId: created.runId,
      expectedVersion: bound.version,
      idempotencyKey: `r2-${suffix}-enqueue`
    }
  );
  return created.runId;
}

async function cancelProviderQueuedRun(setup, providerFixture, runId, suffix) {
  const current = row(setup, `SELECT version FROM agent_runs WHERE id=?`, runId);
  const manager = createTrustedMissionRunContext({
    actor: 'owner',
    projectId: providerFixture.projectId,
    missionId: providerFixture.missionId,
    role: 'manager',
    actions: ['cancel']
  });
  return providerFixture.lifecycle.cancelRun(manager, {
    missionId: providerFixture.missionId,
    runId,
    expectedVersion: current.version,
    idempotencyKey: `r2-${suffix}-cancel`
  });
}

async function claimProviderQueuedRun(providerFixture, runId, suffix) {
  const worker = createTrustedMissionRunContext({
    actor: `r2-worker-${suffix}`,
    projectId: providerFixture.projectId,
    missionId: providerFixture.missionId,
    role: 'worker',
    actions: ['claim-run']
  });
  return providerFixture.lifecycle.claimExecutionRun(worker, {
    missionId: providerFixture.missionId,
    runId,
    ttlSeconds: 30,
    idempotencyKey: `r2-${suffix}-claim`
  });
}

function createProviderRecoveryRequest(providerFixture, {
  provider, revision, runId, key, expiresAt = null
}) {
  return providerFixture.governance.createHumanDecision(
    providerFixture.missionContext,
    {
      missionId: providerFixture.missionId,
      runId,
      type: 'clarification',
      title: 'R2 Provider recovery',
      question: 'Authorize one new bounded Provider cycle?',
      context: {
        kind: 'provider_rate_limit_reauthorization',
        provider,
        rateLimitRevision: revision
      },
      options: [
        { action: 'retry', label: 'Authorize cycle' },
        { action: 'abort', label: 'Keep blocked' }
      ],
      riskLevel: 'low',
      ...(expiresAt ? { expiresAt } : {}),
      idempotencyKey: key
    }
  );
}

function approveProviderRecovery(providerFixture, decisionId, key) {
  return providerFixture.governance.resolveHumanDecision(
    providerFixture.missionContext,
    {
      missionId: providerFixture.missionId,
      decisionId,
      outcome: 'approved',
      resolution: { action: 'retry', reason: 'R2 Provider review' },
      idempotencyKey: key
    }
  );
}

async function r2RecoveryEligibilityAcrossApprovalAndConsumption() {
  for (const mode of ['expire-reapply', 'cancel-before', 'cancel-after']) {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    let setup = null;
    let scheduler = null;
    let supervisor = null;
    try {
      setup = await createWorktreeFixture({
        name: `scheduler-r2-reauth-${mode}`,
        clock: clock.clock,
        workstreams: fixture => [workstream(fixture, 'A')],
        planBuilder: (fixture, streams) => planV2(fixture, streams, {
          max_parallel: 1
        }),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 2,
          maxAttempts: 1
        },
        adapterOptions: {
          preflight: async () => {
            throw createRuntimeError('RATE_LIMITED', 'fixture reauth limit');
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation(setup, {
        actor: `scheduler-r2-reauth-${mode}`
      }));
      await runAndDrain(supervisor, scheduler, true);
      supervisor.stop();
      await scheduler.waitForIdle();
      const initial = providerRateLimitSnapshot(setup).at(-1);
      assert.equal(initial.status, 'exhausted');
      assert.equal(initial.revision, 1);
      const provider = setup.identity.provider;

      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: initial.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort', reason: 'prepare recovery fixture' },
        idempotencyKey: `r2-${mode}-reject-initial`
      });

      if (mode === 'expire-reapply') {
        const other = await createProviderBQueuedRun(setup, {
          identity: setup.identity,
          suffix: 'r2_expire_b',
          prefix: 'R2EXP'
        });
        const expiring = createProviderRecoveryRequest(other, {
          provider,
          revision: initial.revision,
          runId: other.runId,
          key: 'r2-expiring-request',
          expiresAt: new Date(clock.read().getTime() + 1000).toISOString()
        });
        approveProviderRecovery(other, expiring.id, 'r2-expiring-approve');
        clock.advance(1000);

        await assert.rejects(
          () => setup.claimRun({ runId: initial.runId }),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
        assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'exhausted');
        assert.equal(row(setup, `SELECT status FROM human_decisions WHERE id=?`,
          expiring.id).status, 'approved');
        const view = other.governance.readMission(other.missionContext, {
          missionId: other.missionId
        }).providerRateLimits.find(item => item.provider === provider);
        assert.equal(view.canRequestRecovery, true);
        assert.deepEqual(view.pendingDecisionIds, []);
        assert.deepEqual(view.effectiveDecisionIds, []);

        const fresh = createProviderRecoveryRequest(other, {
          provider,
          revision: initial.revision,
          runId: other.runId,
          key: 'r2-post-expiry-request'
        });
        approveProviderRecovery(other, fresh.id, 'r2-post-expiry-approve');
        const claimed = await setup.claimRun({ runId: initial.runId });
        assert.equal(claimed.generation, 2);
        assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'cleared');
        continue;
      }

      const other = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: `r2_${mode.replaceAll('-', '_')}_b`,
        prefix: 'R2CRB',
        workstreamKeys: ['A', 'B']
      });
      const recovery = createProviderRecoveryRequest(other, {
        provider,
        revision: initial.revision,
        runId: other.runId,
        key: `r2-${mode}-request`
      });

      if (mode === 'cancel-before') {
        const competing = await createProviderBQueuedRun(setup, {
          identity: setup.identity,
          suffix: 'r2_cancel_before_c',
          prefix: 'R2CRC'
        });
        assert.throws(() => createProviderRecoveryRequest(competing, {
          provider,
          revision: initial.revision,
          runId: competing.runId,
          key: 'r2-cross-project-competing-request'
        }), { code: 'PROVIDER_RATE_LIMIT_DECISION_ACTIVE' });

        await cancelProviderQueuedRun(
          setup, other, other.runId, 'cancel-before'
        );
        assert.throws(() => approveProviderRecovery(
          other, recovery.id, 'r2-cancel-before-approve'
        ), { code: 'RATE_LIMIT_DECISION_STALE' });
        assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'exhausted');
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE type='scheduler.provider_rate_limit'
            AND json_extract(payload_json,'$.status')='cleared'`).n, 0);

        const unaffectedBefore = {
          limits: providerRateLimitSnapshot(setup),
          a: row(setup, `SELECT state,version,lease_generation AS generation
            FROM agent_runs WHERE id=?`, initial.runId),
          c: row(setup, `SELECT state,version,lease_generation AS generation
            FROM agent_runs WHERE id=?`, competing.runId),
          permits: row(setup, `SELECT count(*) AS n FROM run_events
            WHERE type='run.launch_requested'`).n,
          executions: setup.adapterCounter.calls
        };
        await assert.rejects(
          () => setup.claimRun({ runId: initial.runId }),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
        await assert.rejects(
          () => claimProviderQueuedRun(competing, competing.runId, 'cross-project-denied'),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
        assert.deepEqual({
          limits: providerRateLimitSnapshot(setup),
          a: row(setup, `SELECT state,version,lease_generation AS generation
            FROM agent_runs WHERE id=?`, initial.runId),
          c: row(setup, `SELECT state,version,lease_generation AS generation
            FROM agent_runs WHERE id=?`, competing.runId),
          permits: row(setup, `SELECT count(*) AS n FROM run_events
            WHERE type='run.launch_requested'`).n,
          executions: setup.adapterCounter.calls
        }, unaffectedBefore);

        const crossProjectRecovery = createProviderRecoveryRequest(competing, {
          provider,
          revision: initial.revision,
          runId: competing.runId,
          key: 'r2-cancel-before-cross-project-request'
        });
        assert.equal(crossProjectRecovery.status, 'pending');
        await cancelProviderQueuedRun(
          setup, competing, competing.runId, 'cancel-before-competing-c'
        );

        const noWaiting = other.governance.readMission(other.missionContext, {
          missionId: other.missionId
        }).providerRateLimits.find(item => item.provider === provider);
        assert.equal(noWaiting.canRequestRecovery, false);
        assert.deepEqual(noWaiting.pendingDecisionIds, []);
        const extraRunId = await createExtraProviderQueuedRun(
          setup, other, 1, 'cancel-before-extra'
        );
        const withAnotherRun = other.governance.readMission(other.missionContext, {
          missionId: other.missionId
        }).providerRateLimits.find(item => item.provider === provider);
        assert.equal(withAnotherRun.canRequestRecovery, true);
        assert.deepEqual(withAnotherRun.pendingDecisionIds, []);
        const fresh = createProviderRecoveryRequest(other, {
          provider,
          revision: initial.revision,
          runId: extraRunId,
          key: 'r2-cancel-before-new-request'
        });
        approveProviderRecovery(other, fresh.id, 'r2-cancel-before-new-approve');
        const claimed = await setup.claimRun({ runId: initial.runId });
        assert.equal(claimed.generation, 2);
        assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'cleared');
        continue;
      }

      approveProviderRecovery(other, recovery.id, `r2-${mode}-approve`);
      await cancelProviderQueuedRun(setup, other, other.runId, mode);
      await assert.rejects(
        () => setup.claimRun({ runId: initial.runId }),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
      assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'exhausted');

      // The historical approval replays as history, but it is not a new
      // consumption authorization after its bound Run was cancelled.
      const replayed = approveProviderRecovery(
        other, recovery.id, `r2-${mode}-approve`
      );
      assert.equal(replayed.status, 'approved');
      assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'exhausted');

      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        assert.throws(() => reopenedRepository.claimRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: initial.runId,
          actor: 'r2-reopened-worker',
          ttlSeconds: 30,
          idempotencyKey: 'r2-reopened-deny'
        }), { code: 'RATE_LIMIT_EXHAUSTED' });
      } finally {
        reopened.close();
      }

      const extraRunId = await createExtraProviderQueuedRun(
        setup, other, 1, 'cancel-after-extra'
      );
      const view = other.governance.readMission(other.missionContext, {
        missionId: other.missionId
      }).providerRateLimits.find(item => item.provider === provider);
      assert.equal(view.canRequestRecovery, true);
      assert.deepEqual(view.pendingDecisionIds, []);
      assert.deepEqual(view.effectiveDecisionIds, []);
      const fresh = createProviderRecoveryRequest(other, {
        provider,
        revision: initial.revision,
        runId: extraRunId,
        key: 'r2-cancel-after-new-request'
      });
      approveProviderRecovery(other, fresh.id, 'r2-cancel-after-new-approve');
      const claimed = await setup.claimRun({ runId: initial.runId });
      assert.equal(claimed.generation, 2);
      assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'cleared');
    } finally {
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup?.cleanup();
    }
  }

  console.log('ok: R2-03 recovery eligibility is rechecked at approval and consumption without blocking a fresh eligible Run');
}

function retryContextFor(setup) {
  return createTrustedMissionRunContext({
    actor: 'owner',
    projectId: setup.projectId,
    missionId: setup.missionId,
    role: 'manager',
    actions: ['retry-run']
  });
}

function providerRecoveryView(setup, provider = setup.identity.provider) {
  const state = readProviderRateLimitState(setup.database, provider);
  const decisions = providerRateLimitDecisions(
    setup.database, state, setup.clock().toISOString()
  );
  return {
    state,
    pendingIds: decisions.pending.map(item => item.id),
    effectiveIds: decisions.effective.map(item => item.id),
    conflict: decisions.conflict
  };
}

async function r3RetryLimitsAreHardConditions() {
  {
    const setup = await createWorktreeFixture({
      name: 'scheduler-r3-01-zero-retries',
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      }),
      workerExecutionPolicy: {
        max_retries: 0
      }
    });
    try {
      const run = await setup.createRun(setup.taskByKey('A'));
      const first = await startTrackedAttempt(setup, run, {
        failureCode: 'RATE_LIMITED'
      });
      assert.equal(first.closed.failurePolicy.reason, 'RETRY_LIMIT_REACHED');
      assert.equal(first.closed.failurePolicy.maxRetries, 0);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.closed.failurePolicy.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: 'r3-01-approve-zero'
      });
      const before = retryBoundarySnapshot(setup);
      const rejected = capturedError(() => setup.lifecycle.retryRun(
        retryContextFor(setup), {
          missionId: setup.missionId,
          runId: run.runId,
          expectedGeneration: first.claim.generation,
          expectedAttempt: 1,
          idempotencyKey: 'r3-01-rejected-zero'
        }
      ));
      assert.equal(rejected?.code, 'RUN_RETRY_NOT_ALLOWED');
      assert.equal(rejected?.details?.reason, 'RETRY_LIMIT_REACHED');
      assert.deepEqual(retryBoundarySnapshot(setup), before);
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    const setup = await createWorktreeFixture({
      name: 'scheduler-r3-01-auth-backoff-cap',
      clock: clock.clock,
      workstreams: fixture => [workstream(fixture, 'A')],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      }),
      workerExecutionPolicy: {
        max_retries: 1,
        retry_backoff_seconds: 5
      }
    });
    try {
      const run = await setup.createRun(setup.taskByKey('A'));
      const first = await startTrackedAttempt(setup, run, {
        failureCode: 'AUTH_FAILED'
      });
      assert.equal(first.closed.failurePolicy.reason, 'FAILURE_NOT_RETRYABLE');
      assert.throws(() => setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r3-01-auth-no-approval'
      }), { code: 'RUN_RETRY_NOT_ALLOWED' });
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.closed.failurePolicy.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'credentials repaired' },
        idempotencyKey: 'r3-01-approve-auth-in-budget'
      });
      clock.advance(4999);
      assert.throws(() => setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r3-01-auth-too-early'
      }), { code: 'RUN_RETRY_BACKOFF_PENDING' });
      clock.advance(1);
      const second = setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r3-01-auth-retry'
      });
      assert.equal(second.attempt, 2);
      const replay = setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r3-01-auth-retry'
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.runId, second.runId);
      assert.throws(() => setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r3-01-auth-competing'
      }), { code: 'RUN_RETRY_ALREADY_CREATED' });

      const secondAttempt = await startTrackedAttempt(setup, second, {
        failureCode: 'AUTH_FAILED'
      });
      assert.equal(
        secondAttempt.closed.failurePolicy.reason,
        'FAILURE_NOT_RETRYABLE'
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: secondAttempt.closed.failurePolicy.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry', reason: 'still within no retry budget' },
        idempotencyKey: 'r3-01-approve-auth-at-cap'
      });
      clock.advance(5000);
      const before = retryBoundarySnapshot(setup);
      const rejected = capturedError(() => setup.lifecycle.retryRun(
        retryContextFor(setup), {
          missionId: setup.missionId,
          runId: second.runId,
          expectedGeneration: secondAttempt.claim.generation,
          expectedAttempt: 2,
          idempotencyKey: 'r3-01-auth-at-cap'
        }
      ));
      assert.equal(rejected?.code, 'RUN_RETRY_NOT_ALLOWED');
      assert.equal(rejected?.details?.reason, 'RETRY_LIMIT_REACHED');
      assert.deepEqual(retryBoundarySnapshot(setup), before);
      assert.equal(row(setup, `SELECT count(*) AS n FROM agent_runs
        WHERE logical_run_key=?`, `workstream:${setup.taskByKey('A').id}`).n, 2);
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R3-01 ordinary approval cannot override max_retries or retry backoff');
}

function providerRateLimitLaunchSnapshot(setup, runId) {
  return {
    usage: setup.repository.getMissionBudgetUsage({
      projectId: setup.projectId, missionId: setup.missionId
    }).tokens,
    permits: row(setup, `SELECT count(*) AS n FROM run_events
      WHERE run_id=? AND type='run.launch_requested'`, runId).n,
    executions: setup.adapterCounter.calls,
    children: setup.adapterCounter.observations.length,
    status: row(setup, `SELECT status FROM run_dispatches WHERE run_id=?`,
      runId)?.status ?? null
  };
}

async function r3BudgetIsRecheckedAtEveryLaunchBoundary() {
  for (const phase of ['early', 'normal', 'during']) {
    let touched = 0;
    let peer = null;
    const setup = await createWorktreeFixture({
      name: `scheduler-r3-02-manual-${phase}`,
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      adapterOptions: {
        preflight: async () => {
          touched += 1;
          if (phase === 'normal' || phase === 'during') {
            setup.repository.appendWorkerEvent({
              ...peer.worker,
              event: {
                id: `r3-02-manual-${phase}-meter`,
                type: 'run.usage',
                summary: 'R3 manual preflight meter',
                payload: {
                  usage: {
                    tokens: phase === 'normal' ? 99998 : 99999,
                    cost_micros: 0,
                    wall_time_seconds: 1,
                    turns: 1
                  }
                }
              }
            });
          }
        }
      }
    });
    try {
      const runA = await setup.createRun(setup.taskByKey('A'));
      const first = await startTrackedAttempt(setup, runA, {
        tokens: 1,
        failureCode: 'RATE_LIMITED'
      });
      assert.equal(first.closed.failurePolicy.reason, 'RETRY_ALLOWED');
      const second = setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: runA.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: `r3-02-manual-${phase}-retry`
      });
      const runB = await setup.createRun(setup.taskByKey('B'));
      peer = await startTrackedAttempt(setup, runB);
      if (phase === 'early') {
        setup.repository.appendWorkerEvent({
          ...peer.worker,
          event: {
            id: `r3-02-manual-${phase}-early-meter`,
            type: 'run.usage',
            summary: 'R3 manual early meter',
            payload: {
              usage: {
                tokens: 99999,
                cost_micros: 0,
                wall_time_seconds: 1,
                turns: 1
              }
            }
          }
        });
      }
      const prepared = await setup.prepareRun(second);
      await setup.enqueueRun(second, prepared.version);
      if (phase === 'early') {
        const rejected = await capturedRejection(() => setup.claimRun(second));
        assert.equal(rejected?.code, 'BUDGET_EXHAUSTED');
        assert.equal(rejected.details?.scope, 'mission');
        assert.equal(rejected.details?.budget, 'tokens');
        assert.equal(rejected.details?.used, 100000);
        const replay = await capturedRejection(() => setup.claimRun(second));
        assert.equal(replay?.code, 'BUDGET_EXHAUSTED');
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, second.runId).status, 'queued');
        assert.equal(row(setup, `SELECT lease_generation FROM agent_runs
          WHERE id=?`, second.runId).lease_generation, 0);
        const after = providerRateLimitLaunchSnapshot(setup, second.runId);
        assert.equal(after.permits, 0);
        assert.equal(after.executions, 0);
        assert.equal(after.children, 0);
        assert.equal(after.usage, 100000);
        assert.equal(touched, 0);
        continue;
      }
      const claimed = await setup.claimRun(second);
      const before = providerRateLimitLaunchSnapshot(setup, second.runId);
      if (phase === 'normal') {
        await setup.launchRun(second, claimed.generation);
        const after = providerRateLimitLaunchSnapshot(setup, second.runId);
        assert.equal(touched, 1);
        assert.equal(after.usage, 99999);
        assert.equal(after.permits, 1);
        assert.equal(after.executions, 1);
        assert.equal(after.children, 1);
      } else {
        const rejected = await capturedRejection(
          () => setup.launchRun(second, claimed.generation)
        );
        assert.equal(rejected?.code, 'BUDGET_EXHAUSTED');
        assert.equal(rejected.details?.budget, 'tokens');
        const after = providerRateLimitLaunchSnapshot(setup, second.runId);
        assert.equal(after.executions, before.executions);
        assert.equal(after.children, before.children);
        assert.equal(after.permits, 0);
        assert.equal(after.status, 'claimed');
        assert.equal(touched, 1);
        assert.equal(after.usage, 100000);
        const direct = capturedError(() => setup.repository.beginRunLaunch({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: second.runId,
          actor: 'worker',
          expectedGeneration: claimed.generation,
          idempotencyKey: `r3-02-direct-begin-${phase}`
        }));
        assert.equal(direct?.code, 'BUDGET_EXHAUSTED');
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE run_id=? AND type='run.launch_requested'`, second.runId).n, 0);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, second.runId).status, 'claimed');
      }
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'scheduler-r3-02-tokens-after-claim',
      workstreamKeys: ['A', 'B'],
      memory: true
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'tokens-after-claim-a' }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'tokens-after-claim-b' }
      );
      await claimR4QueuedRun(setup, runB);
      const worker = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1
      };
      setup.repository.beginRunLaunch({
        ...worker, idempotencyKey: 'r3-02-tokens-after-claim-begin'
      });
      setup.repository.confirmRunStarted({
        ...worker,
        executorSessionId: 'r3-02-tokens-after-claim-session',
        processId: null,
        idempotencyKey: 'r3-02-tokens-after-claim-start'
      });
      const budgetCall = setup.repository.budget.getBudgetCallByInvocation({
        projectId:setup.projectId,
        invocationId:`minimap-budget:${runB.runId}:g1:direct-permit`
      });
      setup.repository.budget.admitBudgetCall({
        projectId:setup.projectId,callId:budgetCall.id,invocationId:budgetCall.invocationId
      });
      setup.repository.appendWorkerEvent({
        ...worker,
        event: {
          id: 'r3-02-tokens-after-claim-b-meter-4999',
          type: 'run.usage',
          summary: 'R3 tokens before lawful claim',
          payload: {
            usage: {
              tokens: 4999, cost_micros: 0,
              wall_time_seconds: 1, turns: 1
            }
          }
        }
      });
      const claimed = await claimR4QueuedRun(setup, runA);
      setup.repository.budget.recordBudgetUsage({
        projectId:setup.projectId,callId:budgetCall.id,reportId:'r3-02-meter-5000',
        kind:'revision',revisionOf:'r3-02-tokens-after-claim-b-meter-4999',
        final:true,coverage:'exclusive',
        trustedSource:'trusted_probe',values:{ tokens:5000 }
      });
      setup.repository.appendWorkerEvent({
        ...worker,
        event: {
          id: 'r3-02-tokens-after-claim-b-meter-5000',
          type: 'run.usage',
          summary: 'R3 tokens after lawful claim',
          payload: {
            usage: {
              tokens: 5000, cost_micros: 0,
              wall_time_seconds: 1, turns: 1
            }
          }
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        currentTime: () => setup.testClock.readIso()
      });
      const rejected = await capturedRejection(() => launcher.launch(
        createTrustedMissionRunContext({
          actor: 'worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runA.runId,
          expectedGeneration: claimed.generation,
          idempotencyKey: 'r3-02-tokens-after-claim-launch'
        }
      ));
      assert.equal(rejected?.code, 'BUDGET_EXHAUSTED');
      assert.equal(rejected.details?.scope, 'mission');
      assert.equal(rejected.details?.budget, 'tokens');
      assert.equal(rejected.details?.used, 5000);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
      const direct = capturedError(() => setup.repository.beginRunLaunch({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runA.runId,
        actor: 'worker',
        expectedGeneration: claimed.generation,
        idempotencyKey: 'r3-02-tokens-after-claim-direct'
      }));
      assert.equal(direct?.code, 'BUDGET_EXHAUSTED');
    } finally {
      await setup.cleanup();
    }
  }

  for (const phase of ['control', 'pre-adapter', 'pre-permit', 'post-permit']) {
    let hooks = 0;
    const setup = await createWorktreeFixture({
      name: `scheduler-r3-02-auto-${phase}`,
      missionBudget: {
        tokens: 2000,
        cost_micros: 100000,
        wall_time_seconds: 1800,
        turns: 500
      },
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      adapterOptions: {
        preflight: async () => {
          hooks += 1;
        }
      }
    });
    const ready = gate();
    const done = gate();
    let scheduler = null;
    let supervisor = null;
    try {
      assert.equal(hooks, 0);
      const runA = await setup.createRun(setup.taskByKey('A'));
      const first = await startTrackedAttempt(setup, runA, {
        tokens: 999,
        failureCode: 'RATE_LIMITED'
      });
      const second = setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: runA.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: `r3-02-auto-${phase}-retry`
      });
      const runB = await setup.createRun(setup.taskByKey('B'));
      const peer = await startTrackedAttempt(setup, runB);
      const manager = {
        ...setup.manager,
        async verifyRunWorkspace(input) {
          const proof = await setup.manager.verifyRunWorkspace(input);
          const gatePurpose = phase === 'control' ? 'post-permit' : phase;
          if (input.runId === second.runId && input.purpose === gatePurpose) {
            ready.open();
            await done.promise;
          }
          return proof;
        }
      };
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [setup.adapter],
        worktreeManager: manager,
        integrationManager: setup.integration,
        currentTime: () => setup.clock().toISOString()
      });
      ({ scheduler, supervisor } = createAutomation({
        ...setup, launcher
      }, {
        actor: `scheduler-r3-02-auto-${phase}`
      }));
      const read = () => ({
        ...providerRateLimitLaunchSnapshot(setup, second.runId),
        hooks
      });
      const cycle = supervisor.runOnce({ recover: false });
      await withDeadline(ready.promise, `R3-02 ${phase} gate`);
      const before = read();
      assert.equal(before.executions, 0);
      setup.repository.appendWorkerEvent({
        ...peer.worker,
        event: {
          id: `r3-02-auto-${phase}-meter`,
          type: 'run.usage',
          summary: 'R3 automatic boundary meter',
          payload: {
            usage: {
              tokens: phase === 'control' ? 1000 : 1001,
              cost_micros: 0,
              wall_time_seconds: 1,
              turns: 1
            }
          }
        }
      });
      const charged = read();
      assert.equal(charged.usage, phase === 'control' ? 1999 : 2000);
      done.open();
      await cycle;
      await scheduler.waitForIdle();
      const after = read();
      if (phase === 'control') {
        assert.equal(before.hooks, 1);
        assert.equal(before.permits, 1);
        assert.equal(before.status, 'starting');
        assert.equal(after.hooks, 1);
        assert.equal(after.permits, 1);
        assert.equal(after.executions, 1);
        assert.equal(after.children, 1);
        assert.equal(after.status, 'exited');
      } else {
        assert.equal(after.hooks, before.hooks);
        assert.equal(after.permits, before.permits);
        assert.equal(after.executions, 0);
        assert.equal(after.children, 0);
        assert.equal(
          after.status,
          phase === 'post-permit' ? 'uncertain' : 'claimed'
        );
      }
    } finally {
      done.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }

  {
    let touched = 0;
    const setup = await createWorktreeFixture({
      name: 'scheduler-r3-02-turns',
      missionBudget: {
        tokens: 100000,
        cost_micros: 100000,
        wall_time_seconds: 1800,
        turns: 3
      },
      workstreams: fixture => [
        workstream(fixture, 'A', {
          budget: {
            tokens: 1000,
            cost_micros: 1000,
            wall_time_seconds: 60,
            turns: 2
          }
        }),
        workstream(fixture, 'B', {
          budget: {
            tokens: 1000,
            cost_micros: 1000,
            wall_time_seconds: 60,
            turns: 1
          }
        })
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      adapterOptions: {
        preflight: async () => {
          touched += 1;
        }
      }
    });
    try {
      const runA = await setup.createRun(setup.taskByKey('A'));
      const first = await startTrackedAttempt(setup, runA, {
        usage: {
          tokens: 1,
          cost_micros: 0,
          wall_time_seconds: 1,
          turns: 1
        },
        failureCode: 'RATE_LIMITED'
      });
      const second = setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: runA.runId,
        expectedGeneration: first.claim.generation,
        expectedAttempt: 1,
        idempotencyKey: 'r3-02-turns-retry'
      });
      const runB = await setup.createRun(setup.taskByKey('B'));
      await startTrackedAttempt(setup, runB, {
        usage: {
          tokens: 1,
          cost_micros: 0,
          wall_time_seconds: 1,
          turns: 2
        }
      });
      const prepared = await setup.prepareRun(second);
      await setup.enqueueRun(second, prepared.version);
      const rejected = await capturedRejection(() => setup.claimRun(second));
      assert.equal(rejected?.code, 'BUDGET_EXHAUSTED');
      assert.equal(rejected.details?.scope, 'mission');
      assert.equal(rejected.details?.budget, 'turns');
      assert.equal(rejected.details?.used, 3);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, second.runId).status, 'queued');
      assert.equal(row(setup, `SELECT lease_generation FROM agent_runs
        WHERE id=?`, second.runId).lease_generation, 0);
      assert.equal(touched, 0);
      assert.equal(setup.adapterCounter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  // The same Mission-budget boundary after a lawful claim is exercised in a
  // lightweight file-SQLite fixture so the real Git boundary above remains
  // unchanged without adding another expensive worktree setup to S46.
  {
    const setup = createR4LightFixture({
      name: 'scheduler-r3-02-turns-after-claim',
      memory: true,
      workstreamKeys: ['A', 'B'],
      missionBudget: {
        tokens: 100000,
        cost_micros: 100000,
        wall_time_seconds: 1800,
        turns: 3
      },
      workstreamOverrides: {
        A: {
          budget: {
            tokens: 1000,
            cost_micros: 1000,
            wall_time_seconds: 60,
            turns: 2
          }
        },
        B: {
          budget: {
            tokens: 1000,
            cost_micros: 1000,
            wall_time_seconds: 60,
            turns: 1
          }
        }
      }
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'turns-after-claim-a' }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'turns-after-claim-b' }
      );
      await claimR4QueuedRun(setup, runB);
      const worker = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1
      };
      setup.repository.beginRunLaunch({
        ...worker, idempotencyKey: 'r3-02-turns-after-claim-begin'
      });
      setup.repository.confirmRunStarted({
        ...worker,
        executorSessionId: 'r3-02-turns-after-claim-session',
        processId: null,
        idempotencyKey: 'r3-02-turns-after-claim-start'
      });
      setup.repository.appendWorkerEvent({
        ...worker,
        event: {
          id: 'r3-02-turns-after-claim-b-meter-2',
          type: 'run.usage',
          summary: 'R3 turns before candidate claim',
          payload: {
            usage: {
              tokens: 1, cost_micros: 0,
              wall_time_seconds: 1, turns: 2
            }
          }
        }
      });
      const claimed = await claimR4QueuedRun(setup, runA);
      setup.repository.appendWorkerEvent({
        ...worker,
        event: {
          id: 'r3-02-turns-after-claim-b-meter-3',
          type: 'run.usage',
          summary: 'R3 turns after lawful claim',
          payload: {
            usage: {
              tokens: 1, cost_micros: 0,
              wall_time_seconds: 1, turns: 3
            }
          }
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        currentTime: () => setup.testClock.readIso()
      });
      const rejected = await capturedRejection(() => launcher.launch(
        createTrustedMissionRunContext({
          actor: 'worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runA.runId,
          expectedGeneration: claimed.generation,
          idempotencyKey: 'r3-02-turns-after-claim-launch'
        }
      ));
      assert.equal(rejected?.code, 'BUDGET_EXHAUSTED');
      assert.equal(rejected.details?.scope, 'mission');
      assert.equal(rejected.details?.budget, 'turns');
      assert.equal(rejected.details?.used, 3);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R3-02 committed Run and Mission usage gates manual and automatic launch boundaries');
}

async function r3RecoveryApprovalCannotSurviveWaitingTransition() {
  for (const mode of ['live', 'expired', 'pending', 'renew', 'release']) {
    const clock = createControllableClock('2026-12-27T12:00:00.000Z');
    let runA;
    let runB;
    const setup = await createWorktreeFixture({
      name: `scheduler-r3-03-${mode}`,
      clock: clock.clock,
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      rateLimitPolicy: {
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 1
      },
      adapterOptions: {
        preflight: async ({ runId }) => {
          if (runId === runA.runId) {
            throw createRuntimeError('RATE_LIMITED', 'R3 recovery fixture');
          }
        }
      }
    });
    try {
      ({ runA, runB } = await prepareTwoQueued(setup, {
        aParallelizable: true,
        bParallelizable: true
      }));
      assert.equal((await setup.claimRun(runB)).generation, 1);
      assert.equal((await setup.claimRun(runA)).generation, 1);
      await setup.launchRun(runA, 1);
      const first = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(first.status, 'exhausted');
      assert.equal(first.revision, 1);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: `r3-03-${mode}-reject-first`
      });
      const recovery = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: runB.runId,
        key: `r3-03-${mode}-request`
      });
      if (mode !== 'pending') {
        approveProviderRecovery(
          setup, recovery.id, `r3-03-${mode}-approve`
        );
      }

      if (mode === 'renew') {
        clock.advance(100000);
        setup.repository.renewRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runB.runId,
          actor: 'worker',
          expectedGeneration: 1,
          ttlSeconds: 300
        });
        clock.advance(299999);
        assert.deepEqual(
          providerRecoveryView(setup).effectiveIds,
          [recovery.id]
        );
        assert.equal((await setup.claimRun(runA)).generation, 2);
        const after = providerRecoveryView(setup);
        assert.equal(after.state.status, 'cleared');
        assert.equal(after.state.revision, 2);
        assert.deepEqual(after.effectiveIds, []);
        continue;
      }

      if (mode === 'release') {
        await releaseClaimed(setup, runB.runId, 1, 'r3-03-release-b');
        const afterRelease = providerRecoveryView(setup);
        assert.equal(afterRelease.state.status, 'exhausted');
        assert.deepEqual(afterRelease.effectiveIds, []);
        const replayed = approveProviderRecovery(
          setup, recovery.id, `r3-03-${mode}-approve`
        );
        assert.equal(replayed.status, 'approved');
        assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
        await assert.rejects(
          () => setup.claimRun(runA),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
        continue;
      }

      clock.advance(299999);
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds,
        mode === 'pending' ? [] : [recovery.id]
      );
      if (mode === 'live') {
        assert.equal((await setup.claimRun(runA)).generation, 2);
        const after = providerRecoveryView(setup);
        assert.equal(after.state.status, 'cleared');
        assert.equal(after.state.revision, 2);
        assert.deepEqual(after.effectiveIds, []);
        assert.equal(row(setup, `SELECT lease_generation AS generation
          FROM agent_runs WHERE id=?`, runB.runId).generation, 1);
        continue;
      }

      clock.advance(1);
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      await assert.rejects(
        () => setup.claimRun(runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
      if (mode === 'expired') {
        setup.database.exec(`CREATE TABLE r3_lease_failure(
            bad_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER r3_lease_commit_failure
          AFTER INSERT ON run_events
          WHEN NEW.type='run.lease_expired' AND NEW.run_id='${runB.runId}'
          BEGIN INSERT INTO r3_lease_failure(bad_id) VALUES('missing-project'); END;`);
        assert.throws(
          () => setup.repository.recoverExpiredRunLeases({
            projectId: setup.projectId,
            missionId: setup.missionId
          }),
          /FOREIGN KEY constraint failed/
        );
        assert.equal(row(setup, `SELECT r.lease_generation AS generation,
            d.status FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
            WHERE r.id=?`, runB.runId).status, 'claimed');
        setup.database.exec('DROP TRIGGER r3_lease_commit_failure;');
        const recovered = setup.repository.recoverExpiredRunLeases({
          projectId: setup.projectId,
          missionId: setup.missionId
        });
        assert.equal(recovered.length, 1);
      } else {
        const recovered = setup.repository.recoverExpiredRunLeases({
          projectId: setup.projectId,
          missionId: setup.missionId
        });
        assert.equal(recovered.length, 1);
      }
      const queued = row(setup, `SELECT r.lease_generation AS generation,
          d.status FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
          WHERE r.id=?`, runB.runId);
      assert.equal(queued.generation, 1);
      assert.equal(queued.status, 'queued');
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      await assert.rejects(
        () => setup.claimRun(runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
      if (mode === 'pending') {
        assert.throws(() => approveProviderRecovery(
          setup, recovery.id, 'r3-03-pending-late-approve'
        ), { code: 'RATE_LIMIT_DECISION_STALE' });
        assert.deepEqual(providerRecoveryView(setup).pendingIds, []);
        continue;
      }

      const historical = approveProviderRecovery(
        setup, recovery.id, `r3-03-${mode}-approve`
      );
      assert.equal(historical.status, 'approved');
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      const fresh = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: runA.runId,
        key: `r3-03-${mode}-fresh`
      });
      approveProviderRecovery(setup, fresh.id, `r3-03-${mode}-fresh-approve`);
      const freshView = providerRecoveryView(setup);
      assert.deepEqual(freshView.effectiveIds, [fresh.id]);
      assert.equal((await setup.claimRun(runA)).generation, 2);
      const after = providerRecoveryView(setup);
      assert.equal(after.state.status, 'cleared');
      assert.equal(after.state.revision, 2);
      assert.deepEqual(after.effectiveIds, []);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r3-03-fresh-before-requeue'
    });
    const clock = setup.testClock;
    const counter = { calls: 0, observations: [] };
    setup.adapterCounter = counter;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'r3-03-b' }
      );
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'r3-03-a' }
      );
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runA.runId])
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      const launchA = await launcher.launch(
        createTrustedMissionRunContext({
          actor: 'worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r3-03-fresh-exhaust-a'
        }
      );
      assert.equal(launchA.rateLimited, true);
      const first = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r3-03-fresh-reject-first'
      });
      const recovery = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: runB.runId,
        key: 'r3-03-fresh-request-b'
      });
      approveProviderRecovery(
        setup, recovery.id, 'r3-03-fresh-approve-b'
      );
      clock.advance(299999);
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds, [recovery.id]
      );
      clock.advance(1);
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      await assert.rejects(
        () => claimR4QueuedRun(setup, runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
      const fresh = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: runA.runId,
        key: 'r3-03-fresh-before-requeue'
      });
      approveProviderRecovery(
        setup, fresh.id, 'r3-03-fresh-before-requeue-approve'
      );
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds, [fresh.id]
      );
      const recovered = setup.repository.recoverExpiredRunLeases({
        projectId: setup.projectId,
        missionId: setup.missionId
      });
      assert.equal(recovered.length, 1);
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds, [fresh.id]
      );
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 0);
      assert.equal(
        (await claimR4QueuedRun(setup, runA)).generation, 2
      );
      const cleared = providerRecoveryView(setup);
      assert.equal(cleared.state.status, 'cleared');
      assert.equal(cleared.state.revision, 2);
      assert.deepEqual(cleared.effectiveIds, []);
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 1);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r3-03-cross-project-startup'
    });
    const clock = setup.testClock;
    const counter = { calls: 0, observations: [] };
    setup.adapterCounter = counter;
    try {
      const competing = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r3_cross_startup',
        prefix: 'R3CRS'
      });
      const competingClaim = await competing.lifecycle.claimExecutionRun(
        competing.workerContext,
        {
          missionId: competing.missionId,
          runId: competing.runId,
          ttlSeconds: 30,
          idempotencyKey: 'r3-03-cross-claim-b'
        }
      );
      assert.equal(competingClaim.generation, 1);

      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'r3-03-cross-a' }
      );
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runA.runId])
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      const launchA = await launcher.launch(
        createTrustedMissionRunContext({
          actor: 'worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r3-03-cross-exhaust-a'
        }
      );
      assert.equal(launchA.rateLimited, true);
      const first = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(first.status, 'exhausted');
      assert.equal(first.revision, 1);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r3-03-cross-reject-first'
      });
      const recovery = createProviderRecoveryRequest(competing, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: competing.runId,
        key: 'r3-03-cross-request-b'
      });
      approveProviderRecovery(
        competing, recovery.id, 'r3-03-cross-approve-b'
      );
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds, [recovery.id]
      );

      clock.advance(30000);
      const beforeHint = providerRecoveryView(setup);
      assert.equal(beforeHint.state.status, 'exhausted');
      assert.deepEqual(beforeHint.effectiveIds, []);
      const listed = setup.repository.listMissionProviderRateLimits({
        projectId: competing.projectId,
        missionId: competing.missionId
      }).find(item => item.provider === setup.identity.provider);
      // The read-model recovery hint is checked independently from write
      // authority; the authoritative request and claim checks below decide.
      assert.equal(typeof listed.canRequestRecovery, 'boolean');
      assert.throws(() => createProviderRecoveryRequest(competing, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: competing.runId,
        key: 'r3-03-cross-stale-request'
      }), { code: 'PROVIDER_RATE_LIMIT_RUN_NOT_WAITING' });
      await assert.rejects(
        () => claimR4QueuedRun(setup, runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
      assert.deepEqual(providerRecoveryView(setup), beforeHint);
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 0);

      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const recovered = reopenedRepository.recoverDispatchesOnStartup();
        assert.equal(recovered.length, 1);
        assert.equal(recovered[0].runId, competing.runId);
        assert.equal(recovered[0].generation, 1);
        assert.equal(recovered[0].status, 'queued');
      } finally {
        reopened.close();
      }
      const afterRecovery = providerRecoveryView(setup);
      assert.equal(afterRecovery.state.status, 'exhausted');
      assert.equal(afterRecovery.state.revision, 1);
      assert.deepEqual(afterRecovery.effectiveIds, []);
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 0);
      await assert.rejects(
        () => claimR4QueuedRun(setup, runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 0);

      const fresh = createProviderRecoveryRequest(competing, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: competing.runId,
        key: 'r3-03-cross-fresh-request'
      });
      approveProviderRecovery(
        competing, fresh.id, 'r3-03-cross-fresh-approve'
      );
      const claimed = await claimR4QueuedRun(setup, runA);
      assert.equal(claimed.generation, 2);
      const cleared = providerRecoveryView(setup);
      assert.equal(cleared.state.status, 'cleared');
      assert.equal(cleared.state.revision, 2);
      assert.deepEqual(cleared.effectiveIds, []);
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 1);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R3-03 Provider recovery approval is bound to one unchanged waiting state');
}

async function r3ClaimedLauncherConsumesRecoveryAtProviderBoundary() {
  for (const mode of [
    'launch-self', 'launch-claim', 'launch-limited', 'original-limited',
    'direct-begin'
  ]) {
    const calls = [];
    let runA;
    let runB;
    const setup = await createWorktreeFixture({
      name: `scheduler-r3-04-${mode}`,
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      rateLimitPolicy: {
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 1
      },
      adapterOptions: {
        preflight: async ({ runId }) => {
          calls.push(runId === runA.runId ? 'A' : 'B');
          if (runId === runA.runId || mode.includes('limited')) {
            throw createRuntimeError('RATE_LIMITED', `R3 ${mode}`);
          }
        }
      }
    });
    try {
      ({ runA, runB } = await prepareTwoQueued(setup, {
        aParallelizable: true,
        bParallelizable: true
      }));
      assert.equal((await setup.claimRun(runB)).generation, 1);
      assert.equal((await setup.claimRun(runA)).generation, 1);
      await setup.launchRun(runA, 1);
      const first = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(first.status, 'exhausted');
      if (mode === 'original-limited') {
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: first.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: 'r3-04-approve-original'
        });
      } else {
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: first.decisionId,
          outcome: 'rejected',
          resolution: { action: 'abort' },
          idempotencyKey: `r3-04-${mode}-reject-first`
        });
        const recovery = createProviderRecoveryRequest(setup, {
          provider: setup.identity.provider,
          revision: first.revision,
          runId: runB.runId,
          key: `r3-04-${mode}-request`
        });
        approveProviderRecovery(
          setup, recovery.id, `r3-04-${mode}-approve`
        );
      }
      if (mode === 'launch-claim') {
        assert.equal((await setup.claimRun(runA)).generation, 2);
        const consumed = providerRecoveryView(setup);
        assert.equal(consumed.state.status, 'cleared');
        assert.equal(consumed.state.revision, 2);
        assert.deepEqual(consumed.effectiveIds, []);
      }
      if (mode === 'direct-begin') {
        const permit = setup.repository.beginRunLaunch({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runB.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: 'r3-04-direct-begin'
        });
        assert.equal(permit.launchGranted, true);
        assert.equal(permit.rateLimitReset, true);
        const after = providerRecoveryView(setup);
        assert.equal(after.state.status, 'cleared');
        assert.equal(after.state.revision, 2);
        assert.deepEqual(after.effectiveIds, []);
        assert.deepEqual(calls, ['A']);
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 1);
        assert.equal(setup.adapterCounter.calls, 0);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'starting');
        continue;
      }
      const launched = await setup.launchRun(runB, 1);
      if (mode.includes('limited')) {
        assert.equal(launched.rateLimited, true);
        assert.equal(launched.queued, true);
        const after = providerRecoveryView(setup);
        assert.equal(after.state.status, 'exhausted');
        assert.equal(after.state.revision, 3);
        assert.equal(after.state.failureCount, 1);
        assert.equal(after.state.maxAttempts, 1);
        assert.deepEqual(after.effectiveIds, []);
        assert.equal(after.pendingIds.length, 1);
        assert.deepEqual(calls, ['A', 'B']);
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE type='run.launch_requested'`).n, 0);
        assert.equal(setup.adapterCounter.calls, 0);
        await assert.rejects(
          () => setup.claimRun(runA),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
      } else {
        const after = providerRecoveryView(setup);
        assert.equal(after.state.status, 'cleared');
        assert.equal(after.state.revision, 2);
        assert.deepEqual(after.effectiveIds, []);
        assert.deepEqual(calls, ['A', 'B']);
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 1);
        assert.equal(setup.adapterCounter.calls, 1);
        assert.equal(setup.adapterCounter.observations.length, 1);
        assert.notEqual(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'uncertain');
      }
    } finally {
      await setup.cleanup();
    }
  }

  for (const mode of ['auto-limited', 'auto-success']) {
    const calls = [];
    let runA;
    const setup = await createWorktreeFixture({
      name: `scheduler-r3-04-${mode}`,
      workstreams: fixture => [
        workstream(fixture, 'A'),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 2
      }),
      rateLimitPolicy: {
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 1
      },
      adapterOptions: {
        preflight: async ({ runId }) => {
          calls.push(runId === runA.runId ? 'A' : 'B');
          if (runId === runA.runId || mode.includes('limited')) {
            throw createRuntimeError('RATE_LIMITED', `R3 ${mode}`);
          }
        }
      }
    });
    let scheduler = null;
    let supervisor = null;
    try {
      const { runA: a, runB } = await prepareTwoQueued(setup, {
        aParallelizable: true,
        bParallelizable: true
      });
      runA = a;
      assert.equal((await setup.claimRun(runB)).generation, 1);
      assert.equal((await setup.claimRun(runA)).generation, 1);
      await setup.launchRun(runA, 1);
      const first = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: `r3-04-${mode}-reject`
      });
      const recovery = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: first.revision,
        runId: runB.runId,
        key: `r3-04-${mode}-request`
      });
      approveProviderRecovery(
        setup, recovery.id, `r3-04-${mode}-approve`
      );
      await cancelProviderQueuedRun(
        setup, setup, runA.runId, `r3-04-${mode}-cancel-a`
      );
      ({ scheduler, supervisor } = createAutomation(setup, {
        actor: 'worker'
      }));
      const cycle = await runAndDrain(supervisor, scheduler, false);
      assert.equal(cycle.scan.claimed.length, 0);
      assert.deepEqual(cycle.scan.errors, []);
      assert.deepEqual(calls, ['A', 'B']);
      const after = providerRecoveryView(setup);
      if (mode === 'auto-limited') {
        assert.equal(after.state.status, 'exhausted');
        assert.equal(after.state.revision, 3);
        assert.equal(after.pendingIds.length, 1);
        assert.deepEqual(after.effectiveIds, []);
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE type='run.launch_requested'`).n, 0);
        assert.equal(setup.adapterCounter.calls, 0);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'queued');
      } else {
        assert.equal(after.state.status, 'cleared');
        assert.equal(after.state.revision, 2);
        assert.deepEqual(after.effectiveIds, []);
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 1);
        assert.equal(setup.adapterCounter.calls, 1);
        assert.equal(setup.adapterCounter.observations.length, 1);
        assert.notEqual(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'uncertain');
      }
    } finally {
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R3-04 claimed manual and automatic launches consume one recovery cycle before Adapter preflight');
}

function createR4LightFixture({
  name, withThird = false, credential = false, workstreamKeys = null,
  workstreamOverrides = {}, concurrencyLimit = null, maxParallel = null,
  workerBudget = null, missionBudget = null, workerExecutionPolicy = null,
  memory = null
}) {
  const keys = workstreamKeys || [
    'A',
    'B',
    ...(withThird ? ['C'] : [])
  ];
  const root = mkdtempSync(path.join(tmpdir(), `minimap-${name}-`));
  const useMemory = memory === null ? name.startsWith('r7-') : memory === true;
  const databaseFile = useMemory ? ':memory:' : path.join(root, 'minimap.db');
  const setup = createRunFixture({
    name,
    directory: root,
    databaseFile,
    workstreams: fixture => keys.map(key => lifecycleWorkstream(
      fixture, key,
      typeof workstreamOverrides === 'function'
        ? workstreamOverrides(key) : workstreamOverrides[key] || {}
    )),
    concurrencyLimit: concurrencyLimit ?? Math.min(3, Math.max(1, keys.length)),
    maxParallel: maxParallel ?? Math.min(3, Math.max(1, keys.length)),
    ...(workerBudget ? { workerBudget } : {}),
    ...(missionBudget ? { missionBudget } : {}),
    ...(workerExecutionPolicy ? { workerExecutionPolicy } : {}),
    ...(credential ? {
      workerCredentialRef: 'env:FIXTURE_ONLY'
    } : {})
  });
  setup.databaseFile = databaseFile;
  setup.missionId = setup.mission.id;
  setup.missionContext = setup.context;
  setup.taskByKey = key => setup.tasks.find(task =>
    task.workstreamKey === key) || null;
  const closeFixture = setup.cleanup;
  setup.cleanup = async () => {
    try { closeFixture(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  };
  return setup;
}

async function createR4ClaimedRun(setup, task, {
  actor = 'worker', suffix = `${task.workstreamKey}-${Date.now()}`,
  ttlSeconds = 300
}) {
  const manager = createTrustedMissionRunContext({
    actor: 'r4-manager',
    projectId: setup.projectId,
    missionId: setup.missionId,
    role: 'manager',
    actions: ['create-run', 'bind-workspace', 'enqueue-run']
  });
  const created = setup.lifecycle.createExecutionRun(manager, {
    missionId: setup.missionId,
    taskId: task.id,
    idempotencyKey: `${setup.name}-${suffix}-create`
  });
  const workspacePath = path.join(
    setup.root, 'workspaces', `${suffix}-${task.workstreamKey}`
  );
  mkdirSync(workspacePath, { recursive: true });
  const bound = await setup.lifecycle.bindWorkspace(manager, {
    missionId: setup.missionId,
    runId: created.runId,
    expectedVersion: created.version,
    worktreePath: workspacePath,
    branch: `fixture/${setup.name}/${suffix}-${task.workstreamKey}`,
    baseCommit: setup.mission.baseCommit,
    idempotencyKey: `${setup.name}-${suffix}-bind`
  });
  await setup.lifecycle.enqueueExecutionRun(manager, {
    missionId: setup.missionId,
    runId: created.runId,
    expectedVersion: bound.version,
    idempotencyKey: `${setup.name}-${suffix}-enqueue`
  });
  const claimed = await setup.lifecycle.claimExecutionRun(
    createTrustedMissionRunContext({
      actor,
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'worker',
      actions: ['claim-run']
    }),
    {
      missionId: setup.missionId,
      runId: created.runId,
      ttlSeconds,
      idempotencyKey: `${setup.name}-${suffix}-claim`
    }
  );
  return {
    runId: created.runId,
    attempt: created.attempt,
    version: claimed.version,
    generation: claimed.generation,
    workspacePath
  };
}

async function createR4QueuedRun(setup, task, {
  suffix = `${task.workstreamKey}-${Date.now()}`
} = {}) {
  const manager = createTrustedMissionRunContext({
    actor: 'r4-manager',
    projectId: setup.projectId,
    missionId: setup.missionId,
    role: 'manager',
    actions: ['create-run', 'bind-workspace', 'enqueue-run']
  });
  const created = setup.lifecycle.createExecutionRun(manager, {
    missionId: setup.missionId,
    taskId: task.id,
    idempotencyKey: `${setup.name}-${suffix}-create`
  });
  const workspacePath = path.join(
    setup.root, 'workspaces', `${suffix}-${task.workstreamKey}`
  );
  mkdirSync(workspacePath, { recursive: true });
  const bound = await setup.lifecycle.bindWorkspace(manager, {
    missionId: setup.missionId,
    runId: created.runId,
    expectedVersion: created.version,
    worktreePath: workspacePath,
    branch: `fixture/${setup.name}/${suffix}-${task.workstreamKey}`,
    baseCommit: setup.mission.baseCommit,
    idempotencyKey: `${setup.name}-${suffix}-bind`
  });
  const queued = await setup.lifecycle.enqueueExecutionRun(manager, {
    missionId: setup.missionId,
    runId: created.runId,
    expectedVersion: bound.version,
    idempotencyKey: `${setup.name}-${suffix}-enqueue`
  });
  return {
    runId: created.runId,
    attempt: created.attempt,
    version: queued.version,
    generation: 0,
    workspacePath
  };
}

let r4KeySerial = 0;

async function claimR4QueuedRun(setup, run, {
  actor = 'worker', idempotencyKey = null
} = {}) {
  const runId = typeof run === 'string' ? run : run.runId;
  r4KeySerial += 1;
  return setup.lifecycle.claimExecutionRun(
    createTrustedMissionRunContext({
      actor,
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'worker',
      actions: ['claim-run']
    }),
    {
      missionId: setup.missionId,
      runId,
      ttlSeconds: 300,
      idempotencyKey: idempotencyKey
        ?? `${setup.name}-claim-${r4KeySerial}`
    }
  );
}

function createR4Adapter(setup, {
  counter, limitedRunIds = new Set(),
  onPreflight = () => {}, onExecute = () => {}
}) {
  let children = 0;
  return {
    identity: setup.identity,
    requiredTools: [
      'read_file', 'write_file', 'run_tests', 'create_artifact'
    ],
    enforcement: {
      workspaceContainment: true,
      environmentWhitelist: true,
      outputLimit: true,
      cancellation: true,
      commandPolicy: true,
      networkDenial: true,
      subagentBounds: true,
      budgetEnforcement: true
    },
    async preflight(context) {
      await onPreflight(context);
      if (limitedRunIds.has(context.runId)) {
        throw createRuntimeError(
          'RATE_LIMITED', `${setup.name} Adapter preflight`
        );
      }
    },
    async execute(context) {
      const child = spawnSync(
        process.execPath,
        ['-e', 'process.stdout.write("ok")'],
        {
          cwd: context.workspacePath,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000,
          env: {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR || process.env.SystemRoot,
            PATH: process.env.PATH
          }
        }
      );
      if (child.status !== 0) {
        throw new Error(
          `R4 local child failed: ${child.stderr || child.error?.message}`
        );
      }
      children += 1;
      counter.calls += 1;
      counter.observations.push({
        runId: context.runId, pid: child.pid ?? null
      });
      const session = `r4-session-${context.runId}`;
      await context.onStarted({
        runtimeSessionId: session,
        processId: child.pid ?? null
      });
      onExecute(context);
      return {
        runId: context.runId,
        runtimeSessionId: session,
        processId: child.pid ?? null,
        processStatus: 'exited',
        exitCode: 0,
        exitSignal: null,
        logRef: null,
        events: [],
        usage: null,
        error: null,
        verification: {
          status: 'pending', passed: false, independent: false
        }
      };
    }
  };
}

function createR4Manager(setup, { pauseAt, runB, hold }) {
  return {
    getManagedByRun() {
      return null;
    },
    async assertMissionRepositoryAuthorized() {
      return true;
    },
    async verifyRunWorkspace(input) {
      const run = setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: input.runId
      });
      if (!run?.worktreePath) {
        throw createRuntimeError(
          'RUN_VERIFICATION_WORKSPACE_INVALID',
          'R4 fixture workspace is not bound'
        );
      }
      const proof = {
        valid: true,
        managed: true,
        path: run.worktreePath,
        identity: {
          dev: 'r4-fixture',
          ino: run.id,
          mode: '16822',
          birthtimeNs: '1'
        }
      };
      if (pauseAt === 'post-workspace'
          && input.runId === runB.runId
          && input.purpose === 'post-permit') {
        await hold();
      }
      return proof;
    },
    async recordRunSnapshot() {
      return null;
    }
  };
}

async function r4CommandConflictPrecedesEffects() {
  for (const mode of ['success', 'limited']) {
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const limitedRunIds = new Set();
    let runA;
    let runB;
    const setup = createR4LightFixture({
      name: `r4-01-${mode}`
    });
    setup.adapterCounter = counter;
    try {
      runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'r4-01-b' }
      );
      runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'r4-01-a' }
      );
      limitedRunIds.add(runA.runId);
      if (mode === 'limited') limitedRunIds.add(runB.runId);
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds,
        onPreflight: ({ runId }) => {
          calls.push(runId === runA.runId ? 'A' : 'B');
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      const context = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const launch = (runId, expectedGeneration, idempotencyKey) =>
        launcher.launch(context, {
          runId,
          expectedGeneration,
          idempotencyKey
        });

      const firstA = await launch(
        runA.runId, 1, `r4-01-${mode}-exhaust-a`
      );
      assert.equal(firstA.rateLimited, true);
      const first = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(first.status, 'exhausted');
      assert.equal(first.revision, 1);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: first.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: `r4-01-${mode}-approve`
      });

      const claimKey = row(setup, `SELECT command_key AS key
        FROM execution_commands
        WHERE project_id=? AND mission_id=? AND actor='worker'
          AND run_id=? AND operation='claim'`,
      setup.projectId, setup.missionId, runB.runId).key;
      const snapshot = () => ({
        limits: providerRateLimitSnapshot(setup),
        recovery: providerRecoveryView(setup),
        runs: [runA, runB].map(run => row(setup, `SELECT
              a.version,a.state,a.lease_generation AS generation,
              d.status AS dispatchStatus
            FROM agent_runs a JOIN run_dispatches d ON d.run_id=a.id
            WHERE a.id=?`, run.runId)),
        commands: rows(setup, `SELECT actor,command_key,operation,
            request_hash,receipt_json
          FROM execution_commands
          WHERE project_id=? AND mission_id=?
          ORDER BY actor,command_key`,
        setup.projectId, setup.missionId),
        permits: row(setup, `SELECT count(*) AS n FROM run_events
          WHERE project_id=? AND mission_id=?
            AND type='run.launch_requested'`,
        setup.projectId, setup.missionId).n,
        calls: [...calls],
        executions: setup.adapterCounter.calls,
        children: setup.adapterCounter.observations.length
      });

      assert.deepEqual(calls, ['A']);
      const before = snapshot();
      const originalReceipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: claimKey
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await assert.rejects(
          () => launch(runB.runId, 1, claimKey),
          { code: 'IDEMPOTENCY_KEY_CONFLICT' }
        );
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(
          setup.repository.getExecutionCommandReceipt({
            projectId: setup.projectId,
            missionId: setup.missionId,
            actor: 'worker',
            idempotencyKey: claimKey
          }),
          originalReceipt
        );
      }
      assert.equal(providerRateLimitSnapshot(setup).at(-1).revision, 1);
      assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'exhausted');
      const legalKey = `r4-01-${mode}-new-launch`;
      const launched = await launch(runB.runId, 1, legalKey);
      if (mode === 'success') {
        assert.equal(launched.rateLimited, undefined);
        assert.notEqual(launched.dispatchStatus, 'uncertain');
        assert.equal(setup.adapterCounter.calls, 1);
        assert.equal(setup.adapterCounter.observations.length, 1);
        assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'cleared');
        assert.equal(providerRateLimitSnapshot(setup).at(-1).revision, 2);
        assert.equal(providerRateLimitSnapshot(setup)
          .filter(item => item.status === 'cleared').length, 1);
        const afterLaunch = snapshot();
        const replayed = await launch(runB.runId, 1, legalKey);
        assert.equal(replayed.replayed, true);
        assert.deepEqual(snapshot(), afterLaunch);

        assert.equal(
          (await claimR4QueuedRun(setup, runA)).generation, 2
        );
        const beforeDifferentRun = snapshot();
        await assert.rejects(
          () => launch(runA.runId, 2, legalKey),
          { code: 'IDEMPOTENCY_KEY_CONFLICT' }
        );
        assert.deepEqual(snapshot(), beforeDifferentRun);
      } else {
        assert.equal(launched.rateLimited, true);
        assert.equal(launched.dispatchStatus, 'queued');
        assert.deepEqual(calls, ['A', 'B']);
        assert.equal(setup.adapterCounter.calls, 0);
        assert.equal(providerRateLimitSnapshot(setup).at(-1).status, 'exhausted');
        assert.equal(providerRateLimitSnapshot(setup).at(-1).revision, 3);
        assert.equal(providerRateLimitSnapshot(setup).at(-1).failureCount, 1);
        assert.equal(providerRateLimitSnapshot(setup)
          .filter(item => item.status === 'cleared').length, 1);
        const afterDefer = snapshot();
        const replayed = await launch(runB.runId, 1, legalKey);
        assert.equal(replayed.replayed, true);
        assert.equal(replayed.rateLimited, true);
        assert.deepEqual(snapshot(), afterDefer);
        await assert.rejects(
          () => claimR4QueuedRun(setup, runA),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
      }
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R4-01 command conflicts preserve receipts, leases, approvals, Provider cycles and external calls');
}

function r4ProviderSnapshot(setup, runs, calls) {
  return {
    limits: providerRateLimitSnapshot(setup),
    recovery: providerRecoveryView(setup),
    runs: runs.map(run => row(setup, `SELECT
          a.version,a.state,a.lease_generation AS generation,
          a.lease_owner AS leaseOwner,d.status AS dispatchStatus
        FROM agent_runs a JOIN run_dispatches d ON d.run_id=a.id
        WHERE a.id=?`, run.runId)),
    permits: runs.map(run => row(setup, `SELECT count(*) AS n
      FROM run_events WHERE run_id=? AND type='run.launch_requested'`,
    run.runId).n),
    calls: [...calls],
    executions: setup.adapterCounter.calls,
    children: setup.adapterCounter.observations.length
  };
}

async function r4ManualLaunchBoundaryScenario(scenario) {
  const {
    mode,
    pauseAt,
    bPreflight = 'limit',
    approval = 'none',
    consumeBy = null,
    commitFailure = false,
    conflict = null,
    invalidateBeforeResume = null,
    expectation
  } = scenario;
  const pause = gate();
  const resume = gate();
  const phaseEvents = [];
  const calls = [];
  const counter = { calls: 0, observations: [] };
  let pauseEntered = false;
  let runA;
  let runB;
  let runC = null;
  const setup = createR4LightFixture({
    name: mode,
    withThird: conflict === 'release-other',
    credential: true
  });
  const clock = setup.testClock;
  setup.adapterCounter = counter;
  let bPromise = null;
  try {
    runB = await createR4ClaimedRun(
      setup, setup.taskByKey('B'), { suffix: `${mode}-b` }
    );
    runA = await createR4ClaimedRun(
      setup, setup.taskByKey('A'), { suffix: `${mode}-a` }
    );
    if (conflict === 'release-other') {
      runC = await createR4ClaimedRun(
        setup, setup.taskByKey('C'), { suffix: `${mode}-c` }
      );
    }

    const snapshot = () => ({
      ...r4ProviderSnapshot(setup, [runA, runB], calls),
      phaseEvents: [...phaseEvents]
    });
    const recordPhase = label => {
      const state = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      phaseEvents.push({
        label,
        revision: state?.revision ?? 0,
        status: state?.status ?? 'clear',
        failureCount: state?.failureCount ?? 0,
        bDispatch: row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status,
        permits: row(setup, `SELECT count(*) AS n FROM run_events
          WHERE run_id=? AND type='run.launch_requested'`,
        runB.runId).n,
        executions: setup.adapterCounter.calls,
        children: setup.adapterCounter.observations.length
      });
    };
    const hold = async () => {
      if (pauseEntered) return;
      pauseEntered = true;
      recordPhase(`paused:${pauseAt}`);
      pause.open();
      await resume.promise;
      recordPhase(`resumed:${pauseAt}`);
    };
    const manager = createR4Manager(setup, {
      pauseAt, runB, hold
    });
    const limitedRunIds = new Set([runA.runId]);
    if (bPreflight === 'limit') limitedRunIds.add(runB.runId);
    const adapter = createR4Adapter(setup, {
      counter,
      limitedRunIds,
      onPreflight: ({ runId }) => {
        calls.push(runId === runA.runId ? 'A' : 'B');
        if (runId === runB.runId) recordPhase('B-preflight');
      },
      onExecute: ({ runId }) => {
        if (runId === runB.runId) recordPhase('B-execute');
      }
    });
    const createLauncherFor = run => createMissionRunLauncher({
      repository: setup.repository,
      runtimeMatrix: setup.runtimeMatrix,
      adapters: [adapter],
      worktreeManager: manager,
      integrationManager: null,
      currentTime: () => setup.testClock.readIso(),
      rateLimitPolicy: {
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 1
      },
      credentialStore: {
        async inspectBinding() {
          if (run.runId === runB.runId && pauseAt === 'credential') {
            await hold();
          }
        },
        async resolve() {
          if (run.runId === runB.runId && pauseAt === 'post-resolve') {
            await hold();
          }
          return 'fixture-only-secret';
        }
      }
    });
    const launch = (run, expectedGeneration, idempotencyKey, actor = 'worker') =>
      createLauncherFor(run).launch(
        createTrustedMissionRunContext({
          actor,
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        { runId: run.runId, expectedGeneration, idempotencyKey }
      );

    const exhaust = async () => {
      const result = await launch(runA, 1, `${mode}-exhaust-a`);
      assert.equal(result.rateLimited, true);
      const state = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(state.status, 'exhausted');
      assert.equal(state.revision, 1);
      if (approval === 'original' || approval === 'original-before') {
        const resolved = setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: state.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: `${mode}-approve-a`
        });
        assert.equal(resolved.status, 'approved');
        assert.deepEqual(
          providerRecoveryView(setup).effectiveIds,
          [state.decisionId]
        );
      } else if (approval === 'expired-b') {
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: state.decisionId,
          outcome: 'rejected',
          resolution: { action: 'abort' },
          idempotencyKey: `${mode}-reject-a`
        });
        const recovery = createProviderRecoveryRequest(setup, {
          provider: setup.identity.provider,
          revision: state.revision,
          runId: runB.runId,
          key: `${mode}-request-b`,
          expiresAt: new Date(clock.read().getTime() + 1000).toISOString()
        });
        approveProviderRecovery(
          setup, recovery.id, `${mode}-approve-b`
        );
        assert.deepEqual(
          providerRecoveryView(setup).effectiveIds, [recovery.id]
        );
        clock.advance(1000);
        assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      }
      recordPhase('A-limited');
    };

    const launchKey = `${mode}-launch-b`;
    if (approval === 'original-before') await exhaust();
    bPromise = launch(runB, 1, launchKey);
    await withDeadline(
      Promise.race([
        pause.promise,
        bPromise.then(value => {
          throw new Error(
            `missed ${mode} pause at ${pauseAt}: `
            + `${JSON.stringify({
              dispatchStatus: value?.dispatchStatus,
              rateLimited: value?.rateLimited,
              state: value?.runState,
              decisionId: value?.decisionId,
              phaseEvents,
              calls
            })}`
          );
        })
      ]),
      `${mode} ${pauseAt} pause`
    );
    if (approval !== 'original-before') await exhaust();

    if (consumeBy === 'other-claim') {
      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const repository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const claimed = repository.claimRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runA.runId,
          actor: 'other-worker',
          ttlSeconds: 300,
          idempotencyKey: `${mode}-other-claim`
        });
        assert.equal(claimed.generation, 2);
      } finally {
        reopened.close();
      }
      assert.equal(providerRecoveryView(setup).state.status, 'cleared');
      assert.equal(providerRecoveryView(setup).state.revision, 2);
    }

    if (conflict === 'release-other') {
      assert.ok(runC);
      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const repository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const released = repository.releaseRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runC.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: launchKey
        });
        assert.equal(released.status, 'queued');
        assert.equal(released.generation, 1);
      } finally {
        reopened.close();
      }
      const waiting = providerRecoveryView(setup);
      assert.equal(waiting.state.status, 'exhausted');
      assert.equal(waiting.state.revision, 1);
      assert.equal(waiting.effectiveIds.length, 1);
    }

    if (invalidateBeforeResume === 'cancel') {
      const current = row(setup, `SELECT version FROM agent_runs
        WHERE id=?`, runB.runId);
      const cancelled = await setup.lifecycle.cancelRun(
        createTrustedMissionRunContext({
          actor: 'worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['cancel']
        }),
        {
          missionId: setup.missionId,
          runId: runB.runId,
          expectedVersion: current.version,
          expectedGeneration: 1,
          idempotencyKey: `${mode}-cancel-b`
        }
      );
      assert.equal(cancelled.status, 'closed');
    }

    if (commitFailure) {
      setup.database.exec(`CREATE TABLE r4_commit_failure(
          bad_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER r4_commit_failure_trigger
        AFTER INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
          AND json_extract(NEW.payload_json,'$.status')='cleared'
        BEGIN
          INSERT INTO r4_commit_failure(bad_id) VALUES('missing-project');
        END;`);
    }
    resume.open();
    let outcome = await bPromise.then(
      value => ({ value }),
      error => ({ error })
    );
    if (commitFailure) {
      assert.match(outcome.error?.message ?? '', /FOREIGN KEY constraint failed/);
      setup.database.exec('DROP TRIGGER r4_commit_failure_trigger;');
      const failed = providerRecoveryView(setup);
      assert.equal(failed.state.status, 'exhausted');
      assert.equal(failed.state.revision, 1);
      assert.equal(failed.effectiveIds.length, 1);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'claimed');
      assert.deepEqual(calls, ['A']);
      assert.equal(setup.adapterCounter.calls, 0);
      const retry = await launch(runB, 1, launchKey);
      assert.equal(retry.rateLimited, undefined);
      assert.notEqual(retry.dispatchStatus, 'uncertain');
      outcome = { value: retry };
    } else if (expectation === 'conflict') {
      assert.equal(outcome.error?.code, 'IDEMPOTENCY_KEY_CONFLICT');
    } else if (expectation === 'invalidated') {
      assert.equal(outcome.error?.code, 'RUN_LEASE_NOT_HELD');
    } else {
      assert.equal(outcome.error, undefined);
    }

    const after = snapshot();
    const finalProvider = providerRecoveryView(setup);
    const finalB = row(setup, `SELECT d.status AS dispatchStatus
      FROM agent_runs a JOIN run_dispatches d ON d.run_id=a.id
      WHERE a.id=?`, runB.runId);
    const executeModes = new Set([
      'execute', 'execute-other-consume', 'execute-after-commit-retry'
    ]);
    if (expectation === 'invalidated') {
      assert.equal(finalProvider.state.status, 'exhausted');
      assert.equal(finalProvider.state.revision, 1);
      assert.equal(finalProvider.effectiveIds.length, 1);
      assert.deepEqual(calls, ['A']);
      assert.equal(row(setup, `SELECT d.status AS dispatchStatus
        FROM agent_runs a JOIN run_dispatches d ON d.run_id=a.id
        WHERE a.id=?`, runB.runId).dispatchStatus, 'closed');
      assert.equal(after.permits[1], 0);
      assert.equal(after.executions, 0);
      assert.equal(after.children, 0);
    } else if (expectation === 'conflict') {
      assert.equal(finalProvider.state.status, 'exhausted');
      assert.equal(finalProvider.state.revision, 1);
      assert.equal(finalProvider.effectiveIds.length, 1);
      assert.deepEqual(calls, ['A']);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'claimed');
      assert.equal(after.permits[1], 0);
      assert.equal(after.executions, 0);
    } else if (expectation === 'uncertain') {
      assert.equal(outcome.value.dispatchStatus, 'uncertain');
      assert.equal(finalProvider.state.status, 'exhausted');
      assert.equal(finalProvider.state.revision, 1);
      assert.deepEqual(finalProvider.effectiveIds, []);
      assert.equal(finalB.dispatchStatus, 'uncertain');
      assert.equal(after.permits[1], 1);
      assert.equal(after.executions, 0);
      assert.equal(after.children, 0);
      await assert.rejects(
        () => claimR4QueuedRun(setup, runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
    } else if (expectation === 'requeue') {
      assert.equal(outcome.value.rateLimited, true);
      assert.equal(outcome.value.dispatchStatus, 'queued');
      assert.equal(finalProvider.state.status, 'exhausted');
      assert.equal(finalProvider.state.revision, 1);
      assert.equal(finalB.dispatchStatus, 'queued');
      assert.equal(after.permits[1], 0);
      assert.equal(after.executions, 0);
      assert.equal(after.children, 0);
      assert.equal(after.calls.includes('B'), false);
      await assert.rejects(
        () => claimR4QueuedRun(setup, runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
    } else if (expectation === 'limit-new-cycle') {
      assert.equal(outcome.value.rateLimited, true);
      assert.equal(outcome.value.dispatchStatus, 'queued');
      assert.equal(finalProvider.state.status, 'exhausted');
      assert.equal(finalProvider.state.revision, 3);
      assert.equal(finalProvider.state.failureCount, 1);
      assert.equal(finalB.dispatchStatus, 'queued');
      assert.equal(after.permits[1], 0);
      assert.equal(after.executions, 0);
      assert.equal(after.children, 0);
      assert.deepEqual(calls, ['A', 'B']);
      await assert.rejects(
        () => claimR4QueuedRun(setup, runA),
        { code: 'RATE_LIMIT_EXHAUSTED' }
      );
    } else if (executeModes.has(expectation)) {
      assert.equal(outcome.error, undefined);
      assert.notEqual(outcome.value.dispatchStatus, 'uncertain');
      assert.equal(finalProvider.state.status, 'cleared');
      assert.equal(finalProvider.state.revision, 2);
      assert.deepEqual(finalProvider.effectiveIds, []);
      assert.equal(finalB.dispatchStatus, 'exited');
      assert.equal(after.permits[1], 1);
      assert.equal(after.executions, 1);
      assert.equal(after.children, 1);
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 1);
      if (consumeBy === 'other-claim') {
        assert.equal(row(setup, `SELECT lease_generation AS generation
          FROM agent_runs WHERE id=?`, runA.runId).generation, 2);
      } else {
        assert.equal(
          (await claimR4QueuedRun(setup, runA)).generation, 2
        );
        assert.equal(providerRateLimitSnapshot(setup)
          .filter(item => item.status === 'cleared').length, 1);
      }
    } else {
      assert.fail(`unknown R4 expectation: ${expectation}`);
    }

    const clearEvents = after.limits.filter(
      item => item.status === 'cleared'
    ).length;
    if (expectation === 'requeue' || expectation === 'uncertain'
        || expectation === 'conflict' || expectation === 'invalidated') {
      assert.equal(clearEvents, 0);
    } else {
      assert.equal(clearEvents, 1);
    }
  } finally {
    resume.open();
    await bPromise?.catch(() => {});
    await setup.cleanup();
  }
}

async function r4MidWaitApprovalIsConsumedBeforeNextAction() {
  const specified = [
    {
      mode: 'r4-02-cred-block',
      pauseAt: 'credential',
      bPreflight: 'limit',
      approval: 'none',
      expectation: 'requeue'
    },
    {
      mode: 'r4-02-cred-approved',
      pauseAt: 'credential',
      bPreflight: 'limit',
      approval: 'original',
      expectation: 'limit-new-cycle'
    },
    {
      mode: 'r4-02-cred-early',
      pauseAt: 'credential',
      bPreflight: 'limit',
      approval: 'original-before',
      expectation: 'limit-new-cycle'
    },
    {
      mode: 'r4-02-post-block',
      pauseAt: 'post-workspace',
      bPreflight: 'success',
      approval: 'none',
      expectation: 'uncertain'
    },
    {
      mode: 'r4-02-post-approved',
      pauseAt: 'post-workspace',
      bPreflight: 'success',
      approval: 'original',
      expectation: 'execute'
    },
    {
      mode: 'r4-02-post-early',
      pauseAt: 'post-workspace',
      bPreflight: 'success',
      approval: 'original-before',
      expectation: 'execute'
    },
    {
      mode: 'r4-02-expired',
      pauseAt: 'credential',
      bPreflight: 'limit',
      approval: 'expired-b',
      expectation: 'requeue'
    },
    {
      mode: 'r4-02-other-consume',
      pauseAt: 'credential',
      bPreflight: 'success',
      approval: 'original',
      consumeBy: 'other-claim',
      expectation: 'execute-other-consume'
    },
    {
      mode: 'r4-02-commit-retry',
      pauseAt: 'credential',
      bPreflight: 'success',
      approval: 'original',
      commitFailure: true,
      expectation: 'execute-after-commit-retry'
    }
  ];
  for (const scenario of specified) {
    await r4ManualLaunchBoundaryScenario(scenario);
  }

  for (const mode of ['block', 'approved']) {
    const ready = gate();
    const release = gate();
    let paused = false;
    let scheduler = null;
    let supervisor = null;
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r4-02-auto-${mode}`
    });
    setup.adapterCounter = counter;
    let runA;
    let runB;
    try {
      runA = await createR4ClaimedRun(
        setup,
        setup.taskByKey('A'),
        {
          actor: 'manual-worker',
          suffix: `r4-02-auto-${mode}-a`
        }
      );
      runB = await createR4ClaimedRun(
        setup,
        setup.taskByKey('B'),
        {
          actor: `scheduler-r4-02-${mode}`,
          suffix: `r4-02-auto-${mode}-b`
        }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'post-workspace',
        runB,
        hold: async () => {
          if (paused) return;
          paused = true;
          ready.open();
          await release.promise;
        }
      });
      manager.recoverOnStartup = async () => ({
        recovered: [], startedProcesses: 0
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runA.runId])
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      ({ scheduler, supervisor } = createAutomation(
        { ...setup, launcher, manager, integration: null },
        { actor: `scheduler-r4-02-${mode}` }
      ));
      const cycle = supervisor.runOnce({ recover: false });
      await withDeadline(ready.promise, `R4-02 automatic ${mode} post-permit`);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'starting');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 1);
      const aResult = await launcher.launch(
        createTrustedMissionRunContext({
          actor: 'manual-worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: `r4-02-auto-${mode}-exhaust-a`
        }
      );
      assert.equal(aResult.rateLimited, true);
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(exhausted.status, 'exhausted');
      assert.equal(exhausted.revision, 1);
      if (mode === 'approved') {
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: exhausted.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: 'r4-02-auto-approve-a'
        });
      }
      release.open();
      await cycle;
      await scheduler.waitForIdle();
      const provider = providerRecoveryView(setup);
      if (mode === 'block') {
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'uncertain');
        assert.equal(provider.state.status, 'exhausted');
        assert.equal(provider.state.revision, 1);
        assert.deepEqual(provider.effectiveIds, []);
        assert.equal(setup.adapterCounter.calls, 0);
        assert.equal(setup.adapterCounter.observations.length, 0);
        await assert.rejects(
          () => claimR4QueuedRun(setup, runA, {
            actor: 'manual-worker'
          }),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
      } else {
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'exited');
        assert.equal(provider.state.status, 'cleared');
        assert.equal(provider.state.revision, 2);
        assert.deepEqual(provider.effectiveIds, []);
        assert.equal(setup.adapterCounter.calls, 1);
        assert.equal(setup.adapterCounter.observations.length, 1);
        assert.equal(providerRateLimitSnapshot(setup)
          .filter(item => item.status === 'cleared').length, 1);
        assert.equal(
          (await claimR4QueuedRun(setup, runA, {
            actor: 'manual-worker'
          })).generation, 2
        );
        assert.equal(providerRateLimitSnapshot(setup)
          .filter(item => item.status === 'cleared').length, 1);
      }
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R4-02 recovery approval is consumed before each new manual and automatic Provider action');
}

async function r4CombinedIdempotencyAndRecoveryBoundaries() {
  await r4ManualLaunchBoundaryScenario({
    mode: 'r4-03-conflict-with-approval',
    pauseAt: 'credential',
    bPreflight: 'success',
    approval: 'original',
    conflict: 'release-other',
    expectation: 'conflict'
  });
  await r4ManualLaunchBoundaryScenario({
    mode: 'r4-03-post-permit-credential',
    pauseAt: 'post-resolve',
    bPreflight: 'success',
    approval: 'original',
    expectation: 'execute'
  });
  await r4ManualLaunchBoundaryScenario({
    mode: 'r4-03-cancel-wins-over-approval',
    pauseAt: 'credential',
    bPreflight: 'success',
    approval: 'original',
    invalidateBeforeResume: 'cancel',
    expectation: 'invalidated'
  });
  console.log('ok: R4-03 combined conflicts, approvals, cancellation and post-permit credential waits preserve one cycle and one execution');
}

async function r5WaitingLaunchCannotReuseAnotherCallersStage() {
  for (const mode of ['solo', 'same', 'different', 'pending-defer', 'pending-requeue']) {
    const inspectEntered = gate();
    const resumeInspect = gate();
    const resolveEntered = gate();
    const resumeResolve = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r5-01-${mode}`,
      credential: true
    });
    setup.adapterCounter = counter;
    let runA;
    let runB;
    let loserPromise = null;
    let winnerPromise = null;
    try {
      runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `r5-01-${mode}-b` }
      );
      runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `r5-01-${mode}-a` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const createLauncher = ({
        holdInspect = false,
        holdResolve = false,
        limitedRunIds = [],
        providerBlocked = false
      } = {}) => {
        let heldInspect = false;
        let heldResolve = false;
        const adapter = createR4Adapter(setup, {
          counter,
          limitedRunIds: new Set(limitedRunIds),
          onPreflight: ({ runId }) => {
            calls.push(runId === runA.runId ? 'A' : 'B');
            if (providerBlocked && runId === runB.runId) {
              throw createRuntimeError(
                'PROVIDER_RATE_LIMITED', 'R5 requeue boundary'
              );
            }
          }
        });
        return createMissionRunLauncher({
          repository: setup.repository,
          runtimeMatrix: setup.runtimeMatrix,
          adapters: [adapter],
          worktreeManager: manager,
          integrationManager: null,
          currentTime: () => setup.testClock.readIso(),
          rateLimitPolicy: {
            baseDelaySeconds: 1,
            maxDelaySeconds: 1,
            maxAttempts: 1
          },
          credentialStore: {
            async inspectBinding() {
              if (holdInspect && !heldInspect) {
                heldInspect = true;
                inspectEntered.open();
                await resumeInspect.promise;
              }
            },
            async resolve() {
              if (holdResolve && !heldResolve) {
                heldResolve = true;
                resolveEntered.open();
                await resumeResolve.promise;
              }
              return 'fixture-only-secret';
            }
          }
        });
      };
      const context = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const launch = (launcher, runId, key) => launcher.launch(
        context,
        { runId, expectedGeneration: 1, idempotencyKey: key }
      );
      const aLauncher = createLauncher({ limitedRunIds: [runA.runId] });

      if (mode === 'solo') {
        const exhausted = await launch(
          aLauncher, runA.runId, 'r5-01-solo-exhaust-a'
        );
        assert.equal(exhausted.rateLimited, true);
        const state = readProviderRateLimitState(
          setup.database, setup.identity.provider
        );
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: state.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: 'r5-01-solo-approve'
        });
        const bLauncher = createLauncher();
        const result = await launch(
          bLauncher, runB.runId, 'r5-01-solo-launch-b'
        );
        assert.notEqual(result.dispatchStatus, 'uncertain');
        assert.equal(providerRecoveryView(setup).state.revision, 2);
        assert.equal(counter.calls, 1);
        assert.equal(counter.observations.length, 1);
        assert.deepEqual(calls, ['A', 'B']);
        continue;
      }

      if (mode.startsWith('pending-')) {
        const launchKey = `r5-01-${mode}-launch-b`;
        const loserLauncher = createLauncher({
          holdInspect: true,
          limitedRunIds: [runB.runId]
        });
        loserPromise = launch(
          loserLauncher, runB.runId, launchKey
        );
        await withDeadline(inspectEntered.promise, `${mode} inspect pause`);
        if (mode === 'pending-requeue') {
          const exhausted = await launch(
            aLauncher, runA.runId, `r5-01-${mode}-exhaust-a`
          );
          assert.equal(exhausted.rateLimited, true);
        }
        const winnerLauncher = createLauncher({
          limitedRunIds: mode === 'pending-defer' ? [runB.runId] : [],
          providerBlocked: mode === 'pending-requeue'
        });
        winnerPromise = launch(
          winnerLauncher, runB.runId, launchKey
        );
        const winner = await withDeadline(
          winnerPromise, `${mode} winning replay boundary`, 10000
        );
        const queuedOperation = mode === 'pending-defer'
          ? 'rate-limit-defer' : 'rate-limit-requeue';
        assert.equal(winner.rateLimited, true);
        assert.equal(
          setup.repository.getExecutionCommandReceipt({
            projectId: setup.projectId,
            missionId: setup.missionId,
            actor: 'worker',
            idempotencyKey: launchKey
          }).operation,
          queuedOperation
        );
        const beforeResume = providerRateLimitSnapshot(setup);
        resumeInspect.open();
        const loser = await withDeadline(
          loserPromise, `${mode} losing replay boundary`, 10000
        );
        assert.equal(loser.rateLimited, true);
        assert.equal(loser.replayed, true);
        assert.deepEqual(providerRateLimitSnapshot(setup), beforeResume);
        assert.deepEqual(
          calls, mode === 'pending-requeue' ? ['A'] : ['B']
        );
        assert.equal(counter.calls, 0);
        assert.equal(counter.observations.length, 0);
        continue;
      }

      const launchKey = `r5-01-${mode}-launch-b`;
      const winnerKey = mode === 'same' ? launchKey : `${launchKey}-other`;
      const loserLauncher = createLauncher({
        holdInspect: true,
        limitedRunIds: [runB.runId]
      });
      loserPromise = launch(loserLauncher, runB.runId, launchKey);
      await withDeadline(inspectEntered.promise, `${mode} inspect pause`);
      const winnerLauncher = createLauncher({ holdResolve: true });
      winnerPromise = launch(winnerLauncher, runB.runId, winnerKey);
      await withDeadline(resolveEntered.promise, `${mode} resolve pause`);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'starting');

      const historical = await launch(
        winnerLauncher, runB.runId, winnerKey
      );
      assert.equal(historical.replayed, true);
      await assert.rejects(
        () => launch(
          winnerLauncher, runB.runId, `${winnerKey}-different`
        ),
        { code: 'RUN_LEASE_NOT_HELD' }
      );
      assert.deepEqual(calls, ['B']);

      const exhausted = await launch(
        aLauncher, runA.runId, `r5-01-${mode}-exhaust-a`
      );
      assert.equal(exhausted.rateLimited, true);
      const approved = providerRecoveryView(setup);
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: approved.state.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: `r5-01-${mode}-approve`
      });
      assert.deepEqual(calls, ['B', 'A']);

      resumeInspect.open();
      const loser = await withDeadline(loserPromise.then(
        value => ({ value }),
        error => ({ error })
      ), `${mode} loser result`, 10000);
      if (mode === 'same') {
        assert.equal(loser.value.replayed, true);
        assert.equal(loser.value.launchGranted, false);
      } else {
        assert.equal(loser.error?.code, 'RUN_LEASE_NOT_HELD');
      }
      const waiting = providerRecoveryView(setup);
      assert.equal(waiting.state.revision, 1);
      assert.equal(waiting.state.status, 'exhausted');
      assert.equal(waiting.effectiveIds.length, 1);
      assert.deepEqual(calls, ['B', 'A']);
      assert.equal(counter.calls, 0);
      assert.equal(counter.observations.length, 0);

      resumeResolve.open();
      const settled = await withDeadline(
        winnerPromise, `${mode} winner completion`, 10000
      );
      assert.notEqual(settled.dispatchStatus, 'uncertain');
      assert.equal(providerRecoveryView(setup).state.revision, 2);
      assert.equal(providerRecoveryView(setup).state.status, 'cleared');
      assert.equal(counter.calls, 1);
      assert.equal(counter.observations.length, 1);
      assert.deepEqual(calls, ['B', 'A']);
    } finally {
      resumeInspect.open();
      resumeResolve.open();
      await loserPromise?.catch(() => {});
      await winnerPromise?.catch(() => {});
      await setup.cleanup();
    }
  }

  for (const mode of ['direct-same', 'direct-different']) {
    const inspectEntered = gate();
    const resumeInspect = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r5-01-${mode}`,
      credential: true
    });
    setup.adapterCounter = counter;
    let runA;
    let runB;
    let loserPromise = null;
    try {
      runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `r5-01-${mode}-b` }
      );
      runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `r5-01-${mode}-a` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runA.runId, runB.runId]),
        onPreflight: ({ runId }) => calls.push(
          runId === runA.runId ? 'A' : 'B'
        )
      });
      let held = false;
      let holdInspect = false;
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        credentialStore: {
          async inspectBinding() {
            if (holdInspect && !held) {
              held = true;
              inspectEntered.open();
              await resumeInspect.promise;
            }
          },
          async resolve() {
            return 'fixture-only-secret';
          }
        }
      });
      const context = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const exhausted = await launcher.launch(context, {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: `r5-01-${mode}-exhaust-a`
      });
      assert.equal(exhausted.rateLimited, true);
      const state = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: state.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: `r5-01-${mode}-approve`
      });
      const loserKey = `r5-01-${mode}-loser`;
      holdInspect = true;
      loserPromise = launcher.launch(context, {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: loserKey
      });
      await withDeadline(inspectEntered.promise, `${mode} inspect pause`);
      const directKey = mode === 'direct-same'
        ? loserKey : `${loserKey}-other`;
      const direct = setup.repository.beginRunLaunch({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: directKey
      });
      assert.equal(direct.launchGranted, true);
      assert.equal(providerRecoveryView(setup).state.revision, 2);
      resumeInspect.open();
      if (mode === 'direct-same') {
        const replay = await withDeadline(
          loserPromise, 'direct-same replay', 10000
        );
        assert.equal(replay.replayed, true);
      } else {
        await assert.rejects(
          withDeadline(loserPromise, 'direct-different rejection'),
          { code: 'RUN_LEASE_NOT_HELD' }
        );
      }
      assert.deepEqual(calls, ['A']);
      assert.equal(counter.calls, 0);
      assert.equal(counter.observations.length, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 1);
    } finally {
      resumeInspect.open();
      await loserPromise?.catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R5-01 waiting launch losers preserve winner permits, approvals, replay and external-call counts');
}

async function r5AutomaticAndManualLaunchShareOneClaimedBoundary() {
  for (const mode of ['holder', 'other']) {
    const ready = gate();
    const release = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r5-auto-${mode}`,
      credential: true
    });
    setup.adapterCounter = counter;
    let scheduler = null;
    let supervisor = null;
    let runA;
    let runB;
    try {
      runB = await createR4ClaimedRun(
        setup,
        setup.taskByKey('B'),
        {
          actor: mode === 'holder' ? 'shared-worker' : 'lease-holder',
          suffix: `r5-auto-${mode}-b`
        }
      );
      runA = await createR4ClaimedRun(
        setup,
        setup.taskByKey('A'),
        { actor: 'manual-worker', suffix: `r5-auto-${mode}-a` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      manager.recoverOnStartup = async () => ({
        recovered: [], startedProcesses: 0
      });
      let held = false;
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runA.runId]),
        onPreflight: ({ runId }) => {
          calls.push(runId === runA.runId ? 'A' : 'B');
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() {
            if (mode === 'holder' && !held && calls.includes('B')) {
              held = true;
              ready.open();
              await release.promise;
            }
            return 'fixture-only-secret';
          }
        }
      });
      ({ scheduler, supervisor } = createAutomation({
        ...setup,
        launcher,
        manager,
        integration: null
      }, {
        actor: mode === 'holder' ? 'shared-worker' : 'not-the-holder'
      }));
      const cycle = supervisor.runOnce({ recover: false });
      if (mode === 'holder') {
        await withDeadline(ready.promise, 'R5 automatic post-permit pause');
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'starting');
      } else {
        await cycle;
        await scheduler.waitForIdle();
        assert.deepEqual(calls, []);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'claimed');
      }
      const aResult = await launcher.launch(
        createTrustedMissionRunContext({
          actor: 'manual-worker',
          projectId: setup.projectId,
          missionId: setup.missionId,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: `r5-auto-${mode}-exhaust-a`
        }
      );
      assert.equal(aResult.rateLimited, true);
      const state = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: state.decisionId,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: `r5-auto-${mode}-approve`
      });
      if (mode === 'holder') {
        await assert.rejects(
          () => launcher.launch(
            createTrustedMissionRunContext({
              actor: 'shared-worker',
              projectId: setup.projectId,
              missionId: setup.missionId,
              role: 'worker',
              actions: ['launch']
            }),
            {
              runId: runB.runId,
              expectedGeneration: 1,
              idempotencyKey: 'r5-auto-holder-manual-different'
            }
          ),
          { code: 'RUN_LEASE_NOT_HELD' }
        );
        assert.equal(providerRecoveryView(setup).state.revision, 1);
        assert.equal(providerRecoveryView(setup).effectiveIds.length, 1);
        assert.deepEqual(calls, ['B', 'A']);
        release.open();
        await cycle;
        await scheduler.waitForIdle();
        assert.equal(providerRecoveryView(setup).state.revision, 2);
        assert.equal(counter.observations.length, 1);
      } else {
        const manual = await launcher.launch(
          createTrustedMissionRunContext({
            actor: 'lease-holder',
            projectId: setup.projectId,
            missionId: setup.missionId,
            role: 'worker',
            actions: ['launch']
          }),
          {
            runId: runB.runId,
            expectedGeneration: 1,
            idempotencyKey: 'r5-auto-other-manual'
          }
        );
        assert.notEqual(manual.dispatchStatus, 'uncertain');
        assert.equal(providerRecoveryView(setup).state.revision, 2);
        assert.equal(counter.observations.length, 1);
      }
    } finally {
      release.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R5-01 automatic and manual launch callers share the claimed-only boundary and holder check');
}

async function r5PreflightRateLimitSettlementSurvivesLaterKeyCollision() {
  for (const mode of [
    'independent', 'collision', 'commit-retry',
    'post-commit-return', 'same-cycle-collision'
  ]) {
    const entered = gate();
    const resume = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r5-02-${mode}`,
      withThird: true,
      credential: true
    });
    setup.adapterCounter = counter;
    let runA;
    let runB;
    let runC;
    let bPromise = null;
    try {
      runC = await createR4ClaimedRun(
        setup, setup.taskByKey('C'), { suffix: `r5-02-${mode}-c` }
      );
      runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `r5-02-${mode}-b` }
      );
      runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `r5-02-${mode}-a` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      let paused = false;
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([
          runB.runId,
          ...(mode === 'same-cycle-collision' ? [runA.runId] : [])
        ]),
        onPreflight: async ({ runId }) => {
          calls.push(runId === runA.runId ? 'A' : runId === runB.runId ? 'B' : 'C');
          if (runId === runB.runId && !paused) {
            paused = true;
            entered.open();
            await resume.promise;
          }
        }
      });
      let responseLost = false;
      const launcherRepository = mode === 'post-commit-return'
        ? {
          ...setup.repository,
          deferRateLimitedRun(input, observation) {
            const receipt = setup.repository.deferRateLimitedRun(
              input, observation
            );
            if (!responseLost) {
              responseLost = true;
              throw new Error('post-commit response lost');
            }
            return receipt;
          }
        }
        : setup.repository;
      const launcher = createMissionRunLauncher({
        repository: launcherRepository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() {
            return 'fixture-only-secret';
          }
        }
      });
      const context = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const launch = (runId, key, expectedGeneration = 1) => launcher.launch(context, {
        runId,
        expectedGeneration,
        idempotencyKey: key
      });
      const bKey = `r5-02-${mode}-launch-b`;
      bPromise = launch(runB.runId, bKey);
      await withDeadline(entered.promise, `${mode} Adapter preflight pause`);
      const cKey = mode === 'independent'
        ? `r5-02-${mode}-release-c` : bKey;
      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const independentRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const released = independentRepository.releaseRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runC.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: cKey
        });
        assert.equal(released.status, 'queued');
        assert.equal(released.generation, 1);
      } finally {
        reopened.close();
      }
      const cReceipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: cKey
      });
      assert.equal(cReceipt.operation, 'release');

      if (mode === 'same-cycle-collision') {
        const exhausted = await launch(
          runA.runId, `r5-02-${mode}-launch-a`
        );
        assert.equal(exhausted.rateLimited, true);
        assert.deepEqual(calls, ['B', 'A']);
        assert.equal(
          readProviderRateLimitState(
            setup.database, setup.identity.provider
          ).status,
          'exhausted'
        );
      }

      if (mode === 'commit-retry') {
        setup.database.exec(`CREATE TABLE r5_02_commit_failure(
            bad_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER r5_02_commit_failure_trigger
          AFTER INSERT ON run_events
          WHEN NEW.type='scheduler.provider_rate_limit'
            AND json_extract(NEW.payload_json,'$.status')='exhausted'
          BEGIN
            INSERT INTO r5_02_commit_failure(bad_id)
            VALUES('missing-project');
          END;`);
      }
      resume.open();
      const outcome = await bPromise.then(
        value => ({ value }),
        error => ({ error })
      );

      let settledReceipt;
      if (['commit-retry', 'post-commit-return'].includes(mode)) {
        assert.equal(
          outcome.error?.code,
          'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
        );
        if (mode === 'commit-retry') {
          assert.match(
            outcome.error?.message ?? '', /FOREIGN KEY constraint failed/
          );
        } else {
          assert.match(
            outcome.error?.message ?? '', /post-commit response lost/
          );
        }
        assert.equal(
          typeof outcome.error?.retrySettlement,
          'function'
        );
        assert.equal(
          outcome.error?.details?.maximumAttempts,
          3
        );
        if (mode === 'commit-retry') {
          assert.equal(row(setup, `SELECT status FROM run_dispatches
            WHERE run_id=?`, runB.runId).status, 'claimed');
          assert.equal(readProviderRateLimitState(
            setup.database, setup.identity.provider
          ), null);
        } else {
          assert.equal(row(setup, `SELECT status FROM run_dispatches
            WHERE run_id=?`, runB.runId).status, 'queued');
          assert.equal(readProviderRateLimitState(
            setup.database, setup.identity.provider
          ).revision, 1);
        }
        assert.deepEqual(
          setup.repository.getExecutionCommandReceipt({
            projectId: setup.projectId,
            missionId: setup.missionId,
            actor: 'worker',
            idempotencyKey: cKey
          }),
          cReceipt
        );
        if (mode === 'commit-retry') {
          setup.database.exec(
            'DROP TRIGGER r5_02_commit_failure_trigger;'
          );
        }
        const callsBeforeSettlementRetry = calls.length;
        settledReceipt = await outcome.error.retrySettlement();
        assert.equal(
          settledReceipt.replayed,
          mode === 'post-commit-return'
        );
        assert.equal(settledReceipt.rateLimited, true);
        assert.equal(calls.length, callsBeforeSettlementRetry);
      } else {
        assert.equal(outcome.error, undefined);
        settledReceipt = outcome.value;
        assert.equal(settledReceipt.rateLimited, true);
        assert.equal(settledReceipt.queued, true);
      }

      const finalLimit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(finalLimit.status, 'exhausted');
      assert.equal(finalLimit.revision, 1);
      assert.equal(finalLimit.failureCount, 1);
      assert.equal(
        providerRateLimitSnapshot(setup).length, 1
      );
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'queued');
      assert.deepEqual(
        setup.repository.getExecutionCommandReceipt({
          projectId: setup.projectId,
          missionId: setup.missionId,
          actor: 'worker',
          idempotencyKey: cKey
        }),
        cReceipt
      );

      const beforeSettlementReplay = providerRateLimitSnapshot(setup);
      if (['commit-retry', 'post-commit-return'].includes(mode)) {
        const settlementReplay = await outcome.error.retrySettlement();
        assert.equal(settlementReplay.replayed, true);
        const cachedReplay = await outcome.error.retrySettlement();
        assert.equal(cachedReplay.replayed, true);
        assert.deepEqual(cachedReplay, settlementReplay);
      }
      assert.deepEqual(
        providerRateLimitSnapshot(setup), beforeSettlementReplay
      );
      assert.equal(counter.calls, 0);
      assert.equal(counter.observations.length, 0);

      if (mode === 'same-cycle-collision') {
        assert.deepEqual(calls, ['B', 'A']);
        assert.equal(
          row(setup, `SELECT status FROM run_dispatches
            WHERE run_id=?`, runA.runId).status,
          'queued'
        );
      } else {
        const blockedA = await launch(
          runA.runId, `r5-02-${mode}-launch-a`
        );
        assert.equal(blockedA.rateLimited, true);
        assert.deepEqual(calls, ['B']);
        assert.equal(
          row(setup, `SELECT status FROM run_dispatches
            WHERE run_id=?`, runA.runId).status,
          'queued'
        );
      }

      if (mode === 'independent') {
        const historical = await launch(runB.runId, bKey);
        assert.equal(historical.rateLimited, true);
        assert.equal(historical.replayed, true);
      } else {
        await assert.rejects(
          () => launch(runB.runId, bKey),
          { code: 'IDEMPOTENCY_KEY_CONFLICT' }
        );
      }

      if (mode !== 'same-cycle-collision') {
        setup.governance.resolveHumanDecision(setup.missionContext, {
          missionId: setup.missionId,
          decisionId: finalLimit.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: `r5-02-${mode}-approve`
        });
        const claimed = await claimR4QueuedRun(
          setup, runA, { actor: 'worker' }
        );
        assert.equal(claimed.generation, 2);
        const recovered = await launch(
          runA.runId, `r5-02-${mode}-recovered-a`, claimed.generation
        );
        assert.notEqual(recovered.dispatchStatus, 'uncertain');
        assert.equal(providerRecoveryView(setup).state.revision, 2);
        assert.equal(providerRecoveryView(setup).state.status, 'cleared');
        assert.equal(counter.calls, 1);
        assert.equal(counter.observations.length, 1);
      }
    } finally {
      resume.open();
      await bPromise?.catch(() => {});
      setup.database.exec(
        'DROP TRIGGER IF EXISTS r5_02_commit_failure_trigger;'
      );
      await setup.cleanup();
    }
  }
  console.log('ok: R5-02 started preflight rate limits settle idempotently without replacing later command receipts');
}

async function r5StartedPreflightLimitIsReconciledBeforeLaunchReplay() {
  for (const mode of ['same', 'different']) {
    const entered = gate();
    const resume = gate();
    const resolveEntered = gate();
    const resumeResolve = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r5-03-${mode}`,
      credential: true
    });
    setup.adapterCounter = counter;
    let runB;
    let loserPromise = null;
    let winnerPromise = null;
    try {
      runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `r5-03-${mode}-b` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const createLauncher = ({
        loser = false,
        holdResolve = false
      } = {}) => {
        let heldResolve = false;
        const adapter = createR4Adapter(setup, {
          counter,
          onPreflight: async () => {
            if (loser) {
              calls.push('loser');
              entered.open();
              await resume.promise;
              throw createRuntimeError(
                'RATE_LIMITED', 'R5-03 already-started Adapter preflight'
              );
            }
            calls.push('winner');
          }
        });
        return createMissionRunLauncher({
          repository: setup.repository,
          runtimeMatrix: setup.runtimeMatrix,
          adapters: [adapter],
          worktreeManager: manager,
          integrationManager: null,
          currentTime: () => setup.testClock.readIso(),
          rateLimitPolicy: {
            baseDelaySeconds: 1,
            maxDelaySeconds: 1,
            maxAttempts: 1
          },
          credentialStore: {
            async inspectBinding() {},
            async resolve() {
              if (holdResolve && !heldResolve) {
                heldResolve = true;
                resolveEntered.open();
                await resumeResolve.promise;
              }
              return 'fixture-only-secret';
            }
          }
        });
      };
      const context = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const loserKey = `r5-03-${mode}-loser`;
      loserPromise = createLauncher({ loser: true }).launch(context, {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: loserKey
      });
      await withDeadline(entered.promise, `${mode} loser Adapter entry`);
      const winnerKey = mode === 'same' ? loserKey : `${loserKey}-winner`;
      winnerPromise = createLauncher({ holdResolve: true }).launch(
        context,
        {
          runId: runB.runId,
          expectedGeneration: 1,
          idempotencyKey: winnerKey
        }
      );
      await withDeadline(
        resolveEntered.promise, `${mode} winner post-permit pause`
      );
      assert.deepEqual(calls, ['loser', 'winner']);
      resume.open();
      const loser = await withDeadline(
        loserPromise, `${mode} already-started preflight result`, 10000
      );
      if (mode === 'same') {
        assert.equal(
          loser.replayed, true, `same-key loser result ${JSON.stringify(loser)}`
        );
        assert.equal(loser.launchGranted, false);
      } else {
        assert.equal(loser.rateLimited, true);
        assert.equal(loser.queued, false);
        assert.equal(loser.dispatchStatus, 'starting');
      }
      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.status, 'exhausted');
      assert.equal(limit.revision, 1);
      assert.equal(limit.failureCount, 1);
      assert.equal(providerRateLimitSnapshot(setup).length, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 1);
      assert.equal(counter.calls, 0);
      assert.equal(counter.observations.length, 0);

      resumeResolve.open();
      const winner = await withDeadline(
        winnerPromise, `${mode} post-limit winner result`, 10000
      );
      assert.equal(winner.dispatchStatus, 'uncertain');
      assert.equal(counter.calls, 0);
      assert.equal(counter.observations.length, 0);
      assert.equal(providerRateLimitSnapshot(setup).length, 1);
      assert.deepEqual(calls, ['loser', 'winner']);
    } finally {
      resume.open();
      resumeResolve.open();
      await loserPromise?.catch(() => {});
      await winnerPromise?.catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R5-03 an already-started preflight reconciles its limit before a same-key launch replay is returned');
}

async function r6AdapterLimitSettlementIsIndependentOfWait() {
  for (const mode of ['stop', 'timeout', 'profile', 'generation']) {
    const entered = gate();
    const resume = gate();
    const returned = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r6-01-${mode}`,
      credential: true
    });
    setup.adapterCounter = counter;
    let supervisor = null;
    let scheduler = null;
    let job = null;
    let scan = null;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `${mode}-b` }
      );
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'),
        { suffix: `${mode}-a`, actor: 'other' }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      manager.recoverOnStartup = async () => ({
        recovered: [],
        startedProcesses: 0
      });
      let paused = false;
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId]),
        onPreflight: async ({ runId }) => {
          calls.push(runId === runB.runId ? 'B' : 'A');
          if (runId === runB.runId && !paused) {
            paused = true;
            entered.open();
            await resume.promise;
            returned.open();
          }
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        preflightTimeoutSeconds: mode === 'timeout' ? 1 : 60,
        credentialStore: {
          async inspectBinding() {},
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      const ids = {
        projectId: setup.projectId,
        missionId: setup.missionId
      };
      const launch = (run, actor, key) => launcher.launch(
        createTrustedMissionRunContext({
          ...ids,
          actor,
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: key,
          requestId: `r6-01-${mode}`
        }
      ).then(
        value => ({ value }),
        error => ({ error })
      );

      if (mode === 'stop') {
        ({ supervisor, scheduler } = createAutomation({
          ...setup,
          launcher,
          manager,
          integration: null
        }, { actor: 'worker' }));
        scan = supervisor.runOnce({ recover: false });
        await withDeadline(entered.promise, 'R6-01 Supervisor entry', 5000);
        supervisor.stop();
        await scan;
        await scheduler.waitForIdle();
        assert.deepEqual(scheduler.status().inFlight, []);
        assert.deepEqual(scheduler.status().ownedLeases, []);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'queued');
      } else {
        job = launch(runB, 'worker', `${mode}-B-limit`);
        await withDeadline(entered.promise, `R6-01 ${mode} entry`, 5000);
        if (mode === 'timeout') {
          setup.testClock.advance(1001);
          const outcome = await withDeadline(
            job, 'R6-01 timeout', 5000
          );
          assert.equal(outcome.error?.code, 'ADAPTER_PREFLIGHT_TIMEOUT');
        }
        if (mode === 'profile') {
          const profile = setup.repository.getAgentProfile(
            setup.projectId, setup.worker.id
          );
          setup.repository.updateAgentProfile(setup.projectId, profile.id, {
            expectedVersion: profile.version,
            permissionScope: basePermission({
              tools: ['read_file'],
              read: ['src/**'],
              write: []
            })
          });
        }
        if (mode === 'generation') {
          setup.repository.releaseRunLease({
            ...ids,
            runId: runB.runId,
            actor: 'worker',
            expectedGeneration: 1,
            idempotencyKey: 'r6-01-release-b'
          });
          const reclaimed = await claimR4QueuedRun(setup, runB);
          assert.equal(reclaimed.generation, 2);
        }
      }

      const waitingBefore = providerRateLimitWaitingState(setup.database, {
        ...ids,
        runId: runB.runId
      });
      const runBeforeSettlement = mode === 'generation'
        ? row(setup, `SELECT d.status,r.state,r.version,
            r.lease_generation FROM run_dispatches d
            JOIN agent_runs r ON r.id=d.run_id WHERE r.id=?`, runB.runId)
        : null;
      resume.open();
      await withDeadline(returned.promise, `R6-01 ${mode} return`, 5000);
      if (mode !== 'stop') {
        const outcome = await withDeadline(
          job, `R6-01 ${mode} settlement`, 5000
        );
        assert.equal(outcome.value?.rateLimited ?? false, mode !== 'timeout');
      }
      await waitForCondition(() => (
        readProviderRateLimitState(
          setup.database, setup.identity.provider
        )?.status === 'exhausted'
      ), `R6-01 ${mode} Provider exhaustion`, 5000);

      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.revision, 1);
      assert.equal(limit.failureCount, 1);
      assert.equal(providerRateLimitSnapshot(setup).length, 1);
      assert.deepEqual(
        providerRateLimitWaitingState(setup.database, {
          ...ids,
          runId: runB.runId
        }),
        waitingBefore
      );
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 0);
      assert.equal(counter.calls, 0);
      assert.deepEqual(calls, ['B']);
      if (mode === 'generation') {
        assert.deepEqual(
          row(setup, `SELECT d.status,r.state,r.version,
            r.lease_generation FROM run_dispatches d
            JOIN agent_runs r ON r.id=d.run_id WHERE r.id=?`, runB.runId),
          runBeforeSettlement
        );
      }

      const nextA = await launch(runA, 'other', `${mode}-A-after-B`);
      assert.equal(nextA.value?.rateLimited ?? true, true);
      assert.deepEqual(calls, ['B']);
      assert.equal(counter.calls, 0);
      assert.equal(providerRateLimitSnapshot(setup).length, 1);
    } finally {
      resume.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r6-01-cycle-microtask'
    });
    const resume = gate();
    const events = [];
    let pa = null;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'cycle-b' }
      );
      const seedInput = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: 'r6-01-cycle-seed',
        preflightStartedAt: setup.testClock.readIso(),
        preflightRateLimitCycleRevision: 0,
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 2,
        failureCode: 'RATE_LIMITED',
        failureSummary: 'microtask boundary fixture'
      };
      setup.repository.deferRateLimitedRun(
        seedInput, providerRateLimitObservationFor(setup, seedInput)
      );
      setup.testClock.advance(1000);
      const reclaimedB = await claimR4QueuedRun(setup, runB);
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'),
        { suffix: 'cycle-a', actor: 'other' }
      );
      const launchA = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runA.runId,
        actor: 'other',
        expectedGeneration: 1,
        idempotencyKey: 'r6-01-cycle-a-launch'
      };
      assert.equal(
        setup.repository.beginRunLaunch(launchA).launchGranted,
        true
      );
      setup.repository.consumeProviderRateLimitRecoveryForLaunch(launchA);
      const admissionA = setup.repository.admitRunExecution(launchA);
      let scheduled = false;
      const repository = {
        ...setup.repository,
        consumeProviderRateLimitRecoveryForLaunch(input, options) {
          const value = setup.repository
            .consumeProviderRateLimitRecoveryForLaunch(input, options);
          if (!scheduled && input.runId === runB.runId
              && options?.requireClaimed === true) {
            scheduled = true;
            Promise.resolve().then(() => {
              events.push('clear');
              setup.repository.confirmRunStarted({
                projectId: setup.projectId,
                missionId: setup.missionId,
                runId: runA.runId,
                actor: 'other',
                expectedGeneration: 1,
                idempotencyKey: 'r6-01-cycle-a-started',
                executorSessionId: 'r6-cycle-a-session'
              }, admissionA);
            });
          }
          return value;
        }
      };
      const counter = { calls: 0, observations: [] };
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId]),
        onPreflight: async ({ runId }) => {
          if (runId === runB.runId) {
            events.push('adapter');
            await resume.promise;
          }
        }
      });
      const launcher = createMissionRunLauncher({
        repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 2
        }
      });
      pa = launcher.launch(createTrustedMissionRunContext({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        role: 'worker',
        actions: ['launch']
      }), {
        runId: runB.runId,
        expectedGeneration: reclaimedB.generation,
        idempotencyKey: 'r6-01-cycle-b-launch',
        requestId: 'r6-01-cycle-b-request'
      }).then(
        value => ({ value }),
        error => ({ error })
      );
      await waitForCondition(
        () => events.includes('adapter') && events.includes('clear'),
        'R6-01 adapter entry before Provider clear',
        5000
      );
      assert.deepEqual(events, ['adapter', 'clear']);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).status, 'cleared');
      resume.open();
      const outcome = await withDeadline(
        pa, 'R6-01 cycle boundary result', 5000
      );
      assert.equal(outcome.value?.rateLimited, true);
      assert.equal(providerRateLimitSnapshot(setup).length, 2);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).status, 'cleared');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 0);
    } finally {
      resume.open();
      await pa?.catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R6-01 late Adapter limits settle independently of stop, timeout, profile and generation boundaries');
}

async function r6SuccessfulClearUsesExecutionAdmissionEvidence() {
  for (const mode of ['fresh', 'before', 'after', 'last']) {
    const pendingAck = gate();
    const allowAck = gate();
    const enteredC = gate();
    const allowC = gate();
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r6-02-${mode}`,
      credential: true,
      withThird: true
    });
    setup.adapterCounter = counter;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `${mode}-b` }
      );
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'),
        { suffix: `${mode}-a`, actor: 'other' }
      );
      const runC = await createR4ClaimedRun(
        setup, setup.taskByKey('C'), { suffix: `${mode}-c` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId, runC.runId]),
        onPreflight: async ({ runId }) => {
          const name = runId === runA.runId ? 'A'
            : runId === runB.runId ? 'B' : 'C';
          calls.push(name);
          if (name === 'C') {
            enteredC.open();
            await allowC.promise;
          }
        }
      });
      const execute = adapter.execute.bind(adapter);
      adapter.execute = context => execute({
        ...context,
        async onStarted(input) {
          if (context.runId === runA.runId) {
            pendingAck.open();
            await allowAck.promise;
          }
          return context.onStarted(input);
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 2
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      const ids = {
        projectId: setup.projectId,
        missionId: setup.missionId
      };
      const launch = (run, actor, key) => launcher.launch(
        createTrustedMissionRunContext({
          ...ids, actor, role: 'worker', actions: ['launch']
        }),
        {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: key
        }
      ).then(
        value => ({ value }),
        error => ({ error })
      );

      if (mode === 'fresh') {
        const limited = await launch(runB, 'worker', 'fresh-B-limit');
        assert.equal(limited.value?.rateLimited, true);
        setup.testClock.advance(1000);
        const startedA = launch(runA, 'other', 'fresh-A');
        await withDeadline(
          pendingAck.promise, 'R6-02 fresh A onStarted', 5000
        );
        allowAck.open();
        const completed = await startedA;
        assert.notEqual(completed.value?.dispatchStatus, 'uncertain');
        const cleared = readProviderRateLimitState(
          setup.database, setup.identity.provider
        );
        assert.equal(cleared.status, 'cleared');
        assert.equal(cleared.revision, 2);
        assert.equal(cleared.reason, 'provider_execution_confirmed');
        assert.deepEqual(calls, ['B', 'A']);
        assert.equal(counter.observations.length, 1);
        const reclaimed = await claimR4QueuedRun(setup, runB);
        assert.equal(reclaimed.generation, 2);
        assert.equal(providerRateLimitSnapshot(setup).length, 2);
      } else {
        const startedA = launch(runA, 'other', `${mode}-A-before-B`);
        await withDeadline(
          pendingAck.promise, `R6-02 ${mode} A onStarted`, 5000
        );
        const limitedB = await launch(
          runB, 'worker', `${mode}-B-limit`
        );
        assert.equal(limitedB.value?.rateLimited, true);
        if (mode === 'before') {
          allowAck.open();
          await startedA;
        }
        setup.testClock.advance(1000);
        const limitedC = launch(runC, 'worker', `${mode}-C-limit`);
        await withDeadline(
          enteredC.promise, `R6-02 ${mode} C preflight`, 5000
        );
        if (mode === 'after') allowAck.open();
        allowC.open();
        const cOutcome = await limitedC;
        assert.equal(cOutcome.value?.rateLimited, true);
        if (mode === 'last') allowAck.open();
        if (['before', 'last'].includes(mode)) await startedA;
        const exhausted = readProviderRateLimitState(
          setup.database, setup.identity.provider
        );
        assert.equal(exhausted.status, 'exhausted');
        assert.equal(exhausted.revision, 2);
        assert.equal(exhausted.failureCount, 2);
        const originalDecision = row(setup, `SELECT context_json
          FROM human_decisions WHERE id=?`, exhausted.decisionId);
        const originalContext = JSON.parse(originalDecision.context_json);
        const currentWait = providerRateLimitWaitingState(setup.database, {
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runC.runId
        });
        assert.equal(originalContext.waitingStateSequence, currentWait.sequence);
        assert.equal(originalContext.waitingStateEventId, currentWait.eventId);
        assert.equal(
          originalContext.waitingStateEventType, 'run.rate_limited'
        );
        assert.deepEqual(calls, ['A', 'B', 'C']);
        assert.equal(counter.observations.length, 1);
        await assert.rejects(
          () => claimR4QueuedRun(setup, runB),
          { code: 'RATE_LIMIT_EXHAUSTED' }
        );
      }
    } finally {
      allowAck.open();
      allowC.open();
      await setup.cleanup();
    }
  }

  const direct = createR4LightFixture({
    name: 'r6-02-direct-confirm',
    withThird: true,
    credential: true
  });
  let reopened = null;
  try {
    const runB = await createR4ClaimedRun(
      direct, direct.taskByKey('B'), { suffix: 'direct-b' }
    );
    const runC = await createR4ClaimedRun(
      direct, direct.taskByKey('C'), { suffix: 'direct-c' }
    );
    const runD = await createR4ClaimedRun(
      direct, direct.taskByKey('A'), { suffix: 'direct-d' }
    );
    const ids = {
      projectId: direct.projectId,
      missionId: direct.missionId
    };
    const deferInput = {
      ...ids,
      runId: runB.runId,
      actor: 'worker',
      expectedGeneration: 1,
      idempotencyKey: 'r6-02-direct-b-limit',
      preflightStartedAt: direct.testClock.readIso(),
      preflightRateLimitCycleRevision: 0,
      baseDelaySeconds: 1,
      maxDelaySeconds: 1,
      maxAttempts: 2,
      failureCode: 'RATE_LIMITED',
      failureSummary: 'direct execution-admission fixture'
    };
    const observationB = providerRateLimitObservationFor(
      direct, deferInput
    );
    const releasedD = direct.repository.releaseRunLease({
      ...ids,
      runId: runD.runId,
      actor: 'worker',
      expectedGeneration: 1,
      idempotencyKey: deferInput.idempotencyKey
    });
    const occupiedKeyReceipt = direct.repository.getExecutionCommandReceipt({
      ...ids,
      actor: 'worker',
      idempotencyKey: deferInput.idempotencyKey
    });
    assert.equal(occupiedKeyReceipt.operation, 'release');
    assert.equal(occupiedKeyReceipt.receipt.generation, releasedD.generation);
    const reclaimedD = await claimR4QueuedRun(direct, runD);
    assert.equal(reclaimedD.generation, 2);
    assert.throws(
      () => direct.repository.deferRateLimitedRun(deferInput, {}),
      { code: 'INVALID_DISPATCH' }
    );
    assert.throws(
      () => direct.repository.deferRateLimitedRun({
        ...deferInput,
        runId: runC.runId
      }, observationB),
      { code: 'PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH' }
    );
    assert.throws(
      () => direct.repository.deferRateLimitedRun({
        ...deferInput,
        idempotencyKey: 'r6-02-wrong-call'
      }, observationB),
      { code: 'PROVIDER_RATE_LIMIT_OBSERVATION_MISMATCH' }
    );
    assert.throws(
      () => direct.repository.deferRateLimitedRun({
        ...deferInput,
        failureCode: 'RUNTIME_CRASHED'
      }, observationB),
      { code: 'INVALID_DISPATCH' }
    );
    assert.equal(readProviderRateLimitState(
      direct.database, direct.identity.provider
    ), null);
    assert.equal(row(direct, `SELECT status FROM run_dispatches
      WHERE run_id=?`, runB.runId).status, 'claimed');
    const deferred = direct.repository.deferRateLimitedRun(
      deferInput, observationB
    );
    assert.equal(deferred.queued, true);
    assert.deepEqual(
      direct.repository.getExecutionCommandReceipt({
        ...ids,
        actor: 'worker',
        idempotencyKey: deferInput.idempotencyKey
      }),
      occupiedKeyReceipt
    );
    const repeatedDefer = direct.repository.deferRateLimitedRun(
      {
        ...deferInput,
        failureSummary:
          'same invocation retried with a different audit wording'
      },
      observationB
    );
    assert.equal(repeatedDefer.replayed, true);
    assert.equal(providerRateLimitSnapshot(direct).length, 1);
    direct.testClock.advance(1000);

    const launchInputC = {
      ...ids,
      runId: runC.runId,
      actor: 'worker',
      expectedGeneration: 1,
      idempotencyKey: 'r6-02-direct-c-launch'
    };
    const launchInputD = {
      ...ids,
      runId: runD.runId,
      actor: 'worker',
      expectedGeneration: reclaimedD.generation,
      idempotencyKey: 'r6-02-direct-d-launch'
    };
    assert.equal(
      direct.repository.beginRunLaunch(launchInputC).launchGranted,
      true
    );
    assert.equal(
      direct.repository.beginRunLaunch(launchInputD).launchGranted,
      true
    );
    direct.repository.consumeProviderRateLimitRecoveryForLaunch(
      launchInputC
    );
    const admissionC = direct.repository.admitRunExecution(launchInputC);
    const startedC = {
      ...ids,
      runId: runC.runId,
      actor: 'worker',
      expectedGeneration: 1,
      idempotencyKey: 'r6-02-direct-c-started',
      executorSessionId: 'r6-direct-session-c'
    };
    const startedD = {
      ...ids,
      runId: runD.runId,
      actor: 'worker',
      expectedGeneration: reclaimedD.generation,
      idempotencyKey: 'r6-02-direct-d-started',
      processId: 424242
    };

    assert.throws(
      () => direct.repository.confirmRunStarted({
        ...startedD,
        idempotencyKey: 'r6-02-direct-d-wrong-admission'
      }, admissionC),
      { code: 'RUN_EXECUTION_ADMISSION_INVALID' }
    );
    assert.equal(row(direct, `SELECT status FROM run_dispatches
      WHERE run_id=?`, runD.runId).status, 'starting');
    assert.equal(
      direct.repository.confirmRunStarted(startedD).status,
      'running'
    );
    for (const type of [
      'run.rate_limited', 'run.provider_rate_limit_observed'
    ]) {
      assert.throws(() => direct.repository.appendWorkerEvent({
        projectId: direct.projectId,
        missionId: direct.missionId,
        runId: runD.runId,
        actor: 'worker',
        expectedGeneration: reclaimedD.generation,
        event: {
          id: `r6-02-forged-${type}`,
          type,
          summary: 'forged provider event',
          payload: { generation: 1 }
        }
      }), { code: 'INVALID_EXECUTION_INPUT' });
    }
    assert.equal(readProviderRateLimitState(
      direct.database, direct.identity.provider
    ).status, 'cooldown');

    reopened = new DatabaseSync(direct.databaseFile);
    const reopenedRepository = createRepository({
      database: reopened,
      clock: direct.clock,
      runtimeMatrix: direct.runtimeMatrix
    });
    const settlementBeforeReopen = providerRateLimitSnapshot(direct);
    const reopenedSettlement = reopenedRepository.deferRateLimitedRun(
      deferInput, observationB
    );
    assert.equal(reopenedSettlement.replayed, true);
    assert.deepEqual(
      providerRateLimitSnapshot(direct), settlementBeforeReopen
    );
    assert.throws(
      () => direct.repository.confirmRunStarted(startedC, {}),
      { code: 'RUN_EXECUTION_ADMISSION_INVALID' }
    );
    assert.equal(
      row(direct, `SELECT status FROM run_dispatches WHERE run_id=?`,
        runC.runId).status,
      'starting'
    );

    const confirmed = reopenedRepository.confirmRunStarted(
      startedC, admissionC
    );
    assert.equal(confirmed.status, 'running');
    let state = readProviderRateLimitState(
      direct.database, direct.identity.provider
    );
    assert.equal(state.status, 'cleared');
    assert.equal(state.revision, 2);
    assert.equal(state.reason, 'provider_execution_confirmed');
    assert.equal(
      providerRateLimitSnapshot(direct).filter(item => (
        item.status === 'cleared'
      )).length,
      1
    );
    const repeated = direct.repository.confirmRunStarted(
      startedC, admissionC
    );
    assert.equal(repeated.replayed, true);
    const reopenedStarted = reopenedRepository.confirmRunStarted(startedC);
    assert.equal(reopenedStarted.replayed, true);
    state = readProviderRateLimitState(
      direct.database, direct.identity.provider
    );
    assert.equal(state.revision, 2);
    assert.equal(
      providerRateLimitSnapshot(direct).filter(item => (
        item.status === 'cleared'
      )).length,
      1
    );
  } finally {
    reopened?.close();
    await direct.cleanup();
  }
  console.log('ok: R6-02 successful clear requires execution-admission evidence and ignores late or replayed confirmation');
}

async function r6RateLimitRecoveryBindsEffectiveWaitingTransitions() {
  {
    const entered = gate();
    const resume = gate();
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: 'r6-03-no-waiter',
      credential: true
    });
    setup.adapterCounter = counter;
    let job = null;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'),
        { suffix: 'no-waiter-b', ttlSeconds: 1 }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId]),
        onPreflight: async () => {
          entered.open();
          await resume.promise;
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      const ids = {
        projectId: setup.projectId,
        missionId: setup.missionId
      };
      job = launcher.launch(createTrustedMissionRunContext({
        ...ids,
        actor: 'worker',
        role: 'worker',
        actions: ['launch']
      }), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r6-03-expired-b'
      }).then(value => ({ value }), error => ({ error }));
      await withDeadline(entered.promise, 'R6-03 expired B entry', 5000);
      setup.testClock.advance(1001);
      resume.open();
      const outcome = await withDeadline(job, 'R6-03 expired B', 5000);
      assert.equal(outcome.value?.rateLimited, true);
      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.status, 'exhausted');
      assert.equal(limit.decisionId, null);
      assert.equal(providerRecoveryView(setup).pendingIds.length, 0);

      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'no-waiter-a' }
      );
      const recovery = setup.governance.createHumanDecision(
        setup.missionContext, {
          missionId: setup.missionId,
          runId: runA.runId,
          type: 'clarification',
          title: 'Recover after expired observed limit',
          question: 'Authorize one bounded Provider cycle?',
          context: {
            kind: 'provider_rate_limit_reauthorization',
            provider: setup.identity.provider,
            rateLimitRevision: limit.revision
          },
          options: [
            { action: 'retry', label: 'Authorize cycle' },
            { action: 'abort', label: 'Keep blocked' }
          ],
          riskLevel: 'low',
          idempotencyKey: 'r6-03-new-waiter-recovery'
        }
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: recovery.id,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: 'r6-03-new-waiter-approve'
      });
      const claimed = await claimR4QueuedRun(setup, runA);
      assert.equal(claimed.generation, 1);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).revision, 2);
      assert.equal(providerRateLimitSnapshot(setup).length, 2);
    } finally {
      resume.open();
      await job?.catch(() => {});
      await setup.cleanup();
    }
  }

  for (const order of ['consume-first', 'recover-first']) {
    const enteredB = gate();
    const enteredC = gate();
    const resumeB = gate();
    const resumeC = gate();
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: `r6-03-${order}`,
      credential: true,
      withThird: true
    });
    setup.adapterCounter = counter;
    let jobB = null;
    let jobC = null;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'),
        { suffix: `${order}-b`, ttlSeconds: 1 }
      );
      const runC = await createR4ClaimedRun(
        setup, setup.taskByKey('C'), { suffix: `${order}-c` }
      );
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: `${order}-a` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId, runC.runId]),
        onPreflight: async ({ runId }) => {
          if (runId === runB.runId) {
            enteredB.open();
            await resumeB.promise;
          } else {
            enteredC.open();
            await resumeC.promise;
          }
        }
      });
      const launcher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      const ids = {
        projectId: setup.projectId,
        missionId: setup.missionId
      };
      const launch = (run, key) => launcher.launch(
        createTrustedMissionRunContext({
          ...ids,
          actor: 'worker',
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: key
        }
      ).then(
        value => ({ value }),
        error => ({ error })
      );
      jobB = launch(runB, `${order}-b-limit`);
      jobC = launch(runC, `${order}-c-old-cycle`);
      await withDeadline(enteredB.promise, `${order} B entry`, 5000);
      await withDeadline(enteredC.promise, `${order} C entry`, 5000);
      setup.testClock.advance(1001);
      resumeB.open();
      const bOutcome = await withDeadline(jobB, `${order} B result`, 5000);
      assert.equal(bOutcome.value?.rateLimited, true);
      const initial = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(initial.status, 'exhausted');
      assert.equal(initial.revision, 1);
      assert.equal(initial.decisionId, null);
      assert.equal(providerRecoveryView(setup).pendingIds.length, 0);

      const recovery = setup.governance.createHumanDecision(
        setup.missionContext, {
          missionId: setup.missionId,
          runId: runA.runId,
          type: 'clarification',
          title: 'Recover queued A after expired B observation',
          question: 'Authorize one bounded Provider cycle?',
          context: {
            kind: 'provider_rate_limit_reauthorization',
            provider: setup.identity.provider,
            rateLimitRevision: initial.revision
          },
          options: [
            { action: 'retry', label: 'Authorize cycle' },
            { action: 'abort', label: 'Keep blocked' }
          ],
          riskLevel: 'low',
          idempotencyKey: `${order}-recovery`
        }
      );
      setup.governance.resolveHumanDecision(setup.missionContext, {
        missionId: setup.missionId,
        decisionId: recovery.id,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: `${order}-approve`
      });

      let cOutcome = null;
      if (order === 'consume-first') {
        resumeC.open();
        cOutcome = await withDeadline(
          jobC, `${order} C result before consume`, 5000
        );
        assert.equal(cOutcome.value?.rateLimited, true);
        assert.equal(cOutcome.value?.dispatchStatus, 'queued');
        assert.equal(readProviderRateLimitState(
          setup.database, setup.identity.provider
        ).revision, 1);
        assert.equal(providerRateLimitSnapshot(setup).length, 1);
        const approvedBeforeConsume = providerRecoveryView(setup);
        assert.deepEqual(approvedBeforeConsume.effectiveIds, [recovery.id]);
        assert.equal(approvedBeforeConsume.conflict, null);
        const claimedA = await claimR4QueuedRun(setup, runA);
        assert.equal(claimedA.generation, 1);
        assert.equal(readProviderRateLimitState(
          setup.database, setup.identity.provider
        ).revision, 2);
        setup.repository.recoverDispatchesOnStartup();
        const claimedB = await claimR4QueuedRun(setup, runB);
        assert.equal(claimedB.generation, 2);
      } else {
        setup.repository.recoverDispatchesOnStartup();
        const claimedB = await claimR4QueuedRun(setup, runB);
        assert.equal(claimedB.generation, 2);
        assert.equal(readProviderRateLimitState(
          setup.database, setup.identity.provider
        ).revision, 2);
        const claimedA = await claimR4QueuedRun(setup, runA);
        assert.equal(claimedA.generation, 1);
      }
      const cleared = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      assert.equal(providerRateLimitSnapshot(setup).length, 2);
      assert.equal(providerRateLimitSnapshot(setup)
        .filter(item => item.status === 'cleared').length, 1);

      if (order === 'recover-first') {
        resumeC.open();
        cOutcome = await withDeadline(
          jobC, `${order} C result after clear`, 5000
        );
      }
      assert.equal(cOutcome.value?.rateLimited, true);
      assert.equal(cOutcome.value?.dispatchStatus, 'queued');
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).revision, 2);
      assert.equal(providerRateLimitSnapshot(setup).length, 2);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runC.runId).status, 'queued');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
        runB.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, runC.runId).n, 1);
    } finally {
      resumeB.open();
      resumeC.open();
      await jobB?.catch(() => {});
      await jobC?.catch(() => {});
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r6-03-profile-stale-decision',
      credential: true
    });
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'profile-stale-b' }
      );
      const deferInput = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: 'r6-03-profile-stale-b-limit',
        preflightStartedAt: setup.testClock.readIso(),
        preflightRateLimitCycleRevision: 0,
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 1,
        failureCode: 'RATE_LIMITED',
        failureSummary: 'profile change invalidates old decision'
      };
      setup.repository.deferRateLimitedRun(
        deferInput, providerRateLimitObservationFor(setup, deferInput)
      );
      const provider = setup.identity.provider;
      const initial = providerRecoveryView(setup);
      assert.equal(initial.state.status, 'exhausted');
      assert.equal(initial.pendingIds.length, 1);
      const staleDecisionId = initial.pendingIds[0];

      const profile = setup.repository.getAgentProfile(
        setup.projectId, setup.worker.id
      );
      const updated = setup.repository.updateAgentProfile(
        setup.projectId, profile.id, {
          expectedVersion: profile.version,
          permissionScope: basePermission({
            tools: [
              'read_file', 'write_file', 'run_tests', 'create_artifact'
            ],
            read: ['src/**'],
            write: ['src/**', 'tests/**']
          })
        }
      );
      assert.equal(updated.version, profile.version + 1);
      assert.deepEqual(providerRecoveryView(setup).pendingIds, []);
      assert.equal(setup.repository.listMissionProviderRateLimits({
        projectId: setup.projectId,
        missionId: setup.missionId
      }).find(item => item.provider === provider).canRequestRecovery, false);
      assert.throws(() => setup.governance.resolveHumanDecision(
        setup.missionContext, {
          missionId: setup.missionId,
          decisionId: staleDecisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: 'r6-03-profile-stale-approve'
        }
      ), { code: 'RATE_LIMIT_DECISION_STALE' });

      const other = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r6_profile_stale_current',
        prefix: 'R6PSC'
      });
      assert.equal(setup.repository.listMissionProviderRateLimits({
        projectId: other.projectId,
        missionId: other.missionId
      }).find(item => item.provider === provider).canRequestRecovery, true);
      const recovery = other.governance.createHumanDecision(
        other.missionContext, {
          missionId: other.missionId,
          runId: other.runId,
          type: 'clarification',
          title: 'Recover current-profile Run',
          question: 'Authorize one bounded Provider cycle?',
          context: {
            kind: 'provider_rate_limit_reauthorization',
            provider,
            rateLimitRevision: initial.state.revision
          },
          options: [
            { action: 'retry', label: 'Authorize cycle' },
            { action: 'abort', label: 'Keep blocked' }
          ],
          riskLevel: 'low',
          idempotencyKey: 'r6-03-profile-fresh-recovery'
        }
      );
      assert.deepEqual(providerRecoveryView(setup).pendingIds, [recovery.id]);
      other.governance.resolveHumanDecision(other.missionContext, {
        missionId: other.missionId,
        decisionId: recovery.id,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: 'r6-03-profile-fresh-approve'
      });
      const claimed = await other.lifecycle.claimExecutionRun(
        other.workerContext, {
          missionId: other.missionId,
          runId: other.runId,
          ttlSeconds: 30,
          idempotencyKey: 'r6-03-profile-fresh-claim'
        }
      );
      assert.equal(claimed.generation, 1);
      const cleared = readProviderRateLimitState(
        setup.database, provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'queued');
      assert.equal(row(setup, `SELECT status FROM human_decisions
        WHERE id=?`, staleDecisionId).status, 'pending');
    } finally {
      await setup.cleanup();
    }
  }

  {
    const counter = { calls: 0, observations: [] };
    const setup = createR4LightFixture({
      name: 'r6-03-final-fence-approval'
    });
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'final-fence-b' }
      );
      const runC = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'final-fence-c' }
      );
      const cDeferInput = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runC.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: 'r6-03-final-fence-c-limit',
        preflightStartedAt: setup.testClock.readIso(),
        preflightRateLimitCycleRevision: 0,
        baseDelaySeconds: 1,
        maxDelaySeconds: 1,
        maxAttempts: 1,
        failureCode: 'RATE_LIMITED',
        failureSummary: 'approval appears after final consume'
      };
      const cObservation = providerRateLimitObservationFor(
        setup, cDeferInput
      );
      let injected = false;
      const repository = {
        ...setup.repository,
        consumeProviderRateLimitRecoveryForLaunch(input, options) {
          const value = setup.repository
            .consumeProviderRateLimitRecoveryForLaunch(input, options);
          if (!injected && input.runId === runB.runId
              && options?.requireClaimed !== true) {
            injected = true;
            const deferred = setup.repository.deferRateLimitedRun(
              cDeferInput, cObservation
            );
            assert.equal(deferred.queued, true);
            setup.governance.resolveHumanDecision(
              setup.missionContext, {
                missionId: setup.missionId,
                decisionId: deferred.decisionId,
                outcome: 'approved',
                resolution: { action: 'retry' },
                idempotencyKey: 'r6-03-final-fence-approve'
              }
            );
          }
          return value;
        }
      };
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      const adapter = createR4Adapter(setup, { counter });
      const launcher = createMissionRunLauncher({
        repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 1
        }
      });
      const outcome = await launcher.launch(
        createTrustedMissionRunContext({
          projectId: setup.projectId,
          missionId: setup.missionId,
          actor: 'worker',
          role: 'worker',
          actions: ['launch']
        }),
        {
          runId: runB.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r6-03-final-fence-b-launch',
          requestId: 'r6-03-final-fence-request'
        }
      );
      assert.equal(injected, true);
      assert.notEqual(
        outcome.dispatchStatus, 'uncertain', JSON.stringify(outcome)
      );
      assert.equal(counter.observations.length, 1);
      assert.equal(providerRateLimitSnapshot(setup).length, 2);
      const cleared = providerRateLimitSnapshot(setup).at(-1);
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runC.runId).status, 'queued');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runC.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R6-03 real recovery decisions bind effective waiting transitions across restoration and consumption order');
}

async function r6SupervisorRetriesObservedSettlementWithoutAdapterReplay() {
  for (const mode of ['recoverable', 'persistent', 'post-commit']) {
    const calls = [];
    const counter = { calls: 0, observations: [] };
    let settlementAttempts = 0;
    const setup = createR4LightFixture({
      name: `r6-auto-settlement-${mode}`,
      credential: true,
      workstreamKeys: ['B']
    });
    setup.adapterCounter = counter;
    let supervisor = null;
    let scheduler = null;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'),
        { suffix: `${mode}-auto-settlement-b` }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      manager.recoverOnStartup = async () => ({
        recovered: [],
        startedProcesses: 0
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId]),
        onPreflight: ({ runId }) => {
          calls.push(runId === runB.runId ? 'B' : 'A');
        }
      });
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          settlementAttempts += 1;
          if (mode === 'persistent'
              || (mode === 'recoverable' && settlementAttempts <= 2)) {
            throw new Error('transient settlement commit failure');
          }
          const receipt = setup.repository.deferRateLimitedRun(
            input, observation
          );
          if (mode === 'post-commit' && settlementAttempts === 1) {
            throw new Error('post-commit response lost');
          }
          return receipt;
        }
      };
      const launcher = createMissionRunLauncher({
        repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 2
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      ({ supervisor, scheduler } = createAutomation({
        ...setup,
        launcher,
        manager,
        integration: null
      }, { actor: 'worker' }));
      const cycle = await supervisor.runOnce({ recover: false });
      await scheduler.waitForIdle();
      await new Promise(resolve => setImmediate(resolve));

      assert.deepEqual(calls, ['B']);
      assert.equal(
        settlementAttempts,
        mode === 'post-commit' ? 2 : 3
      );
      assert.equal(counter.calls, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 0);
      if (mode !== 'persistent') {
        assert.equal(scheduler.status().failedLaunches, 0);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'queued');
        const limit = readProviderRateLimitState(
          setup.database, setup.identity.provider
        );
        assert.equal(limit.status, 'cooldown');
        assert.equal(limit.revision, 1);
        assert.equal(limit.failureCount, 1);
        assert.equal(cycle.scan.rateLimited.length, 1);
        assert.equal(
          cycle.scan.rateLimited[0].retryAt, limit.blockedUntil
        );
        assert.equal(cycle.scan.rateLimited[0].decisionId, null);
      } else {
        assert.equal(scheduler.status().failedLaunches, 1);
        assert.equal(cycle.scan.errors.length, 1);
        assert.equal(
          cycle.scan.errors[0].error.code,
          'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
        );
        assert.equal(cycle.scan.errors[0].error.details.attempts, 3);
        assert.equal(cycle.scan.errors[0].error.details.exhausted, true);
        assert.equal(row(setup, `SELECT status FROM run_dispatches
          WHERE run_id=?`, runB.runId).status, 'claimed');
        assert.equal(readProviderRateLimitState(
          setup.database, setup.identity.provider
        ), null);
      }
    } finally {
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }

  {
    const calls = [];
    const counter = { calls: 0, observations: [] };
    const entered = gate();
    const resume = gate();
    let settlementAttempts = 0;
    const setup = createR4LightFixture({
      name: 'r6-auto-settlement-detached',
      credential: true,
      workstreamKeys: ['B']
    });
    setup.adapterCounter = counter;
    let supervisor = null;
    let scheduler = null;
    try {
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'detached-b' }
      );
      const manager = createR4Manager(setup, {
        pauseAt: 'never',
        runB,
        hold: async () => {}
      });
      manager.recoverOnStartup = async () => ({
        recovered: [],
        startedProcesses: 0
      });
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId]),
        onPreflight: async ({ runId }) => {
          calls.push(runId === runB.runId ? 'B' : 'A');
          entered.open();
          await resume.promise;
        }
      });
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          settlementAttempts += 1;
          if (settlementAttempts === 1) {
            throw new Error('detached transient settlement failure');
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = createMissionRunLauncher({
        repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        worktreeManager: manager,
        integrationManager: null,
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1,
          maxDelaySeconds: 1,
          maxAttempts: 2
        },
        credentialStore: {
          async inspectBinding() {},
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      ({ supervisor, scheduler } = createAutomation({
        ...setup,
        launcher,
        manager,
        integration: null
      }, { actor: 'worker' }));
      const scan = await supervisor.runOnce({ recover: false });
      await withDeadline(entered.promise, 'R6 detached adapter entry', 5000);
      supervisor.stop();
      await scheduler.waitForIdle();
      assert.deepEqual(scheduler.status().inFlight, []);
      assert.deepEqual(scheduler.status().ownedLeases, []);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'queued');
      resume.open();
      await waitForCondition(() => settlementAttempts === 2
        && readProviderRateLimitState(
          setup.database, setup.identity.provider
        )?.status === 'cooldown', 'R6 detached settlement retry', 5000);
      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.revision, 1);
      assert.equal(limit.failureCount, 1);
      assert.deepEqual(calls, ['B']);
      assert.equal(counter.calls, 0);
      assert.equal(scheduler.status().failedLaunches, 0);
      assert.equal(scan.scan.errors.length, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 0);
    } finally {
      resume.open();
      supervisor?.stop();
      if (scheduler) await scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }
  console.log('ok: R6 automatic scheduling retries an observed settlement up to its bound and fails explicitly when persistent');
}

function r7WorkerContext(setup, actions = ['claim-run', 'launch', 'status']) {
  return createTrustedMissionRunContext({
    actor: 'worker',
    projectId: setup.projectId,
    missionId: setup.missionId,
    role: 'worker',
    actions
  });
}

function r7Launcher(setup, {
  repository = setup.repository,
  adapters = [],
  credentialStore = null,
  integrationManager = null,
  rateLimitPolicy = {
    baseDelaySeconds: 1,
    maxDelaySeconds: 1,
    maxAttempts: 1
  },
  currentTime = () => setup.testClock.readIso()
} = {}) {
  return createMissionRunLauncher({
    repository,
    runtimeMatrix: setup.runtimeMatrix,
    adapters,
    credentialStore,
    integrationManager,
    currentTime,
    rateLimitPolicy
  });
}

function r7LightWorktreeManager(setup) {
  return {
    getManagedByRun() { return null; },
    async assertMissionRepositoryAuthorized() { return true; },
    assertMissionRepositoryAuthorizationSync() {},
    async prepareRunWorkspace(input) {
      const directory = path.join(setup.root, 'r7-managed', input.runId);
      mkdirSync(directory, { recursive: true });
      const branch = `r7/${input.runId}`;
      const bound = setup.repository.bindRunWorkspaceCommand({
        projectId: input.projectId,
        missionId: input.missionId,
        actor: input.actor,
        runId: input.runId,
        expectedVersion: input.expectedVersion,
        worktreePath: directory,
        branch,
        baseCommit: setup.mission.baseCommit,
        idempotencyKey: input.idempotencyKey
      });
      return {
        runId: input.runId,
        workspaceId: `r7-workspace-${input.runId}`,
        operationId: `r7-operation-${input.runId}`,
        worktreePath: directory,
        branch,
        baseCommit: setup.mission.baseCommit,
        version: bound.version,
        directoryIdentity: {
          dev: 'r7-fixture', ino: 1, mode: '16822', birthtimeNs: '1'
        },
        gitAdminIdentity: {
          dev: 'r7-fixture', ino: 2, mode: '16822', birthtimeNs: '1'
        },
        evidenceDigest: '0'.repeat(64)
      };
    },
    async verifyRunWorkspace(input) {
      const run = setup.repository.getAgentRun({
        projectId: input.projectId,
        missionId: input.missionId,
        id: input.runId
      });
      if (!run?.worktreePath) {
        throw createRuntimeError(
          'WORKTREE_BINDING_MISSING', 'R7 lightweight workspace is not bound'
        );
      }
      return {
        valid: true,
        managed: true,
        path: run.worktreePath,
        identity: {
          dev: 'r7-fixture', ino: 1, mode: '16822', birthtimeNs: '1'
        }
      };
    },
    async recordRunSnapshot() { return null; }
  };
}

async function r7BudgetPrecedesSlotsAndProvider() {
  const configurations = [
    {
      label: 'mission-slot',
      concurrencyLimit: 1,
      maxParallel: 1,
      parallelizable: true
    },
    {
      label: 'plan-slot',
      concurrencyLimit: 2,
      maxParallel: 1,
      parallelizable: true
    },
    {
      label: 'serial-slot',
      concurrencyLimit: 2,
      maxParallel: 2,
      parallelizable: false
    }
  ];
  for (const configuration of configurations) {
    const setup = createR4LightFixture({
      name: `r7-01-${configuration.label}`,
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: configuration.concurrencyLimit,
      maxParallel: configuration.maxParallel,
      workstreamOverrides: {
        A: {
          parallelizable: configuration.parallelizable,
          budget: {
            tokens: 300,
            cost_micros: 0,
            wall_time_seconds: 30,
            turns: 6
          }
        }
      }
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: `${configuration.label}-a` }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: `${configuration.label}-b` }
      );
      const rejected = await capturedRejection(() => claimR4QueuedRun(
        setup, runA, {
          actor: 'worker',
          idempotencyKey: `r7-01-${configuration.label}-claim-a`
        }
      ));
      assert.equal(rejected?.code, 'BUDGET_EXHAUSTED');
      assert.equal(rejected.details?.scope, 'workstream');
      assert.equal(rejected.details?.budget, 'cost_micros');
      assert.equal(rejected.details?.limit, 0);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'queued');
      assert.equal(row(setup, `SELECT lease_generation FROM agent_runs
        WHERE id=?`, runA.runId).lease_generation, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE run_id=? AND operation='claim'`, runA.runId).n, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.lease_claimed'`, runA.runId).n, 0);
      const claimedB = await claimR4QueuedRun(setup, runB, {
        actor: 'worker',
        idempotencyKey: `r7-01-${configuration.label}-claim-b`
      });
      assert.equal(claimedB.generation, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runB.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-01-managed-zero-budget',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 1,
      maxParallel: 1,
      workstreamOverrides: {
        A: {
          budget: {
            tokens: 300,
            cost_micros: 0,
            wall_time_seconds: 30,
            turns: 6
          }
        }
      }
    });
    try {
      const counter = { calls: 0, observations: [] };
      const preflights = [];
      const adapter = createR4Adapter(setup, {
        counter,
        onPreflight: ({ runId }) => preflights.push(runId)
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const lightweightManager = r7LightWorktreeManager(setup);
      const lifecycle = createMissionRunLifecycleService({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        launcher,
        verifier: setup.verifier,
        clock: setup.clock,
        worktreeManager: lightweightManager,
        integrationManager: null
      });
      const scheduler = createMissionScheduler({
        repository: setup.repository,
        lifecycle,
        launcher,
        clock: setup.clock,
        actor: 'r7-01-managed-zero-budget'
      });
      const scan = await scheduler.scanOnce();
      await scheduler.waitForIdle();
      const runs = rows(setup, `SELECT r.id AS runId,r.lease_generation AS generation,
          d.status AS status,t.workstream_key AS workstream
        FROM agent_runs r
        LEFT JOIN run_dispatches d ON d.run_id=r.id
        JOIN tasks t ON t.id=r.task_id
        WHERE r.project_id=? AND r.mission_id=?
        ORDER BY t.workstream_key`, setup.projectId, setup.missionId);
      const runA = runs.find(item => item.workstream === 'A');
      const runB = runs.find(item => item.workstream === 'B');
      assert.ok(runA && runB, JSON.stringify({ runs, scan }));
      assert.equal(runA.status, 'queued', JSON.stringify({ runs, scan }));
      assert.equal(runA.generation, 0);
      assert.equal(runB.status, 'exited');
      assert.equal(counter.calls, 1);
      assert.deepEqual(preflights, [runB.runId]);
      assert.equal(scan.errors.length, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.lease_claimed'`, runA.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-01-combined-guards',
      workstreamKeys: ['A', 'B', 'C'],
      concurrencyLimit: 3,
      maxParallel: 3
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'combined-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'combined-b' }
      );
      const runC = await createR4ClaimedRun(
        setup, setup.taskByKey('C'), { suffix: 'combined-c' }
      );
      const worker = {
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1
      };
      setup.repository.beginRunLaunch({
        ...worker, idempotencyKey: 'r7-01-combined-begin-b'
      });
      setup.repository.confirmRunStarted({
        ...worker,
        executorSessionId: 'r7-01-combined-session-b',
        processId: null,
        idempotencyKey: 'r7-01-combined-start-b'
      });
      const counter = { calls: 0, observations: [] };
      const preflights = [];
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runC.runId]),
        onPreflight: ({ runId }) => preflights.push(runId)
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const limited = await launcher.launch(r7WorkerContext(setup), {
        runId: runC.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-01-combined-limit-c'
      });
      assert.equal(limited.rateLimited, true);
      assert.equal(limited.dispatchStatus, 'queued');
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(exhausted.status, 'exhausted');
      assert.equal(exhausted.revision, 1);
      setup.repository.appendWorkerEvent({
        ...worker,
        event: {
          id: 'r7-01-combined-mission-meter',
          type: 'run.usage',
          summary: 'R7 combined mission budget meter',
          payload: {
            usage: {
              tokens: 5000,
              cost_micros: 0,
              wall_time_seconds: 1,
              turns: 1
            }
          }
        }
      });
      const beforeA = row(setup, `SELECT version FROM agent_runs WHERE id=?`,
        runA.runId).version;
      const noApproval = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-01-combined-a-no-approval'
        }
      ));
      assert.equal(noApproval?.code, 'BUDGET_EXHAUSTED');
      assert.equal(noApproval.details?.scope, 'mission');
      assert.equal(noApproval.details?.budget, 'tokens');
      assert.equal(noApproval.details?.used, 5000);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');
      assert.equal(row(setup, `SELECT version FROM agent_runs WHERE id=?`,
        runA.runId).version, beforeA);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, runA.runId).n, 0);
      const requeueNoApproval = capturedError(() =>
        setup.repository.requeueProviderBlockedClaim({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runA.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: 'r7-01-requeue-no-approval'
        })
      );
      assert.equal(requeueNoApproval?.code, 'BUDGET_EXHAUSTED');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');

      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: exhausted.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r7-01-reject-initial'
      });
      const fresh = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runA.runId,
        key: 'r7-01-fresh-a'
      });
      approveProviderRecovery(setup, fresh.id, 'r7-01-approve-a');
      assert.deepEqual(
        providerRateLimitDecisions(
          setup.database, exhausted, setup.testClock.readIso()
        ).effective.map(item => item.id),
        [fresh.id]
      );

      const approvedRejected = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-01-combined-a-approved'
        }
      ));
      assert.equal(approvedRejected?.code, 'BUDGET_EXHAUSTED');
      const requeueApproved = capturedError(() =>
        setup.repository.requeueProviderBlockedClaim({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: runA.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: 'r7-01-requeue-approved'
        })
      );
      assert.equal(requeueApproved?.code, 'BUDGET_EXHAUSTED');
      const current = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(current.status, 'exhausted');
      assert.equal(current.revision, 1);
      assert.deepEqual(
        providerRateLimitDecisions(
          setup.database, current, setup.testClock.readIso()
        ).effective.map(item => item.id),
        [fresh.id]
      );
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
      assert.equal(counter.calls, 0);
      assert.deepEqual(preflights, [runC.runId]);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R7-01 hard budgets reject before taking slots, preserve legal peers, and outrank Provider-only requeues');
}

async function r7ProviderDispositionChainAndRecovery() {
  {
    const setup = createR4LightFixture({
      name: 'r7-02-chain',
      memory: false,
      workstreamKeys: ['A', 'B', 'C'],
      concurrencyLimit: 3,
      maxParallel: 3
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'chain-a' }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'chain-b' }
      );
      const runC = await createR4QueuedRun(
        setup, setup.taskByKey('C'), { suffix: 'chain-c' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([runA.runId])
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const limited = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-02-chain-limit-a'
      });
      assert.equal(limited.rateLimited, true);
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(exhausted.status, 'exhausted');
      assert.equal(exhausted.revision, 1);
      const initialId = exhausted.decisionId;
      const initialDecision = setup.repository.getHumanDecision({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: initialId
      });
      assert.equal(initialDecision.context.predecessorDecisionId, null);

      const duplicate = capturedError(() => createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runB.runId,
        key: 'r7-02-chain-duplicate'
      }));
      assert.equal(duplicate?.code, 'PROVIDER_RATE_LIMIT_DECISION_ACTIVE');
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: initialId,
        outcome: 'cancelled',
        idempotencyKey: 'r7-02-cancel-initial'
      });
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).status, 'exhausted');
      assert.deepEqual(providerRecoveryView(setup).pendingIds, []);
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);

      const fresh1 = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runB.runId,
        key: 'r7-02-chain-fresh-1'
      });
      assert.equal(fresh1.context.predecessorDecisionId, initialId);
      approveProviderRecovery(setup, fresh1.id, 'r7-02-chain-approve-1');
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, [fresh1.id]);
      const already = capturedError(() => createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runC.runId,
        key: 'r7-02-chain-already'
      }));
      assert.equal(
        already?.code, 'PROVIDER_RATE_LIMIT_RECOVERY_ALREADY_AUTHORIZED'
      );

      await cancelProviderQueuedRun(
        setup, setup, runB.runId, 'r7-02-chain-lost-b'
      );
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      const fresh2 = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runC.runId,
        key: 'r7-02-chain-fresh-2'
      });
      assert.equal(fresh2.context.predecessorDecisionId, fresh1.id);
      assert.deepEqual(providerRecoveryView(setup).pendingIds, [fresh2.id]);
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      approveProviderRecovery(setup, fresh2.id, 'r7-02-chain-approve-2');

      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const view = reopenedRepository.listMissionProviderRateLimits({
          projectId: setup.projectId,
          missionId: setup.missionId
        })[0];
        assert.equal(view.decisionId, fresh2.id);
        assert.equal(view.currentDispositionDecisionId, fresh2.id);
        assert.equal(view.temporarilyBlockedDecisionId, null);
        assert.deepEqual(view.pendingDecisionIds, []);
        assert.deepEqual(view.effectiveDecisionIds, [fresh2.id]);
      } finally {
        reopened.close();
      }

      const consumer = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r7_02_consumer',
        prefix: 'R7CON'
      });
      const consumed = await claimProviderQueuedRun(
        consumer, consumer.runId, 'r7-02-cross-project'
      );
      assert.equal(consumed.generation, 1);
      const cleared = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      const replay = await claimProviderQueuedRun(
        consumer, consumer.runId, 'r7-02-cross-project'
      );
      assert.equal(replay.replayed, true);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).revision, 2);
      const local = setup.repository.listMissionProviderRateLimits({
        projectId: setup.projectId,
        missionId: setup.missionId
      })[0];
      assert.equal(local.decisionId, null);
      assert.equal(local.currentDispositionDecisionId, null);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-02-rollback', workstreamKeys: ['A']
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'rollback-a' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([runA.runId])
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-02-rollback-limit'
      });
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: exhausted.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r7-02-rollback-reject-initial'
      });
      const peer = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r7_02_rollback_peer',
        prefix: 'R7ROL'
      });
      const second = createProviderRecoveryRequest(peer, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: peer.runId,
        key: 'r7-02-rollback-second'
      });
      assert.equal(
        second.context.predecessorDecisionId, exhausted.decisionId
      );
      approveProviderRecovery(peer, second.id, 'r7-02-rollback-approve-second');
      await cancelProviderQueuedRun(
        setup, peer, peer.runId, 'r7-02-rollback-lost-second'
      );
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);

      setup.database.exec(`
        CREATE TABLE r7_02_fail(id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER r7_02_fail_decision AFTER INSERT ON human_decisions
        WHEN NEW.type='clarification'
        BEGIN INSERT INTO r7_02_fail VALUES ('missing'); END;
      `);
      assert.throws(() => createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runA.runId,
        key: 'r7-02-rollback-third'
      }), /FOREIGN KEY|constraint/);
      const afterFailure = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(afterFailure.status, 'exhausted');
      assert.equal(afterFailure.revision, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE type='clarification' AND project_id IN (?,?)
          AND json_extract(context_json,'$.kind') IN
            ('provider_rate_limit_exhausted','provider_rate_limit_reauthorization')`,
      setup.projectId, peer.projectId).n, 2);
      const afterFailureView = setup.repository.listMissionProviderRateLimits({
        projectId: setup.projectId, missionId: setup.missionId
      })[0];
      assert.equal(afterFailureView.currentDispositionDecisionId, second.id);
      assert.equal(afterFailureView.decisionId, null);
      assert.equal(afterFailureView.canRequestRecovery, true);

      setup.database.exec(`
        DROP TRIGGER r7_02_fail_decision;
        DROP TABLE r7_02_fail;
      `);
      const third = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runA.runId,
        key: 'r7-02-rollback-third'
      });
      assert.equal(third.context.predecessorDecisionId, second.id);
      const replay = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: runA.runId,
        key: 'r7-02-rollback-third'
      });
      assert.equal(replay.id, third.id);
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: third.id,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r7-02-rollback-reject-third'
      });
      assert.deepEqual(providerRecoveryView(setup).pendingIds, []);
      assert.deepEqual(providerRecoveryView(setup).effectiveIds, []);
      assert.equal(setup.repository.listMissionProviderRateLimits({
        projectId: setup.projectId, missionId: setup.missionId
      })[0].currentDispositionDecisionId, third.id);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-02-resume', workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2, maxParallel: 2
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'resume-a' }
      );
      await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'resume-b' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([runA.runId])
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-02-resume-limit'
      });
      const initialId = readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).decisionId;
      setup.governance.blockMission(setup.context, {
        missionId: setup.missionId,
        reason: 'linked provider decision',
        blockerType: 'human_decision',
        decisionId: initialId,
        idempotencyKey: 'r7-02-resume-block-linked'
      });
      const blocked = capturedError(() => setup.governance.resumeMission(
        setup.context, {
          missionId: setup.missionId,
          reason: 'try resume',
          idempotencyKey: 'r7-02-resume-blocked'
        }
      ));
      assert.equal(blocked?.code, 'MISSION_BLOCKER_PENDING');
      for (const outcome of ['approved', 'rejected']) {
        const stale = capturedError(() => setup.governance.resolveHumanDecision(
          setup.context, {
            missionId: setup.missionId,
            decisionId: initialId,
            outcome,
            resolution: { action: outcome === 'approved' ? 'retry' : 'abort' },
            idempotencyKey: `r7-02-stale-${outcome}`
          }
        ));
        assert.equal(stale?.code, 'RATE_LIMIT_DECISION_STALE');
      }
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: initialId,
        outcome: 'cancelled',
        idempotencyKey: 'r7-02-resume-cancel-linked'
      });
      const resumed = setup.governance.resumeMission(setup.context, {
        missionId: setup.missionId,
        reason: 'linked decision closed',
        idempotencyKey: 'r7-02-resume-after-cancel'
      });
      assert.equal(resumed.mission.state, 'running');

      const expiring = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: 1,
        runId: runA.runId,
        key: 'r7-02-expiring',
        expiresAt: new Date(
          Date.parse(setup.testClock.readIso()) + 1000
        ).toISOString()
      });
      setup.testClock.advance(1000);
      const current = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: 1,
        runId: runA.runId,
        key: 'r7-02-after-expiry'
      });
      assert.equal(current.context.predecessorDecisionId, expiring.id);
      approveProviderRecovery(setup, current.id, 'r7-02-approve-after-expiry');
      const reclaimed = await claimR4QueuedRun(setup, runA, {
        actor: 'worker', idempotencyKey: 'r7-02-claim-after-expiry'
      });
      assert.equal(reclaimed.generation, 2);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).status, 'cleared');

      setup.governance.blockMission(setup.context, {
        missionId: setup.missionId,
        reason: 'external recovery',
        blockerType: 'external_dependency',
        idempotencyKey: 'r7-02-block-external-stale'
      });
      const externalResume = setup.governance.resumeMission(setup.context, {
        missionId: setup.missionId,
        reason: 'dependency restored',
        evidence: { ticket: 'restored' },
        idempotencyKey: 'r7-02-resume-external-stale'
      });
      assert.equal(externalResume.mission.state, 'running');
      assert.equal(row(setup, `SELECT status FROM human_decisions WHERE id=?`,
        expiring.id).status, 'pending');

      const ordinary = setup.governance.createHumanDecision(setup.context, {
        missionId: setup.missionId,
        type: 'clarification',
        title: 'Ordinary pending decision',
        question: 'Continue?',
        options: ['yes', 'no'],
        riskLevel: 'low',
        idempotencyKey: 'r7-02-ordinary'
      });
      setup.governance.blockMission(setup.context, {
        missionId: setup.missionId,
        reason: 'ordinary decision',
        blockerType: 'human_decision',
        decisionId: ordinary.id,
        idempotencyKey: 'r7-02-block-ordinary'
      });
      const stillBlocked = capturedError(() => setup.governance.resumeMission(
        setup.context, {
          missionId: setup.missionId,
          reason: 'ordinary still pending',
          idempotencyKey: 'r7-02-resume-ordinary-blocked'
        }
      ));
      assert.equal(stillBlocked?.code, 'MISSION_BLOCKER_PENDING');
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: ordinary.id,
        outcome: 'rejected',
        resolution: { reason: 'stop' },
        idempotencyKey: 'r7-02-reject-ordinary'
      });
      const finalResume = setup.governance.resumeMission(setup.context, {
        missionId: setup.missionId,
        reason: 'ordinary decision handled',
        idempotencyKey: 'r7-02-resume-final'
      });
      assert.equal(finalResume.mission.state, 'running');
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-02-legacy-order', workstreamKeys: ['A']
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'legacy-order-a' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([runA.runId])
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-02-legacy-limit'
      });
      const state = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      const legacyId = 'decision_r7_02_legacy_unordered';
      const legacyTask = row(setup, `SELECT id,source_plan_id AS planId
        FROM tasks WHERE project_id=? AND mission_id=? AND workstream_key='A'`,
      setup.projectId, setup.missionId);
      setup.database.prepare(`INSERT INTO human_decisions
        (id,project_id,mission_id,plan_id,task_id,run_id,type,status,title,question,
         context_json,options_json,risk_level,requested_by,requested_at,expires_at,
         resolution_json,resolved_by,resolved_at)
        VALUES (?,?,?,?,?,?,'clarification','pending',?,?,?,?,'low',?,?,NULL,NULL,NULL,NULL)`)
        .run(
          legacyId, setup.projectId, setup.missionId,
          legacyTask.planId, legacyTask.id, runA.runId,
          'Legacy unordered recovery', 'No predecessor',
          JSON.stringify({
            kind: 'provider_rate_limit_reauthorization',
            provider: setup.identity.provider,
            rateLimitRevision: state.revision,
            runId: runA.runId,
            attempt: 1,
            generation: 1,
            waitingStateSequence: 0,
            waitingStateEventId: null,
            waitingStateEventType: null
          }),
          JSON.stringify([
            { action: 'retry', label: 'Retry' },
            { action: 'abort', label: 'Abort' }
          ]),
          'owner', setup.testClock.readIso()
        );
      const decisions = providerRateLimitDecisions(
        setup.database, state, setup.testClock.readIso()
      );
      assert.equal(
        decisions.conflict, 'provider_rate_limit_disposition_order_missing'
      );
      const rejected = await capturedRejection(() => claimR4QueuedRun(
        setup, runA, {
          actor: 'worker', idempotencyKey: 'r7-02-legacy-claim'
        }
      ));
      assert.equal(rejected?.code, 'PROVIDER_RATE_LIMIT_STATE_CONFLICT');
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).status, 'exhausted');
    } finally {
      await setup.cleanup();
    }
  }

  for (const binding of ['self', 'other']) {
    const setup = createR4LightFixture({
      name: `r7-02-requeue-view-${binding}`,
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `requeue-${binding}-a` }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `requeue-${binding}-b` }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([runB.runId])
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const seeded = await launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: `r7-02-requeue-seed-${binding}`
      });
      assert.equal(seeded.rateLimited, true);
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: exhausted.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: `r7-02-requeue-reject-seed-${binding}`
      });
      const target = binding === 'self' ? runA : runB;
      const fresh = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: target.runId,
        key: `r7-02-requeue-fresh-${binding}`
      });
      const result = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: `r7-02-requeue-a-${binding}`
      });
      assert.equal(result.rateLimited, true);
      assert.equal(result.dispatchStatus, 'queued');
      assert.equal(
        result.decisionId,
        binding === 'self' ? null : fresh.id
      );
      const view = setup.repository.listMissionProviderRateLimits({
        projectId: setup.projectId,
        missionId: setup.missionId
      })[0];
      assert.equal(view.currentDispositionDecisionId, fresh.id);
      assert.equal(view.decisionId, binding === 'self' ? null : fresh.id);
      assert.deepEqual(
        providerRateLimitDecisions(
          setup.database, exhausted, setup.testClock.readIso()
        ).pending.map(item => item.id),
        binding === 'self' ? [] : [fresh.id]
      );
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R7-02 immutable Provider disposition order remains unique across replacement, rollback, cross-project consumption, and Mission resume');
}

async function r7AuditIdentityAndFailureBoundaries() {
  const summaries = [
    {
      label: 'normal',
      error: () => createRuntimeError('RATE_LIMITED', 'ordinary rate limit')
    },
    {
      label: 'zero-length',
      error: () => Object.assign(new Error(''), { code: 'RATE_LIMITED' })
    },
    {
      label: 'spaces',
      error: () => Object.assign(new Error('   '), { code: 'RATE_LIMITED' })
    },
    {
      label: '1025',
      error: () => createRuntimeError('RATE_LIMITED', 'm'.repeat(1025))
    },
    {
      label: '4096',
      error: () => createRuntimeError('RATE_LIMITED', 'm'.repeat(4096))
    },
    {
      label: 'frozen',
      error: () => Object.freeze(Object.assign(
        new Error(' frozen adapter error '), { code: 'RATE_LIMITED' }
      ))
    },
    {
      label: 'redacted-long',
      omit: 'abcdefghijklmnopqrstuvwxyz012345',
      error: () => Object.assign(new Error(
        'Bearer abcdefghijklmnopqrstuvwxyz0123456789 ' + 'm'.repeat(1100)
      ), { code: 'RATE_LIMITED' })
    },
    {
      label: 'unicode-boundary',
      error: () => Object.assign(
        new Error('x'.repeat(1023) + '\u{1F600}'),
        { code: 'RATE_LIMITED' }
      )
    }
  ];
  for (const summary of summaries) {
    const setup = createR4LightFixture({
      name: `r7-03-summary-${summary.label}`,
      workstreamKeys: ['A']
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `summary-${summary.label}` }
      );
      const counter = { calls: 0, observations: [] };
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        throw summary.error();
      };
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const result = await launcher.launch(r7WorkerContext(setup), {
        runId: run.runId,
        expectedGeneration: 1,
        idempotencyKey: `r7-03-summary-${summary.label}`
      });
      assert.equal(result.rateLimited, true);
      assert.equal(result.queued, true);
      assert.equal(preflightCalls, 1);
      assert.equal(counter.calls, 0);
      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.status, 'exhausted');
      assert.equal(limit.revision, 1);
      assert.equal(limit.failureCount, 1);
      assert.equal(typeof limit.failureSummary, 'string');
      assert.ok(limit.failureSummary.trim().length > 0);
      assert.ok(limit.failureSummary.length <= 1024);
      assert.equal(limit.failureSummary.isWellFormed(), true);
      if (summary.omit) {
        assert.equal(limit.failureSummary.includes(summary.omit), false);
      }
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE type='scheduler.provider_rate_limit'`).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const shared = Object.freeze(Object.assign(
      new Error('shared frozen adapter result'), { code: 'RATE_LIMITED' }
    ));
    const invocationIds = [];
    for (const suffix of ['first', 'second']) {
      const setup = createR4LightFixture({
        name: `r7-03-shared-error-${suffix}`, workstreamKeys: ['A']
      });
      try {
        const run = await createR4ClaimedRun(
          setup, setup.taskByKey('A'), { suffix: `shared-${suffix}` }
        );
        const counter = { calls: 0, observations: [] };
        const adapter = createR4Adapter(setup, { counter });
        adapter.preflight = () => { throw shared; };
        const launcher = r7Launcher(setup, { adapters: [adapter] });
        const key = `r7-03-shared-${suffix}`;
        const result = await launcher.launch(r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: key
        });
        assert.equal(result.rateLimited, true);
        const stored = setup.repository.getExecutionCommandReceipt({
          projectId: setup.projectId,
          missionId: setup.missionId,
          actor: 'worker',
          idempotencyKey: key
        });
        invocationIds.push(stored.receipt.preflightInvocationId);
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE type='scheduler.provider_rate_limit'`).n, 1);
      } finally {
        await setup.cleanup();
      }
    }
    assert.equal(new Set(invocationIds).size, 2);
    assert.equal(shared.code, 'RATE_LIMITED');
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-03-non-adapter-limit',
      workstreamKeys: ['A'],
      credential: true
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'non-adapter-limit' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      const launcher = r7Launcher(setup, {
        adapters: [adapter],
        credentialStore: {
          inspectBinding() {
            throw createRuntimeError('RATE_LIMITED', 'credential-side limit');
          },
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      const failed = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-03-non-adapter-limit'
        }
      ));
      assert.equal(failed?.code, 'RATE_LIMITED');
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ), null);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE type IN ('run.rate_limited','scheduler.provider_rate_limit',
          'run.provider_rate_limit_observed')`).n, 0);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'claimed');
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  for (const mode of ['direct', 'commit']) {
    const setup = createR4LightFixture({
      name: `r7-03-generation-${mode}`,
      workstreamKeys: ['A']
    });
    const admitted = gate();
    const releaseAdapter = gate();
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `generation-${mode}` }
      );
      const counter = { calls: 0, observations: [] };
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        admitted.open();
        return releaseAdapter.promise.then(() => {
          throw createRuntimeError('RATE_LIMITED', `generation ${mode}`);
        });
      };
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      if (mode === 'commit') {
        let n = 0;
        setup.database.function('r7_fail_once', () => Number(++n === 1));
        setup.database.exec(`
          CREATE TABLE r7_03_missing(y TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER r7_03_commit AFTER INSERT ON run_events
          WHEN NEW.type='scheduler.provider_rate_limit' AND r7_fail_once()=1
          BEGIN INSERT INTO r7_03_missing VALUES ('absent'); END;
        `);
      }
      const launchKey = `r7-03-generation-${mode}`;
      const first = launcher.launch(r7WorkerContext(setup), {
        runId: run.runId,
        expectedGeneration: 1,
        idempotencyKey: launchKey
      }).catch(error => error);
      await withDeadline(admitted.promise, `R7-03 ${mode} adapter entry`, 5000);
      const released = await releaseClaimed(
        setup, run.runId, 1, `r7-03-release-${mode}`
      );
      assert.equal(released.status, 'queued');
      const reclaimed = await claimR4QueuedRun(setup, run, {
        actor: 'worker',
        idempotencyKey: `r7-03-reclaim-${mode}`
      });
      assert.equal(reclaimed.generation, 2);
      const before = row(setup, `SELECT version,lease_generation
        FROM agent_runs WHERE id=?`, run.runId);
      releaseAdapter.open();
      let outcome = await first;
      if (outcome?.retrySettlement) outcome = await outcome.retrySettlement();
      assert.equal(outcome.rateLimited, true);
      assert.equal(outcome.dispatchStatus, 'claimed');
      assert.equal(outcome.replayed, false);
      assert.equal(preflightCalls, 1);
      const after = row(setup, `SELECT version,lease_generation
        FROM agent_runs WHERE id=?`, run.runId);
      assert.deepEqual(after, before);
      const stored = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: launchKey
      });
      assert.equal(stored.operation, 'rate-limit-defer');
      assert.equal(stored.receipt.requestGeneration, 1);
      assert.equal(stored.receipt.generation, 2);
      assert.equal(stored.receipt.observedGeneration, 2);
      const replay = await launcher.launch(r7WorkerContext(setup), {
        runId: run.runId,
        expectedGeneration: 1,
        idempotencyKey: launchKey
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.dispatchStatus, 'claimed');
      const conflict = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 2,
          idempotencyKey: launchKey
        }
      ));
      assert.equal(conflict?.code, 'IDEMPOTENCY_KEY_CONFLICT');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-03-frozen-collision',
      workstreamKeys: ['A', 'B']
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'frozen-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'frozen-b' }
      );
      const counter = { calls: 0, observations: [] };
      const ready = gate();
      const resultGate = gate();
      const frozen = Object.freeze(Object.assign(
        new Error(' frozen collision '), { code: 'RATE_LIMITED' }
      ));
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        ready.open();
        return resultGate.promise.then(() => { throw frozen; });
      };
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const key = 'r7-03-shared-key';
      const pending = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: key
      });
      await withDeadline(ready.promise, 'R7-03 frozen collision entry', 5000);
      const release = setup.repository.releaseRunLease({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runB.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: key
      });
      assert.equal(release.status, 'queued');
      resultGate.open();
      const outcome = await pending;
      assert.equal(outcome.rateLimited, true);
      assert.equal(outcome.dispatchStatus, 'queued');
      assert.equal(outcome.replayed, false);
      assert.equal(preflightCalls, 1);
      assert.equal(row(setup, `SELECT operation FROM execution_commands
        WHERE command_key=?`, key).operation, 'release');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE type='scheduler.provider_rate_limit'`).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE type='run.rate_limited' AND run_id=?`, runA.runId).n, 1);
      const replay = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: key
      }).catch(error => error);
      assert.equal(replay?.code, 'IDEMPOTENCY_KEY_CONFLICT');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'queued');
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-03-ordinary-auto',
      workstreamKeys: ['A', 'B']
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'ordinary-auto-a' }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'ordinary-auto-b' }
      );
      const counter = { calls: 0, observations: [] };
      const preflights = [];
      const frozen = Object.freeze(Object.assign(
        new Error('   '), { code: 'AUTH_FAILED' }
      ));
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = async ({ runId }) => {
        preflights.push(runId);
        if (runId === runA.runId) throw frozen;
      };
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const scheduler = createMissionScheduler({
        repository: setup.repository,
        lifecycle: setup.lifecycle,
        launcher,
        clock: setup.clock,
        actor: 'r7-03-ordinary-auto'
      });
      await scheduler.scanOnce();
      await scheduler.waitForIdle();
      assert.deepEqual(
        [...preflights].sort(), [runA.runId, runB.runId].sort()
      );
      assert.equal(counter.calls, 1);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'closed');
      assert.equal(row(setup, `SELECT state FROM agent_runs
        WHERE id=?`, runA.runId).state, 'failed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runA.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.failure_policy_evaluated'`, runA.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions
        WHERE run_id=? AND json_extract(context_json,'$.kind')='run_failure_policy'`,
      runA.runId).n, 1);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ), null);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'exited');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-03-binding-recovery',
      workstreamKeys: ['A'],
      credential: true,
      workerExecutionPolicy: { max_retries: 1 }
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'binding-recovery' }
      );
      let backendAvailable = false;
      const counter = { calls: 0, observations: [] };
      const preflights = [];
      const adapter = createR4Adapter(setup, {
        counter, onPreflight: ({ runId }) => preflights.push(runId)
      });
      const launcher = r7Launcher(setup, {
        adapters: [adapter],
        credentialStore: {
          inspectBinding() {
            if (!backendAvailable) {
              throw createRuntimeError(
                'CREDENTIAL_BACKEND_UNAVAILABLE', 'fixture backend unavailable'
              );
            }
          },
          async resolve() { return 'fixture-only-secret'; }
        }
      });
      const failed = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-03-binding-initial'
        }
      ));
      assert.equal(failed?.code, 'CREDENTIAL_BACKEND_UNAVAILABLE');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'closed');
      assert.equal(row(setup, `SELECT state FROM agent_runs
        WHERE id=?`, run.runId).state, 'failed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.failure_policy_evaluated'`, run.runId).n, 1);
      assert.deepEqual(preflights, []);
      assert.equal(counter.calls, 0);
      const decision = setup.repository.listHumanDecisions({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: run.runId,
        status: 'pending'
      }).find(item => item.context?.kind === 'run_failure_policy');
      assert.ok(decision);
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: decision.id,
        outcome: 'approved',
        resolution: { action: 'retry' },
        idempotencyKey: 'r7-03-binding-approve'
      });
      const retry = setup.lifecycle.retryRun(retryContextFor(setup), {
        missionId: setup.missionId,
        runId: run.runId,
        expectedGeneration: 1,
        expectedAttempt: 1,
        idempotencyKey: 'r7-03-binding-retry'
      });
      const manager = createTrustedMissionRunContext({
        actor: 'r7-03-manager',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'manager',
        actions: ['bind-workspace', 'enqueue-run']
      });
      const workspacePath = path.join(setup.root, 'r7-03-binding-retry');
      mkdirSync(workspacePath, { recursive: true });
      const bound = await setup.lifecycle.bindWorkspace(manager, {
        missionId: setup.missionId,
        runId: retry.runId,
        expectedVersion: retry.version,
        worktreePath: workspacePath,
        branch: 'r7-03-binding-retry-branch',
        baseCommit: setup.mission.baseCommit,
        idempotencyKey: 'r7-03-binding-bind'
      });
      await setup.lifecycle.enqueueExecutionRun(manager, {
        missionId: setup.missionId,
        runId: retry.runId,
        expectedVersion: bound.version,
        idempotencyKey: 'r7-03-binding-enqueue'
      });
      const claimed = await claimR4QueuedRun(setup, retry.runId, {
        actor: 'worker', idempotencyKey: 'r7-03-binding-claim'
      });
      backendAvailable = true;
      const resumed = await launcher.launch(r7WorkerContext(setup), {
        runId: retry.runId,
        expectedGeneration: claimed.generation,
        idempotencyKey: 'r7-03-binding-resumed'
      });
      assert.equal(resumed.dispatchStatus, 'exited');
      assert.deepEqual(preflights, [retry.runId]);
      assert.equal(counter.calls, 1);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'closed');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, retry.runId).status, 'exited');
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R7-03 audit summaries, per-invocation identity, original-request replay and guarded failure paths remain stable');
}

async function r7SettlementOwnershipAndBoundedRetry() {
  {
    const setup = createR4LightFixture({
      name: 'r7-04-manual-owner', workstreamKeys: ['A']
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'manual-owner' }
      );
      const counter = { calls: 0, observations: [] };
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        throw createRuntimeError('RATE_LIMITED', 'manual owner');
      };
      let settlementAttempts = 0;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          settlementAttempts += 1;
          if (settlementAttempts === 1) {
            throw new Error('r7-04 manual transient failure');
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const failed = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-04-manual-owner'
        }
      ));
      assert.equal(failed?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED');
      assert.equal(typeof failed.retrySettlement, 'function');
      assert.equal(settlementAttempts, 1);
      const beforeRetry = launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      );
      assert.equal(beforeRetry.rateLimitSettlementFailures.length, 1);
      assert.equal(beforeRetry.rateLimitSettlementFailures[0].attempts, 1);
      assert.equal(beforeRetry.rateLimitSettlementFailures[0].retryAvailable, true);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ), null);
      const [receipt, competingRetry] = await Promise.all([
        failed.retrySettlement(),
        failed.retrySettlement()
      ]);
      assert.equal(settlementAttempts, 2);
      assert.deepEqual(competingRetry, receipt);
      assert.equal(receipt.queued, true);
      assert.equal(receipt.dispatchStatus, 'queued');
      assert.equal(preflightCalls, 1);
      assert.equal(counter.calls, 0);
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(exhausted.status, 'exhausted');
      assert.equal(exhausted.revision, 1);
      const afterRetry = launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      );
      assert.deepEqual(afterRetry.rateLimitSettlementFailures, []);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'queued');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-04-stop-race', workstreamKeys: ['A']
    });
    let supervisor = null;
    try {
      const queued = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'stop-race' }
      );
      const counter = { calls: 0, observations: [] };
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        throw createRuntimeError('RATE_LIMITED', 'stop race limit');
      };
      let settlementAttempts = 0;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          settlementAttempts += 1;
          if (settlementAttempts === 1) {
            queueMicrotask(() => supervisor.stop());
            throw new Error('r7-04 stop transient failure');
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const scheduler = createMissionScheduler({
        repository,
        lifecycle: setup.lifecycle,
        launcher,
        clock: setup.clock,
        actor: 'r7-04-stop-owner'
      });
      supervisor = createRunSupervisor({
        scheduler,
        runRecoveryService: setup.recovery
      });
      await supervisor.runOnce({ recover: false });
      await scheduler.waitForIdle();
      await waitForCondition(
        () => settlementAttempts >= 2
          && readProviderRateLimitState(
            setup.database, setup.identity.provider
          )?.status === 'exhausted',
        'R7-04 detached settlement after stop',
        5000
      );
      await new Promise(resolve => setImmediate(resolve));
      const run = row(setup, `SELECT r.id AS runId,d.status
        FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
        WHERE r.id=?`, queued.runId);
      assert.equal(settlementAttempts, 2);
      assert.equal(preflightCalls, 1);
      assert.equal(counter.calls, 0);
      assert.equal(run.status, 'queued');
      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.status, 'exhausted');
      assert.equal(limit.revision, 1);
      assert.deepEqual(scheduler.status().inFlight, []);
      assert.deepEqual(scheduler.status().ownedLeases, []);
      assert.equal(scheduler.status().failedLaunches, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, run.runId).n, 0);
    } finally {
      supervisor?.stop();
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-04-persistent', workstreamKeys: ['A']
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'persistent' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        throw createRuntimeError('RATE_LIMITED', 'persistent owner');
      };
      let attempts = 0;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun() {
          attempts += 1;
          throw new Error(`r7-04 persistent failure ${attempts}`);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const first = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-04-persistent'
        }
      ));
      assert.equal(first?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED');
      const second = await capturedRejection(() => first.retrySettlement());
      assert.equal(second?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED');
      const third = await capturedRejection(() => first.retrySettlement());
      assert.equal(third?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED');
      assert.equal(attempts, 3);
      assert.equal(third.details?.attempts, 3);
      assert.equal(third.details?.maximumAttempts, 3);
      assert.equal(third.details?.exhausted, true);
      const status = launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      );
      assert.equal(status.rateLimitSettlementFailures.length, 1);
      assert.equal(status.rateLimitSettlementFailures[0].attempts, 3);
      assert.equal(status.rateLimitSettlementFailures[0].terminal, true);
      assert.equal(status.rateLimitSettlementFailures[0].retryAvailable, false);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ), null);
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-04-overlap', workstreamKeys: ['A']
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'overlap' }
      );
      const counter = { calls: 0, observations: [] };
      const ready = [gate(), gate()];
      const release = [gate(), gate()];
      let preflightIndex = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        const index = preflightIndex++;
        ready[index].open();
        return release[index].promise.then(() => {
          throw createRuntimeError('RATE_LIMITED', `overlap-${index}`);
        });
      };
      let firstKeyAttempts = 0;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          if (input.idempotencyKey === 'r7-04-overlap-one') {
            firstKeyAttempts += 1;
            if (firstKeyAttempts === 1) {
              throw new Error('r7-04 overlap transient failure');
            }
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const first = launcher.launch(r7WorkerContext(setup), {
        runId: run.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-04-overlap-one'
      }).catch(error => error);
      await withDeadline(ready[0].promise, 'R7-04 overlap first entry', 5000);
      const second = launcher.launch(r7WorkerContext(setup), {
        runId: run.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-04-overlap-two'
      });
      await withDeadline(ready[1].promise, 'R7-04 overlap second entry', 5000);
      release[1].open();
      const secondResult = await second;
      assert.equal(secondResult.queued, true);
      assert.equal(secondResult.dispatchStatus, 'queued');
      const versionAfterSecond = row(setup, `SELECT version FROM agent_runs
        WHERE id=?`, run.runId).version;
      const secondReceipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: 'r7-04-overlap-two'
      });
      release[0].open();
      const firstError = await first;
      assert.equal(
        firstError?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
      );
      assert.equal(firstKeyAttempts, 1);
      const beforeRetry = launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      );
      assert.equal(beforeRetry.rateLimitSettlementFailures.length, 1);
      assert.equal(beforeRetry.rateLimitSettlementFailures[0].generation, 1);
      assert.equal(beforeRetry.rateLimitSettlementFailures[0].attempts, 1);
      const recovered = await firstError.retrySettlement();
      assert.equal(firstKeyAttempts, 2);
      assert.equal(recovered.queued, false);
      assert.equal(row(setup, `SELECT version FROM agent_runs
        WHERE id=?`, run.runId).version, versionAfterSecond);
      assert.deepEqual(setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: 'r7-04-overlap-two'
      }), secondReceipt);
      const afterRetry = launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      );
      assert.deepEqual(afterRetry.rateLimitSettlementFailures, []);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
      run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE type='scheduler.provider_rate_limit'`).n, 1);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'queued');
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-04-detached-visible', workstreamKeys: ['A']
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'detached-visible' }
      );
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        throw createRuntimeError('RATE_LIMITED', 'detached visible');
      };
      let allowSettlement = false;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          if (!allowSettlement) {
            throw new Error('r7-04 persistent until retry');
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const failed = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-04-detached-visible'
        }
      ));
      assert.equal(failed?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED');
      assert.equal(typeof failed.retrySettlement, 'function');
      await releaseClaimed(setup, run.runId, 1, 'r7-04-detached-release');
      const reclaimed = await claimR4QueuedRun(setup, run, {
        actor: 'worker', idempotencyKey: 'r7-04-detached-reclaim'
      });
      assert.equal(reclaimed.generation, 2);
      const beforeRetry = row(setup, `SELECT version,lease_generation
        FROM agent_runs WHERE id=?`, run.runId);
      const visible = launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      );
      assert.equal(visible.rateLimitSettlementFailure, null);
      assert.equal(visible.rateLimitSettlementFailures.length, 1);
      assert.equal(visible.rateLimitSettlementFailures[0].generation, 1);
      assert.equal(visible.rateLimitSettlementFailures[0].attempts, 1);
      assert.equal(visible.rateLimitSettlementFailures[0].terminal, false);
      allowSettlement = true;
      const receipt = await failed.retrySettlement();
      assert.equal(receipt.queued, false);
      assert.deepEqual(row(setup, `SELECT version,lease_generation
        FROM agent_runs WHERE id=?`, run.runId), beforeRetry);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'claimed');
      const limit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(limit.status, 'exhausted');
      assert.equal(limit.revision, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
      run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, run.runId).n, 0);
      assert.deepEqual(launcher.status(
        r7WorkerContext(setup, ['status']), { runId: run.runId }
      ).rateLimitSettlementFailures, []);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R7-04 each actual observation has one bounded settlement owner and remains visible through stop, overlap and generation changes');
}

async function r7SynchronousActionGuardsAndRequeueRecheck() {
  for (const microtasks of [0, 2, 4, 5, 6, 8]) {
    const setup = createR4LightFixture({
      name: `r7-05-interleave-${microtasks}`,
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2,
      credential: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `interleave-a-${microtasks}` }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `interleave-b-${microtasks}` }
      );
      const counter = { calls: 0, observations: [] };
      const trace = [];
      const phase = () => readProviderRateLimitState(
        setup.database, setup.identity.provider
      )?.status ?? 'none';
      const note = label => trace.push(`${label}@${phase()}`);
      const bReady = gate();
      const bBarrier = Promise.withResolvers();
      const bKey = `r7-05-interleave-b-${microtasks}`;
      const adapter = createR4Adapter(setup, {
        counter, onExecute: () => note('execA')
      });
      adapter.preflight = ({ runId }) => {
        if (runId === runB.runId) {
          bReady.open();
          return bBarrier.promise;
        }
        note('checkA');
        return undefined;
      };
      const integrationManager = {
        async assertRunBaselineCurrent({ runId, stage }) {
          if (runId !== runA.runId || stage !== 'post-permit') return;
          const later = remaining => {
            if (remaining > 0) {
              queueMicrotask(() => later(remaining - 1));
              return;
            }
            note('B-return');
            bBarrier.reject(createRuntimeError(
              'RATE_LIMITED', `interleave ${microtasks}`
            ));
          };
          later(microtasks);
        }
      };
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          const result = setup.repository.deferRateLimitedRun(input, observation);
          if (input.idempotencyKey === bKey) note('B-committed');
          return result;
        }
      };
      const credentialStore = {
        inspectBinding() { note('inspect'); },
        async resolve() { note('resolve'); return 'fixture-only-secret'; }
      };
      const launcher = r7Launcher(setup, {
        repository,
        adapters: [adapter],
        integrationManager,
        credentialStore
      });
      const bLaunch = launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: bKey
      }).catch(error => error);
      await withDeadline(bReady.promise, 'R7-05 B preflight entry', 5000);
      const aOutcome = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: `r7-05-interleave-a-${microtasks}`
      }).catch(error => error);
      const bOutcome = await bLaunch;
      assert.equal(bOutcome.rateLimited, true);
      const committed = trace.indexOf('B-committed@exhausted');
      assert.ok(committed >= 0, `missing committed limit trace: ${trace}`);
      for (const [index, entry] of trace.entries()) {
        if (/^(?:checkA|inspect|resolve|execA)@/.test(entry)
            && index > committed) {
          assert.fail(`service entered after committed limit: ${trace}`);
        }
      }
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).status, 'exhausted');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 1);
      if (counter.calls > 0) {
        const executed = trace.findIndex(entry => entry === 'execA@none');
        assert.ok(executed >= 0 && executed < committed,
          `execution must be entered before the committed limit: ${trace}`);
      }
      if (typeof aOutcome === 'object' && aOutcome?.code === undefined
          && counter.calls === 0) {
        assert.equal(aOutcome.dispatchStatus, 'uncertain');
      }
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-05-interleave-control',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2,
      credential: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'interleave-control-a' }
      );
      await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'interleave-control-b' }
      );
      const counter = { calls: 0, observations: [] };
      const trace = [];
      const phase = () => readProviderRateLimitState(
        setup.database, setup.identity.provider
      )?.status ?? 'none';
      const note = label => trace.push(`${label}@${phase()}`);
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => { note('checkA'); };
      adapter.execute = async context => {
        note('execA');
        counter.calls += 1;
        await context.onStarted({
          runtimeSessionId: 'r7-05-control-session', processId: null
        });
        return {
          runId: context.runId,
          runtimeSessionId: 'r7-05-control-session',
          processId: null,
          processStatus: 'exited',
          exitCode: 0,
          exitSignal: null,
          logRef: null,
          events: [],
          usage: null,
          error: null,
          verification: { status: 'pending', passed: false, independent: false }
        };
      };
      const launcher = r7Launcher(setup, {
        adapters: [adapter],
        credentialStore: {
          inspectBinding() { note('inspect'); },
          async resolve() { note('resolve'); return 'fixture-only-secret'; }
        }
      });
      const outcome = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-05-interleave-control-a'
      });
      assert.equal(outcome.dispatchStatus, 'exited');
      assert.equal(counter.calls, 1);
      assert.equal(trace.filter(item => item === 'execA@none').length, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 1);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-05-guard-approval',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'guard-a' }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'guard-b' }
      );
      await claimR4QueuedRun(setup, runA, {
        actor: 'worker', idempotencyKey: 'r7-05-guard-claim-a'
      });
      await claimR4QueuedRun(setup, runB, {
        actor: 'worker', idempotencyKey: 'r7-05-guard-claim-b'
      });
      const counter = { calls: 0, observations: [] };
      let preflightA = 0;
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([runB.runId])
      });
      const originalPreflight = adapter.preflight;
      adapter.preflight = context => {
        if (context.runId === runA.runId) preflightA += 1;
        return originalPreflight(context);
      };
      let approved = false;
      let approvedDecisionId = null;
      const repository = {
        ...setup.repository,
        requeueProviderBlockedClaim(input) {
          if (!approved
              && input.idempotencyKey === 'r7-05-guard-launch-a') {
            const state = readProviderRateLimitState(
              setup.database, setup.identity.provider
            );
            approvedDecisionId = state.decisionId;
            setup.governance.resolveHumanDecision(setup.context, {
              missionId: setup.missionId,
              decisionId: approvedDecisionId,
              outcome: 'approved',
              resolution: { action: 'retry' },
              idempotencyKey: 'r7-05-guard-approve'
            });
            approved = true;
          }
          return setup.repository.requeueProviderBlockedClaim(input);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const limitedBackground = await launcher.launch(
        r7WorkerContext(setup), {
          runId: runB.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r7-05-guard-limit-b'
        }
      );
      assert.equal(limitedBackground.rateLimited, true);
      const outcome = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-05-guard-launch-a'
      });
      assert.equal(approved, true);
      assert.ok(approvedDecisionId);
      assert.equal(outcome.dispatchStatus, 'exited');
      assert.equal(preflightA, 1);
      assert.equal(counter.calls, 1);
      const cleared = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, runA.runId).n, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE run_id=? AND operation='rate-limit-requeue'`, runA.runId).n, 0);
      assert.equal(row(setup, `SELECT status FROM human_decisions WHERE id=?`,
        approvedDecisionId).status, 'approved');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'queued');
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-05-credential-progress',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2,
      credential: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'credential-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'credential-b' }
      );
      const counter = { calls: 0, observations: [] };
      const preflights = [];
      const adapter = createR4Adapter(setup, {
        counter,
        limitedRunIds: new Set([runB.runId]),
        onPreflight: ({ runId }) => preflights.push(runId)
      });
      const inspectReady = gate();
      const inspectRelease = Promise.withResolvers();
      let inspectCalls = 0;
      const credentialStore = {
        inspectBinding() {
          inspectCalls += 1;
          if (inspectCalls === 1) {
            inspectReady.open();
            return inspectRelease.promise;
          }
          return undefined;
        },
        async resolve() { return 'fixture-only-secret'; }
      };
      let approved = false;
      const repository = {
        ...setup.repository,
        requeueProviderBlockedClaim(input) {
          if (!approved && input.idempotencyKey === 'r7-05-credential-guard') {
            const state = readProviderRateLimitState(
              setup.database, setup.identity.provider
            );
            setup.governance.resolveHumanDecision(setup.context, {
              missionId: setup.missionId,
              decisionId: state.decisionId,
              outcome: 'approved',
              resolution: { action: 'retry' },
              idempotencyKey: 'r7-05-credential-approve'
            });
            approved = true;
          }
          return setup.repository.requeueProviderBlockedClaim(input);
        }
      };
      const launcher = r7Launcher(setup, {
        repository,
        adapters: [adapter],
        credentialStore
      });
      const aLaunch = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-05-credential-guard'
      }).catch(error => error);
      await withDeadline(inspectReady.promise, 'R7-05 credential inspect entry', 5000);
      const bOutcome = await launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-05-credential-limit-b'
      });
      assert.equal(bOutcome.rateLimited, true);
      inspectRelease.resolve();
      const aOutcome = await aLaunch;
      assert.equal(aOutcome.dispatchStatus, 'exited');
      assert.equal(approved, true);
      assert.equal(inspectCalls, 2);
      assert.equal(preflights.length, 2);
      assert.ok(preflights.includes(runA.runId));
      assert.ok(preflights.includes(runB.runId));
      assert.equal(counter.calls, 1);
      const cleared = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, runA.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  for (const binding of ['self', 'other']) {
    const setup = createR4LightFixture({
      name: `r7-05-actual-vs-guard-${binding}`,
      workstreamKeys: ['A', 'B', 'C'],
      concurrencyLimit: 3,
      maxParallel: 3
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `actual-${binding}-a` }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `actual-${binding}-b` }
      );
      const runC = await createR4ClaimedRun(
        setup, setup.taskByKey('C'), { suffix: `actual-${binding}-c` }
      );
      const counter = { calls: 0, observations: [] };
      const aReady = gate();
      const aGate = Promise.withResolvers();
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = ({ runId }) => {
        preflightCalls += 1;
        if (runId === runA.runId) {
          aReady.open();
          return aGate.promise.then(() => {
            throw createRuntimeError('RATE_LIMITED', `actual ${binding} A`);
          });
        }
        if (runId === runB.runId) {
          throw createRuntimeError('RATE_LIMITED', `actual ${binding} B`);
        }
      };
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const aLaunch = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: `r7-05-actual-${binding}-a`
      }).catch(error => error);
      await withDeadline(aReady.promise, 'R7-05 actual A entry', 5000);
      const bOutcome = await launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: `r7-05-actual-${binding}-b`
      });
      assert.equal(bOutcome.rateLimited, true);
      const state = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: state.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: `r7-05-actual-reject-initial-${binding}`
      });
      const target = binding === 'self' ? runA : runC;
      const fresh = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: state.revision,
        runId: target.runId,
        key: `r7-05-actual-fresh-${binding}`
      });
      approveProviderRecovery(
        setup, fresh.id, `r7-05-actual-approve-${binding}`
      );
      aGate.resolve();
      const aOutcome = await aLaunch;
      assert.equal(aOutcome.rateLimited, true);
      assert.equal(aOutcome.dispatchStatus, 'queued');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'queued');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runC.runId).status, 'claimed');
      assert.equal(preflightCalls, 2);
      assert.equal(counter.calls, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
      const remaining = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(remaining.status, 'exhausted');
      assert.equal(remaining.revision, 1);
      assert.equal(remaining.failureCount, 1);
      const decisions = providerRateLimitDecisions(
        setup.database, remaining, setup.testClock.readIso()
      );
      assert.deepEqual(
        decisions.effective.map(item => item.id),
        binding === 'other' ? [fresh.id] : []
      );
      assert.deepEqual(decisions.pending, []);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R7-05 synchronous action entries recheck control, holder, budget and Provider disposition without duplicating calls');
}

async function r7CrossEntryCompositionAndSelfReview() {
  {
    const setup = createR4LightFixture({
      name: 'r7-06-cross-budget', workstreamKeys: ['A'], memory: false
    });
    try {
      const exhaustedRun = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'cross-budget-a' }
      );
      const candidate = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r7_06_candidate',
        prefix: 'R7CND',
        workstreamKeys: ['A', 'B'],
        missionBudget: {
          tokens: 5001,
          cost_micros: 100000,
          wall_time_seconds: 1800,
          turns: 500
        }
      });
      const candidateRun = await createExtraProviderQueuedRun(
        setup, candidate, 1, 'r7-06-c-candidate'
      );
      const firstClaim = await claimProviderQueuedRun(
        candidate, candidate.runId, 'r7-06-c-first'
      );
      const firstWorker = {
        projectId: candidate.projectId,
        missionId: candidate.missionId,
        runId: candidate.runId,
        actor: 'r2-worker-r7-06-c-first',
        expectedGeneration: firstClaim.generation
      };
      setup.repository.beginRunLaunch({
        ...firstWorker,
        idempotencyKey: 'r7-06-c-first-begin'
      });
      setup.repository.confirmRunStarted({
        ...firstWorker,
        executorSessionId: 'r7-06-c-first-session',
        processId: null,
        idempotencyKey: 'r7-06-c-first-start'
      });
      setup.repository.appendWorkerEvent({
        ...firstWorker,
        event: {
          id: 'r7-06-c-first-usage-5000',
          type: 'run.usage',
          summary: 'R7 candidate budget before preselect',
          payload: {
            usage: {
              tokens: 5000, cost_micros: 0,
              wall_time_seconds: 1, turns: 1
            }
          }
        }
      });
      const preselected = setup.repository.assessRunDispatchEligibility({
        projectId: candidate.projectId,
        missionId: candidate.missionId,
        runId: candidateRun
      });
      assert.equal(preselected.eligible, true);

      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, {
        counter, limitedRunIds: new Set([exhaustedRun.runId])
      });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const limited = await launcher.launch(r7WorkerContext(setup), {
        runId: exhaustedRun.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-06-cross-limit-a'
      });
      assert.equal(limited.rateLimited, true);
      const exhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: exhausted.decisionId,
        outcome: 'cancelled',
        idempotencyKey: 'r7-06-cancel-initial'
      });
      const requester = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r7_06_requester',
        prefix: 'R7REQ'
      });
      const fallback = await createProviderBQueuedRun(setup, {
        identity: setup.identity,
        suffix: 'r7_06_fallback',
        prefix: 'R7FAL'
      });
      const recovery = createProviderRecoveryRequest(requester, {
        provider: setup.identity.provider,
        revision: exhausted.revision,
        runId: requester.runId,
        key: 'r7-06-requester-recovery'
      });
      const competing = capturedError(() => createProviderRecoveryRequest(
        candidate, {
          provider: setup.identity.provider,
          revision: exhausted.revision,
          runId: candidateRun,
          key: 'r7-06-competing-request'
        }
      ));
      assert.equal(
        competing?.code, 'PROVIDER_RATE_LIMIT_DECISION_ACTIVE'
      );
      approveProviderRecovery(
        requester, recovery.id, 'r7-06-approve-requester'
      );
      const reopenedAfterApproval = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopenedAfterApproval,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const reopenedGovernance = createMissionGovernanceService({
          repository: reopenedRepository,
          runtimeMatrix: setup.runtimeMatrix,
          clock: setup.clock
        });
        const replayed = reopenedGovernance.resolveHumanDecision(
          requester.missionContext, {
            missionId: requester.missionId,
            decisionId: recovery.id,
            outcome: 'approved',
            resolution: { action: 'retry', reason: 'R2 Provider review' },
            idempotencyKey: 'r7-06-approve-requester'
          }
        );
        assert.equal(replayed.status, 'approved');
        const current = readProviderRateLimitState(
          reopenedAfterApproval, setup.identity.provider
        );
        assert.equal(current.status, 'exhausted');
        assert.equal(current.revision, 1);
      } finally {
        reopenedAfterApproval.close();
      }
      setup.repository.appendWorkerEvent({
        ...firstWorker,
        event: {
          id: 'r7-06-c-first-usage-5001',
          type: 'run.usage',
          summary: 'R7 candidate budget after preselect',
          payload: {
            usage: {
              tokens: 5001, cost_micros: 0,
              wall_time_seconds: 1, turns: 1
            }
          }
        }
      });
      const candidateBlocked = await capturedRejection(() =>
        claimProviderQueuedRun(
          candidate, candidateRun, 'r7-06-c-candidate-budget'
        )
      );
      assert.equal(candidateBlocked?.code, 'BUDGET_EXHAUSTED');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, candidateRun).status, 'queued');
      assert.equal(row(setup, `SELECT lease_generation FROM agent_runs
        WHERE id=?`, candidateRun).lease_generation, 0);
      const stillExhausted = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(stillExhausted.status, 'exhausted');
      assert.deepEqual(providerRateLimitDecisions(
        setup.database, stillExhausted, setup.testClock.readIso()
      ).effective.map(item => item.id), [recovery.id]);

      let fallbackClaim = null;
      let winner = null;
      try {
        winner = await claimProviderQueuedRun(
          fallback, fallback.runId, 'r7-06-fallback-claim'
        );
      } catch (error) {
        fallbackClaim = error;
      }
      assert.equal(
        fallbackClaim, null,
        JSON.stringify({
          fallbackClaim,
          decisions: providerRateLimitDecisions(
            setup.database, stillExhausted, setup.testClock.readIso()
          ),
          requesterRun: row(setup, `SELECT d.status,r.lease_generation AS generation
            FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
            WHERE r.id=?`, requester.runId)
        })
      );
      assert.equal(winner.generation, 1);
      const cleared = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);
      const historicalReplay = capturedError(() =>
        requester.governance.resolveHumanDecision(
          requester.missionContext, {
            missionId: requester.missionId,
            decisionId: recovery.id,
            outcome: 'approved',
            resolution: { action: 'retry' },
            idempotencyKey: 'r7-06-replay-historical-decision'
          }
        )
      );
      assert.equal(historicalReplay?.code, 'DECISION_ALREADY_RESOLVED');
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ).revision, 2);
      const reopened = new DatabaseSync(setup.databaseFile);
      try {
        const reopenedRepository = createRepository({
          database: reopened,
          clock: setup.clock,
          runtimeMatrix: setup.runtimeMatrix
        });
        const view = reopenedRepository.listMissionProviderRateLimits({
          projectId: requester.projectId,
          missionId: requester.missionId
        })[0];
        assert.equal(view.status, 'cleared');
        assert.equal(view.decisionId, null);
        assert.equal(view.currentDispositionDecisionId, null);
        assert.deepEqual(view.pendingDecisionIds, []);
        assert.deepEqual(view.effectiveDecisionIds, []);
      } finally {
        reopened.close();
      }
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, candidateRun).status, 'queued');
    } finally {
      await setup.cleanup();
    }
  }

  // Self-designed high-risk composition: a real gen-1 observation loses its
  // first commit while the Run is released/reclaimed and gen-2 obtains a fresh
  // approval. Retrying the original result must not touch gen-2 or consume it.
  {
    const setup = createR4LightFixture({
      name: 'r7-06-late-original', workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2, maxParallel: 2
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'late-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'late-b' }
      );
      const counter = { calls: 0, observations: [] };
      const aReady = gate();
      const aRelease = Promise.withResolvers();
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = ({ runId }) => {
        if (runId === runA.runId) {
          aReady.open();
          return aRelease.promise.then(() => {
            throw createRuntimeError('RATE_LIMITED', 'late gen-1 observation');
          });
        }
        if (runId === runB.runId) {
          throw createRuntimeError('RATE_LIMITED', 'seed gen-1 exhausted');
        }
      };
      let lateSettlementAttempts = 0;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          if (input.idempotencyKey === 'r7-06-late-gen1-a') {
            lateSettlementAttempts += 1;
            if (lateSettlementAttempts === 1) {
              throw new Error('late original transient commit failure');
            }
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const lateLaunch = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-06-late-gen1-a'
      }).catch(error => error);
      await withDeadline(aReady.promise, 'R7-06 late A entry', 5000);
      await releaseClaimed(setup, runA.runId, 1, 'r7-06-late-release');
      const reclaimed = await claimR4QueuedRun(setup, runA, {
        actor: 'worker', idempotencyKey: 'r7-06-late-reclaim'
      });
      assert.equal(reclaimed.generation, 2);
      const seed = await launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r7-06-seed-gen1-b'
      });
      assert.equal(seed.rateLimited, true);
      const seedState = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: seedState.decisionId,
        outcome: 'rejected',
        resolution: { action: 'abort' },
        idempotencyKey: 'r7-06-reject-seed'
      });
      const fresh = createProviderRecoveryRequest(setup, {
        provider: setup.identity.provider,
        revision: seedState.revision,
        runId: runA.runId,
        key: 'r7-06-gen2-fresh'
      });
      approveProviderRecovery(setup, fresh.id, 'r7-06-gen2-approve');
      const gen2Before = row(setup, `SELECT version,lease_generation
        FROM agent_runs WHERE id=?`, runA.runId);
      aRelease.resolve();
      const lateFailure = await lateLaunch;
      assert.equal(
        lateFailure?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
      );
      assert.equal(lateSettlementAttempts, 1);
      const beforeRetry = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.deepEqual(providerRateLimitDecisions(
        setup.database, beforeRetry, setup.testClock.readIso()
      ).effective.map(item => item.id), [fresh.id]);
      const lateReceipt = await lateFailure.retrySettlement();
      assert.equal(lateReceipt.queued, false);
      assert.equal(lateSettlementAttempts, 2);
      assert.deepEqual(row(setup, `SELECT version,lease_generation
        FROM agent_runs WHERE id=?`, runA.runId), gen2Before);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');
      const afterRetry = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(afterRetry.status, 'exhausted');
      assert.equal(afterRetry.revision, 1);
      assert.deepEqual(providerRateLimitDecisions(
        setup.database, afterRetry, setup.testClock.readIso()
      ).effective.map(item => item.id), [fresh.id]);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`, runA.runId).n, 0);
      const consumed = setup.repository.consumeProviderRateLimitRecoveryForLaunch({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runA.runId,
        actor: 'worker',
        expectedGeneration: 2,
        idempotencyKey: 'r7-06-gen2-consume'
      }, { requireClaimed: true });
      assert.equal(consumed.consumed, true);
      assert.equal(consumed.rateLimit.status, 'cleared');
      assert.equal(consumed.rateLimit.revision, 2);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r7-06-recovery-evidence', workstreamKeys: ['A']
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'recovery-evidence' }
      );
      setup.repository.beginRunLaunch({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: run.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: 'r7-06-uncertain-begin'
      });
      const uncertain = setup.repository.markRunUncertain({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: run.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: 'r7-06-uncertain',
        failureCode: 'EXECUTION_UNCERTAIN',
        failureSummary: 'R7 recovery evidence fixture'
      });
      assert.ok(uncertain.decisionId);
      setup.governance.blockMission(setup.context, {
        missionId: setup.missionId,
        reason: 'stop evidence required',
        blockerType: 'run_recovery',
        decisionId: uncertain.decisionId,
        idempotencyKey: 'r7-06-block-recovery'
      });
      const evidenceMissing = capturedError(() =>
        setup.governance.resolveHumanDecision(setup.context, {
          missionId: setup.missionId,
          decisionId: uncertain.decisionId,
          outcome: 'approved',
          resolution: { action: 'retry' },
          idempotencyKey: 'r7-06-approve-without-evidence'
        })
      );
      assert.equal(evidenceMissing?.code, 'RECOVERY_EVIDENCE_REQUIRED');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'uncertain');
      setup.governance.resolveHumanDecision(setup.context, {
        missionId: setup.missionId,
        decisionId: uncertain.decisionId,
        outcome: 'approved',
        resolution: {
          stopped: true,
          workspacePreserved: true,
          evidence: 'R7 fixture confirmed stop'
        },
        idempotencyKey: 'r7-06-approve-with-evidence'
      });
      const resumed = setup.governance.resumeMission(setup.context, {
        missionId: setup.missionId,
        reason: 'stop evidence confirmed',
        idempotencyKey: 'r7-06-resume-with-evidence'
      });
      assert.equal(resumed.mission.state, 'running');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'uncertain');
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R7-06 cross-entry disposition, budget, historical replay and late-observation combinations preserve one current authority');
}

async function r8ManagedPreparationFailuresCloseOnlyCurrentClaims() {
  {
    const base = '2026-12-27T12:00:00.000Z';
    const time = createControllableClock(base);
    const setup = await createWorktreeFixture({
      name: 'scheduler-r8-01-prepared',
      clock: time.clock,
      workstreams: fixture => [
        workstream(fixture, 'A', {
          tools: ['read_file', 'write_file', 'create_artifact'],
          budget: {
            ...workstream(fixture, 'A').budget,
            cost_micros: 1000
          }
        }),
        workstream(fixture, 'B')
      ],
      planBuilder: (fixture, streams) => planV2(fixture, streams, {
        max_parallel: 1
      })
    });
    const createAutomation = () => {
      const scheduler = createMissionScheduler({
        ...setup, actor: 'r8-01-prepared'
      });
      const supervisor = createRunSupervisor({
        scheduler,
        worktreeManager: setup.manager,
        integrationManager: setup.integration,
        runRecoveryService: setup.recovery
      });
      return { scheduler, supervisor };
    };
    let automation = createAutomation();
    try {
      let firstError = null;
      for (const seconds of [0, 2, 31, 62, 93]) {
        if (seconds === 31) {
          automation.supervisor.stop();
          await automation.scheduler.waitForIdle();
          automation = createAutomation();
        }
        time.set(new Date(Date.parse(base) + seconds * 1000).toISOString());
        const { scan } = await automation.supervisor.runOnce({
          recover: seconds === 0 || seconds === 31
        });
        await automation.scheduler.waitForIdle();
        if (seconds === 0) firstError = scan.errors[0]?.error ?? null;

        const runA = row(setup, `SELECT r.state,d.status,r.lease_generation AS generation
          FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
          JOIN tasks t ON t.id=r.task_id WHERE t.workstream_key='A'`);
        const runB = row(setup, `SELECT r.state,d.status,r.lease_generation AS generation
          FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
          JOIN tasks t ON t.id=r.task_id WHERE t.workstream_key='B'`);
        assert.equal(runA.state, 'failed');
        assert.equal(runA.status, 'closed');
        assert.equal(runA.generation, 1);
        if (seconds >= 2) {
          assert.equal(runB.state, 'completed');
          assert.equal(runB.status, 'closed');
        }
      }
      assert.equal(firstError?.code, 'PERMISSION_DENIED');
      assert.deepEqual(firstError?.details?.tools, ['run_tests']);
      assert.equal(setup.adapterCounter.calls, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events e
        JOIN agent_runs r ON r.id=e.run_id JOIN tasks t ON t.id=r.task_id
        WHERE t.workstream_key='A' AND e.type='run.preflight_failed'`).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events e
        JOIN agent_runs r ON r.id=e.run_id JOIN tasks t ON t.id=r.task_id
        WHERE t.workstream_key='A' AND e.type='run.failure_policy_evaluated'`).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events e
        JOIN agent_runs r ON r.id=e.run_id JOIN tasks t ON t.id=r.task_id
        WHERE t.workstream_key='A' AND e.type='run.launch_requested'`).n, 0);
      const policy = row(setup, `SELECT e.payload_json FROM run_events e
        JOIN agent_runs r ON r.id=e.run_id JOIN tasks t ON t.id=r.task_id
        WHERE t.workstream_key='A' AND e.type='run.failure_policy_evaluated'`);
      const expectedDecision = JSON.parse(policy.payload_json).decisionId ? 1 : 0;
      assert.equal(row(setup, `SELECT count(*) AS n FROM human_decisions h
        JOIN agent_runs r ON r.id=h.run_id JOIN tasks t ON t.id=r.task_id
        WHERE t.workstream_key='A'
          AND json_extract(h.context_json,'$.kind')='run_failure_policy'`).n,
      expectedDecision);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ), null);
    } finally {
      automation.supervisor.stop();
      await automation.scheduler.waitForIdle().catch(() => {});
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r8-01-mission-slot-sources',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 1,
      maxParallel: 1,
      memory: true,
      workstreamOverrides: key => key === 'A'
        ? { tools: ['read_file', 'write_file', 'create_artifact'] } : {}
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: 'slot-a' }
      );
      const runB = await createR4QueuedRun(
        setup, setup.taskByKey('B'), { suffix: 'slot-b' }
      );
      const claimedA = await claimR4QueuedRun(setup, runA, {
        actor: 'worker', idempotencyKey: 'r8-01-claim-a'
      });
      assert.equal(claimedA.generation, 1);
      await assert.rejects(() => claimR4QueuedRun(setup, runB, {
        actor: 'worker', idempotencyKey: 'r8-01-claim-b-blocked'
      }), { code: 'MISSION_CONCURRENCY_LIMIT' });

      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const outsider = createTrustedMissionRunContext({
        actor: 'r8-01-outsider',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch']
      });
      const unauthorized = await capturedRejection(() => launcher.launch(
        outsider, {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-outsider'
        }
      ));
      assert.equal(unauthorized?.code, 'PERMISSION_DENIED');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'claimed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runA.runId).n, 0);

      const preparedFailure = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-authoritative'
        }
      ));
      assert.equal(preparedFailure?.code, 'PERMISSION_DENIED');
      assert.deepEqual(preparedFailure?.details?.tools, ['run_tests']);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'closed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runA.runId).n, 1);

      const claimedB = await claimR4QueuedRun(setup, runB, {
        actor: 'worker', idempotencyKey: 'r8-01-claim-b-after-close'
      });
      assert.equal(claimedB.generation, 1);
      const completedB = await launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r8-01-launch-b'
      });
      assert.equal(completedB.dispatchStatus, 'exited');
      assert.equal(counter.calls, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runA.runId).n, 1);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r8-01-atomic-close',
      workstreamKeys: ['A', 'B', 'C'],
      concurrencyLimit: 3,
      maxParallel: 3,
      memory: true,
      workstreamOverrides: () => ({
        tools: ['read_file', 'write_file', 'create_artifact']
      })
    });
    try {
      const runs = {};
      for (const key of ['A', 'B', 'C']) {
        runs[key] = await createR4ClaimedRun(
          setup, setup.taskByKey(key), { suffix: `atomic-${key}` }
        );
      }
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      const attemptRace = async (key, race) => {
        const run = runs[key];
        const repository = {
          ...setup.repository,
          recordPreflightFailure(input) {
            race(input);
            return setup.repository.recordPreflightFailure(input);
          }
        };
        const launcher = r7Launcher(setup, {
          repository, adapters: [adapter]
        });
        const failure = await capturedRejection(() => launcher.launch(
          r7WorkerContext(setup), {
            runId: run.runId,
            expectedGeneration: 1,
            idempotencyKey: `r8-01-race-${key}`
          }
        ));
        assert.equal(failure?.code, 'PERMISSION_DENIED');
        assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
          WHERE run_id=? AND type='run.preflight_failed'`, run.runId).n, 0);
        return run;
      };

      await attemptRace('A', input => {
        setup.repository.beginRunLaunch({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: input.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-race-permit'
        });
      });
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runs.A.runId).status, 'starting');
      assert.equal(row(setup, `SELECT state FROM agent_runs
        WHERE id=?`, runs.A.runId).state, 'dispatching');

      await attemptRace('B', input => {
        const current = setup.repository.getAgentRun({
          projectId: setup.projectId,
          missionId: setup.missionId,
          id: input.runId
        });
        setup.repository.cancelClaimedRun({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: input.runId,
          actor: 'worker',
          expectedVersion: current.version,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-race-cancel'
        });
      });
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runs.B.runId).status, 'closed');
      assert.equal(row(setup, `SELECT state FROM agent_runs
        WHERE id=?`, runs.B.runId).state, 'cancelled');

      await attemptRace('C', input => {
        setup.repository.releaseRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: input.runId,
          actor: 'worker',
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-race-release'
        });
        setup.repository.claimRunLease({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: input.runId,
          actor: 'worker',
          ttlSeconds: 300,
          idempotencyKey: 'r8-01-race-reclaim'
        });
      });
      const renewed = row(setup, `SELECT d.status,r.lease_generation AS generation
        FROM run_dispatches d JOIN agent_runs r ON r.id=d.run_id
        WHERE r.id=?`, runs.C.runId);
      assert.equal(renewed.status, 'claimed');
      assert.equal(renewed.generation, 2);

      const control = createDispatchControl({
        deadlineAt: Date.parse(setup.testClock.readIso()) + 60000
      });
      const controlledWorker = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch'],
        control
      });
      control.revoke();
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const stopped = await capturedRejection(() => launcher.launch(
        controlledWorker, {
          runId: runs.C.runId,
          expectedGeneration: 2,
          idempotencyKey: 'r8-01-revoked-control'
        }
      ));
      assert.equal(stopped?.code, 'SCHEDULER_DISPATCH_STOPPED');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runs.C.runId).status, 'claimed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runs.C.runId).n, 0);
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r8-01-reused-error-source',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2,
      memory: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'reused-source-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'reused-source-b' }
      );
      const shared = Object.freeze(Object.assign(
        new Error('shared trusted-layer failure'), { code: 'AUTH_FAILED' }
      ));
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => { throw shared; };
      const adapterLauncher = r7Launcher(setup, { adapters: [adapter] });
      const adapterFailure = await capturedRejection(() => adapterLauncher.launch(
        r7WorkerContext(setup), {
          runId: runA.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-adapter-shared-error'
        }
      ));
      assert.equal(adapterFailure, shared);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'closed');

      const authorizeLauncher = createMissionRunLauncher({
        repository: setup.repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        currentTime: () => setup.testClock.readIso(),
        authorize: () => { throw shared; }
      });
      const authorizeFailure = await capturedRejection(() => authorizeLauncher.launch(
        r7WorkerContext(setup), {
          runId: runB.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-authorize-shared-error'
        }
      ));
      assert.equal(authorizeFailure, shared);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'claimed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runB.runId).n, 0);
      adapter.preflight = () => { throw 'raw-adapter-failure'; };
      const rawLauncher = r7Launcher(setup, { adapters: [adapter] });
      const rawFailure = await capturedRejection(() => rawLauncher.launch(
        r7WorkerContext(setup), {
          runId: runB.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-adapter-raw-error'
        }
      ));
      assert.equal(rawFailure, 'raw-adapter-failure');
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runB.runId).status, 'closed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, runB.runId).n, 1);
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r8-01-close-reply-lost',
      workstreamKeys: ['A'],
      memory: true,
      workstreamOverrides: {
        A: { tools: ['read_file', 'write_file', 'create_artifact'] }
      }
    });
    try {
      const run = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'close-reply-lost' }
      );
      let replyLost = false;
      const repository = {
        ...setup.repository,
        recordPreflightFailure(input) {
          const receipt = setup.repository.recordPreflightFailure(input);
          if (!replyLost) {
            replyLost = true;
            throw new Error('r8-01 close reply lost after commit');
          }
          return receipt;
        }
      };
      const counter = { calls: 0, observations: [] };
      const adapter = createR4Adapter(setup, { counter });
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const failure = await capturedRejection(() => launcher.launch(
        r7WorkerContext(setup), {
          runId: run.runId,
          expectedGeneration: 1,
          idempotencyKey: 'r8-01-close-reply-lost'
        }
      ));
      assert.equal(failure?.code, 'PERMISSION_DENIED');
      assert.equal(replyLost, true);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, run.runId).status, 'closed');
      assert.equal(row(setup, `SELECT state FROM agent_runs
        WHERE id=?`, run.runId).state, 'failed');
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.preflight_failed'`, run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.failure_policy_evaluated'`,
      run.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE operation='preflight-failed'`).n, 1);
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R8-01 deterministic managed preparation failures close one current Attempt while authorization, stop, permit, cancel and generation changes remain authoritative');
}

async function r8RateLimitSettlementFailuresStayPerInvocation() {
  const base = async (name, runKeys) => {
    const setup = createR4LightFixture({
      name, workstreamKeys: runKeys, memory: true
    });
    const failures = new Map();
    const seen = new Map();
    const failing = new Set();
    setup.database.function('r8_fail_settlement', runId => {
      if (!failing.has(runId)) return 0;
      const count = failures.get(runId) ?? 0;
      if (count >= 3) return 0;
      failures.set(runId, count + 1);
      return 1;
    });
    setup.database.exec(`
      CREATE TABLE r8_settlement_missing(
        bad TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER r8_settlement_trip
      AFTER INSERT ON run_events
      WHEN NEW.type='scheduler.provider_rate_limit'
        AND r8_fail_settlement(NEW.run_id)=1
      BEGIN
        INSERT INTO r8_settlement_missing VALUES ('missing');
      END;
    `);
    const repository = {
      ...setup.repository,
      deferRateLimitedRun(input, observation) {
        const facts = readProviderRateLimitObservation(observation);
        assert.ok(facts?.invocationId);
        const list = seen.get(input.runId) ?? [];
        list.push(facts.invocationId);
        seen.set(input.runId, list);
        return setup.repository.deferRateLimitedRun(input, observation);
      }
    };
    const counter = { calls: 0, observations: [] };
    const adapter = createR4Adapter(setup, { counter });
    let preflightCalls = 0;
    adapter.preflight = () => {
      preflightCalls += 1;
      throw createRuntimeError('RATE_LIMITED', `${name} preflight`);
    };
    const launcher = r7Launcher(setup, {
      repository, adapters: [adapter]
    });
    const attempt = async (run, key) => {
      let outcome = await launcher.launch(r7WorkerContext(setup), {
        runId: run.runId,
        expectedGeneration: 1,
        idempotencyKey: key
      }).catch(error => error);
      for (let retry = 0; retry < 2
        && outcome?.code === 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
        && typeof outcome.retrySettlement === 'function'; retry += 1) {
        outcome = await outcome.retrySettlement().catch(error => error);
      }
      return outcome;
    };
    const status = runId => launcher.status(
      r7WorkerContext(setup, ['status']), { runId }
    );
    return {
      setup, failures, failing, seen, counter, launcher, attempt, status,
      preflightCalls: () => preflightCalls
    };
  };

  {
    const lane = await base('r8-02-success-peer', ['A', 'B']);
    const { setup } = lane;
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'success-peer-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'success-peer-b' }
      );
      lane.failing.add(runA.runId);
      const failedA = await lane.attempt(runA, 'r8-02-a-failed');
      assert.equal(failedA?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED');
      const succeededB = await lane.attempt(runB, 'r8-02-b-success');
      assert.equal(succeededB.rateLimited, true);
      assert.equal(succeededB.queued, true);
      const uuidA = lane.seen.get(runA.runId)[0];
      const uuidB = lane.seen.get(runB.runId)[0];
      assert.notEqual(uuidA, uuidB);
      assert.deepEqual(new Set(lane.seen.get(runA.runId)), new Set([uuidA]));
      assert.deepEqual(new Set(lane.seen.get(runB.runId)), new Set([uuidB]));
      const failuresA = lane.status(runA.runId).rateLimitSettlementFailures;
      assert.equal(failuresA.length, 1);
      assert.equal(failuresA[0].invocationId, uuidA);
      assert.equal(failuresA[0].attempts, 3);
      assert.equal(failuresA[0].terminal, true);
      assert.deepEqual(
        lane.status(runB.runId).rateLimitSettlementFailures, []
      );
      assert.equal(lane.preflightCalls(), 2);
      assert.equal(lane.counter.calls, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE operation='rate-limit-defer' AND run_id=?`, runA.runId).n, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
      runA.runId).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const lane = await base('r8-02-failure-peer', ['A', 'B']);
    const { setup } = lane;
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'failure-peer-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'failure-peer-b' }
      );
      lane.failing.add(runA.runId);
      lane.failing.add(runB.runId);
      await lane.attempt(runA, 'r8-02-failing-a');
      await lane.attempt(runB, 'r8-02-failing-b');
      const failuresA = lane.status(runA.runId).rateLimitSettlementFailures;
      const failuresB = lane.status(runB.runId).rateLimitSettlementFailures;
      assert.equal(failuresA.length, 1);
      assert.equal(failuresB.length, 1);
      assert.notEqual(failuresA[0].invocationId, failuresB[0].invocationId);
      assert.equal(failuresA[0].invocationId, lane.seen.get(runA.runId)[0]);
      assert.equal(failuresB[0].invocationId, lane.seen.get(runB.runId)[0]);
      assert.deepEqual(
        [failuresA[0].attempts, failuresB[0].attempts], [3, 3]
      );
      assert.deepEqual(
        [failuresA[0].terminal, failuresB[0].terminal], [true, true]
      );
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      ), null);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE operation='rate-limit-defer'`).n, 0);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const lane = await base('r8-02-same-run', ['A']);
    const { setup } = lane;
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'same-run-a' }
      );
      lane.failing.add(runA.runId);
      await lane.attempt(runA, 'r8-02-same-one');
      lane.failures.clear();
      await lane.attempt(runA, 'r8-02-same-two');
      const failures = lane.status(runA.runId).rateLimitSettlementFailures;
      assert.equal(failures.length, 2);
      assert.equal(new Set(failures.map(item => item.invocationId)).size, 2);
      assert.deepEqual(
        failures.map(item => item.attempts).sort(), [3, 3]
      );
      assert.ok(failures.every(item => item.terminal === true));
      assert.equal(lane.seen.get(runA.runId).length, 6);
      assert.equal(new Set(lane.seen.get(runA.runId)).size, 2);
      assert.equal(lane.preflightCalls(), 2);
    } finally {
      await setup.cleanup();
    }
  }

  {
    const lane = await base('r8-02-detached-peer', ['A', 'B']);
    const { setup } = lane;
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'detached-peer-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'detached-peer-b' }
      );
      lane.failing.add(runA.runId);
      await lane.attempt(runA, 'r8-02-detached-a');
      const uuidA = lane.seen.get(runA.runId)[0];
      await releaseClaimed(setup, runA.runId, 1, 'r8-02-detached-release');
      const reclaimed = await claimR4QueuedRun(setup, runA, {
        actor: 'worker', idempotencyKey: 'r8-02-detached-reclaim'
      });
      assert.equal(reclaimed.generation, 2);
      await lane.attempt(runB, 'r8-02-detached-b-success');
      const viewA = lane.status(runA.runId);
      assert.equal(viewA.rateLimitSettlementFailure, null);
      assert.equal(viewA.rateLimitSettlementFailures.length, 1);
      assert.equal(viewA.rateLimitSettlementFailures[0].invocationId, uuidA);
      assert.equal(viewA.rateLimitSettlementFailures[0].generation, 1);
      assert.equal(viewA.rateLimitSettlementFailures[0].attempts, 3);
      assert.equal(viewA.rateLimitSettlementFailures[0].terminal, true);
      assert.equal(
        readProviderRateLimitState(setup.database, setup.identity.provider)
          ?.status, 'exhausted'
      );
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
      runA.runId).n, 0);
      assert.equal(lane.preflightCalls(), 2);
      assert.equal(lane.counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R8-02 rate-limit settlement failures keep one trusted UUID per actual invocation, survive peer success and remain visible after generation changes');
}

async function r8PublicReplayIsConsistentAfterSettlementRetries() {
  const modes = ['normal', 'commit-rollback', 'reply-lost'];
  for (const mode of modes) {
    const setup = createR4LightFixture({
      name: `r8-03-manual-${mode}`, workstreamKeys: ['A'], memory: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: `manual-${mode}` }
      );
      const counter = { calls: 0, observations: [] };
      const entered = gate();
      const release = Promise.withResolvers();
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        if (preflightCalls === 1) {
          entered.open();
          return release.promise;
        }
      };
      if (mode === 'commit-rollback') {
        let failOnce = true;
        setup.database.function('r8_03_fail_once', () => {
          if (!failOnce) return 0;
          failOnce = false;
          return 1;
        });
        setup.database.exec(`
          CREATE TABLE r8_03_missing(
            bad TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
          );
          CREATE TRIGGER r8_03_trip AFTER INSERT ON run_events
          WHEN NEW.type='scheduler.provider_rate_limit'
            AND r8_03_fail_once()=1
          BEGIN INSERT INTO r8_03_missing VALUES ('missing'); END;
        `);
      }
      const publicKey = `r8-03-public-${mode}`;
      let lost = false;
      let invocationId = null;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          if (input.idempotencyKey === publicKey) {
            invocationId = readProviderRateLimitObservation(observation)
              ?.invocationId ?? null;
          }
          const result = setup.repository.deferRateLimitedRun(
            input, observation
          );
          if (mode === 'reply-lost' && input.idempotencyKey === publicKey
              && !lost) {
            lost = true;
            throw new Error('r8-03 reply lost after commit');
          }
          return result;
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const first = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      }).catch(error => error);
      await withDeadline(entered.promise, `R8-03 ${mode} Adapter entry`, 5000);
      const winner = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      });
      assert.equal(winner.dispatchStatus, 'exited');
      release.reject(createRuntimeError('RATE_LIMITED', `r8-03 ${mode}`));
      let settled = await first;
      if (settled?.code === 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED') {
        settled = await settled.retrySettlement();
      }
      assert.equal(settled.processStatus, 'starting');
      assert.equal(settled.replayed, true);
      assert.equal(settled.launchGranted, false);
      assert.equal(settled.rateLimited, undefined);
      assert.ok(invocationId);
      const publicCommand = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: publicKey
      });
      assert.equal(publicCommand.operation, 'launch');
      const internal = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: `internal:rate-limit-defer:${invocationId}`
      });
      assert.equal(internal.operation, 'rate-limit-defer');
      assert.equal(internal.receipt.requestGeneration, 1);
      const beforeReplay = row(setup, `SELECT count(*) AS n FROM execution_commands`);
      const replay = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      });
      assert.equal(replay.processStatus, settled.processStatus);
      assert.equal(replay.replayed, true);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands`).n,
        beforeReplay.n);
      assert.equal(preflightCalls, 2);
      assert.equal(counter.calls, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE operation='launch'`).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE operation='rate-limit-defer'`).n, 1);
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      )?.status, 'exhausted');
    } finally {
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r8-03-same-key-rate-limit-peers',
      workstreamKeys: ['A'],
      memory: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'same-key-peers' }
      );
      const counter = { calls: 0, observations: [] };
      const firstEntered = gate();
      const secondEntered = gate();
      const firstResult = Promise.withResolvers();
      const secondResult = Promise.withResolvers();
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        if (preflightCalls === 1) {
          firstEntered.open();
          return firstResult.promise;
        }
        secondEntered.open();
        return secondResult.promise;
      };
      const publicKey = 'r8-03-shared-rate-limit-public';
      const invocationIds = [];
      let failSecondOnce = false;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          const facts = readProviderRateLimitObservation(observation);
          assert.ok(facts?.invocationId);
          if (invocationIds.length === 0) {
            invocationIds.push(facts.invocationId);
          } else if (facts.invocationId !== invocationIds[0]) {
            if (!invocationIds.includes(facts.invocationId)) {
              invocationIds.push(facts.invocationId);
            }
            if (!failSecondOnce) {
              failSecondOnce = true;
              throw new Error('r8-03 second peer transient settlement failure');
            }
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const first = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      });
      await withDeadline(firstEntered.promise, 'R8-03 first peer entry', 5000);
      const second = launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      }).catch(error => error);
      await withDeadline(secondEntered.promise, 'R8-03 second peer entry', 5000);
      firstResult.reject(createRuntimeError('RATE_LIMITED', 'first peer'));
      const publicWinner = await first;
      assert.equal(publicWinner.rateLimited, true);
      assert.equal(publicWinner.queued, true);
      assert.equal(publicWinner.replayed, false);
      secondResult.reject(createRuntimeError('RATE_LIMITED', 'second peer'));
      const failedSecond = await second;
      assert.equal(
        failedSecond?.code, 'PROVIDER_RATE_LIMIT_SETTLEMENT_FAILED'
      );
      const settledSecond = await failedSecond.retrySettlement();
      assert.equal(settledSecond.rateLimited, true);
      assert.equal(settledSecond.queued, true);
      assert.equal(settledSecond.replayed, true);
      assert.equal(settledSecond.dispatchStatus, publicWinner.dispatchStatus);
      assert.equal(settledSecond.rateLimit?.revision,
        publicWinner.rateLimit?.revision);
      assert.equal(invocationIds.length, 2);
      assert.notEqual(invocationIds[0], invocationIds[1]);
      const publicReceipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: publicKey
      });
      assert.equal(publicReceipt.operation, 'rate-limit-defer');
      assert.equal(
        publicReceipt.receipt.preflightInvocationId, invocationIds[0]
      );
      const internalReceipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: `internal:rate-limit-defer:${invocationIds[1]}`
      });
      assert.equal(internalReceipt.operation, 'rate-limit-defer');
      assert.equal(
        internalReceipt.receipt.preflightInvocationId, invocationIds[1]
      );
      assert.deepEqual(
        launcher.status(r7WorkerContext(setup, ['status']), {
          runId: runA.runId
        }).rateLimitSettlementFailures,
        []
      );
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      )?.revision, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, runA.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
      runA.runId).n, 1);
      assert.equal(preflightCalls, 2);
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }

  for (const mode of modes) {
    const setup = createR4LightFixture({
      name: `r8-03-auto-${mode}`,
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2,
      memory: true
    });
    try {
      const runA = await createR4QueuedRun(
        setup, setup.taskByKey('A'), { suffix: `auto-${mode}-a` }
      );
      await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: `auto-${mode}-b` }
      );
      const counter = { calls: 0, observations: [] };
      const entered = gate();
      const release = Promise.withResolvers();
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        if (preflightCalls === 1) {
          entered.open();
          return release.promise;
        }
      };
      if (mode === 'commit-rollback') {
        let failOnce = true;
        setup.database.function('r8_03_auto_fail_once', () => {
          if (!failOnce) return 0;
          failOnce = false;
          return 1;
        });
        setup.database.exec(`
          CREATE TABLE r8_03_auto_missing(
            bad TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
          );
          CREATE TRIGGER r8_03_auto_trip AFTER INSERT ON run_events
          WHEN NEW.type='scheduler.provider_rate_limit'
            AND r8_03_auto_fail_once()=1
          BEGIN INSERT INTO r8_03_auto_missing VALUES ('missing'); END;
        `);
      }
      let lost = false;
      let invocationId = null;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          const facts = readProviderRateLimitObservation(observation);
          assert.ok(facts?.invocationId);
          invocationId = facts.invocationId;
          const result = setup.repository.deferRateLimitedRun(
            input, observation
          );
          if (mode === 'reply-lost' && !lost) {
            lost = true;
            throw new Error('r8-03 auto reply lost after commit');
          }
          return result;
        }
      };
      const launcher = createMissionRunLauncher({
        repository,
        runtimeMatrix: setup.runtimeMatrix,
        adapters: [adapter],
        currentTime: () => setup.testClock.readIso(),
        rateLimitPolicy: {
          baseDelaySeconds: 1, maxDelaySeconds: 1, maxAttempts: 1
        }
      });
      const createScheduler = () => createMissionScheduler({
        repository,
        lifecycle: setup.lifecycle,
        launcher,
        clock: setup.clock,
        actor: 'r8-03-auto'
      });
      const left = createScheduler();
      const right = createScheduler();
      const leftScan = await left.scanOnce();
      await withDeadline(entered.promise, `R8-03 auto ${mode} entry`, 5000);
      const rightScan = await right.scanOnce();
      await right.waitForIdle();
      release.reject(createRuntimeError('RATE_LIMITED', `r8-03 auto ${mode}`));
      await left.waitForIdle();
      await new Promise(resolve => setImmediate(resolve));
      const summary = scan => ({
        completed: scan.completedLaunches.map(item => item.action),
        limited: scan.rateLimited.map(item => item.action),
        errors: scan.errors.map(item => item.error?.code)
      });
      assert.deepEqual(summary(leftScan).completed, ['launch_settled']);
      assert.deepEqual(summary(leftScan).limited, []);
      assert.deepEqual(summary(leftScan).errors, []);
      assert.deepEqual(summary(rightScan).completed, ['launch_settled']);
      assert.deepEqual(summary(rightScan).limited, []);
      assert.deepEqual(summary(rightScan).errors, []);
      assert.ok(invocationId);
      assert.equal(setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'r8-03-auto',
        idempotencyKey: `internal:rate-limit-defer:${invocationId}`
      }).operation, 'rate-limit-defer');
      assert.equal(counter.calls, 1);
      assert.equal(preflightCalls, 2);
      assert.equal(row(setup, `SELECT status FROM run_dispatches
        WHERE run_id=?`, runA.runId).status, 'exited');
      assert.equal(readProviderRateLimitState(
        setup.database, setup.identity.provider
      )?.status, 'exhausted');
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R8-03 first settlement, rollback retry, lost-reply retry and automatic scans expose one public winner while preserving the private rate-limit settlement');
}

async function r8CrossCycleRollbackPreservesNewCycleAndApproval() {
  {
    const setup = createR4LightFixture({
      name: 'r8-04-cross-cycle',
      workstreamKeys: ['A', 'B'],
      concurrencyLimit: 2,
      maxParallel: 2
    });
    let reopened = null;
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'cross-a' }
      );
      const runB = await createR4ClaimedRun(
        setup, setup.taskByKey('B'), { suffix: 'cross-b' }
      );
      const counter = { calls: 0, observations: [] };
      const entered = gate();
      const delayed = Promise.withResolvers();
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        if (preflightCalls === 1) {
          entered.open();
          return delayed.promise;
        }
        throw createRuntimeError('RATE_LIMITED', `r8-04 preflight ${preflightCalls}`);
      };
      let failNext = false;
      setup.database.function('r8_04_fail_next', () => {
        if (!failNext) return 0;
        failNext = false;
        return 1;
      });
      setup.database.exec(`
        CREATE TABLE r8_04_missing(
          bad TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TRIGGER r8_04_trip AFTER INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
          AND r8_04_fail_next()=1
        BEGIN INSERT INTO r8_04_missing VALUES ('missing'); END;
      `);
      const publicKey = 'r8-04-original-public';
      let capturedInput = null;
      let capturedObservation = null;
      let capturedInvocationId = null;
      const repository = {
        ...setup.repository,
        deferRateLimitedRun(input, observation) {
          if (input.idempotencyKey === publicKey) {
            capturedInput = input;
            capturedObservation = observation;
            capturedInvocationId = readProviderRateLimitObservation(observation)
              ?.invocationId ?? null;
          }
          return setup.repository.deferRateLimitedRun(input, observation);
        }
      };
      const launcher = r7Launcher(setup, {
        repository, adapters: [adapter]
      });
      const control = createDispatchControl({
        deadlineAt: Date.parse(setup.testClock.readIso()) + 60000
      });
      const originalContext = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch', 'status'],
        control
      });
      const original = launcher.launch(originalContext, {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      }).then(value => ({ value }), error => ({ error }));
      await withDeadline(entered.promise, 'R8-04 original Adapter entry', 5000);

      control.revoke();
      setup.repository.releaseRunLease({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: runA.runId,
        actor: 'worker',
        expectedGeneration: 1,
        idempotencyKey: publicKey
      });
      const reclaimedA = await claimR4QueuedRun(setup, runA, {
        actor: 'worker', idempotencyKey: 'r8-04-reclaim-a'
      });
      assert.equal(reclaimedA.generation, 2);
      const stopped = await withDeadline(
        original, 'R8-04 stopped original caller', 5000
      );
      assert.equal(stopped.error?.code, 'SCHEDULER_DISPATCH_STOPPED');
      assert.equal(setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: publicKey
      }).operation, 'release');

      const bLimit = await launcher.launch(r7WorkerContext(setup), {
        runId: runB.runId,
        expectedGeneration: 1,
        idempotencyKey: 'r8-04-b-limit'
      });
      assert.equal(bLimit.rateLimited, true);
      const firstLimit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(firstLimit.revision, 1);
      assert.equal(firstLimit.status, 'exhausted');
      assert.ok(firstLimit.decisionId);
      approveProviderRecovery(
        setup, firstLimit.decisionId, 'r8-04-approve-b'
      );
      const reclaimedB = await claimR4QueuedRun(setup, runB, {
        actor: 'worker', idempotencyKey: 'r8-04-reclaim-b-clear'
      });
      assert.equal(reclaimedB.generation, 2);
      const cleared = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(cleared.status, 'cleared');
      assert.equal(cleared.revision, 2);

      const aNewCycle = await launcher.launch(r7WorkerContext(setup), {
        runId: runA.runId,
        expectedGeneration: 2,
        idempotencyKey: 'r8-04-a-new-cycle'
      });
      assert.equal(aNewCycle.rateLimited, true);
      assert.equal(aNewCycle.dispatchStatus, 'queued');
      const newLimit = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(newLimit.revision, 3);
      assert.equal(newLimit.status, 'exhausted');
      assert.ok(newLimit.decisionId);
      assert.notEqual(newLimit.decisionId, firstLimit.decisionId);
      approveProviderRecovery(
        setup, newLimit.decisionId, 'r8-04-approve-new-cycle'
      );
      const approvedBeforeLate = providerRecoveryView(setup);
      assert.deepEqual(approvedBeforeLate.effectiveIds, [newLimit.decisionId]);
      assert.deepEqual(approvedBeforeLate.pendingIds, []);
      const beforeLateA = row(setup, `SELECT r.version,r.state,
          r.lease_generation AS generation,d.status
        FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
        WHERE r.id=?`, runA.runId);
      assert.equal(beforeLateA.state, 'dispatching');
      assert.equal(beforeLateA.generation, 2);
      assert.equal(beforeLateA.status, 'queued');

      failNext = true;
      delayed.reject(createRuntimeError('RATE_LIMITED', 'r8-04 late original'));
      await waitForCondition(() => Boolean(capturedInvocationId)
          && row(setup, `SELECT count(*) AS n FROM execution_commands
            WHERE operation='rate-limit-defer'
              AND command_key=?`,
          `internal:rate-limit-defer:${capturedInvocationId}`).n === 1
          && row(setup, `SELECT count(*) AS n FROM run_events
            WHERE run_id=? AND type='run.provider_rate_limit_observed'
              AND json_extract(payload_json,'$.generation')=1`,
          runA.runId).n === 1,
      'R8-04 stale observation settlement', 10000);

      const internalReceipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: `internal:rate-limit-defer:${capturedInvocationId}`
      });
      assert.equal(internalReceipt.operation, 'rate-limit-defer');
      assert.equal(
        internalReceipt.receipt.preflightInvocationId, capturedInvocationId
      );
      assert.equal(internalReceipt.receipt.requestGeneration, 1);
      assert.equal(internalReceipt.receipt.generation, 2);
      assert.equal(setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: publicKey
      }).operation, 'release');
      const afterLateA = row(setup, `SELECT r.version,r.state,
          r.lease_generation AS generation,d.status
        FROM agent_runs r JOIN run_dispatches d ON d.run_id=r.id
        WHERE r.id=?`, runA.runId);
      assert.deepEqual(afterLateA, beforeLateA);
      const stateAfterLate = readProviderRateLimitState(
        setup.database, setup.identity.provider
      );
      assert.equal(stateAfterLate.revision, 3);
      assert.equal(stateAfterLate.status, 'exhausted');
      assert.equal(stateAfterLate.decisionId, newLimit.decisionId);
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds, [newLimit.decisionId]
      );
      assert.equal(row(setup, `SELECT count(*) AS n FROM execution_commands
        WHERE operation='launch'`).n, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'
          AND json_extract(payload_json,'$.generation')=1`, runA.runId).n, 0);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'
          AND json_extract(payload_json,'$.generation')=2`, runA.runId).n, 1);
      assert.equal(preflightCalls, 3);
      assert.equal(counter.calls, 0);

      reopened = new DatabaseSync(setup.databaseFile);
      const reopenedRepository = createRepository({
        database: reopened,
        clock: setup.clock,
        runtimeMatrix: setup.runtimeMatrix
      });
      const durable = reopenedRepository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: `internal:rate-limit-defer:${capturedInvocationId}`
      });
      assert.equal(durable.operation, 'rate-limit-defer');
      assert.equal(durable.receipt.preflightInvocationId, capturedInvocationId);
      const providerBeforeReplay = providerRateLimitSnapshot(setup);
      const versionBeforeReplay = afterLateA.version;
      const replayed = reopenedRepository.deferRateLimitedRun(
        capturedInput, capturedObservation
      );
      assert.equal(replayed.replayed, true);
      assert.equal(replayed.preflightInvocationId, capturedInvocationId);
      assert.equal(row(setup, `SELECT version FROM agent_runs WHERE id=?`,
        runA.runId).version, versionBeforeReplay);
      assert.deepEqual(providerRateLimitSnapshot(setup), providerBeforeReplay);
      assert.deepEqual(
        providerRecoveryView(setup).effectiveIds, [newLimit.decisionId]
      );
      assert.equal(preflightCalls, 3);
      assert.equal(counter.calls, 0);
    } finally {
      reopened?.close();
      await setup.cleanup();
    }
  }

  {
    const setup = createR4LightFixture({
      name: 'r8-04-same-cycle-control',
      workstreamKeys: ['A'],
      memory: true
    });
    try {
      const runA = await createR4ClaimedRun(
        setup, setup.taskByKey('A'), { suffix: 'same-cycle-a' }
      );
      const counter = { calls: 0, observations: [] };
      const entered = gate();
      const delayed = Promise.withResolvers();
      let preflightCalls = 0;
      const adapter = createR4Adapter(setup, { counter });
      adapter.preflight = () => {
        preflightCalls += 1;
        if (preflightCalls === 1) {
          entered.open();
          return delayed.promise;
        }
        throw createRuntimeError('RATE_LIMITED', 'r8-04 unexpected replay');
      };
      let failOnce = true;
      setup.database.function('r8_04_same_cycle_fail', () => {
        if (!failOnce) return 0;
        failOnce = false;
        return 1;
      });
      setup.database.exec(`
        CREATE TABLE r8_04_same_cycle_missing(
          bad TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TRIGGER r8_04_same_cycle_trip AFTER INSERT ON run_events
        WHEN NEW.type='scheduler.provider_rate_limit'
          AND r8_04_same_cycle_fail()=1
        BEGIN INSERT INTO r8_04_same_cycle_missing VALUES ('missing'); END;
      `);
      const publicKey = 'r8-04-same-cycle-public';
      const launcher = r7Launcher(setup, { adapters: [adapter] });
      const control = createDispatchControl({
        deadlineAt: Date.parse(setup.testClock.readIso()) + 60000
      });
      const context = createTrustedMissionRunContext({
        actor: 'worker',
        projectId: setup.projectId,
        missionId: setup.missionId,
        role: 'worker',
        actions: ['launch'],
        control
      });
      const original = launcher.launch(context, {
        runId: runA.runId,
        expectedGeneration: 1,
        idempotencyKey: publicKey
      }).then(value => ({ value }), error => ({ error }));
      await withDeadline(entered.promise, 'R8-04 same-cycle entry', 5000);
      control.revoke();
      const stopped = await withDeadline(
        original, 'R8-04 same-cycle stopped caller', 5000
      );
      assert.equal(stopped.error?.code, 'SCHEDULER_DISPATCH_STOPPED');
      delayed.reject(createRuntimeError('RATE_LIMITED', 'r8-04 same-cycle'));
      await waitForCondition(() => readProviderRateLimitState(
        setup.database, setup.identity.provider
      )?.revision === 1
          && row(setup, `SELECT status FROM run_dispatches
            WHERE run_id=?`, runA.runId).status === 'queued',
      'R8-04 same-cycle settlement', 10000);
      const receipt = setup.repository.getExecutionCommandReceipt({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'worker',
        idempotencyKey: publicKey
      });
      assert.equal(receipt.operation, 'rate-limit-defer');
      assert.equal(receipt.receipt.requestGeneration, 1);
      assert.equal(receipt.receipt.generation, 1);
      assert.equal(row(setup, `SELECT lease_generation AS generation
        FROM agent_runs WHERE id=?`, runA.runId).generation, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.rate_limited'`, runA.runId).n, 1);
      assert.equal(row(setup, `SELECT count(*) AS n FROM run_events
        WHERE run_id=? AND type='run.provider_rate_limit_observed'`,
      runA.runId).n, 0);
      assert.equal(providerRecoveryView(setup).pendingIds.length, 1);
      assert.equal(preflightCalls, 1);
      assert.equal(counter.calls, 0);
    } finally {
      await setup.cleanup();
    }
  }
  console.log('ok: R8-04 an old-cycle observation survives rollback, stop, generation and key competition without releasing the new claim, consuming the new approval or replaying execution; the uncleared-cycle control still requeues normally');
}

const schedulerCases = new Map([
  ['d01', d01aConcurrencyRegression],
  ['d02-state', d02StateOccupancyAndRetirement],
  ['d02-race', d02IndependentConnectionRace],
  ['d02-retry', d02RetryKeepsConcurrencyLimits],
  ['d03', d03DependencyDrivenProgress],
  ['d04', d04RateLimitBackoffAndManualRecovery],
  ['d04-lease', d04LeaseOwnershipAndStopBoundary],
  ['d04-race', d04RateLimitRaceAndCommitRecovery],
  ['d04-preflight-dedupe', d04ClaimedPreflightDedupeAcrossRenewal],
  ['d03-controls', d03FailureIsolationAndControlBoundaries],
  ['d03-startup', d03StartupRecoveryOrderAndDedupe],
  ['d03-async', d03AsyncGuardsAndStopBoundary],
  ['d03-predecessor-preflight', d03PredecessorInvalidatedDuringPreflight],
  ['d03-wake', d03WakeDuringRecoveryAndStopTimers],
  ['r1-01', r1LaunchFinalGuardsAcrossAsyncWaits],
  ['r1-02', r1PreflightDeadlineFailureAndDrain],
  ['r1-03', r1ProviderRateLimitRecoveryAndConcurrency],
  ['r1-04', r1EntrySelectionRules],
  ['r2-01', r2RetryHardLimits],
  ['r2-02', r2ProviderRateLimitCycleFence],
  ['r2-03', r2RecoveryEligibilityAcrossApprovalAndConsumption],
  ['r3-01', r3RetryLimitsAreHardConditions],
  ['r3-02', r3BudgetIsRecheckedAtEveryLaunchBoundary],
  ['r3-03', r3RecoveryApprovalCannotSurviveWaitingTransition],
  ['r3-04', r3ClaimedLauncherConsumesRecoveryAtProviderBoundary],
  ['r4-01', r4CommandConflictPrecedesEffects],
  ['r4-02', r4MidWaitApprovalIsConsumedBeforeNextAction],
  ['r4-03', r4CombinedIdempotencyAndRecoveryBoundaries],
  ['r5-01', r5WaitingLaunchCannotReuseAnotherCallersStage],
  ['r5-01-auto', r5AutomaticAndManualLaunchShareOneClaimedBoundary],
  ['r5-02', r5PreflightRateLimitSettlementSurvivesLaterKeyCollision],
  ['r5-03', r5StartedPreflightLimitIsReconciledBeforeLaunchReplay],
  ['r6-01', r6AdapterLimitSettlementIsIndependentOfWait],
  ['r6-02', r6SuccessfulClearUsesExecutionAdmissionEvidence],
  ['r6-03', r6RateLimitRecoveryBindsEffectiveWaitingTransitions],
  ['r6-auto-retry', r6SupervisorRetriesObservedSettlementWithoutAdapterReplay],
  ['r7-01-budget', r7BudgetPrecedesSlotsAndProvider],
  ['r7-02-disposition', r7ProviderDispositionChainAndRecovery],
  ['r7-03-audit', r7AuditIdentityAndFailureBoundaries],
  ['r7-04-owner', r7SettlementOwnershipAndBoundedRetry],
  ['r7-05-guards', r7SynchronousActionGuardsAndRequeueRecheck],
  ['r7-06-cross', r7CrossEntryCompositionAndSelfReview],
  ['r8-01-preparation', r8ManagedPreparationFailuresCloseOnlyCurrentClaims],
  ['r8-02-isolation', r8RateLimitSettlementFailuresStayPerInvocation],
  ['r8-03-replay', r8PublicReplayIsConsistentAfterSettlementRetries],
  ['r8-04-cross', r8CrossCycleRollbackPreservesNewCycleAndApproval]
]);

function developerCaseSelection(argv) {
  if (argv.length === 0) return null;
  if (argv.length === 1 && argv[0].startsWith('--case=')) {
    const name = argv[0].slice('--case='.length);
    if (!name) throw new Error('developer case selector cannot be empty');
    if (!schedulerCases.has(name)) {
      throw new Error(`unknown developer case: ${name}`);
    }
    return name;
  }
  throw new Error('S46 accepts only --case=<registered-case> for direct developer debugging');
}

if (Object.hasOwn(process.env, 'MINIMAP_SCHEDULER_TEST_CASE')) {
  throw new Error(
    'MINIMAP_SCHEDULER_TEST_CASE is retired; registered runs always execute every S46 case'
  );
}
const selectedCase = developerCaseSelection(process.argv.slice(2));
for (const [name, run] of schedulerCases) {
  if (selectedCase === null || selectedCase === name) await run();
}
