import { createHash } from 'node:crypto';

// Every migrated table has a stable primary key. Include the migration ledger,
// even when a table contains no data. Reject gaps and unknown future versions.
const order = {
  schema_migrations: 'version',
  projects: 'id', memberships: 'id', tasks: 'id', task_steps: 'id', task_goals: 'id',
  task_events: 'id', peer_asks: 'id', idempotency_keys: 'actor, key', task_dependencies: 'id',
  project_charters: 'id', agent_profiles: 'id', missions: 'id', mission_plans: 'id', human_decisions: 'id',
  agent_runs: 'id', run_events: 'mission_id, sequence', artifacts: 'id',
  run_dispatches: 'run_id', execution_commands: 'project_id, mission_id, actor, command_key',
  mission_git_bindings: 'id', worktree_operations: 'id', managed_worktrees: 'id',
  run_snapshots: 'id', integration_bindings: 'id', integration_commits: 'id',
  integration_checks: 'id'
};

export function persistenceSnapshot(db) {
  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  const version = versions.length;
  if (version < 8 || version > 12 || versions.some((row, i) => row.version !== i + 1)) {
    throw new Error('Expected a continuous migration history through schema v8, v9, v10, v11 or v12');
  }
  const counts = {}, digests = {};
  for (const [table, sort] of Object.entries(order)) {
    if (version < 9 && ['project_charters','agent_profiles','missions','mission_plans','human_decisions'].includes(table)) continue;
    if (version < 10 && ['agent_runs','run_events','artifacts'].includes(table)) continue;
    if (version < 11 && ['run_dispatches','execution_commands'].includes(table)) continue;
    if (version < 12 && [
      'mission_git_bindings','worktree_operations','managed_worktrees',
      'run_snapshots','integration_bindings','integration_commits','integration_checks'
    ].includes(table)) continue;
    const hash = createHash('sha256');
    counts[table] = 0;
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY ' + sort).iterate()) {
      hash.update(JSON.stringify(row) + '\n');
      counts[table]++;
    }
    digests[table] = hash.digest('hex');
  }
  return { version, counts, digests };
}
