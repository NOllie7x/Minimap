import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { setTimeout as wait } from 'node:timers/promises';
import {
  createRunFixture, createCountingAdapter, exitedResult, trustedRun, sha256,
  workstream, planV2, deterministicVerifier, openLifecycleDatabase,
  writeArtifactFixture
} from './run-lifecycle-fixture.mjs';
import {
  baseExecutionPolicy, baseBudget, completeSupportedStatuses,
  createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';
import { createRepository } from '../server/repository.js';
import { createTrustedMissionContext } from '../server/mission-governance-service.js';
import { createMissionScheduler } from '../server/mission-scheduler.js';
import { validateMissionPlan } from '../server/mission-plan-validator.js';
import { createApiAdapter } from '../server/runtime-adapters.js';
import { requestedLedgerBounds } from '../server/budget-contract.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TEMP = path.join(ROOT,'.mission-budget-test-tmp');

function manager(setup, action='status', actor='owner') {
  return trustedRun(setup, action, { actor, role:'manager' });
}
function worker(setup, action='status') {
  return trustedRun(setup, action, { actor:'worker', role:'worker' });
}
async function prepareRun(setup, task, key, { enqueue=true } = {}) {
  const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
    missionId:setup.mission.id, taskId:task.id, idempotencyKey:`create-${key}`
  });
  const workspacePath = path.join(setup.root,`worktree-${key}`);
  mkdirSync(workspacePath,{ recursive:true });
  const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
    missionId:setup.mission.id,runId:created.runId,expectedVersion:created.version,
    worktreePath:workspacePath,branch:`fixture/${key}`,
    baseCommit:sha256(key).slice(0,40),idempotencyKey:`bind-${key}`
  });
  let queuedVersion = bound.version;
  if (enqueue) {
    const queued = setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
      missionId:setup.mission.id,runId:created.runId,
      expectedVersion:bound.version,idempotencyKey:`enqueue-${key}`
    });
    queuedVersion = queued.version;
  }
  return { ...created, version:queuedVersion, workspacePath };
}
function claimRun(setup, runId, key, ttlSeconds=60) {
  return setup.lifecycle.claimExecutionRun(worker(setup,'claim-run'),{
    missionId:setup.mission.id,runId,ttlSeconds,idempotencyKey:`claim-${key}`
  });
}
function alternativeBudget({ tokens, costMicros=null, wallSeconds=10, turns=4 } = {}) {
  return {
    schema_version:3, mode:'alternative',
    resources:{
      tokens:tokens === null ? { enforcement:'observe',limit:null }
        : { enforcement:'hard',limit:tokens },
      cost_micros:costMicros === null ? { enforcement:'observe',limit:null }
        : { enforcement:'hard',limit:costMicros },
      wall_time_seconds:{ enforcement:'hard',limit:wallSeconds },
      turns:{ enforcement:'hard',limit:turns },
      tool_calls:{ enforcement:'observe',limit:null }
    }
  };
}
function fullCapability({ cost=false } = {}) {
  return {
    tokens:{ enforce:true,report:true,observable:true,shrinkable:true },
    cost_micros:{ enforce:cost,report:cost,observable:cost,shrinkable:true },
    wall_time_seconds:{ enforce:true,report:true,observable:true,shrinkable:true },
    turns:{ enforce:true,report:true,observable:true,shrinkable:true },
    tool_calls:{ enforce:false,report:false,observable:false,shrinkable:true }
  };
}
async function workerMain() {
  const db = new DatabaseSync(workerData.file);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  try {
    const runtimeMatrix = createFixtureRuntimeMatrix({
      identity:workerData.identity, statuses:completeSupportedStatuses()
    });
    const clock = () => new Date(workerData.now);
    const repository = createRepository({ database:db, clock, runtimeMatrix });
    const policy = repository.getRunExecutionPolicy({
      projectId:workerData.projectId, missionId:workerData.missionId, runId:workerData.runId
    });
    const requested = requestedLedgerBounds(policy.policy.budget);
    const shrinkable = Object.fromEntries(Object.keys(requested).map(key =>
      [key, workerData.fixedTokens ? key !== 'tokens' : true]));
    parentPort.postMessage({ type:'ready' });
    await new Promise(resolve => parentPort.once('message',resolve));
    try {
      const call = repository.budget.reserveBudgetCall({
        projectId:workerData.projectId, missionId:workerData.missionId,
        runId:workerData.runId, invocationId:workerData.invocationId,
        kind:'execution', requested, shrinkable,
        contract:policy.policy.budget, capability:{ budgetEnforcement:true }
      });
      parentPort.postMessage({ type:'result', ok:true, callId:call.id });
    } catch (error) {
      parentPort.postMessage({ type:'result', ok:false, code:error.code });
    }
  } finally { db.close(); }
}

async function contractAndLedgerCase() {
  const directory = path.join(TEMP,'ledger-rebuild');
  rmSync(directory,{ recursive:true,force:true }); mkdirSync(directory,{ recursive:true });
  const file = path.join(directory,'ledger.db');
  const setup = createRunFixture({
    name:'budget-ledger',directory,databaseFile:file,
    workstreams:current => [workstream(current,'A')]
  });
  let beforeClose;
  try {
    const bad = structuredClone(setup.plan.plan);
    delete bad.workstreams[0].budget.cost_micros;
    const validated = validateMissionPlan({
      mission:setup.mission,project:setup.repository.getProject(setup.projectId),
      charter:setup.repository.getProjectCharter(setup.projectId,1),
      latestCharter:setup.repository.getLatestProjectCharter(setup.projectId),
      profiles:setup.repository.listAgentProfiles(setup.projectId),
      plan:bad,runtimeMatrix:setup.runtimeMatrix
    });
    assert.ok(validated.errors.some(item => item.code === 'INVALID_WORKSTREAM_BUDGET'));

    setup.governance.initializeBudgetLimit(setup.context,{
      scopeKind:'project',resource:'tokens',targetValue:500,reason:'project initial budget'
    });
    const run = await prepareRun(setup,setup.taskA,'ledger',{ enqueue:false });
    const baseline = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    const workstreamView = baseline.layers.find(layer => layer.scopeKind === 'workstream');
    assert.equal(workstreamView.resources.tokens.initial,300);
    assert.equal(workstreamView.resources.tokens.limit,300);
    assert.equal(workstreamView.resources.tokens.source,'workstream_baseline');
    assert.equal(workstreamView.resources.tokens.authorizedBy,'owner');

    const policy = setup.repository.getRunExecutionPolicy({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    const requested = requestedLedgerBounds(policy.policy.budget);
    const capability = { budgetEnforcement:true };
    const parent = setup.repository.budget.reserveBudgetCall({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId,
      invocationId:'ledger-parent',kind:'execution',requested,shrinkable:{},
      contract:policy.policy.budget,capability
    });
    setup.repository.budget.admitBudgetCall({
      projectId:setup.projectId,callId:parent.id,invocationId:parent.invocationId
    });
    const report = (input) => setup.repository.budget.recordBudgetUsage({
      projectId:setup.projectId,callId:parent.id,invocationId:parent.invocationId,
      trustedSource:'trusted_probe',coverage:'exclusive',
      values:{ tokens:0,cost_micros:0,wall_time_ms:0,turns:0 },evidence:{ probe:true },
      ...input
    });
    report({ reportId:'p1',sequence:1,kind:'cumulative',final:false,
      values:{ tokens:100,cost_micros:0,wall_time_ms:0,turns:0 } });
    report({ reportId:'p2',sequence:2,kind:'cumulative',final:false,
      values:{ tokens:160,cost_micros:0,wall_time_ms:0,turns:0 } });
    const duplicate = report({ reportId:'p2',sequence:2,kind:'cumulative',final:false,
      values:{ tokens:160,cost_micros:0,wall_time_ms:0,turns:0 } });
    assert.equal(duplicate.replayed,true);
    assert.throws(() => report({ reportId:'bad',sequence:3,kind:'cumulative',final:false,
      values:{ tokens:10,cost_micros:-1 } }),{ code:'INVALID_BUDGET_INPUT' });

    const child = setup.repository.budget.reserveBudgetCall({
      projectId:setup.projectId,missionId:setup.mission.id,parentCallId:parent.id,
      invocationId:'ledger-child',kind:'subagent',
      requested:{ tokens:30,cost_micros:0,wall_time_ms:0,turns:0,tool_calls:0 },
      shrinkable:{ tokens:false },contract:policy.policy.budget,capability
    });
    setup.repository.budget.admitBudgetCall({
      projectId:setup.projectId,callId:child.id,invocationId:child.invocationId
    });
    setup.repository.budget.settleBudgetCall({
      projectId:setup.projectId,callId:child.id,reportId:'child-final',sequence:1,
      kind:'cumulative',trustedSource:'trusted_probe',coverage:'inclusive_children',
      values:{ tokens:30,cost_micros:null,wall_time_ms:0,turns:0,tool_calls:0 }
    });
    let status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers[1].resources.tokens.confirmed,190);
    assert.equal(status.layers[1].resources.turns.confirmed,0);
    assert.equal(status.layers[1].resources.turns.unknown,false);
    assert.equal(status.layers[1].resources.cost_micros.unknown,true);

    report({ reportId:'p3',sequence:3,kind:'revision',revisionOf:'p2',final:true,
      values:{ tokens:150,cost_micros:0,wall_time_ms:0,turns:0 } });
    status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers[1].resources.tokens.confirmed,180);
    assert.equal(setup.repository.getMissionBudgetUsage({
      projectId:setup.projectId,missionId:setup.mission.id
    }).tokens,180);
    beforeClose = status.layers[1].resources.tokens;
    setup.database.close();
  } finally {
    try { setup.database.close(); } catch { /* already closed */ }
  }
  const reopened = openLifecycleDatabase(file);
  try {
    const repository = createRepository({
      database:reopened,clock:setup.clock,runtimeMatrix:setup.runtimeMatrix
    });
    const status = repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id
    });
    const token = status.layers[1].resources.tokens;
    assert.equal(token.confirmed,180);
    assert.equal(token.version,beforeClose.version);
    assert.equal(token.held,beforeClose.held);
  } finally { reopened.close(); setup.cleanup(); }
  console.log('ok: B01/B02 versioned contracts, cumulative/revision/child dedup, unknown and rebuild');
}

async function adjustmentGovernanceCase() {
  const setup = createRunFixture({
    name:'budget-governance',workstreams:current => [workstream(current,'A')]
  });
  try {
    setup.governance.initializeBudgetLimit(setup.context,{
      scopeKind:'project',resource:'tokens',targetValue:100,reason:'initial project limit'
    });
    setup.database.prepare(`INSERT INTO memberships
      (id,project_id,subject_id,role,status,created_at) VALUES (?,?,?,'manager','active',?)`)
      .run('peer-membership',setup.projectId,'peer',setup.mission.createdAt);
    const peer = createTrustedMissionContext({
      actor:'peer',role:'manager',projectId:setup.projectId
    });
    const begin = (context,key,to,expected=1,extra={}) =>
      setup.governance.beginBudgetAdjustment(context,{
        scopeKind:'project',resource:'tokens',targetValue:to,expectedVersion:expected,
        reason:`set ${to}`,idempotencyKey:key,...extra
      }).decision;
    const resolve = (context,decision,key) =>
      setup.governance.resolveBudgetAdjustment(context,{
        decisionId:decision.id,outcome:'approved',idempotencyKey:key
      });
    const first = begin(setup.context,'same-key',150);
    const second = begin(peer,'same-key',150);
    assert.notEqual(first.id,second.id);
    const applied = resolve(setup.context,first,'approve-first');
    assert.equal(applied.status,'approved');
    assert.equal(applied.version,2);
    const replayed = resolve(setup.context,first,'approve-first');
    assert.equal(replayed.replayed,true);
    assert.equal(replayed.version,2);
    const stale = resolve(peer,second,'approve-second');
    assert.equal(stale.status,'stale');
    assert.equal(stale.applied,false);

    const oldPending = begin(peer,'old-pending',200,2);
    const lowered = begin(setup.context,'lower-to-100',100,2);
    assert.equal(resolve(setup.context,lowered,'approve-lower').version,3);
    assert.equal(resolve(peer,oldPending,'approve-old').status,'stale');

    const expiring = begin(setup.context,'expires',120,3,{
      expiresAt:'2026-12-27T08:00:01.000Z'
    });
    setup.setNow('2026-12-27T08:00:02.000Z');
    assert.equal(resolve(setup.context,expiring,'approve-expiring').status,'expired');

    const member = createTrustedMissionContext({
      actor:'worker',role:'member',projectId:setup.projectId
    });
    assert.throws(() => begin(member,'member-cannot-adjust',200,3),{
      code:'PERMISSION_DENIED'
    });

    const raised = begin(setup.context,'raise-project',200,3);
    assert.equal(resolve(setup.context,raised,'approve-project').version,4);
    const projectOnly = setup.repository.getBudgetStatus({ projectId:setup.projectId });
    assert.equal(projectOnly.layers[0].resources.tokens.limit,200);
    assert.equal(projectOnly.layers[0].resources.cost_micros.enforcement,'unset');
    assert.equal(projectOnly.layers[0].resources.cost_micros.available,null);
    assert.equal(projectOnly.layers[0].resources.cost_micros.unknown,true);
    assert.ok(projectOnly.events.some(event => event.kind === 'adjustment'
      && event.missionId === null && event.payload.authorizedBy === 'owner'));
    const run = await prepareRun(setup,setup.taskA,'governance',{ enqueue:false });
    const layers = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    }).layers;
    assert.equal(layers.find(layer => layer.scopeKind === 'mission').resources.tokens.limit,5000);
    assert.equal(layers.find(layer => layer.scopeKind === 'workstream').resources.tokens.limit,300);

    const workstreamId = `workstream:${setup.taskA.id}`;
    const increase = setup.governance.beginBudgetAdjustment(setup.context,{
      missionId:setup.mission.id,scopeKind:'workstream',scopeId:workstreamId,
      resource:'tokens',targetValue:400,expectedVersion:1,reason:'beyond plan',
      idempotencyKey:'workstream-over-plan'
    }).decision;
    assert.throws(() => setup.governance.resolveBudgetAdjustment(setup.context,{
      decisionId:increase.id,outcome:'approved',idempotencyKey:'approve-over-plan'
    }),{ code:'BUDGET_PLAN_REAPPROVAL_REQUIRED' });
  } finally { setup.cleanup(); }
  console.log('ok: B03 project adjustment versions, stale/expired/unauthorized, audit and child bounds');
}

async function retryAuthorizationCase() {
  const outcomes = [];
  for (const secondUse of [2,1]) {
    const { adapter,counter } = createCountingAdapter({
      execute: async (ctx,{ session,calls }) => calls === 1
        ? exitedResult(ctx.runId,session,{
          processStatus:'crashed',exitCode:5,
          usage:{ tokens:299,cost_micros:1,wall_time_seconds:1,turns:1 },
          error:{ code:'RATE_LIMITED',message:'retryable',retryable:true }
        })
        : exitedResult(ctx.runId,session,{
          usage:{ tokens:secondUse,cost_micros:1,wall_time_seconds:1,turns:1 }
        })
    });
    const setup = createRunFixture({
      name:`budget-retry-${secondUse}`,adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ max_retries:1,retry_backoff_seconds:0 })
    });
    try {
      const first = await prepareRun(setup,setup.taskA,`retry-${secondUse}-first`);
      const firstClaim = claimRun(setup,first.runId,`retry-${secondUse}-first`);
      const firstResult = await setup.launcher.launch(worker(setup,'launch'),{
        runId:first.runId,expectedGeneration:firstClaim.generation,
        idempotencyKey:`launch-retry-${secondUse}-first`
      });
      assert.equal(firstResult.runState,'failed');
      const retried = setup.lifecycle.retryRun(manager(setup,'retry-run'),{
        missionId:setup.mission.id,runId:first.runId,
        expectedGeneration:firstClaim.generation,expectedAttempt:1,
        idempotencyKey:`retry-${secondUse}`
      });
      const workspace = path.join(setup.root,`retry-${secondUse}-rebound`);
      mkdirSync(workspace,{ recursive:true });
      const rebound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
        missionId:setup.mission.id,runId:retried.runId,expectedVersion:retried.version,
        worktreePath:workspace,branch:`fixture/retry-${secondUse}`,
        baseCommit:sha256(`retry-${secondUse}`).slice(0,40),
        idempotencyKey:`retry-${secondUse}-bind`
      });
      const queued = setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:retried.runId,expectedVersion:rebound.version,
        idempotencyKey:`retry-${secondUse}-queue`
      });
      assert.ok(queued.version > rebound.version);
      const secondClaim = claimRun(setup,retried.runId,`retry-${secondUse}-second`);
      const secondResult = await setup.launcher.launch(worker(setup,'launch'),{
        runId:retried.runId,expectedGeneration:secondClaim.generation,
        idempotencyKey:`launch-retry-${secondUse}-second`
      });
      const status = setup.repository.getBudgetStatus({
        projectId:setup.projectId,missionId:setup.mission.id,runId:retried.runId
      });
      assert.deepEqual(counter.contexts.map(ctx => ctx.budget.tokens),[300,1]);
      assert.equal(status.layers.at(-1).resources.tokens.confirmed,299 + secondUse);
      if (secondUse === 2) {
        assert.equal(secondResult.budgetExceeded.exceeded,true);
        assert.equal(secondResult.budgetExceeded.items[0].overage,1);
        assert.equal(secondResult.runState,'failed');
      } else {
        assert.equal(secondResult.budgetExceeded,null);
        assert.equal(secondResult.runState,'blocked');
      }
      outcomes.push([secondUse,secondResult.runState]);
    } finally { setup.cleanup(); }
  }
  console.log('ok: B04 retry receives remaining cap (299+1 legal, 299+2 rejected as overrun)',JSON.stringify(outcomes));
}

async function alternativeModeAndCapabilityCase() {
  const alt = alternativeBudget({ tokens:20 });
  const { adapter,counter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      await ctx.emitEvent({
        id:'streamed-tool-start',sequence:1,type:'tool.started',
        summary:'streamed read tool start',payload:{ tool:'read_file',callId:'read-1' }
      });
      return exitedResult(ctx.runId,session,{
        usage:{ tokens:9,cost_micros:null,wall_time_seconds:1,turns:1 }
      });
    }
  });
  adapter.enforcement.budgetEnforcement = false;
  adapter.enforcement.budgetCapabilities = fullCapability({ cost:false });
  const setup = createRunFixture({
    name:'budget-alternative',adapters:[adapter],
    workerBudget:alt,missionBudget:alt,
    workstreams:current => [workstream(current,'A',{ budget:alt })]
  });
  try {
    const run = await prepareRun(setup,setup.taskA,'alternative');
    const claimed = claimRun(setup,run.runId,'alternative');
    const result = await setup.launcher.launch(worker(setup,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-alternative'
    });
    assert.equal(counter.calls,1);
    assert.equal(counter.contexts[0].budget.schema_version,3);
    assert.equal(counter.contexts[0].budget.resources.cost_micros.enforcement,'observe');
    assert.equal(result.runState,'blocked');
    let status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.cost_micros.unknown,true);
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,9);
    assert.equal(status.layers.at(-1).resources.tool_calls.confirmed,1);
    const compatible = setup.launcher.inspectBudgetCapabilities(
      worker(setup,'status'),{ runId:run.runId }
    );
    assert.equal(compatible.policyCompatible,true);
    setup.governance.initializeBudgetLimit(setup.context,{
      scopeKind:'project',resource:'cost_micros',targetValue:5,reason:'ancestor hard cost'
    });
    const incompatible = setup.launcher.inspectBudgetCapabilities(
      worker(setup,'status'),{ runId:run.runId }
    );
    assert.equal(incompatible.policyCompatible,false);
    assert.ok(incompatible.requirements.some(item =>
      item.resource === 'cost_micros'
      && item.reason === 'lower_contract_does_not_bound_ancestor_hard_limit'));
    assert.throws(() => setup.repository.budget.assertBudgetRunForClaim({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId,consume:false
    }),{ code:'BUDGET_UPPER_BOUND_REQUIRED' });
  } finally { setup.cleanup(); }

  const missing = createCountingAdapter({ execute: async () => { throw new Error('must not run'); } });
  missing.adapter.enforcement.budgetEnforcement = false;
  missing.adapter.enforcement.budgetCapabilities = fullCapability({ cost:false });
  missing.adapter.enforcement.budgetCapabilities.tokens = {
    enforce:false,report:false,observable:true,shrinkable:true
  };
  const blocked = createRunFixture({
    name:'budget-capability-block',adapters:[missing.adapter],
    workerBudget:alt,missionBudget:alt,
    workstreams:current => [workstream(current,'A',{ budget:alt })]
  });
  try {
    const run = await prepareRun(blocked,blocked.taskA,'missing-cap');
    const claimed = claimRun(blocked,run.runId,'missing-cap');
    await assert.rejects(blocked.launcher.launch(worker(blocked,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-missing-cap'
    }),{ code:'RUNTIME_CAPABILITY_UNMET' });
    assert.equal(missing.counter.calls,0);
  } finally { blocked.cleanup(); }

  const costHard = alternativeBudget({ tokens:20,costMicros:50 });
  costHard.mode = 'enforced';
  const costCaps = fullCapability({ cost:true });
  costCaps.cost_micros = { enforce:true,report:false,observable:false,shrinkable:true };
  const { adapter:costOnlyBound } = createCountingAdapter({
    execute: async (ctx,{ session }) => exitedResult(ctx.runId,session,{
      usage:{ tokens:1,cost_micros:null,wall_time_seconds:1,turns:1 }
    })
  });
  costOnlyBound.enforcement.budgetEnforcement = false;
  costOnlyBound.enforcement.budgetCapabilities = costCaps;
  const unknownBill = createRunFixture({
    name:'budget-unknown-bill',adapters:[costOnlyBound],
    workerBudget:costHard,missionBudget:costHard,
    workstreams:current => [workstream(current,'A',{ budget:costHard })]
  });
  try {
    const run = await prepareRun(unknownBill,unknownBill.taskA,'unknown-bill');
    const claimed = claimRun(unknownBill,run.runId,'unknown-bill');
    await unknownBill.launcher.launch(worker(unknownBill,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-unknown-bill'
    });
    const status = unknownBill.repository.getBudgetStatus({
      projectId:unknownBill.projectId,missionId:unknownBill.mission.id,runId:run.runId
    });
    const cost = status.layers.at(-1).resources.cost_micros;
    assert.equal(cost.limit,50);
    assert.equal(cost.confirmed,0);
    assert.equal(cost.held,50);
    assert.equal(cost.unknown,true);
    assert.throws(() => unknownBill.repository.budget.assertBudgetRunForClaim({
      projectId:unknownBill.projectId,missionId:unknownBill.mission.id,runId:run.runId
    }),{ code:'BUDGET_EXHAUSTED' });
  } finally { unknownBill.cleanup(); }
  console.log('ok: B01 v3 alternative mode, observation/unknown and ancestor/executor capability gates');
}

async function warningHoldAndOverrunCase() {
  const setup = createRunFixture({
    name:'budget-warning',workstreams:current => [
      workstream(current,'A',{ budget:{ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 } })
    ]
  });
  try {
    const run = await prepareRun(setup,setup.taskA,'warning',{ enqueue:false });
    const policy = setup.repository.getRunExecutionPolicy({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    const requested = requestedLedgerBounds(policy.policy.budget);
    const reserve = (id,shrinkable={}) => setup.repository.budget.reserveBudgetCall({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId,
      invocationId:id,kind:'planning',requested,shrinkable,
      contract:policy.policy.budget,capability:{ budgetEnforcement:true }
    });
    const settle = (call,reportId,values,extra={}) =>
      setup.repository.budget.settleBudgetCall({
        projectId:setup.projectId,callId:call.id,reportId,sequence:1,final:true,
        kind:'cumulative',coverage:'exclusive',trustedSource:'trusted_probe',
        values,evidence:{ probe:true },...extra
      });
    const first = reserve('warning-first');
    setup.repository.budget.admitBudgetCall({
      projectId:setup.projectId,callId:first.id,invocationId:first.invocationId
    });
    settle(first,'first-final',{ tokens:70,cost_micros:0,wall_time_ms:0,turns:0 });
    let status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,70);
    assert.equal(status.events.filter(event => event.kind === 'warning').length,0);

    const second = reserve('warning-second');
    setup.repository.budget.admitBudgetCall({
      projectId:setup.projectId,callId:second.id,invocationId:second.invocationId
    });
    setup.repository.budget.recordBudgetUsage({
      projectId:setup.projectId,callId:second.id,reportId:'progress',sequence:1,
      kind:'cumulative',final:false,coverage:'exclusive',trustedSource:'trusted_probe',
      values:{ tokens:10,cost_micros:0,wall_time_ms:0,turns:0 }
    });
    status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,80);
    assert.equal(status.layers.at(-1).resources.tokens.held,20);
    assert.equal(status.layers.at(-1).resources.tokens.available,0);
    assert.equal(status.events.filter(event => event.kind === 'warning'
      && event.limitVersion === 1 && event.threshold === 80).length,1);

    setup.repository.budget.recordBudgetUsage({
      projectId:setup.projectId,callId:second.id,reportId:'stopped-unknown',sequence:2,
      kind:'cumulative',final:true,coverage:'exclusive',trustedSource:'provider_stop',
      values:{ tokens:null,cost_micros:0,wall_time_ms:0,turns:0 }
    });
    status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,80);
    assert.equal(status.layers.at(-1).resources.tokens.held,20);
    assert.equal(status.layers.at(-1).resources.tokens.unknown,true);
    assert.throws(() => reserve('blocked-new',{ tokens:false }),{ code:'BUDGET_EXHAUSTED' });

    const beforeEvents = status.events.length;
    setup.repository.budget.recordBudgetUsage({
      projectId:setup.projectId,callId:second.id,reportId:'stopped-unknown',sequence:2,
      kind:'cumulative',final:true,coverage:'exclusive',trustedSource:'provider_stop',
      values:{ tokens:null,cost_micros:0,wall_time_ms:0,turns:0 }
    });
    status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.events.length,beforeEvents);

    setup.repository.budget.recordBudgetUsage({
      projectId:setup.projectId,callId:second.id,reportId:'final-bill',sequence:3,
      kind:'revision',revisionOf:'stopped-unknown',final:true,coverage:'exclusive',
      trustedSource:'provider_bill',values:{ tokens:30 }
    });
    status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,100);
    assert.equal(status.layers.at(-1).resources.tokens.held,0);
    assert.equal(status.events.filter(event => event.kind === 'warning').length,1);
    assert.equal(status.events.filter(event => event.kind === 'exhausted').length,1);

    setup.repository.budget.recordBudgetUsage({
      projectId:setup.projectId,callId:second.id,reportId:'overrun-bill',sequence:4,
      kind:'revision',revisionOf:'final-bill',final:true,coverage:'exclusive',
      trustedSource:'provider_bill',values:{ tokens:32 }
    });
    status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,102);
    assert.equal(status.layers.at(-1).resources.tokens.overage,2);
    assert.equal(status.events.filter(event => event.kind === 'overage').length,1);
  } finally { setup.cleanup(); }

  const zero = createRunFixture({
    name:'budget-zero',workstreams:current => [
      workstream(current,'A',{ budget:{ tokens:0,cost_micros:300,wall_time_seconds:30,turns:6 } })
    ],
    adapters:[createCountingAdapter({ execute:async () => { throw new Error('must not run'); } }).adapter]
  });
  try {
    const run = await prepareRun(zero,zero.taskA,'hard-zero');
    assert.throws(() => claimRun(zero,run.runId,'hard-zero'),{ code:'BUDGET_EXHAUSTED' });
    assert.equal(zero.repository.getAgentRun({
      projectId:zero.projectId,missionId:zero.mission.id,id:run.runId
    }).leaseGeneration,0);
  } finally { zero.cleanup(); }
  console.log('ok: B02/B03 80/100 thresholds, dedup, unknown hold, late bill and hard zero isolation');
}

function nativeSubagentPolicy() {
  return {
    schema_version:2,enabled:true,required:true,max_depth:1,max_concurrent:2,max_total:2,
    allow_writes:false,allow_parallel_writes:false,model_override:null,
    event_visibility:'aggregate',tools:['read_file'],
    budget:{ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 }
  };
}

async function subagentLedgerCase() {
  let observations = null;
  const { adapter,counter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const seen = {};
      seen.initial = ctx.subagents.remaining().tokens;
      ctx.subagents.useParentBudget({ tokens:30,cost_micros:30,wall_time_seconds:3,turns:1 });
      seen.afterParent = ctx.subagents.remaining().tokens;
      const first = ctx.subagents.reserve({ childId:'child-a',
        budget:{ tokens:40,cost_micros:40,wall_time_seconds:4,turns:1 } });
      try {
        ctx.subagents.reserve({ childId:'child-b',
          budget:{ tokens:40,cost_micros:40,wall_time_seconds:4,turns:1 } });
        seen.second40 = 'allowed';
      } catch (error) { seen.second40 = error.code; }
      const second = ctx.subagents.reserve({ childId:'child-b',
        budget:{ tokens:30,cost_micros:30,wall_time_seconds:3,turns:1 } });
      const a1 = ctx.subagents.finish('child-a',{ actual:{
        tokens:40,cost_micros:40,wall_time_seconds:4,turns:1
      } });
      const a2 = ctx.subagents.finish('child-a',{ actual:{
        tokens:40,cost_micros:40,wall_time_seconds:4,turns:1
      } });
      ctx.subagents.finish('child-b',{ actual:{
        tokens:30,cost_micros:30,wall_time_seconds:3,turns:1
      } });
      seen.duplicate = a2.duplicate === true;
      seen.remaining = ctx.subagents.remaining().tokens;
      observations = seen;
      return exitedResult(ctx.runId,session,{
        usage:{ tokens:100,cost_micros:100,wall_time_seconds:10,turns:3 }
      });
    }
  });
  const setup = createRunFixture({
    name:'budget-subagent',adapters:[adapter],
    workerRequirements:{ native_subagents:'supported' },
    workerSubagentPolicy:nativeSubagentPolicy(),
    workerBudget:baseBudget({ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 }),
    missionBudget:{ tokens:1000,cost_micros:1000,wall_time_seconds:100,turns:20 },
    workstreams:current => [workstream(current,'A',{
      runtime_requirements:{ native_subagents:'supported' },
      budget:{ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 }
    })]
  });
  try {
    const run = await prepareRun(setup,setup.taskA,'subagent');
    const claimed = claimRun(setup,run.runId,'subagent');
    const result = await setup.launcher.launch(worker(setup,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,idempotencyKey:'launch-subagent'
    });
    assert.equal(counter.calls,1);
    assert.equal(result.runState,'blocked');
    assert.deepEqual(observations,{
      initial:100,afterParent:70,second40:'BUDGET_EXHAUSTED',
      duplicate:true,remaining:0
    });
    const status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    const workstreamView = status.layers.at(-1);
    assert.equal(workstreamView.resources.tokens.confirmed,100);
    assert.equal(workstreamView.resources.cost_micros.confirmed,100);
    assert.equal(workstreamView.resources.wall_time_ms.confirmed,10000);
    const childCalls = status.calls.filter(call => call.kind === 'subagent');
    assert.equal(childCalls.length,2);
    assert.ok(childCalls.every(call => call.parentCallId === status.calls.find(
      item => item.kind === 'execution'
    ).id));
  } finally { setup.cleanup(); }

  let failedObservations = null;
  const failedPolicy = nativeSubagentPolicy();
  failedPolicy.max_concurrent = 1;
  const failedAdapter = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const used = { tokens:50,cost_micros:50,wall_time_seconds:5,turns:1 };
      ctx.subagents.reserve({ childId:'failed-child',budget:{
        tokens:50,cost_micros:50,wall_time_seconds:5,turns:2
      } });
      ctx.subagents.finish('failed-child',{ actual:used,failed:true });
      const duplicate = ctx.subagents.finish('failed-child',{ actual:used,failed:true });
      const afterDuplicate = ctx.subagents.remaining().tokens;
      let sixty = null;
      try {
        ctx.subagents.reserve({ childId:'too-large',budget:{
          tokens:60,cost_micros:60,wall_time_seconds:5,turns:2
        } });
      } catch (error) { sixty = error.code; }
      const legal = ctx.subagents.reserve({ childId:'legal-fifty',budget:{
        tokens:50,cost_micros:50,wall_time_seconds:5,turns:2
      } });
      ctx.subagents.finish('legal-fifty',{ actual:{
        tokens:0,cost_micros:0,wall_time_seconds:0,turns:0
      } });
      failedObservations = {
        duplicate:duplicate.duplicate === true,afterDuplicate,sixty,legal:Boolean(legal),
        remaining:ctx.subagents.remaining().tokens
      };
      return exitedResult(ctx.runId,session,{
        usage:{ tokens:50,cost_micros:50,wall_time_seconds:5,turns:1 }
      });
    }
  });
  const failedSetup = createRunFixture({
    name:'budget-subagent-redelivery',adapters:[failedAdapter.adapter],
    workerRequirements:{ native_subagents:'supported' },
    workerSubagentPolicy:failedPolicy,
    workerBudget:baseBudget({ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 }),
    workstreams:current => [workstream(current,'A',{
      runtime_requirements:{ native_subagents:'supported' },
      budget:{ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 }
    })]
  });
  try {
    const run = await prepareRun(failedSetup,failedSetup.taskA,'subagent-redelivery');
    const claimed = claimRun(failedSetup,run.runId,'subagent-redelivery');
    await failedSetup.launcher.launch(worker(failedSetup,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-subagent-redelivery'
    });
    assert.deepEqual(failedObservations,{
      duplicate:true,afterDuplicate:50,sixty:'BUDGET_EXHAUSTED',legal:true,remaining:50
    });
    const status = failedSetup.repository.getBudgetStatus({
      projectId:failedSetup.projectId,missionId:failedSetup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,50);
  } finally { failedSetup.cleanup(); }
  console.log('ok: B06 parent self usage + children 40/40 block, 40/30 legal, conservation and dedup');
}

function concurrentReservations(entries) {
  const workers = entries.map(entry => new Worker(new URL(import.meta.url),{ workerData:entry }));
  return new Promise((resolve,reject) => {
    const results = new Array(workers.length);
    let ready = 0;
    let complete = 0;
    const timer = setTimeout(() => reject(new Error('budget worker barrier timeout')),10000);
    const finish = (error=null) => {
      clearTimeout(timer);
      if (error) reject(error); else resolve(results);
    };
    for (const [index,thread] of workers.entries()) {
      thread.on('message',message => {
        if (message?.type === 'ready') {
          ready += 1;
          if (ready === workers.length) for (const item of workers)
            item.postMessage({ type:'go' });
        } else if (message?.type === 'result') {
          results[index] = message; complete += 1;
          if (complete === workers.length) finish();
        }
      });
      thread.once('error',finish);
    }
  }).finally(async () => {
    await Promise.all(workers.map(thread => thread.terminate()));
  });
}

async function concurrentBudgetCase() {
  const results = [];
  for (const [label,budget] of [['fixed80',80],['split50',50]]) {
    const directory = path.join(TEMP,`race-${label}`);
    rmSync(directory,{ recursive:true,force:true }); mkdirSync(directory,{ recursive:true });
    const file = path.join(directory,'race.db');
    const setup = createRunFixture({
      name:`budget-race-${label}`,directory,databaseFile:file,
      missionBudget:{ tokens:budget * 2,cost_micros:1000,wall_time_seconds:100,turns:20 },
      workstreams:current => ['A','B'].map(key => workstream(current,key,{
        budget:{ tokens:budget,cost_micros:500,wall_time_seconds:10,turns:4 }
      }))
    });
    try {
      setup.governance.initializeBudgetLimit(setup.context,{
        scopeKind:'project',resource:'tokens',targetValue:100,reason:'race project budget'
      });
      const runs = [];
      for (const [index,task] of [setup.taskA,setup.taskB].entries()) {
        const run = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
          missionId:setup.mission.id,taskId:task.id,idempotencyKey:`race-create-${label}-${index}`
        });
        runs.push(run.runId);
      }
      const now = setup.clock().toISOString();
      setup.database.close();
      const settled = await concurrentReservations(runs.map((runId,index) => ({
        file,projectId:setup.projectId,missionId:setup.mission.id,runId,
        invocationId:`race-call-${label}-${index}`,now,identity:setup.identity,
        fixedTokens:label === 'fixed80'
      })));
      const successes = settled.filter(item => item.ok === true).length;
      assert.equal(successes,label === 'fixed80' ? 1 : 2,label);
      assert.equal(settled.filter(item => !item.ok
        && item.code === 'BUDGET_EXHAUSTED').length,label === 'fixed80' ? 1 : 0,label);
      results.push([label,settled.map(item => item.ok ? 'reserved' : item.code)]);
    } finally { setup.cleanup(); }
  }
  console.log('ok: B04 independent SQLite connections serialize fixed 80/80 and allow 50/50',JSON.stringify(results));
}

async function timeBoundaryCase() {
  const observations = [];
  const cases = [
    { elapsed:999,paused:false,allowed:true },
    { elapsed:1000,paused:false,allowed:false },
    { elapsed:1001,paused:false,allowed:false },
    { elapsed:5000,paused:true,allowed:true },
    { elapsed:1000,paused:true,allowed:false,timeoutSeconds:1,
      expectedError:'RUN_TIMEOUT' }
  ];
  for (const item of cases) {
    let entered;
    const enteredPromise = new Promise(resolve => { entered = resolve; });
    let acknowledgement = null;
    let ackCalls = 0;
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        await ctx.onStarted({ runtimeSessionId:session,processId:null });
        entered();
        const answer = await ctx.requestInput({
          requestKey:'answer',reason:'wait',title:'Continue',
          question:'Continue?',options:['yes','no'],
          expiresAt:'2099-01-01T00:00:00.000Z',
          ...(item.paused ? { pauseEvidence:{
            reliablePause:true,noResourceUse:true,source:'trusted_pause'
          } } : {})
        });
        ackCalls += 1;
        acknowledgement = await ctx.acknowledgeInput({
          decisionId:answer.decisionId,deliveryId:answer.deliveryId
        });
        return exitedResult(ctx.runId,session,{
          usage:{ tokens:1,cost_micros:1,wall_time_seconds:0,turns:1 }
        });
      }
    });
    const setup = createRunFixture({
      name:`budget-time-${item.elapsed}-${item.paused}`,
      adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:item.timeoutSeconds ?? 10 }),
      workstreams:current => [workstream(current,'A',{
        budget:{ tokens:300,cost_micros:300,wall_time_seconds:1,turns:6 }
      })]
    });
    try {
      const run = await prepareRun(setup,setup.taskA,`time-${item.elapsed}`);
      const claimed = claimRun(setup,run.runId,`time-${item.elapsed}`);
      const launchPromise = setup.launcher.launch(worker(setup,'launch'),{
        runId:run.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-time-${item.elapsed}`
      });
      await enteredPromise;
      const state = setup.lifecycle.status(manager(setup,'status'),{
        missionId:setup.mission.id,runId:run.runId
      });
      const decisionId = state.pendingInputDecisionIds[0];
      setup.setNow(new Date(Date.parse('2026-12-27T08:00:00.000Z') + item.elapsed)
        .toISOString());
      setup.governance.resolveHumanDecision(setup.context,{
        missionId:setup.mission.id,runId:run.runId,decisionId,
        outcome:'approved',resolution:{ answer:{ value:'yes' } },idempotencyKey:'answer'
      });
      let deliverError = null;
      try {
        await setup.lifecycle.deliverInput(worker(setup,'input'),{
          missionId:setup.mission.id,runId:run.runId,
          expectedGeneration:claimed.generation,decisionId,deliveryId:'delivery-1',
          idempotencyKey:`deliver-${item.elapsed}`
        });
      } catch (error) { deliverError = error.code; }
      if (item.allowed) {
        assert.equal(deliverError,null);
        const launched = await launchPromise;
        assert.equal(launched.runState,'blocked');
        assert.equal(ackCalls,1);
        assert.equal(acknowledgement.resumed,true);
      } else {
        assert.equal(deliverError,item.expectedError || 'BUDGET_TIME_EXHAUSTED');
        assert.equal(ackCalls,0);
        await setup.launcher.cancel(manager(setup,'cancel'),{
          runId:run.runId,expectedGeneration:claimed.generation,
          idempotencyKey:`cancel-${item.elapsed}`
        });
        await launchPromise;
      }
      observations.push([item.elapsed,item.paused,deliverError,ackCalls]);
    } finally { setup.cleanup(); }
  }
  for (const kind of ['wall_time','execution_timeout']) {
    let stopSignalled = false;
    let started;
    const startedPromise = new Promise(resolve => { started = resolve; });
    const stopAdapter = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        await ctx.onStarted({ runtimeSessionId:session,processId:null });
        started();
        await new Promise(resolve => {
          if (ctx.signal.aborted) resolve();
          else ctx.signal.addEventListener('abort',resolve,{ once:true });
        });
        stopSignalled = ctx.signal.aborted;
        return exitedResult(ctx.runId,session,{
          processStatus:'cancelled',
          usage:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 }
        });
      }
    });
    const stopped = createRunFixture({
      name:`budget-active-${kind}-stop`,adapters:[stopAdapter.adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:kind === 'wall_time' ? 10 : 1 }),
      workstreams:current => [workstream(current,'A',{
        budget:{ tokens:300,cost_micros:300,
          wall_time_seconds:kind === 'wall_time' ? 1 : 30,turns:6 }
      })]
    });
    try {
      const run = await prepareRun(stopped,stopped.taskA,`active-${kind}-stop`);
      const claimed = claimRun(stopped,run.runId,`active-${kind}-stop`);
      const launchPromise = stopped.launcher.launch(worker(stopped,'launch'),{
        runId:run.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-active-${kind}-stop`
      });
      await startedPromise;
      stopped.setNow(new Date(Date.parse('2026-12-27T08:00:00.000Z') + 1000).toISOString());
      const scheduler = createMissionScheduler({
        repository:stopped.repository,lifecycle:stopped.lifecycle,
        launcher:stopped.launcher,clock:stopped.clock
      });
      const scan = await scheduler.scanOnce();
      await scheduler.waitForIdle();
      const result = await launchPromise;
      assert.equal(stopSignalled,true);
      assert.equal(result.runState,'cancelled');
      const stopIntent = stopped.repository.budget.listBudgetStops({
        projectId:stopped.projectId
      }).find(value => value.runId === run.runId);
      assert.equal(stopIntent.state,'confirmed');
      assert.equal(stopIntent.attempts,1);
      assert.equal(stopIntent.reasons[0].code,kind === 'wall_time'
        ? 'budget_time_exhausted' : 'execution_timeout');
      assert.ok(scan.waiting.some(value => value.action === 'budget_time_exhausted'));
      observations.push([kind,result.runState,stopIntent.state,stopIntent.attempts]);
    } finally { stopped.cleanup(); }
  }
  console.log('ok: B05 wall-time 999/1000/1001 boundaries and proven pause',JSON.stringify(observations));
}

async function verificationRoundCase() {
  const gate = Promise.withResolvers();
  let verifierCalls = 0;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const baseVerifier = deterministicVerifier();
  const verifier = {
    id:'gated-verifier',
    async verify(context) {
      verifierCalls += 1;
      entered();
      await gate.promise;
      return baseVerifier.verify(context);
    }
  };
  const { adapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','verified',`artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      return exitedResult(ctx.runId,session,{
        usage:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 }
      });
    }
  });
  const setup = createRunFixture({
    name:'budget-verification',adapters:[adapter],verifier,
    workstreams:current => [workstream(current,'A')]
  });
  try {
    const run = await prepareRun(setup,setup.taskA,'verification');
    const claimed = claimRun(setup,run.runId,'verification');
    await setup.launcher.launch(worker(setup,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,idempotencyKey:'launch-verification'
    });
    const manual = setup.lifecycle.verifyRun(manager(setup,'verify-run'),{
      missionId:setup.mission.id,runId:run.runId,
      expectedGeneration:claimed.generation,expectedAttempt:1,
      verificationId:'manual-round',idempotencyKey:'manual-round'
    });
    await enteredPromise;
    const scheduler = createMissionScheduler({
      repository:setup.repository,lifecycle:setup.lifecycle,launcher:setup.launcher,
      clock:setup.clock
    });
    const scan = await scheduler.scanOnce();
    await scheduler.waitForIdle();
    assert.equal(verifierCalls,1);
    assert.equal(scan.errors.length,0);
    assert.ok(scan.waiting.some(item => item.code === 'RUN_VERIFICATION_IN_PROGRESS'));
    gate.resolve();
    const result = await manual;
    assert.equal(result.outcome,'passed');
    assert.equal(verifierCalls,1);
    const replay = await setup.lifecycle.verifyRun(manager(setup,'verify-run'),{
      missionId:setup.mission.id,runId:run.runId,
      expectedGeneration:claimed.generation,expectedAttempt:1,
      verificationId:'manual-round',idempotencyKey:'manual-round'
    });
    assert.equal(replay.replayed,true);
    assert.equal(verifierCalls,1);
  } finally { setup.cleanup(); }

  let costlyCalls = 0;
  const costlyVerifier = {
    id:'costly-verifier',budget:{
      costly:true,
      contract:{ schema_version:2,tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 },
      capability:{ budgetEnforcement:true }
    },
    async verify(context) { costlyCalls += 1; return deterministicVerifier().verify(context); }
  };
  const { adapter:costAdapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => exitedResult(ctx.runId,session,{
      usage:{ tokens:100,cost_micros:1,wall_time_seconds:1,turns:1 }
    })
  });
  const exhausted = createRunFixture({
    name:'budget-costly-verification',adapters:[costAdapter],verifier:costlyVerifier,
    missionBudget:{ tokens:100,cost_micros:1000,wall_time_seconds:100,turns:20 },
    workstreams:current => [workstream(current,'A',{
      budget:{ tokens:100,cost_micros:300,wall_time_seconds:30,turns:6 }
    })]
  });
  try {
    const run = await prepareRun(exhausted,exhausted.taskA,'costly-verification');
    const claimed = claimRun(exhausted,run.runId,'costly-verification');
    await exhausted.launcher.launch(worker(exhausted,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-costly-verification'
    });
    await assert.rejects(exhausted.lifecycle.verifyRun(manager(exhausted,'verify-run'),{
      missionId:exhausted.mission.id,runId:run.runId,
      expectedGeneration:claimed.generation,expectedAttempt:1,
      verificationId:'costly-v1',idempotencyKey:'costly-v1'
    }),{ code:'BUDGET_EXHAUSTED' });
    assert.equal(costlyCalls,0);
    assert.equal(exhausted.repository.getAgentRun({
      projectId:exhausted.projectId,missionId:exhausted.mission.id,id:run.runId
    }).state,'blocked');
  } finally { exhausted.cleanup(); }

  let awaitedVerifier;
  const awaitedStart = new Promise(resolve => { awaitedVerifier = resolve; });
  let signalObserved = false;
  const localVerifier = deterministicVerifier();
  const slowVerifier = {
    id:'slow-costly-verifier',budget:{
      costly:true,
      contract:{ schema_version:2,tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 },
      capability:{ budgetEnforcement:true }
    },
    async verify(context) {
      awaitedVerifier();
      await new Promise(resolve => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener('abort',resolve,{ once:true });
      });
      signalObserved = context.signal.aborted;
      return localVerifier.verify(context);
    }
  };
  const { adapter:slowAdapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','slow verified',`artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      return exitedResult(ctx.runId,session,{
        usage:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 }
      });
    }
  });
  const slow = createRunFixture({
    name:'budget-verification-stop',adapters:[slowAdapter],verifier:slowVerifier,
    workstreams:current => [workstream(current,'A')]
  });
  try {
    const run = await prepareRun(slow,slow.taskA,'verification-stop');
    const claimed = claimRun(slow,run.runId,'verification-stop');
    await slow.launcher.launch(worker(slow,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-verification-stop'
    });
    const verification = slow.lifecycle.verifyRun(manager(slow,'verify-run'),{
      missionId:slow.mission.id,runId:run.runId,
      expectedGeneration:claimed.generation,expectedAttempt:1,
      verificationId:'slow-v1',idempotencyKey:'slow-v1'
    });
    await awaitedStart;
    slow.setNow(new Date(Date.parse('2026-12-27T08:00:00.000Z') + 1000).toISOString());
    const scheduler = createMissionScheduler({
      repository:slow.repository,lifecycle:slow.lifecycle,
      launcher:slow.launcher,clock:slow.clock
    });
    const scan = await scheduler.scanOnce();
    await scheduler.waitForIdle();
    const result = await verification;
    assert.equal(signalObserved,true);
    assert.equal(result.outcome,'passed');
    const stop = slow.repository.budget.listBudgetStops({
      projectId:slow.projectId
    }).find(item => item.reasons[0]?.code === 'budget_time_exhausted');
    assert.equal(stop.state,'confirmed');
    assert.ok(scan.waiting.some(item => item.action === 'budget_time_exhausted'));
  } finally { slow.cleanup(); }
  console.log('ok: B07 manual/auto verification one execution right and costly verification budget gate');
}

async function adapterBoundaryAndLateResultCase() {
  for (const order of ['started','microtask']) {
    let called = 0;
    const controller = new AbortController();
    const api = createApiAdapter({
      identity:fixtureIdentity({ executorType:'api' }),
      requiresCredential:false,
      request:async () => { called += 1; return { processStatus:'cancelled' }; },
      decode:value => value
    });
    const result = await api.execute({
      runId:'abort-boundary',model:'fixture',credential:null,signal:controller.signal,
      timeoutSeconds:10,budget:{},permissionScope:{},
      onStarted:async () => {
        if (order === 'started') controller.abort();
        else queueMicrotask(() => queueMicrotask(() => controller.abort()));
      }
    });
    assert.equal(called,0,order);
    assert.equal(result.processStatus,'cancelled',order);
  }

  let triggerCancel = null;
  let lateDecodeCalls = 0;
  const apiIdentity = fixtureIdentity({ executorType:'api' });
  const rawApi = createApiAdapter({
    identity:apiIdentity,
    requiresCredential:false,
    request:async () => {
      setTimeout(() => { if (triggerCancel) void triggerCancel(); },20);
      await wait(400);
      return {
        processStatus:'cancelled',
        usage:{ tokens:9,cost_micros:7,wall_time_seconds:1,turns:1 }
      };
    },
    decode:value => { lateDecodeCalls += 1; return value; }
  });
  const adapter = {
    ...rawApi,
    enforcement:{
      workspaceContainment:true,environmentWhitelist:true,outputLimit:true,
      cancellation:true,commandPolicy:true,networkDenial:true,subagentBounds:true,
      budgetEnforcement:true
    }
  };
  const setup = createRunFixture({
    name:'budget-late-api',identity:apiIdentity,adapters:[adapter],
    workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:10 }),
    workstreams:current => [workstream(current,'A')]
  });
  try {
    const run = await prepareRun(setup,setup.taskA,'late-api');
    const claimed = claimRun(setup,run.runId,'late-api',60);
    triggerCancel = () => setup.launcher.cancel(manager(setup,'cancel'),{
      runId:run.runId,expectedGeneration:claimed.generation,idempotencyKey:'cancel-late-api'
    });
    const launched = await setup.launcher.launch(worker(setup,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,idempotencyKey:'launch-late-api'
    });
    assert.equal(launched.dispatchStatus,'uncertain');
    await wait(300);
    assert.equal(lateDecodeCalls,1);
    const status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    const call = status.calls.find(item => item.kind === 'execution');
    assert.equal(call.status,'settled');
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,9);
    assert.equal(status.layers.at(-1).resources.tokens.held,0);
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:run.runId
    }).state,'blocked');
  } finally { setup.cleanup(); }
  console.log('ok: B04/B05 pre-send abort stays outside transport and late trusted usage settles original call');
}

async function continuationCase() {
  const { adapter,counter } = createCountingAdapter({
    execute: async (ctx,{ session,calls }) => calls === 1
      ? exitedResult(ctx.runId,session,{
        processStatus:'crashed',exitCode:5,
        usage:{ tokens:100,cost_micros:1,wall_time_seconds:1,turns:1 },
        error:{ code:'RATE_LIMITED',message:'retryable',retryable:true }
      })
      : exitedResult(ctx.runId,session,{
        usage:{ tokens:10,cost_micros:1,wall_time_seconds:1,turns:1 }
      })
  });
  const setup = createRunFixture({
    name:'budget-continuation',adapters:[adapter],
    workerExecutionPolicy:baseExecutionPolicy({ max_retries:1,retry_backoff_seconds:0 }),
    workstreams:current => [workstream(current,'A')]
  });
  try {
    const adjust = (to,expected,key) => {
      const decision = setup.governance.beginBudgetAdjustment(setup.context,{
        missionId:setup.mission.id,scopeKind:'mission',scopeId:setup.mission.id,
        resource:'tokens',targetValue:to,expectedVersion:expected,reason:'quota change',
        idempotencyKey:`ask-${key}`
      }).decision;
      return setup.governance.resolveBudgetAdjustment(setup.context,{
        decisionId:decision.id,outcome:'approved',idempotencyKey:`approve-${key}`
      });
    };
    assert.equal(adjust(100,1,'down').version,2);
    const first = await prepareRun(setup,setup.taskA,'continue-first');
    const firstClaim = claimRun(setup,first.runId,'continue-first');
    const firstResult = await setup.launcher.launch(worker(setup,'launch'),{
      runId:first.runId,expectedGeneration:firstClaim.generation,
      idempotencyKey:'launch-continue-first'
    });
    assert.equal(firstResult.runState,'failed');
    assert.equal(adjust(150,2,'up').version,3);
    const retried = setup.lifecycle.retryRun(manager(setup,'retry-run'),{
      missionId:setup.mission.id,runId:first.runId,
      expectedGeneration:firstClaim.generation,expectedAttempt:1,idempotencyKey:'retry-continue'
    });
    const workspace = path.join(setup.root,'continue-second');
    mkdirSync(workspace,{ recursive:true });
    const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
      missionId:setup.mission.id,runId:retried.runId,expectedVersion:retried.version,
      worktreePath:workspace,branch:`fixture/${retried.runId}`,
      baseCommit:sha256(retried.runId).slice(0,40),idempotencyKey:'bind-continue-second'
    });
    setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
      missionId:setup.mission.id,runId:retried.runId,expectedVersion:bound.version,
      idempotencyKey:'enqueue-continue-second'
    });
    assert.throws(() => claimRun(setup,retried.runId,'continue-second-blocked'),{
      code:'BUDGET_CONTINUATION_REQUIRED'
    });
    const continuation = setup.governance.beginBudgetContinuation(setup.context,{
      missionId:setup.mission.id,runId:first.runId,reason:'quota raised, continue once',
      idempotencyKey:'continue-ask'
    }).decision;
    setup.governance.resolveBudgetContinuation(setup.context,{
      decisionId:continuation.id,outcome:'approved',idempotencyKey:'continue-approve'
    });
    const secondClaim = claimRun(setup,retried.runId,'continue-second-allowed');
    const secondResult = await setup.launcher.launch(worker(setup,'launch'),{
      runId:retried.runId,expectedGeneration:secondClaim.generation,
      idempotencyKey:'launch-continue-second'
    });
    assert.equal(secondResult.runState,'blocked');
    assert.deepEqual(counter.contexts.map(ctx => ctx.budget.tokens),[100,50]);
    const status = setup.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:retried.runId
    });
    assert.equal(status.layers.find(layer => layer.scopeKind === 'mission').resources.tokens.confirmed,110);
    assert.equal(status.blocks.length,0);
  } finally { setup.cleanup(); }
  console.log('ok: B03/B04 hard-limit continuation consumes once after quota change; no automatic retry');
}

async function interruptionRecoveryCase() {
  const directory = path.join(TEMP,'interruption');
  rmSync(directory,{ recursive:true,force:true }); mkdirSync(directory,{ recursive:true });
  const file = path.join(directory,'interruption.db');
  const setup = createRunFixture({
    name:'budget-interruption',directory,databaseFile:file,
    workstreams:current => [workstream(current,'A')]
  });
  const openRepository = async () => {
    const database = openLifecycleDatabase(file);
    return { database, repository:createRepository({
      database,clock:setup.clock,runtimeMatrix:setup.runtimeMatrix
    }) };
  };
  let handle = null;
  try {
    const run = await prepareRun(setup,setup.taskA,'interruption',{ enqueue:false });
    const policy = setup.repository.getRunExecutionPolicy({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    const requested = requestedLedgerBounds(policy.policy.budget);
    const reserve = (repository,invocationId) => repository.budget.reserveBudgetCall({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId,
      invocationId,kind:'preflight',requested,shrinkable:{},
      contract:policy.policy.budget,capability:{ budgetEnforcement:true }
    });
    const first = reserve(setup.repository,'interrupt-reserved');
    assert.equal(first.status,'reserved');
    setup.database.close();

    handle = await openRepository();
    let maintenance = handle.repository.budget.runBudgetMaintenance();
    assert.ok(maintenance.recoveredReservations.includes(first.id));
    let status = handle.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.calls.find(call => call.id === first.id).status,'released');

    const second = reserve(handle.repository,'interrupt-settlement');
    handle.repository.budget.admitBudgetCall({
      projectId:setup.projectId,callId:second.id,invocationId:second.invocationId
    });
    handle.database.exec(`CREATE TRIGGER inject_budget_commit
      BEFORE INSERT ON budget_usage_reports WHEN NEW.report_id='lost-once'
      BEGIN SELECT RAISE(ABORT,'injected_budget_commit'); END;`);
    assert.throws(() => handle.repository.budget.settleBudgetCall({
      projectId:setup.projectId,callId:second.id,reportId:'lost-once',sequence:1,
      kind:'cumulative',trustedSource:'trusted_probe',coverage:'exclusive',
      values:{ tokens:9,cost_micros:7,wall_time_ms:1000,turns:1,tool_calls:0 }
    }),/injected_budget_commit/);
    assert.equal(handle.repository.budget.getBudgetCall({
      projectId:setup.projectId,callId:second.id
    }).status,'admitted');
    assert.equal(handle.database.prepare(`SELECT count(*) n FROM budget_usage_reports
      WHERE call_id=?`).get(second.id).n,0);
    handle.database.exec('DROP TRIGGER inject_budget_commit');
    const committed = handle.repository.budget.settleBudgetCall({
      projectId:setup.projectId,callId:second.id,reportId:'lost-once',sequence:1,
      kind:'cumulative',trustedSource:'trusted_probe',coverage:'exclusive',
      values:{ tokens:9,cost_micros:7,wall_time_ms:1000,turns:1,tool_calls:0 }
    });
    assert.equal(committed.report.replayed,false);
    const duplicate = handle.repository.budget.settleBudgetCall({
      projectId:setup.projectId,callId:second.id,reportId:'lost-once',sequence:1,
      kind:'cumulative',trustedSource:'trusted_probe',coverage:'exclusive',
      values:{ tokens:9,cost_micros:7,wall_time_ms:1000,turns:1,tool_calls:0 }
    });
    assert.equal(duplicate.replayed,true);
    status = handle.repository.getBudgetStatus({
      projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
    });
    assert.equal(status.layers.at(-1).resources.tokens.confirmed,9);
    assert.equal(status.layers.at(-1).resources.tokens.held,0);

    const possibleSend = reserve(handle.repository,'interrupt-possible-send');
    handle.repository.budget.admitBudgetCall({
      projectId:setup.projectId,callId:possibleSend.id,
      invocationId:possibleSend.invocationId
    });
    handle.database.close(); handle = null;

    handle = await openRepository();
    maintenance = handle.repository.budget.runBudgetMaintenance();
    assert.equal(maintenance.recoveredReservations.includes(possibleSend.id),false);
    assert.equal(handle.repository.budget.getBudgetCall({
      projectId:setup.projectId,callId:possibleSend.id
    }).status,'admitted');
    setup.setNow(new Date(Date.parse('2026-12-27T08:00:00.000Z') + 31000).toISOString());
    maintenance = handle.repository.budget.runBudgetMaintenance();
    assert.ok(maintenance.dueCalls >= 1);
    assert.ok(handle.repository.budget.listBudgetStops({ projectId:setup.projectId })
      .some(item => item.callId === possibleSend.id));
    assert.equal(handle.repository.budget.getBudgetCall({
      projectId:setup.projectId,callId:possibleSend.id
    }).status,'admitted');
  } finally {
    try { handle?.database.close(); } catch { /* already closed */ }
    try { setup.database.close(); } catch { /* already closed */ }
    setup.cleanup();
  }
  console.log('ok: B08 file-SQLite reopen releases unadmitted holds, keeps possible-send holds, retries settlement once');
}

async function preflightBillingCase() {
  const executeContract = alternativeBudget({ tokens:20,wallSeconds:30,turns:4 });
  const preflightContract = alternativeBudget({ tokens:10,wallSeconds:5,turns:1 });
  for (const projectLimit of [20,5]) {
    let preflightCalls = 0;
    const { adapter,counter } = createCountingAdapter({
      execute: async (ctx,{ session }) => exitedResult(ctx.runId,session,{
        usage:{ tokens:5,cost_micros:null,wall_time_seconds:1,turns:1 }
      })
    });
    adapter.enforcement.budgetEnforcement = false;
    adapter.enforcement.budgetCapabilities = fullCapability({ cost:false });
    adapter.preflightBilling = {
      costly:true, contract:preflightContract, capability:fullCapability({ cost:false }),
      shrinkable:{ tokens:false,wall_time_ms:false,turns:false }
    };
    adapter.preflight = async () => {
      preflightCalls += 1;
      return { usage:{ tokens:3,cost_micros:null,wall_time_seconds:1,turns:1 } };
    };
    const setup = createRunFixture({
      name:`budget-preflight-${projectLimit}`,adapters:[adapter],
      workerBudget:executeContract,missionBudget:executeContract,
      workstreams:current => [workstream(current,'A',{ budget:executeContract })]
    });
    try {
      setup.governance.initializeBudgetLimit(setup.context,{
        scopeKind:'project',resource:'tokens',targetValue:projectLimit,
        reason:'preflight project cap'
      });
      const run = await prepareRun(setup,setup.taskA,`preflight-${projectLimit}`);
      const claimed = claimRun(setup,run.runId,`preflight-${projectLimit}`);
      if (projectLimit === 5) {
        await assert.rejects(setup.launcher.launch(worker(setup,'launch'),{
          runId:run.runId,expectedGeneration:claimed.generation,
          idempotencyKey:'launch-preflight-denied'
        }),{ code:'BUDGET_EXHAUSTED' });
        assert.equal(preflightCalls,0);
        assert.equal(counter.calls,0);
        assert.equal(setup.repository.budget.listBudgetStops({
          projectId:setup.projectId
        }).length,0);
      } else {
        await setup.launcher.launch(worker(setup,'launch'),{
          runId:run.runId,expectedGeneration:claimed.generation,
          idempotencyKey:'launch-preflight-allowed'
        });
        assert.equal(preflightCalls,1);
        assert.equal(counter.calls,1);
        assert.equal(counter.contexts[0].budget.resources.tokens.limit,17);
        const status = setup.repository.getBudgetStatus({
          projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
        });
        assert.equal(status.layers.at(-1).resources.tokens.confirmed,8);
        assert.equal(status.layers.at(-1).resources.tokens.held,0);
      }
    } finally { setup.cleanup(); }
  }
  console.log('ok: B04 costly preflight bounded/reserved before call, denied below minimum, deducted once');
}

async function costlyPreflightStopCase() {
  const executeContract = alternativeBudget({ tokens:20,wallSeconds:30,turns:4 });
  const preflightContract = alternativeBudget({ tokens:10,wallSeconds:5,turns:1 });
  let releasePreflight = null;
  let enteredPreflight = null;
  const entered = new Promise(resolve => { enteredPreflight = resolve; });
  let preflightSignal = null;
  let abortedObserved = false;
  const { adapter, counter } = createCountingAdapter({
    execute: async (ctx,{ session }) => exitedResult(ctx.runId,session,{
      usage:{ tokens:5,cost_micros:null,wall_time_seconds:1,turns:1 }
    })
  });
  adapter.enforcement.budgetEnforcement = false;
  adapter.enforcement.budgetCapabilities = fullCapability({ cost:false });
  adapter.preflightBilling = {
    costly:true, contract:preflightContract, capability:fullCapability({ cost:false }),
    shrinkable:{ tokens:false,wall_time_ms:false,turns:false }
  };
  adapter.preflight = async context => {
    preflightSignal = context.signal ?? null;
    enteredPreflight();
    await new Promise(resolve => {
      releasePreflight = resolve;
      if (context.signal?.aborted) resolve();
      else context.signal?.addEventListener('abort',resolve,{ once:true });
    });
    abortedObserved = context.signal?.aborted === true;
    return { usage:{ tokens:3,cost_micros:null,wall_time_seconds:1,turns:1 } };
  };
  const setup = createRunFixture({
    name:'budget-preflight-stop', adapters:[adapter],
    workerBudget:executeContract, missionBudget:executeContract,
    workstreams:current => [workstream(current,'A',{ budget:executeContract })]
  });
  let launchPromise = null;
  try {
    setup.governance.initializeBudgetLimit(setup.context,{
      scopeKind:'project',resource:'tokens',targetValue:25,
      reason:'preflight stop project cap'
    });
    const run = await prepareRun(setup,setup.taskA,'preflight-stop');
    const claimed = claimRun(setup,run.runId,'preflight-stop');
    launchPromise = setup.launcher.launch(worker(setup,'launch'),{
      runId:run.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-preflight-stop'
    });
    await entered;
    assert.ok(preflightSignal,
      'costly preflight must receive a budget-stop abort signal');
    setup.setNow(new Date(Date.parse('2026-12-27T08:00:00.000Z') + 5000).toISOString());
    const scheduler = createMissionScheduler({
      repository:setup.repository,lifecycle:setup.lifecycle,
      launcher:setup.launcher,clock:setup.clock
    });
    const scan = await scheduler.scanOnce();
    await scheduler.waitForIdle();
    await assert.rejects(launchPromise,{ code:'BUDGET_CONTINUATION_REQUIRED' });
    assert.equal(abortedObserved,true);
    assert.equal(counter.calls,0);
    const stop = setup.repository.budget.listBudgetStops({
      projectId:setup.projectId
    }).find(item => item.callKind === 'preflight');
    assert.equal(stop.state,'confirmed');
    assert.equal(stop.attempts,1);
    assert.ok(scan.waiting.some(item => item.action === 'budget_time_exhausted'));
  } finally {
    releasePreflight?.();
    if (launchPromise) await launchPromise.catch(() => {});
    setup.cleanup();
  }
  console.log('ok: B05 costly preflight stops at budget deadline and acknowledges once');
}

async function main() {
  rmSync(TEMP,{ recursive:true,force:true }); mkdirSync(TEMP,{ recursive:true });
  try {
    await contractAndLedgerCase();
    await adjustmentGovernanceCase();
    await retryAuthorizationCase();
    await alternativeModeAndCapabilityCase();
    await warningHoldAndOverrunCase();
    await subagentLedgerCase();
    await concurrentBudgetCase();
    await timeBoundaryCase();
    await verificationRoundCase();
    await adapterBoundaryAndLateResultCase();
    await continuationCase();
    await interruptionRecoveryCase();
    await preflightBillingCase();
    await costlyPreflightStopCase();
    console.log('Mission layered budget tests passed');
  } finally {
    rmSync(TEMP,{ recursive:true,force:true });
  }
}

if (isMainThread) await main();
else await workerMain();
