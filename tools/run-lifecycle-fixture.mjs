import { createHash } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';
import { createRepository } from '../server/repository.js';
import { createMissionGovernanceService, createTrustedMissionContext } from '../server/mission-governance-service.js';
import { createMissionRunLauncher, createTrustedMissionRunContext } from '../server/mission-run-launcher.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { createMissionRunRecoveryService } from '../server/mission-run-recovery.js';
import { resolveRequiredArtifact } from '../server/run-lifecycle-policy.js';
import {
  baseBudget, baseCapabilities, basePermission, completeSupportedStatuses,
  createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';
import { createFixtureMetrics } from './fixture-metrics.mjs';
import { createControllableClock } from './controllable-clock.mjs';

export const FIXTURE_NOW = '2026-12-27T08:00:00.000Z';

export function openLifecycleDatabase(file = ':memory:', { metrics = null } = {}) {
  const openDatabase = () => new DatabaseSync(file);
  const database = metrics
    ? metrics.measureSync('sqlite', 'open', openDatabase)
    : openDatabase();
  const execPragmas = () =>
    database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  if (metrics) metrics.measureSync('sqlite', 'pragmas', execPragmas);
  else execPragmas();
  const readSchema = () => readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const schema = metrics
    ? metrics.measureSync('filesystem', 'read_schema', readSchema)
    : readSchema();
  if (metrics) metrics.measureSync('sqlite', 'apply_schema', () => database.exec(schema));
  else database.exec(schema);
  if (metrics) metrics.measureSync('migrations', 'run_migrations', () => runMigrations(database, { through: 13 }));
  else runMigrations(database, { through: 13 });
  return database;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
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
    budget: { tokens: 300, cost_micros: 300, wall_time_seconds: 30, turns: 6 },
    failure_strategy: 'retry_then_block',
    tools: ['read_file','write_file','run_tests','create_artifact'],
    runtime_requirements: {},
    interface_contracts: [],
    shared_files: [],
    ...overrides
  };
}

export function planV2(setup, workstreams, overrides = {}) {
  return {
    schema_version: 2,
    goal: setup.mission.goal,
    acceptance_criteria: ['fixture output is verified'],
    assumptions: ['deterministic local fixture'],
    workstreams,
    integration_strategy: { mode:'topological' },
    integration_order: workstreams.map(item => item.key),
    interfaces: [],
    shared_files: [],
    risks: [],
    open_questions: [],
    max_parallel: Math.max(1,Math.min(2,workstreams.length)),
    planning: {
      revision:0,
      planner_profile_id:setup.planner.id,
      proposal_id:`fixture-proposal-${setup.name}`
    },
    ...overrides
  };
}

export function trustedRun(setup, action, {
  actor = 'worker', role = 'manager', missionId = setup.mission.id
} = {}) {
  return createTrustedMissionRunContext({
    actor,
    projectId:setup.projectId,
    missionId,
    role,
    actions:[action]
  });
}

export function checkArtifactFile(workspacePath, relativePath) {
  try {
    const bytes = readFileSync(path.join(workspacePath,relativePath));
    return {
      exists:true,
      bytes:bytes.length,
      checksum:sha256(bytes)
    };
  } catch {
    return { exists:false, bytes:0, checksum:null };
  }
}

export function deterministicVerifier({
  id = 'fixture-verifier',
  mutate = null
} = {}) {
  return {
    id,
    async verify(context) {
      const checks = [];
      const failures = [];
      for (const artifact of context.artifacts) {
        let passed = false;
        let checksum = null;
        if (context.workspacePath && artifact.storageKind === 'relative_path') {
          const file = checkArtifactFile(context.workspacePath,artifact.storageRef);
          checksum = file.checksum;
          passed = file.exists && file.checksum === artifact.checksum;
        }
        checks.push({
          artifactId:artifact.id, passed,
          checksum:artifact.checksum,
          observedChecksum:checksum
        });
        if (!passed) failures.push(artifact.id);
      }
      for (const required of context.workstream.expected_artifacts || []) {
        const resolution = resolveRequiredArtifact(context.artifacts,required);
        if (resolution.invalid || resolution.matches.length !== 1) {
          failures.push(
            resolution.matches.length > 1
              ? `ambiguous:${required}` : `missing:${required}`
          );
        }
      }
      const accepted = failures.length === 0 && context.workspacePath !== null;
      const acceptance = context.requiredAcceptance.map((test,index) => ({
        test,
        passed:accepted,
        evidenceDigest:sha256(JSON.stringify({
          test,artifactIds:context.artifacts.map(item => item.id),
          exitEventId:context.exit.eventId,index
        }))
      }));
      const result = {
        outcome:accepted ? 'passed' : 'failed',
        artifactChecks:checks,
        workspace:{
          available:context.workspacePath !== null,
          accepted,
          snapshotDigest:sha256(JSON.stringify({
            workspacePath:context.workspacePath,
            artifacts:context.artifacts.map(item => [item.id,item.checksum])
          })),
          headCommit:null,
          branch:null,
          clean:accepted,
          modifiedCount:accepted ? 0 : 1,
          untrackedCount:0
        },
        acceptance,
        ...(accepted ? {} : { failureReason:'fixture artifact verification failed' })
      };
      return mutate ? mutate(result,context) : result;
    }
  };
}

export function createRunFixture({
  name = 'run-lifecycle',
  directory = null,
  databaseFile = ':memory:',
  workstreams = null,
  workerBudget = null,
  workerSubagentPolicy = null,
  missionBudget = null,
  workerExecutionPolicy = null,
  workerCredentialRef = null,
  workerRequirements = {},
  capabilityStatuses = completeSupportedStatuses(),
  concurrencyLimit = 2,
  identity: suppliedIdentity = null,
  runtimeMatrix: suppliedRuntimeMatrix = null,
  adapters = [],
  verifier = deterministicVerifier(),
  maxParallel = null,
  workspaceObserver = null,
  probe = null,
  recoveryOptions = {}
} = {}) {
  const root = directory || mkdtempSync(path.join(tmpdir(), `minimap-${name}-`));
  mkdirSync(root,{ recursive:true });
  const file = databaseFile === ':memory:' ? ':memory:' : path.resolve(databaseFile);
  if (file !== ':memory:') mkdirSync(path.dirname(file),{ recursive:true });
  const metrics = createFixtureMetrics({ label: `run:${name}` });
  const database = openLifecycleDatabase(file, { metrics });
  const testClock = createControllableClock(FIXTURE_NOW);
  const clock = testClock.clock;
  const identity = suppliedIdentity || fixtureIdentity();
  const runtimeMatrix = suppliedRuntimeMatrix || createFixtureRuntimeMatrix({
    identity,statuses:capabilityStatuses
  });
  const repository = createRepository({ database,clock,runtimeMatrix });
  const projectId = `prj_${name.replace(/[^A-Za-z0-9_]/g,'_')}`;
  const missionId = `${projectId}_mission`;
  const prefix = `F${sha256(projectId).slice(0,5).toUpperCase()}`;
  database.prepare(`INSERT INTO projects(id,prefix,title,owner,created_at)
    VALUES (?,?,?,?,?)`).run(projectId,prefix,'Run lifecycle fixture','owner',FIXTURE_NOW);
  for (const [id,subject,role] of [
    [`${projectId}_owner`,'owner','manager'],
    [`${projectId}_worker`,'worker','writer']
  ]) {
    database.prepare(`INSERT INTO memberships(id,project_id,subject_id,role,status,created_at)
      VALUES (?,?,?,?,?,?)`).run(id,projectId,subject,role,'active',FIXTURE_NOW);
  }
  repository.createProjectCharterVersion({
    projectId,expectedCurrentVersion:null,schemaVersion:1,
    charter:{goal:'deterministic run lifecycle'},createdBy:'owner'
  });
  const planner = repository.createAgentProfile({
    id:`${projectId}_planner`,
    projectId,
    name:'Read-only Planner',
    role:'planner',
    provider:identity.provider,
    executorType:identity.executorType,
    model:'fixture-model',
    reasoningLevel:'high',
    capabilities:baseCapabilities(identity),
    permissionScope:basePermission({ tools:['read_file'],read:['**'],write:[] }),
    budget:baseBudget()
  });
  const worker = repository.createAgentProfile({
    id:`${projectId}_worker`,
    projectId,
    name:'Fixture Worker',
    ...(workerCredentialRef ? { credentialRef:workerCredentialRef } : {}),
    role:'developer',
    provider:identity.provider,
    executorType:identity.executorType,
    model:'fixture-model',
    reasoningLevel:'medium',
    capabilities:baseCapabilities(identity,{
      requirements:workerRequirements,
      ...(workerSubagentPolicy ? {subagentPolicy:workerSubagentPolicy} : {}),
      executionPolicy:workerExecutionPolicy || undefined
    }),
    permissionScope:basePermission({
      tools:['read_file','write_file','run_tests','create_artifact'],
      read:['src/**'],
      write:['src/**']
    }),
    budget:workerBudget || baseBudget({ tokens:1000,cost_micros:1000,wall_time_seconds:60,turns:20 })
  });
  const governance = createMissionGovernanceService({ repository,runtimeMatrix,clock });
  const context = createTrustedMissionContext({
    actor:'owner',projectId,role:'manager'
  });
  const mission = governance.createMission(context,{
    id:missionId,
    charterVersion:1,
    goal:`${name} mission goal`,
    workspaceRoot:root,
    baseCommit:sha256('base-commit').slice(0,40),
    leadAgentId:planner.id,
    concurrencyLimit,
    budget: missionBudget || {
      tokens:5000,cost_micros:5000,wall_time_seconds:300,turns:100
    }
  });
  const setup = {
    name,root,file,database,repository,identity,runtimeMatrix,
    metrics,
    projectId,prefix,planner,worker,governance,context,mission,
    clock,setNow:testClock.set,testClock
  };
  governance.startPlanning(context,{
    missionId,idempotencyKey:'fixture-start-planning',reason:'fixture planning'
  });
  const selected = (typeof workstreams === 'function' ? workstreams(setup) : workstreams) || [
    workstream(setup,'A'),
    workstream(setup,'B',{ depends_on:['A'] })
  ];
  const submitted = governance.submitPlanDraft(context,{
    missionId,
    schemaVersion:2,
    plan:planV2(setup,selected,maxParallel === null ? {} : { max_parallel:maxParallel }),
    expectedLatestVersion:null,
    idempotencyKey:'fixture-submit-plan'
  });
  if (submitted.plan.status !== 'valid') {
    throw new Error(`Fixture Plan invalid: ${submitted.validation.errors.map(item => item.code).join(',')}`);
  }
  const requested = governance.requestPlanApproval(context,{
    missionId,
    idempotencyKey:'fixture-request-plan',
    planId:submitted.plan.id,
    expectedPlanVersion:submitted.plan.version,
    expectedPlanHash:submitted.plan.planHash,
    title:'Approve fixture Plan',
    question:'Approve exact fixture Plan?',
    context:{ fixture:true },
    options:['approve','reject'],
    riskLevel:'low',
    expiresAt:'2099-01-01T00:00:00.000Z'
  });
  const approved = governance.resolvePlanApproval(context,{
    missionId,
    idempotencyKey:'fixture-approve-plan',
    decisionId:requested.decision.id,
    expectedPlanId:submitted.plan.id,
    expectedPlanVersion:submitted.plan.version,
    expectedPlanHash:submitted.plan.planHash,
    expectedCurrentApprovedPlanId:null,
    outcome:'approved',
    resolution:{ reason:'fixture approval' }
  });
  const tasks = repository.listMissionTasks(projectId,missionId);
  const launcher = createMissionRunLauncher({
    repository,runtimeMatrix,adapters,currentTime:() => testClock.readIso()
  });
  const lifecycle = createMissionRunLifecycleService({
    repository,runtimeMatrix,launcher,verifier,clock
  });
  const recovery = createMissionRunRecoveryService({
    repository,runtimeMatrix,workspaceObserver,processProbe:probe,
    hostIdentity:recoveryOptions.hostIdentity,
    managedRoots:recoveryOptions.managedRoots || [],
    orphanProcessProvider:recoveryOptions.orphanProcessProvider || null,
    probeMaxAgeMs:recoveryOptions.probeMaxAgeMs,
    clock
  });
  return {
    ...setup,
    plan:submitted.plan,
    tasks,
    taskA:tasks.find(task => task.workstreamKey === 'A'),
    taskB:tasks.find(task => task.workstreamKey === 'B') || null,
    approved,
    launcher,
    lifecycle,
    recovery,
    cleanup() {
      try { database.close(); } catch { /* already closed */ }
      if (directory === null) rmSync(root,{ recursive:true,force:true });
      metrics.emit({ fixture: name });
    }
  };
}

export function createCountingAdapter({
  identity = fixtureIdentity(),
  execute,
  requiredTools = ['read_file','write_file','run_tests','create_artifact']
} = {}) {
  const counter = { calls:0, contexts:[] };
  const adapter = {
    identity,
    requiredTools,
    enforcement:{
      workspaceContainment:true,
      environmentWhitelist:true,
      outputLimit:true,
      cancellation:true,
      commandPolicy:true,
      networkDenial:true,
      subagentBounds:true,
      budgetEnforcement:true
    },
    async execute(ctx) {
      counter.calls += 1;
      counter.contexts.push(ctx);
      const startedAt = ctx.workspacePath;
      const session = `fixture-session-${counter.calls}`;
      await ctx.onStarted({ runtimeSessionId:session, processId:null });
      return execute(ctx,{ session,startedAt,calls:counter.calls });
    }
  };
  return { adapter, counter };
}

export function exitedResult(runId, session, {
  exitCode = 0, events = [], usage = null, processStatus = 'exited', processId = null,
  error = null, logRef = null
} = {}) {
  return {
    runId,
    runtimeSessionId:session,
    processId,
    processStatus,
    exitCode,
    exitSignal:null,
    logRef,
    events,
    usage,
    error,
    verification:{ status:'pending',passed:false,independent:false }
  };
}

export function writeArtifactFixture(workspacePath, relative, text, id) {
  const absolute = path.join(workspacePath,relative);
  mkdirSync(path.dirname(absolute),{ recursive:true });
  const bytes = Buffer.from(text,'utf8');
  writeFileSync(absolute,bytes);
  return {
    id,
    artifactType:'file',
    name:relative,
    storageKind:'relative_path',
    storageRef:relative,
    checksum:sha256(bytes),
    sizeBytes:bytes.length,
    mimeType:'text/plain',
    metadata:{}
  };
}
