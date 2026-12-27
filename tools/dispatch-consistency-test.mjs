import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { runMigrations } from '../server/migrations.js';
import { createRepository } from '../server/repository.js';
import { now, scope, other, open, approve, seed, populate } from './execution-fixture.mjs';

let time = Date.parse(now);
const connect = database => createRepository({database,clock:()=>new Date(time)});
const plan = {agentProfileId:'agent',expectedProfileVersion:1,runType:'planner',logicalRunKey:'planner:a'};
const cmd = (runId,idempotencyKey,extra={}) => ({...scope,runId,idempotencyKey,actor:'worker',...extra});
const claim = (id,key) => cmd(id,key,{ttlSeconds:10});
const queue = (id,version=1) => cmd(id,'queue-'+id,{expectedVersion:version});
const get = (r,id) => r.getAgentRun({...scope,id});
const events = r => r.listRunEventsAfterCursor({...scope,limit:200});
const receiptCount = db => db.prepare('SELECT COUNT(*) n FROM execution_commands').get().n;

function migrationCases() {
  const db=open(':memory:');
  try {
    db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8').split('-- Migration 11:')[0]);
    db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL);
      CREATE TRIGGER fault BEFORE INSERT ON schema_migrations WHEN NEW.version=11
      BEGIN SELECT RAISE(ABORT,'v11 fault'); END`);
    assert.throws(()=>runMigrations(db),/v11 fault/);
    assert.equal(db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v,10);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('run_dispatches','execution_commands')").get().n,0);
    populate(db,connect(db));
    const run=connect(db).createAgentRun({...scope,...plan});
    db.exec(`DROP TRIGGER fault;
      CREATE INDEX IDX_DISPATCH_QUEUE ON projects(title)`);
    assert.throws(()=>runMigrations(db),/incompatible/);
    db.exec('DROP INDEX IDX_DISPATCH_QUEUE');
    assert.equal(runMigrations(db).at(-1).version,11);
    assert.equal(runMigrations(db).length,11);
    assert.deepEqual(get(connect(db),run.id),run);
    assert.equal(receiptCount(db),0);
    console.log('ok: v10 migration rollback, conflict, restart and data preservation');
  } finally { db.close(); }
}

function writeCases(db,r) {
  const create={...scope,actor:'owner',idempotencyKey:'c',run:{...plan,id:'one'}};
  const first=r.createAgentRunOnce(create);
  assert.equal(first.attempt,1);
  assert.equal(r.createAgentRunOnce({...create,requestId:'new'}).replayed,true);
  assert.throws(()=>r.createAgentRunOnce({...create,run:plan}),{code:'IDEMPOTENCY_KEY_CONFLICT'});
  assert.equal(r.createAgentRunOnce({...create,...other,run:plan}).attempt,1);
  assert.equal(r.createAgentRunOnce({...create,actor:'other',run:plan}).attempt,2);
  assert.throws(()=>r.enqueueRunDispatch(queue('one')),{code:'MISSION_NOT_READY'});
  db.exec("UPDATE missions SET state='planning' WHERE id='m'");
  const before=events(r);
  const count=receiptCount(db);
  db.exec(`CREATE TABLE commit_fault(id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER INSERT ON execution_commands
    BEGIN INSERT INTO commit_fault VALUES('missing'); END`);
  assert.throws(()=>r.enqueueRunDispatch(queue('one')),/FOREIGN KEY/);
  assert.deepEqual(events(r),before);
  assert.equal(get(r,'one').state,'pending');
  assert.equal(receiptCount(db),count);
  assert.deepEqual(r.listQueuedDispatches(scope),[]);
  db.exec('DROP TRIGGER fail_commit');
  assert.equal(r.enqueueRunDispatch(queue('one')).status,'queued');
  assert.equal(r.enqueueRunDispatch(queue('one')).replayed,true);
  assert.throws(()=>r.claimRunLease(claim('one','queue-one')),{code:'IDEMPOTENCY_KEY_CONFLICT'});
  assert.equal(r.listQueuedDispatches(scope)[0].runId,'one');
  assert.deepEqual(r.listQueuedDispatches(other),[]);
  const sibling=r.createAgentRun({...scope,...plan});
  assert.throws(()=>r.enqueueRunDispatch(queue(sibling.id)),{code:'DISPATCH_CONFLICT'});
  assert.throws(()=>db.exec("DELETE FROM run_dispatches"),/immutable/);
  assert.throws(()=>db.exec("UPDATE execution_commands SET operation='bogus'"),/immutable/);
  assert.throws(()=>db.exec('INSERT OR REPLACE INTO execution_commands SELECT * FROM execution_commands'),/already recorded/);
  assert.throws(()=>r.claimRunLease({...claim('one','foreign'),...other}),{code:'RUN_NOT_FOUND'});
  const lease=r.claimRunLease(claim('one','claim1'));
  assert.equal(lease.generation,1);
  assert.equal(r.renewRunLease({...scope,runId:'one',actor:'worker',expectedGeneration:1,ttlSeconds:2}).expiresAt,lease.expiresAt);
  assert.throws(()=>r.releaseRunLease(cmd('one','wrong',{expectedGeneration:1,actor:'different'})),{code:'RUN_LEASE_NOT_HELD'});
  r.releaseRunLease(cmd('one','release',{expectedGeneration:1}));
  assert.equal(r.claimRunLease(claim('one','claim2')).generation,2);
  assert.equal(r.claimRunLease(claim('one','claim1')).replayed,true);
  assert.throws(()=>r.beginRunLaunch(cmd('one','old',{expectedGeneration:1})),{code:'RUN_LEASE_NOT_HELD'});
  assert.deepEqual(r.recoverDispatchesOnStartup(),[]);
  console.log('ok: durable replay, atomic rollback, queue exclusivity and same-owner fencing');
}

function restartCases(file) {
  let db=open(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    let r=connect(db);
    seed(db,r);
    writeCases(db,r);
    const restart=()=>{
      db.close();
      db=open(file);
      runMigrations(db);
      r=connect(db);
      return r.recoverDispatchesOnStartup();
    };
    time+=10000;
    assert.equal(restart()[0].status,'queued');
    assert.deepEqual(restart(),[]);
    assert.equal(r.claimRunLease(claim('one','claim3')).generation,3);
    const launch=cmd('one','launch',{expectedGeneration:3});
    assert.equal(r.beginRunLaunch(launch).launchGranted,true);
    assert.deepEqual(restart(),[]);
    assert.equal(r.beginRunLaunch(launch).launchGranted,false);
    assert.throws(()=>r.releaseRunLease({...launch,idempotencyKey:'release3'}),{code:'RUN_LEASE_NOT_HELD'});
    time+=10000;
    db.exec(`CREATE TEMP TRIGGER block_recovery BEFORE INSERT ON run_events
      WHEN NEW.type='run.recovery_required' BEGIN SELECT RAISE(ABORT,'recovery fault'); END`);
    assert.throws(()=>r.recoverExpiredRunLeases(scope),/recovery fault/);
    assert.equal(r.listHumanDecisions({...scope,runId:'one'}).length,0);
    assert.equal(get(r,'one').state,'dispatching');
    const [unknown]=restart();
    assert.equal(unknown.status,'uncertain');
    assert.deepEqual(restart(),[]);
    assert.deepEqual(r.listQueuedDispatches(scope),[]);
    assert.equal(r.listHumanDecisions({...scope,runId:'one'}).length,1);
    assert.equal(r.beginRunLaunch(launch).launchGranted,false);
    r.createAgentRun({...scope,...plan,id:'other-work',logicalRunKey:'planner:other'});
    r.enqueueRunDispatch(queue('other-work'));
    assert.throws(()=>r.claimRunLease(claim('other-work','while-uncertain')),{code:'MISSION_CONCURRENCY_LIMIT'});
    r.cancelQueuedDispatch(cmd('other-work','cancel-other',{expectedVersion:2}));
    const retry=r.createAgentRun({...scope,...plan,id:'retry'});
    assert.throws(()=>r.enqueueRunDispatch(queue('retry')),{code:'DISPATCH_CONFLICT'});
    const retire=cmd('one','retire',{decisionId:unknown.decisionId,actor:'owner'});
    assert.throws(()=>r.retireUncertainRun(retire),{code:'RECOVERY_NOT_CONFIRMED'});
    assert.throws(()=>r.resolveHumanDecision({...scope,decisionId:unknown.decisionId,outcome:'approved',
      resolvedBy:'owner',resolution:{retry:true}}),{code:'RECOVERY_EVIDENCE_REQUIRED'});
    r.resolveHumanDecision({...scope,runId:'one',decisionId:unknown.decisionId,outcome:'approved',
      resolution:{stopped:true,workspacePreserved:true,evidence:'fixture confirms stopped'},resolvedBy:'owner'});
    assert.equal(r.retireUncertainRun(retire).status,'closed');
    assert.equal(r.retireUncertainRun(retire).replayed,true);
    assert.equal(get(r,'one').state,'failed');
    assert.equal(retry.attempt,4);
    r.enqueueRunDispatch(queue('retry'));
    r.claimRunLease(claim('retry','retry-claim'));
    const token={...scope,actor:'worker',runId:'retry',expectedGeneration:1};
    r.beginRunLaunch({...token,idempotencyKey:'retry-launch'});
    const start={...token,idempotencyKey:'started',executorSessionId:'test-session',processId:123};
    r.confirmRunStarted(start);
    assert.equal(r.confirmRunStarted(start).replayed,true);
    const event={id:'progress',type:'action.started',summary:'Working'};
    const artifact={id:'output',artifactType:'report',name:'Report',sizeBytes:1,checksum:'a'.repeat(64),storageRef:'out.txt'};
    assert.throws(()=>r.appendRunEvent({...scope,...event,runId:'retry',source:'worker'}),{code:'RUN_LEASE_REQUIRED'});
    assert.throws(()=>r.withExecutionTransaction(tx=>tx.createArtifact({...scope,...artifact,runId:'retry',createdBy:'worker'})),{code:'RUN_LEASE_REQUIRED'});
    assert.equal(r.appendWorkerEvent({...token,event}).source,'worker');
    for (const type of [
      'plan.review.completed', 'plan.review.escalated',
      'mission.plan_approved', 'human_decision.requested'
    ]) {
      assert.throws(() => r.appendWorkerEvent({
        ...token,
        event: { id: `forged-${type}`, type, summary: 'forged server lifecycle event' }
      }), { code: 'INVALID_EXECUTION_INPUT' }, type);
    }
    assert.equal(r.createWorkerArtifact({...token,artifact}).createdBy,'worker');
    const written=events(r);
    const replay=r.appendWorkerEvent({...token,event:{...event,requestId:'retry-request'}});
    assert.equal(replay.sequence,written.find(e=>e.id===event.id).sequence);
    assert.equal(r.createWorkerArtifact({...token,artifact:{...artifact,requestId:'retry-request'}}).id,artifact.id);
    assert.throws(()=>r.appendWorkerEvent({...token,event:{...event,id:undefined}}),{code:'INVALID_EXECUTION_INPUT'});
    assert.throws(()=>r.createWorkerArtifact({...token,artifact:{...artifact,id:undefined}}),{code:'INVALID_EXECUTION_INPUT'});
    assert.throws(()=>r.appendWorkerEvent({...token,event:{...event,summary:'changed'}}),{code:'EVENT_ID_CONFLICT'});
    assert.throws(()=>r.createWorkerArtifact({...token,artifact:{...artifact,sizeBytes:2}}),{code:'ARTIFACT_ID_CONFLICT'});
    assert.deepEqual(events(r),written);
    assert.throws(()=>r.appendWorkerEvent({...token,expectedGeneration:2,event}),{code:'RUN_LEASE_NOT_HELD'});
    time+=5000;
    r.renewRunLease({...token,ttlSeconds:15});
    time+=5000;
    assert.deepEqual(restart(),[]);
    time+=10000;
    assert.throws(()=>r.createWorkerArtifact({...token,artifact}),{code:'RUN_LEASE_NOT_HELD'});
    assert.equal(restart()[0].status,'uncertain');
    assert.equal(get(r,'retry').executorSessionId,'test-session');
    assert.equal(r.getArtifact({...scope,id:'output'}).runId,'retry');
    assert.throws(()=>r.recordRunExit({...token,exitCode:0,idempotencyKey:'late'}),{code:'RUN_LEASE_NOT_HELD'});
    assert.equal(r.inspectRunRecovery(scope).find(v=>v.runId==='retry').action,'manual_review');
    console.log('ok: restart before launch, lost start acknowledgement, running lease expiry and manual retirement');
  } finally { db.close(); }
}

function executeCases() {
  const db=open(':memory:');
  try {
    const repo=connect(db);
    seed(db,repo);
    approve(repo,'plan',null);
    db.exec("UPDATE missions SET state='running' WHERE id='m'");
    db.prepare(`INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
      mission_id,workstream_key,source_plan_id) VALUES ('t','p','p',1,'Test','tester','step',?,?,'m','one','plan')`).run(now,now);
    const uow=repo.begin();
    repo.claimLease(uow,{id:'t',updated_at:now,lease_owner:'legacy',lease_expires_at:now,lease_heartbeat_at:now},1,0);
    assert.throws(()=>uow.run(),{code:'TASK_VERSION_CONFLICT'});
    for (const method of ['archiveTask','restoreTask','updateTaskActivity','updateTaskTransition','resolveDependentTask']) {
      const write = repo.begin();
      repo[method](write, db.prepare("SELECT * FROM tasks WHERE id='t'").get(), 1);
      assert.throws(() => write.run(), {code:'TASK_VERSION_CONFLICT'});
    }
    for (const [id,code] of [['failed',3],['clean',0]]) {
      const run=repo.createAgentRun({...scope,id,agentProfileId:'agent',expectedProfileVersion:1,runType:'execution',taskId:'t'});
      assert.throws(()=>repo.enqueueRunDispatch(queue(id)),{code:'WORKSPACE_REQUIRED'});
      repo.bindRunWorkspace({...scope,runId:id,branch:id,worktreePath:'/test/'+id,baseCommit:'base',expectedVersion:run.version});
      if (id==='failed') {
        db.exec("UPDATE tasks SET state='parked' WHERE id='t'");
        assert.throws(()=>repo.enqueueRunDispatch(queue(id,2)),{code:'TASK_UNAVAILABLE'});
        db.exec("UPDATE tasks SET state='ready' WHERE id='t'");
      }
      repo.enqueueRunDispatch(queue(id,2));
      repo.claimRunLease(claim(id,id+'claim'));
      const token={...scope,runId:id,actor:'worker',expectedGeneration:1};
      if (id==='failed') {
        const launch={...token,idempotencyKey:id+'launch'};
        db.prepare("UPDATE projects SET archived_at=? WHERE id='p'").run(now);
        assert.throws(()=>repo.beginRunLaunch(launch),{code:'MISSION_NOT_READY'});
        db.exec("UPDATE projects SET archived_at=NULL WHERE id='p'");
        db.prepare(`INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
          mission_id,workstream_key,source_plan_id) VALUES ('b','p','p',2,'Blocker','tester','step',?,?,'m','two','plan')`).run(now,now);
        db.prepare("INSERT INTO task_dependencies(id,task_id,blocked_by_task_id,created_at) VALUES ('dep','t','b',?)").run(now);
        assert.throws(()=>repo.beginRunLaunch(launch),{code:'TASK_UNAVAILABLE'});
        db.exec("UPDATE tasks SET state='done' WHERE id='b'");
        db.prepare("UPDATE task_dependencies SET resolved_at=? WHERE id='dep'").run(now);
        db.exec(`CREATE TEMP TRIGGER fail_permit BEFORE INSERT ON execution_commands WHEN NEW.operation='launch'
          BEGIN SELECT RAISE(ABORT,'launch fault'); END`);
        assert.throws(()=>repo.beginRunLaunch(launch),/launch fault/);
        assert.equal(events(repo).some(e=>e.type==='run.launch_requested'),false);
        assert.equal(repo.inspectRunRecovery(scope)[0].status,'claimed');
        db.exec('DROP TRIGGER fail_permit');
      }
      assert.equal(repo.beginRunLaunch({...token,idempotencyKey:id+'launch'}).launchGranted,true);
      repo.confirmRunStarted({...token,idempotencyKey:id+'start',executorSessionId:id});
      repo.recordRunExit({...token,idempotencyKey:id+'exit',exitCode:code});
      const state=get(repo,id);
      assert.equal(state.state,code?'failed':'blocked');
      assert.equal(state.leaseOwner,null);
      assert.equal(state.worktreePath,'/test/'+id);
    }
    assert.equal(repo.inspectRunRecovery(scope)[0].action,'verify');
    assert.equal(db.prepare("SELECT lease_generation FROM tasks WHERE id='t'").get().lease_generation,0);
    console.log('ok: separate legacy leases, worktree guard, exit is not acceptance');
  } finally { db.close(); }
}

async function startupCases(directory) {
  const file = join(directory,'boot.db');
  const db = open(file);
  const repo = createRepository({database:db,clock:()=>new Date('2020-01-01T00:00:00Z')});
  try {
    seed(db,repo);
    approve(repo,'plan',null);
    db.exec("UPDATE missions SET state='planning', concurrency_limit=2 WHERE id='m'");
    db.prepare(`INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
      mission_id,workstream_key,source_plan_id) VALUES ('t','p','p',1,'Test','tester','step',?,?,'m','one','plan')`).run(now,now);
    db.prepare(`INSERT INTO tasks(id,project_id,project_prefix,project_number,title,dri,current_step,created_at,updated_at,
      mission_id,workstream_key,source_plan_id,state,lease_owner,lease_expires_at,lease_generation,workspace)
      VALUES ('old','p','p',2,'Old','tester','step',?,?,'m','two','plan','in_progress','legacy',?,1,'/legacy')`)
      .run(now,now,'2020-01-01T00:00:00.000Z');
    for (const id of ['before','after']) {
      repo.createAgentRun({...scope,...plan,id,logicalRunKey:'planner:'+id});
      repo.enqueueRunDispatch(queue(id));
      repo.claimRunLease(claim(id,'claim-'+id));
    }
    repo.beginRunLaunch(cmd('after','launch',{expectedGeneration:1}));
    const port=31000+Math.floor(Math.random()*5000);
    const child=spawn(process.execPath,['server/index.js'],{
      env:{...process.env,HOST:'127.0.0.1',PORT:String(port),MINIMAP_DB_FILE:file,
        MINIMAP_DATA_DIR:directory,MINIMAP_DATA_FILE:join(directory,'none.json')},
      stdio:['ignore','pipe','pipe']
    });
    const exited=once(child,'exit');
    let log='';
    child.stderr.on('data',chunk=>{log+=chunk;});
    child.stdout.on('data',chunk=>{log+=chunk;});
    try {
      for(let i=0;i<150 && !log.includes('Minimap running at') && child.exitCode===null;i++){
        await new Promise(resolve=>setTimeout(resolve,40));
      }
      assert.match(log,/Minimap running at/);
      assert.deepEqual(repo.listQueuedDispatches(scope).map(row=>row.runId),['before']);
      assert.equal(get(repo,'after').state,'blocked');
      assert.equal(repo.listHumanDecisions({...scope,runId:'after'}).length,1);
      const post=(path,body)=>fetch('http://127.0.0.1:'+port+'/api/v1'+path,{
        method:'POST',headers:{'x-minimap-actor':'tester','content-type':'application/json'},body:JSON.stringify(body)
      });
      const response=await post('/leases/claim',{workspace:'/test'});
      assert.equal(response.status,200);
      assert.equal((await response.json()).task,null);
      assert.equal(repo.findTaskLease('old').lease_owner,'legacy');
      assert.equal(repo.findTaskLease('old').workspace,'/legacy');
      const transition=await post('/tasks/p-1/transitions',{transition:'start',expected_version:1});
      assert.equal(transition.status,409);
      for (const action of ['archive','restore']) {
        const response = await post('/tasks/p-1/'+action, {expected_version:1});
        assert.equal(response.status,409);
        assert.equal((await response.json()).error.code,'MISSION_RUN_REQUIRED');
      }
      assert.equal(db.prepare("SELECT version FROM tasks WHERE id='t'").get().version,1);
      console.log('ok: service boots with recovered queue and isolates legacy HTTP Worker');
    } finally {
      if (child.exitCode===null) child.kill();
      await exited;
    }
  } finally { db.close(); }
}

function raceWorker() {
  time=workerData.time;
  const db=open(workerData.file);
  const repo=connect(db);
  parentPort.once('message',()=>{
    try {
      const {actor,runId}=workerData;
      const queued=repo.enqueueRunDispatch(queue(runId));
      let result;
      try { result=repo.claimRunLease({...claim(runId,'take'),actor}).generation; }
      catch(error){ result=error.code; }
      parentPort.postMessage({replayed:queued.replayed,result});
    } finally { db.close(); }
  });
  parentPort.postMessage('ready');
}

async function race(file, distinct = false) {
  const db=open(file);
  const repo=connect(db);
  const workers=[];
  try {
    seed(db,repo);
    db.exec("UPDATE missions SET state='planning',concurrency_limit=1 WHERE id='m'");
    const ids=distinct ? ['parallel','second'] : ['parallel','parallel'];
    for (const id of new Set(ids)) repo.createAgentRun({...scope,...plan,id,logicalRunKey:'planner:'+id});
    for (const [index,actor] of ['agentA','agentB'].entries()) {
      workers.push(new Worker(new URL(import.meta.url),{workerData:{file,actor,runId:ids[index],time}}));
    }
    let ready=0;
    const outcomes=await Promise.all(workers.map(w=>new Promise((resolve,reject)=>{
      w.once('error',reject);
      w.once('exit',()=>reject(new Error('worker exited without a result')));
      w.on('message',m=>{
        if (m!=='ready') return resolve(m);
        if (++ready===workers.length) workers.forEach(item=>item.postMessage('start'));
      });
    })));
    assert.equal(outcomes.filter(o=>o.replayed).length,distinct ? 0 : 1);
    assert.deepEqual(outcomes.map(o=>o.result).sort(),[1,distinct ? 'MISSION_CONCURRENCY_LIMIT' : 'DISPATCH_NOT_QUEUED']);
    if (distinct) {
      const winner=outcomes.findIndex(o=>o.result===1);
      const actor=['agentA','agentB'][winner];
      const waiting=ids[1-winner];
      assert.deepEqual(repo.listQueuedDispatches(scope).map(row=>row.runId),[waiting]);
      assert.equal(get(repo,waiting).leaseGeneration,0);
      repo.releaseRunLease(cmd(ids[winner],'free',{actor,expectedGeneration:1}));
      assert.equal(repo.claimRunLease({...claim(waiting,'take'),actor:['agentA','agentB'][1-winner]}).generation,1);
    }
    assert.equal(events(repo).filter(e=>e.type==='run.queued' && e.runId==='parallel').length,1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    console.log(distinct ? 'ok: different runs race for one Mission slot and retry after release'
      : 'ok: two connections produce one dispatch and one lease');
  } finally {
    await Promise.all(workers.map(w=>w.terminate()));
    db.close();
  }
}

if (!isMainThread) raceWorker();
else {
  migrationCases();
  const directory=mkdtempSync(join(tmpdir(),'minimap-dispatch-'));
  try {
    const file=join(directory,'dispatch.db');
    restartCases(file);
    executeCases();
    await race(join(directory,'same.db'));
    await race(join(directory,'distinct.db'),true);
    await startupCases(directory);
  } finally { rmSync(directory,{recursive:true,force:true}); }
  console.log('Dispatch consistency passed');
}
