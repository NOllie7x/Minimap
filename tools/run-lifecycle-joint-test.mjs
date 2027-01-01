import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync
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
import { resolveTestGitExecutable } from './test-git-executable.mjs';
import { createRepository } from '../server/repository.js';
import { runMigrations } from '../server/migrations.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
import { createMissionRunLauncher, createTrustedMissionRunContext } from '../server/mission-run-launcher.js';
import { createMissionRunLifecycleService } from '../server/mission-run-lifecycle-service.js';
import { createMissionRunRecoveryService } from '../server/mission-run-recovery.js';
import { runtimeMatrix as productionRuntimeMatrix } from '../server/runtime-catalog.js';
import { runtimeErrorTaxonomy } from '../server/runtime-errors.js';
import { createApiAdapter } from '../server/runtime-adapters.js';

const ROOT = isMainThread ? mkdtempSync(path.join(tmpdir(),'minimap-run-joint-')) : null;
let caseCounter = 0;

function jointGitExecutable() {
  return resolveTestGitExecutable();
}

const JOINT_GIT = jointGitExecutable();

function initializeJointHttpRepository(directory) {
  const repositoryPath = path.join(directory, 'repository');
  mkdirSync(repositoryPath, { recursive: true });
  const run = args => {
    const result = spawnSync(JOINT_GIT, args, {
      cwd: repositoryPath,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 15000
    });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  };
  run(['init', '-b', 'main']);
  run(['config', 'user.name', 'Minimap Test']);
  run(['config', 'user.email', 'minimap@example.invalid']);
  writeFileSync(path.join(repositoryPath, 'README.md'), '# Joint HTTP fixture\n', 'utf8');
  run(['add', '--', 'README.md']);
  run(['commit', '-m', 'base']);
  return { repositoryPath, head: run(['rev-parse', 'HEAD']) };
}

async function seedJointHttpBinding(setup, directory, repositoryPath, head) {
  setup.database.prepare(
    'UPDATE missions SET workspace_root=?, base_commit=? WHERE id=? AND project_id=?'
  ).run(repositoryPath, head, setup.mission.id, setup.projectId);
  runMigrations(setup.database, { through: 12 });
  const manager = createWorktreeManager({
    database: setup.database,
    repository: setup.repository,
    gitExecutable: JOINT_GIT,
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
    idempotencyKey: 'seed-joint-http-binding'
  });
  const uow = setup.repository.begin();
  gate.enforce(uow, {
    projectId: setup.projectId,
    missionId: setup.mission.id,
    actor: 'owner',
    now: FIXTURE_NOW
  }, {
    missionRaw: { workspace_root: mission.workspaceRoot }
  });
  uow.run();
  return manager;
}

function managerAction(setup, action, actor = 'owner') {
  return trustedRun(setup,action,{ actor,role:'manager' });
}

function workerAction(setup, action, actor = 'worker') {
  return trustedRun(setup,action,{ actor,role:'worker' });
}

async function trustedContextAndCancellationCase() {
  {
    const { adapter,counter } = createCountingAdapter({
      execute: async () => {
        throw new Error('forged context must not reach Adapter');
      }
    });
    const setup = createRunFixture({
      name:'forged-context-identity',adapters:[adapter]
    });
    try {
      const worker = workerAction(setup,'create-run');
      const manager = managerAction(setup,'create-run');
      const managerFields = { ...manager };
      const forged = [
        { ...worker,role:'manager',actions:['create-run'] },
        Object.create(worker,Object.getOwnPropertyDescriptors(managerFields)),
        Object.create(Object.prototype,{
          ...Object.getOwnPropertyDescriptors(worker),
          ...Object.getOwnPropertyDescriptors(managerFields)
        }),
        new Proxy(worker,{
          get(target,property,receiver) {
            if (property === 'role') return 'manager';
            if (property === 'actions') return Object.freeze(['create-run']);
            return Reflect.get(target,property,receiver);
          }
        })
      ];
      for (const context of forged) {
        assert.throws(() => setup.lifecycle.createExecutionRun(context,{
          missionId:setup.mission.id,taskId:setup.taskA.id,
          idempotencyKey:'forged-context-create'
        }),{ code:'PERMISSION_DENIED' });
      }
      const wrongAction = trustedRun(setup,'status',{
        actor:'owner',role:'manager'
      });
      assert.throws(() => setup.lifecycle.createExecutionRun(wrongAction,{
        missionId:setup.mission.id,taskId:setup.taskA.id,
        idempotencyKey:'wrong-action-create'
      }),{ code:'PERMISSION_DENIED' });
      assert.equal(setup.repository.listMissionRuns({
        projectId:setup.projectId,missionId:setup.mission.id,limit:20
      }).length,0);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=?`).get(setup.mission.id).n,0);
      assert.equal(counter.calls,0);
      const created = setup.lifecycle.createExecutionRun(manager,{
        missionId:setup.mission.id,taskId:setup.taskA.id,
        idempotencyKey:'trusted-manager-create'
      });
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      }).state,'pending');
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=? AND run_id=?`).get(setup.mission.id,created.runId).n,1);
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'pending-cancel-authority',adapters:[] });
    try {
      const created = setup.lifecycle.createExecutionRun(
        managerAction(setup,'create-run'),{
          missionId:setup.mission.id,taskId:setup.taskA.id,
          idempotencyKey:'pending-cancel-run'
        }
      );
      const before = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      });
      const beforeReceipts = setup.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=?`).get(setup.mission.id).n;
      await assert.rejects(
        setup.lifecycle.cancelRun(workerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:created.version,idempotencyKey:'worker-pending-cancel'
        }),{ code:'PERMISSION_DENIED' }
      );
      const afterDenied = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      });
      assert.equal(afterDenied.state,'pending');
      assert.equal(afterDenied.version,before.version);
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId
      }),null);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
        type:'run.cancelled',limit:20
      }).length,0);
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=?`).get(setup.mission.id).n,beforeReceipts);
      const cancelled = await setup.lifecycle.cancelRun(
        managerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:created.version,idempotencyKey:'manager-pending-cancel'
        }
      );
      assert.equal(cancelled.status,'closed');
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      }).state,'cancelled');
      const replay = await setup.lifecycle.cancelRun(
        managerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:created.version,idempotencyKey:'manager-pending-cancel'
        }
      );
      assert.equal(replay.replayed,true);
      await assert.rejects(setup.lifecycle.cancelRun(
        trustedRun(setup,'cancel',{ actor:'owner',role:'worker' }),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:created.version,idempotencyKey:'manager-pending-cancel'
        }
      ),{ code:'IDEMPOTENCY_KEY_CONFLICT' });
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
        type:'run.cancelled',limit:20
      }).length,1);
      await assert.rejects(setup.lifecycle.cancelRun(
        managerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:created.version,idempotencyKey:'manager-pending-cancel-2'
        }
      ),{ code:'RUN_ALREADY_TERMINAL' });
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId,
        type:'run.cancelled',limit:20
      }).length,1);
    } finally { setup.cleanup(); }
  }

  for (const phase of ['before','equal','after','wrong-holder']) {
    const setup = createRunFixture({ name:`claimed-cancel-${phase}`,adapters:[] });
    try {
      const prepared = await prepareRun(setup,setup.taskA,`claimed-cancel-${phase}`);
      const claimed = claimRun(setup,prepared.runId,'worker',`claim-${phase}`);
      const expiresAt = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).leaseExpiresAt;
      if (phase === 'before' || phase === 'wrong-holder') {
        setup.setNow(new Date(Date.parse(expiresAt) - 1).toISOString());
      } else if (phase === 'equal') {
        setup.setNow(expiresAt);
      } else {
        setup.setNow(new Date(Date.parse(expiresAt) + 1).toISOString());
      }
      const beforeRun = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      });
      const beforeReceipts = setup.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=? AND run_id=?`).get(setup.mission.id,prepared.runId).n;
      const actor = phase === 'wrong-holder' ? 'other' : 'worker';
      let outcome = null;
      let error = null;
      try {
        outcome = await setup.lifecycle.cancelRun(
          workerAction(setup,'cancel',actor),{
            missionId:setup.mission.id,runId:prepared.runId,
            expectedVersion:claimed.version,expectedGeneration:claimed.generation,
            idempotencyKey:`cancel-${phase}`
          }
        );
      } catch (caught) {
        error = caught;
      }
      const afterRun = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      });
      const afterDispatch = setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
      });
      if (phase === 'before') {
        assert.equal(outcome.status,'closed');
        assert.equal(afterRun.state,'cancelled');
        assert.equal(afterDispatch.status,'closed');
      } else {
        assert.equal(error?.code,phase === 'wrong-holder'
          ? 'PERMISSION_DENIED' : 'RUN_LEASE_NOT_HELD');
        assert.equal(afterRun.state,'dispatching');
        assert.equal(afterRun.version,beforeRun.version);
        assert.equal(afterRun.leaseGeneration,beforeRun.leaseGeneration);
        assert.equal(afterDispatch.status,'claimed');
        assert.equal(setup.repository.listRunEventsAfterCursor({
          projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
          type:'run.cancel.requested',limit:20
        }).length,0);
        assert.equal(setup.database.prepare(`SELECT count(*) n FROM execution_commands
          WHERE mission_id=? AND run_id=?`).get(setup.mission.id,prepared.runId).n,
        beforeReceipts);
      }
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'claimed-reclaim-generation',adapters:[] });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'claimed-reclaim');
      const first = claimRun(setup,prepared.runId,'worker','claim-first-generation');
      const released = setup.repository.releaseRunLease({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        actor:'worker',expectedGeneration:first.generation,
        idempotencyKey:'release-first-generation'
      });
      assert.equal(released.status,'queued');
      const second = claimRun(setup,prepared.runId,'worker','claim-second-generation');
      assert.equal(second.generation,first.generation + 1);
      const before = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      });
      await assert.rejects(setup.lifecycle.cancelRun(
        workerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedVersion:second.version,expectedGeneration:first.generation,
          idempotencyKey:'stale-generation-cancel'
        }
      ),{ code:'DISPATCH_CONFLICT' });
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).version,before.version);
      const cancelled = await setup.lifecycle.cancelRun(
        workerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedVersion:second.version,expectedGeneration:second.generation,
          idempotencyKey:'current-generation-cancel'
        }
      );
      assert.equal(cancelled.status,'closed');
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'manager-expired-claimed',adapters:[] });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'manager-expired');
      const claimed = claimRun(setup,prepared.runId);
      const expiresAt = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).leaseExpiresAt;
      setup.setNow(expiresAt);
      const cancelled = await setup.lifecycle.cancelRun(
        managerAction(setup,'cancel'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedVersion:claimed.version,expectedGeneration:claimed.generation,
          idempotencyKey:'manager-expired-cancel'
        }
      );
      assert.equal(cancelled.status,'closed');
    } finally { setup.cleanup(); }
  }

  {
    const setup = createRunFixture({ name:'legacy-claimed-cancel-fence',adapters:[] });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'legacy-claimed-cancel');
      const claimed = claimRun(setup,prepared.runId);
      const expiresAt = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).leaseExpiresAt;
      setup.setNow(new Date(Date.parse(expiresAt) - 1).toISOString());
      assert.throws(() => setup.repository.cancelClaimedRun({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        actor:'other',expectedVersion:claimed.version,
        expectedGeneration:claimed.generation,idempotencyKey:'legacy-wrong-holder'
      }),{ code:'RUN_LEASE_NOT_HELD' });
      setup.setNow(expiresAt);
      assert.throws(() => setup.repository.cancelClaimedRun({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        actor:'worker',expectedVersion:claimed.version,
        expectedGeneration:claimed.generation,idempotencyKey:'legacy-expired'
      }),{ code:'RUN_LEASE_NOT_HELD' });
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
      }).status,'claimed');
    } finally { setup.cleanup(); }
  }
  console.log('ok: V07-V11/V15 trusted context and role/Lease-aware cancellation boundaries');
}

async function artifactAuthorizationAndVerificationCase() {
  const scenarios = [
    { name:'path-ok',mode:'ok' },
    { name:'display-alias',mode:'alias' },
    { name:'outside-scope',mode:'outside' },
    { name:'missing-tool',mode:'noTool' },
    { name:'opaque-ref',mode:'opaque' },
    { name:'missing-write-scope',mode:'noWrite' },
    { name:'logical-name',mode:'logical' },
    { name:'normalized-path',mode:'normalized',
      expected:process.platform === 'win32'
        ? ['SRC\\A\\OUTPUT.TXT'] : ['src/a/output.txt'] }
  ];
  for (const scenario of scenarios) {
    let registration = null;
    const { adapter } = createCountingAdapter({
      requiredTools:[],
      execute: async (ctx,{ session }) => {
        let artifact;
        if (scenario.mode === 'alias') {
          artifact = writeArtifactFixture(
            ctx.workspacePath,'src/a/other.txt','actual other path',
            `artifact_${ctx.runId}`
          );
          artifact.name = 'src/a/output.txt';
        } else if (scenario.mode === 'outside') {
          artifact = writeArtifactFixture(
            ctx.workspacePath,'src/b/output.txt','outside write scope',
            `artifact_${ctx.runId}`
          );
          artifact.name = 'src/a/output.txt';
        } else if (scenario.mode === 'opaque') {
          artifact = {
            id:`artifact_${ctx.runId}`,artifactType:'opaque',name:'src/a/output.txt',
            storageKind:'opaque_ref',storageRef:'provider:artifact-1',
            checksum:sha256('opaque'),sizeBytes:6,mimeType:null,metadata:{}
          };
        } else if (scenario.mode === 'logical') {
          artifact = writeArtifactFixture(
            ctx.workspacePath,'src/a/report.txt','logical report',
            `artifact_${ctx.runId}`
          );
          artifact.name = 'report';
        } else {
          artifact = writeArtifactFixture(
            ctx.workspacePath,'src/a/output.txt','authorized output',
            `artifact_${ctx.runId}`
          );
        }
        try {
          registration = await ctx.createArtifact(artifact);
        } catch (error) {
          registration = { error:error?.code || 'UNKNOWN' };
        }
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const selectedWorkstream = scenario.mode === 'noTool'
      ? { tools:['read_file','write_file','run_tests'] }
      : scenario.mode === 'noWrite'
        ? { tools:['read_file','create_artifact'],write_scope:[] }
        : scenario.mode === 'logical'
          ? { expected_artifacts:['report'] }
          : scenario.expected
            ? { expected_artifacts:scenario.expected }
            : {};
    const setup = createRunFixture({
      name:`artifact-${scenario.name}`,
      workstreams:current => [
        workstream(current,'A',selectedWorkstream)
      ],
      adapters:[adapter],
      verifier:deterministicVerifier()
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,`artifact-${scenario.name}`);
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-${scenario.name}`
      });
      const artifactCount = setup.repository.listRunArtifacts({
        projectId:setup.projectId,missionId:setup.mission.id,
        runId:prepared.runId,limit:20
      }).length;
      const createdEvents = setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'artifact.created',limit:20
      }).length;
      const securityAudits = setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,
        type:'security.permission_denied',limit:50
      }).filter(event => event.payload?.action === 'run.artifact');
      if (['outside','noTool','opaque','noWrite'].includes(scenario.mode)) {
        assert.equal(registration?.error,'PERMISSION_DENIED',scenario.name);
        assert.equal(artifactCount,0,scenario.name);
        assert.equal(createdEvents,0,scenario.name);
        assert.equal(securityAudits.length,1,scenario.name);
      } else {
        assert.ok(registration?.id,scenario.name);
        assert.equal(artifactCount,1,scenario.name);
        assert.equal(createdEvents,1,scenario.name);
        assert.equal(securityAudits.length,0,scenario.name);
      }
      const verified = await setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedGeneration:claimed.generation,expectedAttempt:1,
          verificationId:`verify-${scenario.name}`,
          idempotencyKey:`verify-${scenario.name}`
        }
      );
      if (['ok','logical','normalized'].includes(scenario.mode)) {
        assert.equal(verified.outcome,'passed',scenario.name);
      } else {
        assert.equal(verified.outcome,'failed',scenario.name);
        assert.equal(setup.repository.listRunEventsAfterCursor({
          projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
          type:'run.verified',limit:20
        }).length,0,scenario.name);
      }
    } finally {
      setup.cleanup();
    }
  }

  {
    const { adapter } = createCountingAdapter({
      requiredTools:[],
      execute: async (ctx,{ session }) => {
        const first = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','same file',`artifact_one_${ctx.runId}`
        );
        const second = { ...first,id:`artifact_two_${ctx.runId}` };
        await ctx.createArtifact(first);
        await ctx.createArtifact(second);
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:'artifact-ambiguous',adapters:[adapter],verifier:deterministicVerifier()
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'artifact-ambiguous');
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-artifact-ambiguous'
      });
      const before = snapshotVerificationState(setup,prepared.runId);
      await assert.rejects(setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedGeneration:claimed.generation,expectedAttempt:1,
          verificationId:'ambiguous-artifact',
          idempotencyKey:'ambiguous-artifact'
        }
      ),{ code:'RUN_REQUIRED_ARTIFACT_AMBIGUOUS' });
      assert.deepEqual(snapshotVerificationState(setup,prepared.runId),before);
      assert.equal(before.artifacts.every(artifact =>
        artifact.verificationStatus === 'pending'),true);
    } finally {
      setup.cleanup();
    }
  }

  for (const mode of ['duplicate','renamed','failure-reason']) {
    const verifier = deterministicVerifier({
      mutate(result) {
        if (mode === 'duplicate') {
          result.acceptance.push({ ...result.acceptance[0],passed:false });
        } else if (mode === 'renamed') {
          result.acceptance[0].test = 'renamed-required-test';
        } else {
          result.failureReason = 'contradictory failure reason';
        }
        return result;
      }
    });
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','acceptance fixture',
          `artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:`acceptance-${mode}`,adapters:[adapter],verifier
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,`acceptance-${mode}`);
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-acceptance-${mode}`
      });
      const before = snapshotVerificationState(setup,prepared.runId);
      await assert.rejects(setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedGeneration:claimed.generation,expectedAttempt:1,
          verificationId:`verification-${mode}`,
          idempotencyKey:`verification-${mode}`
        }
      ),{
        code:mode === 'renamed'
          ? 'RUN_ACCEPTANCE_EVIDENCE_INCOMPLETE'
          : 'RUN_ACCEPTANCE_EVIDENCE_CONFLICT'
      });
      assert.deepEqual(snapshotVerificationState(setup,prepared.runId),before);
    } finally {
      setup.cleanup();
    }
  }

  {
    let repair = false;
    const verifier = deterministicVerifier({
      mutate(result) {
        if (!repair) result.acceptance.push({ ...result.acceptance[0] });
        else result.acceptance.reverse();
        return result;
      }
    });
    const { adapter } = createCountingAdapter({
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','repair evidence',
          `artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:'acceptance-repair',
      workstreams:current => [
        workstream(current,'A',{ acceptance_tests:['test-A','test-A2'] })
      ],
      adapters:[adapter],
      verifier
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'acceptance-repair');
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-acceptance-repair'
      });
      const command = {
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,expectedAttempt:1,
        verificationId:'acceptance-repair',idempotencyKey:'acceptance-repair'
      };
      await assert.rejects(setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),command
      ),{ code:'RUN_ACCEPTANCE_EVIDENCE_CONFLICT' });
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      }).state,'blocked');
      assert.equal(setup.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id=? AND run_id=? AND operation='verify'`).get(
        setup.mission.id,prepared.runId).n,0);
      repair = true;
      const verified = await setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          ...command,
          verificationId:'acceptance-repair-rerun',
          idempotencyKey:'acceptance-repair-rerun',
          rerunReason:'repair invalid acceptance evidence returned by the verifier'
        }
      );
      assert.equal(verified.outcome,'passed');
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'run.verified',limit:20
      }).length,1);
    } finally {
      setup.cleanup();
    }
  }

  {
    const outside = path.join(ROOT,'artifact-workspace-outside');
    rmSync(outside,{ recursive:true,force:true });
    mkdirSync(outside,{ recursive:true });
    let registration = null;
    const { adapter } = createCountingAdapter({
      requiredTools:[],
      execute: async (ctx,{ session }) => {
        rmSync(ctx.workspacePath,{ recursive:true,force:true });
        symlinkSync(
          outside,ctx.workspacePath,process.platform === 'win32' ? 'junction' : 'dir'
        );
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','outside replacement',
          `artifact_${ctx.runId}`
        );
        try {
          registration = await ctx.createArtifact(artifact);
        } catch (error) {
          registration = { error:error?.code || 'UNKNOWN' };
        }
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:'artifact-workspace-replaced',adapters:[adapter]
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'artifact-workspace-replaced');
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-artifact-workspace-replaced'
      });
      assert.equal(registration?.error,'PATH_OUTSIDE_WORKSPACE');
      assert.equal(setup.repository.listRunArtifacts({
        projectId:setup.projectId,missionId:setup.mission.id,
        runId:prepared.runId,limit:20
      }).length,0);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,
        type:'security.permission_denied',limit:20
      }).some(event => event.payload?.action === 'run.artifact'
        && event.payload?.reason === 'PATH_OUTSIDE_WORKSPACE:authenticated'),true);
    } finally {
      setup.cleanup();
      rmSync(outside,{ recursive:true,force:true });
    }
  }

  {
    let registration = null;
    const { adapter } = createCountingAdapter({
      requiredTools:[],
      execute: async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/b/output.txt','audit failure still denies',
          `artifact_${ctx.runId}`
        );
        artifact.name = 'src/a/output.txt';
        try {
          registration = await ctx.createArtifact(artifact);
        } catch (error) {
          registration = { error:error?.code || 'UNKNOWN' };
        }
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    const setup = createRunFixture({
      name:'artifact-audit-failure',adapters:[adapter]
    });
    try {
      setup.database.exec(`CREATE TRIGGER inject_artifact_denial_audit
        BEFORE INSERT ON run_events WHEN NEW.type='security.permission_denied'
        BEGIN SELECT RAISE(ABORT,'injected_audit_failure'); END;`);
      const prepared = await prepareRun(setup,setup.taskA,'artifact-audit-failure');
      const claimed = claimRun(setup,prepared.runId);
      const launched = await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-artifact-audit-failure'
      });
      assert.equal(registration?.error,'PERMISSION_DENIED');
      assert.equal(launched.runState,'blocked');
      assert.equal(setup.repository.listRunArtifacts({
        projectId:setup.projectId,missionId:setup.mission.id,
        runId:prepared.runId,limit:20
      }).length,0);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,
        type:'security.permission_denied',limit:20
      }).length,0);
    } finally {
      setup.database.exec('DROP TRIGGER IF EXISTS inject_artifact_denial_audit');
      setup.cleanup();
    }
  }
  console.log('ok: V01-V06 artifact scope, required-path identity and unique acceptance evidence');
}

async function cancelScanBoundaryRaceCase() {
  const directory = path.join(ROOT,'cancel-scan-race');
  const file = path.join(directory,'race.db');
  const setup = createRunFixture({
    name:'cancel-scan-race',
    directory,
    databaseFile:file,
    adapters:[]
  });
  try {
    const prepared = await prepareRun(setup,setup.taskA,'cancel-scan-worktree');
    const claimed = claimRun(setup,prepared.runId,'worker','claim-cancel-scan');
    const expiresAt = setup.repository.getAgentRun({
      projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
    }).leaseExpiresAt;
    const identity = setup.identity;
    setup.database.close();
    const results = await runConcurrent([
      {
        kind:'cancel',file,projectId:setup.projectId,missionId:setup.mission.id,
        actor:'worker',role:'worker',runId:prepared.runId,
        expectedVersion:claimed.version,expectedGeneration:claimed.generation,
        idempotencyKey:'race-expired-cancel',now:expiresAt,identity
      },
      {
        kind:'scan',file,projectId:setup.projectId,missionId:setup.mission.id,
        actor:'owner',role:'manager',idempotencyKey:'race-expiry-scan',
        now:expiresAt,identity
      }
    ]);
    const cancel = results[0];
    const scan = results[1];
    assert.equal(cancel.ok,false);
    assert.ok(['RUN_LEASE_NOT_HELD','RUN_ALREADY_TERMINAL','DISPATCH_CONFLICT']
      .includes(cancel.code),
      JSON.stringify({ cancel,scan }));
    assert.equal(scan.ok,true);
    assert.equal(scan.result.mutations,1);
    assert.equal(scan.result.startedProcesses,0);
    const database = openLifecycleDatabase(file);
    try {
      const run = database.prepare(
        'SELECT state,lease_owner FROM agent_runs WHERE id=?'
      ).get(prepared.runId);
      assert.equal(run.state,'dispatching');
      assert.equal(run.lease_owner,null);
      assert.equal(database.prepare(`SELECT status FROM run_dispatches WHERE run_id=?`)
        .get(prepared.runId).status,'queued');
      assert.equal(database.prepare(`SELECT count(*) n FROM human_decisions
        WHERE mission_id=? AND type='run_recovery'`).get(setup.mission.id).n,0);
      assert.equal(database.prepare(`SELECT count(*) n FROM run_events
        WHERE mission_id=? AND run_id=? AND type='run.cancel.requested'`).get(
        setup.mission.id,prepared.runId).n,0);
      assert.equal(database.prepare(`SELECT count(*) n FROM agent_runs
        WHERE mission_id=?`).get(setup.mission.id).n,1);
    } finally {
      database.close();
    }
  } finally {
    try { setup.database.close(); } catch { /* already closed */ }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: B exact-expiry cancel and recovery scan arbitrate without duplicate effects');
}

function lifecycleErrorTaxonomyCase() {
  const taxonomy = runtimeErrorTaxonomy();
  for (const [code,expected] of Object.entries({
    MODEL_UNAVAILABLE:{ category:'model_unavailable',retryable:true },
    AUTH_FAILED:{ category:'authentication',retryable:false },
    RATE_LIMITED:{ category:'rate_limit',retryable:true },
    RUN_TIMEOUT:{ category:'timeout',retryable:false },
    RUNTIME_CRASHED:{ category:'crash',retryable:false },
    EXECUTOR_EXIT:{ category:'execution_exit',retryable:false,status:409 },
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

async function adapterOutcomeAndExitEvidenceCase() {
  const enforcement = createCountingAdapter().adapter.enforcement;
  let verifiedScenarios = 0;

  for (const scenario of [
    {
      id:'W01', mode:'exited', expectedRun:'blocked', expectedDispatch:'exited',
      exitEvents:1, failure:null
    },
    {
      id:'W02', mode:'started', expectedRun:'blocked', expectedDispatch:'uncertain',
      exitEvents:0, failure:'EXECUTION_UNCERTAIN'
    },
    {
      id:'W03', mode:'running', expectedRun:'blocked', expectedDispatch:'uncertain',
      exitEvents:0, failure:'EXECUTION_UNCERTAIN'
    },
    {
      id:'W04', mode:'crashed', expectedRun:'failed', expectedDispatch:'closed',
      exitEvents:1, failure:'RUNTIME_CRASHED'
    },
    {
      id:'W05', mode:'timed_out', expectedRun:'failed', expectedDispatch:'closed',
      exitEvents:1, failure:'RUN_TIMEOUT'
    },
    {
      id:'W06', mode:'failed', expectedRun:'failed', expectedDispatch:'closed',
      exitEvents:1, failure:'RUNTIME_CRASHED'
    },
    {
      id:'W07', mode:'unknown', expectedRun:'blocked', expectedDispatch:'uncertain',
      exitEvents:0, failure:'EXECUTION_UNCERTAIN'
    }
  ]) {
    let calls = 0;
    const identity = fixtureIdentity({ executorType:'api' });
    const adapter = createApiAdapter({
      identity,
      enforcement,
      requiresCredential:false,
      request:async () => {
        calls += 1;
        return { processStatus:scenario.mode };
      },
      decode:value => value
    });
    const setup = createRunFixture({
      name:`outcome-${scenario.id}`,identity,adapters:[adapter]
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,`outcome-${scenario.id}`);
      const claimed = claimRun(setup,prepared.runId);
      const request = {
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-${scenario.id}`
      };
      const launched = await setup.launcher.launch(
        workerAction(setup,'launch'),request
      );
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      });
      const dispatch = setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
      });
      const exitEvents = setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'executor.exited',limit:20
      });
      assert.equal(calls,1,scenario.id);
      assert.equal(run.state,scenario.expectedRun,scenario.id);
      assert.equal(dispatch.status,scenario.expectedDispatch,scenario.id);
      assert.equal(run.failureCode,scenario.failure,scenario.id);
      assert.equal(exitEvents.length,scenario.exitEvents,scenario.id);
      assert.equal(launched.verification.passed,false,scenario.id);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'run.verified',limit:20
      }).length,0,scenario.id);
      if (scenario.expectedDispatch === 'uncertain') {
        assert.equal(exitEvents.length,0,scenario.id);
        const recovery = setup.repository.listHumanDecisions({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run_recovery'
        });
        assert.equal(recovery.length,1,scenario.id);
        assert.equal(recovery[0].status,'pending',scenario.id);
        const replay = await setup.launcher.launch(workerAction(setup,'launch'),request);
        assert.equal(replay.replayed,true,scenario.id);
        assert.equal(replay.launchGranted,false,scenario.id);
        const restarted = createMissionRunLauncher({
          repository:setup.repository,runtimeMatrix:setup.runtimeMatrix,
          adapters:[],currentTime:() => setup.clock().toISOString()
        });
        const afterRestart = await restarted.launch(
          workerAction(setup,'launch'),request
        );
        assert.equal(afterRestart.replayed,true,scenario.id);
        assert.equal(afterRestart.launchGranted,false,scenario.id);
        assert.equal(calls,1,scenario.id);
        assert.equal(setup.repository.listHumanDecisions({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run_recovery'
        }).length,1,scenario.id);
      } else {
        assert.equal(setup.repository.listHumanDecisions({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run_recovery'
        }).length,0,scenario.id);
      }
      verifiedScenarios += 1;
    } finally {
      setup.cleanup();
    }
  }

  for (const scenario of [
    {
      id:'nonterminal-exit-zero', executorType:'api', processStatus:'running',
      exitCode:0, error:null, expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'EXECUTION_UNCERTAIN'
    },
    {
      id:'nonterminal-with-error', executorType:'api', processStatus:'started',
      exitCode:0, error:{ code:'AUTH_FAILED',message:'fixture auth failure' },
      expectedRun:'blocked', expectedDispatch:'uncertain', expectedFailure:'AUTH_FAILED'
    },
    {
      id:'exit-with-error', executorType:'api', processStatus:'exited',
      exitCode:0, error:{ code:'AUTH_FAILED',message:'fixture auth failure' },
      expectedRun:'failed', expectedDispatch:'closed', expectedFailure:'AUTH_FAILED'
    },
    {
      id:'explicit-nonzero-exit', executorType:'api', processStatus:'exited',
      exitCode:7, error:null, expectedRun:'failed', expectedDispatch:'closed',
      expectedFailure:'EXECUTOR_EXIT'
    },
    {
      id:'cli-missing-exit-code', executorType:'cli', processStatus:'exited',
      exitCode:null, error:null, expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'EXECUTION_UNCERTAIN'
    },
    {
      id:'conflicting-start-evidence', executorType:'api', processStatus:'failed_to_start',
      exitCode:null, error:null, expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'EXECUTION_UNCERTAIN'
    }
  ]) {
    const identity = fixtureIdentity({ executorType:scenario.executorType });
    const { adapter,counter } = createCountingAdapter({
      identity,
      execute:async (ctx,{ session }) => exitedResult(ctx.runId,session,{
        exitCode:scenario.exitCode,processStatus:scenario.processStatus,error:scenario.error
      })
    });
    const setup = createRunFixture({
      name:`outcome-${scenario.id}`,identity,adapters:[adapter]
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,`outcome-${scenario.id}`);
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-${scenario.id}`
      });
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:prepared.runId
      });
      const dispatch = setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId
      });
      const exitEvents = setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'executor.exited',limit:20
      });
      assert.equal(counter.calls,1,scenario.id);
      assert.equal(run.state,scenario.expectedRun,scenario.id);
      assert.equal(dispatch.status,scenario.expectedDispatch,scenario.id);
      assert.equal(run.failureCode,scenario.expectedFailure,scenario.id);
      assert.equal(exitEvents.length,
        scenario.expectedDispatch === 'uncertain' ? 0 : 1,scenario.id);
      assert.equal(setup.repository.listRunEventsAfterCursor({
        projectId:setup.projectId,missionId:setup.mission.id,runId:prepared.runId,
        type:'run.verified',limit:20
      }).length,0,scenario.id);
      verifiedScenarios += 1;
    } finally {
      setup.cleanup();
    }
  }

  {
    let verifierCalls = 0;
    const verifier = {
      id:'w08-unused-verifier',
      async verify(context) {
        verifierCalls += 1;
        return forgedPassResult(context);
      }
    };
    const identity = fixtureIdentity({ executorType:'api' });
    const { adapter,counter } = createCountingAdapter({
      identity,
      execute:async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','running artifact','w08-artifact'
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{
          exitCode:0,processStatus:'running'
        });
      }
    });
    const setup = createRunFixture({
      name:'w08-running-waits-for-truth',identity,adapters:[adapter],verifier
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'w08-running');
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-w08-running'
      });
      const before = snapshotVerificationState(setup,prepared.runId);
      await assert.rejects(setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedGeneration:claimed.generation,expectedAttempt:1,
          verificationId:'w08-verify',idempotencyKey:'w08-verify'
        }
      ),{ code:'RUN_NOT_AWAITING_VERIFICATION' });
      assert.equal(verifierCalls,0);
      assert.equal(counter.calls,1);
      assert.deepEqual(snapshotVerificationState(setup,prepared.runId),before);
      assert.equal(before.dispatch.status,'uncertain');
      assert.equal(before.artifacts.length,1);
      assert.equal(before.artifacts[0].verificationStatus,'pending');
      verifiedScenarios += 1;
    } finally {
      setup.cleanup();
    }
  }

  {
    const identity = fixtureIdentity({ executorType:'api' });
    const { adapter,counter } = createCountingAdapter({
      identity,
      execute:async (ctx,{ session }) => exitedResult(ctx.runId,session,{
        exitCode:0,processStatus:'running'
      })
    });
    const setup = createRunFixture({
      name:'uncertain-holds-last-slot',identity,concurrencyLimit:1,maxParallel:1,
      adapters:[adapter],
      workstreams:current => [
        workstream(current,'A'),
        workstream(current,'B')
      ]
    });
    try {
      const taskA = setup.tasks.find(task => task.workstreamKey === 'A');
      const taskB = setup.tasks.find(task => task.workstreamKey === 'B');
      const preparedA = await prepareRun(setup,taskA,'slot-A');
      const preparedB = await prepareRun(setup,taskB,'slot-B');
      const claimedA = claimRun(setup,preparedA.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:preparedA.runId,expectedGeneration:claimedA.generation,
        idempotencyKey:'launch-slot-A'
      });
      assert.throws(() => claimRun(setup,preparedB.runId),
        { code:'MISSION_CONCURRENCY_LIMIT' });
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:preparedB.runId
      }).status,'queued');
      assert.equal(setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:preparedA.runId
      }).state,'blocked');
      assert.equal(counter.calls,1);
      await assert.rejects(setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:preparedA.runId,
          expectedGeneration:claimedA.generation,expectedAttempt:1,
          verificationId:'slot-uncertain-verify',
          idempotencyKey:'slot-uncertain-verify'
        }
      ),{ code:'RUN_NOT_AWAITING_VERIFICATION' });
      verifiedScenarios += 1;
    } finally {
      setup.cleanup();
    }
  }
  console.log(
    `ok: F W01-W09 and ${verifiedScenarios} adapter outcome/exit cases preserve terminal evidence`
  );
}

function settlementStats(setup, runId) {
  const run = setup.repository.getAgentRun({
    projectId:setup.projectId,missionId:setup.mission.id,id:runId
  });
  const dispatch = setup.repository.getRunDispatch({
    projectId:setup.projectId,missionId:setup.mission.id,runId
  });
  const events = type => setup.repository.listRunEventsAfterCursor({
    projectId:setup.projectId,missionId:setup.mission.id,runId,type,limit:200
  });
  return {
    run,
    dispatch,
    permits:events('run.launch_requested').length,
    exitEvents:events('executor.exited').length,
    usageEvents:events('run.usage').length,
    verifiedEvents:events('run.verified').length,
    recoveryDecisions:setup.repository.listHumanDecisions({
      projectId:setup.projectId,missionId:setup.mission.id,runId,
      type:'run_recovery'
    }).length
  };
}

async function launchSettlementScenario({
  name, executorType = 'api', started = true, processStatus, exitCode = null,
  error = null, stopConfirmed = null, usage = null, throwError = false
}) {
  const identity = fixtureIdentity({ executorType });
  const enforcement = createCountingAdapter().adapter.enforcement;
  let calls = 0;
  const adapter = {
    identity,
    requiredTools:[],
    enforcement,
    async execute(ctx) {
      calls += 1;
      const session = `settlement-${ctx.runId}`;
      if (started) await ctx.onStarted({ runtimeSessionId:session,processId:null });
      if (throwError) {
        const thrown = Object.assign(new Error('fixture thrown timeout'), {
          code:'RUN_TIMEOUT',
          category:'timeout',
          retryable:false,
          details:stopConfirmed === null ? {} : { stopConfirmed },
          started:true,
          processStatus:'timed_out'
        });
        throw thrown;
      }
      const normalizedError = error === null ? null : {
        code:error.code,
        message:error.message,
        details:stopConfirmed === null ? {} : { stopConfirmed }
      };
      return exitedResult(ctx.runId,started ? session : null,{
        processStatus,exitCode,error:normalizedError,usage
      });
    }
  };
  const setup = createRunFixture({
    name,identity,adapters:[adapter]
  });
  const prepared = await prepareRun(setup,setup.taskA,name);
  const claimed = claimRun(setup,prepared.runId);
  const request = {
    runId:prepared.runId,expectedGeneration:claimed.generation,
    idempotencyKey:`launch-${name}`
  };
  const result = await setup.launcher.launch(
    workerAction(setup,'launch'),request
  );
  return { setup,prepared,claimed,request,result,calls:() => calls };
}

async function adapterSettlementAndUsageConsistencyCase() {
  const timeoutError = { code:'RUN_TIMEOUT',message:'fixture timeout' };
  const overBudget = {
    tokens:301,cost_micros:3,wall_time_seconds:1,turns:1
  };
  const scenarios = [
    {
      name:'H-X01-clean', processStatus:'exited', exitCode:null,
      expectedRun:'blocked', expectedDispatch:'exited', expectedFailure:null,
      expectedExitEvents:1, expectedRecovery:0, expectedUsage:0,
      expectedStarted:true, expectedError:null, expectedExitCode:null
    },
    {
      name:'H-X02-nonzero', processStatus:'exited', exitCode:13,
      expectedRun:'failed', expectedDispatch:'closed', expectedFailure:'EXECUTOR_EXIT',
      expectedExitEvents:1, expectedRecovery:0, expectedUsage:0,
      expectedStarted:true, expectedError:'EXECUTOR_EXIT', expectedExitCode:13
    },
    {
      name:'H-X03-no-start', started:false, processStatus:'exited', exitCode:null,
      expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'EXECUTION_UNCERTAIN', expectedExitEvents:0,
      expectedRecovery:1, expectedUsage:0, expectedStarted:false,
      expectedError:'EXECUTION_UNCERTAIN', expectedExitCode:null
    },
    {
      name:'H-X04-timeout-confirmed', processStatus:'timed_out', error:timeoutError,
      stopConfirmed:true, expectedRun:'failed', expectedDispatch:'closed',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:1, expectedRecovery:0,
      expectedUsage:0, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:true, expectedExitCode:null
    },
    {
      name:'H-X05-timeout-unconfirmed', processStatus:'timed_out', error:timeoutError,
      stopConfirmed:false, expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:0, expectedRecovery:1,
      expectedUsage:0, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:false, expectedExitCode:null
    },
    {
      name:'H-W05-timeout-unspecified', processStatus:'timed_out', error:timeoutError,
      stopConfirmed:null, expectedRun:'failed', expectedDispatch:'closed',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:1, expectedRecovery:0,
      expectedUsage:0, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:null, expectedExitCode:null
    },
    {
      name:'H-X07-only-over', processStatus:'exited', exitCode:null,
      usage:overBudget, expectedRun:'failed', expectedDispatch:'closed',
      expectedFailure:'BUDGET_EXHAUSTED', expectedExitEvents:1,
      expectedRecovery:0, expectedUsage:1, expectedStarted:true,
      expectedError:'BUDGET_EXHAUSTED', expectedBudget:true, expectedExitCode:null
    },
    {
      name:'H-X08-cli-missing-code', executorType:'cli',
      processStatus:'exited', exitCode:null, expectedRun:'blocked',
      expectedDispatch:'uncertain', expectedFailure:'EXECUTION_UNCERTAIN',
      expectedExitEvents:0, expectedRecovery:1, expectedUsage:0,
      expectedStarted:true, expectedError:'EXECUTION_UNCERTAIN', expectedExitCode:null
    },
    {
      name:'H-throw-timeout-unconfirmed', processStatus:'timed_out',
      error:timeoutError, stopConfirmed:false, throwError:true,
      expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:0, expectedRecovery:1,
      expectedUsage:0, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:false, expectedExitCode:null
    },
    {
      name:'H-throw-timeout-confirmed', processStatus:'timed_out',
      error:timeoutError, stopConfirmed:true, throwError:true,
      expectedRun:'failed', expectedDispatch:'closed',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:1, expectedRecovery:0,
      expectedUsage:0, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:true, expectedExitCode:null
    },
    {
      name:'H-timeout-confirmed-over', processStatus:'timed_out',
      error:timeoutError, stopConfirmed:true, usage:overBudget,
      expectedRun:'failed', expectedDispatch:'closed',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:1, expectedRecovery:0,
      expectedUsage:1, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:true, expectedBudget:true, expectedExitCode:null
    },
    {
      name:'H-timeout-unconfirmed-over', processStatus:'timed_out',
      error:timeoutError, stopConfirmed:false, usage:overBudget,
      expectedRun:'blocked', expectedDispatch:'uncertain',
      expectedFailure:'RUN_TIMEOUT', expectedExitEvents:0, expectedRecovery:1,
      expectedUsage:1, expectedStarted:true, expectedError:'RUN_TIMEOUT',
      expectedStop:false, expectedBudget:true, expectedExitCode:null
    }
  ];

  for (const scenario of scenarios) {
    const context = await launchSettlementScenario(scenario);
    try {
      const stats = settlementStats(context.setup,context.prepared.runId);
      assert.equal(context.calls(),1,scenario.name);
      assert.equal(stats.run.state,scenario.expectedRun,scenario.name);
      assert.equal(stats.dispatch.status,scenario.expectedDispatch,scenario.name);
      assert.equal(stats.run.failureCode,scenario.expectedFailure,scenario.name);
      assert.equal(stats.exitEvents,scenario.expectedExitEvents,scenario.name);
      assert.equal(stats.recoveryDecisions,scenario.expectedRecovery,scenario.name);
      assert.equal(stats.usageEvents,scenario.expectedUsage,scenario.name);
      assert.equal(stats.verifiedEvents,0,scenario.name);
      assert.equal(stats.permits,1,scenario.name);
      assert.equal(context.result.runState,stats.run.state,scenario.name);
      assert.equal(context.result.dispatchStatus,stats.dispatch.status,scenario.name);
      assert.equal(context.result.started,scenario.expectedStarted,scenario.name);
      assert.equal(context.result.exitCode,scenario.expectedExitCode,scenario.name);
      assert.equal(context.result.failureCode ?? null,scenario.expectedFailure,scenario.name);
      assert.equal(context.result.error?.code ?? null,scenario.expectedError,scenario.name);
      if (scenario.expectedStop !== undefined) {
        if (scenario.expectedStop === null) {
          assert.equal(Object.hasOwn(
            context.result.error?.details || {},'stopConfirmed'
          ),false,scenario.name);
        } else {
          assert.equal(context.result.error?.details?.stopConfirmed,
            scenario.expectedStop,scenario.name);
        }
      }
      if (scenario.expectedBudget) {
        assert.equal(context.result.budgetExceeded?.exceeded,true,scenario.name);
        assert.ok(context.result.budgetExceeded.items.some(item =>
          item.budget === 'tokens'),scenario.name);
      } else {
        assert.equal(context.result.budgetExceeded ?? null,null,scenario.name);
      }
      if (scenario.name === 'H-X02-nonzero') {
        const status = context.setup.lifecycle.status(
          managerAction(context.setup,'status'),{
            missionId:context.setup.mission.id,runId:context.prepared.runId
          }
        );
        assert.equal(status.runState,'failed');
        assert.equal(status.processStatus,'closed');
        assert.equal(status.exitCode,13);
        assert.equal(status.failureCode,'EXECUTOR_EXIT');
      }
      const replay = await context.setup.launcher.launch(
        workerAction(context.setup,'launch'),context.request
      );
      assert.equal(replay.replayed,true,scenario.name);
      assert.equal(replay.launchGranted,false,scenario.name);
      assert.equal(context.calls(),1,scenario.name);
      const afterReplay = settlementStats(context.setup,context.prepared.runId);
      assert.equal(afterReplay.exitEvents,stats.exitEvents,scenario.name);
      assert.equal(afterReplay.recoveryDecisions,stats.recoveryDecisions,scenario.name);
      assert.equal(afterReplay.usageEvents,stats.usageEvents,scenario.name);
    } finally {
      context.setup.cleanup();
    }
  }

  {
    const context = await launchSettlementScenario({
      name:'H-cancel-confirmed-over', processStatus:'cancelled',
      exitCode:null, usage:overBudget
    });
    try {
      const stats = settlementStats(context.setup,context.prepared.runId);
      assert.equal(stats.run.state,'cancelled');
      assert.equal(stats.dispatch.status,'closed');
      assert.equal(stats.run.failureCode,'RUN_CANCELLED');
      assert.equal(stats.exitEvents,0);
      assert.equal(stats.recoveryDecisions,0);
      assert.equal(stats.usageEvents,1);
      assert.equal(context.result.runState,'cancelled');
      assert.equal(context.result.failureCode,'RUN_CANCELLED');
      assert.equal(context.result.error,null);
      assert.equal(context.result.budgetExceeded?.exceeded,true);
    } finally {
      context.setup.cleanup();
    }
  }

  {
    const identity = fixtureIdentity({ executorType:'api' });
    const enforcement = createCountingAdapter().adapter.enforcement;
    let calls = 0;
    const adapter = createApiAdapter({
      identity,
      enforcement,
      requiresCredential:false,
      request:async ({ signal }) => {
        calls += 1;
        await new Promise(resolve => signal.addEventListener('abort',resolve,{ once:true }));
        return { processStatus:'exited',usage:overBudget };
      },
      decode:value => value
    });
    const setup = createRunFixture({
      name:'H-X06-late-over',
      identity,
      adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:1 })
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,'H-X06-late-over');
      const claimed = claimRun(setup,prepared.runId);
      const request = {
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-H-X06-late-over'
      };
      const result = await setup.launcher.launch(
        workerAction(setup,'launch'),request
      );
      const stats = settlementStats(setup,prepared.runId);
      assert.equal(calls,1);
      assert.equal(stats.run.state,'blocked');
      assert.equal(stats.dispatch.status,'uncertain');
      assert.equal(stats.run.failureCode,'RUN_TIMEOUT');
      assert.equal(stats.exitEvents,0);
      assert.equal(stats.recoveryDecisions,1);
      assert.equal(stats.usageEvents,1);
      assert.equal(result.runState,'blocked');
      assert.equal(result.dispatchStatus,'uncertain');
      assert.equal(result.error.code,'RUN_TIMEOUT');
      assert.equal(result.error.details.stopConfirmed,false);
      assert.equal(result.usage.tokens,301);
      assert.equal(result.budgetExceeded?.exceeded,true);
      const replay = await setup.launcher.launch(
        workerAction(setup,'launch'),request
      );
      assert.equal(replay.replayed,true);
      assert.equal(calls,1);
    } finally {
      setup.cleanup();
    }
  }

  for (const scenario of [
    {
      name:'H-exit-write-failure-recovers',
      processStatus:'exited',
      trigger:`CREATE TRIGGER inject_h_exit BEFORE INSERT ON run_events
        WHEN NEW.type='executor.exited'
        BEGIN SELECT RAISE(ABORT,'injected_h_exit'); END;`,
      expectedRecorded:true,
      expectedRun:'blocked',
      expectedDispatch:'uncertain',
      expectedRecovery:1
    },
    {
      name:'H-uncertain-write-failure-truthful',
      processStatus:'exited',
      trigger:`CREATE TRIGGER inject_h_exit BEFORE INSERT ON run_events
        WHEN NEW.type IN ('executor.exited','run.recovery_required')
        BEGIN SELECT RAISE(ABORT,'injected_h_uncertain'); END;`,
      expectedRecorded:false,
      expectedRun:'running',
      expectedDispatch:'running',
      expectedRecovery:0
    },
    {
      name:'H-failed-write-failure-recovers',
      processStatus:'timed_out',
      error:timeoutError,
      stopConfirmed:true,
      trigger:`CREATE TRIGGER inject_h_failed BEFORE INSERT ON run_events
        WHEN NEW.type='executor.exited'
        BEGIN SELECT RAISE(ABORT,'injected_h_failed'); END;`,
      expectedRecorded:true,
      expectedRun:'blocked',
      expectedDispatch:'uncertain',
      expectedRecovery:1
    }
  ]) {
    const identity = fixtureIdentity({ executorType:'api' });
    const enforcement = createCountingAdapter().adapter.enforcement;
    let calls = 0;
    const adapter = {
      identity,
      requiredTools:[],
      enforcement,
      async execute(ctx) {
        calls += 1;
        await ctx.onStarted({ runtimeSessionId:`failure-${ctx.runId}`,processId:null });
        return exitedResult(ctx.runId,`failure-${ctx.runId}`,{
          processStatus:scenario.processStatus,
          exitCode:null,
          error:scenario.error ? {
            ...scenario.error,
            details:{ stopConfirmed:scenario.stopConfirmed }
          } : null
        });
      }
    };
    const setup = createRunFixture({
      name:scenario.name,identity,adapters:[adapter]
    });
    try {
      const prepared = await prepareRun(setup,setup.taskA,scenario.name);
      const claimed = claimRun(setup,prepared.runId);
      setup.database.exec(scenario.trigger);
      const result = await setup.launcher.launch(
        workerAction(setup,'launch'),{
          runId:prepared.runId,expectedGeneration:claimed.generation,
          idempotencyKey:`launch-${scenario.name}`
        }
      );
      const stats = settlementStats(setup,prepared.runId);
      assert.equal(calls,1,scenario.name);
      assert.equal(result.stateRecorded,scenario.expectedRecorded,scenario.name);
      assert.equal(result.runState,scenario.expectedRun,scenario.name);
      assert.equal(result.dispatchStatus,scenario.expectedDispatch,scenario.name);
      assert.equal(stats.run.state,scenario.expectedRun,scenario.name);
      assert.equal(stats.dispatch.status,scenario.expectedDispatch,scenario.name);
      assert.equal(stats.exitEvents,0,scenario.name);
      assert.equal(stats.recoveryDecisions,scenario.expectedRecovery,scenario.name);
    } finally {
      setup.cleanup();
    }
  }
  console.log(
    'ok: H settlement evidence, first-cause usage, nonzero response and persistence failure stay consistent'
  );
}

async function apiTimeoutStopEvidenceCase() {
  const overBudget = {
    tokens:301,cost_micros:3,wall_time_seconds:1,turns:1
  };
  const scenarios = [
    {
      name:'Y01', mode:'timed_out', proof:false, afterDeadline:false
    },
    {
      name:'Y02', mode:'timed_out', proof:true, afterDeadline:true
    },
    {
      name:'Y03', mode:'failed', proof:'missing', afterDeadline:true
    },
    {
      name:'Y04', mode:'timed_out', proof:false, afterDeadline:true
    },
    {
      name:'Y05', mode:'crashed', proof:false, afterDeadline:true,
      usage:overBudget,event:true,restart:true
    },
    {
      name:'Y06', mode:'failed', proof:false, afterDeadline:true
    },
    {
      name:'Y07', mode:'timed_out', proof:null, afterDeadline:true
    },
    {
      name:'Y10-explicit-zero', mode:'timed_out', proof:0, afterDeadline:true
    },
    {
      name:'Y11-string-true', mode:'crashed', proof:'true', afterDeadline:true
    }
  ];
  const compared = new Map();

  for (const scenario of scenarios) {
    const identity = fixtureIdentity({ executorType:'api' });
    const enforcement = createCountingAdapter().adapter.enforcement;
    const directory = scenario.restart
      ? path.join(ROOT,`api-timeout-${scenario.name}`) : null;
    const databaseFile = scenario.restart
      ? path.join(directory,'timeout.db') : ':memory:';
    let calls = 0;
    let aborted = false;
    let rawAdapterResult = null;
    const nativeAdapter = createApiAdapter({
      identity,
      enforcement,
      requiresCredential:false,
      request:async ({ signal }) => {
        calls += 1;
        if (scenario.afterDeadline) {
          await new Promise(resolve => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort',resolve,{ once:true });
          });
        }
        aborted = signal.aborted;
        return {
          processStatus:scenario.mode,
          runtimeSessionId:'api-timeout-session',
          events:scenario.event ? [{
            id:`${scenario.name}-event`,
            sequence:1,
            type:'run.progress',
            summary:'API timeout usage evidence',
            payload:{ source:'fixture' }
          }] : [],
          usage:scenario.usage ?? null,
          error:scenario.proof === 'missing' ? null : {
            code:'RUN_TIMEOUT',
            message:'local timeout result',
            details:{ stopConfirmed:scenario.proof }
          }
        };
      },
      decode:value => value
    });
    const adapter = {
      identity:nativeAdapter.identity,
      requiredTools:nativeAdapter.requiredTools,
      enforcement:nativeAdapter.enforcement,
      requiresCredential:nativeAdapter.requiresCredential,
      async execute(context) {
        rawAdapterResult = await nativeAdapter.execute(context);
        return rawAdapterResult;
      }
    };
    const setup = createRunFixture({
      name:`api-timeout-${scenario.name}`,
      identity,
      adapters:[adapter],
      workerExecutionPolicy:baseExecutionPolicy({ timeout_seconds:1 }),
      ...(scenario.restart ? { directory,databaseFile } : {})
    });
    let reopened = null;
    try {
      const prepared = await prepareRun(
        setup,setup.taskA,`api-timeout-${scenario.name}`
      );
      const claimed = claimRun(setup,prepared.runId);
      const request = {
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:`launch-${scenario.name}`
      };
      const result = await setup.launcher.launch(
        workerAction(setup,'launch'),request
      );
      const stats = settlementStats(setup,prepared.runId);
      const mustHold = scenario.proof !== 'missing' && scenario.proof !== true;
      const expectedReported = scenario.proof === true
        || scenario.proof === 'missing';
      assert.equal(calls,1,scenario.name);
      assert.equal(aborted,scenario.afterDeadline,scenario.name);
      assert.equal(rawAdapterResult.runtimeSessionId,
        'api-timeout-session',scenario.name);
      assert.equal(rawAdapterResult.error.code,'RUN_TIMEOUT',scenario.name);
      assert.equal(rawAdapterResult.error.details.stopConfirmed,
        expectedReported,scenario.name);
      if (scenario.afterDeadline) {
        assert.equal(rawAdapterResult.error.details.abortSent,
          true,scenario.name);
        assert.equal(rawAdapterResult.error.details.transportSettled,
          true,scenario.name);
        assert.equal(rawAdapterResult.error.details.transportStatus,
          scenario.mode,scenario.name);
        if (mustHold) {
          assert.equal(rawAdapterResult.processStatus,'unknown',scenario.name);
        }
      }
      assert.equal(stats.run.state,mustHold ? 'blocked' : 'failed',scenario.name);
      assert.equal(stats.dispatch.status,
        mustHold ? 'uncertain' : 'closed',scenario.name);
      assert.equal(stats.run.failureCode,'RUN_TIMEOUT',scenario.name);
      assert.equal(stats.exitEvents,mustHold ? 0 : 1,scenario.name);
      assert.equal(stats.recoveryDecisions,mustHold ? 1 : 0,scenario.name);
      assert.equal(stats.usageEvents,scenario.usage ? 1 : 0,scenario.name);
      assert.equal(stats.verifiedEvents,0,scenario.name);
      assert.equal(stats.permits,1,scenario.name);
      assert.equal(result.runState,stats.run.state,scenario.name);
      assert.equal(result.dispatchStatus,stats.dispatch.status,scenario.name);
      assert.equal(result.error?.code,'RUN_TIMEOUT',scenario.name);
      assert.equal(result.error?.details?.stopConfirmed,
        expectedReported,scenario.name);
      assert.equal(result.usage?.tokens ?? null,
        scenario.usage ? 301 : null,scenario.name);
      assert.equal(result.budgetExceeded?.exceeded ?? false,
        Boolean(scenario.usage),scenario.name);
      if (scenario.event) {
        assert.equal(setup.repository.listRunEventsAfterCursor({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run.progress',limit:20
        }).length,1,scenario.name);
        assert.equal(result.events.length,1,scenario.name);
      }
      const beforeReplay = JSON.stringify(stats);
      const replay = await setup.launcher.launch(
        workerAction(setup,'launch'),request
      );
      assert.equal(replay.replayed,true,scenario.name);
      assert.equal(replay.launchGranted,false,scenario.name);
      assert.equal(calls,1,scenario.name);
      assert.equal(JSON.stringify(
        settlementStats(setup,prepared.runId)
      ),beforeReplay,scenario.name);
      const comparable = {
        reported:result.error.details.stopConfirmed,
        state:{
          run:stats.run.state,dispatch:stats.dispatch.status,
          exit:stats.exitEvents,recovery:stats.recoveryDecisions,
          usage:stats.usageEvents,verified:stats.verifiedEvents,
          failure:stats.run.failureCode
        }
      };
      compared.set(scenario.name,comparable);

      if (scenario.restart) {
        setup.database.close();
        reopened = openLifecycleDatabase(databaseFile);
        const repository = createRepository({
          database:reopened,clock:() => new Date(FIXTURE_NOW),
          runtimeMatrix:setup.runtimeMatrix
        });
        const persistedRun = repository.getAgentRun({
          projectId:setup.projectId,missionId:setup.mission.id,
          id:prepared.runId
        });
        const persistedDispatch = repository.getRunDispatch({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId
        });
        assert.equal(persistedRun.state,'blocked');
        assert.equal(persistedDispatch.status,'uncertain');
        assert.equal(repository.listHumanDecisions({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run_recovery',status:'pending'
        }).length,1);
        assert.equal(repository.listRunEventsAfterCursor({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run.usage',limit:20
        }).length,1);
        assert.equal(repository.listRunEventsAfterCursor({
          projectId:setup.projectId,missionId:setup.mission.id,
          runId:prepared.runId,type:'run.launch_requested',limit:20
        }).length,1);
        assert.equal(reopened.prepare(`SELECT count(*) n FROM execution_commands
          WHERE mission_id=? AND run_id=? AND operation='launch'`).get(
          setup.mission.id,prepared.runId).n,1);
        const restarted = createMissionRunLauncher({
          repository,runtimeMatrix:setup.runtimeMatrix,adapters:[],
          currentTime:() => FIXTURE_NOW
        });
        const replayAfterRestart = await restarted.launch(
          workerAction(setup,'launch'),request
        );
        assert.equal(replayAfterRestart.replayed,true);
        assert.equal(replayAfterRestart.launchGranted,false);
        assert.equal(calls,1);
      }
    } finally {
      if (reopened) {
        try { reopened.close(); } catch { /* already closed */ }
      }
      setup.cleanup();
      if (directory) rmSync(directory,{ recursive:true,force:true });
    }
  }

  assert.deepEqual(compared.get('Y01').state,compared.get('Y04').state);
  assert.equal(compared.get('Y01').reported,compared.get('Y04').reported);
  assert.equal(compared.get('Y01').reported,false);
  console.log(
    'ok: H1 API timeout preserves explicit stop evidence, first cause, usage, recovery and restart replay'
  );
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
    const claimed = await claimRun(setup,prepared.runId);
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
    }).status,'closed');
    assert.equal(production.repository.getAgentRun({
      projectId:production.projectId,missionId:production.mission.id,id:prepared.runId
    }).state,'failed');
    assert.equal(production.repository.listRunEventsAfterCursor({
      projectId:production.projectId,missionId:production.mission.id,runId:prepared.runId,
      type:'run.launch_requested',limit:20
    }).length,0);
    assert.equal(production.repository.listRunEventsAfterCursor({
      projectId:production.projectId,missionId:production.mission.id,runId:prepared.runId,
      type:'run.preflight_failed',limit:20
    }).length,1);
    assert.equal(production.repository.listHumanDecisions({
      projectId:production.projectId,missionId:production.mission.id,
      runId:prepared.runId,status:'pending'
    }).filter(item => item.context?.kind === 'run_failure_policy').length,1);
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

function directoryLinkType() {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

function forgedPassResult(context) {
  return {
    outcome:'passed',
    artifactChecks:context.artifacts.map(artifact => ({
      artifactId:artifact.id,
      passed:true,
      checksum:artifact.checksum,
      observedChecksum:artifact.checksum
    })),
    workspace:{
      available:true,accepted:true,snapshotDigest:sha256('forged verifier workspace'),
      headCommit:null,branch:null,clean:true,modifiedCount:0,untrackedCount:0
    },
    acceptance:context.requiredAcceptance.map((test,index) => ({
      test,
      passed:true,
      evidenceDigest:sha256(JSON.stringify({
        test,index,runId:context.run.id,kind:'forged-pass'
      }))
    }))
  };
}

async function launchArtifactVerificationRun({ name, verifier, beforeRegister = null }) {
  const identity = fixtureIdentity({ executorType:'api' });
  let setup = null;
  let registration = null;
  let registeredArtifact = null;
  const { adapter,counter } = createCountingAdapter({
    identity,
    execute:async (ctx,{ session }) => {
      const artifact = writeArtifactFixture(
        ctx.workspacePath,'src/a/output.txt','stable verification content',
        `artifact_${ctx.runId}`
      );
      registeredArtifact = artifact;
      if (beforeRegister) await beforeRegister(ctx,artifact,setup);
      try {
        registration = await ctx.createArtifact(artifact);
      } catch (error) {
        registration = { error:error?.code || 'UNKNOWN' };
      }
      return exitedResult(ctx.runId,session,{
        exitCode:null,processStatus:'exited'
      });
    }
  });
  setup = createRunFixture({
    name,identity,adapters:[adapter],verifier
  });
  const prepared = await prepareRun(setup,setup.taskA,`${name}-worktree`);
  const claimed = claimRun(setup,prepared.runId);
  const launched = await setup.launcher.launch(workerAction(setup,'launch'),{
    runId:prepared.runId,expectedGeneration:claimed.generation,
    idempotencyKey:`launch-${name}`
  });
  assert.equal(launched.runState,'blocked',name);
  return {
    setup,prepared,claimed,launched,counter,
    artifact:registeredArtifact,registration
  };
}

function verificationCommand(context, key) {
  return {
    missionId:context.setup.mission.id,
    runId:context.prepared.runId,
    expectedGeneration:context.claimed.generation,
    expectedAttempt:1,
    verificationId:key,
    idempotencyKey:key
  };
}

function assertVerificationLeftNoSuccess(setup, runId, before) {
  const after = snapshotVerificationState(setup,runId);
  assert.deepEqual(after,before);
  assert.equal(after.run.state,'blocked');
  assert.equal(after.dispatch.status,'exited');
  assert.equal(after.artifacts.every(artifact =>
    artifact.verificationStatus === 'pending'),true);
  assert.equal(after.verifiedEvents,0);
  assert.equal(after.artifactEvents,0);
  assert.equal(after.receipts,0);
  assert.equal(setup.repository.listRunEventsAfterCursor({
    projectId:setup.projectId,missionId:setup.mission.id,runId,
    type:'run.verification_failed',limit:20
  }).length,0);
}

async function verificationWorkspaceEvidenceCase() {
  {
    let verifierCalls = 0;
    const baselineVerifier = deterministicVerifier();
    const verifier = {
      id:'normal-w10-verifier',
      async verify(context) {
        verifierCalls += 1;
        return baselineVerifier.verify(context);
      }
    };
    const context = await launchArtifactVerificationRun({
      name:'verify-junction-before',verifier
    });
    let link = null;
    try {
      assert.ok(context.registration?.id);
      const target = path.join(context.prepared.worktree,'src','a');
      const sibling = path.join(context.setup.root,'verify-before-sibling');
      renameSync(target,sibling);
      link = target;
      symlinkSync(sibling,link,directoryLinkType());
      const before = snapshotVerificationState(
        context.setup,context.prepared.runId
      );
      await assert.rejects(context.setup.lifecycle.verifyRun(
        managerAction(context.setup,'verify-run'),
        verificationCommand(context,'verify-junction-before')
      ),{ code:'RUN_VERIFICATION_ARTIFACT_MISMATCH' });
      assert.equal(verifierCalls,0);
      assertVerificationLeftNoSuccess(
        context.setup,context.prepared.runId,before
      );
    } finally {
      if (link) {
        try { unlinkSync(link); } catch { /* link already removed */ }
      }
      context.setup.cleanup();
    }
  }

  {
    let verifierCalls = 0;
    const verifier = {
      id:'forged-pass-verifier',
      async verify(context) {
        verifierCalls += 1;
        return forgedPassResult(context);
      }
    };
    const context = await launchArtifactVerificationRun({
      name:'verify-workspace-missing',verifier
    });
    try {
      const moved = `${context.prepared.worktree}-moved`;
      renameSync(context.prepared.worktree,moved);
      const before = snapshotVerificationState(
        context.setup,context.prepared.runId
      );
      await assert.rejects(context.setup.lifecycle.verifyRun(
        managerAction(context.setup,'verify-run'),
        verificationCommand(context,'verify-workspace-missing')
      ),{ code:'RUN_VERIFICATION_WORKSPACE_INVALID' });
      assert.equal(verifierCalls,0);
      assertVerificationLeftNoSuccess(
        context.setup,context.prepared.runId,before
      );
    } finally {
      context.setup.cleanup();
    }
  }

  for (const scenario of [
    {
      name:'verify-file-tampered',
      expectedCalls:1,
      mutate:context => writeFileSync(
        path.join(context.prepared.worktree,'src','a','output.txt'),
        'tampered before verification'
      )
    },
    {
      name:'verify-file-missing',
      expectedCalls:1,
      mutate:context => rmSync(path.join(
        context.prepared.worktree,'src','a','output.txt'
      ),{ force:true })
    },
    {
      name:'verify-file-becomes-directory',
      expectedCalls:0,
      mutate:context => {
        const file = path.join(
          context.prepared.worktree,'src','a','output.txt'
        );
        rmSync(file,{ force:true });
        mkdirSync(file,{ recursive:true });
      }
    }
  ]) {
    let verifierCalls = 0;
    const verifier = {
      id:`${scenario.name}-verifier`,
      async verify(context) {
        verifierCalls += 1;
        return forgedPassResult(context);
      }
    };
    const context = await launchArtifactVerificationRun({
      name:scenario.name,verifier
    });
    try {
      scenario.mutate(context);
      const before = snapshotVerificationState(
        context.setup,context.prepared.runId
      );
      await assert.rejects(context.setup.lifecycle.verifyRun(
        managerAction(context.setup,'verify-run'),
        verificationCommand(context,scenario.name)
      ),{ code:'RUN_VERIFICATION_ARTIFACT_MISMATCH' });
      assert.equal(verifierCalls,scenario.expectedCalls,scenario.name);
      assertVerificationLeftNoSuccess(
        context.setup,context.prepared.runId,before
      );
    } finally {
      context.setup.cleanup();
    }
  }

  {
    const identity = fixtureIdentity({ executorType:'api' });
    let setup = null;
    let link = null;
    let registration = null;
    const { adapter } = createCountingAdapter({
      identity,
      execute:async (ctx,{ session }) => {
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','registration junction fixture',
          `artifact_${ctx.runId}`
        );
        const target = path.join(ctx.workspacePath,'src','a');
        const sibling = path.join(setup.root,'registration-sibling');
        renameSync(target,sibling);
        link = target;
        symlinkSync(sibling,link,directoryLinkType());
        try {
          registration = await ctx.createArtifact(artifact);
        } catch (error) {
          registration = { error:error?.code || 'UNKNOWN' };
        }
        return exitedResult(ctx.runId,session,{
          exitCode:null,processStatus:'exited'
        });
      }
    });
    setup = createRunFixture({
      name:'verify-junction-at-register',identity,adapters:[adapter],
      verifier:deterministicVerifier()
    });
    try {
      const prepared = await prepareRun(
        setup,setup.taskA,'verify-junction-at-register'
      );
      const claimed = claimRun(setup,prepared.runId);
      await setup.launcher.launch(workerAction(setup,'launch'),{
        runId:prepared.runId,expectedGeneration:claimed.generation,
        idempotencyKey:'launch-verify-junction-at-register'
      });
      assert.equal(registration?.error,'PATH_OUTSIDE_WORKSPACE');
      assert.equal(setup.repository.listRunArtifacts({
        projectId:setup.projectId,missionId:setup.mission.id,
        runId:prepared.runId,limit:20
      }).length,0);
    } finally {
      if (link) {
        try { unlinkSync(link); } catch { /* link already removed */ }
      }
      setup.cleanup();
    }
  }

  const callbackScenarios = [
    {
      name:'verify-workspace-renamed',
      expectedCode:'RUN_VERIFICATION_WORKSPACE_INVALID',
      links:[],
      mutate:async context => {
        renameSync(
          context.workspacePath,
          `${context.workspacePath}-moved-during-verification`
        );
      }
    },
    {
      name:'verify-file-changed-during-callback',
      expectedCode:'RUN_VERIFICATION_ARTIFACT_MISMATCH',
      links:[],
      mutate:async context => {
        writeFileSync(
          path.join(context.workspacePath,'src','a','output.txt'),
          'changed during verification callback'
        );
      }
    },
    {
      name:'verify-path-redirected-outside-scope',
      expectedCode:'RUN_VERIFICATION_ARTIFACT_MISMATCH',
      links:['REDIRECT'],
      mutate:async context => {
        const source = path.join(context.workspacePath,'src','a');
        const outsideScope = path.join(context.workspacePath,'src','b');
        renameSync(source,outsideScope);
        symlinkSync(outsideScope,source,directoryLinkType());
      }
    },
    {
      name:'verify-same-path-new-directory',
      expectedCode:'RUN_VERIFICATION_ARTIFACT_MISMATCH',
      links:[],
      mutate:async context => {
        const directory = path.join(context.workspacePath,'src','a');
        const file = path.join(directory,'output.txt');
        rmSync(directory,{ recursive:true,force:true });
        mkdirSync(directory,{ recursive:true });
        writeFileSync(file,'stable verification content');
        const future = new Date(Date.now() + 60_000);
        utimesSync(file,future,future);
      }
    },
    {
      name:'verify-workspace-replaced-same-path',
      expectedCode:'RUN_VERIFICATION_WORKSPACE_INVALID',
      links:[],
      mutate:async context => {
        const root = context.workspacePath;
        renameSync(root,`${root}-replaced`);
        mkdirSync(path.join(root,'src','a'),{ recursive:true });
        writeFileSync(
          path.join(root,'src','a','output.txt'),
          'stable verification content'
        );
      }
    }
  ];

  for (const scenario of callbackScenarios) {
    let verifierCalls = 0;
    let link = null;
    const baselineVerifier = deterministicVerifier();
    const verifier = {
      id:`${scenario.name}-verifier`,
      async verify(context) {
        verifierCalls += 1;
        const result = await baselineVerifier.verify(context);
        await scenario.mutate(context);
        return result;
      }
    };
    const context = await launchArtifactVerificationRun({
      name:scenario.name,verifier
    });
    try {
      if (scenario.links.includes('REDIRECT')) {
        link = path.join(context.prepared.worktree,'src','a');
      }
      const before = snapshotVerificationState(
        context.setup,context.prepared.runId
      );
      await assert.rejects(context.setup.lifecycle.verifyRun(
        managerAction(context.setup,'verify-run'),
        verificationCommand(context,scenario.name)
      ),{ code:scenario.expectedCode });
      assert.equal(verifierCalls,1,scenario.name);
      assertVerificationLeftNoSuccess(
        context.setup,context.prepared.runId,before
      );
    } finally {
      if (link) {
        try { unlinkSync(link); } catch { /* link already removed */ }
      }
      context.setup.cleanup();
    }
  }

  {
    let verifierCalls = 0;
    let contextRef = null;
    const baselineVerifier = deterministicVerifier();
    const verifier = {
      id:'concurrent-artifact-insert-verifier',
      async verify(context) {
        verifierCalls += 1;
        const result = await baselineVerifier.verify(context);
        contextRef.setup.database.prepare(`INSERT INTO artifacts
          (id,project_id,mission_id,run_id,artifact_type,name,storage_kind,storage_ref,
           checksum_algorithm,checksum,size_bytes,mime_type,metadata_json,created_by,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          'artifact-concurrent-insert',
          contextRef.setup.projectId,
          contextRef.setup.mission.id,
          contextRef.prepared.runId,
          'file',
          'src/a/concurrent.txt',
          'relative_path',
          'src/a/concurrent.txt',
          'sha256',
          sha256('concurrent artifact'),
          19,
          'text/plain',
          '{}',
          'fault:concurrent',
          FIXTURE_NOW
        );
        return result;
      }
    };
    contextRef = await launchArtifactVerificationRun({
      name:'verify-db-artifact-set-changed',verifier
    });
    try {
      const before = snapshotVerificationState(
        contextRef.setup,contextRef.prepared.runId
      );
      await assert.rejects(contextRef.setup.lifecycle.verifyRun(
        managerAction(contextRef.setup,'verify-run'),
        verificationCommand(contextRef,'verify-db-artifact-set-changed')
      ),{ code:'RUN_VERIFICATION_EVIDENCE_INVALID' });
      assert.equal(verifierCalls,1);
      const after = snapshotVerificationState(
        contextRef.setup,contextRef.prepared.runId
      );
      assert.equal(after.run.state,'blocked');
      assert.equal(after.dispatch.status,'exited');
      assert.equal(after.artifacts.length,before.artifacts.length + 1);
      assert.equal(after.artifacts.every(artifact =>
        artifact.verificationStatus === 'pending'),true);
      assert.equal(after.verifiedEvents,0);
      assert.equal(after.artifactEvents,0);
      assert.equal(after.receipts,0);
    } finally {
      contextRef.setup.cleanup();
    }
  }

  {
    let verifierCalls = 0;
    const baselineVerifier = deterministicVerifier();
    const verifier = {
      id:'successful-replay-verifier',
      async verify(context) {
        verifierCalls += 1;
        return baselineVerifier.verify(context);
      }
    };
    const context = await launchArtifactVerificationRun({
      name:'verify-success-replay',verifier
    });
    try {
      const command = verificationCommand(context,'verify-success-replay');
      const verified = await context.setup.lifecycle.verifyRun(
        managerAction(context.setup,'verify-run'),command
      );
      assert.equal(verified.outcome,'passed');
      assert.equal(verified.replayed,false);
      assert.equal(verifierCalls,1);
      assert.equal(snapshotVerificationState(
        context.setup,context.prepared.runId
      ).run.state,'completed');
      renameSync(
        context.prepared.worktree,
        `${context.prepared.worktree}-after-commit`
      );
      const replay = await context.setup.lifecycle.verifyRun(
        managerAction(context.setup,'verify-run'),command
      );
      assert.equal(replay.replayed,true);
      assert.equal(replay.outcome,'passed');
      assert.equal(verifierCalls,1);
      const after = snapshotVerificationState(
        context.setup,context.prepared.runId
      );
      assert.equal(after.run.state,'completed');
      assert.equal(after.dispatch.status,'closed');
      assert.equal(after.artifacts[0].verificationStatus,'verified');
      assert.equal(after.verifiedEvents,1);
      assert.equal(after.artifactEvents,1);
      assert.equal(after.receipts,1);
    } finally {
      context.setup.cleanup();
    }
  }
  console.log(
    'ok: G W09-W13 + callback file/path/root changes preserve blocked/exited without partial success'
  );
}

async function launchWorkspaceRootBoundaryCase() {
  {
    let preflightCalls = 0;
    const { adapter,counter } = createCountingAdapter({
      execute:async () => {
        throw new Error('shared Mission root must never execute');
      }
    });
    adapter.preflight = async () => { preflightCalls += 1; };
    const setup = createRunFixture({
      name:'I-shared-mission-root-bind',adapters:[adapter]
    });
    try {
      const created = setup.lifecycle.createExecutionRun(
        managerAction(setup,'create-run'),{
          missionId:setup.mission.id,taskId:setup.taskA.id,
          idempotencyKey:'I-shared-bind-create'
        }
      );
      await assert.rejects(setup.lifecycle.bindWorkspace(
        managerAction(setup,'bind-workspace'),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:created.version,worktreePath:setup.root,
          branch:`fixture/${created.runId}`,baseCommit:setup.mission.baseCommit,
          idempotencyKey:'I-shared-bind'
        }
      ),{ code:'PATH_OUTSIDE_WORKSPACE' });
      const run = setup.repository.getAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,id:created.runId
      });
      assert.equal(run.state,'pending');
      assert.equal(run.worktreePath,null);
      assert.equal(setup.repository.getRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,runId:created.runId
      }),null);
      assert.equal(preflightCalls,0);
      assert.equal(counter.calls,0);
      assert.equal(settlementStats(setup,created.runId).permits,0);
    } finally {
      setup.cleanup();
    }
  }

  {
    let preflightCalls = 0;
    const { adapter,counter } = createCountingAdapter({
      execute:async () => {
        throw new Error('historically shared root must fail before execute');
      }
    });
    adapter.preflight = async () => { preflightCalls += 1; };
    const setup = createRunFixture({
      name:'I-shared-mission-root-preflight',adapters:[adapter]
    });
    try {
      const created = setup.lifecycle.createExecutionRun(
        managerAction(setup,'create-run'),{
          missionId:setup.mission.id,taskId:setup.taskA.id,
          idempotencyKey:'I-shared-preflight-create'
        }
      );
      const bound = setup.repository.bindRunWorkspaceCommand({
        projectId:setup.projectId,missionId:setup.mission.id,actor:'owner',
        idempotencyKey:'I-shared-preflight-bind',runId:created.runId,
        expectedVersion:created.version,worktreePath:setup.root,
        branch:`fixture/${created.runId}`,baseCommit:setup.mission.baseCommit
      });
      const queued = setup.lifecycle.enqueueExecutionRun(
        managerAction(setup,'enqueue-run'),{
          missionId:setup.mission.id,runId:created.runId,
          expectedVersion:bound.version,idempotencyKey:'I-shared-preflight-enqueue'
        }
      );
      const claimed = claimRun(
        setup,created.runId,'worker','I-shared-preflight-claim'
      );
      await assert.rejects(setup.launcher.launch(
        workerAction(setup,'launch'),{
          runId:created.runId,expectedGeneration:claimed.generation,
          idempotencyKey:'I-shared-preflight-launch'
        }
      ),{ code:'PATH_OUTSIDE_WORKSPACE' });
      const stats = settlementStats(setup,created.runId);
      assert.equal(stats.run.state,'dispatching');
      assert.equal(stats.dispatch.status,'claimed');
      assert.equal(stats.permits,0);
      assert.equal(stats.exitEvents,0);
      assert.equal(stats.recoveryDecisions,0);
      assert.equal(preflightCalls,0);
      assert.equal(counter.calls,0);
      assert.equal(queued.status,'queued');
    } finally {
      setup.cleanup();
    }
  }

  {
    let preflightCalls = 0;
    const { adapter,counter } = createCountingAdapter({
      execute:async () => {
        throw new Error('rebound root must fail before execute');
      }
    });
    adapter.preflight = async () => { preflightCalls += 1; };
    const setup = createRunFixture({
      name:'I-rebound-after-claim',adapters:[adapter]
    });
    let link = null;
    try {
      const prepared = await prepareRun(
        setup,setup.taskA,'I-rebound-tree'
      );
      const claimed = claimRun(setup,prepared.runId);
      const sibling = path.join(setup.root,'different-worktree');
      mkdirSync(sibling);
      renameSync(prepared.worktree,`${prepared.worktree}-saved`);
      link = prepared.worktree;
      symlinkSync(sibling,link,directoryLinkType());
      await assert.rejects(setup.launcher.launch(
        workerAction(setup,'launch'),{
          runId:prepared.runId,expectedGeneration:claimed.generation,
          idempotencyKey:'I-rebound-launch'
        }
      ),{ code:'PATH_OUTSIDE_WORKSPACE' });
      const stats = settlementStats(setup,prepared.runId);
      assert.equal(stats.run.state,'dispatching');
      assert.equal(stats.dispatch.status,'claimed');
      assert.equal(stats.permits,0);
      assert.equal(stats.exitEvents,0);
      assert.equal(stats.recoveryDecisions,0);
      assert.equal(preflightCalls,0);
      assert.equal(counter.calls,0);
    } finally {
      if (link) {
        try { unlinkSync(link); } catch { /* link already removed */ }
      }
      setup.cleanup();
    }
  }

  {
    let preflightCalls = 0;
    const { adapter,counter } = createCountingAdapter({
      execute:async () => {
        throw new Error('preflight-replaced root must fail before execute');
      }
    });
    const setup = createRunFixture({
      name:'I-root-changed-during-preflight',adapters:[adapter]
    });
    let prepared = null;
    adapter.preflight = async () => {
      preflightCalls += 1;
      renameSync(prepared.worktree,`${prepared.worktree}-saved`);
      mkdirSync(prepared.worktree);
    };
    try {
      prepared = await prepareRun(
        setup,setup.taskA,'I-preflight-replaced-tree'
      );
      const claimed = claimRun(setup,prepared.runId);
      await assert.rejects(setup.launcher.launch(
        workerAction(setup,'launch'),{
          runId:prepared.runId,expectedGeneration:claimed.generation,
          idempotencyKey:'I-preflight-root-change'
        }
      ),error => error?.code === 'PATH_OUTSIDE_WORKSPACE'
        && error?.details?.reason === 'RUN_ROOT_CHANGED_DURING_PREFLIGHT');
      const stats = settlementStats(setup,prepared.runId);
      assert.equal(stats.run.state,'dispatching');
      assert.equal(stats.dispatch.status,'claimed');
      assert.equal(stats.permits,0);
      assert.equal(stats.exitEvents,0);
      assert.equal(stats.recoveryDecisions,0);
      assert.equal(preflightCalls,1);
      assert.equal(counter.calls,0);
    } finally {
      setup.cleanup();
    }
  }

  {
    let preflightCalls = 0;
    let actualWorkspace = null;
    const { adapter,counter } = createCountingAdapter({
      execute:async (ctx,{ session }) => {
        actualWorkspace = ctx.workspacePath;
        const artifact = writeArtifactFixture(
          ctx.workspacePath,'src/a/output.txt','independent root output',
          `artifact_${ctx.runId}`
        );
        await ctx.createArtifact(artifact);
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    adapter.preflight = async () => { preflightCalls += 1; };
    const setup = createRunFixture({
      name:'I-normal-independent-root',adapters:[adapter]
    });
    try {
      const prepared = await prepareRun(
        setup,setup.taskA,'I-normal-tree'
      );
      const claimed = claimRun(setup,prepared.runId);
      const launched = await setup.launcher.launch(
        workerAction(setup,'launch'),{
          runId:prepared.runId,expectedGeneration:claimed.generation,
          idempotencyKey:'I-normal-launch'
        }
      );
      assert.equal(launched.runState,'blocked');
      assert.equal(launched.dispatchStatus,'exited');
      assert.equal(preflightCalls,1);
      assert.equal(counter.calls,1);
      assert.equal(actualWorkspace,prepared.worktree);
      const verified = await setup.lifecycle.verifyRun(
        managerAction(setup,'verify-run'),{
          missionId:setup.mission.id,runId:prepared.runId,
          expectedGeneration:claimed.generation,expectedAttempt:1,
          verificationId:'I-normal-verify',idempotencyKey:'I-normal-verify'
        }
      );
      assert.equal(verified.outcome,'passed');
      assert.equal(settlementStats(setup,prepared.runId).run.state,'completed');
    } finally {
      setup.cleanup();
    }
  }

  {
    let preflightCalls = 0;
    let actualWorkspace = null;
    const { adapter,counter } = createCountingAdapter({
      requiredTools:[],
      execute:async (ctx,{ session }) => {
        actualWorkspace = ctx.workspacePath;
        return exitedResult(ctx.runId,session,{ exitCode:0 });
      }
    });
    adapter.preflight = async () => { preflightCalls += 1; };
    const setup = createRunFixture({
      name:'I-read-only-mission-root-positive',adapters:[adapter]
    });
    try {
      const created = setup.repository.createAgentRun({
        projectId:setup.projectId,missionId:setup.mission.id,
        runType:'verification',agentProfileId:setup.planner.id,
        expectedProfileVersion:setup.planner.version,
        logicalRunKey:'verification:I-read-only-positive',
        workspaceMode:'read_only'
      });
      const bound = await setup.lifecycle.bindWorkspace(
        managerAction(setup,'bind-workspace'),{
          missionId:setup.mission.id,runId:created.id,
          expectedVersion:created.version,worktreePath:setup.root,
          branch:'fixture/read-only-positive',
          baseCommit:setup.mission.baseCommit,
          idempotencyKey:'I-read-only-bind'
        }
      );
      const queued = setup.repository.enqueueRunDispatch({
        projectId:setup.projectId,missionId:setup.mission.id,actor:'owner',
        idempotencyKey:'I-read-only-enqueue',runId:created.id,
        expectedVersion:bound.version
      });
      assert.equal(queued.status,'queued');
      const claimed = claimRun(
        setup,created.id,'worker','I-read-only-claim'
      );
      const launched = await setup.launcher.launch(
        workerAction(setup,'launch'),{
          runId:created.id,expectedGeneration:claimed.generation,
          idempotencyKey:'I-read-only-launch'
        }
      );
      assert.equal(launched.runState,'blocked');
      assert.equal(launched.dispatchStatus,'exited');
      assert.equal(preflightCalls,1);
      assert.equal(counter.calls,1);
      assert.equal(actualWorkspace,setup.root);
      assert.equal(settlementStats(setup,created.id).permits,1);
    } finally {
      setup.cleanup();
    }
  }
  console.log(
    'ok: I shared workspace-root rule rejects shared/rebound/preflight swaps and preserves independent/read-only positives'
  );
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
    // §6.2 persists the first trusted verifier result and only retries the
    // failed final commit; a retry must not invoke the verifier again.
    assert.equal(verifierCalls,1);
    const replay = await setup.lifecycle.verifyRun(
      managerAction(setup,'verify-run'),verifyInput
    );
    assert.equal(replay.replayed,true);
    assert.equal(verifierCalls,1);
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
          usage:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 },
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

async function startLocalServer(
  databaseFile, dataDirectory, projectRepositories = null
) {
  const port = 35000 + Math.floor(Math.random() * 4000);
  const server = spawn(process.execPath,['server/index.js'],{
    cwd:process.cwd(),
    env:{
      SystemRoot:process.env.SystemRoot,
      WINDIR:process.env.WINDIR || process.env.SystemRoot,
      PORT:String(port),HOST:'127.0.0.1',
      MINIMAP_DB_FILE:databaseFile,
      MINIMAP_DATA_DIR:dataDirectory,
      MINIMAP_WORKTREE_ROOT:path.join(dataDirectory,'worktrees'),
      MINIMAP_GIT_EXECUTABLE:JOINT_GIT,
      ...(projectRepositories ? {
        MINIMAP_PROJECT_REPOSITORIES:JSON.stringify(projectRepositories)
      } : {}),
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
    workstreams:current => [workstream(current,'A'),workstream(current,'B')],
    runtimeMatrix:productionRuntimeMatrix,identity:productionIdentity
  });
  const repositoryFixture = initializeJointHttpRepository(directory);
  await seedJointHttpBinding(
    setup,directory,repositoryFixture.repositoryPath,repositoryFixture.head
  );
  const prefix = setup.prefix;
  const missionId = setup.mission.id;
  const taskA = setup.taskA;
  setup.database.prepare(`INSERT INTO memberships(
    id,project_id,subject_id,role,status,created_at
  ) VALUES (?,?,?,?,?,?)`).run(
    `${setup.projectId}_other`,`${setup.projectId}`,'other','writer','active',FIXTURE_NOW
  );
  setup.database.close();
  const local = await startLocalServer(file,directory,{
    [setup.projectId]:[repositoryFixture.repositoryPath]
  });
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
    const bound = await httpJson(`${base}/runs/${runId}/commands/prepare-workspace`,'POST',{
      expectedVersion:version,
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
    assert.equal(status.body.result.runState,'failed');
    assert.equal(status.body.result.processStatus,'closed');
    const cancelled = await httpJson(`${base}/runs/${runId}/commands/cancel`,'POST',{
      expectedVersion:version,expectedGeneration:generation,
      idempotencyKey:'http-owner-cancel'
    },'owner');
    assert.equal(cancelled.status,409);
    assert.equal(cancelled.body.error.code,'RUN_ALREADY_TERMINAL');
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
    const pending = await httpJson(`${base}/runs`,'POST',{
      taskId:setup.taskB.id,idempotencyKey:'http-pending-b'
    },'owner');
    assert.equal(pending.status,201);
    const pendingRunId = pending.body.result.runId;
    const pendingVersion = pending.body.result.version;
    const deniedPending = await httpJson(
      `${base}/runs/${pendingRunId}/commands/cancel`,'POST',{
        expectedVersion:pendingVersion,idempotencyKey:'http-worker-pending-cancel'
      },'worker'
    );
    assert.equal(deniedPending.status,403);
    assert.equal(deniedPending.body.error.code,'PERMISSION_DENIED');
    const pendingStatus = await httpJson(
      `${base}/runs/${pendingRunId}/lifecycle-status`,'GET',undefined,'worker'
    );
    assert.equal(pendingStatus.status,200);
    assert.equal(pendingStatus.body.result.runState,'pending');
    assert.equal(pendingStatus.body.result.processStatus,'not_dispatched');
    const managerPending = await httpJson(
      `${base}/runs/${pendingRunId}/commands/cancel`,'POST',{
        expectedVersion:pendingVersion,idempotencyKey:'http-manager-pending-cancel'
      },'owner'
    );
    assert.equal(managerPending.status,200);
    assert.equal(managerPending.body.result.status,'closed');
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
        const runB = database.prepare(`SELECT id,state,version FROM agent_runs
          WHERE mission_id=? AND task_id=?`).get(missionId,setup.taskB.id);
        assert.ok(runB?.id);
        assert.equal(runB.state,'cancelled');
        assert.equal(database.prepare(`SELECT count(*) n FROM run_events
          WHERE mission_id=? AND run_id=? AND type='run.cancelled'`).get(
          missionId,runB.id).n,1);
        assert.equal(database.prepare(`SELECT count(*) n FROM execution_commands
          WHERE mission_id=? AND run_id=? AND operation='cancel-flow'`).get(
          missionId,runB.id).n,1);
        const deniedAudit = database.prepare(`SELECT payload_json FROM run_events
          WHERE mission_id=? AND source='security' AND type='security.permission_denied'`)
          .all(missionId).map(row => JSON.parse(row.payload_json));
        assert.equal(deniedAudit.some(event =>
          event.action === 'run.command.cancel'
            && event.reason === 'PERMISSION_DENIED:authenticated'),true);
      } finally {
        database.close();
      }
    }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: J02/J03 HTTP lifecycle, role boundaries, empty registry and legacy Task isolation');
}

async function httpArtifactNarrowedPolicyCase() {
  const directory = path.join(ROOT,'http-artifact-policy');
  const file = path.join(directory,'minimap.db');
  const { adapter } = createCountingAdapter({
    execute: async (ctx,{ session }) =>
      await new Promise(resolve => {
        ctx.signal.addEventListener('abort',() => resolve(exitedResult(
          ctx.runId,session,{ exitCode:null,processStatus:'cancelled' }
        )),{ once:true });
        if (ctx.signal.aborted) resolve(exitedResult(
          ctx.runId,session,{ exitCode:null,processStatus:'cancelled' }
        ));
      })
  });
  const setup = createRunFixture({
    name:'joint-http-artifact-policy',
    directory,
    databaseFile:file,
    workstreams:current => [
      workstream(current,'A',{
        write_scope:['src/a/**'],
        read_only_scope:['src/a/**']
      })
    ],
    adapters:[adapter]
  });
  const repositoryFixture = initializeJointHttpRepository(directory);
  const worktreeManager = await seedJointHttpBinding(
    setup,directory,repositoryFixture.repositoryPath,repositoryFixture.head
  );
  setup.launcher = createMissionRunLauncher({
    repository:setup.repository,
    runtimeMatrix:setup.runtimeMatrix,
    adapters:[adapter],
    worktreeManager,
    currentTime:() => FIXTURE_NOW
  });
  setup.lifecycle = createMissionRunLifecycleService({
    repository:setup.repository,
    runtimeMatrix:setup.runtimeMatrix,
    launcher:setup.launcher,
    verifier:deterministicVerifier(),
    worktreeManager,
    clock:setup.clock
  });
  setup.database.exec('PRAGMA journal_mode=WAL');
  setup.setNow('2099-01-02T00:00:00.000Z');
  let local = null;
  let launch = null;
  let activeRunId = null;
  let activeGeneration = null;
  try {
    const created = setup.lifecycle.createExecutionRun(
      managerAction(setup,'create-run'),{
        missionId:setup.mission.id,
        taskId:setup.taskA.id,
        idempotencyKey:'create-http-artifact-policy'
      }
    );
    const bound = await setup.lifecycle.prepareExecutionWorkspace(
      managerAction(setup,'bind-workspace'),{
        missionId:setup.mission.id,
        runId:created.runId,
        expectedVersion:created.version,
        idempotencyKey:'prepare-http-artifact-policy'
      }
    );
    await setup.lifecycle.enqueueExecutionRun(
      managerAction(setup,'enqueue-run'),{
        missionId:setup.mission.id,
        runId:created.runId,
        expectedVersion:bound.version,
        idempotencyKey:'enqueue-http-artifact-policy'
      }
    );
    const prepared = {
      runId:created.runId,
      worktree:bound.worktreePath,
      created,
      bound
    };
    const claimed = await claimRun(setup,prepared.runId);
    activeRunId = prepared.runId;
    activeGeneration = claimed.generation;
    launch = setup.launcher.launch(workerAction(setup,'launch'),{
      runId:prepared.runId,expectedGeneration:claimed.generation,
      idempotencyKey:'launch-http-artifact-policy'
    });
    await waitFor(() => setup.lifecycle.status(workerAction(setup,'status'),{
      missionId:setup.mission.id,runId:prepared.runId
    }),status => status.runState === 'running','running before HTTP artifacts');
    const allowedFile = writeArtifactFixture(
      prepared.worktree,'src/a/output.txt','http allowed artifact','never-written'
    );
    local = await startLocalServer(file,directory,{
      [setup.projectId]:[repositoryFixture.repositoryPath]
    });
    const base = `http://127.0.0.1:${local.port}/api/v1/projects/${setup.prefix}` +
      `/missions/${setup.mission.id}/runs/${prepared.runId}/artifacts`;
    const allowed = await httpJson(base,'POST',{
      expected_generation:claimed.generation,
      artifact:{
        id:'http-allowed-artifact',artifact_type:'file',
        name:'src/a/output.txt',storage_kind:'relative_path',
        storage_ref:'src/a/output.txt',checksum:allowedFile.checksum,
        size_bytes:allowedFile.sizeBytes,mime_type:'text/plain',metadata:{}
      }
    },'worker');
    assert.equal(allowed.status,201);
    const denied = await httpJson(base,'POST',{
      expected_generation:claimed.generation,
      artifact:{
        id:'http-denied-artifact',artifact_type:'file',
        name:'src/a/output.txt',storage_kind:'relative_path',
        storage_ref:'src/b/output.txt',checksum:sha256('denied'),
        size_bytes:6,mime_type:'text/plain',metadata:{}
      }
    },'worker');
    assert.equal(denied.status,403);
    assert.equal(denied.body.error.code,'PERMISSION_DENIED');
    const artifacts = setup.repository.listRunArtifacts({
      projectId:setup.projectId,missionId:setup.mission.id,
      runId:prepared.runId,limit:20
    });
    assert.equal(artifacts.length,1);
    assert.equal(artifacts[0].id,'http-allowed-artifact');
    const audit = setup.repository.listRunEventsAfterCursor({
      projectId:setup.projectId,missionId:setup.mission.id,
      type:'security.permission_denied',limit:20
    });
    assert.equal(audit.some(event =>
      event.payload?.action === 'run.artifact'
        && event.payload?.reason === 'PERMISSION_DENIED:authenticated'),true);
    const cancelled = await setup.lifecycle.cancelRun(
      managerAction(setup,'cancel'),{
        missionId:setup.mission.id,runId:prepared.runId,
        expectedGeneration:claimed.generation,idempotencyKey:'cancel-http-artifact'
      }
    );
    assert.equal(cancelled.status,'cancel_requested');
    const result = await launch;
    assert.equal(result.runState,'cancelled');
  } finally {
    if (local) await local.stop();
    if (launch) {
      try {
        setup.launcher.signalCancellation(managerAction(setup,'cancel'),{
          runId:activeRunId,expectedGeneration:activeGeneration
        });
      } catch { /* cleanup only for the fixture-owned active invocation */ }
      try { await Promise.race([launch,new Promise(resolve => setTimeout(resolve,1000))]); }
      catch { /* failure already under test; cleanup below */ }
    }
    try { setup.database.close(); } catch { /* already closed */ }
    rmSync(directory,{ recursive:true,force:true });
  }
  console.log('ok: C HTTP Artifact path reuses narrowed execution policy and audits denial');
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
        : workerData.kind === 'retry' ? 'retry-run'
          : workerData.kind === 'cancel' ? 'cancel'
            : workerData.kind === 'scan' ? 'recovery-scan' : 'launch']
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
            usage:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 },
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
    const recovery = createMissionRunRecoveryService({
      repository,runtimeMatrix,clock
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
    } else if (workerData.kind === 'cancel') {
      result = await lifecycle.cancelRun(trusted,{
        missionId:workerData.missionId,runId:workerData.runId,
        expectedVersion:workerData.expectedVersion,
        expectedGeneration:workerData.expectedGeneration,
        idempotencyKey:workerData.idempotencyKey
      });
    } else if (workerData.kind === 'scan') {
      const scanned = await recovery.scanMission(trusted,{
        missionId:workerData.missionId
      });
      result = {
        scanned:scanned.scanned,
        mutations:scanned.mutations.length,
        startedProcesses:scanned.startedProcesses
      };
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
  await adapterOutcomeAndExitEvidenceCase();
  await adapterSettlementAndUsageConsistencyCase();
  await apiTimeoutStopEvidenceCase();
  await trustedContextAndCancellationCase();
  await cancelScanBoundaryRaceCase();
  await artifactAuthorizationAndVerificationCase();
  await verificationWorkspaceEvidenceCase();
  await launchWorkspaceRootBoundaryCase();
  await localProcessRestartCase();
  await enqueueFaultAndReplayCase();
  await staleAuthorityAndProfileCase();
  await productionVerifierFailsClosedCase();
  await concurrentDispatchAndRetryCase();
  await transactionFaultInjectionCase();
  await attemptAndTaskArtifactIsolationCase();
  await waitingRestartAndExactExpiryCase();
  await httpLifecycleAndLegacyIsolationCase();
  await httpArtifactNarrowedPolicyCase();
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
