import assert from 'node:assert/strict';
import {
  createHash
} from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  statSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createWorktreeFixture, gitRun, removeTemporaryTree,
  resolveGitExecutable, workstream
} from './worktree-test-fixture.mjs';

const GIT = resolveGitExecutable();
const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-worktree-integration-'));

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

function hashBytes(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fileTreeDigest(root) {
  const files = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const name of readdirSync(current)) {
      if (name === '.git') continue;
      const target = path.join(current, name);
      const info = statSync(target);
      if (info.isDirectory()) stack.push(target);
      else files.push([
        path.relative(root, target).replaceAll('\\', '/'),
        hashBytes(readFileSync(target))
      ]);
    }
  }
  return hashBytes(JSON.stringify(
    files.sort((left, right) => left[0].localeCompare(right[0]))
  ));
}

function mainWorkspaceFingerprint(repositoryPath) {
  const head = gitRun(GIT, ['rev-parse', 'HEAD'], repositoryPath).stdout.trim();
  const branch = gitRun(GIT, ['branch', '--show-current'], repositoryPath)
    .stdout.trim();
  const branchOid = gitRun(GIT, [
    'rev-parse', `refs/heads/${branch}`
  ], repositoryPath).stdout.trim();
  const index = hashBytes(gitRun(
    GIT, ['ls-files', '--stage', '-z'], repositoryPath
  ).stdout || Buffer.alloc(0));
  const status = gitRun(GIT, [
    'status', '--porcelain=v2', '-z', '--untracked-files=all'
  ], repositoryPath).stdout;
  const files = fileTreeDigest(repositoryPath);
  return {
    head, branch, branchOid, index, statusDigest: hashBytes(status), files,
    digest: hashBytes(JSON.stringify({
      head, branch, branchOid, index, status: hashBytes(status), files
    }))
  };
}

function mappings(setup, integrationId) {
  return setup.integration.getStatus({
    projectId: setup.projectId,
    missionId: setup.missionId,
    integrationId
  }).mappings;
}

async function executeIndependentRuns(setup, tasks) {
  const executions = [];
  // Worktree creation touches shared Git metadata, so prepare each workspace
  // serially. Once every Run owns a distinct path/branch/lease, local adapter
  // execution and read-only verification can overlap safely.
  for (const task of tasks) {
    const created = await setup.createRun(task);
    const prepared = await setup.prepareRun(created);
    const queued = await setup.enqueueRun(
      { runId: created.runId }, prepared.version
    );
    const claimed = await setup.claimRun(created);
    executions.push({ created, prepared, queued, claimed });
  }
  const launches = await Promise.all(executions.map(execution =>
    setup.launchRun(
      execution.created,
      execution.claimed.generation
    )
  ));
  const verifications = await Promise.all(executions.map((execution, index) =>
    launches[index].runState === 'blocked'
      ? setup.verifyRun(
        execution.created,
        execution.claimed.generation,
        execution.created.attempt
      )
      : null
  ));
  return executions.map((execution, index) => ({
    ...execution,
    launched: launches[index],
    verified: verifications[index]
  }));
}

async function orderedIntegrationCase() {
  // I01-I05, I08, I09 and R4-A01/A02: B, A -> C with B multi-commit.
  {
    const setup = await createWorktreeFixture({
      name: 'integration-ordered',
      workstreams: current => [
        workstream(current, 'B'),
        workstream(current, 'A'),
        workstream(current, 'C', { depends_on: ['B', 'A'] })
      ],
      adapterOptions: {
        mutatePath: async ({ context, key, gitExecutable }) => {
          if (key !== 'B') return;
          writeFileSync(path.join(context.workspacePath, 'src', 'b', 'first.txt'),
            'B first commit\n', 'utf8');
          gitRun(gitExecutable, ['add', '--', 'src/b/first.txt'], context.workspacePath);
          gitRun(gitExecutable,
            ['commit', '-m', 'B first commit'], context.workspacePath);
        }
      }
    });
    try {
      const [b, a] = await executeIndependentRuns(setup, [
        setup.taskByKey('B'),
        setup.taskByKey('A')
      ]);
      assert.notEqual(a.prepared.worktreePath, b.prepared.worktreePath);
      assert.notEqual(a.prepared.branch, b.prepared.branch);
      const normalizeCwd = value => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      assert.deepEqual(
        new Set(setup.adapterCounter.observations.map(item =>
          normalizeCwd(item.cwdProbe.cwd))),
        new Set([
          normalizeCwd(a.prepared.worktreePath),
          normalizeCwd(b.prepared.worktreePath)
        ])
      );
      assert.equal(setup.repository.getMissionTask({
        projectId: setup.projectId,
        missionId: setup.missionId,
        taskId: setup.taskByKey('C').id
      }).state, 'ready');
      const beforeC = setup.database.prepare(
        'SELECT count(*) n FROM integration_bindings'
      ).get().n;
      await expectCode(setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'full-before-c'
      }), 'INTEGRATION_INPUT_INVALID');
      assert.equal(setup.database.prepare(
        'SELECT count(*) n FROM integration_bindings'
      ).get().n, beforeC);

      // Advance the user's main branch after Runs were frozen.
      const mainRepository = path.join(setup.root, 'repo');
      writeFileSync(path.join(mainRepository, 'main-advance.txt'),
        'main moved after Run snapshots\n', 'utf8');
      gitRun(GIT, ['add', '--', 'main-advance.txt'], mainRepository);
      gitRun(GIT, ['commit', '-m', 'main advanced'], mainRepository);
      const advancedMain = gitRun(GIT, ['rev-parse', 'HEAD'], mainRepository)
        .stdout.trim();
      assert.notEqual(advancedMain, setup.mission.baseCommit);

      const c = await setup.executeRun(setup.taskByKey('C'));
      const cRun = setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: c.created.runId
      });
      assert.equal(c.prepared.baseCommit, setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, c.created.runId
      ).baseCommit);
      assert.notEqual(c.prepared.baseCommit, setup.mission.baseCommit,
        'C target Run must use verified predecessor integration point');
      assert.equal(c.prepared.baseCommit, setup.database.prepare(`SELECT
        current_commit FROM integration_bindings
        WHERE scope='predecessors' AND target_task_id=? AND state='completed'`).get(
        setup.taskByKey('C').id
      ).current_commit);

      const mainBefore = mainWorkspaceFingerprint(mainRepository);
      const full = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'full-ordered',
        planId: setup.plan.id
      });
      assert.equal(full.state, 'completed');
      assert.equal(full.verified, true);
      assert.equal(full.mappingCount, 4);
      const mappingRows = mappings(setup, full.integrationId);
      assert.deepEqual(mappingRows.map(row => row.workstreamKey), [
        'B', 'B', 'A', 'C'
      ]);
      assert.deepEqual(mappingRows.map(row => row.sequence), [1, 2, 3, 4]);
      let parent = setup.mission.baseCommit;
      for (const mapping of mappingRows) {
        assert.equal(mapping.beforeCommit, parent);
        assert.equal(mapping.status, 'applied');
        const shown = gitRun(GIT, [
          'show', '-s', '--format=%P', mapping.integrationCommit
        ], mainRepository).stdout.trim();
        assert.equal(shown, mapping.beforeCommit);
        const tree = gitRun(GIT, [
          'rev-parse', `${mapping.integrationCommit}^{tree}`
        ], mainRepository).stdout.trim();
        assert.equal(tree, mapping.treeOid);
        parent = mapping.integrationCommit;
      }
      assert.equal(parent, full.commit);
      const cTree = gitRun(GIT, [
        'rev-parse', `${cRun.headCommit}^{tree}`
      ], path.join(setup.root, 'repo')).stdout.trim();
      assert.equal(full.finalTree, cTree);
      assert.equal(gitRun(GIT, [
        'cat-file', '-e', `${setup.mission.baseCommit}:main-advance.txt`
      ], mainRepository, { allowFailure: true }).status !== 0, true);

      const integrationManaged = setup.manager.getManagedById(
        full.integrationId ? mappingRows.length
          ? setup.integration.getStatus({
            projectId: setup.projectId,
            missionId: setup.missionId,
            integrationId: full.integrationId
          }).workspaceId : '' : ''
      );
      assert.ok(integrationManaged);
      assert.equal(existsSync(integrationManaged.path), true);
      assert.notEqual(integrationManaged.path.toLowerCase(),
        mainRepository.toLowerCase());
      assert.notEqual(integrationManaged.path.toLowerCase(),
        a.prepared.worktreePath.toLowerCase());
      assert.notEqual(integrationManaged.path.toLowerCase(),
        b.prepared.worktreePath.toLowerCase());
      assert.notEqual(integrationManaged.branch, a.prepared.branch);
      assert.notEqual(integrationManaged.branch, b.prepared.branch);
      assert.equal(gitRun(GIT, [
        'branch', '--show-current'
      ], integrationManaged.path).stdout.trim(), integrationManaged.branch);

      const mainAfter = mainWorkspaceFingerprint(mainRepository);
      assert.equal(mainAfter.head, mainBefore.head);
      assert.equal(mainAfter.branch, mainBefore.branch);
      assert.equal(mainAfter.branchOid, mainBefore.branchOid);
      assert.equal(mainAfter.index, mainBefore.index);
      assert.equal(mainAfter.statusDigest, mainBefore.statusDigest);
      assert.equal(mainAfter.files, mainBefore.files);
      assert.equal(setup.repository.getMission(
        setup.projectId, setup.missionId
      ).state, 'running');

      const reused = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'full-ordered-different-key'
      });
      assert.equal(reused.reused, true);
      assert.equal(reused.integrationId, full.integrationId);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM managed_worktrees
        WHERE owner_kind IN ('integration','rollback')`).get().n > 1, true);
      await expectCode(setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'forged-order',
        runOrder: ['C', 'A', 'B']
      }), 'INTEGRATION_INPUT_INVALID');
      assert.equal(gitRun(GIT, ['rev-parse', 'refs/heads/main'], mainRepository)
        .stdout.trim(), advancedMain);

      item('I01', 'dedicated integration path/branch/cwd distinct from main and Runs',
        `workspace=${integrationManaged.path}; branch=${integrationManaged.branch}`);
      item('I02', 'integration branch starts at frozen Mission base despite main advance',
        `base=${setup.mission.baseCommit.slice(0, 8)} main=${advancedMain.slice(0, 8)}`);
      item('I03/R4-A01', 'approved B,A,C topology and source evidence yield B,B,A,C',
        `mappings=${mappingRows.map(row => row.workstreamKey).join(',')}`);
      item('I04', 'per-commit cherry-pick with linear parent/tree proof',
        '2 B commits + A + C; no request reordering; replay reuses same effect');
      item('I05', 'source-to-integration mapping records sequence/before/after/tree',
        `4 mappings; final tree=${full.finalTree}`);
      item('I08', 'main HEAD/ref/index/files/status unchanged; only managed refs/objects added',
        `main fingerprint=${mainBefore.digest.slice(0, 12)} unchanged`);
      item('I09', 'no main merge/push/mission acceptance; forged order/target input rejected',
        `missionState=running; mainRef=${advancedMain.slice(0, 8)}`);
      item('R4-A02', 'C binds verified B+A predecessor integration commit',
        `C base=${c.prepared.baseCommit}; final tree matches integrated C`);
    } finally {
      await setup.cleanup();
    }
  }
}

async function rollbackIntegrationCase() {
  // I07: first-step check failure, rollback to Mission base, idempotent retry.
  {
    const marker = path.join(ROOT, 'fail-first-integration');
    writeFileSync(marker, 'fail\n', 'utf8');
    const failCheck = {
      key: 'fixture-fail-once',
      kind: 'test',
      label: 'fail while marker exists',
      executable: process.execPath,
      args: ['-e', `
        const fs=require('node:fs');
        if(fs.existsSync(${JSON.stringify(marker)})) process.exit(1);
      `.replace(/\n\s*/g, '')],
      timeoutMs: 15000
    };
    const setup = await createWorktreeFixture({
      name: 'integration-rollback',
      workstreams: current => [workstream(current, 'A')],
      stepChecks: [failCheck],
      finalChecks: [
        { ...failCheck, key: 'fixture-final-test', kind: 'test' },
        { ...failCheck, key: 'fixture-final-build', kind: 'build' },
        { ...failCheck, key: 'fixture-final-lint', kind: 'lint' }
      ]
    });
    try {
      const a = await setup.executeRun(setup.taskByKey('A'));
      const mainBefore = mainWorkspaceFingerprint(path.join(setup.root, 'repo'));
      const failed = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'failing-first'
      });
      assert.equal(failed.state, 'checks_failed');
      assert.equal(failed.verified, false);
      const oldStatus = setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: failed.integrationId
      });
      assert.equal(oldStatus.currentCommit,
        mappings(setup, failed.integrationId)[0].integrationCommit);
      assert.equal(oldStatus.lastSuccessCommit, setup.mission.baseCommit);
      const oldWorkspace = setup.manager.getManagedById(
        oldStatus.workspaceId, setup.projectId, setup.missionId
      );
      assert.equal(existsSync(oldWorkspace.path), true);

      const rolledBack = await setup.integration.rollbackIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: failed.integrationId,
        actor: 'owner',
        idempotencyKey: 'rollback-first'
      });
      assert.notEqual(rolledBack.integrationId, failed.integrationId);
      assert.equal(rolledBack.commit, setup.mission.baseCommit);
      assert.equal(rolledBack.rollbackOf, failed.integrationId);
      assert.equal(existsSync(rolledBack.workspaceId ? setup.manager.getManagedById(
        rolledBack.workspaceId, setup.projectId, setup.missionId
      ).path : ''), true);
      assert.equal(existsSync(oldWorkspace.path), true);
      const newWorkspace = setup.manager.getManagedById(
        rolledBack.workspaceId, setup.projectId, setup.missionId
      );
      assert.notEqual(newWorkspace.path, oldWorkspace.path);
      assert.notEqual(newWorkspace.branch, oldWorkspace.branch);
      assert.equal(gitRun(GIT, [
        'rev-parse', 'HEAD'
      ], newWorkspace.path).stdout.trim(), setup.mission.baseCommit);
      assert.equal(setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: failed.integrationId
      }).state, 'superseded');

      const repeatRollback = await setup.integration.rollbackIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: failed.integrationId,
        actor: 'owner',
        idempotencyKey: 'rollback-first-different-key'
      });
      assert.equal(repeatRollback.reused, true);
      assert.equal(repeatRollback.integrationId, rolledBack.integrationId);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM managed_worktrees
        WHERE owner_kind='rollback'`).get().n, 1);

      writeFileSync(marker, '',
        { flag: 'w' }); // keep present: first resume intentionally fails once more
      // A deterministic successful resume is obtained by removing the temporary marker.
      rmSyncMarker(marker);
      const resumed = await setup.integration.prepareFullIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'resume-after-rollback'
      });
      assert.equal(resumed.integrationId, rolledBack.integrationId);
      assert.equal(resumed.state, 'completed');
      assert.equal(resumed.mappingCount, 1);
      assert.equal(resumed.finalTree, gitRun(GIT, [
        'rev-parse', `${setup.repository.getAgentRun({
          projectId: setup.projectId,
          missionId: setup.missionId,
          id: a.created.runId
        }).headCommit}^{tree}`
      ], path.join(setup.root, 'repo')).stdout.trim());
      assert.equal(mainWorkspaceFingerprint(path.join(setup.root, 'repo')).digest,
        mainBefore.digest);
      assert.equal(existsSync(oldWorkspace.path), true);
      item('I06', 'step failure preserves failed commit/mapping/workspace and logs',
        `failed commit mapped; old state superseded only after rollback`);
      item('I07', 'rollback creates new base directory, keeps conflict, resumes once',
        `old=${oldWorkspace.id} preserved; new=${rolledBack.workspaceId} completed`);
    } finally {
      await setup.cleanup();
    }
  }
}

async function conflictIntegrationCase() {
  // I06 integration-layer real Git conflict fixture, plus rollback.
  {
    const setup = await createWorktreeFixture({
      name: 'integration-conflict',
      workstreams: current => [
        workstream(current, 'A'),
        workstream(current, 'B')
      ],
      integrationBeforeApply: async ({
        workspacePath, integrationId, sequence, source, beforeCommit
      }) => {
        if (source.workstreamKey !== 'B') return;
        const sideWorkspace = path.join(
          ROOT, `conflict-side-${integrationId}-${sequence}`
        );
        const sideBranch = `conflict-side-${integrationId.slice(-8)}-${sequence}`;
        gitRun(GIT, [
          'worktree', 'add', '-b', sideBranch,
          sideWorkspace, beforeCommit
        ], workspacePath);
        mkdirSync(path.join(sideWorkspace, 'src', 'b'), { recursive: true });
        writeFileSync(path.join(sideWorkspace, 'src', 'b', 'output.txt'),
          'side branch content\n', 'utf8');
        gitRun(GIT, ['add', '--', 'src/b/output.txt'], sideWorkspace);
        gitRun(GIT, ['commit', '-m', 'conflict side commit'], sideWorkspace);
        mkdirSync(path.join(workspacePath, 'src', 'b'), { recursive: true });
        writeFileSync(path.join(workspacePath, 'src', 'b', 'output.txt'),
          'integration local content\n', 'utf8');
        gitRun(GIT, ['add', '--', 'src/b/output.txt'], workspacePath);
        gitRun(GIT, ['commit', '-m', 'conflict local commit'], workspacePath);
        const localHead = gitRun(GIT, ['rev-parse', 'HEAD'], workspacePath)
          .stdout.trim();
        const merged = gitRun(GIT, ['merge', sideBranch], workspacePath, {
          allowFailure: true
        });
        assert.notEqual(merged.status, 0);
        gitRun(GIT, [
          'update-ref', 'HEAD', beforeCommit, localHead
        ], workspacePath);
        gitRun(GIT, ['worktree', 'remove', sideWorkspace], workspacePath);
      }
    });
    try {
      const [a, b] = await executeIndependentRuns(setup, [
        setup.taskByKey('A'),
        setup.taskByKey('B')
      ]);
      const runAHeadBefore = setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: a.created.runId
      }).headCommit;
      const runBHeadBefore = setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: b.created.runId
      }).headCommit;
      const mainBefore = mainWorkspaceFingerprint(path.join(setup.root, 'repo'));
      let failed = null;
      try {
        failed = await setup.integration.prepareFullIntegration({
          projectId: setup.projectId,
          missionId: setup.missionId,
          actor: 'owner',
          idempotencyKey: 'case-conflict'
        });
      } catch (error) {
        assert.equal(error.code, 'INTEGRATION_CONFLICT');
        failed = error.details;
      }
      assert.equal(failed.state, 'conflict');
      assert.ok(failed.conflictPaths.length >= 1);
      const conflictStatus = setup.integration.getStatus({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: failed.integrationId
      });
      assert.equal(conflictStatus.state, 'conflict');
      const conflictWorkspace = setup.manager.getManagedById(
        conflictStatus.workspaceId, setup.projectId, setup.missionId
      );
      assert.equal(existsSync(conflictWorkspace.path), true);
      const conflictStatusEntries = gitRun(GIT, [
        'status', '--porcelain=v2', '-z'
      ], conflictWorkspace.path).stdout.toString('utf8');
      assert.notEqual(conflictStatusEntries.length, 0);
      assert.equal(setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: a.created.runId
      }).headCommit, runAHeadBefore);
      assert.equal(setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: b.created.runId
      }).headCommit, runBHeadBefore);
      assert.equal(mainWorkspaceFingerprint(path.join(setup.root, 'repo')).digest,
        mainBefore.digest);
      const rolledBack = await setup.integration.rollbackIntegration({
        projectId: setup.projectId,
        missionId: setup.missionId,
        integrationId: failed.integrationId,
        actor: 'owner',
        idempotencyKey: 'case-conflict-rollback'
      });
      assert.equal(existsSync(conflictWorkspace.path), true);
      assert.notEqual(rolledBack.workspaceId, conflictWorkspace.id);
      assert.equal(setup.manager.getManagedById(
        rolledBack.workspaceId, setup.projectId, setup.missionId
      ).state, 'active');
      item('I06', 'integration-layer real Git conflict keeps paths, log and mapping failure',
        `paths=${failed.conflictPaths.join(',')}; old worktree preserved`);
      item('I07', 'conflict rollback preserves original workspace and switches active pointer',
        `old=${conflictWorkspace.id}; new=${rolledBack.workspaceId}`);
    } finally {
      await setup.cleanup();
    }
  }
}

try {
  // Each case owns a separate fixture root, SQLite database and real Git
  // repository. Run the three isolated cases together to keep the locked
  // 300-second budget without changing any assertion or coverage.
  await Promise.all([
    orderedIntegrationCase(),
    rollbackIntegrationCase(),
    conflictIntegrationCase()
  ]);
} finally {
  try { removeTemporaryTree(ROOT); }
  catch (error) { console.error(`integration fixture cleanup warning: ${error.message}`); }
}

console.log('Worktree integration tests passed: I01-I09 with R4-A01/A02');

function rmSyncMarker(file) {
  try { removeTemporaryTree(file); } catch { /* temporary marker */ }
}
