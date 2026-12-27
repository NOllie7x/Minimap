import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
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
  if (values.length < 6) return null;
  return {
    oid: values[0],
    tree: values[1],
    parents: values[2] ? values[2].split(' ').filter(Boolean) : [],
    authorTimestamp: Number(values[3]),
    committerTimestamp: Number(values[4]),
    subject: redactSecrets(values[5]).slice(0, 512),
    body: redactSecrets(values[6] || '')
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
        'Integration 只接受当前校验器产生的 v2.2 批准 Plan 证据');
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
      'show', '-s', '--format=%H%x00%T%x00%P%x00%at%x00%ct%x00%s%x00%b', oid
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
    if (treeOid !== integration.evidence.finalTree) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        'Integration 当前提交树与持久化证据不一致');
    }
    const mappings = getMappings(integration.id);
    if (snapshotIds && (mappings.length !== snapshotIds.length
        || mappings.some((mapping, index) =>
          mapping.status !== 'applied'
          || mapping.snapshotId !== snapshotIds[index]))) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '前驱 Integration 的 commit mapping 不完整');
    }
    return { managed, binding, live, treeOid, mappings };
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
    const snapshotRow = db.prepare(`SELECT * FROM run_snapshots
      WHERE project_id=? AND mission_id=? AND run_id=?
        AND phase='final' AND verification_status='passed'
        AND delivery_state='deliverable'
      ORDER BY created_at DESC,id DESC LIMIT 1`).get(
      context.project.id, context.mission.id, run.id
    );
    if (!snapshotRow) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '必需 Run 缺少通过独立验证的可交付最终快照', {
          workstreamKey, runId: run.id
        });
    }
    const asserted = await worktreeManager.assertDeliverableRun({
      projectId: context.project.id,
      missionId: context.mission.id,
      runId: run.id,
      requireCleanCurrent: true
    });
    if (asserted.snapshotId !== snapshotRow.id) {
      throw integrationError('INTEGRATION_INPUT_INVALID',
        '可交付快照在消费前发生变化');
    }
    const snapshot = worktreeManager.getSnapshot({
      projectId: context.project.id,
      missionId: context.mission.id,
      snapshotId: snapshotRow.id
    });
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
      const expectedBaselineDigest = digest({
        schemaVersion: 1,
        approvedPlanId: context.approvedPlan.id,
        approvedPlanVersion: context.approvedPlan.version,
        approvedPlanHash: context.approvedPlan.planHash,
        approvedOrder: predecessorKeys,
        inputs: predecessorInputs.map(item => item.digestEvidence)
      });
      if (managed.baselineKind !== 'dependency_integration'
          || !managed.baselineIntegrationId) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '后继 Run 缺少受管前驱 Integration 基线', { workstreamKey });
      }
      const baseline = getIntegration(
        context.project.id, context.mission.id, managed.baselineIntegrationId
      );
      if (!baseline || baseline.scope !== 'predecessors'
          || baseline.targetTaskId !== task.id
          || baseline.planId !== context.approvedPlan.id
          || baseline.state !== 'completed'
          || baseline.currentCommit !== snapshot.baseCommit
          || baseline.inputDigest !== expectedBaselineDigest) {
        throw integrationError('DEPENDENCY_BASELINE_REQUIRED',
          '后继 Run 的前驱集成基线不完整、已失效或不属于当前批准图', {
            workstreamKey, baselineIntegrationId: managed.baselineIntegrationId
          });
      }
      await verifyIntegrationTree(
        baseline, predecessorInputs.flatMap(item =>
          item.commits.map(commit => commit.snapshotId))
      );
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
      digestEvidence
    };
    memo.set(workstreamKey, resolved);
    return resolved;
  }

  function manKindsDoNotMatch(managed, expected) {
    return managed.baselineKind !== expected;
  }

  async function resolveInputSet(context, keys) {
    const memo = new Map();
    const inputs = [];
    for (const key of keys) {
      inputs.push(await resolveDeliverable(context, key, memo));
    }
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
    integration, phase, check, commitOid, result
  }) {
    const now = timeIso(clock);
    const commandDigest = digest({
      executable: check.executable,
      args: check.args,
      timeoutMs: check.timeoutMs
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

  function recordNotConfiguredCheck(integration, phase, commitOid) {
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
      digest({ phase, commitOid, configured: 0 }), now
    );
    return id;
  }

  async function executeChecks({ integration, checks, phase, commitOid, workspacePath }) {
    const results = [];
    if (!checks.length) {
      recordNotConfiguredCheck(integration, phase, commitOid);
      return {
        configured: false,
        passed: false,
        results: [{
          key:'trusted-check-registration',
          kind:'test',
          status:'not_configured',
          exitCode:null,
          durationMs:0
        }]
      };
    }
    for (const check of checks) {
      const result = await runTrustedCheck(check, workspacePath);
      transaction(() => {
        const current = getIntegration(
          integration.projectId, integration.missionId, integration.id
        );
        if (!current) throw integrationError('INTEGRATION_NOT_READY',
          'Integration 在检查期间消失');
        recordCheck({ integration: current, phase, check, commitOid, result });
      });
      results.push({
        key: check.key, kind: check.kind, status: result.status,
        exitCode: result.exitCode, durationMs: result.durationMs
      });
    }
    return {
      configured: true,
      passed: results.every(item => item.status === 'passed'),
      results
    };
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

  async function inspectIntegrationWorkspace(managed, binding, expectedHead) {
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
        git.run(['branch', '--show-current'], { cwd: managed.path, allowNonZero: true }),
        git.run(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: managed.path })
      ]);
    const top = await realpath(topResult.stdout.toString('utf8').trim());
    const gitDir = await realpath(gitDirResult.stdout.toString('utf8').trim());
    const common = await realpath(commonResult.stdout.toString('utf8').trim());
    const head = headResult.stdout.toString('utf8').trim().toLowerCase();
    const branch = branchResult.stdout.toString('utf8').trim();
    if (!sameWorktreePath(top, managed.path)
        || !sameWorktreePath(common, binding.gitCommonDir)
        || branch !== managed.branch || head !== expectedHead
        || !sameWorktreePath(gitDir, managed.gitAdminPath || gitDir)) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration Worktree 的 cwd、branch、HEAD 或 Git 管理目录不一致');
    }
    const adminInfo = await stat(gitDir, { bigint: true });
    const adminIdentity = {
      dev: String(adminInfo.dev), ino: String(adminInfo.ino),
      mode: String(adminInfo.mode), birthtimeNs: String(adminInfo.birthtimeNs)
    };
    const listed = await git.run(['worktree', 'list', '--porcelain', '-z'], {
      cwd: binding.repositoryRealPath
    });
    const worktrees = parseWorktreeList(listed.stdout);
    const matching = worktrees.filter(item => sameWorktreePath(item.worktree, managed.path));
    if (matching.length !== 1 || matching[0].branch !== managed.branch
        || matching[0].head !== head) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Git worktree 登记与 Integration 绑定不一致');
    }
    const status = await worktreeManager.inspectStatus(managed.path);
    return {
      directoryIdentity, adminIdentity,
      gitAdminPath: gitDir, head, branch, status
    };
  }

  async function createOrVerifyIntegrationWorktree({
    managed, binding, baseCommit
  }) {
    const branchExists = await git.run([
      'show-ref', '--verify', '--quiet', `refs/heads/${managed.branch}`
    ], { cwd: binding.repositoryRealPath, allowNonZero: true });
    let pathExists = false;
    try { await lstat(managed.path); pathExists = true; } catch { /* absent */ }
    if (pathExists && !managed.directoryIdentity) {
      const listed = await git.run(['worktree', 'list', '--porcelain', '-z'], {
        cwd: binding.repositoryRealPath
      });
      const registered = parseWorktreeList(listed.stdout)
        .some(item => sameWorktreePath(item.worktree, managed.path)
          && item.branch === managed.branch);
      if (!registered) {
        throw integrationError('WORKTREE_PATH_CONFLICT',
          'Integration 路径已存在但并非该分支的受管 Worktree');
      }
    } else if (!pathExists && branchExists.exitCode === 0) {
      throw integrationError('WORKTREE_BRANCH_CONFLICT',
        'Integration branch 已存在但目录缺失');
    } else if (!pathExists) {
      await git.run([
        'worktree', 'add', '-b', managed.branch, managed.path, baseCommit
      ], { cwd: binding.repositoryRealPath, commandTimeoutMs: 30000 });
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
    nextManagedState = 'active', keepLease = false
  }) {
    return transaction(() => {
      const now = timeIso(clock);
      const currentOperation = worktreeManager.getOperationById(operation.id);
      if (currentOperation.state === 'committed') {
        return currentOperation.evidence.receipt;
      }
      const currentManaged = db.prepare('SELECT state FROM managed_worktrees WHERE id=?')
        .get(managed.id);
      if (currentManaged.state === 'reserved') {
        db.prepare(`UPDATE managed_worktrees SET
          directory_dev=?,directory_ino=?,directory_birthtime_ns=?,
          git_admin_path=?,git_admin_dev=?,git_admin_ino=?,git_admin_birthtime_ns=?,
          state='active',updated_at=? WHERE id=?`).run(
          inspected.directoryIdentity.dev, inspected.directoryIdentity.ino,
          inspected.directoryIdentity.birthtimeNs,
          inspected.gitAdminPath, inspected.adminIdentity.dev,
          inspected.adminIdentity.ino, inspected.adminIdentity.birthtimeNs,
          now, managed.id
        );
      }
      if (state && nextManagedState === 'preserved') {
        db.prepare(`UPDATE managed_worktrees SET state='preserved',updated_at=?
          WHERE id=? AND state='active'`).run(now, managed.id);
      }
      if (integration && state) {
        db.prepare(`UPDATE integration_bindings SET state=?,updated_at=?
          WHERE id=? AND state IN ('prepared','integrating')`).run(
          state, now, integration.id
        );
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
        db.prepare(`UPDATE worktree_operations SET state='git_applied',
          evidence_json=?,updated_at=? WHERE id=?`).run(
          canonicalJson({ receipt }), now, operation.id
        );
      } else {
        db.prepare(`UPDATE worktree_operations SET state='git_applied',
          evidence_json=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
          WHERE id=?`).run(canonicalJson({ receipt }), now, operation.id);
      }
      if (nextOperationState === 'committed') {
        db.prepare(`UPDATE worktree_operations SET state='committed',updated_at=?
          WHERE id=?`).run(now, operation.id);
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
    integration, managed, mappingInput, integrationCommit, treeOid
  }) {
    return transaction(() => {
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
      db.prepare(`UPDATE integration_bindings SET current_commit=?,updated_at=?
        WHERE id=? AND current_commit=? AND state='integrating'`).run(
        integrationCommit, now, integration.id, mappingInput.beforeCommit
      );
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
    conflictPaths, mainBefore
  }) {
    return transaction(() => {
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
      db.prepare(`UPDATE integration_bindings SET state='conflict',
        evidence_json=?,evidence_digest=?,error_code='MERGE_CONFLICT',
        error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
        canonicalJson(evidence), evidenceDigest(evidence),
        '真实 Git cherry-pick 冲突；现场保留', now, integration.id
      );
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
    failureCode, failureSummary
  }) {
    return transaction(() => {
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
      db.prepare(`UPDATE integration_bindings SET state='failed',
        evidence_json=?,evidence_digest=?,error_code=?,error_summary=?,updated_at=?
        WHERE id=? AND state='integrating'`).run(
        canonicalJson(evidence), evidenceDigest(evidence), failureCode,
        redactSecrets(failureSummary).slice(0,1024), now, integration.id
      );
      return mapMapping(db.prepare('SELECT * FROM integration_commits WHERE id=?').get(id));
    });
  }

  async function reconcileIntegrationHead({
    context, inputSet, integration, managed, binding
  }) {
    const workspace = await inspectIntegrationWorkspace(
      managed, binding, integration.currentCommit
    ).catch(async error => {
      const listed = await git.run(['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: managed.path
      });
      const head = listed.stdout.toString('utf8').trim().toLowerCase();
      if (head !== integration.currentCommit) {
        return { head, branch: managed.branch, recoveredSeparately:true };
      }
      throw error;
    });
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
    let expectedIndex = 0;
    for (let guard = 0; cursor !== actualHead && guard < 32; guard += 1) {
      const children = await git.run([
        'rev-list', '--reverse', '--ancestry-path',
        actualHead, `^${cursor}`
      ], { cwd: binding.repositoryRealPath });
      const list = children.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
      const next = list[0];
      if (!next) break;
      const shown = await git.run([
        'show', '-s', '--format=%H%x00%T%x00%P%x00%at%x00%ct%x00%s%x00%b', next
      ], { cwd: binding.repositoryRealPath });
      const object = parseGitShow(shown.stdout);
      const trailers = parseIntegrationTrailers(object?.body);
      const commit = expected[expectedIndex];
      if (!object || !commit || object.parents.length !== 1
          || object.parents[0] !== cursor
          || trailers['Minimap-Integration'] !== integration.id
          || trailers['Minimap-Source-Commit'] !== commit.oid
          || trailers['Minimap-Workstream'] !== commit.workstreamKey
          || trailers['Minimap-Run'] !== commit.runId
          || Number(trailers['Minimap-Sequence']) !== commit.sequence) {
        throw integrationError('WORKTREE_RECOVERY_REQUIRED',
          'Integration HEAD 前的提交无法证明属于当前操作，保留待人工核查', {
            integrationId: integration.id, actualHead, expectedSource: commit?.oid ?? null
          });
      }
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
          changedFiles: []
        },
        integrationCommit: next,
        treeOid: object.tree
      });
      recovered.push(mapping);
      cursor = next;
      expectedIndex += 1;
    }
    if (cursor !== actualHead) {
      throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        'Git 已前进但无法完整补记 Integration mapping', {
          integrationId: integration.id, cursor, actualHead
        });
    }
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
      context, inputSet, integration:currentIntegration, managed, binding
    });
    currentIntegration = getIntegration(
      integration.projectId, integration.missionId, integration.id
    );
    const existingMappings = getMappings(currentIntegration.id);
    const applied = new Set(existingMappings
      .filter(item => item.status === 'applied').map(item => item.sourceCommit));
    const checks = [];
    let progress = {
      currentCommit: currentIntegration.currentCommit,
      lastSuccessCommit: currentIntegration.lastSuccessCommit
    };
    for (const source of inputSet.commits) {
      if (applied.has(source.oid)) continue;
      const live = await worktreeManager.inspectExistingManaged(
        worktreeManager.getManagedById(managed.id),
        binding,
        {
          requireClean:true,
          expectedHead:progress.currentCommit,
          expectedBranch:managed.branch,
          purpose:'integration-apply'
        }
      );
      const guardBefore = await mainGuard(binding);
      if (guardBefore.digest !== mainBefore.digest) {
        throw integrationError('WORKTREE_IDENTITY_MISMATCH',
          'Integration 期间用户主工作区发生变化，停止后续步骤');
      }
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
        await worktreeManager.inspectExistingManaged(
          worktreeManager.getManagedById(managed.id),
          binding,
          {
            requireClean:false,
            expectedHead:progress.currentCommit,
            expectedBranch:managed.branch,
            purpose:'post-before-apply-identity'
          }
        );
      }
      const picked = await git.run([
        'cherry-pick', '--no-commit', source.oid
      ], { cwd: managed.path, allowNonZero: true, commandTimeoutMs: 30000 });
      const afterStatus = await worktreeManager.inspectStatus(managed.path);
      if (!picked.ok) {
        const conflicts = afterStatus.entries
          .filter(entry => entry.conflict).map(entry => entry.path);
        if (conflicts.length) {
          await recordConflict({
            context, inputSet, integration:currentIntegration, managed,
            binding, mappingInput, conflictPaths:conflicts, mainBefore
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
          failureSummary:'Git cherry-pick 未产生冲突但未能应用源提交'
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
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'cherry-pick 成功后的索引或工作树状态不符合受控集成条件');
      }
      if (!afterStatus.entries.some(entry => entry.staged)) {
        await git.run(['cherry-pick', '--abort'], {
          cwd:managed.path, allowNonZero:true
        });
        const failureCode = 'EMPTY_OR_UNPROVEN_COMMIT';
        await recordApplyFailure({
          context,inputSet,integration:currentIntegration,managed,mappingInput,
          mainBefore,failureCode,
          failureSummary:'源提交在目标基线上成为空提交，无法证明独立贡献'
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
        await git.run(['cherry-pick', '--abort'], {
          cwd:managed.path, allowNonZero:true
        });
        const failureCode = 'SCOPE_VIOLATION';
        await recordApplyFailure({
          context,inputSet,integration:currentIntegration,managed,mappingInput,
          mainBefore,failureCode,
          failureSummary:'应用后的暂存路径越过 Workstream 或敏感文件约束'
        });
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:'committed',
          evidence:{ receipt:{ integrationId:currentIntegration.id,state:'failed',
            failedSequence:source.sequence,sourceCommit:source.oid,
            failureCode,lastSuccessCommit:progress.lastSuccessCommit } },
          errorCode:failureCode,errorSummary:'Integration 改动范围校验失败'
        });
        return { integrationId:currentIntegration.id,state:'failed',
          failedSequence:source.sequence,sourceCommit:source.oid,
          failureCode,lastSuccessCommit:progress.lastSuccessCommit };
      }
      const treeResult = await git.run(['write-tree'], { cwd:managed.path });
      const treeOid = treeResult.stdout.toString('utf8').trim().toLowerCase();
      if (!HASH_PATTERN.test(treeOid)) {
        throw integrationError('INTEGRATION_INPUT_INVALID', 'Git write-tree 输出无效');
      }
      const sourceObject = await inspectCommitObject(
        binding.repositoryRealPath, source.oid
      );
      const date = Number.isFinite(source.authorTimestamp)
        ? `@${Math.max(0, Math.trunc(source.authorTimestamp))} +0000`
        : '@0 +0000';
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
          GIT_AUTHOR_DATE:date,
          GIT_COMMITTER_NAME:'Minimap Integration',
          GIT_COMMITTER_EMAIL:'integration@minimap.invalid',
          GIT_COMMITTER_DATE:date
        }
      });
      const integrationCommit = commitResult.stdout.toString('utf8').trim().toLowerCase();
      if (!HASH_PATTERN.test(integrationCommit)) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          'commit-tree 没有返回有效提交');
      }
      await git.run([
        'update-ref', '-m', `minimap integration ${currentIntegration.id}`,
        'HEAD', integrationCommit, progress.currentCommit
      ], { cwd:managed.path });
      const cleanAfterCommit = await worktreeManager.inspectStatus(managed.path);
      if (!cleanAfterCommit.clean) {
        throw integrationError('INTEGRATION_INPUT_INVALID',
          '创建 Integration 提交后工作树仍不干净');
      }
      let mapping;
      try {
        mapping = await recordAppliedMapping({
          integration:currentIntegration, managed,
          mappingInput:{ ...mappingInput, changedFiles:parsed.changes },
          integrationCommit, treeOid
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
            integrationCommit
          });
      }
      progress.currentCommit = integrationCommit;
      const guardAfter = await mainGuard(binding);
      if (guardAfter.digest !== mainBefore.digest) {
        throw integrationError('WORKTREE_IDENTITY_MISMATCH',
          'Integration 提交期间用户主工作区发生变化');
      }
      const checkResult = await executeChecks({
        integration:currentIntegration,
        checks:trustedStepChecks,
        phase:'step',
        commitOid:integrationCommit,
        workspacePath:managed.path
      });
      checks.push({ commit:integrationCommit, ...checkResult });
      if (checkResult.configured && !checkResult.passed) {
        const evidence = integrationEvidence({
          context,inputSet,integration:currentIntegration,
          mappings:getMappings(currentIntegration.id),mainBefore,checks,
          state:'checks_failed',
          extra:{ failedCheckCommit:integrationCommit,
            lastSuccessCommit:progress.lastSuccessCommit }
        });
        transaction(() => {
          const now=timeIso(clock);
          db.prepare(`UPDATE integration_bindings SET state='checks_failed',
            evidence_json=?,evidence_digest=?,error_code='INTEGRATION_CHECK_FAILED',
            error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
            canonicalJson(evidence),evidenceDigest(evidence),
            '受信步级检查失败',now,currentIntegration.id
          );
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
      if (checkResult.configured) {
        progress.lastSuccessCommit = integrationCommit;
        transaction(() => {
          const now=timeIso(clock);
          db.prepare(`UPDATE integration_bindings SET last_success_commit=?,updated_at=?
            WHERE id=? AND current_commit=?`).run(
            integrationCommit,now,currentIntegration.id,integrationCommit
          );
        });
      }
      currentIntegration = getIntegration(
        integration.projectId, integration.missionId, integration.id
      );
    }
    const finalCommit = progress.currentCommit;
    const guardFinal = await mainGuard(binding);
    if (guardFinal.digest !== mainBefore.digest) {
      throw integrationError('WORKTREE_IDENTITY_MISMATCH',
        'Integration 结束后用户主工作区发生变化');
    }
    if (currentIntegration.scope === 'predecessors') {
      const stepConfigured = trustedStepChecks.length > 0;
      const finalState = stepConfigured ? 'completed' : 'pending_verification';
      const mappings = getMappings(currentIntegration.id);
      const evidence = integrationEvidence({
        context,inputSet,integration:currentIntegration,mappings,mainBefore,checks,
        state:finalState,extra:{
          lastSuccessCommit:progress.lastSuccessCommit,
          trustedVerification:stepConfigured
        }
      });
      const result = transaction(() => {
        const now=timeIso(clock);
        db.prepare(`UPDATE integration_bindings SET state=?,current_commit=?,
          last_success_commit=?,evidence_json=?,evidence_digest=?,
          error_code=?,error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
          finalState,finalCommit,
          stepConfigured ? finalCommit : progress.lastSuccessCommit,
          canonicalJson(evidence),evidenceDigest(evidence),
          stepConfigured ? null : 'TRUSTED_STEP_CHECK_NOT_CONFIGURED',
          stepConfigured ? null : '缺少受信步级检查，不能授予后继启动资格',
          now,currentIntegration.id
        );
        const receipt = {
          integrationId:currentIntegration.id,
          scope:'predecessors',targetTaskId:currentIntegration.targetTaskId,
          commit:finalCommit,state:finalState,verified:stepConfigured,
          inputDigest:inputSet.digest,
          evidenceDigest:evidenceDigest(evidence),
          mappingCount:mappings.length
        };
        db.prepare(`UPDATE worktree_operations SET state='committed',
          evidence_json=?,error_code=?,error_summary=?,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=?
          WHERE id=? AND lease_owner=?`).run(
          canonicalJson({ receipt }),
          stepConfigured ? null : 'DEPENDENCY_BASELINE_REQUIRED',
          stepConfigured ? null : '前驱基线缺少受信检查',
          now, operation.id, lease.owner
        );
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
    const finalCheckResult = await executeChecks({
      integration:currentIntegration,
      checks:trustedFinalChecks,
      phase:'final',
      commitOid:finalCommit,
      workspacePath:managed.path
    });
    checks.push({ commit:finalCommit, ...finalCheckResult });
    const mappings = getMappings(currentIntegration.id);
    const finalTreeResult = await git.run([
      'rev-parse', '--verify', `${finalCommit}^{tree}`
    ], { cwd:binding.repositoryRealPath });
    const finalTree = finalTreeResult.stdout.toString('utf8').trim().toLowerCase();
    const finalState = finalCheckResult.configured
      ? (finalCheckResult.passed ? 'completed' : 'checks_failed')
      : 'pending_verification';
    const evidence = integrationEvidence({
      context,inputSet,integration:currentIntegration,mappings,mainBefore,checks,
      state:finalState,extra:{
        finalTree,
        finalChecksConfigured:finalCheckResult.configured,
        finalChecksPassed:finalCheckResult.passed
      }
    });
    const receipt = transaction(() => {
      const now=timeIso(clock);
      db.prepare(`UPDATE integration_bindings SET state=?,current_commit=?,
        last_success_commit=?,evidence_json=?,evidence_digest=?,
        error_code=?,error_summary=?,updated_at=? WHERE id=? AND state='integrating'`).run(
        finalState,finalCommit,
        finalState === 'completed' ? finalCommit : progress.lastSuccessCommit,
        canonicalJson(evidence),evidenceDigest(evidence),
        finalState === 'completed' ? null
          : finalState === 'pending_verification'
            ? 'FINAL_CHECKS_NOT_CONFIGURED' : 'INTEGRATION_CHECK_FAILED',
        finalState === 'completed' ? null
          : finalState === 'pending_verification'
            ? 'Git 集成成功，但缺少受信最终检查，保持待验证'
            : '受信最终检查失败',
        now,currentIntegration.id
      );
      const value = {
        integrationId:currentIntegration.id,
        scope:'full',commit:finalCommit,state:finalState,
        verified:finalState === 'completed',
        inputDigest:inputSet.digest,
        evidenceDigest:evidenceDigest(evidence),
        mappingCount:mappings.length,finalTree,
        checkedCommit:finalCommit,
        checks:finalCheckResult.results
      };
      db.prepare(`UPDATE worktree_operations SET state='committed',
        evidence_json=?,error_code=?,error_summary=?,
        lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE id=? AND lease_owner=?`).run(
        canonicalJson({ receipt:value }),
        finalState === 'completed' ? null : 'INTEGRATION_CHECK_PENDING',
        finalState === 'completed' ? null : 'Integration 保留待验证状态',
        now, operation.id, lease.owner
      );
      return value;
    });
    return receipt;
  }

  async function createOrReuseIntegration({
    projectId, missionId, actor, idempotencyKey, scope, targetTaskId,
    context, inputSet
  }) {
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
      const acceptedState = scope === 'predecessors'
        ? ['completed'] : ['completed','pending_verification']
      if (acceptedState.includes(existing.state)) {
        const proof = await verifyIntegrationTree(
          existing, inputSet.commits.map(item => item.snapshotId)
        );
        return {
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
        };
      }
      const initialOperation = worktreeManager.getOperationByKey(
        projectId,missionId,'integration',actor,idempotencyKey
      );
      if (initialOperation?.state === 'committed') {
        const receipt = initialOperation.evidence.receipt;
        if (receipt?.state === 'conflict') {
          throw integrationError('INTEGRATION_CONFLICT',
            '原 Integration 请求已确定发生冲突', receipt);
        }
        return { ...receipt, replayed:true };
      }
      if (['integrating','prepared'].includes(existing.state)) {
        let operation = initialOperation;
        if (!operation) {
          if (existing.state === 'prepared') {
            throw integrationError('INTEGRATION_ALREADY_ACTIVE',
              'Integration 正在由另一调用方准备，不能并发创建第二个效果', {
                integrationId: existing.id,
                state: existing.state
              });
          }
          const parameters = {
            projectId,missionId,integrationId:existing.id,
            inputDigest:inputSet.digest
          };
          const reservedRecover = worktreeManager.reserveOperation({
            projectId,missionId,kind:'recover',actor,idempotencyKey,
            requestHash:digest({ operation:'resume-integration',parameters }),
            parameters,resourceKey:null,
            replayBuilder:value=>value.evidence.receipt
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
        const leaseOwner = `${actor}:${randomUUID()}`;
        const lease = worktreeManager.claimOperation(operation.id, leaseOwner);
        if (!managed?.directoryIdentity) {
          const inspected = await createOrVerifyIntegrationWorktree({
            managed, binding, baseCommit:existing.baseCommit
          });
          await finalizeIntegrationWorkspace({
            operation, integration:existing, managed, binding, inspected,
            receiptExtra:{state:'integrating'}, state:'integrating',
            nextOperationState:'git_applied', nextManagedState:'active',
            keepLease:true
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
      return {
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
      };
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
      scope,targetTaskId,generation,inputDigest:inputSet.digest
    };
    const requestHash = digest({ operation:'integration', parameters });
    const resourceKey = `integration:${context.approvedPlan.id}:${scope}:`
      + `${targetTaskId || 'full'}:g${generation}`;
    const reserved = worktreeManager.reserveOperation({
      projectId,missionId,kind:'integration',actor,idempotencyKey,
      requestHash,parameters,resourceKey,
      replayBuilder: operation => operation.evidence.receipt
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
        const now = timeIso(clock);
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
        const initialEvidence = JSON.stringify({
          schemaVersion:1,scope,state:'prepared'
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
        baseCommit:context.missionBinding.baseCommit
      });
      fullGitEffect = true;
      await finalizeIntegrationWorkspace({
        operation,integration,managed,binding:context.missionBinding,inspected,
        receiptExtra:{state:'integrating'},state:'integrating',
        nextOperationState:'git_applied',nextManagedState:'active',
        keepLease:true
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
    try {
      const checked = await worktreeManager.preflightMission({
        projectId:integration.projectId,
        missionId:integration.missionId,
        phase:'integration'
      });
      const mainBefore = await mainGuard(binding);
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
        const now=timeIso(clock);
        return db.prepare(`UPDATE integration_bindings SET
          evidence_json=?,evidence_digest=?,updated_at=?
          WHERE id=? AND state IN ('prepared','integrating')`).run(
          canonicalJson({ schemaVersion:1,scope:integration.scope,
            state:'integrating',mainStart:mainBefore,
            binding:expectedEvidence }),
          digest(expectedEvidence),now,integration.id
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
      const current = worktreeManager.getOperationById(operation.id);
      if (current && !['committed','manual'].includes(current.state)) {
        worktreeManager.releaseOperation(operation.id, lease.owner, {
          state:error?.code === 'INTEGRATION_CONFLICT'
            ? 'committed' : error?.code === 'WORKTREE_RECOVERY_REQUIRED'
              ? 'git_applied' : 'failed',
          evidence:{ failureCode:error?.code,
            integrationId:integration.id },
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
    const context = validateApprovedPlan(projectId,missionId,planId);
    const inputSet = await resolveInputSet(context,context.order);
    return createOrReuseIntegration({
      projectId,missionId,actor,idempotencyKey,scope:'full',
      targetTaskId:null,context,inputSet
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
      scope:'predecessors',targetTaskId:task.id,context,inputSet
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
    const old = getIntegration(projectId,missionId,integrationId);
    if (!old) throw integrationError('INTEGRATION_NOT_READY','Integration 不存在',{},404);
    if (old.state === 'superseded') {
      const rollbackId = old.evidence?.rollback?.newIntegrationId;
      const existing = rollbackId
        ? getIntegration(projectId,missionId,rollbackId) : null;
      if (!existing) throw integrationError('WORKTREE_RECOVERY_REQUIRED',
        'Integration 已标记回滚但缺少活动指针');
      const managed = worktreeManager.getManagedById(
        existing.workspaceId,projectId,missionId
      );
      return {
        integrationId:existing.id,workspaceId:existing.workspaceId,
        branch:managed?.branch ?? null,commit:existing.currentCommit,
        lastSuccessCommit:existing.lastSuccessCommit,state:existing.state,
        rollbackOf:old.id,reused:true
      };
    }
    if (!['conflict','checks_failed','failed','manual'].includes(old.state)) {
      throw integrationError('INTEGRATION_NOT_READY',
        '只有失败、冲突或检查未通过的 Integration 才需要回滚', {
          integrationId:old.id,state:old.state
        });
    }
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
    const maxGeneration = Number(db.prepare(`SELECT COALESCE(MAX(generation),0) n
      FROM integration_bindings WHERE project_id=? AND mission_id=? AND plan_id=?`)
      .get(projectId,missionId,old.planId).n);
    const generation = maxGeneration + 1;
    const parameters = {
      projectId,missionId,integrationId:old.id,
      targetCommit:old.lastSuccessCommit,generation
    };
    const requestHash=digest({operation:'rollback',parameters});
    const reserved = worktreeManager.reserveOperation({
      projectId,missionId,kind:'rollback',actor:owner,idempotencyKey:key,
      requestHash,parameters,resourceKey:`rollback:${old.id}`,
      replayBuilder:operation=>operation.evidence.receipt
    });
    if (reserved.replayed) return {...reserved.receipt,replayed:true};
    const operation=reserved.operation;
    const leaseOwner=`${owner}:${randomUUID()}`;
    const lease=worktreeManager.claimOperation(operation.id,leaseOwner);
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
        managed,binding,baseCommit:old.lastSuccessCommit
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
        retainedSourceSequence:retainedMappings.map(mapping=>mapping.sequence)
      };
      const result=transaction(()=>{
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
          old.lastSuccessCommit,old.lastSuccessCommit,inputSet.digest,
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
          rollbackOf:old.id,commit:old.lastSuccessCommit,
          lastSuccessCommit:old.lastSuccessCommit,state:'integrating',
          oldWorkspacePreserved:old.workspaceId,inputDigest:inputSet.digest,
          finalTree:tree,mappingCount:retainedMappings.length
        };
        db.prepare(`UPDATE worktree_operations SET state='git_applied',
          evidence_json=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
          WHERE id=?`).run(canonicalJson({receipt}),now,operation.id);
        worktreeManager.appendRunEvent({
          projectId,missionId,type:'integration.rolled_back',
          summary:'创建恢复目录并原子切换 Integration 活动指针',
          payload:{
            oldIntegrationId:old.id,newIntegrationId:newId,
            preservedOldWorkspaceId:old.workspaceId,
            restoredCommit:old.lastSuccessCommit,state:'integrating'
          }
        });
        db.prepare(`UPDATE worktree_operations SET state='committed',updated_at=?
          WHERE id=?`).run(now,operation.id);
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
    rollbackIntegration,
    getStatus,
    recoverOnStartup
  });
}
