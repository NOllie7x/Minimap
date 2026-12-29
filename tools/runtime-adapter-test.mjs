import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmdirSync, rmSync, symlinkSync, unlinkSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import {
  createTrustedMissionRunContext, createMissionRunLauncher
} from '../server/mission-run-launcher.js';
import { createApiAdapter, createCliAdapter } from '../server/runtime-adapters.js';
import { createRepository } from '../server/repository.js';
import {
  baseBudget, basePermission, closePreparedRun, completeSupportedStatuses,
  createFixtureRuntimeMatrix, createPreparedRun, disabledSubagentPolicy, fixtureIdentity,
  TEST_NOW
} from './runtime-integration-fixture.mjs';

const FIXTURE = fileURLToPath(new URL('./mission-cli-fixture.mjs', import.meta.url));
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), 'minimap-runtime-adapter-')));
let scenarioNumber = 0;

function newRoot(name) {
  scenarioNumber += 1;
  const directory = path.join(ROOT, `${scenarioNumber}-${name}`);
  mkdirSync(directory, { recursive: true });
  return realpathSync(directory);
}

function directoryLinkType() {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

function removeDirectoryLink(target) {
  if (process.platform === 'win32') rmdirSync(target);
  else unlinkSync(target);
}

function decodeFixtureRecord(raw) {
  if (raw?.kind === 'fixture-control') return { kind: 'control', sessionId: raw.session };
  if (raw?.kind === 'fixture-event') {
    const event = {
      id: `fixture-event:${raw.seq}`,
      sequence: raw.seq,
      type: 'run.progress',
      summary: `${raw.phase}: ${raw.label}`,
      payload: { phase: raw.phase }
    };
    if (raw.privateProviderBlob) event.privateProviderBlob = raw.privateProviderBlob;
    return { kind: 'event', event };
  }
  return null;
}

function cliAdapter({ scenario = 'success', identity = fixtureIdentity(), overrides = {} } = {}) {
  const actual = createCliAdapter({
    identity,
    executable: process.execPath,
    args: [FIXTURE, '--scenario', scenario],
    decodeRecord: decodeFixtureRecord,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, commandPolicy: true,
      networkDenial: true, budgetEnforcement: true, ...overrides
    }
  });
  const wrapper = {
    identity: actual.identity,
    requiresCredential: actual.requiresCredential,
    requiredTools: actual.requiredTools,
    enforcement: actual.enforcement,
    calls: 0,
    async execute(ctx) {
      wrapper.calls += 1;
      return actual.execute(ctx);
    }
  };
  return wrapper;
}

function context(actor = 'fixture-worker') {
  return createTrustedMissionRunContext({ actor, projectId: 'p', missionId: 'm' });
}

function launchRequest(runId, key = 'launch-one') {
  return { runId, expectedGeneration: 1, idempotencyKey: key };
}

function setRunForTest(prepared, key, value) {
  const original = prepared.repository[key].bind(prepared.repository);
  return { ...prepared.repository, [key]: input => value(original(input)) };
}

async function assertRejectedWithoutSideEffect(prepared, adapter, code, runId, trusted = context()) {
  const launcher = createMissionRunLauncher({
    repository: prepared.repository,
    runtimeMatrix: prepared.runtimeMatrix,
    adapters: [adapter]
  });
  await assert.rejects(launcher.launch(trusted, launchRequest(runId)), error => {
    assert.equal(error.code, code);
    return true;
  });
  assert.equal(adapter.calls, 0);
  const run = prepared.repository.getAgentRun({ projectId: 'p', missionId: 'm', id: runId });
  assert.notEqual(run.state, 'running');
  const dispatch = prepared.repository.getRunDispatch({ projectId: 'p', missionId: 'm', runId });
  assert.equal(dispatch.status, 'claimed');
  const events = prepared.repository.listRunEventsAfterCursor({ projectId: 'p', missionId: 'm', limit: 200 });
  assert.equal(events.filter(event => event.type === 'run.launch_requested').length, 0);
  assert.equal(existsSync(path.join(run.worktreePath, 'src', 'fixture-output.txt')), false);
}

async function profileContractCases() {
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({ statuses: completeSupportedStatuses() });
  const root = newRoot('profile');
  const prepared = createPreparedRun({ root, runtimeMatrix: matrix, identity });
  try {
    assert.equal(prepared.profile.capabilities.profile_config_version, 2);
    assert.deepEqual(prepared.profile.budget, {
      schema_version: 2, tokens: 1000, cost_micros: 1000, wall_time_seconds: 60, turns: 20
    });
    assert.equal(prepared.run.profileSnapshot.budget.cost_micros, 1000);
    const invalidCases = [
      [{ budget: {} }, 'INVALID_PROFILE'],
      [{ capabilities: { profile_config_version: 2, requirements: { invented: 'supported' } } }, 'INVALID_PROFILE'],
      [{ capabilities: { profile_config_version: 2, requirements: { supports_mcp: 'unknown' } } }, 'INVALID_PROFILE'],
      [{ permissionScope: { schema_version: 2, tools: ['shell'] } }, 'INVALID_PROFILE'],
      [{ permissionScope: { schema_version: 2, deny: ['unknown_action'] } }, 'INVALID_PROFILE'],
      [{ budget: { schema_version: 2, tokens: -1, cost_micros: 1, wall_time_seconds: 1, turns: 1 } }, 'INVALID_PROFILE'],
      [{ budget: { schema_version: 2, tokens: 1, cost_micros: 1, wall_time_seconds: 700000, turns: 1 } }, 'INVALID_PROFILE'],
      [{ capabilities: { options: [{ nested_api_key: 'fixture' }] } }, 'INVALID_CREDENTIAL_REFERENCE'],
      [{ credentialRef: 'sk-not-a-reference' }, 'INVALID_CREDENTIAL_REFERENCE']
    ];
    for (const [patch, code] of invalidCases) {
      assert.throws(() => prepared.repository.updateAgentProfile('p', prepared.profile.id, {
        expectedVersion: 1, ...patch
      }), { code });
    }
    assert.throws(() => prepared.repository.createAgentProfile({
      projectId: 'p', name: 'forged', role: 'builder', provider: 'fixture', executorType: 'cli',
      model: 'fixture-model',
      capabilities: {
        profile_config_version: 2, runtime_name: 'fixture-runtime', runtime_version: '1.0',
        runtime_status: { supports_mcp: 'supported' }
      },
      permissionScope: basePermission(), budget: baseBudget()
    }), { code: 'INVALID_RUNTIME_CAPABILITY' });
    const oldSnapshot = prepared.run.profileSnapshot;
    const updated = prepared.repository.updateAgentProfile('p', prepared.profile.id, {
      expectedVersion: 1, model: 'model-next'
    });
    assert.equal(updated.version, 2);
    assert.deepEqual(prepared.repository.getAgentRun({
      projectId: 'p', missionId: 'm', id: prepared.run.id
    }).profileSnapshot, oldSnapshot);
    const retry = prepared.repository.createAgentRun({
      projectId: 'p', missionId: 'm', agentProfileId: prepared.profile.id,
      expectedProfileVersion: 2, runType: 'execution', taskId: prepared.taskId
    });
    assert.equal(retry.attempt, 2);
    assert.equal(retry.profileSnapshot.model, 'model-next');
    assert.equal(oldSnapshot.model, 'fixture-model');
  } finally {
    closePreparedRun(prepared);
  }
  console.log('ok: versioned Profile requirements, permissions, budgets and immutable snapshots');
}

async function capabilityGateCases() {
  const base = completeSupportedStatuses();
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({ statuses: base });
    const prepared = createPreparedRun({
      root: newRoot('unbound'), runtimeMatrix: matrix, identity, requirements: {}, boundRuntime: false
    });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter();
    try {
      await assertRejectedWithoutSideEffect(prepared, adapter, 'RUNTIME_BINDING_INVALID', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrixA = createFixtureRuntimeMatrix({ statuses: base });
    const prepared = createPreparedRun({ root: newRoot('stale'), runtimeMatrix: matrixA, identity });
    const matrixB = createFixtureRuntimeMatrix({
      statuses: completeSupportedStatuses({ supports_mcp: 'unsupported' })
    });
    prepared.runtimeMatrix = matrixB;
    const adapter = cliAdapter();
    try {
      await assertRejectedWithoutSideEffect(prepared, adapter, 'RUNTIME_BINDING_INVALID', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity({ runtime: 'unknown-runtime' });
    const matrix = createFixtureRuntimeMatrix({ identity: fixtureIdentity(), statuses: base });
    const prepared = createPreparedRun({ root: newRoot('unknown'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ identity: fixtureIdentity({ runtime: 'unknown-runtime' }) });
    try {
      await assertRejectedWithoutSideEffect(prepared, adapter, 'RUNTIME_BINDING_INVALID', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({ statuses: base });
    const prepared = createPreparedRun({ root: newRoot('platform'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    prepared.repository = setRunForTest(prepared, 'getAgentRun', run => ({
      ...run, profileSnapshot: {
        ...run.profileSnapshot,
        capabilities: { ...run.profileSnapshot.capabilities, runtime_platform: 'other-platform' }
      }
    }));
    const adapter = cliAdapter();
    try {
      await assertRejectedWithoutSideEffect(prepared, adapter, 'RUNTIME_BINDING_INVALID', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({ statuses: base });
    const prepared = createPreparedRun({ root: newRoot('malformed'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    prepared.repository = setRunForTest(prepared, 'getAgentRun', run => ({
      ...run, profileSnapshot: { capabilities: ['not-an-object'] }
    }));
    const adapter = cliAdapter();
    try {
      await assertRejectedWithoutSideEffect(prepared, adapter, 'RUNTIME_BINDING_INVALID', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({ statuses: base });
    const prepared = createPreparedRun({ root: newRoot('forged-status'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    prepared.repository = setRunForTest(prepared, 'getAgentRun', run => {
      const status = { ...run.profileSnapshot.capabilities.runtime_status };
      status.supports_mcp = 'unsupported';
      return { ...run, profileSnapshot: {
        ...run.profileSnapshot,
        capabilities: { ...run.profileSnapshot.capabilities, runtime_status: status }
      } };
    });
    const adapter = cliAdapter();
    try {
      await assertRejectedWithoutSideEffect(prepared, adapter, 'RUNTIME_BINDING_INVALID', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({
      identity: { ...identity, model: 'exact-model' },
      statuses: base
    });
    const prepared = createPreparedRun({
      root: newRoot('model'), runtimeMatrix: matrix, identity, model: 'exact-model'
    });
    prepared.runtimeMatrix = matrix;
    const genericAdapter = cliAdapter();
    const exactIdentity = { ...identity, model: 'exact-model' };
    const exactAdapter = cliAdapter({ identity: exactIdentity });
    try {
      await assertRejectedWithoutSideEffect(prepared, genericAdapter, 'ADAPTER_UNAVAILABLE', prepared.run.id);
      assert.equal(exactAdapter.calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({
      statuses: completeSupportedStatuses({ supports_mcp: 'unsupported' })
    });
    const prepared = createPreparedRun({
      root: newRoot('unmet'), runtimeMatrix: matrix, identity,
      requirements: { supports_mcp: 'supported' }
    });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter();
    try {
      const launcher = createMissionRunLauncher({
        repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
      });
      await assert.rejects(launcher.launch(context(), launchRequest(prepared.run.id)), error => {
        assert.equal(error.code, 'RUNTIME_CAPABILITY_UNMET');
        assert.deepEqual(error.details, {
          capability: 'supports_mcp', expected: 'supported', actual: 'unsupported', reason: 'matched'
        });
        return true;
      });
      assert.equal(adapter.calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const identity = fixtureIdentity();
    const matrix = createFixtureRuntimeMatrix({ statuses: base });
    const prepared = createPreparedRun({ root: newRoot('forged-adapter'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    const forged = cliAdapter({ identity: { ...identity, version: '9.9' } });
    try {
      await assertRejectedWithoutSideEffect(prepared, forged, 'ADAPTER_UNAVAILABLE', prepared.run.id);
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: unbound, stale, unknown, platform, model, malformed, forged and unmet gates');
}

async function cliCases() {
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({ statuses: completeSupportedStatuses() });
  {
    const prepared = createPreparedRun({ root: newRoot('cli-success'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter();
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      process.env.MINIMAP_TEST_PARENT_CANARY = 'must-not-enter-child';
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(adapter.calls, 1);
      assert.equal(result.runId, prepared.run.id);
      assert.match(result.runtimeSessionId, /^cli-/);
      assert.equal(result.processStatus, 'exited');
      assert.equal(result.exitCode, 0);
      assert.equal(result.availability.processId, true);
      assert.equal(result.runState, 'blocked');
      assert.deepEqual(result.verification, { status: 'pending', passed: false, independent: false });
      const run = prepared.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: prepared.run.id
      });
      assert.equal(run.state, 'blocked');
      assert.equal(run.exitCode, null);
      assert.equal(launcher.status(context(), { runId: prepared.run.id }).exitCode, 0);
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'exited');
      const events = prepared.repository.listRunEventsAfterCursor({
        projectId: 'p', missionId: 'm', runId: prepared.run.id, limit: 200
      });
      assert.equal(events.filter(event => event.type === 'run.started').length, 1);
      assert.equal(events.filter(event => event.type === 'run.progress').length, 1);
      assert.equal(events.filter(event => event.type === 'executor.exited').length, 1);
      const output = readFileSync(path.join(run.worktreePath, 'src', 'fixture-output.txt'), 'utf8');
      assert.match(output, /^completed:/);
      const envReport = JSON.parse(readFileSync(
        path.join(run.worktreePath, 'src', 'fixture-env.json'), 'utf8'
      ));
      const commonEnvKeys = [
        'MINIMAP_LEASE_GENERATION', 'MINIMAP_MISSION_ID', 'MINIMAP_PROJECT_ID',
        'MINIMAP_PROTOCOL', 'MINIMAP_RUN_ID', 'MINIMAP_WORKSPACE', 'TEMP', 'TMP', 'TMPDIR'
      ];
      const platformEnvKeys = process.platform === 'win32'
        ? ['SystemRoot', 'WINDIR', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'SYSTEMDRIVE']
        : [];
      const forbiddenPlatformEnvKeys = process.platform === 'win32'
        ? []
        : ['SystemRoot', 'WINDIR'];
      for (const key of [...commonEnvKeys, ...platformEnvKeys]) {
        assert.ok(envReport.envKeys.includes(key), `child missing ${key}`);
      }
      for (const key of forbiddenPlatformEnvKeys) {
        assert.equal(envReport.envKeys.includes(key), false, `child inherited platform key ${key}`);
      }
      assert.equal(envReport.envKeys.includes('MINIMAP_TEST_PARENT_CANARY'), false);
      assert.equal(envReport.envKeys.some(key => /(?:api_?key|token|secret|password|credential)/i.test(key)), false);
      assert.equal(envReport.credentialPresent, false);
      assert.equal(envReport.pathEmpty, true);
      assert.equal(envReport.homeIsScratch, true);
      assert.equal(envReport.genericIdentity, true);
      const replay = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(replay.replayed, true);
      assert.equal(replay.launchGranted, false);
      assert.equal(replay.started, false);
      assert.equal(adapter.calls, 1);
      await assert.rejects(launcher.launch(context(), launchRequest(prepared.run.id, 'second-key')),
        { code: 'RUN_LEASE_NOT_HELD' });
      assert.equal(adapter.calls, 1);
    } finally {
      delete process.env.MINIMAP_TEST_PARENT_CANARY;
      closePreparedRun(prepared);
    }
  }
  {
    const prepared = createPreparedRun({ root: newRoot('cli-crash'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ scenario: 'crash' });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(result.processStatus, 'crashed');
      assert.equal(result.exitCode, 7);
      assert.equal(result.error.code, 'RUNTIME_CRASHED');
      assert.equal(result.runState, 'failed');
      assert.equal(prepared.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: prepared.run.id
      }).failureCode, 'RUNTIME_CRASHED');
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('cli-timeout'), runtimeMatrix: matrix, identity,
      executionPolicy: {
        schema_version: 2, timeout_seconds: 1, max_retries: 0,
        retry_backoff_seconds: 0, cancellation: 'immediate'
      }
    });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ scenario: 'hang' });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(result.processStatus, 'timed_out');
      assert.equal(result.error.code, 'RUN_TIMEOUT');
      assert.equal(result.runState, 'failed');
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({ root: newRoot('cli-cancel'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ scenario: 'cancel' });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const pending = launcher.launch(context(), launchRequest(prepared.run.id));
      for (let index = 0; index < 100; index += 1) {
        if (launcher.status(context(), { runId: prepared.run.id }).activeInvocation) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await new Promise(resolve => setTimeout(resolve, 80));
      const requested = await launcher.cancel(context(), {
        runId: prepared.run.id, expectedGeneration: 1, idempotencyKey: 'cancel-one'
      });
      assert.equal(requested.status, 'cancel_requested');
      assert.equal(requested.confirmed, false);
      const result = await pending;
      assert.equal(result.processStatus, 'cancelled');
      assert.equal(result.runState, 'cancelled');
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'closed');
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root:newRoot('cli-output-limit'),runtimeMatrix:matrix,identity,
      executionPolicy:{
        schema_version:2,timeout_seconds:5,max_retries:0,
        retry_backoff_seconds:0,cancellation:'immediate'
      }
    });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ scenario:'output-limit' });
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const result = await launcher.launch(context(),launchRequest(prepared.run.id));
      assert.equal(result.processStatus,'crashed');
      assert.equal(result.error.code,'RUNTIME_OUTPUT_LIMIT');
      assert.equal(result.error.details.stopConfirmed,true);
      assert.equal(result.runState,'failed');
      assert.equal(prepared.repository.getRunDispatch({
        projectId:'p',missionId:'m',runId:prepared.run.id
      }).status,'closed');
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({ root: newRoot('cli-duplicate'), runtimeMatrix: matrix, identity });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ scenario: 'duplicate' });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(result.exitCode, 0);
      const events = prepared.repository.listRunEventsAfterCursor({
        projectId: 'p', missionId: 'm', runId: prepared.run.id, type: 'run.progress', limit: 100
      });
      assert.equal(events.length, 1);
      assert.equal(events[0].id, 'fixture-event:1');
    } finally { closePreparedRun(prepared); }
  }
  for (const scenario of ['malformed', 'private']) {
    const prepared = createPreparedRun({
      root: newRoot('cli-' + scenario), runtimeMatrix: matrix, identity
    });
    prepared.runtimeMatrix = matrix;
    const adapter = cliAdapter({ scenario });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(result.processStatus, 'unknown');
      assert.equal(result.error.code, 'INVALID_ADAPTER_REQUEST');
      assert.equal(result.runState, 'blocked');
      assert.equal(prepared.repository.getRunDispatch({
        projectId: 'p', missionId: 'm', runId: prepared.run.id
      }).status, 'uncertain');
      const serialized = JSON.stringify(prepared.repository.listRunEventsAfterCursor({
        projectId: 'p', missionId: 'm', limit: 200
      }));
      assert.equal(serialized.includes('must-not-enter-business'), false);
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: real local CLI success, timeout, cancel race, crash, duplicate, malformed and private payload');
}

async function apiCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  function apiAdapter(request, decoder, options = {}) {
    const actual = createApiAdapter({
      identity,
      request,
      decode: decoder,
      requiresCredential: false,
      requiredTools: ['run_tests'],
      enforcement: {
        workspaceContainment: true, networkDenial: true,
        commandPolicy: true, budgetEnforcement: true, ...options
      }
    });
    return {
      ...actual,
      calls: 0,
      async execute(ctx) {
        this.calls += 1;
        return actual.execute(ctx);
      }
    };
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('api-no-budget-enforcement'), runtimeMatrix: matrix,
      executorType: 'api', identity
    });
    prepared.runtimeMatrix = matrix;
    let external = 0;
    const adapter = apiAdapter(
      async () => { external += 1; return { sessionId: 'never', status: 'ok' }; },
      () => ({ processStatus: 'exited' }),
      { budgetEnforcement: false }
    );
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(launcher.launch(context(), launchRequest(prepared.run.id)), error => {
        assert.equal(error.code, 'RUNTIME_CAPABILITY_UNMET');
        assert.equal(error.details.capability, 'budget_enforcement');
        return true;
      });
      assert.equal(external, 0);
      assert.equal(adapter.calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('api-success'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    prepared.runtimeMatrix = matrix;
    let external = 0;
    const adapter = apiAdapter(async (input) => {
      external += 1;
      assert.equal(input.credential, null);
      return {
        private: { providerRequestId: 'private-123' },
        sessionId: 'api-session-1',
        status: 'ok',
        events: [{ sequence: 1, phase: 'thought', text: 'observable progress' }]
      };
    }, raw => ({
      runtimeSessionId: raw.sessionId,
      processStatus: 'exited',
      events: [{
        id: 'api-event:1', sequence: raw.events[0].sequence, type: 'run.progress',
        summary: raw.events[0].text, payload: { phase: raw.events[0].phase }
      }],
      verification: { status: 'passed' }
    }));
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(external, 1);
      assert.equal(adapter.calls, 1);
      assert.equal(result.runtimeSessionId, 'api-session-1');
      assert.equal(result.processId, null);
      assert.equal(result.exitCode, null);
      assert.deepEqual(result.availability, { processId: false, exitCode: false });
      assert.equal(result.runState, 'blocked');
      assert.equal(result.verification.status, 'pending');
      assert.equal(result.verification.passed, false);
      assert.equal(JSON.stringify(result).includes('private-123'), false);
      const run = prepared.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: prepared.run.id
      });
      assert.equal(run.state, 'blocked');
      assert.equal(run.exitCode, null);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('api-rejected'), runtimeMatrix: matrix, executorType: 'api', identity,
      permissionScope: {
        schema_version: 2, tools: ['read_file'], read: ['src/**'], write: ['src/**'],
        deny: ['delete_file', 'publish', 'deploy', 'push_protected_branch'],
        network: { mode: 'deny', hosts: [] },
        external_side_effects: { mode: 'deny', allow: [] }
      }
    });
    prepared.runtimeMatrix = matrix;
    let external = 0;
    const adapter = apiAdapter(async () => { external += 1; return {}; }, () => ({}));
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(launcher.launch(context(), launchRequest(prepared.run.id)),
        { code: 'PERMISSION_DENIED' });
      assert.equal(external, 0);
      assert.equal(adapter.calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('api-auth'), runtimeMatrix: matrix, executorType: 'api', identity
    });
    prepared.runtimeMatrix = matrix;
    const adapter = apiAdapter(async () => {
      throw Object.assign(new Error('401 unauthorized'), { status: 401 });
    }, () => ({}));
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(result.error.code, 'AUTH_FAILED');
      assert.equal(result.processId, null);
      assert.equal(result.exitCode, null);
      assert.equal(result.runState, 'failed');
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: injectable API success, zero-call rejection, missing pid/exit code and auth error');
}

async function apiTimeoutAndLateResultCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity,
    statuses: completeSupportedStatuses()
  });
  const enforcement = {
    workspaceContainment: true, environmentWhitelist: true, outputLimit: true,
    cancellation: true, commandPolicy: true, networkDenial: true,
    subagentBounds: true, budgetEnforcement: true
  };
  const apiAdapter = (request, decode = raw => raw, options = {}) => createApiAdapter({
    identity,
    request,
    decode,
    requiresCredential: false,
    requiredTools: ['run_tests'],
    enforcement,
    ...options
  });
  const preparedFor = (name,options = {}) => {
    const prepared = createPreparedRun({
      root:options.root || newRoot(name),
      databasePath:options.databasePath || ':memory:',
      runtimeMatrix:matrix,
      executorType:'api',
      identity,
      executionPolicy:{
        schema_version:2,
        timeout_seconds:1,
        max_retries:0,
        retry_backoff_seconds:0,
        cancellation:'immediate'
      }
    });
    prepared.runtimeMatrix = matrix;
    return prepared;
  };
  const runEvents = (prepared,runId,type) =>
    prepared.repository.listRunEventsAfterCursor({
      projectId:'p',missionId:'m',runId,type,limit:100
    });
  const decisionCount = (prepared,runId) =>
    prepared.repository.listHumanDecisions({
      projectId:'p',missionId:'m',runId
    }).length;

  for (const mode of ['timeout-ignore','timeout-late-success','timeout-late-reject']) {
    const root = newRoot(`api-${mode}`);
    const databasePath = path.join(root,'api-timeout.db');
    const prepared = preparedFor(mode,{ root,databasePath });
    let databaseClosed = false;
    let calls = 0;
    let seen = false;
    let settled = false;
    const adapter = apiAdapter(async ({ signal }) => {
      calls += 1;
      signal.addEventListener('abort',() => { seen = true; },{ once:true });
      if (mode === 'timeout-ignore') {
        await sleep(1700);
      } else {
        await new Promise(resolve => {
          const release = () => setTimeout(resolve,25);
          if (signal.aborted) release();
          else signal.addEventListener('abort',release,{ once:true });
        });
      }
      settled = true;
      if (mode === 'timeout-late-reject') throw new Error('late transport failure');
      return {};
    });
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const result = await launcher.launch(context(),launchRequest(prepared.run.id));
      assert.equal(calls,1,mode);
      assert.equal(seen,true,mode);
      assert.equal(result.error.code,'RUN_TIMEOUT',mode);
      assert.equal(result.runState,'blocked',mode);
      assert.equal(result.processStatus,'unknown',mode);
      assert.equal(prepared.repository.getAgentRun({
        projectId:'p',missionId:'m',id:prepared.run.id
      }).state,'blocked',mode);
      assert.equal(prepared.repository.getRunDispatch({
        projectId:'p',missionId:'m',runId:prepared.run.id
      }).status,'uncertain',mode);
      assert.equal(prepared.database.prepare(`SELECT count(*) n FROM run_dispatches
        WHERE mission_id='m' AND status IN ('claimed','starting','running','uncertain')`).get().n,
      1,mode);
      assert.equal(decisionCount(prepared,prepared.run.id),1,mode);
      assert.equal(runEvents(prepared,prepared.run.id,'run.recovery_required').length,1,mode);
      assert.equal(runEvents(prepared,prepared.run.id,'executor.exited').length,0,mode);
      assert.equal(prepared.database.prepare(`SELECT count(*) n FROM execution_commands
        WHERE mission_id='m' AND run_id=? AND operation='launch'`).get(
        prepared.run.id).n,1,mode);
      const replay = await launcher.launch(
        context(),launchRequest(prepared.run.id)
      );
      assert.equal(replay.replayed,true,mode);
      assert.equal(calls,1,mode);
      for (let wait = 0; wait < 200 && !settled; wait += 1) await sleep(10);
      assert.equal(settled,true,mode);
      await sleep(40);
      assert.equal(prepared.repository.getAgentRun({
        projectId:'p',missionId:'m',id:prepared.run.id
      }).state,'blocked',mode);
      assert.equal(decisionCount(prepared,prepared.run.id),1,mode);
      if (mode === 'timeout-ignore') {
        prepared.database.close();
        databaseClosed = true;
        const reopened = new DatabaseSync(databasePath);
        reopened.exec('PRAGMA foreign_keys=ON;');
        try {
          const repository = createRepository({
            database:reopened,clock:() => new Date(TEST_NOW),runtimeMatrix:matrix
          });
          const restarted = createMissionRunLauncher({
            repository,runtimeMatrix:matrix,adapters:[]
          }).status(context(),{ runId:prepared.run.id });
          assert.equal(restarted.runState,'blocked');
          assert.equal(restarted.processStatus,'uncertain');
          assert.equal(restarted.recoveryRequired,true);
          assert.equal(repository.listHumanDecisions({
            projectId:'p',missionId:'m',runId:prepared.run.id
          }).length,1);
          assert.equal(repository.listRunEventsAfterCursor({
            projectId:'p',missionId:'m',runId:prepared.run.id,limit:200
          }).filter(event => event.type === 'run.recovery_required').length,1);
        } finally {
          reopened.close();
        }
      }
    } finally {
      if (!databaseClosed) closePreparedRun(prepared);
    }
  }

  {
    const prepared = preparedFor('api-timeout-confirmed-failure');
    const adapter = apiAdapter(async ({ signal }) => {
      await new Promise(resolve => {
        const release = () => setTimeout(resolve,25);
        if (signal.aborted) release();
        else signal.addEventListener('abort',release,{ once:true });
      });
      return { transport:'failed' };
    },raw => ({
      processStatus:raw.transport === 'failed' ? 'failed' : 'exited',
      error:null
    }));
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const result = await launcher.launch(context(),launchRequest(prepared.run.id));
      assert.equal(result.processStatus,'crashed');
      assert.equal(result.error.code,'RUN_TIMEOUT');
      assert.equal(result.runState,'failed');
      assert.equal(prepared.repository.getRunDispatch({
        projectId:'p',missionId:'m',runId:prepared.run.id
      }).status,'closed');
      assert.equal(decisionCount(prepared,prepared.run.id),0);
      assert.equal(prepared.repository.getAgentRun({
        projectId:'p',missionId:'m',id:prepared.run.id
      }).failureCode,'RUN_TIMEOUT');
    } finally {
      closePreparedRun(prepared);
    }
  }

  {
    const prepared = preparedFor('api-cancel-ignore');
    let calls = 0;
    let settled = false;
    const adapter = apiAdapter(async () => {
      calls += 1;
      await sleep(800);
      settled = true;
      return {};
    });
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const pending = launcher.launch(context(),launchRequest(prepared.run.id));
      for (let index = 0; index < 100; index += 1) {
        if (launcher.status(context(),{ runId:prepared.run.id }).activeInvocation) break;
        await sleep(10);
      }
      const requested = await launcher.cancel(context(),{
        runId:prepared.run.id,expectedGeneration:1,idempotencyKey:'api-cancel-ignore'
      });
      assert.equal(requested.status,'cancel_requested');
      const result = await pending;
      assert.equal(calls,1);
      assert.equal(result.processStatus,'unknown');
      assert.equal(result.error.code,'CANCEL_NOT_CONFIRMED');
      assert.equal(result.runState,'blocked');
      const status = launcher.status(context(),{ runId:prepared.run.id });
      assert.equal(status.processStatus,'uncertain');
      assert.equal(status.cancellation.requested,true);
      assert.equal(status.cancellation.confirmed,false);
      assert.equal(decisionCount(prepared,prepared.run.id),1);
      assert.equal(runEvents(prepared,prepared.run.id,'run.cancel.requested').length,1);
      assert.equal(runEvents(prepared,prepared.run.id,'run.cancel.confirmed').length,0);
      for (let wait = 0; wait < 150 && !settled; wait += 1) await sleep(10);
      assert.equal(settled,true);
      assert.equal(prepared.repository.getAgentRun({
        projectId:'p',missionId:'m',id:prepared.run.id
      }).state,'blocked');
    } finally {
      closePreparedRun(prepared);
    }
  }

  {
    const prepared = preparedFor('api-timely-success');
    let calls = 0;
    const adapter = apiAdapter(async () => {
      calls += 1;
      await sleep(15);
      return { status:'ok' };
    },raw => ({ processStatus:raw.status === 'ok' ? 'exited' : 'failed' }));
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const result = await launcher.launch(context(),launchRequest(prepared.run.id));
      assert.equal(calls,1);
      assert.equal(result.error,null);
      assert.equal(result.runState,'blocked');
      assert.equal(result.dispatchStatus,'exited');
      assert.equal(decisionCount(prepared,prepared.run.id),0);
    } finally {
      closePreparedRun(prepared);
    }
  }

  for (const order of ['cancel-first','timeout-first']) {
    const prepared = preparedFor(`api-race-${order}`);
    let calls = 0;
    let settled = false;
    const adapter = apiAdapter(async ({ signal }) => {
      calls += 1;
      await new Promise(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort',resolve,{ once:true });
      });
      await sleep(300);
      settled = true;
      return {};
    });
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const pending = launcher.launch(context(),launchRequest(prepared.run.id));
      await sleep(order === 'cancel-first' ? 850 : 1050);
      const requested = await launcher.cancel(context(),{
        runId:prepared.run.id,expectedGeneration:1,
        idempotencyKey:`cancel-${order}`
      });
      assert.equal(requested.status,'cancel_requested');
      const result = await pending;
      assert.equal(calls,1,order);
      assert.equal(result.processStatus,'unknown',order);
      assert.equal(result.runState,'blocked',order);
      assert.equal(result.error.code,order === 'cancel-first'
        ? 'CANCEL_NOT_CONFIRMED' : 'RUN_TIMEOUT',order);
      const status = launcher.status(context(),{ runId:prepared.run.id });
      assert.equal(status.processStatus,'uncertain',order);
      assert.equal(status.cancellation.requested,true,order);
      assert.equal(status.cancellation.confirmed,false,order);
      assert.equal(status.failureCode,order === 'cancel-first'
        ? 'CANCEL_NOT_CONFIRMED' : 'RUN_TIMEOUT',order);
      assert.equal(decisionCount(prepared,prepared.run.id),1,order);
      assert.equal(runEvents(prepared,prepared.run.id,'run.cancel.requested').length,1,order);
      assert.equal(runEvents(prepared,prepared.run.id,'run.cancel.confirmed').length,0,order);
      assert.equal(runEvents(prepared,prepared.run.id,'executor.exited').length,0,order);
      for (let wait = 0; wait < 120 && !settled; wait += 1) await sleep(10);
      assert.equal(settled,true,order);
      assert.equal(prepared.repository.getAgentRun({
        projectId:'p',missionId:'m',id:prepared.run.id
      }).state,'blocked',order);
    } finally {
      closePreparedRun(prepared);
    }
  }

  {
    const prepared = preparedFor('api-timeout-late-cancelled-claim');
    const adapter = apiAdapter(async ({ signal }) => {
      await new Promise(resolve => {
        const release = () => setTimeout(resolve,25);
        if (signal.aborted) release();
        else signal.addEventListener('abort',release,{ once:true });
      });
      return { cancelled:true };
    },raw => ({
      processStatus:raw.cancelled ? 'cancelled' : 'exited',
      error:null
    }));
    const launcher = createMissionRunLauncher({
      repository:prepared.repository,runtimeMatrix:matrix,adapters:[adapter]
    });
    try {
      const result = await launcher.launch(context(),launchRequest(prepared.run.id));
      assert.equal(result.error.code,'RUN_TIMEOUT');
      assert.equal(result.processStatus,'unknown');
      assert.equal(result.runState,'blocked');
      const status = launcher.status(context(),{ runId:prepared.run.id });
      assert.equal(status.processStatus,'uncertain');
      assert.equal(status.cancellation.requested,false);
      assert.equal(status.cancellation.confirmed,false);
      assert.equal(decisionCount(prepared,prepared.run.id),1);
    } finally {
      closePreparedRun(prepared);
    }
  }

  {
    let calls = 0;
    const adapter = apiAdapter(async () => {
      calls += 1;
      return {};
    });
    const controller = new AbortController();
    const baseContext = {
      runId:'direct-api-cancel',
      model:'fixture',
      reasoningLevel:'high',
      credential:null,
      budget:{ tokens:1,cost_micros:1,wall_time_seconds:1,turns:1 },
      permissionScope:basePermission(),
      subagents:null,
      timeoutSeconds:2,
      workspaceMode:'write',
      signal:controller.signal
    };
    const cancelled = await adapter.execute({
      ...baseContext,
      async onStarted() {
        controller.abort('cancel-before-request');
        await sleep(10);
      }
    });
    assert.equal(calls,0);
    assert.equal(cancelled.processStatus,'cancelled');
    const timeoutController = new AbortController();
    const timedOut = await adapter.execute({
      ...baseContext,
      runId:'direct-api-timeout',
      signal:timeoutController.signal,
      timeoutSeconds:1,
      async onStarted() {
        await sleep(1100);
      }
    });
    assert.equal(calls,0);
    assert.equal(timedOut.processStatus,'timed_out');
    assert.equal(timedOut.error.code,'RUN_TIMEOUT');
  }
  console.log('ok: API timeout/cancel lock the cause, keep unknown results uncertain and prevent duplicate calls');
}

async function workspacePathCases() {
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({ statuses: completeSupportedStatuses() });
  assert.equal(ROOT, realpathSync(ROOT));
  {
    const target = newRoot('junction-target');
    const alias = path.join(ROOT, `junction-alias-${scenarioNumber + 1}`);
    scenarioNumber += 1;
    symlinkSync(target, alias, directoryLinkType());
    let prepared = null;
    try {
      const root = realpathSync(alias);
      assert.equal(root, target);
      prepared = createPreparedRun({ root, runtimeMatrix: matrix, identity });
      const adapter = cliAdapter();
      const launcher = createMissionRunLauncher({
        repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
      });
      const result = await launcher.launch(context(), launchRequest(prepared.run.id));
      assert.equal(result.exitCode, 0);
      assert.equal(adapter.calls, 1);
    } finally {
      closePreparedRun(prepared);
      removeDirectoryLink(alias);
    }
  }
  {
    const replacement = createPreparedRun({
      root: newRoot('replacement-root'), runtimeMatrix: matrix, identity
    });
    const external = path.join(ROOT, `outside-${scenarioNumber + 1}`);
    scenarioNumber += 1;
    mkdirSync(external, { recursive: true });
    const saved = `${replacement.mission.workspaceRoot}-saved`;
    renameSync(replacement.mission.workspaceRoot, saved);
    symlinkSync(external, replacement.mission.workspaceRoot, directoryLinkType());
    const adapter = cliAdapter();
    const launcher = createMissionRunLauncher({
      repository: replacement.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(
        launcher.launch(context(), launchRequest(replacement.run.id)),
        error => error?.code === 'PATH_OUTSIDE_WORKSPACE'
          && ['MISSION_ROOT_LINK', 'MISSION_ROOT_REBOUND'].includes(error?.details?.reason)
      );
      assert.equal(adapter.calls, 0);
      const run = replacement.repository.getAgentRun({
        projectId: 'p', missionId: 'm', id: replacement.run.id
      });
      assert.notEqual(run.state, 'running');
      const events = replacement.repository.listRunEventsAfterCursor({
        projectId: 'p', missionId: 'm', runId: replacement.run.id, limit: 200
      });
      assert.equal(events.filter(event => event.type === 'run.launch_requested').length, 0);
    } finally {
      removeDirectoryLink(replacement.mission.workspaceRoot);
      renameSync(saved, replacement.mission.workspaceRoot);
      closePreparedRun(replacement);
    }
  }
  console.log('ok: canonical test roots, Junction aliases and post-binding replacement');
}

try {
  await profileContractCases();
  await capabilityGateCases();
  await cliCases();
  await workspacePathCases();
  await apiCases();
  await apiTimeoutAndLateResultCases();
  console.log('Runtime Profile and Adapter contract passed');
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
