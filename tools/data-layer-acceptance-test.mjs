import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '../server/migrations.js';
import { createRepository } from '../server/repository.js';
import { buildStateFromDatabase } from '../server/index.js';
import { createV8Db } from './v8-fixture.mjs';
import { persistenceSnapshot } from './persistence-snapshot.mjs';
import { now, open, scope, other, populate } from './execution-fixture.mjs';

const dir = mkdtempSync(join(tmpdir(), 'minimap acceptance '));
const file = name => join(dir, name + '.db');
const connect = db => createRepository({ database: db, clock: () => now });
const events = repo => repo.listRunEventsAfterCursor(scope);
const countReceipts = db => db.prepare('SELECT count(*) n FROM idempotency_keys').get().n;

function snapshot(source, destination) {
  const backup = file(destination + '-backup');
  for (const [tool, target] of [['backup', source], ['restore', destination]]) {
    execFileSync(process.execPath, ['tools/' + tool + '.mjs', backup], {
      env: { ...process.env, MINIMAP_DATA_DIR: dir, MINIMAP_DB_FILE: file(target) }
    });
  }
}

function legacy(db) {
  db.exec('PRAGMA journal_mode=WAL');
  createV8Db(db);
  db.exec(`
    INSERT INTO projects(id,prefix,title,owner,created_at) VALUES ('old','OLD','旧项目','owner','${now}');
    INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
      state,lease_owner,lease_generation,workspace,lease_expires_at)
      VALUES ('legacy','old','OLD',1,'旧任务','owner','检查','${now}','${now}','in_progress','tester',7,'/old','${now}');
    INSERT INTO task_steps(id,task_id,position,text) VALUES ('step','legacy',1,'保留步骤');
    INSERT INTO task_goals(id,task_id,metric,target_value,created_at,updated_at)
      VALUES ('goal','legacy','coverage','80','${now}','${now}');
    INSERT INTO task_events(id,task_id,action,actor,at,request_id) VALUES ('e','legacy','add','owner','${now}','r');
    INSERT INTO idempotency_keys(key,actor,status,body_json,created_at)
      VALUES ('owner:ask','owner',201,'{"original":true}','${now}');
  `);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  const rows = tables.map(({name}) => [name, db.prepare('SELECT * FROM ' + name).all()]);
  snapshot('old', 'upgraded');
  const drill = JSON.parse(execFileSync(process.execPath, ['tools/restore-drill.mjs'], {
    env: { ...process.env, MINIMAP_DATA_DIR: dir, MINIMAP_DB_FILE: file('upgraded') }
  }));
  assert.equal(drill.schema_version, 8);
  assert.deepEqual(drill.counts, persistenceSnapshot(db).counts);
  assert.equal(drill.digests_match, true);
  return rows;
}

function upgrade(db, rows) {
  const versions = runMigrations(db);
  assert.deepEqual(versions.map(row => row.version), Array.from({ length: 11 }, (_, i) => i + 1));
  assert.deepEqual(runMigrations(db), versions);
  const snapshot = persistenceSnapshot(db);
  assert.deepEqual(Object.keys(snapshot.counts).sort(), db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(row => row.name));
  db.exec('SAVEPOINT gap; DELETE FROM schema_migrations WHERE version=8');
  assert.throws(() => persistenceSnapshot(db), /continuous/);
  db.exec('ROLLBACK TO gap; RELEASE gap');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  for (const [name, columns] of Object.entries({
    idx_missions_state_updated: ['state'],
    idx_agent_runs_mission_state: ['mission_id', 'state'],
    idx_artifacts_run_created: ['run_id', 'created_at', 'id'],
    idx_dispatch_queue: ['project_id', 'mission_id', 'status', 'created_at', 'run_id']
  })) {
    const indexed = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name);
    assert.deepEqual(indexed.slice(0, columns.length).map(row => row.name), columns, name);
  }
  const uniqueCursor = db.prepare(`SELECT name FROM pragma_index_list('run_events') WHERE "unique"=1 AND partial=0`)
    .all().some(({ name }) => db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(name).map(row => row.name).join(',') === 'mission_id,sequence');
  assert.ok(uniqueCursor);
  for (const [table, original] of rows) {
    if (table === 'schema_migrations') {
      assert.deepEqual(versions.slice(0, 8), original);
      continue;
    }
    const expected = table === 'tasks' ? original.map(row => ({
      ...row, mission_id: null, workstream_key: null, source_plan_id: null
    })) : original;
    assert.deepEqual(db.prepare('SELECT * FROM ' + table).all().map(row => ({ ...row })),
      expected.map(row => ({ ...row })), table);
  }
  console.log('ok: restored v8 snapshot upgrades twice without changing legacy rows');
}

const question = { ...scope, type: 'clarification', requestedBy: 'owner', title: '范围',
  question: '要保留吗？', idempotencyKey: 'ask', requestId: 'first' };
function decisions(db, repo) {
  assert.throws(() => repo.createHumanDecision({ ...question, idempotencyKey: ' ' }), { code: 'INVALID_DECISION' });
  const original = repo.createHumanDecision(question);
  assert.deepEqual(repo.createHumanDecision({ ...question, requestId: 'retry' }), original);
  assert.equal(repo.listHumanDecisions(scope).length, 1);
  assert.deepEqual(repo.findIdempotency('owner', 'ask').body, { original: true });
  assert.throws(() => repo.createHumanDecision({ ...question, title: 'changed' }), { code: 'IDEMPOTENCY_KEY_CONFLICT' });
  for (const patch of [other, { missionId: null }, { requestedBy: 'second' }]) {
    const distinct = repo.createHumanDecision({ ...question, ...patch });
    assert.notEqual(distinct.id, original.id);
    assert.deepEqual(repo.createHumanDecision({ ...question, ...patch }), distinct);
  }
  const answer = { ...scope, decisionId: original.id, outcome: 'approved', resolvedBy: 'owner',
    resolution: { a: true, b: 1 }, idempotencyKey: 'answer' };
  const before = countReceipts(db);
  db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON idempotency_keys
    BEGIN SELECT RAISE(ABORT, 'receipt fault'); END`);
  assert.throws(() => repo.resolveHumanDecision(answer), /receipt fault/);
  db.exec('DROP TRIGGER fail_receipt');
  assert.equal(repo.getHumanDecision({ ...scope, id: original.id }).status, 'pending');
  assert.equal(countReceipts(db), before);
  assert.deepEqual(events(repo).map(e => e.type), ['human_decision.requested', 'human_decision.requested']);
  const result = repo.resolveHumanDecision(answer);
  assert.throws(() => repo.resolveHumanDecision({ ...answer, idempotencyKey: 'ask' }), { code: 'IDEMPOTENCY_KEY_CONFLICT' });
  assert.deepEqual(repo.resolveHumanDecision({ ...answer, resolution: { b: 1, a: true } }), result);
  assert.throws(() => repo.resolveHumanDecision({ ...answer, outcome: 'rejected' }), { code: 'IDEMPOTENCY_KEY_CONFLICT' });
  assert.equal(events(repo).at(-1).payload.status, 'approved');
  assert.equal(events(repo)[0].requestId, 'first');
  assert.deepEqual(Object.keys(buildStateFromDatabase(db).state.idempotency), ['owner:ask']);
  db.prepare(`INSERT INTO run_events(id,project_id,mission_id,type,sequence,source,summary,created_at)
    VALUES ('last','p','m2','test',9007199254740991,'server','limit',?)`).run(now);
  const prior = countReceipts(db);
  assert.throws(() => repo.createHumanDecision({ ...question, ...other, idempotencyKey: 'too-far' }),
    { code: 'EVENT_SEQUENCE_EXHAUSTED' });
  assert.equal(countReceipts(db), prior);
  assert.equal(repo.listHumanDecisions(other).length, 1);
  console.log('ok: decision replay, scope, HTTP isolation and rollback on receipt failure');
  return { original, answer, result };
}

function approval(db, repo) {
  const plan = repo.createMissionPlan({ ...scope, expectedLatestVersion: null, schemaVersion: 1,
    createdBy: 'tester', plan: { goal: 'Test', acceptance_criteria: ['OK'], assumptions: [], risks: [],
      open_questions: [], integration_strategy: 'review', workstreams: [{ key: 'one', title: 'First', scope: ['src/**'] }] } });
  repo.recordPlanValidationResult({ ...scope, planId: plan.id, planHash: plan.planHash, schemaVersion: 1,
    validatorVersion: 'fixture', outcome: 'valid', errors: [], warnings: [] });
  const binding = { ...scope, expectedPlanVersion: plan.version, expectedPlanHash: plan.planHash };
  const request = { ...binding, planId: plan.id, requestedBy: 'owner', title: 'Plan', question: 'OK?', idempotencyKey: 'review' };
  const decision = repo.createPlanApprovalDecision(request);
  const approve = { ...binding, decisionId: decision.id, expectedPlanId: plan.id,
    expectedCurrentApprovedPlanId: null, outcome: 'approved', resolvedBy: 'owner', resolution: { ok: true }, idempotencyKey: 'approve' };
  const before = countReceipts(db);
  db.exec(`CREATE TEMP TRIGGER fail_event BEFORE INSERT ON run_events
    BEGIN SELECT RAISE(ABORT, 'event fault'); END`);
  assert.throws(() => repo.resolvePlanApprovalDecision(approve), /event fault/);
  db.exec('DROP TRIGGER fail_event');
  assert.equal(repo.getApprovedMissionPlan('p', 'm'), null);
  assert.equal(repo.getHumanDecision({ ...scope, id: decision.id }).status, 'pending');
  assert.equal(countReceipts(db), before);
  const result = repo.resolvePlanApprovalDecision(approve);
  assert.equal(result.plan.status, 'approved');
  assert.deepEqual(repo.createPlanApprovalDecision(request), decision);
  assert.equal(events(repo).at(-1).payload.planId, plan.id);
  assert.equal(events(repo).at(-1).payload.planHash, plan.planHash);
  console.log('ok: approval, Plan status, receipt and event commit together');
  return { approve, result };
}

function execution(db, repo, planId) {
  const profile = { projectId: 'p', name: 'unsafe', role: 'developer', provider: 'local', executorType: 'cli', model: 'demo' };
  assert.throws(() => repo.createAgentProfile({ ...profile, capabilities: { options: [{ api_key: 'fixture' }] } }),
    { code: 'INVALID_CREDENTIAL_REFERENCE' });
  for (const patch of [{ permissionScope: { tools: 'all' } }, { budget: { tokens: -1 } },
    { capabilities: { runtime_capability_version: true } }]) {
    assert.throws(() => repo.updateAgentProfile('p', 'agent', { expectedVersion: 1, ...patch }), { code: 'INVALID_PROFILE' });
  }
  assert.throws(() => repo.updateAgentProfile('p', 'agent', { expectedVersion: 1, budget: { accessToken: 'fixture' } }),
    { code: 'INVALID_CREDENTIAL_REFERENCE' });
  const updated = repo.updateAgentProfile('p', 'agent', { expectedVersion: 1,
    capabilities: { runtime_capability_version: 'fixture-1' }, permissionScope: { tools: ['test'], write: ['src'] } });
  // The lifecycle service and Plan-to-Task conversion belong to later stages.
  db.exec("UPDATE missions SET state='running' WHERE id='m'");
  db.prepare(`INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
    mission_id,workstream_key,source_plan_id) VALUES ('t','p','p',1,'Test','tester','step',?,?,'m','one',?)`).run(now, now, planId);
  const run = repo.createAgentRunOnce({ ...scope, actor: 'owner', idempotencyKey: 'create',
    run: { runType: 'execution', taskId: 't', agentProfileId: 'agent', expectedProfileVersion: updated.version } });
  const token = { ...scope, runId: run.runId, actor: 'worker' };
  const bound = repo.bindRunWorkspace({ ...scope, runId: run.runId, expectedVersion: run.version,
    branch: 'fixture', worktreePath: '/test/isolated', baseCommit: 'base' });
  assert.deepEqual(bound.profileSnapshot.permission_scope.tools, ['test']);
  assert.equal(bound.profileSnapshot.capabilities.runtime_capability_version, 'fixture-1');
  repo.enqueueRunDispatch({ ...token, idempotencyKey: 'queue', expectedVersion: bound.version });
  const lease = repo.claimRunLease({ ...token, idempotencyKey: 'claim', ttlSeconds: 10 });
  const launch = { ...token, idempotencyKey: 'launch', expectedGeneration: lease.generation };
  assert.equal(repo.beginRunLaunch(launch).launchGranted, true);
  console.log('ok: validated profile, approved plan, isolated workspace and one launch permit');
  return launch;
}

let db = open(file('old'));
try {
  const rows = legacy(db);
  db.close();
  db = open(file('upgraded'));
  upgrade(db, rows);
  const repo = connect(db);
  populate(db, repo);
  const generic = decisions(db, repo);
  const plan = approval(db, repo);
  assert.deepEqual(events(repo).map(e => e.sequence), [1, 2, 3, 4, 5]);
  const launch = execution(db, repo, plan.result.plan.id);
  const history = events(repo);
  const originalData = persistenceSnapshot(db);
  snapshot('upgraded', 'restored');
  db.close();
  db = open(file('restored'));
  runMigrations(db);
  assert.deepEqual(persistenceSnapshot(db), originalData);
  const restored = connect(db);
  assert.deepEqual(restored.createHumanDecision(question), generic.original);
  assert.deepEqual(restored.resolveHumanDecision(generic.answer), generic.result);
  assert.deepEqual(restored.resolvePlanApprovalDecision(plan.approve), plan.result);
  assert.equal(restored.beginRunLaunch(launch).launchGranted, false);
  assert.deepEqual(events(restored), history);
  const late = createRepository({ database: db, clock: () => new Date(Date.parse(now) + 10000) });
  const [lost] = late.recoverDispatchesOnStartup();
  assert.equal(lost.runId, launch.runId);
  assert.equal(lost.status, 'uncertain');
  assert.deepEqual(late.recoverDispatchesOnStartup(), []);
  assert.deepEqual(late.listQueuedDispatches(scope), []);
  assert.equal(late.listHumanDecisions({ ...scope, runId: lost.runId }).length, 1);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('ok: v11 restore replays original responses without repeating decisions or events');
} finally {
  if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
}
