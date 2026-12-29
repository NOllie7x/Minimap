#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  createCountingAdapter, createRunFixture, sha256, trustedRun
} from './run-lifecycle-fixture.mjs';

const LEASE_MS = 60000;

function manager(setup, action) {
  return trustedRun(setup, action, { actor: 'owner', role: 'manager' });
}

function worker(setup, action) {
  return trustedRun(setup, action, { actor: 'worker', role: 'worker' });
}

function runRow(setup, runId) {
  return { ...setup.database.prepare(`SELECT state,version,lease_owner,lease_expires_at,
    lease_generation,executor_session_id,process_id,started_at,
    failure_code
    FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`).get(
    setup.projectId, setup.mission.id, runId
  ) };
}

function dispatchRow(setup, runId) {
  return { ...setup.database.prepare(`SELECT status,recovery_decision_id FROM run_dispatches
    WHERE project_id=? AND mission_id=? AND run_id=?`).get(
    setup.projectId, setup.mission.id, runId
  ) };
}

function recoveryDecisions(setup, runId) {
  return setup.database.prepare(`SELECT id,status FROM human_decisions
    WHERE project_id=? AND mission_id=? AND run_id=? AND type='run_recovery'
    ORDER BY id`).all(setup.projectId, setup.mission.id, runId)
    .map(row => ({ ...row }));
}

function recoveryEvents(setup, runId) {
  return setup.database.prepare(`SELECT id,type FROM run_events
    WHERE project_id=? AND mission_id=? AND run_id=?
      AND type IN ('run.lease_expired','run.recovery_required','run.recovery_observed')
    ORDER BY sequence`).all(setup.projectId, setup.mission.id, runId)
    .map(row => ({ ...row }));
}

async function prepareLease(setup, label, { launched = false } = {}) {
  const created = setup.lifecycle.createExecutionRun(manager(setup, 'create-run'), {
    missionId: setup.mission.id,
    taskId: setup.taskA.id,
    idempotencyKey: `clock-create-${label}`
  });
  const worktree = path.join(setup.root, `clock-${label}`);
  mkdirSync(worktree, { recursive: true });
  const bound = await setup.lifecycle.bindWorkspace(manager(setup, 'bind-workspace'), {
    missionId: setup.mission.id,
    runId: created.runId,
    expectedVersion: created.version,
    worktreePath: worktree,
    branch: `fixture/clock/${label}/${created.runId}`,
    baseCommit: sha256(`clock:${label}`).slice(0, 40),
    idempotencyKey: `clock-bind-${label}`
  });
  const queued = await setup.lifecycle.enqueueExecutionRun(manager(setup, 'enqueue-run'), {
    missionId: setup.mission.id,
    runId: created.runId,
    expectedVersion: bound.version,
    idempotencyKey: `clock-enqueue-${label}`
  });
  const claimed = await setup.lifecycle.claimExecutionRun(worker(setup, 'claim-run'), {
    missionId: setup.mission.id,
    runId: created.runId,
    ttlSeconds: 60,
    idempotencyKey: `clock-claim-${label}`
  });
  assert.equal(claimed.expiresAt, '2026-12-27T08:01:00.000Z');
  assert.equal(queued.status, 'queued');
  if (launched) {
    const permit = setup.repository.beginRunLaunch({
      projectId: setup.projectId,
      missionId: setup.mission.id,
      runId: created.runId,
      actor: 'worker',
      expectedGeneration: claimed.generation,
      idempotencyKey: `clock-permit-${label}`
    });
    assert.equal(permit.status, 'starting');
  }
  return {
    runId: created.runId,
    generation: claimed.generation,
    expiresAt: claimed.expiresAt
  };
}

function createObservedFixture(name) {
  const { adapter, counter } = createCountingAdapter({
    execute: async () => {
      throw new Error('recovery scan must not execute an adapter');
    }
  });
  return {
    setup: createRunFixture({ name, adapters: [adapter] }),
    adapterCounter: counter
  };
}

async function activeBeforeExpiryCase(launched) {
  const label = launched ? 'starting-active' : 'claimed-active';
  const { setup, adapterCounter } = createObservedFixture(`clock-${label}`);
  try {
    const prepared = await prepareLease(setup, label, { launched });
    const before = runRow(setup, prepared.runId);
    const beforeDispatch = dispatchRow(setup, prepared.runId);
    const beforeDecisions = recoveryDecisions(setup, prepared.runId);
    const beforeEvents = recoveryEvents(setup, prepared.runId);
    setup.testClock.set(Date.parse(prepared.expiresAt) - 1);
    const scan = await setup.recovery.scanMission(
      manager(setup, 'recovery-scan'),
      { missionId: setup.mission.id }
    );
    const observation = scan.records.find(item => item.runId === prepared.runId);
    assert.equal(observation.classification, launched ? 'starting_active' : 'claimed_active');
    assert.equal(observation.lease, 'active');
    assert.equal(
      observation.reason,
      launched ? 'permit_issued_lease_active' : 'claimed_lease_active'
    );
    assert.equal(observation.occupiesSlot, true);
    assert.equal(scan.mutations.length, 0);
    assert.equal(scan.startedProcesses, 0);
    assert.equal(adapterCounter.calls, 0);
    assert.deepEqual(runRow(setup, prepared.runId), before);
    assert.deepEqual(dispatchRow(setup, prepared.runId), beforeDispatch);
    assert.deepEqual(recoveryDecisions(setup, prepared.runId), beforeDecisions);
    assert.deepEqual(recoveryEvents(setup, prepared.runId), beforeEvents);
  } finally {
    setup.cleanup();
  }
}

async function claimedExpiryCase(offsetMs) {
  const label = `claimed-${offsetMs >= 0 ? 'plus' : 'minus'}${Math.abs(offsetMs)}`;
  const { setup, adapterCounter } = createObservedFixture(`clock-${label}`);
  try {
    const prepared = await prepareLease(setup, label);
    const before = runRow(setup, prepared.runId);
    const beforeEvents = recoveryEvents(setup, prepared.runId);
    setup.testClock.set(Date.parse(prepared.expiresAt) + offsetMs);
    const scan = await setup.recovery.scanMission(
      manager(setup, 'recovery-scan'),
      { missionId: setup.mission.id }
    );
    const observation = scan.records.find(item => item.runId === prepared.runId);
    assert.equal(observation.classification, 'queued_no_permit');
    assert.equal(observation.occupiesSlot, false);
    assert.equal(scan.startedProcesses, 0);
    assert.equal(adapterCounter.calls, 0);
    assert.equal(scan.mutations.length, 1);
    assert.equal(scan.mutations[0].status, 'queued');
    assert.equal(scan.mutations[0].runId, prepared.runId);
    const after = runRow(setup, prepared.runId);
    assert.equal(dispatchRow(setup, prepared.runId).status, 'queued');
    assert.equal(after.state, 'dispatching');
    assert.equal(after.lease_owner, null);
    assert.equal(after.lease_expires_at, null);
    assert.equal(after.version, before.version + 1);
    assert.equal(after.process_id, null);
    assert.equal(after.executor_session_id, null);
    assert.equal(after.started_at, null);
    assert.deepEqual(recoveryDecisions(setup, prepared.runId), []);
    const events = recoveryEvents(setup, prepared.runId);
    assert.equal(events.filter(item => item.type === 'run.lease_expired').length, 1);
    assert.equal(events.length, beforeEvents.length + 1);

    const repeated = await setup.recovery.scanMission(
      manager(setup, 'recovery-scan'),
      { missionId: setup.mission.id }
    );
    assert.equal(repeated.mutations.length, 0);
    assert.equal(repeated.startedProcesses, 0);
    assert.equal(adapterCounter.calls, 0);
    assert.deepEqual(runRow(setup, prepared.runId), after);
    assert.deepEqual(dispatchRow(setup, prepared.runId), {
      status: 'queued',
      recovery_decision_id: null
    });
    assert.deepEqual(recoveryDecisions(setup, prepared.runId), []);
    assert.deepEqual(recoveryEvents(setup, prepared.runId), events);
  } finally {
    setup.cleanup();
  }
}

async function startingExpiryCase(offsetMs) {
  const label = `starting-${offsetMs >= 0 ? 'plus' : 'minus'}${Math.abs(offsetMs)}`;
  const { setup, adapterCounter } = createObservedFixture(`clock-${label}`);
  try {
    const prepared = await prepareLease(setup, label, { launched: true });
    const before = runRow(setup, prepared.runId);
    const beforeEvents = recoveryEvents(setup, prepared.runId);
    setup.testClock.set(Date.parse(prepared.expiresAt) + offsetMs);
    const scan = await setup.recovery.scanMission(
      manager(setup, 'recovery-scan'),
      { missionId: setup.mission.id }
    );
    const observation = scan.records.find(item => item.runId === prepared.runId);
    assert.equal(observation.classification, 'manual_recovery');
    assert.equal(observation.dispatchStatus, 'uncertain');
    assert.equal(observation.occupiesSlot, true);
    assert.equal(observation.requiresManualReview, true);
    assert.equal(scan.startedProcesses, 0);
    assert.equal(adapterCounter.calls, 0);
    assert.equal(scan.mutations.length, 1);
    assert.equal(scan.mutations[0].status, 'uncertain');
    assert.equal(scan.mutations[0].runId, prepared.runId);
    assert.ok(scan.mutations[0].decisionId);
    const after = runRow(setup, prepared.runId);
    assert.equal(dispatchRow(setup, prepared.runId).status, 'uncertain');
    assert.equal(after.state, 'blocked');
    assert.equal(after.lease_owner, null);
    assert.equal(after.lease_expires_at, null);
    assert.equal(after.version, before.version + 1);
    assert.equal(after.failure_code, 'EXECUTION_UNCERTAIN');
    assert.equal(
      dispatchRow(setup, prepared.runId).recovery_decision_id,
      scan.mutations[0].decisionId
    );
    assert.equal(after.process_id, null);
    assert.equal(after.executor_session_id, null);
    assert.equal(after.started_at, null);
    const decisions = recoveryDecisions(setup, prepared.runId);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].id, scan.mutations[0].decisionId);
    assert.equal(decisions[0].status, 'pending');
    const events = recoveryEvents(setup, prepared.runId);
    assert.equal(events.filter(item => item.type === 'run.recovery_required').length, 1);
    assert.equal(events.filter(item => item.type === 'run.recovery_observed').length, 1);
    assert.equal(events.length, beforeEvents.length + 2);

    const repeated = await setup.recovery.scanMission(
      manager(setup, 'recovery-scan'),
      { missionId: setup.mission.id }
    );
    assert.equal(repeated.mutations.length, 0);
    assert.equal(repeated.startedProcesses, 0);
    assert.equal(adapterCounter.calls, 0);
    assert.deepEqual(runRow(setup, prepared.runId), after);
    assert.deepEqual(dispatchRow(setup, prepared.runId), {
      status: 'uncertain',
      recovery_decision_id: scan.mutations[0].decisionId
    });
    assert.deepEqual(recoveryDecisions(setup, prepared.runId), decisions);
    assert.deepEqual(recoveryEvents(setup, prepared.runId), events);
  } finally {
    setup.cleanup();
  }
}

async function main() {
  {
    const first = createRunFixture({ name: 'clock-instance-a', adapters: [] });
    const second = createRunFixture({ name: 'clock-instance-b', adapters: [] });
    try {
      const secondInitial = second.testClock.readIso();
      const firstInitial = first.testClock.readIso();
      assert.equal(firstInitial, '2026-12-27T08:00:00.000Z');
      assert.equal(secondInitial, firstInitial);
      const copied = first.testClock.read();
      copied.setTime(0);
      assert.equal(first.testClock.readIso(), firstInitial, 'returned Date mutated clock');
      first.testClock.advance(1234);
      assert.equal(first.testClock.readIso(), '2026-12-27T08:00:01.234Z');
      assert.equal(second.testClock.readIso(), firstInitial, 'clock instances shared state');
      first.setNow('2026-12-27T09:00:00.000Z');
      assert.equal(first.clock().toISOString(), '2026-12-27T09:00:00.000Z');
      assert.equal(second.clock().toISOString(), secondInitial);
      assert.throws(() => first.testClock.advance(-1), { code: 'TEST_CLOCK_INVALID' });
      assert.throws(() => first.testClock.advance(1.5), { code: 'TEST_CLOCK_INVALID' });
      assert.throws(() => first.testClock.set('not-a-date'), { code: 'TEST_CLOCK_INVALID' });
    } finally {
      first.cleanup();
      second.cleanup();
    }
    console.log('ok: per-instance clocks provide compatible clock/setNow plus independent read/set/advance');
  }

  await activeBeforeExpiryCase(false);
  await activeBeforeExpiryCase(true);
  console.log('ok: T-1 ms stays claimed_active/starting_active with no business mutation or process');

  for (const offsetMs of [0, 1]) {
    await claimedExpiryCase(offsetMs);
  }
  console.log('ok: claimed lease at T and T+1 requeues once, releases the slot and is idempotent');

  for (const offsetMs of [0, 1]) {
    await startingExpiryCase(offsetMs);
  }
  console.log('ok: issued permit at T and T+1 becomes one uncertain recovery decision and stays idempotent');
  console.log('Controllable clock tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
