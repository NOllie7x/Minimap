import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

function managedByRun(setup, runId) {
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, runId
  );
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
  ['H01', caseH01]
];

let executed = 0;
for (const [name, run] of cases) {
  if (selected.size && !selected.has(name)) continue;
  await run();
  executed += 1;
}
if (!executed) throw new Error(`No third remediation cases matched: ${[...selected].join(', ')}`);
console.log(`executed=${executed}, failed=0`);
