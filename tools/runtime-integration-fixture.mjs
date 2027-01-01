import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { capabilityNames, createRuntimeMatrix } from '../server/runtime-capabilities.js';
import { createRepository } from '../server/repository.js';
import { runMigrations } from '../server/migrations.js';
import { PLAN_VALIDATOR_VERSION } from '../server/mission-plan-validator.js';
import { digestJson } from '../server/run-lifecycle-policy.js';
import { createFixtureMetrics } from './fixture-metrics.mjs';
import { createControllableClock } from './controllable-clock.mjs';

export const TEST_NOW = '2099-01-01T00:00:00.000Z';
export const testDocumentation = {
  url: 'https://example.test/minimap-test-runtime', status: 'supported', at: TEST_NOW
};

export function fixtureIdentity({ executorType = 'cli', provider = 'fixture',
  runtime = 'fixture-runtime', version = '1.0', model = null } = {}) {
  return {
    provider,
    executorType,
    runtime,
    version,
    model,
    platform: executorType === 'cli' ? process.platform : null
  };
}

export function createFixtureRuntimeMatrix({
  identity = fixtureIdentity(),
  statuses = {},
  modelStyles = {}
} = {}) {
  const claims = {};
  for (const name of capabilityNames) {
    if (!Object.hasOwn(statuses, name)) continue;
    const status = statuses[name];
    if (status === 'unknown') continue;
    claims[name] = {
      documentation: { ...testDocumentation, status },
      probe: { check: `fixture-${name}`, level: 'behavior', status, at: TEST_NOW }
    };
  }
  const rows = [{ identity, claims }];
  for (const [model, status] of Object.entries(modelStyles)) {
    const specificClaims = {};
    for (const name of capabilityNames) {
      const value = status[name];
      if (!value || value === 'unknown') continue;
      specificClaims[name] = {
        documentation: { ...testDocumentation, status: value },
        probe: { check: `fixture-${model}-${name}`, level: 'behavior', status: value, at: TEST_NOW }
      };
    }
    rows.push({ identity: { ...identity, model }, claims: specificClaims });
  }
  return createRuntimeMatrix(rows);
}

export function completeSupportedStatuses(overrides = {}) {
  return Object.fromEntries(capabilityNames.map(name => [
    name, Object.hasOwn(overrides, name) ? overrides[name] : 'supported'
  ]));
}

export function baseExecutionPolicy(overrides = {}) {
  return {
    schema_version: 2,
    timeout_seconds: 10,
    max_retries: 0,
    retry_backoff_seconds: 0,
    cancellation: 'graceful',
    ...overrides
  };
}

export function disabledSubagentPolicy() {
  return {
    schema_version: 2,
    enabled: false,
    required: false,
    max_depth: 0,
    max_concurrent: 0,
    max_total: 0,
    allow_writes: false,
    allow_parallel_writes: false,
    model_override: null,
    event_visibility: 'aggregate',
    tools: [],
    budget: { tokens: 0, cost_micros: 0, wall_time_seconds: 0, turns: 0 }
  };
}

export function baseBudget(overrides = {}) {
  return {
    schema_version: 2,
    tokens: 1000,
    cost_micros: 1000,
    wall_time_seconds: 60,
    turns: 20,
    ...overrides
  };
}

export function basePermission(overrides = {}) {
  return {
    schema_version: 2,
    tools: ['read_file', 'write_file', 'run_tests', 'run_command', 'create_artifact', 'mcp_tool'],
    read: ['src/**'],
    write: ['src/**'],
    deny: ['delete_file', 'publish', 'deploy', 'push_protected_branch'],
    network: { mode: 'deny', hosts: [] },
    external_side_effects: { mode: 'deny', allow: [] },
    ...overrides
  };
}

export function baseCapabilities(identity, {
  requirements = {}, subagentPolicy = disabledSubagentPolicy(),
  executionPolicy = baseExecutionPolicy(), extra = {}
} = {}) {
  return {
    profile_config_version: 2,
    requirements,
    subagent_policy: subagentPolicy,
    execution_policy: executionPolicy,
    runtime_name: identity.runtime,
    runtime_version: identity.version,
    ...extra
  };
}

function open(pathName) {
  const database = new DatabaseSync(pathName);
  database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return database;
}

function approvePlan(repository, { projectId, missionId, planId, previous = null }) {
  const plan = repository.createMissionPlan({
    projectId, missionId, id: planId, expectedLatestVersion: previous ? 1 : null,
    schemaVersion: 1, createdBy: 'fixture',
    plan: {
      goal: 'Fixture execution', acceptance_criteria: ['Independent verification'],
      assumptions: [], risks: [], open_questions: [], integration_strategy: 'review',
      workstreams: [{
        key: 'work', title: 'Fixture workstream', agent: 'builder',
        scope: ['src/**'], read_only_scope: [], depends_on: [],
        acceptance_tests: ['npm test'], artifacts: ['report']
      }]
    }
  });
  repository.recordPlanValidationResult({
    projectId, missionId, planId, planHash: plan.planHash, schemaVersion: 1,
    validatorVersion: 'fixture', outcome: 'valid', errors: [], warnings: []
  });
  const binding = { projectId, missionId, expectedPlanVersion: plan.version,
    expectedPlanHash: plan.planHash };
  const decision = repository.createPlanApprovalDecision({
    ...binding, planId, requestedBy: 'owner', title: 'Fixture Plan', question: 'Approve?'
  });
  repository.resolvePlanApprovalDecision({
    ...binding, decisionId: decision.id, expectedPlanId: planId,
    expectedCurrentApprovedPlanId: previous, outcome: 'approved', resolvedBy: 'owner',
    resolution: { approved: true }
  });
  return plan;
}

export function createPreparedRun({
  root,
  databasePath = ':memory:',
  runtimeMatrix,
  executorType = 'cli',
  identity = fixtureIdentity({ executorType }),
  provider = identity.provider,
  model = 'fixture-model',
  profileId = 'profile-fixture',
  requirements = {},
  subagentPolicy = disabledSubagentPolicy(),
  executionPolicy = baseExecutionPolicy(),
  capabilities: capabilityOverrides = {},
  permissionScope = basePermission(),
  budget = baseBudget(),
  credentialRef = null,
  missionBudget = { tokens: 100000, cost_micros: 100000, wall_time_seconds: 1000, turns: 100 },
  actor = 'fixture-worker',
  runType = 'execution',
  taskState = 'ready',
  boundRuntime = true
} = {}) {
  if (!root) throw new Error('createPreparedRun 需要临时 root');
  const metrics = createFixtureMetrics({
    label: 'runtime_prepared_run',
    autoEmit: true
  });
  const database = metrics.measureSync('sqlite', 'open', () => open(databasePath));
  const schema = metrics.measureSync('filesystem', 'read_schema', () =>
    readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  metrics.measureSync('sqlite', 'apply_schema', () => database.exec(schema));
  metrics.measureSync('migrations', 'run_migrations', () => runMigrations(database, { through: 13 }));
  const testClock = createControllableClock(TEST_NOW);
  const clock = testClock.clock;
  const repository = createRepository({ database, clock, runtimeMatrix });
  database.prepare('INSERT INTO projects(id,prefix,title,owner,created_at) VALUES (?,?,?,?,?)')
    .run('p', 'FIX', 'Fixture', 'owner', TEST_NOW);
  for (const [membershipId, subject, role] of [
    ['mem-owner', 'owner', 'manager'], ['mem-worker', actor, 'writer']
  ]) {
    database.prepare(`INSERT INTO memberships(
      id,project_id,subject_id,role,status,created_at
    ) VALUES (?,?,?,?,?,?)`).run(
      membershipId, 'p', subject, role, 'active', TEST_NOW
    );
  }
  repository.createProjectCharterVersion({
    projectId: 'p', expectedCurrentVersion: null, schemaVersion: 1,
    charter: { goal: 'Security fixture' }, createdBy: 'owner'
  });
  const capabilities = baseCapabilities(identity, {
    requirements, subagentPolicy, executionPolicy, extra: capabilityOverrides
  });
  if (!boundRuntime) {
    delete capabilities.runtime_name;
    delete capabilities.runtime_version;
  }
  const profile = repository.createAgentProfile({
    id: profileId,
    projectId: 'p',
    name: profileId,
    role: 'builder',
    provider,
    executorType,
    model,
    reasoningLevel: 'high',
    capabilities,
    permissionScope,
    budget,
    ...(credentialRef ? { credentialRef } : {})
  });
  const mission = repository.createMission({
    id: 'm',
    projectId: 'p',
    charterVersion: 1,
    goal: 'Run fixture workstream',
    workspaceRoot: root,
    baseCommit: '0123456789abcdef',
    leadAgentId: profile.id,
    concurrencyLimit: 1,
    budget: missionBudget,
    createdBy: 'owner'
  });

  let plan = null;
  let taskId = null;
  if (runType === 'execution') {
    plan = approvePlan(repository, { projectId: 'p', missionId: 'm', planId: 'plan-fixture' });
    database.prepare("UPDATE missions SET state='running' WHERE id='m'").run();
    taskId = 'task-fixture';
    database.prepare(`INSERT INTO tasks(
      id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
      mission_id,workstream_key,source_plan_id,state
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      taskId, 'p', 'FIX', 1, 'Implement fixture', 'fixture-worker', 'Execute',
      TEST_NOW, TEST_NOW, 'm', 'work', plan.id, taskState
    );
  } else {
    database.prepare(runType === 'reviewer'
      ? "UPDATE missions SET state='awaiting_plan_approval' WHERE id='m'"
      : "UPDATE missions SET state='planning' WHERE id='m'").run();
  }
  const runInput = {
    projectId: 'p', missionId: 'm', agentProfileId: profile.id,
    expectedProfileVersion: profile.version, runType,
    ...(runType === 'execution'
      ? { taskId }
      : { logicalRunKey: `${runType}:fixture-${Math.random().toString(36).slice(2)}` })
  };
  let run = repository.createAgentRun(runInput);
  if (runType === 'execution') {
    appendFixtureExecutionPolicy(repository, {
      projectId:'p', missionId:'m', run, plan,
      taskId:'task-fixture', workstreamKey:'work'
    });
  }
  if (runType === 'execution') {
    const worktreePath = path.join(root, `worktree-${run.id}`);
    mkdirSync(worktreePath, { recursive: true });
    run = repository.bindRunWorkspace({
      projectId: 'p', missionId: 'm', runId: run.id, expectedVersion: run.version,
      worktreePath, branch: `fixture-${run.id}`, baseCommit: '0123456789abcdef'
    });
  }
  repository.enqueueRunDispatch({
    projectId: 'p', missionId: 'm', runId: run.id, actor: 'dispatcher',
    expectedVersion: run.version, idempotencyKey: `queue-${run.id}`
  });
  const lease = repository.claimRunLease({
    projectId: 'p', missionId: 'm', runId: run.id, actor,
    idempotencyKey: `claim-${run.id}`, ttlSeconds: 60
  });
  return {
    database, repository, clock, runtimeMatrix, profile, mission, plan, taskId,
    metrics, testClock,
    run: repository.getAgentRun({ projectId: 'p', missionId: 'm', id: run.id }),
    dispatch: repository.getRunDispatch({ projectId: 'p', missionId: 'm', runId: run.id }),
    lease, actor, identity
  };
}

export function closePreparedRun(prepared) {
  prepared?.database?.close();
  prepared?.metrics?.emit();
}

export function appendFixtureExecutionPolicy(repository, {
  projectId, missionId, run, plan, taskId, workstreamKey = 'work'
}) {
  const snapshot = run.profileSnapshot;
  const policy = {
    schemaVersion: 1,
    workstreamKey,
    permissionScope: snapshot.permission_scope,
    budget: snapshot.budget,
    subagentPolicy: snapshot.capabilities.subagent_policy,
    executionPolicy: snapshot.capabilities.execution_policy,
    failureStrategy: 'block_on_failure',
    requiredTools: snapshot.permission_scope.tools,
    requiredArtifacts: ['report'],
    runtimeRequirements: snapshot.capabilities.requirements
  };
  const binding = {
    runType: 'execution',
    planId: plan.id,
    planVersion: plan.version,
    planHash: plan.planHash,
    taskId,
    workstreamKey,
    profileId: run.agentProfileId,
    profileVersion: run.agentProfileVersion,
    snapshotDigest: digestJson(snapshot),
    validatorVersion: PLAN_VALIDATOR_VERSION,
    logicalRunKey: `workstream:${taskId}`
  };
  return repository.appendRunEvent({
    projectId,
    missionId,
    runId: run.id,
    source: 'server',
    type: 'run.execution_policy_bound',
    summary: 'Fixture execution policy binding',
    payload: {
      binding,
      policy,
      policyDigest: digestJson(policy),
      lifecycleManaged: false
    }
  });
}
