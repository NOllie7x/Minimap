import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync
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
  createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import { createMissionRunLauncher } from '../server/mission-run-launcher.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { createMissionRunRecoveryService } from '../server/mission-run-recovery.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
import { createIntegrationManager } from '../server/integration-manager.js';
import { createTrustedGitRuntime } from '../server/git-runtime.js';
import {
  baseBudget, baseCapabilities, basePermission, completeSupportedStatuses,
  createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';
import { createFixtureMetrics } from './fixture-metrics.mjs';
import { resolveTestGitExecutable } from './test-git-executable.mjs';

export const FIXTURE_NOW = '2026-12-27T12:00:00.000Z';

const repositoryTemplates = new Map();
let fixtureTemplateRoot = null;
let fixtureDatabaseTemplate = null;

function templatesEnabled() {
  return process.env.MINIMAP_TEST_TEMPLATE_CACHE !== '0';
}

function ensureTemplateRoot() {
  if (fixtureTemplateRoot) return fixtureTemplateRoot;
  fixtureTemplateRoot = mkdtempSync(path.join(tmpdir(), 'minimap-fixture-templates-'));
  process.once('exit', () => {
    try { removeTemporaryTree(fixtureTemplateRoot); } catch { /* OS test temp cleanup */ }
  });
  return fixtureTemplateRoot;
}

function repositoryTemplate(gitExecutable, metrics) {
  const key = `${process.platform}:${path.resolve(gitExecutable)}`;
  const cached = repositoryTemplates.get(key);
  if (cached) {
    metrics.count('template_cache', 'repository_hit');
    return cached;
  }
  metrics.count('template_cache', 'repository_miss');
  const root = ensureTemplateRoot();
  const initialized = initializeRepository(
    root,
    gitExecutable,
    `repository-${process.pid}`,
    { metrics }
  );
  repositoryTemplates.set(key, initialized);
  return initialized;
}

function databaseTemplate(metrics) {
  if (fixtureDatabaseTemplate) {
    metrics.count('template_cache', 'database_hit');
    return fixtureDatabaseTemplate;
  }
  metrics.count('template_cache', 'database_miss');
  const root = ensureTemplateRoot();
  const templateDirectory = path.join(root, 'database');
  mkdirSync(templateDirectory, { recursive: true });
  const file = path.join(templateDirectory, 'minimap.db');
  const database = metrics.measureSync('sqlite', 'template_open', () =>
    new DatabaseSync(file));
  try {
    metrics.measureSync('sqlite', 'template_pragmas', () =>
      database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;'));
    const schema = metrics.measureSync('filesystem', 'template_read_schema', () =>
      readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    metrics.measureSync('sqlite', 'template_apply_schema', () =>
      database.exec(schema));
    metrics.measureSync('migrations', 'template_run_migrations', () =>
      runMigrations(database, { through: 12 }));
    database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  } finally {
    database.close();
  }
  fixtureDatabaseTemplate = { file };
  return fixtureDatabaseTemplate;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function resolveGitExecutable() {
  return resolveTestGitExecutable();
}

export function gitRun(gitExecutable, args, cwd, {
  allowFailure = false, env = null, input = null, metrics = null
} = {}) {
  const run = () => spawnSync(gitExecutable, args, {
      cwd,
      input,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR || process.env.SystemRoot,
        PATH: `${path.dirname(gitExecutable)}${path.delimiter}`
          + path.join(process.env.SystemRoot || '', 'System32'),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        LANG: 'C',
        LC_ALL: 'C',
        ...(env || {})
      }
    });
  const operation = args[0] === '-c' ? (args[2] || args[0])
    : args.find(item => !item.startsWith('-')) || args[0] || 'unknown';
  const result = metrics
    ? metrics.measureSync('fixture_git', operation, run)
    : run();
  if (!allowFailure && result.status !== 0) {
    const detail = result.error
      ? `${result.error.code || 'SPAWN_ERROR'}: ${result.error.message}`
      : result.stderr || result.stdout || `status=${result.status} signal=${result.signal || 'none'}`;
    throw new Error(
      `git ${args.join(' ')} failed: ${detail}; executable=${gitExecutable}; cwd=${cwd}`
    );
  }
  return result;
}

export function removeTemporaryTree(directory) {
  if (!existsSync(directory)) return;
  const stack = [directory];
  const entries = [];
  const links = [];
  while (stack.length) {
    const current = stack.pop();
    let info;
    try { info = lstatSync(current); } catch { continue; }
    if (info.isSymbolicLink()) {
      links.push(current);
      continue;
    }
    entries.push(current);
    if (!info.isDirectory()) continue;
    for (const name of readdirSync(current)) stack.push(path.join(current, name));
  }
  for (const entry of entries.reverse()) {
    try { chmodSync(entry, 0o777); } catch { /* temporary test data only */ }
  }
  for (const link of links.reverse()) {
    let targetIsDirectory = false;
    try { targetIsDirectory = readdirSync(link) !== null; }
    catch { targetIsDirectory = false; }
    let removed = false;
    for (let attempt = 0; attempt < 10 && !removed; attempt += 1) {
      try {
        if (targetIsDirectory) rmdirSync(link);
        else unlinkSync(link);
        removed = true;
      } catch (error) {
        if (error?.code === 'ENOENT') {
          removed = true;
          break;
        }
        if (!['EBUSY','EPERM','ENOTEMPTY'].includes(error?.code)
            || attempt === 9) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  }
  rmSync(directory, {
    recursive: true, force: true, maxRetries: 20, retryDelay: 100
  });
}

export function initializeRepository(ROOT, gitExecutable, name, {
  branch = 'main', feature = false, metrics = null
} = {}) {
  const repositoryPath = path.join(ROOT, name);
  const fileOperation = (operation, task) => metrics
    ? metrics.measureSync('filesystem', operation, task)
    : task();
  fileOperation('repository_mkdir', () =>
    mkdirSync(repositoryPath, { recursive: true }));
  gitRun(gitExecutable, ['init', '-b', branch], repositoryPath, { metrics });
  gitRun(gitExecutable, ['config', 'user.name', 'Minimap Test'], repositoryPath, { metrics });
  gitRun(gitExecutable, ['config', 'user.email', 'minimap@example.invalid'], repositoryPath, { metrics });
  fileOperation('repository_seed_write', () => {
    writeFileSync(path.join(repositoryPath, 'README.md'), '# Worktree fixture\n', 'utf8');
    mkdirSync(path.join(repositoryPath, 'src'), { recursive: true });
    writeFileSync(path.join(repositoryPath, 'src', '.keep'), '', 'utf8');
  });
  gitRun(gitExecutable, ['add', '--', 'README.md', 'src/.keep'], repositoryPath, { metrics });
  gitRun(gitExecutable, ['commit', '-m', 'base'], repositoryPath, { metrics });
  const head = gitRun(gitExecutable, ['rev-parse', 'HEAD'], repositoryPath, { metrics }).stdout.trim();
  gitRun(gitExecutable,
    ['update-ref', 'refs/remotes/origin/main', head], repositoryPath, { metrics });
  gitRun(gitExecutable,
    ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'],
    repositoryPath, { metrics });
  if (feature) gitRun(gitExecutable, ['switch', '-c', 'feature'], repositoryPath, { metrics });
  return { repositoryPath, head };
}

export function planV2(setup, workstreams, overrides = {}) {
  return {
    schema_version: 2,
    goal: setup.mission.goal,
    acceptance_criteria: ['fixture output exists and is committed'],
    assumptions: ['deterministic local Git fixture'],
    workstreams,
    integration_strategy: { mode: 'topological' },
    integration_order: workstreams.map(item => item.key),
    interfaces: [],
    shared_files: [],
    risks: [],
    open_questions: [],
    max_parallel: Math.max(1, Math.min(3, workstreams.length)),
    planning: {
      revision: 0,
      planner_profile_id: setup.planner.id,
      proposal_id: `proposal-${setup.name}`
    },
    ...overrides
  };
}

export function workstream(setup, key, overrides = {}) {
  const lower = key.toLowerCase();
  return {
    key,
    title: `Workstream ${key}`,
    goal: `Deliver ${key}`,
    agent_profile_id: setup.worker.id,
    role: 'developer',
    required: true,
    inputs: [`fixture-input-${key}`],
    depends_on: [],
    parallelizable: true,
    read_only_scope: [`src/${lower}/**`],
    write_scope: [`src/${lower}/**`],
    acceptance_tests: [`test-${key}`],
    expected_artifacts: [`src/${lower}/output.txt`],
    budget: {
      tokens: 1000, cost_micros: 1000,
      wall_time_seconds: 60, turns: 20
    },
    failure_strategy: 'retry_then_block',
    tools: ['read_file', 'write_file', 'run_tests', 'create_artifact'],
    runtime_requirements: {},
    interface_contracts: [],
    shared_files: [],
    ...overrides
  };
}

function trustedAction(setup, action, {
  actor = 'owner', role = 'manager'
} = {}) {
  return createTrustedMissionRunContext({
    actor,
    projectId: setup.projectId,
    missionId: setup.mission.id,
    role,
    actions: [action]
  });
}

export function localCommitAdapter({
  gitExecutable,
  database,
  projectId,
  missionId,
  repositoryPath,
  pathKeyByWorkstream = {},
  failRunIds = new Set(),
  mutatePath = null,
  afterCommit = null,
  barrier = null,
  preflight = null,
  metrics = null
}) {
  const identity = fixtureIdentity();
  const counter = {
    calls: 0, observations: [], failRunIds, mutatePath, afterCommit
  };
  return {
    counter,
    adapter: {
      identity,
      requiredTools: ['read_file', 'write_file', 'run_tests', 'create_artifact'],
      ...(preflight ? {
        async preflight(context) {
          await preflight(context);
        }
      } : {}),
      enforcement: {
        workspaceContainment: true,
        environmentWhitelist: true,
        outputLimit: true,
        cancellation: true,
        commandPolicy: true,
        networkDenial: true,
        subagentBounds: true,
        budgetEnforcement: true
      },
      async execute(context) {
        counter.calls += 1;
        const runRow = database.prepare(`SELECT task_id FROM agent_runs
          WHERE project_id=? AND mission_id=? AND id=?`).get(
          projectId, missionId, context.runId
        );
        const taskRow = database.prepare(`SELECT workstream_key,source_plan_id
          FROM tasks WHERE project_id=? AND mission_id=? AND id=?`).get(
          projectId, missionId, runRow.task_id
        );
        const key = taskRow.workstream_key;
        const lower = pathKeyByWorkstream[key] || key.toLowerCase();
        const childScript = `
          const {spawnSync}=require('node:child_process');
          const {performance}=require('node:perf_hooks');
          const git=process.env.MINIMAP_TEST_GIT;
          const run=(args)=>{
            const started=performance.now();
            const result=spawnSync(git,args,{cwd:process.cwd(),encoding:'utf8'});
            return {...result,git_ms:performance.now()-started,git_operation:args[0]};
          };
          const top=run(['rev-parse','--show-toplevel']);
          const head=run(['rev-parse','HEAD']);
          const branch=run(['branch','--show-current']);
          process.stdout.write(JSON.stringify({
            cwd:process.cwd(),top:top.stdout.trim(),head:head.stdout.trim(),branch:branch.stdout.trim(),
            git_timings:[top,head,branch].map(item=>({
              operation:item.git_operation,duration_ms:item.git_ms,status:item.status
            }))
          }));
        `.replace(/\n\s*/g, '');
        const observed = spawnSync(process.execPath, ['-e', childScript], {
          cwd: context.workspacePath,
          encoding: 'utf8',
          windowsHide: true,
          env: {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR || process.env.SystemRoot,
            PATH: process.env.PATH,
            MINIMAP_TEST_GIT: gitExecutable
          }
        });
        if (observed.status !== 0) {
          throw new Error(`cwd probe failed: ${observed.stderr}`);
        }
        const cwdProbe = JSON.parse(observed.stdout);
        for (const timing of cwdProbe.git_timings || []) {
          metrics?.recordElapsed('fixture_git', timing.operation, timing.duration_ms, {
            source: 'adapter_probe_child',
            status: timing.status
          });
        }
        counter.observations.push({ runId: context.runId, cwdProbe });
        await context.onStarted({
          runtimeSessionId: `session-${context.runId}`,
          processId: null
        });
        if (barrier) {
          await barrier({ context, key, runId: context.runId });
        }
        if (failRunIds.has(context.runId)) {
          return {
            runId: context.runId,
            runtimeSessionId: `session-${context.runId}`,
            processId: null,
            processStatus: 'exited',
            exitCode: 1,
            exitSignal: null,
            logRef: `logs/${context.runId}.log`,
            events: [],
            usage: null,
            error: {
              code: 'RATE_LIMITED',
              message: 'fixture rate limit for retry',
              details: {}
            },
            verification: { status: 'pending', passed: false, independent: false }
          };
        }
        const relative = `src/${lower}/output.txt`;
        const target = path.join(context.workspacePath, ...relative.split('/'));
        const bytes = Buffer.from(`workstream ${key} run ${context.runId}\n`, 'utf8');
        const writeTarget = () => {
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, bytes);
        };
        if (metrics) metrics.measureSync('filesystem', 'adapter_write_target', writeTarget);
        else writeTarget();
        try {
          if (mutatePath) {
            await mutatePath({
              context, key, target, relative, gitExecutable, repositoryPath
            });
          }
          if (!existsSync(target)) {
            throw new Error(`fixture target missing after mutation: ${relative}`);
          }
          gitRun(
            gitExecutable,
            ['add', '--', relative],
            context.workspacePath,
            { metrics }
          );
          gitRun(gitExecutable, [
            '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
            'commit', '-m', `implement ${key} for ${context.runId}`
          ], context.workspacePath, { metrics });
        } catch (error) {
          counter.lastError = {
            code: error?.code ?? null,
            message: error?.message ?? String(error),
            details: error?.details ?? null
          };
          throw error;
        }
        if (afterCommit) {
          await afterCommit({
            context, key, target, relative,
            gitExecutable, repositoryPath
          });
        }
        const committedBytes = Buffer.from(
          readFileSync(target)
        );
        try {
          await context.createArtifact({
            id: `artifact-${context.runId}`,
            artifactType: 'implementation',
            name: relative,
            storageKind: 'relative_path',
            storageRef: relative,
            checksum: createHash('sha256').update(committedBytes).digest('hex'),
            sizeBytes: committedBytes.length,
            mimeType: 'text/plain',
            metadata: { fixture: true }
          });
        } catch (error) {
          counter.lastError = {
            code: error?.code ?? null,
            message: error?.message ?? String(error),
            details: error?.details ?? null
          };
          throw error;
        }
        return {
          runId: context.runId,
          runtimeSessionId: `session-${context.runId}`,
          processId: null,
          processStatus: 'exited',
          exitCode: 0,
          exitSignal: null,
          logRef: `logs/${context.runId}.log`,
          events: [],
          usage: null,
          error: null,
          verification: { status: 'pending', passed: false, independent: false }
        };
      }
    }
  };
}

export function deterministicVerifier() {
  return {
    id: 'worktree-fixture-verifier',
    async verify(context) {
      const checks = [];
      const failed = [];
      for (const artifact of context.artifacts) {
        const target = path.join(
          context.workspacePath, ...artifact.storageRef.split('/')
        );
        const observed = existsSync(target)
          ? createHash('sha256').update(readFileSync(target)).digest('hex')
          : null;
        const passed = observed === artifact.checksum;
        checks.push({
          artifactId: artifact.id,
          passed,
          checksum: artifact.checksum,
          observedChecksum: observed
        });
        if (!passed) failed.push(artifact.id);
      }
      const acceptance = context.requiredAcceptance.map((test, index) => ({
        test,
        passed: failed.length === 0,
        evidenceDigest: sha256(JSON.stringify({
          runId: context.run.id,
          test,
          index,
          artifacts: context.artifacts.map(item => item.id),
          exitEventId: context.exit.eventId
        }))
      }));
      return {
        outcome: failed.length ? 'failed' : 'passed',
        artifactChecks: checks,
        workspace: {
          available: true,
          accepted: failed.length === 0,
          snapshotDigest: sha256(JSON.stringify({
            runId: context.run.id,
            workspacePath: context.workspacePath,
            artifacts: context.artifacts.map(item =>
              [item.id, item.checksum])
          })),
          headCommit: null,
          branch: null,
          clean: failed.length === 0,
          modifiedCount: failed.length,
          untrackedCount: 0
        },
        acceptance,
        ...(failed.length ? { failureReason: 'artifact mismatch' } : {})
      };
    }
  };
}

export async function createWorktreeFixture({
  name,
  root = null,
  clock: suppliedClock = null,
  gitExecutable = resolveGitExecutable(),
  planBuilder = null,
  workstreams = null,
  stepChecks = null,
  finalChecks = null,
  integrationBeforeApply = null,
  verifier = null,
  adapterOptions = {},
  rateLimitPolicy = {},
  workerPermissionOverrides = null,
  workerExecutionPolicy = {},
  missionBudget = null
} = {}) {
  const metrics = createFixtureMetrics({ label: `worktree:${name}` });
  const tempRoot = root || mkdtempSync(path.join(tmpdir(), `minimap-${name}-`));
  const ownedRoot = root === null;
  const dataDir = path.join(tempRoot, 'data');
  const worktreeRoot = path.join(tempRoot, 'managed');
  metrics.measureSync('filesystem', 'fixture_directories', () => {
    mkdirSync(dataDir, { recursive: true });
  });
  const useTemplates = templatesEnabled();
  metrics.count('fixture', 'repository_create');
  let repoInfo;
  if (useTemplates) {
    const template = repositoryTemplate(gitExecutable, metrics);
    const repositoryPath = path.join(tempRoot, 'repo');
    metrics.measureSync('filesystem', 'copy_repository_template', () =>
      cpSync(template.repositoryPath, repositoryPath, {
        recursive: true,
        force: false,
        errorOnExist: true,
        preserveTimestamps: true
      }));
    repoInfo = { repositoryPath, head: template.head };
  } else {
    repoInfo = initializeRepository(tempRoot, gitExecutable, 'repo', { metrics });
  }
  const databaseFile = path.join(dataDir, 'minimap.db');
  let database;
  if (useTemplates) {
    const template = databaseTemplate(metrics);
    metrics.measureSync('filesystem', 'copy_database_template', () =>
      copyFileSync(template.file, databaseFile));
    database = metrics.measureSync('sqlite', 'open', () =>
      new DatabaseSync(databaseFile));
    metrics.measureSync('sqlite', 'pragmas', () =>
      database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;'));
  } else {
    database = metrics.measureSync('sqlite', 'open', () =>
      new DatabaseSync(databaseFile));
    metrics.measureSync('sqlite', 'pragmas', () =>
      database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;'));
    const schema = metrics.measureSync('filesystem', 'read_schema', () =>
      readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    metrics.measureSync('sqlite', 'apply_schema', () => database.exec(schema));
    metrics.measureSync('migrations', 'run_migrations', () =>
      runMigrations(database, { through: 12 }));
  }
  const clock = suppliedClock || (() => new Date(FIXTURE_NOW));
  const clockIso = () => {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error('fixture clock is invalid');
    return date.toISOString();
  };
  const identity = fixtureIdentity();
  const runtimeMatrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const repository = createRepository({ database, clock, runtimeMatrix });
  const projectId = `prj_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const prefix = `F${sha256(projectId).slice(0, 5).toUpperCase()}`;
  const missionId = `${projectId}_mission`;
  database.prepare(`INSERT INTO projects(
    id,prefix,title,visibility,owner,created_at
  ) VALUES (?,?,?,'shared','owner',?)`).run(
    projectId,prefix,`Worktree fixture ${name}`,FIXTURE_NOW
  );
  database.prepare(`INSERT INTO memberships(
    id,project_id,subject_id,role,status,created_at
  ) VALUES (?,?,?,'manager','active',?)`).run(
    `${projectId}_owner`,projectId,'owner',FIXTURE_NOW
  );
  database.prepare(`INSERT INTO memberships(
    id,project_id,subject_id,role,status,created_at
  ) VALUES (?,?,?,'writer','active',?)`).run(
    `${projectId}_worker_member`,projectId,'worker',FIXTURE_NOW
  );
  repository.createProjectCharterVersion({
    projectId,
    expectedCurrentVersion: null,
    schemaVersion: 1,
    charter: { goal: 'Worktree fixture' },
    createdBy: 'owner'
  });
  const planner = repository.createAgentProfile({
    id: `${projectId}_planner`,
    projectId,
    name: 'Fixture Planner',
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
  const worker = repository.createAgentProfile({
    id: `${projectId}_worker`,
    projectId,
    name: 'Fixture Worker',
    role: 'developer',
    provider: identity.provider,
    executorType: identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'medium',
    capabilities: baseCapabilities(identity, {
      executionPolicy: {
        ...baseCapabilities(identity).execution_policy,
        max_retries: 1,
        ...workerExecutionPolicy
      }
    }),
    permissionScope: basePermission({
      tools: ['read_file', 'write_file', 'run_tests', 'create_artifact'],
      read: ['src/**'],
      write: ['src/**'],
      ...(workerPermissionOverrides || {})
    }),
    budget: baseBudget({
      tokens: 20000, cost_micros: 20000,
      wall_time_seconds: 300, turns: 100
    })
  });
  const mission = repository.createMission({
    id: missionId,
    projectId,
    charterVersion: 1,
    goal: `Worktree fixture ${name}`,
    workspaceRoot: repoInfo.repositoryPath,
    baseCommit: repoInfo.head,
    leadAgentId: planner.id,
    concurrencyLimit: 3,
    budget: missionBudget || {
      tokens: 100000, cost_micros: 100000,
      wall_time_seconds: 1800, turns: 500
    },
    createdBy: 'owner'
  });

  const projectRepositoryAuthorizer = ({
    projectId: requestedProjectId, repositoryPath
  }) => ({
    allowed: requestedProjectId === projectId
      && typeof repositoryPath === 'string'
      && path.relative(
        process.platform === 'win32' ? path.resolve(tempRoot).toLowerCase()
          : path.resolve(tempRoot),
        process.platform === 'win32' ? path.resolve(repositoryPath).toLowerCase()
          : path.resolve(repositoryPath)
      ) !== '..'
      && !path.relative(
        process.platform === 'win32' ? path.resolve(tempRoot).toLowerCase()
          : path.resolve(tempRoot),
        process.platform === 'win32' ? path.resolve(repositoryPath).toLowerCase()
          : path.resolve(repositoryPath)
      ).startsWith(`..${path.sep}`),
    configuredPath: path.resolve(repositoryPath)
  });
  const observedGitRuntime = metrics.enabled
    ? metrics.wrapGitRuntime(createTrustedGitRuntime({ gitExecutable }), 'manager_git')
    : null;
  const manager = createWorktreeManager({
    database,
    repository,
    gitExecutable,
    dataDir,
    worktreeRoot,
    projectRepositoryAuthorizer,
    reservedPaths: [
      databaseFile,
      path.join(dataDir, 'credentials'),
      path.join(dataDir, 'backups')
    ],
    minFreeBytes: 1n,
    minFreePercent: 0,
    clock,
    ...(observedGitRuntime ? { runtime: observedGitRuntime } : {})
  });
  const defaultTrustedCheck = {
    key: 'fixture-src-check',
    kind: 'test',
    label: 'fixture source check',
    executable: process.execPath,
    args: ['-e', `
      const fs=require('node:fs');
      if(!fs.existsSync('src')) process.exit(1);
    `.replace(/\n\s*/g, '')],
    timeoutMs: 15000
  };
  const integration = createIntegrationManager({
    database,
    repository,
    runtimeMatrix,
    worktreeManager: manager,
    stepChecks: stepChecks === null ? [defaultTrustedCheck] : stepChecks,
    finalChecks: finalChecks === null ? [
      { ...defaultTrustedCheck, key: 'fixture-test', kind: 'test' },
      { ...defaultTrustedCheck, key: 'fixture-build', kind: 'build' },
      { ...defaultTrustedCheck, key: 'fixture-lint', kind: 'lint' }
    ] : finalChecks,
    beforeApply: integrationBeforeApply,
    clock
  });
  const local = localCommitAdapter({
    gitExecutable,
    database,
    projectId,
    missionId,
    repositoryPath: repoInfo.repositoryPath,
    metrics,
    ...adapterOptions
  });
  const governance = createMissionGovernanceService({
    repository,
    runtimeMatrix,
    worktreeManager: manager,
    clock
  });
  const missionContext = createTrustedMissionContext({
    actor: 'owner', projectId, role: 'manager'
  });
  const setup = {
    name, root: tempRoot, ownedRoot, owned: ownedRoot,
    dataDir, worktreeRoot, databaseFile, database, repository,
    metrics,
    projectId, prefix, missionId, mission, planner, worker,
    runtimeMatrix, identity, clock, gitExecutable,
    projectRepositoryAuthorizer,
    manager, integration, governance, missionContext,
    adapter: local.adapter, adapterCounter: local.counter
  };
  const launcher = createMissionRunLauncher({
    repository,
    runtimeMatrix,
    adapters: [local.adapter],
    worktreeManager: manager,
    integrationManager: integration,
    currentTime: clockIso,
    rateLimitPolicy
  });
  const lifecycle = createMissionRunLifecycleService({
    repository,
    runtimeMatrix,
    launcher,
    verifier: verifier || deterministicVerifier(),
    worktreeManager: manager,
    integrationManager: integration,
    clock
  });
  setup.launcher = launcher;
  setup.lifecycle = lifecycle;
  setup.recovery = createMissionRunRecoveryService({
    repository,
    runtimeMatrix,
    worktreeManager: manager,
    managedRoots: [worktreeRoot],
    hostIdentity: 'fixture-host',
    clock
  });

  await governance.startPlanning(missionContext, {
    missionId,
    idempotencyKey: `${name}-start-planning`,
    reason: 'fixture start'
  });
  const streams = typeof workstreams === 'function'
    ? workstreams(setup)
    : workstreams || [
      workstream(setup, 'A'),
      workstream(setup, 'B', { depends_on: ['A'] })
    ];
  const plan = planBuilder
    ? planBuilder(setup, streams)
    : planV2(setup, streams);
  const submitted = governance.submitPlanDraft(missionContext, {
    missionId,
    schemaVersion: 2,
    plan,
    expectedLatestVersion: null,
    idempotencyKey: `${name}-submit-plan`
  });
  if (submitted.plan.status !== 'valid') {
    throw new Error(`Fixture plan invalid: ${(submitted.validation?.errors
      || submitted.plan?.validation?.errors || [])
      .map(item => item.code).join(',')}`);
  }
  const requested = governance.requestPlanApproval(missionContext, {
    missionId,
    idempotencyKey: `${name}-request-approval`,
    planId: submitted.plan.id,
    expectedPlanVersion: submitted.plan.version,
    expectedPlanHash: submitted.plan.planHash,
    title: 'Approve fixture plan',
    question: 'Approve exact fixture plan?',
    context: { fixture: true },
    options: ['approve', 'reject'],
    riskLevel: 'low',
    expiresAt: '2099-01-01T00:00:00.000Z'
  });
  const approved = await governance.resolvePlanApproval(missionContext, {
    missionId,
    idempotencyKey: `${name}-approve-plan`,
    decisionId: requested.decision.id,
    expectedPlanId: submitted.plan.id,
    expectedPlanVersion: submitted.plan.version,
    expectedPlanHash: submitted.plan.planHash,
    expectedCurrentApprovedPlanId: null,
    outcome: 'approved',
    resolution: { reason: 'fixture approval' }
  });
  setup.plan = submitted.plan;
  setup.approved = approved;
  setup.tasks = repository.listMissionTasks(projectId, missionId);
  setup.taskByKey = key => setup.tasks.find(task =>
    task.workstreamKey === key) || null;

  setup.createRun = async task => {
    const createKey = `${name}-create-${task.workstreamKey}-${randomToken()}`;
    const created = lifecycle.createExecutionRun(trustedAction(setup, 'create-run'), {
      missionId, taskId: task.id, idempotencyKey: createKey
    });
    return { ...created, createKey };
  };
  setup.prepareRun = async (run, suffix = randomToken()) => {
    return await lifecycle.prepareExecutionWorkspace(
      trustedAction(setup, 'bind-workspace'), {
        missionId, runId: run.runId, expectedVersion: run.version,
        idempotencyKey: `${name}-prepare-${run.runId}-${suffix}`
      }
    );
  };
  setup.enqueueRun = async (run, version) => {
    return await lifecycle.enqueueExecutionRun(
      trustedAction(setup, 'enqueue-run'), {
        missionId, runId: run.runId, expectedVersion: version,
        idempotencyKey: `${name}-enqueue-${run.runId}-${randomToken()}`
      }
    );
  };
  setup.claimRun = async (run, actor = 'worker') => {
    return await lifecycle.claimExecutionRun(
      trustedAction(setup, 'claim-run', { actor, role: 'worker' }), {
        missionId, runId: run.runId, ttlSeconds: 300,
        idempotencyKey: `${name}-claim-${run.runId}-${randomToken()}`
      }
    );
  };
  setup.launchRun = async (run, generation, actor = 'worker') => {
    return await launcher.launch(
      trustedAction(setup, 'launch', { actor, role: 'worker' }), {
        runId: run.runId, expectedGeneration: generation,
        idempotencyKey: `${name}-launch-${run.runId}-${randomToken()}`
      }
    );
  };
  setup.verifyRun = async (run, generation, attempt = 1) => {
    return await lifecycle.verifyRun(
      trustedAction(setup, 'verify-run'), {
        missionId, runId: run.runId, expectedGeneration: generation,
        expectedAttempt: attempt,
        verificationId: `${name}-verify-${run.runId}-${randomToken()}`,
        idempotencyKey: `${name}-verify-${run.runId}-${randomToken()}`
      }
    );
  };
  setup.executeRun = async (task, { verify = true } = {}) => {
    const created = await setup.createRun(task);
    const prepared = await setup.prepareRun(created);
    const queued = await setup.enqueueRun(
      { runId: created.runId }, prepared.version
    );
    const claimed = await setup.claimRun(created);
    const launched = await setup.launchRun(created, claimed.generation);
    let verified = null;
    if (verify && launched.runState === 'blocked') {
      verified = await setup.verifyRun(created, claimed.generation, created.attempt);
    }
    return { created, prepared, queued, claimed, launched, verified };
  };
  setup.cleanup = async () => {
    await metrics.measureAsync('cleanup', 'fixture_cleanup', async () => {
      for (const connection of new Set([database, setup.database])) {
        try { connection?.close(); } catch { /* already closed */ }
      }
      if (setup.owned) {
        // Let pending child-process and SQLite close completions release their
        // Windows directory handles before removing this fixture-owned tree.
        await new Promise(resolve => setTimeout(resolve, 50));
        try {
          removeTemporaryTree(tempRoot);
          if (existsSync(tempRoot)) {
            throw new Error(`fixture directory remains after cleanup: ${tempRoot}`);
          }
        } catch (error) {
          console.error(`fixture cleanup warning: ${error.message}`);
        }
      }
    });
    metrics.emit({ fixture: name });
  };
  return setup;
}

let tokenCounter = 0;
function randomToken() {
  tokenCounter += 1;
  return `${tokenCounter}-${sha256(`${process.pid}-${Date.now()}-${tokenCounter}`).slice(0, 8)}`;
}

export function managerAction(setup, action, role = 'manager') {
  return trustedAction(setup, action, { role });
}

export function workerAction(setup, action) {
  return trustedAction(setup, action, { actor: 'worker', role: 'worker' });
}
