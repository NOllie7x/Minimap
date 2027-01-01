import { createHash } from 'node:crypto';
import {
  canonicalJson, defaultSubagentPolicy, isJsonObject, normalizeStrictPermissionScope,
  validateStrictBudget
} from './mission-domain.js';
import { PLAN_VALIDATOR_VERSION } from './mission-plan-validator.js';
import { runtimeErrorTaxonomy } from './runtime-errors.js';
import { validateRelativeAgentPath } from './security-policy.js';
import {
  budgetFieldValue, executionBudgetFromContracts, normalizeBudgetContract
} from './budget-contract.js';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function pick(run, snake, camel) {
  return run?.[camel] ?? run?.[snake];
}

function boundedUniqueStrings(values, label) {
  if (!Array.isArray(values) || values.length > 64
      || values.some(value => typeof value !== 'string' || !value || value.length > 2048
        || !value.isWellFormed() || value.includes('\0'))) {
    throw Object.assign(new Error(`${label} 必须是有界字符串数组`), {
      status: 409, code: 'RUN_POLICY_INVALID'
    });
  }
  return [...new Set(values)];
}

function normalizeScopes(values, label) {
  const normalized = boundedUniqueStrings(values || [], label).map(value =>
    value.replaceAll('\\', '/').toLowerCase());
  if (normalized.some(value => value.startsWith('/') || /^[a-z]:/.test(value)
      || value.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw Object.assign(new Error(`${label} 包含不可证明的相对路径模式`), {
      status: 409, code: 'RUN_POLICY_INVALID'
    });
  }
  return normalized;
}

function globSegmentMatches(pattern, value) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += char.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
  }
  return new RegExp(source + '$', 'i').test(value);
}

function globPatternCovers(superPattern, subPattern) {
  const sup = superPattern.replaceAll('\\', '/').split('/');
  const sub = subPattern.replaceAll('\\', '/').split('/');
  function visit(superIndex, subIndex) {
    if (superIndex === sup.length) return subIndex === sub.length;
    if (sup[superIndex] === '**') {
      if (superIndex === sup.length - 1) return true;
      for (let cursor = subIndex; cursor <= sub.length; cursor += 1) {
        if (visit(superIndex + 1, cursor)) return true;
      }
      return false;
    }
    if (subIndex === sub.length || sub[subIndex] === '**') return false;
    const superSegment = sup[superIndex];
    const subSegment = sub[subIndex];
    if (superSegment.includes('*') || superSegment.includes('?')) {
      if (subSegment.includes('*') || subSegment.includes('?')) {
        return superSegment === subSegment;
      }
      if (!globSegmentMatches(superSegment, subSegment)) return false;
    } else if (superSegment !== subSegment) {
      return false;
    }
    return visit(superIndex + 1, subIndex + 1);
  }
  return visit(0, 0);
}

// The schema stores an OR-list of glob patterns and cannot represent an
// arbitrary conjunction inline. Return only intersections that one side can
// prove it contains; an incomparable overlap is conservatively removed.
function intersectScopes(left, right) {
  const result = [];
  for (const leftPattern of left) {
    for (const rightPattern of right) {
      if (globPatternCovers(leftPattern, rightPattern)) {
        result.push(rightPattern);
      } else if (globPatternCovers(rightPattern, leftPattern)) {
        result.push(leftPattern);
      }
    }
  }
  return [...new Set(result)];
}

export function digestJson(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function runRequiresDependencyProof({
  repository, worktreeManager = null, projectId, missionId, run
}) {
  if (!run
      || (run.runType ?? run.run_type) !== 'execution'
      || (run.workspaceMode ?? run.workspace_mode) === 'read_only') {
    return { required: false, dependencyCount: 0 };
  }
  const planId = run.planId ?? run.plan_id ?? null;
  const taskId = run.taskId ?? run.task_id ?? null;
  const dependencies = planId && taskId && repository
    ? repository.listMissionTaskDependencies(projectId, missionId, planId)
      .filter(edge => edge.taskId === taskId)
    : [];
  const managed = taskId && worktreeManager
    ? worktreeManager.getManagedByRun(projectId, missionId, run.id)
    : null;
  const frozenDependency =
    managed?.baselineKind === 'dependency_integration';
  return {
    required: dependencies.length > 0 || frozenDependency,
    dependencyCount: dependencies.length,
    taskId: taskId ?? null,
    baselineKind: managed?.baselineKind ?? null,
    baselineIntegrationId: managed?.baselineIntegrationId ?? null
  };
}

function decodedArtifactJson(artifact, camel, jsonColumn) {
  if (Object.hasOwn(artifact, camel)) return artifact[camel] ?? null;
  const raw = artifact[jsonColumn];
  if (raw == null) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); }
  catch { return { invalidJson: raw }; }
}

// Run verification binds the exact persisted Artifact collection, including
// immutable content metadata and verification fields. The same digest is
// recomputed inside recordRunVerification's write transaction.
export function verificationArtifactSetDigest(artifacts = []) {
  const rows = [...artifacts].map(artifact => ({
    id: artifact.id ?? null,
    artifactType: artifact.artifactType ?? artifact.artifact_type ?? null,
    name: artifact.name ?? null,
    storageKind: artifact.storageKind ?? artifact.storage_kind ?? null,
    storageRef: artifact.storageRef ?? artifact.storage_ref ?? null,
    checksumAlgorithm: artifact.checksumAlgorithm ?? artifact.checksum_algorithm ?? null,
    checksum: artifact.checksum ?? null,
    sizeBytes: Number(artifact.sizeBytes ?? artifact.size_bytes ?? 0),
    mimeType: artifact.mimeType ?? artifact.mime_type ?? null,
    commitId: artifact.commitId ?? artifact.commit_id ?? null,
    metadata: decodedArtifactJson(artifact, 'metadata', 'metadata_json'),
    createdBy: artifact.createdBy ?? artifact.created_by ?? null,
    createdAt: artifact.createdAt ?? artifact.created_at ?? null,
    verificationStatus: artifact.verificationStatus
      ?? artifact.verification_status ?? null,
    verifiedAt: artifact.verifiedAt ?? artifact.verified_at ?? null,
    verificationResult: decodedArtifactJson(
      artifact, 'verificationResult', 'verification_result_json'
    )
  })).sort((left, right) => String(left.id).localeCompare(String(right.id)));
  return digestJson({ schemaVersion: 1, artifacts: rows });
}

function artifactPathKey(value) {
  const normalized = validateRelativeAgentPath(value, 'expected_artifact');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// Path-like requirements are bound to the canonical relative storageRef and
// relative_path storage kind. Bare names remain compatible with legacy logical
// artifacts that only carry a display name.
export function resolveRequiredArtifact(artifacts, required) {
  if (typeof required !== 'string' || !required.trim()
      || required.length > 512 || !required.isWellFormed()) {
    return { kind:'invalid', invalid:true, matches:[] };
  }
  if (!/[\\/]/.test(required)) {
    return {
      kind:'logical',
      invalid:false,
      matches:(artifacts || []).filter(artifact => artifact?.name === required)
    };
  }
  let expectedKey;
  try { expectedKey = artifactPathKey(required); }
  catch { return { kind:'path', invalid:true, matches:[] }; }
  const matches = (artifacts || []).filter(artifact => {
    const kind = artifact?.storageKind ?? artifact?.storage_kind;
    const ref = artifact?.storageRef ?? artifact?.storage_ref;
    if (kind !== 'relative_path' || typeof ref !== 'string') return false;
    try { return artifactPathKey(ref) === expectedKey; }
    catch { return false; }
  });
  return { kind:'path', invalid:false, matches };
}

export function acceptanceEvidenceProblem(acceptance, {
  requiredTests = [], outcome, failureReason = null
} = {}) {
  if (!Array.isArray(acceptance) || acceptance.length > 32) {
    return { code:'INVALID_VERIFICATION_EVIDENCE', message:'验收证据必须是有界数组' };
  }
  const byTest = new Map();
  for (const check of acceptance) {
    if (!isJsonObject(check)
        || Object.keys(check).some(key => !['test','passed','evidenceDigest'].includes(key))
        || typeof check.test !== 'string' || !check.test.trim() || check.test.length > 1024
        || typeof check.passed !== 'boolean'
        || typeof check.evidenceDigest !== 'string'
        || !/^[a-f0-9]{64}$/.test(check.evidenceDigest)) {
      return { code:'INVALID_VERIFICATION_EVIDENCE', message:'验收证据项无效' };
    }
    if (byTest.has(check.test)) {
      return {
        code:'RUN_ACCEPTANCE_EVIDENCE_CONFLICT',
        message:`验收测试 ${check.test} 存在重复结果，无法唯一判定`
      };
    }
    byTest.set(check.test,check);
  }
  if (outcome !== 'passed') return null;
  if (failureReason !== null && failureReason !== undefined) {
    return {
      code:'RUN_ACCEPTANCE_EVIDENCE_CONFLICT',
      message:'整体通过不能同时携带 failureReason'
    };
  }
  for (const required of requiredTests || []) {
    const check = byTest.get(required);
    if (!check) {
      return {
        code:'RUN_ACCEPTANCE_EVIDENCE_INCOMPLETE',
        message:`独立验证缺少必需验收测试 ${required}`
      };
    }
    if (check.passed !== true) {
      return {
        code:'RUN_ACCEPTANCE_EVIDENCE_CONFLICT',
        message:`独立验证整体通过但必需测试 ${required} 未通过`
      };
    }
  }
  return null;
}

function exitEvidenceConforms(result, executorType) {
  if (result.processStatus !== 'exited' || result.exitSignal !== null) return false;
  if (executorType === 'cli') return Number.isSafeInteger(result.exitCode);
  return result.exitCode === null || Number.isSafeInteger(result.exitCode);
}

// One server-side disposition for every trusted Adapter implementation. The
// Adapter's terminal status is still evidence; started/running are intermediate
// facts and cannot become verification-ready merely because execute() returned.
export function classifyAdapterOutcome(result, { executorType, startedConfirmed = false }) {
  const status = result?.processStatus;
  const existing = result?.error && typeof result.error === 'object'
    && typeof result.error.code === 'string' ? result.error : null;
  const baseDetails = {
    adapterStatus:status ?? null,
    exitCode:result?.exitCode ?? null,
    exitSignal:result?.exitSignal ?? null
  };
  const stopEvidencePresent = isJsonObject(existing?.details)
    && Object.hasOwn(existing.details, 'stopConfirmed');
  const stopNotConfirmed = stopEvidencePresent
    && existing.details.stopConfirmed !== true;
  const errorValue = (fallbackCode,fallbackMessage,extra = {}) => ({
    code:existing?.code || fallbackCode,
    message:existing?.message || fallbackMessage,
    details:{
      ...baseDetails,
      ...(isJsonObject(existing?.details) ? existing.details : {}),
      ...extra
    }
  });
  const uncertain = (fallbackCode,fallbackMessage,reason) => ({
    disposition:'uncertain',
    error:errorValue(fallbackCode,fallbackMessage,{ reason })
  });

  if (existing && ['CANCEL_NOT_CONFIRMED','START_CONFIRMATION_FAILED'].includes(existing.code)) {
    return uncertain(existing.code,existing.message,'EXECUTION_NOT_CONFIRMED');
  }
  if (['started','running','unknown'].includes(status)) {
    return uncertain('EXECUTION_UNCERTAIN',
      `Adapter 返回非终态结果 ${status}，当前调用已返回但没有可信停止证据`,
      'NON_TERMINAL_EXECUTION_RESULT');
  }
  if (status === 'cancelled') {
    if (existing) return uncertain(existing.code,existing.message,'CANCEL_NOT_CONFIRMED');
    if (!startedConfirmed) {
      return {
        disposition:'launch_failure',
        error:errorValue('RUN_CANCELLED','启动确认前已取消，未创建可确认进程',{
          reason:'START_NOT_CONFIRMED'
        })
      };
    }
    return { disposition:'cancelled',error:null };
  }
  if (status === 'failed_to_start') {
    if (startedConfirmed) {
      return uncertain('EXECUTION_UNCERTAIN',
        '启动已确认但 Adapter 同时声明 failed_to_start，证据冲突',
        'CONFLICTING_START_EVIDENCE');
    }
    return {
      disposition:'launch_failure',
      error:errorValue('START_CONFIRMATION_FAILED','执行器未能启动',{
        reason:'ADAPTER_REPORTED_FAILED_TO_START'
      })
    };
  }
  if (status === 'crashed' || status === 'timed_out') {
    const fallbackCode = status === 'timed_out' ? 'RUN_TIMEOUT' : 'RUNTIME_CRASHED';
    const fallbackMessage = status === 'timed_out'
      ? '执行器超时并报告终止' : '执行器报告崩溃终止';
    if (!startedConfirmed) {
      return uncertain(fallbackCode,fallbackMessage,'TERMINAL_FAILURE_WITHOUT_START_CONFIRMATION');
    }
    if (stopNotConfirmed) {
      return uncertain(fallbackCode,fallbackMessage,'STOP_NOT_CONFIRMED');
    }
    return {
      disposition:'failed',
      error:errorValue(fallbackCode,fallbackMessage,{
        reason:status === 'timed_out' ? 'TERMINAL_TIMEOUT' : 'TERMINAL_CRASH'
      })
    };
  }
  if (status === 'exited') {
    if (!exitEvidenceConforms(result,executorType)) {
      return uncertain('EXECUTION_UNCERTAIN',
        'Adapter 声明 exited，但退出码或信号不符合执行器契约',
        'EXIT_EVIDENCE_INCOMPLETE');
    }
    if (stopNotConfirmed) {
      return uncertain('EXECUTION_UNCERTAIN',
        'Adapter 报告退出但明确未确认停止，不能按正常退出结算',
        'STOP_NOT_CONFIRMED');
    }
    if (!startedConfirmed) {
      return uncertain('EXECUTION_UNCERTAIN',
        'Adapter 报告退出但缺少服务端启动确认，不能直接结算为已退出',
        'EXIT_WITHOUT_START_CONFIRMATION');
    }
    if (existing) {
      return {
        disposition:'failed',
        error:errorValue(existing.code,existing.message,{ reason:'ADAPTER_REPORTED_FAILURE_AFTER_EXIT' })
      };
    }
    return { disposition:'record_exit',error:null };
  }
  return uncertain('EXECUTION_UNCERTAIN','Adapter 结果缺少可识别的终态','UNKNOWN_ADAPTER_RESULT_STATUS');
}

export function effectiveSubagentPolicy(snapshot, workstream) {
  const runtimeRequirements = workstream.runtime_requirements || {};
  const configured = snapshot.capabilities?.subagent_policy;
  if (runtimeRequirements.native_subagents === 'supported'
      && configured?.enabled === true) {
    return structuredClone(configured);
  }
  return defaultSubagentPolicy();
}

// This policy is derived from the approved Plan and the immutable Profile snapshot.
// The Profile snapshot itself remains byte-for-byte compatible with v10 triggers.
export function buildBoundExecutionPolicy({ profile, profileSnapshot, mission, planRecord,
  task, workstream }) {
  if (!profile || !profileSnapshot || !mission || !planRecord || !task || !workstream) {
    throw Object.assign(new Error('生成执行策略缺少受信 Plan/Task/Profile 上下文'), {
      status: 409, code: 'RUN_POLICY_INVALID'
    });
  }
  if (planRecord.schemaVersion !== 2
      || planRecord.validationResult?.validator_version !== PLAN_VALIDATOR_VERSION) {
    throw Object.assign(new Error('新 execution Run 只能消费当前 validator 的 v2 Plan'), {
      status: 409, code: 'PLAN_EVIDENCE_STALE'
    });
  }
  const basePermission = normalizeStrictPermissionScope(profileSnapshot.permission_scope);
  const requestedTools = boundedUniqueStrings(workstream.tools || [], 'workstream.tools');
  const tools = requestedTools.filter(tool => basePermission.tools.includes(tool));
  const requestedWriteScope = normalizeScopes(
    workstream.write_scope || [], 'workstream.write_scope'
  );
  const writeScope = intersectScopes(
    requestedWriteScope, basePermission.write
  );
  const requestedReadScope = normalizeScopes([
    ...(workstream.read_only_scope || []), ...(workstream.write_scope || [])
  ], 'workstream.read_only_scope');
  const readScope = intersectScopes(
    requestedReadScope,
    [...new Set([...basePermission.read, ...basePermission.write])]
  );
  const permissionScope = normalizeStrictPermissionScope({
    ...basePermission,
    tools,
    read: readScope,
    write: writeScope
  });
  const profileBudget = profileSnapshot.budget;
  const profileContract = normalizeBudgetContract(profileBudget, { label: 'profile.budget' });
  const workstreamContract = normalizeBudgetContract(workstream.budget, {
    label: 'workstream.budget', allowImplicitV2: true
  });
  const budget = executionBudgetFromContracts([profileContract, workstreamContract]);
  validateStrictBudget(budget);
  const executionPolicy = structuredClone(profileSnapshot.capabilities.execution_policy);
  const subagentPolicy = effectiveSubagentPolicy(profileSnapshot, workstream);
  if (budget.subagents && subagentPolicy.enabled) {
    subagentPolicy.max_concurrent = Math.min(
      subagentPolicy.max_concurrent, budget.subagents.max_concurrent);
    subagentPolicy.max_depth = Math.min(subagentPolicy.max_depth, budget.subagents.max_depth);
    subagentPolicy.max_total = Math.min(subagentPolicy.max_total, budget.subagents.max_total);
  }
  const policy = {
    schemaVersion: 1,
    workstreamKey: workstream.key,
    permissionScope,
    budget,
    subagentPolicy,
    executionPolicy,
    failureStrategy: workstream.failure_strategy,
    requiredTools: tools,
    requiredArtifacts: boundedUniqueStrings(workstream.expected_artifacts || [],
      'workstream.expected_artifacts'),
    runtimeRequirements: structuredClone(workstream.runtime_requirements || {})
  };
  const binding = {
    runType: 'execution',
    planId: planRecord.id,
    planVersion: planRecord.version,
    planHash: planRecord.planHash,
    taskId: task.id,
    workstreamKey: workstream.key,
    profileId: profile.id,
    profileVersion: profile.version,
    snapshotDigest: digestJson(profileSnapshot),
    budgetContractVersion: budget.schema_version,
    validatorVersion: PLAN_VALIDATOR_VERSION,
    logicalRunKey: `workstream:${task.id}`
  };
  return {
    binding,
    policy,
    policyDigest: digestJson(policy)
  };
}

export function verifyBoundExecutionPolicy(payload, { run, approvedPlan = null, task = null }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || !payload.binding || !payload.policy || typeof payload.policyDigest !== 'string') {
    return { valid: false, reason: 'missing' };
  }
  const binding = payload.binding;
  const rawSnapshot = pick(run, 'profile_snapshot_json', 'profileSnapshot');
  let snapshot = rawSnapshot;
  if (typeof rawSnapshot === 'string') {
    try { snapshot = JSON.parse(rawSnapshot); }
    catch { return { valid: false, reason: 'snapshot' }; }
  }
  const expected = {
    runType: pick(run, 'run_type', 'runType'),
    planId: pick(run, 'plan_id', 'planId'),
    planVersion: approvedPlan?.version ?? null,
    planHash: approvedPlan?.planHash ?? null,
    taskId: task?.id ?? null,
    workstreamKey: pick(task, 'workstream_key', 'workstreamKey') ?? null,
    profileId: pick(run, 'agent_profile_id', 'agentProfileId'),
    profileVersion: pick(run, 'agent_profile_version', 'agentProfileVersion'),
    snapshotDigest: digestJson(snapshot ?? {}),
    validatorVersion: PLAN_VALIDATOR_VERSION,
    logicalRunKey: pick(run, 'logical_run_key', 'logicalRunKey')
  };
  for (const field of Object.keys(expected)) {
    if (binding[field] !== expected[field]) return { valid: false, reason: `binding:${field}` };
  }
  if (binding.runType !== 'execution' || binding.validatorVersion !== PLAN_VALIDATOR_VERSION
      || payload.policyDigest !== digestJson(payload.policy)) {
    return { valid: false, reason: 'digest' };
  }
  if (binding.budgetContractVersion !== undefined
      && binding.budgetContractVersion !== payload.policy.budget?.schema_version) {
    return { valid: false, reason: 'binding:budgetContractVersion' };
  }
  if (binding.planId !== approvedPlan?.id
      || binding.planHash !== approvedPlan?.planHash
      || pick(task, 'source_plan_id', 'sourcePlanId') !== approvedPlan?.id) {
    return { valid: false, reason: 'plan' };
  }
  return { valid: true, binding, policy: payload.policy };
}

function classifyFailureCode(code) {
  const entry = runtimeErrorTaxonomy()[code] || null;
  return {
    retryable: entry?.retryable === true,
    category: entry?.category || 'runtime'
  };
}

function remainingBudget(limit, used) {
  for (const field of ['tokens', 'cost_micros', 'wall_time_seconds', 'turns', 'tool_calls']) {
    let ceiling;
    try { ceiling = budgetFieldValue(limit, field); } catch { return { ok: false, field }; }
    if (ceiling === null) continue;
    if (!Number.isSafeInteger(ceiling) || ceiling < 0
        || !Number.isSafeInteger(used?.[field]) || used[field] < 0) {
      return { ok: false, field };
    }
    if (used[field] >= ceiling) return { ok: false, field };
  }
  return { ok: true, field: null };
}

export function assessFailurePolicy({ run, snapshot, workstream, failureCode, attempts,
  logicalUsage, missionUsage, missionBudget, budgetAvailability = null, now }) {
  const classification = classifyFailureCode(failureCode);
  const executionPolicy = snapshot.capabilities?.execution_policy || {};
  const maxRetries = Number.isSafeInteger(executionPolicy.max_retries)
    ? executionPolicy.max_retries : 0;
  const maxAttempts = 1 + maxRetries;
  const strategy = workstream.failure_strategy;
  const attempt = Number(run.attempt);
  const logicalRemain = budgetAvailability?.logicalBudget
    ? { ...budgetAvailability.logicalBudget }
    : remainingBudget(snapshot.budget, logicalUsage);
  const missionRemain = budgetAvailability?.missionBudget
    ? { ...budgetAvailability.missionBudget }
    : remainingBudget(missionBudget, missionUsage);
  const sideEffectsDenied =
    (snapshot.permission_scope?.external_side_effects?.mode ?? 'deny') === 'deny';
  const attemptAvailable = attempt < maxAttempts;
  const budgetAvailable = budgetAvailability
    ? budgetAvailability.ok === true : logicalRemain.ok && missionRemain.ok;
  const backoff = Number.isSafeInteger(executionPolicy.retry_backoff_seconds)
    ? executionPolicy.retry_backoff_seconds : 0;
  const earliestRetryAt = new Date(
    Date.parse(now) + backoff * 1000
  ).toISOString();
  let reason;
  let recommendedAction;
  let requiresHumanDecision = false;
  if (strategy === 'fail_fast') {
    reason = 'FAIL_FAST_REVIEW';
    recommendedAction = 'halt_mission_review';
    requiresHumanDecision = true;
  } else if (strategy !== 'retry_then_block') {
    reason = 'STRATEGY_BLOCKS_RETRY';
    recommendedAction = 'block_for_human';
    requiresHumanDecision = true;
  } else if (!classification.retryable) {
    reason = 'FAILURE_NOT_RETRYABLE';
    recommendedAction = 'block_for_human';
    requiresHumanDecision = true;
  } else if (!attemptAvailable) {
    reason = 'RETRY_LIMIT_REACHED';
    recommendedAction = 'block_for_human';
    requiresHumanDecision = true;
  } else if (!sideEffectsDenied) {
    reason = 'SIDE_EFFECTS_UNKNOWN';
    recommendedAction = 'block_for_human';
    requiresHumanDecision = true;
  } else {
    if (!budgetAvailable) {
      reason = 'BUDGET_EXHAUSTED';
      recommendedAction = 'block_for_human';
      requiresHumanDecision = true;
    } else {
      reason = 'RETRY_ALLOWED';
      recommendedAction = 'retry';
    }
  }
  return {
    recommendedAction,
    reason,
    requiresHumanDecision,
    retryable: classification.retryable,
    category: classification.category,
    attempt,
    attempts,
    maxRetries,
    maxAttempts,
    failureStrategy: strategy,
    earliestRetryAt,
    retryConditions: {
      attemptAvailable,
      attemptLimit: {
        allowed: attemptAvailable,
        attempt,
        maxRetries,
        maxAttempts
      },
      budgetAvailable,
      logicalBudget: logicalRemain,
      missionBudget: missionRemain,
      sideEffectsDenied
    },
    budget: {
      logical: { ...logicalUsage },
      mission: { ...missionUsage }
    }
  };
}

export const RUN_LIFECYCLE_COMMANDS = Object.freeze({
  create: { from: null, to: ['pending'], roles: ['manager', 'admin'] },
  enqueue: { from: ['pending'], to: ['dispatching/queued'], roles: ['manager', 'admin', 'worker'] },
  claim: { from: ['dispatching/queued'], to: ['dispatching/claimed'], roles: ['worker', 'manager', 'admin'] },
  launch: { from: ['dispatching/claimed'], to: ['dispatching/starting'], roles: ['worker', 'manager', 'admin'] },
  start_confirm: { from: ['dispatching/starting'], to: ['running/running'], roles: ['worker', 'manager'] },
  request_input: { from: ['running/running'], to: ['waiting_input/running'], roles: ['worker'] },
  deliver_input: { from: ['waiting_input/running'], to: ['waiting_input/running'], roles: ['worker'] },
  confirm_input: { from: ['waiting_input/running'], to: ['running/running'], roles: ['worker'] },
  request_completion: { from: ['running/running'], to: ['running/running'], roles: ['worker'] },
  exit: { from: ['running/running', 'waiting_input/running'], to: ['blocked/exited'], roles: ['worker'] },
  verify: { from: ['blocked/exited'], to: ['completed/closed', 'failed/closed'], roles: ['manager', 'admin'] },
  retry: { from: ['failed/closed'], to: ['pending'], roles: ['manager', 'admin'] },
  cancel_pending: { from: ['pending'], to: ['cancelled'], roles: ['manager', 'admin'] },
  cancel_queued: { from: ['dispatching/queued'], to: ['cancelled/closed'], roles: ['manager', 'admin', 'worker'] },
  cancel_claimed: { from: ['dispatching/claimed'], to: ['cancelled/closed'], roles: ['manager', 'admin', 'worker'] },
  cancel_requested: { from: ['starting/running', 'running/running', 'waiting_input/running'], to: ['requested'], roles: ['worker', 'manager', 'admin'] },
  cancel_confirmed: { from: ['running/running', 'waiting_input/running'], to: ['cancelled/closed'], roles: ['worker', 'manager'] },
  uncertain: { from: ['starting/running', 'running/running', 'waiting_input/running'], to: ['blocked/uncertain'], roles: ['worker', 'manager'] }
});

export const MAX_SAFE_INTEGER_BOUND = MAX_SAFE;
