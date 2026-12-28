import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parsePorcelainV2Status } from '../server/git-runtime.js';
import { createIntegrationManager } from '../server/integration-manager.js';
import { createRepository } from '../server/repository.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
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
  return setup;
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

const cases = [
  ['H01', caseH01],
  ['H06', caseH06]
];

let executed = 0;
for (const [name, run] of cases) {
  if (selected.size && !selected.has(name)) continue;
  await run();
  executed += 1;
}
if (!executed) throw new Error(`No third remediation cases matched: ${[...selected].join(', ')}`);
console.log(`executed=${executed}, failed=0`);
