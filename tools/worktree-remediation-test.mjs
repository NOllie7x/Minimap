import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createProjectRepositoryAuthorizer
} from '../server/project-repository-authorization.js';
import { createRepository } from '../server/repository.js';
import { createIntegrationManager } from '../server/integration-manager.js';
import {
  createWorktreeManager, deriveRunBranch, encodeWorktreeIdSegment
} from '../server/worktree-manager.js';
import { digestJson } from '../server/run-lifecycle-policy.js';
import { runtimeMatrix as productionRuntimeMatrix } from '../server/runtime-catalog.js';
import {
  createWorktreeFixture, deterministicVerifier, gitRun,
  initializeRepository, managerAction, removeTemporaryTree,
  workerAction, workstream
} from './worktree-test-fixture.mjs';
import {
  baseBudget, baseCapabilities, basePermission
} from './runtime-integration-fixture.mjs';

const selected = new Set(process.argv.slice(2));

function one(setup, query, ...params) {
  return setup.database.prepare(query).get(...params);
}

function rows(setup, query, ...params) {
  return setup.database.prepare(query).all(...params);
}

function byRun(setup, run) {
  return setup.manager.getManagedByRun(
    setup.projectId, setup.missionId, run.runId
  );
}

function git(setup, cwd, ...args) {
  return gitRun(setup.gitExecutable, args, cwd).stdout.trim();
}

async function expectCode(promise, code, status = null) {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught, `expected ${code}`);
  assert.equal(caught.code, code);
  if (status !== null) assert.equal(caught.status, status);
  return caught;
}

async function attempt(work) {
  try { return { value: await work() }; }
  catch (error) { return { error:error?.code || error?.name, reason:error?.message }; }
}

function approveDecision(setup, type, resolution, suffix) {
  const common = {
    projectId: setup.projectId,
    missionId: setup.missionId
  };
  const decision = setup.repository.createHumanDecision({
    ...common,
    type,
    title: `Remediation ${suffix}`,
    question: 'Approve this exact fixture action?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    requestedBy: 'owner',
    idempotencyKey: `remediation-decision-${suffix}`,
    requestId: `remediation-decision-request-${suffix}`
  });
  setup.repository.resolveHumanDecision({
    ...common,
    decisionId: decision.id,
    outcome: 'approved',
    resolution,
    resolvedBy: 'owner',
    idempotencyKey: `remediation-resolve-${suffix}`,
    requestId: `remediation-resolve-request-${suffix}`
  });
  return decision.id;
}

function injectDeferredCommitFailure(database, table, when = '1') {
  database.exec(`
    CREATE TABLE remediation_fk(x INTEGER PRIMARY KEY);
    CREATE TABLE remediation_child(
      x INTEGER REFERENCES remediation_fk(x) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER remediation_deferred_failure
      AFTER INSERT ON ${table} WHEN ${when}
    BEGIN
      INSERT INTO remediation_child VALUES (1);
    END;
  `);
}

function managerOptionsFor(setup, database, repository) {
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
  stepChecks = undefined, finalChecks = undefined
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
    managerOptionsFor(setup, database, repository)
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

function check(key, kind, source) {
  return {
    key,
    kind,
    executable: process.execPath,
    args: ['-e', source],
    timeoutMs: 15000
  };
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startServer(setup, configFile) {
  const port = await freePort();
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR || process.env.SystemRoot,
      PORT: String(port),
      HOST: '127.0.0.1',
      MINIMAP_DB_FILE: setup.databaseFile,
      MINIMAP_DATA_DIR: setup.dataDir,
      MINIMAP_WORKTREE_ROOT: setup.worktreeRoot,
      MINIMAP_GIT_EXECUTABLE: setup.gitExecutable,
      MINIMAP_PROJECT_REPOSITORIES_FILE: configFile,
      MINIMAP_AUTH_MODE: 'local'
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const exited = once(server, 'exit');
  let output = '';
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  for (let index = 0; index < 250 && server.exitCode === null
      && !output.includes('Minimap running at'); index += 1) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  if (!output.includes('Minimap running at')) {
    if (server.exitCode === null) server.kill();
    await exited;
    throw new Error(`server failed to start: ${output.slice(0, 1000)}`);
  }
  return {
    server,
    exited,
    port,
    async stop() {
      if (server.exitCode === null) {
        server.kill();
        await exited;
      }
    }
  };
}

async function httpPost(port, route, body, actor) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-minimap-actor': actor
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  return { status:response.status, body:await response.json() };
}

function addForeignProject(setup, projectId = 'client', prefix = 'CLT') {
  const clock = setup.clock().toISOString();
  setup.database.prepare(`INSERT INTO projects(
    id,prefix,title,visibility,owner,created_at
  ) VALUES (?,?,?,'private','other',?)`).run(
    projectId, prefix, 'Foreign project', clock
  );
  const production = createRepository({
    database: setup.database,
    clock: setup.clock,
    runtimeMatrix: productionRuntimeMatrix
  });
  production.createProjectCharterVersion({
    projectId,
    expectedCurrentVersion: null,
    schemaVersion: 1,
    charter: { goal: 'Foreign project fixture' },
    createdBy: 'other'
  });
  const identity = {
    provider: 'deepseek',
    executorType: 'api',
    runtime: 'chat-completions',
    version: 'docs-2026-12-26',
    model: null,
    platform: null
  };
  return production.createAgentProfile({
    id: `${projectId}_planner`,
    projectId,
    name: 'Foreign Planner',
    role: 'planner',
    provider: identity.provider,
    executorType: identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'high',
    capabilities: baseCapabilities(identity),
    permissionScope: basePermission({
      tools: ['read_file'], read: ['**'], write: []
    }),
    budget: baseBudget()
  });
}

async function caseF01() {
  const setup = await createWorktreeFixture({
    name: 'remediation-f01',
    workstreams: current => [workstream(current, 'A')]
  });
  let local = null;
  try {
    const main = setup.mission.workspaceRoot;
    const base = git(setup, main, 'rev-parse', 'HEAD');

    let runtimeCalls = 0;
    const noAuthorization = createWorktreeManager({
      database: setup.database,
      repository: setup.repository,
      dataDir: setup.dataDir,
      worktreeRoot: setup.worktreeRoot,
      reservedPaths: [
        setup.databaseFile,
        path.join(setup.dataDir, 'credentials'),
        path.join(setup.dataDir, 'backups')
      ],
      minFreeBytes: 1n,
      minFreePercent: 0,
      runtime: {
        available: true,
        async run() {
          runtimeCalls += 1;
          throw new Error('Git must not be called for an unauthorized repository');
        }
      },
      clock: setup.clock
    });
    await expectCode(noAuthorization.preflightMission({
      projectId: setup.projectId,
      missionId: setup.missionId,
      phase: 'planning'
    }), 'PROJECT_REPOSITORY_NOT_AUTHORIZED', 403);
    assert.equal(runtimeCalls, 0);

    assert.throws(() => createProjectRepositoryAuthorizer({
      config: { [setup.projectId]: ['relative/repo'] }
    }), /绝对仓库路径/);
    assert.throws(() => createWorktreeManager({
      database: setup.database,
      repository: setup.repository,
      dataDir: setup.dataDir,
      worktreeRoot: 'relative/worktrees',
      minFreeBytes: 1n,
      minFreePercent: 0
    }), /绝对路径/);

    const configFile = path.join(setup.root, 'project-repositories.json');
    const writeConfig = value => writeFileSync(
      configFile, JSON.stringify(value), 'utf8'
    );
    writeConfig({ [setup.projectId]: [main] });
    const fileManager = createWorktreeManager({
      database: setup.database,
      repository: setup.repository,
      gitExecutable: setup.gitExecutable,
      dataDir: setup.dataDir,
      worktreeRoot: setup.worktreeRoot,
      projectRepositoryAuthorizer: createProjectRepositoryAuthorizer({
        configFile
      }),
      reservedPaths: [
        setup.databaseFile,
        path.join(setup.dataDir, 'credentials'),
        path.join(setup.dataDir, 'backups')
      ],
      minFreeBytes: 1n,
      minFreePercent: 0,
      clock: setup.clock
    });
    const run = await setup.createRun(setup.taskByKey('A'));
    writeConfig({});
    await expectCode(fileManager.prepareRunWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: run.runId,
      expectedVersion: run.version,
      actor: 'owner',
      idempotencyKey: 'revoked-before-prepare'
    }), 'PROJECT_REPOSITORY_NOT_AUTHORIZED', 403);
    assert.equal(one(setup, `SELECT count(*) n FROM managed_worktrees
      WHERE project_id=? AND mission_id=? AND state IN ('reserved','active')`,
      setup.projectId, setup.missionId).n, 0);
    writeConfig({ [setup.projectId]: [main] });

    const planner = addForeignProject(setup);
    writeConfig({ [setup.projectId]: [main] });
    local = await startServer(setup, configFile);
    const draft = await httpPost(local.port,
      '/api/v1/projects/CLT/missions', {
        id: 'foreign',
        leadAgentId: planner.id,
        goal: 'Foreign draft',
        charterVersion: 1,
        workspaceRoot: main,
        baseCommit: base
      }, 'other');
    assert.equal(draft.status, 201);
    const deniedRole = await httpPost(local.port,
      '/api/v1/projects/CLT/missions/foreign/commands/start-planning', {
        idempotencyKey: 'foreign-worker',
        reason: 'no role'
      }, 'worker');
    assert.equal(deniedRole.status, 404);
    const denied = await httpPost(local.port,
      '/api/v1/projects/CLT/missions/foreign/commands/start-planning', {
        idempotencyKey: 'foreign-unauthorized',
        reason: 'no repository grant'
      }, 'other');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'PROJECT_REPOSITORY_NOT_AUTHORIZED');
    assert.equal(one(setup, `SELECT count(DISTINCT project_id) n
      FROM mission_git_bindings`).n, 1);

    writeConfig({
      [setup.projectId]: [main],
      client: [main]
    });
    const authorized = await httpPost(local.port,
      '/api/v1/projects/CLT/missions/foreign/commands/start-planning', {
        idempotencyKey: 'foreign-authorized',
        reason: 'explicit deployment grant'
      }, 'other');
    assert.equal(authorized.status, 200);
    assert.equal(one(setup, `SELECT count(DISTINCT project_id) n
      FROM mission_git_bindings`).n, 2);

    writeConfig({ [setup.projectId]: [main] });
    const revokedReplay = await httpPost(local.port,
      '/api/v1/projects/CLT/missions/foreign/commands/start-planning', {
        idempotencyKey: 'foreign-authorized',
        reason: 'explicit deployment grant'
      }, 'other');
    assert.equal(revokedReplay.status, 403);
    assert.equal(revokedReplay.body.error.code, 'PROJECT_REPOSITORY_NOT_AUTHORIZED');
    await local.stop();
    local = null;

    writeConfig({ [setup.projectId]: [main] });
    renameSync(main, `${main}-saved`);
    initializeRepository(setup.root, setup.gitExecutable, 'repo');
    await expectCode(fileManager.assertMissionRepositoryAuthorized({
      projectId: setup.projectId,
      missionId: setup.missionId,
      action: 'same-path-replacement'
    }), 'WORKTREE_IDENTITY_MISMATCH', 409);
    console.log('ok: R4-F01 project/repository authorization, revocation, HTTP counts and same-path swap');
  } finally {
    if (local) await local.stop();
    await setup.cleanup();
  }
}

async function caseF02() {
  const setup = await createWorktreeFixture({
    name: 'remediation-f02',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const main = setup.mission.workspaceRoot;
    const base = setup.mission.baseCommit;
    const run = await setup.createRun(setup.taskByKey('A'));
    const derivedPath = path.join(
      setup.worktreeRoot,
      encodeWorktreeIdSegment('m', setup.missionId),
      encodeWorktreeIdSegment('r', run.runId)
    );
    const branch = deriveRunBranch({
      missionId: setup.missionId,
      runId: run.runId,
      agentProfileId: setup.worker.id,
      workstreamKey: 'A'
    });
    gitRun(setup.gitExecutable, [
      'worktree', 'add', '-b', branch, derivedPath, base
    ], main, {});
    await expectCode(setup.prepareRun(run, 'unowned-existing'), 'WORKTREE_PATH_CONFLICT');
    assert.equal(one(setup, `SELECT count(*) n FROM managed_worktrees
      WHERE project_id=? AND mission_id=? AND state IN ('reserved','active')`,
      setup.projectId, setup.missionId).n, 0);
    assert.equal(one(setup, `SELECT worktree_path IS NULL unbound FROM agent_runs
      WHERE id=?`, run.runId).unbound, 1);
    assert.equal(existsSync(derivedPath), true);

    const second = await setup.createRun(setup.taskByKey('B'));
    const savedRoot = `${setup.worktreeRoot}-saved`;
    renameSync(setup.worktreeRoot, savedRoot);
    mkdirSync(setup.worktreeRoot);
    await expectCode(setup.prepareRun(second, 'replaced-root'),
      'WORKTREE_IDENTITY_MISMATCH');
    assert.equal(rows(setup, `SELECT name FROM sqlite_master
      WHERE type='table'`).length > 0, true);
    const branches = git(setup, main,
      'for-each-ref', '--format=%(refname)', 'refs/heads/minimap');
    const secondBranch = deriveRunBranch({
      missionId: setup.missionId,
      runId: second.runId,
      agentProfileId: setup.worker.id,
      workstreamKey: 'B'
    });
    assert.equal(branches.split(/\r?\n/).includes(`refs/heads/${secondBranch}`), false);
    assert.equal(byRun(setup, second), null);
    renameSync(setup.worktreeRoot, `${setup.worktreeRoot}-replacement`);
    renameSync(savedRoot, setup.worktreeRoot);
  } finally {
    await setup.cleanup();
  }

  const readOnly = await createWorktreeFixture({
    name: 'remediation-f02-readonly',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const main = readOnly.mission.workspaceRoot;
    const run = readOnly.repository.createAgentRunOnce({
      projectId: readOnly.projectId,
      missionId: readOnly.missionId,
      actor: 'owner',
      idempotencyKey: 'readonly-create',
      requestId: 'readonly-create-request',
      run: {
        id: 'readonly-run',
        runType: 'verification',
        agentProfileId: readOnly.planner.id,
        expectedProfileVersion: readOnly.planner.version,
        logicalRunKey: 'verification:readonly-remediation',
        workspaceMode: 'read_only'
      }
    });
    const access = await readOnly.manager.recordReadOnlyAccess({
      projectId: readOnly.projectId,
      missionId: readOnly.missionId,
      runId: run.runId,
      expectedVersion: run.version,
      actor: 'owner',
      idempotencyKey: 'readonly-access'
    });
    assert.equal(access.mode, 'read_only');
    assert.equal((await readOnly.manager.verifyRunWorkspace({
      projectId: readOnly.projectId,
      missionId: readOnly.missionId,
      runId: run.runId
    })).valid, true);
    const admin = path.join(main, '.git');
    const saved = path.join(readOnly.root, 'git-admin-saved');
    renameSync(admin, saved);
    cpSync(saved, admin, { recursive: true });
    reopenFixture(readOnly);
    await expectCode(readOnly.manager.verifyRunWorkspace({
      projectId: readOnly.projectId,
      missionId: readOnly.missionId,
      runId: run.runId
    }), 'WORKTREE_IDENTITY_MISMATCH');
    console.log('ok: R4-F02 pre-effect ownership, root/common-dir identity and restart read-only rejection');
  } finally {
    await readOnly.cleanup();
  }
}

async function caseF03() {
  const setup = await createWorktreeFixture({
    name: 'remediation-f03-base',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const alt = initializeRepository(
      setup.root, setup.gitExecutable, 'old-base'
    ).repositoryPath;
    writeFileSync(path.join(alt, '.gitmodules'), '# old unsupported tree\n', 'utf8');
    git(setup, alt, 'add', '--', '.gitmodules');
    git(setup, alt, 'commit', '-m', 'old base with gitmodules');
    const oldOid = git(setup, alt, 'rev-parse', 'HEAD');
    git(setup, alt, 'rm', '--', '.gitmodules');
    git(setup, alt, 'commit', '-m', 'clean head');
    const cleanOid = git(setup, alt, 'rev-parse', 'HEAD');
    const altManager = createWorktreeManager({
      database: setup.database,
      repository: setup.repository,
      gitExecutable: setup.gitExecutable,
      dataDir: setup.dataDir,
      worktreeRoot: setup.worktreeRoot,
      projectRepositoryAuthorizer: ({ projectId, repositoryPath }) => ({
        allowed: projectId === setup.projectId
          && path.resolve(repositoryPath).toLowerCase() === path.resolve(alt).toLowerCase(),
        configuredPath: alt
      }),
      reservedPaths: [
        setup.databaseFile,
        path.join(setup.dataDir, 'credentials'),
        path.join(setup.dataDir, 'backups')
      ],
      minFreeBytes: 1n,
      minFreePercent: 0,
      clock: setup.clock
    });
    const probe = oid => altManager.inspectRepository({
      mission: {
        id: 'probe-mission',
        projectId: setup.projectId,
        workspaceRoot: alt,
        baseCommit: oid
      }
    });
    assert.ok(await probe(cleanOid));
    await expectCode(probe(oldOid), 'WORKSPACE_UNSUPPORTED_CONTENT', 409);

    const main = setup.mission.workspaceRoot;
    for (let index = 0; index < 65; index += 1) {
      const directory = path.join(main, 'attrs', `d${String(index).padStart(3, '0')}`);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, '.gitattributes'),
        index === 64 ? '*.txt filter=late-evil\n' : '*.txt text\n',
        'utf8'
      );
    }
    git(setup, main, 'add', '--', 'attrs');
    git(setup, main, 'commit', '-m', 'add sixty five attribute files');
    const attributesHead = git(setup, main, 'rev-parse', 'HEAD');
    await expectCode(setup.manager.inspectRepository({
      mission: {
        id: 'attributes-probe',
        projectId: setup.projectId,
        workspaceRoot: main,
        baseCommit: attributesHead
      }
    }), 'WORKSPACE_UNSUPPORTED_CONTENT', 409);
  } finally {
    await setup.cleanup();
  }

  const upperEnv = await createWorktreeFixture({
    name: 'remediation-f03-upper-env',
    workstreams: current => [workstream(current, 'A')],
    adapterOptions: {
      mutatePath({ context, gitExecutable }) {
        writeFileSync(path.join(context.workspacePath, 'src', 'a', '.ENV'), 'fixture\n');
        gitRun(gitExecutable, ['add', '--', 'src/a/.ENV'], context.workspacePath);
      }
    }
  });
  try {
    await upperEnv.executeRun(upperEnv.taskByKey('A'), { verify:false });
    const snapshot = one(upperEnv, `SELECT delivery_state,reason_code
      FROM run_snapshots WHERE project_id=? AND mission_id=?
      ORDER BY created_at DESC,id DESC LIMIT 1`,
      upperEnv.projectId, upperEnv.missionId);
    assert.equal(snapshot.delivery_state, 'not_deliverable');
    assert.equal(snapshot.reason_code, 'SENSITIVE_PATH');
  } finally {
    await upperEnv.cleanup();
  }

  const mode = await createWorktreeFixture({
    name: 'remediation-f03-mode',
    workstreams: current => [workstream(current, 'A')],
    adapterOptions: {
      mutatePath({ context, gitExecutable }) {
        const root = context.workspacePath;
        gitRun(gitExecutable, ['config', 'core.symlinks', 'false'], root);
        writeFileSync(path.join(root, 'src', 'a', 'link'), 'output.txt', 'utf8');
        const blob = gitRun(gitExecutable,
          ['hash-object', '-w', 'src/a/link'], root).stdout.trim();
        gitRun(gitExecutable, [
          'update-index', '--add', '--cacheinfo', `120000,${blob},src/a/link`
        ], root);
      }
    }
  });
  try {
    const result = await mode.executeRun(mode.taskByKey('A'), { verify:false });
    assert.equal(git(mode, result.prepared.worktreePath,
      'ls-tree', 'HEAD', 'src/a/link').slice(0, 6), '120000');
    const snapshot = one(mode, `SELECT delivery_state,reason_code
      FROM run_snapshots WHERE project_id=? AND mission_id=?
      ORDER BY created_at DESC,id DESC LIMIT 1`,
      mode.projectId, mode.missionId);
    assert.equal(snapshot.delivery_state, 'not_deliverable');
    assert.equal(snapshot.reason_code, 'UNSUPPORTED_FILE_MODE');
  } finally {
    await mode.cleanup();
  }

  const intersection = await createWorktreeFixture({
    name: 'remediation-f03-intersection',
    workstreams: current => [workstream(current, 'A', {
      write_scope: ['src/a/**'],
      read_only_scope: ['src/**']
    })],
    adapterOptions: {
      afterCommit({ context, gitExecutable }) {
        mkdirSync(path.join(context.workspacePath, 'src', 'b'), { recursive:true });
        writeFileSync(path.join(context.workspacePath, 'src', 'b', 'outside.txt'),
          'outside\n');
        gitRun(gitExecutable, ['add', '--', 'src/b/outside.txt'],
          context.workspacePath);
        gitRun(gitExecutable, ['commit', '-m', 'outside approved scope'],
          context.workspacePath);
      }
    }
  });
  try {
    await intersection.executeRun(intersection.taskByKey('A'));
    const snapshot = one(intersection, `SELECT delivery_state,reason_code
      FROM run_snapshots WHERE project_id=? AND mission_id=?
      ORDER BY created_at DESC,id DESC LIMIT 1`,
      intersection.projectId, intersection.missionId);
    assert.equal(snapshot.delivery_state, 'not_deliverable');
    assert.equal(snapshot.reason_code, 'SCOPE_VIOLATION');
  } finally {
    await intersection.cleanup();
  }
  console.log('ok: R4-F03 frozen tree, 65th attributes, case-insensitive sensitive, mode and scope intersection');
}

async function caseF04() {
  const dependency = await createWorktreeFixture({
    name: 'remediation-f04-dependency',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B', { depends_on:['A'] })
    ]
  });
  try {
    await dependency.executeRun(dependency.taskByKey('A'));
    const runB = await dependency.createRun(dependency.taskByKey('B'));
    await expectCode(dependency.lifecycle.prepareExecutionWorkspace(
      managerAction(dependency, 'bind-workspace'), {
        missionId: dependency.missionId,
        runId: runB.runId,
        expectedVersion: runB.version + 1,
        idempotencyKey: 'wrong-version-before-baseline'
      }
    ), 'RUN_VERSION_CONFLICT');
    assert.equal(one(dependency, `SELECT count(*) n FROM integration_bindings`).n, 0);
    assert.equal(one(dependency, `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(byRun(dependency, runB), null);

    const block = async suffix => {
      await dependency.governance.blockMission(dependency.missionContext, {
        missionId: dependency.missionId,
        reason: `resource-${suffix}`,
        blockerType: 'resource',
        idempotencyKey: `remediation-block-${suffix}`
      });
    };
    await block('one');
    const firstResume = await dependency.governance.resumeMission(
      dependency.missionContext, {
        missionId: dependency.missionId,
        reason: 'resource available',
        evidence: 'fixture resource',
        idempotencyKey: 'remediation-resume-one'
      }
    );
    assert.equal(firstResume.mission.state, 'running');
    await block('two');
    const note = path.join(dependency.mission.workspaceRoot, 'note.txt');
    writeFileSync(note, 'uncommitted\n');
    await expectCode(dependency.governance.resumeMission(
      dependency.missionContext, {
        missionId: dependency.missionId,
        reason: 'resource available',
        evidence: 'fixture resource',
        idempotencyKey: 'remediation-resume-two'
      }
    ), 'WORKSPACE_NOT_CLEAN');
    assert.equal(one(dependency, 'SELECT state FROM missions WHERE id=?',
      dependency.missionId).state, 'blocked');
    assert.equal(one(dependency, `SELECT count(*) n FROM run_events
      WHERE mission_id=? AND type='mission.resumed'`,
      dependency.missionId).n, 1);
    assert.equal(existsSync(note), true);
    rmSync(note);
  } finally {
    await dependency.cleanup();
  }

  const cancelled = await createWorktreeFixture({
    name: 'remediation-f04-cancelled',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    await cancelled.executeRun(cancelled.taskByKey('A'));
    await cancelled.governance.cancelMission(cancelled.missionContext, {
      missionId: cancelled.missionId,
      idempotencyKey: 'cancel-before-integration',
      reason: 'operator cancelled'
    });
    await expectCode(cancelled.integration.prepareFullIntegration({
      projectId: cancelled.projectId,
      missionId: cancelled.missionId,
      actor: 'owner',
      idempotencyKey: 'cancelled-integration'
    }), 'INTEGRATION_NOT_READY');
    assert.equal(one(cancelled, `SELECT count(*) n FROM integration_bindings`).n, 0);
    assert.equal(one(cancelled, `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(one(cancelled, `SELECT count(*) n FROM integration_checks`).n, 0);
    assert.equal(one(cancelled, 'SELECT state FROM missions WHERE id=?',
      cancelled.missionId).state, 'cancelled');
  } finally {
    await cancelled.cleanup();
  }

  const dirtyMain = await createWorktreeFixture({
    name: 'remediation-f04-dirty-main',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    await dirtyMain.executeRun(dirtyMain.taskByKey('A'));
    const main = dirtyMain.mission.workspaceRoot;
    const before = git(dirtyMain, main, 'worktree', 'list', '--porcelain');
    const keep = path.join(main, 'keep.txt');
    writeFileSync(keep, 'user data\n');
    await expectCode(dirtyMain.integration.prepareFullIntegration({
      projectId: dirtyMain.projectId,
      missionId: dirtyMain.missionId,
      actor: 'owner',
      idempotencyKey: 'dirty-main-integration'
    }), 'WORKSPACE_NOT_CLEAN');
    assert.equal(one(dirtyMain, `SELECT count(*) n FROM integration_bindings`).n, 0);
    assert.equal(git(dirtyMain, main, 'worktree', 'list', '--porcelain'), before);
    assert.equal(readFileSync(keep, 'utf8'), 'user data\n');
    rmSync(keep);
  } finally {
    await dirtyMain.cleanup();
  }
  console.log('ok: R4-F04 preconditions precede predecessor Git and preserve cancelled/dirty state');
}

async function caseF05() {
  const original = deterministicVerifier();
  let verifierCalls = 0;
  const setup = await createWorktreeFixture({
    name: 'remediation-f05-original',
    workstreams: current => [workstream(current, 'A')],
    verifier: {
      id: 'remediation-counting-verifier',
      async verify(context) {
        verifierCalls += 1;
        return await original.verify(context);
      }
    }
  });
  try {
    const executed = await setup.executeRun(setup.taskByKey('A'), { verify:false });
    assert.equal(executed.launched.runState, 'blocked');
    const managed = byRun(setup, executed.created);
    const originalSnapshot = one(setup, `SELECT * FROM run_snapshots
      WHERE project_id=? AND mission_id=? AND run_id=? AND phase='final'
      ORDER BY created_at,id DESC LIMIT 1`,
      setup.projectId, setup.missionId, executed.created.runId);
    const originalOid = originalSnapshot.head_commit;
    writeFileSync(path.join(managed.path, 'src', 'a', 'late.txt'), 'late\n');
    gitRun(setup.gitExecutable, ['add', '--', 'src/a/late.txt'], managed.path);
    gitRun(setup.gitExecutable, ['commit', '-m', 'late unowned change'], managed.path);
    await expectCode(setup.verifyRun(
      executed.created, executed.claimed.generation, executed.created.attempt
    ), 'WORKTREE_IDENTITY_MISMATCH');
    assert.equal(verifierCalls, 0);
    assert.equal(one(setup, `SELECT state FROM agent_runs WHERE id=?`,
      executed.created.runId).state, 'blocked');
    const snapshots = rows(setup, `SELECT verification_status,head_commit
      FROM run_snapshots WHERE run_id=? AND phase='final'`,
      executed.created.runId);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].verification_status, 'pending');
    assert.equal(snapshots[0].head_commit, originalOid);
  } finally {
    await setup.cleanup();
  }

  const baseVerifier = deterministicVerifier();
  const drift = await createWorktreeFixture({
    name: 'remediation-f05-callback-drift',
    workstreams: current => [workstream(current, 'A')],
    verifier: {
      id: 'remediation-drift-verifier',
      async verify(context) {
        const result = await baseVerifier.verify(context);
        writeFileSync(
          path.join(context.workspacePath, 'src', 'a', 'output.txt'),
          'modified by verifier\n'
        );
        return result;
      }
    }
  });
  try {
    const created = await drift.createRun(drift.taskByKey('A'));
    const prepared = await drift.prepareRun(created);
    await drift.enqueueRun(created, prepared.version);
    const claimed = await drift.claimRun(created);
    await drift.launchRun(created, claimed.generation);
    const callbackFailure = await attempt(() => drift.verifyRun(
      created, claimed.generation, created.attempt
    ));
    assert.ok(['WORKTREE_NOT_CLEAN', 'RUN_VERIFICATION_ARTIFACT_MISMATCH']
      .includes(callbackFailure.error));
    assert.equal(one(drift, `SELECT state FROM agent_runs WHERE id=?`,
      created.runId).state, 'blocked');
    const snapshots = rows(drift, `SELECT verification_status FROM run_snapshots
      WHERE run_id=? AND phase='final'`, created.runId);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].verification_status, 'pending');
  } finally {
    await drift.cleanup();
  }
  console.log('ok: R4-F05 verification consumes one exit snapshot and rejects pre/post callback drift');
}

async function caseF06() {
  let secondary = null;
  let entered = 0;
  const concurrent = await createWorktreeFixture({
    name: 'remediation-f06-active',
    workstreams: current => [workstream(current, 'A')],
    integrationBeforeApply: async () => {
      if (++entered > 1) return;
      const database = new DatabaseSync(concurrent.databaseFile);
      database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      try {
        const repository = createRepository({
          database,
          clock: concurrent.clock,
          runtimeMatrix: concurrent.runtimeMatrix
        });
        const manager = createWorktreeManager(
          managerOptionsFor(concurrent, database, repository)
        );
        const integration = createIntegrationManager({
          database,
          repository,
          runtimeMatrix: concurrent.runtimeMatrix,
          worktreeManager: manager,
          stepChecks: [],
          finalChecks: [],
          clock: concurrent.clock
        });
        secondary = await attempt(() => integration.prepareFullIntegration({
          projectId: concurrent.projectId,
          missionId: concurrent.missionId,
          actor: 'owner',
          idempotencyKey: 'other-connection-key'
        }));
      } finally {
        database.close();
      }
    }
  });
  try {
    await concurrent.executeRun(concurrent.taskByKey('A'));
    const outer = await concurrent.integration.prepareFullIntegration({
      projectId: concurrent.projectId,
      missionId: concurrent.missionId,
      actor: 'owner',
      idempotencyKey: 'first-connection-key'
    });
    assert.equal(outer.state, 'completed');
    assert.equal(secondary.error, 'INTEGRATION_ALREADY_ACTIVE');
    assert.equal(one(concurrent, `SELECT count(*) n FROM integration_commits`).n, 1);
    assert.equal(rows(concurrent, `SELECT operation_kind,state
      FROM worktree_operations WHERE operation_kind IN ('integration','recover')`)
      .filter(row => row.state === 'committed').length, 1);
  } finally {
    await concurrent.cleanup();
  }

  const replay = await createWorktreeFixture({
    name: 'remediation-f06-replay',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await replay.executeRun(replay.taskByKey('A'));
    const first = await replay.integration.prepareFullIntegration({
      projectId: replay.projectId,
      missionId: replay.missionId,
      actor: 'owner',
      idempotencyKey: 'committed-replay-key'
    });
    assert.equal(first.state, 'completed');
    const beforeMappings = one(replay,
      `SELECT count(*) n FROM integration_commits`).n;
    const beforeChecks = one(replay,
      `SELECT count(*) n FROM integration_checks`).n;
    writeFileSync(
      path.join(executed.prepared.worktreePath, 'source-drift.txt'), 'drifted\n'
    );
    const replayed = await replay.integration.prepareFullIntegration({
      projectId: replay.projectId,
      missionId: replay.missionId,
      actor: 'owner',
      idempotencyKey: 'committed-replay-key'
    });
    assert.equal(replayed.integrationId, first.integrationId);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.state, 'completed');
    assert.equal(one(replay, `SELECT count(*) n FROM integration_commits`).n,
      beforeMappings);
    assert.equal(one(replay, `SELECT count(*) n FROM integration_checks`).n,
      beforeChecks);
    await expectCode(replay.integration.prepareFullIntegration({
      projectId: replay.projectId,
      missionId: replay.missionId,
      actor: 'owner',
      idempotencyKey: 'fresh-dirty-input-key'
    }), 'WORKTREE_NOT_CLEAN');
  } finally {
    await replay.cleanup();
  }

  let signalPaused;
  let releaseOuter;
  const paused = new Promise(resolve => { signalPaused = resolve; });
  const gate = new Promise(resolve => { releaseOuter = resolve; });
  let takeover = null;
  let takeoverDone = false;
  const expired = await createWorktreeFixture({
    name: 'remediation-f06-expired',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
    finalChecks: [check('final-pass', 'test', 'process.exit(0)')],
    integrationBeforeApply: async ({ integrationId }) => {
      if (takeoverDone) return;
      takeoverDone = true;
      signalPaused();
      await gate;
    }
  });
  try {
    await expired.executeRun(expired.taskByKey('A'));
    const outerAttempt = attempt(() => expired.integration.prepareFullIntegration({
      projectId: expired.projectId,
      missionId: expired.missionId,
      actor: 'owner',
      idempotencyKey: 'expired-outer-key'
    }));
    await paused;
    const integration = one(expired, `SELECT id,operation_id
      FROM integration_bindings WHERE state='integrating'`);
    const database = new DatabaseSync(expired.databaseFile);
    try {
      database.prepare(`UPDATE worktree_operations
        SET lease_expires_at='2000-01-01T00:00:00.000Z'
        WHERE id=?`).run(integration.operation_id);
      database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      const repository = createRepository({
        database,
        clock: expired.clock,
        runtimeMatrix: expired.runtimeMatrix
      });
      const manager = createWorktreeManager(
        managerOptionsFor(expired, database, repository)
      );
      const integrationManager = createIntegrationManager({
        database,
        repository,
        runtimeMatrix: expired.runtimeMatrix,
        worktreeManager: manager,
        stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
        finalChecks: [check('final-pass', 'test', 'process.exit(0)')],
        clock: expired.clock
      });
      takeover = await integrationManager.prepareFullIntegration({
        projectId: expired.projectId,
        missionId: expired.missionId,
        actor: 'owner',
        idempotencyKey: 'expired-takeover-key'
      });
    } finally {
      database.close();
    }
    releaseOuter();
    const late = await outerAttempt;
    assert.ok(late.error);
    assert.equal(takeover.state, 'completed');
    assert.equal(one(expired, `SELECT state FROM integration_bindings
      WHERE id=?`, integration.id).state, 'completed');
    assert.equal(one(expired, `SELECT count(*) n FROM integration_commits`).n, 1);
    assert.equal(one(expired, `SELECT count(*) n FROM integration_checks
      WHERE status='passed'`).n >= 1, true);
    const operations = rows(expired, `SELECT operation_kind,state
      FROM worktree_operations WHERE operation_kind IN ('integration','recover')
      ORDER BY created_at,id`);
    assert.ok(operations.some(row => row.state === 'manual'));
    assert.ok(operations.some(row => row.state === 'committed'));
  } finally {
    releaseOuter();
    await expired.cleanup();
  }
  console.log('ok: R4-F06 active lease blocks takeover, expired lease reconciles, committed replay is Git-free');
}

async function caseF07() {
  const pending = await createWorktreeFixture({
    name: 'remediation-f07-pending',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const run = await pending.createRun(pending.taskByKey('A'));
    const prepared = await pending.prepareRun(run);
    const managed = byRun(pending, run);
    const unrelated = approveDecision(pending, 'synthesis_exception', {
      reason: 'Only waive optional lint'
    }, 'unrelated');
    await expectCode(pending.manager.cleanupWorkspace({
      projectId: pending.projectId,
      missionId: pending.missionId,
      workspaceId: managed.id,
      decisionId: unrelated,
      actor: 'owner',
      idempotencyKey: 'cleanup-unrelated-decision'
    }), 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(managed.path), true);

    const targeted = approveDecision(pending, 'final_acceptance', {
      reason: 'Attempt cleanup',
      workspaceIds: [managed.id]
    }, 'pending-target');
    await expectCode(pending.manager.cleanupWorkspace({
      projectId: pending.projectId,
      missionId: pending.missionId,
      workspaceId: managed.id,
      decisionId: targeted,
      actor: 'owner',
      idempotencyKey: 'cleanup-pending-run'
    }), 'WORKTREE_CLEANUP_UNAVAILABLE');
    await expectCode(pending.manager.cleanupWorkspace({
      projectId: pending.projectId,
      missionId: pending.missionId,
      workspaceId: managed.id,
      decisionId: targeted,
      actor: 'worker',
      idempotencyKey: 'cleanup-unauthorized-worker'
    }), 'PERMISSION_DENIED', 403);
    assert.equal(existsSync(managed.path), true);
    assert.equal(one(pending, `SELECT state FROM managed_worktrees WHERE id=?`,
      managed.id).state, 'active');
    assert.equal(one(pending, `SELECT state FROM agent_runs WHERE id=?`,
      run.runId).state, 'pending');
  } finally {
    await pending.cleanup();
  }

  let cleanupAttempt = null;
  const occupied = await createWorktreeFixture({
    name: 'remediation-f07-active-integration',
    workstreams: current => [workstream(current, 'A')],
    integrationBeforeApply: async ({ source }) => {
      const managed = byRun(occupied, source);
      const decisionId = approveDecision(occupied, 'final_acceptance', {
        reason: 'Cleanup this accepted output',
        workspaceIds: [managed.id]
      }, 'active-integration');
      cleanupAttempt = await attempt(() => occupied.manager.cleanupWorkspace({
        projectId: occupied.projectId,
        missionId: occupied.missionId,
        workspaceId: managed.id,
        decisionId,
        actor: 'owner',
        idempotencyKey: 'cleanup-before-first-mapping'
      }));
    }
  });
  try {
    const executed = await occupied.executeRun(occupied.taskByKey('A'));
    const integrated = await occupied.integration.prepareFullIntegration({
      projectId: occupied.projectId,
      missionId: occupied.missionId,
      actor: 'owner',
      idempotencyKey: 'integration-with-cleanup-race'
    });
    assert.equal(integrated.state, 'completed');
    assert.equal(cleanupAttempt.error, 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(executed.prepared.worktreePath), true);
    assert.equal(one(occupied, `SELECT count(*) n FROM integration_commits`).n, 1);
  } finally {
    await occupied.cleanup();
  }

  const cleaned = await createWorktreeFixture({
    name: 'remediation-f07-commit-failure',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await cleaned.executeRun(cleaned.taskByKey('A'));
    const managed = byRun(cleaned, executed.created);
    const snapshot = one(cleaned, `SELECT id,head_commit FROM run_snapshots
      WHERE workspace_id=? AND phase='final' AND verification_status='passed'
      ORDER BY created_at DESC,id DESC LIMIT 1`, managed.id);
    const decisionId = approveDecision(cleaned, 'final_acceptance', {
      reason: 'Clean this accepted output',
      workspaceIds: [managed.id],
      deleteBranches: true,
      snapshotId: snapshot.id,
      expectedHead: snapshot.head_commit
    }, 'commit-failure');
    const cleanup = () => cleaned.manager.cleanupWorkspace({
      projectId: cleaned.projectId,
      missionId: cleaned.missionId,
      workspaceId: managed.id,
      decisionId,
      actor: 'owner',
      idempotencyKey: 'cleanup-deferred-event'
    });
    injectDeferredCommitFailure(
      cleaned.database, 'run_events', "NEW.type='worktree.cleaned'"
    );
    const initial = await attempt(cleanup);
    assert.ok(initial.error);
    assert.equal(existsSync(managed.path), false);
    reopenFixture(cleaned);
    cleaned.database.exec(`
      DROP TRIGGER remediation_deferred_failure;
      DROP TABLE remediation_child;
      DROP TABLE remediation_fk;
    `);
    const scan = await cleaned.manager.recoverOnStartup();
    assert.ok(scan.recoveredCount >= 1);
    const replay = await cleanup();
    assert.equal(
      replay.branchDeleted || replay.branchAlreadyMissing, true
    );
    assert.equal(one(cleaned, `SELECT state FROM managed_worktrees WHERE id=?`,
      managed.id).state, 'cleaned');
    assert.equal(one(cleaned, `SELECT count(*) n FROM run_events
      WHERE project_id=? AND mission_id=? AND type='worktree.cleaned'`,
      cleaned.projectId, cleaned.missionId).n, 1);
    assert.equal(one(cleaned, `SELECT count(*) n FROM worktree_operations
      WHERE operation_kind='cleanup' AND state='committed'`).n, 1);
  } finally {
    await cleaned.cleanup();
  }

  const reverse = await createWorktreeFixture({
    name: 'remediation-f07-cleanup-first',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await reverse.executeRun(reverse.taskByKey('A'));
    const managed = byRun(reverse, executed.created);
    const decisionId = approveDecision(reverse, 'final_acceptance', {
      reason: 'Clean before attempted integration',
      workspaceIds: [managed.id]
    }, 'reverse-race');
    const result = await reverse.manager.cleanupWorkspace({
      projectId: reverse.projectId,
      missionId: reverse.missionId,
      workspaceId: managed.id,
      decisionId,
      actor: 'owner',
      idempotencyKey: 'reverse-cleanup'
    });
    assert.equal(result.pathRemoved, true);
    await expectCode(reverse.integration.prepareFullIntegration({
      projectId: reverse.projectId,
      missionId: reverse.missionId,
      actor: 'owner',
      idempotencyKey: 'integration-after-cleanup'
    }), 'INTEGRATION_INPUT_INVALID');
    assert.equal(one(reverse, `SELECT count(*) n FROM integration_bindings`).n, 0);
    assert.equal(one(reverse, `SELECT count(*) n FROM integration_commits`).n, 0);
  } finally {
    await reverse.cleanup();
  }

  const stale = await createWorktreeFixture({
    name: 'remediation-f07-stale-version',
    workstreams: current => [workstream(current, 'A')]
  });
  try {
    const executed = await stale.executeRun(stale.taskByKey('A'));
    const managed = byRun(stale, executed.created);
    const decisionId = approveDecision(stale, 'final_acceptance', {
      reason: 'Accept an obsolete version',
      workspaceIds: [managed.id],
      expectedHead: managed.baseCommit
    }, 'stale-version');
    await expectCode(stale.manager.cleanupWorkspace({
      projectId: stale.projectId,
      missionId: stale.missionId,
      workspaceId: managed.id,
      decisionId,
      actor: 'owner',
      idempotencyKey: 'cleanup-stale-version'
    }), 'WORKTREE_CLEANUP_UNAVAILABLE');
    assert.equal(existsSync(managed.path), true);
  } finally {
    await stale.cleanup();
  }
  console.log('ok: R4-F07 explicit cleanup scope, integration occupancy race and commit-failure reconciliation');
}

async function caseF08() {
  const failingStep = [check('reject', 'test', 'process.exit(7)')];
  const passingFinal = [check('final-ok', 'test', 'process.exit(0)')];
  const stepFailure = await createWorktreeFixture({
    name: 'remediation-f08-step-recovery',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: failingStep,
    finalChecks: passingFinal
  });
  try {
    const executed = await stepFailure.executeRun(stepFailure.taskByKey('A'));
    injectDeferredCommitFailure(stepFailure.database, 'integration_commits');
    await expectCode(stepFailure.integration.prepareFullIntegration({
      projectId: stepFailure.projectId,
      missionId: stepFailure.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-mapping-commit-failure'
    }), 'WORKTREE_RECOVERY_REQUIRED');
    assert.equal(one(stepFailure,
      `SELECT count(*) n FROM integration_commits`).n, 0);
    const binding = one(stepFailure, `SELECT id,current_commit from integration_bindings
      WHERE state='integrating'`);
    const workspace = stepFailure.manager.getManagedById(
      one(stepFailure, `SELECT workspace_id FROM integration_bindings WHERE id=?`,
        binding.id).workspace_id,
      stepFailure.projectId, stepFailure.missionId
    );
    assert.notEqual(git(stepFailure, workspace.path, 'rev-parse', 'HEAD'),
      binding.current_commit);
    reopenFixture(stepFailure, {
      stepChecks: failingStep, finalChecks: passingFinal
    });
    stepFailure.database.exec(`
      DROP TRIGGER remediation_deferred_failure;
      DROP TABLE remediation_child;
      DROP TABLE remediation_fk;
    `);
    const recovered = await stepFailure.integration.prepareFullIntegration({
      projectId: stepFailure.projectId,
      missionId: stepFailure.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-mapping-commit-failure'
    });
    assert.equal(recovered.state, 'checks_failed');
    assert.equal(recovered.verified, false);
    assert.equal(one(stepFailure,
      `SELECT count(*) n FROM integration_commits`).n, 1);
    const stepChecks = rows(stepFailure, `SELECT phase,status,exit_code
      FROM integration_checks`);
    assert.ok(stepChecks.some(row =>
      row.phase === 'step' && row.status === 'failed' && row.exit_code === 7));
    assert.equal(stepChecks.some(row => row.phase === 'final'), false);
    const finalBinding = one(stepFailure, `SELECT state,last_success_commit
      FROM integration_bindings WHERE id=?`, binding.id);
    assert.equal(finalBinding.state, 'checks_failed');
    assert.equal(finalBinding.last_success_commit,
      stepFailure.manager.getBinding(
        stepFailure.projectId, stepFailure.missionId
      ).baseCommit);
    void executed;
  } finally {
    await stepFailure.cleanup();
  }

  const amended = await createWorktreeFixture({
    name: 'remediation-f08-amended-head',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
    finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
  });
  try {
    await amended.executeRun(amended.taskByKey('A'));
    injectDeferredCommitFailure(amended.database, 'integration_commits');
    await expectCode(amended.integration.prepareFullIntegration({
      projectId: amended.projectId,
      missionId: amended.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-amend-after-failure'
    }), 'WORKTREE_RECOVERY_REQUIRED');
    const binding = one(amended, `SELECT id,workspace_id,current_commit
      FROM integration_bindings WHERE state='integrating'`);
    const workspace = amended.manager.getManagedById(
      binding.workspace_id, amended.projectId, amended.missionId
    );
    const beforeAmend = git(amended, workspace.path, 'rev-parse', 'HEAD');
    writeFileSync(path.join(workspace.path, 'src', 'a', 'late.txt'), 'late\n');
    git(amended, workspace.path, 'add', '--', 'src/a/late.txt');
    git(amended, workspace.path, 'commit', '--amend', '--no-edit');
    assert.notEqual(git(amended, workspace.path, 'rev-parse', 'HEAD'), beforeAmend);
    reopenFixture(amended, {
      stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
      finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
    });
    amended.database.exec(`
      DROP TRIGGER remediation_deferred_failure;
      DROP TABLE remediation_child;
      DROP TABLE remediation_fk;
    `);
    const result = await attempt(() =>
      amended.integration.prepareFullIntegration({
        projectId: amended.projectId,
        missionId: amended.missionId,
        actor: 'owner',
        idempotencyKey: 'f08-amend-after-failure'
      })
    );
    assert.equal(result.error, 'WORKTREE_RECOVERY_REQUIRED');
    assert.equal(one(amended,
      `SELECT count(*) n FROM integration_commits`).n, 0);
    assert.equal(one(amended, `SELECT state,current_commit
      FROM integration_bindings WHERE id=?`, binding.id).current_commit,
    binding.current_commit);
    assert.notEqual(result.value?.verified, true);
  } finally {
    await amended.cleanup();
  }

  const missingCheck = await createWorktreeFixture({
    name: 'remediation-f08-check-missing',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
    finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
  });
  try {
    await missingCheck.executeRun(missingCheck.taskByKey('A'));
    injectDeferredCommitFailure(
      missingCheck.database, 'integration_checks', "NEW.phase='step'"
    );
    const first = await attempt(() => missingCheck.integration.prepareFullIntegration({
      projectId: missingCheck.projectId,
      missionId: missingCheck.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-check-commit-failure'
    }));
    assert.ok(first.error);
    assert.equal(one(missingCheck,
      `SELECT count(*) n FROM integration_commits`).n, 1);
    assert.equal(one(missingCheck,
      `SELECT count(*) n FROM integration_checks WHERE phase='step'`).n, 0);
    reopenFixture(missingCheck, {
      stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
      finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
    });
    missingCheck.database.exec(`
      DROP TRIGGER remediation_deferred_failure;
      DROP TABLE remediation_child;
      DROP TABLE remediation_fk;
    `);
    const recovered = await missingCheck.integration.prepareFullIntegration({
      projectId: missingCheck.projectId,
      missionId: missingCheck.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-check-commit-failure'
    });
    assert.equal(recovered.state, 'completed');
    assert.equal(recovered.verified, true);
    assert.equal(one(missingCheck, `SELECT count(*) n FROM integration_checks
      WHERE phase='step' AND status='passed'`).n, 1);
    assert.equal(one(missingCheck, `SELECT count(*) n FROM integration_checks
      WHERE phase='final' AND status='passed'`).n, 1);
    assert.equal(one(missingCheck,
      `SELECT count(*) n FROM integration_commits`).n, 1);
  } finally {
    await missingCheck.cleanup();
  }

  const checkpoint = await createWorktreeFixture({
    name: 'remediation-f08-checkpoint',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
    finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
  });
  try {
    await checkpoint.executeRun(checkpoint.taskByKey('A'));
    checkpoint.database.exec(`CREATE TRIGGER block_checkpoint
      BEFORE UPDATE OF last_success_commit ON integration_bindings
      WHEN NEW.last_success_commit <> OLD.last_success_commit
      BEGIN SELECT RAISE(ABORT, 'checkpoint blocked'); END;`);
    const first = await attempt(() => checkpoint.integration.prepareFullIntegration({
      projectId: checkpoint.projectId,
      missionId: checkpoint.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-success-pointer'
    }));
    assert.ok(first.error);
    const binding = one(checkpoint, `SELECT id,base_commit,last_success_commit
      FROM integration_bindings WHERE state='integrating'`);
    assert.equal(binding.last_success_commit, binding.base_commit);
    assert.equal(one(checkpoint, `SELECT count(*) n FROM integration_checks
      WHERE phase='step' AND status='passed'`).n, 1);
    checkpoint.database.exec('DROP TRIGGER block_checkpoint');
    reopenFixture(checkpoint, {
      stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
      finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
    });
    const recovered = await checkpoint.integration.prepareFullIntegration({
      projectId: checkpoint.projectId,
      missionId: checkpoint.missionId,
      actor: 'owner',
      idempotencyKey: 'f08-success-pointer'
    });
    assert.equal(recovered.state, 'completed');
    assert.equal(recovered.verified, true);
    assert.equal(one(checkpoint, `SELECT count(*) n FROM integration_checks
      WHERE phase='step' AND status='passed'`).n, 1);
  } finally {
    await checkpoint.cleanup();
  }
  console.log('ok: R4-F08 mapping recovery rechecks content, runs missing checks and advances checkpoints once');
}

async function caseF09() {
  const noChecks = await createWorktreeFixture({
    name: 'remediation-f09-no-checks',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [], finalChecks: []
  });
  try {
    const executed = await noChecks.executeRun(noChecks.taskByKey('A'));
    const first = await noChecks.integration.prepareFullIntegration({
      projectId: noChecks.projectId,
      missionId: noChecks.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-no-checks'
    });
    assert.equal(first.state, 'pending_verification');
    assert.equal(first.verified, false);
    const markers = rows(noChecks, `SELECT phase,status,created_at,summary
      FROM integration_checks ORDER BY phase`);
    assert.ok(markers.some(row =>
      row.phase === 'step' && row.status === 'not_configured'
      && row.created_at && row.summary));
    assert.ok(markers.some(row =>
      row.phase === 'final' && row.status === 'not_configured'
      && row.created_at && row.summary));
    writeFileSync(
      path.join(executed.prepared.worktreePath, 'source-dirty.txt'), 'dirty\n'
    );
    const again = await noChecks.integration.prepareFullIntegration({
      projectId: noChecks.projectId,
      missionId: noChecks.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-no-checks'
    });
    assert.equal(again.replayed, true);
    assert.equal(again.integrationId, first.integrationId);
    await expectCode(noChecks.integration.prepareFullIntegration({
      projectId: noChecks.projectId,
      missionId: noChecks.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-new-key-dirty'
    }), 'WORKTREE_NOT_CLEAN');
    assert.equal(one(noChecks,
      `SELECT count(*) n FROM integration_commits`).n, 1);
  } finally {
    await noChecks.cleanup();
  }

  const missingStep = await createWorktreeFixture({
    name: 'remediation-f09-missing-step',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [],
    finalChecks: [check('final-pass', 'test', 'process.exit(0)')]
  });
  try {
    await missingStep.executeRun(missingStep.taskByKey('A'));
    const result = await missingStep.integration.prepareFullIntegration({
      projectId: missingStep.projectId,
      missionId: missingStep.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-missing-step'
    });
    assert.equal(result.state, 'pending_verification');
    assert.equal(result.verified, false);
    assert.equal(one(missingStep, `SELECT count(*) n FROM integration_checks
      WHERE phase='step' AND status='not_configured'`).n, 1);
    assert.equal(one(missingStep, `SELECT count(*) n FROM integration_checks
      WHERE phase='final' AND status='passed'`).n, 1);
  } finally {
    await missingStep.cleanup();
  }

  const missingFinal = await createWorktreeFixture({
    name: 'remediation-f09-missing-final',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
    finalChecks: []
  });
  try {
    await missingFinal.executeRun(missingFinal.taskByKey('A'));
    const result = await missingFinal.integration.prepareFullIntegration({
      projectId: missingFinal.projectId,
      missionId: missingFinal.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-missing-final'
    });
    assert.equal(result.state, 'pending_verification');
    assert.equal(result.verified, false);
    assert.equal(one(missingFinal, `SELECT count(*) n FROM integration_checks
      WHERE phase='step' AND status='passed'`).n, 1);
    assert.equal(one(missingFinal, `SELECT count(*) n FROM integration_checks
      WHERE phase='final' AND status='not_configured'`).n, 1);
  } finally {
    await missingFinal.cleanup();
  }

  const drift = await createWorktreeFixture({
    name: 'remediation-f09-final-drift',
    workstreams: current => [workstream(current, 'A')],
    finalChecks: [
      check('mutate', 'test',
        "require('fs').appendFileSync('src/a/output.txt','changed\\n')"),
      check('build', 'build', 'process.exit(0)'),
      check('lint', 'lint', 'process.exit(0)')
    ]
  });
  try {
    await drift.executeRun(drift.taskByKey('A'));
    await expectCode(drift.integration.prepareFullIntegration({
      projectId: drift.projectId,
      missionId: drift.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-final-check-drift'
    }), 'WORKTREE_NOT_CLEAN');
    const binding = one(drift, 'SELECT state,workspace_id FROM integration_bindings');
    assert.notEqual(binding.state, 'completed');
    assert.equal(one(drift, `SELECT count(*) n FROM integration_checks
      WHERE check_key='mutate'`).n, 0);
    const workspace = drift.manager.getManagedById(
      binding.workspace_id, drift.projectId, drift.missionId
    );
    assert.notEqual(git(drift, workspace.path, 'status', '--porcelain'), '');
  } finally {
    await drift.cleanup();
  }

  for (const failedKind of ['test', 'build', 'lint']) {
    const finalFailure = await createWorktreeFixture({
      name: `remediation-f09-final-${failedKind}`,
      workstreams: current => [workstream(current, 'A')],
      stepChecks: [check('step-pass', 'test', 'process.exit(0)')],
      finalChecks: ['test', 'build', 'lint'].map(kind => check(
        `final-${kind}`, kind,
        kind === failedKind ? 'process.exit(9)' : 'process.exit(0)'
      ))
    });
    try {
      await finalFailure.executeRun(finalFailure.taskByKey('A'));
      const result = await finalFailure.integration.prepareFullIntegration({
        projectId: finalFailure.projectId,
        missionId: finalFailure.missionId,
        actor: 'owner',
        idempotencyKey: `f09-final-failure-${failedKind}`
      });
      assert.equal(result.state, 'checks_failed');
      assert.equal(result.verified, false);
      const failed = one(finalFailure, `SELECT status,exit_code
        FROM integration_checks WHERE check_key=?`, `final-${failedKind}`);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.exit_code, 9);
    } finally {
      await finalFailure.cleanup();
    }
  }

  const complete = await createWorktreeFixture({
    name: 'remediation-f09-complete-checks',
    workstreams: current => [workstream(current, 'A')],
    stepChecks: [check('step-contract', 'contract',
      "process.exit(require('fs').existsSync('src/a/output.txt') ? 0 : 1)")],
    finalChecks: [
      check('test-output', 'test',
        "const s=require('fs').readFileSync('src/a/output.txt','utf8');"
        + "process.exit(s.includes('workstream A')?0:1)"),
      check('build-json', 'build',
        "const b=Buffer.from(JSON.stringify({ok:true}));"
        + "process.exit(JSON.parse(b).ok?0:1)"),
      check('lint-newline', 'lint',
        "const s=require('fs').readFileSync('src/a/output.txt','utf8');"
        + "process.exit(s.endsWith('\\n')?0:1)")
    ]
  });
  try {
    await complete.executeRun(complete.taskByKey('A'));
    const result = await complete.integration.prepareFullIntegration({
      projectId: complete.projectId,
      missionId: complete.missionId,
      actor: 'owner',
      idempotencyKey: 'f09-complete-checks'
    });
    assert.equal(result.state, 'completed');
    assert.equal(result.verified, true);
    assert.deepEqual(result.checks.map(item => item.status),
      ['passed', 'passed', 'passed']);
  } finally {
    await complete.cleanup();
  }
  console.log('ok: R4-F09 missing/not-configured checks stay pending and every check kind is independently verified');
}

async function caseF10() {
  const setup = await createWorktreeFixture({
    name: 'remediation-f10-diagnose',
    workstreams: current => [
      workstream(current, 'A'),
      workstream(current, 'B')
    ]
  });
  try {
    const first = await setup.createRun(setup.taskByKey('A'));
    const second = await setup.createRun(setup.taskByKey('B'));
    const preparedFirst = await setup.prepareRun(first);
    const preparedSecond = await setup.prepareRun(second);
    const partition = path.dirname(preparedFirst.worktreePath);
    assert.equal(path.dirname(preparedSecond.worktreePath), partition);
    const orphan = path.join(partition, 'r-orphan-remediation');
    mkdirSync(orphan, { recursive:true });
    const foreignPartition = path.join(
      setup.worktreeRoot, encodeWorktreeIdSegment('m', 'foreign-mission')
    );
    mkdirSync(path.join(foreignPartition, 'foreign-run'), { recursive:true });

    const legacyPath = path.join(setup.worktreeRoot, 'legacy-layout', 'run-old');
    mkdirSync(legacyPath, { recursive:true });
    const legacyRun = setup.repository.createAgentRunOnce({
      projectId: setup.projectId,
      missionId: setup.missionId,
      actor: 'owner',
      idempotencyKey: 'legacy-create',
      requestId: 'legacy-create-request',
      run: {
        id: 'legacy-layout-run',
        runType: 'integration',
        agentProfileId: setup.worker.id,
        expectedProfileVersion: setup.worker.version,
        logicalRunKey: 'integration:legacy-layout',
        workspaceMode: 'integration'
      }
    });
    setup.repository.bindRunWorkspace({
      projectId: setup.projectId,
      missionId: setup.missionId,
      runId: legacyRun.runId,
      expectedVersion: legacyRun.version,
      worktreePath: legacyPath,
      branch: 'legacy/layout',
      baseCommit: setup.mission.baseCommit,
      requestId: 'legacy-bind-request'
    });

    const diagnosis = await setup.recovery.diagnose(
      managerAction(setup, 'recovery-diagnose'),
      { missionId:setup.missionId }
    );
    const orphanDiagnostics = diagnosis.diagnostics.filter(item =>
      item.kind === 'orphan_workspace');
    assert.equal(orphanDiagnostics.length, 1);
    assert.equal(orphanDiagnostics[0].reason, 'directory_has_no_run_reference');
    assert.equal(orphanDiagnostics[0].resourceRef, digestJson(path.resolve(orphan)));
    assert.equal(existsSync(orphan), true);
    assert.equal(existsSync(foreignPartition), true);
    assert.equal(diagnosis.diagnostics.some(item =>
      item.resourceRef === digestJson(path.resolve(foreignPartition))), false);
  } finally {
    await setup.cleanup();
  }

  const parent = mkdtempSync(path.join(tmpdir(), 'minimap-remediation-cleanup-'));
  try {
    const owned = path.join(parent, 'owned');
    const outside = path.join(parent, 'outside');
    mkdirSync(owned, { recursive:true });
    mkdirSync(outside, { recursive:true });
    const sentinel = path.join(outside, 'sentinel.txt');
    writeFileSync(sentinel, 'must remain\n');
    symlinkSync(outside, path.join(owned, 'junction'), 'junction');
    removeTemporaryTree(owned);
    assert.equal(existsSync(owned), false);
    assert.equal(readFileSync(sentinel, 'utf8'), 'must remain\n');
  } finally {
    removeTemporaryTree(parent);
  }

  const originalError = console.error;
  const warnings = [];
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    for (let iteration = 0; iteration < 2; iteration += 1) {
      const fixture = await createWorktreeFixture({
        name: `remediation-f10-cleanup-${iteration}`,
        workstreams: current => [workstream(current, 'A')]
      });
      const run = await fixture.createRun(fixture.taskByKey('A'));
      const prepared = await fixture.prepareRun(run);
      const external = path.join(fixture.root, 'external-junction-target');
      mkdirSync(external, { recursive:true });
      writeFileSync(path.join(external, 'keep.txt'), 'outside\n');
      renameSync(prepared.worktreePath, `${prepared.worktreePath}-saved`);
      symlinkSync(external, prepared.worktreePath, 'junction');
      await fixture.cleanup();
      assert.equal(existsSync(fixture.root), false);
    }
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(warnings, []);
  console.log('ok: R4-F10 ownership diagnosis avoids false/cross-Mission orphans and fixture cleanup leaves no residue');
}

const cases = [
  ['R4-F01', caseF01],
  ['R4-F02', caseF02],
  ['R4-F03', caseF03],
  ['R4-F04', caseF04],
  ['R4-F05', caseF05],
  ['R4-F06', caseF06],
  ['R4-F07', caseF07],
  ['R4-F08', caseF08],
  ['R4-F09', caseF09],
  ['R4-F10', caseF10]
];

let executed = 0;
let failed = 0;
for (const [id, runCase] of cases) {
  if (selected.size && !selected.has(id)) continue;
  executed += 1;
  try {
    await runCase();
  } catch (error) {
    failed += 1;
    console.error(`${id} FAIL`, error?.code || error?.name || 'ERROR',
      error?.message || String(error));
    if (error?.stack) console.error(error.stack.split('\n').slice(1, 6).join('\n'));
  }
}
console.log(JSON.stringify({ executed, failed }));
if (!executed || failed) process.exitCode = 1;
