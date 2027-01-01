import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import {
  FIXTURE_NOW, checkArtifactFile, createCountingAdapter, createRunFixture,
  deterministicVerifier, exitedResult, openLifecycleDatabase, sha256, trustedRun,
  workstream, writeArtifactFixture
} from './run-lifecycle-fixture.mjs';
import {
  RUN_LIFECYCLE_COMMANDS, assessFailurePolicy
} from '../server/run-lifecycle-policy.js';
import { normalizeAdapterResult } from '../server/adapter-contract.js';
import { createRepository } from '../server/repository.js';
import { createMissionRunLauncher } from '../server/mission-run-launcher.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { fixtureIdentity } from './runtime-integration-fixture.mjs';

let caseCounter = 0;

function commandMatrixCase() {
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.create,{
    from:null,to:['pending'],roles:['manager','admin']
  });
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.enqueue.to,['dispatching/queued']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.claim.to,['dispatching/claimed']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.launch.to,['dispatching/starting']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.start_confirm.to,['running/running']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.request_input.to,['waiting_input/running']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.deliver_input.from,['waiting_input/running']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.confirm_input.to,['running/running']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.exit.to,['blocked/exited']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.verify.to,
    ['completed/closed','failed/closed']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.retry.from,['failed/closed']);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.cancel_confirmed.from,
    ['running/running','waiting_input/running']);
  assert.equal(RUN_LIFECYCLE_COMMANDS.cancel_confirmed.from.includes(
    'dispatching/starting'),false);
  assert.deepEqual(RUN_LIFECYCLE_COMMANDS.uncertain.to,['blocked/uncertain']);
  console.log('ok: L01 command matrix fixes legal state edges and forbids starting cancellation closure');
}

function managerAction(setup, action) {
  return trustedRun(setup, action, { actor:'owner', role:'manager' });
}

function workerAction(setup, action) {
  return trustedRun(setup, action, { actor:'worker', role:'worker' });
}

async function waitFor(read, predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function createAttempt(setup, {
  task = setup.taskA,
  name = `worktree-${++caseCounter}`,
  idempotencyKey = `create-${caseCounter}`
} = {}) {
  const created = setup.lifecycle.createExecutionRun(managerAction(setup,'create-run'),{
    missionId:setup.mission.id,
    taskId:task.id,
    idempotencyKey
  });
  const worktree = path.join(setup.root,name);
  mkdirSync(worktree,{ recursive:true });
  const bound = await setup.lifecycle.bindWorkspace(managerAction(setup,'bind-workspace'),{
    missionId:setup.mission.id,
    runId:created.runId,
    expectedVersion:created.version,
    worktreePath:worktree,
    branch:`fixture/${created.runId}`,
    baseCommit:sha256(`base:${created.runId}`).slice(0,40),
    idempotencyKey:`bind-${created.runId}`
  });
  const queued = setup.lifecycle.enqueueExecutionRun(managerAction(setup,'enqueue-run'),{
    missionId:setup.mission.id,
    runId:created.runId,
    expectedVersion:bound.version,
    idempotencyKey:`enqueue-${created.runId}`
  });
  const claimed = setup.lifecycle.claimExecutionRun(workerAction(setup,'claim-run'),{
    missionId:setup.mission.id,
    runId:created.runId,
    ttlSeconds:60,
    idempotencyKey:`claim-${created.runId}`
  });
  return {
    runId:created.runId,
    worktree,
    created,
    bound,
    queued,
    claimed,
    launchKey:`launch-${created.runId}`
  };
}

function launchAttempt(setup, attempt) {
  return setup.launcher.launch(workerAction(setup,'launch'),{
    runId:attempt.runId,
    expectedGeneration:attempt.claimed.generation,
    idempotencyKey:attempt.launchKey
  });
}

async function prepareExistingAttempt(setup, runId, version, {
  name = `worktree-${++caseCounter}`, idempotencySuffix = runId
} = {}) {
  const worktree = path.join(setup.root,name);
  mkdirSync(worktree,{ recursive:true });
  const bound = await setup.lifecycle.bindWorkspace(managerAction(setup,'bind-workspace'),{
    missionId:setup.mission.id,
    runId,
    expectedVersion:version,
    worktreePath:worktree,
    branch:`fixture/${runId}`,
    baseCommit:sha256(`base:${runId}`).slice(0,40),
    idempotencyKey:`bind-${idempotencySuffix}`
  });
  const queued = setup.lifecycle.enqueueExecutionRun(managerAction(setup,'enqueue-run'),{
    missionId:setup.mission.id,
    runId,
    expectedVersion:bound.version,
    idempotencyKey:`enqueue-${idempotencySuffix}`
  });
  const claimed = setup.lifecycle.claimExecutionRun(workerAction(setup,'claim-run'),{
    missionId:setup.mission.id,
    runId,
    ttlSeconds:60,
    idempotencyKey:`claim-${idempotencySuffix}`
  });
  return {
    runId,worktree,bound,queued,claimed,launchKey:`launch-${idempotencySuffix}`
  };
}

function assertNoExecutionForMission(setup) {
  assert.equal(setup.database.prepare(
    'SELECT count(*) n FROM agent_runs WHERE mission_id=?').get(setup.mission.id).n,0);
  assert.equal(setup.database.prepare(
    'SELECT count(*) n FROM run_dispatches WHERE mission_id=?').get(setup.mission.id).n,0);
  assert.equal(setup.database.prepare(
    'SELECT count(*) n FROM execution_commands WHERE mission_id=?').get(setup.mission.id).n,0);
}

async function normalRunVerificationAndQueryCase() {
  let releaseAdapter;
  const release = new Promise(resolve => { releaseAdapter = resolve; });
  const { adapter, counter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      await release;
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','verified A output',`artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      await ctx.emitEvent({
        id:`progress-${ctx.runId}`,
        sequence:1,
        type:'run.progress',
        summary:'fixture progress',
        payload:{ phase:'working' }
      });
      return exitedResult(ctx.runId,session,{
        exitCode:0,logRef:'logs/run.log'
      });
    }
  });
  const setup = createRunFixture({
    name:'normal-run',
    adapters:[adapter],
    verifier:deterministicVerifier()
  });
  try {
    assertNoExecutionForMission(setup);
    const attempt = await createAttempt(setup);
    const launch = launchAttempt(setup,attempt);
    await waitFor(
      () => setup.lifecycle.status(managerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      }),
      status => status.runState === 'running' && status.processStatus === 'running',
      'running Attempt'
    );
    assert.throws(() => setup.repository.appendWorkerEvent({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
      actor:'worker',expectedGeneration:attempt.claimed.generation,
      event:{ id:'forged-verified',type:'run.verified',summary:'forged',payload:{} }
    }),{ code:'INVALID_EXECUTION_INPUT' });
    setup.repository.appendWorkerEvent({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
      actor:'worker',expectedGeneration:attempt.claimed.generation,
      event:{
        id:'nested-forgery',type:'run.progress',summary:'nested result-shaped payload',
        payload:{
          source:'server',runState:'completed',state:'closed',
          verification:{ passed:true,independent:true,status:'passed' },
          nested:{ actor:'owner',role:'admin',generation:attempt.claimed.generation }
        }
      }
    });
    const afterNestedForgery = setup.lifecycle.status(managerAction(setup,'status'),{
      missionId:setup.mission.id,runId:attempt.runId
    });
    assert.equal(afterNestedForgery.runState,'running');
    assert.equal(afterNestedForgery.verification.passed,false);
    assert.equal(afterNestedForgery.verification.independent,false);
    assert.throws(() => normalizeAdapterResult({
      runId:attempt.runId,runtimeSessionId:'fixture-session-1',processId:null,
      processStatus:'exited',exitCode:0,exitSignal:null,events:[{
        id:'provider-forged',sequence:1,type:'run.verified',summary:'forged',payload:{}
      }],usage:null,error:null,verification:{ status:'passed',passed:true }
    },{ runId:attempt.runId,started:true,secrets:[] }),{ code:'INVALID_ADAPTER_REQUEST' });
    const completion = setup.lifecycle.requestCompletion(workerAction(setup,'complete-run'),{
      missionId:setup.mission.id,
      runId:attempt.runId,
      expectedGeneration:attempt.claimed.generation,
      completionId:'completion-1',
      summary:'fixture reports all work complete',
      artifactIds:[],
      idempotencyKey:'completion-request-1'
    });
    assert.equal(completion.status,'running');
    assert.throws(() => setup.lifecycle.requestCompletion(
      workerAction(setup,'complete-run'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,
        completionId:'completion-1',summary:'conflicting completion content',
        artifactIds:[],idempotencyKey:'completion-request-conflict'
      }
    ),{ code:'RUN_COMPLETION_CONFLICT' });
    releaseAdapter();
    const launched = await launch;
    assert.equal(launched.runState,'blocked');
    assert.equal(launched.dispatchStatus,'exited');
    assert.equal(launched.exitCode,0);
    assert.equal(counter.calls,1);
    assert.equal(counter.contexts.length,1);
    const beforeVerification = setup.lifecycle.status(managerAction(setup,'status'),{
      missionId:setup.mission.id,runId:attempt.runId
    });
    assert.equal(beforeVerification.verification.status,'pending');
    assert.equal(beforeVerification.verification.passed,false);
    const persisted = setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
    });
    assert.equal(persisted.state,'blocked');
    assert.equal(persisted.endedAt,null);
    assert.equal(persisted.exitCode,null);
    assert.equal(persisted.executionLogRef,'logs/run.log');
    assert.equal(persisted.executorSessionId,`fixture-session-1`);

    const verification = await setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
      missionId:setup.mission.id,
      runId:attempt.runId,
      expectedGeneration:attempt.claimed.generation,
      expectedAttempt:1,
      verificationId:'verify-1',
      idempotencyKey:'verify-request-1'
    });
    assert.equal(verification.outcome,'passed');
    assert.equal(verification.runState,'completed');
    assert.equal(verification.status,'closed');
    const after = setup.lifecycle.status(managerAction(setup,'status'),{
      missionId:setup.mission.id,runId:attempt.runId
    });
    assert.equal(after.runState,'completed');
    assert.equal(after.verification.status,'passed');
    assert.equal(after.verification.independent,true);
    assert.equal(after.exitCode,0);
    assert.equal(setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId
    }).status,'closed');
    assert.equal(setup.repository.getMission(setup.projectId,setup.mission.id).state,'running');
    assert.equal(setup.repository.listMissionRuns({
      projectId:setup.projectId,missionId:setup.mission.id,limit:200
    }).some(run => run.taskId === setup.taskB.id),false);
    const replay = await setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
      missionId:setup.mission.id,
      runId:attempt.runId,
      expectedGeneration:attempt.claimed.generation,
      expectedAttempt:1,
      verificationId:'verify-1',
      idempotencyKey:'verify-request-1'
    });
    assert.equal(replay.replayed,true);
    assert.equal(replay.eventId,verification.eventId);
    const events = setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,limit:200
    });
    assert.equal(events.filter(event => event.type === 'run.verified').length,1);
    assert.equal(events.filter(event => event.type === 'run.completion_requested').length,1);
    assert.equal(events.filter(event => event.type === 'artifact.created').length,1);
    assert.equal(events.filter(event => event.type === 'run.queued').length,1);
    assert.equal(events.filter(event => event.type === 'run.launch_requested').length,1);
    assert.equal(events.filter(event => event.type === 'run.started').length,1);
    assert.equal(events.filter(event => event.type === 'executor.exited').length,1);
  } finally {
    setup.cleanup();
  }
  console.log('ok: L01/L02/L03/L04/L07 normal Attempt stays blocked until independent verification');
}

async function waitingInputAndMissedConfirmationCase() {
  let releaseAck;
  const ackGate = new Promise(resolve => { releaseAck = resolve; });
  let releaseRetryAck;
  const retryAckGate = new Promise(resolve => { releaseRetryAck = resolve; });
  let receivedInput = null;
  let replayedInputCode = null;
  let blockedAckCode = null;
  let waitingArtifactCode = null;
  const { adapter, counter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const inputRequest = {
        requestKey:'approval',
        reason:'need explicit choice',
        title:'Choose fixture value',
        question:'Continue with yes?',
        options:['yes','no'],
        expiresAt:'2099-01-01T00:00:00.000Z'
      };
      const input = await ctx.requestInput(inputRequest);
      receivedInput = input;
      try {
        await ctx.createArtifact({
          id:'forbidden-waiting-artifact',artifactType:'file',
          name:'src/a/output.txt',storageKind:'relative_path',
          storageRef:'src/a/output.txt',checksum:'f'.repeat(64),sizeBytes:1,
          mimeType:'text/plain',metadata:{}
        });
      } catch (error) {
        waitingArtifactCode = error?.code || 'UNKNOWN';
      }
      await ackGate;
      try {
        await ctx.acknowledgeInput({
          decisionId:input.decisionId,deliveryId:input.deliveryId
        });
      } catch (error) {
        blockedAckCode = error?.code || 'UNKNOWN';
        await retryAckGate;
        await ctx.acknowledgeInput({
          decisionId:input.decisionId,deliveryId:input.deliveryId
        });
      }
      try {
        await ctx.requestInput(inputRequest);
      } catch (error) {
        replayedInputCode = error?.code || 'UNKNOWN';
      }
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','after input',`artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const setup = createRunFixture({
    name:'waiting-input',
    adapters:[adapter],
    verifier:deterministicVerifier()
  });
  try {
    const attempt = await createAttempt(setup);
    const launch = launchAttempt(setup,attempt);
    const waiting = await waitFor(
      () => setup.lifecycle.status(workerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      }),
      status => status.runState === 'waiting_input' && status.pendingInputDecisionIds.length === 1,
      'waiting_input'
    );
    const decisionId = waiting.pendingInputDecisionIds[0];
    assert.equal(waiting.awaitingInput,true);
    assert.equal(waiting.processStatus,'running');
    assert.equal(setup.repository.renewRunLease({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
      actor:'worker',expectedGeneration:attempt.claimed.generation,ttlSeconds:60
    }).generation,attempt.claimed.generation);
    assert.throws(() => setup.repository.appendWorkerEvent({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
      actor:'worker',expectedGeneration:attempt.claimed.generation,
      event:{ id:'forbidden-during-wait',type:'run.progress',summary:'must fail',payload:{} }
    }),{ code:'RUN_NOT_ACTIVE' });
    await assert.rejects(
      setup.lifecycle.deliverInput(workerAction(setup,'input'),{
        missionId:setup.mission.id,
        runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,
        decisionId,
        deliveryId:'delivery-private-1',
        idempotencyKey:'delivery-before-answer'
      }),
      { code:'RUN_INPUT_NOT_APPROVED' }
    );
    const foreignDecision = setup.governance.createHumanDecision(setup.context,{
      missionId:setup.mission.id,type:'clarification',
      title:'Foreign answer',question:'Answer for another task?',
      context:{ kind:'foreign_answer' },options:['yes'],riskLevel:'low',
      expiresAt:'2099-01-01T00:00:00.000Z',idempotencyKey:'foreign-decision'
    });
    setup.governance.resolveHumanDecision(setup.context,{
      missionId:setup.mission.id,decisionId:foreignDecision.id,
      outcome:'approved',resolution:{ answer:{ value:'foreign-answer' } },
      idempotencyKey:'resolve-foreign-decision'
    });
    await assert.rejects(
      setup.lifecycle.deliverInput(workerAction(setup,'input'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,
        decisionId:foreignDecision.id,deliveryId:'foreign-delivery',
        idempotencyKey:'foreign-delivery'
      }),{ code:'RUN_INPUT_SESSION_UNAVAILABLE' }
    );
    const secretAnswer = 'FIXTURE_PRIVATE_INPUT_VALUE_9f6b';
    setup.governance.resolveHumanDecision(setup.context,{
      missionId:setup.mission.id,
      runId:attempt.runId,
      decisionId,
      outcome:'approved',
      resolution:{ answer:{ value:secretAnswer } },
      idempotencyKey:'answer-run-input'
    });
    const delivery = await setup.lifecycle.deliverInput(workerAction(setup,'input'),{
      missionId:setup.mission.id,
      runId:attempt.runId,
      expectedGeneration:attempt.claimed.generation,
      decisionId,
      deliveryId:'delivery-private-1',
      idempotencyKey:'delivery-approved-1'
    });
    assert.equal(delivery.confirmed,false);
    await assert.rejects(
      setup.lifecycle.deliverInput(workerAction(setup,'input'),{
        missionId:setup.mission.id,
        runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,
        decisionId,
        deliveryId:'delivery-private-2',
        idempotencyKey:'delivery-approved-2'
      }),
      { code:'RUN_INPUT_DELIVERY_PENDING' }
    );
    assert.equal(receivedInput.decisionId,decisionId);
    assert.equal(receivedInput.answer.value,secretAnswer);
    assert.equal(setup.lifecycle.status(workerAction(setup,'status'),{
      missionId:setup.mission.id,runId:attempt.runId
    }).runState,'waiting_input');
    const otherDecision = setup.governance.createHumanDecision(setup.context,{
      missionId:setup.mission.id,planId:setup.plan.id,taskId:setup.taskA.id,
      runId:attempt.runId,type:'clarification',
      title:'Independent Run blocker',question:'Resolve before input can be acknowledged?',
      context:{ kind:'independent_blocker' },options:['resolve'],riskLevel:'low',
      expiresAt:'2099-01-01T00:00:00.000Z',idempotencyKey:'other-run-blocker'
    });
    releaseAck();
    await waitFor(() => blockedAckCode, value => value === 'RUN_INPUT_BLOCKED','blocked input ack');
    assert.equal(setup.lifecycle.status(workerAction(setup,'status'),{
      missionId:setup.mission.id,runId:attempt.runId
    }).runState,'waiting_input');
    setup.governance.resolveHumanDecision(setup.context,{
      missionId:setup.mission.id,runId:attempt.runId,
      decisionId:otherDecision.id,outcome:'approved',
      resolution:{ resolved:true },idempotencyKey:'resolve-other-run-blocker'
    });
    releaseRetryAck();
    const result = await launch;
    assert.equal(replayedInputCode,'RUN_INPUT_REQUEST_REPLAYED');
    assert.equal(waitingArtifactCode,'PERMISSION_DENIED');
    assert.equal(result.runState,'blocked');
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
    }).state,'blocked');
    const verification = await setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
      missionId:setup.mission.id,runId:attempt.runId,
      expectedGeneration:attempt.claimed.generation,expectedAttempt:1,
      verificationId:'verify-waiting',idempotencyKey:'verify-waiting'
    });
    assert.equal(verification.outcome,'passed');
    assert.equal(counter.calls,1);
    const events = setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,limit:200
    });
    assert.equal(events.filter(event => event.type === 'run.waiting_input').length,1);
    assert.equal(events.filter(event => event.type === 'run.input_delivery_requested').length,1);
    assert.equal(events.filter(event => event.type === 'run.input_delivered').length,1);
    assert.equal(events.some(event =>
      JSON.stringify(event.payload).includes(secretAnswer)),false);
    assert.equal(setup.database.prepare(`SELECT count(*) n FROM human_decisions
      WHERE mission_id=? AND run_id=? AND type='clarification'`).get(
      setup.mission.id,attempt.runId).n,2);
    assert.equal(setup.repository.listRunArtifacts({
      projectId:setup.projectId,missionId:setup.mission.id,
      runId:attempt.runId,limit:20
    }).some(artifact => artifact.id === 'forbidden-waiting-artifact'),false);
    const receipts = setup.database.prepare(`SELECT receipt_json FROM execution_commands
      WHERE run_id=?`).all(attempt.runId).map(row => row.receipt_json).join('\n');
    assert.equal(receipts.includes(secretAnswer),false);
  } finally {
    releaseAck();
    releaseRetryAck();
    setup.cleanup();
  }
  console.log('ok: L05 waiting_input preserves lease, blocks ordinary writes and confirms delivered input');
}

async function failurePolicyAndRetryCase() {
  const { adapter, counter } = createCountingAdapter({
    execute: async (ctx,{ session }) => exitedResult(ctx.runId,session,{
      processStatus:'crashed',
      exitCode:5,
      usage:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 },
      error:{ code:'RATE_LIMITED',message:'fixture provider rate limited',retryable:true }
    })
  });
  const setup = createRunFixture({
    name:'retry-policy',
    adapters:[adapter],
    workerExecutionPolicy:{
      schema_version:2,
      timeout_seconds:10,
      max_retries:1,
      retry_backoff_seconds:60,
      cancellation:'graceful'
    }
  });
  try {
    const first = await createAttempt(setup,{
      task:setup.taskA,name:'retry-first'
    });
    const failed = await launchAttempt(setup,first);
    assert.equal(failed.runState,'failed');
    assert.equal(failed.dispatchStatus,'closed');
    assert.equal(counter.calls,1);
    const firstStatus = setup.lifecycle.status(managerAction(setup,'status'),{
      missionId:setup.mission.id,runId:first.runId
    });
    assert.equal(firstStatus.failurePolicy.recommendedAction,'retry');
    assert.equal(firstStatus.failurePolicy.reason,'RETRY_ALLOWED');
    assert.equal(firstStatus.failurePolicy.earliestRetryAt,'2026-12-27T08:01:00.000Z');
    assert.equal(setup.repository.listMissionRuns({
      projectId:setup.projectId,missionId:setup.mission.id,limit:200
    }).length,1);

    assert.throws(() => setup.lifecycle.retryRun(managerAction(setup,'retry-run'),{
      missionId:setup.mission.id,
      runId:first.runId,
      expectedGeneration:first.claimed.generation,
      expectedAttempt:1,
      idempotencyKey:'retry-too-early'
    }),{ code:'RUN_RETRY_BACKOFF_PENDING' });
    setup.setNow('2026-12-27T08:01:01.000Z');
    const retried = setup.lifecycle.retryRun(managerAction(setup,'retry-run'),{
      missionId:setup.mission.id,
      runId:first.runId,
      expectedGeneration:first.claimed.generation,
      expectedAttempt:1,
      idempotencyKey:'retry-allowed'
    });
    assert.equal(retried.attempt,2);
    assert.equal(retried.previousRunId,first.runId);
    assert.notEqual(retried.runId,first.runId);
    const replay = setup.lifecycle.retryRun(managerAction(setup,'retry-run'),{
      missionId:setup.mission.id,
      runId:first.runId,
      expectedGeneration:first.claimed.generation,
      expectedAttempt:1,
      idempotencyKey:'retry-allowed'
    });
    assert.equal(replay.replayed,true);
    assert.equal(replay.runId,retried.runId);
    assert.throws(() => setup.lifecycle.retryRun(managerAction(setup,'retry-run'),{
      missionId:setup.mission.id,
      runId:first.runId,
      expectedGeneration:first.claimed.generation,
      expectedAttempt:1,
      idempotencyKey:'retry-second-key'
    }),{ code:'RUN_RETRY_ALREADY_CREATED' });
    const next = setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:retried.runId
    });
    assert.equal(next.state,'pending');
    assert.equal(next.attempt,2);
    assert.equal(next.logicalRunKey,`workstream:${setup.taskA.id}`);
    assert.equal(setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId:retried.runId
    }),null);
    assert.equal(counter.calls,1);
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:first.runId
    }).state,'failed');
    assert.equal(setup.repository.listMissionTaskDependencies(
      setup.projectId,setup.mission.id
    ).length,1);

    const secondAttempt = await prepareExistingAttempt(
      setup,retried.runId,retried.version,{name:'retry-second',idempotencySuffix:'attempt-2'}
    );
    const secondFailed = await launchAttempt(setup,secondAttempt);
    assert.equal(secondFailed.runState,'failed');
    assert.equal(counter.calls,2);
    const secondStatus = setup.lifecycle.status(managerAction(setup,'status'),{
      missionId:setup.mission.id,runId:retried.runId
    });
    assert.equal(secondStatus.failurePolicy.recommendedAction,'block_for_human');
    assert.equal(secondStatus.failurePolicy.reason,'RETRY_LIMIT_REACHED');
    assert.ok(secondStatus.failurePolicy.decisionId);
    const decision = setup.repository.getHumanDecision({
      projectId:setup.projectId,missionId:setup.mission.id,
      id:secondStatus.failurePolicy.decisionId
    });
    assert.equal(decision.type,'clarification');
    assert.equal(decision.status,'pending');
    assert.equal(decision.runId,retried.runId);
    assert.equal(setup.repository.getMission(setup.projectId,setup.mission.id).state,'running');
    setup.setNow('2026-12-27T08:03:00.000Z');
    assert.throws(() => setup.lifecycle.retryRun(managerAction(setup,'retry-run'),{
      missionId:setup.mission.id,
      runId:retried.runId,
      expectedGeneration:secondAttempt.claimed.generation,
      expectedAttempt:2,
      idempotencyKey:'retry-limit-exceeded'
    }),{ code:'RUN_RETRY_NOT_ALLOWED' });
    assert.equal(setup.repository.listMissionRuns({
      projectId:setup.projectId,missionId:setup.mission.id,limit:200
    }).length,2);
    assert.equal(setup.repository.getMission(setup.projectId,setup.mission.id).state,'running');
  } finally {
    setup.cleanup();
  }
  console.log('ok: L06/L09 retry creates one bounded Attempt and records failure policy decisions');
}

function failureStrategyAssessmentCase() {
  const snapshot = {
    budget:{ tokens:100,cost_micros:100,wall_time_seconds:10,turns:4 },
    capabilities:{ execution_policy:{
      max_retries:1,retry_backoff_seconds:30
    } },
    permission_scope:{
      external_side_effects:{ mode:'deny',allow:[] }
    }
  };
  const base = {
    run:{ attempt:1 },snapshot,
    workstream:{ failure_strategy:'retry_then_block' },
    failureCode:'RATE_LIMITED',
    attempts:1,
    logicalUsage:{ tokens:0,cost_micros:0,wall_time_seconds:0,turns:0 },
    missionUsage:{ tokens:0,cost_micros:0,wall_time_seconds:0,turns:0 },
    missionBudget:{ tokens:500,cost_micros:500,wall_time_seconds:100,turns:20 },
    now:FIXTURE_NOW
  };
  assert.deepEqual(
    [assessFailurePolicy(base).recommendedAction,assessFailurePolicy(base).reason],
    ['retry','RETRY_ALLOWED']
  );
  assert.equal(assessFailurePolicy(base).earliestRetryAt,'2026-12-27T08:00:30.000Z');
  assert.equal(assessFailurePolicy({
    ...base,workstream:{ failure_strategy:'block_on_failure' }
  }).reason,'STRATEGY_BLOCKS_RETRY');
  assert.equal(assessFailurePolicy({
    ...base,workstream:{ failure_strategy:'fail_fast' }
  }).reason,'FAIL_FAST_REVIEW');
  assert.equal(assessFailurePolicy({
    ...base,failureCode:'RUNTIME_CRASHED'
  }).reason,'FAILURE_NOT_RETRYABLE');
  assert.equal(assessFailurePolicy({
    ...base,
    snapshot:{ ...snapshot,permission_scope:{
      external_side_effects:{ mode:'allowlist',allow:['deploy'] }
    } }
  }).reason,'SIDE_EFFECTS_UNKNOWN');
  assert.equal(assessFailurePolicy({
    ...base,logicalUsage:{ tokens:100,cost_micros:0,wall_time_seconds:0,turns:0 }
  }).reason,'BUDGET_EXHAUSTED');
  assert.equal(assessFailurePolicy({
    ...base,run:{ attempt:2 }
  }).reason,'RETRY_LIMIT_REACHED');
  console.log('ok: L09 fail_fast, block_on_failure, retry limits, side effects and budget are classified');
}

async function cancellationAndRetentionCase() {
  {
    for (const phase of ['pending','queued','claimed']) {
      const { adapter, counter } = createCountingAdapter({
        execute: async () => { throw new Error('adapter must not run'); }
      });
      const setup = createRunFixture({ name:`cancel-${phase}`,adapters:[adapter] });
      try {
        let run = setup.lifecycle.createExecutionRun(managerAction(setup,'create-run'),{
          missionId:setup.mission.id,taskId:setup.taskA.id,idempotencyKey:`${phase}-create`
        });
        let version = run.version;
        let generation = undefined;
        if (phase === 'queued' || phase === 'claimed') {
          const worktree = path.join(setup.root,`${phase}-worktree`);
          mkdirSync(worktree,{ recursive:true });
          const bound = await setup.lifecycle.bindWorkspace(managerAction(setup,'bind-workspace'),{
            missionId:setup.mission.id,runId:run.runId,expectedVersion:version,
            worktreePath:worktree,branch:`fixture/${run.runId}`,
            baseCommit:sha256(phase).slice(0,40),idempotencyKey:`${phase}-bind`
          });
          const queued = setup.lifecycle.enqueueExecutionRun(
            managerAction(setup,'enqueue-run'),{
              missionId:setup.mission.id,runId:run.runId,expectedVersion:bound.version,
              idempotencyKey:`${phase}-enqueue`
            }
          );
          version = queued.version;
          if (phase === 'claimed') {
            const lease = setup.lifecycle.claimExecutionRun(workerAction(setup,'claim-run'),{
              missionId:setup.mission.id,runId:run.runId,ttlSeconds:60,
              idempotencyKey:'claimed-claim'
            });
            version = lease.version;
            generation = lease.generation;
          }
        }
        const cancelled = await setup.lifecycle.cancelRun(managerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:run.runId,expectedVersion:version,
          expectedGeneration:generation,idempotencyKey:`cancel-${phase}`
        });
        assert.equal(cancelled.status,'closed');
        assert.equal(setup.repository.getAgentRun({
          projectId:setup.projectId,missionId:setup.mission.id,id:run.runId
        }).state,'cancelled');
        if (phase === 'pending') {
          assert.equal(setup.repository.getRunDispatch({
            projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
          }),null);
        } else {
          assert.equal(setup.repository.getRunDispatch({
            projectId:setup.projectId,missionId:setup.mission.id,runId:run.runId
          }).status,'closed');
        }
        if (phase === 'claimed') {
          const claimedRow = setup.repository.getAgentRun({
            projectId:setup.projectId,missionId:setup.mission.id,id:run.runId
          });
          assert.equal(claimedRow.leaseOwner,null);
        }
        assert.equal(counter.calls,0);
        assert.equal(setup.repository.listMissionRuns({
          projectId:setup.projectId,missionId:setup.mission.id,limit:200
        }).filter(item => item.executorSessionId).length,0);
      } finally { setup.cleanup(); }
    }
  }

  {
    let aborts = 0;
    const { adapter, counter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const retained = path.join(ctx.workspacePath,'src','a','kept.txt');
        mkdirSync(path.dirname(retained),{ recursive:true });
        writeFileSync(retained,'retain-me\n');
        return await new Promise(resolve => {
          ctx.signal.addEventListener('abort',() => {
            aborts += 1;
            resolve(exitedResult(ctx.runId,session,{
              exitCode:null,processStatus:'cancelled'
            }));
          },{ once:true });
        });
      }
    });
    const setup = createRunFixture({ name:'cancel-running',adapters:[adapter] });
    try {
      const attempt = await createAttempt(setup,{ name:'running-retained' });
      const launch = launchAttempt(setup,attempt);
      await waitFor(
        () => setup.lifecycle.status(workerAction(setup,'status'),{
          missionId:setup.mission.id,runId:attempt.runId
        }),
        status => status.runState === 'running',
        'running before cancel'
      );
      const beforeText = readFileSync(path.join(attempt.worktree,'src','a','kept.txt'),'utf8');
      const beforeDigest = sha256(beforeText);
      const request = await setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'cancel-running-overlap'
      });
      assert.equal(request.status,'cancel_requested');
      assert.equal(request.signalSent,true);
      const replay = await setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'cancel-running-overlap'
      });
      assert.equal(replay.replayed,true);
      const result = await launch;
      assert.equal(result.runState,'cancelled');
      assert.equal(result.dispatchStatus,'closed');
      assert.equal(aborts,1);
      assert.equal(counter.calls,1);
      assert.equal(readFileSync(path.join(attempt.worktree,'src','a','kept.txt'),'utf8'),beforeText);
      assert.equal(sha256(readFileSync(path.join(attempt.worktree,'src','a','kept.txt'))),beforeDigest);
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      });
      assert.equal(run.worktreePath,attempt.worktree);
      assert.equal(run.branch,`fixture/${attempt.runId}`);
      assert.equal(run.leaseOwner,null);
      const status = setup.lifecycle.status(workerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(status.cancellation.confirmed,true);
      const events = setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,limit:200
      });
      assert.equal(events.filter(event => event.type === 'run.cancel.requested').length,1);
      assert.equal(events.filter(event => event.type === 'run.cancel.confirmed').length,1);
      assert.equal(events.some(event => event.type === 'run.started'),true);
    } finally { setup.cleanup(); }
  }

  {
    let aborts = 0;
    let releaseCancel;
    const cancelGate = new Promise(resolve => { releaseCancel = resolve; });
    const { adapter, counter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        await new Promise(resolve => {
          ctx.signal.addEventListener('abort',() => {
            aborts += 1;
            cancelGate.then(resolve);
          },{ once:true });
        });
        return exitedResult(ctx.runId,session,{
          exitCode:null,processStatus:'cancelled'
        });
      }
    });
    const setup = createRunFixture({ name:'cancel-duplicate',adapters:[adapter] });
    try {
      const attempt = await createAttempt(setup,{ name:'duplicate-cancel-worktree' });
      const launch = launchAttempt(setup,attempt);
      await waitFor(
        () => setup.lifecycle.status(workerAction(setup,'status'),{
          missionId:setup.mission.id,runId:attempt.runId
        }),status => status.runState === 'running','running before duplicate cancel'
      );
      const first = await setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'duplicate-cancel-1'
      });
      assert.equal(first.signalSent,true);
      const second = await setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'duplicate-cancel-2'
      });
      assert.equal(second.reused,true);
      assert.equal(second.signalSent,false);
      assert.equal(aborts,1);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.cancel.requested',limit:20
      }).length,1);
      releaseCancel();
      const terminal = await launch;
      assert.equal(terminal.runState,'cancelled');
      assert.equal(counter.calls,1);
    } finally {
      releaseCancel();
      setup.cleanup();
    }
  }

  {
    let aborts = 0;
    const { adapter, counter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const waiting = ctx.requestInput({
          requestKey:'cancel-wait',reason:'wait',title:'Wait?',
          question:'Wait?',options:['yes'],expiresAt:null
        });
        const cancelled = new Promise(resolve => {
          ctx.signal.addEventListener('abort',() => {
            aborts += 1;
            resolve({ cancelled:true });
          },{ once:true });
        });
        const outcome = await Promise.race([waiting,cancelled]);
        if (outcome?.cancelled) {
          return exitedResult(ctx.runId,session,{
            exitCode:null,processStatus:'cancelled'
          });
        }
        await ctx.acknowledgeInput({
          decisionId:outcome.decisionId,deliveryId:outcome.deliveryId
        });
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({ name:'cancel-waiting',adapters:[adapter] });
    try {
      const attempt = await createAttempt(setup,{ name:'waiting-cancel-retained' });
      const launch = launchAttempt(setup,attempt);
      const waiting = await waitFor(
        () => setup.lifecycle.status(workerAction(setup,'status'),{
          missionId:setup.mission.id,runId:attempt.runId
        }),
        status => status.runState === 'waiting_input',
        'waiting input before cancel'
      );
      const decisionId = waiting.pendingInputDecisionIds[0];
      const request = await setup.lifecycle.cancelRun(managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'cancel-waiting'
      });
      assert.equal(request.status,'cancel_requested');
      const result = await launch;
      assert.equal(result.runState,'cancelled');
      assert.equal(aborts,1);
      assert.equal(counter.calls,1);
      assert.equal(setup.repository.getHumanDecision({
        projectId:setup.projectId,missionId:setup.mission.id,id:decisionId
      }).status,'cancelled');
      assert.equal(setup.lifecycle.status(managerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      }).cancellation.confirmed,true);
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'cancel-ignored',adapters:[] });
    try {
      const attempt = await createAttempt(setup,{ name:'starting-cancel' });
      const permit = setup.repository.beginRunLaunch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'fixture-direct-permit'
      });
      assert.equal(permit.launchGranted,true);
      const before = setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(before.status,'starting');
      const beforeRun = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      });
      assert.throws(() => setup.repository.confirmRunCancellation({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'invalid-starting-cancel'
      }),{ code:'CANCEL_CONFIRMATION_REQUIRES_RECOVERY' });
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId
      }).status,'starting');
      const uncertain = setup.repository.recordRunLaunchFailure({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'starting-failure',failureCode:'START_CONFIRMATION_FAILED',
        failureSummary:'fixture lost start confirmation'
      });
      assert.equal(uncertain.status,'uncertain');
      assert.ok(uncertain.decisionId);
      assert.equal(beforeRun.version+1,setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      }).version);
    } finally { setup.cleanup(); }
  }

  {
    const { adapter, counter } = createCountingAdapter({
      execute: async (ctx,{ session }) => await new Promise(resolve => {
        ctx.signal.addEventListener('abort',() => resolve(exitedResult(
          ctx.runId,session,{
            exitCode:null,processStatus:'unknown',
            error:{
              code:'CANCEL_NOT_CONFIRMED',
              message:'adapter cannot confirm process tree stopped'
            }
          }
        )),{ once:true });
      })
    });
    const setup = createRunFixture({ name:'cancel-unconfirmed',adapters:[adapter] });
    try {
      const attempt = await createAttempt(setup,{ name:'unconfirmed-cancel' });
      const launch = launchAttempt(setup,attempt);
      await waitFor(
        () => setup.lifecycle.status(workerAction(setup,'status'),{
          missionId:setup.mission.id,runId:attempt.runId
        }),
        status => status.runState === 'running',
        'running before unconfirmed cancel'
      );
      await setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'cancel-unconfirmed'
      });
      const result = await launch;
      assert.equal(result.processStatus,'unknown');
      assert.equal(result.runState,'blocked');
      const status = setup.lifecycle.status(workerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(status.processStatus,'uncertain');
      assert.equal(status.recoveryRequired,true);
      assert.equal(status.cancellation.requested,true);
      assert.equal(status.cancellation.confirmed,false);
      const dispatch = setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(dispatch.status,'uncertain');
      assert.ok(dispatch.recoveryDecisionId);
      assert.equal(counter.calls,1);
      const replay = await setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,idempotencyKey:'cancel-unconfirmed'
      });
      assert.equal(replay.replayed,true);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.cancel.requested',limit:20
      }).length,1);
      assert.equal(counter.calls,1);
    } finally { setup.cleanup(); }
  }
  console.log('ok: L10-L12 cancellation covers pending/queued/claimed/running/waiting and preserves files');
}

async function verificationNegativeAndNullExitCase() {
  {
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => exitedResult(ctx.runId,session,{ exitCode:0 })
    });
    const optimistic = {
      id:'injected-optimistic-verifier',
      async verify() {
        return {
          outcome:'passed',
          artifactChecks:[],
          workspace:{
            available:true,accepted:true,snapshotDigest:sha256('workspace'),
            headCommit:null,branch:null,clean:true,modifiedCount:0,untrackedCount:0
          },
          acceptance:[{
            test:'test-A',passed:true,evidenceDigest:sha256('acceptance')
          }]
        };
      }
    };
    const setup = createRunFixture({
      name:'missing-required-artifact',adapters:[adapter],verifier:optimistic
    });
    try {
      const attempt = await createAttempt(setup,{ name:'missing-artifact' });
      const launched = await launchAttempt(setup,attempt);
      assert.equal(launched.runState,'blocked');
      await assert.rejects(
        setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:attempt.runId,
          expectedGeneration:attempt.claimed.generation,expectedAttempt:1,
          verificationId:'optimistic-missing',idempotencyKey:'optimistic-missing'
        }),
        { code:'RUN_REQUIRED_ARTIFACT_MISSING' }
      );
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      }).state,'blocked');
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.verified',limit:20
      }).length,0);
      await assert.rejects(setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,expectedAttempt:1,
        verificationId:'optimistic-missing',idempotencyKey:'optimistic-missing',
        passed:true
      }),{ code:'INVALID_RUN_LIFECYCLE_COMMAND' });
    } finally { setup.cleanup(); }
  }

  {
    const apiIdentity = fixtureIdentity({ executorType:'api' });
    const { adapter } = createCountingAdapter({
      identity:apiIdentity,
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','api result',`artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{
          processStatus:'exited',exitCode:null,processId:null
        });
      }
    });
    const setup = createRunFixture({
      name:'api-null-exit',identity:apiIdentity,adapters:[adapter],
      verifier:deterministicVerifier()
    });
    try {
      const attempt = await createAttempt(setup,{ name:'api-null' });
      const launched = await launchAttempt(setup,attempt);
      assert.equal(launched.exitCode,null);
      assert.equal(launched.availability.exitCode,false);
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      }).exitCode,null);
      const verified = await setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,expectedAttempt:1,
        verificationId:'api-null-verified',idempotencyKey:'api-null-verified'
      });
      assert.equal(verified.outcome,'passed');
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      });
      assert.equal(run.state,'completed');
      assert.equal(run.exitCode,null);
      assert.equal(setup.lifecycle.status(managerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      }).exitCode,null);
    } finally { setup.cleanup(); }
  }

  {
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','original output',`artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:'tampered-artifact',adapters:[adapter],verifier:deterministicVerifier()
    });
    try {
      const attempt = await createAttempt(setup,{ name:'tampered' });
      await launchAttempt(setup,attempt);
      writeFileSync(path.join(attempt.worktree,'src','a','output.txt'),'tampered after exit');
      const verified = await setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,expectedAttempt:1,
        verificationId:'tampered-verification',idempotencyKey:'tampered-verification'
      });
      assert.equal(verified.outcome,'failed');
      assert.equal(verified.runState,'failed');
      assert.ok(verified.failurePolicy?.decisionId);
      const artifact = setup.repository.listRunArtifacts({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,limit:20
      })[0];
      assert.equal(artifact.verificationStatus,'failed');
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      }).state,'failed');
      assert.equal(setup.repository.getMission(setup.projectId,setup.mission.id).state,'running');
    } finally { setup.cleanup(); }
  }
  console.log('ok: L04/J05 missing/tampered artifacts, forged pass input and API null exit are fail-closed');
}

async function stateLeaseAndRestartCase() {
  {
    const setup = createRunFixture({ name:'pending-boundary',adapters:[] });
    try {
      const pending = setup.lifecycle.createExecutionRun(managerAction(setup,'create-run'),{
        missionId:setup.mission.id,taskId:setup.taskA.id,idempotencyKey:'state-pending'
      });
      assert.throws(() => setup.repository.recordRunExit({
        projectId:setup.projectId,missionId:setup.mission.id,runId:pending.runId,
        actor:'worker',expectedGeneration:0,exitCode:0,idempotencyKey:'pending-exit'
      }),{ code:'RUN_LEASE_NOT_HELD' });
      assert.throws(() => setup.repository.confirmRunStarted({
        projectId:setup.projectId,missionId:setup.mission.id,runId:pending.runId,
        actor:'worker',expectedGeneration:0,idempotencyKey:'pending-start',
        executorSessionId:null,processId:null
      }),{ code:'RUN_LEASE_NOT_HELD' });
      const cancelled = await setup.lifecycle.cancelRun(managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:pending.runId,expectedVersion:pending.version,
        idempotencyKey:'pending-cancel'
      });
      assert.equal(cancelled.status,'closed');
      const replay = await setup.lifecycle.cancelRun(managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:pending.runId,expectedVersion:pending.version,
        idempotencyKey:'pending-cancel'
      });
      assert.equal(replay.replayed,true);
      await assert.rejects(setup.lifecycle.cancelRun(managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:pending.runId,expectedVersion:pending.version,
        idempotencyKey:'pending-cancel-second'
      }),{ code:'RUN_ALREADY_TERMINAL' });
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'late-identity',adapters:[] });
    try {
      const attempt = await createAttempt(setup,{ name:'late-identity-worktree' });
      setup.repository.beginRunLaunch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'late-identity-permit'
      });
      setup.repository.bindRunRuntimeIdentity({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'late-identity-bind',
        executorSessionId:'late-session',processId:4321
      });
      setup.repository.confirmRunStarted({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'late-identity-start',
        executorSessionId:null,processId:null
      });
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      });
      assert.equal(run.state,'running');
      assert.equal(run.executorSessionId,'late-session');
      assert.equal(run.processId,4321);
      assert.throws(() => setup.repository.bindRunRuntimeIdentity({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'late-identity-conflict',
        executorSessionId:'other-session',processId:4321
      }),{ code:'RUN_SESSION_IDENTITY_CONFLICT' });
      const started = setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.started',limit:20
      })[0];
      assert.equal(started.payload.sessionId,'late-session');
      assert.equal(started.payload.processId,4321);
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'lease-boundary',adapters:[] });
    try {
      const attempt = await createAttempt(setup,{ name:'lease-worktree' });
      setup.setNow('2026-12-27T08:01:00.000Z');
      assert.throws(() => setup.repository.renewRunLease({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:attempt.claimed.generation,ttlSeconds:60
      }),{ code:'RUN_LEASE_NOT_HELD' });
      const scan = await setup.recovery.scanMission(managerAction(setup,'recovery-scan'),{
        missionId:setup.mission.id
      });
      assert.equal(scan.mutations.length,1);
      assert.equal(scan.mutations[0].status,'queued');
      const requeued = setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(requeued.status,'queued');
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      }).leaseOwner,null);
      const secondClaim = setup.lifecycle.claimExecutionRun(workerAction(setup,'claim-run'),{
        missionId:setup.mission.id,runId:attempt.runId,ttlSeconds:60,
        idempotencyKey:'claim-generation-2'
      });
      assert.equal(secondClaim.generation,2);
      const released = setup.repository.releaseRunLease({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:2,idempotencyKey:'release-generation-2'
      });
      assert.equal(released.status,'queued');
      const thirdClaim = setup.lifecycle.claimExecutionRun(workerAction(setup,'claim-run'),{
        missionId:setup.mission.id,runId:attempt.runId,ttlSeconds:60,
        idempotencyKey:'claim-generation-3'
      });
      assert.equal(thirdClaim.generation,3);
      assert.throws(() => setup.repository.confirmRunStarted({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        actor:'worker',expectedGeneration:2,idempotencyKey:'old-generation-start',
        executorSessionId:'wrong',processId:null
      }),{ code:'RUN_LEASE_NOT_HELD' });
    } finally { setup.cleanup(); }
  }

  {
    const directory = mkdtempSync(path.join(tmpdir(),'minimap-run-restart-'));
    const file = path.join(directory,'restart.db');
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','restart output',`artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{ exitCode:0,logRef:'logs/restart.log' });
      }
    });
    let setup = createRunFixture({
      name:'restart-query',
      directory,
      databaseFile:file,
      adapters:[adapter],
      verifier:deterministicVerifier()
    });
    try {
      const attempt = await createAttempt(setup,{ name:'restart-worktree' });
      const launched = await launchAttempt(setup,attempt);
      assert.equal(launched.runState,'blocked');
      await setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,expectedAttempt:1,
        verificationId:'restart-verify',idempotencyKey:'restart-verify'
      });
      setup.database.close();
      const database = openLifecycleDatabase(file);
      const repository = createRepository({
        database,clock:setup.clock,runtimeMatrix:setup.runtimeMatrix
      });
      const launcher = createMissionRunLauncher({
        repository,runtimeMatrix:setup.runtimeMatrix,adapters:[],
        currentTime:() => setup.clock().toISOString()
      });
      const lifecycle = createMissionRunLifecycleService({
        repository,runtimeMatrix:setup.runtimeMatrix,launcher,
        verifier:deterministicVerifier(),clock:setup.clock
      });
      const status = lifecycle.status(managerAction(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(status.runState,'completed');
      assert.equal(status.processStatus,'closed');
      assert.equal(status.activeInvocation,false);
      assert.equal(status.runtimeSessionId,'fixture-session-1');
      assert.equal(status.verification.status,'passed');
      assert.equal(status.verification.independent,true);
      assert.equal(status.exitCode,0);
      const run = repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:attempt.runId
      });
      assert.equal(run.state,'completed');
      assert.equal(run.executionLogRef,'logs/restart.log');
      database.close();
    } finally {
      try { setup.database.close(); } catch { /* already closed */ }
      rmSync(directory,{ recursive:true,force:true });
    }
  }
  console.log('ok: L01/L02/L07/L08 illegal edges, exact lease expiry and post-restart query remain consistent');
}

async function main() {
  commandMatrixCase();
  await normalRunVerificationAndQueryCase();
  await waitingInputAndMissedConfirmationCase();
  await failurePolicyAndRetryCase();
  failureStrategyAssessmentCase();
  await cancellationAndRetentionCase();
  await verificationNegativeAndNullExitCase();
  await stateLeaseAndRestartCase();
  console.log('Run lifecycle tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
