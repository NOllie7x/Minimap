import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createIntegrationManager } from '../server/integration-manager.js';
import {
  createProjectRepositoryAuthorizer
} from '../server/project-repository-authorization.js';
import { createRepository } from '../server/repository.js';
import {
  createWorktreeManager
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

function check(key, kind, source) {
  return {
    key,
    kind,
    executable: process.execPath,
    args: ['-e', source],
    timeoutMs: 15000
  };
}

const completeFinal = [
  check('final-test', 'test', 'process.exit(0)'),
  check('final-build', 'build', 'process.exit(0)'),
  check('final-lint', 'lint', 'process.exit(0)')
];

function params(setup, key) {
  return {
    actor: 'owner',
    projectId: setup.projectId,
    missionId: setup.missionId,
    idempotencyKey: key
  };
}

function integrationArgs(setup, key) {
  return {
    projectId: setup.projectId,
    missionId: setup.missionId,
    actor: 'owner',
    idempotencyKey: key
  };
}

function managedByRun(setup, runId) {
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, runId
  );
}

function integrationWorkspace(setup) {
  const area = one(setup, `SELECT * FROM integration_bindings
    ORDER BY generation DESC,created_at DESC LIMIT 1`);
  return {
    area,
    managed: area
      ? setup.manager.getManagedById(area.workspace_id, setup.projectId, setup.missionId)
      : null
  };
}

async function attempt(fn) {
  try { return { value: await fn() }; }
  catch (error) {
    return { error: error?.code || error?.name, reason: error?.message };
  }
}

async function expectCode(promise, code) {
  const result = await attempt(() => promise);
  assert.equal(result.error, code);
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
    title: `Second remediation ${suffix}`,
    question: 'Approve this exact fixture action?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `second-decision-${suffix}`,
    requestId: `second-decision-request-${suffix}`
  });
  setup.repository.resolveHumanDecision({
    ...common,
    decisionId: decision.id,
    outcome: 'approved',
    resolution,
    resolvedBy: 'owner',
    idempotencyKey: `second-resolve-${suffix}`,
    requestId: `second-resolve-request-${suffix}`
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

function reopenFixture(setup, {
  stepChecks = undefined,
  finalChecks = undefined
} = {}) {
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
  const integration = createIntegrationManager({
    database,
    repository,
    runtimeMatrix: setup.runtimeMatrix,
    worktreeManager: manager,
    stepChecks: stepChecks === undefined ? [] : stepChecks,
    finalChecks: finalChecks === undefined ? [] : finalChecks,
    clock: setup.clock
  });
  Object.assign(setup, { database, repository, manager, integration });
  return setup;
}

function injectCommitFailure(database, table, when = '1') {
  database.exec(`
    CREATE TABLE second_fk(x INTEGER PRIMARY KEY);
    CREATE TABLE second_child(
      x INTEGER REFERENCES second_fk(x) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER second_deferred_failure
      AFTER INSERT ON ${table} WHEN ${when}
    BEGIN
      INSERT INTO second_child VALUES (1);
    END;
  `);
}

function removeCommitFailure(database) {
  database.exec(`
    DROP TRIGGER second_deferred_failure;
    DROP TABLE second_child;
    DROP TABLE second_fk;
  `);
}

async function caseG01() {
  let callbackCount = 0;
  const staged = await createWorktreeFixture({
    name: 'second-g01-staged',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal,
    integrationBeforeApply: async ({ workspacePath }) => {
      const target = path.join(workspacePath, 'src', 'a', 'unrelated.txt');
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, 'outside the Run\n');
      gitRun(staged.gitExecutable, ['add', '--', 'src/a/unrelated.txt'], workspacePath);
      callbackCount += 1;
    }
  });
  try {
    const executed = await staged.executeRun(staged.taskByKey('A'));
    const result = await attempt(() =>
      staged.integration.prepareFullIntegration(integrationArgs(staged, 'staged')));
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(callbackCount, 1);
    const { area, managed } = integrationWorkspace(staged);
    assert.equal(area.state, 'failed');
    assert.equal(one(staged, 'SELECT count(*) n FROM integration_commits').n, 0);
    assert.equal(one(staged, 'SELECT count(*) n FROM integration_checks').n, 0);
    assert.notEqual(managed.path, executed.prepared.worktreePath);
    assert.equal(git(staged, managed.path, 'rev-parse', 'HEAD'),
      staged.manager.getBinding(staged.projectId, staged.missionId).baseCommit);
    assert.equal(git(staged, managed.path, 'ls-tree', '-r', '--name-only',
      'HEAD', 'src/a/unrelated.txt'), '');
    assert.match(git(staged, managed.path, 'diff', '--cached', '--name-only'),
      /src\/a\/unrelated\.txt/);
    assert.equal(existsSync(path.join(managed.path, 'src', 'a', 'unrelated.txt')), true);
  } finally {
    await staged.cleanup();
  }

  const overwritten = await createWorktreeFixture({
    name: 'second-g01-overwrite',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal,
    integrationBeforeApply: async ({ workspacePath }) => {
      const target = path.join(workspacePath, 'src', 'a', 'output.txt');
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, 'injected replacement\n');
      gitRun(overwritten.gitExecutable,
        ['add', '--', 'src/a/output.txt'], workspacePath);
    }
  });
  try {
    await overwritten.executeRun(overwritten.taskByKey('A'));
    const result = await attempt(() =>
      overwritten.integration.prepareFullIntegration(
        integrationArgs(overwritten, 'overwrite')));
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    const { managed } = integrationWorkspace(overwritten);
    assert.equal(one(overwritten,
      'SELECT count(*) n FROM integration_commits').n, 0);
    assert.equal(readFileSync(
      path.join(managed.path, 'src', 'a', 'output.txt'), 'utf8'),
    'injected replacement\n');
  } finally {
    await overwritten.cleanup();
  }

  let laterManaged = null;
  const multi = await createWorktreeFixture({
    name: 'second-g01-multi-source',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on: [] })
    ],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal,
    integrationBeforeApply: async ({ sequence }) => {
      if (sequence !== 1) return;
      writeFileSync(path.join(laterManaged.path, 'future-source.txt'), 'late drift\n');
    }
  });
  try {
    await multi.executeRun(multi.taskByKey('A'));
    const b = await multi.executeRun(multi.taskByKey('B'));
    laterManaged = managedByRun(multi, b.created.runId);
    const result = await attempt(() =>
      multi.integration.prepareFullIntegration(
        integrationArgs(multi, 'multi-source')));
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.equal(one(multi, 'SELECT count(*) n FROM integration_commits').n, 0);
    assert.equal(existsSync(path.join(laterManaged.path, 'future-source.txt')), true);
  } finally {
    await multi.cleanup();
  }

  const mainDrift = await createWorktreeFixture({
    name: 'second-g01-main-drift',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal,
    integrationBeforeApply: async () => {
      writeFileSync(path.join(mainDrift.mission.workspaceRoot,
        'user-note.txt'), 'user file\n');
    }
  });
  try {
    await mainDrift.executeRun(mainDrift.taskByKey('A'));
    const result = await attempt(() =>
      mainDrift.integration.prepareFullIntegration(
        integrationArgs(mainDrift, 'main-drift')));
    assert.equal(result.error, 'WORKTREE_IDENTITY_MISMATCH');
    const { managed } = integrationWorkspace(mainDrift);
    const base = mainDrift.manager.getBinding(
      mainDrift.projectId, mainDrift.missionId).baseCommit;
    assert.equal(one(mainDrift, 'SELECT count(*) n FROM integration_commits').n, 0);
    assert.equal(git(mainDrift, managed.path, 'rev-parse', 'HEAD'), base);
    assert.equal(existsSync(path.join(mainDrift.mission.workspaceRoot,
      'user-note.txt')), true);
    assert.equal(existsSync(managed.path), true);
    git(mainDrift, mainDrift.mission.workspaceRoot,
      'show-ref', '--verify', `refs/heads/${managed.branch}`);
  } finally {
    await mainDrift.cleanup();
  }

  let sourceOutput = null;
  const finalDrift = await createWorktreeFixture({
    name: 'second-g01-final-drift',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal
  });
  try {
    const executed = await finalDrift.executeRun(finalDrift.taskByKey('A'));
    sourceOutput = path.join(executed.prepared.worktreePath, 'src', 'a', 'output.txt');
    const drift = createIntegrationManager({
      ...finalDrift,
      worktreeManager: finalDrift.manager,
      stepChecks: [check('step', 'test', 'process.exit(0)')],
      finalChecks: [
        check('final-test', 'test', 'process.exit(0)'),
        check('final-build', 'build', 'process.exit(0)'),
        check('final-lint', 'lint',
          `require('node:fs').appendFileSync(${JSON.stringify(sourceOutput)},'late')`)
      ],
      clock: finalDrift.clock
    });
    const result = await attempt(() =>
      drift.prepareFullIntegration(integrationArgs(finalDrift, 'final-drift')));
    assert.equal(result.error, 'WORKTREE_NOT_CLEAN');
    assert.match(git(finalDrift, executed.prepared.worktreePath,
      'status', '--porcelain'), /src\/a\/output\.txt/);
    assert.equal(one(finalDrift,
      'SELECT count(*) n FROM integration_commits').n, 1);
    assert.notEqual(one(finalDrift,
      'SELECT state FROM integration_bindings').state, 'completed');
    assert.equal(one(finalDrift, `SELECT count(*) n FROM integration_checks
      WHERE check_key='final-lint'`).n, 0);
  } finally {
    await finalDrift.cleanup();
  }

  const swapped = await createWorktreeFixture({
    name: 'second-g01-source-swap',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal
  });
  try {
    const executed = await swapped.executeRun(swapped.taskByKey('A'));
    const source = executed.prepared.worktreePath;
    const moved = `${source}-moved`;
    const drift = createIntegrationManager({
      ...swapped,
      worktreeManager: swapped.manager,
      stepChecks: [check('step', 'test', 'process.exit(0)')],
      finalChecks: [
        check('final-test', 'test', 'process.exit(0)'),
        check('final-build', 'build', 'process.exit(0)'),
        check('final-lint', 'lint',
          `require('node:fs').renameSync(${JSON.stringify(source)},${JSON.stringify(moved)})`)
      ],
      clock: swapped.clock
    });
    const result = await attempt(() =>
      drift.prepareFullIntegration(integrationArgs(swapped, 'source-swap')));
    assert.ok(result.error);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(moved), true);
    assert.notEqual(one(swapped,
      'SELECT state FROM integration_bindings').state, 'completed');
    renameSync(moved, source);
  } finally {
    await swapped.cleanup();
  }

  console.log('ok: R4-G01 source provenance, independent expected tree and effect boundaries');
}

async function caseG02() {
  const missingKind = await createWorktreeFixture({
    name: 'second-g02-missing-kind',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal.slice(0, 2)
  });
  try {
    await missingKind.executeRun(missingKind.taskByKey('A'));
    const result = await missingKind.integration.prepareFullIntegration(
      integrationArgs(missingKind, 'missing-lint'));
    assert.equal(result.state, 'pending_verification');
    assert.equal(result.verified, false);
    assert.deepEqual(result.missingFinalKinds, ['lint']);
    const binding = one(missingKind,
      'SELECT evidence_json FROM integration_bindings');
    assert.deepEqual(JSON.parse(binding.evidence_json).missingFinalKinds, ['lint']);
  } finally {
    await missingKind.cleanup();
  }

  const substituted = await createWorktreeFixture({
    name: 'second-g02-substitute-kind',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: [
      check('all-test-a', 'test', 'process.exit(0)'),
      check('all-test-b', 'test', 'process.exit(0)'),
      check('all-test-c', 'test', 'process.exit(0)')
    ]
  });
  try {
    await substituted.executeRun(substituted.taskByKey('A'));
    const result = await substituted.integration.prepareFullIntegration(
      integrationArgs(substituted, 'same-kind'));
    assert.equal(result.state, 'pending_verification');
    assert.deepEqual(result.missingFinalKinds, ['build', 'lint']);
  } finally {
    await substituted.cleanup();
  }

  const failingFinal = await createWorktreeFixture({
    name: 'second-g02-failing-final',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [],
    finalChecks: [
      check('final-test', 'test', 'process.exit(7)'),
      check('final-build', 'build', 'process.exit(0)'),
      check('final-lint', 'lint', 'process.exit(0)')
    ]
  });
  try {
    await failingFinal.executeRun(failingFinal.taskByKey('A'));
    const result = await failingFinal.integration.prepareFullIntegration(
      integrationArgs(failingFinal, 'failing-final'));
    assert.equal(result.state, 'checks_failed');
    assert.equal(one(failingFinal, `SELECT count(*) n FROM integration_checks
      WHERE phase='final' AND status='failed' AND exit_code=7`).n, 1);
    assert.equal(one(failingFinal, `SELECT count(*) n FROM integration_checks
      WHERE phase='step' AND status='not_configured'`).n, 1);
  } finally {
    await failingFinal.cleanup();
  }

  const constantStep = [check('policy', 'test', 'process.exit(0)')];
  const commitFault = await createWorktreeFixture({
    name: 'second-g02-commit-fault',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: constantStep,
    finalChecks: completeFinal
  });
  try {
    await commitFault.executeRun(commitFault.taskByKey('A'));
    injectCommitFailure(commitFault.database, 'integration_checks',
      "NEW.phase='final'");
    const first = await attempt(() =>
      commitFault.integration.prepareFullIntegration(
        integrationArgs(commitFault, 'same-config')));
    assert.ok(first.error);
    assert.equal(one(commitFault, 'SELECT count(*) n FROM integration_commits').n, 1);
    assert.equal(one(commitFault, `SELECT count(*) n FROM integration_checks
      WHERE phase='step'`).n, 1);
    reopenFixture(commitFault, {
      stepChecks: constantStep, finalChecks: completeFinal
    });
    removeCommitFailure(commitFault.database);
    const resumed = await commitFault.integration.prepareFullIntegration(
      integrationArgs(commitFault, 'same-config'));
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.verified, true);
    assert.equal(one(commitFault, 'SELECT count(*) n FROM integration_commits').n, 1);
    assert.equal(one(commitFault, 'SELECT count(*) n FROM integration_checks').n, 4);
  } finally {
    await commitFault.cleanup();
  }

  const changedResume = await createWorktreeFixture({
    name: 'second-g02-changed-resume',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: constantStep,
    finalChecks: completeFinal
  });
  try {
    await changedResume.executeRun(changedResume.taskByKey('A'));
    injectCommitFailure(changedResume.database, 'integration_checks',
      "NEW.phase='final'");
    const first = await attempt(() =>
      changedResume.integration.prepareFullIntegration(
        integrationArgs(changedResume, 'changed-resume')));
    assert.ok(first.error);
    const original = one(changedResume, `SELECT * FROM integration_checks
      WHERE phase='step'`);
    reopenFixture(changedResume, {
      stepChecks: [check('policy', 'test', 'process.exit(7)')],
      finalChecks: completeFinal
    });
    removeCommitFailure(changedResume.database);
    const resumed = await changedResume.integration.prepareFullIntegration(
      integrationArgs(changedResume, 'changed-resume'));
    assert.equal(resumed.verified, false);
    assert.equal(resumed.state, 'pending_verification');
    const retained = one(changedResume, `SELECT * FROM integration_checks
      WHERE phase='step'`);
    assert.equal(retained.id, original.id);
    assert.equal(retained.command_digest, original.command_digest);
    assert.equal(retained.exit_code, 0);
    const revalidated = await changedResume.integration.prepareFullIntegration(
      integrationArgs(changedResume, 'changed-resume-new-key'));
    assert.equal(revalidated.verified, false);
    assert.equal(revalidated.state, 'checks_failed');
    assert.notEqual(revalidated.integrationId, resumed.integrationId);
    assert.equal(one(changedResume, `SELECT exit_code FROM integration_checks
      WHERE integration_id=? AND check_key='policy' AND status='failed'`,
    revalidated.integrationId).exit_code, 7);
  } finally {
    await changedResume.cleanup();
  }

  const newConsumption = await createWorktreeFixture({
    name: 'second-g02-new-consumption',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: constantStep,
    finalChecks: completeFinal
  });
  try {
    await newConsumption.executeRun(newConsumption.taskByKey('A'));
    const original = await newConsumption.integration.prepareFullIntegration(
      integrationArgs(newConsumption, 'first'));
    assert.equal(original.verified, true);
    reopenFixture(newConsumption, {
      stepChecks: [check('policy', 'test', 'process.exit(7)')],
      finalChecks: completeFinal
    });
    const historical = await newConsumption.integration.prepareFullIntegration(
      integrationArgs(newConsumption, 'first'));
    assert.equal(historical.replayed, true);
    assert.equal(historical.historical, true);
    assert.equal(historical.integrationId, original.integrationId);
    const next = await newConsumption.integration.prepareFullIntegration(
      integrationArgs(newConsumption, 'second'));
    assert.equal(next.verified, false);
    assert.equal(next.state, 'checks_failed');
    assert.notEqual(next.integrationId, original.integrationId);
    const generations = rows(newConsumption, `SELECT generation,state
      FROM integration_bindings ORDER BY generation`);
    assert.deepEqual(generations.map(item => item.state),
      ['superseded', 'checks_failed']);
    assert.equal(one(newConsumption, `SELECT exit_code FROM integration_checks
      WHERE integration_id=? AND check_key='policy' AND status='failed'`,
    next.integrationId).exit_code, 7);
  } finally {
    await newConsumption.cleanup();
  }

  console.log('ok: R4-G02 required check classes, digest binding and historical replay');
}

async function rollbackScenario({
  name, commitCount, resumeConfig = null
}) {
  const step = [check('read', 'test',
    "require('node:fs').readFileSync('src/a/output.txt')")];
  const setup = await createWorktreeFixture({
    name,
    workstreams: current => [workstream(current, 'A')],
    stepChecks: step,
    finalChecks: completeFinal,
    adapterOptions: {
      afterCommit({ key, context, gitExecutable }) {
        if (key !== 'A' || commitCount !== 2) return;
        const target = path.join(context.workspacePath, 'src', 'a', 'second.txt');
        writeFileSync(target, 'second\n');
        gitRun(gitExecutable, ['add', '--', 'src/a/second.txt'], context.workspacePath);
        gitRun(gitExecutable, ['commit', '-m', 'second source commit'],
          context.workspacePath);
      }
    }
  });
  const transient = path.join(setup.root, 'transient-final-failure');
  writeFileSync(transient, 'fail\n');
  const transientFinal = [
    completeFinal[0],
    completeFinal[1],
    check('final-lint', 'lint',
      `if(require('node:fs').existsSync(${JSON.stringify(transient)}))process.exit(8)`)
  ];
  const manager = createIntegrationManager({
    ...setup,
    worktreeManager: setup.manager,
    stepChecks: step,
    finalChecks: transientFinal,
    clock: setup.clock
  });
  const executed = await setup.executeRun(setup.taskByKey('A'));
  const sourceTree = git(setup, executed.prepared.worktreePath,
    'rev-parse', 'HEAD^{tree}');
  const failed = await manager.prepareFullIntegration(
    integrationArgs(setup, 'rollback-start'));
  assert.equal(failed.state, 'checks_failed');
  const old = one(setup, `SELECT * FROM integration_bindings
    WHERE generation=1`);
  assert.equal(one(setup, `SELECT count(*) n FROM integration_commits
    WHERE integration_id=? AND status='applied'`, old.id).n, commitCount);
  unlinkSync(transient);
  const restored = await manager.rollbackIntegration({
    ...integrationArgs(setup, 'rollback-create'),
    integrationId: old.id
  });
  const second = one(setup, `SELECT * FROM integration_bindings
    WHERE generation=2`);
  assert.equal(second.state, 'integrating');
  assert.equal(one(setup, `SELECT count(*) n FROM integration_commits
    WHERE integration_id=?`, second.id).n, commitCount);
  assert.equal(one(setup, `SELECT count(*) n FROM integration_checks
    WHERE integration_id=? AND phase='step'`, second.id).n, 0);
  assert.equal(JSON.parse(second.evidence_json).retainedProofs.length, commitCount);
  reopenFixture(setup, {
    stepChecks: resumeConfig || step,
    finalChecks: completeFinal
  });
  const resumed = await setup.integration.prepareFullIntegration(
    integrationArgs(setup, 'rollback-resume'));
  return {
    setup, executed, sourceTree, restored, resumed, second
  };
}

async function caseG03() {
  for (const count of [1, 2]) {
    const scenario = await rollbackScenario({
      name: `second-g03-retained-${count}`,
      commitCount: count
    });
    try {
      const { setup, resumed, sourceTree, second } = scenario;
      assert.equal(resumed.verified, true);
      assert.equal(resumed.state, 'completed');
      assert.equal(resumed.integrationId, second.id);
      assert.equal(resumed.mappingCount, count);
      assert.equal(resumed.finalTree, sourceTree);
      assert.equal(one(setup, `SELECT count(*) n FROM integration_checks
        WHERE integration_id=? AND phase='step'`, second.id).n, 0);
      const evidence = JSON.parse(one(setup, `SELECT evidence_json
        FROM integration_bindings WHERE id=?`, second.id).evidence_json);
      assert.equal(evidence.retainedProofs.length, count);
      for (const proof of evidence.retainedProofs) {
        assert.equal(proof.originalGeneration, 1);
        assert.equal(proof.checks[0].status, 'passed');
      }
    } finally {
      await scenario.setup.cleanup();
    }
  }

  const changed = await rollbackScenario({
    name: 'second-g03-first-recheck-failure',
    commitCount: 2,
    resumeConfig: [check('read', 'test',
      "process.exit(require('node:fs').existsSync('src/a/second.txt') ? 0 : 7)")]
  });
  try {
    const { setup, resumed, second } = changed;
    assert.equal(resumed.verified, false);
    assert.equal(resumed.state, 'checks_failed');
    const failedChecks = rows(setup, `SELECT commit_oid,status,exit_code
      FROM integration_checks WHERE integration_id=? AND phase='step'`,
    second.id);
    assert.equal(failedChecks.length, 1);
    assert.equal(failedChecks[0].status, 'failed');
    assert.equal(failedChecks[0].exit_code, 7);
    const firstMapping = one(setup, `SELECT integration_commit
      FROM integration_commits WHERE integration_id=? AND sequence=1`, second.id);
    assert.equal(failedChecks[0].commit_oid, firstMapping.integration_commit);
    const binding = one(setup, `SELECT last_success_commit
      FROM integration_bindings WHERE id=?`, second.id);
    assert.equal(binding.last_success_commit, second.base_commit);
  } finally {
    await changed.setup.cleanup();
  }

  const remaining = await createWorktreeFixture({
    name: 'second-g03-remaining-commit',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [],
    finalChecks: completeFinal,
    adapterOptions: {
      afterCommit({ key, context, gitExecutable }) {
        if (key !== 'A') return;
        const target = path.join(context.workspacePath, 'src', 'a', 'second.txt');
        writeFileSync(target, 'second\n');
        gitRun(gitExecutable, ['add', '--', 'src/a/second.txt'], context.workspacePath);
        gitRun(gitExecutable, ['commit', '-m', 'second source commit'],
          context.workspacePath);
      }
    }
  });
  try {
    const executed = await remaining.executeRun(remaining.taskByKey('A'));
    const sourceTree = git(remaining, executed.prepared.worktreePath,
      'rev-parse', 'HEAD^{tree}');
    const blockMarker = path.join(remaining.root, 'block-second');
    const stepWithSecondFailure = [check('read', 'test',
      "const fs=require('node:fs');"
      + `if(fs.existsSync('src/a/second.txt')&&fs.existsSync(${JSON.stringify(blockMarker)}))process.exit(7)`)];
    writeFileSync(blockMarker, 'block\n');
    const oldManager = createIntegrationManager({
      ...remaining,
      worktreeManager: remaining.manager,
      stepChecks: stepWithSecondFailure,
      finalChecks: completeFinal,
      clock: remaining.clock
    });
    const blocked = await oldManager.prepareFullIntegration(
      integrationArgs(remaining, 'remaining-old'));
    assert.equal(blocked.state, 'checks_failed');
    const old = one(remaining, `SELECT * FROM integration_bindings
      WHERE generation=1`);
    assert.equal(one(remaining, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=? AND status='applied'`, old.id).n, 2);
    unlinkSync(blockMarker);
    const rolledBack = await oldManager.rollbackIntegration({
      ...integrationArgs(remaining, 'remaining-rollback'),
      integrationId: old.id
    });
    const newId = rolledBack.integrationId;
    assert.equal(one(remaining, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, newId).n, 1);
    reopenFixture(remaining, {
      stepChecks: stepWithSecondFailure,
      finalChecks: completeFinal
    });
    const resumed = await remaining.integration.prepareFullIntegration(
      integrationArgs(remaining, 'remaining-resume'));
    assert.equal(resumed.verified, true);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.finalTree, sourceTree);
    assert.equal(one(remaining, `SELECT count(*) n FROM integration_commits
      WHERE integration_id=?`, newId).n, 2);
    assert.equal(one(remaining, `SELECT count(DISTINCT source_commit) n
      FROM integration_commits WHERE integration_id=?`, newId).n, 2);
    assert.equal(one(remaining, `SELECT count(*) n FROM integration_checks
      WHERE integration_id=? AND phase='step'`, newId).n, 1);
  } finally {
    await remaining.cleanup();
  }

  console.log('ok: R4-G03 retained evidence, isolated historical rechecks and remaining commits');
}

async function caseG04() {
  const pending = await createWorktreeFixture({
    name: 'second-g04-pending-decision',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const created = await pending.createRun(pending.taskByKey('A'));
    const prepared = await pending.prepareRun(created);
    const managed = managedByRun(pending, created.runId);
    assert.equal(one(pending, 'SELECT count(*) n FROM run_snapshots').n, 0);
    const decisionId = approveDecision(pending, 'final_acceptance', {
      workspaceIds: [managed.id],
      deleteBranches: true,
      reason: 'dispose of current accepted version'
    }, 'pending');
    const clean = key => pending.manager.cleanupWorkspace({
      ...params(pending, key),
      workspaceId: managed.id,
      decisionId
    });
    await expectCode(clean('pending-first'), 'WORKTREE_CLEANUP_UNAVAILABLE');
    await pending.enqueueRun(created, prepared.version);
    const claimed = await pending.claimRun(created);
    await pending.launchRun(created, claimed.generation);
    assert.equal((await pending.verifyRun(
      created, claimed.generation, created.attempt
    )).outcome, 'passed');
    const head = git(pending, managed.path, 'rev-parse', 'HEAD');
    const binding = JSON.parse(one(pending, `SELECT resolution_json
      FROM human_decisions WHERE id=?`, decisionId).resolution_json)
      .cleanupBindings.workspaces[managed.id];
    assert.equal(binding.snapshotId, null);
    assert.notEqual(binding.version, head);
    await expectCode(clean('pending-later'), 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(managed.path), true);
    assert.equal(git(pending, pending.mission.workspaceRoot,
      'rev-parse', `refs/heads/${managed.branch}`), head);
    assert.equal(one(pending, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 0);
  } finally {
    await pending.cleanup();
  }

  const normal = await createWorktreeFixture({
    name: 'second-g04-same-time-control',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await normal.executeRun(normal.taskByKey('A'));
    const managed = managedByRun(normal, executed.created.runId);
    const decisionId = approveDecision(normal, 'final_acceptance', {
      workspaceIds: [managed.id],
      deleteBranches: true,
      reason: 'accept the existing verified version'
    }, 'normal');
    const cleaned = await normal.manager.cleanupWorkspace({
      ...params(normal, 'normal-clean'),
      workspaceId: managed.id,
      decisionId
    });
    assert.equal(cleaned.pathRemoved, true);
    assert.equal(cleaned.branchDeleted, true);
    const times = one(normal, `SELECT d.resolved_at,s.verified_at
      FROM human_decisions d JOIN run_snapshots s ON 1=1
      WHERE d.id=? AND s.phase='final'`, decisionId);
    assert.equal(times.resolved_at, times.verified_at);
  } finally {
    await normal.cleanup();
  }

  const clockBack = await createWorktreeFixture({
    name: 'second-g04-clock-back-control',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await clockBack.executeRun(clockBack.taskByKey('A'));
    const managed = managedByRun(clockBack, executed.created.runId);
    const backRepository = createRepository({
      database: clockBack.database,
      runtimeMatrix: clockBack.runtimeMatrix,
      clock: () => new Date('2000-01-01T00:00:00.000Z')
    });
    const pendingDecision = backRepository.createHumanDecision({
      projectId: clockBack.projectId,
      missionId: clockBack.missionId,
      type: 'final_acceptance',
      title: 'Clock rollback control',
      question: 'Accept this existing verified version?',
      context: { fixture: true },
      options: ['approve', 'reject'],
      riskLevel: 'low',
      requestedBy: 'owner',
      idempotencyKey: 'second-clock-back-create'
    });
    backRepository.resolveHumanDecision({
      projectId: clockBack.projectId,
      missionId: clockBack.missionId,
      decisionId: pendingDecision.id,
      outcome: 'approved',
      resolution: {
        workspaceIds: [managed.id],
        reason: 'clock rollback must not invalidate causal capture'
      },
      resolvedBy: 'owner',
      idempotencyKey: 'second-clock-back-resolve'
    });
    const cleaned = await clockBack.manager.cleanupWorkspace({
      ...params(clockBack, 'clock-back-clean'),
      workspaceId: managed.id,
      decisionId: pendingDecision.id
    });
    assert.equal(cleaned.pathRemoved, true);
  } finally {
    await clockBack.cleanup();
  }

  const incomplete = await createWorktreeFixture({
    name: 'second-g04-incomplete-targets',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await incomplete.executeRun(incomplete.taskByKey('A'));
    const managed = managedByRun(incomplete, executed.created.runId);
    const decisionId = approveDecision(incomplete, 'final_acceptance', {
      workspaceIds: [managed.id, 'wt_missing_for_test'],
      reason: 'mixed target set without one version'
    }, 'incomplete');
    await expectCode(incomplete.manager.cleanupWorkspace({
      ...params(incomplete, 'incomplete-clean'),
      workspaceId: managed.id,
      decisionId
    }), 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(managed.path), true);
  } finally {
    await incomplete.cleanup();
  }

  const unique = await createWorktreeFixture({
    name: 'second-g04-unique-final',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await unique.executeRun(unique.taskByKey('A'));
    const managed = managedByRun(unique, executed.created.runId);
    const diagnostic = path.join(managed.path, 'diagnostic.txt');
    writeFileSync(diagnostic, 'diagnostic\n');
    const rejected = await expectCode(unique.manager.recordRunSnapshot({
      ...params(unique, 'second-final'),
      runId: executed.created.runId,
      phase: 'final'
    }), 'SNAPSHOT_INVALID');
    assert.ok(rejected.error);
    const observation = await unique.manager.recordRunSnapshot({
      ...params(unique, 'diagnostic-observation'),
      runId: executed.created.runId,
      phase: 'observation'
    });
    assert.equal(observation.phase, 'observation');
    const final = unique.manager.getFinalSnapshot({
      ...params(unique, 'read-final'),
      runId: executed.created.runId
    });
    assert.equal(final.id, executed.verified.snapshotId);
    assert.equal(one(unique, `SELECT count(*) n FROM run_snapshots
      WHERE run_id=? AND phase='final'`, executed.created.runId).n, 1);
  } finally {
    await unique.cleanup();
  }

  console.log('ok: R4-G04 decision-time version binding and unique authoritative final');
}

async function caseG05() {
  const cleanup = await createWorktreeFixture({
    name: 'second-g05-cleanup-key',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await cleanup.executeRun(cleanup.taskByKey('A'));
    const managed = managedByRun(cleanup, executed.created.runId);
    const head = git(cleanup, managed.path, 'rev-parse', 'HEAD');
    const firstDecision = approveDecision(cleanup, 'final_acceptance', {
      workspaceIds: [managed.id],
      expectedHead: head,
      deleteBranches: false,
      reason: 'keep accepted branch'
    }, 'cleanup-first');
    const secondDecision = approveDecision(cleanup, 'synthesis_exception', {
      workspaceIds: [managed.id],
      expectedHead: head,
      deleteBranches: true,
      allowWorkspaceCleanup: true,
      reason: 'remove accepted branch'
    }, 'cleanup-second');
    const clean = decisionId => cleanup.manager.cleanupWorkspace({
      ...params(cleanup, 'same-cleanup-key'),
      workspaceId: managed.id,
      decisionId
    });
    const first = await clean(firstDecision);
    const replay = await clean(firstDecision);
    assert.equal(replay.replayed, true);
    assert.equal(replay.cleanupOperationId, first.cleanupOperationId);
    await expectCode(clean(secondDecision), 'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(git(cleanup, cleanup.mission.workspaceRoot,
      'rev-parse', `refs/heads/${managed.branch}`), head);
    assert.equal(one(cleanup, `SELECT count(*) n FROM run_events
      WHERE type='worktree.cleaned'`).n, 1);
    const reused = await cleanup.manager.cleanupWorkspace({
      ...params(cleanup, 'different-cleanup-key'),
      workspaceId: managed.id,
      decisionId: firstDecision
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.cleanupOperationId, first.cleanupOperationId);
  } finally {
    await cleanup.cleanup();
  }

  const recovery = await createWorktreeFixture({
    name: 'second-g05-recovery-key',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal
  });
  try {
    const executed = await recovery.executeRun(recovery.taskByKey('A'));
    injectCommitFailure(recovery.database, 'integration_commits');
    await expectCode(recovery.integration.prepareFullIntegration(
      integrationArgs(recovery, 'mapping-fault')
    ), 'WORKTREE_RECOVERY_REQUIRED');
    reopenFixture(recovery, {
      stepChecks: [check('step', 'test', 'process.exit(0)')],
      finalChecks: completeFinal
    });
    removeCommitFailure(recovery.database);
    const completed = await recovery.integration.prepareFullIntegration(
      integrationArgs(recovery, 'recovery-key'));
    assert.equal(completed.state, 'completed');
    writeFileSync(path.join(executed.prepared.worktreePath,
      'post-recovery-dirty.txt'), 'dirty\n');
    const replay = await recovery.integration.prepareFullIntegration(
      integrationArgs(recovery, 'recovery-key'));
    assert.equal(replay.replayed, true);
    assert.equal(replay.historical, true);
    assert.equal(replay.integrationId, completed.integrationId);
    const operation = one(recovery, `SELECT operation_kind,state,parameters_json
      FROM worktree_operations WHERE idempotency_key='recovery-key'`);
    assert.equal(operation.operation_kind, 'recover');
    assert.equal(operation.state, 'committed');
    assert.equal(JSON.parse(operation.parameters_json)
      .externalCommand.operation, 'integration');
    await expectCode(recovery.integration.prepareFullIntegration(
      integrationArgs(recovery, 'fresh-after-dirty')
    ), 'WORKTREE_NOT_CLEAN');
  } finally {
    await recovery.cleanup();
  }

  const revoked = await createWorktreeFixture({
    name: 'second-g05-revoked-replay',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step', 'test', 'process.exit(0)')],
    finalChecks: completeFinal
  });
  try {
    await revoked.executeRun(revoked.taskByKey('A'));
    const grantFile = path.join(revoked.root, 'grant.json');
    const grant = {
      [revoked.projectId]: [revoked.mission.workspaceRoot]
    };
    writeFileSync(grantFile, JSON.stringify(grant));
    const manager = createWorktreeManager({
      ...managerOptions(revoked, revoked.database, revoked.repository),
      projectRepositoryAuthorizer: createProjectRepositoryAuthorizer({
        environment: {}, configFile: grantFile
      })
    });
    const integration = createIntegrationManager({
      database: revoked.database,
      repository: revoked.repository,
      runtimeMatrix: revoked.runtimeMatrix,
      worktreeManager: manager,
      stepChecks: [check('step', 'test', 'process.exit(0)')],
      finalChecks: completeFinal,
      clock: revoked.clock
    });
    const first = await integration.prepareFullIntegration(
      integrationArgs(revoked, 'revoked-replay-key'));
    assert.equal(first.state, 'completed');
    writeFileSync(grantFile, '{}');
    await expectCode(integration.prepareFullIntegration(
      integrationArgs(revoked, 'revoked-replay-key')
    ), 'PROJECT_REPOSITORY_NOT_AUTHORIZED');
  } finally {
    await revoked.cleanup();
  }

  console.log('ok: R4-G05 external command and resource replay fingerprints');
}

const cases = [
  ['R4-G01', caseG01],
  ['R4-G02', caseG02],
  ['R4-G03', caseG03],
  ['R4-G04', caseG04],
  ['R4-G05', caseG05]
];

let executed = 0;
let failed = 0;
for (const [name, run] of cases) {
  if (selected.size && !selected.has(name)) continue;
  executed += 1;
  try {
    await run();
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error?.stack || error}`);
  }
}

console.log(JSON.stringify({ executed, failed }));
if (!executed || failed) process.exitCode = 1;
