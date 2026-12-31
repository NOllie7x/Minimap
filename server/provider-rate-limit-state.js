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
  waitingStateSequence, waitingStateEventId, waitingStateEventType,
  allowBlockedMission = false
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
      || !['running', 'blocked'].includes(target.missionState)
      || (target.missionState === 'blocked' && allowBlockedMission !== true)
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

function decisionRateLimitRevision(row, context, state) {
  if (Number.isSafeInteger(context.rateLimitRevision)) {
    return context.rateLimitRevision;
  }
  return context.kind === PROVIDER_RATE_LIMIT_EXHAUSTED_KIND
    && row.id === state.decisionId ? state.revision : null;
}

function decisionPredecessor(context) {
  if (Object.hasOwn(context, 'predecessorDecisionId')) {
    return {
      known: true,
      valid: context.predecessorDecisionId === null
        || (typeof context.predecessorDecisionId === 'string'
          && context.predecessorDecisionId.length > 0),
      value: context.predecessorDecisionId
    };
  }
  return { known: false, valid: true, value: null };
}

// Disposition order is an append-only predecessor chain stored in each
// immutable Human Decision context. It is deliberately independent of the
// decision's current status, so a rejected/replaced item never makes an older
// approval current again.
export function providerRateLimitDispositionChain(database, state) {
  const empty = { tip: null, rows: [], conflict: null };
  if (!state?.provider || !Number.isSafeInteger(state.revision)
      || state.revision < 1) return empty;
  const stored = database.prepare(`SELECT id,project_id,mission_id,plan_id,
      task_id,run_id,status,context_json,resolution_json,requested_by,
      requested_at,expires_at,resolved_by,resolved_at
    FROM human_decisions
    WHERE type='clarification'
      AND status IN ('pending','approved','rejected','expired','cancelled')
      AND json_extract(context_json,'$.provider')=?
      AND json_extract(context_json,'$.kind') IN (?,?)`).all(
    state.provider,
    PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
    PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND
  );
  const candidates = [];
  for (const row of stored) {
    const context = decisionContext(row);
    if (!context || context.provider !== state.provider
        || decisionRateLimitRevision(row, context, state) !== state.revision) {
      continue;
    }
    const predecessor = decisionPredecessor(context);
    if (!predecessor.valid) {
      return {
        tip: null,
        rows: candidates,
        conflict: 'provider_rate_limit_disposition_order_invalid'
      };
    }
    if (!predecessor.known
        && row.id !== state.decisionId) {
      // Legacy rows without an immutable predecessor cannot be ordered safely.
      return {
        tip: null,
        rows: candidates,
        conflict: 'provider_rate_limit_disposition_order_missing'
      };
    }
    candidates.push({ row, context, predecessor });
  }
  if (candidates.length === 0) return empty;
  const byId = new Map(candidates.map(item => [item.row.id, item]));
  let root = null;
  if (state.decisionId !== null && state.decisionId !== undefined) {
    root = byId.get(state.decisionId) || null;
    if (!root) {
      return {
        tip: null,
        rows: candidates,
        conflict: 'provider_rate_limit_disposition_root_missing'
      };
    }
  } else {
    const roots = candidates.filter(item => item.predecessor.known
      && item.predecessor.value === null);
    if (roots.length !== 1) {
      return {
        tip: null,
        rows: candidates,
        conflict: roots.length === 0
          ? 'provider_rate_limit_disposition_root_missing'
          : 'provider_rate_limit_disposition_multiple_roots'
      };
    }
    root = roots[0];
  }
  const successors = new Map();
  for (const item of candidates) {
    const predecessor = item.predecessor.known
      ? item.predecessor.value : null;
    if (predecessor === null) continue;
    if (!byId.has(predecessor)) {
      return {
        tip: null,
        rows: candidates,
        conflict: 'provider_rate_limit_disposition_predecessor_missing'
      };
    }
    const list = successors.get(predecessor) || [];
    list.push(item);
    successors.set(predecessor, list);
  }
  const visited = new Set();
  let current = root;
  for (;;) {
    if (visited.has(current.row.id)) {
      return {
        tip: null,
        rows: candidates,
        conflict: 'provider_rate_limit_disposition_cycle'
      };
    }
    visited.add(current.row.id);
    const next = successors.get(current.row.id) || [];
    if (next.length > 1) {
      return {
        tip: null,
        rows: candidates,
        conflict: 'provider_rate_limit_disposition_multiple_successors'
      };
    }
    if (next.length === 0) break;
    current = next[0];
  }
  if (visited.size !== candidates.length) {
    return {
      tip: null,
      rows: candidates,
      conflict: 'provider_rate_limit_disposition_unlinked_decision'
    };
  }
  return { tip: current.row, rows: candidates, conflict: null };
}

function decisionWaitingBinding(context) {
  return decisionWaitingStateBinding(context) || {};
}

function waitingArgumentsForDecision(row, context, state, now, extra = {}) {
  return {
    projectId: row.project_id,
    missionId: row.mission_id,
    planId: row.plan_id,
    taskId: row.task_id,
    runId: context.kind === PROVIDER_RATE_LIMIT_EXHAUSTED_KIND
      ? state.runId : row.run_id,
    provider: state.provider,
    attempt: context.attempt,
    generation: context.generation,
    now,
    ...decisionWaitingBinding(context),
    ...extra
  };
}

export function providerRateLimitDecisionMatchesState(database, row, state, now) {
  if (!state?.provider) return false;
  const context = decisionContext(row);
  if (!context || context.provider !== state.provider) return false;
  if (decisionRateLimitRevision(row, context, state) !== state.revision) {
    return false;
  }
  if (context.kind === PROVIDER_RATE_LIMIT_EXHAUSTED_KIND) {
    if (context.runId !== state.runId
        || context.generation !== state.generation) return false;
    return Boolean(row.run_id) && row.run_id === state.runId
      && providerRateLimitRecoveryRunIsWaiting(
        database,
        waitingArgumentsForDecision(row, context, state, now)
      );
  }
  if (context.kind === PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND) {
    if (!Number.isSafeInteger(context.waitingStateSequence)
        || context.waitingStateSequence < 0) return false;
    return context.runId === row.run_id
      && providerRateLimitRecoveryRunIsWaiting(
        database,
        waitingArgumentsForDecision(row, context, state, now)
      );
  }
  return false;
}

export function providerRateLimitDecisions(database, state, now) {
  if (!state) {
    return { pending: [], effective: [], blocking: null, conflict: null };
  }
  const chain = providerRateLimitDispositionChain(database, state);
  if (chain.conflict) {
    return {
      pending: [], effective: [], blocking: null, conflict: chain.conflict
    };
  }
  if (state.status !== 'exhausted' || !chain.tip) {
    return { pending: [], effective: [], blocking: null, conflict: null };
  }
  const row = chain.tip;
  const context = decisionContext(row);
  const unexpired = row.expires_at === null
    || (Number.isFinite(Date.parse(now))
      && Date.parse(row.expires_at) > Date.parse(now));
  const approvedRetry = row.status === 'approved'
    && decisionResolution(row)?.action === 'retry';
  if (!unexpired || (row.status !== 'pending' && !approvedRetry)) {
    return { pending: [], effective: [], blocking: null, conflict: null };
  }
  const applicable = providerRateLimitDecisionMatchesState(
    database, row, state, now
  );
  const temporarilyBlocked = !applicable && context
    && providerRateLimitRecoveryRunIsWaiting(database, {
      ...waitingArgumentsForDecision(row, context, state, now),
      allowBlockedMission: true
    });
  if (row.status === 'pending' && (applicable || temporarilyBlocked)) {
    return {
      pending: [row], effective: [], blocking: row, conflict: null
    };
  }
  if (approvedRetry && applicable) {
    return {
      pending: [], effective: [row], blocking: null, conflict: null
    };
  }
  return {
    pending: [],
    effective: [],
    blocking: temporarilyBlocked && approvedRetry ? row : null,
    conflict: null
  };
}

export function providerRateLimitDecisionIsCurrent(database, row, provider, now) {
  const state = readProviderRateLimitState(database, provider);
  if (!state || state.status !== 'exhausted') return false;
  const chain = providerRateLimitDispositionChain(database, state);
  return !chain.conflict && chain.tip?.id === row.id
    && providerRateLimitDecisionMatchesState(database, row, state, now);
}
