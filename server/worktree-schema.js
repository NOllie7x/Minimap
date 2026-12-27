// Fixed Migration 12 definitions for Worktree Manager and independent integration.
// Migration 11 remains an immutable published snapshot in schema.sql.

const definitions = [
  `CREATE TABLE IF NOT EXISTS mission_git_bindings (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  repository_path TEXT NOT NULL CHECK (length(trim(repository_path)) > 0),
  repository_real_path TEXT NOT NULL CHECK (length(trim(repository_real_path)) > 0),
  repository_dev TEXT NOT NULL,
  repository_ino TEXT NOT NULL,
  repository_birthtime_ns TEXT NOT NULL,
  git_common_dir TEXT NOT NULL CHECK (length(trim(git_common_dir)) > 0),
  git_common_dev TEXT NOT NULL,
  git_common_ino TEXT NOT NULL,
  git_common_birthtime_ns TEXT NOT NULL,
  default_branch TEXT,
  default_branch_commit TEXT,
  default_branch_source TEXT NOT NULL,
  current_branch TEXT,
  current_head_commit TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  base_commit_source TEXT NOT NULL,
  worktree_root TEXT NOT NULL CHECK (length(trim(worktree_root)) > 0),
  worktree_root_dev TEXT NOT NULL,
  worktree_root_ino TEXT NOT NULL,
  worktree_root_birthtime_ns TEXT NOT NULL,
  git_version TEXT NOT NULL,
  capabilities_json TEXT NOT NULL CHECK (
    CASE WHEN json_valid(capabilities_json) THEN json_type(capabilities_json) = 'object' ELSE 0 END
  ),
  preflight_digest TEXT NOT NULL CHECK (
    length(preflight_digest) = 64 AND preflight_digest NOT GLOB '*[^0-9a-f]*'
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  UNIQUE (project_id, mission_id)
) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS worktree_operations (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  run_id TEXT,
  operation_kind TEXT NOT NULL CHECK (
    operation_kind IN (
      'preflight_planning', 'preflight_approval',
      'read_only_access',
      'create_run', 'integration', 'rollback', 'snapshot', 'cleanup', 'recover'
    )
  ),
  idempotency_key TEXT NOT NULL CHECK (
    length(trim(idempotency_key)) > 0 AND length(idempotency_key) <= 256
  ),
  request_hash TEXT NOT NULL CHECK (
    length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'
  ),
  parameters_json TEXT NOT NULL CHECK (
    CASE
      WHEN json_valid(parameters_json) THEN json_type(parameters_json) = 'object'
        AND length(CAST(parameters_json AS BLOB)) <= 65536
      ELSE 0
    END
  ),
  resource_key TEXT CHECK (resource_key IS NULL OR length(trim(resource_key)) > 0),
  state TEXT NOT NULL CHECK (
    state IN ('reserved', 'git_applied', 'committed', 'failed', 'manual')
  ),
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (
    CASE
      WHEN json_valid(evidence_json) THEN json_type(evidence_json) = 'object'
        AND length(CAST(evidence_json AS BLOB)) <= 131072
      ELSE 0
    END
  ),
  error_code TEXT,
  error_summary TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(lease_generation) = 'integer'
    AND lease_generation >= 0
    AND lease_generation <= 9007199254740991
  ),
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT,
  CHECK (
    (lease_owner IS NULL AND lease_expires_at IS NULL)
    OR (
      lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
      AND lease_generation >= 1
    )
  ),
  UNIQUE (project_id, mission_id, idempotency_key, created_by)
) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_operations_active_resource
  ON worktree_operations(project_id, mission_id, operation_kind, resource_key)
  WHERE resource_key IS NOT NULL AND state IN ('reserved', 'git_applied')`,
  `CREATE TABLE IF NOT EXISTS managed_worktrees (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('run', 'integration', 'rollback')),
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  run_id TEXT,
  integration_id TEXT,
  repository_binding_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  resource_key TEXT NOT NULL UNIQUE CHECK (length(trim(resource_key)) > 0),
  task_id TEXT,
  plan_id TEXT,
  attempt INTEGER CHECK (
    attempt IS NULL OR (
      typeof(attempt) = 'integer' AND attempt >= 1 AND attempt <= 9007199254740991
    )
  ),
  agent_profile_id TEXT,
  agent_profile_version INTEGER CHECK (
    agent_profile_version IS NULL OR (
      typeof(agent_profile_version) = 'integer'
      AND agent_profile_version >= 1
      AND agent_profile_version <= 9007199254740991
    )
  ),
  path TEXT NOT NULL UNIQUE CHECK (length(trim(path)) > 0),
  path_key TEXT NOT NULL UNIQUE CHECK (length(trim(path_key)) > 0),
  branch TEXT NOT NULL UNIQUE CHECK (length(trim(branch)) > 0),
  base_commit TEXT NOT NULL CHECK (length(trim(base_commit)) > 0),
  baseline_kind TEXT NOT NULL CHECK (baseline_kind IN ('mission_base', 'dependency_integration')),
  baseline_integration_id TEXT,
  baseline_evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (
    CASE
      WHEN json_valid(baseline_evidence_json) THEN json_type(baseline_evidence_json) = 'object'
        AND length(CAST(baseline_evidence_json AS BLOB)) <= 131072
      ELSE 0
    END
  ),
  directory_dev TEXT,
  directory_ino TEXT,
  directory_birthtime_ns TEXT,
  git_admin_path TEXT,
  git_admin_dev TEXT,
  git_admin_ino TEXT,
  git_admin_birthtime_ns TEXT,
  state TEXT NOT NULL CHECK (
    state IN ('reserved', 'active', 'snapshot_ready', 'preserved', 'cleaned', 'failed', 'manual')
  ),
  retention_until TEXT,
  cleanup_operation_id TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, plan_id)
    REFERENCES mission_plans(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, task_id)
    REFERENCES tasks(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, agent_profile_id)
    REFERENCES agent_profiles(project_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (repository_binding_id)
    REFERENCES mission_git_bindings(id) ON DELETE RESTRICT,
  FOREIGN KEY (operation_id)
    REFERENCES worktree_operations(id) ON DELETE RESTRICT,
  FOREIGN KEY (cleanup_operation_id)
    REFERENCES worktree_operations(id) ON DELETE RESTRICT,
  FOREIGN KEY (baseline_integration_id)
    REFERENCES integration_bindings(id) ON DELETE RESTRICT,
  CHECK ((owner_kind = 'run') = (run_id IS NOT NULL)),
  CHECK ((owner_kind IN ('integration', 'rollback')) = (integration_id IS NOT NULL)),
  CHECK (
    (baseline_kind = 'mission_base' AND baseline_integration_id IS NULL)
    OR (
      baseline_kind = 'dependency_integration'
      AND baseline_integration_id IS NOT NULL
    )
  )
) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS run_snapshots (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  workspace_id TEXT NOT NULL,
  operation_id TEXT,
  attempt INTEGER NOT NULL CHECK (
    typeof(attempt) = 'integer' AND attempt >= 1 AND attempt <= 9007199254740991
  ),
  generation INTEGER NOT NULL CHECK (
    typeof(generation) = 'integer' AND generation >= 0 AND generation <= 9007199254740991
  ),
  phase TEXT NOT NULL CHECK (phase IN ('observation', 'final')),
  branch TEXT NOT NULL CHECK (length(trim(branch)) > 0),
  base_commit TEXT NOT NULL CHECK (length(trim(base_commit)) > 0),
  head_commit TEXT NOT NULL CHECK (length(trim(head_commit)) > 0),
  clean INTEGER NOT NULL CHECK (clean IN (0, 1)),
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  evidence_json TEXT NOT NULL CHECK (
    CASE
      WHEN json_valid(evidence_json) THEN json_type(evidence_json) = 'object'
        AND length(CAST(evidence_json AS BLOB)) <= 524288
      ELSE 0
    END
  ),
  evidence_digest TEXT NOT NULL CHECK (
    length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'
  ),
  delivery_state TEXT NOT NULL CHECK (
    delivery_state IN ('not_deliverable', 'deliverable', 'consumed')
  ),
  reason_code TEXT NOT NULL CHECK (length(trim(reason_code)) > 0),
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (
    verification_status IN ('pending', 'passed', 'failed')
  ),
  verification_id TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  FOREIGN KEY (project_id, mission_id, run_id)
    REFERENCES agent_runs(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id)
    REFERENCES managed_worktrees(id) ON DELETE RESTRICT,
  FOREIGN KEY (operation_id)
    REFERENCES worktree_operations(id) ON DELETE RESTRICT,
  CHECK (
    (verification_status = 'pending' AND verification_id IS NULL AND verified_at IS NULL)
    OR (
      verification_status IN ('passed', 'failed')
      AND verification_id IS NOT NULL AND verified_at IS NOT NULL
    )
  ),
  UNIQUE (workspace_id, attempt, generation, phase, evidence_digest)
) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS integration_bindings (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  plan_id TEXT NOT NULL CHECK (length(trim(plan_id)) > 0),
  scope TEXT NOT NULL CHECK (scope IN ('full', 'predecessors')),
  target_task_id TEXT,
  workspace_id TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL CHECK (
    typeof(generation) = 'integer' AND generation >= 1 AND generation <= 9007199254740991
  ),
  state TEXT NOT NULL CHECK (
    state IN (
      'prepared', 'integrating', 'completed', 'pending_verification',
      'checks_failed', 'conflict', 'failed', 'manual', 'superseded'
    )
  ),
  base_commit TEXT NOT NULL CHECK (length(trim(base_commit)) > 0),
  current_commit TEXT NOT NULL CHECK (length(trim(current_commit)) > 0),
  last_success_commit TEXT NOT NULL CHECK (length(trim(last_success_commit)) > 0),
  input_digest TEXT NOT NULL CHECK (
    length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'
  ),
  evidence_digest TEXT NOT NULL CHECK (
    length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'
  ),
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (
    CASE
      WHEN json_valid(evidence_json) THEN json_type(evidence_json) = 'object'
        AND length(CAST(evidence_json AS BLOB)) <= 262144
      ELSE 0
    END
  ),
  error_code TEXT,
  error_summary TEXT,
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  FOREIGN KEY (project_id, mission_id, plan_id)
    REFERENCES mission_plans(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id, target_task_id)
    REFERENCES tasks(project_id, mission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id)
    REFERENCES managed_worktrees(id) ON DELETE RESTRICT,
  FOREIGN KEY (operation_id)
    REFERENCES worktree_operations(id) ON DELETE RESTRICT,
  CHECK ((scope = 'predecessors') = (target_task_id IS NOT NULL)),
  UNIQUE (project_id, mission_id, plan_id, generation)
) WITHOUT ROWID`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_bindings_active_scope
  ON integration_bindings(project_id, mission_id, plan_id, scope, COALESCE(target_task_id, ''))
  WHERE state IN (
    'prepared', 'integrating', 'completed', 'pending_verification',
    'checks_failed', 'conflict', 'manual'
  )`,
  `CREATE TABLE IF NOT EXISTS integration_commits (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
  mission_id TEXT NOT NULL CHECK (length(trim(mission_id)) > 0),
  integration_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (
    typeof(sequence) = 'integer' AND sequence >= 1 AND sequence <= 9007199254740991
  ),
  workstream_key TEXT NOT NULL CHECK (length(trim(workstream_key)) > 0),
  task_id TEXT NOT NULL CHECK (length(trim(task_id)) > 0),
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  snapshot_id TEXT NOT NULL,
  source_commit TEXT NOT NULL CHECK (length(trim(source_commit)) > 0),
  before_commit TEXT NOT NULL CHECK (length(trim(before_commit)) > 0),
  integration_commit TEXT,
  tree_oid TEXT,
  status TEXT NOT NULL CHECK (status IN ('applied', 'conflict', 'failed')),
  changed_files_json TEXT NOT NULL DEFAULT '[]' CHECK (
    CASE WHEN json_valid(changed_files_json) THEN json_type(changed_files_json) = 'array' ELSE 0 END
  ),
  conflict_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (
    CASE WHEN json_valid(conflict_paths_json) THEN json_type(conflict_paths_json) = 'array' ELSE 0 END
  ),
  failure_code TEXT,
  failure_summary TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  FOREIGN KEY (integration_id)
    REFERENCES integration_bindings(id) ON DELETE RESTRICT,
  FOREIGN KEY (snapshot_id)
    REFERENCES run_snapshots(id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, mission_id)
    REFERENCES missions(project_id, id) ON DELETE RESTRICT,
  UNIQUE (integration_id, sequence),
  UNIQUE (integration_id, source_commit)
) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS integration_checks (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  integration_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (
    typeof(sequence) = 'integer' AND sequence >= 1 AND sequence <= 9007199254740991
  ),
  check_key TEXT NOT NULL CHECK (length(trim(check_key)) > 0),
  phase TEXT NOT NULL CHECK (phase IN ('step', 'final')),
  check_kind TEXT NOT NULL CHECK (check_kind IN ('test', 'build', 'lint', 'contract', 'security')),
  commit_oid TEXT NOT NULL CHECK (length(trim(commit_oid)) > 0),
  status TEXT NOT NULL CHECK (
    status IN ('passed', 'failed', 'timed_out', 'error', 'not_configured')
  ),
  command_digest TEXT NOT NULL CHECK (
    length(command_digest) = 64 AND command_digest NOT GLOB '*[^0-9a-f]*'
  ),
  cwd_is_workspace INTEGER NOT NULL CHECK (cwd_is_workspace = 1),
  exit_code INTEGER,
  duration_ms INTEGER NOT NULL CHECK (
    typeof(duration_ms) = 'integer' AND duration_ms >= 0 AND duration_ms <= 9007199254740991
  ),
  stdout_digest TEXT CHECK (
    stdout_digest IS NULL OR (
      length(stdout_digest) = 64 AND stdout_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  stderr_digest TEXT CHECK (
    stderr_digest IS NULL OR (
      length(stderr_digest) = 64 AND stderr_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  summary TEXT NOT NULL CHECK (
    length(trim(summary)) > 0 AND length(CAST(summary AS BLOB)) <= 4096
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  FOREIGN KEY (integration_id)
    REFERENCES integration_bindings(id) ON DELETE RESTRICT,
  UNIQUE (integration_id, phase, check_key, commit_oid)
) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS worktree_operations_v12_identity_immutable
BEFORE UPDATE ON worktree_operations
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.operation_kind IS NOT OLD.operation_kind
  OR NEW.idempotency_key IS NOT OLD.idempotency_key
  OR NEW.request_hash IS NOT OLD.request_hash
  OR NEW.parameters_json IS NOT OLD.parameters_json
  OR NEW.resource_key IS NOT OLD.resource_key
  OR NEW.created_by IS NOT OLD.created_by
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'worktree operation identity or intent is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS worktree_operations_v12_state_guard
BEFORE UPDATE OF state ON worktree_operations
WHEN NOT (
  (OLD.state = 'reserved' AND NEW.state IN ('reserved', 'git_applied', 'committed', 'failed', 'manual'))
  OR (OLD.state = 'git_applied' AND NEW.state IN ('git_applied', 'committed', 'failed', 'manual'))
  OR (OLD.state = 'failed' AND NEW.state IN ('failed', 'reserved', 'manual', 'cleaned'))
  OR (OLD.state = 'manual' AND NEW.state IN ('manual', 'reserved', 'committed'))
  OR (OLD.state = 'committed' AND NEW.state = 'committed')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid worktree operation transition');
END`,
  `CREATE TRIGGER IF NOT EXISTS worktree_operations_v12_no_delete
BEFORE DELETE ON worktree_operations
BEGIN
  SELECT RAISE(ABORT, 'worktree operations are immutable history');
END`,
  `CREATE TRIGGER IF NOT EXISTS mission_git_bindings_v12_immutable_update
BEFORE UPDATE ON mission_git_bindings
BEGIN
  SELECT RAISE(ABORT, 'mission Git binding is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS mission_git_bindings_v12_no_delete
BEFORE DELETE ON mission_git_bindings
BEGIN
  SELECT RAISE(ABORT, 'mission Git binding cannot be deleted');
END`,
  `CREATE TRIGGER IF NOT EXISTS managed_worktrees_v12_identity_immutable
BEFORE UPDATE ON managed_worktrees
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.owner_kind IS NOT OLD.owner_kind
  OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.integration_id IS NOT OLD.integration_id
  OR NEW.repository_binding_id IS NOT OLD.repository_binding_id
  OR NEW.operation_id IS NOT OLD.operation_id
  OR NEW.resource_key IS NOT OLD.resource_key
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.plan_id IS NOT OLD.plan_id
  OR NEW.attempt IS NOT OLD.attempt
  OR NEW.agent_profile_id IS NOT OLD.agent_profile_id
  OR NEW.agent_profile_version IS NOT OLD.agent_profile_version
  OR NEW.path IS NOT OLD.path
  OR NEW.path_key IS NOT OLD.path_key
  OR NEW.branch IS NOT OLD.branch
  OR NEW.base_commit IS NOT OLD.base_commit
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.directory_dev IS NOT NULL AND (
    NEW.directory_dev IS NOT OLD.directory_dev
    OR NEW.directory_ino IS NOT OLD.directory_ino
    OR NEW.directory_birthtime_ns IS NOT OLD.directory_birthtime_ns
  ))
  OR (OLD.git_admin_path IS NOT NULL AND (
    NEW.git_admin_path IS NOT OLD.git_admin_path
    OR NEW.git_admin_dev IS NOT OLD.git_admin_dev
    OR NEW.git_admin_ino IS NOT OLD.git_admin_ino
    OR NEW.git_admin_birthtime_ns IS NOT OLD.git_admin_birthtime_ns
  ))
BEGIN
  SELECT RAISE(ABORT, 'managed worktree identity is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS managed_worktrees_v12_state_guard
BEFORE UPDATE OF state ON managed_worktrees
WHEN NOT (
  (OLD.state = 'reserved' AND NEW.state IN ('reserved', 'active', 'failed', 'manual'))
  OR (OLD.state = 'failed' AND NEW.state IN ('failed', 'reserved', 'manual'))
  OR (OLD.state = 'manual' AND NEW.state IN ('manual', 'reserved', 'active', 'cleaned'))
  OR (OLD.state = 'active' AND NEW.state IN ('active', 'snapshot_ready', 'preserved', 'cleaned', 'manual'))
  OR (OLD.state = 'snapshot_ready' AND NEW.state IN ('snapshot_ready', 'preserved', 'cleaned', 'manual'))
  OR (OLD.state = 'preserved' AND NEW.state IN ('preserved', 'snapshot_ready', 'cleaned', 'manual'))
  OR (OLD.state = 'cleaned' AND NEW.state = 'cleaned')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid managed worktree transition');
END`,
  `CREATE TRIGGER IF NOT EXISTS managed_worktrees_v12_no_delete
BEFORE DELETE ON managed_worktrees
BEGIN
  SELECT RAISE(ABORT, 'managed worktree ownership history cannot be deleted');
END`,
  `CREATE TRIGGER IF NOT EXISTS run_snapshots_v12_insert_guard
BEFORE INSERT ON run_snapshots
WHEN NEW.verification_status <> 'pending'
  OR (NEW.phase = 'observation' AND NEW.delivery_state = 'deliverable')
BEGIN
  SELECT RAISE(ABORT, 'new run snapshot cannot claim verification or deliverability');
END`,
  `CREATE TRIGGER IF NOT EXISTS run_snapshots_v12_evidence_immutable
BEFORE UPDATE ON run_snapshots
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.operation_id IS NOT OLD.operation_id
  OR NEW.attempt IS NOT OLD.attempt
  OR NEW.generation IS NOT OLD.generation
  OR NEW.phase IS NOT OLD.phase
  OR NEW.branch IS NOT OLD.branch
  OR NEW.base_commit IS NOT OLD.base_commit
  OR NEW.head_commit IS NOT OLD.head_commit
  OR NEW.clean IS NOT OLD.clean
  OR NEW.truncated IS NOT OLD.truncated
  OR NEW.evidence_json IS NOT OLD.evidence_json
  OR NEW.evidence_digest IS NOT OLD.evidence_digest
  OR (NEW.delivery_state IS NOT OLD.delivery_state
    AND NOT (OLD.delivery_state = 'deliverable' AND NEW.delivery_state = 'consumed'))
  OR NEW.reason_code IS NOT OLD.reason_code
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.verification_status <> 'pending' AND (
    NEW.verification_status IS NOT OLD.verification_status
    OR NEW.verification_id IS NOT OLD.verification_id
    OR NEW.verified_at IS NOT OLD.verified_at
  ))
  OR (OLD.verification_status = 'pending' AND NEW.verification_status NOT IN ('pending', 'passed', 'failed'))
BEGIN
  SELECT RAISE(ABORT, 'run snapshot evidence is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS run_snapshots_v12_no_delete
BEFORE DELETE ON run_snapshots
BEGIN
  SELECT RAISE(ABORT, 'run snapshots cannot be deleted');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_bindings_v12_identity_immutable
BEFORE UPDATE ON integration_bindings
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.mission_id IS NOT OLD.mission_id
  OR NEW.plan_id IS NOT OLD.plan_id
  OR NEW.scope IS NOT OLD.scope
  OR NEW.target_task_id IS NOT OLD.target_task_id
  OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.operation_id IS NOT OLD.operation_id
  OR NEW.generation IS NOT OLD.generation
  OR NEW.base_commit IS NOT OLD.base_commit
  OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.created_by IS NOT OLD.created_by
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'integration binding identity is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_bindings_v12_state_guard
BEFORE UPDATE OF state ON integration_bindings
WHEN NOT (
  (OLD.state = 'prepared' AND NEW.state IN (
    'prepared', 'integrating', 'completed', 'pending_verification',
    'checks_failed', 'conflict', 'failed', 'manual', 'superseded'
  ))
  OR (OLD.state = 'integrating' AND NEW.state IN (
    'integrating', 'completed', 'pending_verification',
    'checks_failed', 'conflict', 'failed', 'manual', 'superseded'
  ))
  OR (OLD.state = 'pending_verification' AND NEW.state IN (
    'pending_verification', 'completed', 'checks_failed', 'failed', 'manual', 'superseded'
  ))
  OR (OLD.state = 'checks_failed' AND NEW.state IN ('checks_failed', 'manual', 'superseded'))
  OR (OLD.state = 'conflict' AND NEW.state IN ('conflict', 'manual', 'superseded'))
  OR (OLD.state = 'failed' AND NEW.state IN ('failed', 'manual', 'superseded'))
  OR (OLD.state = 'manual' AND NEW.state IN ('manual', 'superseded'))
  OR (OLD.state = 'completed' AND NEW.state IN ('completed', 'superseded'))
  OR (OLD.state = 'superseded' AND NEW.state = 'superseded')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid integration binding transition');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_bindings_v12_no_delete
BEFORE DELETE ON integration_bindings
BEGIN
  SELECT RAISE(ABORT, 'integration bindings cannot be deleted');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_commits_v12_immutable_update
BEFORE UPDATE ON integration_commits
BEGIN
  SELECT RAISE(ABORT, 'integration commit mapping is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_commits_v12_no_delete
BEFORE DELETE ON integration_commits
BEGIN
  SELECT RAISE(ABORT, 'integration commit mapping cannot be deleted');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_checks_v12_immutable_update
BEFORE UPDATE ON integration_checks
BEGIN
  SELECT RAISE(ABORT, 'integration check evidence is immutable');
END`,
  `CREATE TRIGGER IF NOT EXISTS integration_checks_v12_no_delete
BEFORE DELETE ON integration_checks
BEGIN
  SELECT RAISE(ABORT, 'integration check evidence cannot be deleted');
END`
];

function normalizeSql(value) {
  return String(value || '')
    .replace(/\s+IF NOT EXISTS\s+/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function installWorktreeSchema(db) {
  for (const sql of definitions) {
    const match = /IF NOT EXISTS (\w+)/.exec(sql);
    if (!match) throw new Error('Migration 12 definition has no object name');
    const name = match[1];
    db.exec(sql);
    const rows = db.prepare(
      'SELECT type, sql FROM sqlite_master WHERE name=? COLLATE NOCASE'
    ).all(name);
    if (rows.length !== 1 || normalizeSql(rows[0].sql) !== normalizeSql(sql)) {
      throw new Error('Migration 12 incompatible object: ' + name);
    }
  }
  if (db.prepare('PRAGMA foreign_key_check').all().length
      || db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
    throw new Error('Migration 12 integrity check failed');
  }
}
