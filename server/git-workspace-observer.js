import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { canonicalJson } from './mission-domain.js';

const execFileAsync = promisify(execFile);
const MAX_FILES = 256;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function safeChild(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 2048
      || relative.includes('\0') || path.isAbsolute(relative)) return null;
  const normalized = relative.replaceAll('\\','/');
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) return null;
  const rootPath = path.resolve(root);
  const candidate = path.resolve(rootPath, ...normalized.split('/'));
  const rel = path.relative(rootPath,candidate);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return candidate;
}

function parsePorcelain(buffer) {
  const entries = [];
  const parts = buffer.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    const item = parts[index];
    if (!item) continue;
    if (item.length < 4 || item[2] !== ' ') {
      return { malformed: true, entries: [] };
    }
    const status = item.slice(0,2);
    const file = item.slice(3);
    entries.push({ status, path:file });
    if (/[RC]/.test(status)) index += 1;
    if (entries.length > MAX_FILES) return { truncated:true, entries };
  }
  return { truncated:false, entries };
}

export function createGitWorkspaceObserver({
  gitExecutable = null, timeoutMs = 5000, maxFiles = MAX_FILES
}) {
  async function run(workspace, args) {
    if (typeof gitExecutable !== 'string' || !path.isAbsolute(gitExecutable)) {
      throw Object.assign(new Error('未配置受信绝对 Git 路径'), {
        code:'GIT_EXECUTABLE_UNAVAILABLE'
      });
    }
    const env = {
      SystemRoot:process.env.SystemRoot,
      WINDIR:process.env.WINDIR || process.env.SystemRoot,
      PATH:`${path.dirname(gitExecutable)}${path.delimiter}${process.env.SystemRoot || ''}`,
      GIT_CONFIG_NOSYSTEM:'1',
      GIT_CONFIG_GLOBAL:process.platform === 'win32' ? 'NUL' : os.devNull,
      GIT_TERMINAL_PROMPT:'0',
      GIT_OPTIONAL_LOCKS:'0',
      LANG:'C',
      LC_ALL:'C'
    };
    try {
      const result = await execFileAsync(gitExecutable,[
        '--no-optional-locks','-c','core.fsmonitor=false','-c','core.untrackedCache=false',
        '-C',workspace,...args
      ],{
        cwd:workspace,env,shell:false,windowsHide:true,timeout:timeoutMs,
        maxBuffer:2 * 1024 * 1024,encoding:'utf8'
      });
      return { ok:true, stdout:result.stdout, stderr:result.stderr };
    } catch (error) {
      const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
      return {
        ok:false,
        code:error?.code === 'ENOENT' ? 'GIT_EXECUTABLE_UNAVAILABLE'
          : error?.killed ? 'GIT_TIMEOUT'
            : /not a git repository/i.test(stderr) ? 'NOT_GIT_WORKTREE'
              : 'GIT_INSPECTION_FAILED',
        message:error?.message || 'git failed',
        stderr
      };
    }
  }

  async function inspect(input) {
    const workspaceInput = input?.workspacePath;
    if (typeof workspaceInput !== 'string' || !path.isAbsolute(workspaceInput)) {
      return {
        available:false, accepted:false, clean:false, reason:'WORKSPACE_UNAVAILABLE',
        snapshotDigest:null
      };
    }
    let workspace;
    try {
      workspace = await realpath(workspaceInput);
      if (!(await lstat(workspace)).isDirectory()) throw new Error('not directory');
    } catch {
      return {
        available:false, accepted:false, clean:false, reason:'WORKSPACE_UNAVAILABLE',
        snapshotDigest:null
      };
    }
    const inside = await run(workspace,['rev-parse','--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return {
        available:true, accepted:false, clean:false, reason:inside.code || 'NOT_GIT_WORKTREE',
        snapshotDigest:null,branch:null,headCommit:null,baseCommitPresent:false
      };
    }
    const topResult = await run(workspace,['rev-parse','--show-toplevel']);
    let top = null;
    try { top = topResult.ok ? await realpath(topResult.stdout.trim()) : null; }
    catch { top = null; }
    const normalized = value => process.platform === 'win32'
      ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (!top || normalized(top) !== normalized(workspace)) {
      return {
        available:true, accepted:false, clean:false, reason:'WORKSPACE_NOT_REPOSITORY_ROOT',
        snapshotDigest:null,branch:null,headCommit:null,baseCommitPresent:false
      };
    }
    if (input.baseCommit && !/^[a-f0-9]{7,64}$/i.test(input.baseCommit)) {
      return {
        available:true, accepted:false, clean:false, reason:'INVALID_BASE_COMMIT',
        snapshotDigest:null
      };
    }
    const [branchResult,headResult,statusResult] = await Promise.all([
      run(workspace,['branch','--show-current']),
      run(workspace,['rev-parse','HEAD']),
      run(workspace,['status','--porcelain=v1','-z','--untracked-files=all'])
    ]);
    if (!branchResult.ok || !headResult.ok || !statusResult.ok) {
      return {
        available:true, accepted:false, clean:false, reason:'GIT_INSPECTION_FAILED',
        snapshotDigest:null
      };
    }
    const branch = branchResult.stdout.trim() || null;
    const headCommit = headResult.stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(headCommit)) {
      return {
        available:true, accepted:false, clean:false, reason:'INVALID_HEAD',
        snapshotDigest:null
      };
    }
    let baseCommitPresent = null;
    if (input.baseCommit) {
      const baseResult = await run(workspace,['cat-file','-e',`${input.baseCommit}^{commit}`]);
      baseCommitPresent = baseResult.ok;
    }
    const parsed = parsePorcelain(statusResult.stdout);
    if (parsed.malformed) {
      return {
        available:true, accepted:false, clean:false, reason:'MALFORMED_GIT_STATUS',
        snapshotDigest:null
      };
    }
    if (parsed.entries.length > maxFiles) {
      parsed.truncated = true;
    }
    const files = [];
    for (const entry of parsed.entries.slice(0,maxFiles)) {
      const candidate = safeChild(workspace,entry.path);
      let contentDigest = null;
      let fileAvailable = false;
      if (candidate) {
        try {
          const resolved = await realpath(candidate);
          const rootReal = await realpath(workspace);
          const rel = path.relative(rootReal,resolved);
          if (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)) {
            const info = await lstat(resolved);
            if (info.isFile() && info.size <= MAX_FILE_BYTES) {
              contentDigest = digest(await readFile(resolved));
              fileAvailable = true;
            }
          }
        } catch {
          // Deleted tracked files remain observable through status; no content digest.
        }
      }
      files.push({
        path:entry.path,
        status:entry.status,
        contentDigest,
        fileAvailable
      });
    }
    files.sort((left,right) => left.path.localeCompare(right.path));
    const summary = {
      branch,
      headCommit,
      baseCommitPresent,
      modifiedCount:files.filter(file => file.status !== '??').length,
      untrackedCount:files.filter(file => file.status === '??').length,
      truncated:parsed.truncated,
      files
    };
    const snapshotDigest = digest(canonicalJson(summary));
    const branchDrift = typeof input.expectedBranch === 'string'
      ? branch !== input.expectedBranch : null;
    const headDrift = typeof input.expectedHead === 'string'
      ? headCommit !== input.expectedHead : null;
    const baseCommitMissing = baseCommitPresent === false;
    return {
      available:true,
      accepted:!parsed.truncated && branchDrift !== true && headDrift !== true
        && !baseCommitMissing,
      clean:files.length === 0,
      reason:parsed.truncated ? 'FILE_LIMIT_EXCEEDED'
        : branchDrift === true ? 'BRANCH_DRIFT'
          : headDrift === true ? 'HEAD_DRIFT'
            : baseCommitMissing ? 'BASE_COMMIT_MISSING' : null,
      branch,
      headCommit,
      baseCommitPresent,
      branchDrift,
      headDrift,
      modifiedCount:summary.modifiedCount,
      untrackedCount:summary.untrackedCount,
      truncated:parsed.truncated,
      files,
      snapshotDigest
    };
  }

  return Object.freeze({ inspect });
}
