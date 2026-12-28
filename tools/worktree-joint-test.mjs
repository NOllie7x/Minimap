import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmdirSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRepository } from '../server/repository.js';
import { createIntegrationManager } from '../server/integration-manager.js';
import {
  createWorktreeManager
} from '../server/worktree-manager.js';
import {
  createWorktreeFixture, deterministicVerifier, gitRun,
  managerAction, removeTemporaryTree, resolveGitExecutable,
  workerAction, workstream
} from './worktree-test-fixture.mjs';

const GIT = resolveGitExecutable();
const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-worktree-joint-'));

function item(id, label, details) {
  console.log(`ok: ${id} ${label}${details ? ` (${details})` : ''}`);
}

async function expectCode(promise, code) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught, `expected ${code}`);
  assert.equal(caught.code, code);
  return caught;
}

function mainDigest(repositoryPath) {
  const head = gitRun(GIT, ['rev-parse', 'HEAD'], repositoryPath).stdout.trim();
  const branch = gitRun(GIT, ['branch', '--show-current'], repositoryPath)
    .stdout.trim();
  const refs = gitRun(GIT, [
    'rev-parse', `refs/heads/${branch}`
  ], repositoryPath).stdout.trim();
  const index = gitRun(GIT, [
    'ls-files', '--stage', '-z'
  ], repositoryPath).stdout;
  const status = gitRun(GIT, [
    'status', '--porcelain=v2', '-z', '--untracked-files=all'
  ], repositoryPath).stdout;
  const files = gitRun(GIT, [
    'ls-files', '-z'
  ], repositoryPath).stdout.split('\0').filter(Boolean).map(relative => {
    const target = path.join(repositoryPath, ...relative.split('/'));
    return [relative, existsSync(target)
      ? readFileSync(target).toString('base64') : null];
  });
  return requireHash(JSON.stringify({ head, refs, index, status, files }));
}

function requireHash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function trustedChecks() {
  const base = {
    executable: process.execPath,
    args: ['-e', `
      const fs=require('node:fs');
      if(!fs.existsSync('src')) process.exit(1);
    `.replace(/\n\s*/g, '')],
    timeoutMs: 15000
  };
  return {
    stepChecks: [{ ...base, key: 'joint-step', kind: 'test' }],
    finalChecks: [
      { ...base, key: 'joint-test', kind: 'test' },
      { ...base, key: 'joint-build', kind: 'build' },
      { ...base, key: 'joint-lint', kind: 'lint' }
    ]
  };
}

function replaceWithJunction(target, external) {
  const saved = `${target}-saved-${requireHash(external).slice(0, 6)}`;
  renameSync(target, saved);
  symlinkSync(external, target, 'junction');
  return () => {
    rmdirSync(target);
    renameSync(saved, target);
  };
}

function approvedDecision(setup, resolution, suffix) {
  const decision = setup.repository.createHumanDecision({
    id: `joint_accept_${suffix}`,
    projectId: setup.projectId,
    missionId: setup.missionId,
    type: 'final_acceptance',
    title: 'Joint acceptance',
    question: 'Accept cleanup?',
    context: { joint: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `joint-decision-${suffix}`,
    requestId: `joint-decision-req-${suffix}`
  });
  return setup.repository.resolveHumanDecision({
    projectId: setup.projectId,
    missionId: setup.missionId,
    decisionId: decision.id,
    outcome: 'approved',
    resolution,
    resolvedBy: 'owner',
    idempotencyKey: `joint-decision-resolve-${suffix}`,
    requestId: `joint-decision-resolve-req-${suffix}`
  });
}

try {
  // J01: three real concurrent write Runs through trusted services and independent integration.
  {
    let arrivals = 0;
    let releaseBarrier;
    const barrierGate = new Promise(resolve => { releaseBarrier = resolve; });
    const checks = trustedChecks();
    const setup = await createWorktreeFixture({
      name: 'joint-three',
      workstreams: current => [
        workstream(current, 'A'),
        workstream(current, 'B'),
        workstream(current, 'C')
      ],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks,
      adapterOptions: {
        barrier: async ({ runId }) => {
          arrivals += 1;
          if (arrivals === 3) releaseBarrier();
          await barrierGate;
        }
      }
    });
    try {
      const mainBefore = mainDigest(path.join(setup.root, 'repo'));
      const prepared = [];
      for (const key of ['A', 'B', 'C']) {
        const task = setup.taskByKey(key);
        const created = await setup.createRun(task);
        const bind = await setup.prepareRun(created, `parallel-${key}`);
        await setup.enqueueRun({ runId: created.runId }, bind.version);
        const claimed = await setup.claimRun(created);
        prepared.push({ key, created, bind, claimed });
      }
      const launches = await Promise.all(prepared.map(entry =>
        setup.launchRun(entry.created, entry.claimed.generation)));
      assert.equal(arrivals, 3);
      for (const launch of launches) {
        assert.equal(launch.runState, 'blocked');
        assert.equal(launch.dispatchStatus, 'exited');
      }
      const verified = [];
      for (const entry of prepared) {
        const result = await setup.verifyRun(
          entry.created, entry.claimed.generation, entry.created.attempt
        );
        assert.equal(result.outcome, 'passed');
        verified.push(result);
      }
      const worktrees = prepared.map(entry => setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, entry.created.runId
      ));
      assert.equal(new Set(worktrees.map(item => item.path.toLowerCase())).size, 3);
      assert.equal(new Set(worktrees.map(item => item.branch)).size, 3);
      for (const [index, entry] of prepared.entries()) {
        const observation = setup.adapterCounter.observations.find(item =>
          item.runId === entry.created.runId);
        assert.equal(observation.cwdProbe.top.toLowerCase(),
          worktrees[index].path.replaceAll('\\', '/').toLowerCase());
        assert.equal(observation.cwdProbe.branch, worktrees[index].branch);
        assert.equal(observation.cwdProbe.head, entry.bind.baseCommit);
        for (const other of ['a', 'b', 'c']) {
          const relative = `src/${other}/output.txt`;
          const present = existsSync(path.join(worktrees[index].path,
            ...relative.split('/')));
          assert.equal(present, other === entry.key.toLowerCase());
        }
      }
      const integration = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'joint-full'
      });
      assert.equal(integration.state, 'completed');
      assert.equal(integration.mappingCount, 3);
      const status = setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: integration.integrationId
      });
      assert.deepEqual(status.mappings.map(item => item.workstreamKey),
        ['A', 'B', 'C']);
      assert.deepEqual(status.mappings.map(item => item.sequence), [1, 2, 3]);
      const integrationWorkspace = setup.manager.getManagedById(
        status.workspaceId, setup.projectId, setup.missionId
      );
      for (const key of ['a', 'b', 'c']) {
        assert.equal(existsSync(path.join(
          integrationWorkspace.path, 'src', key, 'output.txt'
        )), true);
      }
      assert.equal(mainDigest(path.join(setup.root, 'repo')), mainBefore);
      item('J01', 'three concurrent Runs -> independent snapshots -> trusted checks -> integration',
        `barrier=${arrivals}; unique worktrees=3; mappings=A,B,C; tree=${integration.finalTree}`);
    } finally {
      await setup.cleanup();
    }
  }

  // J02 / R4-A01/A02: multi-predecessors, approved order, stale baseline and replay.
  {
    const checks = trustedChecks();
    const setup = await createWorktreeFixture({
      name: 'joint-dependency-order',
      workstreams: current => [
        workstream(current, 'B'),
        workstream(current, 'A'),
        workstream(current, 'C', { depends_on: ['B', 'A'] })
      ],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks,
      adapterOptions: {
        mutatePath: async ({ context, key, gitExecutable }) => {
          if (key !== 'B') return;
          writeFileSync(path.join(context.workspacePath, 'src', 'b', 'second.txt'),
            'second B commit\n', 'utf8');
          gitRun(gitExecutable, ['add', '--', 'src/b/second.txt'], context.workspacePath);
          gitRun(gitExecutable, ['commit', '-m', 'B second commit'],
            context.workspacePath);
        }
      }
    });
    try {
      const cTask = setup.taskByKey('C');
      await expectCode(Promise.resolve().then(() =>
        setup.lifecycle.createExecutionRun(
          managerAction(setup, 'create-run'), {
            missionId: setup.missionId,
            taskId: cTask.id,
            idempotencyKey: 'c-before-predecessors'
          }
        )
      ), 'RUN_TASK_NOT_READY');
      assert.equal(setup.repository.getMissionTask({
        projectId: setup.projectId,
        missionId: setup.missionId,
        taskId: cTask.id
      }).state, 'waiting');

      const b = await setup.executeRun(setup.taskByKey('B'));
      assert.equal(setup.repository.getMissionTask({
        projectId: setup.projectId,
        missionId: setup.missionId,
        taskId: cTask.id
      }).state, 'waiting');
      const a = await setup.executeRun(setup.taskByKey('A'));
      assert.equal(setup.repository.getMissionTask({
        projectId: setup.projectId,
        missionId: setup.missionId,
        taskId: cTask.id
      }).state, 'ready');
      assert.equal(setup.repository.listMissionTaskDependencies(
        setup.projectId, setup.missionId, setup.plan.id
      ).every(edge => edge.resolvedAt !== null), true);

      const cRun = await setup.createRun(cTask);
      const cPrepared = await setup.prepareRun(cRun, 'dual-predecessor');
      const baselineRows = setup.database.prepare(`SELECT * FROM integration_bindings
        WHERE scope='predecessors' AND target_task_id=?`).all(cTask.id);
      assert.equal(baselineRows.length, 1);
      assert.equal(baselineRows[0].state, 'completed');
      assert.equal(cPrepared.baseCommit, baselineRows[0].current_commit);
      const baselineMappings = setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: baselineRows[0].id
      }).mappings;
      assert.deepEqual(baselineMappings.map(item => item.workstreamKey),
        ['B', 'B', 'A']);

      const repeatedBaseline = await setup.integration.preparePredecessorBaseline({
        projectId: setup.projectId,
        missionId: setup.missionId,
        taskId: cTask.id,
        actor: 'owner',
        idempotencyKey: 'joint-baseline-replay'
      });
      assert.equal(repeatedBaseline.reused, true);
      assert.equal(repeatedBaseline.integrationId, baselineRows[0].id);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM integration_bindings
        WHERE scope='predecessors' AND target_task_id=?`).get(cTask.id).n, 1);

      const aManaged = setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, a.created.runId
      );
      const staleFile = path.join(aManaged.path, 'src', 'a', 'late.txt');
      writeFileSync(staleFile, 'stale predecessor\n', 'utf8');
      await expectCode(setup.integration.preparePredecessorBaseline({
        projectId: setup.projectId,
        missionId: setup.missionId,
        taskId: cTask.id,
        actor: 'owner',
        idempotencyKey: 'joint-baseline-stale'
      }), 'WORKTREE_NOT_CLEAN');
      assert.equal(setup.database.prepare(`SELECT current_commit FROM
        integration_bindings WHERE id=?`).get(baselineRows[0].id).current_commit,
      baselineRows[0].current_commit);
      rmSync(staleFile);

      await setup.enqueueRun({ runId: cRun.runId }, cPrepared.version);
      const cClaim = await setup.claimRun(cRun);
      const cLaunch = await setup.launchRun(cRun, cClaim.generation);
      assert.equal(cLaunch.runState, 'blocked');
      const cVerify = await setup.verifyRun(
        cRun, cClaim.generation, cRun.attempt
      );
      assert.equal(cVerify.outcome, 'passed');
      const mainBefore = mainDigest(path.join(setup.root, 'repo'));
      const full = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'joint-order-full'
      });
      assert.equal(full.state, 'completed');
      const fullStatus = setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: full.integrationId
      });
      assert.deepEqual(fullStatus.mappings.map(item => item.workstreamKey),
        ['B', 'B', 'A', 'C']);
      assert.deepEqual(fullStatus.mappings.map(item => item.sequence),
        [1, 2, 3, 4]);
      const cTree = gitRun(GIT, [
        'rev-parse',
        `${setup.repository.getAgentRun({
          projectId: setup.projectId,
          missionId: setup.missionId,
          id: cRun.runId
        }).headCommit}^{tree}`
      ], path.join(setup.root, 'repo')).stdout.trim();
      assert.equal(full.finalTree, cTree);
      assert.equal(mainDigest(path.join(setup.root, 'repo')), mainBefore);
      item('J02', 'predecessor missing -> B,A ready -> reuse -> stale reject -> B,B,A,C full tree',
        `baseline=${baselineRows[0].id}; C base=${cPrepared.baseCommit}; mappings=4`);
    } finally {
      await setup.cleanup();
    }
  }

  // J02 continued: real integration conflict, rollback, retry and source preservation.
  {
    const checks = trustedChecks();
    let injectConflict = true;
    const setup = await createWorktreeFixture({
      name: 'joint-conflict-retry',
      workstreams: current => [
        workstream(current, 'A'),
        workstream(current, 'B')
      ],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks,
      integrationBeforeApply: async ({
        workspacePath, integrationId, sequence, source, beforeCommit
      }) => {
        if (!injectConflict || source.workstreamKey !== 'B') return;
        const sidePath = path.join(ROOT, `joint-conflict-side-${sequence}`);
        const sideBranch = `joint-conflict-${integrationId.slice(-8)}`;
        gitRun(GIT, [
          'worktree', 'add', '-b', sideBranch, sidePath, beforeCommit
        ], workspacePath);
        mkdirSync(path.join(sidePath, 'src', 'b'), { recursive: true });
        writeFileSync(path.join(sidePath, 'src', 'b', 'output.txt'),
          'side\n', 'utf8');
        gitRun(GIT, ['add', '--', 'src/b/output.txt'], sidePath);
        gitRun(GIT, ['commit', '-m', 'side conflict'], sidePath);
        mkdirSync(path.join(workspacePath, 'src', 'b'), { recursive: true });
        writeFileSync(path.join(workspacePath, 'src', 'b', 'output.txt'),
          'local\n', 'utf8');
        gitRun(GIT, ['add', '--', 'src/b/output.txt'], workspacePath);
        gitRun(GIT, ['commit', '-m', 'local conflict'], workspacePath);
        const local = gitRun(GIT, ['rev-parse', 'HEAD'], workspacePath)
          .stdout.trim();
        assert.notEqual(gitRun(
          GIT, ['merge', sideBranch], workspacePath, { allowFailure: true }
        ).status, 0);
        gitRun(GIT, ['update-ref', 'HEAD', beforeCommit, local], workspacePath);
        gitRun(GIT, ['worktree', 'remove', sidePath], workspacePath);
      }
    });
    try {
      const a = await setup.executeRun(setup.taskByKey('A'));
      const b = await setup.executeRun(setup.taskByKey('B'));
      const mainBefore = mainDigest(path.join(setup.root, 'repo'));
      const error = await expectCode(setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'joint-conflict'
      }), 'INTEGRATION_CONFLICT');
      const oldId = error.details.integrationId;
      const old = setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: oldId
      });
      assert.equal(old.state, 'conflict');
      assert.equal(old.mappings.at(-1).status, 'conflict');
      const oldWorkspace = setup.manager.getManagedById(
        old.workspaceId, setup.projectId, setup.missionId
      );
      assert.equal(existsSync(oldWorkspace.path), true);
      const rollback = await setup.integration.rollbackIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: oldId,
        actor: 'owner',
        idempotencyKey: 'joint-conflict-rollback'
      });
      assert.equal(existsSync(oldWorkspace.path), true);
      assert.notEqual(rollback.workspaceId, old.workspaceId);
      assert.equal(rollback.commit, old.lastSuccessCommit);
      injectConflict = false;
      const retried = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'joint-conflict-retry'
      });
      assert.equal(retried.integrationId, rollback.integrationId);
      assert.equal(retried.state, 'completed');
      assert.equal(retried.mappingCount, 2);
      assert.equal(existsSync(oldWorkspace.path), true);
      assert.equal(existsSync(a.prepared.worktreePath), true);
      assert.equal(existsSync(b.prepared.worktreePath), true);
      assert.equal(mainDigest(path.join(setup.root, 'repo')), mainBefore);
      item('J02', 'real conflict -> preserve -> rollback A point -> retry completes',
        `old=${old.workspaceId} preserved; new=${rollback.workspaceId}; mapping=2`);
    } finally {
      await setup.cleanup();
    }
  }

  // J03: independent connections, same/different keys, cleanup race and COMMIT fault restart.
  {
    const checks = trustedChecks();
    const setup = await createWorktreeFixture({
      name: 'joint-concurrency-a',
      workstreams: current => [workstream(current, 'A')],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks
    });
    try {
      await setup.executeRun(setup.taskByKey('A'));
      const sameKey = await Promise.allSettled([
        setup.integration.prepareFullIntegration({
          projectId: setup.projectId,
          missionId: setup.missionId,
          actor: 'owner',
          idempotencyKey: 'concurrent-same-key'
        }),
        setup.integration.prepareFullIntegration({
          projectId: setup.projectId,
          missionId: setup.missionId,
          actor: 'owner',
          idempotencyKey: 'concurrent-same-key'
        })
      ]);
      assert.equal(sameKey.some(result => result.status === 'fulfilled'), true);
      assert.equal(setup.database.prepare('SELECT count(*) n FROM integration_bindings').get().n, 1);
      assert.equal(setup.database.prepare('SELECT count(*) n FROM integration_commits').get().n, 1);
      const ids = sameKey.filter(result => result.status === 'fulfilled')
        .map(result => result.value.integrationId);
      assert.equal(new Set(ids).size, 1);
      item('J03', 'same Integration key replay races to one binding/mapping',
        `fulfilled=${sameKey.filter(item => item.status === 'fulfilled').length}; bindings=1`);
    } finally {
      await setup.cleanup();
    }

    const different = await createWorktreeFixture({
      name: 'joint-concurrency-b',
      workstreams: current => [workstream(current, 'A')],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks
    });
    try {
      await different.executeRun(different.taskByKey('A'));
      const raced = await Promise.allSettled([
        different.integration.prepareFullIntegration({
          projectId: different.projectId,
          missionId: different.missionId,
          actor: 'owner',
          idempotencyKey: 'concurrent-different-a'
        }),
        different.integration.prepareFullIntegration({
          projectId: different.projectId,
          missionId: different.missionId,
          actor: 'owner',
          idempotencyKey: 'concurrent-different-b'
        })
      ]);
      assert.equal(raced.filter(item => item.status === 'fulfilled').length, 1);
      assert.equal(raced.filter(item => item.status === 'rejected').length, 1);
      assert.equal(different.database.prepare(
        'SELECT count(*) n FROM integration_bindings'
      ).get().n, 1);
      assert.equal(different.database.prepare(
        'SELECT count(*) n FROM managed_worktrees WHERE owner_kind=\'integration\''
      ).get().n, 1);
      item('J03', 'different keys racing one resource create one effect',
        `loser=${raced.find(item => item.status === 'rejected')?.reason?.code}`);
    } finally {
      await different.cleanup();
    }

    const cleanupFixture = await createWorktreeFixture({
      name: 'joint-cleanup-race',
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const run = await cleanupFixture.executeRun(cleanupFixture.taskByKey('A'));
      const managed = cleanupFixture.manager.getManagedByRun(
        cleanupFixture.projectId, cleanupFixture.missionId, run.created.runId
      );
      const decision = approvedDecision(cleanupFixture, {
        reason: 'concurrent cleanup',
        workspaceIds: [managed.id]
      }, 'race');
      const results = await Promise.allSettled([
        cleanupFixture.manager.cleanupWorkspace({
          projectId: cleanupFixture.projectId,
          missionId: cleanupFixture.missionId,
          workspaceId: managed.id,
          decisionId: decision.id,
          actor: 'owner',
          idempotencyKey: 'cleanup-race-a'
        }),
        cleanupFixture.manager.cleanupWorkspace({
          projectId: cleanupFixture.projectId,
          missionId: cleanupFixture.missionId,
          workspaceId: managed.id,
          decisionId: decision.id,
          actor: 'owner',
          idempotencyKey: 'cleanup-race-b'
        })
      ]);
      assert.equal(results.some(item => item.status === 'fulfilled'), true);
      assert.equal(results.filter(item =>
        item.status === 'rejected' && item.reason.code !== 'WORKTREE_RECOVERY_REQUIRED'
      ).length, 0);
      assert.equal(cleanupFixture.manager.getManagedById(
        managed.id, cleanupFixture.projectId, cleanupFixture.missionId
      ).state, 'cleaned');
      assert.equal(cleanupFixture.database.prepare(`SELECT count(*) n
        FROM worktree_operations WHERE operation_kind='cleanup'
          AND state='committed'`).get().n, 1);
      item('J03', 'concurrent cleanup keys preserve one effect and idempotent outcome',
        `fulfilled=${results.filter(item => item.status === 'fulfilled').length}; one committed cleanup`);
    } finally {
      await cleanupFixture.cleanup();
    }

    const fault = await createWorktreeFixture({
      name: 'joint-commit-fault',
      workstreams: current => [workstream(current, 'A')],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks
    });
    let reopened = null;
    try {
      await fault.executeRun(fault.taskByKey('A'));
      fault.database.exec(`
        CREATE TRIGGER fail_integration_mapping
        BEFORE INSERT ON integration_commits
        BEGIN SELECT RAISE(ABORT, 'injected mapping COMMIT failure'); END;
      `);
      await expectCode(fault.integration.prepareFullIntegration({
        projectId: fault.projectId,
        missionId: fault.missionId,
        actor: 'owner',
        idempotencyKey: 'mapping-fault'
      }), 'WORKTREE_RECOVERY_REQUIRED');
      const half = fault.integration.getStatus({
        projectId: fault.projectId,
        missionId: fault.missionId,
        integrationId: fault.database.prepare(`SELECT id FROM integration_bindings
          WHERE state='integrating'`).get().id
      });
      assert.equal(half.mappings.length, 0);
      const integrationWorkspace = fault.manager.getManagedById(
        half.workspaceId, fault.projectId, fault.missionId
      );
      const gitAhead = gitRun(GIT, ['rev-parse', 'HEAD'],
        integrationWorkspace.path).stdout.trim();
      assert.notEqual(gitAhead, half.currentCommit);
      fault.database.close();

      reopened = new DatabaseSync(fault.databaseFile);
      reopened.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
      reopened.exec('DROP TRIGGER fail_integration_mapping');
      const repository2 = createRepository({
        database: reopened,
        clock: fault.clock,
        runtimeMatrix: fault.runtimeMatrix
      });
      const manager2 = createWorktreeManager({
        database: reopened,
        repository: repository2,
        gitExecutable: GIT,
        dataDir: fault.dataDir,
        worktreeRoot: fault.worktreeRoot,
        projectRepositoryAuthorizer: ({
          projectId, repositoryPath
        }) => ({
          allowed: projectId === fault.projectId
            && path.resolve(repositoryPath).toLowerCase()
              === path.resolve(fault.mission.workspaceRoot).toLowerCase(),
          configuredPath: fault.mission.workspaceRoot
        }),
        reservedPaths: [
          fault.databaseFile,
          path.join(fault.dataDir, 'credentials'),
          path.join(fault.dataDir, 'backups')
        ],
        minFreeBytes: 1n,
        minFreePercent: 0,
        clock: fault.clock
      });
      const integration2 = createIntegrationManager({
        database: reopened,
        repository: repository2,
        runtimeMatrix: fault.runtimeMatrix,
        worktreeManager: manager2,
        ...checks,
        clock: fault.clock
      });
      const recovered = await integration2.prepareFullIntegration({
        projectId: fault.projectId,
        missionId: fault.missionId,
        actor: 'owner',
        idempotencyKey: 'mapping-fault'
      });
      assert.equal(recovered.integrationId, half.id);
      assert.equal(recovered.state, 'completed');
      assert.equal(recovered.mappingCount, 1);
      assert.equal(integration2.getStatus({
        projectId: fault.projectId,
        missionId: fault.missionId,
        integrationId: half.id
      }).mappings.length, 1);
      item('J03', 'Git commit before mapping DB COMMIT survives close/reopen reconciliation',
        `Git ahead=${gitAhead.slice(0, 8)}; recovered mapping=1; completed`);
    } finally {
      try { reopened?.close(); } catch { /* already closed */ }
      await fault.cleanup();
    }
  }

  // J04: replacements at Adapter preflight, verifier callback and integration apply boundary.
  {
    const external = path.join(ROOT, 'j04-external-target');
    mkdirSync(external, { recursive: true });
    writeFileSync(path.join(external, 'preserved.txt'), 'outside\n', 'utf8');
    const preflightContext = { path: null };
    let preflightCalls = 0;
    let executeCalls = 0;
    let verifierHook = null;
    const baseVerifier = deterministicVerifier();
    const verifier = {
      id: 'joint-verifier',
      async verify(context) {
        const result = await baseVerifier.verify(context);
        if (verifierHook) await verifierHook(context, result);
        return result;
      }
    };
    const setup = await createWorktreeFixture({
      name: 'joint-j04',
      workstreams: current => [workstream(current, 'A')],
      verifier,
      adapterOptions: {
        preflight: async context => {
          preflightCalls += 1;
          if (preflightContext.path
              && path.resolve(context.workspacePath).toLowerCase()
                === path.resolve(preflightContext.path).toLowerCase()) {
            preflightContext.restore = replaceWithJunction(
              context.workspacePath, external
            );
          }
        }
      }
    });
    try {
      const run = await setup.createRun(setup.taskByKey('A'));
      const prepared = await setup.prepareRun(run, 'j04-pre-adapter');
      await setup.enqueueRun({ runId: run.runId }, prepared.version);
      const claimed = await setup.claimRun(run);
      preflightContext.path = prepared.worktreePath;
      const replacedBeforePermit = await expectCode(setup.launchRun(
        run, claimed.generation
      ), 'WORKTREE_IDENTITY_MISMATCH');
      assert.equal(preflightCalls, 1);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM run_events
        WHERE run_id=? AND type='run.launch_requested'`).get(run.runId).n, 0);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM run_events
        WHERE run_id=? AND type='run.started'`).get(run.runId).n, 0);
      preflightContext.restore();
      preflightContext.path = null;
      executeCalls = setup.adapterCounter.calls;
      assert.equal(executeCalls, 0);
      item('J04', 'Adapter preflight path replacement rejected before permit/start',
        `preflight callbacks=${preflightCalls}; launchGranted=0; started=0`);

      const preservedRun = setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: run.runId
      });
      assert.equal(preservedRun.state, 'dispatching');
      assert.equal(preservedRun.worktreePath, prepared.worktreePath);
      item('J04', 'claimed pre-permit rejection preserved original Run and lease',
        `run=${run.runId} dispatching; no launch event`);
    } finally {
      await setup.cleanup();
    }

    // Verifier callback replacement on a separate clean fixture.
    let callbackCalls = 0;
    let callbackHook = null;
    const base2 = deterministicVerifier();
    const verifier2 = {
      id: 'joint-verifier-callback',
      async verify(context) {
        callbackCalls += 1;
        const result = await base2.verify(context);
        if (callbackHook) await callbackHook(context, result);
        return result;
      }
    };
    const verifyFixture = await createWorktreeFixture({
      name: 'joint-verifier-replace',
      workstreams: current => [workstream(current, 'A')],
      verifier: verifier2
    });
    try {
      const run = await verifyFixture.createRun(verifyFixture.taskByKey('A'));
      const prepared = await verifyFixture.prepareRun(run, 'callback');
      await verifyFixture.enqueueRun({ runId: run.runId }, prepared.version);
      const claimed = await verifyFixture.claimRun(run);
      const launched = await verifyFixture.launchRun(run, claimed.generation);
      assert.equal(launched.runState, 'blocked');
      const external2 = path.join(ROOT, 'j04-verify-outside');
      mkdirSync(external2, { recursive: true });
      let restore = null;
      callbackHook = async context => {
        restore = replaceWithJunction(context.workspacePath, external2);
      };
      const rejected = await expectCode(verifyFixture.verifyRun(
        run, claimed.generation, run.attempt
      ), 'WORKTREE_IDENTITY_MISMATCH');
      assert.equal(callbackCalls, 1);
      const after = verifyFixture.repository.getAgentRun({
        projectId: verifyFixture.projectId,
        missionId: verifyFixture.missionId,
        id: run.runId
      });
      const dispatch = verifyFixture.repository.getRunDispatch({
        projectId: verifyFixture.projectId,
        missionId: verifyFixture.missionId,
        runId: run.runId
      });
      assert.equal(after.state, 'blocked');
      assert.equal(dispatch.status, 'exited');
      assert.equal(verifyFixture.database.prepare(`SELECT count(*) n FROM run_events
        WHERE run_id=? AND type='run.verified'`).get(run.runId).n, 0);
      assert.equal(existsSync(path.join(external2, 'src')), false);
      restore();
      item('J04', 'verifier callback path replacement rejected after callback',
        `callback calls=1; Run remains blocked/exited; verified events=0`);
    } finally {
      await verifyFixture.cleanup();
    }

    // Integration boundary replacement after initial live check.
    const checks = trustedChecks();
    let replaceIntegration = true;
    const integrationFixture = await createWorktreeFixture({
      name: 'joint-integration-replace',
      workstreams: current => [workstream(current, 'A')],
      stepChecks: checks.stepChecks,
      finalChecks: checks.finalChecks,
      integrationBeforeApply: async ({ workspacePath }) => {
        if (!replaceIntegration) return;
        replaceWithJunction(workspacePath, external);
      }
    });
    try {
      const executed = await integrationFixture.executeRun(
        integrationFixture.taskByKey('A')
      );
      const mainBefore = mainDigest(path.join(integrationFixture.root, 'repo'));
      const error = await expectCode(
        integrationFixture.integration.prepareFullIntegration({
          projectId: integrationFixture.projectId,
          missionId: integrationFixture.missionId,
          actor: 'owner',
          idempotencyKey: 'integration-replace'
        }),
        'WORKTREE_IDENTITY_MISMATCH'
      );
      assert.equal(error.code, 'WORKTREE_IDENTITY_MISMATCH');
      assert.equal(integrationFixture.database.prepare(
        'SELECT count(*) n FROM integration_commits'
      ).get().n, 0);
      assert.equal(mainDigest(path.join(integrationFixture.root, 'repo')), mainBefore);
      assert.equal(existsSync(path.join(external, 'preserved.txt')), true);
      replaceIntegration = false;
      item('J04', 'integration workspace replaced after live check rejected before mapping',
        'mapping=0; external target preserved; main unchanged');
    } finally {
      await integrationFixture.cleanup();
    }

    const cleanupFixture = await createWorktreeFixture({
      name: 'joint-cleanup-replace',
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const executed = await cleanupFixture.executeRun(
        cleanupFixture.taskByKey('A')
      );
      const managedRun = cleanupFixture.manager.getManagedByRun(
        cleanupFixture.projectId,
        cleanupFixture.missionId,
        executed.created.runId
      );
      const cleanupExternal = path.join(ROOT, 'j04-cleanup-target');
      mkdirSync(cleanupExternal, { recursive: true });
      writeFileSync(path.join(cleanupExternal, 'keep.txt'), 'keep\n', 'utf8');
      const cleanupDecision = approvedDecision(cleanupFixture, {
        reason: 'fixture accepted for cleanup replacement counterexample',
        workspaceIds: [managedRun.id]
      }, 'j04-cleanup');
      const restoreCleanup = replaceWithJunction(
        managedRun.path, cleanupExternal
      );
      await expectCode(cleanupFixture.manager.cleanupWorkspace({
        projectId: cleanupFixture.projectId,
        missionId: cleanupFixture.missionId,
        workspaceId: managedRun.id,
        decisionId: cleanupDecision.id,
        actor: 'owner',
        idempotencyKey: 'j04-cleanup-replaced'
      }), 'WORKTREE_IDENTITY_MISMATCH');
      assert.equal(existsSync(path.join(cleanupExternal, 'keep.txt')), true);
      assert.equal(cleanupFixture.manager.getManagedById(
        managedRun.id, cleanupFixture.projectId, cleanupFixture.missionId
      ).state, 'snapshot_ready');
      restoreCleanup();
      item('J04', 'cleanup path replacement rejected before removal',
        'Worktree state remains snapshot_ready; external file preserved');
    } finally {
      await cleanupFixture.cleanup();
    }
  }

  // J05: two self-review rounds with explicit external-entry and cross-module regressions.
  {
    const setup = await createWorktreeFixture({
      name: 'joint-self-review',
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const run = await setup.createRun(setup.taskByKey('A'));
      await expectCode(setup.lifecycle.bindWorkspace(
        managerAction(setup, 'bind-workspace'), {
          missionId: setup.missionId,
          runId: run.runId,
          expectedVersion: run.version,
          worktreePath: path.join(setup.root, 'caller-chosen'),
          branch: 'caller/choice',
          baseCommit: setup.mission.baseCommit,
          idempotencyKey: 'caller-path'
        }
      ), 'INVALID_RUN_LIFECYCLE_COMMAND');
      await expectCode(setup.lifecycle.prepareExecutionWorkspace(
        workerAction(setup, 'bind-workspace'), {
          missionId: setup.missionId,
          runId: run.runId,
          expectedVersion: run.version,
          idempotencyKey: 'worker-prepare'
        }
      ), 'PERMISSION_DENIED');
      const prepared = await setup.prepareRun(run, 'self-review');
      const mainRepository = path.join(setup.root, 'repo');
      const dirty = path.join(mainRepository, 'dirty-after-success.txt');
      writeFileSync(dirty, 'user edit\n', 'utf8');
      const replayWhileDirty = await setup.lifecycle.prepareExecutionWorkspace(
        managerAction(setup, 'bind-workspace'), {
          missionId: setup.missionId,
          runId: run.runId,
          expectedVersion: run.version,
          idempotencyKey: setup.database.prepare(`SELECT idempotency_key
            FROM worktree_operations WHERE operation_kind='create_run' AND run_id=?`)
            .get(run.runId).idempotency_key
        }
      );
      assert.equal(replayWhileDirty.replayed, true);
      rmSync(dirty);

      const result = await (async () => {
        await setup.enqueueRun({ runId: run.runId }, prepared.version);
        const claim = await setup.claimRun(run);
        await setup.launchRun(run, claim.generation);
        return await setup.verifyRun(run, claim.generation, run.attempt);
      })();
      assert.equal(result.outcome, 'passed');
      const managed = setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, run.runId
      );
      const decision = approvedDecision(setup, {
        reason: 'self-review cleanup key collision',
        workspaceIds: [managed.id]
      }, 'self-review');
      const operationKey = setup.database.prepare(`SELECT idempotency_key
        FROM worktree_operations WHERE operation_kind='create_run' AND run_id=?`)
        .get(run.runId).idempotency_key;
      await expectCode(setup.manager.cleanupWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        workspaceId: managed.id,
        decisionId: decision.id,
        actor: 'owner',
        idempotencyKey: operationKey
      }), 'IDEMPOTENCY_KEY_CONFLICT');
      assert.equal(existsSync(managed.path), true);
      assert.equal(setup.manager.getManagedById(
        managed.id, setup.projectId, setup.missionId
      ).state, 'snapshot_ready');
      item('J05', 'round 1 external-entry audit: trusted role, derived path and dirty-state replay',
        'forged path rejected; worker role denied; authorized replay survives main dirty');
      item('J05', 'round 2 unlisted combination regression: cross-operation key reuse cannot delete',
        'IDEMPOTENCY_KEY_CONFLICT; source Worktree preserved');
    } finally {
      await setup.cleanup();
    }
  }
} finally {
  try { removeTemporaryTree(ROOT); }
  catch (error) { console.error(`joint cleanup warning: ${error.message}`); }
}

console.log('Worktree joint acceptance tests passed: J01-J05 with R4-A01/A02');
