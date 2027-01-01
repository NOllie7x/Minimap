import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalJson, isJsonObject, normalizeStrictPermissionScope
} from './mission-domain.js';
import {
  PLAN_VALIDATOR_VERSION, validateMissionPlan
} from './mission-plan-validator.js';
import {
  parseNameStatus, parsePorcelainV2Status, parseWorktreeList
} from './git-runtime.js';
import { assertBranchOwnership, observeBranch } from './git-branch-ownership.js';
import { createRuntimeError, redactSecrets, safeDetails } from './runtime-errors.js';
import {
  DEFAULT_FORBIDDEN_PATTERNS, DEFAULT_SENSITIVE_PATTERNS,
  deriveRunBranch, encodeWorktreeIdSegment, isSafeBranchName, sameFilesystemIdentity,
  sameWorktreePath, worktreeDigestJson
} from './worktree-manager.js';

const MAX_CHECKS_PER_PHASE = 12;
const MAX_CHECK_OUTPUT_BYTES = 512 * 1024;
const MAX_COMMITS_TOTAL = 1024;
const HASH_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const CHECK_KINDS = new Set(['test', 'build', 'lint', 'contract', 'security']);
const REQUIRED_FINAL_CHECK_KINDS = Object.freeze(['test', 'build', 'lint']);
const FINAL_CHECK_POLICY_SCHEMA_VERSION = 1;

function integrationError(code, message, details = {}, status = null) {
  return createRuntimeError(code, message, {
    details,
    ...(status === null ? {} : { status })
  });
}

function text(value, field, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
      || value.includes('\0') || !value.isWellFormed()) {
    throw integrationError('INVALID_WORKTREE_INPUT',
      `${field} 无效`, { field }, 400);
  }
  return value;
}

function positiveInteger(value, field, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > Number.MAX_SAFE_INTEGER) {
    throw integrationError('INVALID_WORKTREE_INPUT', `${field} 无效`, { field }, 400);
  }
  return value;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function digest(value) {
  return hash(canonicalJson(value));
}

function normalizedCheckConfiguration(check) {
  return {
    key: check.key,
    kind: check.kind,
    executable: check.executable,
    args: [...check.args],
    timeoutMs: check.timeoutMs
  };
}

function expectedCheckCommandDigest({
  phase, check, commitOid, treeOid
}) {
  return digest({
    schemaVersion: 2,
    phase,
    key: check.key,
    kind: check.kind,
    executable: check.executable,
    args: [...check.args],
    timeoutMs: check.timeoutMs,
    commitOid,
    treeOid
  });
}

function timeIso(clock) {
  const raw = clock();
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw integrationError('CLOCK_FAILURE', 'Integration 时钟无效', {}, 500);
  }
  return date.toISOString();
}

function arraysEqual(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function parseGitShow(buffer) {
  const values = buffer.toString('utf8').replace(/\r?\n$/, '').split('\0');
  if (values.length < 11) return null;
  return {
    oid: values[0],
    tree: values[1],
    parents: values[2] ? values[2].split(' ').filter(Boolean) : [],
    authorName: values[3],
    authorEmail: values[4],
    authorTimestamp: Number(values[5]),
    committerName: values[6],
    committerEmail: values[7],
    committerTimestamp: Number(values[8]),
    subject: redactSecrets(values[9]).slice(0, 512),
    body: redactSecrets(values[10] || '')
  };
}

function globRegExp(pattern) {
  let source = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
  }
  return new RegExp(source + '$');
}

function matchesAny(relative, patterns) {
  return patterns.some(pattern => globRegExp(String(pattern).replaceAll('\\', '/'))
    .test(relative));
}

function parseNullPaths(buffer) {
  return buffer.toString('utf8').split('\0').filter(Boolean);
}

function normalizeTrustedChecks(rawChecks, label) {
  if (!Array.isArray(rawChecks) || rawChecks.length > MAX_CHECKS_PER_PHASE) {
    throw new Error(`${label} 必须是最多 ${MAX_CHECKS_PER_PHASE} 项的受信注册数组`);
  }
  const seen = new Set();
  return rawChecks.map((item, index) => {
    if (!isJsonObject(item)
        || Object.keys(item).some(key =>
          !['key', 'kind', 'executable', 'args', 'timeoutMs', 'label'].includes(key))) {
      throw new Error(`${label}[${index}] 字段无效`);
    }
    const key = text(item.key, `${label}[${index}].key`, 128);
    if (seen.has(key)) throw new Error(`${label} 存在重复 check key：${key}`);
    seen.add(key);
    if (!CHECK_KINDS.has(item.kind)) {
      throw new Error(`${label}[${index}].kind 无效`);
    }
    if (typeof item.executable !== 'string' || !path.isAbsolute(item.executable)
        || item.executable.includes('\0')) {
      throw new Error(`${label}[${index}].executable 必须是受信绝对路径`);
    }
    if (!Array.isArray(item.args) || item.args.length > 64
        || item.args.some(arg => typeof arg !== 'string' || arg.includes('\0')
          || arg.length > 8192 || !arg.isWellFormed())) {
      throw new Error(`${label}[${index}].args 无效`);
    }
    const timeoutMs = item.timeoutMs ?? 120000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 600000) {
      throw new Error(`${label}[${index}].timeoutMs 无效`);
    }
    return {
      key,
      kind: item.kind,
      executable: path.resolve(item.executable),
      args: [...item.args],
      timeoutMs,
      label: typeof item.label === 'string'
        ? redactSecrets(item.label).slice(0, 256) : key
    };
  });
}

function mapIntegration(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id,
    planId: row.plan_id,
    scope: row.scope,
    targetTaskId: row.target_task_id ?? null,
    workspaceId: row.workspace_id,
    operationId: row.operation_id,
    generation: row.generation,
    state: row.state,
    baseCommit: row.base_commit,
    currentCommit: row.current_commit,
    lastSuccessCommit: row.last_success_commit,
    inputDigest: row.input_digest,
    evidenceDigest: row.evidence_digest,
    evidence: JSON.parse(row.evidence_json || '{}'),
    errorCode: row.error_code ?? null,
    errorSummary: row.error_summary ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMapping(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id,
    integrationId: row.integration_id,
    sequence: row.sequence,
    workstreamKey: row.workstream_key,
    taskId: row.task_id,
    runId: row.run_id,
    snapshotId: row.snapshot_id,
    sourceCommit: row.source_commit,
    beforeCommit: row.before_commit,
    integrationCommit: row.integration_commit ?? null,
    treeOid: row.tree_oid ?? null,
    status: row.status,
    changedFiles: JSON.parse(row.changed_files_json || '[]'),
    conflictPaths: JSON.parse(row.conflict_paths_json || '[]'),
    failureCode: row.failure_code ?? null,
    failureSummary: row.failure_summary ?? null,
    createdAt: row.created_at
  };
}

export function createIntegrationManager({
  database: db,
  repository,
  runtimeMatrix,
  worktreeManager,
  stepChecks = [],
  finalChecks = [],
  beforeApply = null,
  sensitivePatterns = DEFAULT_SENSITIVE_PATTERNS,
  forbiddenPatterns = DEFAULT_FORBIDDEN_PATTERNS,
  clock = () => new Date()
}) {
  if (!db || !repository || !runtimeMatrix || !worktreeManager) {
    throw new Error('Integration Manager 需要 database、repository、runtimeMatrix 与 worktreeManager');
  }
  // Runtime availability is checked at each Integration command. This keeps
  // ordinary server reads and legacy local Task APIs available when Git is
  // not configured, while Mission/Synthesis paths fail closed.
  if (beforeApply !== null && typeof beforeApply !== 'function') {
    throw new Error('Integration beforeApply 必须是受信进程内故障钩子');
  }
  const trustedStepChecks = normalizeTrustedChecks(stepChecks, 'stepChecks');
  const trustedFinalChecks = normalizeTrustedChecks(finalChecks, 'finalChecks');
  const git = worktreeManager.runtime;
  const transaction = worktreeManager.transaction;
  const stepCheckRequirements = {
    schemaVersion: FINAL_CHECK_POLICY_SCHEMA_VERSION,
    step: trustedStepChecks.map(normalizedCheckConfiguration)
  };
  const checkRequirements = {
    schemaVersion: FINAL_CHECK_POLICY_SCHEMA_VERSION,
    step: trustedStepChecks.map(normalizedCheckConfiguration),
    final: trustedFinalChecks.map(normalizedCheckConfiguration)
  };
  const checkRequirementDigest = digest(checkRequirements);
  const stepCheckRequirementDigest = digest(stepCheckRequirements);
  const configuredFinalKinds = new Set(trustedFinalChecks.map(check => check.kind));
  const missingRequiredFinalKinds = REQUIRED_FINAL_CHECK_KINDS
    .filter(kind => !configuredFinalKinds.has(kind));

  function requirementsForScope(scope) {
    return scope === 'predecessors' ? stepCheckRequirements : checkRequirements;
  }

  function checkRequirementDigestForScope(scope) {
    return scope === 'predecessors'
      ? stepCheckRequirementDigest : checkRequirementDigest;
  }

  function operationForExternalCommand({
    projectId, missionId, actor, idempotencyKey, operation, scope,
    targetTaskId = null, requestFingerprint
  }) {
    const existing = worktreeManager.getOperationByKey(
      projectId, missionId, null, actor, idempotencyKey
    );
    if (!existing) return null;
    const parameters = existing.parameters || {};
    if (existing.kind === 'integration') {
      const matches = parameters.scope === scope
        && (parameters.targetTaskId ?? null) === (targetTaskId ?? null)
        && parameters.requestFingerprint === requestFingerprint;
      if (!matches) {
        throw integrationError('IDEMPOTENCY_KEY_CONFLICT',
          '相同 Integration 请求键已用于不同作用域或参数', {
            existingKind: existing.kind
          });
      }
      return existing;
    }
    if (existing.kind === 'recover') {
      const command = parameters.externalCommand;
      const matches = isJsonObject(command)
        && command.operation === operation
        && command.scope === scope
        && (command.targetTaskId ?? null) === (targetTaskId ?? null)
        && command.requestFingerprint === requestFingerprint;
      if (!matches) {
        throw integrationError('IDEMPOTENCY_KEY_CONFLICT',
          '相同命令键已用于其他恢复请求或不同外部命令', {
            existingKind: existing.kind
          });
      }
      return existing;
    }
    throw integrationError('IDEMPOTENCY_KEY_CONFLICT',
      '相同命令键已用于其他 Worktree 操作类型', {
        existingKind: existing.kind,
        requestedKind: operation
      });
  }

  function operationReceipt(operation, {
    historical = false
  } = {}) {
    const receipt = operation.evidence?.receipt;
    if (!receipt || typeof receipt.integrationId !== 'string') {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        'Integration 已提交但缺少可核查回执');
    }
    if (receipt.state === 'conflict') {
      throw integrationError('INTEGRATION_CONFLICT',
        '原 Integration 请求已确定发生冲突', receipt);
    }
    return {
      ...receipt,
      ...(historical ? { historical: true } : {}),
      replayed: true
    };
  }

  function integrationRequestFingerprint({
    projectId, missionId, planId, scope, targetTaskId
  }) {
    return digest({
      schemaVersion: 1,
      operation: 'integration-request',
      projectId,
      missionId,
      requestedPlanId: planId ?? null,
      scope,
      targetTaskId: targetTaskId ?? null
    });
  }

  function committedIntegrationReplay({
    projectId, missionId, actor, idempotencyKey,
    planId = null, scope, targetTaskId = null
  }) {
    const requestFingerprint = integrationRequestFingerprint({
      projectId, missionId, planId, scope, targetTaskId
    });
    const operation = operationForExternalCommand({
      projectId, missionId, actor, idempotencyKey,
      operation: 'integration', scope, targetTaskId, requestFingerprint
    });
    if (!operation) return null;
    if (operation.state !== 'committed') return null;
    return operationReceipt(operation, { historical: true });
  }

  function assertMissionRunning(projectId, missionId) {
    const mission = repository.getMission(projectId, missionId);
    if (!mission || mission.state !== 'running') {
      throw integrationError('INTEGRATION_NOT_READY',
        'Mission 不在 running，不能启动或推进 Integration', {
          missionState: mission?.state ?? null
        });
    }
    worktreeManager.assertMissionRepositoryAuthorizationSync({
      projectId, missionId, action: 'integration-state-check'
    });
    return mission;
  }

  function assertOperationLease(operationId, leaseOwner, leaseGeneration) {
    const row = db.prepare(`SELECT state,lease_owner,lease_expires_at,
        lease_generation FROM worktree_operations WHERE id=?`).get(operationId);
    const now = timeIso(clock);
    if (!row || !['reserved','git_applied'].includes(row.state)
        || row.lease_owner !== leaseOwner
        || Number(row.lease_generation) !== Number(leaseGeneration)
        || !row.lease_expires_at || row.lease_expires_at <= now) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '当前 Integration 操作租约、所有者或代际已经失效', {
          operationId
        });
    }
    return row;
  }

  function integrationResourceOperations(integrationId) {
    const integration = mapIntegration(db.prepare(
      'SELECT * FROM integration_bindings WHERE id=?'
    ).get(integrationId));
    if (!integration) return [];
    const managedOperationIds = new Set(db.prepare(`SELECT operation_id
      FROM managed_worktrees WHERE integration_id=?`).all(integrationId)
      .map(row => row.operation_id));
    const rows = db.prepare(`SELECT * FROM worktree_operations
      WHERE project_id=? AND mission_id=?
        AND operation_kind IN ('integration','rollback','recover')
        AND state IN ('reserved','git_applied')
      ORDER BY created_at,id`).all(
      integration.projectId, integration.missionId
    );
    return rows.filter(row => {
      if (row.id === integration.operationId
          || managedOperationIds.has(row.id)) return true;
      try {
        const parameters = JSON.parse(row.parameters_json);
        return parameters.integrationId === integration.id;
      } catch {
        return false;
      }
    });
  }

  function assertIntegrationResourceAvailable(integrationId) {
    const now = timeIso(clock);
    const active = integrationResourceOperations(integrationId);
    const leased = active.find(row =>
      row.lease_owner && row.lease_expires_at && row.lease_expires_at > now);
    if (leased) {
      throw integrationError('INTEGRATION_ALREADY_ACTIVE',
        '同一 Integration 资源正由其他调用方执行', {
          integrationId,
          operationId: leased.id,
          leaseGeneration: leased.lease_generation
        });
    }
  }

  function assertNoActiveCleanupForSources(projectId, missionId, sourceWorkspaceIds) {
    if (!sourceWorkspaceIds.length) return;
    const placeholders = sourceWorkspaceIds.map(() => '?').join(',');
    const active = db.prepare(`SELECT id,resource_key FROM worktree_operations
      WHERE project_id=? AND mission_id=? AND operation_kind='cleanup'
        AND state IN ('reserved','git_applied')
        AND resource_key IN (${placeholders})
      LIMIT 1`).get(
      projectId, missionId,
      ...sourceWorkspaceIds.map(id => `cleanup:${id}`)
    );
    if (active) {
      throw integrationError('INTEGRATION_ALREADY_ACTIVE',
        'Integration 源 Worktree 已有进行中的清理操作', {
          cleanupOperationId: active.id
        });
    }
  }

  function retireExpiredIntegrationOperations(integrationId, keepOperationId) {
    return transaction(() => {
      const now = timeIso(clock);
      for (const row of integrationResourceOperations(integrationId)) {
        if (row.id === keepOperationId) continue;
        if (row.lease_owner && row.lease_expires_at && row.lease_expires_at > now) {
          throw integrationError('INTEGRATION_ALREADY_ACTIVE',
            '接管前发现同资源仍有有效操作租约', {
              integrationId, operationId: row.id
            });
        }
        const evidence = JSON.parse(row.evidence_json || '{}');
        evidence.recoveryTakeover = {
          byOperationId: keepOperationId,
          at: now,
          priorLeaseGeneration: row.lease_generation
        };
        const updated = db.prepare(`UPDATE worktree_operations SET
          state='manual',evidence_json=?,error_code='SUPERSEDED_BY_RECOVERY',
          error_summary=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
          WHERE id=? AND state IN ('reserved','git_applied')`).run(
          canonicalJson(evidence), '旧执行者租约已过期，由新恢复操作接管',
          now, row.id
        );
        if (updated.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            '无法原子接管已过期的 Integration 操作', {
              integrationId, operationId: row.id
            });
        }
      }
      return true;
    });
  }

  function getIntegration(projectId, missionId, integrationId) {
    return mapIntegration(db.prepare(`SELECT * FROM integration_bindings
      WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, text(integrationId, 'integrationId', 256)
    ));
  }

  function getMappings(integrationId) {
    return db.prepare(`SELECT * FROM integration_commits
      WHERE integration_id=? ORDER BY sequence,id`).all(integrationId).map(mapMapping);
  }

  function checksFor(integrationId, phase, commitOid) {
    return db.prepare(`SELECT * FROM integration_checks
      WHERE integration_id=? AND phase=? AND commit_oid=?
      ORDER BY sequence,id`).all(integrationId, phase, commitOid);
  }

  function evidenceDigest(evidence) {
    return hash(canonicalJson(evidence));
  }

  function checkRowMatches(row, {
    phase, check, commitOid, treeOid
  }) {
    return Boolean(row
      && row.phase === phase
      && row.check_key === check.key
      && row.check_kind === check.kind
      && row.commit_oid === commitOid
      && row.command_digest === expectedCheckCommandDigest({
        phase, check, commitOid, treeOid
      })
      && Number(row.cwd_is_workspace) === 1);
  }

  function retainedMappingProof(integration, commitOid) {
    const proofs = integration?.evidence?.retainedProofs;
    if (!Array.isArray(proofs)) return null;
    return proofs.find(proof => proof
      && proof.integrationCommit === commitOid
      && proof.treeOid) || null;
  }

  function retainedCheckProof(row, {
    integration, check, commitOid, treeOid
  }) {
    const proof = retainedMappingProof(integration, commitOid);
    if (!proof || proof.treeOid !== treeOid || !Array.isArray(proof.checks)) {
      return null;
    }
    const match = proof.checks.find(item => item
      && item.phase === 'step'
      && item.checkKey === check.key
      && item.checkKind === check.kind
      && item.commitOid === commitOid
      && item.treeOid === treeOid
      && item.status === 'passed'
      && item.commandDigest === expectedCheckCommandDigest({
        phase: 'step', check, commitOid, treeOid
      })) || null;
    return match ? {
      ...match,
      originalIntegrationId: proof.originalIntegrationId,
      originalGeneration: proof.originalGeneration ?? null
    } : null;
  }

  function stepCheckStatus(integration) {
    if (!trustedStepChecks.length) {
      return {
        passed: false,
        reason: 'TRUSTED_STEP_CHECKS_NOT_CONFIGURED',
        missing: [{ phase: 'step', reason: 'not_configured' }]
      };
    }
    const mappings = getMappings(integration.id)
      .filter(mapping => mapping.status === 'applied');
    if (!mappings.length) {
      return {
        passed: false,
        reason: 'NO_APPLIED_MAPPINGS',
        missing: [{ phase: 'step', reason: 'no_applied_mappings' }]
      };
    }
    const missing = [];
    for (const mapping of mappings) {
      if (!mapping.integrationCommit || !mapping.treeOid) {
        missing.push({
          phase: 'step', sequence: mapping.sequence,
          commitOid: mapping.integrationCommit ?? null,
          keys: trustedStepChecks.map(check => check.key)
        });
        continue;
      }
      const keys = [];
      for (const check of trustedStepChecks) {
        const row = db.prepare(`SELECT * FROM integration_checks
          WHERE integration_id=? AND phase='step' AND check_key=?
            AND commit_oid=?`).get(
          integration.id, check.key, mapping.integrationCommit
        );
        const rowVerified = checkRowMatches(row, {
          phase: 'step', check,
          commitOid: mapping.integrationCommit,
          treeOid: mapping.treeOid
        }) && row.status === 'passed';
        const proof = rowVerified ? null : retainedCheckProof(row, {
          integration, check,
          commitOid: mapping.integrationCommit,
          treeOid: mapping.treeOid
        });
        if (!rowVerified && !proof) keys.push(check.key);
      }
      if (keys.length) {
        missing.push({
          phase: 'step', sequence: mapping.sequence,
          commitOid: mapping.integrationCommit, keys
        });
      }
    }
    return {
      passed: missing.length === 0,
      reason: missing.length ? 'TRUSTED_STEP_CHECKS_INCOMPLETE' : null,
      missing
    };
  }

  function finalCheckStatus(integration) {
    const commitOid = integration.currentCommit;
    const treeOid = integration.evidence?.finalTree
      ?? integration.evidence?.mappings?.filter(item =>
        item.status === 'applied').at(-1)?.treeOid
      ?? null;
    if (!trustedFinalChecks.length) {
      return {
        passed: false,
        missingKinds: [...REQUIRED_FINAL_CHECK_KINDS],
        reason: 'TRUSTED_FINAL_CHECKS_NOT_CONFIGURED'
      };
    }
    if (!treeOid) {
      return {
        passed: false,
        missingKinds: missingRequiredFinalKinds,
        reason: 'FINAL_TREE_EVIDENCE_MISSING'
      };
    }
    const failures = [];
    for (const check of trustedFinalChecks) {
      const row = db.prepare(`SELECT * FROM integration_checks
        WHERE integration_id=? AND phase='final' AND check_key=?
          AND commit_oid=?`).get(integration.id, check.key, commitOid);
      if (!checkRowMatches(row, {
        phase: 'final', check, commitOid, treeOid
      }) || row.status !== 'passed') {
        failures.push(check.key);
      }
    }
    return {
      passed: failures.length === 0 && missingRequiredFinalKinds.length === 0,
      missingKinds: [...missingRequiredFinalKinds],
      missingChecks: failures,
      reason: failures.length
        ? 'TRUSTED_FINAL_CHECK_FAILURE'
        : missingRequiredFinalKinds.length
          ? 'REQUIRED_FINAL_CHECK_KINDS_MISSING'
          : null
    };
  }

  function requirementsMatchForScope(integration, scope) {
    const evidenceRequirements = integration?.evidence?.checkRequirements;
    if (!isJsonObject(evidenceRequirements)
        || evidenceRequirements.schemaVersion
          !== FINAL_CHECK_POLICY_SCHEMA_VERSION) {
      return false;
    }
    const expectedRequirements = requirementsForScope(scope);
    const expectedDigest = checkRequirementDigestForScope(scope);
    let evidenceDigestValue;
    try { evidenceDigestValue = digest(evidenceRequirements); }
    catch { return false; }
    if (integration.evidence?.checkRequirementDigest !== evidenceDigestValue) {
      return false;
    }
    if (canonicalJson(evidenceRequirements)
        === canonicalJson(expectedRequirements)
        && evidenceDigestValue === expectedDigest) {
      return true;
    }
    // Legacy predecessor evidence stored the combined step+final summary.
    // Reusing it is valid only when its stored step configuration is exactly
    // equivalent to the current predecessor requirement and its digest binds
    // that stored summary.
    if (scope !== 'predecessors'
        || !Array.isArray(evidenceRequirements.final)) {
      return false;
    }
    const projected = {
      schemaVersion: evidenceRequirements.schemaVersion,
      step: evidenceRequirements.step
    };
    return canonicalJson(projected) === canonicalJson(stepCheckRequirements);
  }

  function integrationProofMatches(integration) {
    if (!requirementsMatchForScope(integration, integration?.scope)) {
      return false;
    }
    if (integration.evidence?.recheckRequired) return false;
    if (integration.state === 'completed') {
      const steps = stepCheckStatus(integration);
      if (!steps.passed) return false;
      if (integration.scope === 'full') {
        return finalCheckStatus(integration).passed;
      }
      return true;
    }
    return integration.state === 'pending_verification';
  }

  function validateApprovedPlan(projectId, missionId, expectedPlanId = null) {
    const project = repository.getProject(projectId);
    const mission = repository.getMission(projectId, missionId);
    const approved = repository.getApprovedMissionPlan(projectId, missionId);
    if (!project || !mission || !approved) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 需要当前 Project、Mission 与已批准 Plan');
    }
    if (expectedPlanId !== null && approved.id !== expectedPlanId) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '请求 Plan 不是 Mission 当前批准 Plan');
    }
    if (approved.schemaVersion !== 2
        || approved.validationResult?.validator_version !== PLAN_VALIDATOR_VERSION
        || approved.validationResult?.evidence?.validatorVersion !== PLAN_VALIDATOR_VERSION) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 只接受当前校验器产生的 v2.3 批准 Plan 证据');
    }
    const charter = repository.getProjectCharter(projectId, mission.charterVersion);
    const latestCharter = repository.getLatestProjectCharter(projectId);
    const profiles = repository.listAgentProfiles(projectId);
    const validation = validateMissionPlan({
      mission, project, charter, latestCharter, profiles,
      plan: approved.plan, runtimeMatrix
    });
    const storedFingerprint = approved.validationResult.evidence.fingerprint;
    if (validation.outcome !== 'valid'
        || validation.evidence.fingerprint !== storedFingerprint) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '批准 Plan 的依赖图、Profile、章程或目录证据已经失效');
    }
    const storedOrder = approved.validationResult?.topology?.order;
    const recomputedOrder = validation.topology?.order;
    const declaredOrder = approved.plan?.integration_order;
    if (!arraysEqual(storedOrder, recomputedOrder)
        || !arraysEqual(declaredOrder, recomputedOrder)) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '批准拓扑序、校验证据 topology.order 与 integration_order 不一致');
    }
    const workstreams = approved.plan.workstreams;
    if (!Array.isArray(workstreams) || workstreams.length !== recomputedOrder.length) {
      throw integrationError('INTEGRATION_INPUT_INVALID', '批准 Plan 的 Workstream 集合不完整');
    }
    const byKey = new Map();
    for (const workstream of workstreams) {
      if (!workstream || typeof workstream.key !== 'string' || byKey.has(workstream.key)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '批准 Plan 含缺失或重复 Workstream key');
      }
      byKey.set(workstream.key, workstream);
    }
    if (recomputedOrder.some(key => !byKey.has(key))) {
      throw integrationError('INTEGRATION_INPUT_INVALID', '批准拓扑序引用了不存在的 Workstream');
    }
    const tasks = repository.listMissionTasks(projectId, missionId)
      .filter(task => task.sourcePlanId === approved.id);
    const tasksByKey = new Map();
    for (const task of tasks) {
      if (tasksByKey.has(task.workstreamKey)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '同一批准 Plan 下存在重复 Workstream Task');
      }
      const workstream = byKey.get(task.workstreamKey);
      if (!workstream || task.dri !== workstream.agent_profile_id
          || task.planId && task.planId !== approved.id) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Task 与批准 Workstream 或 Agent Profile 归属不一致');
      }
      tasksByKey.set(task.workstreamKey, task);
    }
    if (recomputedOrder.some(key => !tasksByKey.has(key))) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '批准 Plan 尚未完整物化为当前 Mission Task');
    }
    const missionBinding = worktreeManager.getBinding(projectId, missionId);
    if (!missionBinding) {
      throw integrationError('WORKTREE_BINDING_MISSING',
        'Integration 缺少 Mission 不可变 Git 绑定');
    }
    return {
      project, mission, approvedPlan: approved, plan: approved.plan,
      validation, order: [...recomputedOrder], workstreams, byKey,
      tasksByKey, missionBinding
    };
  }

  function transitivePredecessors(context, targetKey) {
    const seen = new Set();
    const stack = [...(context.byKey.get(targetKey)?.depends_on || [])];
    while (stack.length) {
      const key = stack.pop();
      if (seen.has(key)) continue;
      if (!context.byKey.has(key)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Workstream 依赖了不存在的节点', { targetKey, dependency: key });
      }
      seen.add(key);
      stack.push(...(context.byKey.get(key).depends_on || []));
    }
    return context.order.filter(key => seen.has(key));
  }

  async function inspectCommitObject(repositoryPath, oid, expected = null) {
    if (!HASH_PATTERN.test(oid)) {
      throw integrationError('INTEGRATION_INPUT_INVALID', '交付提交 ID 无效');
    }
    const kind = await git.run(['cat-file', '-t', oid], { cwd: repositoryPath });
    if (kind.stdout.toString('utf8').trim() !== 'commit') {
      throw integrationError('INTEGRATION_INPUT_INVALID', '交付对象不是 commit');
    }
    const shown = await git.run([
      'show', '-s', '--format=%H%x00%T%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s%x00%b',
      oid
    ], { cwd: repositoryPath });
    const commit = parseGitShow(shown.stdout);
    if (!commit || commit.oid !== oid) {
      throw integrationError('INTEGRATION_INPUT_INVALID', '交付 commit 元数据无法解析');
    }
    if (expected && (commit.tree !== expected.tree
        || !arraysEqual(commit.parents, expected.parents)
        || commit.subject !== expected.subject)) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '交付 commit 对象与冻结快照证据不一致');
    }
    return commit;
  }

  async function patchId(repositoryPath, oid) {
    const shown = await git.run([
      'show', '--format=', '--binary', '--full-index', '--no-ext-diff',
      '--no-textconv', oid
    ], { cwd: repositoryPath, maxBytes: 16 * 1024 * 1024 });
    const result = await git.run(['patch-id', '--stable'], {
      cwd: repositoryPath, input: shown.stdout, maxBytes: 65536
    });
    const first = result.stdout.toString('utf8').trim().split(/\s+/)[0];
    return /^[a-f0-9]{40,64}$/.test(first) ? first : null;
  }

  function verifySnapshotProvenance(context, task, snapshot, managed) {
    const evidence = snapshot.evidence;
    const provenance = evidence?.provenance;
    if (!isJsonObject(provenance)
        || provenance.projectId !== context.project.id
        || provenance.missionId !== context.mission.id
        || provenance.planId !== context.approvedPlan.id
        || provenance.planVersion !== context.approvedPlan.version
        || provenance.planHash !== context.approvedPlan.planHash
        || provenance.taskId !== task.id
        || provenance.workstreamKey !== task.workstreamKey
        || provenance.runId !== snapshot.runId
        || provenance.attempt !== snapshot.attempt
        || provenance.generation !== snapshot.generation
        || provenance.repositoryBindingId !== context.missionBinding.id
        || provenance.workspaceId !== snapshot.workspaceId
        || provenance.runBaseCommit !== snapshot.baseCommit
        || !sameFilesystemIdentity(
          provenance.repositoryIdentity, context.missionBinding.repositoryIdentity
        )
        || !sameFilesystemIdentity(
          provenance.gitCommonIdentity, context.missionBinding.gitCommonIdentity
        )) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '交付快照的 Plan、Task、Run、Profile 或仓库 provenance 不一致');
    }
    if (managed.ownerKind !== 'run' || managed.runId !== snapshot.runId
        || managed.planId !== context.approvedPlan.id
        || managed.taskId !== task.id
        || managed.agentProfileId !== provenance.agentProfileId
        || managed.agentProfileVersion !== provenance.agentProfileVersion) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '交付快照对应的 Worktree 所有权信息不一致');
    }
    return provenance;
  }

  async function verifyIntegrationTree(integration, snapshotIds = null) {
    if (integration.state === 'completed'
        && !integrationProofMatches(integration)) {
      throw integrationError(integration.scope === 'predecessors'
        ? 'DEPENDENCY_BASELINE_REQUIRED' : 'INTEGRATION_INPUT_INVALID',
      'Integration 的检查要求已变化或缺少可验证证据，不能作为当前基线', {
        integrationId: integration.id,
        scope: integration.scope
      });
    }
    const managed = worktreeManager.getManagedById(
      integration.workspaceId, integration.projectId, integration.missionId
    );
    const binding = worktreeManager.getBinding(
      integration.projectId, integration.missionId
    );
    if (!managed || !binding || managed.integrationId !== integration.id) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 目录所有权不可核查');
    }
    const live = await worktreeManager.inspectExistingManaged(managed, binding, {
      requireClean: true,
      expectedHead: integration.currentCommit,
      expectedBranch: managed.branch,
      purpose: 'integration-proof'
    });
    const tree = await git.run([
      'rev-parse', '--verify', `${integration.currentCommit}^{tree}`
    ], { cwd: binding.repositoryRealPath });
    const treeOid = tree.stdout.toString('utf8').trim().toLowerCase();
    const mappings = getMappings(integration.id);
    const expectedFinalTree = integration.evidence.finalTree
      ?? mappings.filter(mapping => mapping.status === 'applied')
        .at(-1)?.treeOid;
    if (!HASH_PATTERN.test(expectedFinalTree || '')
        || treeOid !== expectedFinalTree) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 当前提交树与持久化证据不一致');
    }
    if (snapshotIds && (mappings.length !== snapshotIds.length
        || mappings.some((mapping, index) =>
          mapping.status !== 'applied'
          || mapping.snapshotId !== snapshotIds[index]))) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '前驱 Integration 的 commit mapping 不完整');
    }
    return { managed, binding, live, treeOid, mappings };
  }

  async function verifyPredecessorProofStructure({
    context, integration, inputSet
  }) {
    if (integration.scope !== 'predecessors'
        || integration.planId !== context.approvedPlan.id
        || integration.baseCommit !== context.missionBinding.baseCommit
        || !isJsonObject(integration.evidence)
        || integration.inputDigest !== inputSet.digest
        || integration.evidence.inputDigest !== inputSet.digest
        || integration.evidence.plan?.id !== context.approvedPlan.id
        || integration.evidence.plan?.version !== context.approvedPlan.version
        || integration.evidence.plan?.hash !== context.approvedPlan.planHash
        || !arraysEqual(
          integration.evidence.plan?.topologyOrder, context.order
        )
        || !arraysEqual(
          integration.evidence.requestedKeys,
          inputSet.evidence.approvedOrder
        )) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 证据没有绑定当前批准图与完整输入');
    }
    const frozenInputs = integration.evidence.inputs;
    if (!Array.isArray(frozenInputs)
        || frozenInputs.length !== inputSet.inputs.length
        || frozenInputs.some((frozen, index) => {
          const input = inputSet.inputs[index];
          return !frozen
            || frozen.workstreamKey !== input.workstreamKey
            || frozen.taskId !== input.taskId
            || frozen.runId !== input.runId
            || frozen.snapshotId !== input.snapshotId
            || frozen.baseCommit !== input.baseCommit
            || frozen.headCommit !== input.headCommit
            || frozen.evidenceDigest !== input.snapshot.evidenceDigest;
        })) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 冻结的 Run、Attempt、Snapshot 或来源证据不一致');
    }
    const frozenSequence = integration.evidence.sourceSequence;
    if (!Array.isArray(frozenSequence)
        || frozenSequence.length !== inputSet.commits.length
        || frozenSequence.some((frozen, index) => {
          const source = inputSet.commits[index];
          return !frozen
            || frozen.sequence !== source.sequence
            || frozen.workstreamKey !== source.workstreamKey
            || frozen.runId !== source.runId
            || frozen.sourceCommit !== source.oid
            || frozen.patchId !== source.patchId;
        })) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 的源提交顺序或 patch 来源不一致');
    }
    const mappings = getMappings(integration.id);
    if (mappings.length !== inputSet.commits.length) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 的 commit mapping 数量与批准来源不一致');
    }
    let expectedParent = integration.baseCommit;
    for (let index = 0; index < mappings.length; index += 1) {
      const mapping = mappings[index];
      const source = inputSet.commits[index];
      if (mapping.status !== 'applied'
          || mapping.sequence !== source.sequence
          || mapping.workstreamKey !== source.workstreamKey
          || mapping.taskId !== source.taskId
          || mapping.runId !== source.runId
          || mapping.snapshotId !== source.snapshotId
          || mapping.sourceCommit !== source.oid
          || mapping.beforeCommit !== expectedParent
          || !HASH_PATTERN.test(mapping.integrationCommit || '')
          || !HASH_PATTERN.test(mapping.treeOid || '')) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration 的 mapping 顺序、来源或父提交关系不一致', {
            sequence: index + 1
          });
      }
      const integrationCommit = await inspectCommitObject(
        context.missionBinding.repositoryRealPath,
        mapping.integrationCommit
      );
      if (!arraysEqual(integrationCommit.parents, [expectedParent])
          || integrationCommit.tree !== mapping.treeOid) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration commit 的父链或树与 mapping 不一致', {
            sequence: index + 1,
            integrationCommit: mapping.integrationCommit
          });
      }
      expectedParent = mapping.integrationCommit;
    }
    const recordedFinalTree = integration.evidence.finalTree
      ?? mappings.at(-1)?.treeOid;
    if (expectedParent !== integration.currentCommit
        || recordedFinalTree !== mappings.at(-1)?.treeOid) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 最终提交与映射树不一致');
    }
    return mappings;
  }

  function integrationMappingSignature(integrationId) {
    return getMappings(integrationId).map(mapping => ({
      sequence: mapping.sequence,
      workstreamKey: mapping.workstreamKey,
      taskId: mapping.taskId,
      runId: mapping.runId,
      snapshotId: mapping.snapshotId,
      sourceCommit: mapping.sourceCommit,
      status: mapping.status,
      treeOid: mapping.treeOid,
      changedFiles: mapping.changedFiles
    }));
  }

  function originalIntegrationEvidenceDigest(integration) {
    const {
      supersededByRevalidation: _revalidation,
      ...originalEvidence
    } = integration.evidence || {};
    return digest(originalEvidence);
  }

  async function resolveCurrentPredecessorBaseline({
    context, targetTaskId, originalIntegrationId, inputSet,
    expectedOriginalEvidenceDigest = null,
    expectedOriginalCommit = null
  }) {
    const targetTask = [...context.tasksByKey.values()]
      .find(task => task.id === targetTaskId) || null;
    if (!targetTask) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继 Task 不在当前批准 Plan 中');
    }
    const original = getIntegration(
      context.project.id, context.mission.id, originalIntegrationId
    );
    if (!original
        || original.scope !== 'predecessors'
        || original.planId !== context.approvedPlan.id
        || original.targetTaskId !== targetTaskId
        || original.baseCommit !== context.missionBinding.baseCommit
        || original.inputDigest !== inputSet.digest
        || (expectedOriginalCommit !== null
          && original.currentCommit !== expectedOriginalCommit)
        || (expectedOriginalEvidenceDigest !== null
          && originalIntegrationEvidenceDigest(original)
            !== expectedOriginalEvidenceDigest)) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继冻结的前驱基线不是当前批准图的有效来源');
    }
    const originalMappings = await verifyPredecessorProofStructure({
      context, integration: original, inputSet
    });

    let current = original;
    const visited = new Set([current.id]);
    while (current.state === 'superseded') {
      const link = current.evidence?.supersededByRevalidation;
      if (!isJsonObject(link)
          || link.reason !== 'CHECK_REQUIREMENTS_CHANGED'
          || typeof link.integrationId !== 'string'
          || !Number.isSafeInteger(link.generation)
          || visited.has(link.integrationId)) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration 的替代历史缺少可信的重验关联', {
            integrationId: current.id
          });
      }
      const next = getIntegration(
        context.project.id, context.mission.id, link.integrationId
      );
      if (!next
          || next.planId !== original.planId
          || next.scope !== 'predecessors'
          || next.targetTaskId !== targetTaskId
          || next.baseCommit !== original.baseCommit
          || next.inputDigest !== original.inputDigest
          || next.generation !== link.generation
          || next.evidence?.revalidatesIntegrationId !== current.id) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration 重验代次的批准图、来源或父级关联不一致', {
            integrationId: current.id,
            revalidationId: link.integrationId
          });
      }
      visited.add(next.id);
      current = next;
    }
    if (current.state !== 'completed'
        || !integrationProofMatches(current)
        || current.inputDigest !== inputSet.digest) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 当前代次未完成或检查证据无效', {
          integrationId: current.id,
          state: current.state
        });
    }
    const latest = mapIntegration(db.prepare(`SELECT * FROM integration_bindings
      WHERE project_id=? AND mission_id=? AND plan_id=? AND scope='predecessors'
        AND target_task_id=?
      ORDER BY generation DESC,created_at DESC LIMIT 1`).get(
      context.project.id, context.mission.id,
      context.approvedPlan.id, targetTaskId
    ));
    if (!latest || latest.id !== current.id) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 存在未被显式替代链覆盖的新代次');
    }

    const currentMappings = await verifyPredecessorProofStructure({
      context, integration: current, inputSet
    });
    if (current.id !== original.id) {
      const originalFinalTree = original.evidence.finalTree
        ?? originalMappings.at(-1)?.treeOid;
      if (current.evidence.finalTree !== originalFinalTree
          || canonicalJson(integrationMappingSignature(current.id))
            !== canonicalJson(integrationMappingSignature(original.id))) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration 重验结果与不可变 base 不等价');
      }
      await verifyIntegrationTree(
        original,
        inputSet.commits.map(commit => commit.snapshotId)
      );
    }
    await verifyIntegrationTree(
      current,
      inputSet.commits.map(commit => commit.snapshotId)
    );
    if (expectedOriginalCommit !== null
        && original.currentCommit !== expectedOriginalCommit) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继不可变 base 与前驱原始提交不再一致');
    }
    return {
      original,
      current,
      mappings: currentMappings,
      originalMappings,
      evidenceDigest: current.evidenceDigest,
      inputDigest: inputSet.digest,
      mappingCount: currentMappings.length,
      reused: current.id === original.id,
      evidenceLinked: current.id !== original.id
    };
  }

  function assertObservedInputSetCurrent(context, observation, stage) {
    worktreeManager.assertMissionRepositoryAuthorizationSync({
      projectId: context.project.id,
      missionId: context.mission.id,
      action: `integration-input-commit-${stage}`
    });
    if (!observation
        || observation.projectId !== context.project.id
        || observation.missionId !== context.mission.id
        || !Array.isArray(observation.sources)
        || !Array.isArray(observation.proofs)) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 缺少可提交的当前输入观察', { stage });
    }
    for (const source of observation.sources) {
      const run = db.prepare(`SELECT state,attempt,lease_generation,base_commit,
        worktree_path,branch FROM agent_runs
        WHERE project_id=? AND mission_id=? AND id=?`).get(
        context.project.id, context.mission.id, source.runId
      );
      const snapshot = worktreeManager.getSnapshot({
        projectId: context.project.id,
        missionId: context.mission.id,
        snapshotId: source.snapshotId
      });
      const managed = worktreeManager.getManagedByRun(
        context.project.id, context.mission.id, source.runId
      );
      const baseline = managed?.baselineEvidence || {};
      if (!run || run.state !== 'completed'
          || Number(run.attempt) !== source.attempt
          || Number(run.lease_generation) !== source.generation
          || run.base_commit !== source.baseCommit
          || run.worktree_path !== source.worktreePath
          || run.branch !== source.branch
          || !snapshot
          || snapshot.runId !== source.runId
          || Number(snapshot.attempt) !== source.attempt
          || Number(snapshot.generation) !== source.generation
          || snapshot.workspaceId !== source.workspaceId
          || snapshot.evidenceDigest !== source.evidenceDigest
          || snapshot.verificationStatus !== 'passed'
          || !['deliverable', 'consumed'].includes(snapshot.deliveryState)
          || !managed
          || managed.id !== source.managedId
          || managed.baselineKind !== source.baselineKind
          || (managed.baselineIntegrationId ?? null)
            !== source.baselineIntegrationId
          || (baseline.commit ?? null) !== source.baselineCommit
          || (baseline.sourceDigest ?? null) !== source.baselineSourceDigest
          || (baseline.evidenceDigest ?? null)
            !== source.baselineEvidenceDigest) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Integration 源 Run、快照、绑定或基线在提交前发生变化', {
            stage, workstreamKey: source.workstreamKey, runId: source.runId
          });
      }
    }
    for (const proof of observation.proofs) {
      const current = getIntegration(
        context.project.id, context.mission.id, proof.integrationId
      );
      const latest = mapIntegration(db.prepare(
        `SELECT * FROM integration_bindings
         WHERE project_id=? AND mission_id=? AND plan_id=?
           AND scope='predecessors' AND target_task_id=?
         ORDER BY generation DESC,created_at DESC LIMIT 1`
      ).get(
        context.project.id, context.mission.id, context.approvedPlan.id,
        proof.targetTaskId
      ));
      if (!current
          || current.scope !== 'predecessors'
          || current.planId !== context.approvedPlan.id
          || current.targetTaskId !== proof.targetTaskId
          || current.baseCommit !== context.missionBinding.baseCommit
          || Number(current.generation) !== proof.generation
          || current.state !== 'completed'
          || !integrationProofMatches(current)
          || current.currentCommit !== proof.commit
          || current.inputDigest !== proof.inputDigest
          || current.evidenceDigest !== proof.evidenceDigest
          || current.inputDigest !== proof.originalInputDigest
          || !latest
          || latest.id !== current.id
          || latest.state !== 'completed'
          || latest.evidenceDigest !== current.evidenceDigest) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          'Integration 仍在消费的前驱证明在提交前失效或出现新代次', {
            stage,
            targetTaskId: proof.targetTaskId,
            originalIntegrationId: proof.originalIntegrationId,
            observedIntegrationId: proof.integrationId
          });
      }
    }
  }

  async function assertInputSetCurrent(context, inputSet, stage) {
    const observation = {
      projectId: context.project.id,
      missionId: context.mission.id,
      sources: [],
      proofs: []
    };
    const seenSources = new Set();
    const seenProofs = new Set();
    async function visit(currentSet, currentStage) {
      if (!currentSet || !Array.isArray(currentSet.inputs)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Integration 输入集缺少可验证的源清单', {
            stage: currentStage
          });
      }
      for (const input of currentSet.inputs) {
        const sourceKey = `${input.runId}\0${input.snapshotId}\0${input.managed.id}`;
        if (!seenSources.has(sourceKey)) {
          seenSources.add(sourceKey);
          const run = db.prepare(`SELECT state,attempt,lease_generation
            FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`).get(
            context.project.id, context.mission.id, input.runId
          );
          if (!run || run.state !== 'completed'
              || Number(run.attempt) !== Number(input.snapshot.attempt)
              || Number(run.lease_generation) !== Number(input.snapshot.generation)) {
            throw integrationError('INTEGRATION_INPUT_INVALID',
              'Integration 源 Run 状态、Attempt 或代际已经漂移', {
                stage: currentStage,
                workstreamKey: input.workstreamKey,
                runId: input.runId
              });
          }
          const snapshot = worktreeManager.getSnapshot({
            projectId: context.project.id,
            missionId: context.mission.id,
            snapshotId: input.snapshotId
          });
          if (!snapshot
              || snapshot.runId !== input.runId
              || Number(snapshot.attempt) !== Number(input.snapshot.attempt)
              || Number(snapshot.generation) !== Number(input.snapshot.generation)
              || snapshot.workspaceId !== input.managed.id
              || snapshot.evidenceDigest !== input.snapshot.evidenceDigest
              || snapshot.verificationStatus !== 'passed'
              || !['deliverable', 'consumed'].includes(snapshot.deliveryState)) {
            throw integrationError('INTEGRATION_INPUT_INVALID',
              'Integration 源快照的 Run、Attempt、验证或交付资格已经漂移', {
                stage: currentStage,
                workstreamKey: input.workstreamKey,
                runId: input.runId
              });
          }
          const verified = await worktreeManager.verifyRunWorkspace({
            projectId: context.project.id,
            missionId: context.mission.id,
            runId: input.runId,
            purpose: `integration-boundary-${currentStage}`,
            requireClean: true,
            expectedHead: input.headCommit,
            requireActive: false
          });
          const frozen = snapshot.evidence;
          if (!verified.valid
              || !sameWorktreePath(verified.path, input.managed.path)
              || verified.head !== input.headCommit
              || verified.branch !== snapshot.branch
              || verified.status.digest !== frozen.worktreeStatus?.digest
              || !sameFilesystemIdentity(
                verified.identity, frozen.repository?.workspaceIdentity
              )) {
            throw integrationError('INTEGRATION_INPUT_INVALID',
              'Integration 已消费的源目录、branch、HEAD、索引或工作树证据发生变化', {
                stage: currentStage,
                workstreamKey: input.workstreamKey,
                runId: input.runId,
                expectedHead: input.headCommit,
                actualHead: verified.head
              });
          }
          const baseline = input.managed.baselineEvidence || {};
          observation.sources.push({
            workstreamKey: input.workstreamKey,
            runId: input.runId,
            attempt: Number(input.snapshot.attempt),
            generation: Number(input.snapshot.generation),
            snapshotId: input.snapshotId,
            evidenceDigest: input.snapshot.evidenceDigest,
            workspaceId: input.managed.id,
            managedId: input.managed.id,
            baseCommit: input.baseCommit,
            worktreePath: input.managed.path,
            branch: snapshot.branch,
            baselineKind: input.managed.baselineKind,
            baselineIntegrationId:
              input.managed.baselineIntegrationId ?? null,
            baselineCommit: baseline.commit ?? null,
            baselineSourceDigest: baseline.sourceDigest ?? null,
            baselineEvidenceDigest: baseline.evidenceDigest ?? null
          });
        }
        if (input.predecessorProof) {
          const proof = input.predecessorProof;
          const proofKey = `${proof.targetTaskId}\0${proof.originalIntegrationId}`;
          if (!seenProofs.has(proofKey)) {
            seenProofs.add(proofKey);
            const resolved = await resolveCurrentPredecessorBaseline({
              context,
              targetTaskId: proof.targetTaskId,
              originalIntegrationId: proof.originalIntegrationId,
              inputSet: proof.inputSet,
              expectedOriginalCommit: proof.expectedOriginalCommit,
              expectedOriginalEvidenceDigest:
                proof.expectedOriginalEvidenceDigest
            });
            observation.proofs.push({
              targetTaskId: proof.targetTaskId,
              originalIntegrationId: resolved.original.id,
              integrationId: resolved.current.id,
              generation: Number(resolved.current.generation),
              commit: resolved.current.currentCommit,
              state: resolved.current.state,
              inputDigest: resolved.current.inputDigest,
              originalInputDigest: proof.inputSet.digest,
              evidenceDigest: resolved.current.evidenceDigest
            });
            await visit(
              proof.inputSet,
              `${currentStage}:predecessor-${proof.targetTaskId}`
            );
          }
        }
      }
    }
    await visit(inputSet, stage);
    assertObservedInputSetCurrent(context, observation, `${stage}:observed`);
    return observation;
  }

  async function assertIntegrationBoundary({
    context, inputSet, integration, managed, binding, operation, lease,
    mainBefore, expectedHead, stage, requireClean = true,
    requireIgnoredClean = false, allowPreexistingConflict = false
  }) {
    assertMissionRunning(integration.projectId, integration.missionId);
    assertOperationLease(operation.id, lease.owner, lease.generation);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId: integration.projectId,
      missionId: integration.missionId,
      action: `integration-boundary-${stage}`
    });
    const inputObservation = await assertInputSetCurrent(
      context, inputSet, stage
    );
    const currentMain = await mainGuard(binding);
    if (!currentMain.clean || currentMain.digest !== mainBefore.digest) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 期间用户主工作区发生变化', {
          stage,
          mainClean: currentMain.clean
        });
    }
    const live = await inspectIntegrationWorkspace(
      managed, binding, expectedHead
    );
    const preexistingConflict = allowPreexistingConflict
      && !live.status.truncated
      && live.status.entries.length > 0
      && live.status.entries.every(entry => entry.conflict);
    if (requireClean && !live.status.clean && !preexistingConflict) {
      throw integrationError('WORKTREE_NOT_CLEAN',
        'Integration 索引或工作树存在不属于当前源提交的内容', {
          stage,
          categories: live.status.categories,
          statusDigest: live.status.digest
        });
    }
    if (requireIgnoredClean) {
      const ignored = await worktreeManager.inspectStatus(
        managed.path, { includeIgnored: true }
      );
      if (!ignored.cleanIncludingIgnored || ignored.truncated) {
        throw integrationError('WORKTREE_NOT_CLEAN',
          '受信检查改变了 Integration 索引、工作树或产生了文件', {
            stage, categories: ignored.categories
          });
      }
    }
    const current = getIntegration(
      integration.projectId, integration.missionId, integration.id
    );
    if (!current || current.currentCommit !== expectedHead) {
      throw integrationError('INTEGRATION_NOT_READY',
        'Integration 当前提交点在操作边界发生变化', {
          stage, expectedHead, actualHead: current?.currentCommit ?? null
        });
    }
    assertMissionRunning(integration.projectId, integration.missionId);
    assertOperationLease(operation.id, lease.owner, lease.generation);
    return { ...live, preexistingConflict, inputObservation };
  }

  async function expectedMergeTreeOid(binding, beforeCommit, source) {
    const mergeBase = source.parents?.[0];
    if (!HASH_PATTERN.test(mergeBase || '')) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '源提交缺少可证明的唯一父提交');
    }
    const merged = await git.run([
      'merge-tree', '--write-tree', '--no-messages',
      '--merge-base', mergeBase, beforeCommit, source.oid
    ], {
      cwd: binding.repositoryRealPath,
      allowNonZero: true,
      commandTimeoutMs: 30000
    });
    if (merged.exitCode === 1) {
      return { conflicted: true, treeOid: null };
    }
    if (!merged.ok) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '无法从受控父提交独立计算源增量结果树', {
          exitCode: merged.exitCode
        });
    }
    const treeOid = merged.stdout.toString('utf8').trim().split(/\r?\n/)[0]
      .toLowerCase();
    if (!HASH_PATTERN.test(treeOid)) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Git merge-tree 没有返回可验证的结果树');
    }
    return { conflicted: false, treeOid };
  }

  async function resolveDeliverable(context, workstreamKey, memo) {
    if (memo.has(workstreamKey)) return memo.get(workstreamKey);
    const task = context.tasksByKey.get(workstreamKey);
    const workstream = context.byKey.get(workstreamKey);
    if (!task || !workstream) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 输入 Workstream 不存在');
    }
    const runs = db.prepare(`SELECT * FROM agent_runs
      WHERE project_id=? AND mission_id=? AND task_id=? AND plan_id=?
        AND run_type='execution' AND logical_run_key=?
      ORDER BY attempt DESC,created_at DESC,id DESC`).all(
      context.project.id, context.mission.id, task.id,
      context.approvedPlan.id, `workstream:${task.id}`
    );
    if (!runs.length) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '必需 Workstream 尚未执行 Run', { workstreamKey });
    }
    const run = runs[0];
    if (run.state !== 'completed') {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '必需 Workstream 的最新 Run 未 completed', {
          workstreamKey, runId: run.id, state: run.state
        });
    }
    const asserted = await worktreeManager.assertDeliverableRun({
      projectId: context.project.id,
      missionId: context.mission.id,
      runId: run.id,
      requireCleanCurrent: true
    });
    const snapshot = worktreeManager.getFinalSnapshot({
      projectId: context.project.id,
      missionId: context.mission.id,
      runId: run.id,
      attempt: run.attempt,
      generation: run.lease_generation
    });
    if (!snapshot || asserted.snapshotId !== snapshot.id) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '可交付快照在消费前发生变化');
    }
    const managed = worktreeManager.getManagedByRun(
      context.project.id, context.mission.id, run.id
    );
    const provenance = verifySnapshotProvenance(context, task, snapshot, managed);
    const rawProfile = JSON.parse(run.profile_snapshot_json);
    const profileScope = normalizeStrictPermissionScope(rawProfile.permission_scope);
    if (provenance.agentProfileId !== run.agent_profile_id
        || provenance.agentProfileVersion !== run.agent_profile_version
        || !arraysEqual(provenance.workflowWriteScope, workstream.write_scope)) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '交付快照的 Profile 版本或 Workstream 写范围已漂移');
    }
    let predecessorProof = null;
    const directPredecessors = workstream.depends_on || [];
    if (directPredecessors.length === 0) {
      if (manKindsDoNotMatch(managed, 'mission_base')
          || snapshot.baseCommit !== context.missionBinding.baseCommit) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '无前驱 Run 的基线必须等于冻结 Mission base', {
            workstreamKey, expected: context.missionBinding.baseCommit,
            actual: snapshot.baseCommit
          });
      }
    } else {
      const predecessorKeys = transitivePredecessors(context, workstreamKey);
      const predecessorInputs = [];
      for (const key of predecessorKeys) {
        predecessorInputs.push(await resolveDeliverable(context, key, memo));
      }
      const predecessorInputSet = composeInputSet(
        context, predecessorKeys, predecessorInputs
      );
      if (managed.baselineKind !== 'dependency_integration'
          || !managed.baselineIntegrationId
          || managed.baselineEvidence?.commit !== snapshot.baseCommit
          || managed.baselineEvidence?.sourceDigest !== predecessorInputSet.digest
          || !/^[a-f0-9]{64}$/.test(
            managed.baselineEvidence?.evidenceDigest || ''
          )) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '后继 Run 缺少受管前驱 Integration 基线', { workstreamKey });
      }
      const resolvedProof = await resolveCurrentPredecessorBaseline({
        context,
        targetTaskId: task.id,
        originalIntegrationId: managed.baselineIntegrationId,
        inputSet: predecessorInputSet,
        expectedOriginalCommit: snapshot.baseCommit,
        expectedOriginalEvidenceDigest:
          managed.baselineEvidence?.evidenceDigest ?? null
      });
      predecessorProof = {
        targetTaskId: task.id,
        originalIntegrationId: managed.baselineIntegrationId,
        expectedOriginalCommit: snapshot.baseCommit,
        expectedOriginalEvidenceDigest:
          managed.baselineEvidence?.evidenceDigest ?? null,
        inputSet: predecessorInputSet,
        observed: {
          integrationId: resolvedProof.current.id,
          generation: resolvedProof.current.generation,
          commit: resolvedProof.current.currentCommit,
          state: resolvedProof.current.state,
          evidenceDigest: resolvedProof.current.evidenceDigest,
          inputDigest: resolvedProof.current.inputDigest,
          originalIntegrationId: resolvedProof.original.id,
          originalCommit: resolvedProof.original.currentCommit
        }
      };
    }
    const evidenceCommits = Array.isArray(snapshot.evidence.commits)
      ? snapshot.evidence.commits : [];
    const listed = await git.run([
      'rev-list', '--reverse', '--parents',
      snapshot.headCommit, `^${snapshot.baseCommit}`
    ], { cwd: context.missionBinding.repositoryRealPath });
    const rows = listed.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
    if (rows.length !== evidenceCommits.length || rows.length === 0) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '交付 commit 范围不是可证明的非空线性链', {
          workstreamKey, commitCount: rows.length
        });
    }
    let parent = snapshot.baseCommit;
    const commits = [];
    for (let index = 0; index < rows.length; index += 1) {
      const parts = rows[index].trim().split(/\s+/);
      const oid = parts[0];
      const parents = parts.slice(1);
      const frozen = evidenceCommits[index];
      if (!frozen || oid !== frozen.oid || parents.length !== 1
          || parents[0] !== parent || frozen.parents?.length !== 1
          || frozen.parents[0] !== parent) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '交付提交链含 merge、分叉、空链或快照顺序不一致', {
            workstreamKey, commit: oid || null
          });
      }
      const object = await inspectCommitObject(
        context.missionBinding.repositoryRealPath, oid, {
          tree: frozen.tree,
          parents,
          subject: frozen.subject
        }
      );
      if (!Array.isArray(frozen.changedFiles) || frozen.changedFiles.length === 0) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Integration 拒绝空提交或缺少改动证据的提交', {
            workstreamKey, commit: oid
          });
      }
      const changedPaths = [];
      for (const change of frozen.changedFiles) {
        changedPaths.push(change.path);
        if (change.originalPath) changedPaths.push(change.originalPath);
      }
      if (changedPaths.some(relative =>
        !matchesAny(relative, workstream.write_scope)
        || matchesAny(relative, profileScope.write) === false)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '交付提交改动越过批准 Workstream 与 Profile 权限交集', {
            workstreamKey, commit: oid
          });
      }
      if (changedPaths.some(relative =>
        matchesAny(relative, sensitivePatterns)
        || matchesAny(relative, forbiddenPatterns))) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '交付提交含敏感或禁止修改路径', {
            workstreamKey, commit: oid
          });
      }
      const patch = await patchId(
        context.missionBinding.repositoryRealPath, oid
      );
      if (!patch) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '无法计算交付提交 patch-id', { workstreamKey, commit: oid });
      }
      commits.push({
        sequence: commits.length + 1,
        oid,
        tree: object.tree,
        parents,
        authorTimestamp: object.authorTimestamp,
        committerTimestamp: object.committerTimestamp,
        subject: object.subject,
        patchId: patch,
        changedFiles: frozen.changedFiles,
        snapshotId: snapshot.id,
        workstreamKey,
        taskId: task.id,
        runId: run.id
      });
      parent = oid;
    }
    if (parent !== snapshot.headCommit) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '交付提交链没有以快照 HEAD 结束', { workstreamKey });
    }
    const digestEvidence = {
      workstreamKey,
      taskId: task.id,
      runId: run.id,
      snapshotId: snapshot.id,
      evidenceDigest: snapshot.evidenceDigest,
      baseCommit: snapshot.baseCommit,
      headCommit: snapshot.headCommit,
      finalTree: evidenceCommits.at(-1).tree,
      commits: commits.map(item => ({
        oid: item.oid,
        tree: item.tree,
        patchId: item.patchId,
        snapshotId: item.snapshotId
      }))
    };
    const resolved = {
      workstreamKey,
      taskId: task.id,
      runId: run.id,
      snapshotId: snapshot.id,
      snapshot,
      managed,
      baseCommit: snapshot.baseCommit,
      headCommit: snapshot.headCommit,
      finalTree: evidenceCommits.at(-1).tree,
      commits,
      digestEvidence,
      predecessorProof
    };
    memo.set(workstreamKey, resolved);
    return resolved;
  }

  function manKindsDoNotMatch(managed, expected) {
    return managed.baselineKind !== expected;
  }

  function composeInputSet(context, keys, inputs) {
    const flattened = [];
    const seen = new Map();
    for (const input of inputs) {
      for (const commit of input.commits) {
        if (seen.has(commit.oid)) {
          const previous = seen.get(commit.oid);
          if (previous.workstreamKey === commit.workstreamKey
              && previous.runId === commit.runId) {
            continue;
          }
          throw integrationError('INTEGRATION_INPUT_INVALID',
            '多条 Run 包含无法证明同源的重复提交', {
              sourceCommit: commit.oid,
              firstRunId: previous.runId,
              secondRunId: commit.runId
            });
        }
        seen.set(commit.oid, commit);
        flattened.push({
          ...commit,
          localSequence: commit.sequence,
          sequence: flattened.length + 1
        });
      }
    }
    if (flattened.length > MAX_COMMITS_TOTAL) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 输入提交数超过上限', {
          count: flattened.length, limit: MAX_COMMITS_TOTAL
        });
    }
    const inputEvidence = {
      schemaVersion: 1,
      approvedPlanId: context.approvedPlan.id,
      approvedPlanVersion: context.approvedPlan.version,
      approvedPlanHash: context.approvedPlan.planHash,
      approvedOrder: keys,
      inputs: inputs.map(item => item.digestEvidence)
    };
    return {
      inputs,
      commits: flattened,
      digest: digest(inputEvidence),
      evidence: inputEvidence
    };
  }

  function predecessorProofEvidence(inputSet, observation = null) {
    if (observation && Array.isArray(observation.proofs)) {
      return observation.proofs.map(proof => ({
        targetTaskId: proof.targetTaskId,
        originalIntegrationId: proof.originalIntegrationId,
        integrationId: proof.integrationId,
        generation: proof.generation,
        commit: proof.commit,
        inputDigest: proof.inputDigest,
        evidenceDigest: proof.evidenceDigest
      }));
    }
    const seen = new Set();
    const proofs = [];
    for (const input of inputSet.inputs) {
      const proof = input.predecessorProof;
      if (!proof) continue;
      const key = `${proof.targetTaskId}\0${proof.originalIntegrationId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      proofs.push({
        targetTaskId: proof.targetTaskId,
        originalIntegrationId: proof.observed.originalIntegrationId,
        integrationId: proof.observed.integrationId,
        generation: proof.observed.generation,
        commit: proof.observed.commit,
        inputDigest: proof.observed.inputDigest,
        evidenceDigest: proof.observed.evidenceDigest
      });
    }
    return proofs;
  }

  async function resolveInputSet(context, keys) {
    const memo = new Map();
    const inputs = [];
    for (const key of keys) {
      inputs.push(await resolveDeliverable(context, key, memo));
    }
    return composeInputSet(context, keys, inputs);
  }

  function deriveIntegrationWorkspace(binding, missionId, integrationId, generation, scope, taskId) {
    const workspacePath = path.join(
      binding.worktreeRoot,
      encodeWorktreeIdSegment('m', missionId),
      'integration',
      encodeWorktreeIdSegment('i', integrationId)
    );
    if (workspacePath.length > (process.platform === 'win32' ? 240 : 1024)) {
      throw integrationError('WORKTREE_PATH_CONFLICT',
        'Integration Worktree 路径超出安全长度边界');
    }
    const missionShort = hash(missionId).slice(0, 8);
    const scopeSegment = scope === 'predecessors'
      ? `baseline-${hash(taskId).slice(0, 12)}` : 'full';
    const branch = `minimap/${missionShort}/integration/${scopeSegment}-g${generation}-`
      + encodeWorktreeIdSegment('i', integrationId).slice(-16);
    if (!isSafeBranchName(branch)) {
      throw integrationError('WORKSPACE_UNSAFE', '无法派生安全的 Integration branch');
    }
    return { workspacePath, branch };
  }

  async function runTrustedCheck(check, workspacePath) {
    const started = Date.now();
    const env = {
      SystemRoot: process.env.SystemRoot || '',
      WINDIR: process.env.WINDIR || process.env.SystemRoot || '',
      PATH: `${path.dirname(check.executable)}${path.delimiter}`
        + path.join(process.env.SystemRoot || '', 'System32'),
      LANG: 'C',
      LC_ALL: 'C',
      MINIMAP_TRUSTED_CHECK: '1'
    };
    return await new Promise(resolve => {
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let timedOut = false;
      let overflow = false;
      let settled = false;
      let child;
      try {
        child = spawn(check.executable, check.args, {
          cwd: workspacePath,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        resolve({
          status: 'error', exitCode: null, durationMs: Date.now() - started,
          stdout: Buffer.alloc(0), stderr: Buffer.from(String(error?.message || '')),
          summary: `trusted check spawn failed: ${error?.code || 'UNKNOWN'}`
        });
        return;
      }
      const finish = (code, signal, error = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const status = error ? 'error'
          : timedOut ? 'timed_out'
            : overflow ? 'error'
              : code === 0 ? 'passed' : 'failed';
        const detail = redactSecrets(
          (stderr.length ? stderr : stdout).toString('utf8')
        ).slice(0, 512);
        resolve({
          status,
          exitCode: Number.isInteger(code) ? code : null,
          signal: signal || null,
          durationMs: Date.now() - started,
          stdout,
          stderr,
          summary: detail || (status === 'passed' ? 'trusted check passed'
            : status === 'timed_out' ? 'trusted check timed out'
              : status === 'error' ? 'trusted check output limit or spawn error'
                : 'trusted check failed')
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* already stopped */ }
      }, check.timeoutMs);
      const collect = (previous, chunk) => {
        const combined = Buffer.concat([previous, chunk]);
        if (combined.length > MAX_CHECK_OUTPUT_BYTES) {
          overflow = true;
          try { child.kill('SIGKILL'); } catch { /* already stopped */ }
          return previous;
        }
        return combined;
      };
      child.stdout.on('data', chunk => { stdout = collect(stdout, chunk); });
      child.stderr.on('data', chunk => { stderr = collect(stderr, chunk); });
      child.on('error', error => finish(null, null, error));
      child.on('close', (code, signal) => finish(code, signal));
    });
  }

  function recordCheck({
    integration, phase, check, commitOid, treeOid, result
  }) {
    const now = timeIso(clock);
    const commandDigest = expectedCheckCommandDigest({
      phase, check, commitOid, treeOid
    });
    const id = `icheck_${randomUUID().replaceAll('-', '')}`;
    db.prepare(`INSERT INTO integration_checks (
      id,integration_id,sequence,check_key,phase,check_kind,commit_oid,status,
      command_digest,cwd_is_workspace,exit_code,duration_ms,
      stdout_digest,stderr_digest,summary,created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`).run(
      id, integration.id,
      db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM integration_checks WHERE integration_id=?')
        .get(integration.id).n,
      check.key, phase, check.kind, commitOid, result.status,
      commandDigest, result.exitCode, Math.max(0, result.durationMs),
      result.stdout.length ? hash(result.stdout) : null,
      result.stderr.length ? hash(result.stderr) : null,
      result.summary, now
    );
    return id;
  }

  function recordNotConfiguredCheck(integration, phase, commitOid, treeOid = null) {
    const existing = db.prepare(`SELECT 1 FROM integration_checks
      WHERE integration_id=? AND phase=? AND commit_oid=?
        AND check_key='trusted-check-registration'`).get(
      integration.id, phase, commitOid
    );
    if (existing) return null;
    const now = timeIso(clock);
    const id = `icheck_${randomUUID().replaceAll('-', '')}`;
    db.prepare(`INSERT INTO integration_checks (
      id,integration_id,sequence,check_key,phase,check_kind,commit_oid,status,
      command_digest,cwd_is_workspace,exit_code,duration_ms,summary,created_at
    ) VALUES (?,?,?,?,?,'test',?,'not_configured',?,1,NULL,0,?,?)`).run(
      id, integration.id,
      db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM integration_checks WHERE integration_id=?')
        .get(integration.id).n,
      'trusted-check-registration', phase, commitOid,
      digest({ phase, commitOid, treeOid, configured: 0 }),
      '受信检查注册为空，保留待验证状态', now
    );
    return id;
  }

  async function executeChecks({
    integration, checks, phase, commitOid, treeOid,
    workspacePath, operation, lease, assertWorkspace, context
  }) {
    let inputObservation = null;
    async function assertCheckContext() {
      const observed = await assertWorkspace(workspacePath);
      inputObservation = observed?.inputObservation || null;
      if (!inputObservation) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '受信检查缺少当前输入观察', { phase, commitOid });
      }
      return inputObservation;
    }

    const results = [];
    if (!checks.length) {
      await assertCheckContext();
      transaction(() => {
        assertMissionRunning(integration.projectId, integration.missionId);
        assertOperationLease(operation.id, lease.owner, lease.generation);
        assertObservedInputSetCurrent(
          context, inputObservation, `${phase}-not-configured-commit`
        );
        recordNotConfiguredCheck(integration, phase, commitOid, treeOid);
      });
      const marker = db.prepare(`SELECT * FROM integration_checks
        WHERE integration_id=? AND phase=? AND commit_oid=?
          AND check_key='trusted-check-registration'`).get(
        integration.id, phase, commitOid
      );
      return {
        configured: false,
        passed: false,
        inputObservation,
        results: [{
          key:'trusted-check-registration',
          kind:marker?.check_kind ?? 'test',
          status:marker?.status ?? 'not_configured',
          exitCode:marker?.exit_code ?? null,
          durationMs:marker?.duration_ms ?? 0
        }]
      };
    }
    for (const check of checks) {
      await assertCheckContext();
      let existing = db.prepare(`SELECT * FROM integration_checks
        WHERE integration_id=? AND phase=? AND check_key=? AND commit_oid=?`)
        .get(integration.id, phase, check.key, commitOid);
      if (existing && !checkRowMatches(existing, {
        phase, check, commitOid, treeOid
      })) {
        throw integrationError('TRUSTED_CHECK_CONFIGURATION_CHANGED',
          '同一 Integration 检查记录的命令、类别或树与当前注册不一致，不能复用', {
            phase, checkKey: check.key, commitOid
          });
      }
      let result;
      if (existing) {
        result = {
          status: existing.status,
          exitCode: existing.exit_code,
          durationMs: existing.duration_ms
        };
      } else {
        result = await runTrustedCheck(check, workspacePath);
        await assertCheckContext();
        transaction(() => {
          assertMissionRunning(integration.projectId, integration.missionId);
          assertOperationLease(operation.id, lease.owner, lease.generation);
          assertObservedInputSetCurrent(
            context, inputObservation, `${phase}-check-commit`
          );
          const current = getIntegration(
            integration.projectId, integration.missionId, integration.id
          );
          if (!current) throw integrationError('INTEGRATION_NOT_READY',
            'Integration 在检查期间消失');
          const duplicate = db.prepare(`SELECT * FROM integration_checks
            WHERE integration_id=? AND phase=? AND check_key=? AND commit_oid=?`)
            .get(current.id, phase, check.key, commitOid);
          if (duplicate && !checkRowMatches(duplicate, {
            phase, check, commitOid, treeOid
          })) {
            throw integrationError('TRUSTED_CHECK_CONFIGURATION_CHANGED',
              '并发检查结果与当前注册不一致');
          }
          if (!duplicate) {
            recordCheck({
              integration: current, phase, check, commitOid, treeOid, result
            });
          }
        });
      }
      results.push({
        key: check.key, kind: check.kind, status: result.status,
        exitCode: result.exitCode, durationMs: result.durationMs
      });
    }
    return {
      configured: true,
      passed: results.length === checks.length
        && results.every(item => item.status === 'passed'),
      inputObservation,
      results
    };
  }

  function filesystemIdentity(info) {
    return {
      dev: String(info.dev),
      ino: String(info.ino),
      mode: String(info.mode),
      birthtimeNs: String(info.birthtimeNs)
    };
  }

  async function inspectIsolatedVerificationWorkspace({
    binding, verificationRoot, verificationRootIdentity,
    directory, commitOid, treeOid, expectedIdentity = null,
    requireClean = true
  }) {
    let link;
    try { link = await lstat(directory); }
    catch (error) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '隔离检查目录已丢失，不能证明本次操作仍拥有目标', {
          cause: error?.code || error?.name || 'LSTAT_FAILED'
        });
    }
    if (link.isSymbolicLink() || !link.isDirectory()) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录被链接、Junction 或非目录对象替代');
    }
    let resolvedDirectory;
    try { resolvedDirectory = await realpath(directory); }
    catch (error) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录无法解析真实路径', {
          cause: error?.code || error?.name || 'REALPATH_FAILED'
        });
    }
    if (!sameWorktreePath(resolvedDirectory, directory)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录真实路径被重定向');
    }
    let rootInfo;
    try { rootInfo = await stat(verificationRoot, { bigint: true }); }
    catch (error) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查根目录不可访问', {
          cause: error?.code || error?.name || 'ROOT_STAT_FAILED'
        });
    }
    if (!rootInfo.isDirectory()
        || !sameFilesystemIdentity(
          filesystemIdentity(rootInfo), verificationRootIdentity
        )) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查根目录身份已变化');
    }
    const directoryInfo = await stat(directory, { bigint: true });
    const directoryIdentity = filesystemIdentity(directoryInfo);
    if (expectedIdentity && (
      !sameWorktreePath(expectedIdentity.directory, directory)
      || !sameFilesystemIdentity(
        directoryIdentity, expectedIdentity.directoryIdentity
      )
    )) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录身份已被替换');
    }
    const [
      topResult, headResult, treeResult, gitDirResult, commonResult,
      status, listed
    ] = await Promise.all([
      git.run(['rev-parse', '--show-toplevel'], { cwd: directory }),
      git.run(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: directory }),
      git.run(['rev-parse', '--verify', 'HEAD^{tree}'], { cwd: directory }),
      git.run(['rev-parse', '--absolute-git-dir'], { cwd: directory }),
      git.run(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: directory
      }),
      worktreeManager.inspectStatus(directory, { includeIgnored: true }),
      git.run(['worktree', 'list', '--porcelain', '-z'], {
        cwd: binding.repositoryRealPath
      })
    ]);
    const topPath = await realpath(topResult.stdout.toString('utf8').trim());
    const actualHead = headResult.stdout.toString('utf8').trim().toLowerCase();
    const actualTree = treeResult.stdout.toString('utf8').trim().toLowerCase();
    const gitAdminPath = await realpath(
      gitDirResult.stdout.toString('utf8').trim()
    );
    const commonPath = await realpath(
      commonResult.stdout.toString('utf8').trim()
    );
    const adminInfo = await stat(gitAdminPath, { bigint: true });
    const adminIdentity = filesystemIdentity(adminInfo);
    const commonInfo = await stat(commonPath, { bigint: true });
    const commonIdentity = filesystemIdentity(commonInfo);
    if (!sameWorktreePath(topPath, directory)
        || !sameWorktreePath(commonPath, binding.gitCommonDir)
        || !sameFilesystemIdentity(commonIdentity, binding.gitCommonIdentity)
        || !sameWorktreePath(
          path.dirname(path.dirname(gitAdminPath)), binding.gitCommonDir
        )
        || path.basename(path.dirname(gitAdminPath)).toLowerCase() !== 'worktrees'
        || !adminInfo.isDirectory()) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录的 Git top-level、common-dir 或管理目录不可信');
    }
    if (actualHead !== commitOid || actualTree !== treeOid) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录没有还原到预期提交树', {
          expectedCommit: commitOid,
          actualHead,
          expectedTree: treeOid,
          actualTree
        });
    }
    let forwardBacklink;
    let reverseBacklink;
    try {
      const raw = await readFile(
        path.join(gitAdminPath, 'gitdir'), 'utf8'
      );
      forwardBacklink = await realpath(path.resolve(
        gitAdminPath, raw.trim().replace(/^gitdir:\s*/i, '')
      ));
      const dotGit = path.join(directory, '.git');
      const dotGitInfo = await lstat(dotGit);
      if (dotGitInfo.isSymbolicLink() || !dotGitInfo.isFile()) {
        throw new Error('WORKTREE_DOT_GIT_NOT_FILE');
      }
      const rawDotGit = await readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+?)\s*$/i.exec(rawDotGit);
      if (!match) throw new Error('WORKTREE_DOT_GIT_MALFORMED');
      reverseBacklink = await realpath(path.resolve(directory, match[1]));
    } catch (error) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录与 Git 管理目录的双向登记不可核查', {
          cause: error?.message || error?.code || 'BACKLINK_FAILED'
        });
    }
    if (!sameWorktreePath(path.dirname(forwardBacklink), directory)
        || !sameWorktreePath(reverseBacklink, gitAdminPath)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录与 Git 管理目录的双向登记不一致');
    }
    const worktrees = parseWorktreeList(listed.stdout);
    const matching = worktrees.filter(item =>
      sameWorktreePath(item.worktree, directory)
    );
    if (matching.length !== 1
        || !matching[0].detached
        || matching[0].branch !== null
        || matching[0].head?.toLowerCase() !== commitOid) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录未与唯一 detached Git 登记双向对应', {
          matchingRegistrations: matching.length
        });
    }
    if (expectedIdentity && (
      !sameWorktreePath(
        gitAdminPath, expectedIdentity.gitAdminPath
      )
      || !sameFilesystemIdentity(
        adminIdentity, expectedIdentity.adminIdentity
      )
    )) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        '隔离检查目录或 Git 管理身份已被替换');
    }
    if (status.truncated
        || !status.clean
        || !status.cleanIncludingIgnored) {
      if (requireClean) {
        throw integrationError('WORKTREE_NOT_CLEAN',
          '受信检查改变了隔离树或产生了 tracked、untracked 或 ignored 文件', {
            categories: status.categories,
            statusDigest: status.digest,
            entryCount: status.entries.length
          });
      }
    }
    return {
      directory,
      directoryIdentity,
      gitAdminPath,
      adminIdentity,
      head: actualHead,
      tree: actualTree,
      status,
      registered: true
    };
  }

  async function preserveIsolatedVerificationDetails({
    existingError, binding, verificationRoot, verificationRootIdentity,
    directory, commitOid, treeOid, baseline, reason, cause = null
  }) {
    let observed = null;
    try {
      observed = await inspectIsolatedVerificationWorkspace({
        binding,
        verificationRoot,
        verificationRootIdentity,
        directory,
        commitOid,
        treeOid,
        expectedIdentity: baseline,
        requireClean: false
      });
    } catch (error) {
      observed = {
        observationError: error?.code || error?.name || 'OBSERVE_FAILED',
        observationMessage: error?.message || String(error)
      };
    }
    const details = {
      reason,
      directory,
      expectedCommit: commitOid,
      expectedTree: treeOid,
      registration: observed?.registered === true,
      directoryIdentity: baseline?.directoryIdentity ?? null,
      gitAdminPath: baseline?.gitAdminPath ?? null,
      statusDigest: observed?.status?.digest ?? null,
      categories: observed?.status?.categories ?? null,
      observedError: observed?.observationError ?? null,
      cleanupFailure: cause
        ? {
          code: cause?.code || cause?.name || 'CLEANUP_FAILED',
          message: cause?.message || String(cause)
        }
        : null
    };
    if (!existingError) {
      return integrationError('WORKTREE_RECOVERY_REQUIRED',
        '隔离检查现场未能证明可安全清理，已保留待人工恢复', {
          isolatedVerificationWorkspace: details
        });
    }
    const code = existingError?.code || 'WORKTREE_RECOVERY_REQUIRED';
    const message = existingError?.message || '隔离检查失败且现场已保留';
    return integrationError(code, message, {
      ...(existingError?.details || {}),
      isolatedVerificationWorkspace: details
    });
  }

  async function withIsolatedVerificationWorkspace({
    binding, commitOid, treeOid, run, operation, lease
  }) {
    const verificationRoot = path.join(binding.worktreeRoot, '.integration-verify');
    await mkdir(verificationRoot, { recursive: true });
    const rootReal = await realpath(verificationRoot);
    if (!sameWorktreePath(rootReal, verificationRoot)) {
      throw integrationError('WORKSPACE_UNSAFE',
        '隔离检查根目录被链接或重定向');
    }
    const verificationRootIdentity = filesystemIdentity(
      await stat(verificationRoot, { bigint: true })
    );
    const directory = path.join(
      verificationRoot,
      `v-${hash(`${commitOid}\0${randomUUID()}`).slice(0, 24)}`
    );
    if (directory.length > (process.platform === 'win32' ? 240 : 1024)) {
      throw integrationError('WORKTREE_PATH_CONFLICT',
        '隔离检查目录超过主机安全长度边界');
    }
    let runResult;
    let operationError = null;
    let baseline = null;
    try {
      await git.run([
        'worktree', 'add', '--detach', directory, commitOid
      ], {
        cwd: binding.repositoryRealPath,
        commandTimeoutMs: 30000
      });
      baseline = await inspectIsolatedVerificationWorkspace({
        binding,
        verificationRoot,
        verificationRootIdentity,
        directory,
        commitOid,
        treeOid,
        expectedIdentity: null,
        requireClean: true
      });
      const verify = async () => {
        await inspectIsolatedVerificationWorkspace({
          binding,
          verificationRoot,
          verificationRootIdentity,
          directory,
          commitOid,
          treeOid,
          expectedIdentity: baseline,
          requireClean: true
        });
      };
      await verify();
      runResult = await run(directory, verify);
    } catch (error) {
      operationError = error;
    } finally {
      if (operationError) {
        operationError = await preserveIsolatedVerificationDetails({
          existingError: operationError,
          binding,
          verificationRoot,
          verificationRootIdentity,
          directory,
          commitOid,
          treeOid,
          baseline,
          reason: 'original_operation_failed'
        });
      } else {
        let cleanupFailure = null;
        try {
          assertOperationLease(operation.id, lease.owner, lease.generation);
          await inspectIsolatedVerificationWorkspace({
            binding,
            verificationRoot,
            verificationRootIdentity,
            directory,
            commitOid,
            treeOid,
            expectedIdentity: baseline,
            requireClean: true
          });
          const removed = await git.run([
            'worktree', 'remove', directory
          ], {
            cwd: binding.repositoryRealPath,
            allowNonZero: true,
            commandTimeoutMs: 30000
          });
          if (!removed.ok) {
            throw integrationError('WORKTREE_RECOVERY_REQUIRED',
              '隔离检查目录无法在清洁与所有权复核后定向移除', {
                gitExitCode: removed.exitCode
              });
          }
          let missing = false;
          try { await lstat(directory); }
          catch (error) {
            if (error?.code === 'ENOENT') missing = true;
          }
          const listed = await git.run([
            'worktree', 'list', '--porcelain', '-z'
          ], { cwd: binding.repositoryRealPath });
          const stillRegistered = parseWorktreeList(listed.stdout)
            .some(item => sameWorktreePath(item.worktree, directory));
          if (!missing || stillRegistered) {
            throw integrationError('WORKTREE_RECOVERY_REQUIRED',
              'Git 定向移除后目录或登记仍有残留', {
                missing,
                stillRegistered
              });
          }
        } catch (error) {
          cleanupFailure = error;
          operationError = await preserveIsolatedVerificationDetails({
            existingError: null,
            binding,
            verificationRoot,
            verificationRootIdentity,
            directory,
            commitOid,
            treeOid,
            baseline,
            reason: 'safe_removal_failed',
            cause: error
          });
        }
        if (cleanupFailure && operationError?.details
            ?.isolatedVerificationWorkspace) {
          operationError.details.isolatedVerificationWorkspace.cleanupFailure = {
            code: cleanupFailure?.code || cleanupFailure?.name || 'CLEANUP_FAILED',
            message: cleanupFailure?.message || String(cleanupFailure)
          };
        }
      }
    }
    if (operationError) throw operationError;
    return runResult;
  }

  async function ensureStepChecks({
    integration, commitOid, treeOid, workspacePath, operation, lease,
    managed, binding, mainBefore, context, inputSet
  }) {
    if (!trustedStepChecks.length) {
      const inputObservation = await assertInputSetCurrent(
        context, inputSet, `step-check-not-configured-${commitOid}`
      );
      transaction(() => {
        assertMissionRunning(integration.projectId, integration.missionId);
        assertOperationLease(operation.id, lease.owner, lease.generation);
        assertObservedInputSetCurrent(
          context, inputObservation, 'step-check-not-configured-commit'
        );
        recordNotConfiguredCheck(integration, 'step', commitOid, treeOid);
      });
      return {
        configured: false,
        passed: false,
        inputObservation,
        results: [{
          key: 'trusted-check-registration',
          kind: 'test',
          status: 'not_configured',
          exitCode: null,
          durationMs: 0
        }]
      };
    }
    const headResult = await git.run([
      'rev-parse', '--verify', 'HEAD^{commit}'
    ], { cwd: managed.path });
    const head = headResult.stdout.toString('utf8').trim().toLowerCase();
    const byKey = new Map();
    const needsRun = [];
    for (const check of trustedStepChecks) {
      const row = db.prepare(`SELECT * FROM integration_checks
        WHERE integration_id=? AND phase='step' AND check_key=?
          AND commit_oid=?`).get(
        integration.id, check.key, commitOid
      ) || null;
      if (row) {
        if (!checkRowMatches(row, {
          phase: 'step', check, commitOid, treeOid
        })) {
          throw integrationError('TRUSTED_CHECK_CONFIGURATION_CHANGED',
            '已有步级检查的命令、类别或树与当前注册不一致，不能沿用', {
              checkKey: check.key, commitOid
            });
        }
        byKey.set(check.key, {
          key: row.check_key,
          kind: row.check_kind,
          status: row.status,
          exitCode: row.exit_code,
          durationMs: row.duration_ms
        });
        continue;
      }
      const proof = retainedCheckProof(null, {
        integration, check, commitOid, treeOid
      });
      if (proof) {
        byKey.set(check.key, {
          key: check.key,
          kind: check.kind,
          status: 'passed',
          exitCode: 0,
          durationMs: 0,
          reusedFrom: {
            integrationId: proof.originalIntegrationId,
            integrationGeneration: proof.originalGeneration,
            checkId: proof.checkId
          }
        });
        continue;
      }
      needsRun.push(check);
    }
    let inputObservation = null;
    if (needsRun.length) {
      const mainIntegrationWorkspace = head === commitOid;
      if (mainIntegrationWorkspace) {
        const executed = await executeChecks({
          integration, checks: needsRun, phase: 'step',
          commitOid, treeOid, workspacePath, operation, lease, context,
          assertWorkspace: async () => {
            return await assertIntegrationBoundary({
              context, inputSet, integration, managed, binding,
              operation, lease, mainBefore,
              expectedHead: commitOid,
              stage: 'step-check',
              requireClean: true,
              requireIgnoredClean: true
            });
          }
        });
        inputObservation = executed.inputObservation;
        for (const result of executed.results) byKey.set(result.key, result);
      } else {
        await withIsolatedVerificationWorkspace({
          binding, commitOid, treeOid, operation, lease,
          run: async (directory, verifyIsolated) => {
            const executed = await executeChecks({
              integration, checks: needsRun, phase: 'step',
              commitOid, treeOid, workspacePath: directory,
              operation, lease, context,
              assertWorkspace: async (expectedDirectory) => {
                if (!sameWorktreePath(expectedDirectory, directory)) {
                  throw integrationError('RUN_VERIFICATION_WORKSPACE_INVALID',
                    '隔离步级检查 cwd 与临时树不一致');
                }
                await verifyIsolated();
                return await assertIntegrationBoundary({
                  context, inputSet, integration, managed, binding,
                  operation, lease, mainBefore,
                  expectedHead: integration.currentCommit,
                  stage: 'isolated-step-check',
                  requireClean: true,
                  requireIgnoredClean: false
                });
              }
            });
            inputObservation = executed.inputObservation;
            for (const result of executed.results) byKey.set(result.key, result);
          }
        });
      }
    } else {
      inputObservation = await assertInputSetCurrent(
        context, inputSet, `step-check-reuse-${commitOid}`
      );
    }
    const results = trustedStepChecks.map(check => byKey.get(check.key));
    return {
      configured: true,
      passed: results.every(item => item.status === 'passed'),
      inputObservation,
      results
    };
  }

  function allRequiredStepChecksPassed(integration) {
    return stepCheckStatus(integration).passed;
  }

  async function mainGuard(binding) {
    const root = binding.repositoryRealPath;
    let info;
    try { info = await stat(root, { bigint: true }); }
    catch { throw integrationError('WORKTREE_IDENTITY_MISMATCH',
      'Integration 期间主仓库不可访问'); }
    const identity = {
      dev: String(info.dev), ino: String(info.ino),
      mode: String(info.mode), birthtimeNs: String(info.birthtimeNs)
    };
    if (!sameFilesystemIdentity(identity, binding.repositoryIdentity)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 期间主仓库目录身份发生变化');
    }
    let commonInfo;
    try { commonInfo = await stat(binding.gitCommonDir, { bigint: true }); }
    catch {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 期间 Git common-dir 不可访问');
    }
    const commonIdentity = {
      dev: String(commonInfo.dev), ino: String(commonInfo.ino),
      mode: String(commonInfo.mode), birthtimeNs: String(commonInfo.birthtimeNs)
    };
    if (!commonInfo.isDirectory()
        || !sameFilesystemIdentity(commonIdentity, binding.gitCommonIdentity)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 期间 Git common-dir 身份发生变化');
    }
    const [headResult, branchResult] = await Promise.all([
      git.run(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root }),
      git.run(['branch', '--show-current'], { cwd: root, allowNonZero: true })
    ]);
    const head = headResult.stdout.toString('utf8').trim().toLowerCase();
    const branch = branchResult.ok
      ? branchResult.stdout.toString('utf8').trim() || null : null;
    const status = await worktreeManager.inspectStatus(root);
    return {
      identity, head, branch, statusDigest: status.digest,
      clean: status.clean,
      digest: digest({ identity, head, branch, statusDigest: status.digest })
    };
  }

  async function inspectIntegrationWorkspace(
    managed, binding, expectedHead, { allowHeadMismatch = false } = {}
  ) {
    let info;
    try {
      const link = await lstat(managed.path);
      if (link.isSymbolicLink() || !link.isDirectory()) throw new Error('not-directory');
      const resolved = await realpath(managed.path);
      if (!sameWorktreePath(resolved, managed.path)) throw new Error('rebound');
      info = await stat(managed.path, { bigint: true });
    } catch {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration Worktree 缺失或被链接替换');
    }
    const directoryIdentity = {
      dev: String(info.dev), ino: String(info.ino),
      mode: String(info.mode), birthtimeNs: String(info.birthtimeNs)
    };
    if (managed.directoryIdentity
        && !sameFilesystemIdentity(directoryIdentity, managed.directoryIdentity)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration Worktree 同路径目录被重建');
    }
    const [topResult, gitDirResult, commonResult, branchResult, headResult] =
      await Promise.all([
        git.run(['rev-parse', '--show-toplevel'], { cwd: managed.path }),
        git.run(['rev-parse', '--absolute-git-dir'], { cwd: managed.path }),
        git.run(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
          cwd: managed.path
        }),
        git.run(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], {
          cwd: managed.path, allowNonZero: true
        }),
        git.run(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: managed.path })
      ]);
    const top = await realpath(topResult.stdout.toString('utf8').trim());
    const gitDir = await realpath(gitDirResult.stdout.toString('utf8').trim());
    const common = await realpath(commonResult.stdout.toString('utf8').trim());
    const commonInfo = await stat(common, { bigint: true });
    const commonIdentity = {
      dev: String(commonInfo.dev), ino: String(commonInfo.ino),
      mode: String(commonInfo.mode), birthtimeNs: String(commonInfo.birthtimeNs)
    };
    const head = headResult.stdout.toString('utf8').trim().toLowerCase();
    const branch = managed.branch;
    if (!sameWorktreePath(top, managed.path)
        || !sameWorktreePath(common, binding.gitCommonDir)
        || !sameFilesystemIdentity(commonIdentity, binding.gitCommonIdentity)
        || !isSafeBranchName(branch) || !branchResult.ok
        || branchResult.stdout.toString('utf8').trim() !== `refs/heads/${branch}`
        || (!allowHeadMismatch && head !== expectedHead)
        || !sameWorktreePath(gitDir, managed.gitAdminPath || gitDir)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration Worktree 的 cwd、branch、HEAD 或 Git 管理目录不一致');
    }
    const adminInfo = await stat(gitDir, { bigint: true });
    const adminIdentity = {
      dev: String(adminInfo.dev), ino: String(adminInfo.ino),
      mode: String(adminInfo.mode), birthtimeNs: String(adminInfo.birthtimeNs)
    };
    if (managed.gitAdminIdentity
        && !sameFilesystemIdentity(adminIdentity, managed.gitAdminIdentity)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration Git 管理目录身份发生变化');
    }
    if (!sameWorktreePath(
      path.dirname(path.dirname(gitDir)), binding.gitCommonDir
    )) {
      throw integrationError('WORKSPACE_UNSAFE',
        'Integration Git 管理目录不在受信 common-dir/worktrees 内');
    }
    await assertBranchOwnership({
      git, binding, branch, expectedHead: head,
      ownerPath: managed.path, samePath: sameWorktreePath
    });
    const status = await worktreeManager.inspectStatus(
      managed.path, { includeIgnored: true }
    );
    return {
      directoryIdentity, adminIdentity,
      gitAdminPath: gitDir, head, branch, status
    };
  }

  async function createOrVerifyIntegrationWorktree({
    managed, binding, baseCommit, lease = null
  }) {
    if (!managed) {
      throw integrationError('WORKTREE_BINDING_MISSING',
        'Integration 缺少已预留的受管工作目录所有权');
    }
    if (lease) {
      assertOperationLease(managed.operationId, lease.owner, lease.generation);
    }
    await worktreeManager.preflightMission({
      projectId: managed.projectId,
      missionId: managed.missionId,
      phase: 'integration-worktree-create'
    });
    if (lease) {
      assertOperationLease(managed.operationId, lease.owner, lease.generation);
    }
    if (!isSafeBranchName(managed.branch)) {
      throw integrationError('WORKSPACE_UNSAFE', 'Integration branch 名称无效');
    }
    const branchExists = (await observeBranch(git, binding, managed.branch)).exists;
    let pathInfo = null;
    try { pathInfo = await lstat(managed.path); }
    catch (error) {
      if (error?.code !== 'ENOENT') {
        throw integrationError('WORKTREE_IDENTITY_MISMATCH',
          'Integration 路径无法安全访问');
      }
    }
    const pathExists = pathInfo !== null;
    if (pathExists
        && (pathInfo.isSymbolicLink() || !pathInfo.isDirectory())) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 路径已被链接或非目录对象占用');
    }
    const existingClaim = await worktreeManager.readOwnershipClaim(
      managed, managed.operationId
    );
    if (!existingClaim.present && pathExists) {
      throw integrationError('WORKTREE_PATH_CONFLICT',
        'Integration 路径已存在，但没有属于本次操作的先决所有权凭据');
    }
    if (!existingClaim.present && branchExists) {
      throw integrationError('WORKTREE_BRANCH_CONFLICT',
        'Integration branch 已存在但目录缺失');
    }
    const ownership = existingClaim.present
      ? existingClaim
      : await worktreeManager.ensureOwnershipClaim(
        managed, binding, managed.operationId
      );
    if (!ownership.valid) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        'Integration 所有权凭据与当前操作不一致');
    }
    if (lease) {
      assertOperationLease(managed.operationId, lease.owner, lease.generation);
    }
    if (!pathExists && !branchExists) {
      assertMissionRunning(managed.projectId, managed.missionId);
      await git.run([
        'worktree', 'add', '-b', managed.branch, managed.path, baseCommit
      ], { cwd: binding.repositoryRealPath, commandTimeoutMs: 30000 });
    }
    if (lease) {
      assertOperationLease(managed.operationId, lease.owner, lease.generation);
    }
    const inspected = await inspectIntegrationWorkspace(
      managed, binding, baseCommit
    );
    if (!inspected.status.clean) {
      throw integrationError('WORKTREE_NOT_CLEAN',
        '新建 Integration Worktree 不干净');
    }
    return inspected;
  }

  async function finalizeIntegrationWorkspace({
    operation, integration, managed, binding, inspected, receiptExtra = {},
    state = 'integrating', nextOperationState = 'git_applied',
    nextManagedState = 'active', keepLease = false, lease = null
  }) {
    return transaction(() => {
      assertMissionRunning(integration.projectId, integration.missionId);
      if (lease) {
        assertOperationLease(operation.id, lease.owner, lease.generation);
      }
      const now = timeIso(clock);
      const currentOperation = worktreeManager.getOperationById(operation.id);
      if (currentOperation.state === 'committed') {
        return currentOperation.evidence.receipt;
      }
      const currentManaged = db.prepare('SELECT state FROM managed_worktrees WHERE id=?')
        .get(managed.id);
      if (currentManaged.state === 'reserved') {
        const updatedManaged = db.prepare(`UPDATE managed_worktrees SET
          directory_dev=?,directory_ino=?,directory_birthtime_ns=?,
          git_admin_path=?,git_admin_dev=?,git_admin_ino=?,git_admin_birthtime_ns=?,
          state='active',updated_at=? WHERE id=? AND state='reserved'`).run(
          inspected.directoryIdentity.dev, inspected.directoryIdentity.ino,
          inspected.directoryIdentity.birthtimeNs,
          inspected.gitAdminPath, inspected.adminIdentity.dev,
          inspected.adminIdentity.ino, inspected.adminIdentity.birthtimeNs,
          now, managed.id
        );
        if (updatedManaged.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            'Integration 目录身份提交前状态发生变化');
        }
      }
      if (state && nextManagedState === 'preserved') {
        db.prepare(`UPDATE managed_worktrees SET state='preserved',updated_at=?
          WHERE id=? AND state='active'`).run(now, managed.id);
      }
      if (integration && state) {
        const updatedBinding = db.prepare(`UPDATE integration_bindings SET state=?,updated_at=?
          WHERE id=? AND state IN ('prepared','integrating')`).run(
          state, now, integration.id
        );
        if (updatedBinding.changes !== 1) {
          throw integrationError('INTEGRATION_NOT_READY',
            'Integration 状态提交前已发生变化');
        }
      }
      const receipt = {
        integrationId: integration?.id ?? receiptExtra.integrationId,
        workspaceId: managed.id,
        operationId: operation.id,
        branch: managed.branch,
        baseCommit: managed.baseCommit,
        state: state || receiptExtra.state,
        ...receiptExtra
      };
      if (keepLease) {
        const updatedOperation = db.prepare(`UPDATE worktree_operations
          SET state='git_applied',evidence_json=?,updated_at=?
          WHERE id=? AND lease_owner=? AND lease_generation=?`).run(
          canonicalJson({ receipt }), now, operation.id,
          lease?.owner ?? null, lease?.generation ?? 0
        );
        if (updatedOperation.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            'Integration 操作租约提交前发生变化');
        }
      } else {
        const updatedOperation = db.prepare(`UPDATE worktree_operations SET state='git_applied',
          evidence_json=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
          WHERE id=?`).run(canonicalJson({ receipt }), now, operation.id);
        if (updatedOperation.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            'Integration 操作状态提交前发生变化');
        }
      }
      if (nextOperationState === 'committed') {
        const updatedOperation = db.prepare(`UPDATE worktree_operations
          SET state='committed',updated_at=? WHERE id=?`).run(now, operation.id);
        if (updatedOperation.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            'Integration 操作提交前状态发生变化');
        }
      }
      if (managed.integrationId && integration) {
        worktreeManager.appendRunEvent({
          projectId: integration.projectId,
          missionId: integration.missionId,
          type: 'integration.worktree_ready',
          summary: '创建独立 Integration Worktree 与专属 branch',
          payload: {
            integrationId: integration.id,
            workspaceId: managed.id,
            scope: integration.scope,
            targetTaskId: integration.targetTaskId,
            branch: managed.branch,
            baseCommit: managed.baseCommit
          }
        });
      }
      return receipt;
    });
  }

  function integrationEvidence({
    context, inputSet, integration, mappings, mainBefore, checks, state, extra = {}
  }) {
    const effectiveCheckRequirements = requirementsForScope(integration.scope);
    const effectiveCheckRequirementDigest =
      checkRequirementDigestForScope(integration.scope);
    return {
      schemaVersion: 1,
      scope: integration.scope,
      plan: {
        id: context.approvedPlan.id,
        version: context.approvedPlan.version,
        hash: context.approvedPlan.planHash,
        validatorVersion: PLAN_VALIDATOR_VERSION,
        topologyOrder: context.order,
        evidenceFingerprint: context.approvedPlan.validationResult.evidence.fingerprint
      },
      checkRequirementScope: integration.scope,
      checkRequirements: effectiveCheckRequirements,
      checkRequirementDigest: effectiveCheckRequirementDigest,
      revalidatesIntegrationId:
        integration.evidence?.revalidatesIntegrationId ?? null,
      retainedProofs: Array.isArray(integration.evidence?.retainedProofs)
        ? integration.evidence.retainedProofs : [],
      rollbackOf: integration.evidence?.rollbackOf ?? null,
      requestedKeys: inputSet.evidence.approvedOrder,
      inputDigest: inputSet.digest,
      inputs: inputSet.inputs.map(input => ({
        workstreamKey: input.workstreamKey,
        taskId: input.taskId,
        runId: input.runId,
        snapshotId: input.snapshotId,
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
        evidenceDigest: input.snapshot.evidenceDigest
      })),
      sourceSequence: inputSet.commits.map(commit => ({
        sequence: commit.sequence,
        workstreamKey: commit.workstreamKey,
        runId: commit.runId,
        sourceCommit: commit.oid,
        patchId: commit.patchId
      })),
      predecessorProofs: predecessorProofEvidence(inputSet),
      mappings: mappings.map(mapping => ({
        sequence: mapping.sequence,
        workstreamKey: mapping.workstreamKey,
        runId: mapping.runId,
        snapshotId: mapping.snapshotId,
        sourceCommit: mapping.sourceCommit,
        beforeCommit: mapping.beforeCommit,
        integrationCommit: mapping.integrationCommit,
        treeOid: mapping.treeOid,
        status: mapping.status
      })),
      finalTree: state === 'completed'
        ? mappings.filter(item => item.status === 'applied').at(-1)?.treeOid
          ?? integration.baseCommit : null,
      mainWorkspace: mainBefore,
      checks: checks.flatMap(item => item.results),
      state,
      ...extra
    };
  }

  function commitMessage({ integration, commit, sequence }) {
    return `${commit.subject}\n\n`
      + `Minimap-Integration: ${integration.id}\n`
      + `Minimap-Scope: ${integration.scope}\n`
      + `Minimap-Target-Task: ${integration.targetTaskId || 'full'}\n`
      + `Minimap-Workstream: ${commit.workstreamKey}\n`
      + `Minimap-Run: ${commit.runId}\n`
      + `Minimap-Snapshot: ${commit.snapshotId}\n`
      + `Minimap-Source-Commit: ${commit.oid}\n`
      + `Minimap-Sequence: ${sequence}\n`;
  }

  function parseIntegrationTrailers(body) {
    const values = {};
    for (const line of String(body || '').split(/\r?\n/)) {
      const match = /^(Minimap-[A-Za-z-]+):\s*(.+)$/.exec(line);
      if (match) values[match[1]] = match[2].trim();
    }
    return values;
  }

  async function recordAppliedMapping({
    integration, managed, mappingInput, integrationCommit, treeOid,
    operation, lease, inputGuard = null
  }) {
    return transaction(() => {
      assertMissionRunning(integration.projectId, integration.missionId);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      inputGuard?.();
      const current = getIntegration(
        integration.projectId, integration.missionId, integration.id
      );
      if (!current || current.state !== 'integrating'
          || current.currentCommit !== mappingInput.beforeCommit) {
        throw integrationError('INTEGRATION_NOT_READY',
          'Integration 当前提交点在写入 mapping 前发生变化');
      }
      const existing = db.prepare(`SELECT * FROM integration_commits
        WHERE integration_id=? AND source_commit=?`).get(
        integration.id, mappingInput.sourceCommit
      );
      if (existing) {
        if (existing.integration_commit !== integrationCommit
            || existing.tree_oid !== treeOid) {
          throw integrationError('INTEGRATION_INPUT_INVALID',
            '同一源提交的 Integration mapping 冲突');
        }
        return mapMapping(existing);
      }
      const now = timeIso(clock);
      const id = `imap_${randomUUID().replaceAll('-', '')}`;
      db.prepare(`INSERT INTO integration_commits (
        id,project_id,mission_id,integration_id,sequence,workstream_key,task_id,run_id,
        snapshot_id,source_commit,before_commit,integration_commit,tree_oid,status,
        changed_files_json,conflict_paths_json,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'applied',?,'[]',?)`).run(
        id, integration.projectId, integration.missionId, integration.id,
        mappingInput.sequence, mappingInput.workstreamKey, mappingInput.taskId,
        mappingInput.runId, mappingInput.snapshotId, mappingInput.sourceCommit,
        mappingInput.beforeCommit, integrationCommit, treeOid,
        canonicalJson(mappingInput.changedFiles), now
      );
      const updated = db.prepare(`UPDATE integration_bindings SET current_commit=?,updated_at=?
        WHERE id=? AND current_commit=? AND state='integrating'`).run(
        integrationCommit, now, integration.id, mappingInput.beforeCommit
      );
      if (updated.changes !== 1) {
        throw integrationError('INTEGRATION_NOT_READY',
          'Integration 当前提交点在映射提交时发生变化');
      }
      worktreeManager.appendRunEvent({
        projectId: integration.projectId,
        missionId: integration.missionId,
        type: 'integration.commit_mapped',
        summary: '记录源 Run 提交到 Integration 提交的可追溯映射',
        payload: {
          integrationId: integration.id,
          sequence: mappingInput.sequence,
          workstreamKey: mappingInput.workstreamKey,
          sourceCommit: mappingInput.sourceCommit,
          beforeCommit: mappingInput.beforeCommit,
          integrationCommit,
          treeOid
        }
      });
      return mapMapping(db.prepare('SELECT * FROM integration_commits WHERE id=?').get(id));
    });
  }

  async function recordConflict({
    context, inputSet, integration, managed, binding, mappingInput,
    conflictPaths, mainBefore, operation, lease
  }) {
    return transaction(() => {
      assertMissionRunning(integration.projectId, integration.missionId);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const now = timeIso(clock);
      const id = `imap_${randomUUID().replaceAll('-', '')}`;
      db.prepare(`INSERT INTO integration_commits (
        id,project_id,mission_id,integration_id,sequence,workstream_key,task_id,run_id,
        snapshot_id,source_commit,before_commit,status,changed_files_json,
        conflict_paths_json,failure_code,failure_summary,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'conflict','[]',?,'MERGE_CONFLICT',?,?)`).run(
        id, integration.projectId, integration.missionId, integration.id,
        mappingInput.sequence, mappingInput.workstreamKey, mappingInput.taskId,
        mappingInput.runId, mappingInput.snapshotId, mappingInput.sourceCommit,
        mappingInput.beforeCommit, canonicalJson(conflictPaths),
        '真实 Git cherry-pick 冲突；现场保留待回滚或人工处理', now
      );
      const evidence = integrationEvidence({
        context, inputSet, integration, mappings:getMappings(integration.id),
        mainBefore, checks:[],
        state:'conflict', extra:{
          conflict:{
            sequence:mappingInput.sequence,
            workstreamKey:mappingInput.workstreamKey,
            sourceCommit:mappingInput.sourceCommit,
            conflictPaths
          }
        }
      });
      const conflictUpdate = db.prepare(`UPDATE integration_bindings SET state='conflict',
        evidence_json=?,evidence_digest=?,error_code='MERGE_CONFLICT',
        error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
        canonicalJson(evidence), evidenceDigest(evidence),
        '真实 Git cherry-pick 冲突；现场保留', now, integration.id
      );
      if (conflictUpdate.changes !== 1) {
        throw integrationError('INTEGRATION_NOT_READY',
          '冲突现场提交前 Integration 已发生变化');
      }
      db.prepare(`UPDATE managed_worktrees SET state='preserved',updated_at=?
        WHERE id=? AND state='active'`).run(now, managed.id);
      worktreeManager.appendRunEvent({
        projectId: integration.projectId, missionId: integration.missionId,
        type:'integration.conflict', summary:'Integration 遇到真实内容冲突并保留现场',
        payload:{
          integrationId:integration.id,
          sequence:mappingInput.sequence,
          workstreamKey:mappingInput.workstreamKey,
          sourceCommit:mappingInput.sourceCommit,
          conflictPaths:conflictPaths.slice(0,64)
        }
      });
      return mapMapping(db.prepare('SELECT * FROM integration_commits WHERE id=?').get(id));
    });
  }

  async function recordApplyFailure({
    context, inputSet, integration, managed, mappingInput, mainBefore,
    failureCode, failureSummary, operation, lease
  }) {
    return transaction(() => {
      assertMissionRunning(integration.projectId, integration.missionId);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const now = timeIso(clock);
      const id = `imap_${randomUUID().replaceAll('-', '')}`;
      db.prepare(`INSERT INTO integration_commits (
        id,project_id,mission_id,integration_id,sequence,workstream_key,task_id,run_id,
        snapshot_id,source_commit,before_commit,status,changed_files_json,
        conflict_paths_json,failure_code,failure_summary,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'failed','[]','[]',?,?,?)`).run(
        id, integration.projectId, integration.missionId, integration.id,
        mappingInput.sequence, mappingInput.workstreamKey, mappingInput.taskId,
        mappingInput.runId, mappingInput.snapshotId, mappingInput.sourceCommit,
        mappingInput.beforeCommit, failureCode,
        redactSecrets(failureSummary).slice(0,1024), now
      );
      const evidence = integrationEvidence({
        context, inputSet, integration, mappings:getMappings(integration.id),
        mainBefore, checks:[], state:'failed',
        extra:{ failure:{ sequence:mappingInput.sequence, failureCode } }
      });
      const failureUpdate = db.prepare(`UPDATE integration_bindings SET state='failed',
        evidence_json=?,evidence_digest=?,error_code=?,error_summary=?,updated_at=?
        WHERE id=? AND state='integrating'`).run(
        canonicalJson(evidence), evidenceDigest(evidence), failureCode,
        redactSecrets(failureSummary).slice(0,1024), now, integration.id
      );
      if (failureUpdate.changes !== 1) {
        throw integrationError('INTEGRATION_NOT_READY',
          '失败现场提交前 Integration 已发生变化');
      }
      return mapMapping(db.prepare('SELECT * FROM integration_commits WHERE id=?').get(id));
    });
  }

  async function recordBoundaryFailure({
    context, inputSet, integration, managed, mainBefore,
    operation, lease, error, stage
  }) {
    const receipt = transaction(() => {
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const current = getIntegration(
        integration.projectId, integration.missionId, integration.id
      );
      if (!current || current.state !== 'integrating') {
        return null;
      }
      const now = timeIso(clock);
      const mappings = getMappings(current.id);
      const evidence = integrationEvidence({
        context, inputSet, integration: current, mappings,
        mainBefore, checks: [], state: 'failed',
        extra: {
          boundaryFailure: {
            stage,
            code: error?.code || 'INTEGRATION_BOUNDARY_FAILED',
            summary: redactSecrets(error?.message || 'Integration 边界证据失效')
              .slice(0, 1024),
            currentCommit: current.currentCommit,
            mappingCount: mappings.length,
            preserved: true
          }
        }
      });
      const updatedBinding = db.prepare(`UPDATE integration_bindings SET
        state='failed',evidence_json=?,evidence_digest=?,error_code=?,
        error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
        canonicalJson(evidence), evidenceDigest(evidence),
        error?.code || 'INTEGRATION_BOUNDARY_FAILED',
        redactSecrets(error?.message || 'Integration 边界证据失效').slice(0, 1024),
        now, current.id
      );
      if (updatedBinding.changes !== 1) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 失败证据提交前状态已变化');
      }
      db.prepare(`UPDATE managed_worktrees SET state='preserved',updated_at=?
        WHERE id=? AND state='active'`).run(now, managed.id);
      const value = {
        integrationId: current.id,
        scope: current.scope,
        commit: current.currentCommit,
        state: 'failed',
        verified: false,
        failureCode: error?.code || 'INTEGRATION_BOUNDARY_FAILED',
        stage,
        mappingCount: mappings.length,
        lastSuccessCommit: current.lastSuccessCommit
      };
      const updatedOperation = db.prepare(`UPDATE worktree_operations
        SET state='committed',evidence_json=?,error_code=?,error_summary=?,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE id=? AND lease_owner=? AND lease_generation=?
          AND state IN ('reserved','git_applied')`).run(
        canonicalJson({ receipt: value }),
        value.failureCode,
        error?.message ? redactSecrets(error.message).slice(0, 1024) : null,
        now, operation.id, lease.owner, lease.generation
      );
      if (updatedOperation.changes !== 1) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 边界失败提交前操作租约已变化');
      }
      worktreeManager.appendRunEvent({
        projectId: current.projectId,
        missionId: current.missionId,
        type: 'integration.boundary_failed',
        summary: 'Integration 在外部效果前复核失败并保留现场',
        payload: {
          integrationId: current.id,
          stage,
          failureCode: value.failureCode,
          currentCommit: current.currentCommit,
          mappingCount: mappings.length
        }
      });
      return value;
    });
    return receipt;
  }

  function recordRecheckRequired({
    context, inputSet, integration, managed, mainBefore,
    operation, lease, error
  }) {
    return transaction(() => {
      assertMissionRunning(integration.projectId, integration.missionId);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const current = getIntegration(
        integration.projectId, integration.missionId, integration.id
      );
      if (!current || current.state !== 'integrating') {
        throw integrationError('INTEGRATION_NOT_READY',
          'Integration 重新验证状态提交前已变化');
      }
      const now = timeIso(clock);
      const mappings = getMappings(current.id);
      const evidence = integrationEvidence({
        context, inputSet, integration: current, mappings,
        mainBefore, checks: [], state: 'pending_verification',
        extra: {
          recheckRequired: {
            code: error?.code || 'TRUSTED_CHECK_CONFIGURATION_CHANGED',
            summary: redactSecrets(
              error?.message || '检查注册已变化，旧检查记录不可继续复用'
            ).slice(0, 1024),
            at: now
          }
        }
      });
      const updatedBinding = db.prepare(`UPDATE integration_bindings SET
        state='pending_verification',evidence_json=?,evidence_digest=?,
        error_code='TRUSTED_CHECK_CONFIGURATION_CHANGED',error_summary=?,
        updated_at=? WHERE id=? AND state='integrating'`).run(
        canonicalJson(evidence), evidenceDigest(evidence),
        '检查注册已变化，旧检查记录保留为历史，必须重新验证',
        now, current.id
      );
      if (updatedBinding.changes !== 1) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 重新验证状态提交前发生变化');
      }
      db.prepare(`UPDATE managed_worktrees SET state='preserved',updated_at=?
        WHERE id=? AND state='active'`).run(now, managed.id);
      const receipt = {
        integrationId: current.id,
        scope: current.scope,
        commit: current.currentCommit,
        state: 'pending_verification',
        verified: false,
        recheckRequired: true,
        failureCode: 'TRUSTED_CHECK_CONFIGURATION_CHANGED',
        mappingCount: mappings.length,
        lastSuccessCommit: current.lastSuccessCommit
      };
      const updatedOperation = db.prepare(`UPDATE worktree_operations
        SET state='committed',evidence_json=?,error_code=?,error_summary=?,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE id=? AND lease_owner=? AND lease_generation=?
          AND state IN ('reserved','git_applied')`).run(
        canonicalJson({ receipt }),
        'TRUSTED_CHECK_CONFIGURATION_CHANGED',
        '检查注册已变化，必须重新验证 Integration',
        now, operation.id, lease.owner, lease.generation
      );
      if (updatedOperation.changes !== 1) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 重新验证回执提交前操作租约已变化');
      }
      return receipt;
    });
  }

  async function reconcileIntegrationHead({
    context, inputSet, integration, managed, binding, operation, lease,
    mainBefore
  }) {
    assertOperationLease(operation.id, lease.owner, lease.generation);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId: integration.projectId,
      missionId: integration.missionId,
      action: 'integration-head-reconcile'
    });
    await assertInputSetCurrent(context, inputSet, 'head-reconcile');
    const currentMain = await mainGuard(binding);
    if (!currentMain.clean || currentMain.digest !== mainBefore.digest) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 恢复前用户主工作区发生变化');
    }
    const workspace = await inspectIntegrationWorkspace(
      managed, binding, integration.currentCommit, { allowHeadMismatch: true }
    );
    if (!workspace.status.clean) {
      throw integrationError('WORKTREE_NOT_CLEAN',
        'Integration 恢复前索引或工作树不干净');
    }
    let actualHead = workspace.head;
    if (actualHead === integration.currentCommit) {
      return { currentHead: actualHead, recovered: [] };
    }
    const mappings = getMappings(integration.id);
    const appliedBySource = new Map(mappings
      .filter(item => item.status === 'applied')
      .map(item => [item.sourceCommit, item]));
    const recovered = [];
    let cursor = integration.currentCommit;
    const expected = inputSet.commits.filter(commit => !appliedBySource.has(commit.oid));
    const ancestry = await git.run([
      'rev-list', '--reverse', '--parents', actualHead, `^${cursor}`
    ], { cwd: binding.repositoryRealPath });
    const rows = ancestry.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
    if (!rows.length || rows.length !== expected.length) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        'Git 已前进但新增提交集合与当前 Integration 输入不一致', {
          integrationId: integration.id, actualHead,
          expectedCommits: expected.length, actualCommits: rows.length
        });
    }
    for (let expectedIndex = 0; expectedIndex < rows.length; expectedIndex += 1) {
      const parts = rows[expectedIndex].trim().split(/\s+/);
      const next = parts[0];
      const parents = parts.slice(1);
      const commit = expected[expectedIndex];
      if (!HASH_PATTERN.test(next) || parents.length !== 1
          || parents[0] !== cursor) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 恢复提交链包含 merge、分叉或错误父提交', {
            integrationId: integration.id, commit: next || null
          });
      }
      const shown = await git.run([
        'show', '-s', '--format=%H%x00%T%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s%x00%b',
        next
      ], { cwd: binding.repositoryRealPath });
      const object = parseGitShow(shown.stdout);
      const trailers = parseIntegrationTrailers(object?.body);
      const expectedTarget = integration.scope === 'predecessors'
        ? integration.targetTaskId : 'full';
      if (!object || !commit || object.parents.length !== 1
          || object.parents[0] !== cursor
          || object.authorName !== 'Minimap Integration'
          || object.authorEmail !== 'integration@minimap.invalid'
          || object.committerName !== 'Minimap Integration'
          || object.committerEmail !== 'integration@minimap.invalid'
          || object.authorTimestamp !== commit.authorTimestamp
          || object.committerTimestamp !== commit.committerTimestamp
          || trailers['Minimap-Integration'] !== integration.id
          || trailers['Minimap-Scope'] !== integration.scope
          || trailers['Minimap-Target-Task'] !== expectedTarget
          || trailers['Minimap-Source-Commit'] !== commit.oid
          || trailers['Minimap-Workstream'] !== commit.workstreamKey
          || trailers['Minimap-Run'] !== commit.runId
          || trailers['Minimap-Snapshot'] !== commit.snapshotId
          || Number(trailers['Minimap-Sequence']) !== commit.sequence) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration HEAD 前的提交无法证明属于当前操作，保留待人工核查', {
            integrationId: integration.id, actualHead, expectedSource: commit?.oid ?? null
          });
      }
      if (object.subject !== commit.subject) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 恢复提交主题与源提交证据不一致', {
            integrationId: integration.id, commit: next
          });
      }
      const actualPatchId = await patchId(binding.repositoryRealPath, next);
      if (!actualPatchId || actualPatchId !== commit.patchId) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 恢复提交的实际差异与源提交不一致', {
            integrationId: integration.id, commit: next
          });
      }
      const expectedTree = await expectedMergeTreeOid(binding, cursor, commit);
      if (expectedTree.conflicted || expectedTree.treeOid !== object.tree) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 恢复提交的树不是受控父树与源增量的唯一结果', {
            integrationId: integration.id,
            commit: next,
            expectedTree: expectedTree.treeOid,
            actualTree: object.tree
          });
      }
      const diffResult = await git.run([
        'diff', '--name-status', '-z', '--find-renames', '--no-ext-diff',
        '--no-textconv', cursor, next, '--'
      ], { cwd: managed.path });
      const parsedDiff = parseNameStatus(diffResult.stdout);
      if (parsedDiff.malformed) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 恢复提交差异无法解析');
      }
      const sourcePaths = new Set((commit.changedFiles || []).flatMap(change =>
        [change.path, ...(change.originalPath ? [change.originalPath] : [])]));
      const actualPaths = new Set(parsedDiff.changes.flatMap(change =>
        [change.path, ...(change.originalPath ? [change.originalPath] : [])]));
      if (sourcePaths.size !== actualPaths.size
          || [...sourcePaths].some(pathValue => !actualPaths.has(pathValue))) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 恢复提交改动的文件集合与源快照不一致', {
            integrationId: integration.id, commit: next
          });
      }
      const pending = operation.evidence?.mappingPending;
      if (pending && pending.sourceCommit === commit.oid) {
        if (pending.integrationCommit !== next
            || pending.treeOid !== object.tree
            || pending.beforeCommit !== cursor) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            'Integration HEAD 与本次已持久化的预期提交或树不一致', {
              integrationId: integration.id, actualHead: next
            });
        }
      }
      const inputObservation = await assertInputSetCurrent(
        context, inputSet, 'head-reconcile-mapping'
      );
      const mapping = await recordAppliedMapping({
        integration, managed,
        mappingInput: {
          sequence: commit.sequence,
          workstreamKey: commit.workstreamKey,
          taskId: commit.taskId,
          runId: commit.runId,
          snapshotId: commit.snapshotId,
          sourceCommit: commit.oid,
          beforeCommit: cursor,
          changedFiles: parsedDiff.changes
        },
        integrationCommit: next,
        treeOid: object.tree, operation, lease,
        inputGuard: () => assertObservedInputSetCurrent(
          context, inputObservation, 'head-reconcile-mapping-commit'
        )
      });
      recovered.push(mapping);
      cursor = next;
    }
    if (cursor !== actualHead) throw integrationError('WORKTREE_RECOVERY_REQUIRED',
      'Git 已前进但恢复链未到达当前 HEAD');
    return { currentHead: actualHead, recovered };
  }

  async function applyIntegrationCommits({
    operation, lease, integration, managed, binding,
    context, inputSet, mainBefore
  }) {
    let currentIntegration = getIntegration(
      integration.projectId, integration.missionId, integration.id
    );
    await reconcileIntegrationHead({
      context, inputSet, integration:currentIntegration, managed, binding,
      operation, lease, mainBefore
    });
    currentIntegration = getIntegration(
      integration.projectId, integration.missionId, integration.id
    );
    assertMissionRunning(integration.projectId, integration.missionId);
    const existingMappings = getMappings(currentIntegration.id);
    const applied = new Set(existingMappings
      .filter(item => item.status === 'applied').map(item => item.sourceCommit));
    const checks = [];
    let progress = {
      currentCommit: currentIntegration.currentCommit,
      lastSuccessCommit: currentIntegration.lastSuccessCommit
    };
    let lastInputObservation = null;

    async function boundaryOrRecord(options) {
      try {
        const observed = await assertIntegrationBoundary(options);
        lastInputObservation = observed.inputObservation;
        return observed;
      } catch (error) {
        if (!['PROJECT_REPOSITORY_NOT_AUTHORIZED',
          'MISSION_NOT_FOUND', 'INTEGRATION_NOT_READY',
          'WORKTREE_RECOVERY_REQUIRED'].includes(error?.code)) {
          try {
            await recordBoundaryFailure({
              context, inputSet, integration: currentIntegration,
              managed, mainBefore, operation, lease, error,
              stage: options.stage
            });
          } catch {
            // Preserve the boundary failure first; a concurrently changed lease
            // must not be rewritten by this caller.
          }
        }
        throw error;
      }
    }

    async function assertWriteTarget() {
      await assertBranchOwnership({
        git, binding, branch: managed.branch, expectedHead: progress.currentCommit,
        ownerPath: managed.path, samePath: sameWorktreePath
      });
      assertMissionRunning(integration.projectId, integration.missionId);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      assertLastInputObservationCurrent('before-git-write');
    }

    function assertLastInputObservationCurrent(stage) {
      if (!lastInputObservation) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Integration 推进前缺少当前输入观察', { stage });
      }
      assertObservedInputSetCurrent(
        context, lastInputObservation, stage
      );
    }

    async function applyStepCheckOutcome(
      source, integrationCommit, checkResult, { advanceSuccess = true } = {}
    ) {
      checks.push({ commit: integrationCommit, ...checkResult });
      if (checkResult.configured && !checkResult.passed) {
        const evidence = integrationEvidence({
          context,inputSet,integration:currentIntegration,
          mappings:getMappings(currentIntegration.id),mainBefore,checks,
          state:'checks_failed',
          extra:{ failedCheckCommit:integrationCommit,
            lastSuccessCommit:progress.lastSuccessCommit,
            predecessorProofs: predecessorProofEvidence(
              inputSet,
              checkResult.inputObservation || lastInputObservation
            )
          }
        });
        transaction(() => {
          assertMissionRunning(
            currentIntegration.projectId, currentIntegration.missionId
          );
          assertOperationLease(operation.id, lease.owner, lease.generation);
          const now=timeIso(clock);
          const updated = db.prepare(`UPDATE integration_bindings SET state='checks_failed',
            evidence_json=?,evidence_digest=?,error_code='INTEGRATION_CHECK_FAILED',
            error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
            canonicalJson(evidence),evidenceDigest(evidence),
            '受信步级检查失败',now,currentIntegration.id
          );
          if (updated.changes !== 1) {
            throw integrationError('INTEGRATION_NOT_READY',
              '步级检查失败状态提交前 Integration 已发生变化');
          }
        });
        const receipt = {
          integrationId:currentIntegration.id,state:'checks_failed',
          verified:false,
          failedSequence:source.sequence,failedCommit:integrationCommit,
          lastSuccessCommit:progress.lastSuccessCommit,
          checks:checkResult.results
        };
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:'committed',evidence:{receipt},
          errorCode:'INTEGRATION_CHECK_FAILED',
          errorSummary:'受信 Integration 步级检查失败',
          nextManagedState:'preserved'
        });
        return receipt;
      }
      if (checkResult.configured && advanceSuccess
          && integrationCommit !== progress.lastSuccessCommit) {
        const successMapping = getMappings(currentIntegration.id).find(mapping =>
          mapping.status === 'applied'
          && mapping.integrationCommit === progress.lastSuccessCommit);
        if (!successMapping || source.sequence > successMapping.sequence) {
          const previousSuccess = progress.lastSuccessCommit;
          const inputObservation =
            checkResult.inputObservation || lastInputObservation;
          transaction(() => {
            assertMissionRunning(
              currentIntegration.projectId, currentIntegration.missionId
            );
            assertOperationLease(operation.id, lease.owner, lease.generation);
            assertObservedInputSetCurrent(
              context, inputObservation, 'step-success-commit'
            );
            const now=timeIso(clock);
            const updated = db.prepare(`UPDATE integration_bindings SET
              last_success_commit=?,updated_at=?
              WHERE id=? AND last_success_commit=? AND state='integrating'`).run(
              integrationCommit, now, currentIntegration.id, previousSuccess
            );
            if (updated.changes !== 1) {
              throw integrationError('INTEGRATION_NOT_READY',
                '成功检查点提交前 Integration 已发生变化');
            }
          });
          progress.lastSuccessCommit = integrationCommit;
        }
      }
      return null;
    }

    for (const source of inputSet.commits) {
      if (applied.has(source.oid)) {
        const existingMapping = existingMappings.find(mapping =>
          mapping.status === 'applied' && mapping.sourceCommit === source.oid);
        if (!existingMapping?.integrationCommit || !existingMapping.treeOid) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            '已应用源提交缺少可核查的 Integration mapping', {
              sourceCommit: source.oid
            });
        }
        const retained = Boolean(
          retainedMappingProof(currentIntegration, existingMapping.integrationCommit)
        );
        await boundaryOrRecord({
          context, inputSet, integration: currentIntegration,
          managed, binding, operation, lease, mainBefore,
          expectedHead: progress.currentCommit,
          stage: retained ? 'retained-step-check' : 'resumed-step-check',
          requireClean: true
        });
        const checkResult = await ensureStepChecks({
          integration:currentIntegration,
          commitOid:existingMapping.integrationCommit,
          treeOid: existingMapping.treeOid,
          workspacePath:managed.path, operation, lease,
          managed, binding, mainBefore, context, inputSet
        });
        const stopped = await applyStepCheckOutcome(
          source, existingMapping.integrationCommit, checkResult,
          { advanceSuccess: true }
        );
        if (stopped) return stopped;
        continue;
      }
      await boundaryOrRecord({
        context, inputSet, integration: currentIntegration,
        managed, binding, operation, lease, mainBefore,
        expectedHead: progress.currentCommit,
        stage: 'before-apply', requireClean: true
      });
      const mappingInput = {
        sequence: source.sequence,
        workstreamKey: source.workstreamKey,
        taskId: source.taskId,
        runId: source.runId,
        snapshotId: source.snapshotId,
        sourceCommit: source.oid,
        beforeCommit: progress.currentCommit,
        changedFiles: source.changedFiles || []
      };
      if (beforeApply) {
        await beforeApply({
          workspacePath: managed.path,
          integrationId: currentIntegration.id,
          sequence: source.sequence,
          source,
          beforeCommit: progress.currentCommit
        });
        const postCallback = await boundaryOrRecord({
          context, inputSet, integration: currentIntegration,
          managed, binding, operation, lease, mainBefore,
          expectedHead: progress.currentCommit,
          stage: 'after-before-apply', requireClean: true,
          allowPreexistingConflict: true
        });
        if (postCallback.preexistingConflict) {
          const conflicts = postCallback.status.entries
            .filter(entry => entry.conflict)
            .map(entry => entry.path);
          await recordConflict({
            context, inputSet, integration: currentIntegration, managed,
            binding, mappingInput, conflictPaths: conflicts, mainBefore,
            operation, lease
          });
          const receipt = {
            integrationId: currentIntegration.id,
            state: 'conflict',
            conflictPaths: conflicts,
            failedSequence: source.sequence,
            sourceCommit: source.oid,
            lastSuccessCommit: progress.lastSuccessCommit,
            preserved: true
          };
          worktreeManager.releaseOperation(operation.id, lease.owner, {
            state: 'committed', evidence: { receipt },
            errorCode: 'MERGE_CONFLICT',
            errorSummary: 'Integration cherry-pick 冲突',
            nextManagedState: 'preserved'
          });
          throw integrationError('INTEGRATION_CONFLICT',
            'Integration 在真实内容冲突处停止，现场和失败点已保留', receipt);
        }
      }
      const expectedTree = await expectedMergeTreeOid(
        binding, progress.currentCommit, source
      );
      await assertWriteTarget();
      const picked = await git.run([
        'cherry-pick', '--no-commit', source.oid
      ], { cwd: managed.path, allowNonZero: true, commandTimeoutMs: 30000 });
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const afterStatus = await worktreeManager.inspectStatus(managed.path);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      if (!picked.ok) {
        const conflicts = afterStatus.entries
          .filter(entry => entry.conflict).map(entry => entry.path);
        if (conflicts.length) {
          await recordConflict({
            context, inputSet, integration:currentIntegration, managed,
            binding, mappingInput, conflictPaths:conflicts, mainBefore,
            operation, lease
          });
          const receipt = {
            integrationId: currentIntegration.id,
            state:'conflict', conflictPaths:conflicts,
            failedSequence:source.sequence, sourceCommit:source.oid,
            lastSuccessCommit:progress.lastSuccessCommit,
            preserved:true
          };
          worktreeManager.releaseOperation(operation.id, lease.owner, {
            state:'committed', evidence:{ receipt },
            errorCode:'MERGE_CONFLICT', errorSummary:'Integration cherry-pick 冲突',
            nextManagedState:'preserved'
          });
          throw integrationError('INTEGRATION_CONFLICT',
            'Integration 在真实内容冲突处停止，现场和失败点已保留', receipt);
        }
        await git.run(['cherry-pick', '--abort'], {
          cwd:managed.path, allowNonZero:true
        });
        const failureCode = afterStatus.entries.length === 0
          ? 'EMPTY_OR_UNPROVEN_COMMIT' : 'INTEGRATION_APPLY_FAILED';
        await recordApplyFailure({
          context, inputSet, integration:currentIntegration, managed,
          mappingInput, mainBefore, failureCode,
          failureSummary:'Git cherry-pick 未产生冲突但未能应用源提交',
          operation, lease
        });
        const receipt = {
          integrationId:currentIntegration.id, state:'failed',
          failedSequence:source.sequence, sourceCommit:source.oid,
          failureCode, lastSuccessCommit:progress.lastSuccessCommit
        };
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:'committed', evidence:{ receipt }, errorCode:failureCode,
          errorSummary:'Integration 应用源提交失败'
        });
        return receipt;
      }
      if (afterStatus.entries.some(entry => entry.conflict || entry.unstaged
          || entry.untracked || !entry.staged)) {
        const error = integrationError('INTEGRATION_INPUT_INVALID',
          'cherry-pick 成功后的索引或工作树状态不符合受控集成条件');
        try {
          await recordBoundaryFailure({
            context, inputSet, integration: currentIntegration, managed,
            mainBefore, operation, lease, error, stage: 'post-cherry-pick'
          });
        } catch { /* preserve original rejection */ }
        throw error;
      }
      if (!afterStatus.entries.some(entry => entry.staged)) {
        await git.run(['cherry-pick', '--abort'], {
          cwd:managed.path, allowNonZero:true
        });
        const failureCode = 'EMPTY_OR_UNPROVEN_COMMIT';
        await recordApplyFailure({
          context,inputSet,integration:currentIntegration,managed,mappingInput,
          mainBefore,failureCode,
          failureSummary:'源提交在目标基线上成为空提交，无法证明独立贡献',
          operation, lease
        });
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:'committed',
          evidence:{ receipt:{ integrationId:currentIntegration.id,state:'failed',
            failedSequence:source.sequence,sourceCommit:source.oid,
            failureCode,lastSuccessCommit:progress.lastSuccessCommit } },
          errorCode:failureCode,errorSummary:'Integration 拒绝空提交'
        });
        return { integrationId:currentIntegration.id,state:'failed',
          failedSequence:source.sequence,sourceCommit:source.oid,
          failureCode,lastSuccessCommit:progress.lastSuccessCommit };
      }
      const stagedDiff = await git.run([
        'diff', '--cached', '--name-status', '-z', '--find-renames',
        '--no-ext-diff', '--no-textconv', progress.currentCommit, '--'
      ], { cwd:managed.path });
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const parsed = parseNameStatus(stagedDiff.stdout);
      if (parsed.malformed || parsed.truncated) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'Integration 暂存区差异无法安全解析');
      }
      const changedPaths = parsed.changes.flatMap(change =>
        [change.path, ...(change.originalPath ? [change.originalPath] : [])]);
      const workstream = context.byKey.get(source.workstreamKey);
      if (changedPaths.some(relative =>
        !matchesAny(relative, workstream.write_scope)
        || matchesAny(relative, sensitivePatterns)
        || matchesAny(relative, forbiddenPatterns))) {
        const failureCode = 'SCOPE_VIOLATION';
        const error = integrationError('INTEGRATION_INPUT_INVALID',
          '应用后的暂存路径越过 Workstream 或敏感文件约束', {
            failureCode,
            paths: changedPaths.slice(0, 64)
          });
        try {
          await recordBoundaryFailure({
            context, inputSet, integration: currentIntegration, managed,
            mainBefore, operation, lease, error, stage: 'staged-tree-proof'
          });
        } catch { /* preserve original rejection */ }
        throw error;
      }
      const treeResult = await git.run(['write-tree'], { cwd:managed.path });
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const treeOid = treeResult.stdout.toString('utf8').trim().toLowerCase();
      if (!HASH_PATTERN.test(treeOid)) {
        throw integrationError('INTEGRATION_INPUT_INVALID', 'Git write-tree 输出无效');
      }
      if (expectedTree.conflicted || treeOid !== expectedTree.treeOid) {
        const error = integrationError('INTEGRATION_INPUT_INVALID',
          'Integration 暂存结果不等于受控父树与源增量的唯一结果', {
            expectedTree: expectedTree.treeOid,
            actualTree: treeOid,
            conflicted: expectedTree.conflicted
          });
        try {
          await recordBoundaryFailure({
            context, inputSet, integration: currentIntegration, managed,
            mainBefore, operation, lease, error, stage: 'expected-tree-mismatch'
          });
        } catch { /* preserve original rejection */ }
        throw error;
      }
      await boundaryOrRecord({
        context, inputSet, integration: currentIntegration,
        managed, binding, operation, lease, mainBefore,
        expectedHead: progress.currentCommit,
        stage: 'post-tree-proof', requireClean: false
      });
      const sourceObject = await inspectCommitObject(
        binding.repositoryRealPath, source.oid
      );
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const authorDate = Number.isFinite(source.authorTimestamp)
        ? `@${Math.max(0, Math.trunc(source.authorTimestamp))} +0000`
        : '@0 +0000';
      const committerDate = Number.isFinite(source.committerTimestamp)
        ? `@${Math.max(0, Math.trunc(source.committerTimestamp))} +0000`
        : authorDate;
      const message = commitMessage({
        integration:currentIntegration, commit:source, sequence:source.sequence
      });
      const commitResult = await git.run([
        'commit-tree', treeOid, '-p', progress.currentCommit
      ], {
        cwd:managed.path,
        input:message,
        extraEnv:{
          GIT_AUTHOR_NAME:'Minimap Integration',
          GIT_AUTHOR_EMAIL:'integration@minimap.invalid',
          GIT_AUTHOR_DATE:authorDate,
          GIT_COMMITTER_NAME:'Minimap Integration',
          GIT_COMMITTER_EMAIL:'integration@minimap.invalid',
          GIT_COMMITTER_DATE:committerDate
        }
      });
      const integrationCommit = commitResult.stdout.toString('utf8').trim().toLowerCase();
      assertOperationLease(operation.id, lease.owner, lease.generation);
      if (!HASH_PATTERN.test(integrationCommit)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'commit-tree 没有返回有效提交');
      }
      await assertWriteTarget();
      await git.run([
        'update-ref', '--no-deref', '-m', `minimap integration ${currentIntegration.id}`,
        `refs/heads/${managed.branch}`, integrationCommit, progress.currentCommit
      ], { cwd:managed.path });
      assertOperationLease(operation.id, lease.owner, lease.generation);
      const cleanAfterCommit = await worktreeManager.inspectStatus(managed.path);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      if (!cleanAfterCommit.clean) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '创建 Integration 提交后工作树仍不干净');
      }
      assertMissionRunning(integration.projectId, integration.missionId);
      let mapping;
      try {
        const inputObservation = await assertInputSetCurrent(
          context, inputSet, 'post-integration-commit'
        );
        mapping = await recordAppliedMapping({
          integration:currentIntegration, managed,
          mappingInput:{ ...mappingInput, changedFiles:parsed.changes },
          integrationCommit, treeOid, operation, lease,
          inputGuard: () => assertObservedInputSetCurrent(
            context, inputObservation, 'mapping-commit'
          )
        });
      } catch (error) {
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:'git_applied',
          evidence:{
            mappingPending:{
              integrationId:currentIntegration.id,
              sourceCommit:source.oid,
              integrationCommit,
              beforeCommit:progress.currentCommit,
              treeOid
            }
          },
          errorCode:error?.code || 'INTEGRATION_MAPPING_FAILED',
          errorSummary:error?.message || 'Git 成功但 mapping 尚未写入'
        });
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration 提交已生成，mapping 事务失败；重启或用原键可对账', {
            integrationId:currentIntegration.id,
            sourceCommit:source.oid,
            integrationCommit,
            cause:error?.code || 'INTEGRATION_MAPPING_FAILED'
          });
      }
      progress.currentCommit = integrationCommit;
      currentIntegration = getIntegration(
        integration.projectId, integration.missionId, integration.id
      );
      await boundaryOrRecord({
        context, inputSet, integration: currentIntegration,
        managed, binding, operation, lease, mainBefore,
        expectedHead: integrationCommit,
        stage: 'after-mapping', requireClean: true
      });
      const checkResult = await ensureStepChecks({
        integration:currentIntegration,
        commitOid:integrationCommit,
        treeOid,
        workspacePath:managed.path, operation, lease,
        managed, binding, mainBefore, context, inputSet
      });
      const stopped = await applyStepCheckOutcome(
        source, integrationCommit, checkResult
      );
      if (stopped) return stopped;
      currentIntegration = getIntegration(
        integration.projectId, integration.missionId, integration.id
      );
    }
    const finalCommit = progress.currentCommit;
    currentIntegration = getIntegration(
      integration.projectId, integration.missionId, integration.id
    );
    await boundaryOrRecord({
      context, inputSet, integration: currentIntegration,
      managed, binding, operation, lease, mainBefore,
      expectedHead: finalCommit,
      stage: 'before-final-verification', requireClean: true
    });
    if (currentIntegration.scope === 'predecessors') {
      const mappings = getMappings(currentIntegration.id);
      const stepStatus = stepCheckStatus(currentIntegration);
      const stepConfigured = stepStatus.passed;
      const finalState = stepConfigured ? 'completed' : 'pending_verification';
      const evidence = integrationEvidence({
        context,inputSet,integration:currentIntegration,mappings,mainBefore,checks,
        state:finalState,extra:{
          lastSuccessCommit:progress.lastSuccessCommit,
          trustedVerification:stepConfigured,
          missingStepChecks: stepStatus.missing,
          predecessorProofs: predecessorProofEvidence(
            inputSet, lastInputObservation
          )
        }
      });
      const result = transaction(() => {
        assertMissionRunning(
          currentIntegration.projectId, currentIntegration.missionId
        );
        assertOperationLease(operation.id, lease.owner, lease.generation);
        assertLastInputObservationCurrent('predecessor-final-commit');
        const now=timeIso(clock);
        const updatedBinding = db.prepare(`UPDATE integration_bindings SET state=?,current_commit=?,
          last_success_commit=?,evidence_json=?,evidence_digest=?,
          error_code=?,error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
          finalState,finalCommit,
          stepConfigured ? finalCommit : progress.lastSuccessCommit,
          canonicalJson(evidence),evidenceDigest(evidence),
          stepConfigured ? null : 'TRUSTED_STEP_CHECKS_INCOMPLETE',
          stepConfigured ? null : '缺少受信步级检查，不能授予后继启动资格',
          now,currentIntegration.id
        );
        if (updatedBinding.changes !== 1) {
          throw integrationError('INTEGRATION_NOT_READY',
            '前驱 Integration 状态提交前发生变化');
        }
        const receipt = {
          integrationId:currentIntegration.id,
          scope:'predecessors',targetTaskId:currentIntegration.targetTaskId,
          commit:finalCommit,state:finalState,verified:stepConfigured,
          inputDigest:inputSet.digest,
          evidenceDigest:evidenceDigest(evidence),
          mappingCount:mappings.length
        };
        const updatedOperation = db.prepare(`UPDATE worktree_operations SET state='committed',
          evidence_json=?,error_code=?,error_summary=?,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=?
          WHERE id=? AND lease_owner=? AND lease_generation=?`).run(
          canonicalJson({ receipt }),
          stepConfigured ? null : 'DEPENDENCY_BASELINE_REQUIRED',
          stepConfigured ? null : '前驱基线缺少受信检查',
          now, operation.id, lease.owner, lease.generation
        );
        if (updatedOperation.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            '前驱 Integration 提交前操作租约已经变化');
        }
        return receipt;
      });
      if (!result.verified) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration 点缺少受信检查，后继不能获得启动资格', {
            integrationId:result.integrationId,
            state:result.state
          });
      }
      return result;
    }
    const finalTreeResult = await git.run([
      'rev-parse', '--verify', `${finalCommit}^{tree}`
    ], { cwd:binding.repositoryRealPath });
    const finalTree = finalTreeResult.stdout.toString('utf8').trim().toLowerCase();
    if (!HASH_PATTERN.test(finalTree)) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '无法读取最终 Integration 提交树');
    }
    let finalCheckResult;
    try {
      finalCheckResult = await executeChecks({
        integration:currentIntegration,
        checks:trustedFinalChecks,
        phase:'final',
        commitOid:finalCommit,
        treeOid: finalTree,
        workspacePath:managed.path, operation, lease, context,
        assertWorkspace: async () => {
          return await boundaryOrRecord({
            context, inputSet, integration: currentIntegration,
            managed, binding, operation, lease, mainBefore,
            expectedHead: finalCommit,
            stage: 'final-check', requireClean: true,
            requireIgnoredClean: true
          });
        }
      });
    } catch (error) {
      if (error?.code === 'TRUSTED_CHECK_CONFIGURATION_CHANGED') {
        throw error;
      }
      throw error;
    }
    checks.push({ commit:finalCommit, ...finalCheckResult });
    const mappings = getMappings(currentIntegration.id);
    await boundaryOrRecord({
      context, inputSet, integration: currentIntegration,
      managed, binding, operation, lease, mainBefore,
      expectedHead: finalCommit,
      stage: 'after-final-check', requireClean: true,
      requireIgnoredClean: true
    });
    const stepStatus = stepCheckStatus(currentIntegration);
    const stepsVerified = stepStatus.passed;
    const requiredFinalKindsCovered = missingRequiredFinalKinds.length === 0;
    const configuredFinalFailure = finalCheckResult.configured
      && !finalCheckResult.passed;
    const finalState = configuredFinalFailure
      ? 'checks_failed'
      : (!stepsVerified || !requiredFinalKindsCovered
        || !finalCheckResult.configured)
        ? 'pending_verification'
        : finalCheckResult.passed ? 'completed' : 'checks_failed';
    const pendingReason = !stepsVerified
      ? 'TRUSTED_STEP_CHECKS_INCOMPLETE'
      : !requiredFinalKindsCovered
        ? 'REQUIRED_FINAL_CHECK_KINDS_MISSING'
        : 'FINAL_CHECKS_NOT_CONFIGURED';
    const evidence = integrationEvidence({
      context,inputSet,integration:currentIntegration,mappings,mainBefore,checks,
      state:finalState,extra:{
        finalTree,
        stepsVerified,
        missingStepChecks: stepStatus.missing,
        missingFinalKinds: [...missingRequiredFinalKinds],
        predecessorProofs: predecessorProofEvidence(
          inputSet, lastInputObservation
        ),
        finalChecksConfigured:finalCheckResult.configured,
        finalChecksPassed:finalState === 'completed'
          && finalCheckResult.passed
      }
    });
    const receipt = transaction(() => {
      assertMissionRunning(currentIntegration.projectId, currentIntegration.missionId);
      assertOperationLease(operation.id, lease.owner, lease.generation);
      assertLastInputObservationCurrent('full-final-commit');
      const now=timeIso(clock);
      const updatedBinding = db.prepare(`UPDATE integration_bindings SET state=?,current_commit=?,
        last_success_commit=?,evidence_json=?,evidence_digest=?,
        error_code=?,error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
        finalState,finalCommit,
        finalState === 'completed' ? finalCommit : progress.lastSuccessCommit,
        canonicalJson(evidence),evidenceDigest(evidence),
        finalState === 'completed' ? null
          : finalState === 'pending_verification'
            ? pendingReason : 'INTEGRATION_CHECK_FAILED',
        finalState === 'completed' ? null
          : finalState === 'pending_verification'
            ? (!stepsVerified
              ? 'Git 集成成功，但步级检查证据不完整，保持待验证'
              : !requiredFinalKindsCovered
                ? 'Git 集成成功，但最终检查缺少必要的 test/build/lint 类别'
                : 'Git 集成成功，但缺少受信最终检查，保持待验证')
            : '受信最终检查失败',
        now,currentIntegration.id
      );
      if (updatedBinding.changes !== 1) {
        throw integrationError('INTEGRATION_NOT_READY',
          '最终 Integration 状态提交前发生变化');
      }
      const value = {
        integrationId:currentIntegration.id,
        scope:'full',commit:finalCommit,state:finalState,
        verified:finalState === 'completed',
        inputDigest:inputSet.digest,
        evidenceDigest:evidenceDigest(evidence),
        mappingCount:mappings.length,finalTree,
        checkedCommit:finalCommit,
        checks:finalCheckResult.results,
        missingFinalKinds: [...missingRequiredFinalKinds]
      };
      const updatedOperation = db.prepare(`UPDATE worktree_operations SET state='committed',
        evidence_json=?,error_code=?,error_summary=?,
        lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE id=? AND lease_owner=? AND lease_generation=?`).run(
        canonicalJson({ receipt:value }),
        finalState === 'completed' ? null : finalState === 'checks_failed'
          ? 'INTEGRATION_CHECK_FAILED' : pendingReason,
        finalState === 'completed' ? null : finalState === 'checks_failed'
          ? '受信 Integration 最终检查失败' : 'Integration 保留待验证状态',
        now, operation.id, lease.owner, lease.generation
      );
      if (updatedOperation.changes !== 1) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          '最终 Integration 提交前操作租约已经变化');
      }
      return value;
    });
    return receipt;
  }

  async function createOrReuseIntegration({
    projectId, missionId, actor, idempotencyKey, scope, targetTaskId,
    context, inputSet, requestFingerprint
  }) {
    assertMissionRunning(projectId, missionId);
    const scopedCheckRequirements = requirementsForScope(scope);
    const scopedCheckRequirementDigest = checkRequirementDigestForScope(scope);
    const persistSuccessReuse = (binding, result, inputObservation) => {
      const externalCommand = {
        operation: 'integration',
        scope,
        targetTaskId: targetTaskId ?? null,
        requestFingerprint
      };
      const parameters = {
        projectId,
        missionId,
        logicalOperation: 'integration-reuse',
        scope,
        targetTaskId: targetTaskId ?? null,
        requestFingerprint,
        inputDigest: binding.inputDigest,
        checkRequirementDigest: scopedCheckRequirementDigest,
        integrationId: binding.id,
        generation: binding.generation,
        externalCommand
      };
      const persisted = worktreeManager.commitReusedOperation({
        projectId,
        missionId,
        runId: null,
        kind: 'integration',
        actor,
        idempotencyKey,
        requestHash: digest({
          operation: 'integration',
          requestFingerprint,
          parameters
        }),
        parameters,
        receipt: result,
        guard: () => {
          worktreeManager.assertMissionRepositoryAuthorizationSync({
            projectId,
            missionId,
            action: 'integration-reuse-commit'
          });
          assertObservedInputSetCurrent(
            context, inputObservation, `integration-reuse-${binding.id}`
          );
        }
      });
      if (!persisted.replayed) {
        return { ...result, reused: true, replayed: false };
      }
      return {
        ...persisted.receipt,
        reused: true,
        replayed: true,
        historical: true
      };
    };
    let supersededExisting = null;
    const existing = mapIntegration(db.prepare(`SELECT * FROM integration_bindings
      WHERE project_id=? AND mission_id=? AND plan_id=? AND scope=?
        AND target_task_id IS ?
        AND state IN (
          'prepared','integrating','completed','pending_verification',
          'checks_failed','conflict','failed','manual'
        )
      ORDER BY generation DESC,created_at DESC LIMIT 1`).get(
      projectId, missionId, context.approvedPlan.id, scope, targetTaskId
    ));
    if (existing) {
      if (existing.inputDigest !== inputSet.digest) {
        throw integrationError(existing.state === 'completed'
          ? 'INTEGRATION_INPUT_STALE' : 'INTEGRATION_ALREADY_ACTIVE',
        '相同 Integration 资源已绑定不同或更新的输入证据', {
          integrationId:existing.id,state:existing.state
        });
      }
      const acceptedState = ['completed','pending_verification'];
      if (acceptedState.includes(existing.state)) {
        if (integrationProofMatches(existing)) {
          const proof = await verifyIntegrationTree(
            existing, inputSet.commits.map(item => item.snapshotId)
          );
          const inputObservation = await assertInputSetCurrent(
            context, inputSet, `integration-reuse-check-${existing.id}`
          );
          return persistSuccessReuse(existing, {
            integrationId:existing.id,
            scope:existing.scope,
            targetTaskId:existing.targetTaskId,
            commit:existing.currentCommit,
            state:existing.state,
            verified:existing.state === 'completed',
            inputDigest:existing.inputDigest,
            evidenceDigest:existing.evidenceDigest,
            mappingCount:proof.mappings.length,
            finalTree:proof.treeOid,
            reused:true
          }, inputObservation);
        }
        supersededExisting = existing;
      }
      const initialOperation = supersededExisting
        ? null
        : operationForExternalCommand({
          projectId, missionId, actor, idempotencyKey,
          operation: 'integration', scope, targetTaskId,
          requestFingerprint
        });
      if (initialOperation?.state === 'committed') {
        return operationReceipt(initialOperation, { historical: true });
      }
      if (!supersededExisting
          && ['integrating','prepared'].includes(existing.state)) {
        let operation = initialOperation;
        if (!operation) {
          assertIntegrationResourceAvailable(existing.id);
          const parameters = {
            projectId,missionId,integrationId:existing.id,
            inputDigest:inputSet.digest,
            checkRequirementDigest: scopedCheckRequirementDigest,
            externalCommand: {
              operation: 'integration',
              scope,
              targetTaskId: targetTaskId ?? null,
              requestFingerprint
            }
          };
          const reservedRecover = worktreeManager.reserveOperation({
            projectId,missionId,kind:'recover',actor,idempotencyKey,
            requestHash:digest({ operation:'resume-integration',parameters }),
            parameters,resourceKey:`integration-resource:${existing.id}`,
            replayBuilder:value=>value.evidence.receipt,
            guard:()=>assertMissionRunning(projectId,missionId)
          });
          if (reservedRecover.replayed) {
            const receipt = reservedRecover.receipt;
            if (receipt?.state === 'conflict') {
              throw integrationError('INTEGRATION_CONFLICT',
                '原恢复请求已确定发生冲突', receipt);
            }
            return { ...receipt,replayed:true };
          }
          operation = reservedRecover.operation;
        }
        if (!['reserved','git_applied'].includes(operation.state)) {
          throw integrationError('INTEGRATION_ALREADY_ACTIVE',
            'Integration 已有不能自动恢复的操作状态', {
              integrationId:existing.id,operationId:operation.id,
              operationState:operation.state
            });
        }
        const managed = worktreeManager.getManagedById(
          existing.workspaceId, projectId, missionId
        );
        const binding = worktreeManager.getBinding(projectId, missionId);
        assertIntegrationResourceAvailable(existing.id);
        const leaseOwner = `${actor}:${randomUUID()}`;
        const lease = worktreeManager.claimOperation(operation.id, leaseOwner);
        retireExpiredIntegrationOperations(existing.id, operation.id);
        if (!managed?.directoryIdentity) {
          const inspected = await createOrVerifyIntegrationWorktree({
            managed, binding, baseCommit:existing.baseCommit, lease
          });
          await finalizeIntegrationWorkspace({
            operation, integration:existing, managed, binding, inspected,
            receiptExtra:{state:'integrating'}, state:'integrating',
            nextOperationState:'git_applied', nextManagedState:'active',
            keepLease:true, lease
          });
        }
        return await continueIntegration({
          operation, lease, integration:existing,
          managed:worktreeManager.getManagedById(
            managed.id, projectId, missionId
          ),
          binding, context, inputSet
        });
      }
      if (['conflict','checks_failed','failed','manual'].includes(existing.state)) {
        if (existing.state !== 'conflict' && initialOperation?.state === 'committed') {
          return { ...initialOperation.evidence.receipt, replayed:true };
        }
        throw integrationError(existing.state === 'conflict'
          ? 'INTEGRATION_CONFLICT' : 'INTEGRATION_ALREADY_ACTIVE',
        '现有 Integration 现场保留，回滚或人工核查前不能新建效果', {
          integrationId:existing.id,state:existing.state,
          errorCode:existing.errorCode
        });
      }
      if (!supersededExisting) {
        const inputObservation = await assertInputSetCurrent(
          context, inputSet, `integration-reuse-fallback-${existing.id}`
        );
        return persistSuccessReuse(existing, {
          integrationId:existing.id,
          scope:existing.scope,
          targetTaskId:existing.targetTaskId,
          commit:existing.currentCommit,
          state:existing.state,
          verified:false,
          inputDigest:existing.inputDigest,
          evidenceDigest:existing.evidenceDigest,
          mappingCount:getMappings(existing.id).length,
          reused:true
        }, inputObservation);
      }
    }
    const maxGeneration = Number(db.prepare(`SELECT COALESCE(MAX(generation),0) n
      FROM integration_bindings WHERE project_id=? AND mission_id=? AND plan_id=?`).get(
      projectId,missionId,context.approvedPlan.id
    ).n);
    const generation = maxGeneration + 1;
    if (!Number.isSafeInteger(generation) || generation > Number.MAX_SAFE_INTEGER) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration generation 已耗尽');
    }
    const parameters = {
      projectId,missionId,planId:context.approvedPlan.id,
      scope,targetTaskId,generation,inputDigest:inputSet.digest,
      requestFingerprint,
      checkRequirementDigest: scopedCheckRequirementDigest,
      revalidatesIntegrationId: supersededExisting?.id ?? null,
      sourceWorkspaceIds:inputSet.inputs.map(input => input.managed.id)
    };
    const requestHash = digest({
      operation:'integration', requestFingerprint, parameters
    });
    const resourceKey = `integration:${context.approvedPlan.id}:${scope}:`
      + `${targetTaskId || 'full'}:g${generation}`;
    const reserved = worktreeManager.reserveOperation({
      projectId,missionId,kind:'integration',actor,idempotencyKey,
      requestHash,parameters,resourceKey,
      replayBuilder: operation => operation.evidence.receipt,
      guard: () => {
        assertMissionRunning(projectId, missionId);
        assertNoActiveCleanupForSources(
          projectId, missionId, parameters.sourceWorkspaceIds
        );
      }
    });
    if (reserved.replayed) {
      const receipt = reserved.receipt;
      if (receipt?.state === 'conflict') {
        throw integrationError('INTEGRATION_CONFLICT',
          '原 Integration 请求已确定发生冲突', receipt);
      }
      return { ...receipt,replayed:true };
    }
    const operation = reserved.operation;
    const leaseOwner = `${actor}:${randomUUID()}`;
    const lease = worktreeManager.claimOperation(operation.id, leaseOwner);
    const integrationId = `intg_${randomUUID().replaceAll('-', '')}`;
    const derived = deriveIntegrationWorkspace(
      context.missionBinding, missionId, integrationId, generation,
      scope, targetTaskId
    );
    let integration = null;
    let managed = null;
    let fullGitEffect = false;
    try {
      ({ integration, managed } = transaction(() => {
        assertMissionRunning(projectId, missionId);
        assertOperationLease(operation.id, lease.owner, lease.generation);
        const now = timeIso(clock);
        if (supersededExisting) {
          const currentSuperseded = getIntegration(
            projectId, missionId, supersededExisting.id
          );
          if (!currentSuperseded
              || currentSuperseded.state !== supersededExisting.state) {
            throw integrationError('INTEGRATION_NOT_READY',
              '待重新验证的 Integration 状态已发生变化');
          }
          const supersededEvidence = {
            ...currentSuperseded.evidence,
            supersededByRevalidation: {
              integrationId,
              generation,
              checkRequirementDigest: scopedCheckRequirementDigest,
              reason: 'CHECK_REQUIREMENTS_CHANGED',
              at: now
            }
          };
          const updatedOld = db.prepare(`UPDATE integration_bindings
            SET state='superseded',evidence_json=?,evidence_digest=?,updated_at=?
            WHERE id=? AND state=?`).run(
            canonicalJson(supersededEvidence),
            evidenceDigest(supersededEvidence),
            now, currentSuperseded.id, currentSuperseded.state
          );
          if (updatedOld.changes !== 1) {
            throw integrationError('INTEGRATION_NOT_READY',
              '旧 Integration 无法原子切换为历史记录');
          }
        }
        const workspaceId = `wt_${randomUUID().replaceAll('-', '')}`;
        db.prepare(`INSERT INTO managed_worktrees (
          id,project_id,mission_id,owner_kind,owner_id,integration_id,
          repository_binding_id,operation_id,resource_key,plan_id,task_id,
          path,path_key,branch,base_commit,baseline_kind,baseline_evidence_json,
          state,created_at,updated_at
        ) VALUES (?,?,?,'integration',?,?,?,?,?,?,?,?,?,?,?,'mission_base','{}',
          'reserved',?,?)`).run(
          workspaceId,projectId,missionId,integrationId,integrationId,
          context.missionBinding.id,operation.id,
          `integration:${integrationId}`,context.approvedPlan.id,targetTaskId,
          derived.workspacePath,derived.workspacePath.toLowerCase(),
          derived.branch,context.missionBinding.baseCommit,now,now
        );
        const initialEvidence = canonicalJson({
          schemaVersion:1,scope,state:'prepared',
          checkRequirementScope: scope,
          checkRequirements: scopedCheckRequirements,
          checkRequirementDigest: scopedCheckRequirementDigest,
          revalidatesIntegrationId: supersededExisting?.id ?? null,
          predecessorProofs: predecessorProofEvidence(inputSet),
          sourceWorkspaceIds:inputSet.inputs.map(input => input.managed.id)
        });
        const initialDigest = hash(initialEvidence);
        db.prepare(`INSERT INTO integration_bindings (
          id,project_id,mission_id,plan_id,scope,target_task_id,workspace_id,
          operation_id,generation,state,base_commit,current_commit,last_success_commit,
          input_digest,evidence_digest,evidence_json,created_by,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,'prepared',?,?,?,?,?,?,?,?,?)`).run(
          integrationId,projectId,missionId,context.approvedPlan.id,scope,
          targetTaskId,workspaceId,operation.id,generation,
          context.missionBinding.baseCommit,context.missionBinding.baseCommit,
          context.missionBinding.baseCommit,inputSet.digest,initialDigest,
          initialEvidence,actor,now,now
        );
        return {
          integration:getIntegration(projectId,missionId,integrationId),
          managed:worktreeManager.getManagedById(workspaceId,projectId,missionId)
        };
      }));
      const inspected = await createOrVerifyIntegrationWorktree({
        managed, binding:context.missionBinding,
        baseCommit:context.missionBinding.baseCommit, lease
      });
      fullGitEffect = true;
      await finalizeIntegrationWorkspace({
        operation,integration,managed,binding:context.missionBinding,inspected,
        receiptExtra:{state:'integrating'},state:'integrating',
        nextOperationState:'git_applied',nextManagedState:'active',
        keepLease:true, lease
      });
      return await continueIntegration({
        operation,lease,integration,managed:
          worktreeManager.getManagedById(managed.id,projectId,missionId),
        binding:context.missionBinding,context,inputSet
      });
    } catch (error) {
      if (fullGitEffect && ['WORKTREE_RECOVERY_REQUIRED'].includes(error?.code)) {
        throw error;
      }
      const current = worktreeManager.getOperationById(operation.id);
      if (current && !['committed','manual'].includes(current.state)) {
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:fullGitEffect ? 'git_applied' : 'failed',
          evidence:{ effect:fullGitEffect ? 'worktree_created' : 'none',
            cause:error?.code || 'INTEGRATION_CREATE_FAILED' },
          errorCode:error?.code || 'INTEGRATION_CREATE_FAILED',
          errorSummary:error?.message || 'Integration Worktree 创建失败',
          nextManagedState:fullGitEffect ? 'reserved' : 'failed'
        });
      }
      if (fullGitEffect) throw error;
      throw error;
    }
  }

  async function continueIntegration({
    operation, lease, integration, managed, binding, context, inputSet
  }) {
    let mainBefore = null;
    try {
      assertMissionRunning(integration.projectId, integration.missionId);
      const checked = await worktreeManager.preflightMission({
        projectId:integration.projectId,
        missionId:integration.missionId,
        phase:'integration'
      });
      assertMissionRunning(integration.projectId, integration.missionId);
      mainBefore = await mainGuard(binding);
      if (!mainBefore.clean) {
        throw integrationError('WORKSPACE_NOT_CLEAN',
          '主工作区在 Integration 开始前不干净');
      }
      const expectedEvidence = {
        bindingId:binding.id,
        baseCommit:binding.baseCommit,
        main:mainBefore.digest
      };
      const update = transaction(() => {
        assertMissionRunning(integration.projectId, integration.missionId);
        assertOperationLease(operation.id, lease.owner, lease.generation);
        const now=timeIso(clock);
        const current = getIntegration(
          integration.projectId, integration.missionId, integration.id
        );
        if (!current) {
          throw integrationError('INTEGRATION_NOT_READY',
            'Integration 在开始前消失');
        }
        const evidence = {
          ...(current.evidence || {}),
          schemaVersion: 1,
          scope: integration.scope,
          state: 'integrating',
          checkRequirementScope: integration.scope,
          checkRequirements: requirementsForScope(integration.scope),
          checkRequirementDigest:
            checkRequirementDigestForScope(integration.scope),
          predecessorProofs: predecessorProofEvidence(inputSet),
          mainStart: mainBefore,
          binding: expectedEvidence
        };
        return db.prepare(`UPDATE integration_bindings SET
          evidence_json=?,evidence_digest=?,updated_at=?
          WHERE id=? AND state IN ('prepared','integrating')`).run(
          canonicalJson(evidence),
          evidenceDigest(evidence),now,integration.id
        );
      });
      if (update.changes !== 1) {
        throw integrationError('INTEGRATION_NOT_READY',
          'Integration 状态在开始前发生变化');
      }
      return await applyIntegrationCommits({
        operation,lease,integration,managed,binding,context,inputSet,mainBefore
      });
    } catch (error) {
      if (error?.code === 'TRUSTED_CHECK_CONFIGURATION_CHANGED'
          && mainBefore) {
        const currentIntegration = getIntegration(
          integration.projectId, integration.missionId, integration.id
        );
        if (currentIntegration?.state === 'integrating') {
          return recordRecheckRequired({
            context, inputSet, integration: currentIntegration,
            managed, mainBefore, operation, lease, error
          });
        }
      }
      const current = worktreeManager.getOperationById(operation.id);
      if (current && !['committed','manual'].includes(current.state)) {
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:error?.code === 'INTEGRATION_CONFLICT'
            ? 'committed' : 'git_applied',
          evidence:{
            failureCode:error?.code,
            integrationId:integration.id,
            ...(isJsonObject(error?.details?.isolatedVerificationWorkspace)
              ? {
                isolatedVerificationWorkspace:
                  error.details.isolatedVerificationWorkspace
              }
              : {})
          },
          errorCode:error?.code || 'INTEGRATION_FAILED',
          errorSummary:error?.message || 'Integration 失败'
        });
      }
      throw error;
    }
  }

  async function prepareFullIntegration(input) {
    if (!isJsonObject(input)
        || Object.keys(input).some(key =>
          !['projectId','missionId','actor','idempotencyKey','planId'].includes(key))) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 命令包含不支持或由调用方伪造的字段', {}, 400);
    }
    const {
      projectId, missionId, actor, idempotencyKey, planId = null
    } = input;
    text(projectId,'projectId',256); text(missionId,'missionId',256);
    text(actor,'actor',256); text(idempotencyKey,'idempotencyKey',256);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'prepare-full-integration'
    });
    const requestFingerprint = integrationRequestFingerprint({
      projectId, missionId, planId, scope: 'full', targetTaskId: null
    });
    const replay = committedIntegrationReplay({
      projectId, missionId, actor, idempotencyKey,
      planId, scope: 'full', targetTaskId: null
    });
    if (replay) return replay;
    assertMissionRunning(projectId, missionId);
    await worktreeManager.preflightMission({
      projectId, missionId, phase: 'integration'
    });
    const context = validateApprovedPlan(projectId,missionId,planId);
    const inputSet = await resolveInputSet(context,context.order);
    return createOrReuseIntegration({
      projectId,missionId,actor,idempotencyKey,scope:'full',
      targetTaskId:null,context,inputSet,requestFingerprint
    });
  }

  async function preparePredecessorBaseline(input) {
    if (!isJsonObject(input)
        || Object.keys(input).some(key =>
          !['projectId','missionId','taskId','actor','idempotencyKey'].includes(key))) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '前驱基线命令包含不支持或受信字段', {}, 400);
    }
    const { projectId, missionId, taskId, actor, idempotencyKey } = input;
    text(projectId,'projectId',256); text(missionId,'missionId',256);
    text(taskId,'taskId',256);
    const owner = text(actor,'actor',256);
    const key = text(idempotencyKey,'idempotencyKey',256);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'prepare-predecessor-baseline'
    });
    const requestFingerprint = integrationRequestFingerprint({
      projectId, missionId, planId: null, scope: 'predecessors', targetTaskId: taskId
    });
    const replay = committedIntegrationReplay({
      projectId, missionId, actor: owner, idempotencyKey: key,
      planId: null, scope: 'predecessors', targetTaskId: taskId
    });
    if (replay) {
      if (!replay.verified || replay.state !== 'completed') {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱 Integration 点尚未通过受信检查，后继不能获得启动资格', {
            integrationId: replay.integrationId, state: replay.state
          });
      }
      return {
        integrationId: replay.integrationId,
        commit: replay.commit,
        evidenceDigest: replay.evidenceDigest,
        inputDigest: replay.inputDigest,
        state: replay.state,
        verified: true,
        mappingCount: replay.mappingCount,
        reused: true,
        replayed: true
      };
    }
    assertMissionRunning(projectId, missionId);
    await worktreeManager.preflightMission({
      projectId, missionId, phase: 'integration_predecessors'
    });
    const context = validateApprovedPlan(projectId,missionId);
    const targetEntry = [...context.tasksByKey.entries()]
      .find(([, value]) => value.id === taskId);
    const task = targetEntry ? context.tasksByKey.get(targetEntry[0]) : null;
    if (!task) throw integrationError('INTEGRATION_INPUT_INVALID',
      '目标 Task 不属于当前批准 Plan');
    const predecessorKeys = transitivePredecessors(context,task.workstreamKey);
    if (!predecessorKeys.length) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '目标 Workstream 没有前驱，不能创建前驱基线');
    }
    const inputSet = await resolveInputSet(context,predecessorKeys);
    const result = await createOrReuseIntegration({
      projectId,missionId,actor:owner,idempotencyKey:key,
      scope:'predecessors',targetTaskId:task.id,context,inputSet,
      requestFingerprint
    });
    if (!result.verified || result.state !== 'completed') {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 点尚未通过受信检查，后继不能获得启动资格', {
          integrationId:result.integrationId,state:result.state
        });
    }
    return {
      integrationId:result.integrationId,
      commit:result.commit,
      evidenceDigest:result.evidenceDigest,
      inputDigest:result.inputDigest,
      state:result.state,
      verified:true,
      mappingCount:result.mappingCount,
      reused:result.reused === true
    };
  }

  async function assertPredecessorBaselineCurrent(input) {
    if (!isJsonObject(input)) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '当前前驱基线校验输入无效');
    }
    const projectId = text(input.projectId, 'projectId', 256);
    const missionId = text(input.missionId, 'missionId', 256);
    const taskId = text(input.taskId, 'taskId', 256);
    const integrationId = text(
      input.integrationId, 'integrationId', 256
    );
    const commit = text(input.commit, 'commit', 128).toLowerCase();
    const evidenceDigest = text(
      input.evidenceDigest, 'evidenceDigest', 128
    );
    if (!HASH_PATTERN.test(commit) || !/^[a-f0-9]{64}$/.test(evidenceDigest)) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '历史前驱基线回执的提交或证据摘要无效');
    }
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'verify-predecessor-baseline-current'
    });
    const context = validateApprovedPlan(projectId, missionId);
    const targetTask = [...context.tasksByKey.values()]
      .find(task => task.id === taskId) || null;
    if (!targetTask) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继 Task 不属于当前批准 Plan');
    }
    const predecessorKeys = transitivePredecessors(
      context, targetTask.workstreamKey
    );
    if (!predecessorKeys.length) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '目标 Task 没有可验证的前驱批准图');
    }
    const inputSet = await resolveInputSet(context, predecessorKeys);
    if (input.inputDigest !== undefined
        && input.inputDigest !== inputSet.digest) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '历史前驱基线回执的输入摘要与当前批准图不一致');
    }
    const proof = await resolveCurrentPredecessorBaseline({
      context,
      targetTaskId: taskId,
      originalIntegrationId: integrationId,
      inputSet,
      expectedOriginalEvidenceDigest: evidenceDigest,
      expectedOriginalCommit: commit
    });
    const latest = mapIntegration(db.prepare(`SELECT * FROM integration_bindings
      WHERE project_id=? AND mission_id=? AND plan_id=? AND scope='predecessors'
        AND target_task_id=?
      ORDER BY generation DESC,created_at DESC LIMIT 1`).get(
      projectId, missionId, context.approvedPlan.id, taskId
    ));
    if (!latest || latest.id !== proof.current.id
        || latest.state !== 'completed'
        || latest.evidenceDigest !== proof.current.evidenceDigest) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '前驱 Integration 当前证明在异步校验后已失效');
    }
    return {
      integrationId: proof.current.id,
      originalIntegrationId: proof.original.id,
      commit: proof.current.currentCommit,
      originalCommit: proof.original.currentCommit,
      evidenceDigest: proof.current.evidenceDigest,
      inputDigest: inputSet.digest,
      state: 'completed',
      verified: true,
      mappingCount: proof.mappingCount,
      reused: proof.reused,
      evidenceLinked: proof.evidenceLinked
    };
  }

  async function assertRunBaselineCurrent({
    projectId: rawProjectId, missionId: rawMissionId, runId: rawRunId,
    stage = 'run'
  }) {
    const projectId = text(rawProjectId, 'projectId', 256);
    const missionId = text(rawMissionId, 'missionId', 256);
    const runId = text(rawRunId, 'runId', 256);
    const stageText = text(stage, 'stage', 128);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId, missionId,
      action: `verify-run-baseline-${stageText}`
    });
    const initialRun = db.prepare(`SELECT id,project_id,mission_id,plan_id,
      task_id,run_type,workspace_mode,attempt,lease_generation,base_commit,
      worktree_path,branch,state
      FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, runId
    );
    if (!initialRun) {
      throw integrationError('RUN_NOT_FOUND', 'Run 不存在', {}, 404);
    }
    if (initialRun.run_type !== 'execution'
        || initialRun.workspace_mode === 'read_only') {
      return { required: false, verified: true };
    }
    const initialManaged = worktreeManager.getManagedByRun(
      projectId, missionId, runId
    );
    if (!initialManaged) {
      throw integrationError('WORKTREE_BINDING_MISSING',
        '后继写 Run 缺少受管 Worktree 绑定');
    }
    const mission = repository.getMission(projectId, missionId);
    if (!mission || mission.state !== 'running') {
      throw integrationError('MISSION_NOT_READY',
        'Mission 不在 running，不能推进后继 Run');
    }
    const dependencies = repository.listMissionTaskDependencies(
      projectId, missionId, initialRun.plan_id
    ).filter(edge => edge.taskId === initialRun.task_id);
    if (!dependencies.length) {
      const missionBinding = worktreeManager.getBinding(projectId, missionId);
      if (initialManaged.baselineKind !== 'mission_base'
          || initialManaged.baselineIntegrationId !== null
          || !missionBinding
          || initialRun.base_commit !== missionBinding.baseCommit) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '无前驱后继 Run 的不可变 base 已偏离冻结 Mission base');
      }
      return {
        required: false,
        verified: true,
        baselineKind: 'mission_base',
        commit: initialRun.base_commit
      };
    }
    const frozen = initialManaged.baselineEvidence || {};
    if (initialManaged.baselineKind !== 'dependency_integration'
        || !initialManaged.baselineIntegrationId
        || frozen.integrationId !== initialManaged.baselineIntegrationId
        || frozen.commit !== initialRun.base_commit
        || initialManaged.baseCommit !== initialRun.base_commit
        || !/^[a-f0-9]{64}$/.test(frozen.evidenceDigest || '')
        || !/^[a-f0-9]{64}$/.test(frozen.sourceDigest || '')) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继 Run 未冻结完整且可追溯的前驱 Integration 基线');
    }
    const context = validateApprovedPlan(
      projectId, missionId, initialRun.plan_id
    );
    const targetTask = [...context.tasksByKey.values()]
      .find(task => task.id === initialRun.task_id) || null;
    if (!targetTask) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继 Run 的目标 Task 不属于当前批准 Plan');
    }
    const predecessorKeys = transitivePredecessors(
      context, targetTask.workstreamKey
    );
    if (!predecessorKeys.length) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继 Run 缺少当前批准图中的传递前驱');
    }
    const inputSet = await resolveInputSet(context, predecessorKeys);
    if (inputSet.digest !== frozen.sourceDigest) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '当前前驱来源、批准图或快照已经偏离后继冻结基线');
    }
    const proof = await resolveCurrentPredecessorBaseline({
      context,
      targetTaskId: initialRun.task_id,
      originalIntegrationId: initialManaged.baselineIntegrationId,
      inputSet,
      expectedOriginalEvidenceDigest: frozen.evidenceDigest,
      expectedOriginalCommit: initialRun.base_commit
    });
    const currentRun = db.prepare(`SELECT attempt,lease_generation,base_commit,
      worktree_path,branch,state
      FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, runId
    );
    const currentManaged = worktreeManager.getManagedByRun(
      projectId, missionId, runId
    );
    const currentLatest = mapIntegration(db.prepare(`SELECT * FROM integration_bindings
      WHERE project_id=? AND mission_id=? AND plan_id=? AND scope='predecessors'
        AND target_task_id=?
      ORDER BY generation DESC,created_at DESC LIMIT 1`).get(
      projectId, missionId, context.approvedPlan.id, initialRun.task_id
    ));
    if (!currentRun
        || currentRun.attempt !== initialRun.attempt
        || currentRun.lease_generation !== initialRun.lease_generation
        || currentRun.base_commit !== initialRun.base_commit
        || currentRun.worktree_path !== initialRun.worktree_path
        || currentRun.branch !== initialRun.branch
        || !currentManaged
        || currentManaged.id !== initialManaged.id
        || currentManaged.baselineKind !== 'dependency_integration'
        || currentManaged.baselineIntegrationId
          !== initialManaged.baselineIntegrationId
        || currentManaged.baselineEvidence?.commit !== initialRun.base_commit
        || currentManaged.baselineEvidence?.sourceDigest !== inputSet.digest
        || !currentLatest
        || currentLatest.id !== proof.current.id
        || currentLatest.state !== 'completed'
        || currentLatest.evidenceDigest !== proof.current.evidenceDigest) {
      throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
        '后继 Run 绑定、代次或有效前驱证明在异步校验后发生变化', {
          stage: stageText
        });
    }
    return {
      required: true,
      verified: true,
      integrationId: proof.current.id,
      originalIntegrationId: proof.original.id,
      commit: proof.current.currentCommit,
      originalCommit: proof.original.currentCommit,
      inputDigest: inputSet.digest,
      evidenceDigest: proof.current.evidenceDigest,
      mappingCount: proof.mappingCount,
      reused: proof.reused,
      evidenceLinked: proof.evidenceLinked,
      stage: stageText
    };
  }

  function resolveCommittedRollbackReuseProof(projectId, missionId, integrationId) {
    const old = getIntegration(projectId, missionId, integrationId);
    if (!old) {
      throw integrationError('INTEGRATION_NOT_READY',
        'Integration 不存在', {}, 404);
    }
    const pointer = old.evidence?.rollback;
    if (!isJsonObject(pointer)
        || typeof pointer.newIntegrationId !== 'string'
        || !pointer.newIntegrationId
        || pointer.preservedWorkspaceId !== old.workspaceId
        || pointer.commit !== old.lastSuccessCommit) {
      throw integrationError('INTEGRATION_NOT_READY',
        '被替代的 Integration 不是可复用的已完成回滚历史', {
          integrationId: old.id,
          state: old.state
        });
    }
    const rollbackRows = db.prepare(`SELECT id FROM worktree_operations
      WHERE project_id=? AND mission_id=? AND operation_kind='rollback'
        AND resource_key=? AND state='committed'
      ORDER BY created_at,id`).all(
      projectId, missionId, `rollback:${old.id}`
    );
    const physicalOperations = rollbackRows
      .map(row => worktreeManager.getOperationById(row.id))
      .filter(operation =>
        operation
        && operation.parameters?.integrationId === old.id
        && !operation.parameters?.logicalOperation
      );
    if (physicalOperations.length !== 1) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '原 Integration 的回滚历史缺少唯一物理操作记录', {
          integrationId: old.id,
          physicalOperationCount: physicalOperations.length
        });
    }
    const physical = physicalOperations[0];
    const receipt = physical.evidence?.receipt;
    if (!isJsonObject(receipt)
        || physical.parameters?.targetCommit !== old.lastSuccessCommit
        || receipt.rollbackOf !== old.id
        || receipt.rollbackOperationId !== physical.id
        || receipt.originalActor !== physical.createdBy
        || receipt.integrationId !== pointer.newIntegrationId
        || typeof receipt.workspaceId !== 'string'
        || !receipt.workspaceId
        || typeof receipt.branch !== 'string'
        || !receipt.branch
        || receipt.oldWorkspacePreserved !== old.workspaceId
        || receipt.commit !== old.lastSuccessCommit
        || receipt.lastSuccessCommit !== old.lastSuccessCommit
        || receipt.inputDigest !== old.inputDigest
        || !HASH_PATTERN.test(receipt.finalTree || '')
        || !Number.isSafeInteger(receipt.mappingCount)
        || receipt.mappingCount < 0) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '原物理回滚回执与 Integration 不可变证据不一致', {
          integrationId: old.id,
          physicalOperationId: physical.id
        });
    }
    const rollback = getIntegration(
      projectId, missionId, receipt.integrationId
    );
    const managed = worktreeManager.getManagedById(
      receipt.workspaceId, projectId, missionId
    );
    if (!rollback
        || rollback.planId !== old.planId
        || rollback.scope !== old.scope
        || rollback.targetTaskId !== old.targetTaskId
        || rollback.baseCommit !== old.baseCommit
        || rollback.inputDigest !== old.inputDigest
        || rollback.evidence?.rollbackOf !== old.id
        || !managed
        || managed.integrationId !== rollback.id
        || managed.branch !== receipt.branch
        || !Array.isArray(rollback.evidence?.retainedProofs)
        || rollback.evidence.retainedProofs.length !== receipt.mappingCount) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '回滚后的 Integration 绑定与物理回滚回执不一致', {
          integrationId: old.id,
          rollbackIntegrationId: receipt.integrationId
        });
    }
    const rollbackMappings = getMappings(rollback.id)
      .slice(0, receipt.mappingCount);
    const oldMappings = getMappings(old.id);
    if (rollbackMappings.length !== receipt.mappingCount) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '回滚 Integration 的保留 mapping 数量不足');
    }
    let expectedParent = old.baseCommit;
    for (let index = 0; index < rollbackMappings.length; index += 1) {
      const mapping = rollbackMappings[index];
      const retained = rollback.evidence.retainedProofs[index];
      const original = oldMappings.find(item =>
        item.id === retained?.sourceMappingId);
      if (!retained
          || retained.originalIntegrationId !== old.id
          || retained.originalGeneration !== old.generation
          || !original
          || original.status !== 'applied'
          || mapping.status !== 'applied'
          || mapping.sequence !== original.sequence
          || mapping.workstreamKey !== original.workstreamKey
          || mapping.taskId !== original.taskId
          || mapping.runId !== original.runId
          || mapping.snapshotId !== original.snapshotId
          || mapping.sourceCommit !== original.sourceCommit
          || mapping.beforeCommit !== expectedParent
          || mapping.integrationCommit !== original.integrationCommit
          || mapping.treeOid !== original.treeOid
          || retained.integrationCommit !== mapping.integrationCommit
          || retained.treeOid !== mapping.treeOid) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          '原物理回滚的保留 mapping 与原 Integration 或回滚目标树不一致', {
            sequence: index
          });
      }
      expectedParent = mapping.integrationCommit;
    }
    const retainedTree = rollbackMappings.at(-1)?.treeOid
      ?? null;
    if ((receipt.mappingCount === 0
          && receipt.commit !== old.baseCommit)
        || (receipt.mappingCount > 0
          && (expectedParent !== receipt.commit
            || retainedTree !== receipt.finalTree))) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        '原物理回滚目标提交、树或保留 mapping 终态不一致', {
          integrationId: old.id,
          physicalOperationId: physical.id
        });
    }
    return { old, physical, receipt, rollback };
  }

  async function rollbackIntegration(input) {
    if (!isJsonObject(input)
        || Object.keys(input).some(key =>
          !['projectId','missionId','integrationId','actor','idempotencyKey']
            .includes(key))) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 回滚命令包含不支持或受信字段', {}, 400);
    }
    const {
      projectId, missionId, integrationId, actor, idempotencyKey
    } = input;
    text(projectId,'projectId',256); text(missionId,'missionId',256);
    text(integrationId,'integrationId',256);
    const owner=text(actor,'actor',256); const key=text(idempotencyKey,'idempotencyKey',256);
    await worktreeManager.assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'rollback-integration'
    });
    const old = getIntegration(projectId,missionId,integrationId);
    if (!old) throw integrationError('INTEGRATION_NOT_READY','Integration 不存在',{},404);
    if (old.state === 'superseded') {
      const proof = resolveCommittedRollbackReuseProof(
        projectId, missionId, old.id
      );
      const physical = proof.physical;
      const physicalReceipt = proof.receipt;
      const externalCommand = {
        operation: 'rollback',
        integrationId: old.id,
        originalOperationId: physical.id,
        originalActor: physical.createdBy,
        reusedBy: owner,
        rollbackIntegrationId: physicalReceipt.integrationId,
        targetCommit: physicalReceipt.commit,
        targetTree: physicalReceipt.finalTree
      };
      const requestFingerprint = digest(externalCommand);
      const parameters = {
        projectId,
        missionId,
        logicalOperation: 'rollback-reuse',
        integrationId: old.id,
        originalOperationId: physical.id,
        originalActor: physical.createdBy,
        reusedBy: owner,
        rollbackIntegrationId: physicalReceipt.integrationId,
        targetCommit: physicalReceipt.commit,
        targetTree: physicalReceipt.finalTree,
        mappingCount: physicalReceipt.mappingCount,
        requestFingerprint,
        externalCommand
      };
      const requestHash = digest({
        operation: 'rollback-reuse',
        requestFingerprint,
        parameters
      });
      const keyedOperation = worktreeManager.getOperationByKey(
        projectId, missionId, null, owner, key
      );
      if (keyedOperation) {
        if (keyedOperation.kind !== 'rollback'
            || keyedOperation.parameters?.integrationId !== old.id) {
          throw integrationError('IDEMPOTENCY_KEY_CONFLICT',
            '相同命令键已用于其他回滚对象或操作类型', {
              existingKind: keyedOperation.kind
            });
        }
        if (keyedOperation.id === physical.id) {
          if (keyedOperation.state !== 'committed') {
            throw integrationError('WORKTREE_RECOVERY_REQUIRED',
              '原物理回滚操作尚未提交，不能复用它构造新效果');
          }
          return { ...physicalReceipt, replayed: true };
        }
        if (keyedOperation.parameters?.logicalOperation !== 'rollback-reuse'
            || keyedOperation.parameters?.originalOperationId !== physical.id
            || keyedOperation.parameters?.rollbackIntegrationId
              !== physicalReceipt.integrationId
            || keyedOperation.parameters?.targetCommit
              !== physicalReceipt.commit
            || keyedOperation.parameters?.targetTree
              !== physicalReceipt.finalTree
            || keyedOperation.requestHash !== requestHash) {
          throw integrationError('IDEMPOTENCY_KEY_CONFLICT',
            '相同命令键已用于其他回滚请求或物理回滚结果', {
              existingKind: keyedOperation.kind
            });
        }
        if (keyedOperation.state === 'committed') {
          const receipt = keyedOperation.evidence?.receipt;
          if (!isJsonObject(receipt)
              || receipt.rollbackOperationId !== physical.id
              || receipt.integrationId !== physicalReceipt.integrationId
              || receipt.rollbackOf !== old.id
              || receipt.commit !== physicalReceipt.commit
              || receipt.lastSuccessCommit
                !== physicalReceipt.lastSuccessCommit
              || receipt.finalTree !== physicalReceipt.finalTree
              || receipt.mappingCount !== physicalReceipt.mappingCount
              || receipt.state !== physicalReceipt.state
              || receipt.originalActor !== physical.createdBy) {
            throw integrationError('WORKTREE_RECOVERY_REQUIRED',
              '已有回滚复用操作缺少与原物理回滚一致的可核查回执');
          }
          return { ...receipt, replayed: true, reused: true };
        }
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          '回滚复用命令存在未提交操作，不能覆盖现场', {
            operationId: keyedOperation.id,
            state: keyedOperation.state
          });
      }
      const receipt = {
        ...physicalReceipt,
        rollbackOperationId: physical.id,
        originalActor: physical.createdBy,
        reused: true
      };
      const assertCurrentProof = () => {
        worktreeManager.assertMissionRepositoryAuthorizationSync({
          projectId,
          missionId,
          action: 'rollback-integration-reuse-commit'
        });
        const current = resolveCommittedRollbackReuseProof(
          projectId, missionId, old.id
        );
        if (current.physical.id !== physical.id
            || current.receipt.integrationId !== physicalReceipt.integrationId
            || current.receipt.commit !== physicalReceipt.commit
            || current.receipt.finalTree !== physicalReceipt.finalTree
            || current.receipt.mappingCount
              !== physicalReceipt.mappingCount) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            '回滚物理证据在复用回执提交前发生变化');
        }
      };
      assertCurrentProof();
      const persisted = worktreeManager.commitReusedOperation({
        projectId,
        missionId,
        runId: null,
        kind: 'rollback',
        actor: owner,
        idempotencyKey: key,
        requestHash,
        parameters,
        receipt,
        guard: assertCurrentProof
      });
      return {
        ...persisted.receipt,
        replayed: persisted.replayed,
        reused: true
      };
    }
    if (!['conflict','checks_failed','failed','manual'].includes(old.state)) {
      throw integrationError('INTEGRATION_NOT_READY',
        '只有失败、冲突或检查未通过的 Integration 才需要回滚', {
          integrationId:old.id,state:old.state
        });
    }
    await worktreeManager.preflightMission({
      projectId, missionId, phase: 'integration_rollback'
    });
    const context = validateApprovedPlan(projectId,missionId,old.planId);
    const targetEntry = old.scope === 'predecessors'
      ? [...context.tasksByKey.entries()].find(([, task]) =>
        task.id === old.targetTaskId)
      : null;
    if (old.scope === 'predecessors' && !targetEntry) {
      throw integrationError('INTEGRATION_INPUT_STALE',
        '回滚目标 Task 已不属于当前批准 Plan');
    }
    const targetKeys = old.scope === 'predecessors'
      ? transitivePredecessors(context, targetEntry[0])
      : context.order;
    const inputSet = await resolveInputSet(context,targetKeys);
    if (inputSet.digest !== old.inputDigest) {
      throw integrationError('INTEGRATION_INPUT_STALE',
        '回滚前前驱或输入证据已变化，不能静默切换基线');
    }
    const oldMappings = getMappings(old.id);
    const retainedMappings = [];
    if (old.lastSuccessCommit !== old.baseCommit) {
      for (const mapping of oldMappings) {
        if (mapping.status !== 'applied' || !mapping.integrationCommit) continue;
        retainedMappings.push(mapping);
        if (mapping.integrationCommit === old.lastSuccessCommit) break;
      }
      if (retainedMappings.at(-1)?.integrationCommit !== old.lastSuccessCommit) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          '最近成功 Integration 提交缺少可证明 mapping，拒绝回滚切换');
      }
    }
    const retainedProofs = [];
    let proofParent = old.baseCommit;
    const inputBySource = new Map(inputSet.commits.map(commit =>
      [commit.oid, commit]));
    for (const mapping of retainedMappings) {
      const source = inputBySource.get(mapping.sourceCommit);
      if (!source || source.sequence !== mapping.sequence
          || source.workstreamKey !== mapping.workstreamKey
          || source.runId !== mapping.runId
          || source.snapshotId !== mapping.snapshotId
          || mapping.beforeCommit !== proofParent
          || !mapping.integrationCommit || !mapping.treeOid) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          '保留 mapping 与当前源提交链或父提交不一致', {
            sequence: mapping.sequence,
            sourceCommit: mapping.sourceCommit
          });
      }
      const commitObject = await inspectCommitObject(
        context.missionBinding.repositoryRealPath,
        mapping.integrationCommit
      );
      if (commitObject.parents.length !== 1
          || commitObject.parents[0] !== mapping.beforeCommit
          || commitObject.tree !== mapping.treeOid) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          '保留 Integration 提交的父链或目标树无法证明', {
            sequence: mapping.sequence,
            integrationCommit: mapping.integrationCommit
          });
      }
      const oldCheckRows = db.prepare(`SELECT * FROM integration_checks
        WHERE integration_id=? AND phase='step' AND commit_oid=?
        ORDER BY sequence,id`).all(old.id, mapping.integrationCommit);
      retainedProofs.push({
        schemaVersion: 1,
        sequence: mapping.sequence,
        sourceMappingId: mapping.id,
        originalIntegrationId: old.id,
        originalGeneration: old.generation,
        workstreamKey: mapping.workstreamKey,
        taskId: mapping.taskId,
        runId: mapping.runId,
        snapshotId: mapping.snapshotId,
        sourceCommit: mapping.sourceCommit,
        beforeCommit: mapping.beforeCommit,
        integrationCommit: mapping.integrationCommit,
        treeOid: mapping.treeOid,
        checks: oldCheckRows.map(row => ({
          checkId: row.id,
          checkKey: row.check_key,
          checkKind: row.check_kind,
          phase: row.phase,
          commitOid: row.commit_oid,
          treeOid: mapping.treeOid,
          status: row.status,
          commandDigest: row.command_digest,
          cwdIsWorkspace: Number(row.cwd_is_workspace) === 1
        }))
      });
      proofParent = mapping.integrationCommit;
    }
    const maxGeneration = Number(db.prepare(`SELECT COALESCE(MAX(generation),0) n
      FROM integration_bindings WHERE project_id=? AND mission_id=? AND plan_id=?`)
      .get(projectId,missionId,old.planId).n);
    const generation = maxGeneration + 1;
    const parameters = {
      projectId,missionId,integrationId:old.id,
      targetCommit:old.lastSuccessCommit,generation,
      sourceWorkspaceIds:inputSet.inputs.map(input => input.managed.id)
    };
    const requestHash=digest({operation:'rollback',parameters});
    const reserved = worktreeManager.reserveOperation({
      projectId,missionId,kind:'rollback',actor:owner,idempotencyKey:key,
      requestHash,parameters,resourceKey:`rollback:${old.id}`,
      replayBuilder:operation=>operation.evidence.receipt,
      guard:()=>{
        worktreeManager.assertMissionRepositoryAuthorizationSync({
          projectId,missionId,action:'rollback-integration-reserve'
        });
        assertNoActiveCleanupForSources(
          projectId,missionId,parameters.sourceWorkspaceIds
        );
      }
    });
    if (reserved.replayed) return {...reserved.receipt,replayed:true};
    const operation=reserved.operation;
    assertIntegrationResourceAvailable(old.id);
    const leaseOwner=`${owner}:${randomUUID()}`;
    const lease=worktreeManager.claimOperation(operation.id,leaseOwner);
    retireExpiredIntegrationOperations(old.id,operation.id);
    const binding=context.missionBinding;
    let managed=worktreeManager.mapManaged(db.prepare(`SELECT * FROM managed_worktrees
      WHERE project_id=? AND mission_id=? AND operation_id=?`).get(
      projectId,missionId,operation.id
    ));
    const newId=managed?.integrationId
      || `intg_${randomUUID().replaceAll('-','')}`;
    let gitCreated=false;
    try {
      if (!managed) {
        const derived=deriveIntegrationWorkspace(
          binding,missionId,newId,generation,old.scope,old.targetTaskId
        );
        managed=transaction(()=>{
          assertOperationLease(operation.id, lease.owner, lease.generation);
          const now=timeIso(clock);
          const id=`wt_${randomUUID().replaceAll('-','')}`;
          db.prepare(`INSERT INTO managed_worktrees (
            id,project_id,mission_id,owner_kind,owner_id,integration_id,
            repository_binding_id,operation_id,resource_key,plan_id,task_id,
            path,path_key,branch,base_commit,baseline_kind,baseline_evidence_json,
            state,created_at,updated_at
          ) VALUES (?,?,?,'rollback',?,?,?,?,?,?,?,?,?,?,?,'mission_base','{}',
            'reserved',?,?)`).run(
            id,projectId,missionId,newId,newId,binding.id,operation.id,
            `rollback:${newId}`,old.planId,old.targetTaskId,
            derived.workspacePath,derived.workspacePath.toLowerCase(),
            derived.branch,old.lastSuccessCommit,now,now
          );
          return worktreeManager.getManagedById(id,projectId,missionId);
        });
      }
      const inspected=await createOrVerifyIntegrationWorktree({
        managed,binding,baseCommit:old.lastSuccessCommit, lease
      });
      gitCreated=true;
      const treeResult=await git.run([
        'rev-parse','--verify',`${old.lastSuccessCommit}^{tree}`
      ],{cwd:binding.repositoryRealPath});
      const tree=treeResult.stdout.toString('utf8').trim().toLowerCase();
      const oldEvidence={
        ...old.evidence,
        rollback:{newIntegrationId:newId,at:timeIso(clock),
          preservedWorkspaceId:old.workspaceId,commit:old.lastSuccessCommit}
      };
      const newEvidence={
        schemaVersion:1,scope:old.scope,state:'integrating',
        rollbackOf:old.id,targetCommit:old.lastSuccessCommit,
        baseCommit:old.baseCommit,inputDigest:inputSet.digest,finalTree:tree,
        predecessorProofs: predecessorProofEvidence(inputSet),
        sourceWorkspaceIds:inputSet.inputs.map(input => input.managed.id),
        checkRequirementScope: old.scope,
        checkRequirements: requirementsForScope(old.scope),
        checkRequirementDigest: checkRequirementDigestForScope(old.scope),
        retainedSourceSequence:retainedMappings.map(mapping=>mapping.sequence),
        retainedProofs
      };
      const result=transaction(()=>{
        assertOperationLease(operation.id, lease.owner, lease.generation);
        const now=timeIso(clock);
        db.prepare(`UPDATE integration_bindings SET state='superseded',
          evidence_json=?,evidence_digest=?,updated_at=?
          WHERE id=? AND state=?`).run(
          canonicalJson(oldEvidence),evidenceDigest(oldEvidence),now,old.id,old.state
        );
        db.prepare(`UPDATE managed_worktrees SET
          directory_dev=?,directory_ino=?,directory_birthtime_ns=?,
          git_admin_path=?,git_admin_dev=?,git_admin_ino=?,git_admin_birthtime_ns=?,
          state='active',updated_at=? WHERE id=? AND state='reserved'`).run(
          inspected.directoryIdentity.dev,inspected.directoryIdentity.ino,
          inspected.directoryIdentity.birthtimeNs,
          inspected.gitAdminPath,inspected.adminIdentity.dev,
          inspected.adminIdentity.ino,inspected.adminIdentity.birthtimeNs,
          now,managed.id
        );
        db.prepare(`INSERT INTO integration_bindings (
          id,project_id,mission_id,plan_id,scope,target_task_id,workspace_id,
          operation_id,generation,state,base_commit,current_commit,last_success_commit,
          input_digest,evidence_digest,evidence_json,created_by,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,'integrating',?,?,?,?,?,?,?,?,?)`).run(
          newId,projectId,missionId,old.planId,old.scope,old.targetTaskId,
          managed.id,operation.id,generation,old.baseCommit,
          old.lastSuccessCommit,old.baseCommit,inputSet.digest,
          evidenceDigest(newEvidence),canonicalJson(newEvidence),owner,now,now
        );
        for (const mapping of retainedMappings) {
          db.prepare(`INSERT INTO integration_commits (
            id,project_id,mission_id,integration_id,sequence,workstream_key,
            task_id,run_id,snapshot_id,source_commit,before_commit,
            integration_commit,tree_oid,status,changed_files_json,
            conflict_paths_json,created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'applied',?,'[]',?)`).run(
            `imap_${randomUUID().replaceAll('-', '')}`,
            mapping.projectId,mapping.missionId,newId,mapping.sequence,
            mapping.workstreamKey,mapping.taskId,mapping.runId,
            mapping.snapshotId,mapping.sourceCommit,mapping.beforeCommit,
            mapping.integrationCommit,mapping.treeOid,
            canonicalJson(mapping.changedFiles),now
          );
        }
        const receipt={
          integrationId:newId,workspaceId:managed.id,branch:managed.branch,
          rollbackOperationId:operation.id,originalActor:owner,
          rollbackOf:old.id,commit:old.lastSuccessCommit,
          lastSuccessCommit:old.lastSuccessCommit,state:'integrating',
          oldWorkspacePreserved:old.workspaceId,inputDigest:inputSet.digest,
          finalTree:tree,mappingCount:retainedMappings.length
        };
        worktreeManager.appendRunEvent({
          projectId,missionId,type:'integration.rolled_back',
          summary:'创建恢复目录并原子切换 Integration 活动指针',
          payload:{
            oldIntegrationId:old.id,newIntegrationId:newId,
            preservedOldWorkspaceId:old.workspaceId,
            restoredCommit:old.lastSuccessCommit,state:'integrating'
          }
        });
        const operationUpdated = db.prepare(`UPDATE worktree_operations
          SET state='committed',evidence_json=?,lease_owner=NULL,
            lease_expires_at=NULL,updated_at=?
          WHERE id=? AND lease_owner=? AND lease_generation=?
            AND state IN ('reserved','git_applied')`).run(
          canonicalJson({receipt}),now,operation.id,lease.owner,lease.generation
        );
        if (operationUpdated.changes !== 1) {
          throw integrationError('WORKTREE_RECOVERY_REQUIRED',
            '回滚提交前操作租约已经变化');
        }
        return receipt;
      });
      return {...result,replayed:false};
    } catch(error){
      if(gitCreated){
        worktreeManager.releaseOperation(operation.id,lease.owner,{
          state:error?.code==='WORKTREE_RECOVERY_REQUIRED'?'git_applied':'failed',
          evidence:{effect:'worktree_created',rollbackOf:old.id},
          errorCode:error?.code||'ROLLBACK_FAILED',
          errorSummary:error?.message||'Integration 回滚失败'
        });
      }else{
        worktreeManager.releaseOperation(operation.id,lease.owner,{
          state:'failed',evidence:{effect:'none',rollbackOf:old.id},
          errorCode:error?.code||'ROLLBACK_FAILED',
          errorSummary:error?.message||'Integration 回滚失败'
        });
      }
      throw error;
    }
  }

  function getStatus({projectId,missionId,integrationId}) {
    worktreeManager.assertMissionRepositoryAuthorizationSync({
      projectId, missionId, action: 'read-integration-status'
    });
    const integration=getIntegration(projectId,missionId,integrationId);
    if(!integration)throw integrationError('INTEGRATION_NOT_READY',
      'Integration 不存在',{},404);
    return {
      ...integration,
      mappings:getMappings(integration.id),
      checks:db.prepare(`SELECT * FROM integration_checks WHERE integration_id=?
        ORDER BY sequence,id`).all(integration.id)
    };
  }

  async function recoverOnStartup() {
    const now = timeIso(clock);
    const rows = db.prepare(`SELECT * FROM worktree_operations
      WHERE operation_kind IN ('integration','rollback')
        AND state IN ('reserved','git_applied')
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at<=?)
      ORDER BY created_at,id`).all(now);
    const recovered = [];
    const blocked = [];
    for (const row of rows) {
      let parameters;
      try { parameters = JSON.parse(row.parameters_json); }
      catch {
        blocked.push({ operationId: row.id, reason: 'PARAMETERS_CORRUPT' });
        continue;
      }
      try {
        let result;
        if (row.operation_kind === 'rollback') {
          result = await rollbackIntegration({
            projectId: row.project_id,
            missionId: row.mission_id,
            integrationId: parameters.integrationId,
            actor: row.created_by,
            idempotencyKey: row.idempotency_key
          });
        } else if (parameters.scope === 'predecessors') {
          result = await preparePredecessorBaseline({
            projectId: row.project_id,
            missionId: row.mission_id,
            taskId: parameters.targetTaskId,
            actor: row.created_by,
            idempotencyKey: row.idempotency_key
          });
        } else {
          result = await prepareFullIntegration({
            projectId: row.project_id,
            missionId: row.mission_id,
            actor: row.created_by,
            idempotencyKey: row.idempotency_key,
            planId: parameters.planId ?? null
          });
        }
        recovered.push({ operationId: row.id, result });
      } catch (error) {
        blocked.push({
          operationId: row.id,
          reason: error?.code || 'INTEGRATION_RECOVERY_FAILED'
        });
      }
    }
    return {
      scanned: rows.length,
      recoveredCount: recovered.length,
      blockedCount: blocked.length,
      recovered,
      blocked
    };
  }

  return Object.freeze({
    validateApprovedPlan,
    transitivePredecessors,
    resolveInputSet: context=>context,
    prepareFullIntegration,
    preparePredecessorBaseline,
    assertPredecessorBaselineCurrent,
    assertRunBaselineCurrent,
    rollbackIntegration,
    getStatus,
    recoverOnStartup
  });
}
