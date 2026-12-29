import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import {
  lstat, mkdir, open, readFile, realpath, rm, stat, statfs
} from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalJson, isJsonObject, normalizeStrictPermissionScope
} from './mission-domain.js';
import {
  createTrustedGitRuntime, inspectLocalGitConfig, parseNameStatus, parseNumstat,
  parsePorcelainV2Status, parseWorktreeList, safeText
} from './git-runtime.js';
import { createRuntimeError, redactSecrets, safeDetails } from './runtime-errors.js';
import { assertBranchOwnership, branchContinuity, observeBranch } from './git-branch-ownership.js';
import { validateRelativeAgentPath } from './security-policy.js';

const MIN_GIT_VERSION = Object.freeze({ major: 2, minor: 30, patch: 0 });
const DEFAULT_MIN_FREE_BYTES = 256n * 1024n * 1024n;
const DEFAULT_MIN_FREE_PERCENT = 2;
const DEFAULT_OPERATION_LEASE_SECONDS = 15;
const MAX_SNAPSHOT_FILES = 10000;
const MAX_COMMITS = 512;
const MAX_EVENT_LOG_ROWS = 128;
const MAX_ATTRIBUTE_FILES = 512;
const HASH_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const SHORT_HASH_PATTERN = /^[a-f0-9]{7,64}$/i;
const DEFAULT_SENSITIVE_PATTERNS = Object.freeze([
  '.env', '.env.*', '**/.env', '**/.env.*',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.kdbx',
  '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.kdbx',
  '**/id_rsa', '**/id_ed25519', '**/credentials', '**/credentials.*',
  '**/secrets', '**/secrets.*', '.npmrc', '.pypirc', '.netrc',
  '**/.aws/credentials', '**/.ssh/**'
]);
const DEFAULT_FORBIDDEN_PATTERNS = Object.freeze([
  '.git', '.git/**', '.minimap', '.minimap/**',
  '.gitmodules', '.gitmodules/**',
  'minimap.db', 'minimap.db-*', 'minimap.db/**'
]);

function managerError(code, message, details = {}, status = null) {
  return createRuntimeError(code, message, {
    details,
    ...(status === null ? {} : { status })
  });
}

function text(value, field, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
      || value.includes('\0') || !value.isWellFormed()) {
    throw managerError('INVALID_WORKTREE_INPUT', `${field} 无效`, { field }, 400);
  }
  return value;
}

function optionalText(value, field, max = 512) {
  return value === undefined || value === null ? null : text(value, field, max);
}

function positiveInteger(value, field, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > Number.MAX_SAFE_INTEGER) {
    throw managerError('INVALID_WORKTREE_INPUT', `${field} 无效`, { field }, 400);
  }
  return value;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function digestJson(value) {
  return hash(canonicalJson(value));
}

function nowIso(clock) {
  const value = clock();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw managerError('CLOCK_FAILURE', 'Worktree Manager 时钟无效', {}, 500);
  }
  return date.toISOString();
}

function addSeconds(iso, seconds) {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString();
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
  return Boolean(left && right && pathKey(left) === pathKey(right));
}

function relativePath(root, candidate) {
  return path.relative(pathKey(root), pathKey(candidate));
}

function contained(root, candidate) {
  const relative = relativePath(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative);
}

function overlaps(left, right) {
  return contained(left, right) || contained(right, left);
}

function directoryIdentity(info) {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    mode: String(info.mode),
    birthtimeNs: String(info.birthtimeNs)
  };
}

function sameIdentity(left, right) {
  return Boolean(left && right
    && left.dev === right.dev
    && left.ino === right.ino
    && left.birthtimeNs === right.birthtimeNs);
}

function parseGitVersion(output) {
  const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?/i.exec(output.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] || 0),
    text: output.trim().split(/\r?\n/)[0]
  };
}

function versionAtLeast(actual, minimum) {
  for (const field of ['major', 'minor', 'patch']) {
    if (actual[field] > minimum[field]) return true;
    if (actual[field] < minimum[field]) return false;
  }
  return true;
}

function safeSegment(value, max = 24) {
  const lower = String(value).toLowerCase();
  const cleaned = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned) return 'x';
  const stem = cleaned.replace(/\.[^.]*$/, '');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(stem)) return `x-${stem}`;
  return cleaned.slice(0, max).replace(/-+$/g, '') || 'x';
}

export function encodeWorktreeIdSegment(kind, value) {
  text(value, 'id', 512);
  const digest = hash(`${kind}\0${value}`).slice(0, 16);
  return `${kind}-${safeSegment(value, 28)}-${digest}`;
}

export function deriveRunBranch({ missionId, runId, agentProfileId, workstreamKey }) {
  const mission = hash(missionId).slice(0, 8);
  const agent = safeSegment(agentProfileId, 24);
  const workstream = safeSegment(workstreamKey, 32);
  const unique = hash(runId).slice(0, 16);
  const branch = `minimap/${mission}/${agent}/${workstream}-${unique}`;
  if (branch.length > 200 || !isSafeBranchName(branch)) {
    throw managerError('WORKSPACE_UNSAFE', '派生 branch 超出安全范围', {}, 409);
  }
  return branch;
}

export function isSafeBranchName(branch) {
  if (typeof branch !== 'string' || !branch || branch.length > 240
      || branch.trim() !== branch || !branch.isWellFormed()
      || /[\u0000-\u0020\u007f~^:?*[\]\\]/u.test(branch)
      || branch === '@' || branch.includes('..') || branch.includes('@{')
      || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')
      || branch.startsWith('-') || branch.includes('//')) return false;
  return branch.split('/').every(segment =>
    segment.length > 0
    && !segment.startsWith('.')
    && !segment.endsWith('.')
    && !segment.endsWith('.lock')
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment));
}

function globToCaseSensitiveRegExp(pattern) {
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
  return new RegExp(source + '$', process.platform === 'win32' ? 'i' : '');
}

function matchesPattern(relative, pattern) {
  const normalized = String(pattern).replaceAll('\\', '/');
  return globToCaseSensitiveRegExp(normalized).test(relative);
}

function matchesAny(relative, patterns) {
  return patterns.some(pattern => matchesPattern(relative, pattern));
}

function pickRun(row, camel, snake) {
  return row?.[snake] ?? row?.[camel];
}

function mapBinding(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id,
    repositoryPath: row.repository_path,
    repositoryRealPath: row.repository_real_path,
    repositoryIdentity: {
      dev: row.repository_dev,
      ino: row.repository_ino,
      birthtimeNs: row.repository_birthtime_ns
    },
    gitCommonDir: row.git_common_dir,
    gitCommonIdentity: {
      dev: row.git_common_dev,
      ino: row.git_common_ino,
      birthtimeNs: row.git_common_birthtime_ns
    },
    defaultBranch: row.default_branch,
    defaultBranchCommit: row.default_branch_commit,
    defaultBranchSource: row.default_branch_source,
    currentBranch: row.current_branch,
    currentHeadCommit: row.current_head_commit,
    baseCommit: row.base_commit,
    baseCommitSource: row.base_commit_source,
    worktreeRoot: row.worktree_root,
    worktreeRootIdentity: {
      dev: row.worktree_root_dev,
      ino: row.worktree_root_ino,
      birthtimeNs: row.worktree_root_birthtime_ns
    },
    gitVersion: row.git_version,
    capabilities: JSON.parse(row.capabilities_json),
    preflightDigest: row.preflight_digest,
    createdAt: row.created_at
  };
}

function mapManaged(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id,
    ownerKind: row.owner_kind,
    ownerId: row.owner_id,
    runId: row.run_id,
    integrationId: row.integration_id,
    repositoryBindingId: row.repository_binding_id,
    operationId: row.operation_id,
    resourceKey: row.resource_key,
    taskId: row.task_id,
    planId: row.plan_id,
    attempt: row.attempt,
    agentProfileId: row.agent_profile_id,
    agentProfileVersion: row.agent_profile_version,
    path: row.path,
    pathKey: row.path_key,
    branch: row.branch,
    baseCommit: row.base_commit,
    baselineKind: row.baseline_kind,
    baselineIntegrationId: row.baseline_integration_id ?? null,
    baselineEvidence: JSON.parse(row.baseline_evidence_json || '{}'),
    directoryIdentity: row.directory_dev ? {
      dev: row.directory_dev,
      ino: row.directory_ino,
      birthtimeNs: row.directory_birthtime_ns
    } : null,
    gitAdminPath: row.git_admin_path,
    gitAdminIdentity: row.git_admin_dev ? {
      dev: row.git_admin_dev,
      ino: row.git_admin_ino,
      birthtimeNs: row.git_admin_birthtime_ns
    } : null,
    state: row.state,
    retentionUntil: row.retention_until,
    cleanupOperationId: row.cleanup_operation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapOperation(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    missionId: row.mission_id,
    runId: row.run_id,
    kind: row.operation_kind,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    parameters: JSON.parse(row.parameters_json),
    resourceKey: row.resource_key,
    state: row.state,
    evidence: JSON.parse(row.evidence_json),
    errorCode: row.error_code,
    errorSummary: row.error_summary,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function parseLsTree(buffer) {
  const entries = [];
  for (const record of buffer.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) return { malformed: true, entries: [] };
    const meta = record.slice(0, tab).split(' ');
    if (meta.length !== 3) return { malformed: true, entries: [] };
    entries.push({
      mode: meta[0],
      type: meta[1],
      oid: meta[2],
      path: record.slice(tab + 1)
    });
  }
  return { malformed: false, entries };
}

function parseRefList(buffer) {
  return buffer.toString('utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const [oid, ref] = line.trim().split(/\s+/);
    return { oid, ref };
  });
}

function parseGitShow(buffer) {
  const fields = buffer.toString('utf8').replace(/\r?\n$/, '').split('\0');
  if (fields.length < 5) return null;
  return {
    oid: fields[0],
    tree: fields[1],
    parents: fields[2] ? fields[2].split(' ').filter(Boolean) : [],
    authorTimestamp: Number(fields[3]),
    subject: redactSecrets(fields[4]).slice(0, 512)
  };
}

export function createWorktreeManager({
  database: db,
  repository,
  gitExecutable = null,
  dataDir,
  worktreeRoot = null,
  reservedPaths = null,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  minFreePercent = DEFAULT_MIN_FREE_PERCENT,
  diskSpaceProbe = null,
  writableProbe = null,
  sensitivePatterns = DEFAULT_SENSITIVE_PATTERNS,
  forbiddenPatterns = DEFAULT_FORBIDDEN_PATTERNS,
  operationLeaseSeconds = DEFAULT_OPERATION_LEASE_SECONDS,
  projectRepositoryAuthorizer = null,
  clock = () => new Date(),
  runtime = null
}) {
  if (!db || !repository) throw new Error('Worktree Manager 需要 database 与 repository');
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new Error('Worktree Manager dataDir 必须是绝对路径');
  }
  if (typeof minFreeBytes !== 'bigint' && !Number.isSafeInteger(minFreeBytes)) {
    throw new Error('minFreeBytes 必须是整数');
  }
  if (!Number.isSafeInteger(minFreePercent) || minFreePercent < 0 || minFreePercent > 50) {
    throw new Error('minFreePercent 必须在 0..50 之间');
  }
  const minimumFree = BigInt(minFreeBytes);
  if (worktreeRoot !== null && worktreeRoot !== undefined
      && (typeof worktreeRoot !== 'string' || !path.isAbsolute(worktreeRoot)
        || worktreeRoot.includes('\0') || !worktreeRoot.isWellFormed())) {
    throw new Error('Worktree root 显式配置必须是绝对路径');
  }
  const configuredRootInput = worktreeRoot !== null && worktreeRoot !== undefined
    ? path.resolve(worktreeRoot)
    : path.join(path.resolve(dataDir), 'worktrees');
  if (path.parse(configuredRootInput).root === configuredRootInput) {
    throw new Error('Worktree root 不能是文件系统根目录');
  }
  const configuredReserved = (reservedPaths || [
    path.join(path.resolve(dataDir), 'minimap.db'),
    path.join(path.resolve(dataDir), 'credentials'),
    path.join(path.resolve(dataDir), 'backups')
  ]).map(value => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      throw new Error('reservedPaths 必须是绝对路径数组');
    }
    return path.resolve(value);
  });
  if (!Array.isArray(sensitivePatterns) || sensitivePatterns.some(item =>
    typeof item !== 'string' || !item || item.length > 256)) {
    throw new Error('sensitivePatterns 无效');
  }
  if (!Array.isArray(forbiddenPatterns) || forbiddenPatterns.some(item =>
    typeof item !== 'string' || !item || item.length > 256)) {
    throw new Error('forbiddenPatterns 无效');
  }
  if (!Number.isSafeInteger(operationLeaseSeconds)
      || operationLeaseSeconds < 1 || operationLeaseSeconds > 3600) {
    throw new Error('operationLeaseSeconds 无效');
  }
  const gitRuntime = runtime || createTrustedGitRuntime({ gitExecutable });
  const probeTable = db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='managed_worktrees'"
  ).get();
  if (!probeTable) {
    throw new Error('Worktree Manager 需要 Migration 12');
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      if (result && typeof result.then === 'function') {
        throw new Error('Worktree 写事务不允许异步回调');
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }

  function requireRepositoryAuthorization({
    projectId, missionId, repositoryPath, action
  }) {
    if (typeof projectRepositoryAuthorizer !== 'function') {
      throw managerError('PROJECT_REPOSITORY_NOT_AUTHORIZED',
        '项目没有可用的受信仓库授权配置', {}, 403);
    }
    let grant;
    try {
      grant = projectRepositoryAuthorizer({
        projectId, missionId: missionId || null,
        repositoryPath, action
      });
    } catch {
      throw managerError('PROJECT_REPOSITORY_NOT_AUTHORIZED',
        '项目仓库授权配置不可用', {}, 403);
    }
    if (grant && typeof grant.then === 'function') {
      throw managerError('PROJECT_REPOSITORY_NOT_AUTHORIZED',
        '项目仓库授权检查必须同步完成', {}, 403);
    }
    if (grant !== true && grant?.allowed !== true) {
      throw managerError('PROJECT_REPOSITORY_NOT_AUTHORIZED',
        '当前项目没有访问该仓库的独立授权', {}, 403);
    }
    if (grant && grant !== true && grant.configuredPath !== undefined
        && (typeof grant.configuredPath !== 'string'
          || !path.isAbsolute(grant.configuredPath)
          || !samePath(grant.configuredPath, repositoryPath))) {
      throw managerError('PROJECT_REPOSITORY_NOT_AUTHORIZED',
        '项目仓库授权与声明路径不一致', {}, 403);
    }
    return grant === true ? {
      allowed: true,
      configuredPath: path.resolve(repositoryPath)
    } : grant;
  }

  async function assertMissionRepositoryAuthorized({
    projectId, missionId, action = 'access'
  }) {
    const mission = repository.getMission(projectId, missionId);
    if (!mission) {
      throw managerError('MISSION_NOT_FOUND', 'Mission 不存在', {}, 404);
    }
    const repositoryPath = mission.workspaceRoot ?? mission.workspace_root;
    if (typeof repositoryPath !== 'string' || !path.isAbsolute(repositoryPath)
        || repositoryPath.includes('\0') || !repositoryPath.isWellFormed()) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区必须是有效的绝对路径');
    }
    const grant = requireRepositoryAuthorization({
      projectId, missionId, repositoryPath, action
    });
    const binding = getBinding(projectId, missionId);
    if (binding) {
      const current = await normalizeRepositoryRoot(binding.repositoryRealPath);
      if (!samePath(current.realPath, binding.repositoryRealPath)
          || !sameIdentity(current.identity, binding.repositoryIdentity)) {
        throw managerError('WORKTREE_IDENTITY_MISMATCH',
          '主仓库路径或目录身份与 Mission 的不可变 Git 绑定不一致');
      }
    }
    return grant;
  }

  function assertMissionRepositoryAuthorizationSync({
    projectId, missionId, action = 'access'
  }) {
    const mission = repository.getMission(projectId, missionId);
    if (!mission) {
      throw managerError('MISSION_NOT_FOUND', 'Mission 不存在', {}, 404);
    }
    const binding = getBinding(projectId, missionId);
    const repositoryPath = binding?.repositoryRealPath
      ?? mission.workspaceRoot ?? mission.workspace_root;
    return requireRepositoryAuthorization({
      projectId, missionId, repositoryPath, action
    });
  }

  function getBinding(projectId, missionId) {
    return mapBinding(db.prepare(`SELECT * FROM mission_git_bindings
      WHERE project_id=? AND mission_id=?`).get(projectId, missionId));
  }

  function getManagedById(id, projectId = null, missionId = null) {
    const row = projectId && missionId
      ? db.prepare(`SELECT * FROM managed_worktrees
          WHERE id=? AND project_id=? AND mission_id=?`).get(id, projectId, missionId)
      : db.prepare('SELECT * FROM managed_worktrees WHERE id=?').get(id);
    return mapManaged(row);
  }

  function getManagedByRun(projectId, missionId, runId) {
    return mapManaged(db.prepare(`SELECT * FROM managed_worktrees
      WHERE project_id=? AND mission_id=? AND run_id=? AND owner_kind='run'
      ORDER BY created_at DESC,id DESC LIMIT 1`).get(projectId, missionId, runId));
  }

  function getManagedByIntegration(integrationId) {
    return mapManaged(db.prepare(`SELECT * FROM managed_worktrees
      WHERE integration_id=? ORDER BY created_at DESC,id DESC LIMIT 1`).get(integrationId));
  }

  async function listManagedForMission({ projectId, missionId }) {
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'list-managed-worktrees'
    });
    return db.prepare(`SELECT * FROM managed_worktrees
      WHERE project_id=? AND mission_id=?
      ORDER BY created_at,id`).all(projectId, missionId).map(mapManaged);
  }

  function getOperationById(id) {
    return mapOperation(db.prepare('SELECT * FROM worktree_operations WHERE id=?').get(id));
  }

  function getOperationByKey(projectId, missionId, kind, actor, key) {
    const row = mapOperation(db.prepare(`SELECT * FROM worktree_operations
      WHERE project_id=? AND mission_id=? AND created_by=? AND idempotency_key=?`).get(
      projectId, missionId, actor, key
    ));
    if (row && kind && row.kind !== kind) {
      throw managerError('IDEMPOTENCY_KEY_CONFLICT',
        '相同 Worktree 命令键已用于其他操作类型', {
          existingKind: row.kind,
          requestedKind: kind
        });
    }
    return row;
  }

  function getLatestReadOnlyAccess(projectId, missionId, runId) {
    const row = db.prepare(`SELECT * FROM worktree_operations
      WHERE project_id=? AND mission_id=? AND run_id=?
        AND operation_kind='read_only_access' AND state='committed'
      ORDER BY created_at DESC,id DESC LIMIT 1`).get(projectId, missionId, runId);
    return mapOperation(row);
  }

  function finalSnapshotRows({
    projectId, missionId, runId, attempt = null, generation = null
  }) {
    const clauses = [
      'project_id=?', 'mission_id=?', 'run_id=?', "phase='final'"
    ];
    const values = [projectId, missionId, runId];
    if (attempt !== null) {
      clauses.push('attempt=?');
      values.push(positiveInteger(attempt, 'attempt'));
    }
    if (generation !== null) {
      clauses.push('generation=?');
      values.push(positiveInteger(generation, 'generation', 0));
    }
    return db.prepare(`SELECT * FROM run_snapshots
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at,id`).all(...values);
  }

  function authoritativeFinalSnapshot(options, {
    ambiguousCode = 'WORKTREE_RECOVERY_REQUIRED'
  } = {}) {
    const rows = finalSnapshotRows(options);
    if (rows.length > 1) {
      throw managerError(ambiguousCode,
        'Run Attempt 存在多个最终快照，不能按时间或随机 ID 猜选');
    }
    return rows[0] || null;
  }

  function existingCommandReceipt({
    projectId, missionId, actor, idempotencyKey, operation, requestHash
  }) {
    const existing = db.prepare(`SELECT operation,request_hash,receipt_json
      FROM execution_commands
      WHERE project_id=? AND mission_id=? AND actor=? AND command_key=?`).get(
      projectId, missionId, actor, idempotencyKey
    );
    if (!existing) return null;
    if (existing.operation !== operation || existing.request_hash !== requestHash) {
      throw managerError('IDEMPOTENCY_KEY_CONFLICT',
        '相同命令键已用于其他 Worktree 操作或不同内容');
    }
    return { ...JSON.parse(existing.receipt_json), replayed:true };
  }

  function appendRunEvent({ projectId, missionId, runId = null, type, summary, payload = {},
    requestId = null, id = null }) {
    const eventId = id || `wt_evt_${randomUUID().replaceAll('-', '')}`;
    const existing = db.prepare(`SELECT * FROM run_events
      WHERE project_id=? AND mission_id=? AND id=?`).get(projectId, missionId, eventId);
    if (existing) {
      return {
        id: existing.id,
        sequence: existing.sequence,
        createdAt: existing.created_at
      };
    }
    const summaryText = redactSecrets(summary).slice(0, 2048) || 'Worktree 事件';
    const payloadText = canonicalJson(safeDetails(payload));
    const inserted = db.prepare(`INSERT INTO run_events
      (id,project_id,mission_id,run_id,type,sequence,source,summary,payload_json,created_at,request_id)
      SELECT ?,?,?,?,?,COALESCE(MAX(sequence),0)+1,'server',?,?,?,?
      FROM run_events WHERE mission_id=?
      HAVING COALESCE(MAX(sequence),0) < 9007199254740991`).run(
      eventId, projectId, missionId, runId, type, summaryText, payloadText,
      nowIso(clock), requestId, missionId
    );
    if (inserted.changes !== 1) {
      throw managerError('WORKTREE_RECOVERY_REQUIRED', '无法追加 Worktree 事件', {}, 409);
    }
    const row = db.prepare('SELECT sequence,created_at FROM run_events WHERE id=?').get(eventId);
    return { id: eventId, sequence: row.sequence, createdAt: row.created_at };
  }

  async function ensureAuthorizedDirectory(rootInput, { create = false } = {}) {
    if (typeof rootInput !== 'string' || !path.isAbsolute(rootInput)
        || rootInput.includes('\0') || !rootInput.isWellFormed()) {
      throw managerError('WORKTREE_ROOT_UNAVAILABLE', '受管根必须是有效的绝对路径');
    }
    const root = path.resolve(rootInput);
    if (/^\\\\/.test(root)) {
      throw managerError('WORKTREE_ROOT_UNAVAILABLE', '受管根不能使用 UNC 路径');
    }
    const parsed = path.parse(root);
    const relative = path.relative(parsed.root, root);
    let current = parsed.root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw managerError('WORKTREE_ROOT_UNAVAILABLE', '受管根路径无法安全检查', {
            reason: error?.code || 'LSTAT_FAILED'
          });
        }
        if (!create) {
          throw managerError('WORKTREE_ROOT_UNAVAILABLE', '受管根不存在');
        }
        try {
          await mkdir(current);
        } catch (mkdirError) {
          throw managerError('WORKTREE_ROOT_WRITE_DENIED', '受管根无法创建', {
            reason: mkdirError?.code || 'MKDIR_FAILED'
          });
        }
        try { info = await lstat(current); }
        catch {
          throw managerError('WORKTREE_ROOT_UNAVAILABLE', '新建受管目录后无法读取身份');
        }
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw managerError('WORKTREE_ROOT_UNAVAILABLE',
          '受管根不能经过符号链接、Junction 或非目录');
      }
      let resolved;
      try { resolved = await realpath(current); }
      catch {
        throw managerError('WORKTREE_ROOT_UNAVAILABLE', '受管根无法解析真实路径');
      }
      if (!samePath(resolved, current)) {
        throw managerError('WORKTREE_ROOT_UNAVAILABLE',
          '受管根祖先被链接或 Junction 替换');
      }
    }
    let info;
    try {
      const link = await lstat(root);
      if (link.isSymbolicLink() || !link.isDirectory()) {
        throw new Error('not-directory');
      }
      info = await stat(root, { bigint: true });
      const resolved = await realpath(root);
      if (!samePath(resolved, root)) throw new Error('rebound');
    } catch {
      throw managerError('WORKTREE_ROOT_UNAVAILABLE', '受管根不存在或身份无效');
    }
    return { path: root, identity: directoryIdentity(info) };
  }

  async function probeWorktreeRoot(
    root, identity, projectId, missionId, { writeProbe = true } = {}
  ) {
    if (writeProbe && writableProbe) {
      let result;
      try {
        result = await writableProbe({ path: root.path, projectId, missionId });
      } catch (error) {
        throw managerError('WORKTREE_ROOT_WRITE_DENIED', '受管根可写性探测失败', {
          reason: error?.code || 'PROBE_FAILED'
        });
      }
      if (result !== true && result?.writable !== true) {
        throw managerError('WORKTREE_ROOT_WRITE_DENIED', '受管根不可写');
      }
    } else if (writeProbe) {
      const probePath = path.join(
        root.path, `.minimap-write-probe-${randomUUID().replaceAll('-', '')}`
      );
      let handle = null;
      try {
        handle = await open(probePath, 'wx', 0o600);
        await handle.writeFile('minimap-worktree-probe', 'utf8');
        await handle.sync();
      } catch (error) {
        throw managerError('WORKTREE_ROOT_WRITE_DENIED', '受管根不可写', {
          reason: error?.code || 'PROBE_FAILED'
        });
      } finally {
        if (handle) await handle.close().catch(() => {});
        await rm(probePath, { force: true }).catch(() => {});
      }
    }
    let observed;
    if (diskSpaceProbe) {
      try {
        observed = await diskSpaceProbe({
          path: root.path, projectId, missionId, minimumFreeBytes: minimumFree
        });
      } catch (error) {
        throw managerError('WORKTREE_ROOT_UNAVAILABLE', '磁盘空间探测失败', {
          reason: error?.code || 'DISK_PROBE_FAILED'
        });
      }
      const freeBytes = BigInt(observed?.freeBytes ?? -1);
      const totalBytes = BigInt(observed?.totalBytes ?? -1);
      observed = { freeBytes, totalBytes };
    } else {
      try {
        const value = await statfs(root.path, { bigint: true });
        observed = {
          freeBytes: value.bavail * value.bsize,
          totalBytes: value.blocks * value.bsize
        };
      } catch (error) {
        throw managerError('WORKTREE_ROOT_UNAVAILABLE', '无法读取受管卷磁盘空间', {
          reason: error?.code || 'STATFS_FAILED'
        });
      }
    }
    if (observed.totalBytes <= 0n || observed.freeBytes < 0n) {
      throw managerError('WORKTREE_ROOT_UNAVAILABLE', '磁盘空间观测值无效');
    }
    const percentBytes = (observed.totalBytes * BigInt(minFreePercent)) / 100n;
    const threshold = minimumFree > percentBytes ? minimumFree : percentBytes;
    if (observed.freeBytes < threshold) {
      throw managerError('WORKTREE_ROOT_LOW_SPACE', '受管卷可用空间低于安全阈值', {
        freeBytes: String(observed.freeBytes),
        totalBytes: String(observed.totalBytes),
        thresholdBytes: String(threshold),
        minimumBytes: String(minimumFree),
        minimumPercent: minFreePercent
      });
    }
    let after;
    try {
      const info = await stat(root.path, { bigint: true });
      after = directoryIdentity(info);
    } catch {
      throw managerError('WORKTREE_ROOT_UNAVAILABLE', '探测期间受管根消失');
    }
    if (!sameIdentity(identity, after)) {
      throw managerError('WORKTREE_ROOT_UNAVAILABLE', '探测期间受管根目录身份发生变化');
    }
    return {
      writable: true,
      freeBytes: String(observed.freeBytes),
      totalBytes: String(observed.totalBytes),
      thresholdBytes: String(threshold),
      minimumBytes: String(minimumFree),
      minimumPercent: minFreePercent
    };
  }

  async function normalizeRepositoryRoot(input) {
    if (typeof input !== 'string' || !path.isAbsolute(input)
        || input.includes('\0') || !input.isWellFormed()) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区必须是有效的绝对路径');
    }
    const lexical = path.resolve(input);
    if (/^\\\\/.test(lexical) || path.parse(lexical).root === lexical) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区不能是 UNC 或卷根目录');
    }
    let link;
    try { link = await lstat(lexical); }
    catch { throw managerError('WORKSPACE_NOT_REPOSITORY_ROOT', '主工作区不存在或不可访问'); }
    if (link.isSymbolicLink() || !link.isDirectory()) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区不能是链接、Junction 或非目录');
    }
    let resolved;
    let info;
    try {
      resolved = await realpath(lexical);
      info = await stat(lexical, { bigint: true });
    } catch {
      throw managerError('WORKSPACE_NOT_REPOSITORY_ROOT', '主工作区无法读取或解析真实路径');
    }
    if (!samePath(resolved, lexical)) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区经过链接或 Junction 别名');
    }
    return {
      inputPath: lexical,
      realPath: resolved,
      identity: directoryIdentity(info)
    };
  }

  function validateRootOverlap(repositoryPath, repositoryIdentity) {
    if (overlaps(configuredRootInput, repositoryPath)) {
      throw managerError('WORKTREE_ROOT_OVERLAP',
        '受管根与主仓库不得互相包含；请将 MINIMAP_WORKTREE_ROOT 配到仓库外',
        { reason: 'REPOSITORY_OVERLAP' });
    }
    for (const reserved of configuredReserved) {
      if (overlaps(configuredRootInput, reserved)) {
        throw managerError('WORKTREE_ROOT_OVERLAP', '受管根不得覆盖数据库、凭证或其他保留区', {
          reason: 'RESERVED_OVERLAP',
          reservedRef: hash(pathKey(reserved)).slice(0, 16)
        });
      }
    }
    if (repositoryIdentity && pathKey(path.dirname(repositoryPath)) === pathKey(repositoryPath)) {
      throw managerError('WORKSPACE_UNSAFE', '主仓库路径层级无效');
    }
  }

  function inspectAttributeText(rawText, origin, unsupported) {
    for (const rawLine of String(rawText).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const tokens = line.split(/\s+/).slice(1);
      if (tokens.some(token => /^[-!]?filter(?:=|$)/i.test(token))) {
        unsupported.push({
          reason: 'GIT_FILTER_UNSUPPORTED',
          origin: origin.kind,
          pathDigest: hash(origin.path).slice(0, 16)
        });
      }
      if (tokens.some(token =>
        /^[-!]?working-tree-encoding(?:=|$)/i.test(token))) {
        unsupported.push({
          reason: 'WORKING_TREE_ENCODING_UNSUPPORTED',
          origin: origin.kind,
          pathDigest: hash(origin.path).slice(0, 16)
        });
      }
    }
  }

  async function inspectUnsupportedContent(repositoryPath, commitOid, commonDirPath) {
    const listed = await gitRuntime.run([
      'ls-tree', '-r', '-z', commitOid
    ], { cwd: repositoryPath });
    const parsed = parseLsTree(listed.stdout);
    if (parsed.malformed) {
      throw managerError('GIT_COMMAND_FAILED', 'Git 树列表输出无法解析');
    }
    const unsupported = [];
    const attributes = [];
    for (const entry of parsed.entries) {
      if (entry.mode === '160000' || entry.path === '.gitmodules') {
        unsupported.push({
          reason: 'SUBMODULE_UNSUPPORTED',
          pathDigest: hash(entry.path).slice(0, 16)
        });
      }
      if (entry.path === '.lfsconfig') {
        unsupported.push({
          reason: 'GIT_LFS_CONFIG_UNSUPPORTED',
          pathDigest: hash(entry.path).slice(0, 16)
        });
      }
      if (entry.path === '.gitattributes'
          || entry.path.endsWith('/.gitattributes')) {
        attributes.push(entry);
      }
    }
    if (attributes.length > MAX_ATTRIBUTE_FILES) {
      unsupported.push({
        reason: 'GIT_ATTRIBUTES_LIMIT_EXCEEDED',
        count: attributes.length,
        limit: MAX_ATTRIBUTE_FILES
      });
    }
    for (const entry of attributes.slice(0, MAX_ATTRIBUTE_FILES)) {
      if (entry.type !== 'blob') continue;
      const blob = await gitRuntime.run(['cat-file', 'blob', entry.oid], {
        cwd: repositoryPath, maxBytes: 2 * 1024 * 1024
      });
      inspectAttributeText(
        blob.stdout.toString('utf8'), { kind: 'tree', path: entry.path }, unsupported
      );
    }
    if (commonDirPath) {
      const infoAttributes = path.join(commonDirPath, 'info', 'attributes');
      try {
        const info = await lstat(infoAttributes);
        if (info.isSymbolicLink() || !info.isFile()) {
          unsupported.push({
            reason: 'GIT_INFO_ATTRIBUTES_UNSAFE',
            pathDigest: hash(infoAttributes).slice(0, 16)
          });
        } else {
          const metadata = await stat(infoAttributes, { bigint: true });
          if (metadata.size > 2n * 1024n * 1024n) {
            unsupported.push({
              reason: 'GIT_ATTRIBUTES_LIMIT_EXCEEDED',
              origin: 'info'
            });
          } else {
            inspectAttributeText(
              await readFile(infoAttributes, 'utf8'),
              { kind: 'info', path: infoAttributes },
              unsupported
            );
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          unsupported.push({
            reason: 'GIT_INFO_ATTRIBUTES_UNREADABLE',
            pathDigest: hash(infoAttributes).slice(0, 16)
          });
        }
      }
    }
    const lfsPointers = await gitRuntime.run([
      'grep', '-I', '-z', '-l',
      '-e', 'version https://git-lfs.github.com/spec/v1',
      commitOid, '--'
    ], { cwd: repositoryPath, allowNonZero: true });
    if (lfsPointers.ok || lfsPointers.exitCode === 0) {
      unsupported.push({ reason: 'GIT_LFS_POINTER_UNSUPPORTED', matchCount: 1 });
    } else if (lfsPointers.exitCode !== 1) {
      throw managerError('GIT_COMMAND_FAILED', '无法检查 Git LFS 指针');
    }
    const unique = [...new Map(unsupported.map(item => [
      canonicalJson(item), item
    ])).values()];
    if (unique.length) {
      throw managerError('WORKSPACE_UNSUPPORTED_CONTENT',
        '本批不支持 submodule、Git LFS、filter 或 working-tree-encoding 检出', {
          reasons: unique.slice(0, 16)
        });
    }
  }

  async function resolveCommit(repositoryPath, candidate) {
    if (!SHORT_HASH_PATTERN.test(candidate)) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', '基线必须是完整或可消歧的 commit 十六进制 ID');
    }
    const resolved = await gitRuntime.run([
      'rev-parse', '--verify', `${candidate}^{commit}`
    ], { cwd: repositoryPath, allowNonZero: true });
    if (!resolved.ok) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', '基线 commit 不存在、歧义或不是 commit');
    }
    const oid = resolved.stdout.toString('utf8').trim().toLowerCase();
    if (!HASH_PATTERN.test(oid)) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', 'Git 返回了无效的基线 commit ID');
    }
    const kind = await gitRuntime.run(['cat-file', '-t', oid], {
      cwd: repositoryPath
    });
    const tree = await gitRuntime.run(['rev-parse', `${oid}^{tree}`], {
      cwd: repositoryPath
    });
    const treeOid = tree.stdout.toString('utf8').trim().toLowerCase();
    if (kind.stdout.toString('utf8').trim() !== 'commit' || !HASH_PATTERN.test(treeOid)) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', '基线对象或树不可用');
    }
    return { oid, tree: treeOid };
  }

  async function inspectStatus(workspacePath, { includeIgnored = false } = {}) {
    const result = await gitRuntime.run([
      'status', '--porcelain=v2', '-z', '--untracked-files=all',
      `--ignored=${includeIgnored ? 'traditional' : 'no'}`
    ], { cwd: workspacePath });
    const parsed = parsePorcelainV2Status(result.stdout);
    if (parsed.malformed) {
      throw managerError('GIT_COMMAND_FAILED', 'Git status 输出无法安全解析');
    }
    const entries = parsed.entries.map(entry => ({
      kind: entry.kind,
      xy: entry.xy,
      path: entry.path,
      originalPath: entry.originalPath,
      staged: entry.staged,
      unstaged: entry.unstaged,
      untracked: entry.untracked,
      conflict: entry.conflict,
      ignored: entry.ignored
    }));
    const visible = includeIgnored ? entries : entries.filter(entry => !entry.ignored);
    const categories = {
      staged: visible.filter(entry => entry.staged).length,
      unstaged: visible.filter(entry => entry.unstaged && !entry.untracked && !entry.ignored).length,
      untracked: visible.filter(entry => entry.untracked).length,
      conflicts: visible.filter(entry => entry.conflict).length,
      ignored: visible.filter(entry => entry.ignored).length
    };
    const summary = {
      clean: visible.length === 0,
      cleanIncludingIgnored: entries.length === 0,
      truncated: parsed.truncated || visible.length > 512,
      categories,
      entries: visible.slice(0, 512)
    };
    summary.digest = digestJson({
      clean: summary.clean,
      cleanIncludingIgnored: summary.cleanIncludingIgnored,
      truncated: summary.truncated,
      categories,
      entries: summary.entries,
      entryCount: visible.length
    });
    return summary;
  }

  async function inspectGitIdentityAndRepository(rawWorkspaceRoot, {
    forcedBaseCommit = null, requireClean = false,
    createWorktreeRoot = true, writeProbe = true
  } = {}) {
    const repositoryRoot = await normalizeRepositoryRoot(rawWorkspaceRoot);
    const rootPath = repositoryRoot.realPath;
    validateRootOverlap(rootPath, repositoryRoot.identity);

    const versionResult = await gitRuntime.run(['--version']);
    const version = parseGitVersion(versionResult.stdout.toString('utf8'));
    if (!version || !versionAtLeast(version, MIN_GIT_VERSION)) {
      throw managerError('GIT_VERSION_UNSUPPORTED', 'Git 版本低于最低要求 2.30', {
        detected: version?.text || safeText(versionResult.stdout, 80),
        minimum: '2.30.0'
      });
    }
    const commandsResult = await gitRuntime.run(['--list-cmds=main']);
    const commands = new Set(commandsResult.stdout.toString('utf8').split(/\r?\n/).filter(Boolean));
    const requiredCommands = ['worktree', 'status', 'diff', 'cherry-pick'];
    const missing = requiredCommands.filter(command => !commands.has(command));
    if (missing.length) {
      throw managerError('GIT_CAPABILITY_UNAVAILABLE', 'Git 缺少必要命令', { commands: missing });
    }
    await inspectLocalGitConfig(gitRuntime, rootPath);

    const [insideResult, bareResult] = await Promise.all([
      gitRuntime.run(['rev-parse', '--is-inside-work-tree'], {
        cwd: rootPath, allowNonZero: true
      }),
      gitRuntime.run(['rev-parse', '--is-bare-repository'], {
        cwd: rootPath, allowNonZero: true
      })
    ]);
    if (insideResult.stdout.toString('utf8').trim() !== 'true'
        || bareResult.stdout.toString('utf8').trim() !== 'false') {
      throw managerError('NOT_GIT_REPOSITORY', '主工作区必须是非裸 Git 工作树');
    }
    const [topResult, gitDirResult, commonResult] = await Promise.all([
      gitRuntime.run(['rev-parse', '--show-toplevel'], { cwd: rootPath }),
      gitRuntime.run(['rev-parse', '--absolute-git-dir'], { cwd: rootPath }),
      gitRuntime.run(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: rootPath
      })
    ]);
    let topPath;
    let gitDirPath;
    let commonDirPath;
    try {
      topPath = await realpath(topResult.stdout.toString('utf8').trim());
      gitDirPath = await realpath(gitDirResult.stdout.toString('utf8').trim());
      commonDirPath = await realpath(commonResult.stdout.toString('utf8').trim());
    } catch {
      throw managerError('NOT_GIT_REPOSITORY', 'Git 顶层或管理目录无法解析');
    }
    if (!samePath(topPath, rootPath)) {
      throw managerError('WORKSPACE_NOT_REPOSITORY_ROOT',
        '主工作区不是仓库顶层；不能指向父仓库内的普通子目录');
    }
    if (!samePath(gitDirPath, commonDirPath)) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区不能使用 linked worktree 作为可信主仓库');
    }
    const commonInfo = await stat(commonDirPath, { bigint: true });
    if (!commonInfo.isDirectory()) {
      throw managerError('NOT_GIT_REPOSITORY', 'Git common-dir 不是目录');
    }
    const objectsPath = path.join(commonDirPath, 'objects');
    let objectsLink;
    try { objectsLink = await lstat(objectsPath); }
    catch { throw managerError('WORKSPACE_UNSAFE', 'Git objects 目录不可访问'); }
    if (objectsLink.isSymbolicLink() || !objectsLink.isDirectory()
        || !samePath(await realpath(objectsPath), objectsPath)) {
      throw managerError('WORKSPACE_UNSAFE',
        'Git objects 目录不能经过符号链接、Junction 或外部重定向');
    }
    for (const alternateName of ['alternates', 'http-alternates']) {
      const alternatePath = path.join(objectsPath, 'info', alternateName);
      let alternateInfo = null;
      try { alternateInfo = await lstat(alternatePath); }
      catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw managerError('WORKSPACE_UNSAFE', 'Git 对象来源引用无法安全检查');
      }
      if (alternateInfo.isSymbolicLink() || !alternateInfo.isFile()) {
        throw managerError('WORKSPACE_UNSAFE', 'Git 对象来源引用必须是受控普通文件');
      }
      const alternateBytes = await readFile(alternatePath);
      if (alternateBytes.length > 0 && alternateBytes.toString('utf8').trim()) {
        throw managerError('WORKSPACE_UNSAFE',
          '仓库使用了外部 Git 对象来源，无法证明对象所有权');
      }
    }

    const worktreeList = await gitRuntime.run([
      'worktree', 'list', '--porcelain', '-z'
    ], { cwd: rootPath });
    const worktrees = parseWorktreeList(worktreeList.stdout);
    if (!worktrees.some(item => samePath(item.worktree, rootPath) && !item.bare)) {
      throw managerError('GIT_CAPABILITY_UNAVAILABLE', 'Git worktree 登记中缺少主工作区');
    }
    const diffProbe = await gitRuntime.run([
      'diff', '--quiet', '--no-ext-diff', '--no-textconv', '--'
    ], { cwd: rootPath, allowNonZero: true });
    if (![0, 1].includes(diffProbe.exitCode)) {
      throw managerError('GIT_CAPABILITY_UNAVAILABLE', 'Git diff 能力探测失败');
    }

    const branchResult = await gitRuntime.run(['branch', '--show-current'], {
      cwd: rootPath, allowNonZero: true
    });
    const currentBranch = branchResult.ok
      ? branchResult.stdout.toString('utf8').trim() || null
      : null;
    const headResult = await gitRuntime.run(['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: rootPath, allowNonZero: true
    });
    if (!headResult.ok) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', '仓库当前没有可验证的 HEAD commit');
    }
    const currentHead = headResult.stdout.toString('utf8').trim().toLowerCase();
    if (!HASH_PATTERN.test(currentHead)) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', '仓库 HEAD 不是有效 commit');
    }

    let defaultBranch = null;
    let defaultBranchCommit = null;
    let defaultBranchSource = 'unknown';
    const remoteHead = await gitRuntime.run([
      'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'
    ], { cwd: rootPath, allowNonZero: true });
    if (remoteHead.ok) {
      const ref = remoteHead.stdout.toString('utf8').trim();
      const prefix = 'refs/remotes/origin/';
      if (ref.startsWith(prefix) && isSafeBranchName(ref.slice(prefix.length))) {
        defaultBranch = ref.slice(prefix.length);
        const resolvedDefault = await gitRuntime.run([
          'rev-parse', '--verify', `${ref}^{commit}`
        ], { cwd: rootPath, allowNonZero: true });
        if (resolvedDefault.ok) {
          defaultBranchCommit = resolvedDefault.stdout.toString('utf8').trim().toLowerCase();
          defaultBranchSource = 'remote_origin_head';
        }
      }
    }

    const baseInput = forcedBaseCommit || null;
    if (baseInput && !SHORT_HASH_PATTERN.test(baseInput)) {
      throw managerError('BASE_COMMIT_UNAVAILABLE', '冻结基线 commit ID 无效');
    }
    if (!baseInput && !defaultBranchCommit) {
      throw managerError('DEFAULT_BRANCH_UNKNOWN',
        '无法从可验证的默认引用确定基线；请为 Mission 设置精确 baseCommit');
    }
    const base = await resolveCommit(rootPath, baseInput || defaultBranchCommit);
    await inspectUnsupportedContent(rootPath, base.oid, commonDirPath);

    const status = await inspectStatus(rootPath);
    const worktreeRoot = await ensureAuthorizedDirectory(configuredRootInput, {
      create: createWorktreeRoot
    });
    if (overlaps(worktreeRoot.path, rootPath)) {
      throw managerError('WORKTREE_ROOT_OVERLAP',
        '受管根与主仓库不得互相包含；请将 MINIMAP_WORKTREE_ROOT 配到仓库外');
    }
    const space = await probeWorktreeRoot(
      worktreeRoot, worktreeRoot.identity, null, null, { writeProbe }
    );
    if (requireClean && !status.clean) {
      throw managerError('WORKSPACE_NOT_CLEAN',
        '主工作区存在未提交修改，默认拒绝启动或继续 Worktree 操作', {
          categories: status.categories,
          truncated: status.truncated,
          statusDigest: status.digest
        });
    }
    return {
      repositoryRoot,
      topPath,
      gitDirPath,
      commonDirPath,
      commonIdentity: directoryIdentity(commonInfo),
      gitVersion: version.text,
      gitCapabilities: {
        minimumVersion: '2.30.0',
        commands: requiredCommands,
        worktreeListPorcelainNul: true,
        statusPorcelainV2Nul: true,
        diffNoExtNoTextconv: true
      },
      currentBranch,
      currentHead,
      defaultBranch,
      defaultBranchCommit,
      defaultBranchSource,
      baseCommit: base.oid,
      baseTree: base.tree,
      baseCommitSource: forcedBaseCommit ? 'mission.base_commit' : 'remote_origin_head',
      status,
      worktreeRoot,
      space,
      worktrees
    };
  }

  async function inspectRepository({ mission, forcedBaseCommit = null } = {}) {
    if (!mission) throw managerError('MISSION_NOT_FOUND', 'Mission 不存在', {}, 404);
    const projectId = mission.projectId ?? mission.project_id;
    const missionId = mission.id ?? mission.missionId ?? mission.mission_id;
    const workspaceRoot = mission.workspaceRoot ?? mission.workspace_root;
    if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)
        || workspaceRoot.includes('\0') || !workspaceRoot.isWellFormed()) {
      throw managerError('WORKSPACE_UNSAFE', '主工作区必须是有效的绝对路径');
    }
    requireRepositoryAuthorization({
      projectId, missionId, repositoryPath: workspaceRoot,
      action: 'inspect-repository'
    });
    const baseCommitInput = forcedBaseCommit
      ?? mission.baseCommit ?? mission.base_commit ?? null;
    const rawBase = baseCommitInput === null || baseCommitInput === undefined
      ? null : String(baseCommitInput);
    const inspected = await inspectGitIdentityAndRepository(workspaceRoot, {
      forcedBaseCommit: rawBase
    });
    const facts = {
      schemaVersion: 1,
      repository: {
        inputPath: inspected.repositoryRoot.inputPath,
        path: inspected.repositoryRoot.realPath,
        realPath: inspected.repositoryRoot.realPath,
        identity: inspected.repositoryRoot.identity
      },
      git: {
        version: inspected.gitVersion,
        capabilities: inspected.gitCapabilities,
        commonDir: inspected.commonDirPath,
        commonIdentity: inspected.commonIdentity
      },
      branches: {
        default: inspected.defaultBranch,
        defaultCommit: inspected.defaultBranchCommit,
        defaultSource: inspected.defaultBranchSource,
        current: inspected.currentBranch
      },
      head: inspected.currentHead,
      base: {
        commit: inspected.baseCommit,
        tree: inspected.baseTree,
        source: inspected.baseCommitSource
      },
      workspace: {
        clean: inspected.status.clean,
        status: inspected.status
      },
      worktreeRoot: {
        path: inspected.worktreeRoot.path,
        identity: inspected.worktreeRoot.identity,
        space: inspected.space
      },
      unsupported: []
    };
    return {
      ...facts,
      rawWorkspaceRoot: workspaceRoot,
      preflightDigest: digestJson(facts)
    };
  }

  async function verifyExistingBinding(binding, mission) {
    const projectId = binding.projectId ?? binding.project_id;
    const missionId = binding.missionId ?? binding.mission_id;
    const rawWorkspaceRoot = mission.workspaceRoot ?? mission.workspace_root;
    requireRepositoryAuthorization({
      projectId, missionId, repositoryPath: rawWorkspaceRoot,
      action: 'verify-binding'
    });
    const normalized = await normalizeRepositoryRoot(rawWorkspaceRoot);
    if (!samePath(normalized.realPath, binding.repositoryRealPath)
        || !sameIdentity(normalized.identity, binding.repositoryIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        '主仓库路径或目录身份与 Mission 的不可变 Git 绑定不一致');
    }
    const explicitBase = mission.baseCommit ?? mission.base_commit ?? null;
    if (explicitBase) {
      const resolved = await resolveCommit(binding.repositoryRealPath, String(explicitBase));
      if (resolved.oid !== binding.baseCommit) {
        throw managerError('BASE_COMMIT_UNAVAILABLE',
          'Mission 显式基线已变化，不能替换已冻结的受管基线');
      }
    }
    const inspected = await inspectGitIdentityAndRepository(rawWorkspaceRoot, {
      forcedBaseCommit: binding.baseCommit,
      createWorktreeRoot: false,
      writeProbe: false
    });
    if (!samePath(inspected.commonDirPath, binding.gitCommonDir)
        || !sameIdentity(inspected.commonIdentity, binding.gitCommonIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        'Git common-dir 身份与 Mission 绑定不一致');
    }
    if (!samePath(inspected.worktreeRoot.path, binding.worktreeRoot)
        || !sameIdentity(inspected.worktreeRoot.identity, binding.worktreeRootIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        '受管根路径或目录身份与 Mission 绑定不一致');
    }
    if (!inspected.status.clean) {
      throw managerError('WORKSPACE_NOT_CLEAN',
        '主工作区存在未提交修改，默认拒绝继续受管操作', {
          categories: inspected.status.categories,
          truncated: inspected.status.truncated,
          statusDigest: inspected.status.digest
        });
    }
    return {
      binding,
      confirmed: true,
      preflightDigest: digestJson({
        bindingId: binding.id,
        bindingDigest: binding.preflightDigest,
        currentHead: inspected.currentHead,
        statusDigest: inspected.status.digest,
        worktreeRoot: inspected.worktreeRoot,
        space: inspected.space,
        scope: 'approval_reconfirmation'
      }),
      inspected
    };
  }

  async function preflightMission({ projectId, missionId, phase = 'planning' }) {
    const mission = repository.getMission(projectId, missionId);
    if (!mission) throw managerError('MISSION_NOT_FOUND', 'Mission 不存在', {}, 404);
    const binding = getBinding(projectId, missionId);
    if (binding) {
      return await verifyExistingBinding(binding, mission);
    }
    const inspected = await inspectRepository({ mission });
    if (!inspected.workspace.clean) {
      throw managerError('WORKSPACE_NOT_CLEAN',
        '主工作区存在未提交修改，默认拒绝启动 Mission', {
          categories: inspected.workspace.status.categories,
          truncated: inspected.workspace.status.truncated,
          statusDigest: inspected.workspace.status.digest
        });
    }
    const bindingId = `gitb_${digestJson({
      projectId, missionId, digest: inspected.preflightDigest
    }).slice(0, 32)}`;
    return {
      binding: {
        id: bindingId,
        projectId,
        missionId,
        repositoryPath: inspected.repository.inputPath,
        repositoryRealPath: inspected.repository.realPath,
        repositoryIdentity: inspected.repository.identity,
        gitCommonDir: inspected.git.commonDir,
        gitCommonIdentity: inspected.git.commonIdentity,
        defaultBranch: inspected.branches.default,
        defaultBranchCommit: inspected.branches.defaultCommit,
        defaultBranchSource: inspected.branches.defaultSource,
        currentBranch: inspected.branches.current,
        currentHeadCommit: inspected.head,
        baseCommit: inspected.base.commit,
        baseCommitSource: inspected.base.source,
        worktreeRoot: inspected.worktreeRoot.path,
        worktreeRootIdentity: inspected.worktreeRoot.identity,
        gitVersion: inspected.git.version,
        capabilities: inspected.git.capabilities,
        preflightDigest: inspected.preflightDigest
      },
      confirmed: false,
      preflightDigest: inspected.preflightDigest,
      inspected
    };
  }

  function insertBindingFromPreflight(preflight, timestamp) {
    const binding = preflight.binding;
    db.prepare(`INSERT INTO mission_git_bindings (
      id, project_id, mission_id, repository_path, repository_real_path,
      repository_dev, repository_ino, repository_birthtime_ns,
      git_common_dir, git_common_dev, git_common_ino, git_common_birthtime_ns,
      default_branch, default_branch_commit, default_branch_source,
      current_branch, current_head_commit, base_commit, base_commit_source,
      worktree_root, worktree_root_dev, worktree_root_ino, worktree_root_birthtime_ns,
      git_version, capabilities_json, preflight_digest, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      binding.id, binding.projectId, binding.missionId,
      binding.repositoryPath, binding.repositoryRealPath,
      binding.repositoryIdentity.dev, binding.repositoryIdentity.ino,
      binding.repositoryIdentity.birthtimeNs,
      binding.gitCommonDir, binding.gitCommonIdentity.dev,
      binding.gitCommonIdentity.ino, binding.gitCommonIdentity.birthtimeNs,
      binding.defaultBranch, binding.defaultBranchCommit, binding.defaultBranchSource,
      binding.currentBranch, binding.currentHeadCommit, binding.baseCommit,
      binding.baseCommitSource,
      binding.worktreeRoot, binding.worktreeRootIdentity.dev,
      binding.worktreeRootIdentity.ino, binding.worktreeRootIdentity.birthtimeNs,
      binding.gitVersion, canonicalJson(binding.capabilities),
      binding.preflightDigest, timestamp
    );
  }

  function planningGate({
    preflight, phase, actor, idempotencyKey, requestHash = null
  }) {
    const operationId = `wtop_${randomUUID().replaceAll('-', '')}`;
    const operationHash = requestHash || digestJson({
      phase, bindingPreflightDigest: preflight.preflightDigest
    });
    return {
      canonicalWorkspaceRoot: preflight.binding.repositoryRealPath,
      enforce(uow, command, state) {
        const currentRoot = state.missionRaw.workspace_root;
        requireRepositoryAuthorization({
          projectId: command.projectId, missionId: command.missionId,
          repositoryPath: currentRoot, action: `preflight_${phase}_commit`
        });
        const expectedRoot = preflight.rawWorkspaceRoot
          ?? preflight.binding?.repositoryPath;
        if (!samePath(currentRoot, expectedRoot)
            && !samePath(currentRoot, preflight.binding.repositoryRealPath)) {
          throw managerError('WORKTREE_IDENTITY_MISMATCH',
            '预检后 Mission 主仓库路径发生变化');
        }
        const existing = getBinding(command.projectId, command.missionId);
        if (existing) {
          if (existing.id !== preflight.binding.id
              || existing.preflightDigest !== preflight.binding.preflightDigest) {
            throw managerError('WORKTREE_IDENTITY_MISMATCH',
              'Git 预检证据与已冻结的 Mission 绑定不一致');
          }
        } else {
          if (preflight.confirmed) {
            throw managerError('WORKTREE_RECOVERY_REQUIRED',
              '预检声称复核了绑定，但事务中不存在该绑定');
          }
          insertBindingFromPreflight(preflight, command.now);
        }
        uow.add(
          `INSERT INTO worktree_operations (
            id,project_id,mission_id,operation_kind,idempotency_key,request_hash,
            parameters_json,resource_key,state,evidence_json,created_by,created_at,updated_at
          ) VALUES (?,?,?,?,?,?,?,?,'committed',?,?,?,?)`,
          [operationId, command.projectId, command.missionId,
            phase === 'approval' ? 'preflight_approval' : 'preflight_planning',
            idempotencyKey, operationHash,
            canonicalJson({
              phase,
              bindingId: preflight.binding.id,
              repositoryDigest: hash(pathKey(preflight.binding.repositoryRealPath))
            }),
            null, canonicalJson({
              phase,
              bindingId: preflight.binding.id,
              preflightDigest: preflight.preflightDigest,
              confirmedBinding: preflight.confirmed
            }), actor, command.now, command.now]
        );
        return {
          operationId,
          workspaceRoot: preflight.binding.repositoryRealPath
        };
      }
    };
  }

  function recordPreflightRejection({
    projectId, missionId, phase, actor, idempotencyKey, error
  }) {
    const mission = repository.getMission(projectId, missionId);
    if (!mission) return null;
    const code = typeof error?.code === 'string' ? error.code : 'WORKTREE_PREFLIGHT_FAILED';
    const safe = {
      phase,
      code,
      actorDigest: hash(actor).slice(0, 16),
      idempotencyDigest: hash(idempotencyKey).slice(0, 16),
      details: safeDetails(error?.details || {})
    };
    const eventId = `wt_pre_${digestJson(safe).slice(0, 40)}`;
    return transaction(() => appendRunEvent({
      id: eventId,
      projectId, missionId, type: 'worktree.preflight_failed',
      summary: 'Worktree Git Preflight 拒绝 Mission 操作',
      payload: safe
    }));
  }

  function readRun(projectId, missionId, runId) {
    const row = db.prepare(`SELECT * FROM agent_runs
      WHERE project_id=? AND mission_id=? AND id=?`).get(projectId, missionId, runId);
    if (!row) throw managerError('RUN_NOT_FOUND', 'Run 不存在', {}, 404);
    return row;
  }

  function readMission(projectId, missionId) {
    const row = db.prepare(`SELECT * FROM missions
      WHERE project_id=? AND id=?`).get(projectId, missionId);
    if (!row) throw managerError('MISSION_NOT_FOUND', 'Mission 不存在', {}, 404);
    return row;
  }

  function resolveRunContext(projectId, missionId, runId) {
    const run = readRun(projectId, missionId, runId);
    const mission = readMission(projectId, missionId);
    const task = run.task_id ? db.prepare(`SELECT * FROM tasks
      WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, run.task_id) : null;
    const plan = run.plan_id ? db.prepare(`SELECT * FROM mission_plans
      WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, run.plan_id) : null;
    const binding = getBinding(projectId, missionId);
    if (!binding) throw managerError('WORKTREE_BINDING_MISSING',
      'Mission 缺少已冻结的 Git Preflight 绑定');
    if (!task || !plan || plan.status !== 'approved') {
      throw managerError('WORKTREE_BINDING_MISSING',
        '写 Run 缺少当前批准 Plan 或 Mission Task');
    }
    if (plan.plan_hash.length !== 64) {
      throw managerError('WORKTREE_BINDING_MISSING', '批准 Plan 缺少有效 Hash');
    }
    let planBody;
    try { planBody = JSON.parse(plan.plan_json); }
    catch { throw managerError('WORKTREE_BINDING_MISSING', '批准 Plan 内容损坏'); }
    const workstream = planBody.workstreams?.find(item =>
      item?.key === task.workstream_key) || null;
    if (!workstream) throw managerError('WORKTREE_BINDING_MISSING',
      'Task 没有对应批准 Workstream');
    const profileSnapshot = JSON.parse(run.profile_snapshot_json);
    const profileScope = normalizeStrictPermissionScope(profileSnapshot.permission_scope);
    let runPolicy;
    try {
      runPolicy = repository.getRunExecutionPolicy({
        projectId, missionId, runId
      });
    } catch {
      throw managerError('WORKTREE_BINDING_MISSING',
        'execution Run 缺少可核验的绑定执行策略');
    }
    const runScope = normalizeStrictPermissionScope(
      runPolicy?.policy?.permissionScope
    );
    return {
      run, mission, task, plan, planBody, workstream,
      profileSnapshot, profileScope, runPolicy, runScope, binding
    };
  }

  function deriveRunWorkspacePlan(context) {
    const missionSegment = encodeWorktreeIdSegment('m', context.mission.id);
    const runSegment = encodeWorktreeIdSegment('r', context.run.id);
    const workspacePath = path.join(
      context.binding.worktreeRoot, missionSegment, runSegment
    );
    if (workspacePath.length > (process.platform === 'win32' ? 240 : 1024)) {
      throw managerError('WORKTREE_PATH_CONFLICT',
        '派生 Worktree 路径超出主机安全长度边界', {
          length: workspacePath.length,
          limit: process.platform === 'win32' ? 240 : 1024
        });
    }
    const branch = deriveRunBranch({
      missionId: context.mission.id,
      runId: context.run.id,
      agentProfileId: context.run.agent_profile_id,
      workstreamKey: context.task.workstream_key
    });
    return {
      workspacePath,
      pathKey: pathKey(workspacePath),
      branch,
      baseCommit: context.binding.baseCommit,
      resourceKey: `run:${context.run.id}`
    };
  }

  function reserveOperation({
    projectId, missionId, runId = null, kind, actor, idempotencyKey, requestHash,
    parameters, resourceKey = null, replayBuilder = null, guard = null
  }) {
    return transaction(() => {
      const existing = getOperationByKey(projectId, missionId, kind, actor, idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw managerError('IDEMPOTENCY_KEY_CONFLICT',
            '相同 Worktree 操作键已用于不同请求');
        }
        if (existing.state === 'committed') {
          return {
            operation: existing,
            replayed: true,
            receipt: replayBuilder
              ? replayBuilder(existing)
              : existing.evidence.receipt
          };
        }
        if (['manual'].includes(existing.state)) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            'Worktree 操作保留待人工核查，不能自动重放', {
              operationId: existing.id
            });
        }
        return { operation: existing, replayed: false, receipt: null };
      }
      if (resourceKey) {
        const active = db.prepare(`SELECT id,state FROM worktree_operations
          WHERE project_id=? AND mission_id=? AND operation_kind=?
            AND resource_key=? AND state IN ('reserved','git_applied','committed')
          LIMIT 1`).get(projectId, missionId, kind, resourceKey);
        if (active) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '相同工作区资源已有其他操作记录', {
              operationId: active.id,
              state: active.state
            });
        }
      }
      if (guard !== null) {
        if (typeof guard !== 'function') {
          throw managerError('INVALID_WORKTREE_INPUT',
            'Worktree 资源仲裁回调无效', {}, 400);
        }
        const checked = guard();
        if (checked && typeof checked.then === 'function') {
          throw managerError('INVALID_WORKTREE_INPUT',
            'Worktree 资源仲裁回调必须在事务内同步完成', {}, 400);
        }
      }
      const operationId = `wtop_${randomUUID().replaceAll('-', '')}`;
      const now = nowIso(clock);
      db.prepare(`INSERT INTO worktree_operations (
        id,project_id,mission_id,run_id,operation_kind,idempotency_key,request_hash,
        parameters_json,resource_key,state,evidence_json,created_by,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,'reserved','{}',?,?,?)`).run(
        operationId, projectId, missionId, runId, kind, idempotencyKey,
        requestHash, canonicalJson(parameters), resourceKey, actor, now, now
      );
      return {
        operation: getOperationById(operationId),
        replayed: false,
        receipt: null
      };
    });
  }

  function commitReusedOperation({
    projectId, missionId, runId = null, kind, actor, idempotencyKey,
    requestHash, parameters, receipt, guard = null
  }) {
    if (typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)
        || !isJsonObject(parameters) || !isJsonObject(receipt)) {
      throw managerError('INVALID_WORKTREE_INPUT',
        '复用回执必须绑定合法参数、请求指纹与结构化结果');
    }
    return transaction(() => {
      const existing = getOperationByKey(
        projectId, missionId, kind, actor, idempotencyKey
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw managerError('IDEMPOTENCY_KEY_CONFLICT',
            '相同 Worktree 操作键已用于不同请求');
        }
        if (existing.state !== 'committed') {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '相同复用请求键存在未提交操作，不能覆盖其现场', {
              operationId: existing.id,
              state: existing.state
            });
        }
        const stored = existing.evidence?.receipt;
        if (!isJsonObject(stored)) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '已提交复用操作缺少可核查回执', {
              operationId: existing.id
            });
        }
        return {
          operation: existing,
          replayed: true,
          receipt: stored
        };
      }
      if (guard !== null) {
        if (typeof guard !== 'function') {
          throw managerError('INVALID_WORKTREE_INPUT',
            'Worktree 复用仲裁回调无效', {}, 400);
        }
        const checked = guard();
        if (checked && typeof checked.then === 'function') {
          throw managerError('INVALID_WORKTREE_INPUT',
            'Worktree 复用仲裁回调必须在事务内同步完成', {}, 400);
        }
      }
      const operationId = `wtop_${randomUUID().replaceAll('-', '')}`;
      const now = nowIso(clock);
      db.prepare(`INSERT INTO worktree_operations (
        id,project_id,mission_id,run_id,operation_kind,idempotency_key,request_hash,
        parameters_json,resource_key,state,evidence_json,created_by,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,NULL,'committed',?,?,?,?)`).run(
        operationId, projectId, missionId, runId, kind, idempotencyKey,
        requestHash, canonicalJson(parameters), canonicalJson({ receipt }),
        actor, now, now
      );
      return {
        operation: getOperationById(operationId),
        replayed: false,
        receipt
      };
    });
  }

  function claimOperation(operationId, leaseOwner) {
    return transaction(() => {
      const now = nowIso(clock);
      const expires = addSeconds(now, operationLeaseSeconds);
      const updated = db.prepare(`UPDATE worktree_operations
        SET lease_owner=?, lease_expires_at=?, lease_generation=lease_generation+1,
            updated_at=?
        WHERE id=? AND state IN ('reserved','git_applied','failed','manual')
          AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at<=?)`).run(
        leaseOwner, expires, now, operationId, now
      );
      if (updated.changes !== 1) {
        const row = getOperationById(operationId);
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          'Worktree 操作正由其他调用方执行或当前状态不可认领', {
            operationId, state: row?.state ?? null,
            leaseActive: Boolean(row?.leaseExpiresAt && row.leaseExpiresAt > now)
          });
      }
      const current = db.prepare(`SELECT state FROM worktree_operations WHERE id=?`)
        .get(operationId);
      if (current.state === 'failed') {
        db.prepare(`UPDATE worktree_operations SET state='reserved',updated_at=?
          WHERE id=? AND state='failed'`).run(now, operationId);
        db.prepare(`UPDATE managed_worktrees SET state='reserved',updated_at=?
          WHERE operation_id=? AND state='failed'`).run(now, operationId);
      }
      const row = db.prepare('SELECT lease_generation,lease_expires_at FROM worktree_operations WHERE id=?')
        .get(operationId);
      return {
        owner: leaseOwner,
        generation: row.lease_generation,
        expiresAt: row.lease_expires_at
      };
    });
  }

  function releaseOperation(operationId, leaseOwner, {
    state = 'failed', evidence = {}, errorCode = null, errorSummary = null,
    nextManagedState = null
  } = {}) {
    return transaction(() => {
      const now = nowIso(clock);
      const row = db.prepare(`SELECT * FROM worktree_operations
        WHERE id=? AND lease_owner=?`).get(operationId, leaseOwner);
      if (!row) return null;
      if (row.state !== state) {
        const interim = row.state === 'reserved' ? 'git_applied' : row.state;
        if ((row.state === 'reserved' || row.state === 'git_applied')
            && state !== 'reserved') {
          db.prepare(`UPDATE worktree_operations SET state=?,updated_at=?,
            lease_owner=NULL,lease_expires_at=NULL WHERE id=?`).run(
            state === 'committed' ? 'git_applied' : state, now, operationId
          );
        }
        if (interim !== state) {
          const guard = db.prepare(`SELECT state FROM worktree_operations WHERE id=?`).get(operationId);
          if (guard && guard.state !== state) {
            db.prepare(`UPDATE worktree_operations SET state=?,updated_at=? WHERE id=?`).run(
              state, now, operationId
            );
          }
        }
      }
      db.prepare(`UPDATE worktree_operations SET state=?,evidence_json=?,
        error_code=?,error_summary=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE id=?`).run(
        state, canonicalJson(safeDetails(evidence)), errorCode,
        errorSummary ? redactSecrets(errorSummary).slice(0, 1024) : null,
        now, operationId
      );
      if (nextManagedState) {
        db.prepare(`UPDATE managed_worktrees SET state=?,updated_at=? WHERE operation_id=?`).run(
          nextManagedState, now, operationId
        );
      }
      return getOperationById(operationId);
    });
  }

  async function inspectFilesystemClaim(row) {
    let pathState = 'missing';
    let actualIdentity = null;
    try {
      const link = await lstat(row.path);
      if (link.isSymbolicLink() || !link.isDirectory()) return {
        pathState: 'blocked', actualIdentity: null
      };
      const resolved = await realpath(row.path);
      if (!samePath(resolved, row.path)) return {
        pathState: 'rebound', actualIdentity: null
      };
      actualIdentity = directoryIdentity(await stat(row.path, { bigint: true }));
      pathState = 'directory';
    } catch (error) {
      if (error?.code !== 'ENOENT') return {
        pathState: 'unreadable', actualIdentity: null
      };
    }
    const branch = await gitRuntime.run([
      'show-ref', '--verify', '--quiet', `refs/heads/${row.branch}`
    ], { cwd: row.repository_path, allowNonZero: true });
    if (![0, 1].includes(branch.exitCode)) {
      throw managerError('GIT_COMMAND_FAILED', '无法检查目标 branch 是否已存在');
    }
    const worktreeList = await gitRuntime.run([
      'worktree', 'list', '--porcelain', '-z'
    ], { cwd: row.repository_path });
    const worktrees = parseWorktreeList(worktreeList.stdout);
    const registered = worktrees.find(item => samePath(item.worktree, row.path)) || null;
    return {
      pathState,
      actualIdentity,
      branchExists: branch.exitCode === 0,
      registered,
      worktrees
    };
  }

  async function readOwnershipClaim(managed, operationId) {
    const claimDirectory = path.join(path.resolve(dataDir), 'worktree-claims');
    const claimPath = path.join(claimDirectory, `${hash(pathKey(managed.path))}.json`);
    let raw;
    try {
      const info = await lstat(claimPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        return { present: true, valid: false, reason: 'CLAIM_NOT_FILE' };
      }
      raw = await readFile(claimPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { present: false, valid: false };
      return { present: true, valid: false, reason: 'CLAIM_UNREADABLE' };
    }
    let claim;
    try { claim = JSON.parse(raw); }
    catch { return { present: true, valid: false, reason: 'CLAIM_MALFORMED' }; }
    const matches = claim?.schemaVersion === 1
      && claim.operationId === operationId
      && claim.projectId === managed.projectId
      && claim.missionId === managed.missionId
      && claim.runId === managed.runId
      && samePath(claim.path, managed.path)
      && claim.pathKey === managed.pathKey
      && claim.branch === managed.branch
      && claim.baseCommit === managed.baseCommit;
    return {
      present: true,
      valid: matches,
      path: claimPath,
      ...(matches ? {} : { reason: 'CLAIM_OWNERSHIP_MISMATCH' })
    };
  }

  async function ensureOwnershipClaim(managed, binding, operationId) {
    const existing = await readOwnershipClaim(managed, operationId);
    if (existing.present) return existing;
    const claimDirectory = path.join(path.resolve(dataDir), 'worktree-claims');
    await mkdir(claimDirectory, { recursive: true });
    const directoryInfo = await lstat(claimDirectory);
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()
        || !samePath(await realpath(claimDirectory), claimDirectory)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        'Worktree 所有权凭据目录无法安全访问');
    }
    const claimPath = path.join(claimDirectory, `${hash(pathKey(managed.path))}.json`);
    const claim = {
      schemaVersion: 1,
      operationId,
      projectId: managed.projectId,
      missionId: managed.missionId,
      runId: managed.runId,
      path: managed.path,
      pathKey: managed.pathKey,
      branch: managed.branch,
      baseCommit: managed.baseCommit,
      repositoryIdentity: binding.repositoryIdentity,
      worktreeRootIdentity: binding.worktreeRootIdentity,
      createdAt: nowIso(clock)
    };
    let handle = null;
    try {
      handle = await open(claimPath, 'wx', 0o600);
      await handle.writeFile(canonicalJson(claim), 'utf8');
      await handle.sync();
      return { present: true, valid: true, path: claimPath, created: true };
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const race = await readOwnershipClaim(managed, operationId);
        if (race.valid) return race;
      }
      throw managerError('WORKTREE_RECOVERY_REQUIRED',
        '无法在创建 Worktree 前持久化本次操作的独立所有权凭据', {
          cause: error?.code || 'CLAIM_WRITE_FAILED'
        });
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async function verifyCreatedWorktree(managed, binding) {
    const observation = await inspectFilesystemClaim({
      ...managed,
      repository_path: binding.repositoryRealPath
    });
    if (observation.pathState !== 'directory' || !observation.branchExists
        || !observation.registered) {
      return { valid: false, reason: 'WORKTREE_INCOMPLETE', observation };
    }
    const inspected = await inspectExistingManaged(managed, binding, {
      requireClean: true, expectedHead: managed.baseCommit,
      expectedBranch: managed.branch, purpose: 'create',
      allowUnassignedIdentity: true
    });
    return { valid: true, observation, inspected };
  }

  async function inspectExistingManaged(managed, binding, {
    requireClean = false, expectedHead = null, expectedBranch = null,
    purpose = 'access', requireActive = false, allowUnassignedIdentity = false
  } = {}) {
    if (!managed) throw managerError('WORKTREE_BINDING_MISSING', '没有受管 Worktree 记录');
    requireRepositoryAuthorization({
      projectId: binding.projectId, missionId: binding.missionId,
      repositoryPath: binding.repositoryRealPath,
      action: `worktree-${purpose}`
    });
    if (requireActive && managed.state !== 'active') {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        'Worktree 不在活动可写状态', { state: managed.state });
    }
    if (![managed.pathKey, managed.path].every(Boolean)
        || !isSafeBranchName(managed.branch)) {
      throw managerError('WORKSPACE_UNSAFE', '受管 Worktree 的路径或 branch 无效');
    }
    if (!contained(configuredRootInput, managed.path)) {
      throw managerError('WORKSPACE_UNSAFE', '受管 Worktree 路径不在授权受管根内');
    }
    const root = await ensureAuthorizedDirectory(configuredRootInput);
    if (!samePath(root.path, binding.worktreeRoot)
        || !sameIdentity(root.identity, binding.worktreeRootIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', '受管根身份已变化');
    }
    const repositoryRoot = await normalizeRepositoryRoot(binding.repositoryRealPath);
    if (!samePath(repositoryRoot.realPath, binding.repositoryRealPath)
        || !sameIdentity(repositoryRoot.identity, binding.repositoryIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', '主仓库身份已变化');
    }
    let pathLink;
    try { pathLink = await lstat(managed.path); }
    catch { throw managerError('WORKTREE_IDENTITY_MISMATCH', '受管 Worktree 目录已丢失'); }
    if (pathLink.isSymbolicLink() || !pathLink.isDirectory()) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        '受管 Worktree 被链接、Junction 或非目录替代');
    }
    const resolvedPath = await realpath(managed.path);
    if (!samePath(resolvedPath, managed.path)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', '受管 Worktree 真实路径被重定向');
    }
    const actualIdentity = directoryIdentity(await stat(managed.path, { bigint: true }));
    if (!allowUnassignedIdentity
        && !sameIdentity(actualIdentity, managed.directoryIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        '同路径目录已被删除后重建，目录身份不一致');
    }
    const [topResult, gitDirResult, commonResult, branchResult, headResult] =
      await Promise.all([
        gitRuntime.run(['rev-parse', '--show-toplevel'], { cwd: managed.path }),
        gitRuntime.run(['rev-parse', '--absolute-git-dir'], { cwd: managed.path }),
        gitRuntime.run(['rev-parse', '--path-format=absolute', '--git-common-dir'], {
          cwd: managed.path
        }),
        gitRuntime.run(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], {
          cwd: managed.path, allowNonZero: true
        }),
        gitRuntime.run(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: managed.path })
      ]);
    const top = await realpath(topResult.stdout.toString('utf8').trim());
    const gitDir = await realpath(gitDirResult.stdout.toString('utf8').trim());
    const common = await realpath(commonResult.stdout.toString('utf8').trim());
    if (!samePath(top, managed.path)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Git top-level 与绑定 Worktree 不一致');
    }
    if (!samePath(common, binding.gitCommonDir)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Worktree 指向其他 Git common-dir');
    }
    const commonIdentity = directoryIdentity(await stat(common, { bigint: true }));
    if (!sameIdentity(commonIdentity, binding.gitCommonIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Git common-dir 身份已变化');
    }
    if (!allowUnassignedIdentity && !samePath(gitDir, managed.gitAdminPath)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Git 管理目录指针与绑定不一致');
    }
    const adminIdentity = directoryIdentity(await stat(gitDir, { bigint: true }));
    if (!allowUnassignedIdentity
        && !sameIdentity(adminIdentity, managed.gitAdminIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Git 管理目录身份已变化');
    }
    if (!contained(path.join(binding.gitCommonDir, 'worktrees'), gitDir)) {
      throw managerError('WORKSPACE_UNSAFE', 'Git 管理指针位于受信 common-dir/worktrees 之外');
    }
    const expected = expectedBranch || managed.branch;
    const branch = managed.branch;
    if (!branchResult.ok || branch !== expected
        || branchResult.stdout.toString('utf8').trim() !== `refs/heads/${branch}`) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Worktree 当前 branch 已漂移', {
        expectedBranch: false, branch: branch || null
      });
    }
    const head = headResult.stdout.toString('utf8').trim().toLowerCase();
    if (!HASH_PATTERN.test(head) || (expectedHead && head !== expectedHead)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH', 'Worktree HEAD 与预期不一致');
    }
    await assertBranchOwnership({
      git: gitRuntime, binding, branch, expectedHead: head,
      ownerPath: managed.path, samePath
    });
    const status = await inspectStatus(managed.path);
    if (requireClean && !status.clean) {
      throw managerError('WORKTREE_NOT_CLEAN', '受管 Worktree 存在未提交或未跟踪修改', {
        categories: status.categories,
        truncated: status.truncated,
        statusDigest: status.digest
      });
    }
    return {
      valid: true,
      managed,
      binding,
      path: managed.path,
      identity: actualIdentity,
      gitAdminPath: gitDir,
      gitAdminIdentity: adminIdentity,
      commonDir: common,
      branch,
      head,
      status,
      purpose
    };
  }

  function constrainedPath(value) {
    return path.resolve(value);
  }

  async function prepareRunWorkspace({
    projectId, missionId, runId, expectedVersion, actor, idempotencyKey,
    predecessorBaseline = null
  }) {
    text(projectId, 'projectId', 256);
    text(missionId, 'missionId', 256);
    text(runId, 'runId', 256);
    positiveInteger(expectedVersion, 'expectedVersion');
    const owner = text(actor, 'actor', 256);
    const key = text(idempotencyKey, 'idempotencyKey', 256);
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'prepare-workspace'
    });
    const initialRun = readRun(projectId, missionId, runId);
    if (initialRun.workspace_mode !== 'write'
        || initialRun.run_type !== 'execution') {
      throw managerError('READ_ONLY_REQUIRED',
        '只有写 execution Run 可以创建独立 Worktree');
    }
    const context = resolveRunContext(projectId, missionId, runId);
    if (context.mission.state !== 'running') {
      throw managerError('MISSION_NOT_READY', 'Mission 不在 running，不能准备写 Run');
    }
    const planning = deriveRunWorkspacePlan(context);
    let baselineKind = 'mission_base';
    let baselineIntegrationId = null;
    let baselineEvidence = {};
    if (predecessorBaseline !== null) {
      if (!predecessorBaseline || typeof predecessorBaseline !== 'object'
          || typeof predecessorBaseline.integrationId !== 'string'
          || typeof predecessorBaseline.commit !== 'string'
          || typeof predecessorBaseline.evidenceDigest !== 'string') {
        throw managerError('DEPENDENCY_BASELINE_REQUIRED',
          '后继 Run 的前驱集成基线证据无效');
      }
      const baselineBinding = db.prepare(`SELECT * FROM integration_bindings
        WHERE id=? AND project_id=? AND mission_id=? AND plan_id=?
          AND target_task_id=? AND scope='predecessors' AND state='completed'`).get(
        predecessorBaseline.integrationId, projectId, missionId,
        context.plan.id, context.task.id
      );
      if (!baselineBinding
          || baselineBinding.current_commit !== predecessorBaseline.commit
          || baselineBinding.evidence_digest !== predecessorBaseline.evidenceDigest) {
        throw managerError('DEPENDENCY_BASELINE_REQUIRED',
          '前驱集成点不是当前批准 Plan 下已验证的冻结基线');
      }
      baselineKind = 'dependency_integration';
      baselineIntegrationId = baselineBinding.id;
      baselineEvidence = {
        integrationId: baselineBinding.id,
        commit: baselineBinding.current_commit,
        evidenceDigest: baselineBinding.evidence_digest,
        sourceDigest: baselineBinding.input_digest
      };
      planning.baseCommit = baselineBinding.current_commit;
    }
    const parameters = {
      projectId, missionId, runId, expectedVersion,
      planId: context.plan.id,
      taskId: context.task.id,
      planHash: context.plan.plan_hash,
      baseCommit: planning.baseCommit,
      baselineKind,
      baselineIntegrationId,
      workspacePath: planning.workspacePath,
      branch: planning.branch
    };
    const requestHash = digestJson({
      operation: 'prepare-workspace', parameters
    });
    const existingCommand = existingCommandReceipt({
      projectId, missionId, actor:owner, idempotencyKey:key,
      operation:'prepare-workspace', requestHash
    });
    if (existingCommand) return existingCommand;
    const priorOperation = getOperationByKey(
      projectId, missionId, 'create_run', owner, key
    );
    if (priorOperation) {
      if (priorOperation.requestHash !== requestHash) {
        throw managerError('IDEMPOTENCY_KEY_CONFLICT',
          '相同 Worktree 操作键已用于不同请求');
      }
      if (priorOperation.state === 'committed') {
        return { ...priorOperation.evidence.receipt, replayed:true };
      }
    }
    if (!['pending', 'dispatching'].includes(context.run.state)
        || context.run.worktree_path !== null
        || Number(context.run.version) !== expectedVersion) {
      throw managerError('RUN_VERSION_CONFLICT',
        'Run 状态、版本或工作区绑定已变化');
    }
    await verifyExistingBinding(context.binding, context.mission);
    const reserved = reserveOperation({
      projectId, missionId, runId, kind: 'create_run', actor: owner,
      idempotencyKey: key, requestHash, parameters,
      resourceKey: planning.resourceKey,
      replayBuilder: operation => operation.evidence.receipt
    });
    if (reserved.replayed) return { ...reserved.receipt, replayed: true };
    const operation = reserved.operation;
    const lease = claimOperation(operation.id, `${owner}:${randomUUID()}`);
    if (getOperationById(operation.id).state === 'committed') {
      return { ...getOperationById(operation.id).evidence.receipt, replayed: true };
    }

    let managed = mapManaged(db.prepare(`SELECT * FROM managed_worktrees
      WHERE operation_id=?`).get(operation.id));
    if (!managed) {
      try {
        managed = transaction(() => {
          const now = nowIso(clock);
          const id = `wt_${randomUUID().replaceAll('-', '')}`;
          db.prepare(`INSERT INTO managed_worktrees (
            id,project_id,mission_id,owner_kind,owner_id,run_id,repository_binding_id,
            operation_id,resource_key,task_id,plan_id,attempt,agent_profile_id,
            agent_profile_version,path,path_key,branch,base_commit,
            baseline_kind,baseline_integration_id,baseline_evidence_json,
            state,created_at,updated_at
          ) VALUES (?,?,?,'run',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved',?,?)`).run(
            id, projectId, missionId, runId, runId, context.binding.id,
            operation.id, planning.resourceKey, context.task.id, context.plan.id,
            context.run.attempt, context.run.agent_profile_id,
            context.run.agent_profile_version, planning.workspacePath,
            planning.pathKey, planning.branch, planning.baseCommit,
            baselineKind, baselineIntegrationId, canonicalJson(baselineEvidence),
            now, now
          );
          return getManagedById(id);
        });
      } catch (error) {
        releaseOperation(operation.id, lease.owner, {
          state: 'manual', errorCode: error?.code || 'WORKTREE_RESERVATION_FAILED',
          errorSummary: error?.message || '无法保留 Worktree 资源'
        });
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          'Worktree 路径或 branch 所有权无法唯一保留', {
            cause: error?.code || 'SQLITE_CONFLICT'
          });
      }
    }

    let completeEffect = false;
    let gitAttempted = false;
    try {
      const initialRepository = await inspectGitIdentityAndRepository(
        context.binding.repositoryRealPath,
        {
          forcedBaseCommit: context.binding.baseCommit, requireClean: true,
          createWorktreeRoot: false, writeProbe: false
        }
      );
      const mainBefore = {
        head: initialRepository.currentHead,
        branch: initialRepository.currentBranch,
        statusDigest: initialRepository.status.digest,
        identity: initialRepository.repositoryRoot.identity
      };
      let claim = await inspectFilesystemClaim({
        ...managed,
        repository_path: context.binding.repositoryRealPath
      });
      if (claim.pathState === 'blocked' || claim.pathState === 'rebound'
          || claim.pathState === 'unreadable') {
        throw managerError('WORKTREE_IDENTITY_MISMATCH',
          '派生 Worktree 路径已被链接或无法安全访问', {
            pathState: claim.pathState
          });
      }
      const existingOwnership = await readOwnershipClaim(managed, operation.id);
      if (!existingOwnership.present && claim.pathState !== 'missing') {
        throw managerError('WORKTREE_PATH_CONFLICT',
          '派生 Worktree 路径已存在，但没有属于本次操作的先决所有权凭据');
      }
      if (!existingOwnership.present && claim.branchExists) {
        throw managerError('WORKTREE_BRANCH_CONFLICT',
          '派生 branch 已存在，但没有属于本次操作的先决所有权凭据');
      }
      const ownership = existingOwnership.present
        ? existingOwnership
        : await ensureOwnershipClaim(managed, context.binding, operation.id);
      if (!ownership.valid) {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          '目标 Worktree 已存在，但缺少属于本次操作的先决所有权凭据', {
            reason: ownership.reason || 'CLAIM_OWNERSHIP_MISMATCH'
          });
      }
      if (claim.pathState === 'missing' && !claim.branchExists) {
        // show-ref alone also reports dangling symbolic references as absent.
        if ((await observeBranch(gitRuntime, context.binding, managed.branch)).exists) {
          throw managerError('WORKTREE_BRANCH_CONFLICT', '建树前目标分支已经存在');
        }
        assertMissionRepositoryAuthorizationSync({
          projectId, missionId, action: 'create-run-worktree'
        });
        operationLeaseEvidence(operation.id, lease);
        gitAttempted = true;
        const added = await gitRuntime.run([
          'worktree', 'add', '-b', managed.branch, managed.path, managed.baseCommit
        ], { cwd: context.binding.repositoryRealPath, commandTimeoutMs: 30000 });
        if (!added.ok) {
          throw managerError('GIT_COMMAND_FAILED', '创建 linked worktree 失败', {
            durationMs: added.durationMs
          });
        }
      }
      const verified = await verifyCreatedWorktree(managed, context.binding);
      if (!verified.valid) {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          'Git 创建后 Worktree 登记或文件系统身份不完整', {
            reason: verified.reason
          });
      }
      const mainAfter = await inspectGitIdentityAndRepository(
        context.binding.repositoryRealPath,
        {
          forcedBaseCommit: context.binding.baseCommit, requireClean: true,
          createWorktreeRoot: false, writeProbe: false
        }
      );
      if (mainAfter.currentHead !== mainBefore.head
          || mainAfter.currentBranch !== mainBefore.branch
          || mainAfter.status.digest !== mainBefore.statusDigest
          || !sameIdentity(mainAfter.repositoryRoot.identity, mainBefore.identity)) {
        throw managerError('WORKTREE_IDENTITY_MISMATCH',
          '创建 Worktree 期间用户主工作区发生不可接受变化');
      }
      completeEffect = true;
      const receipt = transaction(() => {
        requireRepositoryAuthorization({
          projectId, missionId,
          repositoryPath: context.binding.repositoryRealPath,
          action: 'prepare-workspace-commit'
        });
        const currentOperation = getOperationById(operation.id);
        if (currentOperation.state === 'committed') {
          return { ...currentOperation.evidence.receipt, replayed: false };
        }
        const currentRun = readRun(projectId, missionId, runId);
        const dispatch = db.prepare(`SELECT status FROM run_dispatches WHERE run_id=?`).get(runId);
        if (Number(currentRun.version) !== expectedVersion
            || currentRun.worktree_path !== null
            || !['pending', 'dispatching'].includes(currentRun.state)
            || (dispatch && dispatch.status !== 'queued')) {
          throw managerError('RUN_VERSION_CONFLICT',
            'Worktree 创建期间 Run 版本、状态或绑定已变化');
        }
        const conflict = db.prepare(`SELECT id FROM agent_runs
          WHERE id<>? AND (worktree_path=? OR branch=?) LIMIT 1`).get(
          runId, managed.path, managed.branch);
        if (conflict) throw managerError('WORKSPACE_CONFLICT',
          'Worktree 路径或 branch 已绑定到其他 Run');
        const now = nowIso(clock);
        const observation = verified.inspected;
        db.prepare(`UPDATE managed_worktrees SET
          directory_dev=?,directory_ino=?,directory_birthtime_ns=?,
          git_admin_path=?,git_admin_dev=?,git_admin_ino=?,git_admin_birthtime_ns=?,
          state='active',updated_at=? WHERE id=? AND state IN ('reserved','failed','manual')`).run(
          observation.identity.dev, observation.identity.ino,
          observation.identity.birthtimeNs,
          observation.gitAdminPath, observation.gitAdminIdentity.dev,
          observation.gitAdminIdentity.ino, observation.gitAdminIdentity.birthtimeNs,
          now, managed.id
        );
        const updatedRun = db.prepare(`UPDATE agent_runs SET
          worktree_path=?,branch=?,base_commit=?,updated_at=?,version=version+1
          WHERE project_id=? AND mission_id=? AND id=? AND version=?
            AND state IN ('pending','dispatching') AND worktree_path IS NULL
          RETURNING version`).get(
          managed.path, managed.branch, managed.baseCommit, now,
          projectId, missionId, runId, expectedVersion
        );
        if (!updatedRun) throw managerError('RUN_VERSION_CONFLICT',
          'Run 工作区绑定条件更新失败');
        const receiptValue = {
          runId,
          workspaceId: managed.id,
          operationId: operation.id,
          worktreePath: managed.path,
          branch: managed.branch,
          baseCommit: managed.baseCommit,
          repositoryBindingId: context.binding.id,
          version: updatedRun.version,
          directoryIdentity: observation.identity,
          gitAdminIdentity: observation.gitAdminIdentity,
          evidenceDigest: digestJson({
            workspaceId: managed.id,
            path: managed.path,
            identity: observation.identity,
            branch: managed.branch,
            baseCommit: managed.baseCommit,
            head: observation.head
          })
        };
        db.prepare(`UPDATE worktree_operations SET state='git_applied',evidence_json=?,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?`).run(
          canonicalJson({ receipt: receiptValue, observation: {
            head: observation.head, branch: observation.branch,
            statusDigest: observation.status.digest
          } }), now, operation.id
        );
        const event = appendRunEvent({
          projectId, missionId, runId, type: 'run.worktree_ready',
          summary: '为写 Run 创建并绑定唯一 Worktree 与 branch',
          payload: {
            workspaceId: managed.id,
            branch: managed.branch,
            baseCommit: managed.baseCommit,
            directoryIdentity: observation.identity,
            gitAdminIdentity: observation.gitAdminIdentity,
            repositoryBindingId: context.binding.id,
            evidenceDigest: receiptValue.evidenceDigest
          }
        });
        db.prepare(`UPDATE worktree_operations SET state='committed',
          evidence_json=?,updated_at=? WHERE id=?`).run(
          canonicalJson({ receipt: receiptValue, eventId: event.id }), now, operation.id
        );
        db.prepare(`INSERT INTO execution_commands (
          project_id,mission_id,actor,command_key,operation,request_hash,run_id,receipt_json,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`).run(
          projectId, missionId, owner, idempotencyKey, 'prepare-workspace',
          requestHash, runId, canonicalJson(receiptValue), now
        );
        return receiptValue;
      });
      return { ...receipt, replayed: false };
    } catch (error) {
      if (completeEffect) {
        releaseOperation(operation.id, lease.owner, {
          state: 'git_applied',
          evidence: {
            effect: 'matched_pending_db',
            cause: error?.code || 'WORKTREE_FINALIZE_FAILED'
          },
          errorCode: error?.code || 'WORKTREE_FINALIZE_FAILED',
          errorSummary: error?.message || 'Git 已创建，数据库最终提交失败',
          nextManagedState: 'reserved'
        });
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          'Worktree 已完整创建但结果提交失败，可用原键安全重放', {
            operationId: operation.id,
            workspaceId: managed.id,
            cause: error?.code || 'WORKTREE_FINALIZE_FAILED'
          });
      }
      if (!gitAttempted
          && ['WORKTREE_PATH_CONFLICT','WORKTREE_BRANCH_CONFLICT',
            'WORKTREE_IDENTITY_MISMATCH'].includes(error?.code)) {
        releaseOperation(operation.id, lease.owner, {
          state: 'failed',
          evidence: {
            failureCode:error.code,
            effect:'none_before_git',
            pathState:'checked'
          },
          errorCode:error.code,
          errorSummary:error.message,
          nextManagedState:'failed'
        });
        throw error;
      }
      let disposition = 'manual';
      let evidence = { failureCode: error?.code || 'WORKTREE_CREATE_FAILED' };
      try {
        const claim = await inspectFilesystemClaim({
          ...managed,
          repository_path: context.binding.repositoryRealPath
        });
        const untouched = claim.pathState === 'missing' && !claim.branchExists
          && !claim.registered;
        if (untouched) {
          disposition = 'failed';
          evidence = {
            failureCode: error?.code || 'WORKTREE_CREATE_FAILED',
            effect: 'none',
            pathState: claim.pathState
          };
        } else {
          disposition = 'manual';
          evidence = {
            failureCode: error?.code || 'WORKTREE_CREATE_FAILED',
            effect: 'partial_or_ambiguous',
            pathState: claim.pathState,
            branchExists: claim.branchExists,
            registered: Boolean(claim.registered)
          };
        }
      } catch {
        disposition = 'manual';
      }
      releaseOperation(operation.id, lease.owner, {
        state: disposition, evidence,
        errorCode: error?.code || 'WORKTREE_CREATE_FAILED',
        errorSummary: error?.message || 'Worktree 创建失败',
        nextManagedState: disposition
      });
      if (disposition === 'manual') {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          'Worktree 创建出现半成品或无法确认的效果，现场已保留', {
            operationId: operation.id,
            workspaceId: managed.id,
            cause: error?.code || 'WORKTREE_CREATE_FAILED'
          });
      }
      throw error;
    }
  }

  async function recordReadOnlyAccess({
    projectId, missionId, runId, expectedVersion, actor, idempotencyKey
  }) {
    text(projectId, 'projectId', 256);
    text(missionId, 'missionId', 256);
    text(runId, 'runId', 256);
    positiveInteger(expectedVersion, 'expectedVersion');
    const owner = text(actor, 'actor', 256);
    const key = text(idempotencyKey, 'idempotencyKey', 256);
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'record-read-only-access'
    });
    const run = readRun(projectId, missionId, runId);
    const binding = getBinding(projectId, missionId);
    if (!binding) {
      throw managerError('WORKTREE_BINDING_MISSING',
        '只读 Run 缺少 Mission 冻结 Git 绑定');
    }
    if (run.workspace_mode !== 'read_only') {
      throw managerError('WORKSPACE_UNSAFE', '写 Run 必须创建独立 Worktree，不能降级为只读访问');
    }
    const profileSnapshot = JSON.parse(run.profile_snapshot_json);
    const profileScope = normalizeStrictPermissionScope(
      profileSnapshot.permission_scope
    );
    if (profileScope.write.length !== 0
        || profileScope.tools.some(tool => tool === 'write_file' || tool === 'edit_file')) {
      throw managerError('WORKSPACE_UNSAFE', '只读 Run 的权限范围仍包含写入能力');
    }
    const parameters = {
      projectId, missionId, runId, expectedVersion,
      root: binding.repositoryRealPath,
      mode: 'read_only',
      tools: profileScope.tools,
      readScope: profileScope.read,
      writeScope: profileScope.write,
      networkMode: profileScope.network.mode
    };
    const requestHash = digestJson({ operation: 'read-only-access', parameters });
    const existingCommand = existingCommandReceipt({
      projectId, missionId, actor:owner, idempotencyKey:key,
      operation:'prepare-read-only', requestHash
    });
    if (existingCommand) return existingCommand;
    if (Number(run.version) !== expectedVersion
        || run.worktree_path !== null || run.state !== 'pending') {
      throw managerError('RUN_VERSION_CONFLICT', '只读 Run 状态或版本已变化');
    }
    const reserved = reserveOperation({
      projectId, missionId, runId, kind: 'read_only_access', actor: owner,
      idempotencyKey: key, requestHash, parameters,
      resourceKey: `readonly:${runId}`,
      replayBuilder: operation => operation.evidence.receipt
    });
    if (reserved.replayed) return { ...reserved.receipt, replayed: true };
    const operation = reserved.operation;
    const lease = claimOperation(operation.id, `${owner}:${randomUUID()}`);
    try {
      const inspected = await inspectGitIdentityAndRepository(
        binding.repositoryRealPath,
        {
          forcedBaseCommit: binding.baseCommit, requireClean: true,
          createWorktreeRoot: false, writeProbe: false
        }
      );
      return transaction(() => {
        requireRepositoryAuthorization({
          projectId, missionId,
          repositoryPath: binding.repositoryRealPath,
          action: 'record-read-only-access-commit'
        });
        const now = nowIso(clock);
        const receipt = {
          runId, operationId: operation.id, root: inspected.repositoryRoot.realPath,
          rootIdentity: inspected.repositoryRoot.identity, mode: 'read_only',
          expectedVersion,
          tools: profileScope.tools,
          readScope: profileScope.read,
          writeScope: [], networkMode: profileScope.network.mode,
          recordedAt: now
        };
        db.prepare(`UPDATE worktree_operations SET state='committed',evidence_json=?,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?`).run(
          canonicalJson({ receipt }), now, operation.id
        );
        appendRunEvent({
          projectId, missionId, runId, type: 'run.read_only_access_bound',
          summary: '记录只读 Run 的受控根、工具与权限交集',
          payload: {
            operationId: operation.id,
            rootIdentity: receipt.rootIdentity,
            tools: receipt.tools,
            readScopes: receipt.readScope.length,
            writeScopes: 0,
            networkMode: receipt.networkMode
          }
        });
        db.prepare(`INSERT INTO execution_commands (
          project_id,mission_id,actor,command_key,operation,request_hash,run_id,receipt_json,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`).run(
          projectId, missionId, owner, key, 'prepare-read-only', requestHash,
          runId, canonicalJson(receipt), now
        );
        return { ...receipt, replayed: false };
      });
    } catch (error) {
      releaseOperation(operation.id, lease.owner, {
        state: 'failed', errorCode: error?.code || 'READ_ONLY_BINDING_FAILED',
        errorSummary: error?.message || '只读访问绑定失败', evidence: { effect: 'none' }
      });
      throw error;
    }
  }

  async function verifyRunWorkspace({
    projectId, missionId, runId, purpose = 'access', requireClean = false,
    expectedHead = null, requireActive = false
  }) {
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: `verify-run-${purpose}`
    });
    const run = readRun(projectId, missionId, runId);
    const binding = getBinding(projectId, missionId);
    if (!binding) throw managerError('WORKTREE_BINDING_MISSING',
      'Run 缺少 Mission Git 绑定');
    if (run.workspace_mode === 'read_only') {
      const access = getLatestReadOnlyAccess(projectId, missionId, runId);
      if (!access) throw managerError('WORKTREE_BINDING_MISSING',
        '只读 Run 尚未记录受控访问范围');
      const repositoryRoot = await normalizeRepositoryRoot(binding.repositoryRealPath);
      if (!samePath(repositoryRoot.realPath, access.evidence.receipt.root)
          || !sameIdentity(repositoryRoot.identity, access.evidence.receipt.rootIdentity)) {
        throw managerError('WORKTREE_IDENTITY_MISMATCH', '只读 Run 根身份发生变化');
      }
      const inspected = await inspectGitIdentityAndRepository(
        binding.repositoryRealPath,
        {
          forcedBaseCommit: binding.baseCommit, requireClean,
          createWorktreeRoot: false, writeProbe: false
        }
      );
      if (!samePath(inspected.commonDirPath, binding.gitCommonDir)
          || !sameIdentity(inspected.commonIdentity, binding.gitCommonIdentity)) {
        throw managerError('WORKTREE_IDENTITY_MISMATCH', '只读 Run common-dir 身份变化');
      }
      if (!samePath(inspected.worktreeRoot.path, binding.worktreeRoot)
          || !sameIdentity(inspected.worktreeRoot.identity,
            binding.worktreeRootIdentity)) {
        throw managerError('WORKTREE_IDENTITY_MISMATCH', '只读 Run 受管根身份变化');
      }
      return {
        valid: true,
        mode: 'read_only',
        path: repositoryRoot.realPath,
        identity: repositoryRoot.identity,
        access: access.evidence.receipt,
        managed: null,
        binding
      };
    }
    const managed = getManagedByRun(projectId, missionId, runId);
    if (!managed) throw managerError('WORKTREE_BINDING_MISSING',
      '写 Run 没有有效受管 Worktree 绑定');
    if (managed.state === 'failed' || managed.state === 'cleaned'
        || managed.state === 'reserved' || managed.state === 'manual') {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        'Run 的 Worktree 不在可验证状态', { state: managed.state });
    }
    if (run.worktree_path !== managed.path || run.branch !== managed.branch
        || run.base_commit !== managed.baseCommit) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        'Run 字段与受管 Worktree 记录不一致');
    }
    const verified = await inspectExistingManaged(managed, binding, {
      requireClean, expectedHead, expectedBranch: managed.branch,
      purpose, requireActive
    });
    return {
      valid: true,
      mode: run.workspace_mode,
      ...verified,
      managed
    };
  }

  async function inspectRunForRecovery({ projectId, missionId, runId }) {
    return verifyRunWorkspace({
      projectId, missionId, runId, purpose: 'recovery',
      requireClean: false, requireActive: false
    });
  }

  function runProfileAndScope(projectId, missionId, runId, task, planBody) {
    const row = db.prepare(`SELECT profile_snapshot_json,workspace_mode FROM agent_runs
      WHERE project_id=? AND mission_id=? AND id=?`).get(projectId, missionId, runId);
    const snapshot = JSON.parse(row.profile_snapshot_json);
    const scope = normalizeStrictPermissionScope(snapshot.permission_scope);
    const workstream = planBody.workstreams.find(item => item.key === task.workstream_key);
    return {
      scope,
      workstream,
      authorizedWrite: workstream.write_scope || []
    };
  }

  function pathViolations(paths,{
    authorizedWriteSets, forbidden, sensitive
  }) {
    const scope = [];
    const sensitiveMatches = [];
    const forbiddenMatches = [];
    for (const raw of paths) {
      let relative;
      try {
        relative = validateRelativeAgentPath(raw);
      } catch {
        scope.push({ path: redactSecrets(raw).slice(0, 512), reason: 'INVALID_PATH' });
        continue;
      }
      if (matchesAny(relative, forbidden)) {
        forbiddenMatches.push(relative);
        continue;
      }
      if (matchesAny(relative, sensitive)) {
        sensitiveMatches.push(relative);
      }
      if (authorizedWriteSets.some(scopes => !matchesAny(relative, scopes))) {
        scope.push({ path: relative, reason: 'OUTSIDE_WRITE_SCOPE' });
      }
    }
    return {
      scope,
      sensitive: sensitiveMatches,
      forbidden: forbiddenMatches
    };
  }

  async function gitDiffEvidence(workspacePath, from, to) {
    const nameStatus = await gitRuntime.run([
      'diff', '--name-status', '-z', '--find-renames', '--no-ext-diff',
      '--no-textconv', from, to, '--'
    ], { cwd: workspacePath });
    const parsedStatus = parseNameStatus(nameStatus.stdout);
    if (parsedStatus.malformed) {
      throw managerError('SNAPSHOT_INVALID', 'Git diff name-status 输出无法解析');
    }
    const numstat = await gitRuntime.run([
      'diff', '--numstat', '-z', '--find-renames', '--no-ext-diff',
      '--no-textconv', from, to, '--'
    ], { cwd: workspacePath });
    const parsedStat = parseNumstat(numstat.stdout);
    if (parsedStat.malformed) {
      throw managerError('SNAPSHOT_INVALID', 'Git diff numstat 输出无法解析');
    }
    return {
      truncated: parsedStatus.truncated || parsedStat.truncated,
      changes: parsedStatus.changes,
      files: parsedStat.files,
      additions: parsedStat.files.reduce((sum, file) =>
        sum + (file.additions ?? 0), 0),
      deletions: parsedStat.files.reduce((sum, file) =>
        sum + (file.deletions ?? 0), 0),
      binaryFiles: parsedStat.files.filter(file => file.binary).length
    };
  }

  async function gitIndexDiffEvidence(workspacePath, head) {
    const nameStatus = await gitRuntime.run([
      'diff', '--cached', '--name-status', '-z', '--find-renames',
      '--no-ext-diff', '--no-textconv', head, '--'
    ], { cwd: workspacePath });
    const parsedStatus = parseNameStatus(nameStatus.stdout);
    if (parsedStatus.malformed) {
      throw managerError('SNAPSHOT_INVALID', 'Git index diff 输出无法解析');
    }
    const numstat = await gitRuntime.run([
      'diff', '--cached', '--numstat', '-z', '--find-renames',
      '--no-ext-diff', '--no-textconv', head, '--'
    ], { cwd: workspacePath });
    const parsedStat = parseNumstat(numstat.stdout);
    if (parsedStat.malformed) {
      throw managerError('SNAPSHOT_INVALID', 'Git index numstat 输出无法解析');
    }
    return {
      truncated: parsedStatus.truncated || parsedStat.truncated,
      changes: parsedStatus.changes,
      files: parsedStat.files
    };
  }

  async function inspectCommitTree(workspacePath, oid) {
    const result = await gitRuntime.run([
      'ls-tree', '-r', '-z', oid
    ], { cwd: workspacePath });
    const parsed = parseLsTree(result.stdout);
    if (parsed.malformed) {
      throw managerError('SNAPSHOT_INVALID', 'Git 树列表输出无法解析');
    }
    if (parsed.entries.length > MAX_SNAPSHOT_FILES) {
      throw managerError('SNAPSHOT_INVALID', 'Git 树文件数超过安全上限', {
        count: parsed.entries.length,
        limit: MAX_SNAPSHOT_FILES
      });
    }
    return {
      oid,
      entries: parsed.entries,
      byPath: new Map(parsed.entries.map(entry => [entry.path, entry]))
    };
  }

  function collectPathPolicyViolations(paths, context) {
    return pathViolations(paths, {
      authorizedWriteSets: [
        context.workstream.write_scope || [],
        context.profileScope.write || [],
        context.runScope.write || []
      ],
      forbidden: forbiddenPatterns,
      sensitive: sensitivePatterns
    });
  }

  function collectTreeSecurityViolations(entries) {
    const forbidden = [];
    const sensitive = [];
    for (const entry of entries) {
      let relative;
      try { relative = validateRelativeAgentPath(entry.path); }
      catch { continue; }
      if (matchesAny(relative, forbiddenPatterns)) {
        forbidden.push(relative);
      } else if (matchesAny(relative, sensitivePatterns)) {
        sensitive.push(relative);
      }
    }
    return { forbidden, sensitive };
  }

  function collectModeViolations(entries) {
    const violations = [];
    const seen = new Set();
    for (const entry of entries) {
      if (entry.mode === '100644' || entry.mode === '100755') continue;
      const key = `${entry.path}\0${entry.mode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const reason = entry.mode === '120000' ? 'SYMLINK'
        : entry.mode === '160000' ? 'GITLINK' : 'UNSUPPORTED_MODE';
      violations.push({
        path: entry.path,
        mode: entry.mode,
        reason
      });
    }
    return violations;
  }

  async function captureSnapshots({
    projectId, missionId, runId, phase, actor, idempotencyKey
  }) {
    const context = resolveRunContext(projectId, missionId, runId);
    const managed = getManagedByRun(projectId, missionId, runId);
    if (!managed) throw managerError('WORKTREE_BINDING_MISSING',
      '写 Run 没有受管 Worktree，无法采集结束快照');
    const verified = await inspectExistingManaged(managed, context.binding, {
      requireClean: false, purpose: 'snapshot'
    });
    const { branch, head, status } = verified;
    const base = managed.baseCommit;
    const ancestor = await gitRuntime.run([
      'merge-base', '--is-ancestor', base, head
    ], { cwd: managed.path, allowNonZero: true });
    if (![0, 1].includes(ancestor.exitCode)) {
      throw managerError('SNAPSHOT_INVALID', '无法判断基线祖先关系');
    }
    const linear = ancestor.exitCode === 0;
    let commits = [];
    const scopeViolations = [];
    const sensitiveViolations = [];
    const forbiddenViolations = [];
    const modeViolations = [];
    let emptyCommit = false;
    let currentTree = linear
      ? await inspectCommitTree(managed.path, linear && head !== base ? base : head)
      : await inspectCommitTree(managed.path, head);
    if (linear && head !== base) {
      const listed = await gitRuntime.run([
        'rev-list', '--reverse', '--parents', head, `^${base}`
      ], { cwd: managed.path });
      const rows = listed.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
      if (rows.length > MAX_COMMITS) {
        throw managerError('SNAPSHOT_INVALID', 'Run commit 数超过快照上限', {
          count: rows.length, limit: MAX_COMMITS
        });
      }
      let expectedParent = base;
      for (const row of rows) {
        const parts = row.trim().split(/\s+/);
        const oid = parts[0];
        const parents = parts.slice(1);
        if (!HASH_PATTERN.test(oid) || parents.length !== 1
            || parents[0] !== expectedParent) {
          throw managerError('SNAPSHOT_INVALID',
            '交付提交链包含 merge、分叉或无法证明的父提交', {
              commit: oid || null,
              parentCount: parents.length
            });
        }
        const shown = await gitRuntime.run([
          'show', '-s', '--format=%H%x00%T%x00%P%x00%ct%x00%s', oid
        ], { cwd: managed.path });
        const commit = parseGitShow(shown.stdout);
        if (!commit || commit.oid !== oid || commit.parents.length !== 1
            || commit.parents[0] !== expectedParent) {
          throw managerError('SNAPSHOT_INVALID', '提交元数据无法解析或不一致');
        }
        const diff = await gitDiffEvidence(managed.path, expectedParent, oid);
        if (diff.truncated) {
          throw managerError('SNAPSHOT_INVALID', '提交差异超过安全上限');
        }
        if (diff.changes.length === 0) emptyCommit = true;
        const changedPaths = [];
        for (const change of diff.changes) {
          changedPaths.push(change.path);
          if (change.originalPath) changedPaths.push(change.originalPath);
        }
        const nextTree = await inspectCommitTree(managed.path, oid);
        for (const change of diff.changes) {
          change.modes = {
            before: currentTree.byPath.get(change.originalPath || change.path)?.mode
              ?? null,
            after: nextTree.byPath.get(change.path)?.mode ?? null
          };
        }
        const violations = collectPathPolicyViolations(changedPaths, context);
        for (const issue of violations.scope) scopeViolations.push({ commit: oid, ...issue });
        for (const pathValue of violations.sensitive) {
          sensitiveViolations.push({ commit: oid, path: pathValue });
        }
        for (const pathValue of violations.forbidden) {
          forbiddenViolations.push({ commit: oid, path: pathValue });
        }
        const pathModes = changedPaths.flatMap(pathValue => [
          currentTree.byPath.get(pathValue),
          nextTree.byPath.get(pathValue)
        ]).filter(Boolean);
        for (const issue of collectModeViolations(pathModes)) {
          modeViolations.push({ commit: oid, ...issue });
        }
        commits.push({
          sequence: commits.length + 1,
          oid,
          tree: commit.tree,
          parents: commit.parents,
          subject: commit.subject,
          changedFiles: diff.changes,
          diffStat: diff
        });
        expectedParent = oid;
        currentTree = nextTree;
      }
      if (expectedParent !== head) {
        throw managerError('SNAPSHOT_INVALID',
          'rev-list 交付链没有以绑定 HEAD 结束');
      }
    } else if (linear && head === base) {
      commits = [];
    }
    const finalTreeSecurity = collectTreeSecurityViolations(currentTree.entries);
    for (const pathValue of finalTreeSecurity.forbidden) {
      forbiddenViolations.push({ finalTree: true, path: pathValue });
    }
    for (const pathValue of finalTreeSecurity.sensitive) {
      sensitiveViolations.push({ finalTree: true, path: pathValue });
    }
    for (const issue of collectModeViolations(currentTree.entries)) {
      modeViolations.push({ finalTree: true, ...issue });
    }
    const committed = linear
      ? await gitDiffEvidence(managed.path, base, head)
      : { truncated: false, changes: [], files: [], additions: 0, deletions: 0, binaryFiles: 0 };
    const finalDiff = {
      committed,
      index: await gitIndexDiffEvidence(managed.path, head),
      worktree: await (async () => {
        const nameStatus = await gitRuntime.run([
          'diff', '--name-status', '-z', '--find-renames', '--no-ext-diff',
          '--no-textconv', '--'
        ], { cwd: managed.path });
        const parsedStatus = parseNameStatus(nameStatus.stdout);
        const numstat = await gitRuntime.run([
          'diff', '--numstat', '-z', '--find-renames', '--no-ext-diff',
          '--no-textconv', '--'
        ], { cwd: managed.path });
        const parsedStat = parseNumstat(numstat.stdout);
        if (parsedStatus.malformed || parsedStat.malformed) {
          throw managerError('SNAPSHOT_INVALID', '工作区 diff 输出无法解析');
        }
        return {
          truncated: parsedStatus.truncated || parsedStat.truncated,
          changes: parsedStatus.changes,
          files: parsedStat.files
        };
      })()
    };
    const eventRows = db.prepare(`SELECT type,summary,source,sequence,created_at,payload_json
      FROM run_events WHERE project_id=? AND mission_id=? AND run_id=?
      ORDER BY sequence DESC LIMIT ?`).all(
      projectId, missionId, runId, MAX_EVENT_LOG_ROWS
    ).reverse();
    const logs = eventRows.map(row => ({
      sequence: row.sequence,
      type: row.type,
      source: row.source,
      summary: redactSecrets(row.summary).slice(0, 1024),
      createdAt: row.created_at
    }));
    const workstream = context.workstream;
    const provenance = {
      projectId,
      missionId,
      planId: context.plan.id,
      planVersion: context.plan.version,
      planHash: context.plan.plan_hash,
      taskId: context.task.id,
      workstreamKey: context.task.workstream_key,
      runId,
      attempt: context.run.attempt,
      generation: context.run.lease_generation,
      agentProfileId: context.run.agent_profile_id,
      agentProfileVersion: context.run.agent_profile_version,
      profileSnapshotDigest: hash(context.run.profile_snapshot_json),
      repositoryBindingId: context.binding.id,
      repositoryIdentity: context.binding.repositoryIdentity,
      gitCommonIdentity: context.binding.gitCommonIdentity,
      workspaceId: managed.id,
      workflowWriteScope: workstream.write_scope,
      runBaseCommit: managed.baseCommit,
      baseline: {
        kind: managed.baselineKind,
        integrationId: managed.baselineIntegrationId,
        commit: managed.baseCommit,
        evidence: managed.baselineEvidence
      }
    };
    const truncated = status.truncated || finalDiff.index.truncated
      || finalDiff.worktree.truncated || committed.truncated;
    const violations = scopeViolations.length || sensitiveViolations.length
      || forbiddenViolations.length || modeViolations.length;
    let reasonCode;
    if (!linear) reasonCode = 'BASE_NOT_ANCESTOR';
    else if (truncated) reasonCode = 'EVIDENCE_TRUNCATED';
    else if (forbiddenViolations.length) reasonCode = 'FORBIDDEN_PATH';
    else if (sensitiveViolations.length) reasonCode = 'SENSITIVE_PATH';
    else if (modeViolations.length) reasonCode = 'UNSUPPORTED_FILE_MODE';
    else if (scopeViolations.length) reasonCode = 'SCOPE_VIOLATION';
    else if (emptyCommit) reasonCode = 'EMPTY_COMMIT';
    else if (!status.clean) reasonCode = 'DIRTY_WORKTREE';
    else if (commits.length === 0) reasonCode = 'NO_COMMITTED_DELIVERY';
    else reasonCode = 'DELIVERABLE';
    if (phase === 'observation' && reasonCode === 'DELIVERABLE') {
      reasonCode = 'STOP_NOT_CONFIRMED';
    }
    let deliverable = phase === 'final' && reasonCode === 'DELIVERABLE';
    const evidence = {
      schemaVersion: 1,
      phase,
      provenance,
      repository: {
        commonDirIdentity: bindingIdentity(context.binding),
        workspaceIdentity: verified.identity,
        gitAdminIdentity: verified.gitAdminIdentity
      },
      baseCommit: base,
      headCommit: head,
      branch,
      linear,
      commits,
      changedFiles: committed.changes,
      diffStat: finalDiff,
      untrackedFiles: status.entries.filter(entry => entry.untracked)
        .map(entry => entry.path),
      dirty: !status.clean,
      worktreeStatus: {
        clean: status.clean,
        cleanIncludingIgnored: status.cleanIncludingIgnored,
        categories: status.categories,
        entries: status.entries,
        truncated: status.truncated,
        digest: status.digest
      },
      logs,
      executionLogRef: context.run.execution_log_ref ?? null,
      scopeCheck: {
        passed: scopeViolations.length === 0 && forbiddenViolations.length === 0,
        authorizedWrite: workstream.write_scope,
        profileWrite: context.profileScope.write,
        runWrite: context.runScope.write,
        violations: scopeViolations.slice(0, 256),
        forbiddenViolations: forbiddenViolations.slice(0, 256)
      },
      sensitiveCheck: {
        passed: sensitiveViolations.length === 0,
        scope: 'commits_and_final_tree',
        violations: sensitiveViolations.slice(0, 256)
      },
      modeCheck: {
        passed: modeViolations.length === 0,
        violations: modeViolations.slice(0, 256)
      },
      delivery: {
        eligible: deliverable,
        reasonCode,
        requiresIndependentVerification: true
      }
    };
    let evidenceJson = canonicalJson(evidence);
    if (Buffer.byteLength(evidenceJson, 'utf8') > 450 * 1024) {
      deliverable = false;
      reasonCode = 'EVIDENCE_TRUNCATED';
      evidence.truncated = true;
      evidence.commits = evidence.commits.slice(0, 128).map(commit => ({
        ...commit,
        changedFiles: commit.changedFiles.slice(0, 64),
        diffStat: {
          ...commit.diffStat,
          changes: commit.diffStat.changes.slice(0, 64),
          files: commit.diffStat.files.slice(0, 64),
          truncated: true
        }
      }));
      evidence.changedFiles = evidence.changedFiles.slice(0, 256);
      evidence.diffStat = {
        scale: 'truncated',
        committed: {
          ...evidence.diffStat.committed,
          changes: evidence.diffStat.committed.changes.slice(0, 256),
          files: evidence.diffStat.committed.files.slice(0, 256),
          truncated: true
        },
        index: {
          ...evidence.diffStat.index,
          changes: evidence.diffStat.index.changes.slice(0, 256),
          files: evidence.diffStat.index.files.slice(0, 256),
          truncated: true
        },
        worktree: {
          ...evidence.diffStat.worktree,
          changes: evidence.diffStat.worktree.changes.slice(0, 256),
          files: evidence.diffStat.worktree.files.slice(0, 256),
          truncated: true
        }
      };
      evidence.worktreeStatus.entries =
        evidence.worktreeStatus.entries.slice(0, 128);
      evidence.delivery = {
        eligible: false,
        reasonCode: 'EVIDENCE_TRUNCATED',
        requiresIndependentVerification: true
      };
      evidenceJson = canonicalJson(evidence);
    }
    const evidenceDigest = hash(evidenceJson);
    return {
      context, managed, verified, evidence, evidenceJson, evidenceDigest,
      clean: status.clean, truncated, deliverable, reasonCode
    };
  }

  function bindingIdentity(binding) {
    return {
      repository: binding.repositoryIdentity,
      commonDir: binding.gitCommonIdentity
    };
  }

  async function recordRunSnapshot({
    projectId, missionId, runId, phase = 'final', actor,
    idempotencyKey, requestId = null, requestHash = null
  }) {
    text(projectId, 'projectId', 256);
    text(missionId, 'missionId', 256);
    text(runId, 'runId', 256);
    const owner = text(actor, 'actor', 256);
    const key = text(idempotencyKey, 'idempotencyKey', 256);
    const requestedPhase = phase === 'observation' ? 'observation' : 'final';
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: `record-${requestedPhase}-snapshot`
    });
    const run = readRun(projectId, missionId, runId);
    const dispatch = db.prepare('SELECT * FROM run_dispatches WHERE run_id=?').get(runId);
    if (requestedPhase === 'final') {
      const confirmedStopped = dispatch && ['exited', 'closed'].includes(dispatch.status)
        && !run.lease_owner && !run.lease_expires_at;
      if (!confirmedStopped) {
        throw managerError('SNAPSHOT_INVALID',
          'Run 尚未确认停止，不能记录最终结束快照；只能记录 observation',
          { dispatchStatus: dispatch?.status ?? null, runState: run.state });
      }
    }
    const parameters = {
      projectId, missionId, runId, attempt: run.attempt,
      generation: run.lease_generation, phase: requestedPhase
    };
    const expectedHash = requestHash || digestJson({
      operation: 'snapshot', parameters
    });
    const prior = getOperationByKey(
      projectId, missionId, 'snapshot', owner, key
    );
    if (prior) {
      if (prior.requestHash !== expectedHash) {
        throw managerError('IDEMPOTENCY_KEY_CONFLICT',
          '相同快照请求键已用于不同内容');
      }
      if (prior.state === 'committed') {
        return { ...prior.evidence.receipt, replayed: true };
      }
      throw managerError('WORKTREE_RECOVERY_REQUIRED',
        '快照操作存在未提交历史，拒绝覆盖', {
          operationId: prior.id, state: prior.state
        });
    }
    if (requestedPhase === 'final') {
      const existingFinal = authoritativeFinalSnapshot({
        projectId, missionId, runId,
        attempt: run.attempt, generation: run.lease_generation
      });
      if (existingFinal) {
        throw managerError('SNAPSHOT_INVALID',
          '当前 Run/Attempt 已有唯一最终快照；后续诊断只能记录为 observation', {
            snapshotId: existingFinal.id
          });
      }
    }
    const captured = await captureSnapshots({
      projectId, missionId, runId, phase: requestedPhase,
      actor: owner, idempotencyKey: key
    });
    const effectiveDeliverable = requestedPhase === 'final'
      && captured.deliverable;
    const effectiveReason = captured.reasonCode;
    return transaction(() => {
      let existingOperation = null;
      const keyedOperation = getOperationByKey(
        projectId, missionId, null, owner, key
      );
      if (keyedOperation) {
        if (keyedOperation.kind !== 'snapshot'
            || keyedOperation.requestHash !== expectedHash) {
          throw managerError('IDEMPOTENCY_KEY_CONFLICT',
            '相同快照请求键已用于其他操作或不同内容');
        }
        existingOperation = getOperationById(keyedOperation.id);
        if (existingOperation?.state === 'committed') {
          return { ...existingOperation.evidence.receipt, replayed: true };
        }
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          '快照操作存在未提交历史，拒绝覆盖', {
            operationId: existingOperation?.id ?? keyedOperation.id,
            state: existingOperation?.state ?? keyedOperation.state
          });
      }
      requireRepositoryAuthorization({
        projectId, missionId,
        repositoryPath: captured.managed
          ? getBinding(projectId, missionId).repositoryRealPath
          : '',
        action: 'record-snapshot-commit'
      });
      if (requestedPhase === 'final') {
        const existingFinal = authoritativeFinalSnapshot({
          projectId, missionId, runId,
          attempt: run.attempt, generation: run.lease_generation
        });
        if (existingFinal) {
          throw managerError('SNAPSHOT_INVALID',
            '并发提交检测到已有唯一最终快照，拒绝写入第二个权威记录', {
              snapshotId: existingFinal.id
            });
        }
      }
      const now = nowIso(clock);
      const duplicate = db.prepare(`SELECT * FROM run_snapshots
        WHERE workspace_id=? AND attempt=? AND generation=? AND phase=? AND evidence_digest=?`)
        .get(
          captured.managed.id, run.attempt, run.lease_generation,
          requestedPhase, captured.evidenceDigest
        );
      const snapshotId = duplicate?.id
        || `snp_${randomUUID().replaceAll('-', '')}`;
      if (!duplicate) {
        db.prepare(`INSERT INTO run_snapshots (
          id,project_id,mission_id,run_id,workspace_id,operation_id,
          attempt,generation,phase,branch,base_commit,head_commit,clean,truncated,
          evidence_json,evidence_digest,delivery_state,reason_code,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          snapshotId, projectId, missionId, runId, captured.managed.id,
          existingOperation?.id ?? null, run.attempt, run.lease_generation,
          requestedPhase, captured.verified.branch, captured.managed.baseCommit,
          captured.verified.head, captured.clean ? 1 : 0, captured.truncated ? 1 : 0,
          captured.evidenceJson, captured.evidenceDigest,
          effectiveDeliverable ? 'deliverable' : 'not_deliverable',
          effectiveReason, now
        );
      }
      if (!existingOperation) {
        const operationId = `wtop_${randomUUID().replaceAll('-', '')}`;
        db.prepare(`INSERT INTO worktree_operations (
          id,project_id,mission_id,run_id,operation_kind,idempotency_key,request_hash,
          parameters_json,resource_key,state,evidence_json,created_by,created_at,updated_at
        ) VALUES (?,?,?,?,'snapshot',?,?,?,NULL,'committed',?,?,?,?)`).run(
          operationId, projectId, missionId, runId, key, expectedHash,
          canonicalJson(parameters), '{}', owner, now, now
        );
      }
      const operationId = existingOperation?.id
        || db.prepare(`SELECT id FROM worktree_operations
          WHERE project_id=? AND mission_id=? AND operation_kind='snapshot'
            AND created_by=? AND idempotency_key=?`).get(
          projectId, missionId, owner, key
        ).id;
      const receipt = {
        snapshotId,
        operationId,
        runId,
        workspaceId: captured.managed.id,
        attempt: run.attempt,
        generation: run.lease_generation,
        phase: requestedPhase,
        branch: captured.verified.branch,
        baseCommit: captured.managed.baseCommit,
        headCommit: captured.verified.head,
        clean: captured.clean,
        truncated: captured.truncated,
        deliveryState: effectiveDeliverable ? 'deliverable' : 'not_deliverable',
        reasonCode: effectiveReason,
        evidenceDigest: captured.evidenceDigest,
        commitCount: captured.evidence.commits.length
      };
      db.prepare(`UPDATE worktree_operations SET evidence_json=?,updated_at=? WHERE id=?`).run(
        canonicalJson({ receipt }), now, operationId
      );
      if (!duplicate && requestedPhase === 'final'
          && ['active', 'preserved'].includes(captured.managed.state)) {
        db.prepare(`UPDATE managed_worktrees SET state='snapshot_ready',updated_at=?
          WHERE id=? AND state IN ('active','preserved')`).run(now, captured.managed.id);
      }
      appendRunEvent({
        projectId, missionId, runId,
        type: requestedPhase === 'final'
          ? 'run.workspace_snapshot_recorded'
          : 'run.workspace_observation_recorded',
        summary: requestedPhase === 'final'
          ? '记录 Run 结束时不可变工作区快照'
          : '记录未确认停止 Run 的只读工作区观测',
        payload: {
          snapshotId, workspaceId: captured.managed.id,
          baseCommit: receipt.baseCommit, headCommit: receipt.headCommit,
          branch: receipt.branch, clean: receipt.clean,
          commitCount: receipt.commitCount, deliveryState: receipt.deliveryState,
          reasonCode: receipt.reasonCode, evidenceDigest: receipt.evidenceDigest,
          truncated: receipt.truncated
        }, requestId
      });
      return { ...receipt, replayed: false };
    });
  }

  function recordSnapshotFailure({ projectId, missionId, runId, actor, error }) {
    const mission = repository.getMission(projectId, missionId);
    if (!mission) return null;
    const payload = {
      runId,
      actorDigest: hash(String(actor || '')).slice(0, 16),
      code: error?.code || 'SNAPSHOT_FAILED',
      message: redactSecrets(error?.message || '快照采集失败').slice(0, 512),
      details: safeDetails(error?.details || {})
    };
    const eventId = `wt_snap_fail_${digestJson(payload).slice(0, 40)}`;
    return transaction(() => appendRunEvent({
      id: eventId, projectId, missionId, runId,
      type: 'run.workspace_snapshot_failed',
      summary: 'Run 结束事实已保留，但工作区快照采集失败',
      payload
    }));
  }

  async function markSnapshotVerified({
    projectId, missionId, runId, attempt, generation,
    verificationId, outcome
  }) {
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'mark-snapshot-verified'
    });
    if (!['passed', 'failed'].includes(outcome)) {
      throw managerError('SNAPSHOT_INVALID', '验证 outcome 无效');
    }
    const snapshot = authoritativeFinalSnapshot({
      projectId, missionId, runId, attempt, generation
    });
    if (!snapshot) throw managerError('SNAPSHOT_INVALID',
      'Run 没有可用于独立验证的最终快照');
    if (snapshot.verification_status !== 'pending') {
      if (snapshot.verification_id === verificationId
          && snapshot.verification_status === outcome) {
        return { snapshotId: snapshot.id, replayed: true };
      }
      throw managerError('SNAPSHOT_INVALID',
        'Run 快照已有不同的不可变验证结果');
    }
    const managed = getManagedById(snapshot.workspace_id, projectId, missionId);
    const binding = getBinding(projectId, missionId);
    const live = await inspectExistingManaged(managed, binding, {
      requireClean: true, expectedHead: snapshot.head_commit,
      expectedBranch: snapshot.branch, purpose: 'verification-commit'
    });
    const evidence = JSON.parse(snapshot.evidence_json);
    if (live.status.digest !== evidence.worktreeStatus?.digest) {
      throw managerError('SNAPSHOT_INVALID',
        '独立验证回调期间 Worktree 状态发生变化，快照已过期');
    }
    return transaction(() => {
      requireRepositoryAuthorization({
        projectId, missionId,
        repositoryPath: binding?.repositoryRealPath || '',
        action: 'mark-snapshot-verified-commit'
      });
      const now = nowIso(clock);
      const updated = db.prepare(`UPDATE run_snapshots SET
        verification_status=?,verification_id=?,verified_at=?
        WHERE id=? AND verification_status='pending'`).run(
        outcome, verificationId, now, snapshot.id
      );
      if (updated.changes !== 1) {
        throw managerError('SNAPSHOT_INVALID',
          'Run 快照验证状态在提交前发生变化');
      }
      appendRunEvent({
        projectId, missionId, runId,
        type: 'run.workspace_snapshot_verified',
        summary: outcome === 'passed'
          ? '独立验证通过并绑定结束快照' : '独立验证失败并绑定结束快照',
        payload: {
          snapshotId: snapshot.id,
          verificationId,
          outcome,
          evidenceDigest: snapshot.evidence_digest
        }
      });
      return {
        snapshotId: snapshot.id,
        verificationStatus: outcome,
        deliveryState: snapshot.delivery_state,
        evidenceDigest: snapshot.evidence_digest,
        replayed: false
      };
    });
  }

  function getSnapshot({ projectId, missionId, snapshotId }) {
    const binding = getBinding(projectId, missionId);
    if (binding) {
      requireRepositoryAuthorization({
        projectId, missionId,
        repositoryPath: binding.repositoryRealPath,
        action: 'read-snapshot'
      });
    }
    const row = db.prepare(`SELECT * FROM run_snapshots
      WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, text(snapshotId, 'snapshotId', 256)
    );
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      missionId: row.mission_id,
      runId: row.run_id,
      workspaceId: row.workspace_id,
      attempt: row.attempt,
      generation: row.generation,
      phase: row.phase,
      branch: row.branch,
      baseCommit: row.base_commit,
      headCommit: row.head_commit,
      clean: row.clean === 1,
      truncated: row.truncated === 1,
      evidence: JSON.parse(row.evidence_json),
      evidenceDigest: row.evidence_digest,
      deliveryState: row.delivery_state,
      reasonCode: row.reason_code,
      verificationStatus: row.verification_status,
      verificationId: row.verification_id,
      verifiedAt: row.verified_at,
      createdAt: row.created_at
    };
  }

  function getFinalSnapshot({
    projectId, missionId, runId, attempt = null, generation = null
  }) {
    const row = authoritativeFinalSnapshot({
      projectId, missionId, runId, attempt, generation
    });
    return row
      ? getSnapshot({ projectId, missionId, snapshotId: row.id })
      : null;
  }

  async function verifySnapshotFresh({
    projectId, missionId, snapshotId, requireClean = false
  }) {
    const snapshot = getSnapshot({ projectId, missionId, snapshotId });
    if (!snapshot) throw managerError('SNAPSHOT_INVALID', 'Run 结束快照不存在');
    const managed = getManagedById(snapshot.workspaceId, projectId, missionId);
    const binding = getBinding(projectId, missionId);
    if (!managed || !binding) throw managerError('WORKTREE_BINDING_MISSING',
      'Run 快照对应的 Worktree 绑定不可核查');
    const live = await inspectExistingManaged(managed, binding, {
      requireClean,
      expectedHead: snapshot.headCommit,
      expectedBranch: snapshot.branch,
      purpose: 'snapshot-freshness'
    });
    if (live.status.digest !== snapshot.evidence.worktreeStatus?.digest) {
      throw managerError('SNAPSHOT_INVALID',
        'Run 结束快照之后工作区状态发生变化，证据已过期');
    }
    return { snapshot, live };
  }

  async function deliveryContentProblem(context, workspacePath, base, head) {
    const ancestor = await gitRuntime.run([
      'merge-base', '--is-ancestor', base, head
    ], { cwd: workspacePath, allowNonZero: true });
    if (![0, 1].includes(ancestor.exitCode)) {
      return { reason: 'ANCESTRY_UNKNOWN', count: 1 };
    }
    if (ancestor.exitCode === 1) {
      return { reason: 'BASE_NOT_ANCESTOR', count: 1 };
    }
    let forbidden = 0;
    let sensitive = 0;
    let modes = 0;
    let scope = 0;
    let currentTree = await inspectCommitTree(workspacePath, base);
    if (head !== base) {
      const listed = await gitRuntime.run([
        'rev-list', '--reverse', '--parents', head, `^${base}`
      ], { cwd: workspacePath });
      const rows = listed.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
      if (rows.length > MAX_COMMITS) {
        return { reason: 'COMMIT_LIMIT', count: rows.length };
      }
      let expectedParent = base;
      for (const row of rows) {
        const parts = row.trim().split(/\s+/);
        const oid = parts[0];
        const parents = parts.slice(1);
        if (!HASH_PATTERN.test(oid) || parents.length !== 1
            || parents[0] !== expectedParent) {
          return { reason: 'NON_LINEAR_HISTORY', count: 1 };
        }
        const diff = await gitDiffEvidence(workspacePath, expectedParent, oid);
        if (diff.truncated) {
          return { reason: 'DIFF_TRUNCATED', count: 1 };
        }
        const changedPaths = diff.changes.flatMap(change =>
          change.originalPath
            ? [change.path, change.originalPath]
            : [change.path]);
        const policy = collectPathPolicyViolations(changedPaths, context);
        scope += policy.scope.length;
        forbidden += policy.forbidden.length;
        sensitive += policy.sensitive.length;
        const nextTree = await inspectCommitTree(workspacePath, oid);
        const pathModes = changedPaths.flatMap(pathValue => [
          currentTree.byPath.get(pathValue),
          nextTree.byPath.get(pathValue)
        ]).filter(Boolean);
        modes += collectModeViolations(pathModes).length;
        currentTree = nextTree;
        expectedParent = oid;
      }
      if (expectedParent !== head) {
        return { reason: 'HEAD_NOT_REACHED', count: 1 };
      }
    }
    const finalSecurity = collectTreeSecurityViolations(currentTree.entries);
    forbidden += finalSecurity.forbidden.length;
    sensitive += finalSecurity.sensitive.length;
    modes += collectModeViolations(currentTree.entries).length;
    if (forbidden || sensitive || modes || scope) {
      return {
        reason: forbidden ? 'FORBIDDEN_PATH'
          : sensitive ? 'SENSITIVE_PATH'
            : modes ? 'UNSUPPORTED_FILE_MODE' : 'SCOPE_VIOLATION',
        forbidden,
        sensitive,
        modes,
        scope
      };
    }
    return null;
  }

  async function assertDeliverableRun({
    projectId, missionId, runId, requireCleanCurrent = true
  }) {
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'assert-deliverable-run'
    });
    const run = readRun(projectId, missionId, runId);
    if (run.state !== 'completed') {
      throw managerError('INTEGRATION_INPUT_INVALID',
        '只有 completed Run 可以进入 Synthesis');
    }
    const snapshot = authoritativeFinalSnapshot({
      projectId, missionId, runId,
      attempt: run.attempt, generation: run.lease_generation
    });
    if (!snapshot
        || snapshot.verification_status !== 'passed'
        || !['deliverable', 'consumed'].includes(snapshot.delivery_state)) {
      throw managerError('INTEGRATION_INPUT_INVALID',
        'Run 缺少通过独立验证且可交付的唯一最终快照');
    }
    const managed = getManagedById(snapshot.workspace_id, projectId, missionId);
    const binding = getBinding(projectId, missionId);
    if (!managed || !binding || managed.state === 'cleaned') {
      throw managerError('INTEGRATION_INPUT_INVALID',
        '交付快照对应的 Worktree 归属不可核查');
    }
    const live = await inspectExistingManaged(managed, binding, {
      requireClean: requireCleanCurrent,
      expectedHead: snapshot.head_commit,
      expectedBranch: snapshot.branch,
      purpose: 'integration-input'
    });
    const evidence = JSON.parse(snapshot.evidence_json);
    if (live.status.digest !== evidence.worktreeStatus?.digest) {
      throw managerError('WORKTREE_NOT_CLEAN',
        '交付快照之后 Worktree 又发生变化，禁止消费过期证据');
    }
    const contentProblem = await deliveryContentProblem(
      resolveRunContext(projectId, missionId, runId),
      live.path, snapshot.base_commit, snapshot.head_commit
    );
    if (contentProblem) {
      throw managerError('INTEGRATION_INPUT_INVALID',
        '交付快照的实际提交树未通过当前范围、敏感路径或 Git 模式复核', {
          reason: contentProblem.reason,
          forbidden: contentProblem.forbidden ?? 0,
          sensitive: contentProblem.sensitive ?? 0,
          modes: contentProblem.modes ?? 0,
          scope: contentProblem.scope ?? 0
        });
    }
    return {
      runId,
      snapshotId: snapshot.id,
      workspaceId: managed.id,
      branch: snapshot.branch,
      baseCommit: snapshot.base_commit,
      headCommit: snapshot.head_commit,
      evidence,
      evidenceDigest: snapshot.evidence_digest,
      managed
    };
  }

  async function assertCleanupRepository(binding, action) {
    await assertMissionRepositoryAuthorized({
      projectId: binding.projectId,
      missionId: binding.missionId,
      action
    });
    const currentBinding = getBinding(binding.projectId, binding.missionId);
    if (!currentBinding
        || currentBinding.id !== binding.id
        || !samePath(currentBinding.repositoryRealPath, binding.repositoryRealPath)
        || !sameIdentity(currentBinding.repositoryIdentity, binding.repositoryIdentity)
        || !samePath(currentBinding.gitCommonDir, binding.gitCommonDir)
        || !sameIdentity(currentBinding.gitCommonIdentity, binding.gitCommonIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        '清理操作的 Mission 仓库绑定已变化');
    }
    const commonResult = await gitRuntime.run([
      'rev-parse', '--path-format=absolute', '--git-common-dir'
    ], { cwd: binding.repositoryRealPath });
    let commonDir;
    let commonInfo;
    try {
      commonDir = await realpath(commonResult.stdout.toString('utf8').trim());
      commonInfo = await stat(commonDir, { bigint: true });
    } catch {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        '无法读取清理操作的 Git common-dir 身份');
    }
    if (!commonInfo.isDirectory()
        || !samePath(commonDir, binding.gitCommonDir)
        || !sameIdentity(directoryIdentity(commonInfo), binding.gitCommonIdentity)) {
      throw managerError('WORKTREE_IDENTITY_MISMATCH',
        'Git common-dir 身份与批准的仓库绑定不一致，拒绝清理');
    }
  }

  async function assertBranchContinuity(binding, managed, progress, observed) {
    const actual = await branchContinuity(binding, managed.branch, observed);
    if (!progress.branchProof || progress.branchProof !== actual) {
      throw managerError('WORKTREE_RECOVERY_REQUIRED',
        '无法确认当前 branch 仍是清理开始时的引用，保留现场待人工核查');
    }
  }

  async function deleteBranchCas(binding, managed, progress, guard) {
    const { expectedHead } = progress;
    if (!isSafeBranchName(managed.branch) || !HASH_PATTERN.test(expectedHead)) {
      throw managerError('WORKSPACE_UNSAFE', '待删除 branch 名称或预期 OID 无效');
    }
    await assertCleanupRepository(binding, 'cleanup-branch-delete');
    const ref = `refs/heads/${managed.branch}`;
    const current = await gitRuntime.run(['show-ref', '--verify', '--hash', ref], {
      cwd: binding.repositoryRealPath
    });
    if (current.stdout.toString('utf8').trim() !== expectedHead) {
      throw managerError('WORKTREE_NOT_CLEAN', '删除前 Git 分支已偏离批准的提交');
    }
    const observed = await assertBranchOwnership({
      git: gitRuntime, binding, branch: managed.branch, expectedHead,
      ownerPath: null, samePath
    });
    await assertBranchContinuity(binding, managed, progress, observed);
    guard();
    await gitRuntime.run([
      'update-ref', '--no-deref', '-d', ref, expectedHead
    ], { cwd: binding.repositoryRealPath });
    return { deleted: true, alreadyMissing: false };
  }

  function cleanupDecision({ projectId, missionId, decisionId, managed }) {
    const row = db.prepare(`SELECT * FROM human_decisions
      WHERE project_id=? AND mission_id=? AND id=?
        AND type IN ('final_acceptance','synthesis_exception')
        AND status='approved'`).get(projectId, missionId, decisionId);
    if (!row) throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
      '安全清理需要当前 Mission 已批准的验收或明确处置 Decision');
    let resolution;
    try { resolution = JSON.parse(row.resolution_json || '{}'); }
    catch { throw managerError('WORKTREE_CLEANUP_UNAVAILABLE', '清理依据内容损坏'); }
    if (!isJsonObject(resolution)) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理依据必须是结构化处置记录');
    }
    if (!Array.isArray(resolution.workspaceIds)
        || resolution.workspaceIds.length === 0
        || resolution.workspaceIds.length > 64
        || resolution.workspaceIds.some(id =>
          typeof id !== 'string' || !id || id.length > 256)
        || new Set(resolution.workspaceIds).size !== resolution.workspaceIds.length
        || !resolution.workspaceIds.includes(managed.id)) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '验收 Decision 必须明确列出本次清理的 Worktree，缺失目标集合不能解释为全部');
    }
    if (typeof resolution.reason !== 'string' || !resolution.reason.trim()) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 缺少明确的处置理由');
    }
    if (row.type === 'synthesis_exception'
        && resolution.allowWorkspaceCleanup !== true) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '仅豁免交付条件的 synthesis_exception 不自动授权删除 Worktree');
    }
    if (resolution.projectId !== undefined
        && resolution.projectId !== projectId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的 Project 绑定不一致');
    }
    if (resolution.missionId !== undefined
        && resolution.missionId !== missionId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的 Mission 绑定不一致');
    }
    if (resolution.planId !== undefined
        && resolution.planId !== managed.planId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的 Plan 绑定与目标资源不一致');
    }
    if (resolution.taskId !== undefined
        && resolution.taskId !== managed.taskId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的 Task 绑定与目标资源不一致');
    }
    if (resolution.runId !== undefined
        && resolution.runId !== managed.runId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的 Run 绑定与目标资源不一致');
    }
    if (resolution.attempt !== undefined
        && resolution.attempt !== managed.attempt) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的 Attempt 绑定与目标资源不一致');
    }
    const declaredRequestedVersions = [];
    for (const value of [
      resolution.workspaceVersions?.[managed.id],
      resolution.expectedHeads?.[managed.id],
      resolution.expectedHead
    ]) {
      if (value !== undefined) declaredRequestedVersions.push(value);
    }
    if (declaredRequestedVersions.some(value =>
      typeof value !== 'string' || !HASH_PATTERN.test(value))) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的预期版本 OID 无效');
    }
    const expectedVersion = declaredRequestedVersions[0] ?? null;
    const cleanupBindings = resolution.cleanupBindings;
    if (!isJsonObject(cleanupBindings)
        || cleanupBindings.schemaVersion !== 1
        || cleanupBindings.capturedBy
          !== 'trusted-server-decision-transaction'
        || !isJsonObject(cleanupBindings.workspaces)) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 缺少受信服务在决策时冻结的版本绑定', {
          decisionId: row.id
        });
    }
    const missingBindings = resolution.workspaceIds.filter(workspaceId =>
      !Object.hasOwn(cleanupBindings.workspaces, workspaceId)
      || !isJsonObject(cleanupBindings.workspaces[workspaceId]));
    if (missingBindings.length) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的目标版本不全，不能部分执行或事后补齐', {
          decisionId: row.id,
          missingWorkspaceIds: missingBindings.slice(0, 16)
        });
    }
    const assertDeclaredVersions = (map, field) => {
      if (!Object.hasOwn(resolution, field)) return;
      if (!isJsonObject(map)) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          `清理 Decision 的 ${field} 必须是按 Workspace 列出的版本映射`);
      }
      for (const [workspaceId, declaredVersion] of Object.entries(map)) {
        if (!resolution.workspaceIds.includes(workspaceId)) {
          throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
            '清理 Decision 的版本声明包含未批准目标', {
              field,
              workspaceId
            });
        }
        if (typeof declaredVersion !== 'string'
            || !HASH_PATTERN.test(declaredVersion)
            || cleanupBindings.workspaces[workspaceId].version
              !== declaredVersion) {
          throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
            '清理 Decision 的显式版本与决策时冻结版本不一致', {
              field,
              workspaceId
            });
        }
      }
    };
    assertDeclaredVersions(resolution.workspaceVersions, 'workspaceVersions');
    assertDeclaredVersions(resolution.expectedHeads, 'expectedHeads');
    const bound = cleanupBindings.workspaces[managed.id];
    if (bound.workspaceId !== managed.id
        || bound.projectId !== projectId
        || bound.missionId !== missionId
        || bound.ownerKind !== managed.ownerKind
        || (bound.runId ?? null) !== (managed.runId ?? null)
        || !HASH_PATTERN.test(bound.version || '')
        || bound.branch !== managed.branch
        || (Object.hasOwn(bound, 'path') && bound.path !== managed.path)
        || (Object.hasOwn(bound, 'pathKey') && bound.pathKey !== managed.pathKey)
        || (Object.hasOwn(bound, 'gitAdminPath')
          && (bound.gitAdminPath ?? null) !== (managed.gitAdminPath ?? null))
        || typeof bound.capturedAt !== 'string'
        || !bound.capturedAt) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的版本绑定与目标 Worktree 不一致', {
          decisionId: row.id,
          workspaceId: managed.id
        });
    }
    if (expectedVersion !== null && expectedVersion !== bound.version) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 声明的预期版本与决策时冻结版本不一致');
    }
    if (declaredRequestedVersions.some(value => value !== bound.version)) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 对同一目标声明了相互矛盾的预期版本');
    }
    if (resolution.snapshotId !== undefined
        && resolution.snapshotId !== bound.snapshotId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 声明的快照不是决策时冻结的那一份');
    }
    return {
      decision: row,
      resolution,
      expectedVersion,
      binding: bound,
      workspaceIds: resolution.workspaceIds,
      workspaceBindings: cleanupBindings.workspaces
    };
  }

  function assertCleanupTargetDisposable({
    projectId, missionId, decisionId, workspaceId, bound, alreadyCleaned = false
  }) {
    const row = db.prepare(`SELECT * FROM managed_worktrees
      WHERE project_id=? AND mission_id=? AND id=?`).get(
      projectId, missionId, workspaceId
    );
    if (!row) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 已批准的目标当前不存在', {
          decisionId,
          workspaceId
        });
    }
    const target = mapManaged(row);
    if (bound.workspaceId !== target.id
        || bound.projectId !== projectId
        || bound.missionId !== missionId
        || bound.ownerKind !== target.ownerKind
        || (bound.runId ?? null) !== (target.runId ?? null)
        || bound.branch !== target.branch
        || (Object.hasOwn(bound, 'path') && bound.path !== target.path)
        || (Object.hasOwn(bound, 'pathKey') && bound.pathKey !== target.pathKey)
        || (Object.hasOwn(bound, 'gitAdminPath')
          && (bound.gitAdminPath ?? null) !== (target.gitAdminPath ?? null))) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 批准的目标身份已变化，拒绝部分清理', {
          decisionId,
          workspaceId
        });
    }
    if (target.state === 'cleaned' || alreadyCleaned) {
      const cleanupOperationId = target.cleanupOperationId || null;
      const operation = cleanupOperationId
        ? getOperationById(cleanupOperationId) : null;
      if (!operation || operation.kind !== 'cleanup'
          || operation.state !== 'committed'
          || operation.evidence?.receipt?.decisionId !== decisionId) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '批准集合中的目标已由其他决定清理或缺少可核查回执', {
            decisionId,
            workspaceId
          });
      }
      return { managed: target, alreadyCleaned: true };
    }
    if (!['active', 'snapshot_ready', 'failed'].includes(target.state)) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中存在尚未稳定建树或需要人工恢复的目标', {
          decisionId,
          workspaceId,
          state: target.state
        });
    }
    if (!target.runId) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中的目标缺少可核验 Run 归属', {
          decisionId,
          workspaceId
        });
    }
    const run = readRun(projectId, missionId, target.runId);
    if ((bound.attempt ?? null) !== (target.attempt ?? run.attempt ?? null)
        || (bound.generation ?? null) !== (run.lease_generation ?? null)
        || run.worktree_path !== target.path
        || run.branch !== target.branch) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中的 Run、Attempt 或代际已与决策时绑定不一致', {
          decisionId,
          workspaceId
        });
    }
    if (!['completed', 'cancelled', 'failed'].includes(run.state)) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中的目标尚未结束，不能解释为已授权处置', {
          decisionId,
          workspaceId,
          runState: run.state
        });
    }
    const finals = finalSnapshotRows({
      projectId, missionId, runId: run.id,
      attempt: target.attempt ?? run.attempt,
      generation: run.lease_generation
    });
    if (finals.length > 1) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中的目标存在多个最终快照，无法唯一核验', {
          decisionId,
          workspaceId
        });
    }
    const final = finals[0] || null;
    const verifiedFinal = final
      && final.verification_status === 'passed'
      && ['deliverable', 'consumed'].includes(final.delivery_state)
      ? final : null;
    if (run.state === 'completed' && !verifiedFinal) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中的已完成 Run 缺少唯一通过的最终快照', {
          decisionId,
          workspaceId
        });
    }
    if (bound.snapshotId !== null) {
      if (!verifiedFinal
          || bound.snapshotId !== verifiedFinal.id
          || bound.version !== verifiedFinal.head_commit
          || bound.branch !== verifiedFinal.branch
          || bound.snapshotVerificationStatus
            !== verifiedFinal.verification_status
          || bound.snapshotDeliveryState !== verifiedFinal.delivery_state
          || bound.snapshotEvidenceDigest !== verifiedFinal.evidence_digest) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '批准集合中的目标最终快照已不再对应决策时冻结的证据', {
            decisionId,
            workspaceId
          });
      }
    } else {
      if (verifiedFinal) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '目标在清理决策之后出现了新的已验收快照，必须重新批准', {
            decisionId,
            workspaceId
          });
      }
      const currentVersion = run.head_commit ?? target.baseCommit;
      if (bound.version !== currentVersion) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '批准集合中的目标版本已在决策之后变化', {
            decisionId,
            workspaceId
          });
      }
    }
    const activeWork = db.prepare(`SELECT 1 FROM agent_runs
      WHERE project_id=? AND mission_id=?
        AND (id=? OR worktree_path=?)
        AND (lease_owner IS NOT NULL
          OR state NOT IN ('pending','completed','failed','cancelled')
          OR EXISTS (
            SELECT 1 FROM run_dispatches d WHERE d.run_id=agent_runs.id
              AND d.status IN ('claimed','starting','running','uncertain')
          ))
      LIMIT 1`).get(projectId, missionId, target.runId, target.path);
    if (activeWork) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '批准集合中的目标仍关联活动租约、恢复或未结束 Run', {
          decisionId,
          workspaceId
        });
    }
    assertNoIntegrationOccupiesSource(projectId, missionId, target.id);
    return { managed: target, alreadyCleaned: false };
  }

  function assertCleanupCollectionDisposable({
    projectId, missionId, decisionId, workspaceIds, bindings
  }) {
    return workspaceIds.map(workspaceId => assertCleanupTargetDisposable({
      projectId,
      missionId,
      decisionId,
      workspaceId,
      bound: bindings[workspaceId]
    }));
  }

  async function inspectCleanupCollectionIdentity({
    repositoryBinding, workspaceBindings, targets
  }) {
    for (const target of targets) {
      if (target.alreadyCleaned) continue;
      const bound = workspaceBindings[target.managed.id];
      await inspectExistingManaged(target.managed, repositoryBinding, {
        requireClean: true,
        expectedHead: bound.version,
        expectedBranch: bound.branch,
        purpose: 'cleanup-approved-set'
      });
      const ignored = await inspectStatus(target.managed.path, { includeIgnored: true });
      if (!ignored.cleanIncludingIgnored || ignored.truncated) {
        throw managerError('WORKTREE_NOT_CLEAN',
          '批准集合中的目标在清理前仍包含 tracked、untracked 或 ignored 变化', {
            workspaceId: target.managed.id,
            categories: ignored.categories,
            truncated: ignored.truncated
          });
      }
    }
  }

  async function inspectBranchForCleanup(binding, branch) {
    if (!isSafeBranchName(branch)) {
      throw managerError('WORKSPACE_UNSAFE', '待清理 branch 名称无效');
    }
    return observeBranch(gitRuntime, binding, branch);
  }

  function cleanupBranchResultWhenMissing(progress) {
    // After a known rejection the user may have renamed the branch. Its
    // subsequent absence is not proof that our deletion succeeded.
    if (progress?.branchDeleteRejected) return null;
    if (progress?.initialBranchExisted === false) {
      return { deleted: false, alreadyMissing: true };
    }
    // A missing branch is ambiguous while the operation is only at
    // branch_delete_intended: a user may have renamed it after this process
    // exited. Only the recorded result written after the physical delete
    // (or an initial missing observation) is durable proof for a replay.
    if (progress?.stage !== 'branch_removed') return null;
    const recorded = progress.branchResult;
    const deleted = typeof progress.branchResultDeleted === 'boolean'
      ? progress.branchResultDeleted
      : recorded && typeof recorded === 'object' ? recorded.deleted : null;
    const alreadyMissing = typeof progress.branchResultAlreadyMissing === 'boolean'
      ? progress.branchResultAlreadyMissing
      : recorded && typeof recorded === 'object' ? recorded.alreadyMissing : null;
    if (typeof deleted === 'boolean' && typeof alreadyMissing === 'boolean'
        && deleted !== alreadyMissing) {
      return {
        deleted,
        alreadyMissing
      };
    }
    return null;
  }

  function operationLeaseEvidence(operationId, lease) {
    const row = db.prepare(`SELECT state,lease_owner,lease_generation,
        lease_expires_at,evidence_json FROM worktree_operations WHERE id=?`).get(
      operationId
    );
    const now = nowIso(clock);
    if (!row || !['reserved','git_applied'].includes(row.state)
        || row.lease_owner !== lease.owner
        || Number(row.lease_generation) !== Number(lease.generation)
        || !row.lease_expires_at || row.lease_expires_at <= now) {
      throw managerError('WORKTREE_RECOVERY_REQUIRED',
        'Worktree 操作租约、所有者或代际已经失效', { operationId });
    }
    let evidence;
    try { evidence = JSON.parse(row.evidence_json || '{}'); }
    catch { throw managerError('WORKTREE_RECOVERY_REQUIRED',
      'Worktree 操作证据损坏', { operationId }); }
    return evidence;
  }

  function writeCleanupProgress(operationId, lease, progress) {
    return transaction(() => {
      const operation = getOperationById(operationId);
      const binding = getBinding(operation.projectId, operation.missionId);
      requireRepositoryAuthorization({
        projectId: operation.projectId, missionId: operation.missionId,
        repositoryPath: binding?.repositoryRealPath || '',
        action: 'cleanup-workspace-progress'
      });
      const existing = operationLeaseEvidence(operationId, lease);
      const now = nowIso(clock);
      const branchResult = progress?.branchResult;
      const normalizedProgress = branchResult && typeof branchResult === 'object'
        ? {
            ...progress,
            ...(typeof branchResult.deleted === 'boolean'
              ? { branchResultDeleted: branchResult.deleted } : {}),
            ...(typeof branchResult.alreadyMissing === 'boolean'
              ? { branchResultAlreadyMissing: branchResult.alreadyMissing } : {})
          }
        : progress;
      const next = {
        ...existing,
        cleanupProgress: {
          ...normalizedProgress,
          updatedAt: now
        }
      };
      const updated = db.prepare(`UPDATE worktree_operations SET evidence_json=?,
        updated_at=? WHERE id=? AND lease_owner=? AND lease_generation=?
        AND state IN ('reserved','git_applied')`).run(
        canonicalJson(next), now, operationId, lease.owner, lease.generation
      );
      if (updated.changes !== 1) {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          '清理进度提交前操作租约发生变化');
      }
      return next.cleanupProgress;
    });
  }

  function completeCleanupOperation({
    operation, lease, managed, decisionId, receipt, requestId
  }) {
    return transaction(() => {
      const binding = getBinding(managed.projectId, managed.missionId);
      requireRepositoryAuthorization({
        projectId: managed.projectId, missionId: managed.missionId,
        repositoryPath: binding?.repositoryRealPath || '',
        action: 'cleanup-workspace-commit'
      });
      assertCleanupActorAuthorized(managed.projectId, operation.createdBy);
      const evidence = operationLeaseEvidence(operation.id, lease);
      const now = nowIso(clock);
      const updatedManaged = db.prepare(`UPDATE managed_worktrees
        SET state='cleaned',cleanup_operation_id=?,updated_at=?
        WHERE id=? AND state IN ('active','snapshot_ready','preserved','manual')`).run(
        operation.id, now, managed.id
      );
      if (updatedManaged.changes !== 1) {
        const current = db.prepare('SELECT state FROM managed_worktrees WHERE id=?')
          .get(managed.id);
        if (current?.state !== 'cleaned') {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '清理效果已完成，但 Worktree 状态无法原子推进', {
              workspaceId: managed.id, state: current?.state ?? null
            });
        }
      }
      const updatedOperation = db.prepare(`UPDATE worktree_operations
        SET state='committed',evidence_json=?,lease_owner=NULL,
          lease_expires_at=NULL,updated_at=?
        WHERE id=? AND lease_owner=? AND lease_generation=?
          AND state IN ('reserved','git_applied')`).run(
        canonicalJson({
          ...evidence,
          cleanupProgress: {
            ...(evidence.cleanupProgress || {}),
            stage: 'completed'
          },
          receipt
        }), now, operation.id, lease.owner, lease.generation
      );
      if (updatedOperation.changes !== 1) {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          '清理完成提交前操作租约发生变化');
      }
      appendRunEvent({
        id: `wt_clean_${hash(operation.id).slice(0, 32)}`,
        projectId: managed.projectId, missionId: managed.missionId,
        runId: managed.runId, type: 'worktree.cleaned',
        summary: '按显式验收依据安全清理受管 Worktree',
        payload: {
          workspaceId: managed.id,
          decisionId,
          pathRemoved: true,
          branchDeleted: receipt.branchDeleted,
          branchPreserved: receipt.branchPreserved
        },
        requestId
      });
      return receipt;
    });
  }

  function assertNoIntegrationOccupiesSource(projectId, missionId, workspaceId) {
    const operations = db.prepare(`SELECT id,parameters_json FROM worktree_operations
      WHERE project_id=? AND mission_id=?
        AND operation_kind IN ('integration','rollback','recover')
        AND state IN ('reserved','git_applied')
      ORDER BY created_at,id`).all(projectId, missionId);
    for (const operation of operations) {
      let parameters;
      try { parameters = JSON.parse(operation.parameters_json || '{}'); }
      catch { parameters = null; }
      if (!parameters) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '存在无法解析的活动 Integration 占用记录，拒绝清理', {
            operationId: operation.id
          });
      }
      if (Array.isArray(parameters.sourceWorkspaceIds)
          && parameters.sourceWorkspaceIds.includes(workspaceId)) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '目标 Worktree 被活动 Integration 操作占用', {
            operationId: operation.id
          });
      }
    }
    const bindings = db.prepare(`SELECT id,state,evidence_json FROM integration_bindings
      WHERE project_id=? AND mission_id=? AND state <> 'superseded'
      ORDER BY created_at,id`).all(projectId, missionId);
    for (const item of bindings) {
      let evidence;
      try { evidence = JSON.parse(item.evidence_json || '{}'); }
      catch {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '存在无法解析的 Integration 源占用记录，拒绝清理', {
            integrationId: item.id
          });
      }
      if (Array.isArray(evidence.sourceWorkspaceIds)
          && evidence.sourceWorkspaceIds.includes(workspaceId)) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '目标 Worktree 仍登记为 Integration 源引用', {
            integrationId: item.id,
            state: item.state
          });
      }
    }
  }

  function assertCleanupActorAuthorized(projectId, actor) {
    const project = db.prepare('SELECT owner FROM projects WHERE id=?').get(projectId);
    if (!project) {
      throw managerError('PROJECT_NOT_FOUND', '项目不存在', {}, 404);
    }
    if (project.owner === actor) return true;
    const membership = db.prepare(`SELECT role,status FROM memberships
      WHERE project_id=? AND subject_id=?`).get(projectId, actor);
    if (!membership || membership.status !== 'active'
        || !['manager','admin'].includes(membership.role)) {
      throw managerError('PERMISSION_DENIED',
        '只有当前有权管理者可以显式清理 Worktree', {}, 403);
    }
    return true;
  }

  async function cleanupWorkspace({
    projectId, missionId, workspaceId, decisionId, actor, idempotencyKey,
    requestId = null
  }) {
    text(projectId, 'projectId', 256);
    text(missionId, 'missionId', 256);
    text(workspaceId, 'workspaceId', 256);
    text(decisionId, 'decisionId', 256);
    const owner = text(actor, 'actor', 256);
    const key = text(idempotencyKey, 'idempotencyKey', 256);
    await assertMissionRepositoryAuthorized({
      projectId, missionId, action: 'cleanup-workspace'
    });
    assertCleanupActorAuthorized(projectId, owner);
    const managed = getManagedById(workspaceId, projectId, missionId);
    if (!managed) throw managerError('WORKTREE_BINDING_MISSING', 'Worktree 不存在');
    const keyedOperation = getOperationByKey(
      projectId, missionId, null, owner, key
    );
    if (keyedOperation && (
      keyedOperation.kind !== 'cleanup'
      || keyedOperation.parameters?.workspaceId !== workspaceId
      || keyedOperation.parameters?.decisionId !== decisionId
    )) {
      throw managerError('IDEMPOTENCY_KEY_CONFLICT',
        '相同清理命令键已用于其他资源或操作类型', {
          existingKind: keyedOperation.kind
        });
    }
    const {
      resolution, expectedVersion, binding: frozenVersion,
      workspaceIds, workspaceBindings
    } = cleanupDecision({
      projectId, missionId, decisionId, managed
    });
    const deleteBranches = resolution.deleteBranches === true;
    let snapshot = null;
    let run = null;
    if (managed.runId) {
      run = readRun(projectId, missionId, managed.runId);
      if (!['completed','cancelled','failed'].includes(run.state)) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          'Run 尚未结束或仍在等待核实，不能清理 Worktree', {
            runState: run.state
          });
      }
      if (frozenVersion.runId !== run.id
          || frozenVersion.attempt !== managed.attempt
          || frozenVersion.generation !== run.lease_generation) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '清理 Decision 冻结的 Run、Attempt 或代际与当前版本不一致');
      }
      snapshot = authoritativeFinalSnapshot({
        projectId, missionId, runId: run.id,
        attempt: managed.attempt, generation: run.lease_generation
      });
      if (run.state === 'completed') {
        if (!snapshot
            || snapshot.verification_status !== 'passed'
            || !['deliverable', 'consumed'].includes(snapshot.delivery_state)) {
          throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
            '已完成 Run 没有通过验证的唯一最终快照，不能视为已验收版本');
        }
        if (frozenVersion.snapshotId !== snapshot.id
            || frozenVersion.snapshotVerificationStatus !== 'passed'
            || frozenVersion.snapshotEvidenceDigest !== snapshot.evidence_digest
            || frozenVersion.version !== snapshot.head_commit) {
          throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
            '清理 Decision 未在决策时绑定当前通过的最终快照版本');
        }
      } else if (frozenVersion.snapshotId !== null) {
        if (!snapshot
            || frozenVersion.snapshotId !== snapshot.id
            || frozenVersion.version !== snapshot.head_commit
            || frozenVersion.snapshotEvidenceDigest !== snapshot.evidence_digest) {
          throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
            '清理 Decision 冻结的快照已不再对应目标版本');
        }
      } else if (snapshot && snapshot.verification_status === 'passed'
          && ['deliverable', 'consumed'].includes(snapshot.delivery_state)) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '目标在清理决策之后出现了新的已验收快照，必须重新批准');
      }
    }
    const expectedHead = frozenVersion.version;
    if (expectedVersion !== null && expectedHead !== expectedVersion) {
      throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        '清理 Decision 的预期版本与决策时冻结版本不一致');
    }
    const parameters = {
      projectId, missionId, workspaceId, decisionId,
      deleteBranches, planId: managed.planId,
      taskId: managed.taskId, runId: managed.runId,
      integrationId: managed.integrationId,
      attempt: managed.attempt,
      snapshotId: frozenVersion.snapshotId,
      expectedHead,
      expectedBranchOid: deleteBranches ? expectedHead : null
    };
    const requestHash = digestJson({ operation: 'cleanup', parameters });
    if (keyedOperation) {
      if (keyedOperation.kind !== 'cleanup'
          || keyedOperation.parameters?.decisionId !== decisionId
          || keyedOperation.requestHash !== requestHash
          || keyedOperation.createdBy !== owner
          || keyedOperation.runId !== (managed.runId ?? null)
          || (keyedOperation.resourceKey !== null
            && keyedOperation.resourceKey !== `cleanup:${workspaceId}`)) {
        throw managerError('IDEMPOTENCY_KEY_CONFLICT',
          '相同清理命令键已用于其他操作、决策或版本');
      }
      if (keyedOperation.state === 'committed') {
        const receipt = keyedOperation.evidence?.receipt;
        if (!receipt) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '清理已提交但缺少可核查回执');
        }
        return { ...receipt, replayed: true, reused: true };
      }
    }
    if (managed.state === 'cleaned' && managed.cleanupOperationId) {
      const operationRow = getOperationById(managed.cleanupOperationId);
      const existing = operationRow?.evidence?.receipt;
      if (!existing || operationRow.state !== 'committed') {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          'Worktree 已清理但缺少已提交的可核查回执');
      }
      if (operationRow.createdBy !== owner) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          '已清理资源的回执只能由原始操作者按同一请求复用', {
            cleanupOperationId: managed.cleanupOperationId
          });
      }
      if (operationRow.requestHash !== requestHash) {
        throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
          'Worktree 已按另一份决策或版本清理，不能用新请求覆盖历史');
      }
      const receipt = {
        ...existing,
        cleanupOperationId: managed.cleanupOperationId,
        reused: true
      };
      const persisted = commitReusedOperation({
        projectId,
        missionId,
        runId: managed.runId,
        kind: 'cleanup',
        actor: owner,
        idempotencyKey: key,
        requestHash,
        parameters,
        receipt,
        guard: () => {
          assertMissionRepositoryAuthorizationSync({
            projectId, missionId, action: 'cleanup-workspace-reuse-commit'
          });
          assertCleanupActorAuthorized(projectId, owner);
        }
      });
      return {
        ...persisted.receipt,
        cleanupOperationId: managed.cleanupOperationId,
        replayed: persisted.replayed,
        reused: true
      };
    }
    const binding = getBinding(projectId, missionId);
    if (!binding) throw managerError('WORKTREE_BINDING_MISSING',
      'Worktree 缺少 Mission Git 绑定');
    if (!keyedOperation) {
      const approvedTargets = assertCleanupCollectionDisposable({
        projectId,
        missionId,
        decisionId,
        workspaceIds,
        bindings: workspaceBindings
      });
      await inspectCleanupCollectionIdentity({
        repositoryBinding: binding,
        workspaceBindings,
        targets: approvedTargets
      });
    }
    const reserved = reserveOperation({
      projectId, missionId, runId: managed.runId, kind: 'cleanup', actor: owner,
      idempotencyKey: key, requestHash, parameters,
      resourceKey: `cleanup:${workspaceId}`,
      replayBuilder: operation => operation.evidence.receipt,
      guard: () => {
        assertMissionRepositoryAuthorizationSync({
          projectId, missionId, action: 'cleanup-workspace-reserve'
        });
        assertCleanupActorAuthorized(projectId, owner);
        assertNoIntegrationOccupiesSource(
          projectId, missionId, workspaceId
        );
        assertCleanupCollectionDisposable({
          projectId,
          missionId,
          decisionId,
          workspaceIds,
          bindings: workspaceBindings
        });
      }
    });
    if (reserved.replayed) return { ...reserved.receipt, replayed: true };
    const activeCleanup = db.prepare(`SELECT id FROM worktree_operations
      WHERE project_id=? AND mission_id=? AND operation_kind='cleanup'
        AND resource_key=? AND state IN ('reserved','git_applied')
        AND id<>? LIMIT 1`).get(
      projectId, missionId, `cleanup:${workspaceId}`, reserved.operation.id
    );
    if (activeCleanup) throw managerError('WORKTREE_RECOVERY_REQUIRED',
      '该 Worktree 已有进行中的清理操作');
    const operation = reserved.operation;
    const lease = claimOperation(operation.id, `${owner}:${randomUUID()}`);
    let progressed = false;
    let branchDeleteRejected = false;
    const guardPhysicalAction = () => {
      assertMissionRepositoryAuthorizationSync({
        projectId, missionId, action: 'cleanup-workspace-apply'
      });
      assertCleanupActorAuthorized(projectId, owner);
      operationLeaseEvidence(operation.id, lease);
      assertCleanupCollectionDisposable({
        projectId, missionId, decisionId, workspaceIds, bindings: workspaceBindings
      });
    };
    const assertCollectionCurrentForPhysicalAction = async ({
      skipInspectionWorkspaceId = null
    } = {}) => {
      const currentTargets = assertCleanupCollectionDisposable({
        projectId,
        missionId,
        decisionId,
        workspaceIds,
        bindings: workspaceBindings
      });
      await inspectCleanupCollectionIdentity({
        repositoryBinding: binding,
        workspaceBindings,
        targets: currentTargets.filter(target =>
          target.managed.id !== skipInspectionWorkspaceId)
      });
    };
    try {
      await assertCleanupRepository(binding, 'cleanup-workspace-inspect');
      if (!keyedOperation) {
        const recheckedTargets = assertCleanupCollectionDisposable({
          projectId,
          missionId,
          decisionId,
          workspaceIds,
          bindings: workspaceBindings
        });
        await inspectCleanupCollectionIdentity({
          repositoryBinding: binding,
          workspaceBindings,
          targets: recheckedTargets
        });
      }
      const activeWork = db.prepare(`SELECT 1 FROM agent_runs
        WHERE project_id=? AND mission_id=?
          AND (id=? OR worktree_path=?)
          AND (lease_owner IS NOT NULL
            OR state NOT IN ('pending','completed','failed','cancelled')
            OR EXISTS (
              SELECT 1 FROM run_dispatches d WHERE d.run_id=agent_runs.id
                AND d.status IN ('claimed','starting','running','uncertain')
            ))
        LIMIT 1`).get(projectId, missionId, managed.runId, managed.path);
      if (activeWork) throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        'Worktree 仍关联活动租约、恢复或未结束 Run');
      const activeIntegration = db.prepare(`SELECT id FROM integration_bindings
        WHERE workspace_id=? AND state <> 'superseded' LIMIT 1`).get(managed.id);
      if (activeIntegration) throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        'Worktree 仍被活动 Integration 引用');
      const mapping = db.prepare(`SELECT 1 FROM integration_commits c
        JOIN integration_bindings b ON b.id=c.integration_id
        WHERE c.run_id=? AND b.state <> 'superseded' LIMIT 1`).get(managed.runId ?? '');
      if (mapping) throw managerError('WORKTREE_CLEANUP_UNAVAILABLE',
        'Worktree 的 Run 仍被 Integration mapping 引用');
      const existingEvidence = operationLeaseEvidence(operation.id, lease);
      let progress = existingEvidence.cleanupProgress || null;
      if (progress && (
        progress.schemaVersion !== 1
        || progress.workspaceId !== managed.id
        || progress.pathKey !== managed.pathKey
        || progress.branch !== managed.branch
        || progress.expectedHead !== expectedHead
        || progress.deleteBranches !== deleteBranches
      )) {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          '已持久化的清理进度与当前操作参数不一致');
      }
      let claim = await inspectFilesystemClaim({
        ...managed, repository_path: binding.repositoryRealPath
      });
      if (!progress) {
        if (['blocked','rebound','unreadable'].includes(claim.pathState)) {
          await inspectExistingManaged(managed, binding, {
            requireClean: true, expectedHead,
            expectedBranch: managed.branch, purpose: 'cleanup-prestart'
          });
        }
        if (claim.pathState !== 'directory' || !claim.registered) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '清理开始前目录或 Git 登记已不完整，无法证明本次删除所有权');
        }
        await inspectExistingManaged(managed, binding, {
          requireClean: true, expectedHead,
          expectedBranch: managed.branch, purpose: 'cleanup'
        });
        const ignored = await inspectStatus(managed.path, { includeIgnored: true });
        if (!ignored.cleanIncludingIgnored || ignored.truncated) {
          throw managerError('WORKTREE_NOT_CLEAN',
            '清理前确认包含 ignored 文件在内仍不干净，拒绝强删', {
              categories: ignored.categories,
              truncated: ignored.truncated
            });
        }
        const initialBranch = await inspectBranchForCleanup(binding, managed.branch);
        if (initialBranch.oid !== expectedHead) {
          throw managerError('WORKTREE_NOT_CLEAN', '清理目标分支已漂移');
        }
        const branchProof = deleteBranches
          ? await branchContinuity(binding, managed.branch, initialBranch) : null;
        progress = writeCleanupProgress(operation.id, lease, {
          schemaVersion: 1,
          stage: 'initialized',
          workspaceId: managed.id,
          pathKey: managed.pathKey,
          branch: managed.branch,
          expectedHead,
          expectedBranchOid: deleteBranches ? expectedHead : null,
          deleteBranches,
          branchProof,
          initialBranchOid: initialBranch.oid,
          initialBranchExisted: initialBranch.exists
        });
      }

      claim = await inspectFilesystemClaim({
        ...managed, repository_path: binding.repositoryRealPath
      });
      if (claim.pathState === 'directory') {
        if (!['initialized','worktree_remove_intended'].includes(progress.stage)) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '已记录目录删除后同路径目录再次出现，拒绝重复删除');
        }
        await inspectExistingManaged(managed, binding, {
          requireClean: true, expectedHead,
          expectedBranch: managed.branch, purpose: 'cleanup-recheck'
        });
        const ignored = await inspectStatus(managed.path, { includeIgnored: true });
        if (!ignored.cleanIncludingIgnored || ignored.truncated) {
          throw managerError('WORKTREE_NOT_CLEAN',
            '清理前包含 ignored 文件在内仍不干净，拒绝强删');
        }
        await assertCollectionCurrentForPhysicalAction();
        if (deleteBranches) {
          const current = await inspectBranchForCleanup(binding, managed.branch);
          await assertBranchContinuity(binding, managed, progress, current);
        }
        guardPhysicalAction();
        progress = writeCleanupProgress(operation.id, lease, {
          ...progress,
          stage: 'worktree_remove_intended',
          pathState: claim.pathState
        });
        progressed = true;
        await gitRuntime.run(['worktree', 'remove', managed.path], {
          cwd: binding.repositoryRealPath, commandTimeoutMs: 30000
        });
        claim = await inspectFilesystemClaim({
          ...managed, repository_path: binding.repositoryRealPath
        });
        if (claim.pathState !== 'missing' || claim.registered) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '清理后目录或 Git 登记仍存在，现场已保留');
        }
        progress = writeCleanupProgress(operation.id, lease, {
          ...progress,
          stage: 'worktree_removed',
          pathRemoved: true,
          registrationAbsent: true
        });
      } else if (claim.pathState === 'missing') {
        if (claim.registered
            || !['worktree_remove_intended','worktree_removed',
              'branch_delete_intended','branch_removed','branch_preserved']
              .includes(progress.stage)) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '目录已消失但 Git 登记或删除进度不足，不能继续盲删');
        }
        if (progress.stage === 'worktree_remove_intended') {
          progress = writeCleanupProgress(operation.id, lease, {
            ...progress,
            stage: 'worktree_removed',
            pathRemoved: true,
            registrationAbsent: true,
            recoveredAfterInterruption: true
          });
        }
      } else {
        throw managerError('WORKTREE_RECOVERY_REQUIRED',
          '待清理目录被链接、替换或无法读取，现场已保留', {
            pathState: claim.pathState
          });
      }

      const branchBefore = await inspectBranchForCleanup(binding, managed.branch);
      let branchResult;
      if (deleteBranches) {
        if (branchBefore.exists) {
          if (['branch_removed','branch_preserved'].includes(progress.stage)) {
            throw managerError('WORKTREE_RECOVERY_REQUIRED',
              '已处理过的 branch 同名重新出现，保留现场待人工核查');
          }
          if (branchBefore.oid !== expectedHead) {
            throw managerError('WORKTREE_NOT_CLEAN',
              'branch 已指向清理 Decision 接受的版本之外，拒绝删除');
          }
          await assertCollectionCurrentForPhysicalAction({
            skipInspectionWorkspaceId: managed.id
          });
          const branchReady = await inspectBranchForCleanup(
            binding, managed.branch
          );
          if (!branchReady.exists || branchReady.oid !== expectedHead) {
            throw managerError('WORKTREE_RECOVERY_REQUIRED',
              'branch 在删除前复核时消失或指向其他版本', {
                branchState: branchReady.exists ? 'moved' : 'missing'
              });
          }
          await assertBranchContinuity(binding, managed, progress, branchReady);
          progress = writeCleanupProgress(operation.id, lease, {
            ...progress,
            stage: 'branch_delete_intended',
            branchDeleteRejected: false,
            branchOidBeforeDelete: branchBefore.oid
          });
          branchDeleteRejected = true;
          const deleted = await deleteBranchCas(binding, managed, progress, guardPhysicalAction);
          branchDeleteRejected = false;
          const branchAfter = await inspectBranchForCleanup(binding, managed.branch);
          if (branchAfter.exists) {
            throw managerError('WORKTREE_RECOVERY_REQUIRED',
              'branch 删除命令完成但引用仍存在');
          }
          branchResult = {
            deleted: deleted.deleted,
            alreadyMissing: deleted.alreadyMissing
          };
          progress = writeCleanupProgress(operation.id, lease, {
            ...progress,
            stage: 'branch_removed',
            branchRediscoveredAfterInterruption: false,
            branchResult
          });
        } else {
          branchResult = cleanupBranchResultWhenMissing(progress);
          if (!branchResult) {
            throw managerError('WORKTREE_RECOVERY_REQUIRED',
              'branch 缺失但缺少可核验的删除进度');
          }
          progress = writeCleanupProgress(operation.id, lease, {
            ...progress,
            stage: 'branch_removed',
            branchRediscoveredAfterInterruption: false,
            branchResult
          });
        }
      } else {
        if (progress.initialBranchExisted && !branchBefore.exists) {
          throw managerError('WORKTREE_RECOVERY_REQUIRED',
            '要求保留的 branch 已缺失，归属不明');
        }
        if (branchBefore.exists && branchBefore.oid !== expectedHead) {
          throw managerError('WORKTREE_NOT_CLEAN',
            '保留 branch 已前进到清理 Decision 之外，拒绝完成清理');
        }
        branchResult = {
          deleted: false,
          alreadyMissing: !branchBefore.exists
        };
        progress = writeCleanupProgress(operation.id, lease, {
          ...progress,
          stage: 'branch_preserved',
          branchResult
        });
      }
      const receipt = {
        workspaceId: managed.id,
        runId: managed.runId,
        integrationId: managed.integrationId,
        cleanupOperationId: operation.id,
        decisionId,
        pathRemoved: true,
        branchDeleted: branchResult.deleted,
        branchPreserved: !branchResult.deleted && !branchResult.alreadyMissing,
        branchAlreadyMissing: branchResult.alreadyMissing,
        preservedUnrelated: true,
        completedAt: nowIso(clock)
      };
      const completed = completeCleanupOperation({
        operation, lease, managed, decisionId, receipt, requestId
      });
      return { ...completed, replayed: false };
    } catch (error) {
      const currentOperation = getOperationById(operation.id);
      const latestProgress = currentOperation?.evidence?.cleanupProgress || null;
      const externalEffectsPossible = progressed
        || latestProgress?.stage === 'worktree_remove_intended'
        || latestProgress?.stage === 'worktree_removed'
        || latestProgress?.stage === 'branch_delete_intended'
        || latestProgress?.stage === 'branch_removed'
        || latestProgress?.stage === 'branch_preserved'
        || latestProgress?.stage === 'completed';
      const manual = ['WORKTREE_RECOVERY_REQUIRED',
        'WORKTREE_IDENTITY_MISMATCH'].includes(error?.code);
      releaseOperation(operation.id, lease.owner, {
        state: externalEffectsPossible ? 'git_applied'
          : manual ? 'manual' : 'failed',
        errorCode: error?.code || 'WORKTREE_CLEANUP_FAILED',
        errorSummary: error?.message || 'Worktree 清理失败',
        evidence: {
          ...(currentOperation?.evidence || {}),
          ...(branchDeleteRejected && latestProgress ? {
            cleanupProgress: { ...latestProgress, branchDeleteRejected: true }
          } : {}),
          failureCode: error?.code || 'WORKTREE_CLEANUP_FAILED',
          failureSummary: redactSecrets(error?.message || 'Worktree 清理失败').slice(0, 1024)
        },
        nextManagedState: !externalEffectsPossible && manual ? 'manual' : null
      });
      throw error;
    }
  }

  async function recoverOnStartup() {
    const rows = db.prepare(`SELECT * FROM worktree_operations
      WHERE state IN ('reserved','git_applied')
      ORDER BY created_at,id`).all();
    const recovered = [];
    const blocked = [];
    for (const row of rows) {
      const operation = mapOperation(row);
      if (operation.kind === 'preflight_planning' || operation.kind === 'preflight_approval') {
        continue;
      }
      if (row.lease_expires_at && row.lease_expires_at > nowIso(clock)) {
        blocked.push({ operationId: operation.id, reason: 'OPERATION_LEASE_ACTIVE' });
        continue;
      }
      if (operation.kind === 'create_run') {
        const managedRow = db.prepare(`SELECT * FROM managed_worktrees
          WHERE operation_id=?`).get(operation.id);
        if (!managedRow) {
          blocked.push({ operationId: operation.id, reason: 'MANAGED_ROW_MISSING' });
          continue;
        }
        const managed = mapManaged(managedRow);
        const binding = getBinding(operation.projectId, operation.missionId);
        if (!binding) {
          blocked.push({ operationId: operation.id, reason: 'BINDING_MISSING' });
          continue;
        }
        const ownership = await readOwnershipClaim(managed, operation.id);
        if (!ownership.valid) {
          const claim = await inspectFilesystemClaim({
            ...managed, repository_path: binding.repositoryRealPath
          });
          const untouched = claim.pathState === 'missing'
            && !claim.branchExists && !claim.registered;
          transaction(() => {
            const now = nowIso(clock);
            db.prepare(`UPDATE managed_worktrees SET state=?,updated_at=?
              WHERE id=? AND state IN ('reserved','failed','manual')`).run(
              untouched ? 'failed' : 'manual', now, managed.id
            );
            db.prepare(`UPDATE worktree_operations SET state=?,
              error_code=?,error_summary=?,lease_owner=NULL,
              lease_expires_at=NULL,updated_at=? WHERE id=?`).run(
              untouched ? 'failed' : 'manual',
              untouched ? 'RECOVERED_NO_OWNED_EFFECT' : 'OWNERSHIP_CLAIM_MISSING',
              untouched
                ? '目标不存在，但恢复未发现已落盘的外部效果'
                : '目标存在却没有本次操作的先决所有权凭据',
              now, operation.id
            );
          });
          blocked.push({
            operationId: operation.id,
            reason: untouched ? 'RECOVERED_NO_OWNED_EFFECT' : 'OWNERSHIP_CLAIM_MISSING'
          });
          continue;
        }
        try {
          const verified = await verifyCreatedWorktree(managed, binding);
          if (!verified.valid) {
            const claim = await inspectFilesystemClaim({
              ...managed, repository_path: binding.repositoryRealPath
            });
            if (claim.pathState === 'missing' && !claim.branchExists && !claim.registered) {
              transaction(() => {
                const now = nowIso(clock);
                db.prepare(`UPDATE managed_worktrees SET state='failed',updated_at=?
                  WHERE id=? AND state IN ('reserved','failed')`).run(now, managed.id);
                db.prepare(`UPDATE worktree_operations SET state='failed',
                  error_code='RECOVERED_NO_EFFECT',error_summary=?,
                  lease_owner=NULL,lease_expires_at=NULL,updated_at=?
                  WHERE id=? AND state='reserved'`).run(
                  '恢复核验确认创建未产生 Git 或文件系统效果', now, operation.id
                );
              });
              recovered.push({ operationId: operation.id, action: 'marked_failed_no_effect' });
            } else {
              transaction(() => {
                const now = nowIso(clock);
                db.prepare(`UPDATE managed_worktrees SET state='manual',updated_at=?
                  WHERE id=? AND state IN ('reserved','failed','manual')`).run(now, managed.id);
                db.prepare(`UPDATE worktree_operations SET state='manual',
                  error_code='RECOVERY_AMBIGUOUS',error_summary=?,
                  lease_owner=NULL,lease_expires_at=NULL,updated_at=?
                  WHERE id=? AND state IN ('reserved','git_applied','failed','manual')`).run(
                  '恢复发现 Worktree 半成品，需人工核查', now, operation.id
                );
              });
              blocked.push({ operationId: operation.id, reason: 'PARTIAL_WORKTREE' });
            }
            continue;
          }
          const parameters = operation.parameters;
          const run = readRun(operation.projectId, operation.missionId, operation.runId);
          const dispatch = db.prepare('SELECT status FROM run_dispatches WHERE run_id=?')
            .get(operation.runId);
          if (Number(run.version) !== Number(parameters.expectedVersion)
              || run.worktree_path !== null
              || !['pending', 'dispatching'].includes(run.state)
              || (dispatch && dispatch.status !== 'queued')) {
            transaction(() => {
              const now = nowIso(clock);
              db.prepare(`UPDATE managed_worktrees SET state='manual',updated_at=?
                WHERE id=?`).run(now, managed.id);
              db.prepare(`UPDATE worktree_operations SET state='manual',
                error_code='RUN_STATE_CHANGED',error_summary=?,
                lease_owner=NULL,lease_expires_at=NULL,updated_at=?
                WHERE id=?`).run(
                'Git 已创建，但 Run 状态已变化，需人工核查', now, operation.id
              );
            });
            blocked.push({ operationId: operation.id, reason: 'RUN_STATE_CHANGED' });
            continue;
          }
          transaction(() => {
            const now = nowIso(clock);
            const observation = verified.inspected;
            db.prepare(`UPDATE managed_worktrees SET
              directory_dev=?,directory_ino=?,directory_birthtime_ns=?,
              git_admin_path=?,git_admin_dev=?,git_admin_ino=?,git_admin_birthtime_ns=?,
              state='active',updated_at=? WHERE id=? AND state='reserved'`).run(
              observation.identity.dev, observation.identity.ino,
              observation.identity.birthtimeNs, observation.gitAdminPath,
              observation.gitAdminIdentity.dev, observation.gitAdminIdentity.ino,
              observation.gitAdminIdentity.birthtimeNs, now, managed.id
            );
            const updatedRun = db.prepare(`UPDATE agent_runs SET
              worktree_path=?,branch=?,base_commit=?,updated_at=?,version=version+1
              WHERE project_id=? AND mission_id=? AND id=? AND version=?
                AND state IN ('pending','dispatching') AND worktree_path IS NULL
              RETURNING version`).get(
              managed.path, managed.branch, managed.baseCommit, now,
              operation.projectId, operation.missionId, operation.runId,
              parameters.expectedVersion
            );
            if (!updatedRun) throw new Error('Run changed during recovery');
            const receipt = {
              runId: operation.runId, workspaceId: managed.id,
              operationId: operation.id, worktreePath: managed.path,
              branch: managed.branch, baseCommit: managed.baseCommit,
              repositoryBindingId: binding.id, version: updatedRun.version,
              directoryIdentity: observation.identity,
              gitAdminIdentity: observation.gitAdminIdentity,
              evidenceDigest: digestJson({
                workspaceId: managed.id, path: managed.path,
                identity: observation.identity, branch: managed.branch,
                baseCommit: managed.baseCommit, head: observation.head
              })
            };
            db.prepare(`UPDATE worktree_operations SET state='git_applied',
              evidence_json=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
              WHERE id=?`).run(canonicalJson({ receipt }), now, operation.id);
            appendRunEvent({
              projectId: operation.projectId, missionId: operation.missionId,
              runId: operation.runId, type: 'run.worktree_recovered',
              summary: '重开后按完整匹配证据补记 Worktree 创建结果',
              payload: { workspaceId: managed.id, branch: managed.branch,
                baseCommit: managed.baseCommit, evidenceDigest: receipt.evidenceDigest }
            });
            db.prepare(`UPDATE worktree_operations SET state='committed',updated_at=?
              WHERE id=?`).run(now, operation.id);
          });
          recovered.push({ operationId: operation.id, action: 'completed_matching_worktree' });
        } catch (error) {
          blocked.push({
            operationId: operation.id,
            reason: error?.code || 'RECOVERY_FAILED'
          });
        }
      } else if (operation.kind === 'cleanup') {
        const progress = operation.evidence?.cleanupProgress || null;
        const managedRow = progress?.workspaceId
          ? db.prepare('SELECT * FROM managed_worktrees WHERE id=?').get(
            progress.workspaceId
          ) : null;
        const managed = mapManaged(managedRow);
        const binding = managed
          ? getBinding(managed.projectId, managed.missionId) : null;
        if (!managed || !binding || !progress) {
          transaction(() => {
            const now = nowIso(clock);
            db.prepare(`UPDATE worktree_operations SET state='manual',
              error_code='CLEANUP_RECOVERY_PROGRESS_MISSING',
              error_summary=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
              WHERE id=? AND state IN ('reserved','git_applied')`).run(
              '清理中断但缺少可证明的进度证据，转人工核查', now, operation.id
            );
            if (managed) {
              db.prepare(`UPDATE managed_worktrees SET state='manual',updated_at=?
                WHERE id=? AND state IN ('reserved','active','snapshot_ready','preserved','manual')`)
                .run(now, managed.id);
            }
          });
          blocked.push({
            operationId: operation.id,
            reason: !managed ? 'MANAGED_ROW_MISSING'
              : !binding ? 'BINDING_MISSING' : 'CLEANUP_PROGRESS_MISSING'
          });
          continue;
        }
        const leaseOwner = `startup:${randomUUID()}`;
        let lease = null;
        let completionProofVerified = false;
        try {
          await assertCleanupRepository(binding, 'cleanup-workspace-recover');
          assertCleanupActorAuthorized(managed.projectId, operation.createdBy);
          lease = claimOperation(operation.id, leaseOwner);
          const claim = await inspectFilesystemClaim({
            ...managed, repository_path: binding.repositoryRealPath
          });
          const branch = await inspectBranchForCleanup(binding, managed.branch);
          let branchResult = null;
          if (progress.deleteBranches) {
            if (!branch.exists) {
              branchResult = cleanupBranchResultWhenMissing(progress);
            }
          } else if (branch.exists
              && branch.oid === progress.expectedHead) {
            branchResult = { deleted: false, alreadyMissing: false };
          } else if (!branch.exists
              && progress.initialBranchExisted === false) {
            branchResult = { deleted: false, alreadyMissing: true };
          }
          const pathProven = claim.pathState === 'missing'
            && !claim.registered
            && ['worktree_remove_intended','worktree_removed','branch_delete_intended',
              'branch_removed','branch_preserved'].includes(progress.stage);
          if (!pathProven || !branchResult) {
            throw managerError('WORKTREE_RECOVERY_REQUIRED',
              '清理中断现场不足以证明全部外部效果完成', {
                pathState: claim.pathState,
                registered: Boolean(claim.registered),
                branchExists: branch.exists
              });
          }
          const receipt = {
            workspaceId: managed.id,
            runId: managed.runId,
            integrationId: managed.integrationId,
            cleanupOperationId: operation.id,
            decisionId: operation.parameters.decisionId,
            pathRemoved: true,
            branchDeleted: branchResult.deleted,
            branchPreserved: !branchResult.deleted
              && !branchResult.alreadyMissing,
            branchAlreadyMissing: branchResult.alreadyMissing,
            preservedUnrelated: true,
            completedAt: nowIso(clock),
            recoveredOnStartup: true
          };
          completionProofVerified = true;
          completeCleanupOperation({
            operation, lease, managed,
            decisionId: operation.parameters.decisionId,
            receipt, requestId: null
          });
          recovered.push({
            operationId: operation.id,
            action: 'completed_matching_cleanup'
          });
        } catch (error) {
          if (lease) {
            releaseOperation(operation.id, lease.owner, {
              state: completionProofVerified ? 'git_applied' : 'manual',
              evidence: {
                ...(getOperationById(operation.id)?.evidence || {}),
                failureCode: error?.code || 'CLEANUP_RECOVERY_AMBIGUOUS',
                failureSummary: redactSecrets(error?.message || '清理恢复需人工核查')
                  .slice(0, 1024)
              },
              errorCode: error?.code || 'CLEANUP_RECOVERY_AMBIGUOUS',
              errorSummary: error?.message || '清理恢复需人工核查',
              nextManagedState: completionProofVerified ? null : 'manual'
            });
          }
          blocked.push({
            operationId: operation.id,
            reason: error?.code || 'CLEANUP_RECOVERY_AMBIGUOUS'
          });
        }
      }
    }
    return {
      scanned: rows.length,
      recovered,
      blocked,
      recoveredCount: recovered.length,
      blockedCount: blocked.length
    };
  }

  return Object.freeze({
    assertMissionRepositoryAuthorized,
    assertMissionRepositoryAuthorizationSync,
    preflightMission,
    inspectRepository,
    planningGate,
    recordPreflightRejection,
    prepareRunWorkspace,
    recordReadOnlyAccess,
    verifyRunWorkspace,
    inspectRunForRecovery,
    recordRunSnapshot,
    recordSnapshotFailure,
    markSnapshotVerified,
    getSnapshot,
    getFinalSnapshot,
    verifySnapshotFresh,
    assertDeliverableRun,
    cleanupWorkspace,
    recoverOnStartup,
    getBinding,
    getManagedById,
    getManagedByRun,
    getManagedByIntegration,
    listManagedForMission,
    getOperationById,
    getOperationByKey,
    transaction,
    appendRunEvent,
    reserveOperation,
    commitReusedOperation,
    claimOperation,
    releaseOperation,
    inspectStatus,
    inspectExistingManaged,
    readOwnershipClaim,
    ensureOwnershipClaim,
    mapBinding,
    mapManaged,
    mapOperation,
    runtime: gitRuntime
  });
}

export {
  DEFAULT_FORBIDDEN_PATTERNS,
  DEFAULT_SENSITIVE_PATTERNS,
  digestJson as worktreeDigestJson,
  pathKey as worktreePathKey,
  sameIdentity as sameFilesystemIdentity,
  samePath as sameWorktreePath
};
