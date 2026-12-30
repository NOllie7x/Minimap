import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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
import { createTrustedMissionRunContext } from '../server/mission-run-launcher.js';
import { createRepository } from '../server/repository.js';
import {
  createMissionGovernanceService, createTrustedMissionContext
} from '../server/mission-governance-service.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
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
  supervisorOptions = {}
} = {}) {
  const scheduler = createMissionScheduler({
    repository: setup.repository,
    lifecycle: setup.lifecycle,
    launcher: setup.launcher,
    clock: setup.clock,
    actor,
    leaseTtlSeconds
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

async function createProviderBQueuedRun(setup, {
  identity = fixtureIdentity({
    provider: 'fixture-b',
    runtime: 'fixture-runtime-b'
  }),
  suffix = 'provider_b',
  prefix = 'FBPROV'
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
    concurrencyLimit: 1,
    budget: {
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
  const streams = [workstream(setupForPlan, 'A')];
  const submitted = governance.submitPlanDraft(missionContext, {
    missionId,
    schemaVersion: 2,
    plan: planV2(setupForPlan, streams, { max_parallel: 1 }),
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
  const task = repository.listMissionTasks(projectId, missionId)[0];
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
    workerContext,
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

const selectedCase = process.env.MINIMAP_SCHEDULER_TEST_CASE || null;
const selected = name => selectedCase === null || selectedCase === name;
if (selected('d01')) await d01aConcurrencyRegression();
if (selected('d02-state')) await d02StateOccupancyAndRetirement();
if (selected('d02-race')) await d02IndependentConnectionRace();
if (selected('d02-retry')) await d02RetryKeepsConcurrencyLimits();
if (selected('d03')) await d03DependencyDrivenProgress();
if (selected('d04')) await d04RateLimitBackoffAndManualRecovery();
if (selected('d04-lease')) await d04LeaseOwnershipAndStopBoundary();
if (selected('d04-race')) await d04RateLimitRaceAndCommitRecovery();
if (selected('d04-preflight-dedupe')) {
  await d04ClaimedPreflightDedupeAcrossRenewal();
}
if (selected('d03-controls')) await d03FailureIsolationAndControlBoundaries();
if (selected('d03-startup')) await d03StartupRecoveryOrderAndDedupe();
if (selected('d03-async')) await d03AsyncGuardsAndStopBoundary();
if (selected('d03-predecessor-preflight')) {
  await d03PredecessorInvalidatedDuringPreflight();
}
if (selected('d03-wake')) await d03WakeDuringRecoveryAndStopTimers();
