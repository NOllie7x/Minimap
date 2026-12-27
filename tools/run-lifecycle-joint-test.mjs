import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  FIXTURE_NOW, checkArtifactFile, createCountingAdapter, createRunFixture,
  deterministicVerifier, exitedResult, openLifecycleDatabase, sha256, trustedRun,
  workstream, writeArtifactFixture
} from './run-lifecycle-fixture.mjs';
import {
  baseExecutionPolicy, completeSupportedStatuses, createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';
import { createRepository } from '../server/repository.js';
import { createMissionRunLauncher, createTrustedMissionRunContext } from '../server/mission-run-launcher.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { createMissionRunRecoveryService } from '../server/mission-run-recovery.js';
import { runtimeMatrix as productionRuntimeMatrix } from '../server/runtime-catalog.js';
import { runtimeErrorTaxonomy } from '../server/runtime-errors.js';

const ROOT = isMainThread ? mkdtempSync(path.join(tmpdir(),'minimap-run-joint-')) : null;
let caseCounter = 0;

function managerAction(setup, action, actor = 'owner') {
  return trustedRun(setup,action,{ actor,role:'manager' });
}

function workerAction(setup, action, actor = 'worker') {
  return trustedRun(setup,action,{ actor,role:'worker' });
}

function lifecycleErrorTaxonomyCase() {
  const taxonomy = runtimeErrorTaxonomy();
  for (const [code,expected] of Object.entries({
    MODEL_UNAVAILABLE:{ category:'model_unavailable',retryable:true },
    AUTH_FAILED:{ category:'authentication',retryable:false },
    RATE_LIMITED:{ category:'rate_limit',retryable:true },
    RUN_TIMEOUT:{ category:'timeout',retryable:false },
    RUNTIME_CRASHED:{ category:'crash',retryable:false },
    RUNTIME_CAPABILITY_UNMET:{ category:'capability_unmet',retryable:false,status:409 },
    RUNTIME_BINDING_INVALID:{ category:'binding_invalid',retryable:false,status:409 },
    PERMISSION_DENIED:{ category:'permission_denied',retryable:false,status:403 },
    BUDGET_EXHAUSTED:{ category:'budget_exhausted',retryable:false,status:409 },
    CANCEL_REQUESTED:{ category:'cancel_requested',retryable:false },
    CANCEL_NOT_CONFIRMED:{ category:'cancel_unconfirmed',retryable:true },
    INVALID_RUN_LIFECYCLE_COMMAND:{ status:400 },
    RUN_INPUT_SESSION_UNAVAILABLE:{ status:409 },
    RUN_VERIFIER_UNAVAILABLE:{ status:503 },
    RUN_COMPLETION_CONFLICT:{ status:409 },
    CANCEL_CONFIRMATION_REQUIRES_RECOVERY:{ status:409 }
  })) {
    for (const [field,value] of Object.entries(expected)) {
      assert.equal(taxonomy[code]?.[field],value,`${code}.${field}`);
    }
  }
  console.log('ok: lifecycle error taxonomy preserves classification, retryability and HTTP status');
}

async function waitFor(read, predicate, label, timeoutMs = 5000) {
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

async function prepareRun(setup, task, label = `joint-${++caseCounter}`) {
  const created = setup.lifecycle.createExecutionRun(
    managerAction(setup,'create-run'),{
      missionId:setup.mission.id,taskId:task.id,idempotencyKey:`create-${label}`
    }
  );
  const worktree = path.join(setup.root,label);
  mkdirSync(worktree,{ recursive:true });
  const bound = await setup.lifecycle.bindWorkspace(
    managerAction(setup,'bind-workspace'),{
      missionId:setup.mission.id,runId:created.runId,expectedVersion:created.version,
      worktreePath:worktree,branch:`fixture/${created.runId}`,
      baseCommit:sha256(`base:${created.runId}`).slice(0,40),
      idempotencyKey:`bind-${created.runId}`
    }
  );
  const queued = setup.lifecycle.enqueueExecutionRun(
    managerAction(setup,'enqueue-run'),{
      missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
      idempotencyKey:`enqueue-${created.runId}`
    }
  );
  return { runId:created.runId,worktree,created,bound,queued };
}

function claimRun(setup, runId, actor = 'worker', key = `claim-${runId}`) {
  return setup.lifecycle.claimExecutionRun(workerAction(setup,'claim-run',actor),{
    missionId:setup.mission.id,runId,ttlSeconds:60,idempotencyKey:key
  });
}

async function localProcessRestartCase() {
  const counter = { calls:0, exits:[] };
  const identity = fixtureIdentity({ executorType:'cli' });
  const adapter = {
    identity,
    requiredTools:['read_file','write_file','run_tests','create_artifact'],
    enforcement:{
      workspaceContainment:true,environmentWhitelist:true,outputLimit:true,
      cancellation:true,commandPolicy:true,networkDenial:true,
      subagentBounds:true,budgetEnforcement:true
    },
    async execute(ctx) {
      counter.calls += 1;
      const script = [
        "const fs=require('node:fs');",
        "fs.mkdirSync('src/a',{recursive:true});",
        "fs.writeFileSync('src/a/output.txt','local node process output\\n');"
      ].join('');
      const child = spawn(process.execPath,['-e',script],{
        cwd:ctx.workspacePath,
        env:{
          SystemRoot:process.env.SystemRoot,
          WINDIR:process.env.WINDIR || process.env.SystemRoot,
          TEMP:process.env.TEMP,
          TMP:process.env.TMP
        },
        shell:false,
        windowsHide:true,
        stdio:'ignore'
      });
      const exited = once(child,'exit');
      const session = `local-node-${ctx.runId}`;
      await ctx.onStarted({ runtimeSessionId:session,processId:child.pid });
      const [exitCode,signal] = await exited;
      counter.exits.push({ runId:ctx.runId,exitCode,signal,pid:child.pid });
      const output = readFileSync(path.join(ctx.workspacePath,'src','a','output.txt'));
      await ctx.createArtifact({
        id:`artifact_${ctx.runId}`,
        artifactType:'file',
        name:'src/a/output.txt',
        storageKind:'relative_path',
        storageRef:'src/a/output.txt',
        checksum:sha256(output),
        sizeBytes:output.length,
        mimeType:'text/plain',
        metadata:{ processId:child.pid }
      });
      await ctx.emitEvent({
        id:`local-progress-${ctx.runId}`,
        sequence:1,
        type:'run.progress',
        summary:'local Node process finished writing its artifact',
        payload:{ exitCode,signal }
      });
      return exitedResult(ctx.runId,session,{
        exitCode,signal,processId:child.pid,logRef:'logs/local-node.log'
      });
    }
  };
  const verifier = deterministicVerifier();
  const directory = path.join(ROOT,'local-process');
  const file = path.join(directory,'run.db');
  const setup = createRunFixture({
    name:'joint-local-process',directory,databaseFile:file,
    adapters:[adapter],verifier
  });
  try {
    assert.equal(setup.repository.listMissionRuns({
      projectId:setup.projectId,missionId:setup.mission.id,limit:20
    }).length,0);
    const prepared = await prepareRun(setup,setup.taskA,'local-node-worktree');
    const claimed = claimRun(setup,prepared.runId);
    const result = await setup.launcher.launch(
      workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-${prepared.runId}`
      }
    );
    assert.equal(counter.calls,1);
    assert.equal(counter.exits.length,1);
    assert.equal(counter.exits[0].exitCode,0);
    assert.equal(result.runState,'blocked');
    assert.equal(result.dispatchStatus,'exited');
    assert.equal(result.exitCode,0);
    assert.equal(result.processId,counter.exits[0].pid);
    assert.equal(setup.repository.getMission(setup.projectId,setup.mission.id).state,'running');
    const launchReplay = await setup.launcher.launch(
      workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-${prepared.runId}`
      }
    );
    assert.equal(launchReplay.replayed,true);
    assert.equal(launchReplay.launchGranted,false);
    assert.equal(counter.calls,1);

    setup.database.close();
    const reopened = openLifecycleDatabase(file);
    try {
      const repository = createRepository({
        database:reopened,clock:() => new Date(FIXTURE_NOW),runtimeMatrix:setup.runtimeMatrix
      });
      const launcher = createMissionRunLauncher({
        repository,runtimeMatrix:setup.runtimeMatrix,adapters:[],
        currentTime:() => FIXTURE_NOW
      });
      const lifecycle = createMissionRunLifecycleService({
        repository,runtimeMatrix:setup.runtimeMatrix,launcher,verifier,
        clock:() => new Date(FIXTURE_NOW)
      });
      const before = lifecycle.status(managerAction(setup,'status'),{
        missionId:setup.mission.id,runId:prepared.runId
      });
      assert.equal(before.runState,'blocked');
      assert.equal(before.processStatus,'exited');
      assert.equal(before.verification.status,'pending');
      assert.equal(before.activeInvocation,false);
      const verified = await lifecycle.verifyRun(managerAction(setup,'verify-run'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,expectedAttempt:1,
        verificationId:'joint-local-verified',
        idempotencyKey:'joint-local-verified'
      });
      assert.equal(verified.outcome,'passed');
      const after = lifecycle.status(managerAction(setup,'status'),{
        missionId:setup.mission.id,runId:prepared.runId
      });
      assert.equal(after.runState,'completed');
      assert.equal(after.verification.status,'passed');
      assert.equal(after.exitCode,0);
      assert.equal(after.processId,counter.exits[0].pid);
      assert.equal(counter.calls,1);
      assert.equal(repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'run.verified',limit:20
      }).length,1);
    } finally {
      reopened.close();
    }
  } finally {
    try { setup.database.close(); } catch { /* reopened test closed it */ }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: J01/J05/J06 local Node execution survives restart at blocked/exited and verifies once');
}

async function enqueueFaultAndReplayCase() {
  const setup = createRunFixture({ name:'joint-enqueue-fault',adapters:[] });
  try {
    const created = setup.lifecycle.createExecutionRun(
      managerAction(setup,'create-run'),{
        missionId:setup.mission.id,taskId:setup.taskA.id,
        idempotencyKey:'enqueue-fault-create'
      }
    );
    const worktree = path.join(setup.root,'enqueue-fault-worktree');
    mkdirSync(worktree,{ recursive:true });
    const bound = await setup.lifecycle.bindWorkspace(
      managerAction(setup,'bind-workspace'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedVersion:created.version,worktreePath:worktree,
        branch:`fixture/${created.runId}`,
        baseCommit:sha256('enqueue-fault-base').slice(0,40),
        idempotencyKey:'enqueue-fault-bind'
      }
    );
    setup.database.exec(`CREATE TRIGGER inject_enqueue_event
      BEFORE INSERT ON run_events WHEN NEW.type='run.queued'
      BEGIN SELECT RAISE(ABORT,'injected_enqueue'); END;`);
    assert.throws(() => setup.lifecycle.enqueueExecutionRun(
      managerAction(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedVersion:bound.version,idempotencyKey:'enqueue-fault-command'
      }
    ),/injected_enqueue/);
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
    }).state,'pending');
    assert.equal(setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId
    }),null);
    assert.equal(setup.database.prepare(`SELECT count(*) n FROM execution_commands
      WHERE mission_id=? AND run_id=? AND operation='enqueue'`).get(
      setup.mission.id,created.runId).n,0);
    setup.database.exec('DROP TRIGGER inject_enqueue_event');
    const queued = setup.lifecycle.enqueueExecutionRun(
      managerAction(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedVersion:bound.version,idempotencyKey:'enqueue-fault-command'
      }
    );
    assert.equal(queued.status,'queued');
    const replay = setup.lifecycle.enqueueExecutionRun(
      managerAction(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedVersion:bound.version,idempotencyKey:'enqueue-fault-command'
      }
    );
    assert.equal(replay.replayed,true);
    assert.equal(setup.database.prepare(`SELECT count(*) n FROM run_events
      WHERE mission_id=? AND run_id=? AND type='run.queued'`).get(
      setup.mission.id,created.runId).n,1);
  } finally {
    setup.cleanup();
  }
  console.log('ok: J06 enqueue event fault rolls back and the same key commits exactly once');
}

async function staleAuthorityAndProfileCase() {
  let preflightCalls = 0;
  let executeCalls = 0;
  const identity = fixtureIdentity();
  const adapter = {
    identity,
    requiredTools:['read_file','write_file','run_tests','create_artifact'],
    enforcement:{
      workspaceContainment:true,environmentWhitelist:true,outputLimit:true,
      cancellation:true,commandPolicy:true,networkDenial:true,
      subagentBounds:true,budgetEnforcement:true
    },
    async preflight() { preflightCalls += 1; },
    async execute(ctx) {
      executeCalls += 1;
      return exitedResult(ctx.runId,'should-not-run',{ exitCode:0 });
    }
  };
  const setup = createRunFixture({ name:'joint-stale-authority',adapters:[adapter] });
  try {
    const prepared = await prepareRun(setup,setup.taskA,'stale-profile-worktree');
    const claimed = claimRun(setup,prepared.runId);
    const beforeRuns = setup.repository.listMissionRuns({
      projectId:setup.projectId,missionId:setup.mission.id,limit:20
    }).length;
    assert.throws(() =>
      setup.lifecycle.createExecutionRun(
        workerAction(setup,'create-run'),{
          missionId:setup.mission.id,taskId:setup.taskA.id,
          idempotencyKey:'worker-cannot-create'
        }
      ),{ code:'PERMISSION_DENIED' }
    );
    assert.throws(() =>
      setup.lifecycle.createExecutionRun(
        { ...managerAction(setup,'create-run') },{
          missionId:setup.mission.id,taskId:setup.taskA.id,
          idempotencyKey:'forged-context-create'
        }
      ),{ code:'PERMISSION_DENIED' }
    );
    const wrongMissionContext = createTrustedMissionRunContext({
      actor:'owner',projectId:setup.projectId,missionId:'other-mission',
      role:'manager',actions:['create-run']
    });
    assert.throws(() =>
      setup.lifecycle.createExecutionRun(wrongMissionContext,{
        missionId:setup.mission.id,taskId:setup.taskA.id,
        idempotencyKey:'cross-mission-create'
      }),{ code:'PERMISSION_DENIED' }
    );
    assert.equal(setup.repository.listMissionRuns({
      projectId:setup.projectId,missionId:setup.mission.id,limit:20
    }).length,beforeRuns);

    setup.repository.updateAgentProfile(setup.projectId,setup.worker.id,{
      expectedVersion:setup.worker.version,reasoningLevel:'low'
    });
    await assert.rejects(
      setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-after-profile-change'
      }),{ code:'RUN_PROFILE_CHANGED' }
    );
    assert.equal(preflightCalls,0);
    assert.equal(executeCalls,0);
    assert.equal(setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
    }).status,'claimed');
    assert.equal(setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
      type:'run.launch_requested',limit:20
    }).length,0);

    setup.database.prepare(`INSERT INTO memberships(
      id,project_id,subject_id,role,status,created_at
    ) VALUES (?,?,?,?,?,?)`).run(
      `${setup.projectId}_other`,`${setup.projectId}`,'other','writer','active',FIXTURE_NOW
    );
    await assert.rejects(
      setup.lifecycle.cancelRun(workerAction(setup,'cancel','other'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedVersion:claimed.version,expectedGeneration:claimed.generation,
        idempotencyKey:'other-worker-cancel'
      }),{ code:'PERMISSION_DENIED' }
    );
    assert.equal(setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
    }).status,'claimed');
    assert.equal(setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
      type:'run.cancel.requested',limit:20
    }).length,0);
    const managerCancel = await setup.lifecycle.cancelRun(
      managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedVersion:claimed.version,expectedGeneration:claimed.generation,
        idempotencyKey:'manager-cancel-claimed'
      }
    );
    assert.equal(managerCancel.status,'closed');
  } finally {
    setup.cleanup();
  }

  const production = createRunFixture({ name:'joint-empty-registry',adapters:[] });
  try {
    const prepared = await prepareRun(production,production.taskA,'empty-registry-worktree');
    const claimed = claimRun(production,prepared.runId);
    await assert.rejects(
      production.launcher.launch(workerAction(production,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'empty-registry-launch'
      }),{ code:'ADAPTER_UNAVAILABLE' }
    );
    assert.equal(production.repository.getRunDispatch({
      projectId:production.projectId,missionId:production.mission.id,runId:prepared.runId
    }).status,'claimed');
    assert.equal(production.repository.listRunEventsAfterCursor({
      projectId:production.projectId,missionId:production.mission.id,runId:prepared.runId,
      type:'run.launch_requested',limit:20
    }).length,0);
  } finally {
    production.cleanup();
  }
  console.log('ok: J02 forged authority, stale Profile, wrong Worker cancel and empty registry fail closed');
}

async function productionVerifierFailsClosedCase() {
  const { adapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','needs trusted verification',`artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const setup = createRunFixture({ name:'joint-no-verifier',adapters:[adapter] });
  try {
    const prepared = await prepareRun(setup,setup.taskA,'no-verifier-worktree');
    const claimed = claimRun(setup,prepared.runId);
    const launched = await setup.launcher.launch(
      workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'no-verifier-launch'
      }
    );
    assert.equal(launched.runState,'blocked');
    const productionLifecycle = createMissionRunLifecycleService({
      repository:setup.repository,runtimeMatrix:setup.runtimeMatrix,
      launcher:setup.launcher,verifier:null,clock:setup.clock
    });
    await assert.rejects(
      productionLifecycle.verifyRun(managerAction(setup,'verify-run'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,expectedAttempt:1,
        verificationId:'must-not-verify',idempotencyKey:'must-not-verify'
      }),{ code:'RUN_VERIFIER_UNAVAILABLE' }
    );
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
    }).state,'blocked');
    assert.equal(setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
      type:'run.verified',limit:20
    }).length,0);
  } finally {
    setup.cleanup();
  }
  const { adapter:throwAdapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','verifier failure keeps pending',
        `artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const throwingSetup = createRunFixture({
    name:'joint-throwing-verifier',adapters:[throwAdapter]
  });
  try {
    const prepared = await prepareRun(throwingSetup,throwingSetup.taskA,'throwing-verifier');
    const claimed = claimRun(throwingSetup,prepared.runId);
    await throwingSetup.launcher.launch(workerAction(throwingSetup,'launch'),{
      runId:prepared.runId,expectedGeneration:claimed.generation,
      idempotencyKey:`launch-${prepared.runId}`
    });
    const throwingLifecycle = createMissionRunLifecycleService({
      repository:throwingSetup.repository,runtimeMatrix:throwingSetup.runtimeMatrix,
      launcher:throwingSetup.launcher,
      verifier:{
        id:'throwing-fixture-verifier',
        async verify() { throw new Error('fixture verifier unavailable'); }
      },
      clock:throwingSetup.clock
    });
    await assert.rejects(
      throwingLifecycle.verifyRun(
        managerAction(throwingSetup,'verify-run'),{
          missionId:throwingSetup.mission.id,runId:prepared.runId,
          expectedGeneration:claimed.generation,expectedAttempt:1,
          verificationId:'throwing-verification',
          idempotencyKey:'throwing-verification'
        }
      ),{ code:'RUN_VERIFICATION_UNAVAILABLE' }
    );
    assert.equal(throwingSetup.repository.getAgentRun({
      projectId:throwingSetup.projectId,missionId:throwingSetup.mission.id,
      id:prepared.runId
    }).state,'blocked');
    assert.equal(throwingSetup.repository.listRunEventsAfterCursor({
      projectId:throwingSetup.projectId,missionId:throwingSetup.mission.id,
      runId:prepared.runId,type:'run.verified',limit:20
    }).length,0);
    assert.equal(throwingSetup.database.prepare(`SELECT count(*) n FROM execution_commands
      WHERE mission_id=? AND run_id=? AND operation='verify'`).get(
      throwingSetup.mission.id,prepared.runId).n,0);
  } finally {
    throwingSetup.cleanup();
  }
  console.log('ok: J05 production verifier remains unavailable and cannot promote exit 0');
}

function runConcurrent(entries) {
  const workers = entries.map(entry => new Worker(new URL(import.meta.url),{
    workerData:entry
  }));
  return new Promise((resolve,reject) => {
    const results = new Array(workers.length);
    let readyCount = 0;
    let completed = 0;
    let released = false;
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(results);
    };
    const timer = setTimeout(() => {
      finish(new Error('Dispatch worker barrier timed out'));
    },15000);
    workers.forEach((worker,index) => {
      worker.on('message',message => {
        if (message?.type === 'ready') {
          readyCount += 1;
          if (readyCount === workers.length) {
            released = true;
            for (const target of workers) target.postMessage({ type:'go' });
          }
          return;
        }
        if (message?.type === 'result' && released) {
          results[index] = message;
          completed += 1;
          if (completed === workers.length) finish();
        }
      });
      worker.once('error',error => finish(error));
      worker.once('exit',code => {
        if (!settled && code !== 0) {
          finish(new Error(`Dispatch worker exited early with code ${code}`));
        }
      });
    });
  }).finally(async () => {
    await Promise.all(workers.map(worker => worker.terminate()));
  });
}

async function concurrentDispatchAndRetryCase() {
  const directory = path.join(ROOT,'dispatch-race');
  const file = path.join(directory,'race.db');
  const countFile = path.join(directory,'invocations.log');
  const setup = createRunFixture({
    name:'joint-dispatch-race',directory,databaseFile:file,
    workerExecutionPolicy:{ ...baseExecutionPolicy(),max_retries:1 },
    workstreams: current => [
      workstream(current,'A'),
      workstream(current,'B'),
      workstream(current,'C')
    ],
    adapters:[]
  });
  let identity;
  try {
    identity = setup.identity;
    const taskRuns = [];
    for (const [index,task] of [
      setup.tasks.find(item => item.workstreamKey === 'A'),
      setup.tasks.find(item => item.workstreamKey === 'B'),
      setup.tasks.find(item => item.workstreamKey === 'C')
    ].entries()) {
      taskRuns.push(await prepareRun(setup,task,`race-worktree-${index}`));
    }
    const occupied = claimRun(setup,taskRuns[0].runId,'worker','claim-occupied-slot');
    assert.equal(occupied.generation,1);
    const now = setup.clock().toISOString();
    setup.database.close();
    const claimResults = await runConcurrent([1,2].map(index => ({
      kind:'claim',file,projectId:setup.projectId,missionId:setup.mission.id,
      actor:'worker',role:'worker',runId:taskRuns[index].runId,
      idempotencyKey:`race-claim-${index}`,now,identity
    })));
    assert.equal(claimResults.filter(result => result.ok).length,1);
    assert.equal(claimResults.filter(result =>
      !result.ok && result.code === 'MISSION_CONCURRENCY_LIMIT').length,1);
    const winner = claimResults.find(result => result.ok).result;
    assert.equal(winner.generation,1);

    const launchResults = await runConcurrent([
      {
        kind:'launch',file,projectId:setup.projectId,missionId:setup.mission.id,
        actor:'worker',role:'worker',runId:winner.runId,expectedGeneration:winner.generation,
        idempotencyKey:'race-launch-left',now,identity,counterFile:countFile
      },
      {
        kind:'launch',file,projectId:setup.projectId,missionId:setup.mission.id,
        actor:'worker',role:'worker',runId:winner.runId,expectedGeneration:winner.generation,
        idempotencyKey:'race-launch-right',now,identity,counterFile:countFile
      }
    ]);
    assert.equal(launchResults.filter(result => result.ok).length,1);
    assert.equal(launchResults.filter(result =>
      !result.ok && result.code === 'RUN_LEASE_NOT_HELD').length,1);
    assert.equal(readFileSync(countFile,'utf8').trim().split(/\r?\n/).length,1);

    const retryResults = await runConcurrent([1,2].map(index => ({
      kind:'retry',file,projectId:setup.projectId,missionId:setup.mission.id,
      actor:'owner',role:'manager',runId:winner.runId,
      expectedGeneration:winner.generation,expectedAttempt:1,
      idempotencyKey:`race-retry-${index}`,now,identity
    })));
    assert.equal(retryResults.filter(result => result.ok).length,1);
    assert.equal(retryResults.filter(result =>
      !result.ok && result.code === 'RUN_RETRY_ALREADY_CREATED').length,1);
    const retryWinner = retryResults.find(result => result.ok).result;
    assert.equal(retryWinner.attempt,2);

    const database = openLifecycleDatabase(file);
    try {
      assert.equal(database.prepare(`SELECT count(*) n FROM run_dispatches
        WHERE mission_id=? AND status='claimed'`).get(setup.mission.id).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM run_dispatches
        WHERE mission_id=? AND status='queued'`).get(setup.mission.id).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM agent_runs
        WHERE mission_id=? AND attempt=2`).get(setup.mission.id).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM agent_runs
        WHERE mission_id=? AND attempt=2 AND id=?`).get(
        setup.mission.id,retryWinner.runId).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM run_events
        WHERE mission_id=? AND type='run.started'`).get(setup.mission.id).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM run_events
        WHERE mission_id=? AND type='executor.exited'`).get(setup.mission.id).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=? AND operation='retry'`).get(setup.mission.id).n,1);
    } finally {
      database.close();
    }
  } finally {
    try { setup.database.close(); } catch { /* closed above */ }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: J03 independent connections arbitrate last slot, launch and retry exactly once');
}

function snapshotVerificationState(setup, runId) {
  return {
    run:setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:runId
    }),
    dispatch:setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId
    }),
    artifacts:setup.repository.listRunArtifacts({
      projectId:setup.projectId,missionId:setup.mission.id,runId,limit:20
    }),
    verifiedEvents:setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId,
      type:'run.verified',limit:20
    }).length,
    artifactEvents:setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId,
      type:'artifact.verification_recorded',limit:20
    }).length,
    receipts:setup.database.prepare(`SELECT count(*) n FROM execution_commands
      WHERE mission_id=? AND run_id=? AND operation='verify'`).get(
      setup.mission.id,runId).n
  };
}

async function transactionFaultInjectionCase() {
  let verifierCalls = 0;
  const verifier = deterministicVerifier({
    mutate(result) {
      verifierCalls += 1;
      return result;
    }
  });
  const { adapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','fault injection output',`artifact_${ctx.runId}`
      );
      await ctx.createArtifact(artifact);
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const setup = createRunFixture({ name:'joint-faults',adapters:[adapter],verifier });
  try {
    const prepared = await prepareRun(setup,setup.taskA,'fault-worktree');
    const claimed = claimRun(setup,prepared.runId);
    await setup.launcher.launch(workerAction(setup,'launch'),{
      runId:prepared.runId,expectedGeneration:claimed.generation,
      idempotencyKey:`launch-${prepared.runId}`
    });
    const verifyInput = {
      missionId:setup.mission.id,runId:prepared.runId,
      expectedGeneration:claimed.generation,expectedAttempt:1,
      verificationId:'fault-verification',idempotencyKey:'fault-verification'
    };
    const before = snapshotVerificationState(setup,prepared.runId);
    const failures = [
      ['state',`CREATE TRIGGER inject_state BEFORE UPDATE OF state ON agent_runs
        WHEN NEW.state='completed'
        BEGIN SELECT RAISE(ABORT,'injected_state'); END;`,'inject_state'],
      ['event',`CREATE TRIGGER inject_event BEFORE INSERT ON run_events
        WHEN NEW.type='run.verified'
        BEGIN SELECT RAISE(ABORT,'injected_event'); END;`,'inject_event'],
      ['artifact',`CREATE TRIGGER inject_artifact BEFORE UPDATE OF verification_status ON artifacts
        BEGIN SELECT RAISE(ABORT,'injected_artifact'); END;`,'inject_artifact'],
      ['receipt',`CREATE TRIGGER inject_receipt BEFORE INSERT ON execution_commands
        WHEN NEW.operation='verify'
        BEGIN SELECT RAISE(ABORT,'injected_receipt'); END;`,'inject_receipt']
    ];
    for (const [label,create,drop] of failures) {
      setup.database.exec(create);
      try {
        await assert.rejects(
          setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),verifyInput),
          new RegExp(`injected_${label}`)
        );
        assert.deepEqual(snapshotVerificationState(setup,prepared.runId),before,label);
      } finally {
        setup.database.exec(`DROP TRIGGER IF EXISTS ${drop}`);
      }
    }
    setup.database.exec(`
      CREATE TABLE commit_fault_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE commit_fault_probe (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES commit_fault_parent(id)
          DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER inject_commit AFTER INSERT ON execution_commands
        WHEN NEW.operation='verify'
        BEGIN INSERT INTO commit_fault_probe(parent_id) VALUES (9001); END;
    `);
    try {
      await assert.rejects(
        setup.lifecycle.verifyRun(managerAction(setup,'verify-run'),verifyInput),
        /FOREIGN KEY/i
      );
      assert.deepEqual(snapshotVerificationState(setup,prepared.runId),before);
      assert.equal(setup.database.prepare('SELECT count(*) n FROM commit_fault_probe').get().n,0);
    } finally {
      setup.database.exec('DROP TRIGGER IF EXISTS inject_commit');
    }

    const verified = await setup.lifecycle.verifyRun(
      managerAction(setup,'verify-run'),verifyInput
    );
    assert.equal(verified.outcome,'passed');
    const after = snapshotVerificationState(setup,prepared.runId);
    assert.equal(after.run.state,'completed');
    assert.equal(after.dispatch.status,'closed');
    assert.equal(after.artifacts[0].verificationStatus,'verified');
    assert.equal(after.verifiedEvents,1);
    assert.equal(after.artifactEvents,1);
    assert.equal(after.receipts,1);
    assert.equal(verifierCalls,6);
    const replay = await setup.lifecycle.verifyRun(
      managerAction(setup,'verify-run'),verifyInput
    );
    assert.equal(replay.replayed,true);
    assert.equal(verifierCalls,6);
  } finally {
    setup.cleanup();
  }

  const recoverySetup = createRunFixture({
    name:'joint-decision-fault',adapters:[]
  });
  try {
    const prepared = await prepareRun(recoverySetup,recoverySetup.taskA,'decision-fault');
    const claimed = claimRun(recoverySetup,prepared.runId);
    recoverySetup.repository.beginRunLaunch({
      projectId:recoverySetup.projectId,missionId:recoverySetup.mission.id,
      runId:prepared.runId,actor:'worker',expectedGeneration:claimed.generation,
      idempotencyKey:'decision-fault-permit'
    });
    recoverySetup.setNow('2026-12-27T08:02:00.000Z');
    recoverySetup.database.exec(`CREATE TRIGGER inject_decision
      BEFORE INSERT ON human_decisions WHEN NEW.type='run_recovery'
      BEGIN SELECT RAISE(ABORT,'injected_decision'); END;`);
    await assert.rejects(
      recoverySetup.recovery.scanMission(
        managerAction(recoverySetup,'recovery-scan'),{
          missionId:recoverySetup.mission.id
        }
      ),/injected_decision/
    );
    assert.equal(recoverySetup.repository.getRunDispatch({
      projectId:recoverySetup.projectId,missionId:recoverySetup.mission.id,
      runId:prepared.runId
    }).status,'starting');
    assert.equal(recoverySetup.database.prepare(`SELECT count(*) n FROM human_decisions
      WHERE mission_id=? AND type='run_recovery'`).get(recoverySetup.mission.id).n,0);
    recoverySetup.database.exec('DROP TRIGGER inject_decision');
    const scanned = await recoverySetup.recovery.scanMission(
      managerAction(recoverySetup,'recovery-scan'),{
        missionId:recoverySetup.mission.id
      }
    );
    assert.equal(scanned.mutations.length,1);
    assert.equal(recoverySetup.database.prepare(`SELECT count(*) n FROM human_decisions
      WHERE mission_id=? AND type='run_recovery'`).get(recoverySetup.mission.id).n,1);
    assert.equal(recoverySetup.database.prepare(`SELECT count(*) n FROM run_events
      WHERE mission_id=? AND type='run.recovery_required'`).get(recoverySetup.mission.id).n,1);
  } finally {
    recoverySetup.cleanup();
  }
  console.log('ok: J09 state, event, artifact, decision, receipt and COMMIT failures roll back and retry once');
}

async function attemptAndTaskArtifactIsolationCase() {
  const { adapter } = createCountingAdapter({
    execute: async (ctx,{ session,calls }) => {
      if (calls === 1) {
        const oldArtifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','artifact from attempt one',
          `artifact_old_${ctx.runId}`
        );
        await ctx.createArtifact(oldArtifact);
        return exitedResult(ctx.runId,session,{
          exitCode:null,processStatus:'crashed',
          error:{ code:'RATE_LIMITED',message:'retryable first attempt failure' }
        });
      }
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const retrySetup = createRunFixture({
    name:'joint-old-artifact',
    workerExecutionPolicy:{ ...baseExecutionPolicy(),max_retries:1 },
    adapters:[adapter]
  });
  try {
    const first = await prepareRun(retrySetup,retrySetup.taskA,'old-attempt-worktree');
    const firstClaim = claimRun(retrySetup,first.runId,'worker','claim-old-attempt');
    await retrySetup.launcher.launch(workerAction(retrySetup,'launch'),{
      runId:first.runId,expectedGeneration:firstClaim.generation,
      idempotencyKey:'launch-old-attempt'
    });
    assert.equal(retrySetup.repository.getAgentRun({
      projectId:retrySetup.projectId,missionId:retrySetup.mission.id,id:first.runId
    }).state,'failed');
    const retried = retrySetup.lifecycle.retryRun(
      managerAction(retrySetup,'retry-run'),{
        missionId:retrySetup.mission.id,runId:first.runId,
        expectedGeneration:firstClaim.generation,expectedAttempt:1,
        idempotencyKey:'retry-old-artifact'
      }
    );
    assert.equal(retried.attempt,2);
    const secondWorktree = path.join(retrySetup.root,'new-attempt-worktree');
    mkdirSync(secondWorktree,{ recursive:true });
    const secondBound = await retrySetup.lifecycle.bindWorkspace(
      managerAction(retrySetup,'bind-workspace'),{
        missionId:retrySetup.mission.id,runId:retried.runId,
        expectedVersion:retried.version,worktreePath:secondWorktree,
        branch:`fixture/${retried.runId}`,
        baseCommit:sha256('new-attempt-base').slice(0,40),
        idempotencyKey:'bind-new-attempt'
      }
    );
    const secondQueued = retrySetup.lifecycle.enqueueExecutionRun(
      managerAction(retrySetup,'enqueue-run'),{
        missionId:retrySetup.mission.id,runId:retried.runId,
        expectedVersion:secondBound.version,idempotencyKey:'enqueue-new-attempt'
      }
    );
    const secondClaim = retrySetup.lifecycle.claimExecutionRun(
      workerAction(retrySetup,'claim-run'),{
        missionId:retrySetup.mission.id,runId:retried.runId,
        ttlSeconds:60,idempotencyKey:'claim-new-attempt'
      }
    );
    await retrySetup.launcher.launch(workerAction(retrySetup,'launch'),{
      runId:retried.runId,expectedGeneration:secondClaim.generation,
      idempotencyKey:'launch-new-attempt'
    });
    assert.equal(retrySetup.repository.listRunArtifacts({
      projectId:retrySetup.projectId,missionId:retrySetup.mission.id,
      runId:retried.runId,limit:20
    }).length,0);
    assert.equal(retrySetup.repository.listRunArtifacts({
      projectId:retrySetup.projectId,missionId:retrySetup.mission.id,
      runId:first.runId,limit:20
    }).length,1);
    const verified = await retrySetup.lifecycle.verifyRun(
      managerAction(retrySetup,'verify-run'),{
        missionId:retrySetup.mission.id,runId:retried.runId,
        expectedGeneration:secondClaim.generation,expectedAttempt:2,
        verificationId:'new-attempt-cannot-reuse-old-artifact',
        idempotencyKey:'new-attempt-cannot-reuse-old-artifact'
      }
    );
    assert.equal(verified.outcome,'failed');
    assert.equal(retrySetup.repository.getAgentRun({
      projectId:retrySetup.projectId,missionId:retrySetup.mission.id,id:retried.runId
    }).state,'failed');
  } finally {
    retrySetup.cleanup();
  }

  let taskCall = 0;
  const { adapter:taskAdapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      taskCall += 1;
      if (taskCall === 1) {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/b/output.txt','belongs only to task B',
          `artifact_task_b_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
      }
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const taskSetup = createRunFixture({
    name:'joint-foreign-task-artifact',
    workstreams:current => [workstream(current,'A'),workstream(current,'B')],
    adapters:[taskAdapter]
  });
  try {
    const taskB = taskSetup.tasks.find(task => task.workstreamKey === 'B');
    const taskA = taskSetup.tasks.find(task => task.workstreamKey === 'A');
    const runB = await prepareRun(taskSetup,taskB,'task-b-artifact-worktree');
    const claimB = claimRun(taskSetup,runB.runId,'worker','claim-task-b-artifact');
    await taskSetup.launcher.launch(workerAction(taskSetup,'launch'),{
      runId:runB.runId,expectedGeneration:claimB.generation,
      idempotencyKey:'launch-task-b-artifact'
    });
    const runA = await prepareRun(taskSetup,taskA,'task-a-artifact-worktree');
    const claimA = claimRun(taskSetup,runA.runId,'worker','claim-task-a-artifact');
    await taskSetup.launcher.launch(workerAction(taskSetup,'launch'),{
      runId:runA.runId,expectedGeneration:claimA.generation,
      idempotencyKey:'launch-task-a-artifact'
    });
    const verifiedB = await taskSetup.lifecycle.verifyRun(
      managerAction(taskSetup,'verify-run'),{
        missionId:taskSetup.mission.id,runId:runB.runId,
        expectedGeneration:claimB.generation,expectedAttempt:1,
        verificationId:'verify-task-b-artifact',
        idempotencyKey:'verify-task-b-artifact'
      }
    );
    assert.equal(verifiedB.outcome,'passed');
    const verifiedA = await taskSetup.lifecycle.verifyRun(
      managerAction(taskSetup,'verify-run'),{
        missionId:taskSetup.mission.id,runId:runA.runId,
        expectedGeneration:claimA.generation,expectedAttempt:1,
        verificationId:'verify-task-a-without-b-artifact',
        idempotencyKey:'verify-task-a-without-b-artifact'
      }
    );
    assert.equal(verifiedA.outcome,'failed');
    assert.equal(taskSetup.repository.listRunArtifacts({
      projectId:taskSetup.projectId,missionId:taskSetup.mission.id,
      runId:runA.runId,limit:20
    }).length,0);
    assert.equal(taskSetup.repository.listRunArtifacts({
      projectId:taskSetup.projectId,missionId:taskSetup.mission.id,
      runId:runB.runId,limit:20
    }).length,1);
  } finally {
    taskSetup.cleanup();
  }
  console.log('ok: J05 old Attempt and other Task artifacts cannot satisfy current verification');
}

async function waitingRestartAndExactExpiryCase() {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const { adapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const input = await ctx.requestInput({
        requestKey:'restart-input',reason:'restart test',
        title:'Wait across instance loss',question:'Continue?',options:['yes'],
        expiresAt:'2099-01-01T00:00:00.000Z'
      });
      const outcome = await Promise.race([
        hold.then(() => 'continue'),
        new Promise(resolve => {
          if (ctx.signal.aborted) resolve('cancel');
          else ctx.signal.addEventListener('abort',() => resolve('cancel'),{ once:true });
        })
      ]);
      if (outcome === 'cancel') {
        return exitedResult(ctx.runId,session,{
          exitCode:null,processStatus:'cancelled'
        });
      }
      await ctx.acknowledgeInput({
        decisionId:input.decisionId,deliveryId:input.deliveryId
      });
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const setup = createRunFixture({ name:'joint-wait-restart',adapters:[adapter] });
  try {
    const prepared = await prepareRun(setup,setup.taskA,'wait-restart-worktree');
    const claimed = claimRun(setup,prepared.runId);
    const launch = setup.launcher.launch(workerAction(setup,'launch'),{
      runId:prepared.runId,expectedGeneration:claimed.generation,
      idempotencyKey:`launch-${prepared.runId}`
    });
    const waiting = await waitFor(
      () => setup.lifecycle.status(workerAction(setup,'status'),{
        missionId:setup.mission.id,runId:prepared.runId
      }),status => status.runState === 'waiting_input'
        && status.pendingInputDecisionIds.length === 1,'waiting input'
    );
    const decisionId = waiting.pendingInputDecisionIds[0];
    setup.governance.resolveHumanDecision(setup.context,{
      missionId:setup.mission.id,runId:prepared.runId,decisionId,
      outcome:'approved',resolution:{ answer:{ value:'approved' } },
      idempotencyKey:'wait-restart-answer'
    });
    const restarted = createMissionRunLifecycleService({
      repository:setup.repository,runtimeMatrix:setup.runtimeMatrix,
      launcher:null,verifier:null,clock:setup.clock
    });
    await assert.rejects(
      restarted.deliverInput(workerAction(setup,'input'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,decisionId,
        deliveryId:'restart-delivery',idempotencyKey:'restart-delivery'
      }),{ code:'RUN_INPUT_SESSION_UNAVAILABLE' }
    );
    assert.equal(setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
      type:'run.input_delivery_requested',limit:20
    }).length,0);
    const liveDelivery = await setup.lifecycle.deliverInput(
      workerAction(setup,'input'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,decisionId,
        deliveryId:'live-delivery',idempotencyKey:'live-delivery'
      }
    );
    assert.equal(liveDelivery.confirmed,false);
    const cancelled = await setup.lifecycle.cancelRun(
      managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,idempotencyKey:'wait-restart-cancel'
      }
    );
    assert.equal(cancelled.status,'cancel_requested');
    const cancelledResult = await launch;
    assert.equal(cancelledResult.runState,'cancelled');
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
    }).state,'cancelled');
    assert.equal(setup.repository.getRunDispatch({
      projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
    }).status,'closed');
  } finally {
    release();
    setup.cleanup();
  }

  let releaseNever;
  const never = new Promise(resolve => { releaseNever = resolve; });
  const { adapter:waitingAdapter } = createCountingAdapter({
    execute: async (ctx,{ session }) => {
      const requested = ctx.requestInput({
        requestKey:'expiry-input',reason:'lease boundary',
        title:'Lease boundary',question:'Wait forever?',options:['yes'],
        expiresAt:'2099-01-01T00:00:00.000Z'
      });
      const outcome = await Promise.race([
        requested.then(input => ({ kind:'input',input })),
        new Promise(resolve => {
          if (ctx.signal.aborted) resolve({ kind:'cancel' });
          else ctx.signal.addEventListener(
            'abort',() => resolve({ kind:'cancel' }),{ once:true }
          );
        })
      ]);
      if (outcome.kind === 'cancel') {
        return exitedResult(ctx.runId,session,{
          exitCode:null,processStatus:'cancelled'
        });
      }
      await never;
      return exitedResult(ctx.runId,session,{ exitCode:0 });
    }
  });
  const expiry = createRunFixture({
    name:'joint-wait-expiry',adapters:[waitingAdapter]
  });
  try {
    const prepared = await prepareRun(expiry,expiry.taskA,'wait-expiry-worktree');
    const claimed = claimRun(expiry,prepared.runId);
    const launch = expiry.launcher.launch(workerAction(expiry,'launch'),{
      runId:prepared.runId,expectedGeneration:claimed.generation,
      idempotencyKey:`launch-${prepared.runId}`
    });
    const waiting = await waitFor(
      () => expiry.lifecycle.status(workerAction(expiry,'status'),{
        missionId:expiry.mission.id,runId:prepared.runId
      }),status => status.runState === 'waiting_input'
        && status.pendingInputDecisionIds.length === 1,'waiting input before expiry'
    );
    const inputDecisionId = waiting.pendingInputDecisionIds[0];
    expiry.setNow(claimed.expiresAt);
    const scanned = await expiry.recovery.scanMission(
      managerAction(expiry,'recovery-scan'),{
        missionId:expiry.mission.id
      }
    );
    assert.equal(scanned.mutations.length,1);
    assert.equal(scanned.mutations[0].status,'uncertain');
    assert.equal(scanned.startedProcesses,0);
    assert.equal(expiry.repository.getHumanDecision({
      projectId:expiry.projectId,missionId:expiry.mission.id,id:inputDecisionId
    }).status,'cancelled');
    assert.equal(expiry.database.prepare(`SELECT count(*) n FROM human_decisions
      WHERE mission_id=? AND type='run_recovery' AND status='pending'`).get(
      expiry.mission.id).n,1);
    expiry.launcher.signalCancellation(
      managerAction(expiry,'cancel'),{
        runId:prepared.runId,expectedGeneration:claimed.generation
      }
    );
    releaseNever();
    const lateOutcome = await launch;
    assert.equal(lateOutcome.processStatus,'unknown');
    assert.equal(lateOutcome.runState,'blocked');
    assert.equal(lateOutcome.stateRecorded,false);
    assert.equal(lateOutcome.error.code,'RUN_LEASE_NOT_HELD');
    assert.equal(expiry.repository.getAgentRun({
      projectId:expiry.projectId,missionId:expiry.mission.id,id:prepared.runId
    }).state,'blocked');
    assert.equal(expiry.repository.getRunDispatch({
      projectId:expiry.projectId,missionId:expiry.mission.id,runId:prepared.runId
    }).status,'uncertain');
  } finally {
    releaseNever();
    expiry.cleanup();
  }
  console.log('ok: J04/J08 lost input session, exact expiry and late worker result stay conservative');
}

async function startLocalServer(databaseFile,dataDirectory) {
  const port = 35000 + Math.floor(Math.random() * 4000);
  const server = spawn(process.execPath,['server/index.js'],{
    cwd:process.cwd(),
    env:{
      SystemRoot:process.env.SystemRoot,
      WINDIR:process.env.WINDIR || process.env.SystemRoot,
      PORT:String(port),HOST:'127.0.0.1',
      MINIMAP_DB_FILE:databaseFile,
      MINIMAP_DATA_DIR:dataDirectory,
      MINIMAP_DATA_FILE:path.join(dataDirectory,'no-legacy.json'),
      MINIMAP_AUTH_MODE:'local'
    },
    stdio:['ignore','pipe','pipe'],
    windowsHide:true
  });
  let log = '';
  server.stdout.on('data',chunk => { log += chunk; });
  server.stderr.on('data',chunk => { log += chunk; });
  const exited = once(server,'exit');
  for (let index = 0; index < 250 && !log.includes('Minimap running at')
      && server.exitCode === null; index += 1) {
    await new Promise(resolve => setTimeout(resolve,40));
  }
  if (!log.includes('Minimap running at')) {
    if (server.exitCode === null) server.kill();
    throw new Error(`Minimap server failed to start: ${log.slice(0,1000)}`);
  }
  return {
    port,server,
    async stop() {
      if (server.exitCode === null) {
        server.kill();
        await exited;
      }
    }
  };
}

async function httpJson(url,method,bodyValue,actor = 'owner') {
  const response = await fetch(url,{
    method,
    headers:{
      accept:'application/json','content-type':'application/json',
      'x-minimap-actor':actor
    },
    ...(bodyValue === undefined ? {} : { body:JSON.stringify(bodyValue) }),
    signal:AbortSignal.timeout(10000)
  });
  return { status:response.status,body:await response.json() };
}

async function httpLifecycleAndLegacyIsolationCase() {
  const directory = path.join(ROOT,'http-lifecycle');
  const file = path.join(directory,'minimap.db');
  const worktree = path.join(directory,'managed-worktree');
  mkdirSync(worktree,{ recursive:true });
  const catalogRow = productionRuntimeMatrix.list().find(row =>
    row.provider === 'openai' && row.executorType === 'cli'
      && row.version === '0.180.0' && row.platform === process.platform
  ) || productionRuntimeMatrix.list()[0];
  const productionIdentity = {
    provider:catalogRow.provider,
    executorType:catalogRow.executorType,
    runtime:catalogRow.runtime,
    version:catalogRow.version,
    model:catalogRow.model,
    platform:catalogRow.platform
  };
  const setup = createRunFixture({
    name:'joint-http',directory,databaseFile:file,adapters:[],
    runtimeMatrix:productionRuntimeMatrix,identity:productionIdentity
  });
  const prefix = setup.prefix;
  const missionId = setup.mission.id;
  const taskA = setup.taskA;
  setup.database.prepare(`INSERT INTO memberships(
    id,project_id,subject_id,role,status,created_at
  ) VALUES (?,?,?,?,?,?)`).run(
    `${setup.projectId}_other`,`${setup.projectId}`,'other','writer','active',FIXTURE_NOW
  );
  setup.database.close();
  const local = await startLocalServer(file,directory);
  let assertionsPassed = false;
  try {
    const base = `http://127.0.0.1:${local.port}/api/v1/projects/${prefix}/missions/${missionId}`;
    const deniedCreate = await httpJson(`${base}/runs`,'POST',{
      taskId:taskA.id,idempotencyKey:'http-worker-create'
    },'worker');
    assert.equal(deniedCreate.status,403);
    assert.equal(deniedCreate.body.error.code,'PERMISSION_DENIED');
    const forged = await httpJson(`${base}/runs`,'POST',{
      taskId:taskA.id,idempotencyKey:'http-forged-create',actor:'owner',role:'admin'
    },'owner');
    assert.equal(forged.status,400);
    assert.equal(forged.body.error.code,'INVALID_RUN_LIFECYCLE_COMMAND');
    const created = await httpJson(`${base}/runs`,'POST',{
      taskId:taskA.id,idempotencyKey:'http-create'
    },'owner');
    assert.equal(created.status,201);
    const runId = created.body.result.runId;
    let version = created.body.result.version;
    const bound = await httpJson(`${base}/runs/${runId}/commands/bind-workspace`,'POST',{
      expectedVersion:version,worktreePath:worktree,
      branch:`fixture/${runId}`,baseCommit:sha256('http-base').slice(0,40),
      idempotencyKey:'http-bind'
    },'owner');
    assert.equal(bound.status,200);
    version = bound.body.result.version;
    const queued = await httpJson(`${base}/runs/${runId}/commands/enqueue`,'POST',{
      expectedVersion:version,idempotencyKey:'http-enqueue'
    },'owner');
    assert.equal(queued.status,200);
    const claimed = await httpJson(`${base}/runs/${runId}/commands/claim`,'POST',{
      ttlSeconds:60,idempotencyKey:'http-claim'
    },'worker');
    assert.equal(claimed.status,200);
    version = claimed.body.result.version;
    const generation = claimed.body.result.generation;
    const wrongCancel = await httpJson(`${base}/runs/${runId}/commands/cancel`,'POST',{
      expectedVersion:version,expectedGeneration:generation,
      idempotencyKey:'http-other-cancel'
    },'other');
    assert.equal(wrongCancel.status,403);
    assert.equal(wrongCancel.body.error.code,'PERMISSION_DENIED');
    const launch = await httpJson(
      `${base}/runs/${runId}/adapter/launch`,'POST',{
        expected_generation:generation,idempotency_key:'http-empty-registry-launch'
      },'worker'
    );
    assert.equal(launch.status,503);
    assert.equal(launch.body.error.code,'ADAPTER_UNAVAILABLE');
    const status = await httpJson(
      `${base}/runs/${runId}/lifecycle-status`,'GET',undefined,'worker'
    );
    assert.equal(status.status,200);
    assert.equal(status.body.result.runState,'dispatching');
    assert.equal(status.body.result.processStatus,'claimed');
    const cancelled = await httpJson(`${base}/runs/${runId}/commands/cancel`,'POST',{
      expectedVersion:version,expectedGeneration:generation,
      idempotencyKey:'http-owner-cancel'
    },'owner');
    assert.equal(cancelled.status,200);
    assert.equal(cancelled.body.result.status,'closed');
    const legacyHeartbeat = await httpJson(
      `http://127.0.0.1:${local.port}/api/v1/tasks/${taskA.ticket}/lease/heartbeat`,
      'POST',{ expected_version:taskA.version,expected_lease_generation:0 },'worker'
    );
    assert.equal(legacyHeartbeat.status,409);
    assert.equal(legacyHeartbeat.body.error.code,'MISSION_RUN_REQUIRED');
    const deniedRecovery = await httpJson(`${base}/recovery/scan`,'POST',{},'worker');
    assert.equal(deniedRecovery.status,403);
    assert.equal(deniedRecovery.body.error.code,'PERMISSION_DENIED');
    const injectedRecovery = await httpJson(
      `${base}/recovery/scan`,'POST',{ scope:'all-projects' },'owner'
    );
    assert.equal(injectedRecovery.status,400);
    assert.equal(injectedRecovery.body.error.code,'INVALID_RUN_LIFECYCLE_COMMAND');
    const recovery = await httpJson(`${base}/recovery/scan`,'POST',{},'owner');
    assert.equal(recovery.status,200);
    assert.equal(recovery.body.result.startedProcesses,0);
    assertionsPassed = true;
  } finally {
    await local.stop();
    if (assertionsPassed) {
      const database = openLifecycleDatabase(file);
      try {
        const run = database.prepare(`SELECT id FROM agent_runs
          WHERE mission_id=? AND task_id=?`).get(missionId,taskA.id);
        assert.ok(run?.id);
        assert.equal(database.prepare(`SELECT count(*) n FROM run_events
          WHERE mission_id=? AND run_id=? AND type='run.launch_requested'`).get(
          missionId,run.id).n,0);
        assert.equal(database.prepare(`SELECT lease_owner FROM tasks
          WHERE id=?`).get(taskA.id).lease_owner,null);
      } finally {
        database.close();
      }
    }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: J02/J03 HTTP lifecycle, role boundaries, empty registry and legacy Task isolation');
}

async function dispatchWorker() {
  const database = openLifecycleDatabase(workerData.file);
  try {
    const runtimeMatrix = createFixtureRuntimeMatrix({
      identity:workerData.identity,statuses:completeSupportedStatuses()
    });
    const clock = () => new Date(workerData.now);
    const repository = createRepository({ database,clock,runtimeMatrix });
    const trusted = createTrustedMissionRunContext({
      actor:workerData.actor,
      projectId:workerData.projectId,
      missionId:workerData.missionId,
      role:workerData.role,
      actions:[workerData.kind === 'claim' ? 'claim-run'
        : workerData.kind === 'retry' ? 'retry-run' : 'launch']
    });
    const launcher = createMissionRunLauncher({
      repository,runtimeMatrix,
      adapters:workerData.kind === 'launch' ? [{
        identity:workerData.identity,
        requiredTools:['read_file','write_file','run_tests','create_artifact'],
        enforcement:{
          workspaceContainment:true,environmentWhitelist:true,outputLimit:true,
          cancellation:true,commandPolicy:true,networkDenial:true,
          subagentBounds:true,budgetEnforcement:true
        },
        async execute(context) {
          appendFileSync(workerData.counterFile,`${process.pid}\n`);
          const session = `thread-${process.pid}-${context.runId}`;
          await context.onStarted({ runtimeSessionId:session,processId:process.pid });
          return {
            runId:context.runId,
            runtimeSessionId:session,
            processId:process.pid,
            processStatus:'crashed',
            exitCode:null,
            exitSignal:null,
            logRef:null,
            events:[],
            usage:null,
            error:{ code:'RATE_LIMITED',message:'deterministic retryable failure' },
            verification:{ status:'pending',passed:false,independent:false }
          };
        }
      }] : [],
      currentTime:() => workerData.now
    });
    const lifecycle = createMissionRunLifecycleService({
      repository,runtimeMatrix,launcher,verifier:null,clock
    });
    parentPort.postMessage({ type:'ready' });
    await new Promise(resolve => parentPort.once('message',resolve));
    let result;
    if (workerData.kind === 'claim') {
      result = lifecycle.claimExecutionRun(trusted,{
        missionId:workerData.missionId,runId:workerData.runId,
        ttlSeconds:60,idempotencyKey:workerData.idempotencyKey
      });
    } else if (workerData.kind === 'launch') {
      result = await launcher.launch(trusted,{
        runId:workerData.runId,expectedGeneration:workerData.expectedGeneration,
        idempotencyKey:workerData.idempotencyKey
      });
    } else {
      result = lifecycle.retryRun(trusted,{
        missionId:workerData.missionId,runId:workerData.runId,
        expectedGeneration:workerData.expectedGeneration,
        expectedAttempt:workerData.expectedAttempt,
        idempotencyKey:workerData.idempotencyKey
      });
    }
    parentPort.postMessage({ type:'result',ok:true,result });
  } catch (error) {
    parentPort.postMessage({
      type:'result',ok:false,code:error?.code || 'DISPATCH_WORKER_ERROR',
      status:error?.status || 500
    });
  } finally {
    database.close();
  }
}

async function main() {
  lifecycleErrorTaxonomyCase();
  await localProcessRestartCase();
  await enqueueFaultAndReplayCase();
  await staleAuthorityAndProfileCase();
  await productionVerifierFailsClosedCase();
  await concurrentDispatchAndRetryCase();
  await transactionFaultInjectionCase();
  await attemptAndTaskArtifactIsolationCase();
  await waitingRestartAndExactExpiryCase();
  await httpLifecycleAndLegacyIsolationCase();
  console.log('Run lifecycle joint acceptance passed');
}

if (!isMainThread) {
  await dispatchWorker();
} else {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    if (ROOT) rmSync(ROOT,{ recursive:true,force:true });
  });
}
