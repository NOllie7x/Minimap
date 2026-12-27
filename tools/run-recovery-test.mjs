import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  createCountingAdapter, createRunFixture, deterministicVerifier,
  exitedResult, openLifecycleDatabase, sha256, trustedRun, writeArtifactFixture
} from './run-lifecycle-fixture.mjs';
import { createRepository } from '../server/repository.js';
import { createMissionRunRecoveryService } from '../server/mission-run-recovery.js';
import { createGitWorkspaceObserver } from '../server/git-workspace-observer.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { createCliAdapter } from '../server/runtime-adapters.js';
import { spawnWindowsJobProcess } from '../server/windows-job-runner.js';
import {
  baseExecutionPolicy, completeSupportedStatuses, createFixtureRuntimeMatrix, fixtureIdentity
} from './runtime-integration-fixture.mjs';
import {
  inspectOwnedProcesses, sameProcessIdentity, terminateOwnedProcesses
} from '../server/process-tree.js';

const ROOT = isMainThread
  ? mkdtempSync(path.join(tmpdir(),'minimap-run-recovery-'))
  : null;

function manager(setup, action) {
  return trustedRun(setup,action,{ actor:'owner',role:'manager' });
}

function worker(setup, action) {
  return trustedRun(setup,action,{ actor:'worker',role:'worker' });
}

async function waitFor(read, predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve,10));
  }
}

function resolveGitExecutable() {
  if (process.platform === 'win32') {
    const where = path.join(
      process.env.SystemRoot || process.env.WINDIR || '',
      'System32','where.exe'
    );
    if (existsSync(where)) {
      try {
        return execFileSync(where,['git.exe'],{ encoding:'utf8' })
          .split(/\r?\n/).map(line => line.trim()).find(file =>
            file && path.isAbsolute(file) && existsSync(file)) || null;
      } catch { return null; }
    }
    return null;
  }
  return ['/usr/bin/git','/usr/local/bin/git','/opt/homebrew/bin/git']
    .find(file => existsSync(file)) || null;
}

function gitEnvironment(gitExecutable) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || '';
  const gitHome = path.dirname(path.dirname(gitExecutable));
  const pathParts = [
    path.dirname(gitExecutable),
    path.join(gitHome,'bin'),
    path.join(gitHome,'mingw64','bin'),
    path.join(systemRoot,'System32')
  ].filter(Boolean);
  return {
    SystemRoot:systemRoot,
    WINDIR:systemRoot,
    PATH:pathParts.join(path.delimiter),
    HOME:ROOT,
    USERPROFILE:ROOT,
    TEMP:ROOT,
    TMP:ROOT,
    GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:process.platform === 'win32' ? 'NUL' : os.devNull,
    GIT_TERMINAL_PROMPT:'0'
  };
}

function runGit(gitExecutable,args,{ cwd=ROOT, env=gitEnvironment(gitExecutable) } = {}) {
  return execFileSync(gitExecutable,[
    '-c','user.name=Minimap Fixture',
    '-c','user.email=minimap@example.invalid',
    '-c','commit.gpgsign=false',
    '-C',cwd,
    ...args
  ],{ cwd,env,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'] }).trim();
}

function initializeGitRepository(directory) {
  mkdirSync(path.join(directory,'src'),{ recursive:true });
  const gitExecutable = resolveGitExecutable();
  if (!gitExecutable) throw new Error('No trusted local Git executable found for fixture');
  const env = gitEnvironment(gitExecutable);
  execFileSync(gitExecutable,['init','--initial-branch=main',directory],{
    cwd:ROOT,env,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']
  });
  writeFileSync(path.join(directory,'src','tracked.txt'),'tracked original\n');
  runGit(gitExecutable,['add','src/tracked.txt'],{ cwd:directory,env });
  runGit(gitExecutable,['commit','-m','fixture base'],{ cwd:directory,env });
  return {
    gitExecutable,env,
    head:runGit(gitExecutable,['rev-parse','HEAD'],{ cwd:directory,env })
  };
}

async function prepareRecoveryState(setup, state) {
  const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
    missionId:setup.mission.id,
    taskId:setup.taskA.id,
    idempotencyKey:`recovery-create-${state}`
  });
  if (state === 'pending') return { runId:created.runId,generation:0,version:created.version };
  const worktree = path.join(setup.root,`state-${state}`);
  mkdirSync(worktree,{ recursive:true });
  const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
    missionId:setup.mission.id,
    runId:created.runId,
    expectedVersion:created.version,
    worktreePath:worktree,
    branch:`fixture/${state}/${created.runId}`,
    baseCommit:sha256(`state:${state}`).slice(0,40),
    idempotencyKey:`recovery-bind-${state}`
  });
  if (state === 'cancelled_pending') {
    await setup.lifecycle.cancelRun(manager(setup,'cancel'),{
      missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
      idempotencyKey:`recovery-cancel-${state}`
    });
    return { runId:created.runId,generation:0,version:bound.version+1 };
  }
  const queued = setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
    missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
    idempotencyKey:`recovery-enqueue-${state}`
  });
  if (state === 'queued') return { runId:created.runId,generation:0,version:queued.version };
  const claimed = setup.lifecycle.claimExecutionRun(worker(setup,'claim-run'),{
    missionId:setup.mission.id,runId:created.runId,ttlSeconds:60,
    idempotencyKey:`recovery-claim-${state}`
  });
  if (state === 'claimed_active') {
    return { runId:created.runId,generation:claimed.generation,version:claimed.version };
  }
  if (state === 'claimed_expired') {
    setup.setNow('2026-12-27T08:01:00.000Z');
    return { runId:created.runId,generation:claimed.generation,version:claimed.version };
  }
  const permit = setup.repository.beginRunLaunch({
    projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
    actor:'worker',expectedGeneration:claimed.generation,
    idempotencyKey:`recovery-permit-${state}`
  });
  if (state === 'starting_active') {
    return { runId:created.runId,generation:claimed.generation,version:permit.version };
  }
  if (state === 'starting_expired') {
    setup.setNow('2026-12-27T08:01:00.000Z');
    return { runId:created.runId,generation:claimed.generation,version:permit.version };
  }
  const started = setup.repository.confirmRunStarted({
    projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
    actor:'worker',expectedGeneration:claimed.generation,
    idempotencyKey:`recovery-start-${state}`,
    executorSessionId:`session-${created.runId}`,processId:null
  });
  if (state === 'running_active') {
    return { runId:created.runId,generation:claimed.generation,version:started.version };
  }
  if (state === 'waiting_active') {
    setup.repository.beginRunInputWait({
      projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
      actor:'worker',expectedGeneration:claimed.generation,
      idempotencyKey:`recovery-wait-${state}`,
      requestKey:'recovery-input',reason:'need input',title:'Input',
      question:'Provide input?',options:['yes'],expiresAt:null
    });
    return { runId:created.runId,generation:claimed.generation,version:started.version+1 };
  }
  if (state === 'uncertain') {
    const uncertain = setup.repository.markRunUncertain({
      projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
      actor:'worker',expectedGeneration:claimed.generation,
      idempotencyKey:`recovery-uncertain-${state}`,
      failureCode:'EXECUTION_UNCERTAIN',failureSummary:'fixture lost worker'
    });
    return {
      runId:created.runId,generation:claimed.generation,
      version:uncertain.version,decisionId:uncertain.decisionId
    };
  }
  if (state === 'exited') {
    setup.repository.recordRunExit({
      projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
      actor:'worker',expectedGeneration:claimed.generation,
      idempotencyKey:`recovery-exit-${state}`,exitCode:0
    });
    return { runId:created.runId,generation:claimed.generation,version:started.version+1 };
  }
  if (state === 'failed') {
    setup.repository.recordFailedRun({
      projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
      actor:'worker',expectedGeneration:claimed.generation,
      idempotencyKey:`recovery-fail-${state}`,failureCode:'AUTH_FAILED',
      failureSummary:'fixture auth failed',exitCode:null
    });
    return { runId:created.runId,generation:claimed.generation,version:started.version+1 };
  }
  throw new Error(`Unknown recovery state ${state}`);
}

async function classificationAndStartupScanCase() {
  const expectations = new Map([
    ['pending','not_queued'],
    ['queued','queued_no_permit'],
    ['claimed_active','claimed_active'],
    ['claimed_expired','queued_no_permit'],
    ['starting_active','starting_active'],
    ['starting_expired','manual_recovery'],
    ['running_active','running_active'],
    ['waiting_active','waiting_input_active'],
    ['uncertain','manual_recovery'],
    ['exited','awaiting_verification'],
    ['cancelled_pending','cancelled_closed'],
    ['failed','failed_closed']
  ]);
  const results = {};
  for (const [state,expected] of expectations) {
    const setup = createRunFixture({ name:`recovery-${state}`,adapters:[] });
    try {
      const prepared = await prepareRecoveryState(setup,state);
      const scan = await setup.recovery.scanMission(manager(setup,'recovery-scan'),{
        missionId:setup.mission.id
      });
      const observation = scan.records.find(record => record.runId === prepared.runId);
      assert.ok(observation,state);
      assert.equal(observation.classification,expected,state);
      assert.equal(scan.startedProcesses,0,state);
      if (state === 'claimed_expired') {
        assert.equal(scan.mutations.length,1,state);
        assert.equal(scan.mutations[0].status,'queued',state);
        assert.equal(observation.occupiesSlot,false,state);
      } else if (state === 'starting_expired') {
        assert.equal(scan.mutations.length,1,state);
        assert.equal(scan.mutations[0].status,'uncertain',state);
        assert.ok(scan.mutations[0].decisionId,state);
        assert.equal(observation.occupiesSlot,true,state);
      } else {
        assert.equal(scan.mutations.length,0,state);
      }
      const repeated = await setup.recovery.inspectMission(
        manager(setup,'recovery-inspect'),{ missionId:setup.mission.id }
      );
      assert.equal(repeated.records.find(record => record.runId === prepared.runId).classification,
        expected,state);
      results[state] = {
        classification:observation.classification,
        mutations:scan.mutations.length,
        occupiesSlot:observation.occupiesSlot
      };
    } finally { setup.cleanup(); }
  }
  {
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','closed complete',`artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:'recovery-completed',adapters:[adapter],verifier:deterministicVerifier()
    });
    try {
      const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
        missionId:setup.mission.id,taskId:setup.taskA.id,idempotencyKey:'completed-create'
      });
      const worktree = path.join(setup.root,'completed-worktree');
      mkdirSync(worktree,{ recursive:true });
      const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
        missionId:setup.mission.id,runId:created.runId,expectedVersion:created.version,
        worktreePath:worktree,branch:`fixture/${created.runId}`,
        baseCommit:sha256('completed').slice(0,40),idempotencyKey:'completed-bind'
      });
      const queued = setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
        idempotencyKey:'completed-enqueue'
      });
      const claimed = setup.lifecycle.claimExecutionRun(worker(setup,'claim-run'),{
        missionId:setup.mission.id,runId:created.runId,ttlSeconds:60,
        idempotencyKey:'completed-claim'
      });
      await setup.launcher.launch(worker(setup,'launch'),{
        runId:created.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'completed-launch'
      });
      await setup.lifecycle.verifyRun(manager(setup,'verify-run'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedGeneration:claimed.generation,expectedAttempt:1,
        verificationId:'completed-verify',idempotencyKey:'completed-verify'
      });
      const observation = setup.recovery.classify({
        id:created.runId,project_id:setup.projectId,mission_id:setup.mission.id,
        task_id:setup.taskA.id,attempt:1,lease_generation:claimed.generation,
        state:'completed',dispatch_status:'closed',lease_owner:null,
        lease_expires_at:null,executor_session_id:null,process_id:null,
        recovery_decision_id:null,worktree_path:worktree
      });
      assert.equal(observation.classification,'verified_complete');
      assert.equal(observation.occupiesSlot,false);
    } finally { setup.cleanup(); }
  }
  {
    const setup = createRunFixture({ name:'startup-idempotence',adapters:[] });
    try {
      await prepareRecoveryState(setup,'starting_expired');
      const first = await setup.recovery.recoverOnStartup();
      assert.equal(first.startedProcesses,0);
      assert.equal(first.mutations.length,1);
      const decisions = setup.database.prepare(`SELECT count(*) n FROM human_decisions
        WHERE type='run_recovery'`).get().n;
      const second = await setup.recovery.recoverOnStartup();
      assert.equal(second.mutations.length,0);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM human_decisions
        WHERE type='run_recovery'`).get().n,decisions);
      assert.equal(setup.database.prepare(
        "SELECT count(*) n FROM run_events WHERE type='run.recovery_required'"
      ).get().n,1);
    } finally { setup.cleanup(); }
  }
  console.log('ok: H01/H03 startup scans all states without spawning and keeps recovery mutations idempotent');
}

async function probeIdentityAndRetirementCase() {
  let hostId = 'fixture-host';
  let probeMode = 'exact';
  let instanceId = 'instance-original';
  let workspaceDigest = sha256('workspace-before');
  let workspaceAccepted = true;
  const probe = async input => {
    if (probeMode === 'throw') throw Object.assign(new Error('probe unavailable'),{ code:'PROBE_DOWN' });
    return {
      verified:probeMode !== 'unverified',
      resumeProtocol:probeMode !== 'no-resume',
      hostId:probeMode === 'wrong-host' ? 'other-host' : hostId,
      instanceId:probeMode === 'missing-instance' ? null : instanceId,
      runId:probeMode === 'wrong-run' ? 'other-run' : input.runId,
      attempt:input.attempt,
      generation:input.generation,
      sessionId:probeMode === 'wrong-session' ? 'other-session' : input.sessionId,
      processId:input.processId,
      observedAt:probeMode === 'stale'
        ? '2026-12-27T07:59:00.000Z' : input.observedAt
    };
  };
  const workspaceObserver = {
    async inspect() {
      return {
        available:true,accepted:workspaceAccepted,clean:false,
        reason:workspaceAccepted ? null : 'WORKSPACE_NOT_REPOSITORY_ROOT',
        branch:'fixture/branch',headCommit:'a'.repeat(40),baseCommitPresent:true,
        branchDrift:false,headDrift:false,modifiedCount:1,untrackedCount:0,
        files:[{path:'src/a/dirty.txt',status:' M',contentDigest:sha256('dirty'),fileAvailable:true}],
        snapshotDigest:workspaceDigest
      };
    }
  };
  const setup = createRunFixture({
    name:'probe-identity',
    adapters:[],
    workspaceObserver,
    probe,
    recoveryOptions:{ hostIdentity:hostId,probeMaxAgeMs:30000 }
  });
  try {
    const prepared = await prepareRecoveryState(setup,'running_active');
    const exact = await setup.recovery.inspectMission(manager(setup,'recovery-inspect'),{
      missionId:setup.mission.id
    });
    const exactRecord = exact.records.find(record => record.runId === prepared.runId);
    assert.equal(exactRecord.classification,'recoverable_session_candidate');
    assert.equal(exactRecord.confidence,'verified');
    assert.equal(exactRecord.probe.reason,'EXACT_SESSION_MATCH');
    assert.equal(setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
    }).state,'running');
    assert.equal(setup.database.prepare('SELECT count(*) n FROM agent_runs WHERE mission_id=?')
      .get(setup.mission.id).n,1);

    const rejectedCases = [
      ['wrong-session','PROBE_IDENTITY_MISMATCH'],
      ['wrong-host','PROBE_IDENTITY_MISMATCH'],
      ['wrong-run','PROBE_IDENTITY_MISMATCH'],
      ['missing-instance','PROBE_IDENTITY_MISMATCH'],
      ['stale','PROBE_EVIDENCE_STALE'],
      ['no-resume','RESUME_PROTOCOL_UNVERIFIED'],
      ['throw','PROBE_DOWN']
    ];
    for (const [mode,reason] of rejectedCases) {
      probeMode = mode;
      const result = await setup.recovery.inspectMission(manager(setup,'recovery-inspect'),{
        missionId:setup.mission.id
      });
      const record = result.records.find(item => item.runId === prepared.runId);
      assert.equal(record.classification,'running_active',mode);
      assert.equal(record.probeReason,reason,mode);
    }

    probeMode = 'exact';
    workspaceAccepted = false;
    const rejectedWorkspace = await setup.recovery.inspectMission(
      manager(setup,'recovery-inspect'),{ missionId:setup.mission.id }
    );
    const workspaceRejected = rejectedWorkspace.records.find(
      record => record.runId === prepared.runId
    );
    assert.equal(workspaceRejected.classification,'manual_recovery');
    assert.equal(workspaceRejected.probeReason,'WORKSPACE_NOT_REPOSITORY_ROOT');
    workspaceAccepted = true;
    instanceId = 'instance-reused-pid';
    const drifted = await setup.recovery.inspectMission(manager(setup,'recovery-inspect'),{
      missionId:setup.mission.id
    });
    const instanceDrift = drifted.records.find(record => record.runId === prepared.runId);
    assert.equal(instanceDrift.classification,'manual_recovery');
    assert.equal(instanceDrift.probeReason,'PROBE_INSTANCE_DRIFT');

    workspaceDigest = sha256('workspace-replaced');
    const replaced = await setup.recovery.inspectMission(manager(setup,'recovery-inspect'),{
      missionId:setup.mission.id
    });
    const workspaceDrift = replaced.records.find(record => record.runId === prepared.runId);
    assert.equal(workspaceDrift.classification,'manual_recovery');
    assert.equal(workspaceDrift.probeReason,'WORKSPACE_SNAPSHOT_DRIFT');
    assert.equal(sameProcessIdentity(
      { pid:10,creation:'2026-01-01',commandLine:'node --token=a' },
      { pid:10,creation:'2026-01-01',commandLine:'node --token=a' }
    ),true);
    assert.equal(sameProcessIdentity(
      { pid:10,creation:'2026-01-01',commandLine:'node --token=a' },
      { pid:10,creation:'2026-01-02',commandLine:'node --token=a' }
    ),false);
  } finally { setup.cleanup(); }

  {
    const probe = async input => ({
      verified:true,resumeProtocol:true,hostId:'unknown-capability-host',
      instanceId:'unknown-capability-instance',runId:input.runId,
      attempt:input.attempt,generation:input.generation,
      sessionId:input.sessionId,processId:input.processId,
      observedAt:input.observedAt
    });
    const setup = createRunFixture({
      name:'recovery-resume-unknown',
      capabilityStatuses:completeSupportedStatuses({ supports_resume:'unknown' }),
      workspaceObserver:{
        async inspect() {
          return {
            available:true,accepted:true,clean:true,reason:null,
            branch:'fixture/branch',headCommit:'b'.repeat(40),baseCommitPresent:true,
            branchDrift:false,headDrift:false,modifiedCount:0,untrackedCount:0,
            files:[],snapshotDigest:sha256('clean-unknown-resume')
          };
        }
      },
      probe,
      recoveryOptions:{ hostIdentity:'unknown-capability-host' }
    });
    try {
      const prepared = await prepareRecoveryState(setup,'running_active');
      const result = await setup.recovery.inspectMission(
        manager(setup,'recovery-inspect'),{ missionId:setup.mission.id }
      );
      const record = result.records.find(item => item.runId === prepared.runId);
      assert.equal(record.classification,'running_active');
      assert.equal(record.probeReason,'RESUME_CAPABILITY_UNKNOWN');
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).state,'running');
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'recovery-retire',adapters:[] });
    try {
      const prepared = await prepareRecoveryState(setup,'uncertain');
      assert.throws(() => setup.recovery.retireUncertain(
        manager(setup,'recovery-retire'),
        {
          missionId:setup.mission.id,runId:prepared.runId,
          decisionId:prepared.decisionId,idempotencyKey:'retire-before-approval'
        }
      ),{ code:'RECOVERY_NOT_CONFIRMED' });
      setup.governance.resolveHumanDecision(setup.context,{
        missionId:setup.mission.id,
        runId:prepared.runId,
        decisionId:prepared.decisionId,
        outcome:'approved',
        resolution:{
          stopped:true,workspacePreserved:true,
          evidence:'fixture independently verified process stopped and workspace retained'
        },
        idempotencyKey:'approve-recovery-retire'
      });
      const approvedDecision = setup.repository.getHumanDecision({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.decisionId
      });
      assert.equal(approvedDecision.status,'approved');
      assert.equal(approvedDecision.resolution.stopped,true);
      assert.equal(approvedDecision.resolution.workspacePreserved,true);
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
      }).recoveryDecisionId,prepared.decisionId);
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).state,'blocked');
      const retired = setup.recovery.retireUncertain(
        manager(setup,'recovery-retire'),
        {
          missionId:setup.mission.id,runId:prepared.runId,
          decisionId:prepared.decisionId,idempotencyKey:'retire-approved'
        }
      );
      assert.equal(retired.status,'closed');
      const replay = setup.recovery.retireUncertain(
        manager(setup,'recovery-retire'),
        {
          missionId:setup.mission.id,runId:prepared.runId,
          decisionId:prepared.decisionId,idempotencyKey:'retire-approved'
        }
      );
      assert.equal(replay.replayed,true);
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      });
      assert.equal(run.state,'failed');
      assert.equal(run.failureCode,'RECOVERY_RETIRED');
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
      }).status,'closed');
      assert.equal(setup.repository.listMissionRuns({
        projectId:setup.projectId,missionId:setup.mission.id,limit:200
      }).length,1);
    } finally { setup.cleanup(); }
  }
  console.log('ok: H02/H04/H06 exact session identity is candidate-only and retirement needs explicit evidence');
}

async function diagnosticsCase() {
  const base = mkdtempSync(path.join(tmpdir(),'minimap-recovery-diagnostic-'));
  const managedRoot = path.join(base,'managed');
  const inaccessibleRoot = path.join(base,'not-a-directory');
  const missingRoot = path.join(base,'missing-root');
  mkdirSync(managedRoot,{ recursive:true });
  writeFileSync(inaccessibleRoot,'not a directory');
  const orphanProcessProvider = async () => [{
    runId:null,
    processId:424242,
    ownershipToken:'diagnostic-token-value',
    verified:false,
    reason:'managed process token has no active Run'
  }];
  const setup = createRunFixture({
    name:'diagnostic',
    directory:base,
    databaseFile:path.join(base,'diagnostic.db'),
    adapters:[],
    recoveryOptions:{
      managedRoots:[managedRoot,missingRoot,inaccessibleRoot],
      orphanProcessProvider
    }
  });
  try {
    const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
      missionId:setup.mission.id,taskId:setup.taskA.id,idempotencyKey:'diagnostic-create'
    });
    const knownWorktree = path.join(managedRoot,'known-run');
    mkdirSync(knownWorktree,{ recursive:true });
    const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
      missionId:setup.mission.id,runId:created.runId,expectedVersion:created.version,
      worktreePath:knownWorktree,branch:`fixture/${created.runId}`,
      baseCommit:sha256('known').slice(0,40),idempotencyKey:'diagnostic-bind'
    });
    await setup.lifecycle.cancelRun(manager(setup,'cancel'),{
      missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
      idempotencyKey:'diagnostic-cancel'
    });
    rmSync(knownWorktree,{ recursive:true,force:true });
    mkdirSync(path.join(managedRoot,'orphan-workspace'),{ recursive:true });
    const first = await setup.recovery.diagnose(manager(setup,'recovery-diagnose'),{
      missionId:setup.mission.id
    });
    const kinds = new Set(first.diagnostics.map(item => item.kind));
    for (const expected of [
      'workspace_missing','orphan_workspace','orphan_process',
      'managed_root_unavailable','managed_root_inaccessible'
    ]) assert.equal(kinds.has(expected),true,expected);
    assert.ok(first.diagnostics.every(item => item.autoHandlingAllowed === false));
    const diagnosticEvents = setup.database.prepare(`SELECT count(*) n FROM run_events
      WHERE mission_id=? AND type='run.recovery.diagnostic'`).get(setup.mission.id).n;
    const second = await setup.recovery.diagnose(manager(setup,'recovery-diagnose'),{
      missionId:setup.mission.id
    });
    assert.equal(second.diagnostics.length,first.diagnostics.length);
    assert.equal(setup.database.prepare(`SELECT count(*) n FROM run_events
      WHERE mission_id=? AND type='run.recovery.diagnostic'`).get(setup.mission.id).n,
    diagnosticEvents);
    assert.equal(second.startedProcesses,0);
  } finally {
    try { setup.database.close(); } catch { /* already closed */ }
    rmSync(base,{ recursive:true,force:true });
  }
  console.log('ok: H05 managed-root, orphan workspace/process and missing resource diagnostics dedupe safely');
}

async function windowsProcessTreeCase() {
  if (process.platform !== 'win32') {
    console.log('note: H07 Windows process tree requires win32; skipped on this host');
    return;
  }
  const fixture = fileURLToPath(new URL('./run-process-tree-fixture.mjs', import.meta.url));
  const ownedToken = `owned_${randomBytes(16).toString('hex')}`;
  const unrelatedToken = `other_${randomBytes(16).toString('hex')}`;
  const manifest = path.join(ROOT,'process-tree-manifest');
  const unrelatedManifest = path.join(ROOT,'process-tree-unrelated');
  const root = spawn(process.execPath,[
    fixture,'--role','parent','--token',ownedToken,'--manifest',manifest,'--keep-ms','30000'
  ],{ shell:false,windowsHide:true,stdio:'ignore' });
  const unrelated = spawn(process.execPath,[
    fixture,'--role','parent','--token',unrelatedToken,
    '--manifest',unrelatedManifest,'--keep-ms','30000'
  ],{ shell:false,windowsHide:true,stdio:'ignore' });
  try {
    await waitFor(
      () => [
        `${manifest}.parent`,`${manifest}.child`,`${manifest}.grandchild`,
        `${unrelatedManifest}.parent`,`${unrelatedManifest}.child`,`${unrelatedManifest}.grandchild`
      ].map(file => existsSync(file)),
      values => values.every(Boolean),
      'three-level process manifests'
    );
    const identity = [
      JSON.parse(readFileSync(`${manifest}.parent`,'utf8')),
      JSON.parse(readFileSync(`${manifest}.child`,'utf8')),
      JSON.parse(readFileSync(`${manifest}.grandchild`,'utf8'))
    ];
    const pids = identity.map(item => item.pid);
    assert.equal(pids[0],root.pid);
    assert.equal(new Set(pids).size,3);
    const before = await inspectOwnedProcesses(ownedToken);
    assert.equal(before.ok,true);
    assert.equal(before.processes.length,3);
    assert.deepEqual(before.processes.map(item => item.pid).sort((a,b) => a-b),
      [...pids].sort((a,b) => a-b));
    assert.ok(before.processes.every(item =>
      sameProcessIdentity(item,item)));
    const unrelatedBefore = await inspectOwnedProcesses(unrelatedToken);
    assert.equal(unrelatedBefore.ok,true);
    assert.equal(unrelatedBefore.processes.length,3);

    const stopped = await terminateOwnedProcesses(ownedToken,{
      rootPid:root.pid,waitMs:8000,timeoutMs:10000
    });
    assert.equal(stopped.confirmed,true);
    assert.equal(stopped.identityVerified,true);
    assert.equal(stopped.observed.length,3);
    assert.equal(stopped.remaining.length,0);
    const after = await inspectOwnedProcesses(ownedToken);
    assert.equal(after.ok,true);
    assert.equal(after.processes.length,0);
    const unrelatedAfter = await inspectOwnedProcesses(unrelatedToken);
    assert.equal(unrelatedAfter.ok,true);
    assert.equal(unrelatedAfter.processes.length,3);
    assert.ok(unrelatedAfter.processes.every(item => item.pid !== root.pid));
    if (root.exitCode === null && root.signalCode === null) {
      await Promise.race([
        new Promise(resolve => root.once('exit',resolve)),
        new Promise((_,reject) => setTimeout(() => reject(new Error('root exit not observed')),3000))
      ]);
    }
    assert.notEqual(root.exitCode,null);
  } finally {
    const cleanup = await terminateOwnedProcesses(unrelatedToken,{
      rootPid:unrelated.pid,waitMs:8000,timeoutMs:10000
    }).catch(() => ({ confirmed:false }));
    if (!cleanup.confirmed) {
      try { unrelated.kill(); } catch { /* cleanup only for this fixture process */ }
    }
  }
  console.log('ok: H07 Windows parent/child/grandchild processes are observed and stopped without unrelated PID damage');
}

function detachedTreeScripts() {
  const leaf = [
    "const fs=require('node:fs');",
    'let i=0;const timer=setInterval(()=>{',
    "fs.appendFileSync('beat.txt','x');",
    'if(++i===120)clearInterval(timer);',
    '},50);',
    'setTimeout(()=>{},8000);'
  ].join('');
  const middle = [
    "const cp=require('node:child_process');",
    "const fs=require('node:fs');",
    `const leaf=cp.spawn(process.execPath,['-e',${JSON.stringify(leaf)}],`,
    "{windowsHide:true,detached:true,stdio:'ignore'});",
    "leaf.unref();fs.writeFileSync('middle-ready.txt','ok');"
  ].join('');
  const parent = [
    "const cp=require('node:child_process');",
    "const fs=require('node:fs');",
    `const middle=cp.spawn(process.execPath,['-e',${JSON.stringify(middle)}],`,
    "{windowsHide:true,stdio:'ignore'});",
    "middle.on('exit',()=>fs.writeFileSync('middle-ended.txt','ok'));",
    'process.stdin.resume();setTimeout(()=>{},12000);'
  ].join('');
  return { parent };
}

function countedCliAdapter(options = {}) {
  const actual = createCliAdapter(options);
  const wrapper = {
    identity:actual.identity,
    requiresCredential:actual.requiresCredential,
    requiredTools:actual.requiredTools,
    enforcement:actual.enforcement,
    calls:0,
    async execute(context) {
      wrapper.calls += 1;
      return actual.execute(context);
    }
  };
  return wrapper;
}

async function prepareCliAttempt(setup,label) {
  const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
    missionId:setup.mission.id,taskId:setup.taskA.id,
    idempotencyKey:`create-${label}`
  });
  const worktree = path.join(setup.root,`cli-tree-${label}`);
  mkdirSync(worktree,{ recursive:true });
  const bound = await setup.lifecycle.bindWorkspace(
    manager(setup,'bind-workspace'),{
      missionId:setup.mission.id,runId:created.runId,
      expectedVersion:created.version,worktreePath:worktree,
      branch:`fixture/${created.runId}`,baseCommit:setup.mission.baseCommit,
      idempotencyKey:`bind-${label}`
    }
  );
  const queued = setup.lifecycle.enqueueExecutionRun(
    manager(setup,'enqueue-run'),{
      missionId:setup.mission.id,runId:created.runId,
      expectedVersion:bound.version,idempotencyKey:`enqueue-${label}`
    }
  );
  const claimed = setup.lifecycle.claimExecutionRun(
    worker(setup,'claim-run'),{
      missionId:setup.mission.id,runId:created.runId,ttlSeconds:60,
      idempotencyKey:`claim-${label}`
    }
  );
  return {
    runId:created.runId,worktree,claimed,queued,
    launchKey:`launch-${label}`
  };
}

async function cliManagedTreeBoundaryCase() {
  if (process.platform !== 'win32') {
    console.log('note: H07 CLI Job Object boundary requires win32; skipped on this host');
    return;
  }
  const scripts = detachedTreeScripts();
  const enforcement = createCountingAdapter({
    execute: async () => exitedResult('unused','unused')
  }).adapter.enforcement;

  {
    const identity = fixtureIdentity({ executorType:'cli' });
    const adapter = countedCliAdapter({
      identity,
      executable:process.execPath,
      args:['-e',scripts.parent],
      enforcement
    });
    const setup = createRunFixture({
      name:'cli-job-cancel',
      identity,
      adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:5 })
    });
    let unrelated = null;
    try {
      unrelated = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{
        shell:false,windowsHide:true,stdio:'ignore'
      });
      const attempt = await prepareCliAttempt(setup,'cancel');
      const launch = setup.launcher.launch(worker(setup,'launch'),{
        runId:attempt.runId,expectedGeneration:attempt.claimed.generation,
        idempotencyKey:attempt.launchKey
      });
      const beatFile = path.join(attempt.worktree,'beat.txt');
      const middleEnded = path.join(attempt.worktree,'middle-ended.txt');
      await waitFor(
        () => existsSync(beatFile) && existsSync(middleEnded),
        Boolean,
        'detached CLI process tree'
      );
      await waitFor(
        () => setup.lifecycle.status(worker(setup,'status'),{
          missionId:setup.mission.id,runId:attempt.runId
        }),
        status => status.runState === 'running',
        'CLI Job run to enter running'
      );
      const before = readFileSync(beatFile);
      const requested = await setup.lifecycle.cancelRun(worker(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'cli-job-cancel'
      });
      assert.equal(requested.status,'cancel_requested');
      assert.equal(requested.signalSent,true);
      const result = await launch;
      assert.equal(adapter.calls,1);
      assert.equal(result.runState,'cancelled');
      assert.equal(result.processStatus,'cancelled');
      assert.equal(result.dispatchStatus,'closed');
      await new Promise(resolve => setTimeout(resolve,250));
      const after = readFileSync(beatFile);
      assert.ok(after.length >= before.length);
      assert.equal(readFileSync(beatFile,'utf8'),after.toString('utf8'));
      await new Promise(resolve => setTimeout(resolve,150));
      assert.equal(sha256(readFileSync(beatFile)),sha256(after));
      assert.equal(existsSync(attempt.worktree),true);
      assert.equal(unrelated.exitCode,null);
      const status = setup.lifecycle.status(worker(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(status.runState,'cancelled');
      assert.equal(status.processStatus,'closed');
      assert.equal(status.cancellation.requested,true);
      assert.equal(status.cancellation.confirmed,true);
      assert.equal(status.recoveryRequired,false);
      assert.equal(setup.repository.listHumanDecisions({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId
      }).length,0);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.cancel.requested',limit:20
      }).length,1);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.cancel.confirmed',limit:20
      }).length,1);
      const replay = await setup.lifecycle.cancelRun(worker(setup,'cancel'),{
        missionId:setup.mission.id,runId:attempt.runId,
        expectedGeneration:attempt.claimed.generation,
        idempotencyKey:'cli-job-cancel'
      });
      assert.equal(replay.replayed,true);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.cancel.requested',limit:20
      }).length,1);
      assert.equal(adapter.calls,1);
    } finally {
      if (unrelated && unrelated.exitCode === null) {
        const exited = new Promise(resolve => unrelated.once('exit',resolve));
        unrelated.kill();
        await Promise.race([
          exited,new Promise(resolve => setTimeout(resolve,2000))
        ]);
      }
      setup.cleanup();
    }
  }

  {
    const identity = fixtureIdentity({ executorType:'cli' });
    const adapter = countedCliAdapter({
      identity,
      executable:process.execPath,
      args:['-e',scripts.parent],
      enforcement
    });
    const directory = path.join(ROOT,'cli-job-timeout');
    mkdirSync(directory,{ recursive:true });
    const file = path.join(directory,'timeout.db');
    const setup = createRunFixture({
      name:'cli-job-timeout',
      directory,
      databaseFile:file,
      identity,
      adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:1 })
    });
    try {
      const attempt = await prepareCliAttempt(setup,'timeout');
      const launch = setup.launcher.launch(worker(setup,'launch'),{
        runId:attempt.runId,expectedGeneration:attempt.claimed.generation,
        idempotencyKey:attempt.launchKey
      });
      const beatFile = path.join(attempt.worktree,'beat.txt');
      const middleEnded = path.join(attempt.worktree,'middle-ended.txt');
      await waitFor(
        () => existsSync(beatFile) && existsSync(middleEnded),
        Boolean,
        'timed CLI process tree'
      );
      const result = await launch;
      assert.equal(adapter.calls,1);
      assert.equal(result.error.code,'RUN_TIMEOUT');
      assert.equal(result.processStatus,'timed_out');
      assert.equal(result.error.details.stopConfirmed,true);
      assert.equal(result.runState,'failed');
      assert.equal(result.dispatchStatus,'closed');
      assert.equal(result.exitCode,null);
      const after = readFileSync(beatFile);
      await new Promise(resolve => setTimeout(resolve,250));
      assert.equal(sha256(readFileSync(beatFile)),sha256(after));
      const status = setup.lifecycle.status(manager(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(status.runState,'failed');
      assert.equal(status.processStatus,'closed');
      assert.equal(status.failureCode,'RUN_TIMEOUT');
      assert.equal(status.recoveryRequired,false);
      assert.equal(setup.repository.listHumanDecisions({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'clarification'
      }).length,1);
      assert.equal(setup.repository.listHumanDecisions({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run_recovery'
      }).length,0);
      setup.database.close();
      const reopened = openLifecycleDatabase(file);
      try {
        const repository = createRepository({
          database:reopened,clock:setup.clock,runtimeMatrix:setup.runtimeMatrix
        });
        const launcher = createMissionRunLauncher({
          repository,runtimeMatrix:setup.runtimeMatrix,adapters:[],
          currentTime:() => setup.clock().toISOString()
        });
        const lifecycle = createMissionRunLifecycleService({
          repository,runtimeMatrix:setup.runtimeMatrix,launcher,verifier:null,clock:setup.clock
        });
        const restarted = lifecycle.status(manager(setup,'status'),{
          missionId:setup.mission.id,runId:attempt.runId
        });
        assert.equal(restarted.runState,'failed');
        assert.equal(restarted.processStatus,'closed');
        assert.equal(restarted.failureCode,'RUN_TIMEOUT');
        assert.equal(restarted.exitCode,null);
      } finally {
        reopened.close();
      }
    } finally {
      try { setup.database.close(); } catch { /* closed for restart check */ }
      rmSync(directory,{ recursive:true,force:true });
    }
  }

  {
    const identity = fixtureIdentity({ executorType:'cli' });
    const adapter = countedCliAdapter({
      identity,
      executable:process.execPath,
      args:['-e',scripts.parent],
      enforcement
    });
    const setup = createRunFixture({
      name:'cli-job-start-confirmation-failure',
      identity,
      adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:5 })
    });
    try {
      setup.database.exec(`CREATE TRIGGER inject_start_confirmation
        BEFORE INSERT ON run_events WHEN NEW.type='run.started'
        BEGIN SELECT RAISE(ABORT,'injected_start_confirmation'); END;`);
      const attempt = await prepareCliAttempt(setup,'start-confirm');
      const result = await setup.launcher.launch(worker(setup,'launch'),{
        runId:attempt.runId,expectedGeneration:attempt.claimed.generation,
        idempotencyKey:attempt.launchKey
      });
      assert.equal(adapter.calls,1);
      assert.equal(result.error.code,'START_CONFIRMATION_FAILED');
      assert.equal(result.error.details.stopConfirmed,true);
      assert.equal(result.processStatus,'unknown');
      assert.equal(result.runState,'blocked');
      const status = setup.lifecycle.status(manager(setup,'status'),{
        missionId:setup.mission.id,runId:attempt.runId
      });
      assert.equal(status.runState,'blocked');
      assert.equal(status.processStatus,'uncertain');
      assert.equal(status.recoveryRequired,true);
      assert.equal(setup.repository.listHumanDecisions({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run_recovery'
      }).length,1);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:attempt.runId,
        type:'run.started',limit:20
      }).length,0);
      assert.equal(existsSync(attempt.worktree),true);
      const beatFile = path.join(attempt.worktree,'beat.txt');
      const after = existsSync(beatFile) ? readFileSync(beatFile) : Buffer.alloc(0);
      await new Promise(resolve => setTimeout(resolve,250));
      if (existsSync(beatFile)) {
        assert.equal(sha256(readFileSync(beatFile)),sha256(after));
      }
    } finally {
      setup.database.exec('DROP TRIGGER IF EXISTS inject_start_confirmation');
      setup.cleanup();
    }
  }

  {
    const directory = path.join(ROOT,'cli-job-natural-exit-race');
    const worktree = path.join(directory,'workspace');
    mkdirSync(worktree,{ recursive:true });
    const systemRoot = process.env.SystemRoot || process.env.WINDIR;
    let job = null;
    try {
      job = await spawnWindowsJobProcess({
        executable:process.execPath,
        args:['-e','setTimeout(()=>{},80)'],
        env:{
          SystemRoot:systemRoot,
          WINDIR:systemRoot,
          PATH:'',
          TEMP:directory,
          TMP:directory
        },
        cwd:worktree,
        directory
      });
      const natural = await job.exited;
      assert.equal(natural.code,0);
      const stopped = await job.stop();
      assert.equal(stopped.result,'exited-confirmed');
      assert.equal(stopped.naturalExit,true);
      assert.equal(stopped.confirmed,true);
    } finally {
      if (job?.child?.exitCode === null) {
        try { job.child.kill(); } catch { /* owned helper */ }
      }
      rmSync(directory,{ recursive:true,force:true });
    }
  }

  {
    const directory = path.join(ROOT,'cli-job-lost-handle');
    const worktree = path.join(directory,'workspace');
    mkdirSync(worktree,{ recursive:true });
    const systemRoot = process.env.SystemRoot || process.env.WINDIR;
    const env = {
      SystemRoot:systemRoot,
      WINDIR:systemRoot,
      PATH:'',
      TEMP:directory,
      TMP:directory
    };
    let job = null;
    try {
      job = await spawnWindowsJobProcess({
        executable:process.execPath,
        args:['-e',scripts.parent],
        env,
        cwd:worktree,
        directory
      });
      const beatFile = path.join(worktree,'beat.txt');
      const middleEnded = path.join(worktree,'middle-ended.txt');
      await waitFor(
        () => existsSync(beatFile) && existsSync(middleEnded),
        Boolean,
        'job runner detached tree'
      );
      const helperExit = new Promise(resolve => job.child.once('exit',resolve));
      job.child.kill();
      await Promise.race([
        helperExit,new Promise(resolve => setTimeout(resolve,2000))
      ]);
      await job.exited;
      const after = readFileSync(beatFile);
      await new Promise(resolve => setTimeout(resolve,250));
      assert.equal(sha256(readFileSync(beatFile)),sha256(after));
      const stop = await job.stop();
      assert.equal(stop.confirmed,false);
      assert.notEqual(job.result(),'stopped-confirmed');
    } finally {
      if (job?.child?.exitCode === null) {
        try { job.child.kill(); } catch { /* owned helper */ }
      }
      rmSync(directory,{ recursive:true,force:true });
    }
  }

  console.log('ok: H07 real Launcher CLI Job boundary confirms cancellation/timeout and rejects lost-handle proof');
}

async function runRecoveryConcurrent(entries) {
  const workers = entries.map(entry => new Worker(new URL(import.meta.url),{ workerData:entry }));
  try {
    return await new Promise((resolve,reject) => {
      const results = new Array(workers.length);
      const ready = new Array(workers.length).fill(false);
      let readyCount = 0;
      let completed = 0;
      let released = false;
      const timer = setTimeout(() => {
        reject(new Error('Recovery worker barrier timed out'));
      },15000);
      workers.forEach((worker,index) => {
        worker.once('error',error => {
          clearTimeout(timer);
          reject(error);
        });
        worker.on('message',message => {
          if (message === 'ready') {
            ready[index] = true;
            readyCount += 1;
            if (readyCount === workers.length) {
              released = true;
              for (const target of workers) target.postMessage('go');
            }
          } else if (released) {
            results[index] = message;
            completed += 1;
            if (completed === workers.length) {
              clearTimeout(timer);
              resolve(results);
            }
          }
        });
      });
    });
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

async function recoveryConcurrentCase() {
  const directory = mkdtempSync(path.join(tmpdir(),'minimap-recovery-race-'));
  const file = path.join(directory,'race.db');
  const setup = createRunFixture({
    name:'recovery-race',
    directory,
    databaseFile:file,
    adapters:[]
  });
  let projectId;
  let missionId;
  let now;
  try {
    projectId = setup.projectId;
    missionId = setup.mission.id;
    await prepareRecoveryState(setup,'starting_expired');
    now = setup.clock().toISOString();
    setup.database.close();
    const results = await runRecoveryConcurrent([
      { file,projectId,missionId,now },
      { file,projectId,missionId,now }
    ]);
    assert.ok(results.every(result => result.ok));
    assert.equal(results.filter(result => result.mutations === 1).length,1);
    assert.equal(results.filter(result => result.mutations === 0).length,1);
    assert.ok(results.every(result => result.startedProcesses === 0));
    const database = openLifecycleDatabase(file);
    try {
      assert.equal(database.prepare(`SELECT count(*) n FROM run_dispatches
        WHERE mission_id=? AND status='uncertain'`).get(missionId).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM human_decisions
        WHERE mission_id=? AND type='run_recovery'`).get(missionId).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM run_events
        WHERE mission_id=? AND type='run.recovery_required'`).get(missionId).n,1);
      assert.equal(database.prepare(`SELECT count(*) n FROM agent_runs
        WHERE mission_id=?`).get(missionId).n,1);
    } finally { database.close(); }
  } finally {
    try { setup.database.close(); } catch { /* already closed */ }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: H03 independent recovery connections create one uncertainty decision and no new Attempt');
}

async function gitWorkspaceCase() {
  const gitExecutable = resolveGitExecutable();
  if (!gitExecutable) {
    console.log('note: H08 temporary Git workspace requires local Git; unavailable on this host');
    return;
  }
  const observer = createGitWorkspaceObserver({ gitExecutable });

  {
    const base = mkdtempSync(path.join(ROOT,'git-observer-'));
    const repositoryDirectory = path.join(base,'repo');
    const initialized = initializeGitRepository(repositoryDirectory);
    try {
      const clean = await observer.inspect({
        workspacePath:repositoryDirectory,
        expectedBranch:'main',
        expectedHead:initialized.head,
        baseCommit:initialized.head
      });
      assert.equal(clean.available,true);
      assert.equal(clean.clean,true);
      assert.equal(clean.accepted,true);
      assert.equal(clean.baseCommitPresent,true);
      const missingBase = await observer.inspect({
        workspacePath:repositoryDirectory,
        expectedBranch:'main',
        expectedHead:initialized.head,
        baseCommit:'f'.repeat(40)
      });
      assert.equal(missingBase.accepted,false);
      assert.equal(missingBase.reason,'BASE_COMMIT_MISSING');

      writeFileSync(path.join(repositoryDirectory,'src','tracked.txt'),'tracked dirty\n');
      writeFileSync(path.join(repositoryDirectory,'src','untracked.txt'),'untracked new\n');
      const dirty = await observer.inspect({
        workspacePath:repositoryDirectory,
        expectedBranch:'main',
        expectedHead:initialized.head,
        baseCommit:initialized.head
      });
      assert.equal(dirty.available,true);
      assert.equal(dirty.clean,false);
      assert.equal(dirty.accepted,true);
      assert.equal(dirty.modifiedCount,1);
      assert.equal(dirty.untrackedCount,1);
      const dirtyTracked = dirty.files.find(file => file.path === 'src/tracked.txt');
      const dirtyUntracked = dirty.files.find(file => file.path === 'src/untracked.txt');
      assert.equal(dirtyTracked.contentDigest,sha256('tracked dirty\n'));
      assert.equal(dirtyUntracked.contentDigest,sha256('untracked new\n'));

      runGit(gitExecutable,['switch','-c','fixture-other'],{
        cwd:repositoryDirectory,env:initialized.env
      });
      const branchDrift = await observer.inspect({
        workspacePath:repositoryDirectory,
        expectedBranch:'main',
        expectedHead:initialized.head
      });
      assert.equal(branchDrift.branchDrift,true);
      assert.equal(branchDrift.accepted,false);
      assert.equal(branchDrift.reason,'BRANCH_DRIFT');
      runGit(gitExecutable,['switch','main'],{
        cwd:repositoryDirectory,env:initialized.env
      });

      runGit(gitExecutable,['add','-A'],{
        cwd:repositoryDirectory,env:initialized.env
      });
      runGit(gitExecutable,['commit','-m','fixture dirty commit'],{
        cwd:repositoryDirectory,env:initialized.env
      });
      const headDrift = await observer.inspect({
        workspacePath:repositoryDirectory,
        expectedBranch:'main',
        expectedHead:initialized.head
      });
      assert.equal(headDrift.headDrift,true);
      assert.equal(headDrift.accepted,false);
      assert.equal(headDrift.reason,'HEAD_DRIFT');
      assert.equal(readFileSync(path.join(repositoryDirectory,'src','tracked.txt'),'utf8'),
        'tracked dirty\n');
      assert.equal(readFileSync(path.join(repositoryDirectory,'src','untracked.txt'),'utf8'),
        'untracked new\n');

      rmSync(repositoryDirectory,{ recursive:true,force:true });
      const unavailable = await observer.inspect({ workspacePath:repositoryDirectory });
      assert.equal(unavailable.available,false);
      assert.equal(unavailable.accepted,false);
      const notGit = path.join(base,'plain');
      mkdirSync(notGit,{ recursive:true });
      const notRepository = await observer.inspect({ workspacePath:notGit });
      assert.equal(notRepository.available,true);
      assert.equal(notRepository.accepted,false);
      assert.equal(notRepository.reason,'NOT_GIT_WORKTREE');
    } finally {
      rmSync(base,{ recursive:true,force:true });
    }
  }

  {
    const base = mkdtempSync(path.join(ROOT,'git-retry-'));
    const mainRepository = path.join(base,'repo');
    const initialized = initializeGitRepository(mainRepository);
    const databaseFile = path.join(base,'git-retry.db');
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        mkdirSync(path.join(ctx.workspacePath,'src'),{ recursive:true });
        writeFileSync(path.join(ctx.workspacePath,'src','tracked.txt'),'dirty before retry\n');
        writeFileSync(path.join(ctx.workspacePath,'src','untracked.txt'),'new before retry\n');
        return exitedResult(ctx.runId,session,{
          processStatus:'crashed',exitCode:5,
          error:{ code:'RATE_LIMITED',message:'retryable fixture failure',retryable:true }
        });
      }
    });
    const setup = createRunFixture({
      name:'git-retry',
      directory:base,
      databaseFile,
      adapters:[adapter],
      workerExecutionPolicy:{
        schema_version:2,timeout_seconds:10,max_retries:1,
        retry_backoff_seconds:0,cancellation:'graceful'
      }
    });
    try {
      const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
        missionId:setup.mission.id,taskId:setup.taskA.id,idempotencyKey:'git-retry-create'
      });
      const branch = `fixture/retry-${created.runId}`;
      const worktree = path.join(base,`worktree-${created.runId}`);
      runGit(gitExecutable,['worktree','add',worktree,'-b',branch,initialized.head],{
        cwd:mainRepository,env:initialized.env
      });
      const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
        missionId:setup.mission.id,runId:created.runId,expectedVersion:created.version,
        worktreePath:worktree,branch,baseCommit:initialized.head,
        idempotencyKey:'git-retry-bind'
      });
      const queued = setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
        idempotencyKey:'git-retry-enqueue'
      });
      const claimed = setup.lifecycle.claimExecutionRun(worker(setup,'claim-run'),{
        missionId:setup.mission.id,runId:created.runId,ttlSeconds:60,
        idempotencyKey:'git-retry-claim'
      });
      const failed = await setup.launcher.launch(worker(setup,'launch'),{
        runId:created.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'git-retry-launch'
      });
      assert.equal(failed.runState,'failed');
      const dirty = await observer.inspect({
        workspacePath:worktree,expectedBranch:branch,expectedHead:initialized.head
      });
      assert.equal(dirty.clean,false);
      assert.equal(dirty.modifiedCount,1);
      assert.equal(dirty.untrackedCount,1);
      const beforeSnapshot = dirty.snapshotDigest;
      const trackedBefore = readFileSync(path.join(worktree,'src','tracked.txt'));
      const untrackedBefore = readFileSync(path.join(worktree,'src','untracked.txt'));
      const retry = setup.lifecycle.retryRun(manager(setup,'retry-run'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedGeneration:claimed.generation,expectedAttempt:1,
        idempotencyKey:'git-retry-next'
      });
      assert.equal(retry.attempt,2);
      assert.deepEqual(readFileSync(path.join(worktree,'src','tracked.txt')),trackedBefore);
      assert.deepEqual(readFileSync(path.join(worktree,'src','untracked.txt')),untrackedBefore);
      const afterRetry = await observer.inspect({
        workspacePath:worktree,expectedBranch:branch,expectedHead:initialized.head
      });
      assert.equal(afterRetry.snapshotDigest,beforeSnapshot);
      setup.database.close();
      const database = openLifecycleDatabase(databaseFile);
      const restartedRepository = createRepository({
        database,clock:setup.clock,runtimeMatrix:setup.runtimeMatrix
      });
      assert.equal(restartedRepository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      }).state,'failed');
      assert.equal(restartedRepository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:retry.runId
      }).state,'pending');
      assert.deepEqual(readFileSync(path.join(worktree,'src','tracked.txt')),trackedBefore);
      assert.deepEqual(readFileSync(path.join(worktree,'src','untracked.txt')),untrackedBefore);
      const afterRestart = await observer.inspect({
        workspacePath:worktree,expectedBranch:branch,expectedHead:initialized.head
      });
      assert.equal(afterRestart.snapshotDigest,beforeSnapshot);
      database.close();
    } finally {
      try { setup.database.close(); } catch { /* already closed */ }
      rmSync(base,{ recursive:true,force:true });
    }
  }

  for (const mode of ['cancelled','uncertain']) {
    const base = mkdtempSync(path.join(ROOT,`git-${mode}-`));
    const mainRepository = path.join(base,'repo');
    const initialized = initializeGitRepository(mainRepository);
    const databaseFile = path.join(base,`${mode}.db`);
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        mkdirSync(path.join(ctx.workspacePath,'src'),{ recursive:true });
        writeFileSync(path.join(ctx.workspacePath,'src','tracked.txt'),`dirty ${mode}\n`);
        writeFileSync(path.join(ctx.workspacePath,'src','untracked.txt'),`new ${mode}\n`);
        return await new Promise(resolve => {
          ctx.signal.addEventListener('abort',() => resolve(exitedResult(
            ctx.runId,session,mode === 'cancelled'
              ? { exitCode:null,processStatus:'cancelled' }
              : {
                exitCode:null,processStatus:'unknown',
                error:{ code:'CANCEL_NOT_CONFIRMED',message:'cannot confirm tree stopped' }
              }
          )),{ once:true });
        });
      }
    });
    const setup = createRunFixture({
      name:`git-${mode}`,
      directory:base,
      databaseFile,
      adapters:[adapter]
    });
    try {
      const created = setup.lifecycle.createExecutionRun(manager(setup,'create-run'),{
        missionId:setup.mission.id,taskId:setup.taskA.id,
        idempotencyKey:`git-${mode}-create`
      });
      const branch = `fixture/${mode}-${created.runId}`;
      const worktree = path.join(base,`worktree-${created.runId}`);
      runGit(gitExecutable,['worktree','add',worktree,'-b',branch,initialized.head],{
        cwd:mainRepository,env:initialized.env
      });
      const bound = await setup.lifecycle.bindWorkspace(manager(setup,'bind-workspace'),{
        missionId:setup.mission.id,runId:created.runId,expectedVersion:created.version,
        worktreePath:worktree,branch,baseCommit:initialized.head,
        idempotencyKey:`git-${mode}-bind`
      });
      const queued = setup.lifecycle.enqueueExecutionRun(manager(setup,'enqueue-run'),{
        missionId:setup.mission.id,runId:created.runId,expectedVersion:bound.version,
        idempotencyKey:`git-${mode}-enqueue`
      });
      const claimed = setup.lifecycle.claimExecutionRun(worker(setup,'claim-run'),{
        missionId:setup.mission.id,runId:created.runId,ttlSeconds:60,
        idempotencyKey:`git-${mode}-claim`
      });
      const launch = setup.launcher.launch(worker(setup,'launch'),{
        runId:created.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`git-${mode}-launch`
      });
      await waitFor(
        () => setup.lifecycle.status(worker(setup,'status'),{
          missionId:setup.mission.id,runId:created.runId
        }),
        status => status.runState === 'running',
        `${mode} running`
      );
      await setup.lifecycle.cancelRun(worker(setup,'cancel'),{
        missionId:setup.mission.id,runId:created.runId,
        expectedGeneration:claimed.generation,idempotencyKey:`git-${mode}-cancel`
      });
      const result = await launch;
      if (mode === 'cancelled') {
        assert.equal(result.runState,'cancelled');
      } else {
        assert.equal(result.runState,'blocked');
        assert.equal(result.processStatus,'unknown');
        const scanned = await setup.recovery.scanMission(
          manager(setup,'recovery-scan'),{ missionId:setup.mission.id }
        );
        assert.equal(scanned.startedProcesses,0);
        assert.equal(setup.repository.getRunDispatch({
          projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId
        }).status,'uncertain');
      }
      const dirty = await observer.inspect({
        workspacePath:worktree,expectedBranch:branch,expectedHead:initialized.head
      });
      assert.equal(dirty.clean,false);
      const beforeDigest = dirty.snapshotDigest;
      assert.equal(readFileSync(path.join(worktree,'src','tracked.txt'),'utf8'),
        `dirty ${mode}\n`);
      assert.equal(readFileSync(path.join(worktree,'src','untracked.txt'),'utf8'),
        `new ${mode}\n`);
      setup.database.close();
      const database = openLifecycleDatabase(databaseFile);
      const restartedRepository = createRepository({
        database,clock:setup.clock,runtimeMatrix:setup.runtimeMatrix
      });
      assert.equal(restartedRepository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      }).state,mode === 'cancelled' ? 'cancelled' : 'blocked');
      const afterRestart = await observer.inspect({
        workspacePath:worktree,expectedBranch:branch,expectedHead:initialized.head
      });
      assert.equal(afterRestart.snapshotDigest,beforeDigest);
      database.close();
    } finally {
      try { setup.database.close(); } catch { /* already closed */ }
      rmSync(base,{ recursive:true,force:true });
    }
  }
  console.log('ok: H08 read-only Git observation distinguishes clean, dirty, drift and unavailable paths');
}

async function recoveryWorker() {
  const database = openLifecycleDatabase(workerData.file);
  try {
    const runtimeMatrix = createFixtureRuntimeMatrix();
    const clock = () => new Date(workerData.now);
    const repository = createRepository({ database,clock,runtimeMatrix });
    const recovery = createMissionRunRecoveryService({
      repository,runtimeMatrix,clock
    });
    const context = createTrustedMissionRunContext({
      actor:'owner',
      projectId:workerData.projectId,
      missionId:workerData.missionId,
      role:'manager',
      actions:['recovery-scan']
    });
    parentPort.postMessage('ready');
    await new Promise(resolve => parentPort.once('message',resolve));
    const scanned = await recovery.scanMission(context,{
      missionId:workerData.missionId
    });
    parentPort.postMessage({
      ok:true,
      mutations:scanned.mutations.length,
      startedProcesses:scanned.startedProcesses,
      counts:scanned.counts
    });
  } catch (error) {
    parentPort.postMessage({
      ok:false,code:error?.code || 'RECOVERY_WORKER_ERROR',message:error.message
    });
  } finally {
    database.close();
  }
}

async function main() {
  await classificationAndStartupScanCase();
  await probeIdentityAndRetirementCase();
  await diagnosticsCase();
  await windowsProcessTreeCase();
  await cliManagedTreeBoundaryCase();
  await recoveryConcurrentCase();
  await gitWorkspaceCase();
  console.log('Run recovery tests passed');
}

if (!isMainThread) {
  await recoveryWorker();
} else {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    if (ROOT) rmSync(ROOT,{ recursive:true,force:true });
  });
}
