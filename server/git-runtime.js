import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeError } from './runtime-errors.js';

const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function gitError(code, message, details = {}) {
  return createRuntimeError(code, message, { details });
}

function assertTrustedExecutable(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')
      || !value.isWellFormed()) return null;
  return path.resolve(value);
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function minimalEnvironment(gitExecutable) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || '';
  const gitDirectory = path.dirname(gitExecutable);
  const pathParts = [gitDirectory];
  if (systemRoot) pathParts.push(path.join(systemRoot, 'System32'));
  const nullConfig = process.platform === 'win32' ? 'NUL' : os.devNull;
  return {
    SystemRoot: systemRoot,
    WINDIR: process.env.WINDIR || systemRoot,
    PATH: pathParts.filter(Boolean).join(path.delimiter),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: nullConfig,
    GIT_CONFIG_GLOBAL: nullConfig,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'false',
    GIT_SEQUENCE_EDITOR: 'false',
    GIT_MERGE_AUTOEDIT: 'no',
    GIT_ASKPASS: 'false',
    SSH_ASKPASS: 'false',
    LANG: 'C',
    LC_ALL: 'C'
  };
}

function hardenArgs(gitExecutable) {
  const hooksPath = process.platform === 'win32' ? 'NUL' : os.devNull;
  return [
    '--no-optional-locks',
    '-c', `core.hooksPath=${hooksPath}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'core.pager=cat',
    '-c', 'core.editor=false',
    '-c', 'core.sshCommand=false',
    '-c', 'sequence.editor=false',
    '-c', 'color.ui=false',
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
    '-c', 'rerere.enabled=false',
    '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false',
    '-c', 'push.gpgSign=false',
    '-c', 'credential.helper=',
    '-c', 'protocol.allow=never'
  ];
}

export function createTrustedGitRuntime({
  gitExecutable = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES
} = {}) {
  const safeExecutable = assertTrustedExecutable(gitExecutable);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 120000) {
    throw new Error('Git timeoutMs 必须在 500..120000 之间');
  }
  if (!Number.isSafeInteger(maxOutputBytes)
      || maxOutputBytes < 65536 || maxOutputBytes > 128 * 1024 * 1024) {
    throw new Error('Git maxOutputBytes 必须在 65536..134217728 之间');
  }

  async function run(args, {
    cwd = null, input = null, commandTimeoutMs = timeoutMs,
    maxBytes = maxOutputBytes, allowNonZero = false, extraEnv = null
  } = {}) {
    if (!safeExecutable) {
      throw gitError('GIT_EXECUTABLE_UNAVAILABLE',
        '未配置受信 Git 绝对可执行路径 MINIMAP_GIT_EXECUTABLE');
    }
    if (cwd !== null && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) {
      throw gitError('GIT_COMMAND_INVALID', 'Git 命令 cwd 必须是绝对路径');
    }
    if (!Array.isArray(args) || args.length > 128
        || args.some(arg => typeof arg !== 'string' || arg.includes('\0')
          || arg.length > 8192 || !arg.isWellFormed())) {
      throw gitError('GIT_COMMAND_INVALID', 'Git 固定参数无效');
    }
    if (input !== null && !(typeof input === 'string' || Buffer.isBuffer(input))) {
      throw gitError('GIT_COMMAND_INVALID', 'Git stdin 必须是文本或 Buffer');
    }
    const allowedEnvironment = new Set([
      'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
      'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE'
    ]);
    if (extraEnv !== null && (typeof extraEnv !== 'object' || Array.isArray(extraEnv)
        || Object.entries(extraEnv).some(([key, value]) =>
          !allowedEnvironment.has(key) || typeof value !== 'string'
          || value.includes('\0') || value.length > 512))) {
      throw gitError('GIT_COMMAND_INVALID', 'Git 扩展环境变量不在受信白名单内');
    }
    const started = Date.now();
    const fullArgs = [...hardenArgs(safeExecutable), ...(cwd ? ['-C', cwd] : []), ...args];
    const result = await new Promise((resolve) => {
      let settled = false;
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let truncated = false;
      let timedOut = false;
      let overflow = false;
      let child;
      try {
        child = spawn(safeExecutable, fullArgs, {
          cwd: cwd || path.dirname(safeExecutable),
          env: { ...minimalEnvironment(safeExecutable), ...(extraEnv || {}) },
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        resolve({
          ok: false, code: 'GIT_EXECUTABLE_UNAVAILABLE', stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0), truncated: false, timedOut: false, overflow: false,
          durationMs: Date.now() - started, spawnError: error?.message || 'spawn failed'
        });
        return;
      }
      const finish = (exitCode, signal, spawnError = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const status = timedOut ? 'timed_out'
          : overflow || truncated ? 'truncated'
            : spawnError ? 'spawn_error'
              : exitCode === 0 ? 'passed' : 'failed';
        resolve({
          ok: !timedOut && !overflow && !truncated && !spawnError && exitCode === 0,
          exitCode: Number.isInteger(exitCode) ? exitCode : null,
          signal: signal || null,
          stdout,
          stderr,
          truncated,
          timedOut,
          overflow,
          durationMs: Date.now() - started,
          spawnError
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* process may already be gone */ }
      }, commandTimeoutMs);
      const collect = (target, chunk) => {
        const next = Buffer.concat([target, chunk]);
        if (next.length > maxBytes) {
          overflow = true;
          truncated = true;
          try { child.kill('SIGKILL'); } catch { /* process may already be gone */ }
          return target;
        }
        return next;
      };
      child.stdout.on('data', chunk => { stdout = collect(stdout, chunk); });
      child.stderr.on('data', chunk => { stderr = collect(stderr, chunk); });
      child.on('error', error => {
        finish(null, null, error?.code || error?.message || 'spawn_error');
      });
      child.on('close', (code, signal) => finish(code, signal));
      if (input !== null) child.stdin.end(input);
      else child.stdin.end();
    });
    if (!result.ok && !allowNonZero) {
      const text = result.stderr.toString('utf8');
      const code = result.timedOut ? 'GIT_TIMEOUT'
        : result.truncated || result.overflow ? 'GIT_OUTPUT_LIMIT'
          : result.spawnError ? 'GIT_EXECUTABLE_UNAVAILABLE'
            : /not a git repository/i.test(text) ? 'NOT_GIT_REPOSITORY'
              : /index\.lock|unable to create .*lock|another git process/i.test(text)
                ? 'GIT_LOCKED'
                : 'GIT_COMMAND_FAILED';
      throw gitError(code, `Git 命令失败：${args[0] || 'unknown'}`, {
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stderrDigest: digest(text),
        stderrSummary: text.slice(0, 240)
      });
    }
    return result;
  }

  return Object.freeze({ available: Boolean(safeExecutable), executable: safeExecutable, run });
}

function parseConfigList(buffer) {
  const entries = [];
  for (const record of buffer.toString('utf8').split('\0')) {
    if (!record) continue;
    const separator = record.indexOf('\n');
    const key = separator < 0 ? record : record.slice(0, separator);
    const value = separator < 0 ? '' : record.slice(separator + 1);
    entries.push({ key, value });
  }
  return entries;
}

const DANGEROUS_CONFIG = [
  /^include\.path$/i,
  /^includeif\./i,
  /^core\.fsmonitor$/i,
  /^core\.hookspath$/i,
  /^core\.sshcommand$/i,
  /^core\.alternaterefscommand$/i,
  /^core\.attributesfile$/i,
  /^core\.excludesfile$/i,
  /^sequence\.editor$/i,
  /^diff\.external$/i,
  /^diff\..*\.textconv$/i,
  /^merge\..*\.driver$/i,
  /^credential(?:\.|$)/i,
  /^filter\./i,
  /^gpg(?:\.|$)/i,
  /^submodule\./i,
  /^lfs\./i,
  /^remote\..*\.(?:uploadpack|receivepack|proxy)$/i,
  /^http\.proxy$/i,
  /^http\..*\.proxy$/i
];

export async function inspectLocalGitConfig(runtime, repositoryPath) {
  const listed = await runtime.run([
    'config', '--no-includes', '--local', '--null', '--list'
  ], { cwd: repositoryPath });
  const entries = parseConfigList(listed.stdout);
  const rejected = entries.filter(entry => DANGEROUS_CONFIG.some(pattern =>
    pattern.test(entry.key)));
  if (rejected.length) {
    throw gitError('GIT_CONFIG_UNSAFE',
      '仓库本地配置包含可能启动外部程序或改变对象来源的项', {
        keys: [...new Set(rejected.map(entry => entry.key))].slice(0, 32)
      });
  }
  return entries;
}

export function parsePorcelainV2Status(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const entries = [];
  let truncated = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.startsWith('? ')) {
      entries.push({
        kind: 'untracked', xy: '??', path: token.slice(2), originalPath: null, ignored: false
      });
      continue;
    }
    if (token.startsWith('! ')) {
      entries.push({
        kind: 'ignored', xy: '!!', path: token.slice(2), originalPath: null, ignored: true
      });
      continue;
    }
    const ordinary = /^1 ([^\0]{2}) (.+) ([0-9a-f]+) ([0-9a-f]+) (.+)$/.exec(token);
    if (ordinary) {
      entries.push({
        kind: 'ordinary', xy: ordinary[1], path: ordinary[5],
        originalPath: null, ignored: false
      });
      continue;
    }
    const renamed = /^2 ([^\0]{2}) (.+) ([0-9a-f]+) ([0-9a-f]+) ([RC]\d+) (.+)$/.exec(token);
    if (renamed) {
      const originalPath = tokens[index + 1];
      if (originalPath === undefined) return { malformed: true, entries: [] };
      index += 1;
      entries.push({
        kind: 'renamed', xy: renamed[1], path: renamed[6],
        originalPath, ignored: false
      });
      continue;
    }
    const unmerged = /^u ([^\0]{2}) .+ (.+)$/.exec(token);
    if (unmerged) {
      entries.push({
        kind: 'unmerged', xy: unmerged[1], path: unmerged[2],
        originalPath: null, ignored: false
      });
      continue;
    }
    return { malformed: true, entries: [] };
  }
  if (entries.length > 10000) {
    entries.length = 10000;
    truncated = true;
  }
  const normalized = entries.map(entry => {
    const staged = entry.kind === 'unmerged' ? true
      : entry.kind === 'ordinary' || entry.kind === 'renamed'
        ? entry.xy[0] !== '.' && entry.xy[0] !== ' '
        : false;
    const unstaged = entry.kind === 'unmerged' ? true
      : entry.kind === 'ordinary' || entry.kind === 'renamed'
        ? entry.xy[1] !== '.' && entry.xy[1] !== ' '
        : false;
    return {
      ...entry,
      staged,
      unstaged,
      untracked: entry.kind === 'untracked',
      conflict: entry.kind === 'unmerged'
        || /[U]/.test(entry.xy)
        || (entry.xy[0] !== '.' && entry.xy[1] !== '.' && entry.xy[0] !== entry.xy[1])
    };
  });
  return { malformed: false, entries: normalized, truncated };
}

export function parseNameStatus(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const changes = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const status = tokens[index];
    if (!status) continue;
    if (!/^[ACDMRTUXB][0-9]*$/.test(status)) return { malformed: true, changes: [] };
    const first = tokens[index + 1];
    const second = /^[RC]/.test(status) ? tokens[index + 2] : null;
    if (first === undefined || (/^[RC]/.test(status) && second === undefined)) {
      return { malformed: true, changes: [] };
    }
    if (/^[RC]/.test(status)) index += 2;
    else index += 1;
    changes.push({
      status: status[0],
      score: status.length > 1 ? Number(status.slice(1)) : null,
      path: /^[RC]/.test(status) ? second : first,
      originalPath: /^[RC]/.test(status) ? first : null
    });
  }
  if (changes.length > 10000) return { malformed: false, truncated: true, changes: changes.slice(0, 10000) };
  return { malformed: false, truncated: false, changes };
}

export function parseNumstat(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const files = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(token);
    if (!match) return { malformed: true, files: [] };
    let target = match[3];
    let originalPath = null;
    if (target === '') {
      originalPath = tokens[index + 1];
      target = tokens[index + 2];
      if (originalPath === undefined || target === undefined) {
        return { malformed: true, files: [] };
      }
      index += 2;
    }
    files.push({
      additions: match[1] === '-' ? null : Number(match[1]),
      deletions: match[2] === '-' ? null : Number(match[2]),
      binary: match[1] === '-' || match[2] === '-',
      path: target,
      originalPath
    });
  }
  if (files.length > 10000) return { malformed: false, truncated: true, files: files.slice(0, 10000) };
  return { malformed: false, truncated: false, files };
}

export function parseWorktreeList(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const records = [];
  let current = null;
  for (const token of tokens) {
    if (!token) {
      if (current?.worktree) records.push(current);
      current = null;
      continue;
    }
    const space = token.indexOf(' ');
    const key = space < 0 ? token : token.slice(0, space);
    const value = space < 0 ? '' : token.slice(space + 1);
    if (key === 'worktree') {
      if (current?.worktree) records.push(current);
      current = { worktree: value, head: null, branch: null, detached: false, bare: false };
    } else if (current && key === 'HEAD') current.head = value;
    else if (current && key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (current && key === 'detached') current.detached = true;
    else if (current && key === 'bare') current.bare = true;
  }
  if (current?.worktree) records.push(current);
  return records;
}

export function safeText(buffer, max = 512) {
  return buffer.toString('utf8').replace(/\0/g, '').slice(0, max);
}

export {
  assertTrustedExecutable,
  digest as gitDigest
};
