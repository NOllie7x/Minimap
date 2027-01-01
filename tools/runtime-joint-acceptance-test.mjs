import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCredentialStore, credentialScopeDigest } from '../server/credential-store.js';
import { normalizeStrictPermissionScope } from '../server/mission-domain.js';
import { authorizeMissionRunRequest } from '../server/mission-run-access.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import { createApiAdapter, createCliAdapter } from '../server/runtime-adapters.js';
import { createRuntimeError } from '../server/runtime-errors.js';
import { runtimeMatrix as productionRuntimeMatrix } from '../server/runtime-catalog.js';
import {
  appendFixtureExecutionPolicy, baseBudget, basePermission, closePreparedRun, completeSupportedStatuses,
  createFixtureRuntimeMatrix, createPreparedRun, fixtureIdentity
} from './runtime-integration-fixture.mjs';

const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-joint-'));
const CLI_FIXTURE = fileURLToPath(new URL('./mission-cli-fixture.mjs', import.meta.url));
let counter = 0;
function newRoot(name) {
  counter += 1;
  const directory = path.join(ROOT, `${counter}-${name}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function trusted(role = 'worker') {
  return createTrustedMissionRunContext({
    actor: 'fixture-worker', projectId: 'p', missionId: 'm', role
  });
}

function request(runId, key = 'joint-launch') {
  return { runId, expectedGeneration: 1, idempotencyKey: key };
}

async function expectCode(action, code, status) {
  let caught;
  try { await action(); } catch (error) { caught = error; }
  assert.ok(caught, `expected ${code}`);
  assert.equal(caught.code, code);
  if (status !== undefined) assert.equal(caught.status, status);
  return caught;
}

function decodeFixtureRecord(raw) {
  if (raw?.kind === 'fixture-control') return { kind: 'control', sessionId: raw.session };
  if (raw?.kind === 'fixture-event') {
    return {
      kind: 'event',
      event: {
        id: `joint-event:${raw.seq}`,
        sequence: raw.seq,
        type: 'run.progress',
        summary: `${raw.phase}: ${raw.label}`,
        payload: { phase: raw.phase }
      }
    };
  }
  return null;
}

function cliAdapter(identity, scenario = 'success') {
  return createCliAdapter({
    identity,
    executable: process.execPath,
    args: [CLI_FIXTURE, '--scenario', scenario],
    decodeRecord: decodeFixtureRecord,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, commandPolicy: true,
      networkDenial: true, budgetEnforcement: true
    }
  });
}

function counted(adapter) {
  const wrapper = {
    identity: adapter.identity,
    requiresCredential: adapter.requiresCredential,
    requiredTools: adapter.requiredTools,
    enforcement: adapter.enforcement,
    calls: 0,
    async execute(ctx) {
      wrapper.calls += 1;
      return adapter.execute(ctx);
    }
  };
  return wrapper;
}

function customAdapter(identity, executor) {
  const wrapper = {
    identity,
    requiresCredential: false,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, environmentWhitelist: true, outputLimit: true,
      cancellation: true, commandPolicy: true, networkDenial: true,
      subagentBounds: false, budgetEnforcement: true
    },
    calls: 0,
    async execute(ctx) {
      wrapper.calls += 1;
      return executor(ctx);
    }
  };
  return wrapper;
}

function internalCommandKey(operation, runId, generation) {
  const digest = createHash('sha256')
    .update(`${operation}\0${runId}\0${generation}`, 'utf8').digest('hex');
  return `adapter-${operation}-${digest}`;
}

function projectEvents(prepared, runId = null) {
  return prepared.repository.listRunEventsAfterCursor({
    projectId: 'p', missionId: 'm', ...(runId ? { runId } : {}), limit: 200
  });
}

async function fullChainAndTerminalCases() {
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const prepared = createPreparedRun({
    root: newRoot('full-chain'), runtimeMatrix: matrix, identity
  });
  const adapter = counted(cliAdapter(identity));
  const launcher = createMissionRunLauncher({
    repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
  });
  try {
    const result = await launcher.launch(trusted(), request(prepared.run.id));
    assert.equal(result.started, true);
    assert.equal(result.processStatus, 'exited');
    assert.equal(result.exitCode, 0);
    assert.equal(result.runState, 'blocked');
    assert.deepEqual(result.verification, { status: 'pending', passed: false, independent: false });
    assert.equal(adapter.calls, 1);
    const current = launcher.status(trusted(), { runId: prepared.run.id });
    assert.equal(current.exitCode, 0);
    assert.equal(current.processStatus, 'exited');
    assert.equal(current.verification.status, 'pending');
    const run = prepared.repository.getAgentRun({
      projectId: 'p', missionId: 'm', id: prepared.run.id
    });
    assert.equal(run.state, 'blocked');
    assert.match(readFileSync(path.join(run.worktreePath, 'src', 'fixture-output.txt'), 'utf8'),
      /^completed:/);
    const events = projectEvents(prepared, prepared.run.id);
    for (const type of [
      'run.created', 'run.queued', 'run.lease_claimed', 'run.launch_requested',
      'run.started', 'run.progress', 'executor.exited'
    ]) assert.ok(events.some(event => event.type === type), `missing ${type}`);
    assert.equal(events.filter(event => event.type === 'run.started').length, 1);
    assert.equal(events.filter(event => event.type === 'executor.exited').length, 1);

    const baselineEvents = events.length;
    const exitReplay = prepared.repository.recordRunExit({
      projectId: 'p', missionId: 'm', runId: prepared.run.id, actor: 'fixture-worker',
      expectedGeneration: 1,
      idempotencyKey: internalCommandKey('exit', prepared.run.id, 1),
      exitCode: 0
    });
    assert.equal(exitReplay.replayed, true);
    assert.equal(exitReplay.status, 'exited');
    assert.equal(projectEvents(prepared, prepared.run.id).length, baselineEvents);
    await expectCode(() => Promise.resolve(prepared.repository.appendWorkerEvent({
      projectId: 'p', missionId: 'm', runId: prepared.run.id, actor: 'fixture-worker',
      expectedGeneration: 1,
      event: { id: 'late-event', type: 'run.progress', summary: 'late', payload: {} }
    })), 'RUN_LEASE_NOT_HELD', 409);
    assert.equal(projectEvents(prepared, prepared.run.id).length, baselineEvents);
    assert.equal(prepared.repository.getAgentRun({
      projectId: 'p', missionId: 'm', id: prepared.run.id
    }).state, 'blocked');
  } finally { closePreparedRun(prepared); }
  console.log('ok: cross-module Profile/Run/Dispatch/CLI/Event/Exit/Verification chain and late-event fence');
}

async function concurrentCommandCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const prepared = createPreparedRun({
    root: newRoot('concurrent'), runtimeMatrix: matrix, executorType: 'api', identity
  });
  let externalCalls = 0;
  const api = createApiAdapter({
    identity,
    requiresCredential: false,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, networkDenial: true,
      commandPolicy: true, budgetEnforcement: true
    },
    request: async () => {
      externalCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return { sessionId: 'api-concurrent', status: 'ok' };
    },
    decode: raw => ({
      runtimeSessionId: raw.sessionId, processStatus: 'exited', events: []
    })
  });
  const adapter = counted(api);
  const launcher = createMissionRunLauncher({
    repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
  });
  try {
    const sharedRequest = request(prepared.run.id, 'same-concurrent-command');
    const results = await Promise.all([
      launcher.launch(trusted(), sharedRequest),
      launcher.launch(trusted(), sharedRequest)
    ]);
    assert.equal(adapter.calls, 1);
    assert.equal(externalCalls, 1);
    assert.equal(results.filter(result => result.started === true).length, 1);
    assert.equal(results.filter(result => result.replayed === true).length, 1);
    const events = projectEvents(prepared, prepared.run.id);
    assert.equal(events.filter(event => event.type === 'run.launch_requested').length, 1);
    assert.equal(events.filter(event => event.type === 'run.started').length, 1);
  } finally { closePreparedRun(prepared); }
  console.log('ok: concurrent same launch command yields one permit, one invocation and one started event');
}

async function preGrantHostileCases() {
  const base = completeSupportedStatuses();
  const scenario = async (name, options) => {
    const identity = options.identity || fixtureIdentity({ executorType: options.executorType || 'cli' });
    const matrix = createFixtureRuntimeMatrix({ identity, statuses: base });
    const prepared = createPreparedRun({
      root: newRoot(name), runtimeMatrix: matrix, identity,
      runType: options.runType,
      executorType: options.executorType || 'cli',
      permissionScope: options.permissionScope || basePermission(),
      missionBudget: options.missionBudget
        || { tokens: 100000, cost_micros: 100000, wall_time_seconds: 1000, turns: 100 },
      credentialRef: options.credentialRef || null
    });
    const adapter = options.adapter || counted(cliAdapter(identity));
    return { identity, matrix, prepared, adapter };
  };
  {
    const { prepared, adapter, matrix } = await scenario('read-only-conflict', { runType: 'planner' });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      assert.equal(prepared.run.workspaceMode, 'read_only');
      await expectCode(() => launcher.launch(trusted(), request(prepared.run.id)),
        'PERMISSION_DENIED', 403);
      assert.equal(adapter.calls, 0);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'claimed');
      const access = {
        run: { ...prepared.run, state: 'running' }, dispatch: { ...prepared.dispatch, status: 'running' },
        mission: { ...prepared.mission, state: 'planning' }, actor: prepared.actor,
        expectedGeneration: 1, action: 'run.context', now: prepared.clock()
      };
      await expectCode(() => authorizeMissionRunRequest(access), 'PERMISSION_DENIED', 403);
      const snapshot = access.run.profileSnapshot;
      for (const override of [{ tools: ['mcp_tool'] }, { tools: ['mcp_tool', 'write_file'], write: [] },
        { tools: ['mcp_tool', 'edit_file'], write: [] }]) {
        access.run.profileSnapshot = { ...snapshot, permission_scope: basePermission(override) };
        await expectCode(() => authorizeMissionRunRequest(access), 'PERMISSION_DENIED', 403);
      }
      access.run.profileSnapshot = { ...snapshot, permission_scope: basePermission({
        tools: ['read_file', 'mcp_tool'], write: []
      }) };
      const allowed = await authorizeMissionRunRequest(access);
      assert.deepEqual(allowed.permissionScope.write, []);
    } finally { closePreparedRun(prepared); }
  }
  {
    const { prepared, adapter, matrix } = await scenario('read-only-compatible', {
      runType: 'planner', permissionScope: basePermission({ tools: ['read_file', 'run_tests'], write: [] })
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(result.started, true);
      assert.equal(adapter.calls, 1);
    } finally { closePreparedRun(prepared); }
    console.log('ok: read-only Planner rejects write scopes and tools while compatible profiles still launch');
  }
  {
    const { prepared, adapter, matrix } = await scenario('missing-permission', {
      permissionScope: basePermission({ tools: ['read_file'] })
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await expectCode(() => launcher.launch(trusted(), request(prepared.run.id)),
        'PERMISSION_DENIED', 403);
      assert.equal(adapter.calls, 0);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'claimed');
      assert.equal(projectEvents(prepared, prepared.run.id)
        .some(event => event.type === 'run.launch_requested'), false);
    } finally { closePreparedRun(prepared); }
  }
  {
    const { prepared, adapter, matrix } = await scenario('budget', {});
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      // R7-01 requires a lawful claim to have happened before this later
      // budget exhaustion; the pre-claim zero-budget case lives in S46.
      const budgetDecision = prepared.repository.budget.beginBudgetAdjustment({
        projectId:'p',actor:'owner',missionId:'m',scopeKind:'mission',scopeId:'m',
        resource:'tokens',targetValue:0,expectedVersion:1,reason:'later budget exhaustion',
        idempotencyKey:'s27-budget-zero'
      }).decision;
      prepared.repository.budget.resolveBudgetAdjustment({
        projectId:'p',actor:'owner',decisionId:budgetDecision.id,
        outcome:'approved',idempotencyKey:'s27-budget-zero-approve'
      });
      await expectCode(() => launcher.launch(trusted(), request(prepared.run.id)),
        'BUDGET_EXHAUSTED', 409);
      assert.equal(adapter.calls, 0);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'claimed');
      assert.equal(projectEvents(prepared, prepared.run.id)
        .some(event => event.type === 'run.launch_requested'), false);
    } finally { closePreparedRun(prepared); }
  }
  {
    const { prepared, adapter, matrix } = await scenario('expired-lease', {});
    prepared.database.prepare(
      "UPDATE agent_runs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?"
    ).run(prepared.run.id);
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await expectCode(() => launcher.launch(trusted(), request(prepared.run.id)),
        'RUN_LEASE_NOT_HELD', 409);
      assert.equal(adapter.calls, 0);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'claimed');
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const storeDirectory = path.join(newRoot('wrong-credential'), 'store');
    const store = createCredentialStore({
      directory: storeDirectory,
      namespace: `joint-${randomBytes(6).toString('hex')}`
    });
    const permission = normalizeStrictPermissionScope(basePermission());
    const marker = `joint_fake_${randomBytes(16).toString('hex')}`;
    await store.put({
      ref: 'keychain:test/wrong-binding',
      secret: marker,
      binding: {
        projectId: 'p', provider: 'other-provider', executorType: 'cli',
        model: 'fixture-model', profileId: 'profile-fixture', role: 'builder',
        scopeDigest: credentialScopeDigest(permission),
        workerId: 'fixture-worker', missionId: 'm'
      }
    });
    const { prepared, adapter, matrix } = await scenario('wrong-credential', {
      identity, credentialRef: 'keychain:test/wrong-binding'
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter],
      credentialStore: store
    });
    try {
      const caught = await expectCode(
        () => launcher.launch(trusted(), request(prepared.run.id)),
        'CREDENTIAL_SCOPE_MISMATCH', 403
      );
      assert.equal(adapter.calls, 0);
      assert.equal(JSON.stringify(caught).includes(marker), false);
      assert.equal(projectEvents(prepared, prepared.run.id)
        .some(event => event.type === 'run.launch_requested'), false);
    } finally {
      closePreparedRun(prepared);
      await store.clear().catch(() => {});
    }
  }
  console.log('ok: permission, budget, expired lease and wrong credential reference reject before permit');
}

async function profileEvolutionCases() {
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const prepared = createPreparedRun({
    root: newRoot('profile-evolution'), runtimeMatrix: matrix, identity
  });
  const adapter = counted(cliAdapter(identity));
  const launcher = createMissionRunLauncher({
    repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
  });
  try {
    const oldSnapshot = prepared.run.profileSnapshot;
    const updated = prepared.repository.updateAgentProfile('p', prepared.profile.id, {
      expectedVersion: 1, model: 'model-next'
    });
    assert.equal(updated.version, 2);
    assert.deepEqual(prepared.repository.getAgentRun({
      projectId: 'p', missionId: 'm', id: prepared.run.id
    }).profileSnapshot, oldSnapshot);
    await expectCode(() => launcher.launch(trusted(), request(prepared.run.id)),
      'RUN_PROFILE_CHANGED', 409);
    assert.equal(adapter.calls, 0);
    assert.equal(prepared.repository.getRunDispatch({
      projectId: 'p', missionId: 'm', runId: prepared.run.id
    }).status, 'claimed');

    const released = prepared.repository.releaseRunLease({
      projectId: 'p', missionId: 'm', runId: prepared.run.id, actor: 'fixture-worker',
      expectedGeneration: 1, idempotencyKey: 'release-old'
    });
    const cancelled = prepared.repository.cancelQueuedDispatch({
      projectId: 'p', missionId: 'm', runId: prepared.run.id, actor: 'fixture-worker',
      expectedVersion: released.version, idempotencyKey: 'cancel-old'
    });
    assert.equal(cancelled.status, 'closed');

    const next = prepared.repository.createAgentRun({
      projectId: 'p', missionId: 'm', agentProfileId: prepared.profile.id,
      expectedProfileVersion: 2, runType: 'execution', taskId: prepared.taskId
    });
    assert.equal(next.attempt, 2);
    assert.equal(next.profileSnapshot.model, 'model-next');
    assert.equal(oldSnapshot.model, 'fixture-model');
    appendFixtureExecutionPolicy(prepared.repository, {
      projectId:'p', missionId:'m', run:next, plan:prepared.plan,
      taskId:prepared.taskId, workstreamKey:'work'
    });
    const nextWorktree = path.join(prepared.mission.workspaceRoot, `worktree-${next.id}`);
    mkdirSync(nextWorktree);
    const bound = prepared.repository.bindRunWorkspace({
      projectId: 'p', missionId: 'm', runId: next.id, expectedVersion: next.version,
      worktreePath: nextWorktree, branch: `branch-${next.id}`, baseCommit: '0123456789abcdef'
    });
    prepared.repository.enqueueRunDispatch({
      projectId: 'p', missionId: 'm', runId: next.id, actor: 'dispatcher',
      expectedVersion: bound.version, idempotencyKey: `queue-${next.id}`
    });
    prepared.repository.claimRunLease({
      projectId: 'p', missionId: 'm', runId: next.id, actor: 'fixture-worker',
      idempotencyKey: `claim-${next.id}`, ttlSeconds: 60
    });
    const result = await launcher.launch(trusted(), request(next.id, 'new-attempt-launch'));
    assert.equal(adapter.calls, 1);
    assert.equal(result.runState, 'blocked');
    assert.deepEqual(prepared.repository.getAgentRun({
      projectId: 'p', missionId: 'm', id: prepared.run.id
    }).profileSnapshot, oldSnapshot);
  } finally { closePreparedRun(prepared); }
  console.log('ok: Profile update preserves old snapshot, rejects old version and launches new Attempt');
}

async function failureAndRecoveryCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  {
    const prepared = createPreparedRun({
      root: newRoot('preflight-failure'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    const adapter = customAdapter(identity, async () => {
      throw new Error('execute must not be called after failed preflight');
    });
    adapter.preflight = async () => {
      throw createRuntimeError('AUTH_FAILED', 'fixture preflight authentication failed');
    };
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await expectCode(() => launcher.launch(trusted(), request(prepared.run.id)),
        'AUTH_FAILED');
      assert.equal(adapter.calls, 0);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'closed');
      const failedRun = prepared.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: prepared.run.id
      });
      assert.equal(failedRun.state, 'failed');
      assert.equal(failedRun.failureCode, 'AUTH_FAILED');
      assert.equal(failedRun.leaseOwner, null);
      assert.equal(projectEvents(prepared, prepared.run.id)
        .some(event => event.type === 'run.launch_requested'), false);
      assert.equal(projectEvents(prepared, prepared.run.id)
        .filter(event => event.type === 'run.preflight_failed').length, 1);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('budget-overrun'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    const adapter = customAdapter(identity, async (ctx) => {
      await ctx.onStarted({ runtimeSessionId: 'over-budget-session', processId: null });
      return {
        runId: ctx.runId,
        runtimeSessionId: 'over-budget-session',
        processId: null,
        processStatus: 'exited',
        exitCode: null,
        exitSignal: null,
        events: [],
        usage: { tokens: 1001, cost_micros: 1, wall_time_seconds: 1, turns: 1 },
        error: null,
        verification: { status: 'passed' }
      };
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(result.error.code, 'BUDGET_EXHAUSTED');
      assert.equal(result.runState, 'failed');
      assert.equal(result.verification.passed, false);
      assert.equal(prepared.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: prepared.run.id
      }).failureCode, 'BUDGET_EXHAUSTED');
      assert.equal(projectEvents(prepared, prepared.run.id)
        .some(event => event.type === 'run.usage' && event.payload.usage.tokens === 1001), true);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('start-failure'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    const adapter = customAdapter(identity, async () => {
      throw createRuntimeError('MODEL_UNAVAILABLE', 'fixture model unavailable');
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(result.processStatus, 'failed_to_start');
      assert.equal(result.error.code, 'MODEL_UNAVAILABLE');
      assert.equal(result.started, false);
      assert.equal(result.stateRecorded, true);
      assert.equal(result.runState, 'blocked');
      assert.equal(result.dispatchStatus, 'uncertain');
      assert.equal(adapter.calls, 1);
      assert.equal(prepared.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: prepared.run.id
      }).state, 'blocked', JSON.stringify(result));
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'uncertain');
      assert.equal(prepared.repository.listHumanDecisions({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).length, 1);
      const events = projectEvents(prepared, prepared.run.id);
      assert.equal(events.some(event => event.type === 'run.launch_requested'), true);
      assert.equal(events.some(event => event.type === 'run.launch_failed'), true);
      assert.equal(events.some(event => event.type === 'run.recovery_required'), true);
      assert.equal(events.some(event => event.type === 'run.started'), false);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('post-permit-lost'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    const adapter = customAdapter(identity, async (ctx) => {
      await ctx.onStarted({ runtimeSessionId: 'lost-session', processId: null });
      const error = createRuntimeError('CANCEL_NOT_CONFIRMED', 'connection lost after launch');
      error.started = true;
      error.processStatus = 'unknown';
      throw error;
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id, 'lost-launch'));
      assert.equal(result.processStatus, 'unknown');
      assert.equal(result.error.code, 'CANCEL_NOT_CONFIRMED');
      assert.equal(result.runState, 'blocked');
      assert.equal(adapter.calls, 1);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'uncertain');
      assert.equal(prepared.repository.listHumanDecisions({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).length, 1);
      assert.equal(projectEvents(prepared, prepared.run.id)
        .some(event => event.type === 'run.recovery_required'), true);
      const replay = await launcher.launch(trusted(), request(prepared.run.id, 'lost-launch'));
      assert.equal(replay.replayed, true);
      assert.equal(replay.started, false);
      assert.equal(adapter.calls, 1);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('cancel-confirm'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    let externalCalls = 0;
    const runtime = createApiAdapter({
      identity,
      requiresCredential: false,
      requiredTools: ['run_tests'],
      enforcement: {
        workspaceContainment: true, networkDenial: true,
        commandPolicy: true, budgetEnforcement: true
      },
      request: input => new Promise((resolve) => {
        externalCalls += 1;
        input.signal.addEventListener('abort', () => resolve({
          sessionId: 'api-cancelled', processStatus: 'cancelled'
        }), { once: true });
      }),
      decode: raw => ({
        runtimeSessionId: raw.sessionId,
        processStatus: raw.processStatus,
        events: []
      })
    });
    const adapter = counted(runtime);
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const pending = launcher.launch(trusted(), request(prepared.run.id, 'cancel-launch'));
      for (let index = 0; index < 100; index += 1) {
        if (launcher.status(trusted(), { runId: prepared.run.id }).activeInvocation) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const cancellation = await launcher.cancel(trusted(), {
        runId: prepared.run.id, expectedGeneration: 1, idempotencyKey: 'cancel-command'
      });
      assert.equal(cancellation.confirmed, false);
      const result = await pending;
      assert.equal(result.processStatus, 'cancelled');
      assert.equal(result.runState, 'cancelled');
      assert.equal(externalCalls, 1);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'closed');
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: pre-permit failure, post-permit loss/recovery hold, replay and confirmed cancellation');
}

async function productionEntryFailsClosedCase() {
  const directory = newRoot('production-entry');
  const dbFile = path.join(directory, 'production.db');
  const productionIdentity = {
    provider: 'openai', executorType: 'cli', runtime: 'codex', version: '0.180.0',
    model: null, platform: process.platform
  };
  const prepared = createPreparedRun({
    root: path.join(directory, 'workspace'),
    databasePath: dbFile,
    runtimeMatrix: productionRuntimeMatrix,
    identity: productionIdentity
  });
  const port = 33000 + Math.floor(Math.random() * 4000);
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR || process.env.SystemRoot,
      PORT: String(port),
      HOST: '127.0.0.1',
      MINIMAP_DB_FILE: dbFile,
      MINIMAP_DATA_DIR: directory,
      MINIMAP_PROJECT_REPOSITORIES: JSON.stringify({
        p: [path.join(directory, 'workspace')]
      }),
      MINIMAP_DATA_FILE: path.join(directory, 'no-legacy.json'),
      MINIMAP_AUTH_MODE: 'local'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let log = '';
  server.stdout.on('data', chunk => { log += chunk; });
  server.stderr.on('data', chunk => { log += chunk; });
  const exited = once(server, 'exit');
  try {
    for (let index = 0; index < 200 && !log.includes('Minimap running at')
        && server.exitCode === null; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.match(log, /Minimap running at/);
    const projectUrl = `http://127.0.0.1:${port}/api/v1/projects`;
    const runPath = `missions/m/runs/${encodeURIComponent(prepared.run.id)}`;
    const invalidRequests = [
      ['MISSING', 'context?expected_generation=1', 'GET', 404, 'NOT_FOUND'],
      ['MISSING', 'adapter/status', 'GET', 404, 'NOT_FOUND'],
      ['FIX', 'adapter/launch', 'POST', 400, 'INVALID_ADAPTER_REQUEST'],
      ['FIX', 'events', 'POST', 400, 'INVALID_REQUEST'],
      ['FIX', 'artifacts', 'POST', 400, 'INVALID_REQUEST'],
      ...['', '?expected_generation=', '?expected_generation=1e0',
        '?expected_generation=1&expected_generation=2'].map(query =>
        ['FIX', `context${query}`, 'GET', 400, 'PERMISSION_DENIED'])
    ];
    for (const [project, action, method, status, code] of invalidRequests) {
      const result = await fetch(`${projectUrl}/${project}/${runPath}/${action}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-minimap-actor': 'fixture-worker' },
        ...(method === 'POST' ? { body: 'null' } : {}),
        signal: AbortSignal.timeout(5000)
      });
      assert.equal(result.status, status, action);
      assert.equal((await result.json()).error.code, code, action);
    }
    console.log('ok: missing projects, null bodies and ambiguous lease generations fail before dispatch');
    const response = await fetch(
      `http://127.0.0.1:${port}/api/v1/projects/FIX/missions/m/runs/${encodeURIComponent(prepared.run.id)}/adapter/launch`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-minimap-actor': 'fixture-worker'
        },
        body: JSON.stringify({
          expected_generation: 1,
          idempotency_key: 'production-launch'
        })
      }
    );
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.error.code, 'WORKTREE_BINDING_MISSING');
    assert.equal(prepared.repository.getRunDispatch({
      projectId: 'p', missionId: 'm', runId: prepared.run.id
    }).status, 'claimed');
    assert.equal(projectEvents(prepared, prepared.run.id)
      .some(event => event.type === 'run.launch_requested'), false);
  } finally {
    if (server.exitCode === null) {
      server.kill();
      await exited;
    }
    closePreparedRun(prepared);
  }
  console.log('ok: production wiring fails closed before an unbound Run can reach an Adapter');
}

try {
  await fullChainAndTerminalCases();
  await concurrentCommandCases();
  await preGrantHostileCases();
  await profileEvolutionCases();
  await failureAndRecoveryCases();
  await productionEntryFailsClosedCase();
  console.log('Runtime joint acceptance passed');
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
