import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { runMigrations } from '../server/migrations.js';
import { createRepository } from '../server/repository.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
import {
  createMissionGovernanceService, createTrustedMissionContext, MISSION_TRANSITIONS
} from '../server/mission-governance-service.js';
import { runtimeMatrix as productionRuntimeMatrix } from '../server/runtime-catalog.js';
import { pathMatchesScopes } from '../server/security-policy.js';
import {
  baseBudget, baseCapabilities, basePermission, completeSupportedStatuses,
  createFixtureRuntimeMatrix, disabledSubagentPolicy, fixtureIdentity
} from './runtime-integration-fixture.mjs';

const ROOT = isMainThread ? mkdtempSync(path.join(tmpdir(), 'minimap-mission-governance-')) : null;
let setupCounter = 0;

function testGitExecutable() {
  if (process.env.MINIMAP_GIT_EXECUTABLE) {
    return path.resolve(process.env.MINIMAP_GIT_EXECUTABLE);
  }
  const lookup = process.platform === 'win32'
    ? spawnSync('where.exe', ['git.exe'], { encoding: 'utf8' })
    : spawnSync('which', ['git'], { encoding: 'utf8' });
  const found = String(lookup.stdout || '').split(/\r?\n/).find(Boolean)?.trim();
  if (!found) throw new Error('HTTP Worktree tests require Git');
  return path.resolve(found);
}

const TEST_GIT = testGitExecutable();

function runTestGit(args, cwd) {
  const result = spawnSync(TEST_GIT, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15000
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function initializeHttpRepository(directory) {
  const repositoryPath = path.join(directory, 'repository');
  mkdirSync(repositoryPath, { recursive: true });
  runTestGit(['init', '-b', 'main'], repositoryPath);
  runTestGit(['config', 'user.name', 'Minimap Test'], repositoryPath);
  runTestGit(['config', 'user.email', 'minimap@example.invalid'], repositoryPath);
  writeFileSync(path.join(repositoryPath, 'README.md'), '# HTTP fixture\n', 'utf8');
  runTestGit(['add', '--', 'README.md'], repositoryPath);
  runTestGit(['commit', '-m', 'base'], repositoryPath);
  return {
    repositoryPath,
    head: runTestGit(['rev-parse', 'HEAD'], repositoryPath)
  };
}

async function seedHttpGitBinding(setup, directory, repositoryPath, head) {
  setup.database.prepare(
    'UPDATE missions SET workspace_root=?, base_commit=? WHERE id=? AND project_id=?'
  ).run(repositoryPath, head, setup.mission.id, setup.projectId);
  runMigrations(setup.database, { through: 12 });
  const manager = createWorktreeManager({
    database: setup.database,
    repository: setup.repository,
    gitExecutable: TEST_GIT,
    dataDir: directory,
    worktreeRoot: path.join(directory, 'worktrees'),
    projectRepositoryAuthorizer: ({
      projectId, repositoryPath: requestedPath
    }) => ({
      allowed: projectId === setup.projectId
        && path.resolve(requestedPath).toLowerCase()
          === path.resolve(repositoryPath).toLowerCase(),
      configuredPath: repositoryPath
    }),
    reservedPaths: [
      path.join(directory, 'minimap.db'),
      path.join(directory, 'credentials'),
      path.join(directory, 'backups'),
      path.join(directory, 'tmp')
    ],
    minFreeBytes: 1n,
    minFreePercent: 0,
    clock: setup.clock
  });
  const mission = setup.repository.getMission(setup.projectId, setup.mission.id);
  const preflight = await manager.preflightMission({
    projectId: setup.projectId,
    missionId: setup.mission.id,
    phase: 'planning'
  });
  const gate = manager.planningGate({
    preflight,
    phase: 'planning',
    actor: 'owner',
    idempotencyKey: 'seed-http-binding'
  });
  const uow = setup.repository.begin();
  gate.enforce(uow, {
    projectId: setup.projectId,
    missionId: setup.mission.id,
    actor: 'owner',
    now: '2026-12-27T06:00:00.000Z'
  }, {
    missionRaw: {
      workspace_root: mission.workspaceRoot
    }
  });
  uow.run();
}

function openDatabase(file = ':memory:') {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  if (file === ':memory:') {
    database.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    runMigrations(database);
  }
  return database;
}

function trusted(actor = 'owner', projectId = 'prj', role = 'manager', plannerProfileId = null) {
  return createTrustedMissionContext({ actor, projectId, role, plannerProfileId });
}

function createSetup({
  name = 'case', file = ':memory:', capabilityStatuses = completeSupportedStatuses(),
  reviewerCallbacks = [], revise = null, plannerRequirements = {},
  workerRequirements = {}, workerTools = ['read_file', 'write_file', 'run_tests'],
  workerReadScopes = ['src/**'], workerWriteScopes = ['src/**'],
  runtimeMatrix: suppliedMatrix = null, identity: suppliedIdentity = null
} = {}) {
  setupCounter += 1;
  const projectId = `prj_${setupCounter}`;
  const prefix = `M${String(setupCounter).padStart(2, '0')}`;
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const database = openDatabase(file);
  if (file !== ':memory:') {
    database.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    runMigrations(database);
  }
  let nowValue = '2026-12-27T06:00:00.000Z';
  const clock = () => new Date(nowValue);
  const identity = suppliedIdentity || fixtureIdentity();
  const runtimeMatrix = suppliedMatrix || createFixtureRuntimeMatrix({
    identity, statuses: capabilityStatuses
  });
  const repository = createRepository({ database, clock, runtimeMatrix });
  database.prepare(
    'INSERT INTO projects(id,prefix,title,owner,created_at) VALUES (?,?,?,?,?)'
  ).run(projectId, prefix, name, 'owner', nowValue);
  for (const [id, subject, role] of [
    [`${projectId}_mem_owner`, 'owner', 'manager'],
    [`${projectId}_mem_planner`, 'planner', 'writer'],
    [`${projectId}_mem_reviewer`, 'reviewer', 'writer']
  ]) {
    database.prepare(`INSERT INTO memberships(
      id,project_id,subject_id,role,status,created_at
    ) VALUES (?,?,?,?,?,?)`).run(id, projectId, subject, role, 'active', nowValue);
  }
  repository.createProjectCharterVersion({
    projectId, expectedCurrentVersion: null, schemaVersion: 1,
    charter: { goal: `${name} charter`, constraints: ['local only'] },
    createdBy: 'owner'
  });
  const planner = repository.createAgentProfile({
    id: `${projectId}_planner`,
    projectId,
    name: 'Read-only Planner',
    role: 'planner',
    provider: identity.provider,
    executorType: identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'high',
    capabilities: baseCapabilities(identity, { requirements: plannerRequirements }),
    permissionScope: basePermission({ tools: ['read_file'], read: ['**'], write: [] }),
    budget: baseBudget()
  });
  const worker = repository.createAgentProfile({
    id: `${projectId}_worker`,
    projectId,
    name: 'Fixture Developer',
    role: 'developer',
    provider: identity.provider,
    executorType: identity.executorType,
    model: 'fixture-model',
    reasoningLevel: 'medium',
    capabilities: baseCapabilities(identity, { requirements: workerRequirements }),
    permissionScope: basePermission({
      tools: workerTools, read: workerReadScopes, write: workerWriteScopes
    }),
    budget: baseBudget()
  });
  const reviewers = reviewerCallbacks.map((item, index) => ({
    id: item.id || `reviewer_${index + 1}`,
    review: item.review || item
  }));
  const revisePlanner = revise === null ? null
    : { id: planner.id, revise };
  const service = createMissionGovernanceService({
    repository, runtimeMatrix, reviewers, revisePlanner, clock
  });
  const context = createTrustedMissionContext({
    actor: 'owner', projectId, role: 'manager'
  });
  const mission = service.createMission(context, {
    id: `${projectId}_mission`,
    charterVersion: 1,
    goal: `${name} goal`,
    workspaceRoot: 'C:/isolated/mission',
    baseCommit: '0123456789abcdef',
    leadAgentId: planner.id,
    concurrencyLimit: 2,
    budget: {
      tokens: 1000, cost_micros: 1000, wall_time_seconds: 100, turns: 20
    }
  });
  return {
    projectId, prefix, database, repository, runtimeMatrix, identity, planner, worker,
    service, context, mission, file, clock,
    setNow: value => { nowValue = value; }
  };
}

function createSetupFromFile({
  file, setup, reviewerCallbacks = [], revise = null
}) {
  const database = openDatabase(file);
  const repository = createRepository({
    database, clock: setup.clock, runtimeMatrix: setup.runtimeMatrix
  });
  const reviewers = reviewerCallbacks.map((item, index) => ({
    id: item.id || `reviewer_${index + 1}`,
    review: item.review || item
  }));
  const service = createMissionGovernanceService({
    repository,
    runtimeMatrix: setup.runtimeMatrix,
    reviewers,
    revisePlanner: revise === null ? null : { id: setup.planner.id, revise },
    clock: setup.clock
  });
  return {
    ...setup,
    database,
    repository,
    service,
    context: createTrustedMissionContext({
      actor: 'owner', projectId: setup.projectId, role: 'manager'
    })
  };
}

function workstream(setup, key, overrides = {}) {
  return {
    key,
    title: `Workstream ${key}`,
    goal: `Deliver ${key}`,
    agent_profile_id: setup.worker.id,
    role: 'developer',
    required: true,
    inputs: [`input-${key}`],
    depends_on: [],
    parallelizable: true,
    read_only_scope: [`src/${key.toLowerCase()}/**`],
    write_scope: [`src/${key.toLowerCase()}/**`],
    acceptance_tests: [`test-${key}`],
    expected_artifacts: [`${key.toLowerCase()}.txt`],
    budget: { tokens: 100, cost_micros: 100, wall_time_seconds: 10, turns: 2 },
    failure_strategy: 'block_on_failure',
    tools: ['read_file', 'write_file', 'run_tests'],
    runtime_requirements: {},
    interface_contracts: [],
    shared_files: [],
    ...overrides
  };
}

function planV2(setup, workstreams, overrides = {}) {
  const order = overrides.integration_order || workstreams.map(item => item.key);
  return {
    schema_version: 2,
    goal: setup.mission.goal,
    acceptance_criteria: ['all required acceptance tests pass'],
    assumptions: ['deterministic fixture'],
    workstreams,
    integration_strategy: { mode: 'topological' },
    integration_order: order,
    interfaces: [],
    shared_files: [],
    risks: [],
    open_questions: [],
    max_parallel: Math.min(2, workstreams.length || 1),
    planning: {
      revision: 0,
      planner_profile_id: setup.planner.id,
      proposal_id: `proposal-${setupCounter}`
    },
    ...overrides
  };
}

function startAndSubmit(setup, plan, key = 'plan-v1') {
  const started = setup.service.startPlanning(setup.context, {
    missionId: setup.mission.id,
    idempotencyKey: `start-${key}`,
    reason: 'fixture start'
  });
  const submitted = setup.service.submitPlanDraft(setup.context, {
    missionId: setup.mission.id,
    schemaVersion: 2,
    plan,
    expectedLatestVersion: null,
    idempotencyKey: key
  });
  return { started, submitted };
}

function approvalRequest(setup, plan, options = {}) {
  return setup.service.requestPlanApproval(setup.context, {
    missionId: setup.mission.id,
    idempotencyKey: options.key || 'request-approval',
    planId: plan.id,
    expectedPlanVersion: plan.version,
    expectedPlanHash: plan.planHash,
    title: 'Approve plan?',
    question: 'Approve this exact plan version?',
    context: { request: 'fixture' },
    options: ['approve', 'reject'],
    riskLevel: options.riskLevel || 'low',
    expiresAt: options.expiresAt || '2099-01-01T00:00:00.000Z'
  });
}

function resolveApprove(setup, approved, key = 'approve-plan') {
  return setup.service.resolvePlanApproval(setup.context, {
    missionId: setup.mission.id,
    idempotencyKey: key,
    decisionId: approved.decision.id,
    expectedPlanId: approved.plan.id,
    expectedPlanVersion: approved.plan.version,
    expectedPlanHash: approved.plan.planHash,
    expectedCurrentApprovedPlanId: null,
    outcome: 'approved',
    resolution: { reason: 'fixture approval' }
  });
}

function resolveReviewDecision(setup, decision, action, key, outcome = 'approved') {
  return setup.service.resolveHumanDecision(setup.context, {
    missionId: setup.mission.id,
    idempotencyKey: key,
    decisionId: decision.id,
    outcome,
    resolution: {
      decision: action,
      reason: `fixture review decision: ${action}`
    }
  });
}

function eventTypes(setup, missionId = setup.mission.id) {
  return setup.repository.listRunEventsAfterCursor({
    projectId: setup.projectId, missionId, limit: 200
  }).map(event => event.type);
}

function assertNoExecutionArtifacts(setup, missionId = setup.mission.id) {
  assert.equal(setup.database.prepare('SELECT count(*) n FROM agent_runs WHERE mission_id=?').get(missionId).n, 0);
  assert.equal(setup.database.prepare('SELECT count(*) n FROM run_dispatches WHERE mission_id=?').get(missionId).n, 0);
  assert.equal(setup.database.prepare('SELECT count(*) n FROM execution_commands WHERE mission_id=?').get(missionId).n, 0);
}

function missionFacts(setup, missionId = setup.mission.id) {
  const count = (sql, ...values) => Number(setup.database.prepare(sql).get(...values).n);
  return {
    missionState: setup.repository.getMission(setup.projectId, missionId).state,
    plans: count('SELECT count(*) AS n FROM mission_plans WHERE mission_id = ?', missionId),
    decisions: count('SELECT count(*) AS n FROM human_decisions WHERE mission_id = ?', missionId),
    tasks: count('SELECT count(*) AS n FROM tasks WHERE mission_id = ?', missionId),
    dependencies: count(`
      SELECT count(*) AS n FROM task_dependencies d JOIN tasks t ON t.id = d.task_id
      WHERE t.mission_id = ?
    `, missionId),
    events: count('SELECT count(*) AS n FROM run_events WHERE mission_id = ?', missionId),
    receipts: count('SELECT count(*) AS n FROM idempotency_keys'),
    runs: count('SELECT count(*) AS n FROM agent_runs WHERE mission_id = ?', missionId),
    dispatches: count('SELECT count(*) AS n FROM run_dispatches WHERE mission_id = ?', missionId),
    executionCommands: count(
      'SELECT count(*) AS n FROM execution_commands WHERE mission_id = ?', missionId
    )
  };
}

function assertMissionFactsUnchanged(setup, before, label) {
  assert.deepEqual(missionFacts(setup), before, label);
}

function cleanup(setup) {
  setup?.database?.close();
}

async function normalPathCase() {
  const setup = createSetup({ name: 'three-workstreams' });
  try {
    const plan = planV2(setup, [
      workstream(setup, 'A'),
      workstream(setup, 'B'),
      workstream(setup, 'C', { depends_on: ['A', 'B'] })
    ]);
    const { started, submitted } = startAndSubmit(setup, plan);
    assert.equal(started.replayed, false);
    const startReplay = setup.service.startPlanning(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'start-plan-v1',
      reason: 'fixture start'
    });
    assert.equal(startReplay.replayed, true);
    assert.deepEqual(startReplay.eventIds, started.eventIds);
    assert.throws(() => setup.service.startPlanning(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'start-plan-v1',
      reason: 'same key changed body'
    }), { code: 'IDEMPOTENCY_KEY_CONFLICT' });
    assert.equal(submitted.plan.status, 'valid');
    assert.deepEqual(submitted.validation.topology.order, ['A', 'B', 'C']);
    assert.deepEqual(submitted.validation.topology.batches, [['A', 'B'], ['C']]);
    const requested = approvalRequest(setup, submitted.plan);
    assert.equal(requested.mission.state, 'awaiting_plan_approval');
    assert.equal(requested.decision.status, 'pending');
    const resolved = resolveApprove(setup, requested);
    assert.equal(resolved.mission.state, 'running');
    assert.equal(resolved.plan.status, 'approved');
    assert.equal(resolved.tasks.length, 3);
    assert.equal(resolved.dependencies.length, 2);
    const byKey = new Map(resolved.tasks.map(task => [task.workstreamKey, task]));
    assert.equal(byKey.get('A').state, 'ready');
    assert.equal(byKey.get('B').state, 'ready');
    assert.equal(byKey.get('C').state, 'waiting');
    assert.deepEqual(resolved.tasks.map(task => task.projectNumber), [1, 2, 3]);
    assert.deepEqual(resolved.tasks.map(task => task.ticket),
      [1, 2, 3].map(number => `${setup.prefix}-${number}`));
    assert.ok(resolved.tasks.every(task => task.sourcePlanId === submitted.plan.id));
    assert.ok(resolved.tasks.every(task => task.dri === setup.worker.id));
    assert.deepEqual(
      resolved.dependencies.map(edge => [
        resolved.tasks.find(task => task.id === edge.taskId).workstreamKey,
        resolved.tasks.find(task => task.id === edge.blockedByTaskId).workstreamKey
      ]).sort(),
      [['C', 'A'], ['C', 'B']]
    );
    assert.deepEqual(resolved.executionEligibility.status, 'not_dispatched');
    assert.equal(resolved.executionEligibility.launchGranted, false);
    assertNoExecutionArtifacts(setup);
    const events = setup.repository.listRunEventsAfterCursor({
      projectId: setup.projectId, missionId: setup.mission.id, limit: 200
    });
    assert.ok(events.some(event => event.type === 'mission.workstreams_materialized'));
    assert.ok(events.some(event => event.type === 'mission.running'));
    assert.deepEqual(events.map(event => event.sequence),
      Array.from({ length: events.length }, (_, index) => index + 1));
    const replay = resolveApprove(setup, requested);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.tasks.map(task => task.id), resolved.tasks.map(task => task.id));
    const databaseTasks = setup.repository.listMissionTasks(setup.projectId, setup.mission.id);
    assert.equal(databaseTasks.length, 3);
    assert.ok(databaseTasks.every(task => task.sourcePlanId === submitted.plan.id));
    assert.throws(() => setup.service.completeMission(setup.context, {
      missionId: setup.mission.id
    }), { code: 'MISSION_EVIDENCE_UNAVAILABLE' });
  } finally { cleanup(setup); }
  console.log('ok: three-workstream approval materially creates tasks and dependencies without execution');
}

async function minimalPathCase() {
  const setup = createSetup({ name: 'minimal' });
  try {
    const plan = planV2(setup, [workstream(setup, 'ONLY')]);
    const { submitted } = startAndSubmit(setup, plan);
    assert.equal(submitted.validation.outcome, 'valid');
    assert.equal(submitted.validation.review_triggers.length, 0);
    const requested = approvalRequest(setup, submitted.plan);
    const resolved = resolveApprove(setup, requested);
    assert.equal(resolved.tasks.length, 1);
    assert.equal(resolved.tasks[0].state, 'ready');
    assert.equal(resolved.dependencies.length, 0);
    assertNoExecutionArtifacts(setup);
  } finally { cleanup(setup); }
  console.log('ok: single-workstream path completes without reviewers or dependencies');
}

async function invalidPlanCases() {
  const cases = [
    ['zero-workstreams', setup => planV2(setup, []), 'PLAN_WORKSTREAM_COUNT'],
    ['four-workstreams', setup => planV2(setup, ['A', 'B', 'C', 'D'].map(key => workstream(setup, key))),
      'PLAN_WORKSTREAM_COUNT'],
    ['duplicate-key', setup => planV2(setup, [workstream(setup, 'A'), workstream(setup, 'A')]),
      'DUPLICATE_WORKSTREAM_KEY'],
    ['no-required', setup => planV2(setup, [workstream(setup, 'A', { required: false })]),
      'PLAN_REQUIRED_WORKSTREAM_MISSING'],
    ['cycle', setup => planV2(setup, [
      workstream(setup, 'A', { depends_on: ['B'] }),
      workstream(setup, 'B', { depends_on: ['A'] })
    ], { integration_order: ['A', 'B'] }), 'PLAN_DEPENDENCY_CYCLE'],
    ['unknown-dependency', setup => planV2(setup, [
      workstream(setup, 'A', { depends_on: ['MISSING'] })
    ]), 'PLAN_UNKNOWN_DEPENDENCY'],
    ['write-conflict', setup => planV2(setup, [
      workstream(setup, 'A', { write_scope: ['src/shared/**'] }),
      workstream(setup, 'B', { write_scope: ['src/shared/**'] })
    ]), 'PLAN_WRITE_CONFLICT'],
    ['wildcard-write-intersection', setup => planV2(setup, [
      workstream(setup, 'A', { write_scope: ['src/shared/**'] }),
      workstream(setup, 'B', { write_scope: ['src/*/config.json'] })
    ]), 'PLAN_WRITE_CONFLICT'],
    ['wildcard-write-intersection-swapped', setup => planV2(setup, [
      workstream(setup, 'A', { write_scope: ['src/*/config.json'] }),
      workstream(setup, 'B', { write_scope: ['src/shared/**'] })
    ]), 'PLAN_WRITE_CONFLICT'],
    ['wildcard-read-write-intersection', setup => planV2(setup, [
      workstream(setup, 'A', {
        write_scope: ['SRC\\Shared\\**'], read_only_scope: ['src/**']
      }),
      workstream(setup, 'B', {
        write_scope: ['src/b/**'], read_only_scope: ['src\\*\\Config.json']
      })
    ]), 'PLAN_READ_WRITE_CONFLICT'],
    ['wildcard-question-overlap', setup => planV2(setup, [
      workstream(setup, 'A', { write_scope: ['src/a?/**'] }),
      workstream(setup, 'B', { write_scope: ['src/a1/file.json'] })
    ]), 'PLAN_WRITE_CONFLICT'],
    ['wildcard-recursive-overlap', setup => planV2(setup, [
      workstream(setup, 'A', { write_scope: ['src/*/**'] }),
      workstream(setup, 'B', { write_scope: ['src/a/**'] })
    ]), 'PLAN_WRITE_CONFLICT'],
    ['unauthorized-tool', setup => planV2(setup, [
      workstream(setup, 'A', { tools: ['read_file', 'network_request'] })
    ]), 'PLAN_TOOL_NOT_AUTHORIZED'],
    ['budget-exceeded', setup => planV2(setup, [
      workstream(setup, 'A', {
        budget: { tokens: 2000, cost_micros: 100, wall_time_seconds: 10, turns: 2 }
      })
    ]), 'PLAN_PROFILE_BUDGET_EXCEEDED'],
    ['budget-missing', setup => {
      const item = workstream(setup, 'A');
      delete item.budget.tokens;
      return planV2(setup, [item]);
    }, 'INVALID_WORKSTREAM_BUDGET']
  ];
  for (const [name, build, code] of cases) {
    const setup = createSetup({ name });
    try {
      const plan = build(setup);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.validation.outcome, 'invalid', name);
      assert.ok(submitted.validation.errors.some(error => error.code === code),
        `${name}: ${submitted.validation.errors.map(error => error.code).join(',')}`);
      assert.equal(submitted.plan.status, 'invalid');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'direct-revision' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'direct-revision-start', reason: 'start'
      });
      const plan = planV2(setup, [workstream(setup, 'A')]);
      plan.planning.revision = 1;
      assert.throws(() => setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan,
        expectedLatestVersion: null,
        idempotencyKey: 'forged-direct-revision'
      }), { code: 'INVALID_PLAN_REVISION' });
      assert.equal(setup.repository.listMissionPlans(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'reused-proposal' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      startAndSubmit(setup, plan, 'proposal-first');
      assert.throws(() => setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan,
        expectedLatestVersion: 1,
        idempotencyKey: 'proposal-reused'
      }), { code: 'PLAN_PROPOSAL_REUSED' });
      assert.equal(setup.repository.listMissionPlans(setup.projectId, setup.mission.id).length, 1);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'required-top-fields' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'required-top-start', reason: 'start'
      });
      const base = planV2(setup, [workstream(setup, 'A')]);
      for (const field of [
        'goal', 'acceptance_criteria', 'assumptions', 'workstreams',
        'integration_strategy', 'risks', 'open_questions'
      ]) {
        const plan = structuredClone(base);
        delete plan[field];
        assert.throws(() => setup.service.submitPlanDraft(setup.context, {
          missionId: setup.mission.id,
          schemaVersion: 2,
          plan,
          expectedLatestVersion: null,
          idempotencyKey: `missing-${field}`
        }), error => String(error.message).includes(field), field);
      }
      const wrongTypes = [
        ['goal', 42], ['acceptance_criteria', {}], ['assumptions', 'none'],
        ['workstreams', {}], ['integration_strategy', []], ['risks', {}],
        ['open_questions', null]
      ];
      for (const [field, value] of wrongTypes) {
        const plan = structuredClone(base);
        plan[field] = value;
        assert.throws(() => setup.service.submitPlanDraft(setup.context, {
          missionId: setup.mission.id,
          schemaVersion: 2,
          plan,
          expectedLatestVersion: null,
          idempotencyKey: `wrong-${field}`
        }), error => String(error.message).includes(field), field);
      }
      assert.equal(setup.repository.listMissionPlans(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'required-workstream-fields' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'required-ws-start', reason: 'start'
      });
      const expectations = new Map([
        ['key', 'INVALID_WORKSTREAM_KEY'],
        ['title', 'INVALID_WORKSTREAM_TITLE'],
        ['goal', 'INVALID_WORKSTREAM_GOAL'],
        ['agent_profile_id', 'WORKSTREAM_PROFILE_REQUIRED'],
        ['role', 'INVALID_WORKSTREAM_ROLE'],
        ['required', 'INVALID_REQUIRED_FLAG'],
        ['inputs', 'INVALID_WORKSTREAM_INPUTS'],
        ['depends_on', 'INVALID_WORKSTREAM_DEPENDENCIES'],
        ['parallelizable', 'INVALID_PARALLEL_FLAG'],
        ['read_only_scope', 'INVALID_PLAN_PATH_SCOPE'],
        ['write_scope', 'INVALID_PLAN_PATH_SCOPE'],
        ['acceptance_tests', 'INVALID_ACCEPTANCE_TESTS'],
        ['expected_artifacts', 'INVALID_EXPECTED_ARTIFACTS'],
        ['budget', 'INVALID_WORKSTREAM_BUDGET'],
        ['failure_strategy', 'INVALID_FAILURE_STRATEGY'],
        ['tools', 'INVALID_WORKSTREAM_TOOLS'],
        ['runtime_requirements', 'INVALID_RUNTIME_REQUIREMENTS'],
        ['interface_contracts', 'INVALID_INTERFACE_REFERENCES'],
        ['shared_files', 'INVALID_SHARED_FILE_REFERENCES']
      ]);
      let expectedVersion = null;
      for (const [field, code] of expectations) {
        const item = workstream(setup, 'A');
        delete item[field];
        const plan = planV2(setup, [item], {
          integration_order: ['A'],
          planning: {
            revision: 0,
            planner_profile_id: setup.planner.id,
            proposal_id: `missing-ws-${field}`
          }
        });
        const submitted = setup.service.submitPlanDraft(setup.context, {
          missionId: setup.mission.id,
          schemaVersion: 2,
          plan,
          expectedLatestVersion: expectedVersion,
          idempotencyKey: `missing-ws-${field}`
        });
        assert.equal(submitted.plan.status, 'invalid', field);
        assert.ok(submitted.validation.errors.some(error => error.code === code), field);
        assert.ok(submitted.validation.errors.some(error =>
          String(error.path).includes(field) || error.workstreamKey === 'A'), field);
        expectedVersion = submitted.plan.version;
      }
      const emptyCriteria = planV2(setup, [workstream(setup, 'A')], {
        acceptance_criteria: [],
        planning: {
          revision: 0,
          planner_profile_id: setup.planner.id,
          proposal_id: 'empty-acceptance'
        }
      });
      const emptyResult = setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan: emptyCriteria,
        expectedLatestVersion: expectedVersion,
        idempotencyKey: 'empty-acceptance'
      });
      assert.ok(emptyResult.validation.errors.some(error =>
        error.code === 'INVALID_ACCEPTANCE_CRITERIA'));
      const emptyLists = planV2(setup, [workstream(setup, 'A')], {
        assumptions: [],
        risks: [],
        open_questions: [],
        planning: {
          revision: 0,
          planner_profile_id: setup.planner.id,
          proposal_id: 'empty-optional-lists'
        }
      });
      const emptyListsResult = setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan: emptyLists,
        expectedLatestVersion: emptyResult.plan.version,
        idempotencyKey: 'empty-optional-lists'
      });
      assert.equal(emptyListsResult.validation.outcome, 'valid');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'disjoint-path-patterns', workerReadScopes: ['**'], workerWriteScopes: ['**']
    });
    try {
      const plan = planV2(setup, [
        workstream(setup, 'A', {
          read_only_scope: ['src/**'], write_scope: ['src/**']
        }),
        workstream(setup, 'B', {
          read_only_scope: ['src2/**'], write_scope: ['src2/**']
        })
      ]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      assert.equal(submitted.validation.errors.some(error =>
        ['PLAN_WRITE_CONFLICT', 'PLAN_READ_WRITE_CONFLICT'].includes(error.code)), false);
      assert.deepEqual(submitted.validation.topology.batches, [['A', 'B']]);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'malformed-workstream-inputs' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'malformed-start', reason: 'start'
      });
      const malformedTools = [
        ['object', {}], ['number', 42], ['string', 'write_file'], ['null', null],
        ['element', ['read_file', 7]], ['duplicate', ['read_file', 'read_file']]
      ];
      let expectedVersion = null;
      for (const [name, value] of malformedTools) {
        const item = workstream(setup, 'A', { tools: value });
        const plan = planV2(setup, [item], {
          integration_order: ['A'],
          planning: {
            revision: 0, planner_profile_id: setup.planner.id,
            proposal_id: `malformed-tools-${name}`
          }
        });
        const result = setup.service.submitPlanDraft(setup.context, {
          missionId: setup.mission.id,
          schemaVersion: 2,
          plan,
          expectedLatestVersion: expectedVersion,
          idempotencyKey: `malformed-tools-${name}`
        });
        assert.equal(result.plan.status, 'invalid', name);
        assert.ok(result.validation.errors.some(error =>
          error.code === 'INVALID_WORKSTREAM_TOOLS'
          && error.path === '$.workstreams[0].tools'), name);
        expectedVersion = result.plan.version;
      }
      const wrongShapes = [
        ['depends_on', {}, 'INVALID_WORKSTREAM_DEPENDENCIES'],
        ['interface_contracts', {}, 'INVALID_INTERFACE_REFERENCES'],
        ['shared_files', {}, 'INVALID_SHARED_FILE_REFERENCES'],
        ['runtime_requirements', [], 'INVALID_RUNTIME_REQUIREMENTS']
      ];
      for (const [field, value, code] of wrongShapes) {
        const item = workstream(setup, 'A', { [field]: value });
        const plan = planV2(setup, [item], {
          integration_order: ['A'],
          planning: {
            revision: 0, planner_profile_id: setup.planner.id,
            proposal_id: `wrong-shape-${field}`
          }
        });
        const result = setup.service.submitPlanDraft(setup.context, {
          missionId: setup.mission.id,
          schemaVersion: 2,
          plan,
          expectedLatestVersion: expectedVersion,
          idempotencyKey: `wrong-shape-${field}`
        });
        assert.equal(result.plan.status, 'invalid', field);
        assert.ok(result.validation.errors.some(error =>
          error.code === code && error.path.startsWith(`$.workstreams[0].${field}`)), field);
        expectedVersion = result.plan.version;
      }
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  for (const dimension of [
    ['tokens', 1000], ['cost_micros', 1000], ['wall_time_seconds', 60], ['turns', 20]
  ]) {
    const [field, limit] = dimension;
    const setup = createSetup({ name: `budget-${field}` });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: `budget-start-${field}`,
        reason: 'start budget boundary case'
      });
      const base = {
        tokens: 1, cost_micros: 1, wall_time_seconds: 1, turns: 1
      };
      base[field] = limit;
      const exact = planV2(setup, [workstream(setup, 'A', { budget: { ...base } })], {
        planning: {
          revision: 0, planner_profile_id: setup.planner.id,
          proposal_id: `budget-exact-${field}`
        }
      });
      const exactResult = setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan: exact,
        expectedLatestVersion: null,
        idempotencyKey: `budget-exact-${field}`
      });
      assert.equal(exactResult.validation.outcome, 'valid', field);
      const over = { ...base, [field]: limit + 1 };
      const overPlan = planV2(setup, [workstream(setup, 'A', { budget: over })], {
        planning: {
          revision: 0, planner_profile_id: setup.planner.id,
          proposal_id: `budget-over-${field}`
        }
      });
      const overResult = setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan: overPlan,
        expectedLatestVersion: exactResult.plan.version,
        idempotencyKey: `budget-over-${field}`
      });
      assert.equal(overResult.validation.outcome, 'invalid', field);
      assert.ok(overResult.validation.errors.some(error =>
        ['PLAN_PROFILE_BUDGET_EXCEEDED', 'PLAN_MISSION_BUDGET_EXCEEDED'].includes(error.code)),
      field);
    } finally { cleanup(setup); }
  }
  console.log('ok: invalid counts, keys, required flag, graph, overlap, tools and budgets rejected');
}

async function pathPatternConsistencyCases() {
  const witnessPairs = [
    ['bmp-file', 'src/*.json', 'src/模型.json', 'src/模型.json'],
    ['bmp-file-swapped', 'src/模型.json', 'src/*.json', 'src/模型.json'],
    ['emoji-file', 'src/*.json', 'src/📁.json', 'src/📁.json'],
    ['emoji-file-swapped', 'src/📁.json', 'src/*.json', 'src/📁.json'],
    ['extension-b-file', 'src/*.json', 'src/𠮷.json', 'src/𠮷.json'],
    ['extension-b-file-swapped', 'src/𠮷.json', 'src/*.json', 'src/𠮷.json'],
    ['question-bmp', 'src/?.json', 'src/模.json', 'src/模.json'],
    ['double-question-non-bmp', 'src/??.json', 'src/𠮷.json', 'src/𠮷.json'],
    ['emoji-directory', 'src/📁/*.json', 'src/📁/item.json', 'src/📁/item.json'],
    ['emoji-directory-swapped', 'src/📁/item.json', 'src/📁/*.json', 'src/📁/item.json'],
    ['extension-b-directory', 'src/𠮷/*.json', 'src/𠮷/item.json', 'src/𠮷/item.json'],
    ['windows-separators', 'src\\📁\\*.json', 'src/📁/item.json', 'src/📁/item.json']
  ];
  if (process.platform === 'win32') {
    witnessPairs.push(
      ['windows-case', 'SRC\\*.JSON', 'src/📁.json', 'src/📁.json']
    );
  }
  for (const [name, left, right, witness] of witnessPairs) {
    assert.equal(pathMatchesScopes(witness, [left]), true, `${name}: runtime left`);
    assert.equal(pathMatchesScopes(witness, [right]), true, `${name}: runtime right`);
    const setup = createSetup({
      name: `path-witness-${name}`,
      workerReadScopes: ['**'],
      workerWriteScopes: ['**']
    });
    try {
      const plan = planV2(setup, [
        workstream(setup, 'A', {
          read_only_scope: ['notes/a/**'], write_scope: [left]
        }),
        workstream(setup, 'B', {
          read_only_scope: ['notes/b/**'], write_scope: [right]
        })
      ]);
      const { submitted } = startAndSubmit(setup, plan, `path-witness-${name}`);
      assert.equal(submitted.plan.status, 'invalid', name);
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_WRITE_CONFLICT'), name);
      const beforeRequest = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan, {
        key: `path-witness-request-${name}`
      }), { code: 'PLAN_NOT_VALID' });
      assertMissionFactsUnchanged(
        setup, beforeRequest, `invalid path witness ${name} must not create approval facts`
      );
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'path-read-write-non-bmp',
      workerReadScopes: ['**'],
      workerWriteScopes: ['**']
    });
    try {
      const left = 'src/*.json';
      const right = 'src/📁.json';
      assert.equal(pathMatchesScopes(right, [left]), true);
      assert.equal(pathMatchesScopes(right, [right]), true);
      const plan = planV2(setup, [
        workstream(setup, 'A', {
          read_only_scope: ['notes/a/**'], write_scope: [left]
        }),
        workstream(setup, 'B', {
          read_only_scope: [right], write_scope: ['other/b/**']
        })
      ]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_READ_WRITE_CONFLICT'));
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'path-question-width-disjoint',
      workerReadScopes: ['**'],
      workerWriteScopes: ['**']
    });
    try {
      const plan = planV2(setup, [
        workstream(setup, 'A', {
          read_only_scope: ['notes/a/**'], write_scope: ['src/?.json']
        }),
        workstream(setup, 'B', {
          read_only_scope: ['notes/b/**'], write_scope: ['src/??.json']
        })
      ]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      const approved = resolveApprove(
        setup, approvalRequest(setup, submitted.plan, { key: 'question-width-request' }),
        'question-width-approve'
      );
      assert.equal(approved.tasks.length, 2);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  console.log('ok: path patterns follow runtime UTF-16 code-unit matching without non-BMP gaps');
}

async function recursiveScopeBoundaryCases() {
  const concreteCases = [
    ['parent-file-denied', 'src/allowed/**', 'src/allowed', false],
    ['direct-child-allowed', 'src/allowed/**', 'src/allowed/child.json', true],
    ['deep-child-allowed', 'src/allowed/**', 'src/allowed/deep/child.json', true],
    ['wildcard-recursive-parent-denied', 'src/*/**', 'src/a', false],
    ['wildcard-recursive-child-allowed', 'src/*/**', 'src/a/child.json', true],
    ['adjacent-prefix-denied', 'src/allowed/**', 'src/allowed2/child.json', false],
    ['emoji-file-outside-glob', 'src/allowed-*.json', 'src/📁.json', false],
    ['bmp-file-outside-glob', 'src/allowed-*.json', 'src/模型.json', false],
    ['emoji-file-inside-glob', 'src/allowed-*.json', 'src/allowed-📁.json', true],
    ['emoji-prefix-file-denied', 'src/📁/**', 'src/📁.json', false],
    ['emoji-prefix-child-allowed', 'src/📁/**', 'src/📁/child.json', true],
    ['root-recursive-allowed', '**', 'src/allowed', true]
  ];
  for (const [name, profileScope, concrete, expectedAuthorized] of concreteCases) {
    assert.equal(
      pathMatchesScopes(concrete, [profileScope]), expectedAuthorized,
      `${name}: runtime scope oracle`
    );
    const setup = createSetup({
      name: `scope-${name}`,
      workerReadScopes: ['**'],
      workerWriteScopes: [profileScope]
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        read_only_scope: ['**'], write_scope: [concrete]
      })]);
      const { submitted } = startAndSubmit(setup, plan, `scope-${name}`);
      if (expectedAuthorized) {
        assert.equal(submitted.plan.status, 'valid', name);
        const approved = resolveApprove(
          setup, approvalRequest(setup, submitted.plan, {
            key: `scope-request-${name}`
          }),
          `scope-approve-${name}`
        );
        assert.equal(approved.tasks.length, 1, name);
        assertNoExecutionArtifacts(setup);
      } else {
        assert.equal(submitted.plan.status, 'invalid', name);
        assert.ok(submitted.validation.errors.some(error =>
          error.code === 'PLAN_WRITE_SCOPE_NOT_AUTHORIZED'
          && error.path === '$.workstreams[0].write_scope'), name);
        const beforeRequest = missionFacts(setup);
        assert.throws(() => approvalRequest(setup, submitted.plan, {
          key: `scope-request-${name}`
        }), { code: 'PLAN_NOT_VALID' }, name);
        assertMissionFactsUnchanged(
          setup, beforeRequest, `unauthorized recursive scope ${name} must not create facts`
        );
        assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
        assertNoExecutionArtifacts(setup);
      }
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'recursive-self-covers',
      workerReadScopes: ['**'],
      workerWriteScopes: ['src/allowed/**']
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        read_only_scope: ['src/allowed/**'], write_scope: ['src/allowed/**']
      })]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      const approved = resolveApprove(
        setup, approvalRequest(setup, submitted.plan, { key: 'recursive-self-request' }),
        'recursive-self-approve'
      );
      assert.equal(approved.tasks.length, 1);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'recursive-parent-physical-conflict',
      workerReadScopes: ['**'],
      workerWriteScopes: ['**']
    });
    try {
      const plan = planV2(setup, [
        workstream(setup, 'A', {
          read_only_scope: ['notes/a/**'], write_scope: ['src/allowed']
        }),
        workstream(setup, 'B', {
          read_only_scope: ['notes/b/**'], write_scope: ['src/allowed/**']
        })
      ]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_WRITE_CONFLICT'));
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'shared-file-parent-recursive',
      workerReadScopes: ['**'],
      workerWriteScopes: ['src/allowed/**']
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        read_only_scope: ['**'],
        write_scope: ['src/allowed/**'],
        shared_files: ['src/allowed']
      })], {
        shared_files: [{
          path: 'src/allowed',
          access: 'coordinated_write',
          writers: ['A'],
          readers: []
        }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_SHARED_FILE_SCOPE_MISMATCH'));
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  console.log('ok: recursive path scopes require a descendant for authorization and concrete matches');
}

async function runtimeRequirementConflictCases() {
  const cases = [
    {
      name: 'explicit-unsupported-tool-supported', expected: 'invalid',
      code: 'PLAN_RUNTIME_REQUIREMENT_CONFLICT', profile: { supports_mcp: 'supported' },
      declared: { supports_mcp: 'unsupported' }, matrix: {}, useMcp: true
    },
    {
      name: 'explicit-supported-tool-supported', expected: 'valid',
      profile: { supports_mcp: 'supported' }, declared: { supports_mcp: 'supported' },
      matrix: {}, useMcp: true
    },
    {
      name: 'tool-implicit-supported', expected: 'valid',
      profile: { supports_mcp: 'supported' }, declared: {}, matrix: {}, useMcp: true
    },
    {
      name: 'tool-implicit-profile-missing', expected: 'invalid',
      code: 'PLAN_PROFILE_REQUIREMENT_MISSING', profile: {}, declared: {}, matrix: {}, useMcp: true
    },
    {
      name: 'tool-implicit-matrix-unknown', expected: 'invalid',
      code: 'PLAN_RUNTIME_REQUIREMENT_UNMET', profile: { supports_mcp: 'supported' },
      declared: {}, matrix: { supports_mcp: 'unknown' }, useMcp: true
    }
  ];
  for (const item of cases) {
    const setup = createSetup({
      name: `runtime-conflict-${item.name}`,
      capabilityStatuses: completeSupportedStatuses(item.matrix),
      workerRequirements: item.profile,
      workerTools: ['read_file', 'write_file', 'run_tests', 'mcp_tool']
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        tools: ['read_file', 'write_file', 'run_tests', 'mcp_tool'],
        runtime_requirements: item.declared
      })]);
      const { submitted } = startAndSubmit(setup, plan, `runtime-conflict-${item.name}`);
      assert.equal(submitted.plan.status, item.expected, item.name);
      if (item.expected === 'invalid') {
        assert.ok(submitted.validation.errors.some(error =>
          error.code === item.code
          && (error.path === '$.workstreams[0].runtime_requirements.supports_mcp'
            || error.path === '$.workstreams[0].agent_profile_id')), item.name);
        const beforeRequest = missionFacts(setup);
        assert.throws(() => approvalRequest(setup, submitted.plan, {
          key: `runtime-conflict-request-${item.name}`
        }), { code: 'PLAN_NOT_VALID' }, item.name);
        assertMissionFactsUnchanged(
          setup, beforeRequest, `runtime requirement conflict ${item.name} must not approve`
        );
        assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
        assertNoExecutionArtifacts(setup);
      } else {
        const approved = resolveApprove(
          setup, approvalRequest(setup, submitted.plan, {
            key: `runtime-conflict-request-${item.name}`
          }),
          `runtime-conflict-approve-${item.name}`
        );
        assert.equal(approved.tasks.length, 1, item.name);
        assertNoExecutionArtifacts(setup);
      }
    } finally { cleanup(setup); }
  }
  console.log('ok: explicit, implicit and Profile Runtime requirements conflict without overwrite');
}

async function plannerRequirementRevalidationCases() {
  {
    const setup = createSetup({
      name: 'planner-requirement-unknown',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unknown' }),
      plannerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_RUNTIME_REQUIREMENT_UNMET'
        && error.path === '$.planning.planner_profile_id'));
      const beforeRequest = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan, {
        key: 'planner-requirement-request'
      }), { code: 'PLAN_NOT_VALID' });
      assertMissionFactsUnchanged(
        setup, beforeRequest, 'planner requirement mismatch must not create approval facts'
      );
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'planner-requirement-optional-unknown',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unknown' })
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      const approved = resolveApprove(
        setup, approvalRequest(setup, submitted.plan, { key: 'optional-planner-request' }),
        'optional-planner-approve'
      );
      assert.equal(approved.tasks.length, 1);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'planner-requirement-supported',
      plannerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      const approved = resolveApprove(
        setup, approvalRequest(setup, submitted.plan, { key: 'supported-planner-request' }),
        'supported-planner-approve'
      );
      assert.equal(approved.tasks.length, 1);
    } finally { cleanup(setup); }
  }
  {
    let reviewerCalls = 0;
    let revisionCalls = 0;
    const setup = createSetup({
      name: 'planner-drift-before-review',
      reviewerCallbacks: [() => {
        reviewerCalls += 1;
        return {
          verdict: 'changes_required',
          findings: [{
            id: 'PLANNER-REVIEW-1', code: 'FIX_PLAN', severity: 'high',
            evidence: 'fixture', recommendation: 'revise'
          }],
          evidence: 'fixture'
        };
      }],
      revise: ({ plan }) => {
        revisionCalls += 1;
        return {
          plan: {
            ...plan,
            planning: { ...plan.planning, revision: 1, proposal_id: 'planner-drift-revision' }
          },
          addressedFindingIds: ['PLANNER-REVIEW-1']
        };
      }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')], {
        risks: [{ description: 'review required', severity: 'high' }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      setup.repository.updateAgentProfile(setup.projectId, setup.planner.id, {
        expectedVersion: setup.planner.version,
        capabilities: baseCapabilities(setup.identity, {
          requirements: { supports_resume: 'supported' }
        })
      });
      const beforeReview = missionFacts(setup);
      assert.throws(() => setup.service.reviewPlan(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'planner-drift-review',
        planId: submitted.plan.id,
        expectedPlanVersion: submitted.plan.version,
        expectedPlanHash: submitted.plan.planHash
      }), { code: 'PLAN_VALIDATION_STALE' });
      assertMissionFactsUnchanged(
        setup, beforeReview, 'stale planner facts must not call or persist review/revision'
      );
      assert.equal(reviewerCalls, 0);
      assert.equal(revisionCalls, 0);
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'planner-requirement-before-request',
      plannerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      const driftedMatrix = createFixtureRuntimeMatrix({
        identity: setup.identity,
        statuses: completeSupportedStatuses({ supports_resume: 'unknown' })
      });
      const driftedService = createMissionGovernanceService({
        repository: setup.repository, runtimeMatrix: driftedMatrix, clock: setup.clock
      });
      const beforeRequest = missionFacts(setup);
      assert.throws(() => driftedService.requestPlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'planner-requirement-drifted-request',
        planId: submitted.plan.id,
        expectedPlanVersion: submitted.plan.version,
        expectedPlanHash: submitted.plan.planHash,
        title: 'Approve drifted planner?',
        question: 'Must reject?',
        context: {},
        options: ['approve', 'reject'],
        riskLevel: 'low',
        expiresAt: '2099-01-01T00:00:00.000Z'
      }), { code: 'PLAN_VALIDATION_STALE' });
      assertMissionFactsUnchanged(
        setup, beforeRequest, 'drifted planner capability must not create an approval decision'
      );
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'planner-requirement-after-request',
      plannerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan, {
        key: 'planner-requirement-approval-request'
      });
      const driftedMatrix = createFixtureRuntimeMatrix({
        identity: setup.identity,
        statuses: completeSupportedStatuses({ supports_resume: 'unknown' })
      });
      const driftedService = createMissionGovernanceService({
        repository: setup.repository, runtimeMatrix: driftedMatrix, clock: setup.clock
      });
      const beforeApproval = missionFacts(setup);
      assert.throws(() => driftedService.resolvePlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'planner-requirement-drifted-approval',
        decisionId: requested.decision.id,
        expectedPlanId: requested.plan.id,
        expectedPlanVersion: requested.plan.version,
        expectedPlanHash: requested.plan.planHash,
        expectedCurrentApprovedPlanId: null,
        outcome: 'approved',
        resolution: { reason: 'must reject drifted planner capability' }
      }), { code: 'PLAN_EVIDENCE_STALE' });
      assertMissionFactsUnchanged(
        setup, beforeApproval, 'drifted planner capability must roll back approval completely'
      );
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'pending');
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  console.log('ok: Lead Planner hard requirements revalidate through submit, review, request and approval');
}

async function reviewAndRevisionCases() {
  let reviewerCalls = 0;
  let revisionCalls = 0;
  const setup = createSetup({
    name: 'review-revision',
    plannerRequirements: { supports_resume: 'supported' },
    reviewerCallbacks: [
      () => {
        reviewerCalls += 1;
        return {
          verdict: 'changes_required',
          findings: [{
            id: 'F-1', code: 'MISSING_FAILURE_BOUNDARY', severity: 'high',
            evidence: 'fixture evidence', recommendation: 'tighten boundary'
          }],
          evidence: { check: 'deterministic' }
        };
      },
      () => {
        reviewerCalls += 1;
        return { verdict: 'approve', findings: [], evidence: 'reviewed' };
      }
    ],
    revise: ({ plan }) => {
      revisionCalls += 1;
      return {
        plan: {
          ...plan,
          risks: [{ description: 'reviewed high risk', severity: 'high' }],
          planning: { ...plan.planning, revision: 1, proposal_id: 'proposal-revised' }
        },
        addressedFindingIds: ['F-1']
      };
    }
  });
  try {
    const original = planV2(setup, [workstream(setup, 'A')], {
      risks: [{ description: 'high risk fixture', severity: 'high' }]
    });
    const { submitted } = startAndSubmit(setup, original);
    assert.equal(submitted.plan.status, 'valid');
    assert.ok(submitted.validation.review_triggers.some(trigger => trigger.code === 'high_risk'));
    const reviewed = setup.service.reviewPlan(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'review-v1',
      planId: submitted.plan.id,
      expectedPlanVersion: submitted.plan.version,
      expectedPlanHash: submitted.plan.planHash
    });
    assert.equal(reviewed.status, 'review_passed_after_revision', JSON.stringify(reviewed.review));
    assert.equal(reviewed.plan.version, 2);
    assert.equal(reviewed.plan.plan.planning.revision, 1);
    assert.equal(reviewerCalls, 2);
    assert.equal(revisionCalls, 1);
    assert.equal(reviewed.plan.validationResult.review_resolution.status, 'addressed');
    assert.equal(reviewed.plan.validationResult.validator_version, 'mission-plan-validator-v2.2');
    assert.equal(reviewed.plan.validationResult.evidence.planner.id, setup.planner.id);
    const repeated = setup.service.reviewPlan(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'review-v2',
      planId: reviewed.plan.id,
      expectedPlanVersion: reviewed.plan.version,
      expectedPlanHash: reviewed.plan.planHash
    });
    assert.equal(repeated.status, 'not_required');
    assert.equal(reviewerCalls, 2);
    const requested = approvalRequest(setup, reviewed.plan, {
      riskLevel: 'high', expiresAt: '2099-01-01T00:00:00.000Z'
    });
    assert.equal(requested.mission.state, 'awaiting_plan_approval');
  } finally { cleanup(setup); }
  console.log('ok: explicit review trigger, at most two reviewers and one persisted revision');
}

async function versionAndExpiryCases() {
  const setup = createSetup({ name: 'versions' });
  try {
    const v1Plan = planV2(setup, [workstream(setup, 'A')]);
    const first = startAndSubmit(setup, v1Plan, 'version-v1');
    const oldRequest = approvalRequest(setup, first.submitted.plan, { key: 'request-v1' });
    const reopened = setup.service.reopenPlanning(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'reopen-v1',
      reason: 'request substantive revision'
    });
    assert.equal(reopened.mission.state, 'planning');
    assert.equal(reopened.cancelledDecisions.length, 1);
    const v2Plan = {
      ...v1Plan,
      planning: { ...v1Plan.planning, proposal_id: 'proposal-v2' },
      workstreams: [workstream(setup, 'A', { goal: 'Deliver revised A' })]
    };
    const second = setup.service.submitPlanDraft(setup.context, {
      missionId: setup.mission.id,
      schemaVersion: 2,
      plan: v2Plan,
      expectedLatestVersion: 1,
      idempotencyKey: 'version-v2'
    });
    assert.equal(second.plan.version, 2);
    assert.equal(second.plan.status, 'valid');
    assert.throws(() => setup.service.resolvePlanApproval(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'stale-approve-v1',
      decisionId: oldRequest.decision.id,
      expectedPlanId: oldRequest.plan.id,
      expectedPlanVersion: oldRequest.plan.version,
      expectedPlanHash: oldRequest.plan.planHash,
      expectedCurrentApprovedPlanId: null,
      outcome: 'approved',
      resolution: { reason: 'stale attempt' }
    }), { code: 'DECISION_ALREADY_RESOLVED' });
    assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'planning');

    const request = approvalRequest(setup, second.plan, {
      key: 'request-v2', expiresAt: '2026-12-27T06:00:01.000Z'
    });
    setup.setNow('2026-12-27T06:00:02.000Z');
    assert.throws(() => setup.service.resolvePlanApproval(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'expired-approve',
      decisionId: request.decision.id,
      expectedPlanId: request.plan.id,
      expectedPlanVersion: request.plan.version,
      expectedPlanHash: request.plan.planHash,
      expectedCurrentApprovedPlanId: null,
      outcome: 'approved',
      resolution: { reason: 'too late' }
    }), { code: 'DECISION_EXPIRED' });
    const system = trusted('system:clock', setup.projectId, 'system');
    const expired = setup.service.expireDecisions(system, {
      missionId: setup.mission.id,
      idempotencyKey: 'expire-scan'
    });
    assert.equal(expired.expiredDecisions.length, 1);
    assert.equal(expired.mission.state, 'planning');
    const repeatedExpire = setup.service.expireDecisions(system, {
      missionId: setup.mission.id,
      idempotencyKey: 'expire-scan-2'
    });
    assert.equal(repeatedExpire.expiredDecisions.length, 0);
    assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
  } finally { cleanup(setup); }
  console.log('ok: new version invalidates old approval, substantive change reapproves and expiry never approves');
}

async function faultInjectionCases() {
  const failurePoints = [
    ['second-task', `CREATE TEMP TRIGGER fault_before_second_task
      BEFORE INSERT ON tasks WHEN NEW.workstream_key = 'B'
      BEGIN SELECT RAISE(ABORT, 'fault before second task'); END`],
    ['dependency', `CREATE TEMP TRIGGER fault_dependency
      BEFORE INSERT ON task_dependencies
      BEGIN SELECT RAISE(ABORT, 'fault dependency'); END`],
    ['event', `CREATE TEMP TRIGGER fault_event
      BEFORE INSERT ON run_events WHEN NEW.type = 'mission.workstreams_materialized'
      BEGIN SELECT RAISE(ABORT, 'fault event'); END`],
    ['receipt', `CREATE TEMP TRIGGER fault_receipt
      BEFORE INSERT ON idempotency_keys WHEN NEW.key GLOB 'mission-v1-*'
      BEGIN SELECT RAISE(ABORT, 'fault receipt'); END`]
  ];
  for (const [name, trigger] of failurePoints) {
    const setup = createSetup({ name });
    try {
      const plan = planV2(setup, [
        workstream(setup, 'A'),
        workstream(setup, 'B'),
        workstream(setup, 'C', { depends_on: ['A', 'B'] })
      ]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      setup.database.exec(trigger);
      const beforeEvents = eventTypes(setup).length;
      assert.throws(() => resolveApprove(setup, requested), /fault/);
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state,
        'awaiting_plan_approval');
      assert.equal(setup.repository.getMissionPlan(setup.projectId, setup.mission.id, submitted.plan.id).status,
        'valid');
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'pending');
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assert.equal(setup.repository.listMissionTaskDependencies(setup.projectId, setup.mission.id).length, 0);
      assert.equal(eventTypes(setup).length, beforeEvents);
      const faultName = /CREATE TEMP TRIGGER (\w+)/.exec(trigger)[1];
      setup.database.exec(`DROP TRIGGER ${faultName}`);
      const recovered = resolveApprove(setup, requested);
      assert.equal(recovered.tasks.length, 3);
      assert.equal(recovered.dependencies.length, 2);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'commit-fault' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      setup.database.exec(`
        CREATE TABLE late_mission_failure(
          bad_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TRIGGER fault_mission_commit
        AFTER INSERT ON idempotency_keys
        WHEN NEW.key GLOB 'mission-v1-*'
        BEGIN
          INSERT INTO late_mission_failure VALUES ('missing-project');
        END;
      `);
      const beforeEvents = eventTypes(setup).length;
      assert.throws(() => resolveApprove(setup, requested, 'commit-fail-key'), /FOREIGN KEY/);
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state,
        'awaiting_plan_approval');
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'pending');
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assert.equal(eventTypes(setup).length, beforeEvents);
      setup.database.exec('DROP TRIGGER fault_mission_commit; DROP TABLE late_mission_failure;');
      const retried = resolveApprove(setup, requested, 'commit-fail-key');
      assert.equal(retried.tasks.length, 1);
      assert.equal(setup.database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(setup.database.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { cleanup(setup); }
  }
  console.log('ok: task, dependency, event and receipt failures roll back approval completely and retry cleanly');
}

async function capabilityAndStalenessCases() {
  {
    const setup = createSetup({
      name: 'profile-own-requirement-unknown',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unknown' }),
      workerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_RUNTIME_REQUIREMENT_UNMET'
        && error.path === '$.workstreams[0].agent_profile_id'));
      assert.equal(submitted.validation.errors.some(error =>
        error.code === 'PLAN_RUNTIME_REQUIREMENT_UNMET'
        && error.path.includes('runtime_requirements')), false);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'profile-own-requirement-unsupported',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unsupported' }),
      workerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_RUNTIME_REQUIREMENT_UNMET'));
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'profile-workstream-requirement-conflict',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unsupported' }),
      workerRequirements: { supports_resume: 'unsupported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        runtime_requirements: { supports_resume: 'supported' }
      })]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_PROFILE_REQUIREMENT_CONFLICT'));
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'unrequired-unknown-single-agent',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unknown' })
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      const requested = approvalRequest(setup, submitted.plan);
      const approved = resolveApprove(setup, requested);
      assert.equal(approved.tasks.length, 1);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'archived-and-forged-identity' });
    try {
      assert.throws(() => setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'forged-context-fields',
        reason: 'must reject overrides',
        actor: 'self-declared-admin',
        projectId: 'foreign-project'
      }), { code: 'INVALID_MISSION_COMMAND' });
      assert.throws(() => setup.service.startPlanning({
        ...setup.context, role:'owner'
      }, {
        missionId: setup.mission.id,
        idempotencyKey: 'spread-context-forgery',
        reason: 'spreading a trusted object must lose the private marker'
      }), { code: 'PERMISSION_DENIED' });
      setup.database.prepare('UPDATE projects SET archived_at = ? WHERE id = ?')
        .run('2026-12-27T06:00:00.000Z', setup.projectId);
      assert.throws(() => setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'archived-start',
        reason: 'archived project'
      }), { code: 'PROJECT_ARCHIVED' });
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'draft');
      assert.equal(eventTypes(setup).includes('mission.planning_started'), false);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'unknown-capability',
      capabilityStatuses: completeSupportedStatuses({ supports_resume: 'unknown' }),
      workerRequirements: { supports_resume: 'supported' }
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        runtime_requirements: { supports_resume: 'supported' }
      })]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.validation.outcome, 'invalid');
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'PLAN_RUNTIME_REQUIREMENT_UNMET'));
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'cross-project-profile' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A', {
        agent_profile_id: 'foreign-profile'
      })]);
      const { submitted } = startAndSubmit(setup, plan);
      assert.ok(submitted.validation.errors.some(error =>
        error.code === 'WORKSTREAM_PROFILE_NOT_FOUND'));
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'writable-planner' });
    try {
      const mission = setup.service.createMission(setup.context, {
        id: `${setup.projectId}_writable`,
        charterVersion: 1,
        goal: 'invalid planner Mission',
        workspaceRoot: 'C:/isolated/mission',
        leadAgentId: setup.worker.id,
        concurrencyLimit: 1,
        budget: { tokens: 100, cost_micros: 100, wall_time_seconds: 10, turns: 2 }
      });
      assert.throws(() => setup.service.startPlanning(setup.context, {
        missionId: mission.id, idempotencyKey: 'writable-start', reason: 'should fail'
      }), { code: 'PLANNER_PROFILE_WRITABLE' });
      assert.equal(setup.repository.getMission(setup.projectId, mission.id).state, 'draft');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'oversized' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'oversized-start', reason: 'start'
      });
      const plan = planV2(setup, [workstream(setup, 'A')], {
        acceptance_criteria: ['x'.repeat(600000)]
      });
      assert.throws(() => setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan,
        expectedLatestVersion: null,
        idempotencyKey: 'oversized-plan'
      }), { code: 'PLAN_TOO_LARGE' });
      assert.equal(setup.repository.listMissionPlans(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'profile-version-stale' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      setup.repository.updateAgentProfile(setup.projectId, setup.worker.id, {
        expectedVersion: setup.worker.version, model: 'fixture-model-v2'
      });
      const beforeStaleRequest = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan), {
        code: 'PLAN_VALIDATION_STALE'
      });
      assertMissionFactsUnchanged(
        setup, beforeStaleRequest, 'stale Profile validation must have no approval side effects'
      );
      assert.equal(setup.repository.listHumanDecisions({
        projectId: setup.projectId, missionId: setup.mission.id, type: 'plan_approval'
      }).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'planner-writable-before-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      setup.repository.updateAgentProfile(setup.projectId, setup.planner.id, {
        expectedVersion: setup.planner.version,
        permissionScope: basePermission({
          tools: ['read_file', 'write_file'], read: ['**'], write: ['src/**']
        })
      });
      const beforeWritablePlanner = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan), {
        code: 'PLAN_VALIDATION_STALE'
      });
      assertMissionFactsUnchanged(
        setup, beforeWritablePlanner, 'writable Lead Planner drift must have no approval side effects'
      );
      assert.equal(setup.repository.listHumanDecisions({
        projectId: setup.projectId, missionId: setup.mission.id, type: 'plan_approval'
      }).length, 0);
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'planner-disabled-before-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      setup.database.prepare(
        "UPDATE agent_profiles SET status = 'disabled', version = version + 1 WHERE id = ?"
      ).run(setup.planner.id);
      const beforeDisabledPlanner = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan), {
        code: 'PLAN_VALIDATION_STALE'
      });
      assertMissionFactsUnchanged(
        setup, beforeDisabledPlanner, 'disabled Lead Planner drift must have no approval side effects'
      );
      assert.equal(setup.repository.listHumanDecisions({
        projectId: setup.projectId, missionId: setup.mission.id, type: 'plan_approval'
      }).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'planner-version-after-request' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      setup.repository.updateAgentProfile(setup.projectId, setup.planner.id, {
        expectedVersion: setup.planner.version, model: 'fixture-planner-v2'
      });
      const beforePlannerEvidenceDrift = missionFacts(setup);
      assert.throws(() => resolveApprove(setup, requested), {
        code: 'PLAN_EVIDENCE_STALE'
      });
      assertMissionFactsUnchanged(
        setup, beforePlannerEvidenceDrift, 'Lead Planner drift must roll back approval completely'
      );
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'pending');
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'profile-disabled' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      setup.database.prepare("UPDATE agent_profiles SET status = 'disabled', version = version + 1 WHERE id = ?")
        .run(setup.worker.id);
      assert.throws(() => resolveApprove(setup, requested), { code: 'PLAN_EVIDENCE_STALE' });
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state,
        'awaiting_plan_approval');
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'catalog-drift' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      const revisedMatrix = createFixtureRuntimeMatrix({
        identity: setup.identity,
        statuses: completeSupportedStatuses({ supports_resume: 'unsupported' })
      });
      const driftedService = createMissionGovernanceService({
        repository: setup.repository,
        runtimeMatrix: revisedMatrix,
        clock: setup.clock
      });
      assert.throws(() => driftedService.resolvePlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'drifted-approval',
        decisionId: requested.decision.id,
        expectedPlanId: requested.plan.id,
        expectedPlanVersion: requested.plan.version,
        expectedPlanHash: requested.plan.planHash,
        expectedCurrentApprovedPlanId: null,
        outcome: 'approved',
        resolution: { reason: 'catalog drifted' }
      }), { code: 'PLAN_EVIDENCE_STALE' });
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  console.log('ok: unknown capability, foreign Profile, writable planner, size, Profile and catalog drift rejected');
}

async function decisionAndLifecycleCases() {
  {
    const setup = createSetup({ name: 'reject-plan' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      const rejected = setup.service.resolvePlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'reject-plan',
        decisionId: requested.decision.id,
        expectedPlanId: requested.plan.id,
        expectedPlanVersion: requested.plan.version,
        expectedPlanHash: requested.plan.planHash,
        expectedCurrentApprovedPlanId: null,
        outcome: 'rejected',
        resolution: { reason: 'out of scope' }
      });
      assert.equal(rejected.mission.state, 'planning');
      assert.equal(rejected.plan.status, 'rejected');
      assert.equal(rejected.tasks.length, 0);
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'block-resume-cancel' });
    try {
      const plan = planV2(setup, [
        workstream(setup, 'A'),
        workstream(setup, 'B', { depends_on: ['A'] })
      ]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      const approved = resolveApprove(setup, requested);
      const decision = setup.service.createHumanDecision(setup.context, {
        missionId: setup.mission.id,
        type: 'clarification',
        title: 'Need answer',
        question: 'Proceed?',
        context: { taskId: approved.tasks[0].id },
        options: ['yes', 'no'],
        riskLevel: 'low',
        idempotencyKey: 'clarification-create'
      });
      const secondDecision = setup.service.createHumanDecision(setup.context, {
        missionId: setup.mission.id,
        type: 'permission_approval',
        title: 'Second pending blocker',
        question: 'Also required?',
        context: { taskId: approved.tasks[0].id },
        options: ['yes', 'no'],
        riskLevel: 'low',
        idempotencyKey: 'second-decision-create'
      });
      const blocked = setup.service.blockMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'block-mission',
        blockerType: 'human_decision',
        decisionId: decision.id,
        reason: 'waiting for owner answer'
      });
      assert.equal(blocked.mission.state, 'blocked');
      const secondMission = setup.service.createMission(setup.context, {
        id: `${setup.projectId}_second`,
        charterVersion: 1,
        goal: 'second',
        workspaceRoot: 'C:/isolated/second',
        leadAgentId: setup.planner.id,
        concurrencyLimit: 1,
        budget: { tokens: 10, cost_micros: 10, wall_time_seconds: 1, turns: 1 }
      });
      assert.throws(() => setup.service.startPlanning(setup.context, {
        missionId: secondMission.id,
        idempotencyKey: 'second-start',
        reason: 'must not bypass blocked active Mission'
      }), { code: 'MISSION_ACTIVE_CONFLICT' });
      assert.throws(() => setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-too-early',
        reason: 'answer missing'
      }), { code: 'MISSION_BLOCKER_PENDING' });
      setup.service.resolveHumanDecision(setup.context, {
        missionId: setup.mission.id,
        decisionId: decision.id,
        outcome: 'approved',
        resolution: { answer: 'yes' },
        idempotencyKey: 'clarification-resolve'
      });
      assert.throws(() => setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-other-pending',
        reason: 'one blocker still pending'
      }), { code: 'MISSION_BLOCKER_PENDING' });
      setup.service.resolveHumanDecision(setup.context, {
        missionId: setup.mission.id,
        decisionId: secondDecision.id,
        outcome: 'cancelled',
        resolution: { reason: 'not needed for this resume' },
        idempotencyKey: 'second-decision-cancel'
      });
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-resolved',
        reason: 'owner answered'
      });
      assert.equal(resumed.mission.state, 'running');
      assert.equal(resumed.executionRestarted, false);
      assertNoExecutionArtifacts(setup);

      const run = setup.repository.createAgentRun({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        agentProfileId: setup.worker.id,
        expectedProfileVersion: setup.worker.version,
        runType: 'execution',
        taskId: approved.tasks[0].id
      });
      assert.equal(run.state, 'pending');
      assert.throws(() => setup.service.cancelMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'cancel-active-work',
        reason: 'must not hide active Run'
      }), { code: 'MISSION_ACTIVE_WORK_REQUIRES_RECOVERY' });
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'running');
      assert.throws(() => setup.service.enterSynthesis(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'synthesis-incomplete',
        reason: 'incomplete'
      }), { code: 'MISSION_WORK_INCOMPLETE' });
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'cancel-terminal' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'cancel-start', reason: 'start'
      });
      const cancelled = setup.service.cancelMission(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'cancel-mission', reason: 'stop planning'
      });
      assert.equal(cancelled.mission.state, 'cancelled');
      assert.throws(() => setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'restart-terminal', reason: 'not allowed'
      }), { code: 'MISSION_TRANSITION_INVALID' });
      const system = trusted('system:fail', setup.projectId, 'system');
      assert.throws(() => setup.service.failMission(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'manager-fail', failureCode: 'X', reason: 'denied'
      }), { code: 'PERMISSION_DENIED' });
      assert.throws(() => setup.service.failMission(system, {
        missionId: setup.mission.id, idempotencyKey: 'system-fail-terminal', failureCode: 'X', reason: 'terminal'
      }), { code: 'MISSION_TRANSITION_INVALID' });
      assert.throws(() => setup.service.enterSynthesis(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'wrong-state-synthesis'
      }), { code: 'MISSION_TRANSITION_INVALID' });
      assert.throws(() => setup.service.rejectFinalMission(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'wrong-state-reject',
        decisionId: 'none', reason: 'wrong state'
      }), { code: 'MISSION_TRANSITION_INVALID' });
      assert.throws(() => setup.service.markAwaitingReview(setup.context, {
        missionId: setup.mission.id
      }), { code: 'MISSION_EVIDENCE_UNAVAILABLE' });
      assert.throws(() => setup.service.completeMission(setup.context, {
        missionId: setup.mission.id
      }), { code: 'MISSION_EVIDENCE_UNAVAILABLE' });
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'uncertain-run-cancel' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      const approved = resolveApprove(setup, requested);
      const run = setup.repository.createAgentRun({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        agentProfileId: setup.worker.id,
        expectedProfileVersion: setup.worker.version,
        runType: 'execution',
        taskId: approved.tasks[0].id
      });
      const bound = setup.repository.bindRunWorkspace({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        runId: run.id,
        expectedVersion: run.version,
        worktreePath: `C:/isolated/uncertain-${run.id}`,
        branch: `branch-${run.id}`,
        baseCommit: '0123456789abcdef'
      });
      setup.repository.enqueueRunDispatch({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        runId: run.id,
        actor: 'dispatcher',
        expectedVersion: bound.version,
        idempotencyKey: `uncertain-queue-${run.id}`
      });
      const lease = setup.repository.claimRunLease({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        runId: run.id,
        actor: 'worker',
        idempotencyKey: `uncertain-claim-${run.id}`,
        ttlSeconds: 60
      });
      setup.repository.beginRunLaunch({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        runId: run.id,
        actor: 'worker',
        expectedGeneration: lease.generation,
        idempotencyKey: `uncertain-launch-${run.id}`
      });
      setup.repository.markRunUncertain({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        runId: run.id,
        actor: 'worker',
        expectedGeneration: lease.generation,
        idempotencyKey: `uncertain-mark-${run.id}`,
        failureCode: 'EXECUTION_UNCERTAIN',
        failureSummary: 'fixture connection lost after launch'
      });
      assert.throws(() => setup.service.cancelMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'cancel-uncertain',
        reason: 'uncertain execution must not be hidden'
      }), { code: 'MISSION_ACTIVE_WORK_REQUIRES_RECOVERY' });
      assert.equal(setup.repository.getRunDispatch({
        projectId: setup.projectId, missionId: setup.mission.id, runId: run.id
      }).status, 'uncertain');
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'running');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'system-fail' });
    try {
      setup.service.startPlanning(setup.context, {
        missionId: setup.mission.id, idempotencyKey: 'fail-start', reason: 'start'
      });
      const system = trusted('system:fail', setup.projectId, 'system');
      const failed = setup.service.failMission(system, {
        missionId: setup.mission.id,
        idempotencyKey: 'system-fail',
        failureCode: 'PLANNER_UNAVAILABLE',
        reason: 'no compatible planner evidence'
      });
      assert.equal(failed.mission.state, 'failed');
    } finally { cleanup(setup); }
  }
  console.log('ok: plan rejection, blocked slot, evidence-gated resume/cancel/fail and terminal rejection');
}

async function genericDecisionCases() {
  const setup = createSetup({ name: 'decisions' });
  try {
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan);
    const approved = resolveApprove(setup, requested);
    const task = approved.tasks[0];
    const secondMission = setup.service.createMission(setup.context, {
      id: `${setup.projectId}_decision_second`,
      charterVersion: 1,
      goal: 'second mission for relation check',
      workspaceRoot: 'C:/isolated/second-decision',
      leadAgentId: setup.planner.id,
      concurrencyLimit: 1,
      budget: { tokens: 10, cost_micros: 10, wall_time_seconds: 1, turns: 1 }
    });
    assert.throws(() => setup.service.createHumanDecision(setup.context, {
      missionId: secondMission.id,
      planId: submitted.plan.id,
      type: 'scope_conflict',
      title: 'Cross Mission relation',
      question: 'Must fail?',
      options: ['yes', 'no'],
      riskLevel: 'low',
      idempotencyKey: 'cross-mission-plan'
    }), { code: 'PLAN_NOT_FOUND' });
    assert.throws(() => setup.service.createHumanDecision(
      trusted('owner', 'foreign-project', 'manager'), {
        missionId: setup.mission.id,
        type: 'clarification',
        title: 'Cross Project', question: 'Must fail?',
        options: ['yes'], riskLevel: 'low', idempotencyKey: 'cross-project-decision'
      }
    ), { code: 'PROJECT_NOT_FOUND' });
    const run = setup.repository.createAgentRun({
      projectId: setup.projectId,
      missionId: setup.mission.id,
      agentProfileId: setup.worker.id,
      expectedProfileVersion: setup.worker.version,
      runType: 'execution',
      taskId: task.id
    });
    const types = [
      ['clarification', {}],
      ['scope_conflict', { planId: submitted.plan.id }],
      ['budget_override', {}],
      ['permission_approval', {}],
      ['run_recovery', { runId: run.id }],
      ['synthesis_exception', { planId: submitted.plan.id }],
      ['final_acceptance', { planId: submitted.plan.id }]
    ];
    const decisions = [];
    for (const [type, relation] of types) {
      const deadline = type === 'permission_approval' ? '2099-01-01T00:00:00.000Z' : null;
      const decision = setup.service.createHumanDecision(setup.context, {
        missionId: setup.mission.id,
        ...relation,
        type,
        title: `${type} title`,
        question: `${type} question`,
        context: { fixture: type },
        options: ['yes', 'no'],
        riskLevel: type === 'permission_approval' ? 'high' : 'low',
        expiresAt: deadline,
        idempotencyKey: `create-${type}`
      });
      assert.equal(decision.status, 'pending');
      assert.equal(decision.type, type);
      assert.ok(decision.options.length > 0);
      decisions.push(decision);
    }
    assert.throws(() => setup.service.createHumanDecision(setup.context, {
      missionId: setup.mission.id,
      type: 'plan_approval',
      title: 'wrong entrance',
      question: 'wrong entrance?',
      options: ['yes', 'no'],
      riskLevel: 'low',
      idempotencyKey: 'generic-plan-approval'
    }), { code: 'UNSUPPORTED_DECISION_TYPE' });
    assert.throws(() => setup.service.createHumanDecision(setup.context, {
      missionId: setup.mission.id,
      type: 'clarification',
      title: 'No options',
      question: 'Must fail?',
      options: [],
      riskLevel: 'low',
      idempotencyKey: 'empty-options'
    }), { code: 'INVALID_DECISION' });
    assert.throws(() => setup.service.createHumanDecision(setup.context, {
      missionId: setup.mission.id,
      type: 'clarification',
      title: 'Forged identity',
      question: 'Must fail?',
      options: ['yes'],
      riskLevel: 'low',
      requestedBy: 'forged-admin',
      resolvedAt: '2000-01-01T00:00:00.000Z',
      idempotencyKey: 'forged-decision-person'
    }), { code: 'INVALID_MISSION_COMMAND' });
    assert.throws(() => setup.service.createHumanDecision(setup.context, {
      missionId: setup.mission.id,
      type: 'permission_approval',
      title: 'Bad deadline',
      question: 'Must fail?',
      options: ['yes'],
      riskLevel: 'high',
      expiresAt: 'not-a-timestamp',
      idempotencyKey: 'bad-deadline'
    }), { code: 'DECISION_ALREADY_EXPIRED' });
    const clarification = decisions.find(item => item.type === 'clarification');
    assert.throws(() => setup.service.resolveHumanDecision(setup.context, {
      missionId: setup.mission.id,
      decisionId: clarification.id,
      outcome: 'approved',
      resolution: { answer: 'forged' },
      resolvedBy: 'forged-admin',
      resolvedAt: '2000-01-01T00:00:00.000Z',
      idempotencyKey: 'forged-resolver'
    }), { code: 'INVALID_MISSION_COMMAND' });
    const resolved = setup.service.resolveHumanDecision(setup.context, {
      missionId: setup.mission.id,
      decisionId: clarification.id,
      outcome: 'approved',
      resolution: { answer: 'yes' },
      idempotencyKey: 'resolve-clarification'
    });
    assert.equal(resolved.status, 'approved');
    assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'running');
    assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 1);
    assert.throws(() => setup.service.resolveHumanDecision(setup.context, {
      missionId: setup.mission.id,
      decisionId: clarification.id,
      outcome: 'rejected',
      resolution: { answer: 'no' },
      idempotencyKey: 'resolve-clarification-again'
    }), { code: 'DECISION_ALREADY_RESOLVED' });
    assert.throws(() => setup.service.createHumanDecision(setup.context, {
      missionId: setup.mission.id,
      type: 'permission_approval',
      title: 'No deadline',
      question: 'Should fail?',
      options: ['yes'],
      riskLevel: 'high',
      idempotencyKey: 'high-risk-no-deadline'
    }), { code: 'DECISION_DEADLINE_REQUIRED' });
    setup.setNow('2099-01-01T00:00:00.000Z');
    const high = decisions.find(item => item.type === 'permission_approval');
    assert.throws(() => setup.service.resolveHumanDecision(setup.context, {
      missionId: setup.mission.id,
      decisionId: high.id,
      outcome: 'approved',
      resolution: { answer: 'late yes' },
      idempotencyKey: 'late-permission'
    }), { code: 'DECISION_EXPIRED' });
    const system = trusted('system:clock', setup.projectId, 'system');
    const sweep = setup.service.expireDecisions(system, {
      missionId: setup.mission.id,
      idempotencyKey: 'expire-generic'
    });
    assert.ok(sweep.expiredDecisions.some(item => item.id === high.id));
    assert.equal(setup.repository.getHumanDecision({
      projectId: setup.projectId, missionId: setup.mission.id, id: high.id
    }).status, 'expired');
  } finally { cleanup(setup); }
  console.log('ok: all eight Decision types, explicit options/risk/deadlines, mutual exclusion and no side effects');
}

async function reviewEscalationRestartCase() {
  const file = path.join(ROOT, 'review-escalation.db');
  let reviewerCalls = 0;
  const reviewer = {
    id: 'reviewer_escalate',
    review: () => {
      reviewerCalls += 1;
      return {
        verdict: 'changes_required',
        findings: [{
          id: 'ESC-1', code: 'UNRESOLVED_RISK', severity: 'high',
          evidence: 'fixture', recommendation: 'request human decision'
        }],
        evidence: 'fixture evidence'
      };
    }
  };
  let setup = createSetup({ name: 'review-escalation', file, reviewerCallbacks: [reviewer] });
  const plan = planV2(setup, [workstream(setup, 'A')], {
    risks: [{ description: 'escalated risk', severity: 'high' }]
  });
  const { submitted } = startAndSubmit(setup, plan);
  const escalated = setup.service.reviewPlan(setup.context, {
    missionId: setup.mission.id,
    idempotencyKey: 'review-escalate',
    planId: submitted.plan.id,
    expectedPlanVersion: submitted.plan.version,
    expectedPlanHash: submitted.plan.planHash
  });
  assert.equal(escalated.status, 'awaiting_human');
  assert.equal(escalated.mission.state, 'blocked');
  assert.equal(escalated.decision.type, 'clarification');
  assert.equal(reviewerCalls, 1);
  setup.database.close();

  const restarted = createSetupFromFile({
    file, setup, reviewerCallbacks: [reviewer]
  });
  setup = restarted;
  try {
    const repeated = setup.service.reviewPlan(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'review-after-restart',
      planId: submitted.plan.id,
      expectedPlanVersion: submitted.plan.version,
      expectedPlanHash: submitted.plan.planHash
    });
    assert.equal(repeated.status, 'awaiting_human');
    assert.equal(reviewerCalls, 1);
    setup.service.resolveHumanDecision(setup.context, {
      missionId: setup.mission.id,
      decisionId: escalated.decision.id,
      outcome: 'approved',
      resolution: {
        decision: 'allow_original',
        reason: 'human explicitly allows the reviewed original version'
      },
      idempotencyKey: 'resolve-escalation'
    });
    const resumed = setup.service.resumeMission(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'resume-after-human',
      reason: 'human reviewed triggers'
    });
    assert.equal(resumed.mission.state, 'planning');
    const request = approvalRequest(setup, submitted.plan, {
      key: 'request-after-human', riskLevel: 'high',
      expiresAt: '2099-01-01T00:00:00.000Z'
    });
    assert.equal(request.mission.state, 'awaiting_plan_approval');
    assert.equal(reviewerCalls, 1);
  } finally { cleanup(setup); }
  console.log('ok: no Reviewers escalates to blocked human Decision; restart/replay cannot reset limits');
}

async function revisionStillUnresolvedCase() {
  let reviewerCalls = 0;
  let revisionCalls = 0;
  const setup = createSetup({
    name: 'revision-unresolved',
    reviewerCallbacks: [() => {
      reviewerCalls += 1;
      return {
        verdict: 'changes_required',
        findings: [{
          id: 'UNRESOLVED-1', code: 'MISSING_EVIDENCE', severity: 'high',
          evidence: 'fixture', recommendation: 'provide evidence'
        }],
        evidence: { check: 'fixture' }
      };
    }],
    revise: ({ plan }) => {
      revisionCalls += 1;
      return {
        plan: {
          ...plan,
          planning: { ...plan.planning, revision: 1, proposal_id: 'proposal-unresolved' }
        },
        addressedFindingIds: []
      };
    }
  });
  try {
    const plan = planV2(setup, [workstream(setup, 'A')], {
      risks: [{ description: 'high risk', severity: 'high' }]
    });
    const { submitted } = startAndSubmit(setup, plan);
    const result = setup.service.reviewPlan(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'review-unresolved',
      planId: submitted.plan.id,
      expectedPlanVersion: submitted.plan.version,
      expectedPlanHash: submitted.plan.planHash
    });
    assert.equal(result.status, 'awaiting_human');
    assert.equal(result.mission.state, 'blocked');
    assert.equal(result.plan.version, 2);
    assert.equal(result.plan.status, 'invalid');
    assert.ok(result.plan.validationResult.errors.some(error =>
      error.code === 'PLAN_REVIEW_FINDINGS_UNRESOLVED'));
    assert.equal(reviewerCalls, 1);
    assert.equal(revisionCalls, 1);
    assert.throws(() => setup.service.reviewPlan(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'review-unresolved-2',
      planId: result.plan.id,
      expectedPlanVersion: result.plan.version,
      expectedPlanHash: result.plan.planHash
    }), { code: 'PLAN_NOT_VALID' });
    assert.equal(reviewerCalls, 1);
    assert.equal(revisionCalls, 1);
  } finally { cleanup(setup); }
  {
    let calls = 0;
    const failing = createSetup({
      name: 'reviewer-failure',
      reviewerCallbacks: [() => {
        calls += 1;
        throw Object.assign(new Error('fixture reviewer unavailable'), { code: 'REVIEWER_UNAVAILABLE' });
      }]
    });
    try {
      const plan = planV2(failing, [workstream(failing, 'A')], {
        risks: [{ description: 'high risk', severity: 'high' }]
      });
      const { submitted } = startAndSubmit(failing, plan);
      const result = failing.service.reviewPlan(failing.context, {
        missionId: failing.mission.id,
        idempotencyKey: 'reviewer-failure',
        planId: submitted.plan.id,
        expectedPlanVersion: submitted.plan.version,
        expectedPlanHash: submitted.plan.planHash
      });
      assert.equal(result.status, 'awaiting_human');
      assert.equal(result.mission.state, 'blocked');
      assert.equal(calls, 1);
      assert.ok(eventTypes(failing).includes('plan.review.completed'));
    } finally { cleanup(failing); }
  }
  console.log('ok: unresolved findings persist one revision, invalid version and human escalation');
}

async function reviewProvenanceCases() {
  for (const type of ['clarification', 'scope_conflict']) {
    const setup = createSetup({ name: `forged-review-${type}` });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')], {
        risks: [{ description: 'requires trusted review', severity: 'high' }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      const beforeRequiredReview = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan), {
        code: 'PLAN_REVIEW_REQUIRED'
      });
      assertMissionFactsUnchanged(
        setup, beforeRequiredReview, 'missing trusted review must have no approval side effects'
      );
      const forged = setup.service.createHumanDecision(setup.context, {
        missionId: setup.mission.id,
        ...(type === 'scope_conflict' ? { planId: submitted.plan.id } : {}),
        type,
        title: 'Ordinary decision cannot replace review',
        question: 'Only naming preference?',
        context: {
          reason: 'forged review approval',
          planBinding: {
            projectId: setup.projectId, missionId: setup.mission.id,
            planId: submitted.plan.id, planVersion: submitted.plan.version,
            planHash: submitted.plan.planHash
          },
          evidenceFingerprint: submitted.plan.validationResult.evidence.fingerprint,
          reviewTriggers: submitted.plan.validationResult.review_triggers,
          trustedReview: true
        },
        options: ['allow_original', 'accept_findings'],
        riskLevel: 'low',
        idempotencyKey: `forged-review-create-${type}`
      });
      setup.service.blockMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: `forged-review-block-${type}`,
        blockerType: 'human_decision',
        decisionId: forged.id,
        reason: 'test ordinary server mission.blocked cannot prove review provenance'
      });
      resolveReviewDecision(
        setup, forged, 'allow_original', `forged-review-resolve-${type}`
      );
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: `forged-review-resume-${type}`,
        reason: 'ordinary decision resolved'
      });
      assert.equal(resumed.mission.state, 'planning');
      const beforeRejectedApproval = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan, {
        key: `forged-review-request-${type}`
      }), { code: 'PLAN_REVIEW_REQUIRED' });
      assertMissionFactsUnchanged(
        setup, beforeRejectedApproval, `forged ${type} review approval must have no side effects`
      );
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assert.equal(setup.repository.listHumanDecisions({
        projectId: setup.projectId, missionId: setup.mission.id, type: 'plan_approval'
      }).length, 0);
      assert.equal(eventTypes(setup).includes('mission.plan_approved'), false);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    let reviewerCalls = 0;
    const setup = createSetup({
      name: 'pending-clarification-does-not-preempt-review',
      reviewerCallbacks: [() => {
        reviewerCalls += 1;
        return { verdict: 'approve', findings: [], evidence: 'reviewed independently' };
      }]
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')], {
        risks: [{ description: 'high risk', severity: 'high' }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      setup.service.createHumanDecision(setup.context, {
        missionId: setup.mission.id,
        type: 'clarification',
        title: 'Unrelated naming question',
        question: 'Which fixture label?',
        context: { unrelated: true },
        options: ['one', 'two'],
        riskLevel: 'low',
        idempotencyKey: 'unrelated-pending-clarification'
      });
      const reviewed = setup.service.reviewPlan(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'review-with-ordinary-pending',
        planId: submitted.plan.id,
        expectedPlanVersion: submitted.plan.version,
        expectedPlanHash: submitted.plan.planHash
      });
      assert.equal(reviewed.status, 'review_passed');
      assert.equal(reviewerCalls, 1);
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'planning');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'review-accept-findings-requires-replan',
      reviewerCallbacks: [() => ({
        verdict: 'changes_required',
        findings: [{
          id: 'PLAN-FIX-1', code: 'PLAN_SCOPE_TOO_WIDE', severity: 'high',
          evidence: 'fixture evidence', recommendation: 'narrow or revise the plan'
        }],
        evidence: 'independent structured finding'
      })]
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')], {
        risks: [{ description: 'high risk', severity: 'high' }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      const escalated = setup.service.reviewPlan(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'review-findings',
        planId: submitted.plan.id,
        expectedPlanVersion: submitted.plan.version,
        expectedPlanHash: submitted.plan.planHash
      });
      assert.equal(escalated.status, 'awaiting_human');
      resolveReviewDecision(
        setup, escalated.decision, 'accept_findings', 'accept-review-findings'
      );
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-accepted-findings',
        reason: 'human accepted findings and requires a new version'
      });
      assert.equal(resumed.mission.state, 'planning');
      const beforeOldVersionApproval = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan, {
        key: 'request-with-accepted-findings'
      }), { code: 'PLAN_REVIEW_CHANGES_REQUIRED' });
      assertMissionFactsUnchanged(
        setup, beforeOldVersionApproval, 'accepted findings must not approve old version'
      );
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      const revisedPlan = structuredClone(plan);
      revisedPlan.risks = [];
      revisedPlan.planning = {
        revision: 0,
        planner_profile_id: setup.planner.id,
        proposal_id: 'proposal-after-accepted-findings'
      };
      const revised = setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan: revisedPlan,
        expectedLatestVersion: 1,
        idempotencyKey: 'submit-revised-after-findings'
      });
      assert.equal(revised.plan.version, 2);
      assert.equal(revised.plan.status, 'valid');
      const revisedRequest = approvalRequest(setup, revised.plan, {
        key: 'request-revised-after-findings'
      });
      assert.equal(revisedRequest.plan.id, revised.plan.id);
      assert.equal(revisedRequest.mission.state, 'awaiting_plan_approval');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({
      name: 'review-reject-plan',
      reviewerCallbacks: [() => ({
        verdict: 'changes_required',
        findings: [{
          id: 'PLAN-REJECT-1', code: 'PLAN_SCOPE_UNSAFE', severity: 'high',
          evidence: 'fixture evidence', recommendation: 'reject this version'
        }],
        evidence: 'independent structured finding'
      })]
    });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')], {
        risks: [{ description: 'high risk', severity: 'high' }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      const escalated = setup.service.reviewPlan(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'review-for-rejection',
        planId: submitted.plan.id,
        expectedPlanVersion: submitted.plan.version,
        expectedPlanHash: submitted.plan.planHash
      });
      resolveReviewDecision(
        setup, escalated.decision, 'reject_plan', 'reject-reviewed-plan', 'rejected'
      );
      setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-rejected-review',
        reason: 'human rejected the reviewed plan'
      });
      const beforeRejectedReview = missionFacts(setup);
      assert.throws(() => approvalRequest(setup, submitted.plan, {
        key: 'request-rejected-review'
      }), { code: 'PLAN_REVIEW_REJECTED' });
      assertMissionFactsUnchanged(
        setup, beforeRejectedReview, 'rejected review must not materialize work'
      );
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
    } finally { cleanup(setup); }
  }
  console.log('ok: review provenance, generic-decision isolation and explicit human outcomes');
}

async function reviewCompletionCases() {
  const file = path.join(ROOT, 'review-completion.db');
  let reviewerCalls = 0;
  const reviewer = () => {
    reviewerCalls += 1;
    return { verdict: 'approve', findings: [], evidence: 'single reviewer approved' };
  };
  let setup = createSetup({
    name: 'review-completion', file, reviewerCallbacks: [reviewer]
  });
  const plan = planV2(setup, [workstream(setup, 'A')], {
    risks: [{ description: 'high risk', severity: 'high' }]
  });
  const { submitted } = startAndSubmit(setup, plan);
  const request = (key) => setup.service.reviewPlan(setup.context, {
    missionId: setup.mission.id,
    idempotencyKey: key,
    planId: submitted.plan.id,
    expectedPlanVersion: submitted.plan.version,
    expectedPlanHash: submitted.plan.planHash
  });
  try {
    assert.equal(request('review-completed-first').status, 'review_passed');
    assert.equal(reviewerCalls, 1);
    const sameKey = request('review-completed-first');
    assert.equal(sameKey.replayed, true);
    assert.equal(sameKey.status, 'review_passed');
    assert.equal(reviewerCalls, 1);
    const differentKey = request('review-completed-second');
    assert.equal(differentKey.status, 'review_passed');
    assert.equal(differentKey.review.completed, true);
    assert.equal(reviewerCalls, 1);
    assert.equal(setup.repository.listHumanDecisions({
      projectId: setup.projectId, missionId: setup.mission.id
    }).length, 0);
    assert.equal(eventTypes(setup).includes('mission.blocked'), false);
    assert.equal(setup.repository.listRunEventsAfterCursor({
      projectId: setup.projectId, missionId: setup.mission.id, limit: 200
    }).filter(event => event.type === 'plan.review.completed').length, 1);
    setup.database.close();
    setup = createSetupFromFile({ file, setup, reviewerCallbacks: [reviewer] });
    const afterRestart = request('review-completed-after-restart');
    assert.equal(afterRestart.status, 'review_passed');
    assert.equal(reviewerCalls, 1);
    assert.equal(setup.repository.listHumanDecisions({
      projectId: setup.projectId, missionId: setup.mission.id
    }).length, 0);
    const requested = approvalRequest(setup, submitted.plan, {
      key: 'request-after-completed-review', riskLevel: 'high',
      expiresAt: '2099-01-01T00:00:00.000Z'
    });
    assert.equal(requested.mission.state, 'awaiting_plan_approval');
  } finally { cleanup(setup); }
  {
    let firstCalls = 0;
    let secondCalls = 0;
    const twoReviewerSetup = createSetup({
      name: 'two-reviewer-completion',
      reviewerCallbacks: [
        { id: 'reviewer_a', review: () => {
          firstCalls += 1;
          return { verdict: 'approve', findings: [], evidence: 'reviewer a' };
        } },
        { id: 'reviewer_b', review: () => {
          secondCalls += 1;
          return { verdict: 'approve', findings: [], evidence: 'reviewer b' };
        } }
      ]
    });
    try {
      const twoPlan = planV2(twoReviewerSetup, [workstream(twoReviewerSetup, 'A')], {
        risks: [{ description: 'high risk', severity: 'high' }]
      });
      const { submitted: twoSubmitted } = startAndSubmit(twoReviewerSetup, twoPlan);
      const review = (key) => twoReviewerSetup.service.reviewPlan(twoReviewerSetup.context, {
        missionId: twoReviewerSetup.mission.id,
        idempotencyKey: key,
        planId: twoSubmitted.plan.id,
        expectedPlanVersion: twoSubmitted.plan.version,
        expectedPlanHash: twoSubmitted.plan.planHash
      });
      assert.equal(review('two-reviewers-first').status, 'review_passed');
      assert.equal(firstCalls, 1);
      assert.equal(secondCalls, 1);
      assert.equal(review('two-reviewers-second').status, 'review_passed');
      assert.equal(firstCalls, 1);
      assert.equal(secondCalls, 1);
      assert.equal(twoReviewerSetup.repository.listHumanDecisions({
        projectId: twoReviewerSetup.projectId, missionId: twoReviewerSetup.mission.id
      }).length, 0);
    } finally { cleanup(twoReviewerSetup); }
  }
  console.log('ok: completed Plan review is terminal across keys/restarts and never blocks again');
}

async function blockedPlanApprovalResumeCases() {
  {
    const setup = createSetup({ name: 'resume-preserved-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan, {
        key: 'preserved-approval-request'
      });
      const unrelated = setup.service.createHumanDecision(setup.context, {
        missionId: setup.mission.id,
        type: 'clarification',
        title: 'Other pending decision',
        question: 'Resolve explicitly?',
        context: { unrelated: true },
        options: ['yes', 'no'],
        riskLevel: 'low',
        idempotencyKey: 'preserved-other-pending'
      });
      const blocked = setup.service.blockMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'block-with-waiting-approval',
        blockerType: 'external_dependency',
        reason: 'temporary external dependency'
      });
      assert.equal(blocked.mission.state, 'blocked');
      assert.equal(blocked.blocker.originalWaitingApproval.decisionId, requested.decision.id);
      const beforeBlockedResume = missionFacts(setup);
      assert.throws(() => setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-before-other-decision',
        reason: 'other pending decision still blocks',
        evidence: { dependency: 'resolved' }
      }), error => error.code === 'MISSION_BLOCKER_PENDING'
        && error.details.pendingDecisionIds.includes(unrelated.id)
        && !error.details.pendingDecisionIds.includes(requested.decision.id));
      assertMissionFactsUnchanged(
        setup, beforeBlockedResume, 'rejected resume must not change persisted facts'
      );
      setup.service.resolveHumanDecision(setup.context, {
        missionId: setup.mission.id,
        decisionId: unrelated.id,
        outcome: 'approved',
        resolution: { answer: 'resolved' },
        idempotencyKey: 'resolve-unrelated-before-resume'
      });
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-preserving-approval',
        reason: 'dependency resolved and other decision closed',
        evidence: { dependency: 'resolved' }
      });
      assert.equal(resumed.mission.state, 'awaiting_plan_approval');
      assert.equal(resumed.awaitingApprovalPreserved, true);
      assert.equal(resumed.waitingApprovalOutcome, 'preserved');
      assert.equal(resumed.decision.id, requested.decision.id);
      assert.equal(resumed.decision.status, 'pending');
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      const replayedResume = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-preserving-approval',
        reason: 'dependency resolved and other decision closed',
        evidence: { dependency: 'resolved' }
      });
      assert.equal(replayedResume.replayed, true);
      assert.equal(replayedResume.mission.state, 'awaiting_plan_approval');
      const approved = resolveApprove(setup, requested, 'approve-after-resume');
      assert.equal(approved.tasks.length, 1);
      const approvedReplay = resolveApprove(setup, requested, 'approve-after-resume');
      assert.equal(approvedReplay.replayed, true);
      assert.deepEqual(
        approvedReplay.tasks.map(task => task.id), approved.tasks.map(task => task.id)
      );
      assert.throws(() => resolveApprove(setup, requested, 'different-approval-key'), {
        code: 'DECISION_ALREADY_RESOLVED'
      });
      const events = setup.repository.listRunEventsAfterCursor({
        projectId: setup.projectId, missionId: setup.mission.id, limit: 200
      });
      assert.equal(events.filter(event =>
        event.type === 'mission.plan_approved'
        && event.payload.planId === submitted.plan.id
      ).length, 1);
      assert.equal(events.filter(event =>
        event.type === 'human_decision.resolved'
        && event.payload.decisionId === requested.decision.id
      ).length, 1);
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 1);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'resume-expired-unswept-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan, {
        key: 'unswept-expiry-request',
        expiresAt: '2026-12-27T06:00:01.000Z'
      });
      setup.service.blockMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'block-before-unswept-expiry',
        blockerType: 'external_dependency',
        reason: 'block until after approval deadline'
      });
      setup.setNow('2026-12-27T06:00:02.000Z');
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-expired-unswept',
        reason: 'dependency resolved after approval expiry',
        evidence: { dependency: 'resolved' }
      });
      assert.equal(resumed.mission.state, 'planning');
      assert.equal(resumed.awaitingApprovalPreserved, false);
      assert.equal(resumed.waitingApprovalOutcome, 'expired');
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'expired');
      const beforeLateApproval = missionFacts(setup);
      assert.throws(() => resolveApprove(setup, requested, 'late-after-unswept-expiry'), {
        code: 'DECISION_ALREADY_RESOLVED'
      });
      assertMissionFactsUnchanged(
        setup, beforeLateApproval, 'late approval must not add a second resolution'
      );
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assert.equal(eventTypes(setup).includes('mission.plan_approved'), false);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'resume-expired-scanned-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan, {
        key: 'scanned-expiry-request',
        expiresAt: '2026-12-27T06:00:01.000Z'
      });
      setup.service.blockMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'block-before-scanned-expiry',
        blockerType: 'external_dependency',
        reason: 'block until after approval deadline'
      });
      setup.setNow('2026-12-27T06:00:01.000Z');
      const system = trusted('system:clock', setup.projectId, 'system');
      const sweep = setup.service.expireDecisions(system, {
        missionId: setup.mission.id,
        idempotencyKey: 'scan-expiry-while-blocked'
      });
      assert.equal(sweep.mission.state, 'blocked');
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'expired');
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-expired-scanned',
        reason: 'dependency resolved after scan',
        evidence: { dependency: 'resolved' }
      });
      assert.equal(resumed.mission.state, 'planning');
      assert.equal(resumed.waitingApprovalOutcome, 'expired');
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'resume-invalidated-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan, {
        key: 'invalidated-approval-request'
      });
      setup.service.blockMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'block-before-evidence-drift',
        blockerType: 'external_dependency',
        reason: 'block before Profile changes'
      });
      setup.repository.updateAgentProfile(setup.projectId, setup.planner.id, {
        expectedVersion: setup.planner.version, model: 'fixture-planner-blocked-v2'
      });
      const resumed = setup.service.resumeMission(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'resume-evidence-drift',
        reason: 'resolve dependency after evidence became stale',
        evidence: { dependency: 'resolved' }
      });
      assert.equal(resumed.mission.state, 'planning');
      assert.equal(resumed.awaitingApprovalPreserved, false);
      assert.equal(resumed.waitingApprovalOutcome, 'invalidated');
      assert.equal(setup.repository.getHumanDecision({
        projectId: setup.projectId, missionId: setup.mission.id, id: requested.decision.id
      }).status, 'cancelled');
      assert.throws(() => resolveApprove(setup, requested, 'approve-invalidated'), {
        code: 'DECISION_ALREADY_RESOLVED'
      });
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id).length, 0);
      assertNoExecutionArtifacts(setup);
    } finally { cleanup(setup); }
  }
  console.log('ok: blocked Plan approval is precisely bound, resumed once and never left expired/stale');
}

async function planReplacementAndInterfaceCases() {
  {
    const setup = createSetup({ name: 'interface-contract' });
    try {
      const a = workstream(setup, 'A', {
        read_only_scope: ['src/a/**', 'src/shared/**'],
        write_scope: ['src/a/**'],
        interface_contracts: ['API-1'],
        shared_files: ['src/shared/contract.json']
      });
      const b = workstream(setup, 'B', {
        read_only_scope: ['src/b/**', 'src/shared/**'],
        write_scope: ['src/b/**'],
        interface_contracts: ['API-1'],
        shared_files: ['src/shared/contract.json']
      });
      const plan = planV2(setup, [a, b], {
        interfaces: [{
          id: 'API-1',
          version: 1,
          description: 'A produces the contract consumed by B',
          producers: ['A'],
          consumers: ['B']
        }],
        shared_files: [{
          path: 'src/shared/contract.json',
          access: 'read_only',
          writers: [],
          readers: ['A', 'B']
        }]
      });
      const { submitted } = startAndSubmit(setup, plan);
      assert.equal(submitted.plan.status, 'valid');
      assert.equal(submitted.validation.review_triggers.length, 0);
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'approved-plan-replacement' });
    try {
      const firstPlan = planV2(setup, [workstream(setup, 'A')]);
      const firstSubmission = startAndSubmit(setup, firstPlan, 'replace-v1');
      const firstRequest = approvalRequest(setup, firstSubmission.submitted.plan, { key: 'replace-req-v1' });
      const firstApproval = resolveApprove(setup, firstRequest, 'replace-approve-v1');
      const oldTask = firstApproval.tasks[0];
      const reopened = setup.service.reopenPlanning(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'replace-reopen',
        reason: 'approved plan needs a new version'
      });
      assert.equal(reopened.mission.state, 'planning');
      const secondPlan = {
        ...firstPlan,
        workstreams: [workstream(setup, 'A', { goal: 'Deliver replacement A' })],
        planning: { ...firstPlan.planning, proposal_id: 'proposal-replacement' }
      };
      const secondSubmission = setup.service.submitPlanDraft(setup.context, {
        missionId: setup.mission.id,
        schemaVersion: 2,
        plan: secondPlan,
        expectedLatestVersion: 1,
        idempotencyKey: 'replace-plan-v2'
      });
      assert.equal(secondSubmission.plan.version, 2);
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'planning');
      assert.equal(setup.repository.getApprovedMissionPlan(setup.projectId, setup.mission.id).id,
        firstSubmission.submitted.plan.id);
      const draftStageTasks = setup.repository.listMissionTasks(setup.projectId, setup.mission.id);
      assert.equal(draftStageTasks.length, 1);
      assert.equal(draftStageTasks[0].id, oldTask.id);
      assert.equal(draftStageTasks[0].state, 'ready');
      assert.throws(() => setup.service.requestPlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'wrong-hash-request',
        planId: secondSubmission.plan.id,
        expectedPlanVersion: secondSubmission.plan.version,
        expectedPlanHash: '0'.repeat(64),
        title: 'Wrong hash',
        question: 'Must fail?',
        context: {},
        options: ['approve'],
        riskLevel: 'low',
        expiresAt: '2099-01-01T00:00:00.000Z'
      }), { code: 'PLAN_BINDING_CONFLICT' });
      const secondRequest = setup.service.requestPlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'replace-request-v2',
        planId: secondSubmission.plan.id,
        expectedPlanVersion: secondSubmission.plan.version,
        expectedPlanHash: secondSubmission.plan.planHash,
        title: 'Approve replacement?',
        question: 'Replace approved v1?',
        context: {},
        options: ['approve', 'reject'],
        riskLevel: 'low',
        expiresAt: '2099-01-01T00:00:00.000Z'
      });
      const replaced = setup.service.resolvePlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'replace-approve-v2',
        decisionId: secondRequest.decision.id,
        expectedPlanId: secondSubmission.plan.id,
        expectedPlanVersion: secondSubmission.plan.version,
        expectedPlanHash: secondSubmission.plan.planHash,
        expectedCurrentApprovedPlanId: firstSubmission.submitted.plan.id,
        outcome: 'approved',
        resolution: { reason: 'approved replacement' }
      });
      assert.equal(replaced.supersededPlan.id, firstSubmission.submitted.plan.id);
      assert.equal(replaced.supersededPlan.status, 'superseded');
      assert.equal(replaced.plan.status, 'approved');
      assert.deepEqual(replaced.invalidatedTaskIds, [oldTask.id]);
      const allTasks = setup.repository.listMissionTasks(setup.projectId, setup.mission.id);
      assert.equal(allTasks.length, 2);
      assert.equal(allTasks.find(task => task.id === oldTask.id).state, 'closed');
      assert.equal(allTasks.find(task => task.id === replaced.tasks[0].id).state, 'ready');
      assert.ok(eventTypes(setup).includes('mission.plan_tasks_invalidated'));
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'active-work-protected' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      const approved = resolveApprove(setup, requested);
      const run = setup.repository.createAgentRun({
        projectId: setup.projectId,
        missionId: setup.mission.id,
        agentProfileId: setup.worker.id,
        expectedProfileVersion: setup.worker.version,
        runType: 'execution',
        taskId: approved.tasks[0].id
      });
      assert.equal(run.state, 'pending');
      assert.throws(() => setup.service.reopenPlanning(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'reopen-active',
        reason: 'must protect in-flight work'
      }), { code: 'MISSION_ACTIVE_WORK_REQUIRES_RECOVERY' });
      assert.equal(setup.repository.getMission(setup.projectId, setup.mission.id).state, 'running');
      assert.equal(setup.repository.getApprovedMissionPlan(setup.projectId, setup.mission.id).id,
        submitted.plan.id);
      assert.equal(setup.repository.listMissionTasks(setup.projectId, setup.mission.id)[0].state, 'ready');
    } finally { cleanup(setup); }
  }
  {
    const setup = createSetup({ name: 'cancel-approval' });
    try {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan);
      const requested = approvalRequest(setup, submitted.plan);
      const cancelled = setup.service.resolvePlanApproval(setup.context, {
        missionId: setup.mission.id,
        idempotencyKey: 'cancel-approval',
        decisionId: requested.decision.id,
        expectedPlanId: requested.plan.id,
        expectedPlanVersion: requested.plan.version,
        expectedPlanHash: requested.plan.planHash,
        expectedCurrentApprovedPlanId: null,
        outcome: 'cancelled',
        resolution: { reason: 'owner withdrew approval request' }
      });
      assert.equal(cancelled.decision.status, 'cancelled');
      assert.equal(cancelled.mission.state, 'planning');
      assert.equal(cancelled.plan.status, 'valid');
      assert.equal(cancelled.tasks.length, 0);
    } finally { cleanup(setup); }
  }
  console.log('ok: interface/shared contract, version replacement, in-flight protection and cancelled approval');
}

function openExistingDatabase(file) {
  const database = new DatabaseSync(file);
  database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return database;
}

async function runConcurrent(entries) {
  const workers = entries.map(entry => new Worker(new URL(import.meta.url), { workerData: entry }));
  try {
    return await new Promise((resolve, reject) => {
      const results = new Array(workers.length);
      const settled = new Array(workers.length).fill(false);
      const ready = new Array(workers.length).fill(false);
      let readyCount = 0;
      let completed = 0;
      let finished = false;
      let released = false;
      const timeout = setTimeout(() => {
        fail(new Error(`Concurrent workers timed out after 15000ms (ready ${readyCount}/${workers.length}, completed ${completed}/${workers.length})`));
      }, 15000);
      function fail(error) {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        reject(error);
      }
      function finish() {
        if (finished || completed !== workers.length) return;
        finished = true;
        clearTimeout(timeout);
        resolve(results);
      }
      workers.forEach((worker, index) => {
        worker.once('error', error => fail(new Error(`Race worker ${index} failed: ${error.message}`, { cause: error })));
        worker.once('exit', code => {
          if (!settled[index]) {
            fail(new Error(`Race worker ${index} exited before returning (${code})`));
          } else if (!finished && code !== 0) {
            fail(new Error(`Race worker ${index} exited unexpectedly (${code})`));
          }
        });
        worker.on('message', (message) => {
          if (message === 'ready') {
            if (ready[index]) {
              fail(new Error(`Race worker ${index} sent duplicate ready`));
              return;
            }
            ready[index] = true;
            readyCount += 1;
            if (readyCount === workers.length) {
              released = true;
              for (const target of workers) target.postMessage('go');
            }
            return;
          }
          if (!released) {
            fail(new Error(`Race worker ${index} returned before the shared barrier`));
            return;
          }
          if (settled[index]) {
            fail(new Error(`Race worker ${index} returned duplicate results`));
            return;
          }
          settled[index] = true;
          results[index] = message;
          completed += 1;
          finish();
        });
      });
    });
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

async function concurrencyCases() {
  const fixedNow = '2026-12-27T06:00:00.000Z';
  {
    const file = path.join(ROOT, 'race-active-mission.db');
    const setup = createSetup({ name: 'race-active', file });
    const second = setup.service.createMission(setup.context, {
      id: `${setup.projectId}_second`,
      charterVersion: 1,
      goal: 'second race mission',
      workspaceRoot: 'C:/isolated/second',
      leadAgentId: setup.planner.id,
      concurrencyLimit: 1,
      budget: { tokens: 100, cost_micros: 100, wall_time_seconds: 10, turns: 2 }
    });
    const projectId = setup.projectId;
    const firstId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      { mode: 'start', file, projectId, missionId: firstId, idempotencyKey: 'race-start-first', now: fixedNow },
      { mode: 'start', file, projectId, missionId: second.id, idempotencyKey: 'race-start-second', now: fixedNow }
    ]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.find(result => !result.ok)?.code, 'MISSION_ACTIVE_CONFLICT');
    const database = openExistingDatabase(file);
    try {
      assert.equal(database.prepare(`
        SELECT count(*) n FROM missions WHERE project_id = ? AND state = 'planning'
      `).get(projectId).n, 1);
      assert.equal(database.prepare(`
        SELECT count(*) n FROM run_events e JOIN missions m ON m.id = e.mission_id
        WHERE m.project_id = ? AND e.type = 'mission.planning_started'
      `).get(projectId).n, 1);
      assert.equal(database.prepare(`
        SELECT count(*) n FROM tasks t JOIN missions m ON m.id = t.mission_id
        WHERE m.project_id = ?
      `).get(projectId).n, 0);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-same-start.db');
    const setup = createSetup({ name: 'race-same-start', file });
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      { mode: 'start', file, projectId, missionId, idempotencyKey: 'same-start', now: fixedNow },
      { mode: 'start', file, projectId, missionId, idempotencyKey: 'same-start', now: fixedNow }
    ]);
    assert.ok(results.every(result => result.ok));
    assert.equal(results.filter(result => result.result.replayed === false).length, 1);
    assert.equal(results.filter(result => result.result.replayed === true).length, 1);
    const database = openExistingDatabase(file);
    try {
      assert.equal(database.prepare(`
        SELECT count(*) n FROM run_events WHERE mission_id = ? AND type = 'mission.planning_started'
      `).get(missionId).n, 1);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-same-approval.db');
    const setup = createSetup({ name: 'race-same-approval', file });
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan);
    const common = {
      decisionId: requested.decision.id,
      expectedPlanId: requested.plan.id,
      expectedPlanVersion: requested.plan.version,
      expectedPlanHash: requested.plan.planHash,
      expectedCurrentApprovedPlanId: null,
      outcome: 'approved',
      resolution: { reason: 'concurrent same key' }
    };
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      { mode: 'resolve', file, projectId, missionId, idempotencyKey: 'same-approve', resolve: common, now: fixedNow },
      { mode: 'resolve', file, projectId, missionId, idempotencyKey: 'same-approve', resolve: common, now: fixedNow }
    ]);
    assert.ok(results.every(result => result.ok));
    assert.equal(results.filter(result => result.result.replayed === false).length, 1);
    assert.equal(results.filter(result => result.result.replayed === true).length, 1);
    assert.deepEqual(results[0].result.tasks.map(task => task.id), results[1].result.tasks.map(task => task.id));
    const restarted = createSetupFromFile({ file, setup });
    try {
      assert.equal(restarted.repository.listMissionTasks(projectId, missionId).length, 1);
      assert.equal(restarted.repository.listMissionTaskDependencies(projectId, missionId).length, 0);
      const events = restarted.repository.listRunEventsAfterCursor({
        projectId, missionId, limit: 200
      });
      assert.equal(events.filter(event => event.type === 'mission.plan_approved').length, 1);
      assert.equal(events.filter(event =>
        event.type === 'human_decision.resolved'
        && event.payload.decisionId === requested.decision.id
      ).length, 1);
      assert.throws(() => restarted.service.resolvePlanApproval(restarted.context, {
        missionId, idempotencyKey: 'different-approve', ...common
      }), { code: 'DECISION_ALREADY_RESOLVED' });
      assert.equal(restarted.repository.listMissionTasks(projectId, missionId).length, 1);
    } finally { cleanup(restarted); }
  }
  {
    const file = path.join(ROOT, 'race-different-key-approval.db');
    const setup = createSetup({ name: 'race-different-key-approval', file });
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan);
    const common = {
      decisionId: requested.decision.id,
      expectedPlanId: requested.plan.id,
      expectedPlanVersion: requested.plan.version,
      expectedPlanHash: requested.plan.planHash,
      expectedCurrentApprovedPlanId: null,
      outcome: 'approved',
      resolution: { reason: 'different keys approve the same exact plan' }
    };
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      {
        mode: 'resolve', file, projectId, missionId, idempotencyKey: 'different-approval-a',
        resolve: common, now: fixedNow
      },
      {
        mode: 'resolve', file, projectId, missionId, idempotencyKey: 'different-approval-b',
        resolve: common, now: fixedNow
      }
    ]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.find(result => !result.ok)?.code, 'DECISION_ALREADY_RESOLVED');
    const database = openExistingDatabase(file);
    try {
      const mission = database.prepare('SELECT state FROM missions WHERE id = ?').get(missionId);
      const decision = database.prepare('SELECT status FROM human_decisions WHERE id = ?')
        .get(requested.decision.id);
      const tasks = database.prepare('SELECT count(*) n FROM tasks WHERE mission_id = ?')
        .get(missionId).n;
      const dependencies = database.prepare(`
        SELECT count(*) n FROM task_dependencies d JOIN tasks t ON t.id = d.task_id
        WHERE t.mission_id = ?
      `).get(missionId).n;
      const approvals = database.prepare(`
        SELECT count(*) n FROM run_events WHERE mission_id = ? AND type = 'mission.plan_approved'
      `).get(missionId).n;
      const resolutions = database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'human_decision.resolved'
          AND json_extract(payload_json, '$.decisionId') = ?
      `).get(missionId, requested.decision.id).n;
      assert.equal(mission.state, 'running');
      assert.equal(decision.status, 'approved');
      assert.equal(tasks, 1);
      assert.equal(dependencies, 0);
      assert.equal(approvals, 1);
      assert.equal(resolutions, 1);
      assert.equal(database.prepare('SELECT count(*) n FROM agent_runs WHERE mission_id = ?')
        .get(missionId).n, 0);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-opposite-approval.db');
    const setup = createSetup({ name: 'race-opposite', file });
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan);
    const base = {
      decisionId: requested.decision.id,
      expectedPlanId: requested.plan.id,
      expectedPlanVersion: requested.plan.version,
      expectedPlanHash: requested.plan.planHash,
      expectedCurrentApprovedPlanId: null
    };
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      {
        mode: 'resolve', file, projectId, missionId, idempotencyKey: 'opposite-approve',
        resolve: { ...base, outcome: 'approved', resolution: { reason: 'approve window' } },
        now: fixedNow
      },
      {
        mode: 'resolve', file, projectId, missionId, idempotencyKey: 'opposite-reject',
        resolve: { ...base, outcome: 'rejected', resolution: { reason: 'reject window' } },
        now: fixedNow
      }
    ]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.find(result => !result.ok)?.code, 'DECISION_ALREADY_RESOLVED');
    const database = openExistingDatabase(file);
    try {
      const mission = database.prepare('SELECT state FROM missions WHERE id = ?').get(missionId);
      const decision = database.prepare('SELECT status FROM human_decisions WHERE id = ?')
        .get(requested.decision.id);
      const tasks = database.prepare('SELECT count(*) n FROM tasks WHERE mission_id = ?').get(missionId).n;
      const resolutions = database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'human_decision.resolved'
          AND json_extract(payload_json, '$.decisionId') = ?
      `).get(missionId, requested.decision.id).n;
      const approvals = database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'mission.plan_approved'
      `).get(missionId).n;
      assert.equal(resolutions, 1);
      if (decision.status === 'approved') {
        assert.equal(mission.state, 'running');
        assert.equal(tasks, 1);
        assert.equal(approvals, 1);
      } else {
        assert.equal(decision.status, 'rejected');
        assert.equal(mission.state, 'planning');
        assert.equal(tasks, 0);
        assert.equal(approvals, 0);
      }
      assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-project-ticket.db');
    const first = createSetup({ name: 'race-ticket-a', file });
    const second = createSetup({ name: 'race-ticket-b', file });
    const prepared = [first, second].map((setup) => {
      const plan = planV2(setup, [workstream(setup, 'A')]);
      const { submitted } = startAndSubmit(setup, plan, `ticket-plan-${setup.projectId}`);
      const requested = approvalRequest(setup, submitted.plan, {
        key: `ticket-request-${setup.projectId}`
      });
      return {
        projectId: setup.projectId,
        prefix: setup.prefix,
        missionId: setup.mission.id,
        resolve: {
          decisionId: requested.decision.id,
          expectedPlanId: requested.plan.id,
          expectedPlanVersion: requested.plan.version,
          expectedPlanHash: requested.plan.planHash,
          expectedCurrentApprovedPlanId: null,
          outcome: 'approved',
          resolution: { reason: 'concurrent project materialization' }
        }
      };
    });
    first.database.close();
    second.database.close();
    const results = await runConcurrent(prepared.map((item, index) => ({
      mode: 'resolve', file, projectId: item.projectId, missionId: item.missionId,
      idempotencyKey: `ticket-approve-${index}`, resolve: item.resolve, now: fixedNow
    })));
    assert.ok(results.every(result => result.ok));
    const database = openExistingDatabase(file);
    try {
      for (const item of prepared) {
        const rows = database.prepare(`
          SELECT project_prefix, project_number FROM tasks WHERE mission_id = ? ORDER BY project_number
        `).all(item.missionId);
        assert.deepEqual(rows.map(row => row.project_prefix), [item.prefix]);
        assert.deepEqual(rows.map(row => row.project_number), [1]);
      }
      assert.equal(database.prepare("SELECT count(DISTINCT project_prefix || '-' || project_number) n FROM tasks").get().n, 2);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-plan-submit.db');
    const setup = createSetup({ name: 'race-plan-submit', file });
    setup.service.startPlanning(setup.context, {
      missionId: setup.mission.id, idempotencyKey: 'race-submit-start', reason: 'start'
    });
    const firstPlan = planV2(setup, [workstream(setup, 'A')], {
      planning: {
        revision: 0,
        planner_profile_id: setup.planner.id,
        proposal_id: 'race-proposal-a'
      }
    });
    const secondPlan = planV2(setup, [workstream(setup, 'A')], {
      planning: {
        revision: 0,
        planner_profile_id: setup.planner.id,
        proposal_id: 'race-proposal-b'
      }
    });
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      {
        mode: 'submit', file, projectId, missionId, idempotencyKey: 'race-plan-submit-a',
        expectedLatestVersion: null, plan: firstPlan, now: fixedNow
      },
      {
        mode: 'submit', file, projectId, missionId, idempotencyKey: 'race-plan-submit-b',
        expectedLatestVersion: null, plan: secondPlan, now: fixedNow
      }
    ]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.find(result => !result.ok)?.code, 'PLAN_VERSION_CONFLICT');
    const database = openExistingDatabase(file);
    try {
      assert.equal(database.prepare('SELECT count(*) n FROM mission_plans WHERE mission_id = ?')
        .get(missionId).n, 1);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-approve-expire.db');
    const setup = createSetup({ name: 'race-approve-expire', file });
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan, {
      key: 'race-expiry-request', riskLevel: 'high',
      expiresAt: '2026-12-27T06:00:01.000Z'
    });
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      {
        mode: 'resolve', file, projectId, missionId, idempotencyKey: 'race-before-deadline',
        now: '2026-12-27T06:00:00.000Z',
        resolve: {
          decisionId: requested.decision.id,
          expectedPlanId: requested.plan.id,
          expectedPlanVersion: requested.plan.version,
          expectedPlanHash: requested.plan.planHash,
          expectedCurrentApprovedPlanId: null,
          outcome: 'approved',
          resolution: { reason: 'approval exactly before deadline' }
        }
      },
      {
        mode: 'expire', file, projectId, missionId, idempotencyKey: 'race-at-deadline',
        now: '2026-12-27T06:00:01.000Z'
      }
    ]);
    assert.equal(results[1].ok, true);
    const database = openExistingDatabase(file);
    try {
      const decision = database.prepare('SELECT status FROM human_decisions WHERE id = ?')
        .get(requested.decision.id);
      const mission = database.prepare('SELECT state FROM missions WHERE id = ?').get(missionId);
      const tasks = database.prepare('SELECT count(*) n FROM tasks WHERE mission_id = ?').get(missionId).n;
      const resolutions = database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'human_decision.resolved'
          AND json_extract(payload_json, '$.decisionId') = ?
      `).get(missionId, requested.decision.id).n;
      assert.equal(resolutions, 1);
      const approvals = database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'mission.plan_approved'
      `).get(missionId).n;
      if (decision.status === 'approved') {
        assert.equal(results[0].ok, true);
        assert.equal(mission.state, 'running');
        assert.equal(tasks, 1);
        assert.equal(approvals, 1);
      } else {
        assert.equal(decision.status, 'expired');
        assert.equal(results[0].ok, false);
        assert.equal(mission.state, 'planning');
        assert.equal(tasks, 0);
        assert.equal(approvals, 0);
      }
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-resume-expire-approval.db');
    const setup = createSetup({ name: 'race-resume-expire-approval', file });
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan, {
      key: 'race-resume-expire-request',
      expiresAt: '2026-12-27T06:00:01.000Z'
    });
    setup.service.blockMission(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'race-resume-expire-block',
      blockerType: 'external_dependency',
      reason: 'race resume against trusted-clock expiry'
    });
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      {
        mode: 'resume', file, projectId, missionId,
        idempotencyKey: 'race-resume-at-deadline',
        reason: 'resume at approval deadline',
        evidence: { dependency: 'resolved' },
        now: '2026-12-27T06:00:01.000Z'
      },
      {
        mode: 'expire', file, projectId, missionId,
        idempotencyKey: 'race-expire-at-deadline',
        now: '2026-12-27T06:00:01.000Z'
      }
    ]);
    assert.ok(results.every(result => result.ok));
    const database = openExistingDatabase(file);
    try {
      const mission = database.prepare('SELECT state FROM missions WHERE id = ?').get(missionId);
      const decision = database.prepare('SELECT status FROM human_decisions WHERE id = ?')
        .get(requested.decision.id);
      const tasks = database.prepare('SELECT count(*) n FROM tasks WHERE mission_id = ?')
        .get(missionId).n;
      const resolutions = database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'human_decision.resolved'
          AND json_extract(payload_json, '$.decisionId') = ?
      `).get(missionId, requested.decision.id).n;
      assert.equal(mission.state, 'planning');
      assert.equal(decision.status, 'expired');
      assert.equal(tasks, 0);
      assert.equal(resolutions, 1);
      assert.equal(database.prepare(`
        SELECT count(*) n FROM run_events
        WHERE mission_id = ? AND type = 'mission.plan_approved'
      `).get(missionId).n, 0);
    } finally { database.close(); }
  }
  {
    const file = path.join(ROOT, 'race-resume-approval.db');
    const setup = createSetup({ name: 'race-resume-approval', file });
    const plan = planV2(setup, [workstream(setup, 'A')]);
    const { submitted } = startAndSubmit(setup, plan);
    const requested = approvalRequest(setup, submitted.plan, {
      key: 'race-resume-approval-request'
    });
    setup.service.blockMission(setup.context, {
      missionId: setup.mission.id,
      idempotencyKey: 'race-resume-approval-block',
      blockerType: 'external_dependency',
      reason: 'race resume against approval decision'
    });
    const projectId = setup.projectId;
    const missionId = setup.mission.id;
    setup.database.close();
    const results = await runConcurrent([
      {
        mode: 'resume', file, projectId, missionId,
        idempotencyKey: 'race-resume-with-pending',
        reason: 'resume while approval races',
        evidence: { dependency: 'resolved' },
        now: fixedNow
      },
      {
        mode: 'resolve', file, projectId, missionId,
        idempotencyKey: 'race-approval-with-resume',
        resolve: {
          decisionId: requested.decision.id,
          expectedPlanId: requested.plan.id,
          expectedPlanVersion: requested.plan.version,
          expectedPlanHash: requested.plan.planHash,
          expectedCurrentApprovedPlanId: null,
          outcome: 'approved',
          resolution: { reason: 'approval racing with blocked resume' }
        },
        now: fixedNow
      }
    ]);
    assert.equal(results[0].ok, true);
    const database = openExistingDatabase(file);
    try {
      const mission = database.prepare('SELECT state FROM missions WHERE id = ?').get(missionId);
      const decision = database.prepare('SELECT status FROM human_decisions WHERE id = ?')
        .get(requested.decision.id);
      const tasks = database.prepare('SELECT count(*) n FROM tasks WHERE mission_id = ?')
        .get(missionId).n;
      if (results[1].ok) {
        assert.equal(decision.status, 'approved');
        assert.equal(mission.state, 'running');
        assert.equal(tasks, 1);
      } else {
        assert.equal(results[1].code, 'MISSION_TRANSITION_INVALID');
        assert.equal(decision.status, 'pending');
        assert.equal(mission.state, 'awaiting_plan_approval');
        assert.equal(tasks, 0);
      }
      assert.equal(database.prepare('SELECT count(*) n FROM agent_runs WHERE mission_id = ?')
        .get(missionId).n, 0);
    } finally { database.close(); }
  }
  console.log('ok: independent connections synchronize Mission slot, approvals, expiry and replay');
}

async function startLocalServer(databaseFile, dataDir, projectRepositories = null) {
  const port = 34000 + Math.floor(Math.random() * 4000);
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR || process.env.SystemRoot,
      PORT: String(port),
      HOST: '127.0.0.1',
      MINIMAP_DB_FILE: databaseFile,
      MINIMAP_DATA_DIR: dataDir,
      MINIMAP_WORKTREE_ROOT: path.join(dataDir, 'worktrees'),
      MINIMAP_GIT_EXECUTABLE: TEST_GIT,
      ...(projectRepositories ? {
        MINIMAP_PROJECT_REPOSITORIES: JSON.stringify(projectRepositories)
      } : {}),
      MINIMAP_DATA_FILE: path.join(dataDir, 'no-legacy.json'),
      MINIMAP_AUTH_MODE: 'local'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let log = '';
  server.stdout.on('data', chunk => { log += chunk; });
  server.stderr.on('data', chunk => { log += chunk; });
  const exited = once(server, 'exit');
  for (let index = 0; index < 250 && !log.includes('Minimap running at')
      && server.exitCode === null; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  if (!log.includes('Minimap running at')) {
    if (server.exitCode === null) server.kill();
    throw new Error(`Minimap server failed to start: ${log.slice(0, 1000)}`);
  }
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (server.exitCode === null) {
        server.kill();
        await exited;
      }
    }
  };
}

async function httpJson(url, method = 'GET', bodyValue, actor = 'owner') {
  const response = await fetch(url, {
    method,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-minimap-actor': actor
    },
    ...(bodyValue === undefined ? {} : { body: JSON.stringify(bodyValue) }),
    signal: AbortSignal.timeout(10000)
  });
  return { status: response.status, body: await response.json() };
}

async function httpServiceAndRestartCase() {
  const directory = path.join(ROOT, 'http-service');
  const file = path.join(directory, 'minimap.db');
  const identity = {
    provider: 'deepseek', executorType: 'api', runtime: 'chat-completions',
    version: 'docs-2026-12-26', model: null, platform: null
  };
  let setup = createSetup({
    name: 'http-service',
    file,
    runtimeMatrix: productionRuntimeMatrix,
    identity
  });
  const projectId = setup.projectId;
  const prefix = setup.prefix;
  const missionId = setup.mission.id;
  assert.equal(setup.planner.capabilities.runtime_status.supports_function_tools, 'unknown');
  assert.equal(setup.worker.capabilities.runtime_status.native_subagents, 'unknown');
  const repositoryFixture = initializeHttpRepository(directory);
  await seedHttpGitBinding(
    setup, directory, repositoryFixture.repositoryPath, repositoryFixture.head
  );
  setup.database.prepare(`INSERT INTO memberships(
    id,project_id,subject_id,role,status,created_at
  ) VALUES (?,?,?,?,?,?)`).run(
    `${projectId}_mem_delegate`, projectId, 'delegate', 'manager', 'active',
    '2026-12-27T06:00:00.000Z'
  );
  const plan = planV2(setup, [
    workstream(setup, 'A'),
    workstream(setup, 'B'),
    workstream(setup, 'C', { depends_on: ['A', 'B'] })
  ]);
  setup.database.close();
  const projectRepositories = {
    [projectId]: [repositoryFixture.repositoryPath]
  };
  let local = await startLocalServer(file, directory, projectRepositories);
  try {
    const missionUrl = `${local.baseUrl}/api/v1/projects/${prefix}/missions/${missionId}`;
    const command = (name, value, actor = 'owner') =>
      httpJson(`${missionUrl}/commands/${name}`, 'POST', value, actor);
    const listed = await httpJson(`${local.baseUrl}/api/v1/projects/${prefix}/missions`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items.length, 1);

    const deniedStart = await command('start-planning', {
      idempotencyKey: 'http-denied-start', reason: 'writer is not manager'
    }, 'planner');
    assert.equal(deniedStart.status, 403);
    assert.equal(deniedStart.body.error.code, 'PERMISSION_DENIED');

    const forgedStart = await command('start-planning', {
      idempotencyKey: 'http-forged-start',
      reason: 'must reject supplied authority fields',
      actor: 'self-declared-admin',
      projectId: 'foreign-project'
    });
    assert.equal(forgedStart.status, 400);
    assert.equal(forgedStart.body.error.code, 'INVALID_MISSION_COMMAND');

    const startPayload = {
      idempotencyKey: 'http-start-planning', reason: 'start over HTTP'
    };
    const started = await command('start-planning', startPayload, 'delegate');
    assert.equal(started.status, 200);
    assert.equal(started.body.result.mission.state, 'planning');
    const revoked = await httpJson(
      `${local.baseUrl}/api/v1/projects/${prefix}/members`,
      'POST',
      { subject_id: 'delegate', role: 'viewer' }
    );
    assert.equal(revoked.status, 201);
    const revokedReplay = await command('start-planning', startPayload, 'delegate');
    assert.equal(revokedReplay.status, 403);
    assert.equal(revokedReplay.body.error.code, 'FORBIDDEN');
    const planningEvents = await httpJson(
      `${local.baseUrl}/api/v1/projects/${prefix}/missions/${missionId}`
    );
    assert.equal(planningEvents.body.mission.state, 'planning');
    const proposed = await command('submit-plan', {
      idempotencyKey: 'http-submit-plan',
      schemaVersion: 2,
      plan,
      expectedLatestVersion: null
    });
    assert.equal(proposed.status, 200);
    assert.equal(proposed.body.result.plan.status, 'valid');
    const requested = await command('request-approval', {
      idempotencyKey: 'http-request-approval',
      planId: proposed.body.result.plan.id,
      expectedPlanVersion: proposed.body.result.plan.version,
      expectedPlanHash: proposed.body.result.plan.planHash,
      title: 'HTTP approve plan?',
      question: 'Approve exact HTTP plan?',
      context: { channel: 'http' },
      options: ['approve', 'reject'],
      riskLevel: 'low',
      expiresAt: '2099-01-01T00:00:00.000Z'
    });
    assert.equal(requested.status, 200);
    assert.equal(requested.body.result.mission.state, 'awaiting_plan_approval');
    const resolveBody = {
      idempotencyKey: 'http-resolve-approval',
      decisionId: requested.body.result.decision.id,
      expectedPlanId: proposed.body.result.plan.id,
      expectedPlanVersion: proposed.body.result.plan.version,
      expectedPlanHash: proposed.body.result.plan.planHash,
      expectedCurrentApprovedPlanId: null,
      outcome: 'approved',
      resolution: { reason: 'http owner approval' }
    };
    const deniedResolve = await command('resolve-approval', resolveBody, 'planner');
    assert.equal(deniedResolve.status, 403);
    const resolved = await command('resolve-approval', resolveBody);
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.result.tasks.length, 3);
    assert.equal(resolved.body.result.dependencies.length, 2);
    assert.equal(resolved.body.result.executionEligibility.launchGranted, false);
    const replay = await command('resolve-approval', resolveBody);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.result.replayed, true);
    assert.deepEqual(replay.body.result.tasks.map(task => task.id),
      resolved.body.result.tasks.map(task => task.id));
    const legacyTasks = await httpJson(`${local.baseUrl}/api/v1/tasks?project=${prefix}`);
    assert.equal(legacyTasks.status, 200);
    assert.equal(legacyTasks.body.items.length, 3);
    const legacyTicket = legacyTasks.body.items[0].ticket;
    const legacyStart = await httpJson(
      `${local.baseUrl}/api/v1/tasks/${legacyTicket}/transitions`,
      'POST',
      { transition: 'start', expected_version: 1, note: 'legacy attempt' }
    );
    assert.equal(legacyStart.status, 409);
    assert.equal(legacyStart.body.error.code, 'MISSION_RUN_REQUIRED');
    const legacyClaim = await httpJson(`${local.baseUrl}/api/v1/leases/claim`, 'POST', {
      workspace: 'C:/isolated/mission'
    });
    assert.equal(legacyClaim.status, 200);
    assert.equal(legacyClaim.body.task, null);
    const inspector = openExistingDatabase(file);
    try {
      assert.equal(inspector.prepare('SELECT count(*) n FROM tasks WHERE mission_id = ?').get(missionId).n, 3);
      assert.equal(inspector.prepare('SELECT count(*) n FROM task_dependencies d JOIN tasks t ON t.id=d.task_id WHERE t.mission_id = ?').get(missionId).n, 2);
      assert.equal(inspector.prepare('SELECT count(*) n FROM agent_runs WHERE mission_id = ?').get(missionId).n, 0);
      assert.equal(inspector.prepare('SELECT count(*) n FROM run_dispatches WHERE mission_id = ?').get(missionId).n, 0);
      assert.equal(inspector.prepare(`
        SELECT count(*) n FROM run_events WHERE mission_id = ? AND type = 'mission.planning_started'
      `).get(missionId).n, 1);
    } finally { inspector.close(); }
  } finally {
    await local.stop();
  }

  local = await startLocalServer(file, directory, projectRepositories);
  try {
    const restarted = await httpJson(
      `${local.baseUrl}/api/v1/projects/${prefix}/missions/${missionId}`
    );
    assert.equal(restarted.status, 200);
    assert.equal(restarted.body.mission.state, 'running');
    assert.equal(restarted.body.plans.length, 1);
    assert.equal(restarted.body.plans[0].status, 'approved');
    assert.equal(restarted.body.tasks.length, 3);
    assert.equal(restarted.body.dependencies.length, 2);
    assert.equal(restarted.body.approvedPlan.id, restarted.body.plans[0].id);
  } finally {
    await local.stop();
  }
  setup = createSetupFromFile({ file, setup });
  cleanup(setup);
  console.log('ok: HTTP service commands, authorization, replay, legacy isolation and restart read model');
}

async function httpMalformedToolsCase() {
  const directory = path.join(ROOT, 'http-malformed-tools');
  const file = path.join(directory, 'minimap.db');
  const identity = {
    provider: 'deepseek', executorType: 'api', runtime: 'chat-completions',
    version: 'docs-2026-12-26', model: null, platform: null
  };
  let setup = createSetup({
    name: 'http-malformed-tools', file, runtimeMatrix: productionRuntimeMatrix, identity
  });
  const repositoryFixture = initializeHttpRepository(directory);
  await seedHttpGitBinding(
    setup, directory, repositoryFixture.repositoryPath, repositoryFixture.head
  );
  const projectId = setup.projectId;
  const prefix = setup.prefix;
  const missionId = setup.mission.id;
  const plan = planV2(setup, [workstream(setup, 'A', { tools: {} })]);
  setup.database.close();
  const local = await startLocalServer(file, directory, {
    [projectId]: [repositoryFixture.repositoryPath]
  });
  try {
    const missionUrl = `${local.baseUrl}/api/v1/projects/${prefix}/missions/${missionId}`;
    const started = await httpJson(`${missionUrl}/commands/start-planning`, 'POST', {
      idempotencyKey: 'http-malformed-start', reason: 'start malformed input case'
    });
    assert.equal(started.status, 200);
    const submitted = await httpJson(`${missionUrl}/commands/submit-plan`, 'POST', {
      idempotencyKey: 'http-malformed-submit',
      schemaVersion: 2,
      plan,
      expectedLatestVersion: null
    });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.result.plan.status, 'invalid');
    assert.ok(submitted.body.result.validation.errors.some(error =>
      error.code === 'INVALID_WORKSTREAM_TOOLS'
      && error.path === '$.workstreams[0].tools'));
    assert.equal(JSON.stringify(submitted.body).includes('TypeError'), false);
  } finally {
    await local.stop();
  }
  setup = createSetupFromFile({ file, setup });
  try {
    assert.equal(setup.repository.listMissionTasks(projectId, missionId).length, 0);
    assert.equal(setup.repository.getMission(projectId, missionId).state, 'planning');
  } finally { cleanup(setup); }
  console.log('ok: HTTP malformed Workstream tools return a stable domain validation result');
}

async function raceWorker() {
  const database = openExistingDatabase(workerData.file);
  try {
    const identity = fixtureIdentity();
    const runtimeMatrix = createFixtureRuntimeMatrix({
      identity, statuses: completeSupportedStatuses()
    });
    const clock = () => new Date(workerData.now);
    const repository = createRepository({ database, clock, runtimeMatrix });
    const service = createMissionGovernanceService({ repository, runtimeMatrix, clock });
    const context = createTrustedMissionContext({
      actor: 'owner', projectId: workerData.projectId, role: 'manager'
    });
    parentPort.postMessage('ready');
    await new Promise(resolve => parentPort.once('message', resolve));
    let result;
    if (workerData.mode === 'start') {
      result = service.startPlanning(context, {
        missionId: workerData.missionId,
        idempotencyKey: workerData.idempotencyKey,
        reason: 'concurrent start'
      });
    } else if (workerData.mode === 'resolve') {
      result = service.resolvePlanApproval(context, {
        missionId: workerData.missionId,
        idempotencyKey: workerData.idempotencyKey,
        ...workerData.resolve
      });
    } else if (workerData.mode === 'submit') {
      result = service.submitPlanDraft(context, {
        missionId: workerData.missionId,
        schemaVersion: 2,
        plan: workerData.plan,
        expectedLatestVersion: workerData.expectedLatestVersion,
        idempotencyKey: workerData.idempotencyKey
      });
    } else if (workerData.mode === 'expire') {
      result = service.expireDecisions(context, {
        missionId: workerData.missionId,
        idempotencyKey: workerData.idempotencyKey
      });
    } else if (workerData.mode === 'resume') {
      result = service.resumeMission(context, {
        missionId: workerData.missionId,
        idempotencyKey: workerData.idempotencyKey,
        reason: workerData.reason || 'concurrent resume',
        evidence: workerData.evidence
      });
    } else {
      throw new Error(`Unknown race mode: ${workerData.mode}`);
    }
    parentPort.postMessage({ ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      ok: false, code: error.code || 'RACE_ERROR', message: error.message
    });
  } finally {
    database.close();
  }
}

async function main() {
  assert.deepEqual(Object.keys(MISSION_TRANSITIONS).sort(), [
    'awaiting_plan_approval', 'awaiting_review', 'blocked', 'cancelled', 'completed',
    'draft', 'failed', 'planning', 'rejected', 'running', 'synthesizing'
  ]);
  assert.deepEqual(MISSION_TRANSITIONS.completed, []);
  assert.deepEqual(MISSION_TRANSITIONS.cancelled, []);
  assert.deepEqual(MISSION_TRANSITIONS.rejected, []);
  assert.deepEqual(MISSION_TRANSITIONS.blocked.includes('running'), true);
  assert.deepEqual(MISSION_TRANSITIONS.awaiting_review,
    ['completed', 'rejected', 'blocked', 'cancelled', 'failed']);
  assert.deepEqual(MISSION_TRANSITIONS.synthesizing,
    ['awaiting_review', 'blocked', 'cancelled', 'failed']);
  await normalPathCase();
  await minimalPathCase();
  await invalidPlanCases();
  await pathPatternConsistencyCases();
  await recursiveScopeBoundaryCases();
  await runtimeRequirementConflictCases();
  await plannerRequirementRevalidationCases();
  await reviewAndRevisionCases();
  await versionAndExpiryCases();
  await faultInjectionCases();
  await capabilityAndStalenessCases();
  await decisionAndLifecycleCases();
  await genericDecisionCases();
  await reviewEscalationRestartCase();
  await revisionStillUnresolvedCase();
  await reviewProvenanceCases();
  await reviewCompletionCases();
  await blockedPlanApprovalResumeCases();
  await planReplacementAndInterfaceCases();
  await concurrencyCases();
  await httpServiceAndRestartCase();
  await httpMalformedToolsCase();
  console.log('Mission planning governance passed');
}

if (!isMainThread) {
  await raceWorker();
} else {
  try {
    await main();
  } finally {
    rmSync(ROOT, { recursive: true, force: true });
  }
}
