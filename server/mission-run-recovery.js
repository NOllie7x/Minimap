import os from 'node:os';
import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { requireTrustedMissionRunContext } from './mission-run-launcher.js';
import { digestJson } from './run-lifecycle-policy.js';
import { createRuntimeError } from './runtime-errors.js';
import { resolveContainedPath } from './security-policy.js';
import { encodeWorktreeIdSegment } from './worktree-manager.js';

const TERMINAL_RUN_STATES = new Set(['completed','failed','cancelled']);

function iso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw createRuntimeError('CLOCK_FAILURE','恢复时钟无效',{ status:500 });
  }
  return date.toISOString();
}

function pathRef(value) {
  return typeof value === 'string' && value ? digestJson(value) : null;
}

function leaseState(record, now) {
  if (!record.lease_owner || !record.lease_expires_at) return 'none';
  return record.lease_expires_at > now ? 'active' : 'expired';
}

function occupiesSlot(record) {
  if (record.dispatch_status) {
    return ['claimed','starting','running','uncertain'].includes(record.dispatch_status);
  }
  return record.state !== 'pending' && !TERMINAL_RUN_STATES.has(record.state);
}

function requireMissionInstance(trusted, value) {
  if (typeof value !== 'string' || !value || value.length > 256
      || value !== trusted.missionId) {
    throw createRuntimeError('PERMISSION_DENIED',
      '恢复命令 missionId 与受信 Mission Run 上下文不一致');
  }
  return value;
}

function baseClassification(record, now) {
  const lease = leaseState(record, now);
  const status = record.dispatch_status;
  const common = {
    runId:record.id,
    projectId:record.project_id,
    missionId:record.mission_id,
    taskId:record.task_id,
    attempt:Number(record.attempt),
    generation:Number(record.lease_generation),
    runState:record.state,
    dispatchStatus:status ?? null,
    lease,
    leaseOwnerRef:pathRef(record.lease_owner),
    leaseExpiresAt:record.lease_expires_at ?? null,
    occupiesSlot:occupiesSlot(record),
    sessionId:record.executor_session_id ?? null,
    processId:record.process_id ?? null,
    recoveryDecisionId:record.recovery_decision_id ?? null,
    workspaceRef:pathRef(record.worktree_path)
  };
  let classification;
  let recommendedAction;
  let confidence = 'deterministic';
  let reason;
  let requiresManualReview = false;
  if (!status) {
    if (TERMINAL_RUN_STATES.has(record.state)) {
      classification = record.state === 'completed'
        ? 'verified_complete'
        : record.state === 'cancelled' ? 'cancelled_closed' : 'failed_closed';
      recommendedAction = 'none';
      reason = 'closed_history_without_dispatch';
    } else if (record.state === 'pending') {
      classification = 'not_queued';
      recommendedAction = 'none';
      reason = 'pending_without_dispatch';
    } else {
      classification = 'legacy_unmanaged';
      recommendedAction = 'manual_review';
      confidence = 'unverified';
      reason = 'active_run_without_dispatch';
      requiresManualReview = true;
    }
  } else if (status === 'queued') {
    classification = 'queued_no_permit';
    recommendedAction = 'wait_for_explicit_claim';
    reason = 'queued';
  } else if (status === 'claimed') {
    if (lease === 'active') {
      classification = 'claimed_active';
      recommendedAction = 'observe_lease';
      reason = 'claimed_lease_active';
    } else if (!record.process_id && !record.executor_session_id && !record.started_at) {
      classification = 'safe_requeue_candidate';
      recommendedAction = 'requeue_without_new_attempt';
      reason = 'claimed_before_permit_and_expired';
    } else {
      classification = 'manual_recovery';
      recommendedAction = 'verify_process_and_session';
      confidence = 'unverified';
      reason = 'claimed_identity_exists_after_expiry';
      requiresManualReview = true;
    }
  } else if (status === 'starting') {
    if (lease === 'active') {
      classification = 'starting_active';
      recommendedAction = 'observe_lease';
      reason = 'permit_issued_lease_active';
    } else {
      classification = 'manual_recovery';
      recommendedAction = 'verify_process_and_session';
      confidence = 'unverified';
      reason = 'permit_issued_lease_expired';
      requiresManualReview = true;
    }
  } else if (status === 'running') {
    if (lease === 'active') {
      classification = record.state === 'waiting_input'
        ? 'waiting_input_active' : 'running_active';
      recommendedAction = record.state === 'waiting_input'
        ? 'observe_waiting_session' : 'observe_running';
      reason = record.state === 'waiting_input'
        ? 'waiting_input_lease_active' : 'running_lease_active';
    } else {
      classification = 'manual_recovery';
      recommendedAction = 'verify_process_and_session';
      confidence = 'unverified';
      reason = 'running_lease_expired';
      requiresManualReview = true;
    }
  } else if (status === 'uncertain') {
    classification = 'manual_recovery';
    recommendedAction = 'verify_then_retire_explicitly';
    confidence = 'unverified';
    reason = 'dispatch_uncertain';
    requiresManualReview = true;
  } else if (status === 'exited') {
    classification = 'awaiting_verification';
    recommendedAction = 'independent_verification';
    reason = 'trusted_exit_without_acceptance';
  } else {
    classification = record.state === 'completed'
      ? 'verified_complete'
      : record.state === 'cancelled' ? 'cancelled_closed' : 'failed_closed';
    recommendedAction = 'none';
    reason = 'closed_history';
  }
  return {
    ...common,
    classification,
    confidence,
    recommendedAction,
    reason,
    requiresManualReview
  };
}

function normalizeProbe(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const bounded = (input,max = 512) =>
    typeof input === 'string' && input.length <= max ? input : null;
  return {
    verified:value.verified === true,
    resumeProtocol:value.resumeProtocol === true,
    hostId:bounded(value.hostId) || null,
    instanceId:bounded(value.instanceId) || null,
    runId:bounded(value.runId) || null,
    attempt:Number.isSafeInteger(value.attempt) ? value.attempt : null,
    generation:Number.isSafeInteger(value.generation) ? value.generation : null,
    sessionId:bounded(value.sessionId) || null,
    processId:Number.isSafeInteger(value.processId) ? value.processId : null,
    observedAt:bounded(value.observedAt,128) || null
  };
}

export function createMissionRunRecoveryService({
  repository,
  runtimeMatrix,
  worktreeManager = null,
  workspaceObserver = null,
  processProbe = null,
  orphanProcessProvider = null,
  managedRoots = [],
  hostIdentity = os.hostname(),
  probeMaxAgeMs = 30000,
  clock = () => new Date()
}) {
  if (!repository || !runtimeMatrix) {
    throw new Error('Mission Run 恢复服务需要 repository 与 runtimeMatrix');
  }
  if (!Array.isArray(managedRoots) || managedRoots.some(root =>
    typeof root !== 'string' || !path.isAbsolute(root))) {
    throw new Error('managedRoots 必须是服务端明确配置的绝对路径数组');
  }
  const probeSpec = processProbe
    ? (typeof processProbe === 'function' ? processProbe : processProbe.inspect)
    : null;
  if (processProbe && typeof probeSpec !== 'function') {
    throw new Error('processProbe 必须提供可调用 inspect');
  }
  if (!Number.isSafeInteger(probeMaxAgeMs) || probeMaxAgeMs < 1 || probeMaxAgeMs > 600000) {
    throw new Error('probeMaxAgeMs 必须在 1..600000 之间');
  }

  async function inspectWorkspace(record) {
    if (worktreeManager) {
      try {
        const result = await worktreeManager.inspectRunForRecovery({
          projectId:record.project_id,
          missionId:record.mission_id,
          runId:record.id
        });
        return {
          available:true,
          accepted:true,
          clean:result.status.clean,
          reason:result.status.clean ? null : 'WORKTREE_DIRTY',
          branch:result.branch,
          headCommit:result.head,
          baseCommitPresent:true,
          branchDrift:false,
          headDrift:Boolean(record.head_commit && record.head_commit !== result.head),
          modifiedCount:result.status.categories.staged
            + result.status.categories.unstaged + result.status.categories.conflicts,
          untrackedCount:result.status.categories.untracked,
          snapshotDigest:result.status.digest,
          files:result.status.entries.slice(0,64)
        };
      } catch (error) {
        return {
          available:false,accepted:false,clean:false,
          reason:error?.code || 'MANAGED_WORKSPACE_INVALID',
          snapshotDigest:null
        };
      }
    }
    if (!workspaceObserver || !record.worktree_path) return null;
    try {
      const mission = repository.getMission(record.project_id,record.mission_id);
      if (!mission?.workspaceRoot) {
        return {
          available:false,accepted:false,clean:false,
          reason:'MISSION_WORKSPACE_UNAVAILABLE',snapshotDigest:null
        };
      }
      const workspacePath = await resolveContainedPath(
        mission.workspaceRoot,record.worktree_path,'recovery workspace'
      );
      const result = await workspaceObserver.inspect({
        workspacePath,
        expectedBranch:record.branch ?? null,
        expectedHead:record.head_commit ?? null,
        baseCommit:record.base_commit ?? null
      });
      return {
        ...result,
        files:Array.isArray(result.files) ? result.files.slice(0,64) : []
      };
    } catch (error) {
      return {
        available:false,accepted:false,clean:false,
        reason:error?.code || 'WORKSPACE_INSPECTION_FAILED',
        snapshotDigest:null
      };
    }
  }

  function resumeCapabilityAllowed(record) {
    if (record.run_type === 'execution') {
      try {
        const bound = repository.getRunExecutionPolicy({
          projectId:record.project_id,missionId:record.mission_id,runId:record.id
        });
        if (!bound?.policy) return false;
      } catch {
        return false;
      }
    }
    const run = repository.getAgentRun({
      projectId:record.project_id,missionId:record.mission_id,id:record.id
    });
    if (!run) return false;
    const comparison = runtimeMatrix.compareRequirements(run.profileSnapshot,{
      supports_resume:'supported'
    });
    return comparison.reason === 'matched' && comparison.matches === true;
  }

  async function inspectProbe(record, classification, now) {
    if (!probeSpec || !record.executor_session_id) return {
      attempted:false, verified:false, reason:'NOT_APPLICABLE'
    };
    try {
      const raw = await probeSpec({
        projectId:record.project_id,
        missionId:record.mission_id,
        runId:record.id,
        attempt:Number(record.attempt),
        generation:Number(record.lease_generation),
        sessionId:record.executor_session_id,
        processId:record.process_id ?? null,
        workspacePath:record.worktree_path ?? null,
        observedAt:now
      });
      const probe = normalizeProbe(raw);
      if (!probe) {
        return { attempted:true, verified:false, reason:'MALFORMED_PROBE' };
      }
      const exact = probe.verified === true && probe.hostId === hostIdentity
        && Boolean(probe.instanceId)
        && probe.runId === record.id
        && probe.attempt === Number(record.attempt)
        && probe.generation === Number(record.lease_generation)
        && probe.sessionId === record.executor_session_id
        && (record.process_id == null || probe.processId === record.process_id);
      if (!exact) {
        return {
          ...probe, attempted:true, verified:false,
          reason:'PROBE_IDENTITY_MISMATCH'
        };
      }
      const probeTime = Date.parse(probe.observedAt || '');
      if (!Number.isFinite(probeTime) || probeTime > Date.parse(now)
          || Date.parse(now) - probeTime > probeMaxAgeMs) {
        return {
          ...probe, attempted:true, verified:false,
          reason:'PROBE_EVIDENCE_STALE'
        };
      }
      if (!probe.resumeProtocol) {
        return {
          ...probe, attempted:true, verified:false,
          reason:'RESUME_PROTOCOL_UNVERIFIED'
        };
      }
      if (!resumeCapabilityAllowed(record)) {
        return {
          ...probe, attempted:true, verified:false,
          reason:'RESUME_CAPABILITY_UNKNOWN'
        };
      }
      if (!['running_active','waiting_input_active','starting_active'].includes(
        classification.classification
      )) {
        return {
          ...probe, attempted:true, verified:false,
          reason:'RUN_NOT_ACTIVE'
        };
      }
      return {
        ...probe, attempted:true, verified:true, reason:'EXACT_SESSION_MATCH'
      };
    } catch (error) {
      return {
        attempted:true, verified:false,
        reason:error?.code || 'PROBE_FAILED'
      };
    }
  }

  async function observe(record, options = {}) {
    const now = iso(clock());
    let classification = baseClassification(record,now);
    const probe = options.useProbe === false
      ? { attempted:false, verified:false, reason:'DISABLED' }
      : await inspectProbe(record,classification,now);
    const priorObservation = repository.listRunEventsAfterCursor({
      projectId:record.project_id,
      missionId:record.mission_id,
      runId:record.id,
      type:'run.recovery_observed',
      limit:200
    }).at(-1)?.payload ?? null;
    if (probe.verified) {
      classification = {
        ...classification,
        classification:'recoverable_session_candidate',
        confidence:'verified',
        recommendedAction:'reattach_same_session_candidate',
        reason:'exact_session_identity_and_capability',
        requiresManualReview:false,
        probeReason:probe.reason,
        observedAt:now
      };
    } else {
      classification = {
        ...classification,
        probeAttempted:probe.attempted,
        probeReason:probe.reason,
        observedAt:now
      };
    }
    const workspace = options.useWorkspace === false
      ? null : await inspectWorkspace(record);
    if (classification.classification === 'recoverable_session_candidate') {
      let downgrade = null;
      if (priorObservation?.probe?.instanceRef
          && priorObservation.probe.instanceRef !== digestJson(probe.instanceId)) {
        downgrade = 'PROBE_INSTANCE_DRIFT';
      } else if (!workspace || workspace.available !== true || workspace.accepted !== true) {
        downgrade = workspace?.reason || 'WORKSPACE_EVIDENCE_UNAVAILABLE';
      } else if (priorObservation?.workspace?.snapshotDigest
          && priorObservation.workspace.snapshotDigest !== workspace.snapshotDigest) {
        downgrade = 'WORKSPACE_SNAPSHOT_DRIFT';
      }
      if (downgrade) {
        classification = {
          ...classification,
          classification:'manual_recovery',
          confidence:'drift_detected',
          recommendedAction:'verify_process_and_workspace',
          reason:downgrade,
          requiresManualReview:true,
          probeReason:downgrade
        };
      }
    }
    return {
      ...classification,
      workspace:workspace ? {
        available:workspace.available,
        accepted:workspace.accepted,
        clean:workspace.clean,
        reason:workspace.reason ?? null,
        branch:workspace.branch ?? null,
        headCommit:workspace.headCommit ?? null,
        baseCommitPresent:workspace.baseCommitPresent ?? null,
        branchDrift:workspace.branchDrift ?? null,
        headDrift:workspace.headDrift ?? null,
        modifiedCount:workspace.modifiedCount ?? null,
        untrackedCount:workspace.untrackedCount ?? null,
        snapshotDigest:workspace.snapshotDigest ?? null,
        files:workspace.files ?? []
      } : null,
      probe:probe.attempted ? {
        verified:probe.verified,
        instanceRef:probe.instanceId ? digestJson(probe.instanceId) : null,
        hostRef:probe.hostId ? digestJson(probe.hostId) : null,
        observedAt:probe.observedAt,
        reason:probe.reason
      } : null
    };
  }

  async function persistObservation(record, observation) {
    const key = digestJson([
      record.id,record.attempt,record.lease_generation,observation.classification,
      observation.dispatchStatus,observation.lease,
      observation.probe?.instanceRef ?? null,
      observation.workspace?.snapshotDigest ?? null
    ]);
    return repository.recordRecoveryEvent({
      projectId:record.project_id,
      missionId:record.mission_id,
      runId:record.id,
      eventType:'run.recovery_observed',
      eventKey:key,
      summary:'记录 Run 重启恢复观测',
      payload:{
        classification:observation.classification,
        confidence:observation.confidence,
        recommendedAction:observation.recommendedAction,
        reason:observation.reason,
        runState:observation.runState,
        dispatchStatus:observation.dispatchStatus,
        lease:observation.lease,
        leaseOwnerRef:observation.leaseOwnerRef,
        leaseExpiresAt:observation.leaseExpiresAt,
        occupiesSlot:observation.occupiesSlot,
        attempt:observation.attempt,
        generation:observation.generation,
        recoveryDecisionId:observation.recoveryDecisionId,
        workspaceRef:observation.workspaceRef,
        probe:observation.probe,
        workspace:observation.workspace ? {
          available:observation.workspace.available,
          accepted:observation.workspace.accepted,
          clean:observation.workspace.clean,
          reason:observation.workspace.reason,
          modifiedCount:observation.workspace.modifiedCount,
          untrackedCount:observation.workspace.untrackedCount,
          snapshotDigest:observation.workspace.snapshotDigest
        } : null,
        observedAt:observation.observedAt
      }
    });
  }

  async function scanPages(filter, options) {
    const records = [];
    let afterRunId = null;
    for (;;) {
      const page = repository.listRunRecoveryRecords({
        ...filter,limit:200, ...(afterRunId ? { afterRunId } : {})
      });
      for (const record of page) {
        const observation = await observe(record,options);
        if (options.persist && (observation.requiresManualReview
            || observation.classification === 'recoverable_session_candidate'
            || observation.classification === 'awaiting_verification')) {
          await persistObservation(record,observation);
        }
        records.push(observation);
      }
      if (page.length < 200) break;
      afterRunId = page.at(-1).id;
    }
    return records;
  }

  function countClassifications(records) {
    const counts = {};
    for (const record of records) {
      counts[record.classification] = (counts[record.classification] || 0) + 1;
    }
    return counts;
  }

  async function recoverOnStartup() {
    const mutations = repository.recoverDispatchesOnStartup();
    const records = await scanPages({},{
      useProbe:false,useWorkspace:false,persist:false
    });
    return {
      scanned:records.length,
      mutations,
      counts:countClassifications(records),
      startedProcesses:0
    };
  }

  async function scanMission(trustedInput,{ missionId }) {
    const trusted = requireTrustedMissionRunContext(
      trustedInput,'recovery-scan',['manager','admin']
    );
    requireMissionInstance(trusted,missionId);
    const mutations = repository.recoverExpiredRunLeases({
      projectId:trusted.projectId,missionId
    });
    const records = await scanPages({ projectId:trusted.projectId,missionId },{
      useProbe:true,useWorkspace:true,persist:true
    });
    return {
      missionId,
      scanned:records.length,
      mutations,
      counts:countClassifications(records),
      records,
      startedProcesses:0
    };
  }

  async function inspectMission(trustedInput,{ missionId }) {
    const trusted = requireTrustedMissionRunContext(
      trustedInput,'recovery-inspect',['manager','admin','worker']
    );
    requireMissionInstance(trusted,missionId);
    const records = await scanPages({ projectId:trusted.projectId,missionId },{
      useProbe:true,useWorkspace:true,persist:true
    });
    return {
      missionId,scanned:records.length,counts:countClassifications(records),
      records,startedProcesses:0
    };
  }

  async function diagnose(trustedInput,{ missionId }) {
    const trusted = requireTrustedMissionRunContext(
      trustedInput,'recovery-diagnose',['manager','admin']
    );
    requireMissionInstance(trusted,missionId);
    const records = await scanPages({ projectId:trusted.projectId,missionId },{
      useProbe:true,useWorkspace:true,persist:false
    });
    const diagnostics = [];
    const add = async diagnostic => {
      const key = digestJson([
        trusted.projectId,missionId,diagnostic.kind,diagnostic.runId ?? null,
        diagnostic.resourceRef ?? null,diagnostic.generation ?? null,
        diagnostic.classification ?? null
      ]);
      const payload = { ...diagnostic,diagnosticKey:key };
      const event = await repository.recordRecoveryEvent({
        projectId:trusted.projectId,missionId,runId:diagnostic.runId ?? null,
        eventType:'run.recovery.diagnostic',eventKey:key,
        summary:'记录 Mission Run 恢复诊断',
        payload
      });
      diagnostics.push({ ...payload,eventId:event.id,observedAt:event.createdAt });
    };
    for (const record of records) {
      if (record.requiresManualReview) {
        await add({
          kind:'manual_recovery_required',
          runId:record.runId,
          generation:record.generation,
          classification:record.classification,
          confidence:record.confidence,
          recommendedAction:record.recommendedAction,
          autoHandlingAllowed:false,
          reason:record.reason,
          occupiesSlot:record.occupiesSlot,
          pendingDecisionId:record.recoveryDecisionId,
          resourceRef:record.workspaceRef
        });
      }
      if (record.workspace && record.workspace.available === false) {
        await add({
          kind:'workspace_missing',
          runId:record.runId,
          generation:record.generation,
          classification:record.classification,
          confidence:'deterministic_path_check',
          recommendedAction:'restore_workspace_or_manual_verify',
          autoHandlingAllowed:false,
          reason:record.workspace.reason || 'WORKSPACE_UNAVAILABLE',
          occupiesSlot:record.occupiesSlot,
          resourceRef:record.workspaceRef
        });
      }
      if (record.dispatchStatus === 'uncertain' && !record.recoveryDecisionId) {
        await add({
          kind:'recovery_decision_missing',
          runId:record.runId,
          generation:record.generation,
          classification:'integrity_error',
          confidence:'database_constraint_violation',
          recommendedAction:'manual_database_review',
          autoHandlingAllowed:false,
          reason:'uncertain_without_decision',
          occupiesSlot:true,
          resourceRef:record.workspaceRef
        });
      }
      if (record.lease !== 'none'
          && (record.dispatchStatus === 'closed' || TERMINAL_RUN_STATES.has(record.runState))) {
        await add({
          kind:'orphan_lease',
          runId:record.runId,
          generation:record.generation,
          classification:'integrity_error',
          confidence:'database_invariant_check',
          recommendedAction:'manual_database_review',
          autoHandlingAllowed:false,
          reason:'terminal_or_closed_run_retains_lease',
          occupiesSlot:false,
          resourceRef:record.leaseOwnerRef
        });
      }
    }
    const knownWorkspaces = new Map();
    const referencedWorkspacePaths = new Set();
    for (const observation of records) {
      const raw = repository.getAgentRun({
        projectId:trusted.projectId,missionId,id:observation.runId
      })?.worktreePath;
      if (raw) {
        referencedWorkspacePaths.add(path.resolve(raw));
        if (worktreeManager) {
          try {
            await worktreeManager.inspectRunForRecovery({
              projectId:trusted.projectId,
              missionId,
              runId:observation.runId
            });
          } catch (error) {
            await add({
              kind:'workspace_missing',
              runId:observation.runId,
              generation:observation.generation,
              classification:observation.classification,
              confidence:'managed_identity_check',
              recommendedAction:'restore_workspace_or_manual_verify',
              autoHandlingAllowed:false,
              reason:error?.code || 'MANAGED_WORKSPACE_INVALID',
              occupiesSlot:observation.occupiesSlot,
              resourceRef:observation.workspaceRef
            });
          }
          continue;
        }
        let contained;
        try {
          const mission = repository.getMission(trusted.projectId,missionId);
          contained = await resolveContainedPath(
            mission?.workspaceRoot,raw,'diagnostic workspace'
          );
        } catch (error) {
          if (!observation.workspace) {
            await add({
              kind:'workspace_missing',
              runId:observation.runId,
              generation:observation.generation,
              classification:observation.classification,
              confidence:'deterministic_path_check',
              recommendedAction:'restore_workspace_or_manual_verify',
              autoHandlingAllowed:false,
              reason:error?.code || 'WORKSPACE_UNAVAILABLE',
              occupiesSlot:observation.occupiesSlot,
              resourceRef:observation.workspaceRef
            });
          }
          continue;
        }
        knownWorkspaces.set(path.resolve(contained).toLowerCase(),observation.runId);
        referencedWorkspacePaths.add(path.resolve(contained));
        if (observation.workspace?.available !== false) {
          try { await lstat(contained); }
          catch (error) {
            await add({
              kind:'workspace_missing',
              runId:observation.runId,
              generation:observation.generation,
              classification:observation.classification,
              confidence:'deterministic_path_check',
              recommendedAction:'restore_workspace_or_manual_verify',
              autoHandlingAllowed:false,
              reason:error?.code || 'WORKSPACE_UNAVAILABLE',
              occupiesSlot:observation.occupiesSlot,
              resourceRef:observation.workspaceRef
            });
          }
        }
      }
    }
    if (worktreeManager) {
      try {
        const managed = await worktreeManager.listManagedForMission({
          projectId: trusted.projectId, missionId
        });
        for (const item of managed) {
          referencedWorkspacePaths.add(path.resolve(item.path));
        }
      } catch (error) {
        await add({
          kind:'managed_ownership_unavailable',
          runId:null,
          confidence:'managed_identity_check',
          recommendedAction:'inspect_worktree_authorization',
          autoHandlingAllowed:false,
          reason:error?.code || 'MANAGED_OWNERSHIP_UNAVAILABLE'
        });
      }
    }
    for (const root of managedRoots) {
      let realRoot;
      try { realRoot = await realpath(root); }
      catch (error) {
        await add({
          kind:'managed_root_unavailable',
          runId:null,resourceRef:pathRef(path.resolve(root)),
          confidence:'deterministic_path_check',
          recommendedAction:'inspect_host_permissions',
          autoHandlingAllowed:false,
          reason:error?.code || 'ROOT_UNAVAILABLE'
        });
        continue;
      }
      const keyOf = value => path.resolve(value).toLowerCase();
      const ownedLayout = new Set();
      const terminalWorkspaces = new Set();
      const partition = path.join(
        realRoot, encodeWorktreeIdSegment('m', missionId)
      );
      ownedLayout.add(keyOf(partition));
      ownedLayout.add(keyOf(path.join(partition, 'integration')));
      for (const referenced of referencedWorkspacePaths) {
        const relative = path.relative(realRoot, referenced);
        if (relative === '..' || relative.startsWith('..' + path.sep)
            || path.isAbsolute(relative)) continue;
        terminalWorkspaces.add(keyOf(referenced));
        let cursor = path.dirname(referenced);
        while (keyOf(cursor) !== keyOf(realRoot)
            && keyOf(cursor).startsWith(keyOf(realRoot) + path.sep)) {
          ownedLayout.add(keyOf(cursor));
          cursor = path.dirname(cursor);
        }
      }
      let entries;
      try { entries = await readdir(realRoot,{withFileTypes:true}); }
      catch (error) {
        await add({
          kind:'managed_root_inaccessible',
          runId:null,resourceRef:pathRef(realRoot),
          confidence:'deterministic_path_check',
          recommendedAction:'inspect_host_permissions',
          autoHandlingAllowed:false,
          reason:error?.code || 'ROOT_UNREADABLE'
        });
        continue;
      }
      const queue = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        queue.push({
          child: path.join(realRoot,entry.name),
          entry, depth: 0
        });
      }
      let traversed = 0;
      while (queue.length) {
        if (++traversed > 4096) {
          await add({
            kind:'managed_scan_limit',
            runId:null,resourceRef:pathRef(realRoot),
            confidence:'managed_root_scan',
            recommendedAction:'manual_review',
            autoHandlingAllowed:false,
            reason:'DIRECTORY_SCAN_LIMIT'
          });
          break;
        }
        const { child, entry, depth } = queue.shift();
        let realChild;
        try { realChild = await realpath(child); }
        catch (error) {
          await add({
            kind:'managed_entry_unavailable',
            runId:null,resourceRef:pathRef(child),
            confidence:'path_exists_check',
            recommendedAction:'manual_review',
            autoHandlingAllowed:false,
            reason:error?.code || 'ENTRY_UNREALPATHABLE'
          });
          continue;
        }
        const inside = path.relative(realRoot,realChild);
        if (inside.startsWith('..' + path.sep) || inside === '..'
            || path.isAbsolute(inside)) {
          await add({
            kind:'managed_entry_escape',
            runId:null,resourceRef:pathRef(child),
            confidence:'path_containment_check',
            recommendedAction:'manual_security_review',
            autoHandlingAllowed:false,
            reason:'SYMLINK_OR_JUNCTION_ESCAPE'
          });
          continue;
        }
        const realKey = keyOf(realChild);
        if (terminalWorkspaces.has(realKey)) continue;
        if (depth === 0 && /^m-/i.test(entry.name)
            && !ownedLayout.has(realKey)) {
          // A sibling Mission partition is outside this Mission instance's
          // diagnostic scope; do not expose or delete it here.
          continue;
        }
        if (!ownedLayout.has(realKey)) {
          await add({
            kind:'orphan_workspace',
            runId:null,resourceRef:pathRef(realChild),
            confidence:'managed_root_scan',
            recommendedAction:'manual_review_and_cleanup_decisions_only',
            autoHandlingAllowed:false,
            reason:'directory_has_no_run_reference'
          });
          continue;
        }
        if (entry.isSymbolicLink() || depth >= 6) continue;
        let children;
        try { children = await readdir(realChild,{withFileTypes:true}); }
        catch (error) {
          await add({
            kind:'managed_entry_inaccessible',
            runId:null,resourceRef:pathRef(realChild),
            confidence:'path_exists_check',
            recommendedAction:'inspect_host_permissions',
            autoHandlingAllowed:false,
            reason:error?.code || 'ENTRY_UNREADABLE'
          });
          continue;
        }
        for (const nested of children) {
          if (!nested.isDirectory() && !nested.isSymbolicLink()) continue;
          queue.push({
            child: path.join(realChild,nested.name),
            entry: nested,
            depth: depth + 1
          });
        }
      }
    }
    if (orphanProcessProvider) {
      let orphan;
      try { orphan = await orphanProcessProvider({ missionId }); }
      catch (error) {
        await add({
          kind:'process_probe_unavailable',runId:null,
          confidence:'trusted_probe',
          recommendedAction:'retry_probe',
          autoHandlingAllowed:false,reason:error?.code || 'PROBE_UNAVAILABLE'
        });
      }
      if (Array.isArray(orphan)) {
        for (const item of orphan.slice(0,256)) {
          await add({
            kind:'orphan_process',
            runId:typeof item.runId === 'string' ? item.runId : null,
            resourceRef:typeof item.ownershipToken === 'string'
              ? digestJson(item.ownershipToken) : null,
            confidence:item.verified === true ? 'trusted_identity' : 'unknown',
            recommendedAction:'manual_verification_only',
            autoHandlingAllowed:false,
            reason:item.reason || 'process_has_no_active_run_record',
            processId:Number.isSafeInteger(item.processId) ? item.processId : null,
            creation:typeof item.creation === 'string' ? item.creation : null
          });
        }
      }
    }
    return {
      missionId,
      scanned:records.length,
      diagnostics,
      uniqueDiagnostics:new Set(diagnostics.map(item => item.diagnosticKey)).size,
      startedProcesses:0
    };
  }

  function retireUncertain(trustedInput,input) {
    const trusted = requireTrustedMissionRunContext(
      trustedInput,'recovery-retire',['manager','admin']
    );
    requireMissionInstance(trusted,input.missionId);
    const result = repository.retireUncertainRun({
      projectId:trusted.projectId,
      missionId:input.missionId,
      runId:input.runId,
      decisionId:input.decisionId,
      actor:trusted.actor,
      idempotencyKey:input.idempotencyKey,
      ...(input.requestId ? { requestId:input.requestId } : {})
    });
    if (!worktreeManager) return result;
    return (async () => {
      try {
        await worktreeManager.recordRunSnapshot({
          projectId:trusted.projectId,
          missionId:input.missionId,
          runId:input.runId,
          phase:'final',
          actor:trusted.actor,
          idempotencyKey:`retire-snapshot:${input.idempotencyKey}`,
          requestId:input.requestId ?? null
        });
      } catch (error) {
        try {
          worktreeManager.recordSnapshotFailure({
            projectId:trusted.projectId,
            missionId:input.missionId,
            runId:input.runId,
            actor:trusted.actor,
            error
          });
        } catch {
          // Retirement evidence remains authoritative if snapshot diagnostics fail.
        }
      }
      return result;
    })();
  }

  return Object.freeze({
    recoverOnStartup,scanMission,inspectMission,diagnose,retireUncertain,
    classify:record => baseClassification(record,iso(clock()))
  });
}
