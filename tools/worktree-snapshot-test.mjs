import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import {
  createWorktreeFixture, gitRun, resolveGitExecutable, workerAction, workstream
} from './worktree-test-fixture.mjs';

const GIT = resolveGitExecutable();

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

function managedForRun(setup, runId) {
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, runId
  );
}

function latestSnapshot(setup, runId) {
  return setup.database.prepare(`SELECT * FROM run_snapshots
    WHERE project_id=? AND mission_id=? AND run_id=?
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(
    setup.projectId, setup.missionId, runId
  );
}

function approvedDecision(setup, resolution, suffix) {
  const decision = setup.repository.createHumanDecision({
    id: `decision_accept_${suffix}`,
    projectId: setup.projectId,
    missionId: setup.missionId,
    type: 'final_acceptance',
    title: 'Accept Worktree cleanup',
    question: 'Accept this verified delivery and allow cleanup?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `create-cleanup-decision-${suffix}`,
    requestId: `req-cleanup-decision-${suffix}`
  });
  return setup.repository.resolveHumanDecision({
    projectId: setup.projectId,
    missionId: setup.missionId,
    decisionId: decision.id,
    outcome: 'approved',
    resolution,
    resolvedBy: 'owner',
    idempotencyKey: `resolve-cleanup-decision-${suffix}`,
    requestId: `req-resolve-cleanup-${suffix}`
  });
}

// S01-S04, S08, S09: multi-commit clean evidence and integration freshness.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-clean',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ],
    adapterOptions: {
      mutatePath: async ({ context, key, gitExecutable }) => {
        if (key !== 'A') return;
        const html = path.join(context.workspacePath, 'src', 'a', 'first.txt');
        writeFileSync(html, 'first committed change\n', 'utf8');
        gitRun(gitExecutable, ['add', '--', 'src/a/first.txt'], context.workspacePath);
        gitRun(gitExecutable,
          ['commit', '-m', 'first scoped change'], context.workspacePath);
      }
    }
  });
  try {
    const a = await setup.executeRun(setup.taskByKey('A'));
    const runA = setup.repository.getAgentRun({
      projectId: setup.projectId,
      missionId: setup.missionId,
      id: a.created.runId
    });
    const snapshot = setup.manager.getSnapshot({
      projectId: setup.projectId,
      missionId: setup.missionId,
      snapshotId: a.verified.snapshotId
    });
    assert.ok(snapshot);
    assert.equal(snapshot.phase, 'final');
    assert.equal(snapshot.verificationStatus, 'passed');
    assert.equal(snapshot.deliveryState, 'deliverable');
    assert.equal(snapshot.baseCommit, a.prepared.baseCommit);
    assert.equal(snapshot.headCommit, runA.headCommit);
    assert.equal(snapshot.branch, a.prepared.branch);
    assert.equal(snapshot.clean, true);
    assert.equal(snapshot.truncated, false);
    assert.equal(snapshot.evidence.commits.length, 2);
    assert.deepEqual(snapshot.evidence.commits.map(commit => commit.subject), [
      'first scoped change',
      `implement A for ${a.created.runId}`
    ]);
    assert.ok(snapshot.evidence.diffStat.committed.additions >= 2);
    assert.ok(snapshot.evidence.changedFiles.some(file =>
      file.path === 'src/a/first.txt'));
    assert.ok(snapshot.evidence.changedFiles.some(file =>
      file.path === 'src/a/output.txt'));
    assert.deepEqual(snapshot.evidence.untrackedFiles, []);
    assert.equal(snapshot.evidence.dirty, false);
    assert.ok(snapshot.evidence.logs.length > 0);
    assert.equal(snapshot.evidence.logs.every(entry =>
      typeof entry.summary === 'string' && entry.summary.length <= 1024), true);
    assert.equal(snapshot.evidence.provenance.planId, setup.plan.id);
    assert.equal(snapshot.evidence.provenance.taskId, setup.taskByKey('A').id);
    assert.equal(snapshot.evidence.provenance.workstreamKey, 'A');
    assert.equal(snapshot.evidence.provenance.runId, a.created.runId);
    assert.equal(snapshot.evidence.provenance.agentProfileId, setup.worker.id);
    assert.equal(snapshot.evidence.provenance.agentProfileVersion,
      setup.worker.version);
    assert.equal(snapshot.evidence.provenance.repositoryBindingId,
      setup.manager.getBinding(setup.projectId, setup.missionId).id);
    assert.equal(snapshot.evidence.delivery.eligible, true);
    item('S01', 'HEAD/files/diff stat/untracked/dirty/logs in immutable snapshot',
      `commits=${snapshot.evidence.commits.length}, changed=${snapshot.evidence.changedFiles.length}, logs=${snapshot.evidence.logs.length}`);
    item('S02', 'base/head/branch and repository identity frozen',
      `base=${snapshot.baseCommit.slice(0, 8)} head=${snapshot.headCommit.slice(0, 8)} branch=${snapshot.branch}`);
    item('S03', 'clean committed chain qualifies; snapshot never auto-commits',
      'two source commits mapped; no index/worktree mutation by snapshot');
    item('S08', 'commit provenance binds Run/Attempt/Workstream/Profile/Plan/repository',
      `profile=${snapshot.evidence.provenance.agentProfileId}@${snapshot.evidence.provenance.agentProfileVersion}`);

    // S04: dirtying after the frozen snapshot invalidates delivery consumption.
    writeFileSync(path.join(a.prepared.worktreePath, 'src', 'a', 'late.txt'),
      'late\n', 'utf8');
    await expectCode(setup.manager.assertDeliverableRun({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: a.created.runId
    }), 'WORKTREE_NOT_CLEAN');
    rmSync(path.join(a.prepared.worktreePath, 'src', 'a', 'late.txt'));
    item('S04', 'post-snapshot file change invalidates delivery evidence',
      'WORKTREE_NOT_CLEAN before Synthesis consumption');

    // S09: using a Run in integration does not delete its worktree.
    await setup.executeRun(setup.taskByKey('B'));
    const integrated = await setup.integration.prepareFullIntegration({
      projectId: setup.projectId,
      missionId: setup.missionId,
      actor: 'owner',
      idempotencyKey: 'snapshot-full'
    });
    assert.equal(integrated.state, 'completed');
    assert.equal(existsSync(a.prepared.worktreePath), true);
    assert.ok(['snapshot_ready', 'preserved'].includes(
      setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, a.created.runId
      ).state
    ));
    item('S09', 'accepted-less completed Run and integration preserve source Worktree',
      `sourceWorktreeExists=true; integration=${integrated.state}`);
  } finally {
    await setup.cleanup();
  }
}

// S05 dirty states: untracked, staged and unstaged each remain non-synthesizable.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-dirty',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B'),
      workstream(current, 'C')
    ],
    adapterOptions: {
      afterCommit: async ({ context, key, gitExecutable, relative }) => {
        if (key === 'A') {
          writeFileSync(path.join(context.workspacePath, 'src', 'a', 'untracked.tmp'),
            'untracked\n', 'utf8');
        } else if (key === 'B') {
          writeFileSync(path.join(context.workspacePath, 'src', 'b', 'staged.tmp'),
            'staged\n', 'utf8');
          gitRun(gitExecutable,
            ['add', '--', 'src/b/staged.tmp'], context.workspacePath);
        } else if (key === 'C') {
          const target = path.join(
            context.workspacePath, ...relative.split('/')
          );
          writeFileSync(target,
            `${readFileSync(target, 'utf8')}unstaged\n`, 'utf8');
        }
      }
    }
  });
  try {
    const results = {};
    for (const key of ['A', 'B', 'C']) {
      const result = await setup.executeRun(setup.taskByKey(key));
      results[key] = result;
      const snapshot = setup.manager.getSnapshot({
        projectId: setup.projectId,
        missionId: setup.missionId,
        snapshotId: result.verified.snapshotId
      });
      assert.equal(snapshot.clean, false);
      assert.equal(snapshot.deliveryState, 'not_deliverable');
      assert.equal(snapshot.verificationStatus, 'passed');
      assert.equal(snapshot.evidence.delivery.eligible, false);
      assert.equal(snapshot.reasonCode, 'DIRTY_WORKTREE');
    }
    assert.equal(existsSync(path.join(
      results.A.prepared.worktreePath, 'src', 'a', 'untracked.tmp'
    )), true);
    assert.ok(setup.database.prepare(`SELECT count(*) n FROM run_snapshots
      WHERE reason_code='DIRTY_WORKTREE' AND delivery_state='not_deliverable'`).get().n >= 3);
    assert.equal(setup.database.prepare(`SELECT count(*) n FROM managed_worktrees
      WHERE state='cleaned'`).get().n, 0);
    await expectCode(setup.integration.prepareFullIntegration({
      projectId: setup.projectId,
      missionId: setup.missionId,
      actor: 'owner',
      idempotencyKey: 'dirty-integration'
    }), 'INTEGRATION_INPUT_INVALID');
    item('S05', 'untracked/staged/unstaged all non-deliverable; no clean/stash/delete',
      '3 DIRTY_WORKTREE snapshots; integration rejected before Worktree creation');
  } finally {
    await setup.cleanup();
  }
}

// S05 conflict: a real merge conflict leaves the Worktree non-synthesizable.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-conflict',
    workstreams: current => [workstream(current, 'A')],
    adapterOptions: {
      afterCommit: async ({ context, gitExecutable, repositoryPath }) => {
        const base = gitRun(
          gitExecutable, ['rev-parse', 'HEAD^'], context.workspacePath
        ).stdout.trim();
        const sideBranch = `conflict-${context.runId}`;
        gitRun(gitExecutable, ['branch', sideBranch, base], repositoryPath);
        const sidePath = `${context.workspacePath}-side`;
        gitRun(gitExecutable,
          ['worktree', 'add', sidePath, sideBranch], repositoryPath);
        writeFileSync(path.join(sidePath, 'README.md'), 'side change\n', 'utf8');
        gitRun(gitExecutable, ['commit', '-am', 'side conflict'], sidePath);
        writeFileSync(path.join(context.workspacePath, 'README.md'),
          'run change\n', 'utf8');
        gitRun(gitExecutable, ['commit', '-am', 'run conflict'],
          context.workspacePath);
        const merged = gitRun(gitExecutable,
          ['merge', sideBranch], context.workspacePath, { allowFailure: true });
        assert.notEqual(merged.status, 0);
      }
    }
  });
  try {
    const result = await setup.executeRun(setup.taskByKey('A'));
    const snapshot = setup.manager.getSnapshot({
      projectId: setup.projectId,
      missionId: setup.missionId,
      snapshotId: result.verified.snapshotId
    });
    assert.equal(snapshot.clean, false);
    assert.equal(snapshot.deliveryState, 'not_deliverable');
    assert.ok(snapshot.evidence.worktreeStatus.categories.conflicts >= 1);
    assert.equal(snapshot.evidence.scopeCheck.passed, false);
    assert.equal(existsSync(path.join(result.prepared.worktreePath, 'README.md')), true);
    item('S05', 'real conflict retained and marked non-synthesizable',
      `conflicts=${snapshot.evidence.worktreeStatus.categories.conflicts}; delivery=${snapshot.deliveryState}`);
  } finally {
    await setup.cleanup();
  }
}

// S06/S07: historical out-of-scope change, then revert, plus sensitive file.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-scope',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ],
    adapterOptions: {
      afterCommit: async ({ context, key, gitExecutable }) => {
        if (key === 'A') {
          const outside = path.join(context.workspacePath, 'outside.txt');
          writeFileSync(outside, 'outside\n', 'utf8');
          gitRun(gitExecutable, ['add', '--', 'outside.txt'], context.workspacePath);
          gitRun(gitExecutable, ['commit', '-m', 'out of scope'], context.workspacePath);
          rmSync(outside);
          gitRun(gitExecutable, ['add', '-u', '--', 'outside.txt'], context.workspacePath);
          gitRun(gitExecutable, ['commit', '-m', 'revert out of scope'], context.workspacePath);
        } else if (key === 'B') {
          writeFileSync(path.join(context.workspacePath, '.env'),
            'API_KEY=sk-fixture-secret-123456789012\n', 'utf8');
          gitRun(gitExecutable, ['add', '--', '.env'], context.workspacePath);
          gitRun(gitExecutable, ['commit', '-m', 'add credential file'], context.workspacePath);
        }
      }
    }
  });
  try {
    const a = await setup.executeRun(setup.taskByKey('A'));
    const aSnapshot = setup.manager.getSnapshot({
      projectId: setup.projectId,
      missionId: setup.missionId,
      snapshotId: a.verified.snapshotId
    });
    assert.equal(aSnapshot.reasonCode, 'SCOPE_VIOLATION');
    assert.equal(aSnapshot.deliveryState, 'not_deliverable');
    assert.ok(aSnapshot.evidence.scopeCheck.violations.some(item =>
      item.path === 'outside.txt'));
    assert.equal(existsSync(path.join(a.prepared.worktreePath, 'outside.txt')), false);

    const b = await setup.executeRun(setup.taskByKey('B'));
    const bSnapshot = setup.manager.getSnapshot({
      projectId: setup.projectId,
      missionId: setup.missionId,
      snapshotId: b.verified.snapshotId
    });
    assert.equal(bSnapshot.reasonCode, 'SENSITIVE_PATH');
    assert.equal(bSnapshot.deliveryState, 'not_deliverable');
    assert.ok(bSnapshot.evidence.sensitiveCheck.violations.some(item =>
      item.path === '.env'));
    setup.database.exec('PRAGMA wal_checkpoint(FULL)');
    const databaseBytes = readFileSync(setup.databaseFile).toString('utf8');
    assert.equal(databaseBytes.includes('sk-fixture-secret-123456789012'), false);
    item('S06', 'per-commit scope checks catch out-of-scope then reverted history',
      'outside.txt violation retained although final tree is reverted');
    item('S07', 'sensitive path blocked and credential content absent from SQLite',
      '.env rejected before delivery; fake secret scan absent');
  } finally {
    await setup.cleanup();
  }
}

// S02 negatives: detached/external branch/history rewrite and snapshot freshness.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-refs',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const b = await setup.executeRun(setup.taskByKey('A'));
    const managed = managedForRun(setup, b.created.runId);
    const beforeHead = gitRun(
      GIT, ['rev-parse', 'HEAD'], managed.path
    ).stdout.trim();
    gitRun(GIT, ['switch', '--detach'], managed.path);
    const detached = await expectCode(setup.manager.verifyRunWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: b.created.runId,
      purpose: 'detached-ref'
    }), 'WORKTREE_IDENTITY_MISMATCH');
    assert.equal(detached.code, 'WORKTREE_IDENTITY_MISMATCH');
    gitRun(GIT, ['switch', managed.branch], managed.path);
    assert.equal(gitRun(GIT, ['rev-parse', 'HEAD'], managed.path).stdout.trim(),
      beforeHead);

    // Replace the branch with unrelated history while preserving the Worktree path.
    gitRun(GIT, ['switch', '--orphan', 'unrelated-temp'], managed.path);
    writeFileSync(path.join(managed.path, 'unrelated.txt'), 'unrelated\n', 'utf8');
    gitRun(GIT, ['add', '--', 'unrelated.txt'], managed.path);
    gitRun(GIT, ['commit', '-m', 'unrelated root'], managed.path);
    gitRun(GIT, ['branch', '-f', managed.branch, 'HEAD'], managed.path);
    gitRun(GIT, ['switch', managed.branch], managed.path);
    gitRun(GIT, ['branch', '-D', 'unrelated-temp'], managed.path);
    const unrelated = await setup.manager.recordRunSnapshot({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: b.created.runId,
      phase: 'observation',
      actor: 'owner',
      idempotencyKey: 'manual-unrelated-observation'
    });
    assert.equal(unrelated.deliveryState, 'not_deliverable');
    assert.equal(unrelated.reasonCode, 'BASE_NOT_ANCESTOR');
    item('S02', 'detached branch and unrelated rewritten history cannot deliver',
      `detached rejected; rewritten snapshot=${unrelated.reasonCode}`);
  } finally {
    await setup.cleanup();
  }
}

// S10: explicit acceptance, ignored-file refusal, idempotent cleanup and branch control.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-cleanup',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const exclude = path.join(setup.root, 'repo', '.git', 'info', 'exclude');
    mkdirSync(path.dirname(exclude), { recursive: true });
    writeFileSync(exclude, '*.ignored\n', 'utf8');
    const a = await setup.executeRun(setup.taskByKey('A'));
    const managedA = managedForRun(setup, a.created.runId);
    const ignored = path.join(managedA.path, 'scratch.ignored');
    writeFileSync(ignored, 'ignored local file\n', 'utf8');
    const acceptA = approvedDecision(setup, {
      reason: 'fixture accepted delivery',
      workspaceIds: [managedA.id]
    }, 'a');
    assert.equal(acceptA.status, 'approved');
    await expectCode(setup.manager.cleanupWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      workspaceId: managedA.id,
      decisionId: acceptA.id,
      actor: 'owner',
      idempotencyKey: 'cleanup-a'
    }), 'WORKTREE_NOT_CLEAN');
    assert.equal(existsSync(ignored), true);
    rmSync(ignored);
    const cleanedA = await setup.manager.cleanupWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      workspaceId: managedA.id,
      decisionId: acceptA.id,
      actor: 'owner',
      idempotencyKey: 'cleanup-a'
    });
    assert.equal(cleanedA.pathRemoved, true);
    assert.equal(cleanedA.branchDeleted, false);
    assert.equal(cleanedA.branchPreserved, true);
    assert.equal(existsSync(managedA.path), false);
    assert.equal(gitRun(GIT, [
      'show-ref', '--verify', '--quiet', `refs/heads/${managedA.branch}`
    ], path.join(setup.root, 'repo'), { allowFailure: true }).status, 0);
    const replay = await setup.manager.cleanupWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      workspaceId: managedA.id,
      decisionId: acceptA.id,
      actor: 'owner',
      idempotencyKey: 'cleanup-a'
    });
    assert.equal(replay.reused, true);
    assert.equal(setup.manager.getManagedById(
      managedA.id, setup.projectId, setup.missionId
    ).state, 'cleaned');

    // Active lease rejects cleanup even with acceptance evidence.
    const b = await setup.createRun(setup.taskByKey('B'));
    const preparedB = await setup.prepareRun(b, 'cleanup-b');
    const managedB = managedForRun(setup, b.runId);
    await setup.enqueueRun({ runId: b.runId }, preparedB.version);
    const claimedB = await setup.claimRun(b);
    const acceptB = approvedDecision(setup, {
      reason: 'explicitly discard cancelled attempt',
      workspaceIds: [managedB.id],
      deleteBranches: true
    }, 'b');
    await expectCode(setup.manager.cleanupWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      workspaceId: managedB.id,
      decisionId: acceptB.id,
      actor: 'owner',
      idempotencyKey: 'cleanup-b'
    }), 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(managedB.path), true);
    setup.lifecycle.cancelRun(
      workerAction(setup, 'cancel'),
      {
        missionId: setup.missionId,
        runId: b.runId,
        expectedGeneration: claimedB.generation,
        expectedVersion: claimedB.version,
        idempotencyKey: 'cancel-b-before-cleanup'
      }
    );
    const cleanedB = await setup.manager.cleanupWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      workspaceId: managedB.id,
      decisionId: acceptB.id,
      actor: 'owner',
      idempotencyKey: 'cleanup-b'
    });
    assert.equal(cleanedB.branchDeleted, true);
    assert.equal(existsSync(managedB.path), false);
    assert.equal(gitRun(GIT, [
      'show-ref', '--verify', '--quiet', `refs/heads/${managedB.branch}`
    ], path.join(setup.root, 'repo'), { allowFailure: true }).status, 1);
    assert.equal(setup.database.prepare(`SELECT count(*) n FROM managed_worktrees
      WHERE state='cleaned'`).get().n, 2);
    item('S10', 'acceptance-gated idempotent cleanup refuses ignored/active resources',
      'ignored and active lease preserved; clean path removed; branch policy CAS verified');
  } finally {
    await setup.cleanup();
  }
}

// S03 explicit no-commit diagnostic snapshot.
{
  const setup = await createWorktreeFixture({
    name: 'snapshot-no-commit-final',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const run = await setup.createRun(setup.taskByKey('A'));
    const prepared = await setup.prepareRun(run, 'no-commit');
    await setup.enqueueRun({ runId: run.runId }, prepared.version);
    const claimed = await setup.claimRun(run);
    setup.lifecycle.cancelRun(workerAction(setup, 'cancel'), {
      missionId: setup.missionId,
      runId: run.runId,
      expectedGeneration: claimed.generation,
      expectedVersion: claimed.version,
      idempotencyKey: 'cancel-no-commit'
    });
    const headBefore = gitRun(GIT, ['rev-parse', 'HEAD'], prepared.worktreePath)
      .stdout.trim();
    const snapshot = await setup.manager.recordRunSnapshot({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: run.runId,
      phase: 'final',
      actor: 'owner',
      idempotencyKey: 'snapshot-no-commit'
    });
    assert.equal(snapshot.headCommit, prepared.baseCommit);
    assert.equal(snapshot.headCommit, headBefore);
    assert.equal(snapshot.clean, true);
    assert.equal(snapshot.deliveryState, 'not_deliverable');
    assert.equal(snapshot.reasonCode, 'NO_COMMITTED_DELIVERY');
    assert.equal(snapshot.commitCount, 0);
    assert.equal(gitRun(GIT, ['rev-parse', 'HEAD'], prepared.worktreePath)
      .stdout.trim(), headBefore);
    item('S03', 'no-commit stopped Run gets diagnostic snapshot only',
      `reason=${snapshot.reasonCode}; HEAD unchanged`);
  } finally {
    await setup.cleanup();
  }
}

console.log('Worktree snapshot tests passed: S01-S10');
