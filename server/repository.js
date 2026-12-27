// Entity-level incremental persistence for the existing data model.
//
// Design contract:
// - SQLite is the durable source of truth; the in-memory `state` object is the
//   runtime read model.
// - Every business mutation registers explicit INSERT / UPDATE / DELETE
//   operations in a UnitOfWork and commits them in a single BEGIN IMMEDIATE
//   transaction. No INSERT OR REPLACE and no full-table rewrite.
// - The in-memory mutation and UnitOfWork.run() must happen synchronously (no
//   await between them), so the single-threaded server never exposes an
//   uncommitted state to another request. On failure the caller reloads the
//   in-memory state from the database.

import { createHash, randomUUID } from 'node:crypto';
import { createExecutionRepository } from './execution-repository.js';
import { runtimeMatrix, snapshotForRun } from './runtime-catalog.js';
import {
  canonicalJson,
  hashMissionPlan,
  hashProjectCharter,
  isJsonObject,
  isValidCredentialReference,
  normalizeProfileConfig,
  validateProfileConfig
} from './mission-domain.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(value, label) {
  const identifier = String(value);
  if (!IDENTIFIER.test(identifier)) {
    throw new Error(`Invalid SQL identifier for ${label}: ${identifier}`);
  }
  return identifier;
}

export class UnitOfWork {
  #db;
  #ops = [];
  #guards = [];
  #phase = 'collecting';
  #inTransaction = false;

  constructor(db) {
    this.#db = db;
  }

  get pendingCount() {
    return this.#ops.length;
  }

  guard(handler) {
    if (this.#phase !== 'collecting') throw new Error('UnitOfWork has already been executed');
    if (typeof handler !== 'function') throw new TypeError('UnitOfWork guard must be a function');
    this.#guards.push(handler);
    return this;
  }

  add(sql, values = [], options = {}) {
    if (this.#phase !== 'collecting' && this.#phase !== 'guards') {
      throw new Error('UnitOfWork operations can only be added before execution');
    }
    this.#ops.push({ sql, values, ...options });
    return this;
  }

  insert(table, columns, values) {
    const safeTable = assertIdentifier(table, 'table');
    const safeColumns = columns.map((column) => assertIdentifier(column, 'column'));
    const placeholders = safeColumns.map(() => '?').join(', ');
    return this.add(
      `INSERT INTO ${safeTable} (${safeColumns.join(', ')}) VALUES (${placeholders})`,
      values
    );
  }

  update(table, assignments, where, values) {
    const safeTable = assertIdentifier(table, 'table');
    const safeAssignments = assignments.map((column) => `${assertIdentifier(column, 'column')} = ?`);
    return this.add(
      `UPDATE ${safeTable} SET ${safeAssignments.join(', ')} WHERE ${where}`,
      values
    );
  }

  delete(table, where, values) {
    const safeTable = assertIdentifier(table, 'table');
    return this.add(`DELETE FROM ${safeTable} WHERE ${where}`, values);
  }

  run() {
    if (this.#phase !== 'collecting') throw new Error('UnitOfWork has already been executed');
    this.#phase = 'starting';
    try {
      this.#db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      this.#phase = 'done';
      throw error;
    }
    this.#inTransaction = true;
    this.#phase = 'guards';
    try {
      for (const guard of this.#guards) {
        const result = guard(this.#db);
        if (result !== undefined && result !== null) {
          this.#inTransaction = false;
          this.#db.exec('ROLLBACK');
          this.#phase = 'done';
          return { committed: false, value: result };
        }
      }
      this.#phase = 'ops';
      for (const op of this.#ops) {
        const result = this.#db.prepare(op.sql).run(...op.values);
        if (op.assertChanges !== undefined && result.changes !== op.assertChanges) {
          throw op.assertError
            ? op.assertError()
            : new Error(`expected ${op.assertChanges} row change(s), got ${result.changes}`);
        }
      }
      this.#db.exec('COMMIT');
      this.#inTransaction = false;
      this.#phase = 'done';
      return { committed: true };
    } catch (error) {
      if (this.#inTransaction) {
        this.#inTransaction = false;
        try {
          this.#db.exec('ROLLBACK');
        } catch {
          // Preserve the original error.
        }
      }
      this.#phase = 'done';
      throw error;
    }
  }
}

function nullable(value) {
  return value === undefined ? null : value;
}

function leaseConflictError(ticket, message = '当前主体未持有有效租约') {
  return Object.assign(new Error(message), {
    status: 409,
    code: 'LEASE_NOT_HELD',
    details: { ticket }
  });
}

const MAX_LEASE_GENERATION = Number.MAX_SAFE_INTEGER;

function leaseGenerationValue(value) {
  const generation = value === undefined || value === null ? 0 : value;
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw Object.assign(new Error('lease_generation 必须是非负安全整数'), {
      status: 400,
      code: 'INVALID_LEASE'
    });
  }
  return generation;
}

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const PLAN_HASH_PATTERN = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_PLAN_BYTES = 512 * 1024;
const PROFILE_STATUSES = new Set(['active', 'disabled', 'archived']);
const PROFILE_UPDATE_FIELDS = new Set([
  'role',
  'provider',
  'executorType',
  'model',
  'reasoningLevel',
  'capabilities',
  'permissionScope',
  'budget',
  'credentialRef'
]);
const MISSION_DRAFT_UPDATE_FIELDS = new Set([
  'goal',
  'workspaceRoot',
  'baseCommit',
  'leadAgentId',
  'concurrencyLimit',
  'budget'
]);
const MISSION_STATES = new Set([
  'draft',
  'planning',
  'awaiting_plan_approval',
  'running',
  'blocked',
  'synthesizing',
  'awaiting_review',
  'completed',
  'failed',
  'cancelled',
  'rejected'
]);
const PLAN_STATUSES = new Set(['draft', 'valid', 'invalid', 'approved', 'rejected', 'superseded']);
const GENERIC_DECISION_TYPES = new Set([
  'run_recovery',
  'clarification',
  'scope_conflict',
  'budget_override',
  'permission_approval',
  'synthesis_exception',
  'final_acceptance'
]);
const ALL_DECISION_TYPES = new Set(['plan_approval', ...GENERIC_DECISION_TYPES]);
const DECISION_STATUSES = new Set(['pending', 'approved', 'rejected', 'expired', 'cancelled']);
const RESOLUTION_OUTCOMES = new Set(['approved', 'rejected', 'cancelled', 'expired']);
const RISK_LEVELS = new Set(['low', 'medium', 'high', 'critical']);

function repositoryError(status, code, message, details = {}) {
  return Object.assign(new Error(message), { status, code, details });
}

function invalidArgument(code, message, details = {}) {
  return repositoryError(400, code, message, details);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function requireInputObject(value, label = 'input') {
  if (!isJsonObject(value)) throw invalidArgument('INVALID_ARGUMENT', `${label} 必须是对象`);
  return value;
}

function requireNonEmptyString(value, label, code = 'INVALID_ARGUMENT') {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalidArgument(code, `${label} 必须是非空字符串`);
  }
  return value;
}

function optionalNonEmptyString(value, label, code = 'INVALID_ARGUMENT') {
  if (value === null || value === undefined) return null;
  return requireNonEmptyString(value, label, code);
}

function requireSafePositiveInteger(value, label, code = 'INVALID_ARGUMENT') {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalidArgument(code, `${label} 必须是正安全整数`);
  }
  return value;
}

function requireExplicitVersionExpectation(input, key, code) {
  if (!hasOwn(input, key)) {
    throw invalidArgument(code, `${key} 必须显式提供；无当前版本时使用 null`);
  }
  const value = input[key];
  if (value !== null && (!Number.isSafeInteger(value) || value < 1)) {
    throw invalidArgument(code, `${key} 必须是 null 或正安全整数`);
  }
  return value;
}

function requireExplicitNullableId(input, key, code) {
  if (!hasOwn(input, key)) {
    throw invalidArgument(code, `${key} 必须显式提供；无当前值时使用 null`);
  }
  const value = input[key];
  if (value !== null) requireNonEmptyString(value, key, code);
  return value;
}

function normalizeTimestamp(value, label, code = 'INVALID_TIMESTAMP') {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw invalidArgument(code, `${label} 必须是带时区的 ISO-8601 时间`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw invalidArgument(code, `${label} 不是有效时间`);
  return new Date(parsed).toISOString();
}

function normalizeOptionalTimestamp(value, label, code = 'INVALID_TIMESTAMP') {
  if (value === null || value === undefined) return null;
  return normalizeTimestamp(value, label, code);
}

function normalizeJsonObjectInput(value, label, code) {
  if (!isJsonObject(value)) throw invalidArgument(code, `${label} 必须是 JSON 对象`);
  try {
    return JSON.parse(canonicalJson(value));
  } catch (error) {
    throw invalidArgument(code, `${label} 不是合法 JSON：${error.message}`);
  }
}

function normalizeJsonArrayInput(value, label, code) {
  if (!Array.isArray(value)) throw invalidArgument(code, `${label} 必须是 JSON 数组`);
  try {
    return JSON.parse(canonicalJson(value));
  } catch (error) {
    throw invalidArgument(code, `${label} 不是合法 JSON：${error.message}`);
  }
}

function canonicalJsonInput(value, label, code) {
  try {
    return canonicalJson(value);
  } catch (error) {
    throw invalidArgument(code, `${label} 不是合法 JSON：${error.message}`);
  }
}

function requirePlanHash(value, label, code = 'INVALID_PLAN_HASH') {
  if (typeof value !== 'string' || !PLAN_HASH_PATTERN.test(value)) {
    throw invalidArgument(code, `${label} 必须是 64 位小写十六进制 SHA-256`);
  }
  return value;
}

function generatedId(prefix, suppliedId) {
  if (suppliedId === undefined) return `${prefix}_${randomUUID().replaceAll('-', '')}`;
  return requireNonEmptyString(suppliedId, 'id');
}

function parseStoredJsonObject(value, label, code) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw repositoryError(500, code, `${label} 包含无效 JSON`);
  }
  if (!isJsonObject(parsed)) throw repositoryError(500, code, `${label} 不是 JSON 对象`);
  return parsed;
}

function parseStoredJsonArray(value, label, code) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw repositoryError(500, code, `${label} 包含无效 JSON`);
  }
  if (!Array.isArray(parsed)) throw repositoryError(500, code, `${label} 不是 JSON 数组`);
  return parsed;
}

function mapProjectCharterRow(row) {
  const charter = parseStoredJsonObject(row.charter_json, 'project_charters.charter_json', 'CHARTER_INTEGRITY_ERROR');
  let computed;
  try {
    computed = hashProjectCharter({ schema_version: row.schema_version, charter });
  } catch (error) {
    throw repositoryError(500, 'CHARTER_INTEGRITY_ERROR', `Charter 内容无法规范化：${error.message}`);
  }
  if (computed !== row.charter_hash) {
    throw repositoryError(500, 'CHARTER_HASH_MISMATCH', 'Charter 内容与存储 Hash 不一致', {
      charter_id: row.id,
      expected_hash: row.charter_hash,
      computed_hash: computed
    });
  }
  return {
    id: row.id,
    projectId: row.project_id,
    version: Number(row.version),
    schemaVersion: Number(row.schema_version),
    charter,
    charterHash: row.charter_hash,
    createdBy: row.created_by,
    createdAt: row.created_at
  };
}

function mapAgentProfileRow(row) {
  const capabilities = parseStoredJsonObject(row.capabilities_json, 'agent_profiles.capabilities_json', 'AGENT_PROFILE_INTEGRITY_ERROR');
  const permissionScope = parseStoredJsonObject(row.permission_scope_json, 'agent_profiles.permission_scope_json', 'AGENT_PROFILE_INTEGRITY_ERROR');
  const budget = parseStoredJsonObject(row.budget_json, 'agent_profiles.budget_json', 'AGENT_PROFILE_INTEGRITY_ERROR');
  if (row.credential_ref !== null && !isValidCredentialReference(row.credential_ref)) {
    throw repositoryError(500, 'AGENT_PROFILE_INTEGRITY_ERROR', 'Agent Profile 包含非法凭证引用');
  }
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    role: row.role,
    provider: row.provider,
    executorType: row.executor_type,
    model: row.model,
    reasoningLevel: row.reasoning_level ?? null,
    capabilities,
    permissionScope,
    budget,
    credentialRef: row.credential_ref ?? null,
    version: Number(row.version),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMissionRow(row) {
  const budget = parseStoredJsonObject(row.budget_json, 'missions.budget_json', 'MISSION_INTEGRITY_ERROR');
  return {
    id: row.id,
    projectId: row.project_id,
    charterVersion: Number(row.charter_version),
    goal: row.goal,
    state: row.state,
    workspaceRoot: row.workspace_root,
    baseCommit: row.base_commit ?? null,
    leadAgentId: row.lead_agent_id ?? null,
    concurrencyLimit: Number(row.concurrency_limit),
    budget,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null
  };
}

function validateStoredValidationResult(row, planHash, validationResult) {
  if (row.status === 'draft') {
    if (validationResult !== null || row.validated_at !== null) {
      throw repositoryError(500, 'PLAN_VALIDATION_INTEGRITY_ERROR', 'Draft Plan 不应包含验证历史');
    }
    return;
  }
  if (validationResult === null || row.validated_at === null) {
    throw repositoryError(500, 'PLAN_VALIDATION_INTEGRITY_ERROR', '非 Draft Plan 缺少验证记录');
  }
  if (
    validationResult.plan_id !== row.id
    || validationResult.plan_hash !== planHash
    || validationResult.plan_hash !== row.plan_hash
    || Number(validationResult.schema_version) !== Number(row.schema_version)
    || typeof validationResult.validator_version !== 'string'
    || !validationResult.validator_version.trim()
    || validationResult.validated_at !== row.validated_at
    || !Array.isArray(validationResult.errors)
    || !Array.isArray(validationResult.warnings)
  ) {
    throw repositoryError(500, 'PLAN_VALIDATION_INTEGRITY_ERROR', 'Plan 验证记录与当前内容绑定不一致');
  }
  const expectedOutcome = row.status === 'invalid' ? 'invalid' : 'valid';
  if (
    validationResult.outcome !== expectedOutcome
    || (expectedOutcome === 'valid' && validationResult.errors.length !== 0)
    || (expectedOutcome === 'invalid' && validationResult.errors.length === 0)
  ) {
    throw repositoryError(500, 'PLAN_VALIDATION_INTEGRITY_ERROR', 'Plan 状态与验证结果不一致');
  }
}

function mapMissionPlanRow(row) {
  const plan = parseStoredJsonObject(row.plan_json, 'mission_plans.plan_json', 'PLAN_INTEGRITY_ERROR');
  let computedHash;
  try {
    computedHash = hashMissionPlan({ schema_version: row.schema_version, plan });
  } catch (error) {
    throw repositoryError(500, 'PLAN_INTEGRITY_ERROR', `Plan 内容无法规范化：${error.message}`);
  }
  if (computedHash !== row.plan_hash) {
    throw repositoryError(500, 'PLAN_HASH_MISMATCH', 'Plan 内容与存储 Hash 不一致', {
      plan_id: row.id,
      expected_hash: row.plan_hash,
      computed_hash: computedHash
    });
  }
  const validationResult = row.validation_result_json === null
    ? null
    : parseStoredJsonObject(row.validation_result_json, 'mission_plans.validation_result_json', 'PLAN_VALIDATION_INTEGRITY_ERROR');
  validateStoredValidationResult(row, computedHash, validationResult);
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id,
    version: Number(row.version),
    schemaVersion: Number(row.schema_version),
    plan,
    planHash: row.plan_hash,
    status: row.status,
    validationResult,
    validatedAt: row.validated_at ?? null,
    approvalDecisionId: row.approval_decision_id ?? null,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    supersededAt: row.superseded_at ?? null
  };
}

function mapHumanDecisionRow(row) {
  const rawContext = parseStoredJsonObject(row.context_json, 'human_decisions.context_json', 'DECISION_INTEGRITY_ERROR');
  const options = parseStoredJsonArray(row.options_json, 'human_decisions.options_json', 'DECISION_INTEGRITY_ERROR');
  const resolution = row.resolution_json === null
    ? null
    : parseStoredJsonObject(row.resolution_json, 'human_decisions.resolution_json', 'DECISION_INTEGRITY_ERROR');
  let context = rawContext;
  let planBinding = null;
  if (row.type === 'plan_approval') {
    if (!isJsonObject(rawContext.context) || !isJsonObject(rawContext.planBinding)) {
      throw repositoryError(500, 'DECISION_INTEGRITY_ERROR', 'Plan Approval Decision 缺少 Plan 绑定信息');
    }
    const binding = rawContext.planBinding;
    if (
      typeof binding.projectId !== 'string' || !binding.projectId.trim()
      || typeof binding.missionId !== 'string' || !binding.missionId.trim()
      || typeof binding.planId !== 'string' || !binding.planId.trim()
      || !Number.isSafeInteger(binding.planVersion) || binding.planVersion < 1
      || typeof binding.planHash !== 'string' || !PLAN_HASH_PATTERN.test(binding.planHash)
    ) {
      throw repositoryError(500, 'DECISION_INTEGRITY_ERROR', 'Plan Approval Decision 绑定信息无效');
    }
    if (
      binding.projectId !== row.project_id
      || binding.missionId !== row.mission_id
      || binding.planId !== row.plan_id
    ) {
      throw repositoryError(500, 'DECISION_INTEGRITY_ERROR', 'Plan Approval Decision 绑定目标与记录不一致');
    }
    context = rawContext.context;
    planBinding = { ...binding };
  }
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id ?? null,
    planId: row.plan_id ?? null,
    taskId: row.task_id ?? null,
    runId: row.run_id ?? null,
    relatedPeerAskId: row.related_peer_ask_id ?? null,
    type: row.type,
    status: row.status,
    title: row.title,
    question: row.question,
    context,
    options,
    riskLevel: row.risk_level ?? null,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at ?? null,
    resolution,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: row.resolved_at ?? null,
    planBinding
  };
}

function validatePlanDraftEnvelope(plan) {
  if (!isJsonObject(plan)) throw invalidArgument('INVALID_PLAN', 'plan 必须是 JSON 对象');
  if (typeof plan.goal !== 'string' || !plan.goal.trim()) {
    throw invalidArgument('INVALID_PLAN', 'plan.goal 必须是非空字符串');
  }
  for (const field of ['acceptance_criteria', 'assumptions', 'risks', 'open_questions']) {
    if (!Array.isArray(plan[field])) throw invalidArgument('INVALID_PLAN', `plan.${field} 必须是数组`);
  }
  if (!Array.isArray(plan.workstreams) || plan.workstreams.some((item) => !isJsonObject(item))) {
    throw invalidArgument('INVALID_PLAN', 'plan.workstreams 必须是对象数组');
  }
  const integration = plan.integration_strategy;
  const validIntegration = (typeof integration === 'string' && integration.trim()) || isJsonObject(integration);
  if (!validIntegration) throw invalidArgument('INVALID_PLAN', 'plan.integration_strategy 必须是字符串或对象');
  let canonical;
  try {
    canonical = canonicalJson(plan);
  } catch (error) {
    throw invalidArgument('INVALID_PLAN', `plan 不是合法 JSON：${error.message}`);
  }
  if (Buffer.byteLength(canonical, 'utf8') > MAX_PLAN_BYTES) {
    throw invalidArgument('PLAN_TOO_LARGE', `plan 规范化后的 UTF-8 大小不能超过 ${MAX_PLAN_BYTES} 字节`);
  }
  return canonical;
}

export function createRepository({
  database, clock = () => new Date(), runtimeMatrix: capabilityMatrix = runtimeMatrix
}) {
  function currentTime() {
    let value;
    try {
      value = clock();
    } catch {
      throw repositoryError(500, 'CLOCK_FAILURE', '内部时钟调用失败');
    }
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw repositoryError(500, 'CLOCK_FAILURE', '内部时钟返回无效 Date');
      return value.toISOString();
    }
    if (typeof value === 'string' && ISO_TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value))) {
      return new Date(Date.parse(value)).toISOString();
    }
    throw repositoryError(500, 'CLOCK_FAILURE', '内部时钟必须返回 Date 或 ISO-8601 时间字符串');
  }

  function runTransaction(work) {
    const uow = new UnitOfWork(database);
    let result;
    uow.guard(() => {
      result = work(uow);
      return undefined;
    });
    const outcome = uow.run();
    if (!outcome?.committed) {
      throw repositoryError(409, 'TRANSACTION_ABORTED', '事务被中止，未产生提交');
    }
    return result;
  }

  function projectRow(projectId) {
    return database.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) || null;
  }

  function requireProject(projectId) {
    if (!projectRow(projectId)) throw repositoryError(404, 'PROJECT_NOT_FOUND', '项目不存在', { projectId });
  }

  function requireMission(projectId, missionId) {
    const row = database.prepare('SELECT id FROM missions WHERE id = ? AND project_id = ?').get(missionId, projectId);
    if (!row) throw repositoryError(404, 'MISSION_NOT_FOUND', 'Mission 不存在', { projectId, missionId });
    return row;
  }

  function profileRow(projectId, profileId) {
    return database.prepare('SELECT * FROM agent_profiles WHERE id = ? AND project_id = ?').get(profileId, projectId) || null;
  }

  function charterRow(projectId, version) {
    return database.prepare('SELECT * FROM project_charters WHERE project_id = ? AND version = ?').get(projectId, version) || null;
  }

  function missionPlanRow(projectId, missionId, planId) {
    return database.prepare('SELECT * FROM mission_plans WHERE id = ? AND project_id = ? AND mission_id = ?').get(planId, projectId, missionId) || null;
  }

  function decisionRow(projectId, missionId, decisionId) {
    return database.prepare(`
      SELECT * FROM human_decisions
      WHERE id = ? AND project_id = ? AND mission_id IS ?
    `).get(decisionId, projectId, missionId) || null;
  }

  function latestPlanRow(projectId, missionId) {
    return database.prepare(`
      SELECT * FROM mission_plans
      WHERE project_id = ? AND mission_id = ?
      ORDER BY version DESC
      LIMIT 1
    `).get(projectId, missionId) || null;
  }

  function approvedPlanRow(projectId, missionId) {
    const rows = database.prepare(`
      SELECT * FROM mission_plans
      WHERE project_id = ? AND mission_id = ? AND status = 'approved'
      ORDER BY version DESC
    `).all(projectId, missionId);
    if (rows.length > 1) {
      throw repositoryError(500, 'PLAN_INTEGRITY_ERROR', 'Mission 存在多个 approved Plan');
    }
    return rows[0] || null;
  }

  function validateLeadAgent(projectId, leadAgentId) {
    if (leadAgentId === null) return;
    const row = database.prepare('SELECT status FROM agent_profiles WHERE id = ? AND project_id = ?').get(leadAgentId, projectId);
    if (!row) {
      throw repositoryError(404, 'LEAD_AGENT_NOT_FOUND', 'Lead Agent 不存在或不属于当前 Project', { projectId, leadAgentId });
    }
    if (row.status !== 'active') {
      throw repositoryError(409, 'LEAD_AGENT_UNAVAILABLE', 'Lead Agent 当前不是 active 状态', {
        projectId,
        leadAgentId,
        status: row.status
      });
    }
  }

  function normalizeProfilePatch(patch) {
    requireInputObject(patch, 'patch');
    for (const key of Object.keys(patch)) {
      if (!PROFILE_UPDATE_FIELDS.has(key)) {
        throw invalidArgument('INVALID_PROFILE_UPDATE', `Agent Profile 不允许更新字段：${key}`);
      }
    }
    const normalized = {};
    if (hasOwn(patch, 'role')) normalized.role = requireNonEmptyString(patch.role, 'patch.role', 'INVALID_PROFILE_UPDATE');
    if (hasOwn(patch, 'provider')) normalized.provider = requireNonEmptyString(patch.provider, 'patch.provider', 'INVALID_PROFILE_UPDATE');
    if (hasOwn(patch, 'executorType')) normalized.executorType = requireNonEmptyString(patch.executorType, 'patch.executorType', 'INVALID_PROFILE_UPDATE');
    if (hasOwn(patch, 'model')) normalized.model = requireNonEmptyString(patch.model, 'patch.model', 'INVALID_PROFILE_UPDATE');
    if (hasOwn(patch, 'reasoningLevel')) normalized.reasoningLevel = optionalNonEmptyString(patch.reasoningLevel, 'patch.reasoningLevel', 'INVALID_PROFILE_UPDATE');
    if (hasOwn(patch, 'capabilities')) normalized.capabilities = normalizeJsonObjectInput(patch.capabilities, 'patch.capabilities', 'INVALID_PROFILE');
    if (hasOwn(patch, 'permissionScope')) normalized.permissionScope = normalizeJsonObjectInput(patch.permissionScope, 'patch.permissionScope', 'INVALID_PROFILE');
    if (hasOwn(patch, 'budget')) normalized.budget = normalizeJsonObjectInput(patch.budget, 'patch.budget', 'INVALID_PROFILE');
    if (hasOwn(patch, 'credentialRef')) {
      const credentialRef = patch.credentialRef ?? null;
      if (!isValidCredentialReference(credentialRef)) {
        throw invalidArgument('INVALID_CREDENTIAL_REFERENCE', 'credentialRef 必须是 env:/keychain:/secret:/vault: 引用，不能是凭证内容');
      }
      normalized.credentialRef = credentialRef;
    }
    return normalized;
  }

  function profileValuesEqual(field, left, right) {
    if (['capabilities', 'permissionScope', 'budget'].includes(field)) {
      return canonicalJson(left) === canonicalJson(right);
    }
    return left === right;
  }

  function decisionCommonValidation(input, allowedTypes) {
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_DECISION');
    const missionId = optionalNonEmptyString(input.missionId, 'missionId', 'INVALID_DECISION');
    const planId = optionalNonEmptyString(input.planId, 'planId', 'INVALID_DECISION');
    const taskId = optionalNonEmptyString(input.taskId, 'taskId', 'INVALID_DECISION');
    const runId = optionalNonEmptyString(input.runId, 'runId', 'INVALID_DECISION');
    const relatedPeerAskId = optionalNonEmptyString(input.relatedPeerAskId, 'relatedPeerAskId', 'INVALID_DECISION');
    const type = requireNonEmptyString(input.type, 'type', 'INVALID_DECISION');
    if (!allowedTypes.has(type)) {
      throw invalidArgument('UNSUPPORTED_DECISION_TYPE', `本阶段不支持该 Human Decision 类型：${type}`);
    }
    if (type === 'run_recovery' && !runId) {
      throw invalidArgument('INVALID_DECISION', '恢复决策必须关联 Run');
    }
    if ((planId || taskId || runId) && !missionId) {
      throw invalidArgument('INVALID_DECISION', '关联 Plan、Task 或 Run 的 Decision 必须提供 missionId');
    }
    if (input.status !== undefined && input.status !== 'pending') {
      throw invalidArgument('INVALID_DECISION', 'Human Decision 创建状态只能为 pending');
    }
    if (input.resolution !== undefined && input.resolution !== null) {
      throw invalidArgument('INVALID_DECISION', '创建 Decision 时不能提供解决结果');
    }
    if (input.resolvedBy !== undefined && input.resolvedBy !== null) {
      throw invalidArgument('INVALID_DECISION', '创建 Decision 时不能提供 resolvedBy');
    }
    if (input.resolvedAt !== undefined && input.resolvedAt !== null) {
      throw invalidArgument('INVALID_DECISION', '创建 Decision 时不能提供 resolvedAt');
    }
    const title = requireNonEmptyString(input.title, 'title', 'INVALID_DECISION');
    const question = requireNonEmptyString(input.question, 'question', 'INVALID_DECISION');
    const context = normalizeJsonObjectInput(input.context ?? {}, 'context', 'INVALID_DECISION');
    const options = normalizeJsonArrayInput(input.options ?? [], 'options', 'INVALID_DECISION');
    const riskLevel = input.riskLevel ?? null;
    if (riskLevel !== null && !RISK_LEVELS.has(riskLevel)) {
      throw invalidArgument('INVALID_DECISION', 'riskLevel 不是支持的风险等级');
    }
    const requestedBy = requireNonEmptyString(input.requestedBy, 'requestedBy', 'INVALID_DECISION');
    const expiresAt = normalizeOptionalTimestamp(input.expiresAt, 'expiresAt', 'INVALID_DECISION');
    return {
      projectId,
      missionId,
      planId,
      taskId,
      runId,
      relatedPeerAskId,
      type,
      title,
      question,
      context,
      options,
      riskLevel,
      requestedBy,
      expiresAt
    };
  }

  function validateDecisionRelations(common) {
    requireProject(common.projectId);
    if (common.missionId) {
      const mission = database.prepare('SELECT id FROM missions WHERE id = ? AND project_id = ?').get(common.missionId, common.projectId);
      if (!mission) {
        throw repositoryError(404, 'MISSION_NOT_FOUND', 'Mission 不存在或不属于当前 Project', {
          projectId: common.projectId,
          missionId: common.missionId
        });
      }
    }
    if (common.runId) {
      const run = database.prepare(`SELECT task_id, plan_id FROM agent_runs
        WHERE project_id=? AND mission_id=? AND id=?`).get(common.projectId, common.missionId, common.runId);
      if (!run) throw repositoryError(404, 'RUN_NOT_FOUND', '当前 Mission 下不存在该 Run');
      if (common.type === 'run_recovery' && (
        (common.taskId && common.taskId !== run.task_id) || (common.planId && common.planId !== run.plan_id)
      )) {
        throw repositoryError(409, 'DECISION_RELATION_MISMATCH', '恢复决策与 Run 的目标不一致');
      }
    }
    let taskRow = null;
    if (common.planId) {
      const plan = missionPlanRow(common.projectId, common.missionId, common.planId);
      if (!plan) {
        throw repositoryError(404, 'PLAN_NOT_FOUND', 'Plan 不存在或不属于当前 Project/Mission', {
          projectId: common.projectId,
          missionId: common.missionId,
          planId: common.planId
        });
      }
    }
    if (common.taskId) {
      taskRow = database.prepare(`
        SELECT id, project_id, mission_id, source_plan_id
        FROM tasks
        WHERE id = ? AND project_id = ? AND mission_id = ?
      `).get(common.taskId, common.projectId, common.missionId);
      if (!taskRow) {
        throw repositoryError(404, 'TASK_NOT_FOUND', 'Task 不存在或不属于当前 Project/Mission', {
          projectId: common.projectId,
          missionId: common.missionId,
          taskId: common.taskId
        });
      }
      if (common.planId && taskRow.source_plan_id !== common.planId) {
        throw repositoryError(409, 'DECISION_RELATION_MISMATCH', 'Human Decision 的 Plan 与 Task 版本不一致');
      }
    }
    if (common.relatedPeerAskId) {
      const peerTask = database.prepare(`
        SELECT a.task_id, t.project_id, t.mission_id
        FROM peer_asks a
        JOIN tasks t ON t.id = a.task_id
        WHERE a.id = ?
      `).get(common.relatedPeerAskId);
      if (!peerTask) {
        throw repositoryError(404, 'PEER_ASK_NOT_FOUND', '关联的 Peer Ask 不存在');
      }
      if (peerTask.project_id !== common.projectId) {
        throw repositoryError(409, 'DECISION_RELATION_MISMATCH', '关联 Peer Ask 不属于当前 Project');
      }
      if (common.taskId && peerTask.task_id !== common.taskId) {
        throw repositoryError(409, 'DECISION_RELATION_MISMATCH', '关联 Peer Ask 与 Task 目标不一致');
      }
      if (common.missionId && peerTask.mission_id !== common.missionId) {
        throw repositoryError(409, 'DECISION_RELATION_MISMATCH', '关联 Peer Ask 与 Mission 目标不一致');
      }
    }
    return taskRow;
  }

  function createProjectCharterVersion(input) {
    requireInputObject(input);
    const id = generatedId('charter', input.id);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_CHARTER');
    const expectedCurrentVersion = requireExplicitVersionExpectation(
      input,
      'expectedCurrentVersion',
      'INVALID_CHARTER_EXPECTATION'
    );
    const schemaVersion = requireSafePositiveInteger(input.schemaVersion, 'schemaVersion', 'INVALID_CHARTER');
    const charter = normalizeJsonObjectInput(input.charter, 'charter', 'INVALID_CHARTER');
    const createdBy = requireNonEmptyString(input.createdBy, 'createdBy', 'INVALID_CHARTER');
    const charterHash = hashProjectCharter({ schema_version: schemaVersion, charter });

    return runTransaction((uow) => {
      requireProject(projectId);
      const currentRow = database.prepare(
        'SELECT MAX(version) AS version FROM project_charters WHERE project_id = ?'
      ).get(projectId);
      const currentVersion = currentRow?.version === null || currentRow?.version === undefined
        ? null
        : Number(currentRow.version);
      if (currentVersion !== expectedCurrentVersion) {
        throw repositoryError(409, 'CHARTER_VERSION_CONFLICT', 'Project Charter 当前版本与预期不一致', {
          projectId,
          expectedCurrentVersion,
          currentVersion
        });
      }
      if (currentVersion === MAX_SAFE_INTEGER) {
        throw repositoryError(409, 'CHARTER_VERSION_LIMIT', 'Project Charter 版本号已达到安全整数上限');
      }
      if (database.prepare('SELECT 1 AS found FROM project_charters WHERE id = ?').get(id)) {
        throw repositoryError(409, 'CHARTER_ID_CONFLICT', 'Project Charter ID 已存在', { id });
      }
      const version = currentVersion === null ? 1 : currentVersion + 1;
      const createdAt = currentTime();
      uow.add(
        `INSERT INTO project_charters
          (id, project_id, version, schema_version, charter_json, charter_hash, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, projectId, version, schemaVersion, canonicalJson(charter), charterHash, createdBy, createdAt]
      );
      return mapProjectCharterRow({
        id,
        project_id: projectId,
        version,
        schema_version: schemaVersion,
        charter_json: canonicalJson(charter),
        charter_hash: charterHash,
        created_by: createdBy,
        created_at: createdAt
      });
    });
  }

  function getProjectCharter(projectIdInput, versionInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_CHARTER');
    const version = requireSafePositiveInteger(versionInput, 'version', 'INVALID_CHARTER');
    requireProject(projectId);
    const row = charterRow(projectId, version);
    return row ? mapProjectCharterRow(row) : null;
  }

  function getLatestProjectCharter(projectIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_CHARTER');
    requireProject(projectId);
    const row = database.prepare(`
      SELECT * FROM project_charters
      WHERE project_id = ?
      ORDER BY version DESC
      LIMIT 1
    `).get(projectId);
    return row ? mapProjectCharterRow(row) : null;
  }

  function listProjectCharters(projectIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_CHARTER');
    requireProject(projectId);
    return database.prepare(`
      SELECT * FROM project_charters
      WHERE project_id = ?
      ORDER BY version ASC
    `).all(projectId).map(mapProjectCharterRow);
  }

  function checkProfileConfig(capabilities, permissionScope, budget) {
    try { validateProfileConfig(capabilities, permissionScope, budget); }
    catch (error) { throw invalidArgument(error.code, error.message); }
  }

  function createAgentProfile(input) {
    requireInputObject(input);
    const id = generatedId('agent', input.id);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_PROFILE');
    const name = requireNonEmptyString(input.name, 'name', 'INVALID_PROFILE');
    const role = requireNonEmptyString(input.role, 'role', 'INVALID_PROFILE');
    const provider = requireNonEmptyString(input.provider, 'provider', 'INVALID_PROFILE');
    const executorType = requireNonEmptyString(input.executorType, 'executorType', 'INVALID_PROFILE');
    const model = requireNonEmptyString(input.model, 'model', 'INVALID_PROFILE');
    const reasoningLevel = optionalNonEmptyString(
      input.reasoningLevel ?? null,
      'reasoningLevel',
      'INVALID_PROFILE'
    );
    let capabilities = normalizeJsonObjectInput(input.capabilities ?? {}, 'capabilities', 'INVALID_PROFILE');
    let permissionScope = normalizeJsonObjectInput(
      input.permissionScope ?? {},
      'permissionScope',
      'INVALID_PROFILE'
    );
    let budget = normalizeJsonObjectInput(input.budget ?? {}, 'budget', 'INVALID_PROFILE');
    try {
      ({ capabilities, permissionScope, budget } =
        normalizeProfileConfig(capabilities, permissionScope, budget));
    } catch (error) {
      throw invalidArgument(error.code, error.message);
    }
    capabilities = capabilityMatrix.bind({ provider, executorType, model, capabilities });
    checkProfileConfig(capabilities, permissionScope, budget);
    const credentialRef = input.credentialRef ?? null;
    if (!isValidCredentialReference(credentialRef)) {
      throw invalidArgument(
        'INVALID_CREDENTIAL_REFERENCE',
        'credentialRef 必须是 env:/keychain:/secret:/vault: 引用，不能是凭证内容'
      );
    }
    if (hasOwn(input, 'status') && input.status !== 'active') {
      throw invalidArgument('INVALID_PROFILE', '新建 Agent Profile 的状态必须为 active');
    }

    return runTransaction((uow) => {
      requireProject(projectId);
      if (database.prepare('SELECT 1 AS found FROM agent_profiles WHERE id = ?').get(id)) {
        throw repositoryError(409, 'AGENT_PROFILE_ID_CONFLICT', 'Agent Profile ID 已存在', { id });
      }
      if (database.prepare(
        'SELECT 1 AS found FROM agent_profiles WHERE project_id = ? AND name = ?'
      ).get(projectId, name)) {
        throw repositoryError(409, 'AGENT_PROFILE_NAME_CONFLICT', '当前 Project 已存在同名 Agent Profile', {
          projectId,
          name
        });
      }
      const createdAt = currentTime();
      const capabilitiesJson = canonicalJson(capabilities);
      const permissionScopeJson = canonicalJson(permissionScope);
      const budgetJson = canonicalJson(budget);
      uow.add(
        `INSERT INTO agent_profiles (
          id, project_id, name, role, provider, executor_type, model, reasoning_level,
          capabilities_json, permission_scope_json, budget_json, credential_ref,
          version, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, projectId, name, role, provider, executorType, model, reasoningLevel,
          capabilitiesJson, permissionScopeJson, budgetJson, credentialRef,
          1, 'active', createdAt, createdAt
        ]
      );
      return mapAgentProfileRow({
        id,
        project_id: projectId,
        name,
        role,
        provider,
        executor_type: executorType,
        model,
        reasoning_level: reasoningLevel,
        capabilities_json: capabilitiesJson,
        permission_scope_json: permissionScopeJson,
        budget_json: budgetJson,
        credential_ref: credentialRef,
        version: 1,
        status: 'active',
        created_at: createdAt,
        updated_at: createdAt
      });
    });
  }

  function getAgentProfile(projectIdInput, profileIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PROFILE');
    const profileId = requireNonEmptyString(profileIdInput, 'profileId', 'INVALID_PROFILE');
    requireProject(projectId);
    const row = profileRow(projectId, profileId);
    return row ? mapAgentProfileRow(row) : null;
  }

  function listAgentProfiles(projectIdInput, options = {}) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PROFILE');
    requireInputObject(options, 'options');
    if (options.status !== undefined && !PROFILE_STATUSES.has(options.status)) {
      throw invalidArgument('INVALID_PROFILE_STATUS', 'status 不是支持的 Agent Profile 状态');
    }
    requireProject(projectId);
    const rows = options.status === undefined
      ? database.prepare(`
          SELECT * FROM agent_profiles
          WHERE project_id = ?
          ORDER BY created_at ASC, id ASC
        `).all(projectId)
      : database.prepare(`
          SELECT * FROM agent_profiles
          WHERE project_id = ? AND status = ?
          ORDER BY created_at ASC, id ASC
        `).all(projectId, options.status);
    return rows.map(mapAgentProfileRow);
  }

  function updateAgentProfile(projectIdInput, profileIdInput, patchInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PROFILE');
    const profileId = requireNonEmptyString(profileIdInput, 'profileId', 'INVALID_PROFILE');
    const patch = requireInputObject(patchInput, 'patch');
    const expectedVersion = requireSafePositiveInteger(
      patch.expectedVersion,
      'patch.expectedVersion',
      'INVALID_PROFILE_UPDATE'
    );
    const profilePatch = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key !== 'expectedVersion') profilePatch[key] = value;
    }
    const normalized = normalizeProfilePatch(profilePatch);

    return runTransaction((uow) => {
      requireProject(projectId);
      const row = profileRow(projectId, profileId);
      if (!row) {
        throw repositoryError(404, 'AGENT_PROFILE_NOT_FOUND', 'Agent Profile 不存在或不属于当前 Project', {
          projectId,
          profileId
        });
      }
      const current = mapAgentProfileRow(row);
      if (current.version !== expectedVersion) {
        throw repositoryError(409, 'PROFILE_VERSION_CONFLICT', 'Agent Profile 已被更新', {
          projectId,
          profileId,
          expectedVersion,
          currentVersion: current.version
        });
      }
      const next = { ...current, ...normalized };
      try {
        const strict = normalizeProfileConfig(next.capabilities, next.permissionScope, next.budget);
        next.capabilities = strict.capabilities;
        next.permissionScope = strict.permissionScope;
        next.budget = strict.budget;
      } catch (error) {
        throw invalidArgument(error.code, error.message);
      }
      next.capabilities = capabilityMatrix.bind(next);
      if (Object.keys(normalized).every(field => profileValuesEqual(field, current[field], next[field]))) {
        return current;
      }
      if (current.version >= MAX_SAFE_INTEGER) {
        throw repositoryError(409, 'PROFILE_VERSION_LIMIT', 'Agent Profile 版本号已达到安全整数上限');
      }
      const nextVersion = current.version + 1;
      const updatedAt = currentTime();
      checkProfileConfig(next.capabilities, next.permissionScope, next.budget);
      const capabilitiesJson = canonicalJson(next.capabilities);
      const permissionScopeJson = canonicalJson(next.permissionScope);
      const budgetJson = canonicalJson(next.budget);
      uow.add(
        `UPDATE agent_profiles SET
          role = ?, provider = ?, executor_type = ?, model = ?, reasoning_level = ?,
          capabilities_json = ?, permission_scope_json = ?, budget_json = ?,
          credential_ref = ?, version = ?, updated_at = ?
         WHERE id = ? AND project_id = ? AND version = ?`,
        [
          next.role, next.provider, next.executorType, next.model, next.reasoningLevel,
          capabilitiesJson, permissionScopeJson, budgetJson, next.credentialRef,
          nextVersion, updatedAt, profileId, projectId, expectedVersion
        ],
        {
          assertChanges: 1,
          assertError: () => repositoryError(409, 'PROFILE_VERSION_CONFLICT', 'Agent Profile 已被更新', {
            projectId,
            profileId,
            expectedVersion
          })
        }
      );
      return mapAgentProfileRow({
        ...row,
        role: next.role,
        provider: next.provider,
        executor_type: next.executorType,
        model: next.model,
        reasoning_level: next.reasoningLevel,
        capabilities_json: capabilitiesJson,
        permission_scope_json: permissionScopeJson,
        budget_json: budgetJson,
        credential_ref: next.credentialRef,
        version: nextVersion,
        updated_at: updatedAt
      });
    });
  }

  function buildAgentProfileSnapshot(projectId, profileId) {
    const profile = getAgentProfile(projectId, profileId);
    if (!profile) {
      throw repositoryError(404, 'AGENT_PROFILE_NOT_FOUND', 'Agent Profile 不存在或不属于当前 Project', {
        projectId,
        profileId
      });
    }
    return snapshotForRun(profile, capabilityMatrix);
  }

  function createMission(input) {
    requireInputObject(input);
    const id = generatedId('mission', input.id);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_MISSION');
    const charterVersion = requireSafePositiveInteger(input.charterVersion, 'charterVersion', 'INVALID_MISSION');
    const goal = requireNonEmptyString(input.goal, 'goal', 'INVALID_MISSION');
    const workspaceRoot = requireNonEmptyString(input.workspaceRoot, 'workspaceRoot', 'INVALID_MISSION');
    const baseCommit = optionalNonEmptyString(input.baseCommit ?? null, 'baseCommit', 'INVALID_MISSION');
    const leadAgentId = optionalNonEmptyString(input.leadAgentId ?? null, 'leadAgentId', 'INVALID_MISSION');
    const concurrencyLimit = input.concurrencyLimit ?? 1;
    requireSafePositiveInteger(concurrencyLimit, 'concurrencyLimit', 'INVALID_MISSION');
    if (concurrencyLimit < 1 || concurrencyLimit > 3) {
      throw invalidArgument('INVALID_MISSION', 'concurrencyLimit 必须在 1 到 3 之间');
    }
    const budget = normalizeJsonObjectInput(input.budget ?? {}, 'budget', 'INVALID_MISSION');
    const createdBy = requireNonEmptyString(input.createdBy, 'createdBy', 'INVALID_MISSION');
    if (hasOwn(input, 'state') && input.state !== 'draft') {
      throw invalidArgument('INVALID_MISSION', 'Mission 创建状态必须为 draft');
    }
    if ((input.startedAt ?? null) !== null || (input.endedAt ?? null) !== null) {
      throw invalidArgument('INVALID_MISSION', '创建 Mission 时不能伪造 startedAt 或 endedAt');
    }

    return runTransaction((uow) => {
      requireProject(projectId);
      if (!charterRow(projectId, charterVersion)) {
        throw repositoryError(404, 'CHARTER_NOT_FOUND', 'Mission 引用的 Project Charter 版本不存在', {
          projectId,
          charterVersion
        });
      }
      validateLeadAgent(projectId, leadAgentId);
      if (database.prepare('SELECT 1 AS found FROM missions WHERE id = ?').get(id)) {
        throw repositoryError(409, 'MISSION_ID_CONFLICT', 'Mission ID 已存在', { id });
      }
      const createdAt = currentTime();
      const budgetJson = canonicalJson(budget);
      uow.add(
        `INSERT INTO missions (
          id, project_id, charter_version, goal, state, workspace_root, base_commit,
          lead_agent_id, concurrency_limit, budget_json, created_by, created_at,
          updated_at, started_at, ended_at
        ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        [
          id, projectId, charterVersion, goal, workspaceRoot, baseCommit, leadAgentId,
          concurrencyLimit, budgetJson, createdBy, createdAt, createdAt
        ]
      );
      return mapMissionRow({
        id,
        project_id: projectId,
        charter_version: charterVersion,
        goal,
        state: 'draft',
        workspace_root: workspaceRoot,
        base_commit: baseCommit,
        lead_agent_id: leadAgentId,
        concurrency_limit: concurrencyLimit,
        budget_json: budgetJson,
        created_by: createdBy,
        created_at: createdAt,
        updated_at: createdAt,
        started_at: null,
        ended_at: null
      });
    });
  }

  function getMission(projectIdInput, missionIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_MISSION');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_MISSION');
    requireProject(projectId);
    const row = database.prepare(
      'SELECT * FROM missions WHERE id = ? AND project_id = ?'
    ).get(missionId, projectId);
    return row ? mapMissionRow(row) : null;
  }

  function listMissions(projectIdInput, options = {}) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_MISSION');
    requireInputObject(options, 'options');
    if (options.state !== undefined && !MISSION_STATES.has(options.state)) {
      throw invalidArgument('INVALID_MISSION_STATE', 'state 不是支持的 Mission 状态');
    }
    requireProject(projectId);
    const rows = options.state === undefined
      ? database.prepare(`
          SELECT * FROM missions WHERE project_id = ?
          ORDER BY created_at ASC, id ASC
        `).all(projectId)
      : database.prepare(`
          SELECT * FROM missions WHERE project_id = ? AND state = ?
          ORDER BY created_at ASC, id ASC
        `).all(projectId, options.state);
    return rows.map(mapMissionRow);
  }

  function updateMissionDraft(projectIdInput, missionIdInput, patchInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_MISSION');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_MISSION');
    const patch = requireInputObject(patchInput, 'patch');
    for (const key of Object.keys(patch)) {
      if (!MISSION_DRAFT_UPDATE_FIELDS.has(key)) {
        throw invalidArgument('INVALID_MISSION_UPDATE', `Mission 草稿不允许更新字段：${key}`);
      }
    }
    const normalized = {};
    if (hasOwn(patch, 'goal')) normalized.goal = requireNonEmptyString(patch.goal, 'patch.goal', 'INVALID_MISSION_UPDATE');
    if (hasOwn(patch, 'workspaceRoot')) {
      normalized.workspaceRoot = requireNonEmptyString(patch.workspaceRoot, 'patch.workspaceRoot', 'INVALID_MISSION_UPDATE');
    }
    if (hasOwn(patch, 'baseCommit')) {
      normalized.baseCommit = optionalNonEmptyString(patch.baseCommit, 'patch.baseCommit', 'INVALID_MISSION_UPDATE');
    }
    if (hasOwn(patch, 'leadAgentId')) {
      normalized.leadAgentId = optionalNonEmptyString(patch.leadAgentId, 'patch.leadAgentId', 'INVALID_MISSION_UPDATE');
    }
    if (hasOwn(patch, 'concurrencyLimit')) {
      const limit = requireSafePositiveInteger(patch.concurrencyLimit, 'patch.concurrencyLimit', 'INVALID_MISSION_UPDATE');
      if (limit > 3) throw invalidArgument('INVALID_MISSION_UPDATE', 'concurrencyLimit 必须在 1 到 3 之间');
      normalized.concurrencyLimit = limit;
    }
    if (hasOwn(patch, 'budget')) {
      normalized.budget = normalizeJsonObjectInput(patch.budget, 'patch.budget', 'INVALID_MISSION_UPDATE');
    }

    return runTransaction((uow) => {
      requireProject(projectId);
      const row = database.prepare(
        'SELECT * FROM missions WHERE id = ? AND project_id = ?'
      ).get(missionId, projectId);
      if (!row) {
        throw repositoryError(404, 'MISSION_NOT_FOUND', 'Mission 不存在或不属于当前 Project', {
          projectId,
          missionId
        });
      }
      const current = mapMissionRow(row);
      if (current.state !== 'draft') {
        throw repositoryError(409, 'MISSION_NOT_DRAFT', '只有 draft Mission 可以通过草稿接口更新', {
          projectId,
          missionId,
          state: current.state
        });
      }
      const next = { ...current, ...normalized };
      let changed = false;
      for (const key of Object.keys(normalized)) {
        if (key === 'budget') changed ||= canonicalJson(current.budget) !== canonicalJson(next.budget);
        else changed ||= current[key] !== next[key];
      }
      if (!changed) return current;
      const hasPlan = database.prepare(
        'SELECT 1 AS found FROM mission_plans WHERE project_id = ? AND mission_id = ? LIMIT 1'
      ).get(projectId, missionId);
      if (hasPlan) {
        throw repositoryError(409, 'MISSION_PLAN_CONTEXT_LOCKED', 'Mission 已存在 Plan，不能再修改计划上下文', {
          projectId,
          missionId
        });
      }
      if (hasOwn(normalized, 'leadAgentId') && current.leadAgentId !== next.leadAgentId) {
        validateLeadAgent(projectId, next.leadAgentId);
      }
      const updatedAt = currentTime();
      const budgetJson = canonicalJson(next.budget);
      uow.add(
        `UPDATE missions SET
          goal = ?, workspace_root = ?, base_commit = ?, lead_agent_id = ?,
          concurrency_limit = ?, budget_json = ?, updated_at = ?
         WHERE id = ? AND project_id = ? AND state = 'draft' AND charter_version = ?`,
        [
          next.goal, next.workspaceRoot, next.baseCommit, next.leadAgentId,
          next.concurrencyLimit, budgetJson, updatedAt,
          missionId, projectId, current.charterVersion
        ],
        {
          assertChanges: 1,
          assertError: () => repositoryError(409, 'MISSION_UPDATE_CONFLICT', 'Mission 状态或归属已发生变化', {
            projectId,
            missionId
          })
        }
      );
      return mapMissionRow({
        ...row,
        goal: next.goal,
        workspace_root: next.workspaceRoot,
        base_commit: next.baseCommit,
        lead_agent_id: next.leadAgentId,
        concurrency_limit: next.concurrencyLimit,
        budget_json: budgetJson,
        updated_at: updatedAt
      });
    });
  }

  function createMissionPlan(input) {
    requireInputObject(input);
    const restrictedFields = [
      'version',
      'planHash',
      'validationResult',
      'validatedAt',
      'approvalDecisionId',
      'approvedBy',
      'approvedAt',
      'supersededAt'
    ];
    for (const field of restrictedFields) {
      if (hasOwn(input, field)) {
        throw invalidArgument('INVALID_PLAN', `创建 Mission Plan 时不能提供字段：${field}`);
      }
    }
    if (hasOwn(input, 'status') && input.status !== 'draft') {
      throw invalidArgument('INVALID_PLAN', 'Mission Plan 创建状态只能为 draft');
    }
    const id = generatedId('plan', input.id);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_PLAN');
    const missionId = requireNonEmptyString(input.missionId, 'missionId', 'INVALID_PLAN');
    const expectedLatestVersion = requireExplicitVersionExpectation(
      input,
      'expectedLatestVersion',
      'INVALID_PLAN_EXPECTATION'
    );
    const schemaVersion = requireSafePositiveInteger(input.schemaVersion, 'schemaVersion', 'INVALID_PLAN');
    const createdBy = requireNonEmptyString(input.createdBy, 'createdBy', 'INVALID_PLAN');
    const planJson = validatePlanDraftEnvelope(input.plan);
    const plan = JSON.parse(planJson);
    const planHash = hashMissionPlan({ schema_version: schemaVersion, plan });

    return runTransaction((uow) => {
      requireProject(projectId);
      requireMission(projectId, missionId);
      const latest = latestPlanRow(projectId, missionId);
      const currentVersion = latest ? Number(latest.version) : null;
      if (currentVersion !== expectedLatestVersion) {
        throw repositoryError(409, 'PLAN_VERSION_CONFLICT', 'Mission Plan 最新版本与预期不一致', {
          projectId,
          missionId,
          expectedLatestVersion,
          currentVersion
        });
      }
      if (currentVersion === MAX_SAFE_INTEGER) {
        throw repositoryError(409, 'PLAN_VERSION_LIMIT', 'Mission Plan 版本号已达到安全整数上限');
      }
      if (database.prepare('SELECT 1 AS found FROM mission_plans WHERE id = ?').get(id)) {
        throw repositoryError(409, 'PLAN_ID_CONFLICT', 'Mission Plan ID 已存在', { id });
      }
      const version = currentVersion === null ? 1 : currentVersion + 1;
      const createdAt = currentTime();
      uow.add(
        `INSERT INTO mission_plans (
          id, project_id, mission_id, version, schema_version, plan_json, plan_hash,
          status, validation_result_json, validated_at, approval_decision_id,
          approved_by, approved_at, created_by, created_at, superseded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
        [id, projectId, missionId, version, schemaVersion, planJson, planHash, createdBy, createdAt]
      );
      return mapMissionPlanRow({
        id,
        project_id: projectId,
        mission_id: missionId,
        version,
        schema_version: schemaVersion,
        plan_json: planJson,
        plan_hash: planHash,
        status: 'draft',
        validation_result_json: null,
        validated_at: null,
        approval_decision_id: null,
        approved_by: null,
        approved_at: null,
        created_by: createdBy,
        created_at: createdAt,
        superseded_at: null
      });
    });
  }

  function getMissionPlan(projectIdInput, missionIdInput, planIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PLAN');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_PLAN');
    const planId = requireNonEmptyString(planIdInput, 'planId', 'INVALID_PLAN');
    requireProject(projectId);
    requireMission(projectId, missionId);
    const row = missionPlanRow(projectId, missionId, planId);
    return row ? mapMissionPlanRow(row) : null;
  }

  function listMissionPlans(projectIdInput, missionIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PLAN');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_PLAN');
    requireProject(projectId);
    requireMission(projectId, missionId);
    return database.prepare(`
      SELECT * FROM mission_plans
      WHERE project_id = ? AND mission_id = ?
      ORDER BY version ASC
    `).all(projectId, missionId).map(mapMissionPlanRow);
  }

  function getLatestMissionPlan(projectIdInput, missionIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PLAN');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_PLAN');
    requireProject(projectId);
    requireMission(projectId, missionId);
    const row = latestPlanRow(projectId, missionId);
    return row ? mapMissionPlanRow(row) : null;
  }

  function getApprovedMissionPlan(projectIdInput, missionIdInput) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PLAN');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_PLAN');
    requireProject(projectId);
    requireMission(projectId, missionId);
    const row = approvedPlanRow(projectId, missionId);
    return row ? mapMissionPlanRow(row) : null;
  }

  function verifyMissionPlanHash(input) {
    requireInputObject(input);
    const schemaVersion = input.schemaVersion ?? input.schema_version;
    const expectedHash = input.planHash ?? input.plan_hash;
    requireSafePositiveInteger(schemaVersion, 'schemaVersion', 'INVALID_PLAN');
    requirePlanHash(expectedHash, 'planHash');
    const actualHash = hashMissionPlan({ schema_version: schemaVersion, plan: input.plan });
    if (actualHash !== expectedHash) {
      throw repositoryError(409, 'PLAN_HASH_MISMATCH', 'Plan 内容与预期 Hash 不一致', {
        expectedHash,
        actualHash
      });
    }
    return actualHash;
  }

  function recordPlanValidationResult(input) {
    requireInputObject(input);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_PLAN_VALIDATION');
    const missionId = requireNonEmptyString(input.missionId, 'missionId', 'INVALID_PLAN_VALIDATION');
    const planId = requireNonEmptyString(input.planId, 'planId', 'INVALID_PLAN_VALIDATION');
    const expectedPlanHash = requirePlanHash(input.planHash, 'planHash', 'INVALID_PLAN_VALIDATION');
    const expectedSchemaVersion = requireSafePositiveInteger(
      input.schemaVersion,
      'schemaVersion',
      'INVALID_PLAN_VALIDATION'
    );
    const validatorVersion = requireNonEmptyString(
      input.validatorVersion,
      'validatorVersion',
      'INVALID_PLAN_VALIDATION'
    );
    const outcome = requireNonEmptyString(input.outcome, 'outcome', 'INVALID_PLAN_VALIDATION');
    if (outcome !== 'valid' && outcome !== 'invalid') {
      throw invalidArgument('INVALID_PLAN_VALIDATION', 'outcome 只能为 valid 或 invalid');
    }
    const errors = normalizeJsonArrayInput(input.errors, 'errors', 'INVALID_PLAN_VALIDATION');
    const warnings = normalizeJsonArrayInput(input.warnings, 'warnings', 'INVALID_PLAN_VALIDATION');
    if (outcome === 'valid' && errors.length !== 0) {
      throw invalidArgument('INVALID_PLAN_VALIDATION', 'valid 验证结果不能包含 errors');
    }
    if (outcome === 'invalid' && errors.length === 0) {
      throw invalidArgument('INVALID_PLAN_VALIDATION', 'invalid 验证结果必须包含至少一条 error');
    }

    return runTransaction((uow) => {
      requireProject(projectId);
      requireMission(projectId, missionId);
      const row = missionPlanRow(projectId, missionId, planId);
      if (!row) {
        throw repositoryError(404, 'PLAN_NOT_FOUND', 'Mission Plan 不存在或不属于当前 Project/Mission', {
          projectId,
          missionId,
          planId
        });
      }
      const current = mapMissionPlanRow(row);
      if (current.status !== 'draft') {
        throw repositoryError(409, 'PLAN_ALREADY_VALIDATED', 'Plan 验证结果只能记录一次', {
          projectId,
          missionId,
          planId,
          status: current.status
        });
      }
      if (current.schemaVersion !== expectedSchemaVersion) {
        throw repositoryError(409, 'PLAN_SCHEMA_VERSION_CONFLICT', 'Plan schemaVersion 与验证结果不一致', {
          expectedSchemaVersion,
          currentSchemaVersion: current.schemaVersion
        });
      }
      if (current.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_HASH_MISMATCH', '验证结果没有绑定到当前 Plan Hash', {
          expectedPlanHash,
          currentPlanHash: current.planHash
        });
      }
      const validatedAt = currentTime();
      const validationResult = {
        plan_id: planId,
        plan_hash: current.planHash,
        schema_version: current.schemaVersion,
        validator_version: validatorVersion,
        outcome,
        errors,
        warnings,
        validated_at: validatedAt
      };
      const validationResultJson = canonicalJson(validationResult);
      uow.add(
        `UPDATE mission_plans SET
          status = ?, validation_result_json = ?, validated_at = ?
         WHERE id = ? AND project_id = ? AND mission_id = ?
           AND status = 'draft' AND plan_hash = ?`,
        [
          outcome, validationResultJson, validatedAt,
          planId, projectId, missionId, current.planHash
        ],
        {
          assertChanges: 1,
          assertError: () => repositoryError(409, 'PLAN_VALIDATION_CONFLICT', 'Plan 状态已发生变化', {
            projectId,
            missionId,
            planId
          })
        }
      );
      return mapMissionPlanRow({
        ...row,
        status: outcome,
        validation_result_json: validationResultJson,
        validated_at: validatedAt
      });
    });
  }

  // Decision events join the Mission cursor after the queued state changes.
  // Project-only decisions have no Mission stream. Never copy free-form answers into events.
  function addDecisionEvent(uow, decision, requestId) {
    if (decision.missionId === null) return;
    const pending = decision.status === 'pending';
    const payload = {
      decisionId: decision.id, type: decision.type, status: decision.status,
      planId: decision.planId, planHash: decision.planBinding?.planHash ?? null,
      actor: pending ? decision.requestedBy : decision.resolvedBy
    };
    uow.add(
      `INSERT INTO run_events
         (id, project_id, mission_id, run_id, type, sequence, source, summary, payload_json, created_at, request_id)
       SELECT ?, ?, ?, ?, ?, last_sequence + 1, 'server', ?, ?, ?, ?
       FROM (SELECT COALESCE(MAX(sequence), 0) AS last_sequence FROM run_events WHERE mission_id = ?)
       WHERE last_sequence < 9007199254740991`,
      [generatedId('event'), decision.projectId, decision.missionId, decision.runId,
        pending ? 'human_decision.requested' : 'human_decision.resolved',
        pending ? '已提出人工决策请求' : '已记录决策处理结果', canonicalJson(payload),
        pending ? decision.requestedAt : decision.resolvedAt, requestId, decision.missionId],
      { assertChanges: 1, assertError: () => repositoryError(409, 'EVENT_SEQUENCE_EXHAUSTED', '无法分配决策事件序号') }
    );
  }

  function decisionTransaction(operation, input, actor, work) {
    const { idempotencyKey, requestId = null, ...body } = input;
    if (requestId !== null) requireNonEmptyString(requestId, 'requestId', 'INVALID_DECISION');
    let key, hash;
    if (idempotencyKey !== undefined) {
      requireNonEmptyString(actor, 'actor', 'INVALID_DECISION');
      requireNonEmptyString(idempotencyKey, 'idempotencyKey', 'INVALID_DECISION');
      if (idempotencyKey.length > 256) throw invalidArgument('INVALID_DECISION', 'idempotencyKey 超过 256 字符');
      const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
      // HTTP keys always contain an actor:key separator. This namespace cannot overlap them.
      key = 'decision-v1-' + digest([input.projectId, input.missionId ?? null, idempotencyKey]);
      try { hash = digest({ operation, body }); }
      catch { throw invalidArgument('INVALID_DECISION', '幂等决策请求必须是合法 JSON'); }
    }
    return runTransaction(uow => {
      if (key) {
        const prior = database.prepare('SELECT request_hash, body_json FROM idempotency_keys WHERE key=? AND actor=?')
          .get(key, actor);
        if (prior) {
          if (prior.request_hash !== hash) {
            throw repositoryError(409, 'IDEMPOTENCY_KEY_CONFLICT', '相同决策请求键已用于其他操作或内容');
          }
          return JSON.parse(prior.body_json);
        }
      }
      const result = work(uow);
      addDecisionEvent(uow, result.decision ?? result, requestId);
      if (key) {
        uow.add(
          `INSERT INTO idempotency_keys (key, actor, status, body_json, created_at, request_hash, request_id)
           VALUES (?, ?, 200, ?, ?, ?, ?)`,
          [key, actor, canonicalJson(result), currentTime(), hash, requestId],
          { assertChanges: 1 }
        );
      }
      return result;
    });
  }

  function createHumanDecision(input) {
    requireInputObject(input);
    const id = generatedId('decision', input.id);
    if (hasOwn(input, 'requestedAt') && input.requestedAt !== null && input.requestedAt !== undefined) {
      throw invalidArgument('INVALID_DECISION', 'requestedAt 由内部时钟生成，不能由调用方提供');
    }
    const common = decisionCommonValidation(input, GENERIC_DECISION_TYPES);

    return decisionTransaction('create', input, common.requestedBy, uow => {
      validateDecisionRelations(common);
      if (database.prepare('SELECT 1 AS found FROM human_decisions WHERE id = ?').get(id)) {
        throw repositoryError(409, 'DECISION_ID_CONFLICT', 'Human Decision ID 已存在', { id });
      }
      const requestedAt = currentTime();
      const contextJson = canonicalJson(common.context);
      const optionsJson = canonicalJson(common.options);
      uow.add(
        `INSERT INTO human_decisions (
          id, project_id, mission_id, plan_id, task_id, run_id, related_peer_ask_id,
          type, status, title, question, context_json, options_json, risk_level,
          requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        [
          id, common.projectId, common.missionId, common.planId, common.taskId, common.runId,
          common.relatedPeerAskId, common.type, common.title, common.question,
          contextJson, optionsJson, common.riskLevel, common.requestedBy,
          requestedAt, common.expiresAt
        ],
        { assertChanges: 1 }
      );
      return mapHumanDecisionRow({
        id,
        project_id: common.projectId,
        mission_id: common.missionId,
        plan_id: common.planId,
        task_id: common.taskId,
        run_id: common.runId,
        related_peer_ask_id: common.relatedPeerAskId,
        type: common.type,
        status: 'pending',
        title: common.title,
        question: common.question,
        context_json: contextJson,
        options_json: optionsJson,
        risk_level: common.riskLevel,
        requested_by: common.requestedBy,
        requested_at: requestedAt,
        expires_at: common.expiresAt,
        resolution_json: null,
        resolved_by: null,
        resolved_at: null
      });
    });
  }

  function getHumanDecision(input) {
    requireInputObject(input);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_DECISION');
    if (!hasOwn(input, 'missionId')) {
      throw invalidArgument('INVALID_DECISION', 'missionId 必须显式提供；Project 级决策使用 null');
    }
    const missionId = optionalNonEmptyString(input.missionId, 'missionId', 'INVALID_DECISION');
    const decisionId = requireNonEmptyString(input.id, 'id', 'INVALID_DECISION');
    requireProject(projectId);
    if (missionId) requireMission(projectId, missionId);
    const row = decisionRow(projectId, missionId, decisionId);
    if (row && hasOwn(input, 'runId') && (row.run_id ?? null) !== input.runId) return null;
    return row ? mapHumanDecisionRow(row) : null;
  }

  function listHumanDecisions(input) {
    requireInputObject(input);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_DECISION');
    if (!hasOwn(input, 'missionId')) {
      throw invalidArgument('INVALID_DECISION', 'missionId 必须显式提供；Project 级决策筛选使用 null');
    }
    const missionId = optionalNonEmptyString(input.missionId, 'missionId', 'INVALID_DECISION');
    if (input.status !== undefined && !DECISION_STATUSES.has(input.status)) {
      throw invalidArgument('INVALID_DECISION_STATUS', 'status 不是支持的 Decision 状态');
    }
    if (input.type !== undefined && !ALL_DECISION_TYPES.has(input.type)) {
      throw invalidArgument('INVALID_DECISION_TYPE', 'type 不是支持的 Decision 类型');
    }
    requireProject(projectId);
    if (missionId) requireMission(projectId, missionId);
    const clauses = ['project_id = ?', 'mission_id IS ?'];
    const values = [projectId, missionId];
    if (input.runId !== undefined) {
      if (!missionId) throw invalidArgument('INVALID_DECISION', '按 Run 查询需要 missionId');
      clauses.push('run_id = ?');
      values.push(requireNonEmptyString(input.runId, 'runId', 'INVALID_DECISION'));
    }
    if (input.status !== undefined) {
      clauses.push('status = ?');
      values.push(input.status);
    }
    if (input.type !== undefined) {
      clauses.push('type = ?');
      values.push(input.type);
    }
    return database.prepare(`
      SELECT * FROM human_decisions
      WHERE ${clauses.join(' AND ')}
      ORDER BY requested_at DESC, id ASC
    `).all(...values).map(mapHumanDecisionRow);
  }

  function resolveHumanDecision(input) {
    requireInputObject(input);
    const decisionId = requireNonEmptyString(input.decisionId, 'decisionId', 'INVALID_DECISION');
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_DECISION');
    if (!hasOwn(input, 'missionId')) {
      throw invalidArgument('INVALID_DECISION', 'missionId 必须显式提供；Project 级决策使用 null');
    }
    const missionId = optionalNonEmptyString(input.missionId, 'missionId', 'INVALID_DECISION');
    const outcome = requireNonEmptyString(input.outcome, 'outcome', 'INVALID_DECISION');
    if (!RESOLUTION_OUTCOMES.has(outcome)) {
      throw invalidArgument('INVALID_DECISION_OUTCOME', 'outcome 不是支持的 Decision 解决结果');
    }
    let resolvedBy = null;
    let resolution = null;
    if (outcome === 'approved' || outcome === 'rejected') {
      resolvedBy = requireNonEmptyString(input.resolvedBy, 'resolvedBy', 'INVALID_DECISION');
      if (!isJsonObject(input.resolution)) {
        throw invalidArgument('INVALID_DECISION', 'approved/rejected 决策必须提供 resolution 对象');
      }
      resolution = normalizeJsonObjectInput(input.resolution, 'resolution', 'INVALID_DECISION');
    } else {
      resolvedBy = optionalNonEmptyString(input.resolvedBy, 'resolvedBy', 'INVALID_DECISION');
      if (input.resolution !== undefined && input.resolution !== null) {
        resolution = normalizeJsonObjectInput(input.resolution, 'resolution', 'INVALID_DECISION');
      }
    }

    return decisionTransaction('resolve', input, resolvedBy, uow => {
      requireProject(projectId);
      if (missionId) requireMission(projectId, missionId);
      const row = decisionRow(projectId, missionId, decisionId);
      if (!row) {
        throw repositoryError(404, 'DECISION_NOT_FOUND', 'Human Decision 不存在或不属于当前作用域', {
          projectId,
          missionId,
          decisionId
        });
      }
      const current = mapHumanDecisionRow(row);
      if (hasOwn(input, 'runId') && input.runId !== current.runId) {
        throw repositoryError(409, 'DECISION_RELATION_MISMATCH', '决策不属于该 Run');
      }
      if (current.type === 'plan_approval') {
        throw repositoryError(409, 'USE_PLAN_APPROVAL_TRANSACTION', 'Plan Approval 必须使用专用审批事务', {
          decisionId
        });
      }
      if (current.status !== 'pending') {
        throw repositoryError(409, 'DECISION_ALREADY_RESOLVED', 'Human Decision 已解决', {
          decisionId,
          status: current.status
        });
      }
      if (current.type === 'run_recovery' && outcome === 'approved' &&
          database.prepare("SELECT 1 FROM run_dispatches WHERE run_id=? AND recovery_decision_id=? AND status='uncertain'")
            .get(current.runId,decisionId) &&
          (resolution.stopped !== true || resolution.workspacePreserved !== true ||
            typeof resolution.evidence !== 'string' || !resolution.evidence.trim())) {
        throw invalidArgument('RECOVERY_EVIDENCE_REQUIRED', '核实旧进程已停止并保留工作区后才能批准恢复');
      }
      const resolvedAt = currentTime();
      if (
        (outcome === 'approved' || outcome === 'rejected')
        && current.expiresAt !== null
        && Date.parse(current.expiresAt) <= Date.parse(resolvedAt)
      ) {
        throw repositoryError(409, 'DECISION_EXPIRED', '审批请求已过期，不能再批准或拒绝', {
          decisionId,
          expiresAt: current.expiresAt,
          resolvedAt
        });
      }
      const resolutionJson = resolution === null ? null : canonicalJson(resolution);
      uow.add(
        `UPDATE human_decisions SET
          status = ?, resolution_json = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND project_id = ? AND mission_id IS ? AND status = 'pending'`,
        [outcome, resolutionJson, resolvedBy, resolvedAt, decisionId, projectId, missionId],
        {
          assertChanges: 1,
          assertError: () => repositoryError(409, 'DECISION_ALREADY_RESOLVED', 'Human Decision 已解决', {
            decisionId
          })
        }
      );
      return mapHumanDecisionRow({
        ...row,
        status: outcome,
        resolution_json: resolutionJson,
        resolved_by: resolvedBy,
        resolved_at: resolvedAt
      });
    });
  }

  function createPlanApprovalDecision(input) {
    requireInputObject(input);
    if (hasOwn(input, 'requestedAt') && input.requestedAt !== null && input.requestedAt !== undefined) {
      throw invalidArgument('INVALID_DECISION', 'requestedAt 由内部时钟生成，不能由调用方提供');
    }
    if (input.taskId != null || input.relatedPeerAskId != null || input.runId != null) {
      throw invalidArgument('INVALID_DECISION', 'Plan Approval Decision 不能同时绑定 Task、Run 或 Peer Ask');
    }
    const common = decisionCommonValidation(
      { ...input, type: 'plan_approval' },
      ALL_DECISION_TYPES
    );
    if (!common.missionId || !common.planId) {
      throw invalidArgument('INVALID_DECISION', 'Plan Approval Decision 必须绑定 Mission 和 Plan');
    }
    const id = generatedId('decision', input.id);
    const expectedPlanVersion = requireSafePositiveInteger(
      input.expectedPlanVersion,
      'expectedPlanVersion',
      'INVALID_DECISION'
    );
    const expectedPlanHash = requirePlanHash(input.expectedPlanHash, 'expectedPlanHash');

    return decisionTransaction('requestApproval', input, common.requestedBy, uow => {
      requireProject(common.projectId);
      requireMission(common.projectId, common.missionId);
      const planRowValue = missionPlanRow(common.projectId, common.missionId, common.planId);
      if (!planRowValue) {
        throw repositoryError(404, 'PLAN_NOT_FOUND', 'Plan 不存在或不属于当前 Project/Mission', {
          projectId: common.projectId,
          missionId: common.missionId,
          planId: common.planId
        });
      }
      const plan = mapMissionPlanRow(planRowValue);
      if (plan.version !== expectedPlanVersion || plan.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', 'Plan 版本或 Hash 与审批请求不一致', {
          expectedPlanVersion,
          currentPlanVersion: plan.version,
          expectedPlanHash,
          currentPlanHash: plan.planHash
        });
      }
      if (plan.status !== 'valid') {
        throw repositoryError(409, 'PLAN_NOT_VALID', '只有已经验证有效的 Plan 可以发起审批', {
          planId: plan.id,
          status: plan.status
        });
      }
      if (database.prepare('SELECT 1 AS found FROM human_decisions WHERE id = ?').get(id)) {
        throw repositoryError(409, 'DECISION_ID_CONFLICT', 'Human Decision ID 已存在', { id });
      }
      const requestedAt = currentTime();
      const rawContext = {
        context: common.context,
        planBinding: {
          projectId: common.projectId,
          missionId: common.missionId,
          planId: common.planId,
          planVersion: plan.version,
          planHash: plan.planHash
        }
      };
      const contextJson = canonicalJson(rawContext);
      const optionsJson = canonicalJson(common.options);
      uow.add(
        `INSERT INTO human_decisions (
          id, project_id, mission_id, plan_id, task_id, related_peer_ask_id,
          type, status, title, question, context_json, options_json, risk_level,
          requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
        ) VALUES (?, ?, ?, ?, NULL, NULL, 'plan_approval', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        [
          id, common.projectId, common.missionId, common.planId,
          common.title, common.question, contextJson, optionsJson, common.riskLevel,
          common.requestedBy, requestedAt, common.expiresAt
        ],
        { assertChanges: 1 }
      );
      return mapHumanDecisionRow({
        id,
        project_id: common.projectId,
        mission_id: common.missionId,
        plan_id: common.planId,
        task_id: null,
        related_peer_ask_id: null,
        type: 'plan_approval',
        status: 'pending',
        title: common.title,
        question: common.question,
        context_json: contextJson,
        options_json: optionsJson,
        risk_level: common.riskLevel,
        requested_by: common.requestedBy,
        requested_at: requestedAt,
        expires_at: common.expiresAt,
        resolution_json: null,
        resolved_by: null,
        resolved_at: null
      });
    });
  }

  function resolvePlanApprovalDecision(input) {
    requireInputObject(input);
    const decisionId = requireNonEmptyString(input.decisionId, 'decisionId', 'INVALID_DECISION');
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_DECISION');
    const missionId = requireNonEmptyString(input.missionId, 'missionId', 'INVALID_DECISION');
    const expectedPlanId = requireNonEmptyString(input.expectedPlanId, 'expectedPlanId', 'INVALID_DECISION');
    const expectedPlanVersion = requireSafePositiveInteger(
      input.expectedPlanVersion,
      'expectedPlanVersion',
      'INVALID_DECISION'
    );
    const expectedPlanHash = requirePlanHash(input.expectedPlanHash, 'expectedPlanHash');
    const expectedCurrentApprovedPlanId = requireExplicitNullableId(
      input,
      'expectedCurrentApprovedPlanId',
      'INVALID_DECISION'
    );
    const outcome = requireNonEmptyString(input.outcome, 'outcome', 'INVALID_DECISION');
    if (!RESOLUTION_OUTCOMES.has(outcome)) {
      throw invalidArgument('INVALID_DECISION_OUTCOME', 'outcome 不是支持的 Decision 解决结果');
    }
    let resolvedBy = null;
    let resolution = null;
    if (outcome === 'approved' || outcome === 'rejected') {
      resolvedBy = requireNonEmptyString(input.resolvedBy, 'resolvedBy', 'INVALID_DECISION');
      if (!isJsonObject(input.resolution)) {
        throw invalidArgument('INVALID_DECISION', 'approved/rejected 审批必须提供 resolution 对象');
      }
      resolution = normalizeJsonObjectInput(input.resolution, 'resolution', 'INVALID_DECISION');
    } else {
      resolvedBy = optionalNonEmptyString(input.resolvedBy, 'resolvedBy', 'INVALID_DECISION');
      if (input.resolution !== undefined && input.resolution !== null) {
        resolution = normalizeJsonObjectInput(input.resolution, 'resolution', 'INVALID_DECISION');
      }
    }

    return decisionTransaction('resolveApproval', input, resolvedBy, uow => {
      requireProject(projectId);
      requireMission(projectId, missionId);
      const decisionRowValue = decisionRow(projectId, missionId, decisionId);
      if (!decisionRowValue) {
        throw repositoryError(404, 'DECISION_NOT_FOUND', 'Plan Approval Decision 不存在或不属于当前作用域', {
          projectId,
          missionId,
          decisionId
        });
      }
      const decision = mapHumanDecisionRow(decisionRowValue);
      if (decision.type !== 'plan_approval') {
        throw repositoryError(409, 'DECISION_NOT_PLAN_APPROVAL', '目标 Decision 不是 Plan Approval', {
          decisionId,
          type: decision.type
        });
      }
      if (decision.status !== 'pending') {
        throw repositoryError(409, 'DECISION_ALREADY_RESOLVED', 'Plan Approval Decision 已解决', {
          decisionId,
          status: decision.status
        });
      }
      if (
        decision.planId !== expectedPlanId
        || decision.planBinding?.planId !== expectedPlanId
        || decision.planBinding?.planVersion !== expectedPlanVersion
        || decision.planBinding?.planHash !== expectedPlanHash
      ) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', 'Decision 绑定的 Plan 身份与审批请求不一致', {
          decisionId,
          expectedPlanId,
          expectedPlanVersion,
          expectedPlanHash,
          boundPlanId: decision.planBinding?.planId ?? null,
          boundPlanVersion: decision.planBinding?.planVersion ?? null,
          boundPlanHash: decision.planBinding?.planHash ?? null
        });
      }
      const planRowValue = missionPlanRow(projectId, missionId, expectedPlanId);
      if (!planRowValue) {
        throw repositoryError(404, 'PLAN_NOT_FOUND', 'Plan 不存在或不属于当前 Mission', {
          projectId,
          missionId,
          planId: expectedPlanId
        });
      }
      const plan = mapMissionPlanRow(planRowValue);
      if (plan.version !== expectedPlanVersion || plan.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', 'Plan 当前版本或 Hash 与审批请求不一致', {
          expectedPlanVersion,
          currentPlanVersion: plan.version,
          expectedPlanHash,
          currentPlanHash: plan.planHash
        });
      }
      const planMustBeValid = outcome === 'approved' || outcome === 'rejected';
      if (planMustBeValid && plan.status !== 'valid') {
        throw repositoryError(409, 'PLAN_NOT_VALID', '目标 Plan 当前不是 valid 状态', {
          planId: plan.id,
          status: plan.status
        });
      }
      const currentApprovedRow = approvedPlanRow(projectId, missionId);
      const currentApproved = currentApprovedRow ? mapMissionPlanRow(currentApprovedRow) : null;
      if ((currentApproved?.id ?? null) !== expectedCurrentApprovedPlanId) {
        throw repositoryError(409, 'EXPECTED_APPROVED_PLAN_CONFLICT', 'Mission 当前批准 Plan 与预期不一致', {
          expectedCurrentApprovedPlanId,
          currentApprovedPlanId: currentApproved?.id ?? null
        });
      }
      const resolvedAt = currentTime();
      if (
        (outcome === 'approved' || outcome === 'rejected')
        && decision.expiresAt !== null
        && Date.parse(decision.expiresAt) <= Date.parse(resolvedAt)
      ) {
        throw repositoryError(409, 'DECISION_EXPIRED', 'Plan Approval Decision 已过期', {
          decisionId,
          expiresAt: decision.expiresAt,
          resolvedAt
        });
      }
      const resolutionJson = resolution === null ? null : canonicalJson(resolution);
      uow.add(
        `UPDATE human_decisions SET
          status = ?, resolution_json = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND project_id = ? AND mission_id = ?
           AND plan_id = ? AND type = 'plan_approval' AND status = 'pending'`,
        [
          outcome, resolutionJson, resolvedBy, resolvedAt,
          decisionId, projectId, missionId, expectedPlanId
        ],
        {
          assertChanges: 1,
          assertError: () => repositoryError(409, 'DECISION_ALREADY_RESOLVED', 'Plan Approval Decision 已解决', {
            decisionId
          })
        }
      );

      let updatedDecisionRow = {
        ...decisionRowValue,
        status: outcome,
        resolution_json: resolutionJson,
        resolved_by: resolvedBy,
        resolved_at: resolvedAt
      };
      let updatedPlanRow = planRowValue;
      let supersededPlanRow = null;

      if (outcome === 'approved') {
        if (currentApprovedRow) {
          uow.add(
            `UPDATE mission_plans SET status = 'superseded', superseded_at = ?
             WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'approved'`,
            [resolvedAt, currentApprovedRow.id, projectId, missionId],
            {
              assertChanges: 1,
              assertError: () => repositoryError(
                409,
                'EXPECTED_APPROVED_PLAN_CONFLICT',
                '当前批准 Plan 已发生变化'
              )
            }
          );
          supersededPlanRow = {
            ...currentApprovedRow,
            status: 'superseded',
            superseded_at: resolvedAt
          };
        }
        uow.add(
          `UPDATE mission_plans SET
            status = 'approved', approval_decision_id = ?, approved_by = ?, approved_at = ?
           WHERE id = ? AND project_id = ? AND mission_id = ? AND version = ?
             AND plan_hash = ? AND status = 'valid'`,
          [
            decisionId, resolvedBy, resolvedAt,
            expectedPlanId, projectId, missionId, expectedPlanVersion, expectedPlanHash
          ],
          {
            assertChanges: 1,
            assertError: () => repositoryError(409, 'PLAN_APPROVAL_CONFLICT', '目标 Plan 状态已发生变化', {
              planId: expectedPlanId
            })
          }
        );
        updatedPlanRow = {
          ...planRowValue,
          status: 'approved',
          approval_decision_id: decisionId,
          approved_by: resolvedBy,
          approved_at: resolvedAt
        };
      } else if (outcome === 'rejected') {
        uow.add(
          `UPDATE mission_plans SET status = 'rejected'
           WHERE id = ? AND project_id = ? AND mission_id = ? AND version = ?
             AND plan_hash = ? AND status = 'valid'`,
          [expectedPlanId, projectId, missionId, expectedPlanVersion, expectedPlanHash],
          {
            assertChanges: 1,
            assertError: () => repositoryError(409, 'PLAN_APPROVAL_CONFLICT', '目标 Plan 状态已发生变化', {
              planId: expectedPlanId
            })
          }
        );
        updatedPlanRow = { ...planRowValue, status: 'rejected' };
      }

      const updatedDecision = mapHumanDecisionRow(updatedDecisionRow);
      const updatedPlan = mapMissionPlanRow(updatedPlanRow);
      const supersededPlan = supersededPlanRow ? mapMissionPlanRow(supersededPlanRow) : null;
      const approvedPlan = outcome === 'approved'
        ? updatedPlan
        : supersededPlan ?? currentApproved;
      return {
        decision: updatedDecision,
        plan: updatedPlan,
        supersededPlan,
        approvedPlan
      };
    });
  }

  // Entity write methods added incrementally. Each method receives a
  // UnitOfWork so a single request can group all of its writes into one
  // transaction. SQL is hardcoded per entity; identifiers never come from
  // request input.
  return {
    begin() {
      return new UnitOfWork(database);
    },

    createProjectCharterVersion,
    getProjectCharter,
    getLatestProjectCharter,
    listProjectCharters,

    createAgentProfile,
    getAgentProfile,
    listAgentProfiles,
    updateAgentProfile,
    buildAgentProfileSnapshot,

    createMission,
    getMission,
    listMissions,
    updateMissionDraft,

    createMissionPlan,
    getMissionPlan,
    listMissionPlans,
    getLatestMissionPlan,
    getApprovedMissionPlan,
    recordPlanValidationResult,
    verifyMissionPlanHash,

    createHumanDecision,
    getHumanDecision,
    listHumanDecisions,
    resolveHumanDecision,

    createPlanApprovalDecision,
    resolvePlanApprovalDecision,

    ...createExecutionRepository({
      database, currentTime, runTransaction, requireMission, getAgentProfile, getApprovedMissionPlan, generatedId,
      snapshotForRun: profile => snapshotForRun(profile, capabilityMatrix)
    }),

    insertProject(uow, project) {
      return uow.add(
        'INSERT INTO projects (id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [project.id, project.prefix, project.title, project.visibility, project.owner, project.created_at, nullable(project.archived_at)]
      );
    },

    updateProject(uow, project) {
      return uow.add(
        'UPDATE projects SET title = ?, visibility = ?, owner = ?, archived_at = ? WHERE id = ?',
        [project.title, project.visibility, project.owner, nullable(project.archived_at), project.id]
      );
    },

    insertMembership(uow, member) {
      return uow.add(
        'INSERT INTO memberships (id, project_id, subject_id, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [member.id, member.project_id, member.subject_id, member.role, member.status || 'active', member.created_at]
      );
    },

    updateMembership(uow, member) {
      return uow.add(
        'UPDATE memberships SET role = ?, status = ? WHERE id = ?',
        [member.role, member.status || 'active', member.id]
      );
    },

    deleteMembership(uow, memberId) {
      return uow.add('DELETE FROM memberships WHERE id = ?', [memberId]);
    },

    insertIdempotency(uow, actor, key, record) {
      return uow.add(
        'INSERT INTO idempotency_keys (key, actor, status, body_json, created_at, request_hash, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          `${actor}:${key}`,
          actor,
          record.status,
          JSON.stringify(record.body),
          record.created_at,
          nullable(record.request_hash),
          nullable(record.request_id)
        ]
      );
    },

    findIdempotency(actor, key) {
      const row = database.prepare(
        'SELECT status, body_json, created_at, request_hash, request_id FROM idempotency_keys WHERE actor = ? AND key = ?'
      ).get(actor, `${actor}:${key}`);
      if (!row) return null;
      return {
        status: row.status,
        body: JSON.parse(row.body_json),
        created_at: row.created_at,
        request_hash: row.request_hash ?? null,
        request_id: row.request_id ?? null
      };
    },

    insertTask(uow, task) {
      return uow.add(
        'INSERT INTO tasks (id, project_id, project_prefix, project_number, record_kind, title, brief, dri, priority, due_at, current_step, state, version, created_at, updated_at, blocked_by, lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, archived_at, lease_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          task.id, task.project_id, task.project_prefix, task.project_number, task.record_kind,
          task.title, task.brief, task.dri, task.priority, nullable(task.due_at),
          task.current_step, task.state, task.version, task.created_at, task.updated_at,
          nullable(task.blocked_by), nullable(task.lease_owner), nullable(task.lease_expires_at),
          nullable(task.lease_heartbeat_at), nullable(task.workspace), nullable(task.branch),
          nullable(task.archived_at), leaseGenerationValue(task.lease_generation)
        ]
      );
    },

    updateTask(uow, task, expectedVersion) {
      // Explicit full-row replacement remains available for versioned callers
      // and tests. Server write paths use field-specific conditional updates so
      // a stale snapshot cannot overwrite non-versioned Heartbeat fields.
      return uow.add(
        'UPDATE tasks SET project_id = ?, project_prefix = ?, project_number = ?, record_kind = ?, title = ?, brief = ?, dri = ?, priority = ?, due_at = ?, current_step = ?, state = ?, version = ?, created_at = ?, updated_at = ?, blocked_by = ?, lease_owner = ?, lease_expires_at = ?, lease_heartbeat_at = ?, workspace = ?, branch = ?, archived_at = ? WHERE id = ? AND mission_id IS NULL AND version = ?',
        [
          task.project_id, task.project_prefix, task.project_number, task.record_kind,
          task.title, task.brief, task.dri, task.priority, nullable(task.due_at),
          task.current_step, task.state, task.version, task.created_at, task.updated_at,
          nullable(task.blocked_by), nullable(task.lease_owner), nullable(task.lease_expires_at),
          nullable(task.lease_heartbeat_at), nullable(task.workspace), nullable(task.branch),
          nullable(task.archived_at), task.id, expectedVersion
        ],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), { status: 409, code: 'TASK_VERSION_CONFLICT', details: { ticket: task.ticket } })
        }
      );
    },

    archiveTask(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET archived_at = ?, version = version + 1, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL WHERE id = ? AND mission_id IS NULL AND version = ?',
        [nullable(task.archived_at), task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    restoreTask(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ? AND mission_id IS NULL AND version = ?',
        [task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    updateTaskActivity(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET current_step = ?, dri = ?, version = version + 1, updated_at = ? WHERE id = ? AND mission_id IS NULL AND version = ?',
        [task.current_step, task.dri, task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    updateTaskTransition(uow, task, expectedVersion, clearLeaseFields = false) {
      const leaseAssignments = clearLeaseFields
        ? ', lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL'
        : '';
      return uow.add(
        `UPDATE tasks SET state = ?, current_step = ?, dri = ?, blocked_by = ?, version = version + 1, updated_at = ?${leaseAssignments} WHERE id = ? AND mission_id IS NULL AND version = ?`,
        [task.state, task.current_step, task.dri, nullable(task.blocked_by), task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    resolveDependentTask(uow, task, expectedVersion) {
      return uow.add(
        "UPDATE tasks SET state = 'ready', blocked_by = NULL, version = version + 1, updated_at = ? WHERE id = ? AND mission_id IS NULL AND version = ?",
        [task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    bumpTaskVersion(uow, task, expectedVersion) {
      return uow.add(
        'UPDATE tasks SET version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
        [task.updated_at, task.id, expectedVersion],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('Task version conflict'), {
            status: 409,
            code: 'TASK_VERSION_CONFLICT',
            details: { ticket: task.ticket }
          })
        }
      );
    },

    claimLease(uow, task, expectedVersion, expectedGeneration) {
      const generation = leaseGenerationValue(expectedGeneration);
      return uow.add(
        "UPDATE tasks SET state = 'in_progress', version = version + 1, updated_at = ?, lease_owner = ?, lease_expires_at = ?, lease_heartbeat_at = ?, workspace = ?, branch = ?, lease_generation = lease_generation + 1 WHERE id = ? AND mission_id IS NULL AND version = ? AND state = 'ready' AND archived_at IS NULL AND lease_generation = ? AND lease_generation < ?",
        [
          task.updated_at,
          task.lease_owner,
          task.lease_expires_at,
          task.lease_heartbeat_at,
          nullable(task.workspace),
          nullable(task.branch),
          task.id,
          expectedVersion,
          generation,
          MAX_LEASE_GENERATION
        ],
        {
          assertChanges: 1,
          assertError: () => generation >= MAX_LEASE_GENERATION
            ? leaseConflictError(task.ticket, '租约代际已达安全整数上限')
            : Object.assign(new Error('Task version conflict'), {
              status: 409,
              code: 'TASK_VERSION_CONFLICT',
              details: { ticket: task.ticket }
            })
        }
      );
    },

    renewLease(uow, task, expectedGeneration, nowIso, expectedVersion = null) {
      const generation = leaseGenerationValue(expectedGeneration);
      const hasExpectedVersion = expectedVersion !== null && expectedVersion !== undefined;
      const sql = `UPDATE tasks SET
        lease_expires_at = CASE WHEN julianday(lease_expires_at) < julianday(?) THEN ? ELSE lease_expires_at END,
        lease_heartbeat_at = ?
        WHERE id = ? AND mission_id IS NULL AND state = 'in_progress' AND lease_owner = ? AND lease_generation = ?
          AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday(?)${hasExpectedVersion ? ' AND version = ?' : ''}`;
      const values = [
        task.lease_expires_at,
        task.lease_expires_at,
        task.lease_heartbeat_at,
        task.id,
        task.lease_owner,
        generation,
        nowIso
      ];
      if (hasExpectedVersion) values.push(Number(expectedVersion));
      return uow.add(
        sql,
        values,
        {
          assertChanges: 1,
          assertError: () => leaseConflictError(task.ticket)
        }
      );
    },

    releaseLease(uow, task, expectedVersion, expectedOwner, expectedGeneration) {
      const generation = leaseGenerationValue(expectedGeneration);
      return uow.add(
        "UPDATE tasks SET state = 'ready', version = version + 1, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL WHERE id = ? AND mission_id IS NULL AND version = ? AND state = 'in_progress' AND lease_owner = ? AND lease_generation = ?",
        [task.updated_at, task.id, expectedVersion, expectedOwner, generation],
        {
          assertChanges: 1,
          assertError: () => leaseConflictError(task.ticket)
        }
      );
    },

    recoverLease(uow, task, expectedVersion, expectedOwner, expectedGeneration, expectedExpiresAt, recoveryNow) {
      const generation = leaseGenerationValue(expectedGeneration);
      return uow.add(
        "UPDATE tasks SET state = 'ready', version = version + 1, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL, lease_heartbeat_at = NULL, workspace = NULL, branch = NULL WHERE id = ? AND mission_id IS NULL AND version = ? AND state = 'in_progress' AND lease_owner = ? AND lease_generation = ? AND lease_expires_at = ? AND julianday(lease_expires_at) <= julianday(?)",
        [task.updated_at, task.id, expectedVersion, expectedOwner, generation, expectedExpiresAt, recoveryNow],
        {
          assertChanges: 1,
          assertError: () => leaseConflictError(task.ticket, '租约状态已变化，无法过期恢复')
        }
      );
    },

    findTaskLease(taskId) {
      const row = database.prepare(
        'SELECT lease_owner, lease_expires_at, lease_heartbeat_at, workspace, branch, lease_generation FROM tasks WHERE id = ?'
      ).get(taskId);
      if (!row) return null;
      return {
        ...row,
        lease_generation: leaseGenerationValue(row.lease_generation)
      };
    },

    insertTaskEvent(uow, event) {
      return uow.add(
        'INSERT INTO task_events (id, task_id, action, actor, at, from_state, to_state, note, context_json, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          event.id, event.task_id, event.action, event.actor, event.at,
          nullable(event.from_state), nullable(event.to_state), event.note || '',
          JSON.stringify(event.context || {}), event.request_id
        ]
      );
    },

    insertAsk(uow, ask) {
      return uow.add(
        'INSERT INTO peer_asks (id, task_id, request_type, recipient_id, question, options_json, answer_json, status, created_by, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          ask.id, ask.task_id, ask.request_type, ask.recipient_id, ask.question,
          JSON.stringify(ask.options || []), ask.answer ? JSON.stringify(ask.answer) : null,
          ask.status, ask.created_by, ask.created_at, nullable(ask.answered_at)
        ]
      );
    },

    updateAsk(uow, ask, expectedStatus = 'open') {
      return uow.add(
        'UPDATE peer_asks SET answer_json = ?, status = ?, answered_at = ? WHERE id = ? AND status = ?',
        [ask.answer ? JSON.stringify(ask.answer) : null, ask.status, nullable(ask.answered_at), ask.id, expectedStatus],
        {
          assertChanges: 1,
          assertError: () => Object.assign(new Error('请求已经处理'), {
            status: 409,
            code: 'ASK_ALREADY_ANSWERED',
            details: { ask_id: ask.id }
          })
        }
      );
    }
  };
}
