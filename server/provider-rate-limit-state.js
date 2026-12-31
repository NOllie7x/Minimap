export const PROVIDER_RATE_LIMIT_EVENT = 'scheduler.provider_rate_limit';
export const PROVIDER_RATE_LIMIT_EXHAUSTED_KIND = 'provider_rate_limit_exhausted';
export const PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND =
  'provider_rate_limit_reauthorization';
const WAITING_STATE_EVENT_TYPES = [
  'run.lease_claimed',
  'run.lease_expired',
  'run.lease_released',
  'run.rate_limited'
];

function parseJsonObject(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed : null;
  } catch {
    return null;
  }
}

export function readProviderRateLimitState(database, provider) {
  const rows = database.prepare(`SELECT id,payload_json,created_at
    FROM run_events
    WHERE type=? AND source='server'
      AND json_extract(payload_json,'$.provider')=?
    ORDER BY created_at,id`).all(PROVIDER_RATE_LIMIT_EVENT, provider);
  let latest = null;
  for (const row of rows) {
    const parsed = parseJsonObject(row.payload_json);
    if (!Number.isSafeInteger(parsed?.revision) || parsed.revision < 1) continue;
    if (!latest || parsed.revision > latest.revision) {
      latest = { ...parsed, eventId: row.id, createdAt: row.created_at };
    }
  }
  return latest;
}

export function providerRateLimitCycleRevision(state) {
  if (!state) return 0;
  if (state.status === 'cleared') return state.revision;
  return Number.isSafeInteger(state.cycleRevision) && state.cycleRevision >= 0
    ? state.cycleRevision : state.revision;
}

function decisionContext(row) {
  return parseJsonObject(row.context_json);
}

function decisionResolution(row) {
  return parseJsonObject(row.resolution_json);
}

function decisionWaitingStateBinding(context) {
  const present = context.waitingStateSequence !== undefined
    || context.waitingStateEventId !== undefined
    || context.waitingStateEventType !== undefined;
  if (!present) return null;
  return {
    waitingStateSequence: context.waitingStateSequence,
    waitingStateEventId: context.waitingStateEventId,
    waitingStateEventType: context.waitingStateEventType
  };
}

export function providerRateLimitWaitingState(database, {
  projectId, missionId, runId
}) {
  if (![projectId, missionId, runId].every(value =>
    typeof value === 'string' && value)) return null;
  const row = database.prepare(`SELECT sequence,id,type
    FROM run_events
    WHERE project_id=? AND mission_id=? AND run_id=? AND source='server'
      AND type IN (${WAITING_STATE_EVENT_TYPES.map(() => '?').join(',')})
    ORDER BY sequence DESC,id DESC LIMIT 1`).get(
    projectId, missionId, runId, ...WAITING_STATE_EVENT_TYPES
  );
  return row ? {
    sequence: row.sequence,
    eventId: row.id,
    eventType: row.type
  } : null;
}

export function providerRateLimitRecoveryRunIsWaiting(database, {
  projectId, missionId, planId, taskId, runId, provider,
  attempt, generation, now,
  waitingStateSequence, waitingStateEventId, waitingStateEventType
}) {
  if (![projectId, missionId, planId, taskId, runId, provider]
    .every(value => typeof value === 'string' && value)
      || !Number.isSafeInteger(attempt) || attempt < 1
      || !Number.isSafeInteger(generation) || generation < 0
      || !Number.isFinite(Date.parse(now))) {
    return false;
  }
  const target = database.prepare(`SELECT r.attempt,r.lease_generation,
      r.state AS runState,r.lease_owner AS leaseOwner,
      r.lease_expires_at AS leaseExpiresAt,d.status AS dispatchStatus,
      m.state AS missionState,p.archived_at AS archivedAt
    FROM agent_runs r
    JOIN run_dispatches d
      ON d.project_id=r.project_id AND d.mission_id=r.mission_id AND d.run_id=r.id
    JOIN missions m
      ON m.project_id=r.project_id AND m.id=r.mission_id
    JOIN projects p ON p.id=r.project_id
    WHERE r.project_id=? AND r.mission_id=? AND r.plan_id=? AND r.task_id=?
      AND r.id=? AND r.run_type='execution' AND r.provider=?
      AND EXISTS (
        SELECT 1 FROM agent_profiles ap
        WHERE ap.project_id=r.project_id AND ap.id=r.agent_profile_id
          AND ap.version=r.agent_profile_version AND ap.status='active'
      )
      AND (
        SELECT count(*) FROM mission_plans mp
        WHERE mp.project_id=r.project_id AND mp.mission_id=r.mission_id
          AND mp.status='approved'
      )=1
      AND EXISTS (
        SELECT 1 FROM mission_plans mp
        WHERE mp.project_id=r.project_id AND mp.mission_id=r.mission_id
          AND mp.id=r.plan_id AND mp.status='approved'
      )
      AND EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.project_id=r.project_id AND t.mission_id=r.mission_id
          AND t.id=r.task_id AND t.source_plan_id=r.plan_id
          AND t.archived_at IS NULL AND t.lease_owner IS NULL
          AND t.state IN ('ready','in_progress')
          AND NOT EXISTS (
            SELECT 1 FROM task_dependencies dep
            WHERE dep.task_id=t.id AND dep.resolved_at IS NULL
          )
      )
      AND (
        r.workspace_mode='read_only'
        OR (
          r.worktree_path IS NOT NULL AND r.worktree_path<>''
          AND r.base_commit IS NOT NULL AND r.base_commit<>''
          AND r.branch IS NOT NULL AND r.branch<>''
        )
      )`).get(
    projectId, missionId, planId, taskId, runId, provider
  );
  if (!target || target.attempt !== attempt
      || target.lease_generation !== generation
      || target.runState !== 'dispatching'
      || target.missionState !== 'running'
      || target.archivedAt !== null) {
    return false;
  }
  if (target.dispatchStatus === 'queued') {
    if (target.leaseOwner !== null || target.leaseExpiresAt !== null) return false;
  } else if (!(
    target.dispatchStatus === 'claimed'
    && target.leaseOwner !== null
    && target.leaseExpiresAt !== null
    && Date.parse(target.leaseExpiresAt) > Date.parse(now)
  )) {
    return false;
  }
  const hasWaitingStateBinding = waitingStateSequence !== undefined
    || waitingStateEventId !== undefined
    || waitingStateEventType !== undefined;
  if (!hasWaitingStateBinding) return true;
  if (!Number.isSafeInteger(waitingStateSequence) || waitingStateSequence < 0
      || !(waitingStateEventId === null
        || (typeof waitingStateEventId === 'string' && waitingStateEventId))
      || !(waitingStateEventType === null
        || WAITING_STATE_EVENT_TYPES.includes(waitingStateEventType))) {
    return false;
  }
  const current = providerRateLimitWaitingState(database, {
    projectId, missionId, runId
  });
  if (waitingStateSequence === 0) {
    return waitingStateEventId === null && waitingStateEventType === null
      && current === null;
  }
  return Boolean(current)
    && current.sequence === waitingStateSequence
    && current.eventId === waitingStateEventId
    && current.eventType === waitingStateEventType;
}

export function providerRateLimitDecisionMatchesState(database, row, state, now) {
  if (!state?.provider) return false;
  const context = decisionContext(row);
  if (!context || context.provider !== state.provider) return false;
  if (context.kind === PROVIDER_RATE_LIMIT_EXHAUSTED_KIND) {
    if (row.id !== state.decisionId) return false;
    if (context.runId !== state.runId
        || context.generation !== state.generation) return false;
    if (context.rateLimitRevision !== undefined
        && context.rateLimitRevision !== state.revision) return false;
    const waitingStateBinding = decisionWaitingStateBinding(context);
    return Boolean(row.run_id) && row.run_id === state.runId
      && providerRateLimitRecoveryRunIsWaiting(database, {
        projectId: state.projectId,
        missionId: state.missionId,
        planId: state.planId,
        taskId: state.taskId,
        runId: state.runId,
        provider: state.provider,
        attempt: state.attempt,
        generation: state.generation,
        now,
        ...(waitingStateBinding || {})
      });
  }
  if (context.kind === PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND) {
    if (!Number.isSafeInteger(context.waitingStateSequence)
        || context.waitingStateSequence < 0) return false;
    return context.rateLimitRevision === state.revision
      && context.runId === row.run_id
      && providerRateLimitRecoveryRunIsWaiting(database, {
        projectId: row.project_id,
        missionId: row.mission_id,
        planId: row.plan_id,
        taskId: row.task_id,
        runId: row.run_id,
        provider: state.provider,
        attempt: context.attempt,
        generation: context.generation,
        now,
        waitingStateSequence: context.waitingStateSequence,
        waitingStateEventId: context.waitingStateEventId,
        waitingStateEventType: context.waitingStateEventType
      });
  }
  return false;
}

export function providerRateLimitDecisions(database, state, now) {
  if (!state) return { pending: [], effective: [], conflict: null };
  const rows = database.prepare(`SELECT id,project_id,mission_id,plan_id,
      task_id,run_id,status,context_json,resolution_json,requested_by,
      requested_at,expires_at,resolved_by,resolved_at
    FROM human_decisions
    WHERE type='clarification' AND status IN ('pending','approved')
    ORDER BY id`).all();
  const pending = [];
  const effective = [];
  for (const row of rows) {
    if (row.expires_at !== null
        && (!Number.isFinite(Date.parse(now))
          || Date.parse(row.expires_at) <= Date.parse(now))) continue;
    if (!providerRateLimitDecisionMatchesState(database, row, state, now)) continue;
    if (row.status === 'pending') {
      pending.push(row);
      continue;
    }
    if (row.status === 'approved'
        && decisionResolution(row)?.action === 'retry') {
      effective.push(row);
    }
  }
  const conflict = pending.length > 1 || effective.length > 1
    || (pending.length > 0 && effective.length > 0)
    ? 'multiple_provider_rate_limit_decisions'
    : null;
  return { pending, effective, conflict };
}

export function providerRateLimitDecisionIsCurrent(database, row, provider, now) {
  const state = readProviderRateLimitState(database, provider);
  if (!state || state.status !== 'exhausted') return false;
  return providerRateLimitDecisionMatchesState(database, row, state, now);
}
