import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createTrustedMissionRunContext, createMissionRunLauncher
} from '../server/mission-run-launcher.js';
import { runtimeMatrix as productionRuntimeMatrix } from '../server/runtime-catalog.js';
import { createApiAdapter } from '../server/runtime-adapters.js';
import {
  createSubagentBudgetController, evaluateSubagentPolicy
} from '../server/subagent-policy.js';
import {
  baseBudget, basePermission, closePreparedRun, completeSupportedStatuses,
  createFixtureRuntimeMatrix, createPreparedRun, disabledSubagentPolicy, fixtureIdentity
} from './runtime-integration-fixture.mjs';

const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-subagent-'));
let counter = 0;
function newRoot(name) {
  counter += 1;
  const directory = path.join(ROOT, `${counter}-${name}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function enabledPolicy(overrides = {}) {
  return {
    schema_version: 2,
    enabled: true,
    required: true,
    max_depth: 2,
    max_concurrent: 2,
    max_total: 4,
    allow_writes: false,
    allow_parallel_writes: false,
    model_override: 'child-model',
    event_visibility: 'detailed',
    tools: ['read_file'],
    budget: { tokens: 300, cost_micros: 300, wall_time_seconds: 30, turns: 10 },
    ...overrides
  };
}

function trusted() {
  return createTrustedMissionRunContext({
    actor: 'fixture-worker', projectId: 'p', missionId: 'm'
  });
}

function request(runId) {
  return { runId, expectedGeneration: 1, idempotencyKey: 'launch-subagent' };
}

function apiAdapter(identity, requestFunction, enforcement = {}) {
  const actual = createApiAdapter({
    identity,
    request: requestFunction,
    decode: raw => ({
      runtimeSessionId: raw.sessionId ?? null,
      processStatus: raw.processStatus ?? 'exited',
      events: raw.events ?? [],
      usage: raw.usage ?? null
    }),
    requiresCredential: false,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, networkDenial: true, commandPolicy: true,
      budgetEnforcement: true, subagentBounds: true, ...enforcement
    }
  });
  return {
    ...actual,
    requestCalls: 0,
    async execute(ctx) {
      this.requestCalls += 1;
      return actual.execute(ctx);
    }
  };
}

async function singleAgentCompatibility() {
  const identity = fixtureIdentity({ executorType: 'api' });
  for (const nativeStatus of ['unknown', 'unsupported']) {
    const matrix = createFixtureRuntimeMatrix({
      identity,
      statuses: completeSupportedStatuses({ native_subagents: nativeStatus })
    });
    const prepared = createPreparedRun({
      root: newRoot('single-' + nativeStatus),
      runtimeMatrix: matrix,
      executorType: 'api',
      identity,
      requirements: {},
      subagentPolicy: disabledSubagentPolicy()
    });
    let calls = 0;
    const adapter = apiAdapter(identity, async () => {
      calls += 1;
      return { sessionId: 'single-agent-session', processStatus: 'exited' };
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(calls, 1);
      assert.equal(result.runState, 'blocked');
      assert.equal(result.runtimeSessionId, 'single-agent-session');
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: default-off single-agent path works with unknown or unsupported native subagents');
}

async function explicitNativeCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const full = completeSupportedStatuses();
  {
    const matrix = createFixtureRuntimeMatrix({ identity, statuses: full });
    const policy = enabledPolicy();
    const prepared = createPreparedRun({
      root: newRoot('native-positive'), runtimeMatrix: matrix, executorType: 'api',
      identity, requirements: { native_subagents: 'supported' }, subagentPolicy: policy
    });
    const seen = {};
    const adapter = apiAdapter(identity, async (input) => {
      const controller = input.subagents;
      assert.ok(controller);
      const one = controller.reserve({
        childId: 'child-1', parentId: 'root', depth: 1,
        budget: { tokens: 40, cost_micros: 40, wall_time_seconds: 4, turns: 1 }
      });
      seen.duplicate = controller.reserve({
        childId: 'child-1', parentId: 'root', depth: 1,
        budget: { tokens: 40, cost_micros: 40, wall_time_seconds: 4, turns: 1 }
      }).duplicate;
      const nested = controller.reserve({
        childId: 'child-2', parentId: 'child-1', depth: 2,
        budget: { tokens: 20, cost_micros: 20, wall_time_seconds: 2, turns: 1 }
      });
      assert.throws(() => controller.reserve({
        childId: 'child-3', parentId: 'root', depth: 1,
        budget: { tokens: 1, cost_micros: 1, wall_time_seconds: 1, turns: 1 }
      }), { code: 'BUDGET_EXHAUSTED' });
      assert.equal(nested.signal.aborted, false);
      controller.finish('child-2', { actual: {
        tokens: 10, cost_micros: 10, wall_time_seconds: 1, turns: 1
      } });
      controller.finish('child-1', { actual: {
        tokens: 20, cost_micros: 20, wall_time_seconds: 2, turns: 1
      } });
      seen.snapshot = controller.snapshot();
      seen.appDuplicated = controller.finish('child-1', { actual: {
        tokens: 20, cost_micros: 20, wall_time_seconds: 2, turns: 1
      } }).duplicate;
      return { sessionId: 'native-session', processStatus: 'exited' };
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(result.runState, 'blocked', JSON.stringify(result));
      assert.equal(seen.duplicate, true);
      assert.equal(seen.appDuplicated, true);
      assert.deepEqual(seen.snapshot.remaining, {
        tokens: 270, cost_micros: 270, wall_time_seconds: 27, turns: 8
      });
      assert.equal(seen.snapshot.children.length, 2);
      const events = prepared.repository.listRunEventsAfterCursor({
        projectId: 'p', missionId: 'm', limit: 200
      });
      assert.ok(events.some(event => event.type === 'run.subagent.started'
        && event.payload.childId === 'child-1'));
      assert.ok(events.some(event => event.type === 'run.subagent.completed'
        && event.payload.childId === 'child-2'));
    } finally { closePreparedRun(prepared); }
  }
  {
    const matrix = createFixtureRuntimeMatrix({ identity, statuses: full });
    const prepared = createPreparedRun({
      root: newRoot('explicit-disabled'), runtimeMatrix: matrix, executorType: 'api',
      identity, requirements: { native_subagents: 'supported' },
      subagentPolicy: disabledSubagentPolicy()
    });
    let calls = 0;
    const adapter = apiAdapter(identity, async () => { calls += 1; return {}; });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(launcher.launch(trusted(), request(prepared.run.id)), error => {
        assert.equal(error.code, 'RUNTIME_CAPABILITY_UNMET');
        assert.equal(error.details.actual, 'disabled');
        return true;
      });
      assert.equal(calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: explicit native positive, duplicate reservation guard and no silent single-agent fallback');
}

async function capabilityAndIsolationCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const cases = [
    {
      name: 'native-unknown',
      statuses: completeSupportedStatuses({ native_subagents: 'unknown' }),
      policy: enabledPolicy(),
      expectedCapability: 'native_subagents'
    },
    {
      name: 'context-unknown',
      statuses: completeSupportedStatuses({ context_isolation: 'unknown' }),
      policy: enabledPolicy({ model_override: null }),
      expectedCapability: 'context_isolation'
    },
    {
      name: 'model-override-unsupported',
      statuses: completeSupportedStatuses({ subagent_model_override: 'unsupported' }),
      policy: enabledPolicy(),
      expectedCapability: 'subagent_model_override'
    },
    {
      name: 'event-stream-unknown',
      statuses: completeSupportedStatuses({ subagent_event_stream: 'unknown' }),
      policy: enabledPolicy({ model_override: null, event_visibility: 'detailed' }),
      expectedCapability: 'subagent_event_stream'
    },
    {
      name: 'shared-filesystem-write',
      statuses: completeSupportedStatuses({ shared_filesystem: 'supported' }),
      policy: enabledPolicy({ model_override: null, allow_writes: true, tools: ['read_file', 'write_file'] }),
      expectedCapability: 'shared_filesystem'
    },
    {
      name: 'unknown-filesystem-write',
      statuses: completeSupportedStatuses({ shared_filesystem: 'unknown' }),
      policy: enabledPolicy({ model_override: null, allow_writes: true, tools: ['read_file', 'write_file'] }),
      expectedCapability: 'shared_filesystem'
    }
  ];
  for (const item of cases) {
    const matrix = createFixtureRuntimeMatrix({ identity, statuses: item.statuses });
    const prepared = createPreparedRun({
      root: newRoot(item.name), runtimeMatrix: matrix, executorType: 'api', identity,
      subagentPolicy: item.policy
    });
    let calls = 0;
    const adapter = apiAdapter(identity, async () => { calls += 1; return {}; });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(launcher.launch(trusted(), request(prepared.run.id)), error => {
        assert.equal(error.code, 'RUNTIME_CAPABILITY_UNMET');
        assert.equal(error.details.capability, item.expectedCapability);
        return true;
      });
      assert.equal(calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const matrix = createFixtureRuntimeMatrix({
      identity, statuses: completeSupportedStatuses({ subagent_event_stream: 'unknown' })
    });
    const policy = enabledPolicy({
      model_override: null, event_visibility: 'aggregate'
    });
    const prepared = createPreparedRun({
      root: newRoot('aggregate'), runtimeMatrix: matrix, executorType: 'api', identity,
      subagentPolicy: policy
    });
    let visible;
    const adapter = apiAdapter(identity, async input => {
      input.subagents.reserve({
        childId: 'hidden-child', parentId: 'root', depth: 1,
        budget: { tokens: 5, cost_micros: 5, wall_time_seconds: 1, turns: 1 }
      });
      visible = input.subagents.snapshot();
      input.subagents.finish('hidden-child', { actual: {
        tokens: 2, cost_micros: 2, wall_time_seconds: 1, turns: 1
      } });
      return { sessionId: 'aggregate-session', processStatus: 'exited' };
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(result.runState, 'blocked');
      assert.equal(visible.mode, 'aggregate');
      assert.equal(visible.children, null);
      const subagentEvents = prepared.repository.listRunEventsAfterCursor({
        projectId: 'p', missionId: 'm', limit: 200
      }).filter(event => event.type.startsWith('run.subagent.'));
      assert.ok(subagentEvents.length >= 2);
      assert.ok(subagentEvents.every(event => event.type === 'run.subagent.aggregate'));
      assert.equal(JSON.stringify(subagentEvents).includes('hidden-child'), false);
    } finally { closePreparedRun(prepared); }
  }
  {
    const matrix = createFixtureRuntimeMatrix({
      identity, statuses: completeSupportedStatuses({ shared_filesystem: 'unsupported' })
    });
    const prepared = createPreparedRun({
      root: newRoot('isolated-write'), runtimeMatrix: matrix, executorType: 'api', identity,
      subagentPolicy: enabledPolicy({
        model_override: null, allow_writes: true, allow_parallel_writes: true,
        tools: ['read_file', 'write_file']
      })
    });
    const adapter = apiAdapter(identity, async () => ({ processStatus: 'exited' }));
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      const result = await launcher.launch(trusted(), request(prepared.run.id));
      assert.equal(result.runState, 'blocked');
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: capability unknown, model override, observability and filesystem isolation gates');
}

async function boundsAndPermissionCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  {
    const prepared = createPreparedRun({
      root: newRoot('escalated-tools'), runtimeMatrix: matrix, executorType: 'api', identity,
      permissionScope: basePermission({ tools: ['read_file', 'run_tests'], write: ['src/**'] }),
      subagentPolicy: enabledPolicy({ tools: ['run_command'] })
    });
    let calls = 0;
    const adapter = apiAdapter(identity, async () => { calls += 1; return {}; });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(launcher.launch(trusted(), request(prepared.run.id)),
        { code: 'PERMISSION_DENIED' });
      assert.equal(calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('child-budget'), runtimeMatrix: matrix, executorType: 'api', identity,
      subagentPolicy: enabledPolicy({
        budget: { tokens: 2000, cost_micros: 300, wall_time_seconds: 30, turns: 10 }
      })
    });
    let calls = 0;
    const adapter = apiAdapter(identity, async () => { calls += 1; return {}; });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      await assert.rejects(launcher.launch(trusted(), request(prepared.run.id)),
        { code: 'BUDGET_EXHAUSTED' });
      assert.equal(calls, 0);
    } finally { closePreparedRun(prepared); }
  }
  {
    const prepared = createPreparedRun({
      root: newRoot('depth'), runtimeMatrix: matrix, executorType: 'api', identity,
      subagentPolicy: enabledPolicy({
        max_depth: 1, max_concurrent: 1, max_total: 2, model_override: null,
        event_visibility: 'aggregate'
      })
    });
    const adapter = apiAdapter(identity, async input => {
      input.subagents.reserve({
        childId: 'depth-one', parentId: 'root', depth: 1,
        budget: { tokens: 5, cost_micros: 5, wall_time_seconds: 1, turns: 1 }
      });
      assert.throws(() => input.subagents.reserve({
        childId: 'depth-two', parentId: 'depth-one', depth: 2,
        budget: { tokens: 5, cost_micros: 5, wall_time_seconds: 1, turns: 1 }
      }), { code: 'PERMISSION_DENIED' });
      input.subagents.finish('depth-one', { released: true });
      return { processStatus: 'exited' };
    });
    const launcher = createMissionRunLauncher({
      repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
    });
    try {
      assert.equal((await launcher.launch(trusted(), request(prepared.run.id))).runState, 'blocked');
    } finally { closePreparedRun(prepared); }
  }
  console.log('ok: child tool/budget escalation and depth bounds');
}

function contentionCancellationAndLateCases() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const policy = enabledPolicy({
    max_depth: 1, max_concurrent: 2, max_total: 3, model_override: null,
    event_visibility: 'aggregate',
    budget: { tokens: 100, cost_micros: 100, wall_time_seconds: 10, turns: 4 }
  });
  const bound = matrix.bind({
    provider: identity.provider, executorType: 'api', model: 'fixture-model',
    capabilities: {
      profile_config_version: 2, requirements: {}, subagent_policy: policy,
      execution_policy: {
        schema_version: 2, timeout_seconds: 10, max_retries: 0,
        retry_backoff_seconds: 0, cancellation: 'graceful'
      },
      runtime_name: identity.runtime, runtime_version: identity.version
    }
  });
  const snapshot = {
    provider: identity.provider, executor_type: 'api', model: 'fixture-model', capabilities: bound
  };
  const evaluation = evaluateSubagentPolicy({
    snapshot,
    matrix,
    adapterEnforcement: { subagentBounds: true, cancellation: true },
    parentBudget: baseBudget({ tokens: 100, cost_micros: 100, wall_time_seconds: 10, turns: 4 }),
    parentPermission: basePermission()
  });
  const parent = new AbortController();
  const controller = createSubagentBudgetController({
    evaluation, parentBudget: baseBudget({ tokens: 100, cost_micros: 100, wall_time_seconds: 10, turns: 4 }),
    parentSignal: parent.signal
  });
  const first = controller.reserve({
    childId: 'last-budget-a', parentId: 'root', depth: 1,
    budget: { tokens: 60, cost_micros: 60, wall_time_seconds: 6, turns: 2 }
  });
  assert.throws(() => controller.reserve({
    childId: 'contender-b', parentId: 'root', depth: 1,
    budget: { tokens: 60, cost_micros: 60, wall_time_seconds: 6, turns: 2 }
  }), { code: 'BUDGET_EXHAUSTED' });
  assert.equal(controller.reserve({
    childId: 'last-budget-a', parentId: 'root', depth: 1,
    budget: { tokens: 60, cost_micros: 60, wall_time_seconds: 6, turns: 2 }
  }).duplicate, true);
  parent.abort('parent_cancelled');
  assert.equal(first.signal.aborted, true);
  assert.throws(() => controller.reserve({
    childId: 'after-cancel', parentId: 'root', depth: 1,
    budget: { tokens: 5, cost_micros: 5, wall_time_seconds: 1, turns: 1 }
  }), { code: 'RUN_CANCELLED' });
  assert.equal(controller.remaining().tokens, 40);
  const finished = controller.finish('last-budget-a', {
    actual: { tokens: 20, cost_micros: 20, wall_time_seconds: 2, turns: 1 },
    cancelled: true
  });
  assert.equal(finished.status, 'cancelled');
  assert.equal(controller.remaining().tokens, 80);
  const duplicate = controller.finish('last-budget-a', {
    actual: { tokens: 20, cost_micros: 20, wall_time_seconds: 2, turns: 1 },
    cancelled: true
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(controller.remaining().tokens, 80);
  assert.throws(() => controller.reserve({
    childId: 'after-settle', parentId: 'root', depth: 1,
    budget: { tokens: 60, cost_micros: 60, wall_time_seconds: 6, turns: 2 }
  }), { code: 'RUN_CANCELLED' });
  assert.equal(controller.snapshot().active, 0);
  const production = productionRuntimeMatrix.list();
  assert.equal(production.some(row => row.provider === 'fixture'), false);
  assert.equal(production.find(row => row.runtime === 'codex'
    && row.version === '0.180.0').features.native_subagents.status, 'unknown');
  console.log('ok: last-budget contention, parent cancellation, lost-child hold and late duplicate');
}

try {
  await singleAgentCompatibility();
  await explicitNativeCases();
  await capabilityAndIsolationCases();
  await boundsAndPermissionCases();
  contentionCancellationAndLateCases();
  console.log('Runtime Subagent boundary passed');
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
