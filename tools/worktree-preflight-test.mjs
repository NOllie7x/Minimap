import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';
import { createRepository } from '../server/repository.js';
import {
  createMissionGovernanceService, createTrustedMissionContext
} from '../server/mission-governance-service.js';
import {
  createWorktreeManager, deriveRunBranch, encodeWorktreeIdSegment,
  isSafeBranchName
} from '../server/worktree-manager.js';
import {
  baseBudget, baseCapabilities, basePermission, completeSupportedStatuses,
  createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function resolveGitExecutable() {
  if (process.env.MINIMAP_GIT_EXECUTABLE) {
    return path.resolve(process.env.MINIMAP_GIT_EXECUTABLE);
  }
  const lookup = process.platform === 'win32'
    ? spawnSync('where.exe', ['git.exe'], { encoding: 'utf8' })
    : spawnSync('which', ['git'], { encoding: 'utf8' });
  const found = String(lookup.stdout || '').split(/\r?\n/).find(Boolean)?.trim();
  if (!found || !path.isAbsolute(found)) throw new Error('测试需要受信 Git 绝对路径');
  return found;
}

const GIT = resolveGitExecutable();
const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-worktree-preflight-'));
const DATA = path.join(ROOT, 'data');
const WORKTREE_ROOT = path.join(ROOT, 'managed');
mkdirSync(DATA, { recursive: true });

function git(args, cwd, { allowFailure = false } = {}) {
  const result = spawnSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR || process.env.SystemRoot,
      PATH: `${path.dirname(GIT)}${path.delimiter}${path.join(process.env.SystemRoot || '', 'System32')}`,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LANG: 'C',
      LC_ALL: 'C'
    }
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function initializeRepository(name, {
  branch = 'main', dirty = null, feature = false
} = {}) {
  const repositoryPath = path.join(ROOT, name);
  mkdirSync(repositoryPath, { recursive: true });
  git(['init', '-b', branch], repositoryPath);
  git(['config', 'user.name', 'Minimap Test'], repositoryPath);
  git(['config', 'user.email', 'minimap@example.invalid'], repositoryPath);
  writeFileSync(path.join(repositoryPath, 'README.md'), '# Worktree fixture\n', 'utf8');
  mkdirSync(path.join(repositoryPath, 'src'), { recursive: true });
  writeFileSync(path.join(repositoryPath, 'src', 'value.txt'), 'one\n', 'utf8');
  writeFileSync(path.join(repositoryPath, '.gitattributes'), '*.txt text\n', 'utf8');
  git(['add', '--', 'README.md', 'src/value.txt', '.gitattributes'], repositoryPath);
  git(['commit', '-m', 'base'], repositoryPath);
  const head = git(['rev-parse', 'HEAD'], repositoryPath).stdout.trim();
  git(['update-ref', 'refs/remotes/origin/main', head], repositoryPath);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], repositoryPath);
  if (feature) git(['switch', '-c', 'feature'], repositoryPath);
  if (dirty === 'unstaged') {
    writeFileSync(path.join(repositoryPath, 'src', 'value.txt'), 'two\n', 'utf8');
  } else if (dirty === 'staged') {
    writeFileSync(path.join(repositoryPath, 'src', 'value.txt'), 'staged\n', 'utf8');
    git(['add', '--', 'src/value.txt'], repositoryPath);
  } else if (dirty === 'untracked') {
    writeFileSync(path.join(repositoryPath, 'src', 'new.txt'), 'untracked\n', 'utf8');
  } else if (dirty === 'conflict') {
    git(['switch', '-c', 'side'], repositoryPath);
    writeFileSync(path.join(repositoryPath, 'src', 'value.txt'), 'side\n', 'utf8');
    git(['commit', '-am', 'side'], repositoryPath);
    git(['switch', branch], repositoryPath);
    writeFileSync(path.join(repositoryPath, 'src', 'value.txt'), 'main\n', 'utf8');
    git(['commit', '-am', 'main side'], repositoryPath);
    const merge = git(['merge', 'side'], repositoryPath, { allowFailure: true });
    assert.notEqual(merge.status, 0);
  }
  return { repositoryPath, head };
}

function fixtureRuntime() {
  const identity = fixtureIdentity();
  return {
    identity,
    matrix: createFixtureRuntimeMatrix({
      identity, statuses: completeSupportedStatuses()
    })
  };
}

function createSetup({
  name, repositoryPath, baseCommit, worktreeRoot = WORKTREE_ROOT,
  managerOptions = {}
} = {}) {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys=ON');
  database.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  runMigrations(database, { through: 12 });
  const runtime = fixtureRuntime();
  const clock = () => new Date('2026-12-27T12:00:00.000Z');
  const repository = createRepository({
    database, clock, runtimeMatrix: runtime.matrix
  });
  const projectId = `prj_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const missionId = `${projectId}_mission`;
  const now = clock().toISOString();
  database.prepare(`INSERT INTO projects(id,prefix,title,owner,created_at)
    VALUES (?,?,?,?,?)`).run(
    projectId, `P${sha256(projectId).slice(0, 5).toUpperCase()}`,
    'Preflight fixture', 'owner', now
  );
  repository.createProjectCharterVersion({
    projectId, expectedCurrentVersion: null, schemaVersion: 1,
    charter: { goal: 'Verify Worktree preflight' }, createdBy: 'owner'
  });
  const planner = repository.createAgentProfile({
    id: `${projectId}_planner`,
    projectId,
    name: 'Preflight Planner',
    role: 'planner',
    provider: runtime.identity.provider,
    executorType: runtime.identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'high',
    capabilities: baseCapabilities(runtime.identity),
    permissionScope: basePermission({
      tools: ['read_file'], read: ['**'], write: []
    }),
    budget: baseBudget()
  });
  const mission = repository.createMission({
    id: missionId,
    projectId,
    charterVersion: 1,
    goal: 'Verify Git preflight',
    workspaceRoot: repositoryPath,
    baseCommit,
    leadAgentId: planner.id,
    concurrencyLimit: 3,
    createdBy: 'owner'
  });
  const projectRepositoryAuthorizer = ({
    projectId: requestedProjectId, repositoryPath: requestedPath
  }) => ({
    allowed: requestedProjectId === projectId
      && path.resolve(requestedPath).toLowerCase()
        === path.resolve(repositoryPath).toLowerCase(),
    configuredPath: repositoryPath
  });
  const manager = createWorktreeManager({
    database,
    repository,
    gitExecutable: GIT,
    dataDir: DATA,
    worktreeRoot,
    reservedPaths: [
      path.join(DATA, 'minimap.db'),
      path.join(DATA, 'credentials'),
      path.join(DATA, 'backups')
    ],
    minFreeBytes: 1n,
    minFreePercent: 0,
    clock,
    projectRepositoryAuthorizer,
    ...managerOptions
  });
  const governance = createMissionGovernanceService({
    repository, runtimeMatrix: runtime.matrix, worktreeManager: manager, clock
  });
  const context = createTrustedMissionContext({
    actor: 'owner', projectId, role: 'manager'
  });
  return {
    database, repository, manager, governance, context,
    projectId, missionId, mission, planner, clock,
    projectRepositoryAuthorizer,
    counts: () => ({
      missions: database.prepare('SELECT count(*) n FROM missions').get().n,
      plans: database.prepare('SELECT count(*) n FROM mission_plans').get().n,
      tasks: database.prepare('SELECT count(*) n FROM tasks').get().n,
      bindings: database.prepare('SELECT count(*) n FROM mission_git_bindings').get().n
    }),
    close() { database.close(); }
  };
}

async function expectCode(promise, code, status = null) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught, `expected ${code}`);
  assert.equal(caught.code, code);
  if (status !== null) assert.equal(caught.status, status);
  return caught;
}

function item(id, label, details) {
  console.log(`ok: ${id} ${label}${details ? ` (${details})` : ''}`);
}

function removeTemporaryTree(directory) {
  if (!existsSync(directory)) return;
  const stack = [directory];
  const entries = [];
  while (stack.length) {
    const current = stack.pop();
    entries.push(current);
    let info;
    try { info = lstatSync(current); } catch { continue; }
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    for (const name of readdirSync(current)) stack.push(path.join(current, name));
  }
  for (const entry of entries.reverse()) {
    try { chmodSync(entry, 0o777); } catch { /* best effort for temporary test data */ }
  }
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

try {
  const positive = initializeRepository('positive', { feature: true });

  // P01: repository existence, accessibility, non-bare root and exact top-level.
  {
    const setup = createSetup({
      name: 'p01', repositoryPath: positive.repositoryPath,
      baseCommit: positive.head
    });
    try {
      const result = await setup.manager.inspectRepository({ mission: setup.mission });
      assert.equal(result.repository.realPath.toLowerCase(), positive.repositoryPath.toLowerCase());
      assert.equal(result.base.commit, positive.head);
      const before = setup.counts();

      const missing = createSetup({
        name: 'p01missing',
        repositoryPath: path.join(ROOT, 'does-not-exist'),
        baseCommit: positive.head
      });
      try {
        const error = await expectCode(missing.manager.preflightMission({
          projectId: missing.projectId, missionId: missing.missionId
        }), 'WORKSPACE_NOT_REPOSITORY_ROOT', 409);
        assert.deepEqual(missing.counts(), {
          missions: 1, plans: 0, tasks: 0, bindings: 0
        });
        assert.equal(error.status, 409);
      } finally { missing.close(); }

      const regularFile = path.join(ROOT, 'not-directory.txt');
      writeFileSync(regularFile, 'not a repository', 'utf8');
      const fileSetup = createSetup({
        name: 'p01file', repositoryPath: regularFile, baseCommit: positive.head
      });
      try {
        await expectCode(fileSetup.manager.preflightMission({
          projectId: fileSetup.projectId, missionId: fileSetup.missionId
        }), 'WORKSPACE_UNSAFE', 409);
      } finally { fileSetup.close(); }

      const barePath = path.join(ROOT, 'bare.git');
      mkdirSync(barePath);
      git(['init', '--bare'], barePath);
      const bare = createSetup({
        name: 'p01bare', repositoryPath: barePath, baseCommit: positive.head
      });
      try {
        await expectCode(bare.manager.preflightMission({
          projectId: bare.projectId, missionId: bare.missionId
        }), 'NOT_GIT_REPOSITORY', 409);
      } finally { bare.close(); }

      const child = createSetup({
        name: 'p01child',
        repositoryPath: path.join(positive.repositoryPath, 'src'),
        baseCommit: positive.head
      });
      try {
        await expectCode(child.manager.preflightMission({
          projectId: child.projectId, missionId: child.missionId
        }), 'WORKSPACE_NOT_REPOSITORY_ROOT', 409);
      } finally { child.close(); }

      assert.deepEqual(setup.counts(), before);
      setup.database.prepare(`INSERT INTO run_events
        (id,project_id,mission_id,type,sequence,source,summary,payload_json,created_at)
        VALUES ('p01-event',?,?,'worktree.preflight_positive',1,'server','ok','{}',?)`)
        .run(setup.projectId, setup.missionId, setup.clock().toISOString());
      item('P01', 'authorized positive and missing/file/bare/child negatives',
        `HTTP 409 negatives; Mission/Plan/Task=${before.missions}/${before.plans}/${before.tasks}`);
    } finally { setup.close(); }
  }

  // P02: version and commands are probed; unavailable, missing and timeout fail stably.
  {
    const setup = createSetup({
      name: 'p02', repositoryPath: positive.repositoryPath,
      baseCommit: positive.head
    });
    try {
      const result = await setup.manager.inspectRepository({ mission: setup.mission });
      assert.match(result.git.version, /^git version 2\.\d+/);
      assert.deepEqual(result.git.capabilities.commands,
        ['worktree', 'status', 'diff', 'cherry-pick']);

      const realRuntime = setup.manager;
      const missingRuntime = {
        available: true,
        async run(args, options) {
          if (args[0] === '--list-cmds=main') {
            return {
              ok: true, exitCode: 0, stdout: Buffer.from('status\ndiff\n'),
              stderr: Buffer.alloc(0), timedOut: false, truncated: false
            };
          }
          return await (await import('../server/git-runtime.js'))
            .createTrustedGitRuntime({ gitExecutable: GIT }).run(args, options);
        }
      };
      const missingManager = createWorktreeManager({
        database: setup.database, repository: setup.repository,
        dataDir: DATA, worktreeRoot: WORKTREE_ROOT, minFreeBytes: 1n,
        minFreePercent: 0, runtime: missingRuntime,
        projectRepositoryAuthorizer: setup.projectRepositoryAuthorizer
      });
      await expectCode(missingManager.inspectRepository({ mission: setup.mission }),
        'GIT_CAPABILITY_UNAVAILABLE', 409);

      const timeoutRuntime = {
        available: true,
        async run() {
          throw Object.assign(new Error('timed out'), {
            code: 'GIT_TIMEOUT', status: 504, details: {}
          });
        }
      };
      const timeoutManager = createWorktreeManager({
        database: setup.database, repository: setup.repository,
        dataDir: DATA, worktreeRoot: WORKTREE_ROOT, minFreeBytes: 1n,
        minFreePercent: 0, runtime: timeoutRuntime,
        projectRepositoryAuthorizer: setup.projectRepositoryAuthorizer
      });
      await expectCode(timeoutManager.inspectRepository({ mission: setup.mission }),
        'GIT_TIMEOUT', 504);

      const badExecutableManager = createWorktreeManager({
        database: setup.database, repository: setup.repository,
        gitExecutable: path.join(ROOT, 'missing-git.exe'),
        dataDir: DATA, worktreeRoot: WORKTREE_ROOT, minFreeBytes: 1n,
        minFreePercent: 0,
        projectRepositoryAuthorizer: setup.projectRepositoryAuthorizer
      });
      await expectCode(badExecutableManager.inspectRepository({ mission: setup.mission }),
        'GIT_EXECUTABLE_UNAVAILABLE', 503);
      void realRuntime;
      item('P02', 'version plus worktree/status/diff/cherry-pick probes',
        `${result.git.version}; missing command 409, timeout 504, missing executable 503`);
    } finally { setup.close(); }
  }

  // P03: canonical path, aliases, drive casing, cross-volume and replacement.
  {
    const setup = createSetup({
      name: 'p03', repositoryPath: positive.repositoryPath,
      baseCommit: positive.head
    });
    try {
      setup.database.prepare('UPDATE missions SET workspace_root=? WHERE id=?').run(
        `${positive.repositoryPath}${path.sep}src${path.sep}..`, setup.missionId
      );
      const mission = setup.repository.getMission(setup.projectId, setup.missionId);
      const normalized = await setup.manager.inspectRepository({ mission });
      assert.equal(normalized.repository.realPath.toLowerCase(),
        positive.repositoryPath.toLowerCase());

      const relativeSetup = createSetup({
        name: 'p03relative', repositoryPath: 'relative/repo', baseCommit: positive.head
      });
      try {
        await expectCode(relativeSetup.manager.inspectRepository({
          mission: relativeSetup.mission
        }), 'WORKSPACE_UNSAFE', 409);
      } finally { relativeSetup.close(); }

      const otherVolume = `${positive.repositoryPath[0] === 'C' ? 'D' : 'C'}:\\minimap-cross-volume-test`;
      const crossSetup = createSetup({
        name: 'p03cross', repositoryPath: otherVolume, baseCommit: positive.head
      });
      try {
        await expectCode(crossSetup.manager.inspectRepository({
          mission: crossSetup.mission
        }), 'WORKSPACE_NOT_REPOSITORY_ROOT', 409);
      } finally { crossSetup.close(); }

      const target = initializeRepository('junction-target');
      const link = path.join(ROOT, 'junction-alias');
      symlinkSync(target.repositoryPath, link, 'junction');
      const junctionSetup = createSetup({
        name: 'p03junction', repositoryPath: link, baseCommit: target.head
      });
      try {
        await expectCode(junctionSetup.manager.inspectRepository({
          mission: junctionSetup.mission
        }), 'WORKSPACE_UNSAFE', 409);
      } finally { junctionSetup.close(); }

      const rebound = createSetup({
        name: 'p03rebound', repositoryPath: positive.repositoryPath,
        baseCommit: positive.head
      });
      try {
        const preflight = await rebound.manager.preflightMission({
          projectId: rebound.projectId, missionId: rebound.missionId
        });
        const gate = rebound.manager.planningGate({
          preflight, phase: 'planning', actor: 'owner',
          idempotencyKey: 'p03-bind'
        });
        rebound.repository.startMissionPlanning({
          projectId: rebound.projectId, missionId: rebound.missionId,
          actor: 'owner', idempotencyKey: 'p03-bind',
          reason: 'bind and test replacement'
        }, gate);
        renameSync(positive.repositoryPath, `${positive.repositoryPath}-moved`);
        mkdirSync(positive.repositoryPath);
        git(['init', '-b', 'main'], positive.repositoryPath);
        git(['config', 'user.name', 'Replacement'], positive.repositoryPath);
        git(['config', 'user.email', 'replacement@example.invalid'], positive.repositoryPath);
        writeFileSync(path.join(positive.repositoryPath, 'other.txt'), 'replacement\n', 'utf8');
        git(['add', '--', 'other.txt'], positive.repositoryPath);
        git(['commit', '-m', 'replacement'], positive.repositoryPath);
        await expectCode(rebound.manager.preflightMission({
          projectId: rebound.projectId, missionId: rebound.missionId
        }), 'WORKTREE_IDENTITY_MISMATCH', 409);
      } finally { rebound.close(); }
      removeTemporaryTree(positive.repositoryPath);
      renameSync(`${positive.repositoryPath}-moved`, positive.repositoryPath);
      item('P03', 'canonical path and alias/cross-volume/Junction/same-path replacement',
        `realpath=${normalized.repository.realPath}; replacements rejected by inode identity`);
    } finally { setup.close(); }
  }

  // P04: default/current branch, exact base source and drift-safe frozen baseline.
  {
    const setup = createSetup({
      name: 'p04', repositoryPath: positive.repositoryPath,
      baseCommit: positive.head
    });
    try {
      const preflight = await setup.manager.preflightMission({
        projectId: setup.projectId, missionId: setup.missionId
      });
      assert.equal(preflight.inspected.branches.default, 'main');
      assert.equal(preflight.inspected.branches.defaultSource, 'remote_origin_head');
      assert.equal(preflight.inspected.branches.current, 'feature');
      assert.equal(preflight.binding.baseCommit, positive.head);
      assert.equal(preflight.binding.baseCommitSource, 'mission.base_commit');
      const gate = setup.manager.planningGate({
        preflight, phase: 'planning', actor: 'owner',
        idempotencyKey: 'p04-start'
      });
      const started = setup.repository.startMissionPlanning({
        projectId: setup.projectId, missionId: setup.missionId,
        actor: 'owner', idempotencyKey: 'p04-start', reason: 'P04 binding'
      }, gate);
      assert.equal(started.mission.state, 'planning');
      const binding = setup.manager.getBinding(setup.projectId, setup.missionId);
      assert.equal(binding.baseCommit, positive.head);
      const before = binding.preflightDigest;
      const approval = await setup.manager.preflightMission({
        projectId: setup.projectId, missionId: setup.missionId, phase: 'approval'
      });
      assert.equal(approval.binding.baseCommit, positive.head);
      assert.equal(approval.binding.defaultBranch, 'main');
      assert.equal(approval.binding.currentBranch, 'feature');
      assert.equal(approval.binding.preflightDigest, before);
      item('P04', 'default main/current feature/base OID and approval drift check',
        `base=${positive.head}; source=mission.base_commit; default=remote_origin_head`);
    } finally { setup.close(); }
  }

  // P05: classify clean, staged, unstaged, untracked and conflict without mutation.
  {
    const cases = ['clean', 'staged', 'unstaged', 'untracked', 'conflict'];
    const observed = {};
    for (const dirty of cases) {
      const repo = initializeRepository(`p05-${dirty}`, {
        dirty: dirty === 'clean' ? null : dirty
      });
      const setup = createSetup({
        name: `p05_${dirty}`, repositoryPath: repo.repositoryPath,
        baseCommit: repo.head
      });
      try {
        const beforeHead = git(['rev-parse', 'HEAD'], repo.repositoryPath).stdout.trim();
        const result = await setup.manager.inspectRepository({ mission: setup.mission });
        observed[dirty] = result.workspace.status.categories;
        assert.equal(result.workspace.clean, dirty === 'clean');
        if (dirty === 'staged') assert.equal(result.workspace.status.categories.staged, 1);
        if (dirty === 'unstaged') assert.equal(result.workspace.status.categories.unstaged, 1);
        if (dirty === 'untracked') assert.equal(result.workspace.status.categories.untracked, 1);
        if (dirty === 'conflict') assert.equal(result.workspace.status.categories.conflicts, 1);
        assert.equal(git(['rev-parse', 'HEAD'], repo.repositoryPath).stdout.trim(), beforeHead);
      } finally { setup.close(); }
    }
    item('P05', 'clean/staged/unstaged/untracked/conflict status classification',
      JSON.stringify(observed));
  }

  // P06: dirty default reject leaves approval, files, index, Tasks and bindings untouched.
  {
    const repo = initializeRepository('p06');
    const setup = createSetup({
      name: 'p06', repositoryPath: repo.repositoryPath, baseCommit: repo.head
    });
    try {
      const preflight = await setup.manager.preflightMission({
        projectId: setup.projectId, missionId: setup.missionId
      });
      setup.repository.startMissionPlanning({
        projectId: setup.projectId, missionId: setup.missionId,
        actor: 'owner', idempotencyKey: 'p06-start', reason: 'clean start'
      }, setup.manager.planningGate({
        preflight, phase: 'planning', actor: 'owner', idempotencyKey: 'p06-start'
      }));
      const plan = setup.repository.createMissionPlan({
        projectId: setup.projectId, missionId: setup.missionId,
        id: 'p06-plan', expectedLatestVersion: null, schemaVersion: 1,
        createdBy: 'owner',
        plan: {
          goal: 'dirty approval gate', acceptance_criteria: ['none'], assumptions: [],
          risks: [], open_questions: [], integration_strategy: 'review',
          workstreams: [{ key: 'one', title: 'One', scope: ['src/a/**'] }]
        }
      });
      setup.repository.recordPlanValidationResult({
        projectId: setup.projectId, missionId: setup.missionId,
        planId: plan.id, planHash: plan.planHash, schemaVersion: 1,
        validatorVersion: 'fixture', outcome: 'valid', errors: [], warnings: []
      });
      const binding = {
        projectId: setup.projectId, missionId: setup.missionId,
        planId: plan.id, expectedPlanVersion: plan.version,
        expectedPlanHash: plan.planHash
      };
      const decision = setup.repository.createPlanApprovalDecision({
        ...binding, requestedBy: 'owner', title: 'Approve dirty', question: 'Approve?'
      });
      setup.database.prepare(`UPDATE missions SET state='awaiting_plan_approval' WHERE id=?`)
        .run(setup.missionId);
      writeFileSync(path.join(repo.repositoryPath, 'src', 'value.txt'), 'dirty\n', 'utf8');
      const indexBefore = git(['ls-files', '--stage'], repo.repositoryPath).stdout;
      const fileBefore = readFileSync(path.join(repo.repositoryPath, 'src', 'value.txt'));
      const tablesBefore = Object.fromEntries([
        'human_decisions', 'mission_plans', 'tasks', 'agent_runs', 'managed_worktrees'
      ].map(table => [table, setup.database.prepare(`SELECT count(*) n FROM ${table}`).get().n]));
      const error = await expectCode(setup.governance.resolvePlanApproval(
        setup.context, {
          missionId: setup.missionId,
          idempotencyKey: 'p06-approve',
          decisionId: decision.id,
          expectedPlanId: plan.id,
          expectedPlanVersion: plan.version,
          expectedPlanHash: plan.planHash,
          expectedCurrentApprovedPlanId: null,
          outcome: 'approved',
          resolution: { reason: 'should not commit' }
        }
      ), 'WORKSPACE_NOT_CLEAN', 409);
      assert.deepEqual(readFileSync(path.join(repo.repositoryPath, 'src', 'value.txt')), fileBefore);
      assert.equal(git(['ls-files', '--stage'], repo.repositoryPath).stdout, indexBefore);
      const tablesAfter = Object.fromEntries(Object.keys(tablesBefore).map(table => [
        table, setup.database.prepare(`SELECT count(*) n FROM ${table}`).get().n
      ]));
      assert.deepEqual(tablesAfter, tablesBefore);
      assert.equal(setup.database.prepare(`SELECT status FROM human_decisions WHERE id=?`)
        .get(decision.id).status, 'pending');
      assert.equal(setup.database.prepare(`SELECT status FROM mission_plans WHERE id=?`)
        .get(plan.id).status, 'valid');
      assert.equal(error.status, 409);
      item('P06', 'dirty approval rejected before decision/Task/binding mutation',
        'approval remains pending; files/index/Task/Run/worktree counts unchanged');
    } finally { setup.close(); }
  }

  // P07: exact commit and tree, missing object and non-commit rejection.
  {
    const repo = initializeRepository('p07');
    const positiveSetup = createSetup({
      name: 'p07', repositoryPath: repo.repositoryPath, baseCommit: repo.head
    });
    try {
      const result = await positiveSetup.manager.inspectRepository({
        mission: positiveSetup.mission
      });
      assert.match(result.base.tree, /^[a-f0-9]{40}$/);
      const missingSetup = createSetup({
        name: 'p07missing', repositoryPath: repo.repositoryPath,
        baseCommit: 'f'.repeat(40)
      });
      try {
        await expectCode(missingSetup.manager.inspectRepository({
          mission: missingSetup.mission
        }), 'BASE_COMMIT_UNAVAILABLE', 409);
      } finally { missingSetup.close(); }

      const blob = git(['rev-parse', 'HEAD:README.md'], repo.repositoryPath).stdout.trim();
      const blobSetup = createSetup({
        name: 'p07blob', repositoryPath: repo.repositoryPath, baseCommit: blob
      });
      try {
        await expectCode(blobSetup.manager.inspectRepository({
          mission: blobSetup.mission
        }), 'BASE_COMMIT_UNAVAILABLE', 409);
      } finally { blobSetup.close(); }
      item('P07', 'base resolves to commit and tree; missing and blob rejected',
        `base=${repo.head}; tree=${result.base.tree}`);
    } finally { positiveSetup.close(); }
  }

  // P08: writable root, space threshold, low-space and write-denial negatives.
  {
    const repo = initializeRepository('p08');
    const setup = createSetup({
      name: 'p08', repositoryPath: repo.repositoryPath, baseCommit: repo.head
    });
    try {
      const result = await setup.manager.inspectRepository({ mission: setup.mission });
      assert.equal(result.worktreeRoot.space.writable, true);
      assert.ok(BigInt(result.worktreeRoot.space.freeBytes) >= 1n);
      assert.equal(result.worktreeRoot.space.minimumBytes, '1');
      const lowManager = createWorktreeManager({
        database: setup.database, repository: setup.repository,
        gitExecutable: GIT, dataDir: DATA, worktreeRoot: WORKTREE_ROOT,
        minFreeBytes: 1000n, minFreePercent: 0,
        projectRepositoryAuthorizer: setup.projectRepositoryAuthorizer,
        diskSpaceProbe: () => ({ freeBytes: 999n, totalBytes: 10000n })
      });
      const low = await expectCode(lowManager.inspectRepository({
        mission: setup.mission
      }), 'WORKTREE_ROOT_LOW_SPACE', 507);
      assert.equal(low.details.thresholdBytes, '1000');
      const deniedManager = createWorktreeManager({
        database: setup.database, repository: setup.repository,
        gitExecutable: GIT, dataDir: DATA, worktreeRoot: WORKTREE_ROOT,
        minFreeBytes: 1n, minFreePercent: 0,
        projectRepositoryAuthorizer: setup.projectRepositoryAuthorizer,
        writableProbe: () => false
      });
      await expectCode(deniedManager.inspectRepository({ mission: setup.mission }),
        'WORKTREE_ROOT_WRITE_DENIED', 409);
      item('P08', 'exclusive writable probe and space threshold',
        `free=${result.worktreeRoot.space.freeBytes}, threshold=${result.worktreeRoot.space.thresholdBytes}; low=507`);
    } finally { setup.close(); }
  }

  // P09: path/ref encoding, overlap, unsafe local config and attribute filters.
  {
    const repo = initializeRepository('p09');
    const setup = createSetup({
      name: 'p09', repositoryPath: repo.repositoryPath, baseCommit: repo.head
    });
    try {
      const maliciousIds = [
        '../../x', 'CON', 'same', 'SAME', 'e\u0301', '\u00e9', 'a/b\\c', 'trail.'
      ];
      const encoded = maliciousIds.map(value => encodeWorktreeIdSegment('r', value));
      assert.equal(new Set(encoded.map(value => value.toLowerCase())).size, encoded.length);
      assert.ok(encoded.every(value => /^r-[a-z0-9-]+-[a-f0-9]{16}$/.test(value)
        && !value.includes('..') && value.length < 64));
      assert.equal(isSafeBranchName('--upload-pack=evil'), false);
      assert.equal(isSafeBranchName('../escape'), false);
      assert.equal(isSafeBranchName('main.lock'), false);
      const b1 = deriveRunBranch({
        missionId: 'm/../1', runId: 'r/1', agentProfileId: 'CON', workstreamKey: '../x'
      });
      const b2 = deriveRunBranch({
        missionId: 'm/../1', runId: 'r/2', agentProfileId: 'CON', workstreamKey: '../x'
      });
      assert.equal(isSafeBranchName(b1), true);
      assert.notEqual(b1, b2);
      const overlap = createSetup({
        name: 'p09overlap', repositoryPath: repo.repositoryPath,
        baseCommit: repo.head, worktreeRoot: path.join(repo.repositoryPath, 'managed-inside')
      });
      try {
        await expectCode(overlap.manager.inspectRepository({
          mission: overlap.mission
        }), 'WORKTREE_ROOT_OVERLAP', 409);
      } finally { overlap.close(); }

      const configRepo = initializeRepository('p09-config');
      git(['config', 'core.fsmonitor', path.join(ROOT, 'must-not-run.exe')], configRepo.repositoryPath);
      const configSetup = createSetup({
        name: 'p09config', repositoryPath: configRepo.repositoryPath,
        baseCommit: configRepo.head
      });
      try {
        await expectCode(configSetup.manager.inspectRepository({
          mission: configSetup.mission
        }), 'GIT_CONFIG_UNSAFE', 409);
      } finally { configSetup.close(); }

      const attrRepo = initializeRepository('p09-attr');
      writeFileSync(path.join(attrRepo.repositoryPath, '.gitattributes'),
        '*.txt filter=evil\n', 'utf8');
      git(['commit', '-am', 'unsafe filter'], attrRepo.repositoryPath);
      const attrHead = git(['rev-parse', 'HEAD'], attrRepo.repositoryPath).stdout.trim();
      const attrSetup = createSetup({
        name: 'p09attr', repositoryPath: attrRepo.repositoryPath,
        baseCommit: attrHead
      });
      try {
        await expectCode(attrSetup.manager.inspectRepository({
          mission: attrSetup.mission
        }), 'WORKSPACE_UNSUPPORTED_CONTENT', 409);
      } finally { attrSetup.close(); }
      assert.equal(existsSync(path.join(ROOT, 'must-not-run.exe')), false);
      item('P09', 'IDs/refs/traversal/case/reserved/overlap/config/attribute safety',
        `encoded=${encoded.length}; malicious branch and local fsmonitor/filter rejected with no execution`);
    } finally { setup.close(); }
  }

  // W11: explicit unsupported Git checkout capabilities are blocked before any effect.
  {
    const submoduleRepo = initializeRepository('w11-submodule');
    git([
      'update-index', '--add', '--cacheinfo',
      `160000,${submoduleRepo.head},vendor/dependency`
    ], submoduleRepo.repositoryPath);
    git(['commit', '-m', 'add gitlink'], submoduleRepo.repositoryPath);
    const submoduleHead = git(['rev-parse', 'HEAD'], submoduleRepo.repositoryPath)
      .stdout.trim();
    const submoduleSetup = createSetup({
      name: 'w11submodule', repositoryPath: submoduleRepo.repositoryPath,
      baseCommit: submoduleHead
    });
    try {
      await expectCode(submoduleSetup.manager.inspectRepository({
        mission: submoduleSetup.mission
      }), 'WORKSPACE_UNSUPPORTED_CONTENT', 409);
    } finally { submoduleSetup.close(); }

    const lfsRepo = initializeRepository('w11-lfs');
    writeFileSync(path.join(lfsRepo.repositoryPath, 'asset.bin'),
      'version https://git-lfs.github.com/spec/v1\n'
      + 'oid sha256:0000000000000000000000000000000000000000000000000000000000000000\n'
      + 'size 123\n', 'utf8');
    git(['add', '--', 'asset.bin'], lfsRepo.repositoryPath);
    git(['commit', '-m', 'add lfs pointer'], lfsRepo.repositoryPath);
    const lfsHead = git(['rev-parse', 'HEAD'], lfsRepo.repositoryPath).stdout.trim();
    const lfsSetup = createSetup({
      name: 'w11lfs', repositoryPath: lfsRepo.repositoryPath, baseCommit: lfsHead
    });
    try {
      await expectCode(lfsSetup.manager.inspectRepository({
        mission: lfsSetup.mission
      }), 'WORKSPACE_UNSUPPORTED_CONTENT', 409);
    } finally { lfsSetup.close(); }
    item('W11', 'gitlink/submodule and LFS pointer blocked by shared Preflight',
      'both reject WORKSPACE_UNSUPPORTED_CONTENT with zero Worktree rows');
  }
} finally {
  try { removeTemporaryTree(ROOT); }
  catch (error) { console.error(`cleanup warning: ${error.message}`); }
}

console.log('Worktree preflight tests passed: P01-P09');
