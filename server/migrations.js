import { installDispatchSchema } from './dispatch-schema.js';
import { installWorktreeSchema } from './worktree-schema.js';
import { installBudgetSchema } from './budget-schema.js';

// Versioned SQLite migrations. Each migration is idempotent and records its
// completion in schema_migrations. Legacy databases are validated before the
// dependency backfill is committed.
const V10_AGENT_RUNS_DDL = `CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  task_id TEXT CHECK (task_id IS NULL OR length(trim(task_id)) > 0),
  plan_id TEXT CHECK (plan_id IS NULL OR length(trim(plan_id)) > 0),
  agent_profile_id TEXT NOT NULL CHECK (length(trim(agent_profile_id)) > 0),
  run_type TEXT NOT NULL CHECK (
    run_type IN ('planner', 'reviewer', 'execution', 'synthesis', 'integration', 'verification')
  ),
  attempt INTEGER NOT NULL CHECK (
    typeof(attempt) = 'integer' AND attempt >= 1 AND attempt <= 9007199254740991
  ),
  logical_run_key TEXT NOT NULL CHECK (
    length(trim(logical_run_key)) > 0 AND length(logical_run_key) <= 256
  ),
  provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
  executor_type TEXT NOT NULL CHECK (length(trim(executor_type)) > 0),
  model TEXT NOT NULL CHECK (length(trim(model)) > 0),
  reasoning_level TEXT CHECK (reasoning_level IS NULL OR length(trim(reasoning_level)) > 0),
  agent_profile_version INTEGER NOT NULL CHECK (
    typeof(agent_profile_version) = 'integer'
    AND agent_profile_version >= 1
    AND agent_profile_version <= 9007199254740991
  ),
  profile_snapshot_json TEXT NOT NULL CHECK (
    CASE
      WHEN json_valid(profile_snapshot_json) THEN
        json_type(profile_snapshot_json) = 'object'
        AND length(CAST(profile_snapshot_json AS BLOB)) <= 65536
      ELSE 0
    END
  ),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (
    state IN (
      'pending', 'dispatching', 'running', 'waiting_input', 'blocked',
      'completed', 'failed', 'cancelled'
    )
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (
    typeof(version) = 'integer' AND version >= 1 AND version <= 9007199254740991
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  started_at TEXT CHECK (started_at IS NULL OR length(trim(started_at)) > 0),
  ended_at TEXT CHECK (ended_at IS NULL OR length(trim(ended_at)) > 0),
  last_heartbeat_at TEXT CHECK (
    last_heartbeat_at IS NULL OR length(trim(last_heartbeat_at)) > 0
  ),
  exit_code INTEGER CHECK (
    exit_code IS NULL
    OR (
      typeof(exit_code) = 'integer'
      AND exit_code BETWEEN -9007199254740991 AND 9007199254740991
    )
  ),
  failure_code TEXT CHECK (failure_code IS NULL OR length(trim(failure_code)) > 0),
  failure_summary TEXT CHECK (
    failure_summary IS NULL OR length(trim(failure_summary)) > 0
  ),
  executor_session_id TEXT CHECK (
    executor_session_id IS NULL OR length(trim(executor_session_id)) > 0
  ),
  process_id INTEGER CHECK (
    process_id IS NULL
    OR (
      typeof(process_id) = 'integer'
      AND process_id >= 1
      AND process_id <= 9007199254740991
    )
  ),
  worker_id TEXT CHECK (worker_id IS NULL OR length(trim(worker_id)) > 0),
  lease_owner TEXT CHECK (lease_owner IS NULL OR length(trim(lease_owner)) > 0),
  lease_expires_at TEXT CHECK (
    lease_expires_at IS NULL OR length(trim(lease_expires_at)) > 0
  ),
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(lease_generation) = 'integer'
    AND lease_generation >= 0
    AND lease_generation <= 9007199254740991
  ),
  workspace_mode TEXT NOT NULL CHECK (
    workspace_mode IN ('read_only', 'write', 'integration')
  ),
  worktree_path TEXT CHECK (worktree_path IS NULL OR length(trim(worktree_path)) > 0),
  branch TEXT CHECK (branch IS NULL OR length(trim(branch)) > 0),
  base_commit TEXT CHECK (base_commit IS NULL OR length(trim(base_commit)) > 0),
  head_commit TEXT CHECK (head_commit IS NULL OR length(trim(head_commit)) > 0),
  workspace_summary_json TEXT NOT NULL DEFAULT '{}' CHECK (
    CASE
      WHEN json_valid(workspace_summary_json) THEN
        json_type(workspace_summary_json) = 'object'
        AND length(CAST(workspace_summary_json AS BLOB)) <= 65536
      ELSE 0
    END
  ),
  execution_log_ref TEXT CHECK (
    execution_log_ref IS NULL OR length(trim(execution_log_ref)) > 0
  ),
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, agent_profile_id)
    REFERENCES agent_profiles(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, task_id)
    REFERENCES tasks(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, plan_id)
    REFERENCES mission_plans(project_id, mission_id, id) ON DELETE RESTRICT,
  UNIQUE (project_id, mission_id, id),
  UNIQUE (mission_id, logical_run_key, attempt),
  CHECK (
    (state = 'pending' AND started_at IS NULL)
    OR state <> 'pending'
  ),
  CHECK (
    state NOT IN ('running', 'waiting_input', 'completed')
    OR started_at IS NOT NULL
  ),
  CHECK (
    (state IN ('completed', 'failed', 'cancelled') AND ended_at IS NOT NULL)
    OR (
      state NOT IN ('completed', 'failed', 'cancelled')
      AND ended_at IS NULL
    )
  ),
  CHECK (
    state NOT IN ('completed', 'failed', 'cancelled')
    OR (lease_owner IS NULL AND lease_expires_at IS NULL)
  ),
  CHECK (
    (lease_owner IS NULL AND lease_expires_at IS NULL)
    OR (
      lease_owner IS NOT NULL
      AND lease_expires_at IS NOT NULL
      AND lease_generation >= 1
    )
  ),
  CHECK (
    state <> 'completed'
    OR (failure_code IS NULL AND failure_summary IS NULL)
  ),
  CHECK (state <> 'failed' OR failure_code IS NOT NULL),
  CHECK (
    state IN ('completed', 'failed', 'cancelled')
    OR exit_code IS NULL
  ),
  CHECK (branch IS NULL OR worktree_path IS NOT NULL),
  CHECK (head_commit IS NULL OR worktree_path IS NOT NULL),
  CHECK (worktree_path IS NULL OR base_commit IS NOT NULL),
  CHECK (
    workspace_mode NOT IN ('write', 'integration')
    OR worktree_path IS NULL
    OR branch IS NOT NULL
  )
) WITHOUT ROWID`;

const V10_RUN_EVENTS_DDL = `CREATE TABLE IF NOT EXISTS run_events (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  run_id TEXT CHECK (run_id IS NULL OR length(trim(run_id)) > 0),
  runtime_agent_id TEXT CHECK (
    runtime_agent_id IS NULL OR length(trim(runtime_agent_id)) > 0
  ),
  type TEXT NOT NULL CHECK (
    length(trim(type)) > 0 AND length(type) <= 128
  ),
  sequence INTEGER NOT NULL CHECK (
    typeof(sequence) = 'integer' AND sequence >= 1 AND sequence <= 9007199254740991
  ),
  source TEXT NOT NULL CHECK (
    length(trim(source)) > 0 AND length(source) <= 64
  ),
  source_runtime TEXT CHECK (
    source_runtime IS NULL
    OR (length(trim(source_runtime)) > 0 AND length(source_runtime) <= 128)
  ),
  summary TEXT NOT NULL CHECK (
    length(trim(summary)) > 0 AND length(CAST(summary AS BLOB)) <= 4096
  ),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (
    CASE
      WHEN json_valid(payload_json) THEN
        json_type(payload_json) = 'object'
        AND length(CAST(payload_json AS BLOB)) <= 65536
      ELSE 0
    END
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  request_id TEXT CHECK (request_id IS NULL OR length(trim(request_id)) > 0),
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT,
  UNIQUE (mission_id, sequence)
) WITHOUT ROWID`;

const V10_ARTIFACTS_DDL = `CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  run_id TEXT CHECK (run_id IS NULL OR length(trim(run_id)) > 0),
  artifact_type TEXT NOT NULL CHECK (
    length(trim(artifact_type)) > 0 AND length(artifact_type) <= 64
  ),
  name TEXT NOT NULL CHECK (
    length(trim(name)) > 0 AND length(name) <= 256
  ),
  storage_kind TEXT NOT NULL DEFAULT 'relative_path' CHECK (
    storage_kind IN ('relative_path', 'opaque_ref')
  ),
  storage_ref TEXT NOT NULL CHECK (
    length(trim(storage_ref)) > 0
    AND instr(storage_ref, char(0)) = 0
    AND length(storage_ref) <= 2048
  ),
  checksum_algorithm TEXT NOT NULL DEFAULT 'sha256' CHECK (
    checksum_algorithm = 'sha256'
  ),
  checksum TEXT NOT NULL CHECK (
    typeof(checksum) = 'text' AND length(CAST(checksum AS BLOB)) = 64
    AND length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'
  ),
  size_bytes INTEGER NOT NULL CHECK (
    typeof(size_bytes) = 'integer'
    AND size_bytes >= 0
    AND size_bytes <= 9007199254740991
  ),
  mime_type TEXT CHECK (mime_type IS NULL OR length(trim(mime_type)) > 0),
  commit_id TEXT CHECK (commit_id IS NULL OR length(trim(commit_id)) > 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    CASE
      WHEN json_valid(metadata_json) THEN
        json_type(metadata_json) = 'object'
        AND length(CAST(metadata_json AS BLOB)) <= 65536
      ELSE 0
    END
  ),
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (
    verification_status IN ('pending', 'verified', 'failed')
  ),
  verification_result_json TEXT CHECK (
    verification_result_json IS NULL
    OR (
      CASE
        WHEN json_valid(verification_result_json) THEN
          json_type(verification_result_json) = 'object'
          AND length(CAST(verification_result_json AS BLOB)) <= 65536
        ELSE 0
      END
    )
  ),
  verified_at TEXT CHECK (verified_at IS NULL OR length(trim(verified_at)) > 0),
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT,
  CHECK (
    (verification_status = 'pending' AND verified_at IS NULL AND verification_result_json IS NULL)
    OR (
      verification_status IN ('verified', 'failed')
      AND verified_at IS NOT NULL
      AND verification_result_json IS NOT NULL
    )
  )
) WITHOUT ROWID`;

const V10_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_mission_state
  ON agent_runs(mission_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_mission_task
  ON agent_runs(mission_id, task_id)
  WHERE task_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_profile
  ON agent_runs(project_id, agent_profile_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_lease_expiry
  ON agent_runs(state, lease_expires_at)
  WHERE lease_expires_at IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_worktree_path
  ON agent_runs(worktree_path)
  WHERE worktree_path IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_branch
  ON agent_runs(branch)
  WHERE branch IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_plan
  ON agent_runs(project_id, mission_id, plan_id)
  WHERE plan_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_run_events_run_sequence
  ON run_events(run_id, sequence)
  WHERE run_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_run_events_mission_type_sequence
  ON run_events(mission_id, type, sequence)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_mission_created
  ON artifacts(mission_id, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_run_created
  ON artifacts(run_id, created_at, id)
  WHERE run_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_mission_type_created
  ON artifacts(mission_id, artifact_type, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_verification
  ON artifacts(mission_id, verification_status, created_at)`
];

const V10_AGENT_RUN_TRIGGER_DDL = [
  `CREATE TRIGGER IF NOT EXISTS agent_runs_v10_no_replace_insert
BEFORE INSERT ON agent_runs
WHEN NEW.id IS NULL
  OR length(trim(NEW.id)) = 0
  OR EXISTS (
    SELECT 1 FROM agent_runs
    WHERE id = NEW.id
       OR (
         mission_id = NEW.mission_id
         AND logical_run_key = NEW.logical_run_key
         AND attempt = NEW.attempt
       )
       OR (NEW.worktree_path IS NOT NULL AND worktree_path = NEW.worktree_path)
       OR (NEW.branch IS NOT NULL AND branch = NEW.branch)
  )
BEGIN
  SELECT RAISE(ABORT, 'agent run identity or workspace already exists');
END`,
  `CREATE TRIGGER IF NOT EXISTS agent_runs_v10_identity_insert
BEFORE INSERT ON agent_runs
WHEN (
  NEW.run_type = 'execution' AND (
    NEW.task_id IS NULL
    OR NEW.plan_id IS NULL
    OR NEW.logical_run_key <> ('workstream:' || NEW.task_id)
    OR NOT EXISTS (
      SELECT 1
      FROM tasks t
      JOIN mission_plans p
        ON p.id = t.source_plan_id
       AND p.project_id = t.project_id
       AND p.mission_id = t.mission_id
      WHERE t.id = NEW.task_id
        AND t.project_id = NEW.project_id
        AND t.mission_id = NEW.mission_id
        AND t.mission_id IS NOT NULL
        AND t.source_plan_id = NEW.plan_id
        AND p.status = 'approved'
    )
  )
) OR (
  NEW.run_type <> 'execution' AND (
    substr(NEW.logical_run_key, 1, length(NEW.run_type) + 1)
      <> (NEW.run_type || ':')
    OR length(trim(substr(NEW.logical_run_key, length(NEW.run_type) + 2))) = 0
    OR (
      NEW.task_id IS NOT NULL AND (
        NEW.plan_id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM tasks t
          WHERE t.id = NEW.task_id
            AND t.project_id = NEW.project_id
            AND t.mission_id = NEW.mission_id
            AND t.source_plan_id = NEW.plan_id
        )
      )
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'agent run type, logical identity, task, or plan is invalid');
END`,
  `CREATE TRIGGER IF NOT EXISTS agent_runs_v10_profile_snapshot_insert
BEFORE INSERT ON agent_runs
WHEN NEW.profile_snapshot_json IS NULL
  OR (
    CASE
      WHEN json_valid(NEW.profile_snapshot_json)
        AND json_type(NEW.profile_snapshot_json) = 'object'
      THEN
        CASE
          WHEN EXISTS (
              SELECT 1 FROM json_tree(NEW.profile_snapshot_json)
              WHERE key IS NOT NULL GROUP BY parent, key HAVING count(*) > 1
            )
            OR json_type(NEW.profile_snapshot_json, '$.snapshot_schema_version') IS NOT 'integer'
            OR json_extract(NEW.profile_snapshot_json, '$.snapshot_schema_version') < 1
            OR json_extract(NEW.profile_snapshot_json, '$.snapshot_schema_version') > 9007199254740991
            OR json_type(NEW.profile_snapshot_json, '$.profile_id') IS NOT 'text'
            OR json_type(NEW.profile_snapshot_json, '$.profile_version') IS NOT 'integer'
            OR json_extract(NEW.profile_snapshot_json, '$.profile_version') IS NOT NEW.agent_profile_version
            OR json_extract(NEW.profile_snapshot_json, '$.profile_id') IS NOT NEW.agent_profile_id
            OR json_type(NEW.profile_snapshot_json, '$.name') IS NOT 'text'
            OR length(trim(json_extract(NEW.profile_snapshot_json, '$.name'))) = 0
            OR json_type(NEW.profile_snapshot_json, '$.role') IS NOT 'text'
            OR length(trim(json_extract(NEW.profile_snapshot_json, '$.role'))) = 0
            OR json_type(NEW.profile_snapshot_json, '$.provider') IS NOT 'text'
            OR json_extract(NEW.profile_snapshot_json, '$.provider') IS NOT NEW.provider
            OR json_type(NEW.profile_snapshot_json, '$.executor_type') IS NOT 'text'
            OR json_extract(NEW.profile_snapshot_json, '$.executor_type') IS NOT NEW.executor_type
            OR json_type(NEW.profile_snapshot_json, '$.model') IS NOT 'text'
            OR json_extract(NEW.profile_snapshot_json, '$.model') IS NOT NEW.model
            OR (
              NEW.reasoning_level IS NULL
              AND json_type(NEW.profile_snapshot_json, '$.reasoning_level') IS NOT 'null'
            )
            OR (
              NEW.reasoning_level IS NOT NULL
              AND (
                json_type(NEW.profile_snapshot_json, '$.reasoning_level') IS NOT 'text'
                OR json_extract(NEW.profile_snapshot_json, '$.reasoning_level')
                  IS NOT NEW.reasoning_level
              )
            )
            OR json_type(NEW.profile_snapshot_json, '$.capabilities') IS NOT 'object'
            OR json_type(NEW.profile_snapshot_json, '$.permission_scope') IS NOT 'object'
            OR json_type(NEW.profile_snapshot_json, '$.budget') IS NOT 'object'
            OR NOT (
              COALESCE(json_type(NEW.profile_snapshot_json, '$.credential_ref'), 'null') = 'null'
              OR (
                json_type(NEW.profile_snapshot_json, '$.credential_ref') = 'text'
                AND (
                  json_extract(NEW.profile_snapshot_json, '$.credential_ref') GLOB 'env:*'
                  OR json_extract(NEW.profile_snapshot_json, '$.credential_ref') GLOB 'keychain:*'
                  OR json_extract(NEW.profile_snapshot_json, '$.credential_ref') GLOB 'secret:*'
                  OR json_extract(NEW.profile_snapshot_json, '$.credential_ref') GLOB 'vault:*'
                )
              )
            )
            OR NOT EXISTS (
              SELECT 1 FROM agent_profiles ap
              WHERE ap.id = NEW.agent_profile_id
                AND ap.project_id = NEW.project_id
                AND ap.version = NEW.agent_profile_version
                AND ap.provider = NEW.provider
                AND ap.executor_type = NEW.executor_type
                AND ap.model = NEW.model
                AND ap.reasoning_level IS NEW.reasoning_level
                AND ap.name IS json_extract(NEW.profile_snapshot_json, '$.name')
                AND ap.role IS json_extract(NEW.profile_snapshot_json, '$.role')
                AND ap.credential_ref IS json_extract(NEW.profile_snapshot_json, '$.credential_ref')
                AND NOT EXISTS (
                  -- Compare typed paths, preserving array order but ignoring object key order.
                  SELECT 1 FROM (
                    SELECT fullkey, type, atom, 1 AS delta FROM json_tree(json_object(
                      'capabilities', json(ap.capabilities_json),
                      'permission_scope', json(ap.permission_scope_json),
                      'budget', json(ap.budget_json)
                    ))
                    UNION ALL
                    SELECT fullkey, type, atom, -1 FROM json_tree(json_object(
                      'capabilities', NEW.profile_snapshot_json -> '$.capabilities',
                      'permission_scope', NEW.profile_snapshot_json -> '$.permission_scope',
                      'budget', NEW.profile_snapshot_json -> '$.budget'
                    ))
                  ) GROUP BY fullkey, type, atom HAVING sum(delta) <> 0
                )
            )
          THEN 1
          ELSE 0
        END
      ELSE 1
    END
  ) = 1
BEGIN
  SELECT RAISE(ABORT, 'agent run profile snapshot is invalid or inconsistent');
END`,
  `CREATE TRIGGER IF NOT EXISTS agent_runs_v10_identity_immutable_update
BEFORE UPDATE OF
  id, project_id, mission_id, task_id, plan_id, agent_profile_id, run_type,
  attempt, logical_run_key, provider, executor_type, model, reasoning_level,
  agent_profile_version, profile_snapshot_json, workspace_mode, created_at
ON agent_runs
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.plan_id IS NOT OLD.plan_id
  OR NEW.agent_profile_id IS NOT OLD.agent_profile_id
  OR NEW.run_type IS NOT OLD.run_type
  OR NEW.attempt IS NOT OLD.attempt
  OR NEW.logical_run_key IS NOT OLD.logical_run_key
  OR NEW.provider IS NOT OLD.provider
  OR NEW.executor_type IS NOT OLD.executor_type
  OR NEW.model IS NOT OLD.model
  OR NEW.reasoning_level IS NOT OLD.reasoning_level
  OR NEW.agent_profile_version IS NOT OLD.agent_profile_version
  OR NEW.profile_snapshot_json IS NOT OLD.profile_snapshot_json
  OR NEW.workspace_mode IS NOT OLD.workspace_mode
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'agent run identity, configuration, and creation time are immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS agent_runs_v10_workspace_identity_immutable_update
BEFORE UPDATE OF worktree_path, branch, base_commit, head_commit ON agent_runs
WHEN (OLD.worktree_path IS NOT NULL AND NEW.worktree_path IS NOT OLD.worktree_path)
  OR (OLD.branch IS NOT NULL AND NEW.branch IS NOT OLD.branch)
  OR (OLD.base_commit IS NOT NULL AND NEW.base_commit IS NOT OLD.base_commit)
  OR (OLD.head_commit IS NOT NULL AND NEW.head_commit IS NOT OLD.head_commit)
  OR EXISTS (
    SELECT 1 FROM agent_runs
    WHERE id <> OLD.id AND (worktree_path = NEW.worktree_path OR branch = NEW.branch)
  )
BEGIN
  SELECT RAISE(ABORT, 'agent run workspace identity is immutable once assigned');
END`,
  `CREATE TRIGGER IF NOT EXISTS agent_runs_v10_no_delete
BEFORE DELETE ON agent_runs
BEGIN
  SELECT RAISE(ABORT, 'agent runs cannot be deleted');
END`
];

const V10_RUN_EVENT_TRIGGER_DDL = [
  `CREATE TRIGGER IF NOT EXISTS run_events_v10_no_replace_insert
BEFORE INSERT ON run_events
WHEN NEW.id IS NULL
  OR length(trim(NEW.id)) = 0
  OR EXISTS (
    SELECT 1 FROM run_events
    WHERE id = NEW.id
       OR (mission_id = NEW.mission_id AND sequence = NEW.sequence)
  )
BEGIN
  SELECT RAISE(ABORT, 'run event identity or mission sequence already exists');
END`,
  `CREATE TRIGGER IF NOT EXISTS run_events_v10_runtime_relation_insert
BEFORE INSERT ON run_events
WHEN NEW.runtime_agent_id IS NOT NULL AND NEW.run_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'runtime subagent events require a parent run');
END`,
  `CREATE TRIGGER IF NOT EXISTS run_events_v10_no_update
BEFORE UPDATE ON run_events
BEGIN
  SELECT RAISE(ABORT, 'run events are append-only');
END`,
  `CREATE TRIGGER IF NOT EXISTS run_events_v10_no_delete
BEFORE DELETE ON run_events
BEGIN
  SELECT RAISE(ABORT, 'run events are append-only');
END`
];

const V10_ARTIFACT_TRIGGER_DDL = [
  `CREATE TRIGGER IF NOT EXISTS artifacts_v10_no_replace_insert
BEFORE INSERT ON artifacts
WHEN NEW.id IS NULL
  OR length(trim(NEW.id)) = 0
  OR EXISTS (SELECT 1 FROM artifacts WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'artifact identity already exists');
END`,
  `CREATE TRIGGER IF NOT EXISTS artifacts_v10_storage_ref_insert
BEFORE INSERT ON artifacts
WHEN NEW.storage_kind = 'relative_path' AND (
  instr(NEW.storage_ref, char(0)) > 0
  OR substr(replace(NEW.storage_ref, char(92), '/'), 1, 1) = '/'
  OR substr(replace(NEW.storage_ref, char(92), '/'), 2, 1) = ':'
  OR replace(NEW.storage_ref, char(92), '/') = '..'
  OR replace(NEW.storage_ref, char(92), '/') LIKE '../%'
  OR replace(NEW.storage_ref, char(92), '/') LIKE '%/../%'
  OR replace(NEW.storage_ref, char(92), '/') LIKE '%/..'
)
BEGIN
  SELECT RAISE(ABORT, 'artifact relative path escapes the managed storage root');
END`,
  `CREATE TRIGGER IF NOT EXISTS artifacts_v10_content_immutable_update
BEFORE UPDATE OF
  id, project_id, mission_id, run_id, artifact_type, name, storage_kind,
  storage_ref, checksum_algorithm, checksum, size_bytes, mime_type, commit_id,
  metadata_json, created_by, created_at
ON artifacts
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.artifact_type IS NOT OLD.artifact_type
  OR NEW.name IS NOT OLD.name
  OR NEW.storage_kind IS NOT OLD.storage_kind
  OR NEW.storage_ref IS NOT OLD.storage_ref
  OR NEW.checksum_algorithm IS NOT OLD.checksum_algorithm
  OR NEW.checksum IS NOT OLD.checksum
  OR NEW.size_bytes IS NOT OLD.size_bytes
  OR NEW.mime_type IS NOT OLD.mime_type
  OR NEW.commit_id IS NOT OLD.commit_id
  OR NEW.metadata_json IS NOT OLD.metadata_json
  OR NEW.created_by IS NOT OLD.created_by
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'artifact content identity is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS artifacts_v10_no_delete
BEFORE DELETE ON artifacts
BEGIN
  SELECT RAISE(ABORT, 'artifacts cannot be deleted');
END`
];

const V10_HUMAN_DECISION_TRIGGER_DDL = [
  `CREATE TRIGGER IF NOT EXISTS human_decisions_v10_run_relation_insert
BEFORE INSERT ON human_decisions
WHEN EXISTS (SELECT 1 FROM human_decisions WHERE rowid = NEW.rowid AND run_id IS NOT NULL)
  OR (NEW.type = 'run_recovery' AND NEW.run_id IS NULL)
  OR (
    NEW.run_id IS NOT NULL AND (
      NEW.mission_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM agent_runs r
        WHERE r.id = NEW.run_id
          AND r.project_id = NEW.project_id
          AND r.mission_id = NEW.mission_id
          AND (NEW.type <> 'run_recovery' OR (
            (NEW.task_id IS NULL OR NEW.task_id IS r.task_id)
            AND (NEW.plan_id IS NULL OR NEW.plan_id IS r.plan_id)
          ))
      )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'human decision run relation is inconsistent');
END`,
  `CREATE TRIGGER IF NOT EXISTS human_decisions_v10_run_immutable_update
BEFORE UPDATE ON human_decisions
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.rowid IS NOT OLD.rowid
  OR (NEW.type = 'plan_approval' AND NEW.status = 'approved' AND EXISTS (
    SELECT 1 FROM human_decisions d WHERE d.plan_id = NEW.plan_id
      AND d.type = 'plan_approval' AND d.status = 'approved' AND d.id <> OLD.id
      AND d.run_id IS NOT NULL
  ))
BEGIN
  SELECT RAISE(ABORT, 'human decision run identity is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS human_decisions_v10_run_delete_guard
BEFORE DELETE ON human_decisions
WHEN OLD.run_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'human decisions linked to runs cannot be deleted');
END`
];

const V10_HUMAN_RUN_COLUMN_DDL = `ALTER TABLE human_decisions ADD COLUMN run_id TEXT
  REFERENCES agent_runs(id) ON DELETE RESTRICT
  CHECK (run_id IS NULL OR length(trim(run_id)) > 0)`;

const V10_HUMAN_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_human_decisions_run_status
  ON human_decisions(run_id, status)
  WHERE run_id IS NOT NULL`;

const V10_CORE_DDL = [
  V10_AGENT_RUNS_DDL,
  V10_RUN_EVENTS_DDL,
  V10_ARTIFACTS_DDL,
  ...V10_INDEX_DDL,
  ...V10_AGENT_RUN_TRIGGER_DDL,
  ...V10_RUN_EVENT_TRIGGER_DDL,
  ...V10_ARTIFACT_TRIGGER_DDL
].join(';\n\n');

const V10_HUMAN_POST_COLUMN_DDL = [
  V10_HUMAN_INDEX_DDL,
  ...V10_HUMAN_DECISION_TRIGGER_DDL
].join(';\n\n');

const V10_EXPECTED_OBJECTS = [
  { type: 'table', name: 'agent_runs', table: 'agent_runs', sql: V10_AGENT_RUNS_DDL },
  { type: 'table', name: 'run_events', table: 'run_events', sql: V10_RUN_EVENTS_DDL },
  { type: 'table', name: 'artifacts', table: 'artifacts', sql: V10_ARTIFACTS_DDL },
  ...V10_INDEX_DDL.map((sql) => ({
    type: 'index',
    name: /INDEX IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)?.[1],
    table: /ON\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)?.[1],
    sql
  })),
  {
    type: 'index',
    name: 'idx_human_decisions_run_status',
    table: 'human_decisions',
    sql: V10_HUMAN_INDEX_DDL
  },
  ...[...V10_AGENT_RUN_TRIGGER_DDL, ...V10_RUN_EVENT_TRIGGER_DDL, ...V10_ARTIFACT_TRIGGER_DDL]
    .map((sql) => ({
      type: 'trigger',
      name: /TRIGGER IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)?.[1],
      table: /(?:\r?\n|^)(?:BEFORE|AFTER)\s+(?:INSERT|UPDATE|DELETE)(?:\s+OF[\s\S]*?)?\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)?.[1],
      sql
    })),
  ...V10_HUMAN_DECISION_TRIGGER_DDL.map((sql) => ({
    type: 'trigger',
    name: /TRIGGER IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)?.[1],
    table: /(?:\r?\n|^)(?:BEFORE|AFTER)\s+(?:INSERT|UPDATE|DELETE)(?:\s+OF[\s\S]*?)?\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(sql)?.[1],
    sql
  }))
];
if (V10_EXPECTED_OBJECTS.some((object) => !object.name || !object.table)) {
  throw new Error('Migration 10 internal object metadata is incomplete');
}

function normalizeSchemaSql(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/;$/, '')
    .replace(/\s+IF NOT EXISTS\b/i, '');
}

function validateExistingV10Objects(db, { requireAll = false } = {}) {
  for (const expected of V10_EXPECTED_OBJECTS) {
    const rows = db.prepare(`
      SELECT type, name, tbl_name, sql
      FROM sqlite_master
      WHERE name = ? COLLATE NOCASE
    `).all(expected.name);
    if (!rows.length) {
      if (requireAll) throw new Error('数据库迁移 10 后置校验失败：缺少 ' + expected.name);
      continue;
    }
    const row = rows[0];
    if (
      rows.length !== 1
      || row.type !== expected.type
      || row.tbl_name !== expected.table
      || normalizeSchemaSql(row.sql) !== normalizeSchemaSql(expected.sql)
    ) {
      throw new Error(
        `数据库迁移 10 前置校验失败：${expected.type} ${expected.name} 已存在但类型或结构与预期不兼容`
      );
    }
  }
}

function validateHumanDecisionRunColumn(db, { requireForeignKeys = true } = {}) {
  const columns = db.prepare('PRAGMA table_info(human_decisions)').all();
  const column = columns.find((item) => item.name === 'run_id');
  if (!column) return false;
  if (column.type !== 'TEXT' || Number(column.notnull) !== 0 || column.dflt_value !== null) {
    throw new Error('数据库迁移 10 前置校验失败：human_decisions.run_id 类型或可空语义不兼容');
  }
  const tableSql = db.prepare(`
    SELECT sql FROM sqlite_master
    WHERE type = 'table' AND name = 'human_decisions'
  `).get()?.sql;
  const requiredDefinition = 'run_id TEXT REFERENCES agent_runs(id) ON DELETE RESTRICT CHECK (run_id IS NULL OR length(trim(run_id)) > 0)';
  if (!normalizeSchemaSql(tableSql).includes(requiredDefinition)) {
    throw new Error('数据库迁移 10 前置校验失败：human_decisions.run_id 的非空 CHECK 约束不兼容');
  }
  if (requireForeignKeys) {
    const foreignKeys = db.prepare('PRAGMA foreign_key_list(human_decisions)').all()
      .filter((item) => item.from === 'run_id');
    if (
      foreignKeys.length !== 1
      || foreignKeys[0].table !== 'agent_runs'
      || foreignKeys[0].to !== 'id'
      || foreignKeys[0].on_delete !== 'RESTRICT'
    ) {
      throw new Error('数据库迁移 10 前置校验失败：human_decisions.run_id 外键不兼容');
    }
  }
  return true;
}

export function runMigrations(db, { through = 11 } = {}) {
  if (![11, 12, 13].includes(through)) {
    throw new Error(`不支持的目标 Schema 版本：${through}`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((row) => Number(row.version)));
  const mark = (version) => db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());

  if (!applied.has(1)) {
    // Version 1 is the schema shipped before migrations were introduced.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_task_events_task_at ON task_events(task_id, at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_project_state ON tasks(project_prefix, state);
      CREATE INDEX IF NOT EXISTS idx_peer_asks_recipient_status ON peer_asks(recipient_id, status);
    `);
    mark(1);
  }
  if (!applied.has(2)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        position INTEGER NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done', 'skipped')),
        started_at TEXT,
        completed_at TEXT,
        completed_by TEXT,
        result TEXT,
        UNIQUE(task_id, position)
      );
      CREATE TABLE IF NOT EXISTS task_goals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        metric TEXT NOT NULL,
        target_value TEXT NOT NULL,
        target_at TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'met', 'missed', 'cancelled')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    mark(2);
  }
  if (!applied.has(3)) {
    // Create the target table before inspecting legacy rows. This keeps the
    // migration runnable on databases that only have the compatibility column.
    db.exec(`CREATE TABLE IF NOT EXISTS task_dependencies (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      blocked_by_task_id TEXT NOT NULL REFERENCES tasks(id),
      condition TEXT NOT NULL DEFAULT 'done',
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE(task_id, blocked_by_task_id)
    )`);
    const rows = db.prepare(`SELECT t.id, t.project_prefix, t.project_number, t.state, t.blocked_by, d.id AS dependency_id
      FROM tasks t LEFT JOIN task_dependencies d ON d.task_id = t.id`).all();
    const byTicket = new Map(rows.map((row) => [`${row.project_prefix}-${row.project_number}`, row]));
    const errors = [];
    for (const row of rows) {
      if (!row.blocked_by) continue;
      const target = byTicket.get(String(row.blocked_by));
      const ticket = `${row.project_prefix}-${row.project_number}`;
      if (!target) errors.push(`${ticket}: orphan dependency ${row.blocked_by}`);
      else if (target.id === row.id) errors.push(`${ticket}: self dependency`);
    }
    const visit = (row, stack = new Set()) => {
      if (!row?.blocked_by) return;
      const ticket = `${row.project_prefix}-${row.project_number}`;
      if (stack.has(ticket)) { errors.push(`${ticket}: dependency cycle`); return; }
      const next = byTicket.get(String(row.blocked_by));
      if (next) visit(next, new Set([...stack, ticket]));
    };
    for (const row of rows) visit(row);
    if (errors.length) throw new Error(`数据库迁移 3 失败：${errors.join('; ')}`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const insert = db.prepare(`INSERT OR IGNORE INTO task_dependencies
        (id, task_id, blocked_by_task_id, condition, created_at, resolved_at) VALUES (?, ?, ?, 'done', ?, ?)`);
      for (const row of rows) {
        if (!row.blocked_by) continue;
        const target = byTicket.get(String(row.blocked_by));
        insert.run(`dep_${row.id}`, row.id, target.id, new Date().toISOString(), ['done', 'closed'].includes(target.state) ? new Date().toISOString() : null);
      }
      mark(3);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (!applied.has(4)) {
    const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
    const additions = [
      ['lease_owner', 'TEXT'],
      ['lease_expires_at', 'TEXT'],
      ['lease_heartbeat_at', 'TEXT'],
      ['workspace', 'TEXT'],
      ['branch', 'TEXT']
    ];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [name, type] of additions) {
        if (!columns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_lease_expiry ON tasks(state, lease_expires_at)');
      mark(4);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (!applied.has(5)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const projectColumns = new Set(db.prepare('PRAGMA table_info(projects)').all().map((row) => row.name));
      const taskColumns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
      if (!projectColumns.has('archived_at')) db.exec('ALTER TABLE projects ADD COLUMN archived_at TEXT');
      if (!taskColumns.has('archived_at')) db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT');
      mark(5);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (!applied.has(6)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(idempotency_keys)').all().map((row) => row.name));
      if (!columns.has('request_hash')) db.exec('ALTER TABLE idempotency_keys ADD COLUMN request_hash TEXT');
      if (!columns.has('request_id')) db.exec('ALTER TABLE idempotency_keys ADD COLUMN request_id TEXT');
      mark(6);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(7)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
      if (!columns.has('lease_generation')) db.exec('ALTER TABLE tasks ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0 AND lease_generation <= 9007199254740991)');
      // Tasks without a lease remain at generation 0. Tasks with an active or
      // expired-but-unrecovered lease (lease_owner retained) already completed
      // one claim, so initialize their generation to 1 without changing state.
      db.exec('UPDATE tasks SET lease_generation = 1 WHERE lease_owner IS NOT NULL AND lease_generation = 0');
      mark(7);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(8)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const invalid = db.prepare(`
        SELECT id, project_prefix, project_number, lease_generation, typeof(lease_generation) AS storage_type
        FROM tasks
        WHERE typeof(lease_generation) <> 'integer'
           OR lease_generation < 0
           OR lease_generation > 9007199254740991
        ORDER BY id
        LIMIT 10
      `).all();
      if (invalid.length) {
        const details = invalid
          .map((row) => `${row.project_prefix}-${row.project_number} [${row.storage_type}: ${row.lease_generation}]`)
          .join(', ');
        throw new Error(`数据库迁移 8 失败：tasks 存在非法 lease_generation：${details}`);
      }
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS tasks_lease_generation_integer_insert
        BEFORE INSERT ON tasks
        WHEN typeof(NEW.lease_generation) <> 'integer'
        BEGIN
          SELECT RAISE(ABORT, 'lease_generation must be an integer');
        END;
        CREATE TRIGGER IF NOT EXISTS tasks_lease_generation_integer_update
        BEFORE UPDATE OF lease_generation ON tasks
        WHEN typeof(NEW.lease_generation) <> 'integer'
        BEGIN
          SELECT RAISE(ABORT, 'lease_generation must be an integer');
        END;
      `);
      mark(8);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(9)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const invalidProjects = db.prepare(`
        SELECT COALESCE(id, '<null>') AS id, COALESCE(prefix, '<null>') AS prefix
        FROM projects
        WHERE id IS NULL
           OR typeof(id) <> 'text'
           OR length(trim(id)) = 0
           OR prefix IS NULL
           OR typeof(prefix) <> 'text'
           OR length(trim(prefix)) = 0
        ORDER BY COALESCE(prefix, ''), COALESCE(id, '')
        LIMIT 10
      `).all();
      const invalidTasks = db.prepare(`
        SELECT
          COALESCE(t.id, '<null>') AS id,
          COALESCE(t.project_id, '<null>') AS project_id,
          COALESCE(t.project_prefix, '<null>') AS project_prefix,
          COALESCE(p.prefix, '<missing>') AS expected_prefix
        FROM tasks t
        LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id IS NULL
           OR typeof(t.id) <> 'text'
           OR length(trim(t.id)) = 0
           OR t.project_id IS NULL
           OR typeof(t.project_id) <> 'text'
           OR length(trim(t.project_id)) = 0
           OR t.project_prefix IS NULL
           OR typeof(t.project_prefix) <> 'text'
           OR length(trim(t.project_prefix)) = 0
           OR p.id IS NULL
           OR p.prefix IS NULL
           OR p.prefix IS NOT t.project_prefix
        ORDER BY COALESCE(t.project_prefix, ''), COALESCE(t.project_number, 0), COALESCE(t.id, '')
        LIMIT 10
      `).all();
      const hasTaskDependencies = Boolean(db.prepare(`
        SELECT 1 AS found
        FROM sqlite_master
        WHERE type = 'table' AND name = 'task_dependencies'
      `).get());
      const problems = [];
      if (invalidProjects.length) {
        problems.push(`非法 Project 身份：${invalidProjects.map((row) => `${row.id}/${row.prefix}`).join(', ')}`);
      }
      if (invalidTasks.length) {
        problems.push(`Task Project 归属不一致：${invalidTasks
          .map((row) => `${row.id} project_id=${row.project_id} project_prefix=${row.project_prefix} expected=${row.expected_prefix}`)
          .join(', ')}`);
      }
      if (!hasTaskDependencies) problems.push('缺少 Migration 3 应创建的 task_dependencies 表');
      if (problems.length) throw new Error(`数据库迁移 9 失败：${problems.join('; ')}`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS project_charters (
          id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT
            CHECK (length(trim(project_id)) > 0),
          version INTEGER NOT NULL
            CHECK (typeof(version) = 'integer' AND version >= 1 AND version <= 9007199254740991),
          schema_version INTEGER NOT NULL
            CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1 AND schema_version <= 9007199254740991),
          charter_json TEXT NOT NULL
            CHECK (CASE WHEN json_valid(charter_json) THEN json_type(charter_json) = 'object' ELSE 0 END),
          charter_hash TEXT NOT NULL
            CHECK (length(charter_hash) = 64 AND charter_hash NOT GLOB '*[^0-9a-f]*'),
          created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
          created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
          UNIQUE (project_id, version)
        );

        CREATE TABLE IF NOT EXISTS agent_profiles (
          id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT
            CHECK (length(trim(project_id)) > 0),
          name TEXT NOT NULL CHECK (length(trim(name)) > 0),
          role TEXT NOT NULL CHECK (length(trim(role)) > 0),
          provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
          executor_type TEXT NOT NULL CHECK (length(trim(executor_type)) > 0),
          model TEXT NOT NULL CHECK (length(trim(model)) > 0),
          reasoning_level TEXT CHECK (reasoning_level IS NULL OR length(trim(reasoning_level)) > 0),
          capabilities_json TEXT NOT NULL DEFAULT '{}'
            CHECK (CASE WHEN json_valid(capabilities_json) THEN json_type(capabilities_json) = 'object' ELSE 0 END),
          permission_scope_json TEXT NOT NULL DEFAULT '{}'
            CHECK (CASE WHEN json_valid(permission_scope_json) THEN json_type(permission_scope_json) = 'object' ELSE 0 END),
          budget_json TEXT NOT NULL DEFAULT '{}'
            CHECK (CASE WHEN json_valid(budget_json) THEN json_type(budget_json) = 'object' ELSE 0 END),
          credential_ref TEXT CHECK (credential_ref IS NULL OR length(trim(credential_ref)) > 0),
          version INTEGER NOT NULL DEFAULT 1
            CHECK (typeof(version) = 'integer' AND version >= 1 AND version <= 9007199254740991),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'archived')),
          created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
          updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
          UNIQUE (project_id, name),
          UNIQUE (project_id, id)
        );

        CREATE TABLE IF NOT EXISTS missions (
          id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT
            CHECK (length(trim(project_id)) > 0),
          charter_version INTEGER NOT NULL
            CHECK (typeof(charter_version) = 'integer' AND charter_version >= 1 AND charter_version <= 9007199254740991),
          goal TEXT NOT NULL CHECK (length(trim(goal)) > 0),
          state TEXT NOT NULL DEFAULT 'draft' CHECK (
            state IN (
              'draft', 'planning', 'awaiting_plan_approval', 'running', 'blocked',
              'synthesizing', 'awaiting_review', 'completed', 'failed', 'cancelled', 'rejected'
            )
          ),
          workspace_root TEXT NOT NULL CHECK (length(trim(workspace_root)) > 0),
          base_commit TEXT CHECK (base_commit IS NULL OR length(trim(base_commit)) > 0),
          lead_agent_id TEXT CHECK (lead_agent_id IS NULL OR length(trim(lead_agent_id)) > 0),
          concurrency_limit INTEGER NOT NULL DEFAULT 1
            CHECK (typeof(concurrency_limit) = 'integer' AND concurrency_limit BETWEEN 1 AND 3),
          budget_json TEXT NOT NULL DEFAULT '{}'
            CHECK (CASE WHEN json_valid(budget_json) THEN json_type(budget_json) = 'object' ELSE 0 END),
          created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
          created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
          updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
          started_at TEXT CHECK (started_at IS NULL OR length(trim(started_at)) > 0),
          ended_at TEXT CHECK (ended_at IS NULL OR length(trim(ended_at)) > 0),
          FOREIGN KEY (project_id, charter_version)
            REFERENCES project_charters(project_id, version) ON DELETE RESTRICT,
          FOREIGN KEY (project_id, lead_agent_id)
            REFERENCES agent_profiles(project_id, id) ON DELETE RESTRICT,
          UNIQUE (project_id, id)
        );

        CREATE TABLE IF NOT EXISTS mission_plans (
          id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
          project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
          mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
          version INTEGER NOT NULL
            CHECK (typeof(version) = 'integer' AND version >= 1 AND version <= 9007199254740991),
          schema_version INTEGER NOT NULL
            CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1 AND schema_version <= 9007199254740991),
          plan_json TEXT NOT NULL
            CHECK (CASE WHEN json_valid(plan_json) THEN json_type(plan_json) = 'object' ELSE 0 END),
          plan_hash TEXT NOT NULL
            CHECK (length(plan_hash) = 64 AND plan_hash NOT GLOB '*[^0-9a-f]*'),
          status TEXT NOT NULL DEFAULT 'draft'
            CHECK (status IN ('draft', 'valid', 'invalid', 'approved', 'rejected', 'superseded')),
          validation_result_json TEXT
            CHECK (
              validation_result_json IS NULL
              OR (CASE WHEN json_valid(validation_result_json) THEN json_type(validation_result_json) = 'object' ELSE 0 END)
            ),
          validated_at TEXT CHECK (validated_at IS NULL OR length(trim(validated_at)) > 0),
          approval_decision_id TEXT
            CHECK (approval_decision_id IS NULL OR length(trim(approval_decision_id)) > 0),
          approved_by TEXT CHECK (approved_by IS NULL OR length(trim(approved_by)) > 0),
          approved_at TEXT CHECK (approved_at IS NULL OR length(trim(approved_at)) > 0),
          created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
          created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
          superseded_at TEXT CHECK (superseded_at IS NULL OR length(trim(superseded_at)) > 0),
          FOREIGN KEY (project_id, mission_id)
            REFERENCES missions(project_id, id) ON DELETE RESTRICT,
          UNIQUE (project_id, mission_id, id),
          UNIQUE (mission_id, version),
          UNIQUE (approval_decision_id),
          CHECK (
            (status = 'draft' AND validation_result_json IS NULL AND validated_at IS NULL)
            OR (status <> 'draft' AND validation_result_json IS NOT NULL AND validated_at IS NOT NULL)
          ),
          CHECK (
            (status IN ('approved', 'superseded') AND approval_decision_id IS NOT NULL
              AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
            OR (status NOT IN ('approved', 'superseded') AND approval_decision_id IS NULL
              AND approved_by IS NULL AND approved_at IS NULL)
          ),
          CHECK (
            (status = 'superseded' AND superseded_at IS NOT NULL)
            OR (status <> 'superseded' AND superseded_at IS NULL)
          )
        );
      `);

      const taskColumns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
      if (!taskColumns.has('mission_id')) {
        db.exec('ALTER TABLE tasks ADD COLUMN mission_id TEXT REFERENCES missions(id) ON DELETE RESTRICT');
      }
      if (!taskColumns.has('workstream_key')) {
        db.exec('ALTER TABLE tasks ADD COLUMN workstream_key TEXT');
      }
      if (!taskColumns.has('source_plan_id')) {
        db.exec('ALTER TABLE tasks ADD COLUMN source_plan_id TEXT REFERENCES mission_plans(id) ON DELETE RESTRICT');
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS human_decisions (
          id TEXT NOT NULL PRIMARY KEY CHECK (length(trim(id)) > 0),
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT
            CHECK (length(trim(project_id)) > 0),
          mission_id TEXT CHECK (mission_id IS NULL OR length(trim(mission_id)) > 0),
          plan_id TEXT CHECK (plan_id IS NULL OR length(trim(plan_id)) > 0),
          task_id TEXT CHECK (task_id IS NULL OR length(trim(task_id)) > 0),
          related_peer_ask_id TEXT REFERENCES peer_asks(id) ON DELETE RESTRICT
            CHECK (related_peer_ask_id IS NULL OR length(trim(related_peer_ask_id)) > 0),
          type TEXT NOT NULL CHECK (
            type IN (
              'plan_approval', 'clarification', 'scope_conflict', 'budget_override',
              'permission_approval', 'run_recovery', 'synthesis_exception', 'final_acceptance'
            )
          ),
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
          title TEXT NOT NULL CHECK (length(trim(title)) > 0),
          question TEXT NOT NULL CHECK (length(trim(question)) > 0),
          context_json TEXT NOT NULL DEFAULT '{}'
            CHECK (CASE WHEN json_valid(context_json) THEN json_type(context_json) = 'object' ELSE 0 END),
          options_json TEXT NOT NULL DEFAULT '[]'
            CHECK (CASE WHEN json_valid(options_json) THEN json_type(options_json) = 'array' ELSE 0 END),
          risk_level TEXT CHECK (risk_level IS NULL OR risk_level IN ('low', 'medium', 'high', 'critical')),
          requested_by TEXT NOT NULL CHECK (length(trim(requested_by)) > 0),
          requested_at TEXT NOT NULL CHECK (length(trim(requested_at)) > 0),
          expires_at TEXT CHECK (expires_at IS NULL OR length(trim(expires_at)) > 0),
          resolution_json TEXT
            CHECK (
              resolution_json IS NULL
              OR (CASE WHEN json_valid(resolution_json) THEN json_type(resolution_json) = 'object' ELSE 0 END)
            ),
          resolved_by TEXT CHECK (resolved_by IS NULL OR length(trim(resolved_by)) > 0),
          resolved_at TEXT CHECK (resolved_at IS NULL OR length(trim(resolved_at)) > 0),
          FOREIGN KEY (project_id, mission_id)
            REFERENCES missions(project_id, id) ON DELETE RESTRICT,
          FOREIGN KEY (project_id, mission_id, plan_id)
            REFERENCES mission_plans(project_id, mission_id, id) ON DELETE RESTRICT,
          FOREIGN KEY (project_id, mission_id, task_id)
            REFERENCES tasks(project_id, mission_id, id) ON DELETE RESTRICT,
          CHECK (plan_id IS NULL OR mission_id IS NOT NULL),
          CHECK (task_id IS NULL OR mission_id IS NOT NULL),
          CHECK (type <> 'plan_approval' OR plan_id IS NOT NULL),
          CHECK (
            (status = 'pending' AND resolved_at IS NULL AND resolved_by IS NULL AND resolution_json IS NULL)
            OR (status IN ('approved', 'rejected') AND resolved_at IS NOT NULL
              AND resolved_by IS NOT NULL AND resolution_json IS NOT NULL)
            OR (status IN ('expired', 'cancelled') AND resolved_at IS NOT NULL)
          )
        );
      `);

      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_mission_scope
          ON tasks(project_id, mission_id, id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_source_plan_workstream
          ON tasks(source_plan_id, workstream_key)
          WHERE source_plan_id IS NOT NULL AND workstream_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_tasks_mission_state
          ON tasks(mission_id, state);
        CREATE INDEX IF NOT EXISTS idx_agent_profiles_project_status
          ON agent_profiles(project_id, status);
        CREATE INDEX IF NOT EXISTS idx_missions_project_state
          ON missions(project_id, state);
        CREATE INDEX IF NOT EXISTS idx_missions_state_updated
          ON missions(state, updated_at);
        CREATE INDEX IF NOT EXISTS idx_missions_project_lead
          ON missions(project_id, lead_agent_id);
        CREATE INDEX IF NOT EXISTS idx_mission_plans_mission_status
          ON mission_plans(mission_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_plans_one_approved
          ON mission_plans(mission_id)
          WHERE status = 'approved';
        CREATE INDEX IF NOT EXISTS idx_human_decisions_project_status
          ON human_decisions(project_id, status, requested_at);
        CREATE INDEX IF NOT EXISTS idx_human_decisions_mission_status
          ON human_decisions(mission_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_human_decisions_plan_approval_once
          ON human_decisions(plan_id)
          WHERE type = 'plan_approval' AND status = 'approved';
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_task_resolved
          ON task_dependencies(task_id, resolved_at);
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_blocker_resolved
          ON task_dependencies(blocked_by_task_id, resolved_at);
      `);

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS projects_v9_identity_insert
        BEFORE INSERT ON projects
        WHEN NEW.id IS NULL
          OR length(trim(NEW.id)) = 0
          OR NEW.prefix IS NULL
          OR length(trim(NEW.prefix)) = 0
          OR EXISTS (SELECT 1 FROM projects WHERE id = NEW.id OR prefix = NEW.prefix)
        BEGIN
          SELECT RAISE(ABORT, 'project identity is invalid or already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS projects_v9_identity_immutable_update
        BEFORE UPDATE OF id, prefix ON projects
        WHEN NEW.id IS NOT OLD.id OR NEW.prefix IS NOT OLD.prefix
        BEGIN
          SELECT RAISE(ABORT, 'project id and prefix are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS tasks_v9_identity_insert
        BEFORE INSERT ON tasks
        WHEN NEW.id IS NULL
          OR length(trim(NEW.id)) = 0
          OR NEW.project_id IS NULL
          OR length(trim(NEW.project_id)) = 0
          OR NEW.project_prefix IS NULL
          OR length(trim(NEW.project_prefix)) = 0
          OR NOT EXISTS (
            SELECT 1 FROM projects p
            WHERE p.id = NEW.project_id AND p.prefix = NEW.project_prefix
          )
          OR EXISTS (
            SELECT 1 FROM tasks t
            WHERE t.id = NEW.id
               OR (t.project_prefix = NEW.project_prefix AND t.project_number = NEW.project_number)
               OR (
                 NEW.source_plan_id IS NOT NULL
                 AND NEW.workstream_key IS NOT NULL
                 AND t.source_plan_id = NEW.source_plan_id
                 AND t.workstream_key = NEW.workstream_key
               )
          )
          OR ((NEW.mission_id IS NULL) <> (NEW.workstream_key IS NULL))
          OR ((NEW.mission_id IS NULL) <> (NEW.source_plan_id IS NULL))
          OR (
            NEW.mission_id IS NOT NULL AND (
              length(trim(NEW.workstream_key)) = 0
              OR length(trim(NEW.source_plan_id)) = 0
              OR NEW.blocked_by IS NOT NULL
              OR NOT EXISTS (
                SELECT 1 FROM mission_plans mp
                WHERE mp.id = NEW.source_plan_id
                  AND mp.project_id = NEW.project_id
                  AND mp.mission_id = NEW.mission_id
                  AND mp.status = 'approved'
              )
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'task identity, project scope, or mission-plan linkage is invalid');
        END;

        CREATE TRIGGER IF NOT EXISTS tasks_v9_immutable_update
        BEFORE UPDATE OF id, project_id, project_prefix, project_number,
          mission_id, workstream_key, source_plan_id, created_at ON tasks
        WHEN NEW.id IS NOT OLD.id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.project_prefix IS NOT OLD.project_prefix
          OR NEW.project_number IS NOT OLD.project_number
          OR NEW.mission_id IS NOT OLD.mission_id
          OR NEW.workstream_key IS NOT OLD.workstream_key
          OR NEW.source_plan_id IS NOT OLD.source_plan_id
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT, 'task identity and ownership fields are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS tasks_v9_mission_blocked_by_update
        BEFORE UPDATE OF blocked_by ON tasks
        WHEN NEW.mission_id IS NOT NULL AND NEW.blocked_by IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'mission tasks must not use blocked_by');
        END;

        CREATE TRIGGER IF NOT EXISTS peer_asks_v9_no_replace_insert
        BEFORE INSERT ON peer_asks
        WHEN NEW.id IS NULL
          OR length(trim(NEW.id)) = 0
          OR NEW.task_id IS NULL
          OR length(trim(NEW.task_id)) = 0
          OR EXISTS (SELECT 1 FROM peer_asks WHERE id = NEW.id)
        BEGIN
          SELECT RAISE(ABORT, 'peer ask identity is invalid or already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS peer_asks_v9_identity_immutable_update
        BEFORE UPDATE OF id, task_id, created_by, created_at ON peer_asks
        WHEN NEW.id IS NOT OLD.id
          OR NEW.task_id IS NOT OLD.task_id
          OR NEW.created_by IS NOT OLD.created_by
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT, 'peer ask identity and target are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS project_charters_v9_no_replace_insert
        BEFORE INSERT ON project_charters
        WHEN EXISTS (
          SELECT 1 FROM project_charters
          WHERE id = NEW.id OR (project_id = NEW.project_id AND version = NEW.version)
        )
        BEGIN
          SELECT RAISE(ABORT, 'project charter version already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS project_charters_v9_immutable_update
        BEFORE UPDATE ON project_charters
        WHEN NEW.id IS NOT OLD.id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.version IS NOT OLD.version
          OR NEW.schema_version IS NOT OLD.schema_version
          OR NEW.charter_json IS NOT OLD.charter_json
          OR NEW.charter_hash IS NOT OLD.charter_hash
          OR NEW.created_by IS NOT OLD.created_by
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT, 'project charter versions are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS project_charters_v9_no_delete
        BEFORE DELETE ON project_charters
        BEGIN
          SELECT RAISE(ABORT, 'project charter versions cannot be deleted');
        END;

        CREATE TRIGGER IF NOT EXISTS agent_profiles_v9_no_replace_insert
        BEFORE INSERT ON agent_profiles
        WHEN EXISTS (
          SELECT 1 FROM agent_profiles
          WHERE id = NEW.id OR (project_id = NEW.project_id AND name = NEW.name)
        )
        BEGIN
          SELECT RAISE(ABORT, 'agent profile identity already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS agent_profiles_v9_identity_immutable_update
        BEFORE UPDATE OF id, project_id, created_at ON agent_profiles
        WHEN NEW.id IS NOT OLD.id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT, 'agent profile identity and project are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS missions_v9_no_replace_insert
        BEFORE INSERT ON missions
        WHEN EXISTS (SELECT 1 FROM missions WHERE id = NEW.id)
        BEGIN
          SELECT RAISE(ABORT, 'mission already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS missions_v9_identity_immutable_update
        BEFORE UPDATE OF id, project_id, charter_version, created_by, created_at ON missions
        WHEN NEW.id IS NOT OLD.id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.charter_version IS NOT OLD.charter_version
          OR NEW.created_by IS NOT OLD.created_by
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT, 'mission identity, project, and charter version are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_no_replace_insert
        BEFORE INSERT ON mission_plans
        WHEN EXISTS (
          SELECT 1 FROM mission_plans
          WHERE id = NEW.id OR (mission_id = NEW.mission_id AND version = NEW.version)
        )
        BEGIN
          SELECT RAISE(ABORT, 'mission plan version already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_insert_unapproved
        BEFORE INSERT ON mission_plans
        WHEN NEW.status IN ('approved', 'superseded')
        BEGIN
          SELECT RAISE(ABORT, 'mission plans must be inserted unapproved');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_content_immutable_update
        BEFORE UPDATE OF id, project_id, mission_id, version, schema_version,
          plan_json, plan_hash, created_by, created_at ON mission_plans
        WHEN NEW.id IS NOT OLD.id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.mission_id IS NOT OLD.mission_id
          OR NEW.version IS NOT OLD.version
          OR NEW.schema_version IS NOT OLD.schema_version
          OR NEW.plan_json IS NOT OLD.plan_json
          OR NEW.plan_hash IS NOT OLD.plan_hash
          OR NEW.created_by IS NOT OLD.created_by
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT, 'mission plan identity and content are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_validation_immutable_update
        BEFORE UPDATE OF validation_result_json, validated_at ON mission_plans
        WHEN (OLD.validation_result_json IS NOT NULL OR OLD.validated_at IS NOT NULL)
          AND (
            NEW.validation_result_json IS NOT OLD.validation_result_json
            OR NEW.validated_at IS NOT OLD.validated_at
          )
        BEGIN
          SELECT RAISE(ABORT, 'mission plan validation result is immutable once recorded');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_history_guard
        BEFORE UPDATE ON mission_plans
        WHEN (
          OLD.status = 'superseded' AND (
            NEW.status IS NOT OLD.status
            OR NEW.superseded_at IS NOT OLD.superseded_at
            OR NEW.approval_decision_id IS NOT OLD.approval_decision_id
            OR NEW.approved_by IS NOT OLD.approved_by
            OR NEW.approved_at IS NOT OLD.approved_at
          )
        ) OR (
          OLD.status = 'approved' AND (
            NEW.status NOT IN ('approved', 'superseded')
            OR NEW.approval_decision_id IS NOT OLD.approval_decision_id
            OR NEW.approved_by IS NOT OLD.approved_by
            OR NEW.approved_at IS NOT OLD.approved_at
            OR (NEW.status = 'approved' AND NEW.superseded_at IS NOT OLD.superseded_at)
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'approved mission plan history cannot be rewritten');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_superseded_guard
        BEFORE UPDATE OF status ON mission_plans
        WHEN NEW.status = 'superseded' AND OLD.status <> 'approved'
        BEGIN
          SELECT RAISE(ABORT, 'only approved mission plans can be superseded');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_approval_guard
        BEFORE UPDATE OF status, approval_decision_id, approved_by, approved_at ON mission_plans
        WHEN NEW.status = 'approved' AND OLD.status <> 'approved' AND (
          OLD.status <> 'valid'
          OR NEW.approval_decision_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM human_decisions d
            WHERE d.id = NEW.approval_decision_id
              AND d.project_id = NEW.project_id
              AND d.mission_id = NEW.mission_id
              AND d.plan_id = NEW.id
              AND d.type = 'plan_approval'
              AND d.status = 'approved'
              AND d.resolved_by IS NEW.approved_by
              AND d.resolved_at IS NEW.approved_at
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'approved plan requires a matching plan approval decision');
        END;

        CREATE TRIGGER IF NOT EXISTS mission_plans_v9_delete_guard
        BEFORE DELETE ON mission_plans
        WHEN OLD.status IN ('approved', 'superseded')
          OR EXISTS (SELECT 1 FROM human_decisions d WHERE d.plan_id = OLD.id)
          OR EXISTS (SELECT 1 FROM tasks t WHERE t.source_plan_id = OLD.id)
        BEGIN
          SELECT RAISE(ABORT, 'mission plan history cannot be deleted');
        END;

        CREATE TRIGGER IF NOT EXISTS human_decisions_v9_no_replace_insert
        BEFORE INSERT ON human_decisions
        WHEN EXISTS (
          SELECT 1 FROM human_decisions
          WHERE id = NEW.id
             OR (
               NEW.type = 'plan_approval'
               AND NEW.status = 'approved'
               AND NEW.plan_id IS NOT NULL
               AND plan_id = NEW.plan_id
               AND type = 'plan_approval'
               AND status = 'approved'
             )
        )
        BEGIN
          SELECT RAISE(ABORT, 'human decision already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS human_decisions_v9_relations_insert
        BEFORE INSERT ON human_decisions
        WHEN (
          NEW.plan_id IS NOT NULL AND NEW.task_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM tasks t
            WHERE t.id = NEW.task_id
              AND t.project_id = NEW.project_id
              AND t.mission_id = NEW.mission_id
              AND t.source_plan_id = NEW.plan_id
          )
        ) OR (
          NEW.related_peer_ask_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM peer_asks a
            JOIN tasks t ON t.id = a.task_id
            WHERE a.id = NEW.related_peer_ask_id
              AND t.project_id = NEW.project_id
              AND (NEW.task_id IS NULL OR t.id = NEW.task_id)
              AND (NEW.mission_id IS NULL OR t.mission_id = NEW.mission_id)
          )
        )
        BEGIN
          SELECT RAISE(ABORT, 'human decision relations are inconsistent');
        END;

        CREATE TRIGGER IF NOT EXISTS human_decisions_v9_immutable_update
        BEFORE UPDATE ON human_decisions
        WHEN NEW.id IS NOT OLD.id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.mission_id IS NOT OLD.mission_id
          OR NEW.plan_id IS NOT OLD.plan_id
          OR NEW.task_id IS NOT OLD.task_id
          OR NEW.related_peer_ask_id IS NOT OLD.related_peer_ask_id
          OR NEW.type IS NOT OLD.type
          OR NEW.title IS NOT OLD.title
          OR NEW.question IS NOT OLD.question
          OR NEW.context_json IS NOT OLD.context_json
          OR NEW.options_json IS NOT OLD.options_json
          OR NEW.risk_level IS NOT OLD.risk_level
          OR NEW.requested_by IS NOT OLD.requested_by
          OR NEW.requested_at IS NOT OLD.requested_at
          OR NEW.expires_at IS NOT OLD.expires_at
          OR (
            OLD.status <> 'pending' AND (
              NEW.status IS NOT OLD.status
              OR NEW.resolution_json IS NOT OLD.resolution_json
              OR NEW.resolved_by IS NOT OLD.resolved_by
              OR NEW.resolved_at IS NOT OLD.resolved_at
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'human decision target or resolved history is immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS human_decisions_v9_delete_guard
        BEFORE DELETE ON human_decisions
        WHEN OLD.status <> 'pending'
          OR EXISTS (SELECT 1 FROM mission_plans p WHERE p.approval_decision_id = OLD.id)
        BEGIN
          SELECT RAISE(ABORT, 'resolved human decisions cannot be deleted');
        END;

        CREATE TRIGGER IF NOT EXISTS task_dependencies_v9_no_replace_insert
        BEFORE INSERT ON task_dependencies
        WHEN EXISTS (
          SELECT 1 FROM task_dependencies
          WHERE id = NEW.id
             OR (task_id = NEW.task_id AND blocked_by_task_id = NEW.blocked_by_task_id)
        )
        BEGIN
          SELECT RAISE(ABORT, 'task dependency already exists');
        END;

        CREATE TRIGGER IF NOT EXISTS task_dependencies_v9_mission_insert
        BEFORE INSERT ON task_dependencies
        WHEN NEW.id IS NULL
          OR length(trim(NEW.id)) = 0
          OR (
            (
              EXISTS (SELECT 1 FROM tasks t WHERE t.id = NEW.task_id AND t.mission_id IS NOT NULL)
              OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = NEW.blocked_by_task_id AND t.mission_id IS NOT NULL)
              OR EXISTS (SELECT 1 FROM schema_migrations WHERE version = 9)
            )
            AND NOT EXISTS (
              SELECT 1
              FROM tasks child
              JOIN tasks blocker ON blocker.id = NEW.blocked_by_task_id
              WHERE child.id = NEW.task_id
                AND child.mission_id IS NOT NULL
                AND blocker.mission_id = child.mission_id
                AND blocker.project_id = child.project_id
                AND blocker.source_plan_id = child.source_plan_id
                AND child.id <> blocker.id
                AND NEW.condition = 'done'
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'mission task dependencies must share project, mission, and source plan');
        END;

        CREATE TRIGGER IF NOT EXISTS task_dependencies_v9_immutable_update
        BEFORE UPDATE ON task_dependencies
        WHEN NEW.id IS NOT OLD.id
          OR NEW.task_id IS NOT OLD.task_id
          OR NEW.blocked_by_task_id IS NOT OLD.blocked_by_task_id
          OR NEW.condition IS NOT OLD.condition
          OR NEW.created_at IS NOT OLD.created_at
          OR (
            EXISTS (SELECT 1 FROM tasks t WHERE t.id = OLD.task_id AND t.mission_id IS NULL)
            AND NEW.resolved_at IS NOT OLD.resolved_at
          )
          OR (
            NEW.resolved_at IS NOT OLD.resolved_at
            AND (OLD.resolved_at IS NOT NULL OR NEW.resolved_at IS NULL)
          )
        BEGIN
          SELECT RAISE(ABORT, 'task dependency identity and resolution history are immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS task_dependencies_v9_no_delete
        BEFORE DELETE ON task_dependencies
        BEGIN
          SELECT RAISE(ABORT, 'task dependencies cannot be deleted');
        END;
      `);

      const requiredTables = [
        'project_charters',
        'agent_profiles',
        'missions',
        'mission_plans',
        'human_decisions',
        'task_dependencies'
      ];
      const presentTables = new Set(db.prepare(`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `).all().map((row) => row.name));
      const missingTables = requiredTables.filter((name) => !presentTables.has(name));
      const finalTaskColumns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
      const missingTaskColumns = ['mission_id', 'workstream_key', 'source_plan_id'].filter((name) => !finalTaskColumns.has(name));
      if (missingTables.length || missingTaskColumns.length) {
        throw new Error(`数据库迁移 9 后置校验失败：缺少表 [${missingTables.join(', ')}]，缺少 tasks 列 [${missingTaskColumns.join(', ')}]`);
      }
      mark(9);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(10)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const humanTable = db.prepare(`
        SELECT 1 AS found
        FROM sqlite_master
        WHERE type = 'table' AND name = 'human_decisions'
      `).get();
      if (!humanTable) {
        throw new Error('数据库迁移 10 前置校验失败：缺少 Migration 9 的 human_decisions 表');
      }
      validateExistingV10Objects(db);
      const hasHumanRunColumn = validateHumanDecisionRunColumn(db);

      db.exec(V10_CORE_DDL);
      if (!hasHumanRunColumn) db.exec(V10_HUMAN_RUN_COLUMN_DDL);
      db.exec(V10_HUMAN_POST_COLUMN_DDL);

      validateExistingV10Objects(db, { requireAll: true });
      if (!validateHumanDecisionRunColumn(db)) {
        throw new Error('数据库迁移 10 后置校验失败：缺少 human_decisions.run_id');
      }
      const integrityRows = db.prepare('PRAGMA integrity_check').all();
      if (integrityRows.length !== 1 || integrityRows[0].integrity_check !== 'ok') {
        throw new Error(
          `数据库迁移 10 后置校验失败：integrity_check = ${integrityRows.map((row) => row.integrity_check).join(', ')}`
        );
      }
      const foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (foreignKeyViolations.length) {
        const details = foreignKeyViolations
          .slice(0, 10)
          .map((row) => `${row.table}#${row.rowid}->${row.parent}`)
          .join(', ');
        throw new Error(`数据库迁移 10 后置校验失败：foreign_key_check 发现违规 ${details}`);
      }
      mark(10);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (!applied.has(11)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      installDispatchSchema(db);
      mark(11);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (through >= 12 && !applied.has(12)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      installWorktreeSchema(db);
      mark(12);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  if (through >= 13 && !applied.has(13)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      installBudgetSchema(db);
      mark(13);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  return db.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all();
}
