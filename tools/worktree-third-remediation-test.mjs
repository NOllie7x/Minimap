import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parsePorcelainV2Status } from '../server/git-runtime.js';
import { createIntegrationManager } from '../server/integration-manager.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import {
  createMissionRunLifecycleService
} from '../server/mission-run-lifecycle-service.js';
import { createRepository } from '../server/repository.js';
import {
  createWorktreeManager, worktreeDigestJson
} from '../server/worktree-manager.js';
import {
  createWorktreeFixture, gitRun, workstream
} from './worktree-test-fixture.mjs';

const selected = new Set(process.argv.slice(2));

function one(setup, query, ...params) {
  return setup.database.prepare(query).get(...params);
}

function rows(setup, query, ...params) {
  return setup.database.prepare(query).all(...params);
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

const completeStepChecks = [check('third-step', 'test')];
const completeFinalChecks = [
  check('third-test', 'test'),
  check('third-build', 'build'),
  check('third-lint', 'lint')
];

function integrationManager(setup, options = {}) {
  return createIntegrationManager({
    database: setup.database,
    repository: setup.repository,
    runtimeMatrix: setup.runtimeMatrix,
    worktreeManager: setup.manager,
    clock: setup.clock,
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks,
    ...options
  });
}

function restartedExecutionServices(setup, integration, options = {}) {
  const launcher = createMissionRunLauncher({
    repository: setup.repository,
    runtimeMatrix: setup.runtimeMatrix,
    adapters: [setup.adapter],
    worktreeManager: setup.manager,
    integrationManager: integration,
    currentTime: () => setup.clock().toISOString(),
    ...options
  });
  const lifecycle = createMissionRunLifecycleService({
    repository: setup.repository,
    runtimeMatrix: setup.runtimeMatrix,
    launcher,
    worktreeManager: setup.manager,
    integrationManager: integration,
    clock: setup.clock
  });
  const managerContext = createTrustedMissionRunContext({
    actor: 'owner',
    projectId: setup.projectId,
    missionId: setup.missionId,
    role: 'manager',
    actions: ['enqueue-run']
  });
  const workerContext = createTrustedMissionRunContext({
    actor: 'worker',
    projectId: setup.projectId,
    missionId: setup.missionId,
    role: 'worker',
    actions: ['claim-run', 'launch']
  });
  return {
    launcher,
    lifecycle,
    enqueue: (runId, expectedVersion, key) =>
      lifecycle.enqueueExecutionRun(managerContext, {
        missionId: setup.missionId,
        runId,
        expectedVersion,
        idempotencyKey: key
      }),
    claim: (runId, key) =>
      lifecycle.claimExecutionRun(workerContext, {
        missionId: setup.missionId,
        runId,
        ttlSeconds: 300,
        idempotencyKey: key
      }),
    launch: (runId, expectedGeneration, key) =>
      launcher.launch(workerContext, {
        runId,
        expectedGeneration,
        idempotencyKey: key
      })
  };
}

function prepareFull(setup, manager, key) {
  return manager.prepareFullIntegration(params(setup, key));
}

function managedByRun(setup, runId) {
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, runId
  );
}

async function caseH06() {
  const ordinary = parsePorcelainV2Status(Buffer.from(
    '1 AM N... 100644 100644 100644 '
      + `${'0'.repeat(40)} ${'0'.repeat(40)} src/a/output.txt\0`
      + `u UU N... 100644 100644 100644 100644 ${
        '0'.repeat(40)} ${'0'.repeat(40)} ${'0'.repeat(40)} `
      + 'src/a/conflict.txt\0',
    'utf8'
  ));
  assert.equal(ordinary.malformed, false);
  assert.deepEqual(ordinary.entries.map(entry => ({
    kind: entry.kind,
    xy: entry.xy,
    staged: entry.staged,
    unstaged: entry.unstaged,
    conflict: entry.conflict
  })), [
    { kind: 'ordinary', xy: 'AM', staged: true, unstaged: true, conflict: false },
    { kind: 'unmerged', xy: 'UU', staged: true, unstaged: true, conflict: true }
  ]);

  const partial = await createWorktreeFixture({
    name: 'third-h06-partial-staged',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    await partial.executeRun(partial.taskByKey('A'));
    let workspacePath = null;
    let before = null;
    const manager = integrationManager(partial, {
      beforeApply: async ({ workspacePath: directory }) => {
        workspacePath = directory;
        const target = path.join(directory, 'src', 'a', 'output.txt');
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, 'pending\n');
        git(partial, directory, 'add', '--', 'src/a/output.txt');
        writeFileSync(target, 'pending too\n');
        before = {
          head: git(partial, directory, 'rev-parse', 'HEAD'),
          index: git(partial, directory, 'ls-files', '-s'),
          content: readFileSync(target, 'utf8')
        };
      }
    });
    const result = await attempt(() =>
      prepareFull(partial, manager, 'partial-staged')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.ok(workspacePath && before);
    assert.equal(git(partial, workspacePath, 'rev-parse', 'HEAD'), before.head);
    assert.equal(git(partial, workspacePath, 'ls-files', '-s'), before.index);
    assert.equal(
      readFileSync(path.join(workspacePath, 'src', 'a', 'output.txt'), 'utf8'),
      before.content
    );
    assert.equal(one(partial, `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(one(partial, `SELECT count(*) n FROM integration_checks`).n, 0);
    assert.equal(one(partial, `SELECT state FROM integration_bindings
      ORDER BY generation DESC LIMIT 1`).state, 'failed');
  } finally {
    await partial.cleanup();
  }

  const ignored = await createWorktreeFixture({
    name: 'third-h06-ignored-target',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    await ignored.executeRun(ignored.taskByKey('A'));
    writeFileSync(
      path.join(ignored.mission.workspaceRoot, '.git', 'info', 'exclude'),
      'src/a/output.txt\n'
    );
    let workspacePath = null;
    let before = null;
    const manager = integrationManager(ignored, {
      beforeApply: async ({ workspacePath: directory }) => {
        workspacePath = directory;
        const target = path.join(directory, 'src', 'a', 'output.txt');
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, 'ignored external bytes\n');
        assert.equal(
          git(ignored, directory, 'check-ignore', 'src/a/output.txt'),
          'src/a/output.txt'
        );
        before = {
          head: git(ignored, directory, 'rev-parse', 'HEAD'),
          index: git(ignored, directory, 'ls-files', '-s'),
          content: readFileSync(target, 'utf8')
        };
      }
    });
    const result = await attempt(() =>
      prepareFull(ignored, manager, 'ignored-target')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.ok(workspacePath && before);
    const target = path.join(workspacePath, 'src', 'a', 'output.txt');
    assert.equal(git(ignored, workspacePath, 'rev-parse', 'HEAD'), before.head);
    assert.equal(git(ignored, workspacePath, 'ls-files', '-s'), before.index);
    assert.equal(readFileSync(target, 'utf8'), before.content);
    assert.equal(one(ignored, `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(one(ignored, `SELECT count(*) n FROM integration_checks`).n, 0);
  } finally {
    await ignored.cleanup();
  }

  const nested = await createWorktreeFixture({
    name: 'third-h06-nested-ignored',
    workstreams: current => [workstream(current, 'A', {
      read_only_scope: ['src/a/cache/**'],
      write_scope: ['src/a/cache/**'],
      expected_artifacts: ['src/a/cache/output.txt']
    })],
    adapterOptions: { pathKeyByWorkstream: { A: 'a/cache' } }
  });
  try {
    await nested.executeRun(nested.taskByKey('A'));
    writeFileSync(
      path.join(nested.mission.workspaceRoot, '.git', 'info', 'exclude'),
      'src/a/cache/\n'
    );
    let before = null;
    let workspacePath = null;
    const manager = integrationManager(nested, {
      beforeApply: async ({ workspacePath: directory }) => {
        workspacePath = directory;
        const target = path.join(directory, 'src', 'a', 'cache', 'output.txt');
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, 'nested ignored bytes\n');
        assert.equal(
          git(nested, directory, 'check-ignore', 'src/a/cache/output.txt'),
          'src/a/cache/output.txt'
        );
        before = readFileSync(target, 'utf8');
      }
    });
    const result = await attempt(() =>
      prepareFull(nested, manager, 'nested-ignored')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.ok(workspacePath);
    assert.equal(
      readFileSync(
        path.join(workspacePath, 'src', 'a', 'cache', 'output.txt'), 'utf8'
      ),
      before
    );
    assert.equal(one(nested, `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(one(nested, `SELECT count(*) n FROM integration_checks`).n, 0);
  } finally {
    await nested.cleanup();
  }

  const priorRule = await createWorktreeFixture({
    name: 'third-h06-prior-ignore-rule',
    workstreams: current => [workstream(current, 'A')],
    adapterOptions: {
      afterCommit: async ({ context, gitExecutable }) => {
        const rulePath = path.join(context.workspacePath, 'src', 'a', '.gitignore');
        writeFileSync(rulePath, 'late-ignored.txt\n');
        gitRun(gitExecutable,
          ['add', '--', 'src/a/.gitignore'], context.workspacePath);
        gitRun(gitExecutable,
          ['commit', '-m', 'ignore late output'], context.workspacePath);
        const latePath = path.join(
          context.workspacePath, 'src', 'a', 'late-ignored.txt'
        );
        writeFileSync(latePath, 'source late output\n');
        gitRun(gitExecutable,
          ['add', '-f', '--', 'src/a/late-ignored.txt'], context.workspacePath);
        gitRun(gitExecutable,
          ['commit', '-m', 'add ignored late output'], context.workspacePath);
      }
    }
  });
  try {
    await priorRule.executeRun(priorRule.taskByKey('A'));
    let workspacePath = null;
    let before = null;
    const manager = integrationManager(priorRule, {
      beforeApply: async ({ workspacePath: directory, sequence }) => {
        if (sequence !== 3) return;
        workspacePath = directory;
        const target = path.join(
          directory, 'src', 'a', 'late-ignored.txt'
        );
        writeFileSync(target, 'external ignored late bytes\n');
        assert.equal(
          git(priorRule, directory, 'check-ignore', 'src/a/late-ignored.txt'),
          'src/a/late-ignored.txt'
        );
        before = {
          head: git(priorRule, directory, 'rev-parse', 'HEAD'),
          index: git(priorRule, directory, 'ls-files', '-s'),
          content: readFileSync(target, 'utf8')
        };
      }
    });
    const result = await attempt(() =>
      prepareFull(priorRule, manager, 'prior-ignore-rule')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.ok(workspacePath && before);
    const target = path.join(workspacePath, 'src', 'a', 'late-ignored.txt');
    assert.equal(git(priorRule, workspacePath, 'rev-parse', 'HEAD'), before.head);
    assert.equal(git(priorRule, workspacePath, 'ls-files', '-s'), before.index);
    assert.equal(readFileSync(target, 'utf8'), before.content);
    assert.equal(one(priorRule, `SELECT count(*) n FROM integration_commits`).n, 2);
    assert.equal(one(priorRule, `SELECT count(*) n FROM integration_checks`).n, 2);
  } finally {
    await priorRule.cleanup();
  }

  const normal = await createWorktreeFixture({
    name: 'third-h06-normal-control',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    await normal.executeRun(normal.taskByKey('A'));
    const result = await prepareFull(
      normal, integrationManager(normal), 'normal-control'
    );
    assert.equal(result.state, 'completed');
    assert.equal(result.verified, true);
    assert.equal(result.mappingCount, 1);
    assert.equal(one(normal, `SELECT count(*) n FROM integration_checks`).n, 4);
  } finally {
    await normal.cleanup();
  }

  const recovery = await createWorktreeFixture({
    name: 'third-h06-recovery-boundary',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    await recovery.executeRun(recovery.taskByKey('A'));
    recovery.database.exec(`
      CREATE TABLE third_h06_probe(x INTEGER PRIMARY KEY);
      CREATE TABLE third_h06_child(
        x INTEGER REFERENCES third_h06_probe(x)
          DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER third_h06_mapping_failure
        AFTER INSERT ON integration_commits
      BEGIN
        INSERT INTO third_h06_child VALUES (1);
      END;
    `);
    const failed = await attempt(() =>
      prepareFull(recovery, integrationManager(recovery), 'recovery-fault')
    );
    assert.ok(failed.error);
    assert.equal(one(recovery, `SELECT count(*) n FROM integration_commits`).n, 0);
    recovery.database.exec(`
      DROP TRIGGER third_h06_mapping_failure;
      DROP TABLE third_h06_child;
      DROP TABLE third_h06_probe;
    `);
    const binding = one(recovery, `SELECT * FROM integration_bindings
      ORDER BY generation DESC LIMIT 1`);
    assert.ok(binding);
    const integrationManaged = recovery.manager.getManagedById(
      binding.workspace_id, recovery.projectId, recovery.missionId
    );
    const ignoredPath = path.join(
      integrationManaged.path, 'src', 'a', 'cold-recovery.txt'
    );
    writeFileSync(ignoredPath, 'recovery external bytes\n');
    writeFileSync(
      path.join(recovery.mission.workspaceRoot, '.git', 'info', 'exclude'),
      'src/a/cold-recovery.txt\n'
    );
    assert.equal(
      git(recovery, integrationManaged.path,
        'check-ignore', 'src/a/cold-recovery.txt'),
      'src/a/cold-recovery.txt'
    );

    reopenFixture(recovery);
    const recovered = await attempt(() =>
      prepareFull(
        recovery,
        integrationManager(recovery),
        'recovery-after-reopen'
      )
    );
    assert.equal(recovered.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(readFileSync(ignoredPath, 'utf8'), 'recovery external bytes\n');
    assert.equal(one(recovery, `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(one(recovery, `SELECT count(*) n FROM integration_checks`).n, 0);
  } finally {
    await recovery.cleanup();
  }

  console.log('ok: R4-H06 ignored-file protection and unmerged status classification');
}

async function attempt(fn) {
  try { return { value: await fn() }; }
  catch (error) {
    return { error: error?.code || error?.name, reason: error?.message };
  }
}

async function expectCode(promise, code, label = '') {
  const result = await attempt(() => promise);
  assert.equal(result.error, code, `${label}: ${JSON.stringify(result)}`);
  return result;
}

function approveDecision(setup, type, resolution, suffix) {
  const common = {
    projectId: setup.projectId,
    missionId: setup.missionId
  };
  const decision = setup.repository.createHumanDecision({
    ...common,
    type,
    title: `Third remediation ${suffix}`,
    question: 'Approve this exact fixture action?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `third-decision-${suffix}`,
    requestId: `third-decision-request-${suffix}`
  });
  setup.repository.resolveHumanDecision({
    ...common,
    decisionId: decision.id,
    outcome: 'approved',
    resolution,
    resolvedBy: 'owner',
    idempotencyKey: `third-resolve-${suffix}`,
    requestId: `third-resolve-request-${suffix}`
  });
  return decision.id;
}

function managerOptions(setup, database, repository, runtime = null) {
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
    clock: setup.clock,
    ...(runtime ? { runtime } : {})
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
  return setup;
}

function openSecondWorktreeConnection(setup) {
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

async function finishPreparedRun(setup, created, prepared) {
  await setup.enqueueRun({ runId: created.runId }, prepared.version);
  const claimed = await setup.claimRun(created);
  const launched = await setup.launchRun(created, claimed.generation);
  if (launched.runState === 'blocked') {
    const verified = await setup.verifyRun(
      created, claimed.generation, created.attempt
    );
    assert.equal(verified.outcome, 'passed');
  }
}

function assertTargetEffectCount(setup, expected) {
  assert.equal(one(setup, `SELECT count(*) n FROM run_events
    WHERE type='worktree.cleaned'`).n, expected);
}

async function caseH01() {
  const mixed = await createWorktreeFixture({
    name: 'third-h01-mixed-targets',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await mixed.executeRun(mixed.taskByKey('A'));
    const managedA = managedByRun(mixed, a.created.runId);
    const createdB = await mixed.createRun(mixed.taskByKey('B'));
    await mixed.prepareRun(createdB);
    const managedB = managedByRun(mixed, createdB.runId);
    const pendingDecisionIds = [];
    for (const [suffix, workspaceIds] of [
      ['pending-order-ab', [managedA.id, managedB.id]],
      ['pending-order-ba', [managedB.id, managedA.id]]
    ]) {
      const decisionId = approveDecision(mixed, 'final_acceptance', {
        workspaceIds,
        deleteBranches: true,
        reason: 'dispose of the whole approved set'
      }, suffix);
      pendingDecisionIds.push(decisionId);
      await expectCode(mixed.manager.cleanupWorkspace({
        ...params(mixed, `clean-${suffix}`),
        workspaceId: managedA.id,
        decisionId
      }), 'WORKTREE_CLEANUP_UNAVAILABLE');
      assert.equal(existsSync(managedA.path), true);
      assert.equal(existsSync(managedB.path), true);
      assert.equal(git(mixed, mixed.mission.workspaceRoot,
        'rev-parse', `refs/heads/${managedA.branch}`), git(
        mixed, managedA.path, 'rev-parse', 'HEAD'
      ));
      assert.equal(git(mixed, mixed.mission.workspaceRoot,
        'rev-parse', `refs/heads/${managedB.branch}`), managedB.baseCommit);
      assertTargetEffectCount(mixed, 0);
    }
    const frozen = JSON.parse(one(mixed, `SELECT resolution_json
      FROM human_decisions WHERE id=?`, pendingDecisionIds[0]
    ).resolution_json).cleanupBindings.workspaces;
    assert.equal(frozen[managedA.id].snapshotId !== null, true);
    assert.equal(frozen[managedB.id].snapshotId, null);
    assert.equal(frozen[managedB.id].runStateAtResolution, 'pending');
  } finally {
    await mixed.cleanup();
  }

  const completed = await createWorktreeFixture({
    name: 'third-h01-completed-targets',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await completed.executeRun(completed.taskByKey('A'));
    const b = await completed.executeRun(completed.taskByKey('B'));
    const managedA = managedByRun(completed, a.created.runId);
    const managedB = managedByRun(completed, b.created.runId);
    const aHead = git(completed, managedA.path, 'rev-parse', 'HEAD');
    const base = git(completed, completed.mission.workspaceRoot,
      'rev-parse', 'HEAD');
    for (const [suffix, workspaceIds, resolution] of [
      ['wrong-b', [managedA.id, managedB.id], {
        workspaceVersions: { [managedA.id]: aHead, [managedB.id]: base }
      }],
      ['wrong-b-reversed', [managedB.id, managedA.id], {
        workspaceVersions: { [managedA.id]: aHead, [managedB.id]: base }
      }],
      ['contradictory-map', [managedA.id, managedB.id], {
        workspaceVersions: { [managedA.id]: aHead },
        expectedHeads: { [managedA.id]: base }
      }],
      ['contradictory-single', [managedA.id], {
        workspaceVersions: { [managedA.id]: aHead },
        expectedHead: base
      }]
    ]) {
      const decisionId = approveDecision(completed, 'final_acceptance', {
        workspaceIds,
        deleteBranches: true,
        reason: 'verify every declared target version',
        ...resolution
      }, suffix);
      await expectCode(completed.manager.cleanupWorkspace({
        ...params(completed, `clean-${suffix}`),
        workspaceId: managedA.id,
        decisionId
      }), 'WORKTREE_CLEANUP_UNAVAILABLE', suffix);
      assert.equal(existsSync(managedA.path), true);
      assert.equal(existsSync(managedB.path), true);
      assertTargetEffectCount(completed, 0);
    }
  } finally {
    await completed.cleanup();
  }

  const sequence = await createWorktreeFixture({
    name: 'third-h01-sequential-targets',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await sequence.executeRun(sequence.taskByKey('A'));
    const b = await sequence.executeRun(sequence.taskByKey('B'));
    const managedA = managedByRun(sequence, a.created.runId);
    const managedB = managedByRun(sequence, b.created.runId);
    const decisionId = approveDecision(sequence, 'final_acceptance', {
      workspaceIds: [managedA.id, managedB.id],
      deleteBranches: true,
      reason: 'dispose each explicit target after verifying the full set'
    }, 'sequence');
    const cleanA = await sequence.manager.cleanupWorkspace({
      ...params(sequence, 'clean-sequence-a'),
      workspaceId: managedA.id,
      decisionId
    });
    assert.equal(cleanA.pathRemoved, true);
    assert.equal(existsSync(managedA.path), false);
    assert.equal(existsSync(managedB.path), true);
    assertTargetEffectCount(sequence, 1);

    reopenFixture(sequence);
    const cleanB = await sequence.manager.cleanupWorkspace({
      ...params(sequence, 'clean-sequence-b'),
      workspaceId: managedB.id,
      decisionId
    });
    assert.equal(cleanB.pathRemoved, true);
    assert.equal(existsSync(managedB.path), false);
    assertTargetEffectCount(sequence, 2);
    const replay = await sequence.manager.cleanupWorkspace({
      ...params(sequence, 'clean-sequence-a'),
      workspaceId: managedA.id,
      decisionId
    });
    assert.equal(replay.reused, true);
    assertTargetEffectCount(sequence, 2);
    assert.deepEqual(rows(sequence, `SELECT state FROM managed_worktrees
      ORDER BY id`).map(row => row.state), ['cleaned', 'cleaned']);
  } finally {
    await sequence.cleanup();
  }

  const lateFinal = await createWorktreeFixture({
    name: 'third-h01-late-final',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await lateFinal.executeRun(lateFinal.taskByKey('A'));
    const managedA = managedByRun(lateFinal, a.created.runId);
    const createdB = await lateFinal.createRun(lateFinal.taskByKey('B'));
    const preparedB = await lateFinal.prepareRun(createdB);
    const managedB = managedByRun(lateFinal, createdB.runId);
    const decisionId = approveDecision(lateFinal, 'final_acceptance', {
      workspaceIds: [managedA.id, managedB.id],
      deleteBranches: true,
      reason: 'decision captured before B had an accepted final'
    }, 'late-final');
    await finishPreparedRun(lateFinal, createdB, preparedB);
    await expectCode(lateFinal.manager.cleanupWorkspace({
      ...params(lateFinal, 'clean-after-late-final'),
      workspaceId: managedA.id,
      decisionId
    }), 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(managedA.path), true);
    assert.equal(existsSync(managedB.path), true);
    assertTargetEffectCount(lateFinal, 0);
  } finally {
    await lateFinal.cleanup();
  }

  const dirtySibling = await createWorktreeFixture({
    name: 'third-h01-dirty-sibling',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const a = await dirtySibling.executeRun(dirtySibling.taskByKey('A'));
    const b = await dirtySibling.executeRun(dirtySibling.taskByKey('B'));
    const managedA = managedByRun(dirtySibling, a.created.runId);
    const managedB = managedByRun(dirtySibling, b.created.runId);
    const decisionId = approveDecision(dirtySibling, 'final_acceptance', {
      workspaceIds: [managedA.id, managedB.id],
      deleteBranches: true,
      reason: 'all approved targets must still match the accepted set'
    }, 'dirty-sibling');
    writeFileSync(path.join(managedB.path, 'late-untracked.txt'), 'late\n');
    await expectCode(dirtySibling.manager.cleanupWorkspace({
      ...params(dirtySibling, 'clean-dirty-sibling'),
      workspaceId: managedA.id,
      decisionId
    }), 'WORKTREE_NOT_CLEAN');
    assert.equal(existsSync(managedA.path), true);
    assert.equal(existsSync(managedB.path), true);
    assertTargetEffectCount(dirtySibling, 0);
  } finally {
    await dirtySibling.cleanup();
  }

  console.log('ok: R4-H01 approved-set identity, state and version validation');
}

function registeredWorktree(setup, target) {
  const normalizedTarget = target.replaceAll('\\', '/');
  return git(setup, setup.mission.workspaceRoot, 'worktree', 'list', '--porcelain')
    .replaceAll('\\', '/')
    .split(/\r?\n/)
    .includes(`worktree ${normalizedTarget}`);
}

async function createHistoricalResumeFixture(name) {
  const setup = await createWorktreeFixture({
    name,
    workstreams: current => [workstream(current, 'A')],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks,
    adapterOptions: {
      afterCommit: async ({ context, gitExecutable }) => {
        const target = path.join(context.workspacePath, 'src', 'a', 'two.txt');
        writeFileSync(target, 'two\n');
        gitRun(gitExecutable,
          ['add', '--', 'src/a/two.txt'], context.workspacePath);
        gitRun(gitExecutable,
          ['commit', '-m', 'second source commit'], context.workspacePath);
      }
    }
  });
  const executed = await setup.executeRun(setup.taskByKey('A'));
  const sourceTree = git(
    setup, executed.prepared.worktreePath, 'rev-parse', 'HEAD^{tree}'
  );
  const initial = integrationManager(setup, {
    stepChecks: completeStepChecks,
    finalChecks: [check('third-lint', 'lint', 'process.exit(8)')]
  });
  const failed = await prepareFull(setup, initial, `${name}-start`);
  assert.equal(failed.state, 'checks_failed');
  assert.equal(one(setup, `SELECT count(*) n FROM integration_commits`).n, 2);
  const rolledBack = await initial.rollbackIntegration({
    ...params(setup, `${name}-rollback`),
    integrationId: failed.integrationId
  });
  assert.ok(rolledBack.integrationId);
  assert.equal(one(setup, `SELECT count(*) n FROM integration_commits
    WHERE integration_id=?`, rolledBack.integrationId).n, 2);
  assert.equal(one(setup, `SELECT count(*) n FROM integration_checks
    WHERE integration_id=?`, rolledBack.integrationId).n, 0);
  reopenFixture(setup);
  return { setup, sourceTree, integrationId: rolledBack.integrationId };
}

function latestIntegrationFailureEvidence(setup) {
  const entries = rows(setup, `SELECT operation_kind,state,error_code,evidence_json
    FROM worktree_operations
    WHERE operation_kind IN ('integration','recover')
      AND error_code IS NOT NULL
    ORDER BY created_at,id`);
  const row = entries.findLast(entry =>
    entry.evidence_json?.includes('isolatedVerificationWorkspace')
  ) || entries.at(-1);
  assert.ok(row);
  return JSON.parse(row.evidence_json || '{}');
}

async function caseH02() {
  const dirty = await createHistoricalResumeFixture('third-h02-dirty');
  try {
    const marker = path.join(dirty.setup.root, 'dirty-marker.json');
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        fs.writeFileSync('keep.txt','fixture');
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:process.cwd()}));
      }
    `;
    const manager = integrationManager(dirty.setup, {
      stepChecks: [check('third-step', 'test', command)]
    });
    const result = await attempt(() =>
      prepareFull(dirty.setup, manager, 'dirty-resume')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.ok(seen.p.includes('.integration-verify'));
    assert.equal(existsSync(path.join(seen.p, 'keep.txt')), true);
    assert.equal(readFileSync(path.join(seen.p, 'keep.txt'), 'utf8'), 'fixture');
    assert.equal(registeredWorktree(dirty.setup, seen.p), true);
    const binding = one(dirty.setup, `SELECT * FROM integration_bindings
      WHERE id=?`, dirty.integrationId);
    assert.equal(binding.last_success_commit, binding.base_commit);
    assert.equal(one(dirty.setup, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, dirty.integrationId).n, 0);
    const evidence = latestIntegrationFailureEvidence(dirty.setup);
    assert.equal(
      evidence.isolatedVerificationWorkspace?.directory,
      seen.p
    );
    assert.equal(
      evidence.isolatedVerificationWorkspace?.registration,
      true
    );
    assert.equal(
      evidence.isolatedVerificationWorkspace?.reason,
      'original_operation_failed'
    );
  } finally {
    await dirty.setup.cleanup();
  }

  const clean = await createHistoricalResumeFixture('third-h02-clean');
  try {
    const marker = path.join(clean.setup.root, 'clean-marker.json');
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:process.cwd(),keep:fs.existsSync('keep.txt')}));
      }
    `;
    const manager = integrationManager(clean.setup, {
      stepChecks: [check('third-step', 'test', command)]
    });
    const resumed = await prepareFull(clean.setup, manager, 'clean-resume');
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.verified, true);
    assert.equal(resumed.finalTree, clean.sourceTree);
    assert.equal(one(clean.setup, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=?`, clean.integrationId).n, 5);
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(seen.keep, false);
    assert.equal(existsSync(seen.p), false);
    assert.equal(registeredWorktree(clean.setup, seen.p), false);
  } finally {
    await clean.setup.cleanup();
  }

  const exitSeven = await createHistoricalResumeFixture('third-h02-exit7');
  try {
    const marker = path.join(exitSeven.setup.root, 'exit7-marker.json');
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:process.cwd()}));
        process.exit(7);
      }
    `;
    const manager = integrationManager(exitSeven.setup, {
      stepChecks: [check('third-step', 'test', command)]
    });
    const stopped = await prepareFull(
      exitSeven.setup, manager, 'clean-exit-seven'
    );
    assert.equal(stopped.state, 'checks_failed');
    assert.equal(stopped.verified, false);
    assert.equal(one(exitSeven.setup, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND exit_code=7`,
    exitSeven.integrationId).n, 1);
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(existsSync(seen.p), false);
    assert.equal(registeredWorktree(exitSeven.setup, seen.p), false);
  } finally {
    await exitSeven.setup.cleanup();
  }

  const tracked = await createHistoricalResumeFixture('third-h02-tracked-change');
  try {
    const marker = path.join(tracked.setup.root, 'tracked-marker.json');
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:process.cwd()}));
        fs.writeFileSync('src/a/output.txt','tracked change');
      }
    `;
    const manager = integrationManager(tracked.setup, {
      stepChecks: [check('third-step', 'test', command)]
    });
    const result = await attempt(() =>
      prepareFull(tracked.setup, manager, 'tracked-resume')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(
      readFileSync(path.join(seen.p, 'src', 'a', 'output.txt'), 'utf8'),
      'tracked change'
    );
    assert.equal(registeredWorktree(tracked.setup, seen.p), true);
  } finally {
    await tracked.setup.cleanup();
  }

  const ignored = await createHistoricalResumeFixture('third-h02-ignored-change');
  try {
    writeFileSync(
      path.join(ignored.setup.mission.workspaceRoot, '.git', 'info', 'exclude'),
      'keep-ignored.txt\n'
    );
    const marker = path.join(ignored.setup.root, 'ignored-marker.json');
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        fs.writeFileSync('keep-ignored.txt','ignored fixture');
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:process.cwd()}));
      }
    `;
    const manager = integrationManager(ignored.setup, {
      stepChecks: [check('third-step', 'test', command)]
    });
    const result = await attempt(() =>
      prepareFull(ignored.setup, manager, 'ignored-resume')
    );
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(
      git(ignored.setup, seen.p, 'check-ignore', 'keep-ignored.txt'),
      'keep-ignored.txt'
    );
    assert.equal(
      readFileSync(path.join(seen.p, 'keep-ignored.txt'), 'utf8'),
      'ignored fixture'
    );
    assert.equal(registeredWorktree(ignored.setup, seen.p), true);
  } finally {
    await ignored.setup.cleanup();
  }

  const rebuilt = await createHistoricalResumeFixture('third-h02-rebuilt-path');
  try {
    const marker = path.join(rebuilt.setup.root, 'rebuilt-marker.json');
    const repoRoot = rebuilt.setup.mission.workspaceRoot;
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        const dir=process.cwd();
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:dir}));
        process.chdir(${JSON.stringify(repoRoot)});
        fs.renameSync(dir,dir+'-moved');
        fs.mkdirSync(dir);
      }
    `;
    const manager = integrationManager(rebuilt.setup, {
      stepChecks: [check('third-step', 'test', command)]
    });
    const result = await attempt(() =>
      prepareFull(rebuilt.setup, manager, 'rebuilt-resume')
    );
    assert.equal(result.error, 'WORKTREE_IDENTITY_MISMATCH');
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(existsSync(seen.p), true);
    assert.equal(existsSync(`${seen.p}-moved`), true);
    assert.equal(registeredWorktree(rebuilt.setup, seen.p), true);
  } finally {
    await rebuilt.setup.cleanup();
  }

  const removal = await createHistoricalResumeFixture('third-h02-remove-failure');
  try {
    const marker = path.join(removal.setup.root, 'remove-marker.json');
    const command = `
      const fs=require('node:fs');
      if(!fs.existsSync('src/a/two.txt')) {
        fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({p:process.cwd()}));
      }
    `;
    const realRuntime = removal.setup.manager.runtime;
    const failingRuntime = Object.freeze({
      ...realRuntime,
      async run(args, options) {
        if (args[0] === 'worktree' && args[1] === 'remove') {
          return {
            ok: false,
            exitCode: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from('simulated isolated removal failure'),
            durationMs: 0
          };
        }
        return realRuntime.run(args, options);
      }
    });
    const failingWorktreeManager = createWorktreeManager(
      managerOptions(
        removal.setup,
        removal.setup.database,
        removal.setup.repository,
        failingRuntime
      )
    );
    const manager = integrationManager(removal.setup, {
      worktreeManager: failingWorktreeManager,
      stepChecks: [check('third-step', 'test', command)]
    });
    const result = await attempt(() =>
      prepareFull(removal.setup, manager, 'remove-failure')
    );
    assert.equal(result.error, 'WORKTREE_RECOVERY_REQUIRED');
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.equal(existsSync(seen.p), true);
    assert.equal(registeredWorktree(removal.setup, seen.p), true);
    const evidence = latestIntegrationFailureEvidence(removal.setup);
    assert.equal(
      evidence.isolatedVerificationWorkspace?.reason,
      'safe_removal_failed'
    );

    reopenFixture(removal.setup);
    await removal.setup.manager.recoverOnStartup();
    assert.equal(existsSync(seen.p), true);
    assert.equal(registeredWorktree(removal.setup, seen.p), true);
    const binding = one(removal.setup, `SELECT state,last_success_commit,
      base_commit FROM integration_bindings WHERE id=?`, removal.integrationId);
    assert.equal(binding.state, 'integrating');
    assert.equal(binding.last_success_commit, binding.base_commit);
  } finally {
    await removal.setup.cleanup();
  }

  console.log('ok: R4-H02 isolated recheck preserves changed or unowned workspaces');
}

function predecessorArgs(setup, key) {
  return {
    ...params(setup, key),
    taskId: setup.taskByKey('B').id
  };
}

function normalizedCheckConfiguration(checkValue) {
  return {
    key: checkValue.key,
    kind: checkValue.kind,
    executable: path.resolve(checkValue.executable),
    args: [...checkValue.args],
    timeoutMs: checkValue.timeoutMs
  };
}

function rewritePredecessorAsLegacyCombined(setup, integrationId) {
  const row = one(setup, `SELECT evidence_json FROM integration_bindings
    WHERE id=?`, integrationId);
  assert.ok(row);
  const evidence = JSON.parse(row.evidence_json);
  delete evidence.checkRequirementScope;
  evidence.checkRequirements = {
    schemaVersion: 1,
    step: completeStepChecks.map(normalizedCheckConfiguration),
    final: completeFinalChecks.map(normalizedCheckConfiguration)
  };
  evidence.checkRequirementDigest = worktreeDigestJson(
    evidence.checkRequirements
  );
  const legacyEvidenceDigest = worktreeDigestJson(evidence);
  setup.database.prepare(`UPDATE integration_bindings SET
    evidence_json=?,evidence_digest=? WHERE id=?`).run(
    JSON.stringify(evidence), legacyEvidenceDigest, integrationId
  );
  for (const managed of rows(setup, `SELECT id,baseline_evidence_json
    FROM managed_worktrees WHERE baseline_integration_id=?`, integrationId)) {
    const baselineEvidence = JSON.parse(
      managed.baseline_evidence_json || '{}'
    );
    baselineEvidence.evidenceDigest = legacyEvidenceDigest;
    setup.database.prepare(`UPDATE managed_worktrees
      SET baseline_evidence_json=? WHERE id=?`).run(
      JSON.stringify(baselineEvidence), managed.id
    );
  }
}

async function caseH03() {
  const fillStep = await createWorktreeFixture({
    name: 'third-h03-fill-step',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    await fillStep.executeRun(fillStep.taskByKey('A'));
    const missing = integrationManager(fillStep, { stepChecks: [] });
    await expectCode(
      missing.preparePredecessorBaseline(
        predecessorArgs(fillStep, 'missing-step')
      ),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    const original = one(fillStep, `SELECT * FROM integration_bindings
      WHERE scope='predecessors' ORDER BY generation LIMIT 1`);
    assert.ok(original);
    assert.equal(original.state, 'pending_verification');
    assert.equal(one(fillStep, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, original.id).n, 1);
    assert.equal(one(fillStep, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND status='not_configured'`, original.id).n, 1);

    reopenFixture(fillStep);
    const counter = path.join(fillStep.root, 'h03-step-count.log');
    const passing = integrationManager(fillStep, {
      stepChecks: [check('third-step', 'test',
        `require('node:fs').appendFileSync(${JSON.stringify(counter)},'x')`)]
    });
    await expectCode(
      passing.preparePredecessorBaseline(
        predecessorArgs(fillStep, 'missing-step')
      ),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    assert.equal(existsSync(counter), false);

    const configured = await passing.preparePredecessorBaseline(
      predecessorArgs(fillStep, 'configured-step')
    );
    assert.equal(configured.verified, true);
    assert.equal(configured.state, 'completed');
    assert.ok(configured.integrationId !== original.id);
    assert.equal(readFileSync(counter, 'utf8'), 'x');
    assert.equal(one(fillStep, `SELECT state FROM integration_bindings
      WHERE id=?`, original.id).state, 'superseded');
    assert.equal(one(fillStep, `SELECT count(*) n FROM integration_bindings
      WHERE scope='predecessors'`).n, 2);
    assert.equal(one(fillStep, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND status='passed'`,
    configured.integrationId).n, 1);

    await expectCode(
      passing.preparePredecessorBaseline(
        predecessorArgs(fillStep, 'missing-step')
      ),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    assert.equal(readFileSync(counter, 'utf8'), 'x');
    assert.equal(one(fillStep, `SELECT count(*) n FROM integration_bindings
      WHERE scope='predecessors'`).n, 2);
  } finally {
    await fillStep.cleanup();
  }

  const failingStep = await createWorktreeFixture({
    name: 'third-h03-failing-step',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    await failingStep.executeRun(failingStep.taskByKey('A'));
    await expectCode(
      integrationManager(failingStep, { stepChecks: [] })
        .preparePredecessorBaseline(
          predecessorArgs(failingStep, 'missing-before-failure')
        ),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    reopenFixture(failingStep);
    const failing = integrationManager(failingStep, {
      stepChecks: [check('third-step', 'test', 'process.exit(7)')]
    });
    await expectCode(
      failing.preparePredecessorBaseline(
        predecessorArgs(failingStep, 'failing-configured-step')
      ),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    const latest = one(failingStep, `SELECT * FROM integration_bindings
      WHERE scope='predecessors' ORDER BY generation DESC LIMIT 1`);
    assert.equal(latest.state, 'checks_failed');
    assert.equal(one(failingStep, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND status='failed' AND exit_code=7`,
    latest.id).n, 1);
    assert.equal(one(failingStep, `SELECT count(*) n FROM integration_bindings
      WHERE scope='predecessors' AND state='completed'`).n, 0);
  } finally {
    await failingStep.cleanup();
  }

  const finalOnly = await createWorktreeFixture({
    name: 'third-h03-final-only-change',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    await finalOnly.executeRun(finalOnly.taskByKey('A'));
    await finalOnly.executeRun(finalOnly.taskByKey('B'));
    const first = await prepareFull(
      finalOnly, integrationManager(finalOnly), 'original-final'
    );
    assert.equal(first.verified, true);
    const predecessor = one(finalOnly, `SELECT * FROM integration_bindings
      WHERE scope='predecessors' ORDER BY generation LIMIT 1`);
    assert.ok(predecessor);
    rewritePredecessorAsLegacyCombined(finalOnly, predecessor.id);

    reopenFixture(finalOnly);
    const failingLint = integrationManager(finalOnly, {
      finalChecks: [
        completeFinalChecks[0],
        completeFinalChecks[1],
        check('third-lint', 'lint', 'process.exit(7)')
      ]
    });
    const legacyReplay = await failingLint.preparePredecessorBaseline(
      predecessorArgs(finalOnly, 'legacy-step-proof')
    );
    assert.equal(legacyReplay.verified, true);
    assert.equal(legacyReplay.reused, true);
    assert.equal(one(finalOnly, `SELECT count(*) n FROM integration_bindings
      WHERE scope='predecessors'`).n, 1);
    assert.equal(one(finalOnly, `SELECT state FROM integration_bindings
      WHERE id=?`, predecessor.id).state, 'completed');

    const changed = await prepareFull(
      finalOnly, failingLint, 'changed-final-only'
    );
    assert.equal(changed.state, 'checks_failed');
    assert.equal(changed.verified, false);
    assert.equal(one(finalOnly, `SELECT count(*) n FROM integration_checks
      WHERE exit_code=7 AND check_key='third-lint'`).n, 1);
    assert.equal(one(finalOnly, `SELECT count(*) n FROM integration_bindings
      WHERE scope='full' AND state='superseded'`).n, 1);

    const historical = await prepareFull(
      finalOnly, failingLint, 'original-final'
    );
    assert.equal(historical.replayed, true);
    assert.equal(historical.verified, true);
  } finally {
    await finalOnly.cleanup();
  }

  const stepChanged = await createWorktreeFixture({
    name: 'third-h03-step-change-fails',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    await stepChanged.executeRun(stepChanged.taskByKey('A'));
    const accepted = await integrationManager(stepChanged)
      .preparePredecessorBaseline(
        predecessorArgs(stepChanged, 'step-change-original')
      );
    assert.equal(accepted.verified, true);
    const old = one(stepChanged, `SELECT * FROM integration_bindings
      WHERE id=?`, accepted.integrationId);
    reopenFixture(stepChanged);
    const failing = integrationManager(stepChanged, {
      stepChecks: [check('third-step', 'test', 'process.exit(9)')]
    });
    await expectCode(
      failing.preparePredecessorBaseline(
        predecessorArgs(stepChanged, 'step-change-revalidation')
      ),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    const latest = one(stepChanged, `SELECT * FROM integration_bindings
      WHERE scope='predecessors' ORDER BY generation DESC LIMIT 1`);
    assert.equal(latest.state, 'checks_failed');
    assert.equal(one(stepChanged, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND status='failed' AND exit_code=9`,
    latest.id).n, 1);
    const oldAfter = one(stepChanged, `SELECT * FROM integration_bindings
      WHERE id=?`, old.id);
    assert.equal(oldAfter.state, 'superseded');
    assert.equal(one(stepChanged, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=? AND status='applied'`, old.id).n, 1);
    assert.equal(one(stepChanged, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND status='passed' AND exit_code=0`,
    old.id).n, 1);
    assert.equal(
      JSON.parse(oldAfter.evidence_json).supersededByRevalidation.integrationId,
      latest.id
    );
  } finally {
    await stepChanged.cleanup();
  }

  const stepOnly = await createWorktreeFixture({
    name: 'third-h03-step-only-baseline',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: []
  });
  try {
    await stepOnly.executeRun(stepOnly.taskByKey('A'));
    const result = await integrationManager(stepOnly, {
      stepChecks: completeStepChecks,
      finalChecks: []
    }).preparePredecessorBaseline(
      predecessorArgs(stepOnly, 'step-only')
    );
    assert.equal(result.verified, true);
    assert.equal(result.state, 'completed');
    assert.equal(one(stepOnly, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, result.integrationId).n, 1);
    assert.equal(one(stepOnly, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND phase='step' AND status='passed'`,
    result.integrationId).n, 1);
    assert.equal(one(stepOnly, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND phase='final'`,
    result.integrationId).n, 0);
  } finally {
    await stepOnly.cleanup();
  }

  console.log('ok: R4-H03 scoped check requirements and pending predecessor revalidation');
}

function preparePredecessor(setup, manager, key) {
  return manager.preparePredecessorBaseline({
    ...params(setup, key),
    taskId: setup.taskByKey('B').id
  });
}

function launchEventTypes(setup, runId) {
  return rows(setup, `SELECT type FROM run_events
    WHERE run_id=? AND type IN ('run.launch_requested','run.started')
    ORDER BY sequence,id`, runId).map(row => row.type);
}

async function caseH04() {
  const stale = await createWorktreeFixture({
    name: 'third-h04-stale-launch',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const a = await stale.executeRun(stale.taskByKey('A'));
    const managedA = managedByRun(stale, a.created.runId);
    const b = await stale.createRun(stale.taskByKey('B'));
    const prepared = await stale.prepareRun(b);
    const managedB = managedByRun(stale, b.runId);
    assert.ok(managedB.baselineIntegrationId);
    writeFileSync(path.join(managedA.path, 'late.txt'), 'late\n');
    await expectCode(
      preparePredecessor(
        stale, integrationManager(stale), 'fresh-recheck'
      ),
      'WORKTREE_NOT_CLEAN'
    );
    const calls = stale.adapterCounter.calls;
    const outcome = await attempt(async () => {
      await stale.enqueueRun(b, prepared.version);
      const claimed = await stale.claimRun(b);
      return stale.launchRun(b, claimed.generation);
    });
    assert.equal(outcome.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(stale.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(stale, b.runId), []);
    unlinkSync(path.join(managedA.path, 'late.txt'));
    await stale.enqueueRun(b, prepared.version);
    const claimed = await stale.claimRun(b);
    const launched = await stale.launchRun(b, claimed.generation);
    assert.equal(launched.runState, 'blocked');
    assert.equal(stale.adapterCounter.calls, calls + 1);
    assert.ok(launchEventTypes(stale, b.runId).includes('run.started'));
  } finally {
    await stale.cleanup();
  }

  const superseded = await createWorktreeFixture({
    name: 'third-h04-superseded-launch',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    await superseded.executeRun(superseded.taskByKey('A'));
    const b = await superseded.createRun(superseded.taskByKey('B'));
    const prepared = await superseded.prepareRun(b);
    const managedB = managedByRun(superseded, b.runId);
    const originalBaseline = managedB.baselineIntegrationId;
    const failing = integrationManager(superseded, {
      stepChecks: [check('third-step', 'test', 'process.exit(7)')]
    });
    await expectCode(
      preparePredecessor(superseded, failing, 'supersede-step'),
      'DEPENDENCY_BASELINE_REQUIRED'
    );
    assert.equal(one(superseded, `SELECT state FROM integration_bindings
      WHERE id=?`, originalBaseline).state, 'superseded');
    assert.equal(one(superseded, `SELECT count(*) n FROM integration_bindings
      WHERE scope='predecessors' AND state='checks_failed'`).n, 1);
    const calls = superseded.adapterCounter.calls;
    const outcome = await attempt(async () => {
      await superseded.enqueueRun(b, prepared.version);
      const claimed = await superseded.claimRun(b);
      return superseded.launchRun(b, claimed.generation);
    });
    assert.equal(outcome.error, 'DEPENDENCY_BASELINE_REQUIRED');
    assert.equal(superseded.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(superseded, b.runId), []);
  } finally {
    await superseded.cleanup();
  }

  const history = await createWorktreeFixture({
    name: 'third-h04-historical-receipt',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const a = await history.executeRun(history.taskByKey('A'));
    const managedA = managedByRun(history, a.created.runId);
    const b = await history.createRun(history.taskByKey('B'));
    const suffix = 'repeat';
    history.database.exec(`
      CREATE TABLE third_h04_fk(x INTEGER PRIMARY KEY);
      CREATE TABLE third_h04_child(
        x INTEGER REFERENCES third_h04_fk(x) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER third_h04_create_failure
        AFTER INSERT ON worktree_operations
        WHEN NEW.operation_kind='create_run'
      BEGIN
        INSERT INTO third_h04_child VALUES (1);
      END;
    `);
    const first = await attempt(() => history.prepareRun(b, suffix));
    assert.equal(first.error, 'ERR_SQLITE_ERROR');
    assert.equal(managedByRun(history, b.runId), null);
    history.database.exec(`
      DROP TRIGGER third_h04_create_failure;
      DROP TABLE third_h04_child;
      DROP TABLE third_h04_fk;
    `);
    const baselineKey =
      `run-baseline:${history.name}-prepare-${b.runId}-${suffix}`;
    const manager = integrationManager(history);
    const replay = await manager.preparePredecessorBaseline({
      ...params(history, baselineKey),
      taskId: history.taskByKey('B').id
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.verified, true);
    writeFileSync(
      path.join(managedA.path, 'late.txt'), 'late after historical replay\n'
    );
    const historicalReplay = await manager.preparePredecessorBaseline({
      ...params(history, baselineKey),
      taskId: history.taskByKey('B').id
    });
    assert.equal(historicalReplay.replayed, true);
    await expectCode(
      manager.preparePredecessorBaseline({
        ...params(history, 'fresh-after-history'),
        taskId: history.taskByKey('B').id
      }),
      'WORKTREE_NOT_CLEAN'
    );
    const retry = await attempt(() => history.prepareRun(b, suffix));
    assert.equal(retry.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(managedByRun(history, b.runId), null);
  } finally {
    await history.cleanup();
  }

  const afterEnqueue = await createWorktreeFixture({
    name: 'third-h04-after-enqueue',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const a = await afterEnqueue.executeRun(afterEnqueue.taskByKey('A'));
    const managedA = managedByRun(afterEnqueue, a.created.runId);
    const b = await afterEnqueue.createRun(afterEnqueue.taskByKey('B'));
    const prepared = await afterEnqueue.prepareRun(b);
    await afterEnqueue.enqueueRun(b, prepared.version);
    writeFileSync(path.join(managedA.path, 'after-enqueue.txt'), 'late\n');
    const calls = afterEnqueue.adapterCounter.calls;
    await expectCode(afterEnqueue.claimRun(b), 'WORKTREE_NOT_CLEAN');
    assert.equal(afterEnqueue.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(afterEnqueue, b.runId), []);
    unlinkSync(path.join(managedA.path, 'after-enqueue.txt'));
    const claimed = await afterEnqueue.claimRun(b);
    writeFileSync(path.join(managedA.path, 'after-claim.txt'), 'late\n');
    await expectCode(
      afterEnqueue.launchRun(b, claimed.generation),
      'WORKTREE_NOT_CLEAN'
    );
    assert.equal(afterEnqueue.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(afterEnqueue, b.runId), []);
  } finally {
    await afterEnqueue.cleanup();
  }

  let preflightRunId = null;
  let preflightSourcePath = null;
  const adapterBoundary = await createWorktreeFixture({
    name: 'third-h04-adapter-preflight',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks,
    adapterOptions: {
      preflight: async ({ runId }) => {
        if (runId === preflightRunId) {
          writeFileSync(
            path.join(preflightSourcePath, 'preflight-drift.txt'), 'late\n'
          );
        }
      }
    }
  });
  try {
    const a = await adapterBoundary.executeRun(adapterBoundary.taskByKey('A'));
    preflightSourcePath = managedByRun(
      adapterBoundary, a.created.runId
    ).path;
    const b = await adapterBoundary.createRun(adapterBoundary.taskByKey('B'));
    const prepared = await adapterBoundary.prepareRun(b);
    preflightRunId = b.runId;
    await adapterBoundary.enqueueRun(b, prepared.version);
    const claimed = await adapterBoundary.claimRun(b);
    const calls = adapterBoundary.adapterCounter.calls;
    await expectCode(
      adapterBoundary.launchRun(b, claimed.generation),
      'WORKTREE_NOT_CLEAN'
    );
    assert.equal(adapterBoundary.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(adapterBoundary, b.runId), []);
  } finally {
    await adapterBoundary.cleanup();
  }

  const dual = await createWorktreeFixture({
    name: 'third-h04-dual-predecessor',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B'),
      workstream(current, 'C', { depends_on: ['A', 'B'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const a = await dual.executeRun(dual.taskByKey('A'));
    await dual.executeRun(dual.taskByKey('B'));
    const managedA = managedByRun(dual, a.created.runId);
    const c = await dual.createRun(dual.taskByKey('C'));
    const prepared = await dual.prepareRun(c);
    assert.equal(one(dual, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=(SELECT baseline_integration_id
        FROM managed_worktrees WHERE run_id=?)`, c.runId).n, 2);
    writeFileSync(path.join(managedA.path, 'dual-drift.txt'), 'late\n');
    const calls = dual.adapterCounter.calls;
    await expectCode(
      dual.enqueueRun(c, prepared.version), 'WORKTREE_NOT_CLEAN'
    );
    assert.equal(dual.adapterCounter.calls, calls);
    assert.deepEqual(launchEventTypes(dual, c.runId), []);
    unlinkSync(path.join(managedA.path, 'dual-drift.txt'));
    await dual.enqueueRun(c, prepared.version);
    const claimed = await dual.claimRun(c);
    let postPermitDriftInjected = false;
    const postPermitIntegration = Object.freeze({
      ...dual.integration,
      async assertRunBaselineCurrent(args) {
        if (!postPermitDriftInjected && args.stage === 'post-permit') {
          postPermitDriftInjected = true;
          writeFileSync(
            path.join(managedA.path, 'post-permit-drift.txt'), 'late\n'
          );
        }
        return dual.integration.assertRunBaselineCurrent(args);
      }
    });
    const postPermitServices = restartedExecutionServices(
      dual, postPermitIntegration
    );
    const uncertain = await postPermitServices.launch(
      c.runId, claimed.generation, 'post-permit-boundary'
    );
    assert.equal(postPermitDriftInjected, true);
    assert.equal(uncertain.runState, 'blocked');
    assert.equal(uncertain.dispatchStatus, 'uncertain');
    assert.equal(uncertain.started, false);
    assert.equal(uncertain.failureCode, 'WORKTREE_NOT_CLEAN');
    assert.equal(dual.adapterCounter.calls, calls);
    assert.ok(launchEventTypes(dual, c.runId).includes('run.launch_requested'));
    assert.ok(!launchEventTypes(dual, c.runId).includes('run.started'));
  } finally {
    await dual.cleanup();
  }

  const linked = await createWorktreeFixture({
    name: 'third-h04-link-revalidation',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    await linked.executeRun(linked.taskByKey('A'));
    const b = await linked.createRun(linked.taskByKey('B'));
    const prepared = await linked.prepareRun(b);
    const original = managedByRun(linked, b.runId);
    const originalCommit = original.baseCommit;
    const replacementStep = [check(
      'third-step', 'test', 'process.exit(0);'
    )];
    const revalidating = integrationManager(linked, {
      stepChecks: replacementStep
    });
    const revalidated = await preparePredecessor(
      linked, revalidating, 'equivalent-revalidation'
    );
    assert.equal(revalidated.verified, true);
    assert.ok(revalidated.integrationId !== original.baselineIntegrationId);
    assert.equal(one(linked, `SELECT state FROM integration_bindings
      WHERE id=?`, original.baselineIntegrationId).state, 'superseded');

    const restartedIntegration = integrationManager(linked, {
      stepChecks: replacementStep
    });
    const proof = await restartedIntegration.assertRunBaselineCurrent({
      projectId: linked.projectId,
      missionId: linked.missionId,
      runId: b.runId,
      stage: 'restart'
    });
    assert.equal(proof.evidenceLinked, true);
    assert.equal(
      proof.originalIntegrationId, original.baselineIntegrationId
    );
    assert.equal(proof.originalCommit, originalCommit);
    assert.ok(proof.commit !== originalCommit);
    const restarted = restartedExecutionServices(
      linked, restartedIntegration
    );
    const calls = linked.adapterCounter.calls;
    await restarted.enqueue(b.runId, prepared.version, 'restart-enqueue');
    const claimed = await restarted.claim(b.runId, 'restart-claim');
    const launched = await restarted.launch(
      b.runId, claimed.generation, 'restart-launch'
    );
    assert.equal(launched.runState, 'blocked');
    assert.equal(linked.adapterCounter.calls, calls + 1);
    assert.ok(launchEventTypes(linked, b.runId).includes('run.started'));
    const finalManaged = managedByRun(linked, b.runId);
    assert.equal(finalManaged.baseCommit, originalCommit);
    assert.equal(finalManaged.baselineIntegrationId, original.baselineIntegrationId);
  } finally {
    await linked.cleanup();
  }

  console.log('ok: R4-H04 current predecessor proofs gate successor writes and launch');
}

async function caseH05() {
  const integration = await createWorktreeFixture({
    name: 'third-h05-integration-reuse',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const executed = await integration.executeRun(integration.taskByKey('A'));
    const managed = managedByRun(integration, executed.created.runId);
    const first = await prepareFull(
      integration, integration.integration, 'first'
    );
    assert.equal(first.verified, true);
    const alias = await prepareFull(
      integration, integration.integration, 'integration-reuse'
    );
    assert.equal(alias.reused, true);
    assert.equal(alias.integrationId, first.integrationId);
    const aliasOperation = one(integration, `SELECT * FROM worktree_operations
      WHERE idempotency_key='integration-reuse'`);
    assert.ok(aliasOperation);
    assert.equal(aliasOperation.operation_kind, 'integration');
    assert.equal(aliasOperation.state, 'committed');
    assert.equal(aliasOperation.created_by, 'owner');
    const aliasParameters = JSON.parse(aliasOperation.parameters_json);
    assert.equal(aliasParameters.logicalOperation, 'integration-reuse');
    assert.equal(aliasParameters.scope, 'full');
    assert.equal(
      aliasParameters.externalCommand.operation, 'integration'
    );
    assert.equal(
      JSON.parse(aliasOperation.evidence_json).receipt.integrationId,
      first.integrationId
    );
    await expectCode(
      integration.integration.prepareFullIntegration({
        ...params(integration, 'integration-reuse'),
        planId: integration.plan.id
      }),
      'IDEMPOTENCY_KEY_CONFLICT'
    );
    assert.equal(one(integration, `SELECT count(*) n FROM worktree_operations
      WHERE idempotency_key='integration-reuse'`).n, 1);

    integration.database.exec(`
      CREATE TABLE third_h05_fk(x INTEGER PRIMARY KEY);
      CREATE TABLE third_h05_child(
        x INTEGER REFERENCES third_h05_fk(x) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER third_h05_receipt_failure
        AFTER INSERT ON worktree_operations
        WHEN NEW.operation_kind='integration'
          AND NEW.idempotency_key='integration-reuse-fault'
      BEGIN
        INSERT INTO third_h05_child VALUES (1);
      END;
    `);
    const faulted = await attempt(() => prepareFull(
      integration, integration.integration, 'integration-reuse-fault'
    ));
    assert.ok(faulted.error);
    assert.equal(one(integration, `SELECT count(*) n FROM worktree_operations
      WHERE idempotency_key='integration-reuse-fault'`).n, 0);
    integration.database.exec(`
      DROP TRIGGER third_h05_receipt_failure;
      DROP TABLE third_h05_child;
      DROP TABLE third_h05_fk;
    `);
    const faultRetry = await prepareFull(
      integration, integration.integration, 'integration-reuse-fault'
    );
    assert.equal(faultRetry.reused, true);
    assert.equal(one(integration, `SELECT count(*) n FROM worktree_operations
      WHERE idempotency_key='integration-reuse-fault'`).n, 1);

    const second = openSecondWorktreeConnection(integration);
    try {
      const results = await Promise.all([
        prepareFull(integration, integration.integration, 'integration-race'),
        prepareFull(integration, second.integration, 'integration-race')
      ]);
      assert.ok(results.every(result =>
        result.integrationId === first.integrationId && result.reused === true
      ));
      assert.equal(one(integration, `SELECT count(*) n FROM worktree_operations
        WHERE idempotency_key='integration-race'`).n, 1);
    } finally {
      second.database.close();
    }
    assert.equal(one(integration, `SELECT count(*) n FROM integration_commits`).n, 1);
    assert.equal(one(integration, `SELECT count(*) n FROM integration_checks`).n, 4);
    const eventCount = one(integration, `SELECT count(*) n FROM run_events
      WHERE type LIKE 'integration.%'`).n;
    assert.equal(one(integration, `SELECT count(*) n FROM run_events
      WHERE type='integration.checked'`).n, 0);

    reopenFixture(integration);
    const reopened = integrationManager(integration);
    await expectCode(
      reopened.prepareFullIntegration({
        ...params(integration, 'integration-reuse'),
        planId: integration.plan.id
      }),
      'IDEMPOTENCY_KEY_CONFLICT'
    );
    writeFileSync(path.join(managed.path, 'late.txt'), 'late\n');
    const firstReplay = await prepareFull(
      integration, reopened, 'first'
    );
    assert.equal(firstReplay.replayed, true);
    assert.equal(firstReplay.integrationId, first.integrationId);
    const aliasReplay = await reopened.prepareFullIntegration(
      params(integration, 'integration-reuse')
    );
    assert.equal(aliasReplay.replayed, true);
    assert.equal(aliasReplay.historical, true);
    assert.equal(aliasReplay.integrationId, first.integrationId);
    await expectCode(
      prepareFull(integration, reopened, 'integration-fresh'),
      'WORKTREE_NOT_CLEAN'
    );
    assert.equal(one(integration, `SELECT count(*) n FROM integration_commits`).n, 1);
    assert.equal(one(integration, `SELECT count(*) n FROM integration_checks`).n, 4);
    assert.equal(one(integration, `SELECT count(*) n FROM run_events
      WHERE type LIKE 'integration.%'`).n, eventCount);
  } finally {
    await integration.cleanup();
  }

  const predecessor = await createWorktreeFixture({
    name: 'third-h05-predecessor-reuse',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const a = await predecessor.executeRun(predecessor.taskByKey('A'));
    const managedA = managedByRun(predecessor, a.created.runId);
    const first = await preparePredecessor(
      predecessor, predecessor.integration, 'pred-first'
    );
    const alias = await preparePredecessor(
      predecessor, predecessor.integration, 'pred-reuse'
    );
    assert.equal(alias.reused, true);
    assert.equal(alias.integrationId, first.integrationId);
    const aliasOperation = one(predecessor, `SELECT * FROM worktree_operations
      WHERE idempotency_key='pred-reuse'`);
    assert.ok(aliasOperation);
    const aliasParameters = JSON.parse(aliasOperation.parameters_json);
    assert.equal(aliasParameters.scope, 'predecessors');
    assert.equal(aliasParameters.targetTaskId, predecessor.taskByKey('B').id);
    assert.equal(aliasParameters.externalCommand.operation, 'integration');
    const commitCount = one(predecessor,
      `SELECT count(*) n FROM integration_commits`).n;
    const checkCount = one(predecessor,
      `SELECT count(*) n FROM integration_checks`).n;

    reopenFixture(predecessor);
    const reopened = integrationManager(predecessor);
    writeFileSync(path.join(managedA.path, 'late.txt'), 'late\n');
    const replay = await reopened.preparePredecessorBaseline({
      ...params(predecessor, 'pred-reuse'),
      taskId: predecessor.taskByKey('B').id
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.verified, true);
    assert.equal(replay.integrationId, first.integrationId);
    await expectCode(
      reopened.preparePredecessorBaseline({
        ...params(predecessor, 'pred-reuse'),
        taskId: predecessor.taskByKey('A').id
      }),
      'IDEMPOTENCY_KEY_CONFLICT'
    );
    await expectCode(
      reopened.preparePredecessorBaseline({
        ...params(predecessor, 'pred-fresh'),
        taskId: predecessor.taskByKey('B').id
      }),
      'WORKTREE_NOT_CLEAN'
    );
    assert.equal(one(predecessor,
      `SELECT count(*) n FROM integration_commits`).n, commitCount);
    assert.equal(one(predecessor,
      `SELECT count(*) n FROM integration_checks`).n, checkCount);
  } finally {
    await predecessor.cleanup();
  }

  const cleanup = await createWorktreeFixture({
    name: 'third-h05-cleanup-reuse',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await cleanup.executeRun(cleanup.taskByKey('A'));
    const managed = managedByRun(cleanup, executed.created.runId);
    const decisionId = approveDecision(cleanup, 'final_acceptance', {
      workspaceIds: [managed.id],
      deleteBranches: false,
      reason: 'verify cleanup logical replay'
    }, 'h05-cleanup');
    const clean = (manager, key, decision = decisionId) =>
      manager.cleanupWorkspace({
        ...params(cleanup, key),
        workspaceId: managed.id,
        decisionId: decision
      });
    const first = await clean(cleanup.manager, 'clean-first');
    assert.equal(first.pathRemoved, true);
    const alias = await clean(cleanup.manager, 'clean-reuse');
    assert.equal(alias.reused, true);
    assert.equal(alias.replayed, false);
    assertTargetEffectCount(cleanup, 1);
    const aliasOperation = one(cleanup, `SELECT * FROM worktree_operations
      WHERE idempotency_key='clean-reuse'`);
    assert.ok(aliasOperation);
    assert.equal(aliasOperation.operation_kind, 'cleanup');
    assert.equal(aliasOperation.state, 'committed');
    const aliasParameters = JSON.parse(aliasOperation.parameters_json);
    assert.equal(aliasParameters.workspaceId, managed.id);
    assert.equal(aliasParameters.decisionId, decisionId);

    cleanup.database.exec(`
      CREATE TABLE third_h05_cleanup_fk(x INTEGER PRIMARY KEY);
      CREATE TABLE third_h05_cleanup_child(
        x INTEGER REFERENCES third_h05_cleanup_fk(x)
          DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER third_h05_cleanup_receipt_failure
        AFTER INSERT ON worktree_operations
        WHEN NEW.operation_kind='cleanup'
          AND NEW.idempotency_key='clean-reuse-fault'
      BEGIN
        INSERT INTO third_h05_cleanup_child VALUES (1);
      END;
    `);
    const faulted = await attempt(() =>
      clean(cleanup.manager, 'clean-reuse-fault')
    );
    assert.ok(faulted.error);
    assert.equal(one(cleanup, `SELECT count(*) n FROM worktree_operations
      WHERE idempotency_key='clean-reuse-fault'`).n, 0);
    cleanup.database.exec(`
      DROP TRIGGER third_h05_cleanup_receipt_failure;
      DROP TABLE third_h05_cleanup_child;
      DROP TABLE third_h05_cleanup_fk;
    `);
    const recovered = await clean(cleanup.manager, 'clean-reuse-fault');
    assert.equal(recovered.reused, true);
    assertTargetEffectCount(cleanup, 1);

    const second = openSecondWorktreeConnection(cleanup);
    try {
      const results = await Promise.all([
        clean(cleanup.manager, 'clean-race'),
        clean(second.manager, 'clean-race')
      ]);
      assert.ok(results.every(result => result.reused === true));
      assert.equal(one(cleanup, `SELECT count(*) n FROM worktree_operations
        WHERE idempotency_key='clean-race'`).n, 1);
    } finally {
      second.database.close();
    }
    const otherDecision = approveDecision(cleanup, 'synthesis_exception', {
      workspaceIds: [managed.id],
      deleteBranches: true,
      allowWorkspaceCleanup: true,
      reason: 'different cleanup decision'
    }, 'h05-other');
    await expectCode(
      clean(cleanup.manager, 'clean-reuse', otherDecision),
      'IDEMPOTENCY_KEY_CONFLICT'
    );
    await expectCode(
      integrationManager(cleanup).prepareFullIntegration(
        params(cleanup, 'clean-reuse')
      ),
      'IDEMPOTENCY_KEY_CONFLICT'
    );

    reopenFixture(cleanup);
    writeFileSync(
      path.join(cleanup.mission.workspaceRoot, 'main-after-clean.txt'), 'late\n'
    );
    const replay = await clean(
      cleanup.manager, 'clean-reuse', decisionId
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.cleanupOperationId, first.cleanupOperationId);
    assertTargetEffectCount(cleanup, 1);
  } finally {
    await cleanup.cleanup();
  }

  const rollback = await createWorktreeFixture({
    name: 'third-h05-rollback-reuse',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const executed = await rollback.executeRun(rollback.taskByKey('A'));
    const managed = managedByRun(rollback, executed.created.runId);
    const failingFinal = [
      completeFinalChecks[0],
      completeFinalChecks[1],
      check('third-lint', 'lint', 'process.exit(8)')
    ];
    const failedManager = integrationManager(rollback, {
      finalChecks: failingFinal
    });
    const failed = await prepareFull(
      rollback, failedManager, 'rollback-start'
    );
    assert.equal(failed.state, 'checks_failed');
    const old = one(rollback, `SELECT * FROM integration_bindings
      WHERE id=?`, failed.integrationId);
    const first = await failedManager.rollbackIntegration({
      ...params(rollback, 'rollback-first'),
      integrationId: old.id
    });
    assert.ok(first.integrationId);
    const alias = await failedManager.rollbackIntegration({
      ...params(rollback, 'rollback-reuse'),
      integrationId: old.id
    });
    assert.equal(alias.reused, true);
    assert.equal(alias.integrationId, first.integrationId);
    const aliasOperation = one(rollback, `SELECT * FROM worktree_operations
      WHERE idempotency_key='rollback-reuse'`);
    assert.ok(aliasOperation);
    assert.equal(aliasOperation.operation_kind, 'rollback');
    assert.equal(aliasOperation.state, 'committed');
    const aliasParameters = JSON.parse(aliasOperation.parameters_json);
    assert.equal(aliasParameters.integrationId, old.id);
    assert.equal(aliasParameters.rollbackIntegrationId, first.integrationId);
    assert.equal(aliasParameters.externalCommand.operation, 'rollback');
    await expectCode(
      failedManager.prepareFullIntegration(
        params(rollback, 'rollback-reuse')
      ),
      'IDEMPOTENCY_KEY_CONFLICT'
    );
    const bindingCount = one(rollback,
      `SELECT count(*) n FROM integration_bindings`).n;

    reopenFixture(rollback);
    writeFileSync(path.join(managed.path, 'late.txt'), 'late\n');
    const replay = await integrationManager(rollback).rollbackIntegration({
      ...params(rollback, 'rollback-reuse'),
      integrationId: old.id
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.integrationId, first.integrationId);
    assert.equal(one(rollback, `SELECT count(*) n FROM integration_bindings
      `).n, bindingCount);
  } finally {
    await rollback.cleanup();
  }

  console.log('ok: R4-H05 successful reuse persists actor-bound request keys');
}

async function caseCrossGroup() {
  const setup = await createWorktreeFixture({
    name: 'third-cross-h03-h05',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: ['A'] })
    ],
    stepChecks: completeStepChecks,
    finalChecks: completeFinalChecks
  });
  try {
    const a = await setup.executeRun(setup.taskByKey('A'));
    const source = managedByRun(setup, a.created.runId);
    const b = await setup.createRun(setup.taskByKey('B'));
    const prepared = await setup.prepareRun(b);
    const frozen = managedByRun(setup, b.runId);
    const originalBaselineId = frozen.baselineIntegrationId;
    const originalBase = frozen.baseCommit;
    const alias = await preparePredecessor(
      setup, setup.integration, 'cross-alias'
    );
    assert.equal(alias.reused, true);
    assert.equal(alias.integrationId, originalBaselineId);

    const replacementStep = [check(
      'third-step', 'test', 'process.exit(0);'
    )];
    const currentIntegration = integrationManager(setup, {
      stepChecks: replacementStep
    });
    const revalidated = await preparePredecessor(
      setup, currentIntegration, 'cross-revalidate'
    );
    assert.equal(revalidated.verified, true);
    assert.ok(revalidated.integrationId !== originalBaselineId);

    writeFileSync(path.join(source.path, 'cross-drift.txt'), 'late\n');
    const historical = await currentIntegration.preparePredecessorBaseline({
      ...params(setup, 'cross-alias'),
      taskId: setup.taskByKey('B').id
    });
    assert.equal(historical.replayed, true);
    assert.equal(historical.integrationId, originalBaselineId);
    await expectCode(
      preparePredecessor(setup, currentIntegration, 'cross-fresh-dirty'),
      'WORKTREE_NOT_CLEAN'
    );

    unlinkSync(path.join(source.path, 'cross-drift.txt'));
    const proof = await currentIntegration.assertRunBaselineCurrent({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: b.runId,
      stage: 'cross-combination'
    });
    assert.equal(proof.evidenceLinked, true);
    assert.equal(proof.originalIntegrationId, originalBaselineId);
    assert.equal(proof.originalCommit, originalBase);
    assert.equal(proof.originalCommit, frozen.baseCommit);

    const services = restartedExecutionServices(setup, currentIntegration);
    const calls = setup.adapterCounter.calls;
    await services.enqueue(b.runId, prepared.version, 'cross-enqueue');
    const claimed = await services.claim(b.runId, 'cross-claim');
    const launched = await services.launch(
      b.runId, claimed.generation, 'cross-launch'
    );
    assert.equal(launched.runState, 'blocked');
    assert.equal(setup.adapterCounter.calls, calls + 1);
    assert.ok(launchEventTypes(setup, b.runId).includes('run.started'));
    const finalManaged = managedByRun(setup, b.runId);
    assert.equal(finalManaged.baseCommit, originalBase);
    assert.equal(finalManaged.baselineIntegrationId, originalBaselineId);
  } finally {
    await setup.cleanup();
  }

  console.log('ok: cross-group current proof, scoped revalidation and reuse key');
}

const cases = [
  ['H01', caseH01],
  ['H02', caseH02],
  ['H03', caseH03],
  ['H04', caseH04],
  ['H05', caseH05],
  ['H06', caseH06],
  ['COMBINED', caseCrossGroup]
];

let executed = 0;
for (const [name, run] of cases) {
  if (selected.size && !selected.has(name)) continue;
  await run();
  executed += 1;
}
if (!executed) throw new Error(`No third remediation cases matched: ${[...selected].join(', ')}`);
console.log(`executed=${executed}, failed=0`);
