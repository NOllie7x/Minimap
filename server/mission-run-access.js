import { normalizeStrictPermissionScope, PROFILE_CONFIG_VERSION } from './mission-domain.js';
import {
  assertWorkspacePermissions, authorizeFileAccess, authorizeTool, resolveContainedPath
} from './security-policy.js';
import { createRuntimeError } from './runtime-errors.js';

const MISSION_PHASES = Object.freeze({
  planner: ['planning'],
  reviewer: ['planning', 'awaiting_plan_approval'],
  execution: ['running'],
  integration: ['synthesizing'],
  synthesis: ['synthesizing'],
  verification: ['running', 'synthesizing']
});

function deny(message, details = {}) {
  throw createRuntimeError('PERMISSION_DENIED', message, { details });
}

function trustedText(value, label, max = 256) {
  if (typeof value !== 'string' || !value || value.length > max || value.trim() !== value
      || !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) {
    deny(`${label} 无效`);
  }
}

function assertSnapshotConfig(run) {
  const snapshot = run.profile_snapshot ?? run.profileSnapshot;
  const capabilities = snapshot?.capabilities;
  if (capabilities?.profile_config_version !== PROFILE_CONFIG_VERSION) {
    throw createRuntimeError('PROFILE_CONFIG_REQUIRED', 'Mission Run 缺少版本化安全配置');
  }
  return {
    snapshot,
    permissionScope: normalizeStrictPermissionScope(snapshot.permission_scope ?? snapshot.permissionScope)
  };
}

function dispatchStatus(dispatch) {
  return dispatch?.status ?? dispatch?.Status ?? null;
}

function pickRun(run, snake, camel) {
  return run[camel] ?? run[snake];
}

export async function authorizeMissionRunRequest({
  run, dispatch, mission, actor, expectedGeneration, action, tool, resourcePath = null,
  now = new Date().toISOString(), workspaceRoot = null,
  effectivePermissionScope = null, artifactStorageKind = 'relative_path',
  worktreeManager = null
}) {
  trustedText(actor, 'actor');
  trustedText(action, 'action', 128);
  if (!run || !dispatch || !mission) deny('Mission Run 或派发记录不存在');
  const projectId = pickRun(run, 'project_id', 'projectId');
  const missionId = pickRun(run, 'mission_id', 'missionId');
  const missionProjectId = mission.projectId ?? mission.project_id;
  if (projectId !== missionProjectId || missionId !== mission.id) {
    deny('Run 与当前 Project / Mission 不匹配');
  }
  if (pickRun(run, 'lease_owner', 'leaseOwner') !== actor
      || pickRun(run, 'worker_id', 'workerId') !== actor) {
    deny('执行身份与当前 Run 租约持有人不一致');
  }
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
    deny('expectedGeneration 无效');
  }
  if (pickRun(run, 'lease_generation', 'leaseGeneration') !== expectedGeneration) {
    deny('租约代际已过期');
  }
  if (!['running'].includes(dispatchStatus(dispatch))) deny('派发尚未确认启动或已经关闭');
  const leaseExpiresAt = pickRun(run, 'lease_expires_at', 'leaseExpiresAt');
  if (!leaseExpiresAt || leaseExpiresAt <= now) deny('Run 租约已过期');
  if (!(MISSION_PHASES[pickRun(run, 'run_type', 'runType')] || []).includes(mission.state)) {
    deny('Mission 阶段不允许该 Run 操作');
  }
  const { snapshot, permissionScope: snapshotPermissionScope } = assertSnapshotConfig(run);
  const permissionScope = effectivePermissionScope === null
    ? snapshotPermissionScope
    : normalizeStrictPermissionScope(effectivePermissionScope);
  assertWorkspacePermissions(pickRun(run, 'workspace_mode', 'workspaceMode'), permissionScope);
  if (run.provider !== snapshot.provider
      || pickRun(run, 'executor_type', 'executorType') !== snapshot.executor_type
      || run.model !== snapshot.model
      || pickRun(run, 'agent_profile_id', 'agentProfileId') !== snapshot.profile_id) {
    deny('Run 身份与不可变 Profile 快照不一致');
  }

  if (action === 'run.context') {
    if (!['running','waiting_input'].includes(run.state)) {
      deny('Run 当前阶段不允许读取上下文');
    }
  } else if (action === 'run.event' || action === 'run.artifact') {
    if (run.state !== 'running') {
      deny('Run 当前阶段不允许写入普通事件或产物');
    }
  } else {
    deny('未知 Mission Run 授权动作');
  }

  if (action === 'run.context' || action === 'run.event') {
    authorizeTool(permissionScope, tool || 'mcp_tool', 'mcp_tool');
  } else if (action === 'run.artifact') {
    authorizeTool(permissionScope, 'create_artifact', 'create_artifact');
    if (artifactStorageKind !== 'relative_path') {
      deny('Mission Run 产物必须使用受管相对路径，opaque_ref 不能替代路径授权');
    }
    const relative = authorizeFileAccess(permissionScope, 'write', resourcePath);
    const mode = pickRun(run, 'workspace_mode', 'workspaceMode');
    let root;
    if (worktreeManager) {
      const verified = await worktreeManager.verifyRunWorkspace({
        projectId: projectId,
        missionId: missionId,
        runId: pickRun(run, 'id', 'id'),
        purpose: 'artifact',
        requireClean: false,
        requireActive: false
      });
      root = verified.path;
    } else {
      const missionRoot = mission.workspaceRoot ?? mission.workspace_root;
      root = workspaceRoot || (mode === 'read_only'
        ? missionRoot : pickRun(run, 'worktree_path', 'worktreePath'));
    }
    if (!root) deny('Run 没有可用于产物检查的工作区');
    let containedRoot;
    if (worktreeManager) {
      containedRoot = root;
    } else {
      const missionRoot = mission.workspaceRoot ?? mission.workspace_root;
      if (!missionRoot) deny('Mission 缺少可用于证明工作区归属的根目录');
      containedRoot = await resolveContainedPath(
        missionRoot,root,'Run workspace'
      );
    }
    const resolvedResourcePath = await resolveContainedPath(
      containedRoot, relative, 'artifact.storageRef'
    );
    return { allowed: true, permissionScope, relativeResourcePath:relative,
      resolvedResourcePath };
  }
  return { allowed: true, permissionScope };
}

export async function auditDeniedMissionRunRequest({ repository, projectId, missionId, runId,
  actor, generation, action, error }) {
  const code = error?.code && typeof error.code === 'string' ? error.code : 'PERMISSION_DENIED';
  try {
    await Promise.resolve(repository.auditSecurityDenial({
      projectId, missionId, runId: typeof runId === 'string' ? runId : null,
      action: typeof action === 'string' ? action : 'mission.run',
      reason: `${code}:${actor ? 'authenticated' : 'unauthenticated'}`,
      generation: Number.isSafeInteger(generation) ? generation : null,
      resource: null
    }));
  } catch {
    // Audit persistence failure is deliberately not allowed to turn a denial
    // into an allow. The original rejection remains authoritative.
  }
}
