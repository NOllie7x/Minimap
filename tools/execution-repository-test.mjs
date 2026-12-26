import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createRepository } from '../server/repository.js';
import { runMigrations } from '../server/migrations.js';

const now = '2026-12-26T12:00:00.000Z';
const scope = { projectId: 'p', missionId: 'm' };
const other = { projectId: 'p', missionId: 'm2' };
const foreign = { projectId: 'p2', missionId: 'foreign' };
const execution = { ...scope, agentProfileId: 'agent', expectedProfileVersion: 1, runType: 'execution', taskId: 't' };
const planning = { ...scope, agentProfileId: 'second', expectedProfileVersion: 1, runType: 'planner', logicalRunKey: 'planner:initial' };
const event = { ...scope, id: 'event', type: 'action.started', source: 'executor', summary: 'Checking',
  payload: { b: [1, 2], a: 'a' }, runId: 'r1', runtimeAgentId: 'child' };
const artifact = { ...scope, id: 'a', runId: 'r1', name: 'Result', artifactType: 'test_report',
  checksum: 'a'.repeat(64), sizeBytes: 25, storageRef: 'reports/tests.txt', createdBy: 'worker' };
const verify = { ...scope, artifactId: 'a', expectedStatus: 'pending', outcome: 'verified', result: { passed: true } };
const invalid = 'INVALID_EXECUTION_INPUT';

function open(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}

function approve(repo, id, previous) {
  const plan = repo.createMissionPlan({
    ...scope, id, expectedLatestVersion: previous ? 1 : null, schemaVersion: 1, createdBy: 'tester',
    plan: { goal: 'Test', acceptance_criteria: ['OK'], assumptions: [], risks: [], open_questions: [],
      integration_strategy: 'review', workstreams: [{ key: 'one', title: 'First', scope: ['src/**'] }] }
  });
  repo.recordPlanValidationResult({ ...scope, planId: id, planHash: plan.planHash, schemaVersion: 1,
    validatorVersion: 'fixture', outcome: 'valid', errors: [], warnings: [] });
  const binding = { ...scope, expectedPlanVersion: plan.version, expectedPlanHash: plan.planHash };
  const decision = repo.createPlanApprovalDecision({ ...binding, planId: id, requestedBy: 'tester', title: 'Plan', question: 'OK?' });
  repo.resolvePlanApprovalDecision({ ...binding, decisionId: decision.id, expectedPlanId: id,
    expectedCurrentApprovedPlanId: previous, outcome: 'approved', resolvedBy: 'tester', resolution: { ok: true } });
}

function seed(db, repo) {
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  runMigrations(db);
  for (const projectId of ['p','p2']) {
    db.prepare('INSERT INTO projects(id,prefix,title,owner,created_at) VALUES (?,?,?,?,?)').run(projectId, projectId, projectId, 'tester', now);
    repo.createProjectCharterVersion({ projectId, expectedCurrentVersion: null, schemaVersion: 1, charter: { goal: 'Test' }, createdBy: 'tester' });
  }
  for (const id of ['agent','second','foreignAgent']) {
    repo.createAgentProfile({ id, projectId: id === 'foreignAgent' ? 'p2' : 'p', name: id, role: 'developer',
      provider: id === 'second' ? 'other' : 'local', model: 'demo', executorType: 'cli',
      capabilities: { shell: true }, permissionScope: { write: ['src'] }, budget: { tokens: 42 }, credentialRef: 'env:TEST_KEY' });
  }
  for (const {projectId,missionId} of [scope,other,foreign]) {
    repo.createMission({ projectId, id: missionId, charterVersion: 1, workspaceRoot: '/test', goal: 'Test', createdBy: 'tester' });
  }
}

function mainCases(db, repo) {
  const p = repo.createAgentRun({ ...planning, id: 'plan-run' });
  assert.equal(p.planId, null);
  assert.equal(p.taskId, null);
  assert.equal(p.workspaceMode, 'read_only');
  assert.throws(() => repo.createAgentRun({ ...execution, taskId: null }), { code: invalid });
  approve(repo, 'plan1', null);
  db.prepare(`INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
    mission_id,workstream_key,source_plan_id) VALUES ('t','p','p',1,'Test','tester','step',?,?,'m','one','plan1')`).run(now, now);
  const first = repo.createAgentRun({ ...execution, id: 'r1' });
  assert.equal(first.logicalRunKey,'workstream:t');
  assert.equal(first.planId,'plan1');
  assert.equal(first.state,'pending');
  assert.equal(first.attempt,1);
  assert.equal(first.leaseGeneration,0);
  assert.deepEqual(first.profileSnapshot,repo.buildAgentProfileSnapshot('p','agent'));
  const retry = repo.createAgentRun({ ...execution, id: 'r2', agentProfileId: 'second' });
  assert.equal(retry.attempt,2);
  assert.equal(retry.provider,'other');
  assert.deepEqual(repo.listRunAttempts({ ...scope, logicalRunKey: 'workstream:t', afterAttempt: 1 }), [retry]);
  assert.deepEqual(repo.listMissionRuns({ ...scope, taskId: 't', limit: 1 }), [first]);
  assert.deepEqual(repo.listMissionRuns({ ...scope, taskId: 't', after: 'r1' }), [retry]);
  assert.deepEqual(repo.listMissionRuns({ ...scope, taskId: null }), [p]);
  for (const extra of [{attempt: 44}, {state: 'completed'}, {profileSnapshot: {}}, {logicalRunKey:'workstream:fake'}]) {
    assert.throws(() => repo.createAgentRun({ ...execution, ...extra }), {code:invalid});
  }
  assert.throws(() => repo.createAgentRun({ ...execution, planId: 'wrong' }), {code:'RUN_PLAN_MISMATCH'});
  assert.throws(() => repo.createAgentRun({ ...planning, agentProfileId: 'foreignAgent' }), {code:'AGENT_PROFILE_NOT_FOUND'});
  assert.throws(() => repo.createAgentRun({ ...execution, ...other }), {code:'TASK_NOT_FOUND'});
  assert.throws(() => repo.createAgentRun({ ...planning, projectId: 'p2' }), {code:'MISSION_NOT_FOUND'});
  repo.updateAgentProfile('p','agent',{expectedVersion:1, model:'new'});
  assert.throws(() => repo.createAgentRun(execution), {code:'PROFILE_VERSION_CONFLICT'});
  db.exec("UPDATE agent_profiles SET status='disabled' WHERE id='agent'");
  assert.throws(() => repo.createAgentRun({ ...execution, expectedProfileVersion:2 }), {code:'PROFILE_INACTIVE'});
  assert.deepEqual(repo.getAgentRun({ ...scope,id:'r1' }), first);
  assert.equal(repo.getAgentRun({ ...foreign,id:'r1' }),null);
  const binding = { ...scope, runId: 'r1', expectedVersion: 1, worktreePath: '/test/a', branch:'b1', baseCommit:'abc' };
  assert.throws(() => repo.bindRunWorkspace({ ...binding, expectedVersion:2 }),{code:'RUN_VERSION_CONFLICT'});
  assert.equal(repo.bindRunWorkspace(binding).version,2);
  assert.throws(() => repo.bindRunWorkspace({ ...binding, runId:'r2' }),{code:'WORKSPACE_CONFLICT'});
  console.log('ok: scoped Run, immutable profile, retry, versioned workspace, pagination');

  const e = repo.appendRunEvent(event);
  assert.deepEqual(repo.appendRunEvent({ ...event, payload:{a:'a',b:[1,2]} }), e);
  assert.throws(() => repo.appendRunEvent({ ...event, payload:{a:'a',b:[2,1]} }),{code:'EVENT_ID_CONFLICT'});
  assert.throws(() => repo.appendRunEvent({ ...event, ...other }),{code:'RUN_NOT_FOUND'});
  assert.throws(() => repo.appendRunEvent({ ...event, runId:null }),{code:invalid});
  assert.throws(() => repo.appendRunEvent({ ...event, sequence:9 }),{code:invalid});
  assert.throws(() => repo.appendRunEvent({ ...event, payload:{s:'x'.repeat(65536)} }),{code:invalid});
  const missionEvent = repo.appendRunEvent({ ...scope, type:'mission.note', summary:'Note', source:'server' });
  assert.equal(missionEvent.sequence, e.sequence+1);
  assert.deepEqual(repo.listRunEventsAfterCursor({ ...scope, runId:null }), [missionEvent]);
  assert.deepEqual(repo.listRunEventsAfterCursor({ ...scope, cursor:e.sequence-1, runId:'r1' }),[e]);
  assert.throws(() => repo.listRunEventsAfterCursor({ ...scope, limit:201 }), {code:invalid});
  assert.throws(() => repo.appendRunEvent({ ...other, id:e.id, type:'mission.note', summary:'Note', source:'server' }),{code:'EVENT_ID_CONFLICT'});
  for (const [runType, key] of [['reviewer','a'],['reviewer','b'],['integration','first'],['verification','tests'],['synthesis','first']]) {
    const r = repo.createAgentRun({ ...planning, ...other, runType, logicalRunKey:runType+':'+key });
    assert.equal(r.attempt,1);
  }
  assert.equal(repo.listRunEventsAfterCursor(other)[0].sequence,1);
  console.log('ok: replay, independent Mission sequences and Run filters');

  const a = repo.createArtifact(artifact);
  assert.equal(a.verificationStatus,'pending');
  assert.equal(repo.getArtifact({ ...other, id:'a' }), null);
  assert.deepEqual(repo.listRunArtifacts({ ...scope, runId:'r1' }),[a]);
  assert.throws(() => repo.createArtifact(artifact),{code:'ARTIFACT_ID_CONFLICT'});
  assert.throws(() => repo.createArtifact({ ...artifact, id:'bad', ...other }),{code:'RUN_NOT_FOUND'});
  for (const storageRef of ['../a','C:\\tmp','/a','..\\b','\\\\host\\share','a/../b']) {
    assert.throws(() => repo.createArtifact({ ...artifact,id:'bad',storageRef }),{code:invalid});
  }
  const b = repo.createArtifact({ ...artifact, id:'b', runId:null, storageKind:'opaque_ref', storageRef:'store:1' });
  assert.deepEqual(repo.listMissionArtifacts({ ...scope, after:'a' }),[b]);
  assert.throws(() => repo.recordArtifactVerification({ ...verify, ...other }),{code:'ARTIFACT_NOT_FOUND'});
  assert.throws(() => repo.recordArtifactVerification({ ...verify, checksum:'b'.repeat(64) }),{code:invalid});
  const verified = repo.recordArtifactVerification(verify);
  assert.equal(verified.checksum,a.checksum);
  assert.equal(verified.verificationStatus,'verified');
  assert.throws(() => repo.recordArtifactVerification(verify), {code:'ARTIFACT_VERIFICATION_CONFLICT'});
  const recheck = { ...verify, outcome:'failed', expectedStatus:'verified', expectedVerifiedAt:verified.verifiedAt, result:{passed:false} };
  assert.throws(() => repo.recordArtifactVerification(recheck), {code:'ARTIFACT_VERIFICATION_CONFLICT'});
  const later = createRepository({database:db,clock:()=>new Date(Date.parse(now)+1)});
  assert.equal(later.recordArtifactVerification(recheck).verificationStatus,'failed');
  assert.throws(() => later.recordArtifactVerification(recheck),{code:'ARTIFACT_VERIFICATION_CONFLICT'});
  console.log('ok: artifact immutability, scoped metadata and conditional verification');

  const recovery = { ...scope, type:'run_recovery',runId:'r1', title:'Retry', question:'Retry?', requestedBy:'tester' };
  assert.throws(() => repo.createHumanDecision({ ...recovery, taskId:'other' }),{code:'DECISION_RELATION_MISMATCH'});
  assert.throws(() => repo.createHumanDecision({ ...recovery, ...other }),{code:'RUN_NOT_FOUND'});
  const decision = repo.createHumanDecision(recovery);
  assert.equal(decision.runId,'r1');
  assert.equal(repo.getHumanDecision({ ...scope,id:decision.id }).runId,'r1');
  assert.equal(repo.getHumanDecision({ ...scope,id:decision.id,runId:'r2' }),null);
  assert.deepEqual(repo.listHumanDecisions({ ...scope,runId:'r1' }),[decision]);
  const resolve = { ...scope, decisionId:decision.id, outcome:'approved',resolution:{ retry:true },resolvedBy:'owner' };
  assert.throws(() => repo.resolveHumanDecision({ ...resolve,runId:'r2' }),{code:'DECISION_RELATION_MISMATCH'});
  assert.equal(repo.resolveHumanDecision({ ...resolve,runId:'r1' }).runId,'r1');
  approve(repo,'plan2','plan1');
  assert.throws(() => repo.createAgentRun({ ...execution,agentProfileId:'second' }),{code:'RUN_PLAN_NOT_APPROVED'});
  assert.equal(repo.getAgentRun({ ...scope,id:'r1' }).planId,'plan1');
  console.log('ok: recovery decisions and superseded Plan history');

  const baseline = repo.listRunEventsAfterCursor(scope);
  db.exec(`CREATE TEMP TRIGGER abort_event BEFORE INSERT ON run_events
    BEGIN SELECT RAISE(ABORT,'injected event fault'); END`);
  assert.throws(() => repo.createAgentRun({ ...planning,id:'rollback' }),/injected event fault/);
  assert.throws(() => repo.createArtifact({ ...artifact,id:'rollback' }),/injected event fault/);
  assert.throws(() => repo.recordArtifactVerification({ ...verify,artifactId:'b' }),/injected event fault/);
  db.exec('DROP TRIGGER abort_event');
  assert.equal(repo.getAgentRun({ ...scope,id:'rollback' }),null);
  assert.equal(repo.getArtifact({ ...scope,id:'rollback' }),null);
  assert.deepEqual(repo.getArtifact({ ...scope,id:'b' }),b);
  let escaped;
  assert.throws(() => repo.withExecutionTransaction(tx => {
    escaped = tx;
    tx.createAgentRun({ ...planning, id:'abort' });
    try { tx.appendRunEvent({ ...event,summary:'conflict' }); } catch { /* must poison transaction */ }
  }),{code:'EVENT_ID_CONFLICT'});
  assert.equal(repo.getAgentRun({ ...scope,id:'abort' }),null);
  assert.throws(() => escaped.createAgentRun(planning),{code:invalid});
  assert.throws(() => repo.withExecutionTransaction(async tx => tx.createAgentRun(planning)),{code:invalid});
  assert.throws(() => repo.withExecutionTransaction(async tx => tx.createAgentRun({})),{code:invalid});
  assert.deepEqual(repo.listRunEventsAfterCursor(scope),baseline);
  const added = repo.withExecutionTransaction(tx => {
    const r = tx.createAgentRun({ ...planning,id:'combined' });
    return tx.createArtifact({ ...artifact,id:'combined',runId:r.id });
  });
  assert.equal(added.runId,'combined');
  assert.deepEqual(repo.listRunEventsAfterCursor({ ...scope,cursor:baseline.at(-1).sequence }).map(e=>e.type),
    ['run.created','artifact.created']);
  console.log('ok: rollback, synchronous composition and transaction isolation');
}

function commitAndScopeCases() {
  const db = open(':memory:');
  try {
    const repo = createRepository({database: db, clock: () => now});
    seed(db, repo);
    const run = repo.createAgentRun({...planning, id: 'r1'});
    const before = repo.listRunEventsAfterCursor(scope);
    // All four writes succeed. Only COMMIT discovers the deferred violation.
    db.exec(`CREATE TABLE late_failure(bad_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER poison_commit AFTER INSERT ON artifacts BEGIN
        INSERT INTO late_failure(bad_id) VALUES('absent-project');
      END;`);
    assert.throws(() => repo.withExecutionTransaction(tx => {
      tx.bindRunWorkspace({...scope, runId: run.id, expectedVersion: 1, worktreePath: 'temp', baseCommit: 'base'});
      tx.createArtifact(artifact);
      assert.equal(repo.listRunEventsAfterCursor(scope).length, before.length + 2);
    }), /FOREIGN KEY constraint failed/);
    assert.equal(db.isTransaction, false);
    assert.equal(repo.getArtifact({...scope, id: artifact.id}), null);
    assert.deepEqual(repo.getAgentRun({...scope, id: run.id}), run);
    assert.deepEqual(repo.listRunEventsAfterCursor(scope), before);
    db.exec('DROP TRIGGER poison_commit');
    repo.createArtifact(artifact);
    assert.deepEqual(repo.listRunEventsAfterCursor(scope).map(r => r.sequence), [1, 2]);

    assert.throws(() => repo.createAgentRun({...planning, ...foreign}), {code: 'AGENT_PROFILE_NOT_FOUND'});
    assert.throws(() => repo.createArtifact({...artifact, ...foreign, id: 'x'}), {code: 'RUN_NOT_FOUND'});
    assert.throws(() => repo.listRunEventsAfterCursor({...foreign, runId: run.id}), {code: 'RUN_NOT_FOUND'});
    assert.throws(() => repo.listMissionArtifacts({...foreign, after: 'a'}), {code: invalid});
    assert.deepEqual(repo.listRunEventsAfterCursor(foreign), []);

    db.prepare(`INSERT INTO agent_runs(id, project_id, mission_id, agent_profile_id, run_type, logical_run_key,
        attempt, provider, executor_type, model, reasoning_level, agent_profile_version, profile_snapshot_json,
        workspace_mode, created_at, updated_at)
      SELECT 'max-run', project_id, mission_id, agent_profile_id, run_type, logical_run_key, ?, provider,
        executor_type, model, reasoning_level, agent_profile_version, profile_snapshot_json, workspace_mode,
        created_at, updated_at FROM agent_runs WHERE id='r1'`).run(Number.MAX_SAFE_INTEGER);
    assert.throws(() => repo.createAgentRun(planning), {code: 'RUN_ATTEMPT_EXHAUSTED'});
    assert.equal(repo.listRunEventsAfterCursor(scope).length, 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    console.log('ok: deferred COMMIT rollback, connection reuse, cross-project isolation and attempt limit');
  } finally {
    db.close();
  }
}

function raceWorker() {
  const db = open(workerData.file);
  const repo = createRepository({database:db});
  parentPort.once('message', () => {
    try {
      const runs = [];
      for (let i=0; i<6; i++) {
        runs.push(repo.createAgentRun({ ...planning,logicalRunKey:'planner:parallel' }).attempt);
      }
      const shared = repo.appendRunEvent({ ...event,id:'shared' });
      let status;
      try { status = repo.recordArtifactVerification({ ...verify,artifactId:'b' }).verificationStatus; }
      catch (e) { status = e.code; }
      parentPort.postMessage({runs, sequence:shared.sequence,status});
    } finally { db.close(); }
  });
  parentPort.postMessage('ready');
}

async function race(file) {
  const workers = [1,2].map(() => new Worker(new URL(import.meta.url), {workerData:{file}}));
  let ready = 0;
  try {
    const results = await Promise.all(workers.map(worker=>new Promise((resolve,reject)=>{
      worker.once('error',reject);
      worker.once('exit',code=>reject(new Error('Worker exited before posting results: '+code)));
      worker.on('message',value=>{
        if (value !== 'ready') return resolve(value);
        if (++ready === workers.length) workers.forEach(w=>w.postMessage('go'));
      });
    })));
    assert.deepEqual(results.flatMap(r=>r.runs).sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i+1));
    assert.equal(results[0].sequence,results[1].sequence);
    assert.deepEqual(results.map(r=>r.status).sort(),['ARTIFACT_VERIFICATION_CONFLICT','verified']);
  } finally { await Promise.all(workers.map(w=>w.terminate())); }
}

async function main() {
  commitAndScopeCases();
  const dir=mkdtempSync(join(tmpdir(),'minimap-execution-'));
  const file=join(dir,'sample.db');
  let db;
  try {
    db=open(file);
    db.exec('PRAGMA journal_mode=WAL');
    const repo=createRepository({database:db,clock:()=>now});
    seed(db,repo);
    mainCases(db,repo);
    db.close();
    db=null;
    await race(file);
    db=open(file);
    runMigrations(db);
    const reader=createRepository({database:db});
    const events=reader.listRunEventsAfterCursor(scope);
    assert.equal(events.filter(e=>e.id==='shared').length,1);
    assert.equal(events.filter(e=>e.payload.logicalRunKey==='planner:parallel').length,12);
    assert.deepEqual(events.map(e=>e.sequence),Array.from({ length:events.length },(_,i)=>i+1));
    const replay=[];
    for (;;) {
      const page=reader.listRunEventsAfterCursor({ ...scope,cursor:replay.at(-1)?.sequence ?? 0,limit:3 });
      if (!page.length) break;
      replay.push(...page);
      assert.ok(replay.length<=events.length);
    }
    assert.deepEqual(replay,events);
    assert.deepEqual(reader.appendRunEvent(event),events.find(e=>e.id==='event'));
    db.prepare(`INSERT INTO run_events(id,project_id,mission_id,type,sequence,source,summary,created_at)
      VALUES ('max','p','m2','boundary',?,'server','boundary',?)`).run(Number.MAX_SAFE_INTEGER,now);
    assert.throws(() => reader.createAgentRun({ ...planning,...other,id:'too-far' }),{code:'EVENT_SEQUENCE_EXHAUSTED'});
    assert.equal(reader.getAgentRun({ ...other,id:'too-far' }),null);
    assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok');
    assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[]);
    console.log('Execution repository passed: concurrent connections, verification race, restart, replay and overflow');
  } finally {
    db?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

if (isMainThread) await main();
else raceWorker();
