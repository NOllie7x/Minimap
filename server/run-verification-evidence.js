import { createHash } from 'node:crypto';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { authorizeFileAccess, resolveContainedPath, validateRelativeAgentPath }
  from './security-policy.js';
import { createRuntimeError } from './runtime-errors.js';

const HASH_CHUNK_BYTES = 64 * 1024;
// Artifact registration permits at most 1 GiB per file. Verification streams
// rather than buffering a file, and keeps the aggregate read budget finite.
const MAX_HASH_FILE_BYTES = 1024n * 1024n * 1024n;
const MAX_HASH_TOTAL_BYTES = 1024n * 1024n * 1024n;

function workspaceInvalid(message, reason, details = {}) {
  return createRuntimeError('RUN_VERIFICATION_WORKSPACE_INVALID', message, {
    details: { reason, ...details }
  });
}

function artifactInvalid(message, reason, details = {}) {
  return createRuntimeError('RUN_VERIFICATION_ARTIFACT_MISMATCH', message, {
    details: { reason, ...details }
  });
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
  return pathKey(left) === pathKey(right);
}

function directoryIdentity(info) {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    mode: String(info.mode),
    birthtimeNs: String(info.birthtimeNs)
  };
}

function fileIdentity(info) {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    mode: String(info.mode),
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs)
  };
}

function sameIdentity(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function artifactFields(artifact) {
  return {
    id: artifact.id,
    storageKind: artifact.storageKind ?? artifact.storage_kind,
    storageRef: artifact.storageRef ?? artifact.storage_ref,
    checksum: artifact.checksum,
    sizeBytes: artifact.sizeBytes ?? artifact.size_bytes
  };
}

export async function inspectRunWorkspaceRoot({
  mission, run, worktreePath = null, managedWorkspace = null
}) {
  const invalid = (reason, message) => ({ valid:false, reason, message });
  if (managedWorkspace?.valid === true) {
    const mode = run?.workspaceMode ?? run?.workspace_mode;
    const expected = worktreePath !== null
      ? path.resolve(worktreePath)
      : (mode === 'read_only'
        ? (managedWorkspace.path ?? null)
        : (run?.worktreePath ?? run?.worktree_path));
    if (typeof managedWorkspace.path !== 'string'
        || typeof expected !== 'string'
        || !samePath(managedWorkspace.path, expected)
        || !managedWorkspace.identity) {
      return invalid('RUN_ROOT_REBOUND', '受管工作区证据与 Run 绑定不一致');
    }
    return {
      valid: true,
      path: managedWorkspace.path,
      identity: managedWorkspace.identity,
      managed: true
    };
  }
  const missionRoot = mission?.workspaceRoot ?? mission?.workspace_root;
  if (typeof missionRoot !== 'string' || !path.isAbsolute(missionRoot)) {
    return invalid('MISSION_ROOT_INVALID', 'Mission 缺少可用于证明归属的绝对工作区根');
  }
  const missionRootLexical = path.resolve(missionRoot);
  let missionRootLink;
  try {
    missionRootLink = await lstat(missionRootLexical);
  } catch {
    return invalid('MISSION_ROOT_MISSING', 'Mission 工作区根不存在或不可访问');
  }
  if (missionRootLink.isSymbolicLink()) {
    return invalid('MISSION_ROOT_LINK', 'Mission 工作区根不能通过链接替代');
  }
  let missionRootReal;
  try {
    missionRootReal = await realpath(missionRootLexical);
  } catch {
    return invalid('MISSION_ROOT_UNRESOLVABLE', 'Mission 工作区根无法安全解析');
  }
  if (!samePath(missionRootReal, missionRootLexical)) {
    return invalid('MISSION_ROOT_REBOUND', 'Mission 工作区根的真实身份与绑定路径不一致');
  }

  const workspaceMode = run?.workspaceMode ?? run?.workspace_mode;
  const candidate = worktreePath !== null
    ? worktreePath
    : (workspaceMode === 'read_only'
      ? missionRootLexical
      : (run?.worktreePath ?? run?.worktree_path));
  if (typeof candidate !== 'string' || !candidate) {
    return invalid('RUN_ROOT_INVALID', 'Run 缺少已绑定的工作区路径');
  }
  let rootLexical;
  if (path.isAbsolute(candidate)) {
    rootLexical = path.resolve(candidate);
  } else if (worktreePath !== null) {
    rootLexical = path.resolve(missionRootLexical, candidate);
  } else {
    return invalid('RUN_ROOT_INVALID', 'Run 绑定的工作区路径必须是绝对路径');
  }
  if (workspaceMode !== 'read_only' && samePath(rootLexical, missionRootLexical)) {
    return invalid('RUN_ROOT_SHARED', '可写 Run 不能直接以 Mission 根作为独立工作区');
  }

  let resolvedRoot;
  try {
    resolvedRoot = await resolveContainedPath(
      missionRootLexical, rootLexical, 'verification workspace'
    );
  } catch {
    return invalid('RUN_ROOT_NOT_CONTAINED',
      'Run 工作区不存在、越出 Mission 或无法安全解析');
  }
  if (!samePath(resolvedRoot, rootLexical)) {
    return invalid('RUN_ROOT_REBOUND', 'Run 工作区被链接或替换到其他位置');
  }

  let rootLink;
  try {
    rootLink = await lstat(rootLexical);
  } catch {
    return invalid('RUN_ROOT_MISSING', 'Run 工作区不存在或不可访问');
  }
  if (rootLink.isSymbolicLink()) {
    return invalid('RUN_ROOT_LINK', 'Run 工作区不能通过链接替代');
  }
  let rootInfo;
  try {
    rootInfo = await stat(rootLexical, { bigint: true });
  } catch {
    return invalid('RUN_ROOT_UNREADABLE', 'Run 工作区无法读取身份');
  }
  if (!rootInfo.isDirectory()) {
    return invalid('RUN_ROOT_NOT_DIRECTORY', 'Run 工作区不是目录');
  }
  return {
    valid: true,
    path: rootLexical,
    identity: directoryIdentity(rootInfo)
  };
}

export function sameRunWorkspaceRoot(left, right) {
  return Boolean(left?.valid && right?.valid
    && samePath(left.path, right.path)
    && sameIdentity(left.identity, right.identity));
}

async function observeBoundRoot({ mission, run, managedWorkspace = null }) {
  const observed = await inspectRunWorkspaceRoot({
    mission, run, managedWorkspace
  });
  if (!observed.valid) {
    throw workspaceInvalid(observed.message, observed.reason);
  }
  return {
    path: observed.path,
    identity: observed.identity
  };
}

async function inspectParents(root, segments, artifactId, cache) {
  const parents = [];
  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]);
    const cacheKey = pathKey(current);
    let cached = cache.get(cacheKey);
    if (!cached) {
      let link;
      try {
        link = await lstat(current);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          cached = { state: 'missing' };
        } else {
          throw artifactInvalid('产物父目录无法安全检查', 'PARENT_UNREADABLE', {
            artifactId
          });
        }
      }
      if (!cached) {
        if (link.isSymbolicLink()) {
          throw artifactInvalid('产物路径不能经过链接或 Junction', 'PARENT_LINK', {
            artifactId
          });
        }
        let info;
        try {
          info = await stat(current, { bigint: true });
        } catch {
          throw artifactInvalid('产物父目录身份无法读取', 'PARENT_UNREADABLE', {
            artifactId
          });
        }
        if (!info.isDirectory()) {
          throw artifactInvalid('产物父路径被非目录替代', 'PARENT_NOT_DIRECTORY', {
            artifactId
          });
        }
        cached = {
          state: 'directory',
          relative: segments.slice(0, index + 1).join('/'),
          identity: directoryIdentity(info)
        };
      }
      cache.set(cacheKey, cached);
    }
    if (cached.state !== 'directory') {
      parents.push({ relative: segments.slice(0, index + 1).join('/'), state: 'missing' });
      break;
    }
    parents.push(cached);
  }
  return parents;
}

async function digestFile(file, allowedBytes) {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch {
    throw artifactInvalid('产物文件无法安全打开', 'FILE_UNREADABLE');
  }
  try {
    let opened;
    try {
      opened = await handle.stat({ bigint: true });
    } catch {
      throw artifactInvalid('产物文件身份无法读取', 'FILE_UNREADABLE');
    }
    if (!opened.isFile()) {
      throw artifactInvalid('产物路径必须是普通文件', 'NOT_REGULAR_FILE');
    }
    if (opened.size > allowedBytes) return null;

    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let offset = 0;
    let total = 0n;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, HASH_CHUNK_BYTES, offset);
      if (bytesRead === 0) break;
      total += BigInt(bytesRead);
      if (total > allowedBytes) return null;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    let after;
    try {
      after = await handle.stat({ bigint: true });
    } catch {
      throw artifactInvalid('产物文件身份无法复核', 'FILE_UNREADABLE');
    }
    if (!sameIdentity(fileIdentity(opened), fileIdentity(after))) {
      throw artifactInvalid('产物在校验基线读取期间发生变化', 'FILE_CHANGED_DURING_INSPECTION');
    }
    return {
      digest: hash.digest('hex'),
      identity: fileIdentity(after)
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function observeArtifact({
  root, artifact, permissionScope, budget, directoryCache
}) {
  const fields = artifactFields(artifact);
  if (fields.storageKind === 'opaque_ref') {
    if (typeof fields.storageRef !== 'string' || !fields.storageRef) {
      throw artifactInvalid('不透明产物引用无效', 'INVALID_OPAQUE_REFERENCE', {
        artifactId: fields.id ?? null
      });
    }
    return {
      artifactId: fields.id,
      storageKind: 'opaque_ref',
      storageRef: fields.storageRef,
      state: 'opaque'
    };
  }
  if (fields.storageKind !== 'relative_path') {
    throw artifactInvalid('产物存储类型不受支持', 'UNKNOWN_STORAGE_KIND', {
      artifactId: fields.id ?? null
    });
  }

  let relative;
  try {
    relative = validateRelativeAgentPath(fields.storageRef, 'artifact.storageRef');
  } catch {
    throw artifactInvalid('产物引用不是可证明的受管相对路径', 'INVALID_STORAGE_REF', {
      artifactId: fields.id ?? null
    });
  }
  try {
    authorizeFileAccess(permissionScope, 'write', relative);
  } catch {
    throw artifactInvalid('产物路径超出当前 Workstream 收窄后的写范围', 'OUTSIDE_BOUND_SCOPE', {
      artifactId: fields.id ?? null,
      storageRef: relative
    });
  }

  const targetLexical = path.resolve(root.path, ...relative.split('/'));
  let resolved;
  try {
    resolved = await resolveContainedPath(root.path, relative, 'verification artifact');
  } catch {
    throw artifactInvalid('产物路径不存在、越出工作区或经过失效链接',
      'PATH_NOT_CONTAINED', {
        artifactId: fields.id ?? null, storageRef: relative
      });
  }
  if (!samePath(resolved, targetLexical)) {
    throw artifactInvalid('产物路径被链接或 Junction 指向其他位置',
      'PATH_REDIRECTED', {
        artifactId: fields.id ?? null, storageRef: relative
      });
  }
  const segments = relative.split('/');
  const parents = await inspectParents(root.path, segments, fields.id, directoryCache);

  let targetInfo;
  try {
    targetInfo = await lstat(targetLexical);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        artifactId: fields.id,
        storageKind: 'relative_path',
        storageRef: relative,
        state: 'missing',
        parents,
        identity: null,
        digest: null,
        resourceLimited: false
      };
    }
    throw artifactInvalid('产物路径无法安全检查', 'PATH_UNREADABLE', {
      artifactId: fields.id ?? null, storageRef: relative
    });
  }
  if (targetInfo.isSymbolicLink()) {
    throw artifactInvalid('产物文件不能是符号链接', 'FILE_LINK', {
      artifactId: fields.id ?? null, storageRef: relative
    });
  }
  let openedInfo;
  try {
    openedInfo = await stat(targetLexical, { bigint: true });
  } catch {
    throw artifactInvalid('产物文件身份无法读取', 'FILE_UNREADABLE', {
      artifactId: fields.id ?? null, storageRef: relative
    });
  }
  if (!openedInfo.isFile()) {
    throw artifactInvalid('产物路径被目录或其他非普通文件替代', 'NOT_REGULAR_FILE', {
      artifactId: fields.id ?? null, storageRef: relative
    });
  }

  const allowed = openedInfo.size <= budget.remaining
    && openedInfo.size <= MAX_HASH_FILE_BYTES
    ? budget.remaining
    : -1n;
  let digestResult = null;
  if (allowed >= 0n) {
    digestResult = await digestFile(targetLexical, allowed);
    if (digestResult) {
      if (!sameIdentity(fileIdentity(openedInfo), digestResult.identity)) {
        throw artifactInvalid('产物在打开前后被替换',
          'FILE_CHANGED_DURING_INSPECTION', {
            artifactId: fields.id ?? null, storageRef: relative
          });
      }
      budget.remaining -= BigInt(digestResult.identity.size);
    }
  }
  return {
    artifactId: fields.id,
    storageKind: 'relative_path',
    storageRef: relative,
    state: 'present',
    parents,
    identity: digestResult?.identity ?? fileIdentity(openedInfo),
    digest: digestResult?.digest ?? null,
    resourceLimited: digestResult === null
  };
}

async function captureVerificationFiles({
  mission, run, artifacts, permissionScope, managedWorkspace = null
}) {
  const root = await observeBoundRoot({ mission, run, managedWorkspace });
  const budget = { remaining: MAX_HASH_TOTAL_BYTES };
  const directoryCache = new Map();
  const sorted = [...artifacts].sort((left, right) =>
    String(left.id).localeCompare(String(right.id)));
  const observations = [];
  for (const artifact of sorted) {
    observations.push(await observeArtifact({
      root, artifact, permissionScope, budget, directoryCache
    }));
  }
  return {
    root,
    artifacts: observations
  };
}

function sameObservation(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertPassingArtifacts(artifacts, observations) {
  const byId = new Map(observations.map(item => [item.artifactId, item]));
  for (const artifact of artifacts) {
    const fields = artifactFields(artifact);
    if (fields.storageKind === 'opaque_ref') continue;
    const observed = byId.get(fields.id);
    if (!observed
        || observed.state !== 'present'
        || observed.resourceLimited
        || observed.digest === null
        || observed.digest !== fields.checksum
        || observed.identity.size !== String(fields.sizeBytes)) {
      throw artifactInvalid('拟通过的产物在验证后缺少匹配的实际文件内容',
        'PASSED_CONTENT_MISMATCH', {
          artifactId: fields.id ?? null,
          storageRef: observed?.storageRef ?? fields.storageRef ?? null
        });
    }
    if (observed.parents.some(parent => parent.state !== 'directory')
        || observed.parents.some(parent => !parent.identity)) {
      throw artifactInvalid('拟通过的产物父目录身份不完整',
        'PASSED_PARENT_MISSING', {
          artifactId: fields.id ?? null,
          storageRef: observed.storageRef
        });
    }
  }
}

export async function prepareVerificationWorkspace({
  mission, run, artifacts, permissionScope, managedWorkspace = null
}) {
  const baseline = await captureVerificationFiles({
    mission, run, artifacts, permissionScope, managedWorkspace
  });
  return {
    workspacePath: baseline.root.path,
    baseline
  };
}

export async function reconfirmPassedVerificationWorkspace({
  baseline, mission, run, artifacts, permissionScope, managedWorkspace = null
}) {
  const current = await captureVerificationFiles({
    mission, run, artifacts, permissionScope, managedWorkspace
  });
  if (!sameIdentity(baseline.root.identity, current.root.identity)) {
    throw workspaceInvalid('验证回调期间工作区目录身份发生变化',
      'WORKSPACE_IDENTITY_CHANGED');
  }
  if (baseline.artifacts.length !== current.artifacts.length) {
    throw artifactInvalid('验证回调期间产物集合发生变化',
      'ARTIFACT_SET_CHANGED');
  }
  for (let index = 0; index < baseline.artifacts.length; index += 1) {
    const before = baseline.artifacts[index];
    const after = current.artifacts[index];
    if (!sameObservation(before, after)) {
      throw artifactInvalid('验证回调期间产物路径、文件身份或内容摘要发生变化',
        'FILE_EVIDENCE_CHANGED', {
          artifactId: before.artifactId ?? null,
          storageRef: before.storageRef ?? null
        });
    }
  }
  assertPassingArtifacts(artifacts, current.artifacts);
}
