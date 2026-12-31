import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createIntegrationManager } from '../server/integration-manager.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import {
  createMissionRunLifecycleService
} from '../server/mission-run-lifecycle-service.js';
import { createRepository } from '../server/repository.js';
import { runRequiresDependencyProof } from '../server/run-lifecycle-policy.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
import {
  createWorktreeFixture, gitRun, workstream
} from './worktree-test-fixture.mjs';

const selected = new Set(process.argv.slice(2));

function one(setup, query, ...params) {
  return setup.database.prepare(query).get(...params);
}

function git(setup, cwd, ...args) {
  return gitRun(setup.gitExecutable, args, cwd).stdout.trim();
}

function params(setup, key) {
  return {
    actor: 'owner',
    projectId: setup.projectId,
    missionId: setup.missionId,
    idempotencyKey: key
  };
}

function check(key, kind, source = 'process.exit(0)') {
  return {
    key,
    kind,
    executable: process.execPath,
    args: ['-e', source],
    timeoutMs: 15000
  };
}

const stepChecks = [check('fourth-step', 'test')];
const finalChecks = [
  check('fourth-test', 'test'),
  check('fourth-build', 'build'),
  check('fourth-lint', 'lint')
];

function integrationManager(setup, options = {}) {
  return createIntegrationManager({
    database: setup.database,
    repository: setup.repository,
    runtimeMatrix: setup.runtimeMatrix,
    worktreeManager: setup.manager,
    clock: setup.clock,
    stepChecks,
    finalChecks,
    ...options
  });
}

function managedByRun(setup, runId) {
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, runId
  );
}

async function attempt(work) {
  try {
    return { value: await work() };
  } catch (error) {
    return {
      error: error?.code || error?.name,
      reason: error?.message
    };
  }
}

async function expectCode(work, code, label = '') {
  const outcome = await attempt(
    typeof work === 'function' ? work : () => work
  );
  assert.equal(outcome.error, code, `${label}: ${JSON.stringify(outcome)}`);
  return outcome;
}

function approveDecision(setup, resolution, suffix) {
  const common = {
    projectId: setup.projectId,
    missionId: setup.missionId
  };
  const decision = setup.repository.createHumanDecision({
    ...common,
    type: 'final_acceptance',
    title: `Fourth remediation ${suffix}`,
    question: 'Approve this exact fixture disposal?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `fourth-decision-${suffix}`,
    requestId: `fourth-decision-request-${suffix}`
  });
  setup.repository.resolveHumanDecision({
    ...common,
    decisionId: decision.id,
    outcome: 'approved',
    resolution: {
      reason: 'fixture disposal after independent acceptance',
      ...resolution
    },
    resolvedBy: 'owner',
    idempotencyKey: `fourth-resolve-${suffix}`,
    requestId: `fourth-resolve-request-${suffix}`
  });
  return decision.id;
}

function managerOptions(setup, database, repository) {
  return {
    database,
    repository,
    gitExecutable: setup.gitExecutable,
    dataDir: setup.dataDir,
    worktreeRoot: setup.worktreeRoot,
    projectRepositoryAuthorizer: setup.projectRepositoryAuthorizer,
    reservedPaths: [
      setup.databaseFile,
      path.join(setup.dataDir, 'credentials'),
      path.join(setup.dataDir, 'backups')
    ],
    minFreeBytes: 1n,
    minFreePercent: 0,
    clock: setup.clock
  };
}

function reopenFixture(setup) {
  try { setup.database.close(); } catch { /* already closed */ }
  const database = new DatabaseSync(setup.databaseFile);
  database.exec(
    'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;'
  );
  const repository = createRepository({
    database, clock: setup.clock, runtimeMatrix: setup.runtimeMatrix
  });
  const manager = createWorktreeManager(
    managerOptions(setup, database, repository)
  );
  Object.assign(setup, { database, repository, manager });
  setup.integration = integrationManager(setup);
  return setup;
}

function openSecondConnection(setup) {
  const database = new DatabaseSync(setup.databaseFile);
  database.exec(
    'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;'
  );
  const repository = createRepository({
    database, clock: setup.clock, runtimeMatrix: setup.runtimeMatrix
  });
  const manager = createWorktreeManager(
    managerOptions(setup, database, repository)
  );
  const integration = integrationManager(setup, {
    database, repository, worktreeManager: manager
  });
  return { database, repository, manager, integration };
}

function executionContexts(setup) {
  return {
    manager: createTrustedMissionRunContext({
      actor: 'owner',
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'manager',
      actions: ['enqueue-run']
    }),
    worker: createTrustedMissionRunContext({
      actor: 'worker',
      projectId: setup.projectId,
      missionId: setup.missionId,
      role: 'worker',
      actions: ['claim-run', 'launch']
    })
  };
}

function executionServices(setup, {
  launcherIntegration = setup.integration,
  lifecycleIntegration = setup.integration,
  launcherWorktree = setup.manager,
  lifecycleWorktree = setup.manager,
  adapters = [setup.adapter]
} = {}) {
  const launcher = createMissionRunLauncher({
    repository: setup.repository,
    runtimeMatrix: setup.runtimeMatrix,
    adapters,
    worktreeManager: launcherWorktree,
    integrationManager: launcherIntegration,
    currentTime: () => setup.clock().toISOString()
  });
  const lifecycle = createMissionRunLifecycleService({
    repository: setup.repository,
    runtimeMatrix: setup.runtimeMatrix,
    launcher,
    worktreeManager: lifecycleWorktree,
    integrationManager: lifecycleIntegration,
    clock: setup.clock
  });
  return { launcher, lifecycle, ...executionContexts(setup) };
}

function prepareFull(setup, manager, key) {
  return manager.prepareFullIntegration(params(setup, key));
}

function preparePredecessor(setup, manager, key) {
  return manager.preparePredecessorBaseline({
    ...params(setup, key),
    taskId: setup.taskByKey('B').id
  });
}

function launchEventTypes(setup, runId) {
  return setup.database.prepare(`SELECT type FROM run_events
    WHERE run_id=? AND type IN ('run.launch_requested','run.started')
    ORDER BY sequence,id`).all(runId).map(row => row.type);
}

function injectDeferredCommitFailure(setup, table, when) {
  setup.database.exec(`
    CREATE TABLE fourth_fk(x INTEGER PRIMARY KEY);
    CREATE TABLE fourth_child(
      x INTEGER REFERENCES fourth_fk(x) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER fourth_commit_failure
      AFTER INSERT ON ${table}
      WHEN ${when}
    BEGIN
      INSERT INTO fourth_child VALUES (1);
    END;
  `);
}

function removeDeferredCommitFailure(setup) {
  setup.database.exec(`
    DROP TRIGGER fourth_commit_failure;
    DROP TABLE fourth_child;
    DROP TABLE fourth_fk;
  `);
}

async function runSingle(setup, key = 'A') {
  const result = await setup.executeRun(setup.taskByKey(key));
  assert.equal(result.verified.outcome, 'passed');
  return managedByRun(setup, result.created.runId);
}

async function caseK01() {
  const direct = await createWorktreeFixture({
    name: 'fourth-k01-direct-retry',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(direct);
    const mainHead = git(direct, direct.mission.workspaceRoot,
      'rev-parse', 'HEAD');
    const decisionId = approveDecision(direct, {
      workspaceIds: [managed.id],
      deleteBranches: true
    }, 'direct');
    const cleanup = key => direct.manager.cleanupWorkspace({
      ...params(direct, key),
      workspaceId: managed.id,
      decisionId
    });
    injectDeferredCommitFailure(
      direct, 'run_events', "NEW.type='worktree.cleaned'"
    );
    const faulted = await attempt(() => cleanup('clean-direct'));
    assert.equal(faulted.error, 'ERR_SQLITE_ERROR');
    assert.equal(existsSync(managed.path), false);
    assert.equal(git(direct, direct.mission.workspaceRoot,
      'branch', '--list', managed.branch), '');
    assert.equal(one(direct, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'snapshot_ready');
    assert.equal(one(direct, `SELECT json_extract(evidence_json,
      '$.cleanupProgress.stage') stage FROM worktree_operations
      WHERE operation_kind='cleanup'`).stage, 'branch_removed');
    assert.equal(one(direct, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 0);
    const blockedScan = await direct.manager.recoverOnStartup();
    assert.ok(blockedScan.blockedCount >= 1);
    assert.equal(one(direct, `SELECT state FROM worktree_operations
      WHERE operation_kind='cleanup' AND idempotency_key='clean-direct'`
    ).state, 'git_applied');
    assert.equal(one(direct, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'snapshot_ready');
    removeDeferredCommitFailure(direct);

    const second = openSecondConnection(direct);
    try {
      const retried = await second.manager.cleanupWorkspace({
        ...params(direct, 'clean-direct'),
        workspaceId: managed.id,
        decisionId
      });
      assert.equal(retried.branchDeleted, true);
      assert.equal(retried.branchAlreadyMissing, false);
      assert.equal(retried.replayed, false);
      assert.equal(retried.reused, undefined);
      assert.equal(one(direct, `SELECT state FROM worktree_operations
        WHERE operation_kind='cleanup' AND idempotency_key='clean-direct'`
      ).state, 'committed');
      assert.equal(one(direct, `SELECT count(*) n FROM run_events
        WHERE type='worktree.cleaned'`).n, 1);
      assert.equal(git(direct, direct.mission.workspaceRoot,
        'branch', '--list', managed.branch), '');
    } finally {
      second.database.close();
    }
    const replay = await cleanup('clean-direct');
    assert.equal(replay.replayed, true);
    assert.equal(one(direct, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
    assert.equal(mainHead, git(direct, direct.mission.workspaceRoot,
      'rev-parse', 'HEAD'));
  } finally {
    await direct.cleanup();
  }

  const preserved = await createWorktreeFixture({
    name: 'fourth-k01-preserve-direct-retry',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(preserved);
    const head = git(preserved, managed.path, 'rev-parse', 'HEAD');
    const decisionId = approveDecision(preserved, {
      workspaceIds: [managed.id],
      deleteBranches: false
    }, 'preserve');
    const cleanup = key => preserved.manager.cleanupWorkspace({
      ...params(preserved, key),
      workspaceId: managed.id,
      decisionId
    });
    injectDeferredCommitFailure(
      preserved, 'run_events', "NEW.type='worktree.cleaned'"
    );
    const faulted = await attempt(() => cleanup('clean-preserve'));
    assert.equal(faulted.error, 'ERR_SQLITE_ERROR');
    removeDeferredCommitFailure(preserved);
    const retried = await cleanup('clean-preserve');
    assert.equal(retried.branchDeleted, false);
    assert.equal(retried.branchPreserved, true);
    assert.equal(git(preserved, preserved.mission.workspaceRoot,
      'branch', '--list', '--format=%(objectname)', managed.branch), head);
    assert.equal(one(preserved, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
    assert.equal((await cleanup('clean-preserve')).replayed, true);
  } finally {
    await preserved.cleanup();
  }

  const partial = await createWorktreeFixture({
    name: 'fourth-k01-partial-effects',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(partial);
    const decisionId = approveDecision(partial, {
      workspaceIds: [managed.id],
      deleteBranches: true
    }, 'partial');
    partial.database.exec(`
      CREATE TRIGGER fourth_partial_failure
        BEFORE UPDATE ON worktree_operations
        WHEN json_extract(NEW.evidence_json,
          '$.cleanupProgress.stage')='worktree_removed'
      BEGIN
        SELECT RAISE(ABORT,'injected_partial_effect_failure');
      END;
    `);
    const cleanup = key => partial.manager.cleanupWorkspace({
      ...params(partial, key),
      workspaceId: managed.id,
      decisionId
    });
    const faulted = await attempt(() => cleanup('clean-partial'));
    assert.match(faulted.reason, /injected_partial_effect_failure/);
    assert.equal(existsSync(managed.path), false);
    assert.equal(git(partial, partial.mission.workspaceRoot,
      'branch', '--list', managed.branch).length > 0, true);
    assert.equal(one(partial, `SELECT json_extract(evidence_json,
      '$.cleanupProgress.stage') stage FROM worktree_operations
      WHERE operation_kind='cleanup'`).stage, 'worktree_remove_intended');
    partial.database.exec('DROP TRIGGER fourth_partial_failure');
    const retried = await cleanup('clean-partial');
    assert.equal(retried.branchDeleted, true);
    assert.equal(git(partial, partial.mission.workspaceRoot,
      'branch', '--list', managed.branch), '');
    assert.equal(one(partial, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
  } finally {
    await partial.cleanup();
  }

  const replacement = await createWorktreeFixture({
    name: 'fourth-k01-target-set-replacement',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await runSingle(replacement, 'A');
    const b = await runSingle(replacement, 'B');
    const headB = git(replacement, b.path, 'rev-parse', 'HEAD');
    const decisionId = approveDecision(replacement, {
      workspaceIds: [a.id, b.id],
      deleteBranches: true
    }, 'set');
    const cleanedA = await replacement.manager.cleanupWorkspace({
      ...params(replacement, 'clean-set-a'),
      workspaceId: a.id,
      decisionId
    });
    assert.equal(cleanedA.pathRemoved, true);
    injectDeferredCommitFailure(
      replacement, 'run_events', "NEW.type='worktree.cleaned'"
    );
    const faultedB = await replacement.manager.cleanupWorkspace({
      ...params(replacement, 'clean-set-b'),
      workspaceId: b.id,
      decisionId
    }).then(() => null, error => error);
    assert.equal(faultedB?.code, 'ERR_SQLITE_ERROR');
    removeDeferredCommitFailure(replacement);
    git(replacement, replacement.mission.workspaceRoot,
      'branch', b.branch, headB);
    await expectCode(replacement.manager.cleanupWorkspace({
      ...params(replacement, 'clean-set-b'),
      workspaceId: b.id,
      decisionId
    }), 'WORKTREE_RECOVERY_REQUIRED');
    assert.equal(git(replacement, replacement.mission.workspaceRoot,
      'branch', '--list', '--format=%(objectname)', b.branch), headB);
    assert.equal(one(replacement, `SELECT state FROM managed_worktrees
      WHERE id=?`, a.id).state, 'cleaned');
    assert.equal(one(replacement, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
  } finally {
    await replacement.cleanup();
  }

  console.log('ok: R4-K01 cleanup effect reconciliation and direct retry');
}

async function caseK02() {
  const dependency = await createWorktreeFixture({
    name: 'fourth-k02-missing-proof-service',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks,
    finalChecks
  });
  try {
    await runSingle(dependency, 'A');
    const b = await dependency.createRun(dependency.taskByKey('B'));
    const prepared = await dependency.prepareRun(b);
    const runId = b.runId;
    const calls = dependency.adapterCounter.calls;

    const neither = executionServices(dependency, {
      launcherIntegration: null,
      lifecycleIntegration: null
    });
    await expectCode(() => neither.lifecycle.enqueueExecutionRun(
      neither.manager, {
        missionId: dependency.missionId,
        runId,
        expectedVersion: prepared.version,
        idempotencyKey: 'k02-neither-enqueue'
      }
    ), 'DEPENDENCY_BASELINE_REQUIRED');
    assert.equal(dependency.repository.getRunDispatch({
      projectId: dependency.projectId,
      missionId: dependency.missionId,
      runId
    }), null);

    const lifecycleMissing = executionServices(dependency, {
      launcherIntegration: dependency.integration,
      lifecycleIntegration: null
    });
    await expectCode(() => lifecycleMissing.lifecycle.enqueueExecutionRun(
      lifecycleMissing.manager, {
        missionId: dependency.missionId,
        runId,
        expectedVersion: prepared.version,
        idempotencyKey: 'k02-lifecycle-enqueue'
      }
    ), 'DEPENDENCY_BASELINE_REQUIRED');
    assert.equal(dependency.repository.getRunDispatch({
      projectId: dependency.projectId,
      missionId: dependency.missionId,
      runId
    }), null);

    const launcherMissing = executionServices(dependency, {
      launcherIntegration: null,
      lifecycleIntegration: dependency.integration
    });
    const queued = await launcherMissing.lifecycle.enqueueExecutionRun(
      launcherMissing.manager, {
        missionId: dependency.missionId,
        runId,
        expectedVersion: prepared.version,
        idempotencyKey: 'k02-enqueue'
      }
    );
    const claimed = await launcherMissing.lifecycle.claimExecutionRun(
      launcherMissing.worker, {
        missionId: dependency.missionId,
        runId,
        ttlSeconds: 300,
        idempotencyKey: 'k02-claim'
      }
    );
    assert.equal(queued.status, 'queued');
    assert.equal(claimed.status, 'claimed');

    const historical = executionServices(dependency, {
      launcherIntegration: dependency.integration,
      lifecycleIntegration: null
    });
    const historicalEnqueue = historical.lifecycle.enqueueExecutionRun(
      historical.manager, {
        missionId: dependency.missionId,
        runId,
        expectedVersion: prepared.version,
        idempotencyKey: 'k02-enqueue'
      }
    );
    const historicalClaim = historical.lifecycle.claimExecutionRun(
      historical.worker, {
        missionId: dependency.missionId,
        runId,
        ttlSeconds: 300,
        idempotencyKey: 'k02-claim'
      }
    );
    assert.equal(historicalEnqueue.replayed, true);
    assert.equal(historicalClaim.replayed, true);
    assert.equal(dependency.repository.getRunDispatch({
      projectId: dependency.projectId,
      missionId: dependency.missionId,
      runId
    }).status, 'claimed');

    await expectCode(launcherMissing.launcher.launch(
      launcherMissing.worker, {
        runId,
        expectedGeneration: claimed.generation,
        idempotencyKey: 'k02-launch-missing'
      }
    ), 'DEPENDENCY_BASELINE_REQUIRED');
    assert.equal(dependency.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(dependency, runId), []);
    assert.equal(dependency.repository.getRunDispatch({
      projectId: dependency.projectId,
      missionId: dependency.missionId,
      runId
    }).status, 'closed');
    assert.equal(one(dependency, `SELECT count(*) n FROM agent_runs
      WHERE id=? AND state='running'`, runId).n, 0);
    const failedRun = one(dependency, `SELECT state,failure_code,lease_generation
      FROM agent_runs WHERE id=?`, runId);
    assert.equal(failedRun.state, 'failed');
    assert.equal(failedRun.failure_code, 'DEPENDENCY_BASELINE_REQUIRED');
    assert.equal(failedRun.lease_generation, claimed.generation);
    assert.equal(one(dependency, `SELECT count(*) n FROM run_events
      WHERE run_id=? AND type='run.preflight_failed'`, runId).n, 1);
    assert.equal(one(dependency, `SELECT count(*) n FROM run_events
      WHERE run_id=? AND type='run.failure_policy_evaluated'`, runId).n, 1);
    assert.equal(one(dependency, `SELECT count(*) n FROM human_decisions
      WHERE run_id=? AND type='clarification' AND status='pending'
        AND json_extract(context_json,'$.kind')='run_failure_policy'
        AND json_extract(context_json,'$.failureCode')='DEPENDENCY_BASELINE_REQUIRED'`,
    runId).n, 1);

    const rebuilt = executionServices(dependency);
    await expectCode(rebuilt.launcher.launch(rebuilt.worker, {
      runId,
      expectedGeneration: claimed.generation,
      idempotencyKey: 'k02-launch-rebuilt'
    }), 'RUN_LEASE_NOT_HELD');
    assert.equal(dependency.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(dependency, runId), []);
    assert.equal(one(dependency, `SELECT lease_generation FROM agent_runs
      WHERE id=?`, runId).lease_generation, claimed.generation);
  } finally {
    await dependency.cleanup();
  }

  const independent = await createWorktreeFixture({
    name: 'fourth-k02-no-dependency-control',
    workstreams: current => [workstream(current, 'A')],
    stepChecks,
    finalChecks
  });
  try {
    const created = await independent.createRun(independent.taskByKey('A'));
    const prepared = await independent.prepareRun(created);
    const run = independent.repository.getAgentRun({
      projectId: independent.projectId,
      missionId: independent.missionId,
      id: created.runId
    });
    assert.equal(runRequiresDependencyProof({
      repository: independent.repository,
      worktreeManager: independent.manager,
      projectId: independent.projectId,
      missionId: independent.missionId,
      run
    }).required, false);
    assert.equal(runRequiresDependencyProof({
      repository: independent.repository,
      projectId: independent.projectId,
      missionId: independent.missionId,
      run: { ...run, workspaceMode: 'read_only' }
    }).required, false);
    assert.equal(runRequiresDependencyProof({
      repository: independent.repository,
      projectId: independent.projectId,
      missionId: independent.missionId,
      run: { ...run, runType: 'reviewer' }
    }).required, false);

    const services = executionServices(independent, {
      launcherIntegration: null,
      lifecycleIntegration: null
    });
    await services.lifecycle.enqueueExecutionRun(services.manager, {
      missionId: independent.missionId,
      runId: created.runId,
      expectedVersion: prepared.version,
      idempotencyKey: 'k02-independent-enqueue'
    });
    const claimed = await services.lifecycle.claimExecutionRun(
      services.worker, {
        missionId: independent.missionId,
        runId: created.runId,
        ttlSeconds: 300,
        idempotencyKey: 'k02-independent-claim'
      }
    );
    const launched = await services.launcher.launch(services.worker, {
      runId: created.runId,
      expectedGeneration: claimed.generation,
      idempotencyKey: 'k02-independent-launch'
    });
    assert.equal(launched.runState, 'blocked');
    assert.equal(independent.adapterCounter.calls, 1);
  } finally {
    await independent.cleanup();
  }

  console.log('ok: R4-K02 missing predecessor proof services block dependent writes');
}

async function caseK03() {
  const normal = await createWorktreeFixture({
    name: 'fourth-k03-normal-reuse',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks,
    finalChecks
  });
  try {
    await runSingle(normal, 'A');
    await runSingle(normal, 'B');
    const first = await prepareFull(
      normal, integrationManager(normal), 'k03-normal-first'
    );
    assert.equal(first.state, 'completed');
    assert.equal(first.verified, true);
    assert.equal(first.mappingCount, 2);
    assert.equal(one(normal, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, first.integrationId).n, 5);
    reopenFixture(normal);
    const reused = await prepareFull(
      normal, integrationManager(normal), 'k03-normal-reuse'
    );
    assert.equal(reused.integrationId, first.integrationId);
    assert.equal(reused.reused, true);
    assert.equal(reused.verified, true);
    assert.equal(one(normal, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, first.integrationId).n, 5);
  } finally {
    await normal.cleanup();
  }

  const dirty = await createWorktreeFixture({
    name: 'fourth-k03-dirty-predecessor',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks,
    finalChecks
  });
  try {
    await runSingle(dirty, 'A');
    await runSingle(dirty, 'B');
    const proof = one(dirty, `SELECT w.path FROM integration_bindings i
      JOIN managed_worktrees w ON w.id=i.workspace_id
      WHERE i.scope='predecessors' AND i.state='completed'`);
    const lateFile = path.join(proof.path, 'callback-late.txt');
    let calls = 0;
    const manager = integrationManager(dirty, {
      beforeApply: async () => {
        calls += 1;
        if (calls === 1) writeFileSync(lateFile, 'preserve\n');
      }
    });
    const failed = await attempt(() =>
      prepareFull(dirty, manager, 'k03-dirty-full')
    );
    assert.equal(failed.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(calls, 1);
    assert.equal(readFileSync(lateFile, 'utf8'), 'preserve\n');
    const full = one(dirty, `SELECT b.* FROM integration_bindings b
      WHERE b.scope='full' ORDER BY b.generation DESC LIMIT 1`);
    assert.equal(full.state, 'failed');
    assert.equal(one(dirty, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, full.id).n, 0);
    assert.equal(one(dirty, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, full.id).n, 0);
    assert.equal(git(dirty, managedByRun(dirty,
      one(dirty, `SELECT run_id FROM managed_worktrees
        WHERE task_id=? AND owner_kind='run'`,
      dirty.taskByKey('A').id).run_id).path, 'status', '--porcelain'), '');
  } finally {
    await dirty.cleanup();
  }

  const failedGeneration = await createWorktreeFixture({
    name: 'fourth-k03-failed-revalidation',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks,
    finalChecks
  });
  try {
    await runSingle(failedGeneration, 'A');
    await runSingle(failedGeneration, 'B');
    const original = one(failedGeneration, `SELECT id FROM integration_bindings
      WHERE scope='predecessors' AND state='completed'`);
    const failing = integrationManager(failedGeneration, {
      stepChecks: [check('fourth-step', 'test', 'process.exit(7)')]
    });
    let changed = null;
    let calls = 0;
    const manager = integrationManager(failedGeneration, {
      beforeApply: async () => {
        calls += 1;
        if (!changed) {
          changed = await expectCode(
            preparePredecessor(failedGeneration, failing, 'k03-failed-step'),
            'DEPENDENCY_BASELINE_REQUIRED'
          );
        }
      }
    });
    const failed = await attempt(() =>
      prepareFull(failedGeneration, manager, 'k03-failed-proof-full')
    );
    assert.equal(failed.error, 'DEPENDENCY_BASELINE_REQUIRED');
    assert.equal(calls, 1);
    assert.equal(one(failedGeneration, `SELECT state FROM integration_bindings
      WHERE id=?`, original.id).state, 'superseded');
    assert.ok(one(failedGeneration, `SELECT count(*) n FROM integration_bindings
      WHERE scope='predecessors' AND state='checks_failed'`).n >= 1);
    const full = one(failedGeneration, `SELECT b.* FROM integration_bindings b
      WHERE b.scope='full' ORDER BY b.generation DESC LIMIT 1`);
    assert.equal(full.state, 'failed');
    assert.equal(one(failedGeneration, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, full.id).n, 0);
    assert.equal(one(failedGeneration, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, full.id).n, 0);
    assert.notEqual(changed.error, null);
  } finally {
    await failedGeneration.cleanup();
  }

  const finalDrift = await createWorktreeFixture({
    name: 'fourth-k03-final-check-drift',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks,
    finalChecks
  });
  try {
    await runSingle(finalDrift, 'A');
    await runSingle(finalDrift, 'B');
    const proof = one(finalDrift, `SELECT w.path FROM integration_bindings i
      JOIN managed_worktrees w ON w.id=i.workspace_id
      WHERE i.scope='predecessors' AND i.state='completed'`);
    const lateFile = path.join(proof.path, 'lint-late.txt');
    const lint = check(
      'fourth-lint',
      'lint',
      `require('node:fs').writeFileSync(${JSON.stringify(lateFile)},'preserve');`
    );
    const manager = integrationManager(finalDrift, {
      finalChecks: [...finalChecks.slice(0, 2), lint]
    });
    const failed = await attempt(() =>
      prepareFull(finalDrift, manager, 'k03-final-drift')
    );
    assert.equal(failed.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(existsSync(lateFile), true);
    assert.equal(readFileSync(lateFile, 'utf8'), 'preserve');
    const full = one(finalDrift, `SELECT b.* FROM integration_bindings b
      WHERE b.scope='full' ORDER BY b.generation DESC LIMIT 1`);
    assert.equal(full.state, 'failed');
    assert.equal(one(finalDrift, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, full.id).n, 2);
    assert.equal(one(finalDrift, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, full.id).n, 4);
  } finally {
    await finalDrift.cleanup();
  }

  const multilevel = await createWorktreeFixture({
    name: 'fourth-k03-multilevel',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] }),
      workstream(current, 'C', { depends_on: ['B'] })
    ],
    stepChecks,
    finalChecks
  });
  try {
    await runSingle(multilevel, 'A');
    await runSingle(multilevel, 'B');
    await runSingle(multilevel, 'C');
    const integrated = await prepareFull(
      multilevel, integrationManager(multilevel), 'k03-multilevel'
    );
    assert.equal(integrated.state, 'completed');
    assert.equal(integrated.verified, true);
    assert.equal(integrated.mappingCount, 3);
    assert.equal(one(multilevel, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, integrated.integrationId).n, 6);
  } finally {
    await multilevel.cleanup();
  }

  console.log('ok: R4-K03 full integration rechecks transitive predecessor proofs');
}

async function caseK04() {
  const setup = await createWorktreeFixture({
    name: 'fourth-k04-rollback-reuse',
    workstreams: current => [workstream(current, 'A')],
    stepChecks,
    finalChecks
  });
  try {
    const managed = await runSingle(setup);
    const marker = path.join(setup.root, 'k04-fail.flag');
    writeFileSync(marker, 'fail');
    const failing = integrationManager(setup, {
      stepChecks: [check(
        'fourth-step',
        'test',
        `if(require('node:fs').existsSync(${JSON.stringify(marker)}))process.exit(7)`
      )]
    });
    const first = await prepareFull(setup, failing, 'k04-first');
    assert.equal(first.state, 'checks_failed');
    const old = one(setup, `SELECT * FROM integration_bindings`);
    const rollback = (manager, key) =>
      manager.rollbackIntegration({
        ...params(setup, key),
        integrationId: old.id
      });
    const original = await rollback(failing, 'k04-original');
    assert.equal(original.commit, old.base_commit);
    const physicalOperation = one(setup, `SELECT id
      FROM worktree_operations
      WHERE operation_kind='rollback' AND idempotency_key='k04-original'`);
    const early = await rollback(failing, 'k04-early');
    assert.equal(early.commit, original.commit);
    assert.equal(early.rollbackOperationId, physicalOperation.id);
    assert.equal(one(setup, `SELECT count(*) n FROM integration_bindings`).n, 2);

    unlinkSync(marker);
    const resumed = await prepareFull(setup, failing, 'k04-resume');
    assert.equal(resumed.integrationId, original.integrationId);
    assert.equal(resumed.verified, true);
    const rollbackBinding = setup.manager.getManagedById(
      original.workspaceId, setup.projectId, setup.missionId
    );
    const advanced = git(setup, setup.mission.workspaceRoot,
      'rev-parse', `refs/heads/${rollbackBinding.branch}`);
    assert.notEqual(advanced, original.commit);

    const originalReplay = await rollback(failing, 'k04-original');
    const earlyReplay = await rollback(failing, 'k04-early');
    assert.equal(originalReplay.commit, original.commit);
    assert.equal(earlyReplay.commit, original.commit);
    assert.equal(earlyReplay.replayed, true);

    const late = await rollback(setup.integration, 'k04-late');
    assert.equal(late.commit, original.commit);
    assert.equal(late.lastSuccessCommit, original.lastSuccessCommit);
    assert.equal(late.finalTree, original.finalTree);
    assert.equal(late.mappingCount, original.mappingCount);
    assert.equal(late.rollbackOperationId, physicalOperation.id);
    assert.equal(late.state, original.state);
    assert.equal(late.integrationId, original.integrationId);
    assert.equal(git(setup, setup.mission.workspaceRoot,
      'rev-parse', `refs/heads/${rollbackBinding.branch}`), advanced);
    assert.equal(one(setup, `SELECT count(*) n FROM integration_bindings`).n, 2);
    const lateRecord = one(setup, `SELECT parameters_json,evidence_json,state
      FROM worktree_operations WHERE operation_kind='rollback'
        AND idempotency_key='k04-late'`);
    assert.equal(lateRecord.state, 'committed');
    assert.equal(
      JSON.parse(lateRecord.parameters_json).targetCommit,
      JSON.parse(lateRecord.evidence_json).receipt.commit
    );
    assert.equal(
      JSON.parse(lateRecord.parameters_json).originalOperationId,
      physicalOperation.id
    );

    reopenFixture(setup);
    const reopened = await rollback(setup.integration, 'k04-late');
    assert.equal(reopened.replayed, true);
    assert.equal(reopened.commit, original.commit);
    assert.equal(git(setup, setup.mission.workspaceRoot,
      'rev-parse', `refs/heads/${rollbackBinding.branch}`), advanced);

    const second = openSecondConnection(setup);
    try {
      const [oneKey, twoKey] = await Promise.all([
        rollback(setup.integration, 'k04-concurrent-one'),
        rollback(second.integration, 'k04-concurrent-two')
      ]);
      assert.equal(oneKey.commit, original.commit);
      assert.equal(twoKey.commit, original.commit);
      assert.equal(oneKey.rollbackOperationId, physicalOperation.id);
      assert.equal(twoKey.rollbackOperationId, physicalOperation.id);
      assert.equal(one(setup, `SELECT count(*) n FROM integration_bindings`).n, 2);
      assert.equal(git(setup, setup.mission.workspaceRoot,
        'rev-parse', `refs/heads/${rollbackBinding.branch}`), advanced);
    } finally {
      second.database.close();
    }

    injectDeferredCommitFailure(
      setup,
      'worktree_operations',
      "NEW.operation_kind='rollback' AND NEW.idempotency_key='k04-receipt-fault'"
    );
    const faulted = await attempt(() =>
      rollback(setup.integration, 'k04-receipt-fault')
    );
    assert.equal(faulted.error, 'ERR_SQLITE_ERROR');
    assert.equal(one(setup, `SELECT count(*) n FROM worktree_operations
      WHERE idempotency_key='k04-receipt-fault'`).n, 0);
    removeDeferredCommitFailure(setup);
    const recovered = await rollback(setup.integration, 'k04-receipt-fault');
    assert.equal(recovered.commit, original.commit);
    assert.equal(one(setup, `SELECT count(*) n FROM integration_bindings`).n, 2);
    assert.equal(git(setup, setup.mission.workspaceRoot,
      'rev-parse', `refs/heads/${rollbackBinding.branch}`), advanced);
  } finally {
    await setup.cleanup();
  }

  console.log('ok: R4-K04 rollback reuse preserves the original physical receipt');
}

async function caseCross() {
  const setup = await createWorktreeFixture({
    name: 'fourth-cross-cleanup-set-reconciliation',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await runSingle(setup, 'A');
    const b = await runSingle(setup, 'B');
    const decisionId = approveDecision(setup, {
      workspaceIds: [a.id, b.id],
      deleteBranches: true
    }, 'cross-cleanup');
    injectDeferredCommitFailure(
      setup, 'run_events', "NEW.type='worktree.cleaned'"
    );
    const faulted = await attempt(() => setup.manager.cleanupWorkspace({
      ...params(setup, 'cross-clean-a'),
      workspaceId: a.id,
      decisionId
    }));
    assert.equal(faulted.error, 'ERR_SQLITE_ERROR');
    removeDeferredCommitFailure(setup);
    assert.equal(existsSync(a.path), false);
    assert.equal(one(setup, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 0);

    const siblingLate = path.join(b.path, 'sibling-late.txt');
    writeFileSync(siblingLate, 'preserve sibling\n');
    const reconciled = await setup.manager.cleanupWorkspace({
      ...params(setup, 'cross-clean-a'),
      workspaceId: a.id,
      decisionId
    });
    assert.equal(reconciled.pathRemoved, true);
    assert.equal(reconciled.branchDeleted, true);
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, a.id).state, 'cleaned');
    assert.equal(one(setup, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
    assert.equal(readFileSync(siblingLate, 'utf8'), 'preserve sibling\n');

    await expectCode(() => setup.manager.cleanupWorkspace({
      ...params(setup, 'cross-clean-b'),
      workspaceId: b.id,
      decisionId
    }), 'WORKTREE_NOT_CLEAN');
    assert.equal(existsSync(b.path), true);
    assert.equal(readFileSync(siblingLate, 'utf8'), 'preserve sibling\n');
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, b.id).state, 'snapshot_ready');
    assert.equal(one(setup, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
  } finally {
    await setup.cleanup();
  }

  console.log('ok: R4 cross-topic cleanup reconciliation does not authorize sibling deletion');
}

const cases = [
  ['K01', caseK01],
  ['K02', caseK02],
  ['K03', caseK03],
  ['K04', caseK04],
  ['CROSS', caseCross]
];

let executed = 0;
for (const [name, run] of cases) {
  if (selected.size && !selected.has(name)) continue;
  await run();
  executed += 1;
}
if (!executed) {
  throw new Error(`No fourth remediation cases matched: ${[...selected].join(', ')}`);
}
console.log(`executed=${executed}, failed=0`);
