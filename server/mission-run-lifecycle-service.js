import { createHash } from 'node:crypto';
import {
  canonicalJson, isJsonObject, normalizeStrictPermissionScope
} from './mission-domain.js';
import {
  PLAN_VALIDATOR_VERSION, validateMissionPlan
} from './mission-plan-validator.js';
import {
  createTrustedMissionRunContext, requireTrustedMissionRunContext
} from './mission-run-launcher.js';
import {
  acceptanceEvidenceProblem, buildBoundExecutionPolicy, digestJson,
  runRequiresDependencyProof, verificationArtifactSetDigest
} from './run-lifecycle-policy.js';
import {
  inspectRunWorkspaceRoot, prepareVerificationWorkspace,
  reconfirmPassedVerificationWorkspace
} from './run-verification-evidence.js';
import { createRuntimeError, redactSecrets, safeDetails } from './runtime-errors.js';
import {
  BUDGET_RESOURCES, normalizeBudgetContract, requestedLedgerBounds
} from './budget-contract.js';

const MANAGERS = ['manager', 'admin'];
const WORKERS = ['worker', 'manager', 'admin'];
const ALL = ['worker', 'manager', 'admin'];
const MAX = Number.MAX_SAFE_INTEGER;

function lifecycleError(code, message, details = {}, status = 409) {
  return Object.assign(new Error(redactSecrets(message)), { code, status, details:safeDetails(details) });
}

function invalid(message) {
  throw createRuntimeError('INVALID_RUN_LIFECYCLE_COMMAND', message);
}

function pick(input, allowed, required = []) {
  if (!isJsonObject(input)) invalid('命令参数必须是普通 JSON 对象');
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key) && !required.includes(key)) {
      invalid(`不支持的命令字段：${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(input,key)) invalid(`缺少必填字段：${key}`);
  }
  return Object.fromEntries([...new Set([...allowed,...required])]
    .filter(key => Object.hasOwn(input,key))
    .map(key => [key,input[key]]));
}

function commandHash(operation, input) {
  const { requestId, ...body } = input;
  return createHash('sha256').update(canonicalJson({ operation, body }), 'utf8').digest('hex');
}

function text(value, field, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
      || value.includes('\0') || !value.isWellFormed()) invalid(`${field} 无效`);
  return value;
}

function trustedMission(trusted, value) {
  const missionId = text(value,'missionId',256);
  if (missionId !== trusted.missionId) {
    throw createRuntimeError('PERMISSION_DENIED',
      '命令 missionId 与受信 Mission Run 上下文不一致');
  }
  return missionId;
}

function positiveInteger(value, field, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > MAX) invalid(`${field} 无效`);
  return value;
}

function commandInput(trusted, missionId, input, extra) {
  return {
    projectId: trusted.projectId,
    missionId,
    actor: trusted.actor,
    idempotencyKey: text(input.idempotencyKey,'idempotencyKey',256),
    ...(input.requestId === undefined ? {} : { requestId:text(input.requestId,'requestId',256) }),
    ...extra
  };
}

function normalizeVerifierResult(result, verifierId, context) {
  if (!isJsonObject(result)) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','独立验证器必须返回结构化对象');
  }
  const allowed = ['outcome','artifactChecks','workspace','acceptance','failureReason','usage'];
  if (Object.keys(result).some(key => !allowed.includes(key))
      || !['passed','failed'].includes(result.outcome)) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','独立验证结果字段或 outcome 无效');
  }
  if (!Array.isArray(result.artifactChecks) || result.artifactChecks.length > 64) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','artifactChecks 无效');
  }
  const artifactChecks = result.artifactChecks.map(check => {
    if (!isJsonObject(check)
        || Object.keys(check).some(key =>
          !['artifactId','passed','checksum','observedChecksum'].includes(key))
        || typeof check.artifactId !== 'string' || !check.artifactId || check.artifactId.length > 256
        || typeof check.passed !== 'boolean'
        || typeof check.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(check.checksum)
        || (check.observedChecksum != null
          && (typeof check.observedChecksum !== 'string'
            || !/^[a-f0-9]{64}$/.test(check.observedChecksum)))) {
      throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','artifactChecks 含畸形项');
    }
    if (check.passed === true && check.observedChecksum !== check.checksum) {
      throw lifecycleError('INVALID_VERIFICATION_EVIDENCE',
        'passed 产物校验必须同时给出匹配的 observedChecksum');
    }
    return {
      artifactId:check.artifactId,
      passed:check.passed,
      checksum:check.checksum,
      observedChecksum:check.observedChecksum ?? null
    };
  });
  if (new Set(artifactChecks.map(check => check.artifactId)).size !== artifactChecks.length) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','artifactChecks 含重复产物');
  }
  if (!isJsonObject(result.workspace)) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','workspace 摘要无效');
  }
  const workspaceAllowed = [
    'available','accepted','snapshotDigest','headCommit','branch','clean',
    'modifiedCount','untrackedCount'
  ];
  if (Object.keys(result.workspace).some(key => !workspaceAllowed.includes(key))
      || typeof result.workspace.available !== 'boolean'
      || typeof result.workspace.accepted !== 'boolean'
      || (result.workspace.snapshotDigest !== null
        && !/^[a-f0-9]{64}$/.test(result.workspace.snapshotDigest || ''))
      || (result.workspace.headCommit != null
        && (typeof result.workspace.headCommit !== 'string'
          || !/^[a-f0-9]{7,64}$/.test(result.workspace.headCommit)))
      || (result.workspace.branch != null
        && (typeof result.workspace.branch !== 'string' || result.workspace.branch.length > 256))
      || typeof result.workspace.clean !== 'boolean'
      || !Number.isSafeInteger(result.workspace.modifiedCount) || result.workspace.modifiedCount < 0
      || !Number.isSafeInteger(result.workspace.untrackedCount) || result.workspace.untrackedCount < 0) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','workspace 摘要字段无效');
  }
  const workspace = {
    available:result.workspace.available,
    accepted:result.workspace.accepted,
    snapshotDigest:result.workspace.snapshotDigest ?? null,
    headCommit:result.workspace.headCommit ?? null,
    branch:result.workspace.branch ?? null,
    clean:result.workspace.clean,
    modifiedCount:result.workspace.modifiedCount,
    untrackedCount:result.workspace.untrackedCount
  };
  const acceptance = result.acceptance ?? [];
  if (!Array.isArray(acceptance) || acceptance.length > 32
      || acceptance.some(check => !isJsonObject(check)
        || Object.keys(check).some(key => !['test','passed','evidenceDigest'].includes(key))
        || typeof check.test !== 'string' || !check.test.trim() || check.test.length > 1024
        || typeof check.passed !== 'boolean'
        || typeof check.evidenceDigest !== 'string'
        || !/^[a-f0-9]{64}$/.test(check.evidenceDigest))) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','acceptance 证据无效');
  }
  if (result.failureReason != null
      && (typeof result.failureReason !== 'string' || !result.failureReason.trim())) {
    throw lifecycleError('INVALID_VERIFICATION_EVIDENCE','failureReason 为空');
  }
  const failureReason = result.failureReason == null
    ? null
    : redactSecrets(result.failureReason).slice(0,1024);
  const acceptanceProblem = acceptanceEvidenceProblem(acceptance,{
    requiredTests:context.requiredAcceptance,
    outcome:result.outcome,
    failureReason
  });
  if (acceptanceProblem) {
    throw lifecycleError(acceptanceProblem.code,acceptanceProblem.message);
  }
  const evidence = {
    schemaVersion: 1,
    verifierId,
    runId: context.run.id,
    attempt: context.run.attempt,
    generation: context.run.leaseGeneration,
    exitEventId: context.exitEvent.id,
    exitCode: context.exitEvent.payload.exitCode ?? null,
    outcome: result.outcome,
    artifactChecks,
    workspace,
    acceptance,
    ...(failureReason ? { failureReason } : {})
  };
  return {
    outcome: result.outcome,
    artifactChecks,
    workspace,
    acceptance,
    failureReason,
    evidence,
    evidenceDigest: digestJson(evidence)
  };
}

export function createMissionRunLifecycleService({
  repository, runtimeMatrix, launcher = null, verifier = null,
  worktreeManager = null, integrationManager = null,
  clock = () => new Date()
}) {
  if (!repository || !runtimeMatrix) {
    throw new Error('Run 生命周期服务需要 repository 与 runtimeMatrix');
  }
  let verifierSpec = null;
  if (verifier) {
    if (typeof verifier === 'function') {
      verifierSpec = { id:'trusted-verifier', verify:verifier };
    } else if (typeof verifier.id === 'string' && verifier.id.trim()
        && typeof verifier.verify === 'function') {
      verifierSpec = verifier;
    } else {
      throw new Error('verifier 必须是受信函数或 {id, verify}');
    }
  }
  const currentIso = () => {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw lifecycleError('CLOCK_FAILURE','Run 服务时钟无效',{},500);
    return date.toISOString();
  };

  function verifierBudgetDescriptor() {
    const spec = verifierSpec?.budget;
    if (!spec || spec.costly !== true) return null;
    let contract = spec.contract;
    if (!contract && isJsonObject(spec.requested)) {
      const resources = {};
      for (const resource of BUDGET_RESOURCES) {
        const requestedField = resource === 'wall_time_seconds' ? 'wall_time_ms' : resource;
        const raw = spec.requested[requestedField] ?? spec.requested[resource];
        if (Number.isSafeInteger(raw) && raw >= 0) {
          const limit = resource === 'wall_time_seconds'
            ? raw / 1000 : raw;
          if (!Number.isSafeInteger(limit)) {
            throw lifecycleError('VERIFIER_BUDGET_UPPER_BOUND_INVALID',
              '验证器时间上界必须为整秒');
          }
          resources[resource] = { enforcement:'hard', limit };
        } else resources[resource] = { enforcement:'observe', limit:null };
      }
      if (!Object.values(resources).some(item => item.enforcement === 'hard')) {
        throw lifecycleError('VERIFIER_BUDGET_UPPER_BOUND_REQUIRED',
          '有成本验证必须至少声明一项可证上界');
      }
      contract = { schema_version:3, mode:'alternative', resources };
    }
    if (!contract) {
      throw lifecycleError('VERIFIER_BUDGET_UPPER_BOUND_REQUIRED',
        '有成本验证必须声明版本化预算契约');
    }
    let normalized;
    try { normalized = normalizeBudgetContract(contract, { label:'verifier.budget' }); }
    catch (error) {
      throw lifecycleError('VERIFIER_BUDGET_UPPER_BOUND_INVALID', error.message);
    }
    const capability = spec.capability || (spec.enforced === true
      ? Object.fromEntries(BUDGET_RESOURCES.map(resource => [resource, {
        enforce:true, report:true, observable:true
      }])) : null);
    if (!capability) {
      throw lifecycleError('VERIFIER_BUDGET_ENFORCEMENT_UNPROVEN',
        '验证器未声明足以兑现本次上界的强制能力');
    }
    return {
      contract, requested:requestedLedgerBounds(normalized), capability,
      shrinkable:spec.shrinkable || {}
    };
  }

  function settleVerifierBudget(projectId, callId, rawResult) {
    if (!repository.budget || !callId) return;
    const usage = isJsonObject(rawResult?.usage) ? rawResult.usage : {};
    const values = {
      tokens:Number.isSafeInteger(usage.tokens) ? usage.tokens : null,
      cost_micros:Number.isSafeInteger(usage.cost_micros) ? usage.cost_micros : null,
      wall_time_ms:Number.isSafeInteger(usage.wall_time_seconds)
        ? usage.wall_time_seconds * 1000 : null,
      turns:Number.isSafeInteger(usage.turns) ? usage.turns : null,
      tool_calls:Number.isSafeInteger(usage.tool_calls) ? usage.tool_calls : null
    };
    repository.budget.settleBudgetCall({
      projectId, callId,
      reportId:'verification-result', sequence:1, kind:'cumulative', final:true,
      coverage:'inclusive_children', trustedSource:'trusted_verifier', values,
      evidence:{ verifierId:verifierSpec.id }
    });
  }

  function planningContext(trusted) {
    const project = repository.getProject(trusted.projectId);
    const mission = repository.getMission(trusted.projectId, trusted.missionId);
    if (!project || !mission) throw lifecycleError('RUN_NOT_FOUND','Project 或 Mission 不存在',{},404);
    const approvedPlan = repository.getApprovedMissionPlan(trusted.projectId,trusted.missionId);
    if (!approvedPlan) throw lifecycleError('RUN_PLAN_NOT_APPROVED','Mission 没有当前批准 Plan');
    if (approvedPlan.schemaVersion !== 2
        || approvedPlan.validationResult?.validator_version !== PLAN_VALIDATOR_VERSION
        || approvedPlan.validationResult?.evidence?.validatorVersion !== PLAN_VALIDATOR_VERSION) {
      throw lifecycleError('PLAN_EVIDENCE_STALE',
        '新执行只能使用当前 validator 的 v2.3 有效批准证据');
    }
    const charter = repository.getProjectCharter(trusted.projectId, mission.charterVersion);
    const latestCharter = repository.getLatestProjectCharter(trusted.projectId);
    const profiles = repository.listAgentProfiles(trusted.projectId);
    const validation = validateMissionPlan({
      mission, project, charter, latestCharter, profiles,
      plan: approvedPlan.plan, runtimeMatrix
    });
    const storedFingerprint = approvedPlan.validationResult.evidence.fingerprint;
    if (validation.outcome !== 'valid'
        || validation.evidence.fingerprint !== storedFingerprint) {
      throw lifecycleError('PLAN_EVIDENCE_STALE',
        '批准 Plan 所依赖的 Profile、章程、目录或范围事实已变化');
    }
    return { project, mission, approvedPlan, charter, latestCharter, profiles };
  }

  function taskContext(trusted, taskId) {
    const state = planningContext(trusted);
    if (state.project.archivedAt || state.mission.state !== 'running') {
      throw lifecycleError('MISSION_NOT_READY','项目已归档或 Mission 不在 running');
    }
    const task = repository.getMissionTask({
      projectId:trusted.projectId, missionId:trusted.missionId, taskId
    });
    if (!task) throw lifecycleError('TASK_NOT_FOUND','Mission Task 不存在',{},404);
    if (task.sourcePlanId !== state.approvedPlan.id) {
      throw lifecycleError('RUN_PLAN_NOT_APPROVED','Task 来源不是当前批准 Plan');
    }
    if (task.state !== 'ready') {
      throw lifecycleError('RUN_TASK_NOT_READY','只有 ready Task 可以创建或重试 execution Run');
    }
    const dependencies = repository.listMissionTaskDependencies(
      trusted.projectId,trusted.missionId,task.sourcePlanId
    );
    if (dependencies.some(edge => edge.taskId === task.id && edge.resolvedAt === null)) {
      throw lifecycleError('RUN_TASK_DEPENDENCY_UNRESOLVED','Task 仍有未解决依赖');
    }
    const workstream = state.approvedPlan.plan.workstreams?.find(item =>
      item?.key === task.workstreamKey) || null;
    if (!workstream) throw lifecycleError('PLAN_WORKSTREAM_MISSING','Task 没有对应批准 Workstream');
    const profileId = workstream.agent_profile_id;
    if (!profileId || task.dri !== profileId) {
      throw lifecycleError('RUN_PROFILE_MISMATCH','Task 执行人与批准 Workstream Profile 不一致');
    }
    const profile = repository.getAgentProfile(trusted.projectId,profileId);
    if (!profile || profile.status !== 'active') {
      throw lifecycleError('RUN_PROFILE_CHANGED','批准 Workstream Profile 不存在或未启用');
    }
    const profileSnapshot = repository.buildAgentProfileSnapshot(trusted.projectId,profile.id);
    const policyBundle = buildBoundExecutionPolicy({
      profile, profileSnapshot, mission:state.mission,
      planRecord:state.approvedPlan, task, workstream
    });
    return { ...state, task, workstream, profile, profileSnapshot, policyBundle };
  }

  function createExecutionRun(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'create-run',MANAGERS);
    const input = pick(rawInput,[
      'missionId','taskId','idempotencyKey','requestId'
    ],['missionId','taskId','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const taskId = text(input.taskId,'taskId',256);
    const context = taskContext({ ...trusted, missionId },taskId);
    const repositoryInput = commandInput({ ...trusted, missionId },missionId,input,{
      run:{
        taskId,
        planId:context.approvedPlan.id,
        agentProfileId:context.profile.id,
        expectedProfileVersion:context.profile.version,
        workspaceMode:'write'
      },
      binding:context.policyBundle.binding,
      policy:context.policyBundle.policy,
      policyDigest:context.policyBundle.policyDigest
    });
    return repository.createPreparedExecutionRun(repositoryInput);
  }

  function preparationReplay({
    projectId, missionId, runId, expectedVersion, actor, idempotencyKey
  }) {
    const previous = repository.getExecutionCommandReceipt({
      projectId, missionId, actor, idempotencyKey
    });
    if (!previous) return null;
    const receipt = previous.receipt;
    if (!['prepare-workspace', 'prepare-read-only'].includes(previous.operation)
        || receipt?.runId !== runId
        || (previous.operation === 'prepare-workspace'
          && receipt?.version !== expectedVersion + 1)
        || (previous.operation === 'prepare-read-only'
          && receipt?.expectedVersion !== undefined
          && receipt.expectedVersion !== expectedVersion)) {
      throw lifecycleError('IDEMPOTENCY_KEY_CONFLICT',
        '相同请求键已用于其他 Run 工作区操作或内容');
    }
    return { ...receipt, replayed: true };
  }

  function assertRunReadyForPreparation({
    projectId, missionId, run, expectedVersion
  }) {
    if (!run || !['pending', 'dispatching'].includes(run.state)
        || run.worktreePath !== null
        || Number(run.version) !== expectedVersion) {
      throw lifecycleError('RUN_VERSION_CONFLICT',
        'Run 状态、版本或工作区绑定已变化');
    }
    const task = repository.getMissionTask({
      projectId, missionId, taskId: run.taskId
    });
    if (!task || task.sourcePlanId !== run.planId) {
      throw lifecycleError('RUN_VERSION_CONFLICT',
        'Run 当前 Task 或 Plan 归属已变化');
    }
    const unresolvedDependencies = repository.listMissionTaskDependencies(
      projectId, missionId, run.planId
    ).filter(edge => edge.taskId === task.id && !edge.resolvedAt);
    if (unresolvedDependencies.length) {
      throw lifecycleError('DEPENDENCY_BASELINE_REQUIRED',
        'Task 依赖尚未经当前验证事实解除，不能开始前驱基线或 Worktree 创建', {
          taskId: task.id,
          dependencyCount: unresolvedDependencies.length
        });
    }
    if (!['ready','in_progress'].includes(task.state)) {
      throw lifecycleError('RUN_VERSION_CONFLICT',
        'Task 当前状态不允许准备写 Run', { taskState: task.state });
    }
    const newer = repository.listRunAttempts({
      projectId, missionId, logicalRunKey: run.logicalRunKey,
      afterAttempt: run.attempt, limit: 1
    });
    if (newer.length) {
      throw lifecycleError('RUN_VERSION_CONFLICT',
        '当前 Attempt 已被后续 Retry Attempt 取代');
    }
    return task;
  }

  async function bindWorkspace(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'bind-workspace',MANAGERS);
    if (worktreeManager) {
      const input = pick(rawInput,[
        'missionId','runId','expectedVersion','idempotencyKey','requestId'
      ],['missionId','runId','expectedVersion','idempotencyKey']);
      const missionId = trustedMission(trusted,input.missionId);
      const runId = text(input.runId,'runId',256);
      const expectedVersion = positiveInteger(input.expectedVersion,'expectedVersion');
      const idempotencyKey = text(input.idempotencyKey,'idempotencyKey',256);
      const run = repository.getAgentRun({
        projectId:trusted.projectId,missionId,id:runId
      });
      if (!run) throw lifecycleError('RUN_NOT_FOUND','Run 不存在',{},404);
      await worktreeManager.assertMissionRepositoryAuthorized({
        projectId:trusted.projectId, missionId, action:'prepare-workspace'
      });
      const replay = preparationReplay({
        projectId:trusted.projectId, missionId, runId, expectedVersion,
        actor:trusted.actor, idempotencyKey
      });
      if (replay) return replay;
      if (run.workspaceMode === 'read_only') {
        return worktreeManager.recordReadOnlyAccess({
          projectId:trusted.projectId, missionId, runId,
          expectedVersion, actor:trusted.actor, idempotencyKey
        });
      }
      const task = assertRunReadyForPreparation({
        projectId:trusted.projectId, missionId, run, expectedVersion
      });
      let predecessorBaseline = null;
      const dependencyCount = task.id
        ? repository.listMissionTaskDependencies(
          trusted.projectId,missionId,run.planId
        ).filter(edge => edge.taskId === task.id).length
        : 0;
      if (dependencyCount > 0) {
        if (!integrationManager) {
          throw lifecycleError('DEPENDENCY_BASELINE_REQUIRED',
            '后继 Workstream 需要受信前驱集成基线服务，当前服务实例未配置');
        }
        const historicalBaseline =
          await integrationManager.preparePredecessorBaseline({
            projectId:trusted.projectId,
            missionId,
            taskId:run.taskId,
            actor:trusted.actor,
            idempotencyKey:`run-baseline:${idempotencyKey}`
          });
        predecessorBaseline =
          await integrationManager.assertPredecessorBaselineCurrent({
            ...historicalBaseline,
            projectId:trusted.projectId,
            missionId,
            taskId:run.taskId
          });
      }
      return worktreeManager.prepareRunWorkspace({
        projectId:trusted.projectId, missionId, runId,
        expectedVersion, actor:trusted.actor, idempotencyKey,
        predecessorBaseline
      });
    }
    const input = pick(rawInput,[
      'missionId','runId','expectedVersion','worktreePath','branch','baseCommit',
      'idempotencyKey','requestId'
    ],['missionId','runId','expectedVersion','worktreePath','branch','baseCommit','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const expectedVersion = positiveInteger(input.expectedVersion,'expectedVersion');
    const branch = text(input.branch,'branch',256);
    const baseCommit = text(input.baseCommit,'baseCommit',256);
    const mission = repository.getMission(trusted.projectId,missionId);
    if (!mission) throw lifecycleError('RUN_NOT_FOUND','Mission 不存在',{},404);
    const run = repository.getAgentRun({
      projectId:trusted.projectId,missionId,id:runId
    });
    if (!run) throw lifecycleError('RUN_NOT_FOUND','Run 不存在',{},404);
    const workspaceObservation = await inspectRunWorkspaceRoot({
      mission, run, worktreePath:input.worktreePath
    });
    if (!workspaceObservation.valid) {
      throw createRuntimeError('PATH_OUTSIDE_WORKSPACE', workspaceObservation.message, {
        details: { reason: workspaceObservation.reason }
      });
    }
    const workspacePath = workspaceObservation.path;
    const repositoryInput = commandInput({ ...trusted, missionId },missionId,input,{
      runId,expectedVersion,worktreePath:workspacePath,branch,baseCommit
    });
    return repository.bindRunWorkspaceCommand(repositoryInput);
  }

  async function prepareExecutionWorkspace(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(
      trustedInput,'bind-workspace',MANAGERS
    );
    if (!worktreeManager) {
      throw lifecycleError('WORKTREE_MANAGER_UNAVAILABLE',
        '当前服务实例没有受信 Worktree Manager',{},503);
    }
    const input = pick(rawInput,[
      'missionId','runId','expectedVersion','idempotencyKey','requestId'
    ],['missionId','runId','expectedVersion','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const expectedVersion = positiveInteger(input.expectedVersion,'expectedVersion');
    const idempotencyKey = text(input.idempotencyKey,'idempotencyKey',256);
    const run = repository.getAgentRun({
      projectId:trusted.projectId,missionId,id:runId
    });
    if (!run) throw lifecycleError('RUN_NOT_FOUND','Run 不存在',{},404);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId:trusted.projectId, missionId, action:'prepare-workspace'
    });
    const replay = preparationReplay({
      projectId:trusted.projectId, missionId, runId, expectedVersion,
      actor:trusted.actor, idempotencyKey
    });
    if (replay) return replay;
    if (run.workspaceMode === 'read_only') {
      return worktreeManager.recordReadOnlyAccess({
        projectId:trusted.projectId, missionId, runId,
        expectedVersion, actor:trusted.actor, idempotencyKey
      });
    }
    const task = assertRunReadyForPreparation({
      projectId:trusted.projectId, missionId, run, expectedVersion
    });
    let predecessorBaseline = null;
    const dependencyCount = task.id
      ? repository.listMissionTaskDependencies(
        trusted.projectId,missionId,run.planId
      ).filter(edge => edge.taskId === task.id).length
      : 0;
    if (dependencyCount > 0) {
      if (!integrationManager) {
        throw lifecycleError('DEPENDENCY_BASELINE_REQUIRED',
          '后继 Workstream 需要受信前驱集成基线服务，当前服务实例未配置');
      }
      const historicalBaseline =
        await integrationManager.preparePredecessorBaseline({
          projectId:trusted.projectId,
          missionId,
          taskId:run.taskId,
          actor:trusted.actor,
          idempotencyKey:`run-baseline:${idempotencyKey}`
        });
      predecessorBaseline =
        await integrationManager.assertPredecessorBaselineCurrent({
          ...historicalBaseline,
          projectId:trusted.projectId,
          missionId,
          taskId:run.taskId
        });
    }
    return worktreeManager.prepareRunWorkspace({
      projectId:trusted.projectId, missionId, runId,
      expectedVersion, actor:trusted.actor, idempotencyKey,
      predecessorBaseline
    });
  }

  function assertDependencyProofCapability({
    projectId, missionId, run, stage
  }) {
    const requirement = runRequiresDependencyProof({
      repository,
      worktreeManager,
      projectId,
      missionId,
      run
    });
    if (requirement.required && !integrationManager) {
      throw lifecycleError('DEPENDENCY_BASELINE_REQUIRED',
        '依赖前驱的写 Run 需要受信前驱证明服务，当前服务实例未配置', {
          stage,
          ...requirement
        });
    }
    return requirement;
  }

  function enqueueExecutionRun(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'enqueue-run',MANAGERS);
    const input = pick(rawInput,[
      'missionId','runId','expectedVersion','idempotencyKey','requestId'
    ],['missionId','runId','expectedVersion','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const previous = repository.getExecutionCommandReceipt({
      projectId:trusted.projectId,missionId,actor:trusted.actor,idempotencyKey:input.idempotencyKey
    });
    if (previous) {
      return repository.enqueueRunDispatch(commandInput({ ...trusted, missionId },missionId,input,{
        runId,expectedVersion:positiveInteger(input.expectedVersion,'expectedVersion')
      }));
    }
    repository.getRunExecutionPolicy({ projectId:trusted.projectId,missionId,runId });
    const dispatch = () => repository.enqueueRunDispatch(
      commandInput({ ...trusted, missionId },missionId,input,{
        runId,expectedVersion:positiveInteger(input.expectedVersion,'expectedVersion')
      })
    );
    const run = repository.getAgentRun({
      projectId:trusted.projectId,missionId,id:runId
    });
    assertDependencyProofCapability({
      projectId:trusted.projectId, missionId, run, stage:'enqueue'
    });
    if (!worktreeManager && !integrationManager) return dispatch();
    return (async () => {
      if (worktreeManager) {
        await worktreeManager.verifyRunWorkspace({
          projectId:trusted.projectId,missionId,runId,
          purpose:'dispatch',requireClean:run?.workspaceMode !== 'read_only',
          expectedHead:run?.baseCommit ?? null,
          requireActive:run?.workspaceMode !== 'read_only'
        });
      }
      if (integrationManager) {
        await integrationManager.assertRunBaselineCurrent({
          projectId:trusted.projectId,
          missionId,
          runId,
          stage:'enqueue'
        });
      }
      return dispatch();
    })();
  }

  function claimExecutionRun(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'claim-run',WORKERS);
    const input = pick(rawInput,[
      'missionId','runId','ttlSeconds','idempotencyKey','requestId'
    ],['missionId','runId','ttlSeconds','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const previous = repository.getExecutionCommandReceipt({
      projectId:trusted.projectId,missionId,actor:trusted.actor,idempotencyKey:input.idempotencyKey
    });
    if (previous) {
      return repository.claimRunLease(commandInput({ ...trusted, missionId },missionId,input,{
        runId,ttlSeconds:positiveInteger(input.ttlSeconds,'ttlSeconds')
      }));
    }
    repository.getRunExecutionPolicy({ projectId:trusted.projectId,missionId,runId });
    const claim = () => repository.claimRunLease(
      commandInput({ ...trusted, missionId },missionId,input,{
        runId,ttlSeconds:positiveInteger(input.ttlSeconds,'ttlSeconds')
      })
    );
    const run = repository.getAgentRun({
      projectId:trusted.projectId,missionId,id:runId
    });
    assertDependencyProofCapability({
      projectId:trusted.projectId, missionId, run, stage:'claim'
    });
    if (!worktreeManager && !integrationManager) return claim();
    return (async () => {
      if (worktreeManager) {
        await worktreeManager.verifyRunWorkspace({
          projectId:trusted.projectId,missionId,runId,
          purpose:'claim',requireClean:run?.workspaceMode !== 'read_only',
          expectedHead:run?.baseCommit ?? null,
          requireActive:run?.workspaceMode !== 'read_only'
        });
      }
      if (integrationManager) {
        await integrationManager.assertRunBaselineCurrent({
          projectId:trusted.projectId,
          missionId,
          runId,
          stage:'claim'
        });
      }
      return claim();
    })();
  }

  function requestCompletion(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'complete-run',['worker']);
    const input = pick(rawInput,[
      'missionId','runId','expectedGeneration','completionId','summary','artifactIds',
      'idempotencyKey','requestId'
    ],['missionId','runId','expectedGeneration','completionId','summary','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const repositoryInput = commandInput({ ...trusted, missionId },missionId,input,{
      runId:text(input.runId,'runId',256),
      expectedGeneration:positiveInteger(input.expectedGeneration,'expectedGeneration',0),
      completionId:text(input.completionId,'completionId',128),
      summary:text(input.summary,'summary',2048),
      artifactIds:input.artifactIds === undefined ? [] : input.artifactIds
    });
    return repository.requestRunCompletion(repositoryInput);
  }

  async function deliverInput(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'input',['worker']);
    const input = pick(rawInput,[
      'missionId','runId','expectedGeneration','decisionId','deliveryId',
      'idempotencyKey','requestId'
    ],['missionId','runId','expectedGeneration','decisionId','deliveryId','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const repositoryInput = commandInput({ ...trusted, missionId },missionId,input,{
      runId:text(input.runId,'runId',256),
      expectedGeneration:positiveInteger(input.expectedGeneration,'expectedGeneration',0),
      decisionId:text(input.decisionId,'decisionId',256),
      deliveryId:text(input.deliveryId,'deliveryId',256)
    });
    const previous = repository.getExecutionCommandReceipt({
      projectId:trusted.projectId,missionId,actor:trusted.actor,idempotencyKey:input.idempotencyKey
    });
    if (previous) {
      if (previous.operation !== 'input-delivery'
          || previous.requestHash !== commandHash('input-delivery',repositoryInput)) {
        throw lifecycleError('IDEMPOTENCY_KEY_CONFLICT','相同请求键已用于其他 Run 操作');
      }
      return { ...previous.receipt, replayed:true };
    }
    if (!launcher) {
      throw lifecycleError('RUN_INPUT_SESSION_UNAVAILABLE',
        '本服务实例没有可安全投递输入的活动 Adapter 会话');
    }
    return launcher.deliverInput(trusted,{
      runId:repositoryInput.runId,
      expectedGeneration:repositoryInput.expectedGeneration,
      idempotencyKey:repositoryInput.idempotencyKey,
      decisionId:repositoryInput.decisionId,
      deliveryId:repositoryInput.deliveryId,
      ...(repositoryInput.requestId ? { requestId:repositoryInput.requestId } : {})
    });
  }

  async function verifyRun(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'verify-run',MANAGERS);
    const input = pick(rawInput,[
      'missionId','runId','expectedGeneration','expectedAttempt','verificationId',
      'idempotencyKey','requestId','rerunReason'
    ],['missionId','runId','expectedGeneration','expectedAttempt',
      'verificationId','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const expectedGeneration = positiveInteger(input.expectedGeneration,'expectedGeneration',0);
    const expectedAttempt = positiveInteger(input.expectedAttempt,'expectedAttempt');
    const verificationId = text(input.verificationId,'verificationId',256);
    if (worktreeManager) {
      await worktreeManager.assertMissionRepositoryAuthorized({
        projectId: trusted.projectId,
        missionId,
        action: 'verify-run'
      });
    }
    const previous = repository.getExecutionCommandReceipt({
      projectId:trusted.projectId,missionId,actor:trusted.actor,idempotencyKey:input.idempotencyKey
    });
    if (previous) {
      const receipt = previous.receipt;
      if (previous.operation !== 'verify' || receipt.runId !== runId
          || receipt.verificationId !== verificationId
          || receipt.generation !== expectedGeneration
          || receipt.attempt !== expectedAttempt) {
        throw lifecycleError('IDEMPOTENCY_KEY_CONFLICT','相同验证请求键已用于其他内容');
      }
      return { ...receipt, replayed:true };
    }
    if (!verifierSpec) {
      throw lifecycleError('RUN_VERIFIER_UNAVAILABLE',
        '生产路径尚未接入受信独立验证器，不能将退出或自报结果视为完成');
    }
    const run = repository.getAgentRun({
      projectId:trusted.projectId,missionId,id:runId
    });
    const mission = repository.getMission(trusted.projectId,missionId);
    const dispatch = repository.getRunDispatch({
      projectId:trusted.projectId,missionId,runId
    });
    if (!run || !mission) throw lifecycleError('RUN_NOT_FOUND','Run 不存在',{},404);
    if (run.state !== 'blocked' || dispatch?.status !== 'exited'
        || run.leaseGeneration !== expectedGeneration || run.attempt !== expectedAttempt) {
      throw lifecycleError('RUN_NOT_AWAITING_VERIFICATION',
        'Run 不在可独立验证的 blocked/exited 状态或 Attempt 代际不符');
    }
    const exitEvents = repository.listRunEventsAfterCursor({
      projectId:trusted.projectId,missionId,runId,type:'executor.exited',limit:200
    }).filter(event => event.source === 'server'
      && event.payload?.generation === run.leaseGeneration
      && event.payload?.outcome === 'awaiting_verification');
    const exitEvent = exitEvents.at(-1) || null;
    if (!exitEvent) {
      throw lifecycleError('RUN_EXIT_EVIDENCE_REQUIRED','缺少当前 Attempt 的可信退出事件');
    }
    const plan = repository.getMissionPlan(trusted.projectId,missionId,run.planId);
    const task = repository.getMissionTask({
      projectId:trusted.projectId,missionId,taskId:run.taskId
    });
    const workstream = plan?.plan?.workstreams?.find(item =>
      item?.key === task?.workstreamKey) || null;
    if (!plan || !task || !workstream) {
      throw lifecycleError('RUN_VERIFICATION_PLAN_REQUIRED','独立验证缺少来源 Plan/Task/Workstream');
    }
    const artifacts = repository.listRunArtifacts({
      projectId:trusted.projectId,missionId,runId,limit:200
    });
    if (artifacts.some(artifact => artifact.verificationStatus !== 'pending')) {
      throw lifecycleError('RUN_VERIFICATION_EVIDENCE_INVALID',
        '当前 Attempt 已存在非 pending 产物，拒绝覆盖或写入部分验证结果');
    }
    const boundPolicy = repository.getRunExecutionPolicy({
      projectId:trusted.projectId,missionId,runId
    });
    if (!boundPolicy || !isJsonObject(boundPolicy.policy)) {
      throw lifecycleError('RUN_EXECUTION_POLICY_MISSING',
        '独立验证缺少当前 Run 的不可变执行策略');
    }
    const permissionScope = normalizeStrictPermissionScope(
      boundPolicy.policy.permissionScope
    );
    let managedWorkspace = null;
    let finalSnapshot = null;
    if (worktreeManager) {
      managedWorkspace = await worktreeManager.verifyRunWorkspace({
        projectId:trusted.projectId,
        missionId,
        runId,
        purpose:'pre-verification',
        requireClean:false
      });
      finalSnapshot = worktreeManager.getFinalSnapshot({
        projectId:trusted.projectId,
        missionId,
        runId,
        attempt:run.attempt,
        generation:run.leaseGeneration
      });
      if (!finalSnapshot) {
        throw lifecycleError('SNAPSHOT_INVALID',
          '当前 Attempt 缺少原退出事实绑定的最终快照；现场已保留，需人工核查后重试');
      }
      if (finalSnapshot.verificationStatus !== 'pending') {
        throw lifecycleError('RUN_VERIFICATION_EVIDENCE_INVALID',
          '当前最终快照已有不可变验证结果');
      }
      await worktreeManager.verifySnapshotFresh({
        projectId:trusted.projectId,
        missionId,
        snapshotId:finalSnapshot.id,
        requireClean:false
      });
    }
    const preparedWorkspace = await prepareVerificationWorkspace({
      mission, run, artifacts, permissionScope,
      managedWorkspace
    });
    const workspacePath = preparedWorkspace.workspacePath;
    const verificationBaseline = {
      schemaVersion: 1,
      runId: run.id,
      runVersion: run.version,
      runState: run.state,
      attempt: run.attempt,
      generation: run.leaseGeneration,
      dispatchStatus: dispatch.status,
      exitEventId: exitEvent.id,
      artifactsDigest: verificationArtifactSetDigest(artifacts)
    };
    const verifierAbortController = new AbortController();
    const verifierContext = Object.freeze({
      projectId:trusted.projectId,
      missionId,
      run:{
        id:run.id, attempt:run.attempt, state:run.state, runType:run.runType,
        leaseGeneration:run.leaseGeneration, workspaceMode:run.workspaceMode
      },
      dispatch:{ status:dispatch.status },
      plan:{ id:plan.id, version:plan.version, planHash:plan.planHash },
      task:{ id:task.id, workstreamKey:task.workstreamKey, sourcePlanId:task.sourcePlanId },
      workstream:structuredClone(workstream),
      artifacts:artifacts.map(artifact => ({
        id:artifact.id, name:artifact.name, storageKind:artifact.storageKind,
        storageRef:artifact.storageRef, checksum:artifact.checksum,
        sizeBytes:artifact.sizeBytes, verificationStatus:artifact.verificationStatus
      })),
      exit:{ eventId:exitEvent.id, exitCode:exitEvent.payload.exitCode ?? null,
        createdAt:exitEvent.createdAt ?? null },
      snapshot: finalSnapshot ? {
        id:finalSnapshot.id,
        evidenceDigest:finalSnapshot.evidenceDigest,
        baseCommit:finalSnapshot.baseCommit,
        headCommit:finalSnapshot.headCommit,
        branch:finalSnapshot.branch,
        deliveryState:finalSnapshot.deliveryState
      } : null,
      workspacePath,
      requiredAcceptance:[...(workstream.acceptance_tests || [])],
      signal:verifierAbortController.signal
    });
    const verificationEvidenceDigest = digestJson({
      baseline:verificationBaseline,
      planId:plan.id, planHash:plan.planHash, verifierId:verifierSpec.id,
      snapshotDigest:finalSnapshot?.evidenceDigest ?? null,
      acceptance:verifierContext.requiredAcceptance
    });
    const verifierBudget = verifierBudgetDescriptor();
    let verificationRound = null;
    if (repository.budget) {
      const claimed = repository.budget.claimVerificationRound({
        projectId:trusted.projectId, missionId, runId,
        attempt:expectedAttempt, generation:expectedGeneration,
        evidenceDigest:verificationEvidenceDigest, verifierId:verifierSpec.id,
        actor:trusted.actor, idempotencyKey:input.idempotencyKey,
        rerunReason:input.rerunReason ?? null,
        costly:Boolean(verifierBudget), requested:verifierBudget?.requested || null,
        shrinkable:verifierBudget?.shrinkable || {},
        contract:verifierBudget?.contract || null,
        capability:verifierBudget?.capability || null
      });
      if (!claimed.owner) {
        const existing = claimed.round;
        if (existing.status === 'completed' && existing.resultReceipt) {
          return { ...existing.resultReceipt, replayed:true };
        }
        if (existing.status === 'rejected') {
          throw lifecycleError('RUN_VERIFICATION_REJECTED_REQUIRES_RERUN',
            '上一验证结果未被接受；必须提供明确原因创建新验证轮次');
        }
        if (existing.result) {
          if (existing.callId) {
            settleVerifierBudget(trusted.projectId, existing.callId,
              { usage:existing.result.usage });
          }
          const storedBase = {
            missionId, runId, expectedGeneration, expectedAttempt,
            verificationId:existing.result.verificationId,
            idempotencyKey:existing.ownerIdempotencyKey,
            ...(existing.result.requestId ? { requestId:existing.result.requestId } : {})
          };
          return repository.recordRunVerification(commandInput(
            { ...trusted, actor:existing.ownerActor }, missionId, storedBase,
            { ...existing.result.payload, verificationRunId:existing.id }
          ));
        }
        throw lifecycleError(existing.status === 'uncertain'
          ? 'RUN_VERIFICATION_UNCERTAIN' : 'RUN_VERIFICATION_IN_PROGRESS',
          existing.status === 'uncertain'
            ? '原验证调用是否发生尚未核实，不能重复付费验证'
            : '同一验证证据轮次正在由另一入口执行');
      }
      verificationRound = repository.budget.startVerificationRound({
        verificationRunId:claimed.round.id
      });
      if (verificationRound.callId && typeof launcher?.registerBudgetStopTarget === 'function') {
        launcher.registerBudgetStopTarget(verificationRound.callId,verifierAbortController);
      }
    }
    let rawResult;
    try {
      rawResult = await verifierSpec.verify(verifierContext);
    } catch (error) {
      if (verificationRound?.callId && typeof launcher?.unregisterBudgetStopTarget === 'function') {
        launcher.unregisterBudgetStopTarget(verificationRound.callId);
      }
      if (verificationRound?.callId && verifierAbortController.signal.aborted) {
        repository.budget.acknowledgeBudgetStop({
          callId:verificationRound.callId,confirmed:true,
          evidence:{ verifierReturned:false }
        });
      }
      if (verificationRound && repository.budget) {
        repository.budget.markVerificationUncertain({
          verificationRunId:verificationRound.id
        });
      }
      throw lifecycleError('RUN_VERIFICATION_UNAVAILABLE',
        `独立验证器无法完成验证：${error?.code || 'VERIFIER_ERROR'}`);
    }
    if (verificationRound?.callId && typeof launcher?.unregisterBudgetStopTarget === 'function') {
      launcher.unregisterBudgetStopTarget(verificationRound.callId);
    }
    if (verificationRound?.callId && verifierAbortController.signal.aborted) {
      repository.budget.acknowledgeBudgetStop({
        callId:verificationRound.callId,confirmed:true,
        evidence:{ verifierReturned:true }
      });
    }
    if (verificationRound?.callId) {
      settleVerifierBudget(trusted.projectId, verificationRound.callId, rawResult);
    }
    let normalized;
    try {
      normalized = normalizeVerifierResult(rawResult,verifierSpec.id,{
        run,exitEvent,requiredAcceptance:verifierContext.requiredAcceptance
      });
    } catch (error) {
      if (verificationRound && repository.budget) {
        repository.budget.markVerificationRejected({
          verificationRunId:verificationRound.id
        });
      }
      throw error;
    }
    if (worktreeManager) {
      const currentWorkspace = await worktreeManager.verifyRunWorkspace({
        projectId:trusted.projectId,
        missionId,
        runId,
        purpose:'verification-callback-post',
        requireClean:false
      });
      if (managedWorkspace
          && (!currentWorkspace.valid
            || currentWorkspace.path !== managedWorkspace.path
            || JSON.stringify(currentWorkspace.identity)
              !== JSON.stringify(managedWorkspace.identity))) {
        throw lifecycleError('RUN_VERIFICATION_WORKSPACE_INVALID',
          '独立验证回调期间 Run 工作区路径或身份发生变化');
      }
    }
    if (normalized.outcome === 'passed') {
      await reconfirmPassedVerificationWorkspace({
        baseline: preparedWorkspace.baseline,
        mission, run, artifacts, permissionScope, managedWorkspace
      });
    }
    if (finalSnapshot) {
      const fresh = await worktreeManager.verifySnapshotFresh({
        projectId:trusted.projectId,
        missionId,
        snapshotId:finalSnapshot.id,
        requireClean:false
      });
      const status = fresh.snapshot.evidence.worktreeStatus;
      const actual = fresh.snapshot;
      normalized.workspace = {
        ...normalized.workspace,
        available:true,
        accepted:normalized.workspace.accepted,
        headCommit:actual.headCommit,
        branch:actual.branch,
        clean:actual.clean,
        modifiedCount:status?.categories?.staged
          + status?.categories?.unstaged + status?.categories?.conflicts || 0,
        untrackedCount:status?.categories?.untracked ?? 0
      };
      normalized.evidence = {
        ...normalized.evidence,
        workspace:structuredClone(normalized.workspace)
      };
      normalized.evidenceDigest = digestJson(normalized.evidence);
    }
    const verificationPayload = {
      runId,expectedGeneration,expectedAttempt,verificationId,
      verifierId:verifierSpec.id,
      outcome:normalized.outcome,
      evidenceDigest:normalized.evidenceDigest,
      evidence:normalized.evidence,
      artifactChecks:normalized.artifactChecks,
      workspaceSummary:normalized.workspace,
      exitEventId:exitEvent.id,
      verificationBaseline,
      ...(finalSnapshot ? {
        snapshotId:finalSnapshot.id,
        snapshotDigest:finalSnapshot.evidenceDigest
      } : {})
    };
    if (verificationRound && repository.budget) {
      repository.budget.storeVerificationResult({
        verificationRunId:verificationRound.id, outcome:normalized.outcome,
        result:{ verificationId, requestId:input.requestId ?? null,
          payload:verificationPayload, usage:isJsonObject(rawResult.usage)
            ? rawResult.usage : null }
      });
    }
    try {
      return repository.recordRunVerification(commandInput(
        { ...trusted, missionId },missionId,input,{
          ...verificationPayload,
          ...(verificationRound ? { verificationRunId:verificationRound.id } : {})
        }
      ));
    } catch (error) {
      if (verificationRound && repository.budget && Number(error?.status) === 409) {
        repository.budget.markVerificationRejected({
          verificationRunId:verificationRound.id
        });
      }
      throw error;
    }
  }

  function retryRun(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'retry-run',MANAGERS);
    const input = pick(rawInput,[
      'missionId','runId','expectedGeneration','expectedAttempt','idempotencyKey','requestId'
    ],['missionId','runId','expectedGeneration','expectedAttempt','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const previous = repository.getExecutionCommandReceipt({
      projectId:trusted.projectId,missionId,actor:trusted.actor,idempotencyKey:input.idempotencyKey
    });
    const previousRun = repository.getAgentRun({
      projectId:trusted.projectId,missionId,id:runId
    });
    if (!previousRun) throw lifecycleError('RUN_NOT_FOUND','Run 不存在',{},404);
    const previousReceipt = previous?.operation === 'retry' ? previous.receipt : null;
    if (previous) {
      if (!previousReceipt || previousReceipt.previousRunId !== runId
          || previousReceipt.previousGeneration !== input.expectedGeneration
          || previousReceipt.attempt !== Number(input.expectedAttempt) + 1) {
        throw lifecycleError('IDEMPOTENCY_KEY_CONFLICT','相同 Retry 请求键已用于其他内容');
      }
      return { ...previousReceipt, replayed:true };
    }
    const context = taskContext({ ...trusted, missionId },previousRun.taskId);
    if (context.approvedPlan.id !== previousRun.planId) {
      throw lifecycleError('RUN_PLAN_SUPERSEDED','任务当前批准 Plan 已变化，需要重规划/重批');
    }
    const repositoryInput = commandInput({ ...trusted, missionId },missionId,input,{
      runId,
      expectedGeneration:positiveInteger(input.expectedGeneration,'expectedGeneration',0),
      expectedAttempt:positiveInteger(input.expectedAttempt,'expectedAttempt'),
      run:{
        taskId:context.task.id,
        planId:context.approvedPlan.id,
        agentProfileId:context.profile.id,
        expectedProfileVersion:context.profile.version,
        workspaceMode:'write'
      },
      binding:context.policyBundle.binding,
      policy:context.policyBundle.policy,
      policyDigest:context.policyBundle.policyDigest
    });
    return repository.retryFailedRun(repositoryInput);
  }

  async function cancelRun(trustedInput, rawInput) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'cancel',ALL);
    const input = pick(rawInput,[
      'missionId','runId','expectedGeneration','expectedVersion','idempotencyKey','requestId'
    ],['missionId','runId','idempotencyKey']);
    const missionId = trustedMission(trusted,input.missionId);
    const runId = text(input.runId,'runId',256);
    const repositoryInput = commandInput({ ...trusted, missionId },missionId,input,{
      runId,
      expectedGeneration:input.expectedGeneration == null
        ? null : positiveInteger(input.expectedGeneration,'expectedGeneration',0),
      expectedVersion:input.expectedVersion == null
        ? null : positiveInteger(input.expectedVersion,'expectedVersion'),
      leaseOwnerOnly:trusted.role === 'worker',
      ...(trusted.role === 'worker' ? { pendingManagerOnly:true } : {})
    });
    const previous = repository.getExecutionCommandReceipt({
      projectId:trusted.projectId,missionId,actor:trusted.actor,idempotencyKey:input.idempotencyKey
    });
    if (previous) {
      if (previous.operation !== 'cancel-flow'
          || previous.requestHash !== commandHash('cancel-flow',repositoryInput)) {
        throw lifecycleError('IDEMPOTENCY_KEY_CONFLICT','相同取消请求键已用于其他内容');
      }
      return { ...previous.receipt, replayed:true };
    }
    const result = repository.cancelRunLifecycle(repositoryInput);
    if (result.status === 'cancel_requested' && launcher) {
      const signal = launcher.signalCancellation(trusted,{
        runId,expectedGeneration:repositoryInput.expectedGeneration
      });
      return { ...result, activeInvocation:signal.activeInvocation,
        signalSent:signal.signalSent };
    }
    if (worktreeManager && result.status === 'closed'
        && result.replayed !== true) {
      const run = repository.getAgentRun({
        projectId:trusted.projectId, missionId, id:runId
      });
      if (run?.workspaceMode !== 'read_only') {
        try {
          await worktreeManager.recordRunSnapshot({
            projectId:trusted.projectId,
            missionId,
            runId,
            phase:'final',
            actor:trusted.actor,
            idempotencyKey:`cancel-snapshot:${idempotencyKey}`,
            requestId:input.requestId ?? null
          });
        } catch (error) {
          try {
            worktreeManager.recordSnapshotFailure({
              projectId:trusted.projectId,
              missionId,
              runId,
              actor:trusted.actor,
              error
            });
          } catch {
            // Terminal cancellation evidence remains authoritative.
          }
        }
      }
    }
    return result;
  }

  function status(trustedInput, { missionId, runId } = {}) {
    const trusted = requireTrustedMissionRunContext(trustedInput,'status',ALL);
    const safeMissionId = trustedMission(trusted,missionId);
    const safeRunId = text(runId,'runId',256);
    let result;
    if (launcher) {
      result = launcher.status(trusted,{ runId:safeRunId });
    } else {
      const run = repository.getAgentRun({
        projectId:trusted.projectId,missionId:safeMissionId,id:safeRunId
      });
      if (!run) throw lifecycleError('RUN_NOT_FOUND','Run 不存在',{},404);
      const dispatch = repository.getRunDispatch({
        projectId:trusted.projectId,missionId:safeMissionId,runId:safeRunId
      });
      result = {
        runId:run.id, runState:run.state, processStatus:dispatch?.status ?? 'not_dispatched',
        runtimeSessionId:run.executorSessionId ?? null, processId:run.processId ?? null,
        exitCode:run.exitCode ?? null, leaseGeneration:run.leaseGeneration,
        leaseExpiresAt:run.leaseExpiresAt ?? null, recoveryRequired:dispatch?.status === 'uncertain',
        failureCode:run.failureCode ?? null
      };
    }
    const events = repository.listRunEventsAfterCursor({
      projectId:trusted.projectId,missionId:safeMissionId,runId:safeRunId,
      type:'run.failure_policy_evaluated',limit:200
    });
    return {
      ...result,
      failurePolicy:events.at(-1)?.payload ?? null
    };
  }

  return Object.freeze({
    createExecutionRun,
    bindWorkspace,
    prepareExecutionWorkspace,
    enqueueExecutionRun,
    claimExecutionRun,
    requestCompletion,
    deliverInput,
    verifyRun,
    retryRun,
    cancelRun,
    status
  });
}

export {
  createTrustedMissionRunContext
};
