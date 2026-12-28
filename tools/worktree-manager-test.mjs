import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRepository } from '../server/repository.js';
import {
  createWorktreeManager, deriveRunBranch, encodeWorktreeIdSegment
} from '../server/worktree-manager.js';
import {
  createWorktreeFixture, gitRun, initializeRepository,
  managerAction, removeTemporaryTree, resolveGitExecutable, workstream
} from './worktree-test-fixture.mjs';

const GIT = resolveGitExecutable();
const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-worktree-manager-'));

function item(id, label, details) {
  console.log(`ok: ${id} ${label}${details ? ` (${details})` : ''}`);
}

async function expectCode(promise, expected) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught, `expected ${expected}`);
  assert.equal(caught.code, expected);
  return caught;
}

function branchOid(repositoryPath, branch) {
  return gitRun(
    GIT, ['rev-parse', `refs/heads/${branch}`], repositoryPath
  ).stdout.trim();
}

function listWorktrees(repositoryPath) {
  return gitRun(GIT, ['worktree', 'list', '--porcelain'], repositoryPath).stdout;
}

try {
  // W01-W04, W06 and part of W10 share a real, approved Mission.
  {
    const setup = await createWorktreeFixture({
      name: 'manager-main',
      workstreams: current => [
        workstream(current, 'A'),
        workstream(current, 'B'),
        workstream(current, 'C')
      ]
    });
    try {
      // W01/W02/W03: failed Attempt retains its worktree; retry uses a new one.
      const first = await setup.createRun(setup.taskByKey('A'));
      setup.adapterCounter.failRunIds.add(first.runId);
      const preparedFirst = await setup.prepareRun(first, 'attempt-1');
      const expectedRootPrefix = path.join(
        setup.worktreeRoot,
        encodeWorktreeIdSegment('m', setup.missionId)
      );
      assert.equal(
        path.dirname(preparedFirst.worktreePath).toLowerCase(),
        expectedRootPrefix.toLowerCase()
      );
      assert.equal(
        path.basename(preparedFirst.worktreePath),
        encodeWorktreeIdSegment('r', first.runId)
      );
      const expectedBranch = deriveRunBranch({
        missionId: setup.missionId,
        runId: first.runId,
        agentProfileId: setup.worker.id,
        workstreamKey: 'A'
      });
      assert.equal(preparedFirst.branch, expectedBranch);
      assert.match(preparedFirst.branch,
        /^minimap\/[a-f0-9]{8}\/[a-z0-9-]+\/a-[a-f0-9]{16}$/);
      const queued = await setup.enqueueRun(
        { runId: first.runId }, preparedFirst.version
      );
      assert.equal(queued.status, 'queued');
      const claimed = await setup.claimRun(first);
      const failedLaunch = await setup.launchRun(first, claimed.generation);
      assert.equal(failedLaunch.runState, 'failed');
      assert.equal(failedLaunch.dispatchStatus, 'closed');
      assert.equal(existsSync(preparedFirst.worktreePath), true);

      const retried = setup.lifecycle.retryRun(
        managerAction(setup, 'retry-run'), {
          missionId: setup.missionId,
          runId: first.runId,
          expectedGeneration: claimed.generation,
          expectedAttempt: 1,
          idempotencyKey: 'manager-main-retry-a'
        }
      );
      const preparedRetry = await setup.prepareRun(retried, 'attempt-2');
      assert.equal(retried.attempt, 2);
      assert.notEqual(preparedRetry.worktreePath, preparedFirst.worktreePath);
      assert.notEqual(preparedRetry.branch, preparedFirst.branch);
      assert.equal(existsSync(preparedFirst.worktreePath), true);
      assert.equal(existsSync(preparedRetry.worktreePath), true);
      assert.match(listWorktrees(setup.root + path.sep + 'repo'),
        /minimap\/[a-f0-9]{8}/);
      const managedRows = setup.database.prepare(`SELECT run_id,attempt,path,branch,state
        FROM managed_worktrees WHERE run_id IN (?,?) ORDER BY attempt`).all(
        first.runId, retried.runId
      );
      assert.equal(managedRows.length, 2);
      assert.equal(managedRows[0].attempt, 1);
      assert.equal(managedRows[1].attempt, 2);
      assert.notEqual(managedRows[0].path, managedRows[1].path);
      item('W01', 'unique linked worktree and branch per Attempt; retry preserves old',
        `${first.runId} -> ${retried.runId}; attempts=${managedRows.length}`);

      item('W02', 'server-derived collision-safe mission/run layout',
        `path=${preparedFirst.worktreePath}`);
      item('W03', 'recommended branch prefix plus Run-unique suffix',
        `${preparedFirst.branch} != ${preparedRetry.branch}`);

      // W04: a real child process reads cwd/top-level/HEAD through the Adapter.
      const completed = await setup.executeRun(setup.taskByKey('B'));
      const observation = setup.adapterCounter.observations.find(item =>
        item.runId === completed.created.runId);
      assert.ok(observation);
      assert.equal(
        path.resolve(observation.cwdProbe.cwd).toLowerCase(),
        path.resolve(completed.prepared.worktreePath).toLowerCase()
      );
      assert.equal(
        path.resolve(observation.cwdProbe.top).toLowerCase(),
        path.resolve(completed.prepared.worktreePath).toLowerCase()
      );
      assert.equal(
        observation.cwdProbe.branch,
        completed.prepared.branch
      );
      assert.equal(
        observation.cwdProbe.head,
        completed.prepared.baseCommit
      );
      assert.equal(completed.verified.outcome, 'passed');
      item('W04', 'local child process cwd equals bound Worktree; top/HEAD match',
        `cwd/top/branch=${observation.cwdProbe.branch}; verified=${completed.verified.outcome}`);

      // W06: read-only access records root/tools/scopes and cannot become a writer.
      const readOnly = setup.repository.createAgentRunOnce({
        projectId: setup.projectId,
        missionId: setup.missionId,
        actor: 'owner',
        idempotencyKey: 'read-only-create',
        requestId: 'req-read-only-create',
        run: {
          id: 'run_read_only_manager',
          runType: 'verification',
          agentProfileId: setup.planner.id,
          expectedProfileVersion: setup.planner.version,
          logicalRunKey: 'verification:read-only-manager',
          workspaceMode: 'read_only'
        }
      });
      const readOnlyAccess = await setup.manager.recordReadOnlyAccess({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: readOnly.runId,
        expectedVersion: readOnly.version,
        actor: 'owner',
        idempotencyKey: 'read-only-access'
      });
      assert.equal(readOnlyAccess.mode, 'read_only');
      assert.equal(readOnlyAccess.root.toLowerCase(),
        setup.root.concat(path.sep, 'repo').toLowerCase());
      assert.deepEqual(readOnlyAccess.writeScope, []);
      assert.deepEqual(readOnlyAccess.tools, ['read_file']);
      await expectCode(setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: readOnly.runId,
        expectedVersion: readOnly.version,
        actor: 'owner',
        idempotencyKey: 'read-only-upgrade-attempt'
      }), 'READ_ONLY_REQUIRED');
      assert.equal(setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: readOnly.runId
      }).workspaceMode, 'read_only');
      item('W06', 'read-only root/tools/scopes persisted; upgrade denied',
        `root=${readOnlyAccess.root}; tools=${readOnlyAccess.tools.join(',')}; write=0`);

    } finally {
      await setup.cleanup();
    }
  }

  // W10: Worktree content Junction, same-path rebuild and admin pointer mismatch.
  {
    const setup = await createWorktreeFixture({
      name: 'manager-identity',
      workstreams: current => [
        workstream(current, 'A'),
        workstream(current, 'B'),
        workstream(current, 'C')
      ]
    });
    try {
      const junctionRun = await setup.createRun(setup.taskByKey('A'));
      const junctionPrepared = await setup.prepareRun(junctionRun, 'junction');
      const external = path.join(ROOT, 'external-worktree-content');
      mkdirSync(external, { recursive: true });
      writeFileSync(path.join(external, 'outside.txt'), 'outside\n', 'utf8');
      const saved = `${junctionPrepared.worktreePath}-saved`;
      renameSync(junctionPrepared.worktreePath, saved);
      symlinkSync(external, junctionPrepared.worktreePath, 'junction');
      await expectCode(setup.manager.verifyRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: junctionRun.runId,
        purpose: 'junction-check'
      }), 'WORKTREE_IDENTITY_MISMATCH');
      rmSync(junctionPrepared.worktreePath, { recursive: true, force: true });
      renameSync(saved, junctionPrepared.worktreePath);

      const rebuiltRun = await setup.createRun(setup.taskByKey('B'));
      const rebuiltPrepared = await setup.prepareRun(rebuiltRun, 'rebuilt');
      const rebuiltSaved = `${rebuiltPrepared.worktreePath}-saved`;
      renameSync(rebuiltPrepared.worktreePath, rebuiltSaved);
      mkdirSync(rebuiltPrepared.worktreePath);
      await expectCode(setup.manager.verifyRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: rebuiltRun.runId,
        purpose: 'same-path-rebuild'
      }), 'WORKTREE_IDENTITY_MISMATCH');
      rmSync(rebuiltPrepared.worktreePath, { recursive: true, force: true });
      renameSync(rebuiltSaved, rebuiltPrepared.worktreePath);

      const pointerRun = await setup.createRun(setup.taskByKey('C'));
      const pointerPrepared = await setup.prepareRun(pointerRun, 'pointer');
      const pointerFile = path.join(pointerPrepared.worktreePath, '.git');
      renameSync(pointerFile, `${pointerFile}.saved`);
      writeFileSync(pointerFile, 'gitdir: C:/outside/not-owned\n', 'utf8');
      const pointerError = await expectCode(setup.manager.verifyRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: pointerRun.runId,
        purpose: 'pointer-check'
      }), 'GIT_COMMAND_FAILED');
      assert.equal(existsSync(path.join(pointerPrepared.worktreePath, 'src')), true);
      item('W10', 'Junction, same-path directory rebuild and Git admin pointer mismatch',
        `all rejected by real directory/common-dir identity; pointer=${pointerError.code}`);
    } finally {
      await setup.cleanup();
    }
  }

  // W05: two independent SQLite connections compete for the same Run resource.
  {
    const setup = await createWorktreeFixture({
      name: 'manager-race',
      workstreams: current => [workstream(current, 'A')]
    });
    let secondDatabase = null;
    try {
      const run = await setup.createRun(setup.taskByKey('A'));
      secondDatabase = new DatabaseSync(setup.databaseFile);
      secondDatabase.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      const secondRepository = createRepository({
        database: secondDatabase,
        clock: setup.clock,
        runtimeMatrix: setup.runtimeMatrix
      });
      const secondManager = createWorktreeManager({
        database: secondDatabase,
        repository: secondRepository,
        gitExecutable: GIT,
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
      });
      const requests = [
        setup.manager.prepareRunWorkspace({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: run.runId,
          expectedVersion: run.version,
          actor: 'owner',
          idempotencyKey: 'race-a'
        }),
        secondManager.prepareRunWorkspace({
          projectId: setup.projectId,
          missionId: setup.missionId,
          runId: run.runId,
          expectedVersion: run.version,
          actor: 'owner',
          idempotencyKey: 'race-b'
        })
      ];
      const settled = await Promise.allSettled(requests);
      const winners = settled.filter(result => result.status === 'fulfilled');
      const losers = settled.filter(result => result.status === 'rejected');
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      assert.equal(losers[0].reason.code, 'WORKTREE_RECOVERY_REQUIRED');
      const count = setup.database.prepare(`SELECT
        (SELECT count(*) FROM managed_worktrees WHERE run_id=?) AS managed,
        (SELECT count(*) FROM agent_runs WHERE id=? AND worktree_path IS NOT NULL) AS bound`).get(
        run.runId, run.runId
      );
      assert.deepEqual({ ...count }, { managed: 1, bound: 1 });
      assert.equal(existsSync(winners[0].value.worktreePath), true);
      const expectedWorktreeLine = `worktree ${winners[0].value.worktreePath
        .replaceAll('\\', '/').toLowerCase()}`;
      const matchingWorktreeEntries = listWorktrees(path.join(setup.root, 'repo'))
        .split(/\r?\n/)
        .filter(line => line.toLowerCase() === expectedWorktreeLine);
      assert.equal(matchingWorktreeEntries.length, 1);
      item('W05', 'independent connections create one path/ref effect; loser preserves winner',
        `winner=${winners[0].value.workspaceId}; loser=${losers[0].reason.code}`);
    } finally {
      try { secondDatabase?.close(); } catch { /* already closed */ }
      await setup.cleanup();
    }
  }

  // W07: failure after Git success, then restartable same-key reconciliation.
  {
    const setup = await createWorktreeFixture({
      name: 'manager-recover',
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const run = await setup.createRun(setup.taskByKey('A'));
      setup.database.exec(`
        CREATE TRIGGER test_abort_worktree_event
        BEFORE INSERT ON run_events
        WHEN NEW.type='run.worktree_ready'
        BEGIN SELECT RAISE(ABORT, 'injected final commit failure'); END;
      `);
      const firstError = await expectCode(setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: run.runId,
        expectedVersion: run.version,
        actor: 'owner',
        idempotencyKey: 'recover-create'
      }), 'WORKTREE_RECOVERY_REQUIRED');
      assert.match(firstError.message, /已完整创建/);
      const managedBefore = setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, run.runId
      );
      const operationBefore = setup.manager.getOperationById(
        managedBefore.operationId
      );
      assert.equal(operationBefore.state, 'git_applied');
      assert.equal(managedBefore.state, 'reserved');
      assert.equal(existsSync(managedBefore.path), true);
      assert.equal(setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: run.runId
      }).worktreePath, null);
      setup.database.exec('DROP TRIGGER test_abort_worktree_event');
      const recovered = await setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: run.runId,
        expectedVersion: run.version,
        actor: 'owner',
        idempotencyKey: 'recover-create'
      });
      assert.equal(recovered.replayed, false);
      assert.equal(recovered.workspaceId, managedBefore.id);
      assert.equal(setup.manager.getOperationById(managedBefore.operationId).state,
        'committed');
      assert.equal(setup.manager.getManagedByRun(
        setup.projectId, setup.missionId, run.runId
      ).state, 'active');
      assert.equal(setup.repository.getAgentRun({
        projectId: setup.projectId,
        missionId: setup.missionId,
        id: run.runId
      }).worktreePath, managedBefore.path);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM managed_worktrees
        WHERE run_id=?`).get(run.runId).n, 1);
      item('W07', 'Git-success/DB-failure leaves intent; same key reconciles once',
        `operation ${operationBefore.state} -> committed; one physical worktree`);
    } finally {
      await setup.cleanup();
    }
  }

  // W08: path/branch/lock and registration anomalies preserve unrelated state.
  {
    const setup = await createWorktreeFixture({
      name: 'manager-errors',
      workstreams: current => [
        workstream(current, 'A'),
        workstream(current, 'B'),
        workstream(current, 'C')
      ]
    });
    try {
      // Existing derived directory.
      const pathRun = await setup.createRun(setup.taskByKey('A'));
      const derivedPath = path.join(
        setup.worktreeRoot,
        encodeWorktreeIdSegment('m', setup.missionId),
        encodeWorktreeIdSegment('r', pathRun.runId)
      );
      mkdirSync(derivedPath, { recursive: true });
      writeFileSync(path.join(derivedPath, 'preserve.txt'), 'preserve\n', 'utf8');
      await expectCode(setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: pathRun.runId,
        expectedVersion: pathRun.version,
        actor: 'owner',
        idempotencyKey: 'path-conflict'
      }), 'WORKTREE_PATH_CONFLICT');
      assert.equal(readFileSync(path.join(derivedPath, 'preserve.txt'), 'utf8'),
        'preserve\n');

      // Existing derived branch.
      const branchRun = await setup.createRun(setup.taskByKey('B'));
      const derivedBranch = deriveRunBranch({
        missionId: setup.missionId,
        runId: branchRun.runId,
        agentProfileId: setup.worker.id,
        workstreamKey: 'B'
      });
      const repoPath = path.join(setup.root, 'repo');
      const base = setup.repository.getMission(
        setup.projectId, setup.missionId
      ).baseCommit;
      gitRun(GIT, ['branch', derivedBranch, base], repoPath);
      await expectCode(setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: branchRun.runId,
        expectedVersion: branchRun.version,
        actor: 'owner',
        idempotencyKey: 'branch-conflict'
      }), 'WORKTREE_BRANCH_CONFLICT');
      assert.equal(branchOid(repoPath, derivedBranch), base);

      // Git ref lock.
      const lockRun = await setup.createRun(setup.taskByKey('C'));
      const lockBranch = deriveRunBranch({
        missionId: setup.missionId,
        runId: lockRun.runId,
        agentProfileId: setup.worker.id,
        workstreamKey: 'C'
      });
      const lockFile = path.join(
        repoPath, '.git', 'refs', 'heads', ...lockBranch.split('/')
      ) + '.lock';
      mkdirSync(path.dirname(lockFile), { recursive: true });
      writeFileSync(lockFile, 'locked\n', 'utf8');
      const lockError = await expectCode(setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: lockRun.runId,
        expectedVersion: lockRun.version,
        actor: 'owner',
        idempotencyKey: 'lock-conflict'
      }), 'GIT_LOCKED');
      rmSync(lockFile, { force: true });
      assert.equal(lockError.code, 'GIT_LOCKED');

      // Path registered as a different branch, no matching branch/identity.
      const partialPath = path.join(
        setup.worktreeRoot,
        encodeWorktreeIdSegment('m', setup.missionId),
        encodeWorktreeIdSegment('r', lockRun.runId)
      );
      gitRun(GIT, ['worktree', 'add', '-b', 'foreign-registration',
        partialPath, base], repoPath);
      await expectCode(setup.manager.prepareRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.missionId,
        runId: lockRun.runId,
        expectedVersion: lockRun.version,
        actor: 'owner',
        idempotencyKey: 'lock-conflict'
      }), 'WORKTREE_RECOVERY_REQUIRED');
      assert.equal(existsSync(partialPath), true);
      assert.match(listWorktrees(repoPath), /foreign-registration/);
      item('W08', 'existing path, existing branch, Git lock and partial registration',
        'path/branch preserved; lock=GIT_LOCKED; partial registration retained');
    } finally {
      await setup.cleanup();
    }
  }

  // W09: real Windows space/Unicode paths and explicit long-path boundary.
  {
    const unicodeBase = path.join(ROOT, '路径 空间 #1');
    mkdirSync(unicodeBase, { recursive: true });
    const unicodeSetup = await createWorktreeFixture({
      name: 'manager-unicode',
      root: unicodeBase,
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const run = await unicodeSetup.createRun(unicodeSetup.taskByKey('A'));
      const prepared = await unicodeSetup.prepareRun(run, 'unicode');
      assert.equal(prepared.worktreePath.startsWith(unicodeBase), true);
      assert.equal(existsSync(prepared.worktreePath), true);
      item('W09', 'real space/Unicode managed root and Worktree creation',
        `path=${prepared.worktreePath}`);
    } finally {
      await unicodeSetup.cleanup();
    }

    const longBase = path.join(
      ROOT,
      'long-path-root',
      'segment-'.repeat(9) + '12345'
    );
    mkdirSync(longBase, { recursive: true });
    const longSetup = await createWorktreeFixture({
      name: 'manager-long',
      root: longBase,
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const run = await longSetup.createRun(longSetup.taskByKey('A'));
      const error = await expectCode(longSetup.manager.prepareRunWorkspace({
        projectId: longSetup.projectId,
        missionId: longSetup.missionId,
        runId: run.runId,
        expectedVersion: run.version,
        actor: 'owner',
        idempotencyKey: 'long-path'
      }), 'WORKTREE_PATH_CONFLICT');
      assert.ok(Number(error.details.length) > 240);
      item('W09', 'Windows path-length boundary rejected before Git effect',
        `derived length=${error.details.length}, limit=${error.details.limit}`);
    } finally {
      await longSetup.cleanup();
    }
  }

  // W10 external object source rejection on an already bound Mission.
  {
    const setup = await createWorktreeFixture({
      name: 'manager-alternates',
      workstreams: current => [workstream(current, 'A')]
    });
    try {
      const externalObjects = path.join(ROOT, 'external-object-store');
      mkdirSync(externalObjects, { recursive: true });
      const alternateFile = path.join(
        setup.root, 'repo', '.git', 'objects', 'info', 'alternates'
      );
      mkdirSync(path.dirname(alternateFile), { recursive: true });
      writeFileSync(alternateFile, `${externalObjects}\n`, 'utf8');
      await expectCode(setup.manager.preflightMission({
        projectId: setup.projectId,
        missionId: setup.missionId,
        phase: 'approval'
      }), 'WORKSPACE_UNSAFE');
      assert.equal(setup.database.prepare(
        'SELECT count(*) n FROM managed_worktrees'
      ).get().n, 0);
      item('W10', 'repository-external objects/info/alternates rejected before Worktree effect',
        'managed Worktree count remains 0');
    } finally {
      await setup.cleanup();
    }
  }

  // W11 is exercised by P09 through real submodule/LFS/filter repository fixtures.
  item('W11', 'unsupported submodule/LFS/filter blocked by shared Preflight',
    'see worktree:preflight:test P09/P11 repository controls');
} finally {
  removeTemporaryTree(ROOT);
}

console.log('Worktree manager tests passed: W01-W11 (W11 shared with Preflight)');
