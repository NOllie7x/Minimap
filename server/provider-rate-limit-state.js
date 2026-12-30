export const PROVIDER_RATE_LIMIT_EVENT = 'scheduler.provider_rate_limit';
export const PROVIDER_RATE_LIMIT_EXHAUSTED_KIND = 'provider_rate_limit_exhausted';
export const PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND =
  'provider_rate_limit_reauthorization';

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
    WHERE type=? AND json_extract(payload_json,'$.provider')=?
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

function decisionContext(row) {
  return parseJsonObject(row.context_json);
}

function decisionResolution(row) {
  return parseJsonObject(row.resolution_json);
}

function rowTargetsProviderRun(database, row, provider) {
  if (!row.run_id || !row.mission_id) return false;
  return Boolean(database.prepare(`SELECT 1 AS found FROM agent_runs
    WHERE project_id=? AND mission_id=? AND id=? AND provider=?`).get(
    row.project_id, row.mission_id, row.run_id, provider
  ));
}

export function providerRateLimitDecisionMatchesState(database, row, state) {
  if (!state?.provider) return false;
  const context = decisionContext(row);
  if (!context || context.provider !== state.provider) return false;
  if (context.kind === PROVIDER_RATE_LIMIT_EXHAUSTED_KIND) {
    if (row.id !== state.decisionId) return false;
    if (context.runId !== state.runId
        || context.generation !== state.generation) return false;
    if (context.rateLimitRevision !== undefined
        && context.rateLimitRevision !== state.revision) return false;
    return Boolean(row.run_id) && row.run_id === state.runId;
  }
  if (context.kind === PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND) {
    return context.rateLimitRevision === state.revision
      && rowTargetsProviderRun(database, row, state.provider);
  }
  return false;
}

export function providerRateLimitDecisions(database, state) {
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
    if (!providerRateLimitDecisionMatchesState(database, row, state)) continue;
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

export function providerRateLimitDecisionIsCurrent(database, row, provider) {
  const state = readProviderRateLimitState(database, provider);
  if (!state || state.status !== 'exhausted') return false;
  return providerRateLimitDecisionMatchesState(database, row, state);
}
