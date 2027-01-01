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
import path from 'node:path';
import { createExecutionRepository } from './execution-repository.js';
import { createMissionBudgetRepository } from './mission-budget-repository.js';
import { hasBudgetSchema } from './budget-schema.js';
import { runtimeMatrix, snapshotForRun } from './runtime-catalog.js';
import {
  buildAgentProfileSnapshot as buildProfileSnapshot,
  canonicalJson,
  hashMissionPlan,
  hashProjectCharter,
  isJsonObject,
  isValidCredentialReference,
  normalizeProfileConfig,
  validateProfileConfig
} from './mission-domain.js';
import {
  ACTIVE_MISSION_STATES, PLAN_SCHEMA_VERSION, PLAN_VALIDATOR_VERSION,
  validatePlannerProfile
} from './mission-plan-validator.js';
import {
  PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
  PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND,
  providerRateLimitDecisionIsCurrent,
  providerRateLimitDecisions,
  readProviderRateLimitState
} from './provider-rate-limit-state.js';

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
function identifierValue(value, max = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.isWellFormed() && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
}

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

function mapMissionTaskRow(row) {
  return {
    id: row.id,
    ticket: `${row.project_prefix}-${row.project_number}`,
    projectId: row.project_id,
    projectPrefix: row.project_prefix,
    projectNumber: Number(row.project_number),
    recordKind: row.record_kind,
    title: row.title,
    brief: row.brief,
    dri: row.dri,
    priority: row.priority,
    dueAt: row.due_at ?? null,
    currentStep: row.current_step,
    state: row.state,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    blockedBy: row.blocked_by ?? null,
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: row.lease_expires_at ?? null,
    leaseHeartbeatAt: row.lease_heartbeat_at ?? null,
    leaseGeneration: Number(row.lease_generation),
    workspace: row.workspace ?? null,
    branch: row.branch ?? null,
    archivedAt: row.archived_at ?? null,
    missionId: row.mission_id ?? null,
    workstreamKey: row.workstream_key ?? null,
    sourcePlanId: row.source_plan_id ?? null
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

  const budget = hasBudgetSchema(database)
    ? createMissionBudgetRepository({
      database, currentTime, runTransaction, generatedId
    })
    : null;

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

  function captureCleanupResolution({
    projectId, missionId, type, outcome, resolution, capturedAt
  }) {
    if (outcome !== 'approved' || resolution === null
        || !['final_acceptance', 'synthesis_exception'].includes(type)
        || !Array.isArray(resolution.workspaceIds)
        || resolution.workspaceIds.length === 0) {
      return resolution;
    }
    if (!database.prepare(`SELECT 1 AS found FROM sqlite_master
      WHERE type='table' AND name='managed_worktrees'`).get()) {
      return resolution;
    }
    const workspaces = {};
    for (const workspaceId of resolution.workspaceIds) {
      if (typeof workspaceId !== 'string' || !workspaceId.trim()) continue;
      const managed = database.prepare(`SELECT * FROM managed_worktrees
        WHERE project_id=? AND mission_id=? AND id=?`).get(
        projectId, missionId, workspaceId
      );
      if (!managed) {
        workspaces[workspaceId] = null;
        continue;
      }
      const run = managed.run_id
        ? database.prepare(`SELECT id,attempt,lease_generation,state,head_commit
            FROM agent_runs WHERE project_id=? AND mission_id=? AND id=?`).get(
          projectId, missionId, managed.run_id
        )
        : null;
      const finals = database.prepare(`SELECT id,head_commit,branch,attempt,
          generation,verification_status,delivery_state,evidence_digest
        FROM run_snapshots
        WHERE project_id=? AND mission_id=? AND workspace_id=?
          AND phase='final'
        ORDER BY created_at,id`).all(projectId, missionId, workspaceId);
      const verifiedFinal = finals.length === 1
        && finals[0].verification_status === 'passed'
        && ['deliverable', 'consumed'].includes(finals[0].delivery_state)
        ? finals[0] : null;
      workspaces[workspaceId] = {
        schemaVersion: 1,
        projectId,
        missionId,
        workspaceId,
        ownerKind: managed.owner_kind,
        path: managed.path,
        pathKey: managed.path_key,
        managedStateAtResolution: managed.state,
        gitAdminPath: managed.git_admin_path ?? null,
        runId: managed.run_id ?? null,
        attempt: managed.attempt ?? run?.attempt ?? null,
        generation: run?.lease_generation ?? null,
        runStateAtResolution: run?.state ?? null,
        version: verifiedFinal?.head_commit
          ?? run?.head_commit ?? managed.base_commit,
        branch: verifiedFinal?.branch ?? managed.branch,
        snapshotId: verifiedFinal?.id ?? null,
        snapshotVerificationStatus: verifiedFinal?.verification_status ?? null,
        snapshotDeliveryState: verifiedFinal?.delivery_state ?? null,
        snapshotEvidenceDigest: verifiedFinal?.evidence_digest ?? null,
        capturedAt
      };
    }
    const { cleanupBindings: _untrusted, ...baseResolution } = resolution;
    return {
      ...baseResolution,
      cleanupBindings: {
        schemaVersion: 1,
        capturedBy: 'trusted-server-decision-transaction',
        workspaces
      }
    };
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

  function addMissionEvent(uow, {
    projectId, missionId, type, summary, payload = {}, createdAt = currentTime(),
    requestId = null, runId = null, source = 'server'
  }) {
    const eventId = generatedId('event');
    const safeType = requireNonEmptyString(type, 'event.type', 'INVALID_MISSION_EVENT');
    const safeSummary = requireNonEmptyString(summary, 'event.summary', 'INVALID_MISSION_EVENT');
    const payloadJson = canonicalJson(normalizeJsonObjectInput(payload, 'event.payload', 'INVALID_MISSION_EVENT'));
    uow.add(
      `INSERT INTO run_events
         (id, project_id, mission_id, run_id, type, sequence, source, summary, payload_json, created_at, request_id)
       SELECT ?, ?, ?, ?, ?, last_sequence + 1, ?, ?, ?, ?, ?
       FROM (SELECT COALESCE(MAX(sequence), 0) AS last_sequence FROM run_events WHERE mission_id = ?)
       WHERE last_sequence < 9007199254740991`,
      [eventId, projectId, missionId, runId, safeType, source, safeSummary, payloadJson,
        createdAt, requestId, missionId],
      { assertChanges: 1, assertError: () => repositoryError(409, 'EVENT_SEQUENCE_EXHAUSTED', '无法分配 Mission 事件序号') }
    );
    return { id: eventId, type: safeType, summary: safeSummary, createdAt };
  }

  function missionCommandTransaction(operation, input, actor, work) {
    requireInputObject(input);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_MISSION_COMMAND');
    const missionId = requireNonEmptyString(input.missionId, 'missionId', 'INVALID_MISSION_COMMAND');
    const actorName = requireNonEmptyString(actor, 'actor', 'INVALID_MISSION_COMMAND');
    const idempotencyKey = requireNonEmptyString(input.idempotencyKey, 'idempotencyKey', 'INVALID_MISSION_COMMAND');
    if (idempotencyKey.length > 256) {
      throw invalidArgument('INVALID_MISSION_COMMAND', 'idempotencyKey 超过 256 字符');
    }
    const requestId = input.requestId ?? null;
    if (requestId !== null) requireNonEmptyString(requestId, 'requestId', 'INVALID_MISSION_COMMAND');
    const { actor: _actor, idempotencyKey: _key, requestId: _requestId, ...body } = input;
    const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
    const key = 'mission-v1-' + digest([projectId, missionId, idempotencyKey]);
    let hash;
    try { hash = digest({ operation, body }); }
    catch { throw invalidArgument('INVALID_MISSION_COMMAND', 'Mission 命令参数必须是合法 JSON'); }
    return runTransaction((uow) => {
      requireProject(projectId);
      requireMission(projectId, missionId);
      const prior = database.prepare(
        'SELECT request_hash, body_json FROM idempotency_keys WHERE key = ? AND actor = ?'
      ).get(key, actorName);
      if (prior) {
        if (prior.request_hash !== hash) {
          throw repositoryError(409, 'IDEMPOTENCY_KEY_CONFLICT', '相同 Mission 请求键已用于其他操作或内容');
        }
        return { ...JSON.parse(prior.body_json), replayed: true };
      }
      const result = work(uow, {
        projectId, missionId, actor: actorName, requestId, now: currentTime()
      });
      if (!isJsonObject(result)) throw repositoryError(500, 'INVALID_MISSION_COMMAND', 'Mission 命令必须返回对象');
      if (typeof result.then === 'function') {
        throw repositoryError(400, 'ASYNC_MISSION_TRANSACTION_FORBIDDEN', 'Mission 写事务不允许异步回调');
      }
      const receipt = { ...result, replayed: false };
      uow.add(
        `INSERT INTO idempotency_keys
          (key, actor, status, body_json, created_at, request_hash, request_id)
         VALUES (?, ?, 200, ?, ?, ?, ?)`,
        [key, actorName, canonicalJson(receipt), currentTime(), hash, requestId],
        { assertChanges: 1 }
      );
      return receipt;
    });
  }

  function peekMissionCommand({ operation, input, actor }) {
    requireInputObject(input);
    const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_MISSION_COMMAND');
    const missionId = requireNonEmptyString(input.missionId, 'missionId', 'INVALID_MISSION_COMMAND');
    const actorName = requireNonEmptyString(actor, 'actor', 'INVALID_MISSION_COMMAND');
    const idempotencyKey = requireNonEmptyString(
      input.idempotencyKey, 'idempotencyKey', 'INVALID_MISSION_COMMAND'
    );
    if (idempotencyKey.length > 256) {
      throw invalidArgument('INVALID_MISSION_COMMAND', 'idempotencyKey 超过 256 字符');
    }
    const { actor: _actor, idempotencyKey: _key, requestId: _requestId, ...body } = input;
    const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
    const key = 'mission-v1-' + digest([projectId, missionId, idempotencyKey]);
    const hash = digest({ operation, body });
    const prior = database.prepare(
      'SELECT request_hash, body_json FROM idempotency_keys WHERE key = ? AND actor = ?'
    ).get(key, actorName);
    if (!prior) return null;
    if (prior.request_hash !== hash) {
      throw repositoryError(409, 'IDEMPOTENCY_KEY_CONFLICT',
        '相同 Mission 请求键已用于其他操作或内容');
    }
    return { ...JSON.parse(prior.body_json), replayed: true };
  }

  function planningState(projectId, missionId) {
    const projectRaw = database.prepare(
      'SELECT id, prefix, title, owner, archived_at FROM projects WHERE id = ?'
    ).get(projectId);
    if (!projectRaw) throw repositoryError(404, 'PROJECT_NOT_FOUND', '项目不存在', { projectId });
    const missionRaw = database.prepare(
      'SELECT * FROM missions WHERE project_id = ? AND id = ?'
    ).get(projectId, missionId);
    if (!missionRaw) {
      throw repositoryError(404, 'MISSION_NOT_FOUND', 'Mission 不存在', { projectId, missionId });
    }
    const charterRaw = charterRow(projectId, missionRaw.charter_version);
    const latestCharterRaw = database.prepare(`
      SELECT * FROM project_charters WHERE project_id = ? ORDER BY version DESC LIMIT 1
    `).get(projectId);
    const profileRows = database.prepare(`
      SELECT * FROM agent_profiles WHERE project_id = ? ORDER BY id ASC
    `).all(projectId);
    return {
      projectRaw,
      project: {
        id: projectRaw.id,
        prefix: projectRaw.prefix,
        title: projectRaw.title,
        owner: projectRaw.owner,
        archivedAt: projectRaw.archived_at ?? null
      },
      missionRaw,
      mission: mapMissionRow(missionRaw),
      charter: charterRaw ? mapProjectCharterRow(charterRaw) : null,
      latestCharter: latestCharterRaw ? mapProjectCharterRow(latestCharterRaw) : null,
      profiles: profileRows.map(mapAgentProfileRow)
    };
  }

  function normalizeServiceValidation(planId, schemaVersion, planHash, validatedAt, validation) {
    if (!isJsonObject(validation) || !['valid', 'invalid'].includes(validation.outcome)
        || !Array.isArray(validation.errors) || !Array.isArray(validation.warnings)
        || !isJsonObject(validation.evidence)
        || !/^[a-f0-9]{64}$/.test(validation.evidence.fingerprint || '')) {
      throw repositoryError(500, 'INVALID_PLAN_VALIDATOR_RESULT', '服务端 Plan 校验器返回了无效结果');
    }
    if (validation.outcome === 'valid' && validation.errors.length !== 0) {
      throw repositoryError(500, 'INVALID_PLAN_VALIDATOR_RESULT', 'valid 校验结果包含错误');
    }
    if (validation.outcome === 'invalid' && validation.errors.length === 0) {
      throw repositoryError(500, 'INVALID_PLAN_VALIDATOR_RESULT', 'invalid 校验结果缺少错误');
    }
    return {
      plan_id: planId,
      plan_hash: planHash,
      schema_version: schemaVersion,
      validator_version: validation.evidence.validatorVersion || PLAN_VALIDATOR_VERSION,
      outcome: validation.outcome,
      errors: validation.errors,
      warnings: validation.warnings,
      validated_at: validatedAt,
      evidence: validation.evidence,
      topology: validation.topology || { order: [], batches: [] },
      review_triggers: validation.reviewTriggers || [],
      budget_totals: validation.budgetTotals || {},
      ...(validation.reviewResolution ? { review_resolution: validation.reviewResolution } : {})
    };
  }

  function planValidationContext(projectId, missionId) {
    return planningState(projectId, missionId);
  }

  function requireSyncValidation(value) {
    if (!isJsonObject(value)) throw repositoryError(500, 'INVALID_PLAN_VALIDATOR_RESULT', 'Plan 校验器必须返回对象');
    if (typeof value.then === 'function') {
      throw repositoryError(400, 'ASYNC_PLAN_VALIDATION_FORBIDDEN', 'Plan 校验回调必须在写事务内同步完成');
    }
    return value;
  }

  function validatePlanWith(validate, context, plan) {
    if (typeof validate !== 'function') {
      throw invalidArgument('PLAN_VALIDATOR_REQUIRED', '缺少服务端 Plan 校验器');
    }
    return requireSyncValidation(validate({ ...context, plan }));
  }

  function requireNoActiveExecution(projectId, missionId, code = 'MISSION_ACTIVE_WORK_REQUIRES_RECOVERY') {
    const run = database.prepare(`
      SELECT r.id, r.state, d.status AS dispatch_status
      FROM agent_runs r LEFT JOIN run_dispatches d ON d.run_id = r.id
      WHERE r.project_id = ? AND r.mission_id = ?
        AND (r.state NOT IN ('completed', 'failed', 'cancelled')
          OR (d.run_id IS NOT NULL AND d.status <> 'closed'))
      LIMIT 1
    `).get(projectId, missionId);
    if (run) {
      throw repositoryError(409, code, 'Mission 仍有未关闭或待核实的 Run，不能只修改状态声称已停止', {
        projectId, missionId, runId: run.id, runState: run.state, dispatchStatus: run.dispatch_status ?? null
      });
    }
    const task = database.prepare(`
      SELECT id, state, lease_owner FROM tasks
      WHERE project_id = ? AND mission_id = ? AND (state = 'in_progress' OR lease_owner IS NOT NULL)
      LIMIT 1
    `).get(projectId, missionId);
    if (task) {
      throw repositoryError(409, code, 'Mission 仍有活动 Task Lease，不能释放或忽略', {
        projectId, missionId, taskId: task.id, taskState: task.state
      });
    }
  }

  function pendingPlanApprovals(projectId, missionId) {
    return database.prepare(`
      SELECT * FROM human_decisions
      WHERE project_id = ? AND mission_id = ? AND type = 'plan_approval' AND status = 'pending'
      ORDER BY requested_at ASC, id ASC
    `).all(projectId, missionId);
  }

  function cancelPendingDecisionRows(uow, rows, actor, at, requestId) {
    const cancelled = [];
    for (const row of rows) {
      uow.add(
        `UPDATE human_decisions SET status = 'cancelled', resolved_by = ?, resolved_at = ?,
          resolution_json = NULL
         WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'pending'`,
        [actor, at, row.id, row.project_id, row.mission_id],
        { assertChanges: 1, assertError: () => repositoryError(409, 'DECISION_ALREADY_RESOLVED',
          'Decision 已被其他命令处理', { decisionId: row.id }) }
      );
      const mapped = mapHumanDecisionRow({
        ...row, status: 'cancelled', resolved_by: actor, resolved_at: at, resolution_json: null
      });
      addDecisionEvent(uow, mapped, requestId);
      cancelled.push(mapped);
    }
    return cancelled;
  }

  function planReviewJournal(plan) {
    const fingerprint = plan.validationResult?.evidence?.fingerprint ?? null;
    if (!fingerprint) return { completed: [], escalated: [] };
    const rows = database.prepare(`
      SELECT sequence, type, payload_json FROM run_events
      WHERE project_id = ? AND mission_id = ? AND source = 'server'
        AND type IN ('plan.review.completed', 'plan.review.escalated')
      ORDER BY sequence ASC, id ASC
    `).all(plan.projectId, plan.missionId);
    const completed = [];
    const escalated = [];
    for (const row of rows) {
      const payload = parseStoredJsonObject(
        row.payload_json, 'run_events.payload_json', 'PLAN_REVIEW_EVIDENCE_INVALID'
      );
      if (payload.planId !== plan.id
          || payload.planVersion !== plan.version
          || payload.planHash !== plan.planHash
          || payload.evidenceFingerprint !== fingerprint) continue;
      if (row.type === 'plan.review.completed') {
        if (typeof payload.reviewerId !== 'string' || !payload.reviewerId.trim()
            || !['approve', 'changes_required', 'reject'].includes(payload.verdict)) {
          throw repositoryError(409, 'PLAN_REVIEW_EVIDENCE_INVALID',
            '服务端 Reviewer 事件缺少有效身份或结论');
        }
        completed.push(payload);
      } else {
        if (typeof payload.decisionId !== 'string' || !payload.decisionId.trim()) {
          throw repositoryError(409, 'PLAN_REVIEW_EVIDENCE_INVALID',
            '服务端审查升级事件缺少 Decision 绑定');
        }
        escalated.push(payload);
      }
    }
    return { completed, escalated };
  }

  function planReviewHumanState(plan) {
    const trusted = planReviewJournal(plan).escalated;
    if (trusted.length === 0) return { status: 'none' };
    const decisions = [];
    for (const event of trusted) {
      const row = decisionRow(plan.projectId, plan.missionId, event.decisionId);
      if (!row || row.plan_id !== plan.id
          || !['clarification', 'scope_conflict'].includes(row.type)) {
        throw repositoryError(409, 'PLAN_REVIEW_PROVENANCE_INVALID',
          '审查升级事件绑定的 Decision 与当前 Plan 不一致');
      }
      decisions.push(mapHumanDecisionRow(row));
    }
    const pending = decisions.filter(decision => decision.status === 'pending');
    if (pending.length) {
      const unique = [...new Map(pending.map(decision => [decision.id, decision])).values()];
      if (unique.length !== 1) {
        throw repositoryError(409, 'PLAN_REVIEW_PROVENANCE_CONFLICT',
          '同一 Plan 存在多个可信的 pending 审查决定');
      }
      return { status: 'pending', decision: unique[0] };
    }
    const outcomes = new Map();
    for (const decision of decisions) {
      if (['expired', 'cancelled'].includes(decision.status)) continue;
      if (decision.status === 'rejected') {
        outcomes.set('rejected', decision);
        continue;
      }
      if (decision.status !== 'approved') continue;
      const action = decision.resolution?.decision;
      if (action === 'allow_original') outcomes.set('allow_original', decision);
      else if (action === 'accept_findings') outcomes.set('changes_required', decision);
      else if (action === 'reject_plan') outcomes.set('rejected', decision);
      else outcomes.set('invalid_resolution', decision);
    }
    if (outcomes.size > 1) {
      throw repositoryError(409, 'PLAN_REVIEW_PROVENANCE_CONFLICT',
        '同一 Plan 的可信人工审查结论互相冲突');
    }
    if (outcomes.has('invalid_resolution')) {
      return { status: 'invalid_resolution', decision: outcomes.get('invalid_resolution') };
    }
    if (outcomes.has('rejected')) return { status: 'rejected', decision: outcomes.get('rejected') };
    if (outcomes.has('changes_required')) {
      return { status: 'changes_required', decision: outcomes.get('changes_required') };
    }
    if (outcomes.has('allow_original')) {
      return { status: 'allow_original', decision: outcomes.get('allow_original') };
    }
    return { status: 'none' };
  }

  function requirePlanReviewResolved(plan) {
    const triggers = plan.validationResult?.review_triggers || [];
    if (triggers.length === 0) return { required: false, status: 'not_required' };
    if (plan.validationResult?.review_resolution?.status === 'addressed') {
      return { required: true, status: 'addressed', ...plan.validationResult.review_resolution };
    }
    const human = planReviewHumanState(plan);
    if (human.status === 'pending') {
      throw repositoryError(409, 'PLAN_REVIEW_PENDING', 'Plan 审查人工决策尚未解决', {
        decisionId: human.decision.id
      });
    }
    if (human.status === 'rejected') {
      throw repositoryError(409, 'PLAN_REVIEW_REJECTED', '人工已拒绝当前 Plan 的审查结果', {
        decisionId: human.decision.id
      });
    }
    if (human.status === 'changes_required') {
      throw repositoryError(409, 'PLAN_REVIEW_CHANGES_REQUIRED',
        '人工接受审查发现，必须重新规划并生成新版本', {
          decisionId: human.decision.id
        });
    }
    if (human.status === 'invalid_resolution') {
      throw repositoryError(409, 'PLAN_REVIEW_RESOLUTION_INVALID',
        '审查决定必须明确选择 allow_original、accept_findings 或 reject_plan', {
          decisionId: human.decision.id
        });
    }
    if (human.status === 'allow_original') {
      return {
        required: true, status: 'human_approved', decisionId: human.decision.id,
        resolution: 'allow_original'
      };
    }
    const reviews = planReviewJournal(plan).completed;
    if (reviews.some(review => review.verdict === 'reject')) {
      throw repositoryError(409, 'PLAN_REVIEW_REJECTED', 'Reviewer 已拒绝当前 Plan');
    }
    if (reviews.some(review => review.verdict === 'changes_required')) {
      throw repositoryError(409, 'PLAN_REVIEW_CHANGES_REQUIRED', 'Reviewer 要求修订后才能申请批准');
    }
    if (reviews.length > 0 && reviews.every(review => review.verdict === 'approve')) {
      return {
        required: true, status: 'reviewer_approved',
        reviewerIds: reviews.map(review => review.reviewerId)
      };
    }
    throw repositoryError(409, 'PLAN_REVIEW_REQUIRED', 'Plan 存在明确审查触发点，但尚未完成有界审查', {
      triggers: triggers.map(trigger => trigger.code)
    });
  }

  function createHumanDecision(input) {
    requireInputObject(input);
    const id = generatedId('decision', input.id);
    if (hasOwn(input, 'requestedAt') && input.requestedAt !== null && input.requestedAt !== undefined) {
      throw invalidArgument('INVALID_DECISION', 'requestedAt 由内部时钟生成，不能由调用方提供');
    }
    const common = decisionCommonValidation(input, GENERIC_DECISION_TYPES);
    if ([
      PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
      PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND
    ].includes(common.context?.kind)) {
      throw repositoryError(409, 'USE_PROVIDER_RATE_LIMIT_RECOVERY_SERVICE',
        'Provider 限流恢复决定必须通过受信治理服务申请');
    }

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
      if ([
        PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
        PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND
      ].includes(current.context?.kind)) {
        const provider = current.context.provider;
        const closing = outcome === 'cancelled';
        if (!closing && (typeof provider !== 'string'
            || !providerRateLimitDecisionIsCurrent(
              database, row, provider, currentTime()
            ))) {
          throw repositoryError(409, 'RATE_LIMIT_DECISION_STALE',
            'Provider 限流状态已变化或决定不属于当前处置事实', {
              decisionId,
              provider: typeof provider === 'string' ? provider : null
            });
        }
        if (outcome === 'approved' && resolution?.action !== 'retry') {
          throw invalidArgument('INVALID_PROVIDER_RATE_LIMIT_RESOLUTION',
            '批准 Provider 限流决定必须显式选择 retry');
        }
      }
      if (current.context?.kind === 'run_failure_policy'
          && outcome === 'approved'
          && !['retry', 'keep_blocked', 'abandon_attempt']
            .includes(resolution?.action)) {
        throw invalidArgument('INVALID_RUN_FAILURE_RESOLUTION',
          '批准 Run 失败决定必须显式选择 retry、keep_blocked 或 abandon_attempt');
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
      if (resolution !== null) {
        resolution = captureCleanupResolution({
          projectId,
          missionId,
          type: current.type,
          outcome,
          resolution,
          capturedAt: resolvedAt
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

  function startMissionPlanning(input, gate = null) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('startPlanning', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (state.project.archivedAt) {
        throw repositoryError(409, 'PROJECT_ARCHIVED', '项目已归档，不能开始规划');
      }
      if (state.mission.state !== 'draft') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 draft Mission 可以开始规划', {
          state: state.mission.state
        });
      }
      if (!state.latestCharter || state.latestCharter.version !== state.mission.charterVersion) {
        throw repositoryError(409, 'MISSION_CHARTER_STALE', 'Mission 绑定章程不是项目当前版本', {
          charterVersion: state.mission.charterVersion,
          currentCharterVersion: state.latestCharter?.version ?? null
        });
      }
      if (!state.mission.leadAgentId) {
        throw repositoryError(409, 'MISSION_PLANNER_REQUIRED', '开始规划前必须指定 Lead Planner Profile');
      }
      const plannerRaw = profileRow(command.projectId, state.mission.leadAgentId);
      const planner = plannerRaw ? mapAgentProfileRow(plannerRaw) : null;
      validatePlannerProfile(planner);
      const plannerSnapshot = buildProfileSnapshot(planner);
      const binding = capabilityMatrix.inspectSnapshot(plannerSnapshot);
      if (binding.reason !== 'matched') {
        throw repositoryError(409, 'PLANNER_PROFILE_REQUIRED', 'Lead Planner Profile 缺少兼容的 Runtime 绑定', {
          profileId: planner.id,
          reason: binding.reason
        });
      }
      const active = database.prepare(`
        SELECT id, state FROM missions
        WHERE project_id = ? AND id <> ? AND state IN (${ACTIVE_MISSION_STATES.map(() => '?').join(',')})
        ORDER BY created_at ASC, id ASC LIMIT 1
      `).get(command.projectId, command.missionId, ...ACTIVE_MISSION_STATES);
      if (active) {
        throw repositoryError(409, 'MISSION_ACTIVE_CONFLICT', '当前 Project 已有活动 Mission', {
          projectId: command.projectId, activeMissionId: active.id, activeState: active.state
        });
      }
      const gateResult = gate ? gate.enforce(uow, command, state) : null;
      const normalizedWorkspaceRoot = gateResult?.workspaceRoot ?? null;
      if (normalizedWorkspaceRoot !== null
          && (typeof normalizedWorkspaceRoot !== 'string'
            || !path.isAbsolute(normalizedWorkspaceRoot))) {
        throw repositoryError(409, 'WORKSPACE_UNSAFE',
          'Git Preflight 没有返回可持久化的主仓库规范路径');
      }
      const reason = input.reason === undefined
        ? '开始规划 Mission'
        : requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
      uow.add(
        `UPDATE missions SET state = 'planning', started_at = COALESCE(started_at, ?),
           workspace_root = COALESCE(?, workspace_root), updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'draft'`,
        [command.now, normalizedWorkspaceRoot, command.now,
          command.projectId, command.missionId],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化', { projectId: command.projectId, missionId: command.missionId }) }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.planning_started', summary: '开始规划 Mission',
        payload: {
          from: 'draft', to: 'planning', actor, reason,
          plannerProfileId: planner.id, plannerProfileVersion: planner.version,
          runtimeCapabilityRevision: binding.row.revision
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({
          ...state.missionRaw, state: 'planning',
          workspace_root: normalizedWorkspaceRoot ?? state.missionRaw.workspace_root,
          started_at: state.missionRaw.started_at ?? command.now, updated_at: command.now
        }),
        planner: {
          profileId: planner.id, profileVersion: planner.version,
          runtimeCapabilityRevision: binding.row.revision
        },
        eventIds: [event.id]
      };
    });
  }

  function reopenMissionPlanning(input) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('reopenPlanning', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (!['awaiting_plan_approval', 'running'].includes(state.mission.state)) {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '当前 Mission 状态不能重新进入规划', {
          state: state.mission.state
        });
      }
      if (state.mission.state === 'running') requireNoActiveExecution(command.projectId, command.missionId);
      const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
      const cancelled = cancelPendingDecisionRows(
        uow, pendingPlanApprovals(command.projectId, command.missionId),
        actor, command.now, command.requestId
      );
      uow.add(
        `UPDATE missions SET state = 'planning', updated_at = ?
         WHERE project_id = ? AND id = ? AND state = ?`,
        [command.now, command.projectId, command.missionId, state.mission.state],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.planning_reopened', summary: '重新进入规划，旧批准请求失效',
        payload: {
          from: state.mission.state, to: 'planning', actor, reason,
          cancelledDecisionIds: cancelled.map(item => item.id)
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({ ...state.missionRaw, state: 'planning', updated_at: command.now }),
        cancelledDecisions: cancelled,
        eventIds: [event.id]
      };
    });
  }

  function submitMissionPlanDraft(input, validate) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const expectedLatestVersion = requireExplicitVersionExpectation(
      input, 'expectedLatestVersion', 'INVALID_PLAN_EXPECTATION'
    );
    const schemaVersion = requireSafePositiveInteger(input.schemaVersion, 'schemaVersion', 'INVALID_PLAN');
    if (schemaVersion !== PLAN_SCHEMA_VERSION) {
      throw invalidArgument('UNSUPPORTED_PLAN_SCHEMA_VERSION',
        `业务入口只支持 schema_version=${PLAN_SCHEMA_VERSION}`);
    }
    const planJson = validatePlanDraftEnvelope(input.plan);
    const submittedPlan = JSON.parse(planJson);
    if (submittedPlan.planning?.revision !== 0) {
      throw invalidArgument('INVALID_PLAN_REVISION', '直接提交的 Plan 必须是 revision=0；自动修订由审查事务创建');
    }
    const planHash = hashMissionPlan({ schema_version: schemaVersion, plan: submittedPlan });
    return missionCommandTransaction('submitPlanDraft', input, actor, (uow, command) => {
      const state = planValidationContext(command.projectId, command.missionId);
      if (state.mission.state !== 'planning') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 planning Mission 可以提交 Plan 草案', {
          state: state.mission.state
        });
      }
      const latest = latestPlanRow(command.projectId, command.missionId);
      const currentVersion = latest ? Number(latest.version) : null;
      if (currentVersion !== expectedLatestVersion) {
        throw repositoryError(409, 'PLAN_VERSION_CONFLICT', 'Mission Plan 最新版本与预期不一致', {
          expectedLatestVersion, currentVersion
        });
      }
      if (currentVersion === Number.MAX_SAFE_INTEGER) {
        throw repositoryError(409, 'PLAN_VERSION_LIMIT', 'Mission Plan 版本号已达上限');
      }
      if (database.prepare(`
        SELECT 1 AS found FROM mission_plans
        WHERE project_id = ? AND mission_id = ?
          AND json_extract(plan_json, '$.planning.proposal_id') = ?
        LIMIT 1
      `).get(command.projectId, command.missionId, submittedPlan.planning.proposal_id)) {
        throw repositoryError(409, 'PLAN_PROPOSAL_REUSED', '同一 Mission 不能重复使用 proposal_id');
      }
      const validation = validatePlanWith(validate, state, submittedPlan);
      const planId = generatedId('plan');
      const version = currentVersion === null ? 1 : currentVersion + 1;
      const validationRecord = normalizeServiceValidation(
        planId, schemaVersion, planHash, command.now, validation
      );
      const validationJson = canonicalJson(validationRecord);
      const createdBy = state.mission.leadAgentId;
      uow.add(
        `INSERT INTO mission_plans (
          id, project_id, mission_id, version, schema_version, plan_json, plan_hash,
          status, validation_result_json, validated_at, approval_decision_id,
          approved_by, approved_at, created_by, created_at, superseded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
        [planId, command.projectId, command.missionId, version, schemaVersion,
          planJson, planHash, createdBy, command.now]
      );
      uow.add(
        `UPDATE mission_plans SET status = ?, validation_result_json = ?, validated_at = ?
         WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'draft' AND plan_hash = ?`,
        [validation.outcome, validationJson, command.now, planId,
          command.projectId, command.missionId, planHash],
        { assertChanges: 1, assertError: () => repositoryError(409, 'PLAN_VALIDATION_CONFLICT',
          'Plan 校验结果写入时状态发生变化') }
      );
      const submittedEvent = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.plan_submitted', summary: 'Planner 提交结构化 Plan 草案',
        payload: {
          planId, version, schemaVersion, planHash,
          plannerProfileId: createdBy, submittedBy: actor
        },
        createdAt: command.now, requestId: command.requestId
      });
      const validatedEvent = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.plan_validated', summary:
          validation.outcome === 'valid' ? 'Plan 服务端校验通过' : 'Plan 服务端校验未通过',
        payload: {
          planId, version, planHash, outcome: validation.outcome,
          validatorVersion: validationRecord.validator_version,
          errorCodes: validation.errors.map(error => error.code),
          reviewTriggers: (validation.reviewTriggers || []).map(trigger => trigger.code),
          evidenceFingerprint: validation.evidence.fingerprint
        },
        createdAt: command.now, requestId: command.requestId
      });
      const planRow = {
        id: planId, project_id: command.projectId, mission_id: command.missionId,
        version, schema_version: schemaVersion, plan_json: planJson, plan_hash: planHash,
        status: validation.outcome, validation_result_json: validationJson,
        validated_at: command.now, approval_decision_id: null,
        approved_by: null, approved_at: null, created_by: createdBy,
        created_at: command.now, superseded_at: null
      };
      return {
        plan: mapMissionPlanRow(planRow),
        validation: validationRecord,
        nextAction: validation.outcome === 'invalid'
          ? 'revise_plan'
          : (validationRecord.review_triggers.length ? 'review_plan' : 'request_approval'),
        eventIds: [submittedEvent.id, validatedEvent.id]
      };
    });
  }

  function runPlanReview(input, { invokeReviewers, revisePlan, validate }) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const planId = requireNonEmptyString(input.planId, 'planId', 'INVALID_MISSION_COMMAND');
    const expectedPlanVersion = requireSafePositiveInteger(
      input.expectedPlanVersion, 'expectedPlanVersion', 'INVALID_MISSION_COMMAND'
    );
    const expectedPlanHash = requirePlanHash(input.expectedPlanHash, 'expectedPlanHash', 'INVALID_MISSION_COMMAND');
    if (typeof invokeReviewers !== 'function') {
      throw invalidArgument('PLAN_REVIEWER_REQUIRED', '缺少受信 Reviewer 适配入口');
    }
    return missionCommandTransaction('reviewPlan', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      const planRow = missionPlanRow(command.projectId, command.missionId, planId);
      if (!planRow) throw repositoryError(404, 'PLAN_NOT_FOUND', 'Plan 不存在或不属于当前 Mission', { planId });
      const plan = mapMissionPlanRow(planRow);
      if (plan.version !== expectedPlanVersion || plan.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', 'Plan 版本或 Hash 与审查请求不一致');
      }
      const latest = latestPlanRow(command.projectId, command.missionId);
      if (!latest || latest.id !== plan.id) {
        throw repositoryError(409, 'PLAN_NOT_LATEST', '只能审查 Mission 的最新 Plan 版本');
      }
      if (plan.status !== 'valid') {
        throw repositoryError(409, 'PLAN_NOT_VALID', '只有服务端校验有效的 Plan 可以审查', {
          status: plan.status
        });
      }
      const currentValidation = validatePlanWith(validate, state, plan.plan);
      if (currentValidation.outcome !== 'valid'
          || currentValidation.evidence.fingerprint !== plan.validationResult?.evidence?.fingerprint) {
        throw repositoryError(409, 'PLAN_VALIDATION_STALE',
          'Profile、章程、目录或计划上下文已变化，必须重新校验 Plan', {
            storedEvidenceFingerprint: plan.validationResult?.evidence?.fingerprint ?? null,
            currentEvidenceFingerprint: currentValidation.evidence.fingerprint,
            currentOutcome: currentValidation.outcome
          });
      }
      const triggers = plan.validationResult.review_triggers || [];
      if (plan.validationResult.review_resolution?.status === 'addressed') {
        return {
          status: 'not_required',
          plan,
          mission: state.mission,
          review: {
            required: false,
            reviewerCount: plan.validationResult.review_resolution.reviewerIds?.length ?? 0,
            reviewerIds: plan.validationResult.review_resolution.reviewerIds ?? [],
            revisionAttempted: true,
            resolution: plan.validationResult.review_resolution
          },
          eventIds: []
        };
      }
      if (triggers.length === 0) {
        return {
          status: 'not_required', plan, mission: state.mission,
          review: { required: false, reviewerCount: 0, revisionAttempted: false },
          eventIds: []
        };
      }
      const humanReview = planReviewHumanState(plan);
      if (humanReview.status === 'pending') {
        return {
          status: 'awaiting_human', plan, mission: state.mission,
          decision: humanReview.decision,
          review: { required: true, reviewerCount: 0, revisionAttempted: false },
          eventIds: []
        };
      }
      if (humanReview.status === 'invalid_resolution') {
        throw repositoryError(409, 'PLAN_REVIEW_RESOLUTION_INVALID',
          '审查决定必须明确选择 allow_original、accept_findings 或 reject_plan', {
            decisionId: humanReview.decision.id
          });
      }
      if (humanReview.status === 'allow_original') {
        return {
          status: 'review_passed_by_human', plan, mission: state.mission,
          decision: humanReview.decision,
          review: {
            required: true, humanDecisionId: humanReview.decision.id,
            resolution: 'allow_original'
          },
          eventIds: []
        };
      }
      if (humanReview.status === 'changes_required') {
        return {
          status: 'review_changes_required', plan, mission: state.mission,
          decision: humanReview.decision,
          review: {
            required: true, humanDecisionId: humanReview.decision.id,
            resolution: 'accept_findings'
          },
          eventIds: []
        };
      }
      if (humanReview.status === 'rejected') {
        return {
          status: 'review_rejected', plan, mission: state.mission,
          decision: humanReview.decision,
          review: {
            required: true, humanDecisionId: humanReview.decision.id,
            resolution: 'reject_plan'
          },
          eventIds: []
        };
      }
      if (state.mission.state !== 'planning') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 planning Mission 可以执行 Plan 审查', {
          state: state.mission.state
        });
      }
      const priorReviews = planReviewJournal(plan).completed;
      if (new Set(priorReviews.map(review => review.reviewerId)).size !== priorReviews.length
          || priorReviews.length > 2) {
        throw repositoryError(409, 'PLAN_REVIEW_EVIDENCE_INVALID',
          '同一 Plan 的服务端审查记录超过上限或包含重复 Reviewer');
      }
      if (priorReviews.length > 0
          && priorReviews.every(review => review.verdict === 'approve')) {
        return {
          status: 'review_passed', plan, mission: state.mission,
          review: {
            required: true, reviewerCount: priorReviews.length,
            reviewerIds: priorReviews.map(review => review.reviewerId),
            revisionAttempted: false, completed: true
          },
          eventIds: []
        };
      }
      const remainingReviewers = Math.max(0, 2 - priorReviews.length);
      const eventIds = [];
      let opinions = [];
      if (remainingReviewers > 0) {
        const rawOpinions = invokeReviewers({
          ...state,
          plan,
          triggers,
          evidence: plan.validationResult.evidence,
          allowedReviewerCount: remainingReviewers,
          priorReviewerIds: priorReviews.map(review => review.reviewerId)
        });
        if (typeof rawOpinions?.then === 'function') {
          throw repositoryError(400, 'ASYNC_PLAN_REVIEW_FORBIDDEN', '本阶段 Reviewer 入口必须同步返回结构化意见');
        }
        if (!Array.isArray(rawOpinions) || rawOpinions.length > remainingReviewers) {
          throw invalidArgument('PLAN_REVIEW_LIMIT', 'Reviewer 调用超过每次 Plan 最多 2 名的上限');
        }
        const seenReviewers = new Set(priorReviews.map(review => review.reviewerId));
        const seenFindingIds = new Set();
        for (const opinion of rawOpinions) {
          if (!isJsonObject(opinion)
              || Object.keys(opinion).some(key => !['reviewerId', 'verdict', 'findings', 'evidence'].includes(key))
              || typeof opinion.reviewerId !== 'string' || !opinion.reviewerId.trim()
              || seenReviewers.has(opinion.reviewerId)
              || !['approve', 'changes_required', 'reject'].includes(opinion.verdict)
              || !Array.isArray(opinion.findings) || opinion.findings.length > 20
              || (opinion.verdict !== 'approve' && opinion.findings.length === 0)) {
            throw invalidArgument('INVALID_PLAN_REVIEW', 'Reviewer 意见结构无效、重复或超出上限');
          }
          let evidenceJson;
          try { evidenceJson = canonicalJson(opinion.evidence); }
          catch { throw invalidArgument('INVALID_PLAN_REVIEW', 'Reviewer 证据必须是合法 JSON'); }
          if (!['string', 'object'].includes(typeof opinion.evidence)
              || Buffer.byteLength(evidenceJson, 'utf8') > 16384 || !evidenceJson.trim()) {
            throw invalidArgument('INVALID_PLAN_REVIEW', 'Reviewer 证据为空或超过 16 KiB');
          }
          for (const finding of opinion.findings) {
            if (!isJsonObject(finding)
                || typeof finding.id !== 'string' || !identifierValue(finding.id, 128)
                || seenFindingIds.has(finding.id)
                || typeof finding.code !== 'string' || !identifierValue(finding.code, 128)
                || !['info', 'low', 'medium', 'high', 'critical'].includes(finding.severity)
                || typeof finding.evidence !== 'string' || !finding.evidence.trim()
                || typeof finding.recommendation !== 'string' || !finding.recommendation.trim()) {
              throw invalidArgument('INVALID_PLAN_REVIEW', 'Reviewer finding 缺少稳定 ID、代码、证据或建议');
            }
            seenFindingIds.add(finding.id);
          }
          seenReviewers.add(opinion.reviewerId);
          const requested = addMissionEvent(uow, {
            projectId: command.projectId, missionId: command.missionId,
            type: 'plan.review_requested', summary: '调用有界 Planner 审查',
            payload: {
              planId: plan.id, planVersion: plan.version, planHash: plan.planHash,
              evidenceFingerprint: currentValidation.evidence.fingerprint,
              reviewerId: opinion.reviewerId, triggers: triggers.map(trigger => trigger.code)
            },
            createdAt: command.now, requestId: command.requestId
          });
          const completed = addMissionEvent(uow, {
            projectId: command.projectId, missionId: command.missionId,
            type: 'plan.review.completed', summary: '记录结构化 Reviewer 意见',
            payload: {
              planId: plan.id, planVersion: plan.version, planHash: plan.planHash,
              evidenceFingerprint: currentValidation.evidence.fingerprint,
              reviewerId: opinion.reviewerId, verdict: opinion.verdict,
              findingCodes: opinion.findings.map(finding => finding.code),
              findingIds: opinion.findings.map(finding => finding.id),
              evidenceDigest: createHash('sha256').update(evidenceJson).digest('hex')
            },
            createdAt: command.now, requestId: command.requestId
          });
          eventIds.push(requested.id, completed.id);
          opinions.push(opinion);
        }
      }

      const allReviews = [...priorReviews, ...opinions.map(opinion => ({
        reviewerId: opinion.reviewerId, verdict: opinion.verdict,
        findingIds: opinion.findings.map(finding => finding.id)
      }))];

      function escalate(reason, detail = {}) {
        const conflictCodes = new Set([
          'interface_conflict', 'shared_file_conflict', 'sequential_write_overlap',
          'sequential_read_write_overlap'
        ]);
        const decisionType = triggers.some(trigger => conflictCodes.has(trigger.code))
          ? 'scope_conflict' : 'clarification';
        const decisionId = generatedId('decision');
        const planBinding = {
          projectId: command.projectId,
          missionId: command.missionId,
          planId: plan.id,
          planVersion: plan.version,
          planHash: plan.planHash
        };
        const decisionContext = {
          planBinding,
          reviewTriggers: triggers,
          evidenceFingerprint: plan.validationResult.evidence?.fingerprint ?? null,
          reason,
          attemptedReviewers: allReviews.map(review => review.reviewerId),
          revisionAttempted: detail.revisionAttempted === true,
          unresolvedFindingIds: detail.unresolvedFindingIds || []
        };
        const options = [
          { id: 'accept_findings', label: '接受审查结论并重新规划' },
          { id: 'reject_plan', label: '拒绝当前计划' },
          { id: 'allow_original', label: '明确允许当前计划版本继续' }
        ];
        uow.add(
          `INSERT INTO human_decisions (
            id, project_id, mission_id, plan_id, task_id, related_peer_ask_id, run_id,
            type, status, title, question, context_json, options_json, risk_level,
            requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, 'pending', ?, ?, ?, ?, 'high', ?, ?, NULL, NULL, NULL, NULL)`,
          [decisionId, command.projectId, command.missionId, plan.id, decisionType,
            'Plan 审查需要人工决定', '请明确选择重新规划、拒绝当前计划，或明确允许当前版本继续。',
            canonicalJson(decisionContext), canonicalJson(options), actor, command.now]
        );
        const decisionRow = {
          id: decisionId, project_id: command.projectId, mission_id: command.missionId,
          plan_id: plan.id, task_id: null, related_peer_ask_id: null,
          type: decisionType, status: 'pending', title: 'Plan 审查需要人工决定',
          question: '请明确选择重新规划、拒绝当前计划，或明确允许当前版本继续。',
          context_json: canonicalJson(decisionContext), options_json: canonicalJson(options),
          risk_level: 'high', requested_by: actor, requested_at: command.now,
          expires_at: null, resolution_json: null, resolved_by: null, resolved_at: null, run_id: null
        };
        const decision = mapHumanDecisionRow(decisionRow);
        addDecisionEvent(uow, decision, command.requestId);
        const escalation = addMissionEvent(uow, {
          projectId: command.projectId, missionId: command.missionId,
          type: 'plan.review.escalated', summary: '将 Plan 审查升级为受信人工决定',
          payload: {
            decisionId, planId: plan.id, planVersion: plan.version,
            planHash: plan.planHash,
            evidenceFingerprint: currentValidation.evidence.fingerprint,
            reason, triggerCodes: triggers.map(trigger => trigger.code)
          },
          createdAt: command.now, requestId: command.requestId
        });
        uow.add(
          `UPDATE missions SET state = 'blocked', updated_at = ?
           WHERE project_id = ? AND id = ? AND state = 'planning'`,
          [command.now, command.projectId, command.missionId],
          { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
            'Mission 状态已发生变化') }
        );
        const blocked = addMissionEvent(uow, {
          projectId: command.projectId, missionId: command.missionId,
          type: 'mission.blocked', summary: 'Plan 审查升级人工决策',
          payload: {
            from: 'planning', to: 'blocked', blockedFrom: 'planning',
            blockerType: 'human_decision', decisionId, reason: 'plan_review_required',
            reviewTriggers: triggers.map(trigger => trigger.code)
          },
          createdAt: command.now, requestId: command.requestId
        });
        return {
          status: 'awaiting_human',
          plan,
          mission: mapMissionRow({ ...state.missionRaw, state: 'blocked', updated_at: command.now }),
          decision,
          review: {
            required: true, reviewerCount: allReviews.length,
            reviewerIds: allReviews.map(review => review.reviewerId),
            revisionAttempted: detail.revisionAttempted === true,
            reason
          },
          eventIds: [...eventIds, escalation.id, blocked.id]
        };
      }

      if (opinions.length === 0) return escalate('no_reviewer_available');
      if (allReviews.some(review => review.verdict === 'reject')) return escalate('review_rejected');
      const changes = opinions.filter(opinion => opinion.verdict === 'changes_required');
      if (changes.length === 0) {
        return {
          status: 'review_passed', plan, mission: state.mission,
          review: {
            required: true, reviewerCount: allReviews.length,
            reviewerIds: allReviews.map(review => review.reviewerId),
            revisionAttempted: false
          },
          eventIds
        };
      }
      const findingIds = [...new Set(changes.flatMap(opinion =>
        opinion.findings.filter(finding => finding.severity !== 'info').map(finding => finding.id)))];
      if (findingIds.length === 0) {
        return {
          status: 'review_passed', plan, mission: state.mission,
          review: {
            required: true, reviewerCount: allReviews.length,
            reviewerIds: allReviews.map(review => review.reviewerId),
            revisionAttempted: false
          },
          eventIds
        };
      }
      const priorRevision = database.prepare(`
        SELECT 1 AS found FROM run_events
        WHERE project_id = ? AND mission_id = ? AND type = 'mission.plan_revised'
          AND json_extract(payload_json, '$.sourcePlanId') = ?
        LIMIT 1
      `).get(command.projectId, command.missionId, plan.id);
      if (priorRevision || plan.plan.planning?.revision === 1) {
        return escalate('revision_limit_reached', { revisionAttempted: true, unresolvedFindingIds: findingIds });
      }
      if (typeof revisePlan !== 'function') {
        return escalate('planner_revision_unavailable', { unresolvedFindingIds: findingIds });
      }
      let revised;
      try {
        revised = revisePlan({
          ...state, plan, changes, findingIds,
          evidence: plan.validationResult.evidence
        });
        if (typeof revised?.then === 'function') {
          throw repositoryError(400, 'ASYNC_PLAN_REVISION_FORBIDDEN', '本阶段 Planner 修订必须同步返回');
        }
      } catch (error) {
        if (error?.code === 'ASYNC_PLAN_REVISION_FORBIDDEN') throw error;
        return escalate('planner_revision_failed', { unresolvedFindingIds: findingIds });
      }
      if (!isJsonObject(revised) || !isJsonObject(revised.plan)
          || !Array.isArray(revised.addressedFindingIds)) {
        return escalate('planner_revision_invalid', {
          revisionAttempted: true, unresolvedFindingIds: findingIds
        });
      }
      const addressed = new Set(revised.addressedFindingIds.filter(value => typeof value === 'string'));
      const missing = findingIds.filter(id => !addressed.has(id));
      let revisedJson;
      try { revisedJson = validatePlanDraftEnvelope(revised.plan); }
      catch {
        return escalate('planner_revision_envelope_invalid', {
          revisionAttempted: true, unresolvedFindingIds: findingIds
        });
      }
      const revisedPlan = JSON.parse(revisedJson);
      if (revisedPlan.planning?.revision !== 1
          || revisedPlan.planning?.proposal_id === plan.plan.planning?.proposal_id) {
        return escalate('planner_revision_metadata_invalid', {
          revisionAttempted: true, unresolvedFindingIds: findingIds
        });
      }
      if (database.prepare(`
        SELECT 1 AS found FROM mission_plans
        WHERE project_id = ? AND mission_id = ?
          AND json_extract(plan_json, '$.planning.proposal_id') = ?
        LIMIT 1
      `).get(command.projectId, command.missionId, revisedPlan.planning.proposal_id)) {
        return escalate('planner_revision_proposal_reused', {
          revisionAttempted: true, unresolvedFindingIds: findingIds
        });
      }
      let revisedValidation = validatePlanWith(validate, state, revisedPlan);
      if (missing.length) {
        revisedValidation = {
          ...revisedValidation,
          outcome: 'invalid',
          errors: [...revisedValidation.errors, {
            code: 'PLAN_REVIEW_FINDINGS_UNRESOLVED',
            path: '$.planning',
            message: `Planner 未处理审查发现：${missing.join(', ')}`
          }]
        };
      }
      const latestBeforeRevision = latestPlanRow(command.projectId, command.missionId);
      const revisedVersion = Number(latestBeforeRevision.version) + 1;
      if (revisedVersion > Number.MAX_SAFE_INTEGER) {
        return escalate('plan_version_limit', {
          revisionAttempted: true, unresolvedFindingIds: missing
        });
      }
      const revisedId = generatedId('plan');
      const revisedHash = hashMissionPlan({ schema_version: PLAN_SCHEMA_VERSION, plan: revisedPlan });
      const reviewResolution = missing.length === 0 && revisedValidation.outcome === 'valid'
        ? {
          status: 'addressed', sourcePlanId: plan.id, sourcePlanVersion: plan.version,
          sourcePlanHash: plan.planHash, reviewerIds: allReviews.map(review => review.reviewerId),
          findingIds: [...findingIds]
        }
        : null;
      const revisedRecord = normalizeServiceValidation(
        revisedId, PLAN_SCHEMA_VERSION, revisedHash, command.now,
        reviewResolution ? { ...revisedValidation, reviewResolution } : revisedValidation
      );
      const revisedRecordJson = canonicalJson(revisedRecord);
      uow.add(
        `INSERT INTO mission_plans (
          id, project_id, mission_id, version, schema_version, plan_json, plan_hash,
          status, validation_result_json, validated_at, approval_decision_id,
          approved_by, approved_at, created_by, created_at, superseded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
        [revisedId, command.projectId, command.missionId, revisedVersion, PLAN_SCHEMA_VERSION,
          revisedJson, revisedHash, state.mission.leadAgentId, command.now]
      );
      uow.add(
        `UPDATE mission_plans SET status = ?, validation_result_json = ?, validated_at = ?
         WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'draft' AND plan_hash = ?`,
        [revisedValidation.outcome, revisedRecordJson, command.now, revisedId,
          command.projectId, command.missionId, revisedHash],
        { assertChanges: 1 }
      );
      const revisedEvent = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.plan_revised', summary: 'Planner 完成一次有界自动修订',
        payload: {
          sourcePlanId: plan.id, sourcePlanVersion: plan.version,
          planId: revisedId, version: revisedVersion, planHash: revisedHash,
          outcome: revisedValidation.outcome, unresolvedFindingIds: missing,
          addressedFindingIds: findingIds.filter(id => !missing.includes(id)),
          reviewerIds: allReviews.map(review => review.reviewerId)
        },
        createdAt: command.now, requestId: command.requestId
      });
      const revisedSubmitted = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.plan_submitted', summary: '提交 Planner 自动修订版本',
        payload: {
          planId: revisedId, version: revisedVersion, schemaVersion: PLAN_SCHEMA_VERSION,
          planHash: revisedHash, plannerProfileId: state.mission.leadAgentId,
          submittedBy: actor, revisionOfPlanId: plan.id
        },
        createdAt: command.now, requestId: command.requestId
      });
      const revisedValidated = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.plan_validated', summary:
          revisedValidation.outcome === 'valid' ? '修订 Plan 服务端校验通过' : '修订 Plan 服务端校验未通过',
        payload: {
          planId: revisedId, version: revisedVersion, planHash: revisedHash,
          outcome: revisedValidation.outcome,
          validatorVersion: revisedRecord.validator_version,
          errorCodes: revisedValidation.errors.map(error => error.code),
          evidenceFingerprint: revisedValidation.evidence.fingerprint
        },
        createdAt: command.now, requestId: command.requestId
      });
      const revisedRow = {
        id: revisedId, project_id: command.projectId, mission_id: command.missionId,
        version: revisedVersion, schema_version: PLAN_SCHEMA_VERSION,
        plan_json: revisedJson, plan_hash: revisedHash, status: revisedValidation.outcome,
        validation_result_json: revisedRecordJson, validated_at: command.now,
        approval_decision_id: null, approved_by: null, approved_at: null,
        created_by: state.mission.leadAgentId, created_at: command.now, superseded_at: null
      };
      const mappedRevised = mapMissionPlanRow(revisedRow);
      eventIds.push(revisedEvent.id, revisedSubmitted.id, revisedValidated.id);
      if (missing.length || revisedValidation.outcome !== 'valid') {
        const escalation = escalate('revision_still_unresolved', {
          revisionAttempted: true, unresolvedFindingIds: missing
        });
        return {
          ...escalation,
          plan: mappedRevised,
          review: {
            ...escalation.review, revisedPlanId: revisedId, revisedPlanVersion: revisedVersion
          },
          eventIds: [...eventIds, escalation.eventIds.at(-1)].filter(Boolean)
        };
      }
      return {
        status: 'review_passed_after_revision',
        plan: mappedRevised,
        mission: state.mission,
        review: {
          required: true, reviewerCount: allReviews.length,
          reviewerIds: allReviews.map(review => review.reviewerId),
          revisionAttempted: true, addressedFindingIds: [...findingIds]
        },
        eventIds
      };
    });
  }

  function requestPlanApproval(input, validate) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const planId = requireNonEmptyString(input.planId, 'planId', 'INVALID_MISSION_COMMAND');
    const expectedPlanVersion = requireSafePositiveInteger(
      input.expectedPlanVersion, 'expectedPlanVersion', 'INVALID_MISSION_COMMAND'
    );
    const expectedPlanHash = requirePlanHash(input.expectedPlanHash, 'expectedPlanHash', 'INVALID_MISSION_COMMAND');
    const title = requireNonEmptyString(input.title, 'title', 'INVALID_MISSION_COMMAND');
    const question = requireNonEmptyString(input.question, 'question', 'INVALID_MISSION_COMMAND');
    if (!isJsonObject(input.context) && input.context !== undefined) {
      throw invalidArgument('INVALID_MISSION_COMMAND', '审批上下文字段必须是对象');
    }
    const extraContext = normalizeJsonObjectInput(input.context ?? {}, 'context', 'INVALID_MISSION_COMMAND');
    if (!Array.isArray(input.options) || input.options.length === 0 || input.options.length > 8) {
      throw invalidArgument('INVALID_MISSION_COMMAND', 'Plan 审批必须提供 1 到 8 个显式选项');
    }
    const options = normalizeJsonArrayInput(input.options, 'options', 'INVALID_MISSION_COMMAND');
    if (Buffer.byteLength(canonicalJson(options), 'utf8') > 16384) {
      throw invalidArgument('INVALID_MISSION_COMMAND', '审批选项超过 16 KiB');
    }
    const riskLevel = input.riskLevel;
    if (!RISK_LEVELS.has(riskLevel)) {
      throw invalidArgument('INVALID_MISSION_COMMAND', '审批请求必须声明风险等级');
    }
    const expiresAt = normalizeOptionalTimestamp(input.expiresAt, 'expiresAt', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('requestPlanApproval', input, actor, (uow, command) => {
      if (['high', 'critical'].includes(riskLevel)) {
        if (!expiresAt || Date.parse(expiresAt) <= Date.parse(command.now)) {
          throw invalidArgument('DECISION_DEADLINE_REQUIRED', '高风险 Plan 审批必须提供未来截止时间');
        }
      }
      const state = planningState(command.projectId, command.missionId);
      if (state.mission.state !== 'planning') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 planning Mission 可以申请 Plan 批准', {
          state: state.mission.state
        });
      }
      const planRow = missionPlanRow(command.projectId, command.missionId, planId);
      if (!planRow) throw repositoryError(404, 'PLAN_NOT_FOUND', 'Plan 不存在或不属于当前 Mission', { planId });
      const plan = mapMissionPlanRow(planRow);
      if (plan.version !== expectedPlanVersion || plan.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', 'Plan 版本或 Hash 与审批请求不一致');
      }
      const latest = latestPlanRow(command.projectId, command.missionId);
      if (!latest || latest.id !== plan.id) {
        throw repositoryError(409, 'PLAN_NOT_LATEST', '只能为 Mission 最新 Plan 版本申请批准');
      }
      if (plan.status !== 'valid') {
        throw repositoryError(409, 'PLAN_NOT_VALID', 'Plan 当前不是 valid 状态', { status: plan.status });
      }
      const currentValidation = validatePlanWith(validate, state, plan.plan);
      if (currentValidation.outcome !== 'valid'
          || currentValidation.evidence.fingerprint !== plan.validationResult?.evidence?.fingerprint) {
        throw repositoryError(409, 'PLAN_VALIDATION_STALE',
          'Profile、章程、目录或计划上下文已变化，必须重新校验 Plan', {
            storedEvidenceFingerprint: plan.validationResult?.evidence?.fingerprint ?? null,
            currentEvidenceFingerprint: currentValidation.evidence.fingerprint,
            currentOutcome: currentValidation.outcome
          });
      }
      const reviewResolution = requirePlanReviewResolved(plan);
      if (pendingPlanApprovals(command.projectId, command.missionId).length) {
        throw repositoryError(409, 'PLAN_APPROVAL_ALREADY_REQUESTED', '当前 Mission 已有待处理的 Plan 审批');
      }
      const decisionId = generatedId('decision');
      const decisionContext = {
        context: {
          ...extraContext,
          validationEvidence: currentValidation.evidence,
          reviewResolution
        },
        planBinding: {
          projectId: command.projectId,
          missionId: command.missionId,
          planId: plan.id,
          planVersion: plan.version,
          planHash: plan.planHash
        }
      };
      const contextJson = canonicalJson(decisionContext);
      if (Buffer.byteLength(contextJson, 'utf8') > 65536) {
        throw invalidArgument('INVALID_MISSION_COMMAND', 'Plan 审批上下文超过 64 KiB');
      }
      const optionsJson = canonicalJson(options);
      uow.add(
        `INSERT INTO human_decisions (
          id, project_id, mission_id, plan_id, task_id, related_peer_ask_id, run_id,
          type, status, title, question, context_json, options_json, risk_level,
          requested_by, requested_at, expires_at, resolution_json, resolved_by, resolved_at
        ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, 'plan_approval', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        [decisionId, command.projectId, command.missionId, plan.id, title, question,
          contextJson, optionsJson, riskLevel, actor, command.now, expiresAt]
      );
      const decisionRow = {
        id: decisionId, project_id: command.projectId, mission_id: command.missionId,
        plan_id: plan.id, task_id: null, related_peer_ask_id: null, run_id: null,
        type: 'plan_approval', status: 'pending', title, question,
        context_json: contextJson, options_json: optionsJson, risk_level: riskLevel,
        requested_by: actor, requested_at: command.now, expires_at: expiresAt,
        resolution_json: null, resolved_by: null, resolved_at: null
      };
      const decision = mapHumanDecisionRow(decisionRow);
      addDecisionEvent(uow, decision, command.requestId);
      uow.add(
        `UPDATE missions SET state = 'awaiting_plan_approval', updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'planning'`,
        [command.now, command.projectId, command.missionId],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.awaiting_plan_approval', summary: 'Plan 进入人工审批',
        payload: {
          from: 'planning', to: 'awaiting_plan_approval', actor,
          planId: plan.id, planVersion: plan.version, planHash: plan.planHash,
          decisionId, riskLevel, expiresAt,
          evidenceFingerprint: currentValidation.evidence.fingerprint,
          reviewResolution
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        decision,
        plan,
        mission: mapMissionRow({
          ...state.missionRaw, state: 'awaiting_plan_approval', updated_at: command.now
        }),
        validationEvidence: currentValidation.evidence,
        reviewResolution,
        eventIds: [event.id]
      };
    });
  }

  function resolvePlanApprovalAndMaterialize(input, validate, gate = null) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const decisionId = requireNonEmptyString(input.decisionId, 'decisionId', 'INVALID_MISSION_COMMAND');
    const expectedPlanId = requireNonEmptyString(input.expectedPlanId, 'expectedPlanId', 'INVALID_MISSION_COMMAND');
    const expectedPlanVersion = requireSafePositiveInteger(
      input.expectedPlanVersion, 'expectedPlanVersion', 'INVALID_MISSION_COMMAND'
    );
    const expectedPlanHash = requirePlanHash(input.expectedPlanHash, 'expectedPlanHash', 'INVALID_MISSION_COMMAND');
    const expectedCurrentApprovedPlanId = requireExplicitNullableId(
      input, 'expectedCurrentApprovedPlanId', 'INVALID_MISSION_COMMAND'
    );
    const outcome = requireNonEmptyString(input.outcome, 'outcome', 'INVALID_MISSION_COMMAND');
    if (!RESOLUTION_OUTCOMES.has(outcome)) {
      throw invalidArgument('INVALID_DECISION_OUTCOME', '不支持的审批处理结果');
    }
    let resolution = null;
    if (['approved', 'rejected', 'cancelled'].includes(outcome)) {
      if (!isJsonObject(input.resolution)) {
        throw invalidArgument('INVALID_MISSION_COMMAND', '审批处理必须提供 resolution 理由对象');
      }
      resolution = normalizeJsonObjectInput(input.resolution, 'resolution', 'INVALID_MISSION_COMMAND');
      if (!requireNonEmptyString(resolution.reason, 'resolution.reason', 'INVALID_MISSION_COMMAND')) {
        throw invalidArgument('INVALID_MISSION_COMMAND', '审批处理必须记录理由');
      }
      if (Buffer.byteLength(canonicalJson(resolution), 'utf8') > 16384) {
        throw invalidArgument('INVALID_MISSION_COMMAND', '审批处理依据超过 16 KiB');
      }
    }
    return missionCommandTransaction('resolvePlanApproval', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      const decisionRowValue = decisionRow(command.projectId, command.missionId, decisionId);
      if (!decisionRowValue) {
        throw repositoryError(404, 'DECISION_NOT_FOUND', 'Plan Approval Decision 不存在或不属于当前 Mission', {
          decisionId
        });
      }
      const decision = mapHumanDecisionRow(decisionRowValue);
      if (decision.type !== 'plan_approval') {
        throw repositoryError(409, 'DECISION_NOT_PLAN_APPROVAL', '目标 Decision 不是 Plan Approval');
      }
      if (decision.status !== 'pending') {
        throw repositoryError(409, 'DECISION_ALREADY_RESOLVED', 'Plan Approval Decision 已被处理', {
          status: decision.status
        });
      }
      if (state.mission.state !== 'awaiting_plan_approval') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', 'Mission 不在等待 Plan 审批阶段', {
          state: state.mission.state
        });
      }
      if (decision.planId !== expectedPlanId
          || decision.planBinding?.projectId !== command.projectId
          || decision.planBinding?.missionId !== command.missionId
          || decision.planBinding?.planVersion !== expectedPlanVersion
          || decision.planBinding?.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', 'Decision 绑定的 Plan 身份与审批请求不一致');
      }
      const planRowValue = missionPlanRow(command.projectId, command.missionId, expectedPlanId);
      if (!planRowValue) throw repositoryError(404, 'PLAN_NOT_FOUND', 'Plan 不存在或不属于当前 Mission');
      const plan = mapMissionPlanRow(planRowValue);
      if (plan.version !== expectedPlanVersion || plan.planHash !== expectedPlanHash) {
        throw repositoryError(409, 'PLAN_BINDING_CONFLICT', '目标 Plan 当前版本或 Hash 已变化');
      }
      const latest = latestPlanRow(command.projectId, command.missionId);
      if (!latest || latest.id !== plan.id) {
        throw repositoryError(409, 'PLAN_NOT_LATEST', '目标 Plan 不是最新版本，旧审批已失效');
      }
      if (plan.status !== 'valid') {
        throw repositoryError(409, 'PLAN_NOT_VALID', '目标 Plan 当前不是 valid 状态', { status: plan.status });
      }
      const currentApprovedRow = approvedPlanRow(command.projectId, command.missionId);
      const currentApproved = currentApprovedRow ? mapMissionPlanRow(currentApprovedRow) : null;
      if ((currentApproved?.id ?? null) !== expectedCurrentApprovedPlanId) {
        throw repositoryError(409, 'EXPECTED_APPROVED_PLAN_CONFLICT', 'Mission 当前批准 Plan 与预期不一致');
      }
      if (['approved', 'rejected'].includes(outcome)
          && decision.expiresAt !== null
          && Date.parse(decision.expiresAt) <= Date.parse(command.now)) {
        throw repositoryError(409, 'DECISION_EXPIRED', '审批请求已过期，不能批准或拒绝', {
          expiresAt: decision.expiresAt, resolvedAt: command.now
        });
      }
      let currentValidation = null;
      if (outcome === 'approved') {
        currentValidation = validatePlanWith(validate, state, plan.plan);
        const approvedFingerprint = decision.context?.validationEvidence?.fingerprint ?? null;
        if (currentValidation.outcome !== 'valid'
            || !approvedFingerprint
            || currentValidation.evidence.fingerprint !== approvedFingerprint) {
          throw repositoryError(409, 'PLAN_EVIDENCE_STALE',
            '审批后 Profile、章程、目录或计划上下文已变化，必须重新校验并重新申请批准', {
              approvedEvidenceFingerprint: approvedFingerprint,
              currentEvidenceFingerprint: currentValidation.evidence.fingerprint,
              currentOutcome: currentValidation.outcome
            });
        }
        requirePlanReviewResolved(plan);
      }

      if (outcome === 'approved' && gate) {
        gate.enforce(uow, command, state);
      }

      const resolutionJson = resolution === null ? null : canonicalJson(resolution);
      uow.add(
        `UPDATE human_decisions SET
          status = ?, resolution_json = ?, resolved_by = ?, resolved_at = ?
         WHERE id = ? AND project_id = ? AND mission_id = ? AND plan_id = ?
           AND type = 'plan_approval' AND status = 'pending'`,
        [outcome, resolutionJson, actor, command.now, decisionId,
          command.projectId, command.missionId, plan.id],
        { assertChanges: 1, assertError: () => repositoryError(409, 'DECISION_ALREADY_RESOLVED',
          'Plan Approval Decision 已被其他命令处理') }
      );
      const updatedDecision = mapHumanDecisionRow({
        ...decisionRowValue, status: outcome, resolution_json: resolutionJson,
        resolved_by: actor, resolved_at: command.now
      });
      addDecisionEvent(uow, updatedDecision, command.requestId);
      const otherPending = pendingPlanApprovals(command.projectId, command.missionId)
        .filter(row => row.id !== decisionId);
      const cancelledDecisions = cancelPendingDecisionRows(
        uow, otherPending, actor, command.now, command.requestId
      );

      if (outcome === 'approved') {
        if (currentApproved) {
          const oldTasks = database.prepare(`
            SELECT * FROM tasks
            WHERE project_id = ? AND mission_id = ? AND source_plan_id = ?
            ORDER BY project_number ASC, id ASC
          `).all(command.projectId, command.missionId, currentApproved.id);
          if (oldTasks.some(task => task.state === 'in_progress' || task.lease_owner !== null)) {
            throw repositoryError(409, 'PLAN_SUPERSEDE_ACTIVE_WORK',
              '旧批准版本仍有活动 Task Lease，不能替换为未经验证的新计划');
          }
          const oldActive = database.prepare(`
            SELECT r.id, r.state, d.status AS dispatch_status
            FROM agent_runs r LEFT JOIN run_dispatches d ON d.run_id = r.id
            WHERE r.project_id = ? AND r.mission_id = ? AND r.plan_id = ?
              AND (r.state NOT IN ('completed', 'failed', 'cancelled')
                OR (d.run_id IS NOT NULL AND d.status <> 'closed'))
            LIMIT 1
          `).get(command.projectId, command.missionId, currentApproved.id);
          if (oldActive) {
            throw repositoryError(409, 'PLAN_SUPERSEDE_ACTIVE_WORK',
              '旧批准版本仍有 Run 或派发记录，不能静默替换', {
                runId: oldActive.id, runState: oldActive.state,
                dispatchStatus: oldActive.dispatch_status ?? null
              });
          }
          const existingNewTasks = database.prepare(`
            SELECT count(*) AS count FROM tasks WHERE source_plan_id = ?
          `).get(plan.id).count;
          if (existingNewTasks !== 0) {
            throw repositoryError(409, 'PLAN_ALREADY_MATERIALIZED', '目标 Plan 已有生成的 Task，拒绝重复生成');
          }
          uow.add(
            `UPDATE mission_plans SET status = 'superseded', superseded_at = ?
             WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'approved'`,
            [command.now, currentApproved.id, command.projectId, command.missionId],
            { assertChanges: 1, assertError: () => repositoryError(409, 'EXPECTED_APPROVED_PLAN_CONFLICT',
              '当前批准 Plan 已发生变化') }
          );
        }
        uow.add(
          `UPDATE mission_plans SET
            status = 'approved', approval_decision_id = ?, approved_by = ?, approved_at = ?
           WHERE id = ? AND project_id = ? AND mission_id = ? AND version = ?
             AND plan_hash = ? AND status = 'valid'`,
          [decisionId, actor, command.now, plan.id, command.projectId, command.missionId,
            plan.version, plan.planHash],
          { assertChanges: 1, assertError: () => repositoryError(409, 'PLAN_APPROVAL_CONFLICT',
            '目标 Plan 状态已发生变化') }
        );
        const updatedPlanRow = {
          ...planRowValue, status: 'approved', approval_decision_id: decisionId,
          approved_by: actor, approved_at: command.now
        };
        const updatedPlan = mapMissionPlanRow(updatedPlanRow);
        const supersededPlan = currentApproved
          ? mapMissionPlanRow({
            ...currentApprovedRow, status: 'superseded', superseded_at: command.now
          })
          : null;

        const workstreams = plan.plan.workstreams;
        const byKey = new Map(workstreams.map(workstream => [workstream.key, workstream]));
        const order = plan.validationResult?.topology?.order;
        if (!Array.isArray(order) || order.length !== workstreams.length
            || order.some(key => !byKey.has(key))) {
          throw repositoryError(409, 'PLAN_VALIDATION_STALE', 'Plan 缺少可用的确定性拓扑顺序');
        }
        const prefix = state.project.prefix;
        let nextNumber = Number(database.prepare(`
          SELECT COALESCE(MAX(project_number), 0) AS last FROM tasks WHERE project_prefix = ?
        `).get(prefix).last);
        const taskByKey = new Map();
        const tasks = [];
        for (const key of order) {
          const workstream = byKey.get(key);
          if (nextNumber >= Number.MAX_SAFE_INTEGER) {
            throw repositoryError(409, 'TASK_NUMBER_EXHAUSTED', 'Project 票号已达到安全整数上限');
          }
          nextNumber += 1;
          const taskId = generatedId('task');
          const waiting = Array.isArray(workstream.depends_on) && workstream.depends_on.length > 0;
          const task = {
            id: taskId,
            projectId: command.projectId,
            projectPrefix: prefix,
            projectNumber: nextNumber,
            ticket: `${prefix}-${nextNumber}`,
            title: workstream.title,
            brief: `Plan ${plan.id} v${plan.version}; workstream ${key}; authoritative contract in source plan.`,
            dri: workstream.agent_profile_id,
            currentStep: waiting ? '等待依赖 Workstream 完成' : '等待调度器生成执行资格',
            state: waiting ? 'waiting' : 'ready',
            version: 1,
            createdAt: command.now,
            updatedAt: command.now,
            missionId: command.missionId,
            workstreamKey: key,
            sourcePlanId: plan.id,
            required: workstream.required,
            dependsOn: [...workstream.depends_on],
            leaseGeneration: 0
          };
          taskByKey.set(key, task);
          tasks.push(task);
          uow.add(
            `INSERT INTO tasks (
              id, project_id, project_prefix, project_number, title, brief, dri,
              current_step, state, version, created_at, updated_at,
              mission_id, workstream_key, source_plan_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
            [task.id, task.projectId, task.projectPrefix, task.projectNumber,
              task.title, task.brief, task.dri, task.currentStep, task.state,
              command.now, command.now, command.missionId, task.workstreamKey, task.sourcePlanId]
          );
        }
        const dependencies = [];
        for (const task of tasks) {
          for (const dependencyKey of task.dependsOn) {
            const blockedBy = taskByKey.get(dependencyKey);
            if (!blockedBy) {
              throw repositoryError(409, 'PLAN_DEPENDENCY_MISMATCH',
                'Task 依赖的 Workstream 未生成', { taskKey: task.workstreamKey, dependencyKey });
            }
            const dependency = {
              id: generatedId('dependency'), taskId: task.id,
              blockedByTaskId: blockedBy.id, condition: 'done', createdAt: command.now
            };
            dependencies.push(dependency);
            uow.add(
              `INSERT INTO task_dependencies
                (id, task_id, blocked_by_task_id, condition, created_at, resolved_at)
               VALUES (?, ?, ?, 'done', ?, NULL)`,
              [dependency.id, dependency.taskId, dependency.blockedByTaskId, command.now]
            );
          }
        }
        let invalidatedTaskIds = [];
        if (currentApproved) {
          const oldTasks = database.prepare(`
            SELECT * FROM tasks WHERE project_id = ? AND mission_id = ? AND source_plan_id = ?
              AND state NOT IN ('done', 'closed') ORDER BY id ASC
          `).all(command.projectId, command.missionId, currentApproved.id);
          invalidatedTaskIds = oldTasks.map(task => task.id);
          for (const task of oldTasks) {
            uow.add(
              `UPDATE tasks SET state = 'closed', version = version + 1, updated_at = ?
               WHERE id = ? AND project_id = ? AND mission_id = ? AND state = ?`,
              [command.now, task.id, command.projectId, command.missionId, task.state],
              { assertChanges: 1, assertError: () => repositoryError(409, 'PLAN_SUPERSEDE_ACTIVE_WORK',
                '旧 Workstream Task 状态发生变化') }
            );
          }
        }
        const remainingPending = database.prepare(`
          SELECT * FROM human_decisions
          WHERE project_id = ? AND mission_id = ? AND status = 'pending'
          ORDER BY requested_at ASC, id ASC
        `).all(command.projectId, command.missionId)
          .filter(row => row.id !== decisionId && !otherPending.some(item => item.id === row.id));
        const cancelledByReplacement = cancelPendingDecisionRows(
          uow, remainingPending, actor, command.now, command.requestId
        );
        uow.add(
          `UPDATE missions SET state = 'running', updated_at = ?
           WHERE project_id = ? AND id = ? AND state = 'awaiting_plan_approval'`,
          [command.now, command.projectId, command.missionId],
          { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
            'Mission 状态已发生变化') }
        );
        const approvalEvent = addMissionEvent(uow, {
          projectId: command.projectId, missionId: command.missionId,
          type: 'mission.plan_approved', summary: '批准确定版本的 Plan',
          payload: {
            planId: plan.id, planVersion: plan.version, planHash: plan.planHash,
            decisionId, approvedBy: actor, supersededPlanId: currentApproved?.id ?? null
          },
          createdAt: command.now, requestId: command.requestId
        });
        const invalidatedEvent = invalidatedTaskIds.length
          ? addMissionEvent(uow, {
            projectId: command.projectId, missionId: command.missionId,
            type: 'mission.plan_tasks_invalidated', summary: '旧批准版本的未启动 Task 已失效保留',
            payload: { oldPlanId: currentApproved.id, taskIds: invalidatedTaskIds },
            createdAt: command.now, requestId: command.requestId
          })
          : null;
        const materializedEvent = addMissionEvent(uow, {
          projectId: command.projectId, missionId: command.missionId,
          type: 'mission.workstreams_materialized', summary: '由批准 Plan 生成 Mission Task 与依赖',
          payload: {
            planId: plan.id, planVersion: plan.version, taskCount: tasks.length,
            dependencyCount: dependencies.length,
            taskIds: tasks.map(task => task.id),
            readyTaskIds: tasks.filter(task => task.state === 'ready').map(task => task.id),
            waitingTaskIds: tasks.filter(task => task.state === 'waiting').map(task => task.id)
          },
          createdAt: command.now, requestId: command.requestId
        });
        const runningEvent = addMissionEvent(uow, {
          projectId: command.projectId, missionId: command.missionId,
          type: 'mission.running', summary: 'Mission 工作已生成，尚未派发执行 Run',
          payload: {
            from: 'awaiting_plan_approval', to: 'running', planId: plan.id,
            planVersion: plan.version, physicalExecutionStarted: false, launchGranted: false
          },
          createdAt: command.now, requestId: command.requestId
        });
        const mappedTasks = tasks.map(task => ({
          ...task,
          brief: task.brief, dueAt: null, priority: 'normal', recordKind: 'work',
          blockedBy: null, leaseOwner: null, leaseExpiresAt: null, leaseHeartbeatAt: null,
          workspace: null, branch: null, archivedAt: null
        }));
        return {
          decision: updatedDecision,
          plan: updatedPlan,
          supersededPlan,
          mission: mapMissionRow({ ...state.missionRaw, state: 'running', updated_at: command.now }),
          tasks: mappedTasks,
          dependencies,
          invalidatedTaskIds,
          cancelledDecisions: [...cancelledDecisions, ...cancelledByReplacement],
          validationEvidence: currentValidation.evidence,
          executionEligibility: {
            status: 'not_dispatched',
            physicalExecutionStarted: false,
            launchGranted: false,
            readyTaskIds: mappedTasks.filter(task => task.state === 'ready').map(task => task.id),
            waitingTaskIds: mappedTasks.filter(task => task.state === 'waiting').map(task => task.id),
            reason: '本命令只生成 Mission Task 与依赖，不创建 Run、Dispatch、Lease 或启动许可'
          },
          eventIds: [
            approvalEvent.id, invalidatedEvent?.id, materializedEvent.id, runningEvent.id
          ].filter(Boolean)
        };
      }

      let updatedPlan = plan;
      if (outcome === 'rejected') {
        uow.add(
          `UPDATE mission_plans SET status = 'rejected'
           WHERE id = ? AND project_id = ? AND mission_id = ? AND version = ?
             AND plan_hash = ? AND status = 'valid'`,
          [plan.id, command.projectId, command.missionId, plan.version, plan.planHash],
          { assertChanges: 1, assertError: () => repositoryError(409, 'PLAN_APPROVAL_CONFLICT',
            'Plan 状态已发生变化') }
        );
        updatedPlan = mapMissionPlanRow({ ...planRowValue, status: 'rejected' });
      }
      uow.add(
        `UPDATE missions SET state = 'planning', updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'awaiting_plan_approval'`,
        [command.now, command.projectId, command.missionId],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const outcomeEvent = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: outcome === 'rejected'
          ? 'mission.plan_rejected' : 'mission.plan_approval_closed',
        summary: outcome === 'rejected' ? '人工拒绝当前 Plan 版本' : 'Plan 审批关闭，返回规划',
        payload: {
          planId: plan.id, planVersion: plan.version, planHash: plan.planHash,
          decisionId, outcome, actor
        },
        createdAt: command.now, requestId: command.requestId
      });
      const reopenEvent = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.planning_reopened', summary: '返回规划以生成新的 Plan 版本',
        payload: {
          from: 'awaiting_plan_approval', to: 'planning',
          reason: outcome === 'rejected' ? 'plan_rejected' : `plan_approval_${outcome}`
        },
        createdAt: command.now, requestId: command.requestId
      });
      const remaining = database.prepare(`
        SELECT * FROM human_decisions
        WHERE project_id = ? AND mission_id = ? AND status = 'pending'
        ORDER BY requested_at ASC, id ASC
      `).all(command.projectId, command.missionId)
        .filter(row => row.id !== decisionId && !otherPending.some(item => item.id === row.id));
      const cancelledRemaining = cancelPendingDecisionRows(
        uow, remaining, actor, command.now, command.requestId
      );
      return {
        decision: updatedDecision,
        plan: updatedPlan,
        mission: mapMissionRow({ ...state.missionRaw, state: 'planning', updated_at: command.now }),
        tasks: [],
        dependencies: [],
        cancelledDecisions: [...cancelledDecisions, ...cancelledRemaining],
        executionEligibility: {
          status: 'not_eligible',
          physicalExecutionStarted: false,
          launchGranted: false,
          readyTaskIds: [],
          waitingTaskIds: [],
          reason: 'Plan 尚未批准，没有可执行工作'
        },
        eventIds: [outcomeEvent.id, reopenEvent.id]
      };
    });
  }

  function blockMission(input) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
    const blockerType = requireNonEmptyString(input.blockerType, 'blockerType', 'INVALID_MISSION_COMMAND');
    if (!['human_decision', 'external_dependency', 'resource', 'run_recovery', 'other'].includes(blockerType)) {
      throw invalidArgument('INVALID_MISSION_COMMAND', 'blockerType 无效');
    }
    const decisionId = input.decisionId == null ? null
      : requireNonEmptyString(input.decisionId, 'decisionId', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('blockMission', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      const blockedFrom = state.mission.state;
      if (!['planning', 'awaiting_plan_approval', 'running', 'synthesizing', 'awaiting_review']
        .includes(blockedFrom)) {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '当前 Mission 状态不能进入 blocked', {
          state: blockedFrom
        });
      }
      let originalWaitingApproval = null;
      if (blockedFrom === 'awaiting_plan_approval') {
        const approvals = pendingPlanApprovals(command.projectId, command.missionId);
        if (approvals.length !== 1) {
          throw repositoryError(409, 'MISSION_APPROVAL_WAIT_INVALID',
            '等待审批阶段必须绑定恰好一个 pending Plan Approval', {
              pendingPlanApprovalCount: approvals.length
            });
        }
        const approval = mapHumanDecisionRow(approvals[0]);
        const planRowValue = missionPlanRow(
          command.projectId, command.missionId, approval.planId
        );
        if (!planRowValue) {
          throw repositoryError(409, 'MISSION_APPROVAL_WAIT_INVALID',
            '原等待 Plan 审批引用的 Plan 不存在');
        }
        const plan = mapMissionPlanRow(planRowValue);
        const latest = latestPlanRow(command.projectId, command.missionId);
        const evidenceFingerprint = plan.validationResult?.evidence?.fingerprint ?? null;
        if (plan.status !== 'valid' || latest?.id !== plan.id
            || approval.planBinding?.projectId !== command.projectId
            || approval.planBinding?.missionId !== command.missionId
            || approval.planBinding?.planId !== plan.id
            || approval.planBinding?.planVersion !== plan.version
            || approval.planBinding?.planHash !== plan.planHash
            || approval.context?.validationEvidence?.fingerprint !== evidenceFingerprint
            || !evidenceFingerprint) {
          throw repositoryError(409, 'MISSION_APPROVAL_WAIT_INVALID',
            '原等待 Plan 审批与当前 Plan 版本、Hash 或证据不一致');
        }
        originalWaitingApproval = {
          decisionId: approval.id,
          planId: plan.id,
          planVersion: plan.version,
          planHash: plan.planHash,
          evidenceFingerprint
        };
      }
      if (['human_decision', 'run_recovery'].includes(blockerType)) {
        if (!decisionId) {
          throw invalidArgument('INVALID_MISSION_COMMAND', `${blockerType} 阻塞必须关联 Decision`);
        }
        const row = decisionRow(command.projectId, command.missionId, decisionId);
        if (!row || row.status !== 'pending') {
          throw repositoryError(409, 'MISSION_BLOCKER_DECISION_REQUIRED',
            '阻塞必须关联当前 Mission 的 pending Decision', { decisionId });
        }
        if (row.type === 'plan_approval') {
          throw repositoryError(409, 'PLAN_APPROVAL_NOT_GENERIC_BLOCKER',
            'Plan Approval 必须使用专用审批命令，不能伪装成通用阻塞 Decision', {
              decisionId
            });
        }
        if (blockerType === 'run_recovery' && row.type !== 'run_recovery') {
          throw repositoryError(409, 'MISSION_BLOCKER_DECISION_REQUIRED',
            'run_recovery 阻塞必须关联 run_recovery Decision', { decisionId });
        }
      } else if (decisionId) {
        throw invalidArgument('INVALID_MISSION_COMMAND', '非人工 Decision 阻塞不能携带 decisionId');
      }
      uow.add(
        `UPDATE missions SET state = 'blocked', updated_at = ?
         WHERE project_id = ? AND id = ? AND state = ?`,
        [command.now, command.projectId, command.missionId, blockedFrom],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.blocked', summary: 'Mission 进入可恢复阻塞',
        payload: {
          from: blockedFrom, to: 'blocked', blockedFrom, blockerType,
          reason, decisionId, actor, originalWaitingApproval
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({ ...state.missionRaw, state: 'blocked', updated_at: command.now }),
        blocker: {
          type: blockerType, reason, decisionId, from: blockedFrom, originalWaitingApproval
        },
        eventIds: [event.id]
      };
    });
  }

  function resumeMission(input, validate = null, guard = null) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('resumeMission', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (state.mission.state !== 'blocked') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 blocked Mission 可以恢复', {
          state: state.mission.state
        });
      }
      const blockedRow = database.prepare(`
        SELECT payload_json FROM run_events
        WHERE project_id = ? AND mission_id = ? AND type = 'mission.blocked'
        ORDER BY sequence DESC LIMIT 1
      `).get(command.projectId, command.missionId);
      if (!blockedRow) {
        throw repositoryError(409, 'MISSION_RESUME_EVIDENCE_REQUIRED', '缺少 Mission 进入 blocked 的可信记录');
      }
      const blocker = JSON.parse(blockedRow.payload_json);
      let target = blocker.blockedFrom;
      if (!['planning', 'awaiting_plan_approval', 'running', 'synthesizing', 'awaiting_review'].includes(target)) {
        throw repositoryError(409, 'MISSION_RESUME_EVIDENCE_REQUIRED', '阻塞前状态记录无效');
      }
      let decision = null;
      if (['human_decision', 'run_recovery'].includes(blocker.blockerType)) {
        if (!blocker.decisionId) {
          throw repositoryError(409, 'MISSION_RESUME_EVIDENCE_REQUIRED', '缺少关联 Decision');
        }
        const row = decisionRow(command.projectId, command.missionId, blocker.decisionId);
        if (!row) throw repositoryError(404, 'DECISION_NOT_FOUND', '阻塞关联的 Decision 不存在');
        if (row.status === 'pending') {
          throw repositoryError(409, 'MISSION_BLOCKER_PENDING', '人工 Decision 尚未解决');
        }
        if (blocker.blockerType === 'run_recovery') {
          const resolved = row.resolution_json ? JSON.parse(row.resolution_json) : null;
          if (row.status !== 'approved' || resolved?.stopped !== true
              || resolved?.workspacePreserved !== true || !resolved?.evidence) {
            throw repositoryError(409, 'MISSION_RESUME_EVIDENCE_REQUIRED',
              'Run 恢复需要已批准且包含停止与工作区证据的 Decision');
          }
        }
        decision = mapHumanDecisionRow(row);
      } else {
        const evidence = input.evidence;
        if (!((typeof evidence === 'string' && evidence.trim())
            || (isJsonObject(evidence) && Buffer.byteLength(canonicalJson(evidence), 'utf8') <= 16384))) {
          throw invalidArgument('MISSION_RESUME_EVIDENCE_REQUIRED', '解除外部阻塞必须提供可复核证据');
        }
      }
      let waitingApprovalDecision = null;
      let waitingApprovalOutcome = null;
      let preservedWaitingApproval = null;
      if (target === 'awaiting_plan_approval') {
        const waiting = blocker.originalWaitingApproval;
        if (!isJsonObject(waiting)
            || typeof waiting.decisionId !== 'string' || !waiting.decisionId
            || typeof waiting.planId !== 'string' || !waiting.planId
            || !Number.isSafeInteger(waiting.planVersion) || waiting.planVersion < 1
            || typeof waiting.planHash !== 'string' || !PLAN_HASH_PATTERN.test(waiting.planHash)
            || typeof waiting.evidenceFingerprint !== 'string'
            || !/^[a-f0-9]{64}$/.test(waiting.evidenceFingerprint)) {
          throw repositoryError(409, 'MISSION_RESUME_EVIDENCE_REQUIRED',
            '等待审批任务进入 blocked 时缺少原 Plan Approval 精确绑定');
        }
        const row = decisionRow(command.projectId, command.missionId, waiting.decisionId);
        if (!row) {
          target = 'planning';
          waitingApprovalOutcome = 'missing';
        } else {
          const mapped = mapHumanDecisionRow(row);
          const bindingMatches = mapped.type === 'plan_approval'
            && mapped.planId === waiting.planId
            && mapped.planBinding?.projectId === command.projectId
            && mapped.planBinding?.missionId === command.missionId
            && mapped.planBinding?.planVersion === waiting.planVersion
            && mapped.planBinding?.planHash === waiting.planHash
            && mapped.context?.validationEvidence?.fingerprint === waiting.evidenceFingerprint;
          if (!bindingMatches) {
            if (row.status === 'approved') {
              throw repositoryError(409, 'MISSION_APPROVAL_STATE_CONFLICT',
                '阻塞期间的 Plan Approval 绑定不一致，但记录已标记批准', {
                  decisionId: row.id
                });
            }
            if (row.status === 'pending') {
              waitingApprovalDecision = cancelPendingDecisionRows(
                uow, [row], actor, command.now, command.requestId
              )[0];
            }
            target = 'planning';
            waitingApprovalOutcome = 'invalidated';
          } else if (row.status === 'pending') {
            const expiresAtMs = row.expires_at === null ? null : Date.parse(row.expires_at);
            const expired = expiresAtMs !== null
              && Number.isFinite(expiresAtMs)
              && expiresAtMs <= Date.parse(command.now);
            const planRowValue = missionPlanRow(
              command.projectId, command.missionId, waiting.planId
            );
            const plan = planRowValue ? mapMissionPlanRow(planRowValue) : null;
            const latest = latestPlanRow(command.projectId, command.missionId);
            const planStillValid = plan !== null
              && plan.status === 'valid'
              && plan.version === waiting.planVersion
              && plan.planHash === waiting.planHash
              && latest?.id === plan.id
              && plan.validationResult?.evidence?.fingerprint === waiting.evidenceFingerprint;
            let currentEvidenceValid = true;
            if (planStillValid && typeof validate === 'function') {
              const current = validatePlanWith(validate, state, plan.plan);
              currentEvidenceValid = current.outcome === 'valid'
                && current.evidence.fingerprint === waiting.evidenceFingerprint;
            }
            if (!expired && planStillValid && currentEvidenceValid) {
              target = 'awaiting_plan_approval';
              waitingApprovalOutcome = 'preserved';
              waitingApprovalDecision = mapped;
              preservedWaitingApproval = mapped.id;
            } else {
              if (expired) {
                uow.add(
                  `UPDATE human_decisions SET status = 'expired', resolved_at = ?,
                     resolved_by = NULL, resolution_json = NULL
                   WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'pending'`,
                  [command.now, row.id, command.projectId, command.missionId],
                  { assertChanges: 1, assertError: () => repositoryError(409,
                    'DECISION_ALREADY_RESOLVED', 'Plan Approval Decision 已被其他命令处理', {
                      decisionId: row.id
                    }) }
                );
                waitingApprovalDecision = mapHumanDecisionRow({
                  ...row, status: 'expired', resolved_by: null, resolved_at: command.now,
                  resolution_json: null
                });
                addDecisionEvent(uow, waitingApprovalDecision, command.requestId);
              } else {
                waitingApprovalDecision = cancelPendingDecisionRows(
                  uow, [row], actor, command.now, command.requestId
                )[0];
              }
              target = 'planning';
              waitingApprovalOutcome = expired ? 'expired' : 'invalidated';
            }
          } else if (row.status === 'approved') {
            throw repositoryError(409, 'MISSION_APPROVAL_STATE_CONFLICT',
              '阻塞期间出现已批准 Plan Approval，但仍缺少对应的任务生成事务', {
                decisionId: row.id
              });
          } else {
            waitingApprovalDecision = mapped;
            target = 'planning';
            waitingApprovalOutcome = row.status === 'rejected'
              ? 'rejected' : row.status;
          }
        }
      }
      const pendingRows = database.prepare(`
        SELECT id,type,status,context_json FROM human_decisions
        WHERE project_id = ? AND mission_id = ? AND status = 'pending'
        ORDER BY requested_at ASC, id ASC
      `).all(command.projectId, command.missionId);
      const providerPendingState = new Map();
      for (const pendingRow of pendingRows) {
        let context = null;
        try { context = pendingRow.context_json
          ? JSON.parse(pendingRow.context_json) : null; } catch { context = null; }
        if (![
          PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
          PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND
        ].includes(context?.kind)) continue;
        if (typeof context.provider !== 'string' || !context.provider) continue;
        if (!providerPendingState.has(context.provider)) {
          const providerState = readProviderRateLimitState(
            database, context.provider
          );
          const decisions = providerState
            ? providerRateLimitDecisions(database, providerState, command.now)
            : { pending: [], effective: [], conflict: null };
          providerPendingState.set(context.provider, {
            pendingIds: new Set(decisions.pending.map(item => item.id)),
            conflict: Boolean(decisions.conflict)
          });
        }
      }
      const stillPending = pendingRows
        .filter(item => item.id !== preservedWaitingApproval
          && !(waitingApprovalDecision?.status !== 'pending'
            && item.id === waitingApprovalDecision?.id))
        .filter(item => {
          let context = null;
          try { context = item.context_json
            ? JSON.parse(item.context_json) : null; } catch { context = null; }
          if (![
            PROVIDER_RATE_LIMIT_EXHAUSTED_KIND,
            PROVIDER_RATE_LIMIT_REAUTHORIZATION_KIND
          ].includes(context?.kind)) return true;
          if (typeof context.provider !== 'string' || !context.provider) {
            // Corrupt provider-decision context is not proof that the pending
            // work is stale; keep the explicit cancel path as its only safe
            // close operation.
            return true;
          }
          const state = providerPendingState.get(context.provider);
          return state?.conflict === true
            || state?.pendingIds.has(item.id) === true;
        });
      if (stillPending.length) {
        throw repositoryError(409, 'MISSION_BLOCKER_PENDING', '仍有未解决的人工 Decision，不能恢复 Mission', {
          pendingDecisionIds: stillPending.map(item => item.id)
        });
      }
      if (guard !== null) {
        if (typeof guard !== 'function') {
          throw invalidArgument('INVALID_MISSION_COMMAND', 'Mission 恢复复核回调无效');
        }
        const checked = guard();
        if (checked && typeof checked.then === 'function') {
          throw invalidArgument('ASYNC_MISSION_TRANSACTION_FORBIDDEN',
            'Mission 恢复事务内复核必须同步完成');
        }
      }
      uow.add(
        `UPDATE missions SET state = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'blocked'`,
        [target, command.now, command.projectId, command.missionId],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const evidenceDigest = input.evidence === undefined
        ? null
        : createHash('sha256').update(canonicalJson(input.evidence), 'utf8').digest('hex');
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.resumed', summary: '阻塞条件已解决，恢复 Mission 状态',
        payload: {
          from: 'blocked', to: target, blockerType: blocker.blockerType,
          decisionId: blocker.decisionId ?? null, decisionStatus: decision?.status ?? null,
          originalWaitingApproval: blocker.originalWaitingApproval ?? null,
          waitingApprovalOutcome,
          awaitingApprovalPreserved: preservedWaitingApproval !== null,
          waitingApprovalDecisionId: waitingApprovalDecision?.id ?? null,
          waitingApprovalDecisionStatus: waitingApprovalDecision?.status ?? null,
          reason, evidenceDigest, actor, executionRestarted: false
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({ ...state.missionRaw, state: target, updated_at: command.now }),
        resumedFrom: 'blocked',
        decision: decision ?? waitingApprovalDecision,
        awaitingApprovalPreserved: preservedWaitingApproval !== null,
        waitingApprovalOutcome,
        executionRestarted: false,
        eventIds: [event.id]
      };
    });
  }

  function getMissionResumeBlocker(projectId, missionId) {
    const row = database.prepare(`
      SELECT payload_json FROM run_events
      WHERE project_id = ? AND mission_id = ? AND type = 'mission.blocked'
      ORDER BY sequence DESC LIMIT 1
    `).get(projectId, missionId);
    if (!row) return null;
    try { return JSON.parse(row.payload_json); }
    catch { return null; }
  }

  function cancelMission(input) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('cancelMission', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (['completed', 'failed', 'cancelled', 'rejected'].includes(state.mission.state)) {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', 'Mission 已处于终态', {
          state: state.mission.state
        });
      }
      requireNoActiveExecution(command.projectId, command.missionId);
      const pendingRows = database.prepare(`
        SELECT * FROM human_decisions
        WHERE project_id = ? AND mission_id = ? AND status = 'pending'
        ORDER BY requested_at ASC, id ASC
      `).all(command.projectId, command.missionId);
      const cancelled = cancelPendingDecisionRows(
        uow, pendingRows, actor, command.now, command.requestId
      );
      uow.add(
        `UPDATE missions SET state = 'cancelled', ended_at = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND state = ?`,
        [command.now, command.now, command.projectId, command.missionId, state.mission.state],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.cancelled', summary: '取消 Mission 并保留既有工作记录',
        payload: {
          from: state.mission.state, to: 'cancelled', actor, reason,
          cancelledDecisionIds: cancelled.map(item => item.id),
          physicalExecutionStopped: false,
          note: '本命令仅在确认没有活动或失联执行时进入 cancelled'
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({
          ...state.missionRaw, state: 'cancelled', ended_at: command.now, updated_at: command.now
        }),
        cancelledDecisions: cancelled,
        preservedTaskIds: database.prepare(`
          SELECT id FROM tasks WHERE project_id = ? AND mission_id = ? ORDER BY id ASC
        `).all(command.projectId, command.missionId).map(row => row.id),
        eventIds: [event.id]
      };
    });
  }

  function failMission(input) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
    const failureCode = requireNonEmptyString(input.failureCode, 'failureCode', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('failMission', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (['completed', 'failed', 'cancelled', 'rejected'].includes(state.mission.state)) {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', 'Mission 已处于终态', {
          state: state.mission.state
        });
      }
      requireNoActiveExecution(command.projectId, command.missionId);
      const pendingRows = database.prepare(`
        SELECT * FROM human_decisions
        WHERE project_id = ? AND mission_id = ? AND status = 'pending'
        ORDER BY requested_at ASC, id ASC
      `).all(command.projectId, command.missionId);
      const cancelled = cancelPendingDecisionRows(
        uow, pendingRows, actor, command.now, command.requestId
      );
      uow.add(
        `UPDATE missions SET state = 'failed', ended_at = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND state = ?`,
        [command.now, command.now, command.projectId, command.missionId, state.mission.state],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.failed', summary: '系统判定 Mission 不能按当前策略继续',
        payload: {
          from: state.mission.state, to: 'failed', actor, failureCode, reason,
          cancelledDecisionIds: cancelled.map(item => item.id),
          physicalExecutionStopped: false
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({
          ...state.missionRaw, state: 'failed', ended_at: command.now, updated_at: command.now
        }),
        failureCode,
        eventIds: [event.id]
      };
    });
  }

  function enterMissionSynthesis(input) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const reason = input.reason == null ? '开始确定性汇总'
      : requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('enterSynthesis', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (state.mission.state !== 'running') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 running Mission 可以进入 synthesizing', {
          state: state.mission.state
        });
      }
      const approvedRow = approvedPlanRow(command.projectId, command.missionId);
      if (!approvedRow) {
        throw repositoryError(409, 'MISSION_PLAN_NOT_APPROVED', 'Mission 没有当前批准 Plan');
      }
      const tasks = database.prepare(`
        SELECT * FROM tasks WHERE project_id = ? AND mission_id = ? AND source_plan_id = ?
      `).all(command.projectId, command.missionId, approvedRow.id);
      if (tasks.length === 0) {
        throw repositoryError(409, 'MISSION_WORK_INCOMPLETE', 'Mission 尚未生成 Workstream Task');
      }
      if (tasks.some(task => !['done', 'closed'].includes(task.state))) {
        throw repositoryError(409, 'MISSION_WORK_INCOMPLETE', '批准 Plan 的 Task 尚未全部完成', {
          incompleteTaskIds: tasks.filter(task => !['done', 'closed'].includes(task.state)).map(task => task.id)
        });
      }
      const unresolved = database.prepare(`
        SELECT d.id FROM task_dependencies d
        JOIN tasks t ON t.id = d.task_id
        WHERE t.project_id = ? AND t.mission_id = ? AND t.source_plan_id = ? AND d.resolved_at IS NULL
        LIMIT 1
      `).get(command.projectId, command.missionId, approvedRow.id);
      if (unresolved) {
        throw repositoryError(409, 'MISSION_WORK_INCOMPLETE', 'Task 依赖尚未全部解除', {
          dependencyId: unresolved.id
        });
      }
      requireNoActiveExecution(command.projectId, command.missionId);
      const pending = database.prepare(`
        SELECT id FROM human_decisions WHERE project_id = ? AND mission_id = ? AND status = 'pending' LIMIT 1
      `).get(command.projectId, command.missionId);
      if (pending) {
        throw repositoryError(409, 'MISSION_DECISION_PENDING', '仍有未解决 Human Decision', {
          decisionId: pending.id
        });
      }
      uow.add(
        `UPDATE missions SET state = 'synthesizing', updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'running'`,
        [command.now, command.projectId, command.missionId],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.synthesizing', summary: 'Mission 工作完成，进入确定性汇总阶段',
        payload: {
          from: 'running', to: 'synthesizing', actor, reason,
          approvedPlanId: approvedRow.id, taskIds: tasks.map(task => task.id),
          synthesisStarted: false
        },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({ ...state.missionRaw, state: 'synthesizing', updated_at: command.now }),
        synthesisStarted: false,
        eventIds: [event.id]
      };
    });
  }

  function rejectFinalMission(input) {
    requireInputObject(input);
    const actor = requireNonEmptyString(input.actor, 'actor', 'INVALID_MISSION_COMMAND');
    const decisionId = requireNonEmptyString(input.decisionId, 'decisionId', 'INVALID_MISSION_COMMAND');
    const reason = requireNonEmptyString(input.reason, 'reason', 'INVALID_MISSION_COMMAND');
    return missionCommandTransaction('rejectMission', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      if (state.mission.state !== 'awaiting_review') {
        throw repositoryError(409, 'MISSION_TRANSITION_INVALID', '只有 awaiting_review Mission 可以拒绝交付', {
          state: state.mission.state
        });
      }
      requireNoActiveExecution(command.projectId, command.missionId);
      const row = decisionRow(command.projectId, command.missionId, decisionId);
      if (!row || row.type !== 'final_acceptance' || row.status !== 'rejected') {
        throw repositoryError(409, 'FINAL_REJECTION_DECISION_REQUIRED',
          '拒绝交付需要已解决的 final_acceptance rejected Decision');
      }
      uow.add(
        `UPDATE missions SET state = 'rejected', ended_at = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND state = 'awaiting_review'`,
        [command.now, command.now, command.projectId, command.missionId],
        { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
          'Mission 状态已发生变化') }
      );
      const event = addMissionEvent(uow, {
        projectId: command.projectId, missionId: command.missionId,
        type: 'mission.rejected', summary: '人工拒绝最终交付并终止 Mission',
        payload: { from: 'awaiting_review', to: 'rejected', actor, reason, decisionId },
        createdAt: command.now, requestId: command.requestId
      });
      return {
        mission: mapMissionRow({
          ...state.missionRaw, state: 'rejected', ended_at: command.now, updated_at: command.now
        }),
        decision: mapHumanDecisionRow(row),
        eventIds: [event.id]
      };
    });
  }

  function expireDueHumanDecisions(input) {
    requireInputObject(input);
    const actor = input.actor || 'system:clock';
    return missionCommandTransaction('expireDecisions', input, actor, (uow, command) => {
      const state = planningState(command.projectId, command.missionId);
      const due = database.prepare(`
        SELECT * FROM human_decisions
        WHERE project_id = ? AND mission_id = ? AND status = 'pending'
          AND expires_at IS NOT NULL AND expires_at <= ?
        ORDER BY expires_at ASC, id ASC
      `).all(command.projectId, command.missionId, command.now);
      const expired = [];
      for (const row of due) {
        uow.add(
          `UPDATE human_decisions SET status = 'expired', resolved_at = ?, resolved_by = NULL,
            resolution_json = NULL
           WHERE id = ? AND project_id = ? AND mission_id = ? AND status = 'pending'
             AND expires_at IS NOT NULL AND expires_at <= ?`,
          [command.now, row.id, command.projectId, command.missionId, command.now],
          { assertChanges: 1, assertError: () => repositoryError(409, 'DECISION_ALREADY_RESOLVED',
            'Decision 已由其他命令处理', { decisionId: row.id }) }
        );
        const updated = mapHumanDecisionRow({
          ...row, status: 'expired', resolved_by: null, resolved_at: command.now, resolution_json: null
        });
        addDecisionEvent(uow, updated, command.requestId);
        expired.push(updated);
      }
      let mission = state.mission;
      let cancelledDecisions = [];
      let eventIds = [];
      if (expired.some(decision => decision.type === 'plan_approval')
          && state.mission.state === 'awaiting_plan_approval') {
        const expiredIds = new Set(due.map(row => row.id));
        const remaining = pendingPlanApprovals(command.projectId, command.missionId)
          .filter(row => !expiredIds.has(row.id));
        cancelledDecisions = cancelPendingDecisionRows(
          uow, remaining, actor, command.now, command.requestId
        );
        uow.add(
          `UPDATE missions SET state = 'planning', updated_at = ?
           WHERE project_id = ? AND id = ? AND state = 'awaiting_plan_approval'`,
          [command.now, command.projectId, command.missionId],
          { assertChanges: 1, assertError: () => repositoryError(409, 'MISSION_TRANSITION_INVALID',
            'Mission 状态已发生变化') }
        );
        const reopened = addMissionEvent(uow, {
          projectId: command.projectId, missionId: command.missionId,
          type: 'mission.planning_reopened', summary: 'Plan 审批到期，未批准并返回规划',
          payload: {
            from: 'awaiting_plan_approval', to: 'planning',
            expiredDecisionIds: expired.map(decision => decision.id),
            cancelledDecisionIds: cancelledDecisions.map(decision => decision.id),
            reason: 'plan_approval_expired'
          },
          createdAt: command.now, requestId: command.requestId
        });
        eventIds = [reopened.id];
        mission = mapMissionRow({ ...state.missionRaw, state: 'planning', updated_at: command.now });
      }
      return {
        expiredDecisions: expired,
        cancelledDecisions,
        mission,
        eventIds
      };
    });
  }

  function listMissionTasks(projectIdInput, missionIdInput, sourcePlanIdInput = null) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_MISSION');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_MISSION');
    requireProject(projectId);
    requireMission(projectId, missionId);
    const planId = sourcePlanIdInput == null ? null
      : requireNonEmptyString(sourcePlanIdInput, 'sourcePlanId', 'INVALID_MISSION');
    const rows = planId === null
      ? database.prepare(`
        SELECT * FROM tasks WHERE project_id = ? AND mission_id = ?
        ORDER BY project_number ASC, id ASC
      `).all(projectId, missionId)
      : database.prepare(`
        SELECT * FROM tasks WHERE project_id = ? AND mission_id = ? AND source_plan_id = ?
        ORDER BY project_number ASC, id ASC
      `).all(projectId, missionId, planId);
    return rows.map(mapMissionTaskRow);
  }

  function listMissionTaskDependencies(projectIdInput, missionIdInput, sourcePlanIdInput = null) {
    const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_MISSION');
    const missionId = requireNonEmptyString(missionIdInput, 'missionId', 'INVALID_MISSION');
    requireProject(projectId);
    requireMission(projectId, missionId);
    const planId = sourcePlanIdInput == null ? null
      : requireNonEmptyString(sourcePlanIdInput, 'sourcePlanId', 'INVALID_MISSION');
    const rows = planId === null
      ? database.prepare(`
        SELECT d.* FROM task_dependencies d
        JOIN tasks t ON t.id = d.task_id
        WHERE t.project_id = ? AND t.mission_id = ?
        ORDER BY d.created_at ASC, d.id ASC
      `).all(projectId, missionId)
      : database.prepare(`
        SELECT d.* FROM task_dependencies d
        JOIN tasks t ON t.id = d.task_id
        WHERE t.project_id = ? AND t.mission_id = ? AND t.source_plan_id = ?
        ORDER BY d.created_at ASC, d.id ASC
      `).all(projectId, missionId, planId);
    return rows.map(row => ({
      id: row.id,
      taskId: row.task_id,
      blockedByTaskId: row.blocked_by_task_id,
      condition: row.condition,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? null
    }));
  }

  function listRunningMissionsForDispatch() {
    return database.prepare(`SELECT m.id AS missionId,m.project_id AS projectId,
        m.concurrency_limit AS concurrencyLimit,m.updated_at AS updatedAt
      FROM missions m JOIN projects p ON p.id=m.project_id
      WHERE m.state='running' AND p.archived_at IS NULL
      ORDER BY m.project_id ASC,m.created_at ASC,m.id ASC`).all().map(row => ({
      missionId: row.missionId,
      projectId: row.projectId,
      concurrencyLimit: Number(row.concurrencyLimit),
      updatedAt: row.updatedAt
    }));
  }

  // Entity write methods added incrementally. Each method receives a
  // UnitOfWork so a single request can group all of its writes into one
  // transaction. SQL is hardcoded per entity; identifiers never come from
  // request input.
  return {
    getProject(projectIdInput) {
      const projectId = requireNonEmptyString(projectIdInput, 'projectId', 'INVALID_PROJECT');
      const row = database.prepare(`
        SELECT id, prefix, title, visibility, owner, created_at, archived_at
        FROM projects WHERE id = ?
      `).get(projectId);
      return row ? {
        id: row.id, prefix: row.prefix, title: row.title, visibility: row.visibility,
        owner: row.owner, createdAt: row.created_at, archivedAt: row.archived_at ?? null
      } : null;
    },

    getMissionTask(input) {
      requireInputObject(input);
      const projectId = requireNonEmptyString(input.projectId, 'projectId', 'INVALID_MISSION');
      const missionId = requireNonEmptyString(input.missionId, 'missionId', 'INVALID_MISSION');
      const taskId = requireNonEmptyString(input.taskId, 'taskId', 'INVALID_MISSION');
      requireProject(projectId);
      requireMission(projectId, missionId);
      const row = database.prepare(`
        SELECT * FROM tasks WHERE project_id = ? AND mission_id = ? AND id = ?
      `).get(projectId, missionId, taskId);
      return row ? mapMissionTaskRow(row) : null;
    },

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
    startMissionPlanning,
    peekMissionCommand,
    reopenMissionPlanning,
    blockMission,
    resumeMission,
    cancelMission,
    failMission,
    enterMissionSynthesis,
    rejectFinalMission,
    expireDueHumanDecisions,
    listMissionTasks,
    listMissionTaskDependencies,
    listRunningMissionsForDispatch,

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
    submitMissionPlanDraft,
    runPlanReview,
    requestPlanApproval,
    resolvePlanApprovalAndMaterialize,
    getMissionResumeBlocker,

    ...createExecutionRepository({
      database, currentTime, runTransaction, requireMission, getAgentProfile, getApprovedMissionPlan, generatedId,
      budget,
      snapshotForRun: profile => snapshotForRun(profile, capabilityMatrix)
    }),
    budget,
    getBudgetStatus: budget?.getBudgetStatus ?? null,
    getBudgetCapabilities: budget?.getBudgetCapabilities ?? null,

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
