import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';
import { persistenceSnapshot } from './persistence-snapshot.mjs';

const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
const directory = await mkdtemp(path.join(tmpdir(), 'minimap-v12-persistence-'));
const sourcePath = path.join(directory, 'source.db');
const backupPath = path.join(directory, 'backup.sqlite');
const restoredPath = path.join(directory, 'restored.db');
const now = '2026-12-27T12:00:00.000Z';
const digest = value => createHash('sha256').update(value).digest('hex');

function seedV11(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO projects(id,prefix,title,owner,created_at)
      VALUES ('prj_v12','V12','v12 persistence','owner',?)`).run(now);
    db.prepare(`INSERT INTO memberships(id,project_id,subject_id,role,status,created_at)
      VALUES ('mem_v12','prj_v12','owner','manager','active',?)`).run(now);
    db.prepare(`INSERT INTO project_charters(
      id,project_id,version,schema_version,charter_json,charter_hash,created_by,created_at
    ) VALUES ('chr_v12','prj_v12',1,1,'{"goal":"v12"}',?,'owner',?)`).run(
      '1'.repeat(64), now
    );
    const profile = db.prepare(`INSERT INTO agent_profiles(
      id,project_id,name,role,provider,executor_type,model,reasoning_level,
      capabilities_json,permission_scope_json,budget_json,credential_ref,
      version,status,created_at,updated_at
    ) VALUES ('agent_v12','prj_v12','V12 Agent','planner','local','cli','fixture',
      'high','{}','{}','{}',NULL,1,'active',?,?) RETURNING *`).get(now, now);
    db.prepare(`INSERT INTO missions(
      id,project_id,charter_version,goal,state,workspace_root,base_commit,
      lead_agent_id,concurrency_limit,budget_json,created_by,created_at,updated_at
    ) VALUES ('mis_v12','prj_v12',1,'Persist v12','draft','/workspace/v12',
      ?,?,1,'{}','owner',?,?)`).run('a'.repeat(40), profile.id, now, now);
    db.prepare(`INSERT INTO mission_plans(
      id,project_id,mission_id,version,schema_version,plan_json,plan_hash,status,
      validation_result_json,validated_at,created_by,created_at
    ) VALUES ('plan_v12','prj_v12','mis_v12',1,2,'{"goal":"v12"}',?,
      'valid','{"valid":true}',?,'owner',?)`).run('2'.repeat(64), now, now);
    const snapshot = {
      snapshot_schema_version: 1,
      profile_id: 'agent_v12',
      profile_version: 1,
      name: 'V12 Agent',
      role: 'planner',
      provider: 'local',
      executor_type: 'cli',
      model: 'fixture',
      reasoning_level: 'high',
      capabilities: {},
      permission_scope: {},
      budget: {},
      credential_ref: null
    };
    db.prepare(`INSERT INTO agent_runs(
      id,project_id,mission_id,task_id,plan_id,agent_profile_id,run_type,attempt,
      logical_run_key,provider,executor_type,model,reasoning_level,
      agent_profile_version,profile_snapshot_json,state,version,created_at,updated_at,
      workspace_mode,workspace_summary_json
    ) VALUES ('run_v12','prj_v12','mis_v12',NULL,NULL,'agent_v12','planner',1,
      'planner:v12','local','cli','fixture','high',1,?,'pending',1,?,?,?, '{}')`).run(
      JSON.stringify(snapshot), now, now, 'read_only'
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function seedV12(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO mission_git_bindings(
      id,project_id,mission_id,repository_path,repository_real_path,
      repository_dev,repository_ino,repository_birthtime_ns,
      git_common_dir,git_common_dev,git_common_ino,git_common_birthtime_ns,
      default_branch,default_branch_commit,default_branch_source,
      current_branch,current_head_commit,base_commit,base_commit_source,
      worktree_root,worktree_root_dev,worktree_root_ino,worktree_root_birthtime_ns,
      git_version,capabilities_json,preflight_digest,created_at
    ) VALUES ('gitb_v12','prj_v12','mis_v12','/workspace/v12','/real/v12',
      '1','2','3','/real/v12/.git','1','4','5',
      'main',?, 'remote_origin_head','main',?,?, 'mission.base_commit',
      '/managed','1','6','7','git version 2.56.1','{}',?,?)`).run(
      'a'.repeat(40), 'a'.repeat(40), 'a'.repeat(40),
      '3'.repeat(64), now
    );
    db.prepare(`INSERT INTO worktree_operations(
      id,project_id,mission_id,run_id,operation_kind,idempotency_key,
      request_hash,parameters_json,resource_key,state,evidence_json,
      created_by,created_at,updated_at
    ) VALUES ('op_run','prj_v12','mis_v12','run_v12','create_run','create-run',
      ?, '{}','run:run_v12','committed','{}','owner',?,?)`).run(
      '4'.repeat(64), now, now
    );
    db.prepare(`INSERT INTO worktree_operations(
      id,project_id,mission_id,run_id,operation_kind,idempotency_key,
      request_hash,parameters_json,resource_key,state,evidence_json,
      created_by,created_at,updated_at
    ) VALUES ('op_int','prj_v12','mis_v12',NULL,'integration','integration',
      ?, '{}','integration:int_v12','committed','{}','owner',?,?)`).run(
      '5'.repeat(64), now, now
    );
    db.prepare(`INSERT INTO managed_worktrees(
      id,project_id,mission_id,owner_kind,owner_id,run_id,integration_id,
      repository_binding_id,operation_id,resource_key,task_id,plan_id,attempt,
      agent_profile_id,agent_profile_version,path,path_key,branch,base_commit,
      baseline_kind,baseline_integration_id,baseline_evidence_json,
      directory_dev,directory_ino,directory_birthtime_ns,
      git_admin_path,git_admin_dev,git_admin_ino,git_admin_birthtime_ns,
      state,created_at,updated_at
    ) VALUES ('wt_run','prj_v12','mis_v12','run','run_v12','run_v12',NULL,
      'gitb_v12','op_run','run:run_v12',NULL,NULL,1,NULL,NULL,
      '/managed/run','/managed/run','minimap/v12/run',?,'mission_base',NULL,'{}',
      '1','8','9','/real/v12/.git/worktrees/run','1','10','11','snapshot_ready',?,?)`).run(
      'a'.repeat(40), now, now
    );
    db.prepare(`INSERT INTO managed_worktrees(
      id,project_id,mission_id,owner_kind,owner_id,run_id,integration_id,
      repository_binding_id,operation_id,resource_key,task_id,plan_id,attempt,
      agent_profile_id,agent_profile_version,path,path_key,branch,base_commit,
      baseline_kind,baseline_integration_id,baseline_evidence_json,
      state,created_at,updated_at
    ) VALUES ('wt_int','prj_v12','mis_v12','integration','int_v12',NULL,'int_v12',
      'gitb_v12','op_int','integration:int_v12',NULL,'plan_v12',NULL,NULL,NULL,
      '/managed/int','/managed/int','minimap/v12/int',?,'mission_base',NULL,'{}',
      'active',?,?)`).run('a'.repeat(40), now, now);
    const snapshotEvidence = JSON.stringify({
      schemaVersion: 1, phase: 'final', fixture: true
    });
    db.prepare(`INSERT INTO run_snapshots(
      id,project_id,mission_id,run_id,workspace_id,operation_id,attempt,generation,
      phase,branch,base_commit,head_commit,clean,truncated,evidence_json,
      evidence_digest,delivery_state,reason_code,created_at
    ) VALUES ('snp_v12','prj_v12','mis_v12','run_v12','wt_run',NULL,1,0,
      'final','minimap/v12/run',?,?,1,0,?,?,'deliverable','DELIVERABLE',?)`).run(
      'a'.repeat(40), 'b'.repeat(40), snapshotEvidence,
      digest(snapshotEvidence), now
    );
    const integrationEvidence = JSON.stringify({
      schemaVersion: 1, scope: 'full', state: 'completed', fixture: true
    });
    db.prepare(`INSERT INTO integration_bindings(
      id,project_id,mission_id,plan_id,scope,target_task_id,workspace_id,
      operation_id,generation,state,base_commit,current_commit,last_success_commit,
      input_digest,evidence_digest,evidence_json,created_by,created_at,updated_at
    ) VALUES ('int_v12','prj_v12','mis_v12','plan_v12','full',NULL,'wt_int',
      'op_int',1,'completed',?,?,?,?,?,?,'owner',?,?)`).run(
      'a'.repeat(40), 'c'.repeat(40), 'c'.repeat(40),
      '6'.repeat(64), digest(integrationEvidence), integrationEvidence, now, now
    );
    db.prepare(`INSERT INTO integration_commits(
      id,project_id,mission_id,integration_id,sequence,workstream_key,task_id,
      run_id,snapshot_id,source_commit,before_commit,integration_commit,tree_oid,
      status,changed_files_json,conflict_paths_json,created_at
    ) VALUES ('imap_v12','prj_v12','mis_v12','int_v12',1,'A','task_placeholder',
      'run_v12','snp_v12',?,?,?,?, 'applied','[]','[]',?)`).run(
      'b'.repeat(40), 'a'.repeat(40), 'c'.repeat(40), 'd'.repeat(40), now
    );
    db.prepare(`INSERT INTO integration_checks(
      id,integration_id,sequence,check_key,phase,check_kind,commit_oid,status,
      command_digest,cwd_is_workspace,exit_code,duration_ms,summary,created_at
    ) VALUES ('icheck_v12','int_v12',1,'test','final','test',?,'passed',
      ?,1,0,10,'passed',?)`).run(
      'c'.repeat(40), '7'.repeat(64), now
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

let source = null;
try {
  source = new DatabaseSync(sourcePath);
  source.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  source.exec(schema);
  assert.equal(runMigrations(source).at(-1).version, 11);
  seedV11(source);
  const before = persistenceSnapshot(source);
  assert.deepEqual(
    runMigrations(source, { through: 12 }).map(row => row.version),
    [1,2,3,4,5,6,7,8,9,10,11,12]
  );
  const after = persistenceSnapshot(source);
  for (const table of Object.keys(before.counts)) {
    if (table === 'schema_migrations') continue;
    assert.equal(after.counts[table], before.counts[table], table + ' count preserved');
    assert.equal(after.digests[table], before.digests[table], table + ' digest preserved');
  }
  seedV12(source);
  const first = persistenceSnapshot(source);
  runMigrations(source, { through: 12 });
  assert.deepEqual(persistenceSnapshot(source), first, 'repeated v12 migration is idempotent');
  assert.equal(source.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(source.prepare('PRAGMA foreign_key_check').all().length, 0);
  source.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  source.close();
  source = null;

  const runTool = (script, env) => {
    const result = spawnSync(process.execPath, [script], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 30000
    });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout;
  };
  const backup = spawnSync(process.execPath, [
    'tools/backup.mjs', backupPath
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MINIMAP_DATA_DIR: directory,
      MINIMAP_DB_FILE: sourcePath
    },
    encoding: 'utf8',
    timeout: 30000
  });
  assert.equal(backup.status, 0, backup.stderr || backup.stdout);
  const restore = spawnSync(process.execPath, [
    'tools/restore.mjs', backupPath
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MINIMAP_DATA_DIR: directory,
      MINIMAP_DB_FILE: restoredPath
    },
    encoding: 'utf8',
    timeout: 30000
  });
  assert.equal(restore.status, 0, restore.stderr || restore.stdout);
  const drill = JSON.parse(runTool('tools/restore-drill.mjs', {
    MINIMAP_DATA_DIR: directory,
    MINIMAP_DB_FILE: restoredPath
  }));
  assert.equal(drill.status, 'ok');
  assert.equal(drill.schema_version, 12);
  assert.equal(drill.v12_guard_triggers.length, 18);
  assert.equal(drill.digests_match, true);

  const restored = new DatabaseSync(restoredPath);
  try {
    const restoredSnapshot = persistenceSnapshot(restored);
    assert.deepEqual(restoredSnapshot, first);
    for (const [table, sql] of [
      ['mission_git_bindings',
        "UPDATE mission_git_bindings SET repository_path='/other' WHERE id='gitb_v12'"],
      ['run_snapshots',
        "UPDATE run_snapshots SET evidence_json='{}' WHERE id='snp_v12'"],
      ['integration_commits',
        "DELETE FROM integration_commits WHERE id='imap_v12'"]
    ]) {
      let blocked = false;
      try { restored.exec(sql); } catch { blocked = true; }
      assert.equal(blocked, true, table + ' immutable guard');
    }
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(restored.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally {
    restored.close();
  }

  console.log(JSON.stringify({
    status: 'ok',
    upgrade: 'v11-to-v12',
    repeated_migrations: 'idempotent',
    schema_version: 12,
    v12_tables: 7,
    v12_guard_triggers: 18,
    restored_tables: Object.keys(first.counts).length,
    digests_match: true,
    negative_guards: ['mission_git_bindings', 'run_snapshots', 'integration_commits']
  }, null, 2));
} finally {
  try { source?.close(); } catch { /* already closed */ }
  await rm(directory, { recursive: true, force: true });
}
