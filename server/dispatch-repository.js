import { createHash } from 'node:crypto';
import { canonicalJson } from './mission-domain.js';

// Trust boundary: actor is the authenticated principal supplied by the service.
// A command returns only after COMMIT. The launch permit is never persisted.
export function createDispatchRepository({
  db, currentTime, runTransaction, scope, requireRun, text, integer, fail, generatedId,
  createAgentRun, appendRunEvent, createArtifact, getApprovedMissionPlan
}) {
  const conflict = (code, message) => fail(409, code, message);
  const invalid = message => fail(400, 'INVALID_DISPATCH', message);
  function get(ids, id) {
    return db.prepare(`SELECT * FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND run_id=?`).get(...ids, id);
  }

  function load(input) {
    const ids = [input.projectId, input.missionId];
    const run = requireRun(ids, input.runId);
    return { run, dispatch: get(ids, run.id), now: currentTime() };
  }

  function assertLease(input, row, phases) {
    const {run, dispatch, now} = row;
    if (!dispatch || !phases.includes(dispatch.status) ||
        run.lease_owner !== text(input.actor, 'actor', 256) ||
        run.lease_generation !== integer(input.expectedGeneration, 'expectedGeneration') ||
        !run.lease_expires_at || run.lease_expires_at <= now) {
      conflict('RUN_LEASE_NOT_HELD', 'Run 租约无效、已过期或执行阶段不符');
    }
  }

  function checkEligibility(run, reserveSlot = false) {
    const mission = db.prepare(`SELECT m.state, m.concurrency_limit, p.archived_at
      FROM missions m JOIN projects p ON p.id=m.project_id WHERE m.id=? AND m.project_id=?`)
      .get(run.mission_id, run.project_id);
    const allowed = {
      planner: ['planning'], reviewer: ['planning', 'awaiting_plan_approval'],
      execution: ['running'], integration: ['synthesizing'], synthesis: ['synthesizing'],
      verification: ['running', 'synthesizing']
    };
    if (mission.archived_at || !allowed[run.run_type].includes(mission.state)) {
      conflict('MISSION_NOT_READY', '项目已归档或 Mission 阶段不允许派发');
    }
    if (run.workspace_mode !== 'read_only' && (!run.worktree_path || !run.base_commit || !run.branch)) {
      conflict('WORKSPACE_REQUIRED', '派发写入任务前必须绑定独立工作区');
    }
    if (['planner', 'reviewer'].includes(run.run_type) && run.workspace_mode !== 'read_only') {
      conflict('READ_ONLY_REQUIRED', '规划和审查只能使用只读工作区');
    }
    if (!db.prepare(`SELECT 1 FROM agent_profiles WHERE project_id=? AND id=? AND status='active' AND version=?`)
      .get(run.project_id, run.agent_profile_id, run.agent_profile_version)) {
      conflict('RUN_PROFILE_CHANGED', '执行配置已更新或停用');
    }
    if (run.run_type === 'execution') {
      const plan = getApprovedMissionPlan(run.project_id, run.mission_id);
      if (plan?.id !== run.plan_id) conflict('RUN_PLAN_NOT_APPROVED', '来源计划已失效');
    }
    if (run.task_id && !db.prepare(`SELECT 1 FROM tasks t WHERE t.id=? AND t.mission_id=?
          AND t.lease_owner IS NULL AND t.archived_at IS NULL AND t.state IN ('ready','in_progress')
          AND NOT EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id=t.id AND d.resolved_at IS NULL)`)
      .get(run.task_id, run.mission_id)) conflict('TASK_UNAVAILABLE', '任务不可用或仍有旧租约');
    // Include v10 records with no outbox. Never assume an older process has exited.
    const occupied = db.prepare(`SELECT 1 FROM agent_runs a LEFT JOIN run_dispatches d ON d.run_id=a.id
      WHERE a.mission_id=? AND a.id<>?
      AND (a.logical_run_key=? OR (a.task_id=? AND a.workspace_mode<>'read_only' AND ?<>'read_only'))
      AND (d.status<>'closed' OR (d.run_id IS NULL AND a.state NOT IN ('pending','completed','failed','cancelled')))`)
      .get(run.mission_id, run.id, run.logical_run_key, run.task_id, run.workspace_mode);
    if (occupied) conflict('DISPATCH_CONFLICT', '已有未结束的执行尝试');
    // The write lock spans counting and acquisition. A lost process may still
    // be running, so keep its slot until recovery confirms it has stopped.
    if (reserveSlot) {
      const { used } = db.prepare(`SELECT count(*) AS used FROM agent_runs a
        LEFT JOIN run_dispatches d ON d.run_id=a.id WHERE a.mission_id=? AND a.id<>?
        AND (d.status IN ('claimed','starting','running','uncertain')
          OR (d.run_id IS NULL AND a.state NOT IN ('pending','completed','failed','cancelled')))`)
        .get(run.mission_id, run.id);
      if (used >= mission.concurrency_limit) conflict('MISSION_CONCURRENCY_LIMIT', 'Mission 并发名额已满');
    }
  }

  function emit(input, type, summary, payload) {
    return appendRunEvent({
      projectId: input.projectId, missionId: input.missionId, runId: input.runId,
      source: 'server', requestId: input.requestId, type, summary, payload: { ...payload, actor: input.actor }
    });
  }

  // All field names below come from internal state transitions. Never spread a request into SQL.
  function change(row, changes, status, decisionId = null) {
    const {run, dispatch, now} = row;
    if (run.version >= Number.MAX_SAFE_INTEGER) conflict('RUN_VERSION_EXHAUSTED', 'Run 版本已达上限');
    const assignments = Object.keys(changes).map(k => k + '=?').join(',');
    const result = db.prepare(`UPDATE agent_runs SET ` + assignments + `,updated_at=?,version=version+1
      WHERE id=? AND version=? AND lease_generation=? AND lease_owner IS ? AND lease_expires_at IS ?
      RETURNING version, lease_generation, lease_expires_at`)
      .get(...Object.values(changes), now, run.id, run.version, run.lease_generation, run.lease_owner, run.lease_expires_at);
    if (!result) conflict('RUN_VERSION_CONFLICT', '执行状态已变化');
    if (dispatch && dispatch.status !== status) {
      const update = db.prepare(`UPDATE run_dispatches SET status=?, updated_at=?,
        recovery_decision_id=COALESCE(?,recovery_decision_id) WHERE run_id=? AND status=?`)
        .run(status, now, decisionId, run.id, dispatch.status);
      if (update.changes !== 1) conflict('DISPATCH_CONFLICT', '派发状态已变化');
    }
    return { runId:run.id, status, version:result.version, generation:result.lease_generation,
      expiresAt:result.lease_expires_at };
  }

  function command(operation, fields, apply) {
    return input => runTransaction(() => {
      const ids = scope(input, 'actor idempotencyKey requestId ' + fields);
      const actor = text(input.actor, 'actor', 256);
      const key = text(input.idempotencyKey, 'idempotencyKey', 256);
      const {requestId, ...body} = input;
      if (requestId != null) text(requestId, 'requestId');
      const hash = createHash('sha256').update(canonicalJson({operation, body})).digest('hex');
      const previous = db.prepare(`SELECT request_hash, receipt_json FROM execution_commands
        WHERE project_id=? AND mission_id=? AND actor=? AND command_key=?`).get(...ids, actor, key);
      if (previous) {
        if (previous.request_hash !== hash) conflict('IDEMPOTENCY_KEY_CONFLICT', '相同请求键已用于其他操作或内容');
        return { ...JSON.parse(previous.receipt_json), replayed:true, launchGranted:false };
      }
      const receipt = apply(input, operation === 'create' ? null : load(input));
      const written = db.prepare(`INSERT INTO execution_commands
        (project_id, mission_id, actor, command_key, operation, request_hash, run_id, receipt_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...ids, actor, key, operation, hash, receipt.runId, canonicalJson(receipt), currentTime());
      if (written.changes !== 1) conflict('COMMAND_NOT_RECORDED', '无法保存操作回执');
      return { ...receipt, replayed:false, launchGranted:operation === 'launch' };
    });
  }

  const createAgentRunOnce = command('create', 'run', input => {
    if (!input.run || Object.getPrototypeOf(input.run) !== Object.prototype ||
        ['missionId','projectId','requestId'].some(field => Object.hasOwn(input.run, field))) {
      invalid('run 参数不能覆盖请求作用域');
    }
    const run = createAgentRun({ ...input.run, projectId:input.projectId, missionId:input.missionId, requestId:input.requestId });
    return { runId:run.id, attempt:run.attempt, version:run.version };
  });

  const enqueueRunDispatch = command('enqueue', 'runId expectedVersion', (input, row) => {
    const {run, dispatch, now} = row;
    if (dispatch || run.state !== 'pending' || run.lease_owner || run.process_id || run.executor_session_id ||
        run.version !== integer(input.expectedVersion,'expectedVersion')) {
      conflict('DISPATCH_CONFLICT', 'Run 已派发或版本不匹配');
    }
    checkEligibility(run);
    const receipt = change(row, {state:'dispatching'}, 'queued');
    const inserted = db.prepare(`INSERT INTO run_dispatches
      (run_id, project_id, mission_id, logical_run_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)`).run(run.id, run.project_id, run.mission_id, run.logical_run_key, now, now);
    if (inserted.changes !== 1) conflict('DISPATCH_CONFLICT', '无法保存派发记录');
    emit(input, 'run.queued', '已写入派发队列', {attempt:run.attempt});
    return receipt;
  });

  function expiry(now, input) {
    return new Date(Date.parse(now) + integer(input.ttlSeconds, 'ttlSeconds', 1, 86400) * 1000).toISOString();
  }

  const claimRunLease = command('claim', 'runId ttlSeconds', (input, row) => {
    const {run, dispatch, now} = row;
    if (dispatch?.status !== 'queued' || run.state !== 'dispatching' || run.lease_owner) {
      conflict('DISPATCH_NOT_QUEUED', 'Run 不在待领取队列');
    }
    checkEligibility(run, true);
    if (run.lease_generation >= Number.MAX_SAFE_INTEGER) conflict('RUN_LEASE_EXHAUSTED', '租约代际已达上限');
    const receipt = change(row, { lease_owner:input.actor, worker_id:input.actor,
      lease_expires_at:expiry(now,input), lease_generation:run.lease_generation+1, last_heartbeat_at:now }, 'claimed');
    emit(input, 'run.lease_claimed', '已领取执行租约', {generation:receipt.generation});
    return receipt;
  });

  const fenced = 'runId expectedGeneration';
  const clearLease = {lease_owner:null, lease_expires_at:null};
  function renewRunLease(input) {
    return runTransaction(() => {
      scope(input, 'actor runId expectedGeneration ttlSeconds');
      const row = load(input);
      assertLease(input, row, ['claimed','starting','running']);
      const proposed = expiry(row.now,input);
      return change(row, {last_heartbeat_at:row.now,
        lease_expires_at:proposed > row.run.lease_expires_at ? proposed : row.run.lease_expires_at}, row.dispatch.status);
    });
  }

  function requeue(input, row, expired) {
    const receipt = change(row, {...clearLease, worker_id:null}, 'queued');
    emit(input, expired ? 'run.lease_expired' : 'run.lease_released', '启动前租约结束，重新排队',
      {generation:receipt.generation, previousOwner:row.run.lease_owner});
    return receipt;
  }

  const releaseRunLease = command('release', fenced, (input,row) => {
    assertLease(input,row,['claimed']);
    return requeue(input,row,false);
  });

  const cancelQueuedDispatch = command('cancel', 'runId expectedVersion', (input,row) => {
    if (row.dispatch?.status !== 'queued' || row.run.version !== integer(input.expectedVersion,'expectedVersion')) {
      conflict('DISPATCH_CONFLICT', '只能取消当前版本的待领取记录');
    }
    const receipt = change(row,{state:'cancelled',ended_at:row.now},'closed');
    emit(input,'run.cancelled','取消待领取记录',{});
    return receipt;
  });

  const beginRunLaunch = command('launch', fenced, (input,row) => {
    assertLease(input,row,['claimed']);
    checkEligibility(row.run, true);
    const receipt = change(row,{state:'dispatching'},'starting');
    emit(input,'run.launch_requested','已记录启动意图，尚未确认进程启动',{generation:receipt.generation});
    return receipt;
  });

  const confirmRunStarted = command('started', fenced+' executorSessionId processId', (input,row) => {
    assertLease(input,row,['starting']);
    const session = input.executorSessionId == null ? null : text(input.executorSessionId,'executorSessionId',512);
    const pid = input.processId == null ? null : integer(input.processId,'processId');
    const receipt = change(row,{state:'running',started_at:row.now,executor_session_id:session,process_id:pid},'running');
    emit(input,'run.started','执行器已确认启动',
      {generation:receipt.generation,processId:pid,sessionId:session});
    return receipt;
  });

  const recordRunLaunchFailure = command('launch-failed',
    fenced+' failureCode failureSummary', (input,row) => {
      assertLease(input,row,['starting']);
      const code = text(input.failureCode,'failureCode',128);
      const summary = text(input.failureSummary,'failureSummary',1024);
      emit(input,'run.launch_failed','启动许可已发出，但执行器未创建进程',
        {generation:row.run.lease_generation,failureCode:code,requiresRecovery:true});
      // v11 deliberately has no starting -> closed transition. After a permit
      // exists, retain the slot and recovery evidence until a human confirms
      // that no process or session survived.
      const receipt = markUncertainRow(input,row,{
        priorStatus:row.dispatch.status,generation:row.run.lease_generation,
        workerId:row.run.worker_id,processId:row.run.process_id,
        sessionId:row.run.executor_session_id,worktree:row.run.worktree_path,
        branch:row.run.branch,baseCommit:row.run.base_commit,mode:'launch_failed',
        failureCode:code
      },code,summary);
      return receipt;
    });

  const recordRunExit = command('exit', fenced+' exitCode', (input,row) => {
    assertLease(input,row,['running']);
    const code = input.exitCode == null
      ? null
      : integer(input.exitCode,'exitCode',-Number.MAX_SAFE_INTEGER);
    // A clean process exit still requires independent verification.
    const receipt = code === 0 || code === null
      ? change(row,{...clearLease,state:'blocked'},'exited')
      : change(row,{...clearLease,state:'failed',exit_code:code,ended_at:row.now,failure_code:'EXECUTOR_EXIT'},'closed');
    emit(input,'executor.exited','记录执行器退出结果',
      {exitCode:code,outcome:code === 0 || code === null ? 'awaiting_verification' : 'failed',
        generation:receipt.generation});
    return receipt;
  });

  const recordFailedRun = command('failed', fenced+' failureCode failureSummary exitCode', (input,row) => {
    assertLease(input,row,['running']);
    const code = text(input.failureCode,'failureCode',128);
    const summary = text(input.failureSummary,'failureSummary',1024);
    const exitCode = input.exitCode == null ? null
      : integer(input.exitCode,'exitCode',-Number.MAX_SAFE_INTEGER);
    const receipt = change(row,{...clearLease,state:'failed',ended_at:row.now,
      failure_code:code,failure_summary:summary,...(exitCode === null ? {} : {exit_code:exitCode})},'closed');
    emit(input,'executor.exited','记录执行器失败退出',
      {exitCode,failureCode:code,outcome:'failed',generation:receipt.generation});
    return receipt;
  });

  const requestRunCancellation = command('cancel-requested', fenced, (input,row) => {
    assertLease(input,row,['starting','running']);
    emit(input,'run.cancel.requested','已记录取消请求，等待确认执行停止',
      {generation:row.run.lease_generation});
    return {runId:row.run.id,status:'cancel_requested',version:row.run.version,
      generation:row.run.lease_generation,expiresAt:row.run.lease_expires_at};
  });

  const confirmRunCancellation = command('cancel-confirmed', fenced, (input,row) => {
    assertLease(input,row,['starting','running']);
    const receipt = change(row,{...clearLease,state:'cancelled',ended_at:row.now,
      failure_code:'RUN_CANCELLED',failure_summary:'执行器已确认停止'},'closed');
    emit(input,'run.cancel.confirmed','已确认取消并停止执行',{generation:receipt.generation});
    return receipt;
  });

  // Only worker writes pass through this interface. Generic 1.4 writes are
  // restricted to runs that have not entered the dispatch lifecycle.
  function workerWrite(input, field, apply) {
    return runTransaction(() => {
      scope(input,'actor runId expectedGeneration '+field);
      const row = load(input);
      assertLease(input,row,['running']);
      const data = input[field];
      if (!data || Object.getPrototypeOf(data) !== Object.prototype ||
          ['runId','missionId','projectId','createdBy','source'].some(key => Object.hasOwn(data,key))) {
        invalid('Worker 不能覆盖执行身份');
      }
      // Callers must supply stable IDs even when the first response is lost.
      text(data.id, field + '.id');
      return apply({...data,projectId:input.projectId,missionId:input.missionId,runId:input.runId,
        ...(field === 'event' ? {source:'worker'} : {createdBy:input.actor})}, true);
    });
  }

  function recoverExpiredRunLeases(input) {
    return runTransaction(() => {
      const ids = scope(input,'');
      const now = currentTime();
      const expired = db.prepare(`SELECT d.run_id FROM run_dispatches d JOIN agent_runs r ON d.run_id=r.id
        WHERE d.project_id=? AND d.mission_id=? AND d.status IN ('claimed','starting','running')
        AND (r.lease_expires_at IS NULL OR r.lease_expires_at<=?) ORDER BY d.run_id`).all(...ids,now);
      return expired.map(({run_id:runId}) => {
        const target = {...input,runId,actor:'system:recovery'};
        const row = load(target);
        const {run,dispatch} = row;
        if (dispatch.status === 'claimed' && !run.process_id && !run.executor_session_id && !run.started_at) {
          return requeue(target,row,true);
        }
        return markUncertainRow(target,row,{
          priorStatus:dispatch.status,generation:run.lease_generation,
          workerId:run.worker_id,processId:run.process_id,sessionId:run.executor_session_id,
          worktree:run.worktree_path,branch:run.branch,baseCommit:run.base_commit,mode:'lease_expired'
        },'EXECUTION_UNCERTAIN','Lease expired after launch intent');
      });
    });
  }

  function markUncertainRow(input,row,evidence,failureCode,failureSummary) {
    const decisionId = generatedId('decision');
    const decision = db.prepare(`INSERT INTO human_decisions
      (id,project_id,mission_id,run_id,task_id,plan_id,type,title,question,context_json,requested_by,requested_at)
      VALUES (?,?,?,?,?,?,'run_recovery','执行状态待核实','确认旧进程和会话均已停止，且工作区已保留？',?,'system:recovery',?)`)
      .run(decisionId,input.projectId,input.missionId,row.run.id,row.run.task_id,row.run.plan_id,
        canonicalJson(evidence),row.now);
    if (decision.changes !== 1) conflict('RECOVERY_FAILED','未创建恢复决策');
    const receipt = change(row,{...clearLease,state:'blocked',failure_code:failureCode,
      failure_summary:failureSummary},'uncertain',decisionId);
    emit(input,'run.recovery_required','执行结果不明，等待人工核实',
      {decisionId,generation:receipt.generation});
    return {...receipt,decisionId};
  }

  const markRunUncertain = command('uncertain',
    fenced+' failureCode failureSummary', (input,row) => {
      assertLease(input,row,['starting','running']);
      const code = text(input.failureCode,'failureCode',128);
      const summary = text(input.failureSummary,'failureSummary',1024);
      return markUncertainRow(input,row,{
        priorStatus:row.dispatch.status,generation:row.run.lease_generation,
        workerId:row.run.worker_id,processId:row.run.process_id,
        sessionId:row.run.executor_session_id,worktree:row.run.worktree_path,
        branch:row.run.branch,baseCommit:row.run.base_commit,mode:'adapter_connection_lost'
      },code,summary);
    });

  const retireUncertainRun = command('retire','runId decisionId', (input,row) => {
    const {run,dispatch} = row;
    const decision = db.prepare(`SELECT resolution_json FROM human_decisions
      WHERE project_id=? AND mission_id=? AND run_id=? AND id=? AND type='run_recovery' AND status='approved'`)
      .get(run.project_id,run.mission_id,run.id,text(input.decisionId,'decisionId'));
    const resolution = decision && JSON.parse(decision.resolution_json);
    if (dispatch?.status !== 'uncertain' || dispatch.recovery_decision_id !== input.decisionId ||
        resolution?.stopped !== true || resolution?.workspacePreserved !== true ||
        typeof resolution.evidence !== 'string' || !resolution.evidence.trim()) {
      conflict('RECOVERY_NOT_CONFIRMED','需要已批准的停止证据和工作区保留确认');
    }
    const receipt = change(row,{state:'failed',ended_at:row.now,failure_code:'RECOVERY_RETIRED',
      failure_summary:'Stopped execution confirmed during recovery'},'closed');
    emit(input,'run.retired','已核实旧执行停止，保留本次历史',{decisionId:input.decisionId});
    return receipt;
  });

  function inspectRunRecovery(input) {
    const ids = scope(input,'');
    const now = currentTime();
    return db.prepare(`SELECT r.id AS runId,r.state,r.lease_generation AS generation,r.lease_expires_at AS expiresAt,
      r.executor_session_id AS sessionId,r.process_id AS processId,r.worktree_path AS worktreePath,
      d.status,d.recovery_decision_id AS decisionId
      FROM agent_runs r LEFT JOIN run_dispatches d ON d.run_id=r.id
      WHERE r.project_id=? AND r.mission_id=? AND r.state NOT IN ('completed','failed','cancelled')
      ORDER BY r.created_at,r.id`).all(...ids).map(row => {
        let action;
        if (!row.status) action = row.state === 'pending' ? 'not_queued' : 'inspect_unmanaged';
        else if (row.status === 'queued') action = 'queued';
        else if (row.status === 'uncertain') action = 'manual_review';
        else if (row.status === 'exited') action = 'verify';
        else if (row.expiresAt && row.expiresAt > now) action = 'lease_active';
        else action = row.status === 'claimed' && !row.processId && !row.sessionId ? 'requeue' : 'manual_review';
        return {...row,action};
      });
  }

  function getRunDispatch(input) {
    const ids = scope(input,'runId');
    requireRun(ids, text(input.runId,'runId'));
    const row = get(ids,input.runId);
    return row ? { ...row } : null;
  }

  function recoverDispatchesOnStartup() {
    const missions = db.prepare(`SELECT DISTINCT d.project_id AS projectId,d.mission_id AS missionId
      FROM run_dispatches d JOIN agent_runs r ON r.id=d.run_id
      WHERE d.status IN ('claimed','starting','running')
      AND (r.lease_expires_at IS NULL OR r.lease_expires_at<=?)`).all(currentTime());
    return missions.flatMap(recoverExpiredRunLeases);
  }

  function listQueuedDispatches(input) {
    const ids = scope(input,'limit');
    return db.prepare(`SELECT run_id AS runId,created_at AS createdAt FROM run_dispatches
      WHERE project_id=? AND mission_id=? AND status='queued' ORDER BY created_at,run_id LIMIT ?`)
      .all(...ids, integer(input.limit ?? 50,'limit',1,200));
  }

  return {
    createAgentRunOnce, enqueueRunDispatch, listQueuedDispatches, cancelQueuedDispatch,
    claimRunLease, renewRunLease, releaseRunLease, beginRunLaunch, confirmRunStarted, recordRunExit,
    recordFailedRun, recordRunLaunchFailure, requestRunCancellation, confirmRunCancellation,
    markRunUncertain, getRunDispatch,
    recoverExpiredRunLeases, recoverDispatchesOnStartup, inspectRunRecovery, retireUncertainRun,
    appendWorkerEvent: input => workerWrite(input,'event',appendRunEvent),
    createWorkerArtifact: input => workerWrite(input,'artifact',createArtifact)
  };
}
