import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import {
  createWorktreeFixture, gitRun, sha256, workstream
} from './worktree-test-fixture.mjs';

const selected = new Set(process.argv.slice(2));

function one(setup, query, ...params) {
  return setup.database.prepare(query).get(...params);
}

function git(setup, cwd, ...args) {
  return gitRun(setup.gitExecutable, args, cwd).stdout.trim();
}

function gitOptional(setup, cwd, ...args) {
  const result = gitRun(setup.gitExecutable, args, cwd, { allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function cleanupParams(setup, workspaceId, decisionId, key) {
  return {
    actor: 'owner',
    projectId: setup.projectId,
    missionId: setup.missionId,
    workspaceId,
    decisionId,
    idempotencyKey: key
  };
}

async function attempt(work) {
  try {
    return { value: await work() };
  } catch (error) {
    return {
      error: error?.code || error?.name,
      reason: error?.message,
      details: error?.details || null
    };
  }
}

async function expectCode(work, code, label = '') {
  const outcome = await attempt(work);
  assert.equal(outcome.error, code, `${label}: ${JSON.stringify(outcome)}`);
  return outcome;
}

function approveDecision(setup, workspaceIds, deleteBranches, suffix) {
  const common = {
    projectId: setup.projectId,
    missionId: setup.missionId
  };
  const decision = setup.repository.createHumanDecision({
    ...common,
    type: 'final_acceptance',
    title: `Fifth remediation ${suffix}`,
    question: 'Approve this exact fixture disposal?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `fifth-decision-${suffix}`,
    requestId: `fifth-decision-request-${suffix}`
  });
  setup.repository.resolveHumanDecision({
    ...common,
    decisionId: decision.id,
    outcome: 'approved',
    resolution: {
      reason: 'fixture disposal after independent acceptance',
      workspaceIds,
      deleteBranches
    },
    resolvedBy: 'owner',
    idempotencyKey: `fifth-answer-${suffix}`,
    requestId: `fifth-answer-request-${suffix}`
  });
  return decision.id;
}

async function runSingle(setup) {
  const result = await setup.executeRun(setup.taskByKey('A'));
  assert.equal(result.verified.outcome, 'passed');
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, result.created.runId
  );
}

function branchOid(setup, branch) {
  const result = gitRun(setup.gitExecutable, [
    'show-ref', '--verify', '--hash', `refs/heads/${branch}`
  ], setup.mission.workspaceRoot, { allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function signature(setup, directory) {
  const gitDir = git(setup, directory, 'rev-parse', '--absolute-git-dir');
  const listed = git(setup, directory, 'ls-files', '-z')
    .split('\0').filter(Boolean).sort();
  return {
    head: git(setup, directory, 'rev-parse', '--verify', 'HEAD'),
    symbolicHead: gitOptional(setup, directory, 'symbolic-ref', 'HEAD'),
    index: sha256(readFileSync(path.join(gitDir, 'index'))),
    files: listed.map(relative => {
      const file = path.join(directory, ...relative.split('/'));
      return [relative, existsSync(file) ? sha256(readFileSync(file)) : null];
    }),
    status: git(setup, directory, 'status', '--porcelain=v1',
      '--untracked-files=all'),
    registration: git(setup, setup.mission.workspaceRoot,
      'worktree', 'list', '--porcelain')
  };
}

function withoutRepositoryRegistration(value) {
  const { registration, ...local } = value;
  return local;
}

function cleanedEvents(setup) {
  return one(setup, `SELECT count(*) n FROM run_events
    WHERE type='worktree.cleaned'`).n;
}

function cleanupOperation(setup) {
  return one(setup, `SELECT id,state,idempotency_key,
      json_extract(evidence_json,'$.cleanupProgress.stage') stage
    FROM worktree_operations WHERE operation_kind='cleanup'`);
}

function lockBranch(setup, branch) {
  const lock = path.join(
    setup.mission.workspaceRoot, '.git', 'refs', 'heads',
    ...branch.split('/')
  ) + '.lock';
  writeFileSync(lock, '', { flag: 'wx' });
  return lock;
}

async function interruptAfterWorktreeRemoval({
  setup, managed, decisionId, key
}) {
  const head = branchOid(setup, managed.branch);
  const lock = lockBranch(setup, managed.branch);
  let first;
  try {
    first = await expectCode(
      () => setup.manager.cleanupWorkspace(
        cleanupParams(setup, managed.id, decisionId, key)
      ),
      'GIT_LOCKED',
      'branch ref lock'
    );
  } finally {
    unlinkSync(lock);
  }
  assert.equal(existsSync(managed.path), false);
  assert.equal(branchOid(setup, managed.branch), head);
  const operation = cleanupOperation(setup);
  assert.equal(operation.state, 'git_applied');
  assert.equal(operation.stage, 'branch_delete_intended');
  assert.equal(cleanedEvents(setup), 0);
  return { head, first };
}

async function case82() {
  const setup = await createWorktreeFixture({
    name: 'fifth-l01-82-free',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(setup);
    const decisionId = approveDecision(setup, [managed.id], true, '82');
    const key = 'l01-82';
    const { head } = await interruptAfterWorktreeRemoval({
      setup, managed, decisionId, key
    });

    const retried = await setup.manager.cleanupWorkspace(
      cleanupParams(setup, managed.id, decisionId, key)
    );
    assert.equal(retried.branchDeleted, true);
    assert.equal(retried.branchAlreadyMissing, false);
    assert.equal(retried.replayed, false);
    assert.equal(branchOid(setup, managed.branch), null);
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'cleaned');
    assert.equal(cleanupOperation(setup).state, 'committed');
    assert.equal(cleanedEvents(setup), 1);

    const replayed = await setup.manager.cleanupWorkspace(
      cleanupParams(setup, managed.id, decisionId, key)
    );
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.branchDeleted, true);
    assert.equal(cleanedEvents(setup), 1);
    assert.equal(head.length, 40);
  } finally {
    await setup.cleanup();
  }
}

async function case83() {
  const setup = await createWorktreeFixture({
    name: 'fifth-l01-83-other-branch',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(setup);
    const decisionId = approveDecision(setup, [managed.id], true, '83');
    const key = 'l01-83';
    const { head } = await interruptAfterWorktreeRemoval({
      setup, managed, decisionId, key
    });
    const main = setup.mission.workspaceRoot;
    const other = path.join(setup.root, 'personal');
    git(setup, main, 'worktree', 'add', '-b', 'personal', other, managed.branch);
    writeFileSync(path.join(other, 'local.txt'), 'local change\n');
    assert.equal(branchOid(setup, 'personal'), head);
    const before = signature(setup, other);

    const retried = await setup.manager.cleanupWorkspace(
      cleanupParams(setup, managed.id, decisionId, key)
    );
    assert.equal(retried.branchDeleted, true);
    assert.equal(branchOid(setup, managed.branch), null);
    assert.equal(branchOid(setup, 'personal'), head);
    assert.deepEqual(signature(setup, other), before);
    assert.equal(cleanedEvents(setup), 1);
  } finally {
    await setup.cleanup();
  }
}

async function case84() {
  const setup = await createWorktreeFixture({
    name: 'fifth-l01-84-occupied-worktree',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(setup);
    const decisionId = approveDecision(setup, [managed.id], true, '84');
    const key = 'l01-84';
    const { head } = await interruptAfterWorktreeRemoval({
      setup, managed, decisionId, key
    });
    const main = setup.mission.workspaceRoot;
    const other = path.join(setup.root, 'personal');
    git(setup, main, 'worktree', 'add', other, managed.branch);
    writeFileSync(path.join(other, 'local.txt'), 'local change\n');
    const occupied = signature(setup, other);

    const blocked = await expectCode(
      () => setup.manager.cleanupWorkspace(
        cleanupParams(setup, managed.id, decisionId, key)
      ),
      'WORKTREE_CLEANUP_UNAVAILABLE',
      'occupied linked worktree'
    );
    assert.equal(blocked.details?.reason, 'BRANCH_CHECKED_OUT');
    assert.equal(
      blocked.details?.branchRef, `refs/heads/${managed.branch}`
    );
    assert.equal(branchOid(setup, managed.branch), head);
    assert.deepEqual(signature(setup, other), occupied);
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'snapshot_ready');
    assert.equal(cleanupOperation(setup).state, 'git_applied');
    assert.equal(cleanupOperation(setup).stage, 'branch_delete_intended');
    assert.equal(cleanedEvents(setup), 0);

    git(setup, other, 'switch', '--detach', 'HEAD');
    const released = signature(setup, other);
    assert.equal(branchOid(setup, managed.branch), head);
    const retried = await setup.manager.cleanupWorkspace(
      cleanupParams(setup, managed.id, decisionId, key)
    );
    assert.equal(retried.branchDeleted, true);
    assert.equal(branchOid(setup, managed.branch), null);
    assert.deepEqual(signature(setup, other), released);
    assert.equal(cleanupOperation(setup).state, 'committed');
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'cleaned');
    assert.equal(cleanedEvents(setup), 1);

    const replayed = await setup.manager.cleanupWorkspace(
      cleanupParams(setup, managed.id, decisionId, key)
    );
    assert.equal(replayed.replayed, true);
    assert.equal(cleanedEvents(setup), 1);
  } finally {
    await setup.cleanup();
  }
}

async function case85() {
  const setup = await createWorktreeFixture({
    name: 'fifth-l01-85-main-occupied',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(setup);
    const decisionId = approveDecision(setup, [managed.id], true, '85');
    const key = 'l01-85';
    const { head } = await interruptAfterWorktreeRemoval({
      setup, managed, decisionId, key
    });
    const main = setup.mission.workspaceRoot;
    const originalHead = git(setup, main, 'rev-parse', '--verify', 'HEAD');
    const local = path.join(main, 'local.txt');
    let switched = false;
    try {
      git(setup, main, 'switch', managed.branch);
      switched = true;
      writeFileSync(local, 'local change\n');
      const occupied = signature(setup, main);

      const blocked = await expectCode(
        () => setup.manager.cleanupWorkspace(
          cleanupParams(setup, managed.id, decisionId, key)
        ),
        'WORKTREE_CLEANUP_UNAVAILABLE',
        'occupied primary worktree'
      );
      assert.equal(blocked.details?.reason, 'BRANCH_CHECKED_OUT');
      assert.equal(
        blocked.details?.branchRef, `refs/heads/${managed.branch}`
      );
      assert.equal(branchOid(setup, managed.branch), head);
      assert.deepEqual(signature(setup, main), occupied);
      assert.equal(one(setup, `SELECT state FROM managed_worktrees
        WHERE id=?`, managed.id).state, 'snapshot_ready');
      assert.equal(cleanupOperation(setup).state, 'git_applied');
      assert.equal(cleanupOperation(setup).stage, 'branch_delete_intended');
      assert.equal(cleanedEvents(setup), 0);
    } finally {
      if (switched) {
        try { unlinkSync(local); } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        git(setup, main, 'switch', '--detach', originalHead);
      }
    }
  } finally {
    await setup.cleanup();
  }
}

async function caseFirstCleanupOccupied() {
  const setup = await createWorktreeFixture({
    name: 'fifth-l01-first-occupied',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(setup);
    const decisionId = approveDecision(setup, [managed.id], true, 'first');
    const key = 'l01-first';
    const main = setup.mission.workspaceRoot;
    const other = path.join(setup.root, 'personal');
    git(setup, main, 'worktree', 'add', '-b', 'personal', other, managed.branch);
    git(setup, other, 'symbolic-ref', 'HEAD', `refs/heads/${managed.branch}`);
    writeFileSync(path.join(other, 'local.txt'), 'local change\n');
    const branchHead = branchOid(setup, managed.branch);
    const occupied = signature(setup, other);
    const mainBefore = signature(setup, main);

    const blocked = await expectCode(
      () => setup.manager.cleanupWorkspace(
        cleanupParams(setup, managed.id, decisionId, key)
      ),
      'WORKTREE_IDENTITY_MISMATCH',
      'first cleanup with occupied target'
    );
    assert.equal(blocked.details?.reason, 'BRANCH_CHECKED_OUT');
    assert.equal(existsSync(managed.path), true);
    assert.equal(branchOid(setup, managed.branch), branchHead);
    assert.deepEqual(signature(setup, other), occupied);
    assert.deepEqual(signature(setup, main), mainBefore);
    assert.equal(one(setup, `SELECT count(*) n FROM worktree_operations
      WHERE operation_kind='cleanup'`).n, 0);
    assert.equal(cleanedEvents(setup), 0);

    git(setup, other, 'switch', '--detach', 'HEAD');
    const released = signature(setup, other);
    const cleaned = await setup.manager.cleanupWorkspace(
      cleanupParams(setup, managed.id, decisionId, key)
    );
    assert.equal(cleaned.branchDeleted, true);
    assert.equal(branchOid(setup, managed.branch), null);
    const after = signature(setup, other);
    assert.deepEqual(
      withoutRepositoryRegistration(after),
      withoutRepositoryRegistration(released)
    );
    assert.equal(
      after.registration.includes(`branch refs/heads/${managed.branch}`), false
    );
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'cleaned');
    assert.equal(cleanedEvents(setup), 1);
  } finally {
    await setup.cleanup();
  }
}

async function caseOccupiedBranchAdvanced() {
  const setup = await createWorktreeFixture({
    name: 'fifth-l01-occupied-advanced',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const managed = await runSingle(setup);
    const decisionId = approveDecision(setup, [managed.id], true, 'advanced');
    const key = 'l01-advanced';
    await interruptAfterWorktreeRemoval({
      setup, managed, decisionId, key
    });
    const main = setup.mission.workspaceRoot;
    const other = path.join(setup.root, 'personal');
    git(setup, main, 'worktree', 'add', other, managed.branch);
    writeFileSync(path.join(other, 'user-progress.txt'), 'keep this commit\n');
    git(setup, other, 'add', '--', 'user-progress.txt');
    git(setup, other, 'commit', '-m', 'user progress while branch is occupied');
    const advanced = branchOid(setup, managed.branch);
    assert.notEqual(
      advanced,
      one(setup, `SELECT json_extract(parameters_json,'$.expectedHead') expected
        FROM worktree_operations WHERE operation_kind='cleanup'`).expected
    );
    const occupied = signature(setup, other);

    await expectCode(
      () => setup.manager.cleanupWorkspace(
        cleanupParams(setup, managed.id, decisionId, key)
      ),
      'WORKTREE_NOT_CLEAN',
      'occupied advanced branch'
    );
    assert.equal(branchOid(setup, managed.branch), advanced);
    assert.deepEqual(signature(setup, other), occupied);
    assert.equal(cleanupOperation(setup).state, 'git_applied');
    assert.equal(cleanupOperation(setup).stage, 'branch_delete_intended');
    assert.equal(cleanedEvents(setup), 0);

    git(setup, other, 'switch', '--detach', 'HEAD');
    const released = signature(setup, other);
    await expectCode(
      () => setup.manager.cleanupWorkspace(
        cleanupParams(setup, managed.id, decisionId, key)
      ),
      'WORKTREE_NOT_CLEAN',
      'released advanced branch'
    );
    assert.equal(branchOid(setup, managed.branch), advanced);
    assert.deepEqual(signature(setup, other), released);
    assert.equal(one(setup, `SELECT state FROM managed_worktrees
      WHERE id=?`, managed.id).state, 'snapshot_ready');
    assert.equal(cleanedEvents(setup), 0);
  } finally {
    await setup.cleanup();
  }
}

const cases = [
  ['82', case82],
  ['83', case83],
  ['84', case84],
  ['85', case85],
  ['FIRST', caseFirstCleanupOccupied],
  ['ADVANCED', caseOccupiedBranchAdvanced]
];

let executed = 0;
for (const [name, run] of cases) {
  if (selected.size && !selected.has(name)) continue;
  await run();
  console.log(`ok: L01 ${name}`);
  executed += 1;
}

if (!executed) throw new Error('No worktree fifth remediation cases selected');
console.log(`ok: Worktree fifth remediation (${executed}/${cases.length})`);
