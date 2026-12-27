import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { highRiskOperations, strictOperations, strictToolNames } from './runtime-definitions.js';
import { createRuntimeError } from './runtime-errors.js';

export function assertWorkspacePermissions(mode, permissionScope) {
  if (mode === 'read_only' && (permissionScope.write.length > 0
      || permissionScope.tools.some(tool => tool === 'write_file' || tool === 'edit_file'))) {
    throw createRuntimeError('PERMISSION_DENIED', '只读 Run 不允许配置可写路径或文件写入工具');
  }
}

function invalidPath(message) {
  return createRuntimeError('PATH_OUTSIDE_WORKSPACE', message);
}

function containsControl(value) {
  return typeof value !== 'string' || !value || value.includes('\0') || !value.isWellFormed()
    || /[\u0000-\u001f\u007f]/u.test(value);
}

export function validateRelativeAgentPath(value, label = 'path') {
  if (containsControl(value) || value.length > 1024 || value.trim() !== value) {
    throw invalidPath(`${label} 不是有效路径`);
  }
  if (value.startsWith('\\\\') || value.startsWith('//') || /^[A-Za-z]:/.test(value)) {
    throw invalidPath(`${label} 不能使用绝对路径、UNC 或盘符路径`);
  }
  const segments = value.replaceAll('\\', '/').split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..'
      || /[. ]$/.test(segment) || /[<>:"|?*]/.test(segment))) {
    throw invalidPath(`${label} 包含穿越、Windows 保留字符或空段`);
  }
  for (const segment of segments) {
    const stem = segment.replace(/\.[^.]*$/, '').toUpperCase();
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
      throw invalidPath(`${label} 包含 Windows 设备名`);
    }
  }
  return segments.join('/');
}

function canonicalForCompare(root, candidate) {
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  return process.platform === 'win32'
    ? { root: normalizedRoot.toLowerCase(), candidate: normalizedCandidate.toLowerCase(), normalizedCandidate }
    : { root: normalizedRoot, candidate: normalizedCandidate, normalizedCandidate };
}

function relativeInside(root, candidate) {
  return path.relative(root, candidate);
}

function assertWithinLexical(root, candidate, label) {
  const compared = canonicalForCompare(root, candidate);
  if (compared.root.startsWith('\\\\') || compared.candidate.startsWith('\\\\')
      || path.parse(compared.root).root.toLowerCase() !== path.parse(compared.candidate).root.toLowerCase()) {
    throw invalidPath(`${label} 跨越盘符或使用 UNC 路径`);
  }
  const rel = relativeInside(compared.root, compared.candidate);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw invalidPath(`${label} 超出绑定工作区`);
  }
  return compared.normalizedCandidate;
}

// Checks lexical containment and every existing ancestor's realpath. This
// closes symlink/Junction escape, including when the target does not exist yet.
export async function resolveContainedPath(rootInput, candidateInput, label = 'path') {
  if (containsControl(rootInput) || containsControl(candidateInput)) throw invalidPath(`${label} 无效`);
  if (!path.isAbsolute(rootInput)) throw invalidPath('工作区根目录必须是绝对路径');
  const rootLexical = path.resolve(rootInput);
  const candidateLexical = path.isAbsolute(candidateInput)
    ? path.resolve(candidateInput)
    : path.resolve(rootLexical, candidateInput);
  assertWithinLexical(rootLexical, candidateLexical, label);
  let rootInfo;
  try {
    rootInfo = await realpath(rootLexical);
    if (!(await stat(rootInfo)).isDirectory()) throw new Error('not directory');
  } catch {
    throw invalidPath('工作区根目录不存在或不是目录');
  }
  let probe = candidateLexical;
  for (;;) {
    try {
      const ancestor = await realpath(probe);
      assertWithinLexical(rootInfo, ancestor, label);
      if (probe !== candidateLexical) {
        const suffix = path.relative(probe, candidateLexical);
        return assertWithinLexical(rootInfo, path.resolve(ancestor, suffix), label);
      }
      return ancestor;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        if (error?.code === 'PATH_OUTSIDE_WORKSPACE') throw error;
        throw invalidPath(`${label} 无法安全解析`);
      }
      const parent = path.dirname(probe);
      if (parent === probe) throw invalidPath(`${label} 无法安全解析`);
      // A dangling link or Junction is not a valid missing target ancestor.
      try {
        const info = await lstat(probe);
        if (info.isSymbolicLink()) throw invalidPath(`${label} 经过失效链接`);
      } catch (linkError) {
        if (linkError?.code === 'PATH_OUTSIDE_WORKSPACE') throw linkError;
        if (linkError?.code !== 'ENOENT') throw invalidPath(`${label} 无法安全解析`);
      }
      probe = parent;
    }
  }
}

function globToRegExp(pattern) {
  let regex = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      regex += '.*';
      index += 1;
    } else if (char === '*') {
      regex += '[^/]*';
    } else if (char === '?') {
      regex += '[^/]';
    } else {
      regex += char.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
    }
  }
  return new RegExp(regex + '$', process.platform === 'win32' ? 'i' : '');
}

export function pathMatchesScopes(relativeInput, scopes) {
  const relative = validateRelativeAgentPath(relativeInput);
  return scopes.some((scope) => {
    const pattern = scope.replaceAll('\\', '/');
    return globToRegExp(pattern).test(relative);
  });
}

export function authorizeFileAccess(permissionScope, mode, relativeInput) {
  const relative = validateRelativeAgentPath(relativeInput);
  const scopes = mode === 'write' ? permissionScope.write : [...permissionScope.read, ...permissionScope.write];
  if (!pathMatchesScopes(relative, scopes)) {
    throw createRuntimeError('PERMISSION_DENIED', `路径不在 ${mode} 授权范围内`, {
      details: { mode, path: relative }
    });
  }
  return relative;
}

export function authorizeTool(permissionScope, tool, action = tool) {
  if (!strictToolNames.includes(tool) || !strictOperations.includes(action)) {
    throw createRuntimeError('PERMISSION_DENIED', '未知工具或操作');
  }
  if (!permissionScope.tools.includes(tool)) {
    throw createRuntimeError('PERMISSION_DENIED', 'Profile 未授权该工具', { details: { tool } });
  }
  if (permissionScope.deny.includes(action)) {
    throw createRuntimeError('PERMISSION_DENIED', 'Profile 已禁止该操作', { details: { action } });
  }
  if (tool === 'network_request') {
    if (permissionScope.network.mode !== 'allowlist') {
      throw createRuntimeError('PERMISSION_DENIED', '网络访问未进入显式主机白名单');
    }
  }
  return true;
}

export function authorizeHighRiskAction(permissionScope, action, trustedGrants = []) {
  if (!strictOperations.includes(action)) {
    throw createRuntimeError('PERMISSION_DENIED', '未知高风险操作');
  }
  if (!highRiskOperations.includes(action)) return true;
  if (permissionScope.deny.includes(action)) {
    throw createRuntimeError('PERMISSION_DENIED', 'Profile 明确禁止该高风险操作', {
      details: { action }
    });
  }
  if (permissionScope.external_side_effects.mode !== 'allowlist'
      || !permissionScope.external_side_effects.allow.includes(action)) {
    throw createRuntimeError('PERMISSION_DENIED', 'Profile 未声明该外部副作用');
  }
  if (!Array.isArray(trustedGrants) || !trustedGrants.some(grant =>
    grant && typeof grant === 'object' && grant.action === action
      && grant.approved === true && typeof grant.decisionId === 'string'
      && grant.decisionId.length > 0)) {
    throw createRuntimeError('HIGH_RISK_ACTION_UNAUTHORIZED', '高风险操作需要独立授权', {
      details: { action }
    });
  }
  return true;
}

// Commands are selected by trusted server registration, never assembled from
// model text. A registration identifies one absolute executable and fixed args.
export function authorizeRegisteredCommand({ permissionScope, commandId, registrations, arguments: args = [] }) {
  authorizeTool(permissionScope, 'run_command', 'execute_command');
  if (typeof commandId !== 'string' || !commandId || commandId.length > 128) {
    throw createRuntimeError('COMMAND_POLICY_DENIED', '命令 ID 无效');
  }
  const registry = registrations instanceof Map ? registrations : new Map(Object.entries(registrations || {}));
  const command = registry.get(commandId);
  if (!command || typeof command.executable !== 'string' || !path.isAbsolute(command.executable)
      || command.shell !== false) {
    throw createRuntimeError('COMMAND_POLICY_DENIED', '命令未在服务端受信注册表中');
  }
  if (!Array.isArray(args) || args.length > 32 || args.some(item =>
    typeof item !== 'string' || item.length > 2048 || item.includes('\0') || !item.isWellFormed())) {
    throw createRuntimeError('COMMAND_POLICY_DENIED', '命令参数无效');
  }
  return {
    executable: command.executable,
    args: [...(command.args || []), ...args],
    cwd: command.cwd || null,
    shell: false
  };
}
