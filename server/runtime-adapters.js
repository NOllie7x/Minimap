import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRuntimeError, classifyRuntimeError } from './runtime-errors.js';

const OUTPUT_LIMIT = 128 * 1024;
const RECORD_LIMIT = 64 * 1024;
const STDERR_KEEP = 16 * 1024;

function adapterContractError(message) {
  return createRuntimeError('INVALID_ADAPTER_REQUEST', message);
}

function validateStringArray(value, label, maxItems = 64) {
  if (!Array.isArray(value) || value.length > maxItems || value.some(item =>
    typeof item !== 'string' || !item || item.length > 2048 || item.includes('\0') || !item.isWellFormed())) {
    throw adapterContractError(`${label} 必须是受控字符串数组`);
  }
  return [...value];
}

function validateIdentity(identity, executorType) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    throw adapterContractError('Adapter 必须声明受信身份');
  }
  const fields = ['provider', 'executorType', 'runtime', 'version', 'model', 'platform'];
  for (const field of fields) {
    const value = identity[field];
    if (field === 'model' || field === 'platform') {
      if (value !== null && (typeof value !== 'string' || !value || value.length > 256)) {
        throw adapterContractError(`Adapter identity.${field} 无效`);
      }
    } else if (typeof value !== 'string' || !value || value.length > 256) {
      throw adapterContractError(`Adapter identity.${field} 无效`);
    }
  }
  if (identity.executorType !== executorType) throw adapterContractError('Adapter executorType 与接口类型不一致');
  if (executorType === 'cli' && identity.platform === null) {
    throw adapterContractError('CLI Adapter 必须绑定平台');
  }
  if (executorType === 'api' && identity.platform !== null) {
    throw adapterContractError('API Adapter 的 platform 必须为 null');
  }
  return Object.freeze({ ...identity });
}

function normalizeEnforcement(value = {}) {
  const result = {
    workspaceContainment: value.workspaceContainment === true,
    environmentWhitelist: value.environmentWhitelist === true,
    outputLimit: value.outputLimit === true,
    cancellation: value.cancellation === true,
    commandPolicy: value.commandPolicy === true,
    networkDenial: value.networkDenial === true,
    subagentBounds: value.subagentBounds === true,
    budgetEnforcement: value.budgetEnforcement === true
  };
  return Object.freeze(result);
}

function childEnvFor(ctx, scratch, credential) {
  const env = {
    MINIMAP_PROTOCOL: 'adapter-v1',
    MINIMAP_RUN_ID: ctx.runId,
    MINIMAP_PROJECT_ID: ctx.projectId,
    MINIMAP_MISSION_ID: ctx.missionId,
    MINIMAP_WORKSPACE: ctx.workspacePath,
    MINIMAP_LEASE_GENERATION: String(ctx.generation),
    PATH: '',
    HOME: scratch,
    USERPROFILE: scratch,
    APPDATA: scratch,
    XDG_CONFIG_HOME: scratch,
    XDG_CACHE_HOME: scratch,
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch
  };
  if (process.platform === 'win32') {
    const volumeRoot = path.parse(scratch).root;
    env.SystemRoot = process.env.SystemRoot;
    env.WINDIR = process.env.WINDIR || process.env.SystemRoot;
    env.LOCALAPPDATA = scratch;
    env.HOMEDRIVE = volumeRoot.replace(/[\\/]$/, '');
    env.HOMEPATH = scratch.slice(volumeRoot.length - 1);
    env.SYSTEMDRIVE = volumeRoot.replace(/[\\/]$/, '');
    env.USERNAME = 'minimap-run';
    env.USERDOMAIN = 'minimap';
    env.LOGONSERVER = '\\\\localhost';
  }
  if (credential !== null && credential !== undefined) env.MINIMAP_RUN_CREDENTIAL = credential;
  return env;
}

function waitForExit(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once('error', error => finish({ code: null, signal: null, error }));
    child.once('exit', (code, signal) => finish({ code, signal, error: null }));
  });
}

async function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR;
    const taskkill = systemRoot && path.join(systemRoot, 'System32', 'taskkill.exe');
    if (taskkill && existsSync(taskkill)) {
      await new Promise((resolve) => {
        const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
          env: { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: tmpdir(), TMP: tmpdir() },
          timeout: 1500
        });
        killer.once('exit', resolve);
        killer.once('error', resolve);
      });
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* Exit state remains authoritative. */ }
        await Promise.race([
          waitForExit(child),
          new Promise(resolve => setTimeout(resolve, 2000))
        ]);
      }
      return child.exitCode !== null || child.signalCode !== null;
    }
  }
  try { child.kill('SIGKILL'); } catch { /* The exit event remains authoritative. */ }
  await Promise.race([
    waitForExit(child),
    new Promise(resolve => setTimeout(resolve, 2000))
  ]);
  return child.exitCode !== null || child.signalCode !== null;
}

function parseCanonicalOutput(stdout, decodeRecord, runId) {
  if (typeof decodeRecord !== 'function') return { sessionId: null, events: [] };
  const events = [];
  let sessionId = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let raw;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const decoded = decodeRecord(raw);
    if (!decoded || typeof decoded !== 'object') continue;
    if (decoded.kind === 'control') {
      if (decoded.sessionId === null || (typeof decoded.sessionId === 'string' && decoded.sessionId.length <= 512)) {
        sessionId = decoded.sessionId;
      }
    } else if (decoded.kind === 'event') {
      // The trusted decoder has already mapped provider records. Any invalid
      // canonical shape is passed to the boundary so it can fail closed rather
      // than silently dropping an event.
      events.push(decoded.event);
    }
  }
  return { sessionId, events };
}

export function createCliAdapter({
  identity,
  executable,
  args = [],
  decodeRecord = null,
  requiresCredential = false,
  requiredTools = [],
  enforcement = {}
}) {
  const trustedIdentity = validateIdentity(identity, 'cli');
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) {
    throw adapterContractError('CLI Adapter 需要受信可执行文件的绝对路径');
  }
  let resolvedExecutable;
  try {
    resolvedExecutable = realpathSyncSafe(executable);
    if (!statSync(resolvedExecutable).isFile()) throw new Error('not file');
  } catch {
    throw adapterContractError('CLI Adapter 可执行文件不存在或不可信');
  }
  const fixedArgs = validateStringArray(args, 'adapter.args');
  const tools = validateStringArray(requiredTools, 'adapter.requiredTools');
  const controls = normalizeEnforcement({
    environmentWhitelist: true,
    outputLimit: true,
    cancellation: true,
    ...enforcement
  });
  return Object.freeze({
    kind: 'cli',
    identity: trustedIdentity,
    requiresCredential: Boolean(requiresCredential),
    requiredTools: tools,
    enforcement: controls,
    async execute(ctx) {
      if (ctx.signal?.aborted) {
        throw createRuntimeError('RUN_CANCELLED', '启动前已收到取消请求');
      }
      const scratch = await mkdtemp(path.join(tmpdir(), 'minimap-adapter-'));
      let child;
      let started = false;
      let sessionId = null;
      let timedOut = false;
      let cancelled = false;
      let outputExceeded = false;
      let credential = null;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutLine = '';
      const output = [];
      try {
        credential = requiresCredential ? ctx.credential : null;
        const env = childEnvFor(ctx, scratch, credential);
        child = spawn(resolvedExecutable, fixedArgs, {
          cwd: ctx.workspacePath,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32'
        });
        const exited = waitForExit(child);
        const spawned = await new Promise((resolve, reject) => {
          child.once('spawn', () => resolve(true));
          child.once('error', reject);
        }).catch((error) => {
          throw classifyRuntimeError(error, 'RUNTIME_CRASHED', [credential]);
        });
        started = spawned === true;
        const abort = () => {
          if (cancelled || child.exitCode !== null) return;
          cancelled = true;
          terminateProcessTree(child).catch(() => {});
        };
        ctx.signal?.addEventListener('abort', abort, { once: true });
        const timeoutMs = Math.max(1, Number(ctx.timeoutSeconds) || 300) * 1000;
        const timeout = setTimeout(() => {
          if (child.exitCode !== null) return;
          timedOut = true;
          terminateProcessTree(child).catch(() => {});
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > OUTPUT_LIMIT) {
            if (!outputExceeded) {
              outputExceeded = true;
              terminateProcessTree(child).catch(() => {});
            }
            return;
          }
          stdoutChunks.push(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderrBytes += chunk.length;
          if (stderrBytes > STDERR_KEEP) {
            if (!outputExceeded) {
              outputExceeded = true;
              terminateProcessTree(child).catch(() => {});
            }
            return;
          }
          stderrChunks.push(chunk);
        });
        const input = JSON.stringify({
          protocol: 'minimap-adapter-v1',
          runId: ctx.runId,
          missionId: ctx.missionId,
          projectId: ctx.projectId,
          workspaceMode: ctx.workspaceMode,
          timeoutSeconds: ctx.timeoutSeconds
        });
        if (inputBufferBytes(input) <= 64 * 1024) child.stdin.end(input);
        else child.stdin.end();

        try {
          await ctx.onStarted({ runtimeSessionId: null, processId: child.pid ?? null });
        } catch (error) {
          await terminateProcessTree(child);
          const wrapped = createRuntimeError('START_CONFIRMATION_FAILED', '启动确认写入失败', {
            details: { causeCode: error?.code || 'START_CONFIRM_FAILED' }
          });
          wrapped.started = true;
          wrapped.processStatus = 'unknown';
          throw wrapped;
        }
        const exit = await exited;
        clearTimeout(timeout);
        ctx.signal?.removeEventListener('abort', abort);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const parsed = parseCanonicalOutput(stdout, decodeRecord, ctx.runId);
        sessionId = parsed.sessionId;
        const base = {
          runId: ctx.runId,
          runtimeSessionId: sessionId,
          processId: child.pid ?? null,
          events: parsed.events,
          usage: null,
          verification: { status: 'pending' }
        };
        if (outputExceeded) {
          return { ...base, processStatus: 'crashed', exitCode: exit.code,
            exitSignal: exit.signal, error: {
              code: 'RUNTIME_OUTPUT_LIMIT', message: '执行器输出超过上限，已停止',
              details: { limitBytes: OUTPUT_LIMIT }
            } };
        }
        if (timedOut) {
          return { ...base, processStatus: 'timed_out', exitCode: exit.code,
            exitSignal: exit.signal, error: {
              code: 'RUN_TIMEOUT', message: '执行器超时，已请求停止',
              details: { timeoutSeconds: ctx.timeoutSeconds }
            } };
        }
        if (cancelled || ctx.signal?.aborted) {
          const stopped = child.exitCode !== null || child.signalCode !== null;
          return { ...base, processStatus: stopped ? 'cancelled' : 'unknown',
            exitCode: exit.code, exitSignal: exit.signal,
            error: stopped ? null : {
              code: 'CANCEL_NOT_CONFIRMED', message: '取消请求尚未得到停止确认'
            } };
        }
        if (exit.error) {
          const code = classifyRuntimeError(exit.error, 'RUNTIME_CRASHED', [credential]);
          return { ...base, processStatus: 'crashed', error: {
            code: code.code, message: code.message, retryable: code.retryable, details: code.details
          } };
        }
        if (exit.code !== 0) {
          return { ...base, processStatus: 'crashed', exitCode: exit.code,
            exitSignal: exit.signal, error: {
              code: 'RUNTIME_CRASHED', message: '执行器异常退出', retryable: false,
              details: { exitCode: exit.code }
            } };
        }
        return { ...base, processStatus: 'exited', exitCode: 0, exitSignal: null, error: null };
      } catch (error) {
        if (child && (child.exitCode === null && child.signalCode === null)) await terminateProcessTree(child);
        if (!started && !error.started) {
          error.started = false;
          error.processStatus = error.processStatus || 'failed_to_start';
        }
        throw error;
      } finally {
        credential = null;
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    }
  });
}

function inputBufferBytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function realpathSyncSafe(value) {
  // realpath is synchronous here only during trusted adapter construction.
  // It resolves links once so later process launches cannot be redirected.
  return realpathSync(value);
}

export function createApiAdapter({
  identity,
  request,
  decode,
  requiresCredential = true,
  requiredTools = [],
  enforcement = {}
}) {
  const trustedIdentity = validateIdentity(identity, 'api');
  if (typeof request !== 'function' || typeof decode !== 'function') {
    throw adapterContractError('API Adapter 需要受信传输函数和私有响应解码器');
  }
  const tools = validateStringArray(requiredTools, 'adapter.requiredTools');
  const controls = normalizeEnforcement({
    environmentWhitelist: true,
    outputLimit: true,
    cancellation: true,
    ...enforcement
  });
  return Object.freeze({
    kind: 'api',
    identity: trustedIdentity,
    requiresCredential: Boolean(requiresCredential),
    requiredTools: tools,
    enforcement: controls,
    async execute(ctx) {
      if (ctx.signal?.aborted) throw createRuntimeError('RUN_CANCELLED', '调用前已收到取消请求');
      const controller = new AbortController();
      const relay = () => controller.abort(ctx.signal.reason || 'parent_cancelled');
      ctx.signal?.addEventListener('abort', relay, { once: true });
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort('timeout');
      }, Math.max(1, Number(ctx.timeoutSeconds) || 300) * 1000);
      const credential = requiresCredential ? ctx.credential : null;
      try {
        let started = false;
        await ctx.onStarted({ runtimeSessionId: null, processId: null });
        started = true;
        const invocation = Promise.resolve().then(() => request({
          runId: ctx.runId,
          model: ctx.model,
          reasoningLevel: ctx.reasoningLevel,
          credential,
          signal: controller.signal,
          budget: structuredClone(ctx.budget),
          permission: structuredClone(ctx.permissionScope),
          subagents: ctx.subagents || null
        }));
        const ABORT_UNCONFIRMED = Symbol('abort-unconfirmed');
        let abortTimer = null;
        const abortNotice = new Promise((resolve) => {
          controller.signal.addEventListener('abort', () => {
            abortTimer = setTimeout(() => resolve(ABORT_UNCONFIRMED), 250);
          }, { once: true });
        });
        const raw = await Promise.race([invocation, abortNotice]);
        if (abortTimer) clearTimeout(abortTimer);
        if (raw === ABORT_UNCONFIRMED) {
          throw createRuntimeError(ctx.signal?.aborted ? 'CANCEL_NOT_CONFIRMED' : 'RUN_TIMEOUT',
            ctx.signal?.aborted ? 'API 调用尚未确认停止' : 'API 调用超时且未确认停止');
        }
        const decoded = decode(raw);
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw adapterContractError('API 解码器必须返回规范对象');
        }
        const result = {
          runId: ctx.runId,
          runtimeSessionId: decoded.runtimeSessionId ?? null,
          processId: null,
          processStatus: decoded.processStatus || (decoded.error ? 'failed' : 'exited'),
          exitCode: null,
          exitSignal: null,
          events: decoded.events ?? [],
          usage: decoded.usage ?? null,
          verification: decoded.verification ?? { status: 'pending' },
          error: decoded.error ?? null
        };
        if (ctx.signal?.aborted && result.processStatus !== 'cancelled') {
          result.processStatus = 'unknown';
          result.error = { code: 'CANCEL_NOT_CONFIRMED', message: 'API 调用尚未确认取消' };
        }
        return result;
      } catch (error) {
        if (ctx.signal?.aborted) {
          const mapped = createRuntimeError('CANCEL_NOT_CONFIRMED', 'API 调用尚未确认停止');
          mapped.started = true;
          mapped.processStatus = 'unknown';
          throw mapped;
        }
        if (timedOut) {
          const mapped = createRuntimeError('RUN_TIMEOUT', 'API 调用超时');
          mapped.started = true;
          mapped.processStatus = 'timed_out';
          throw mapped;
        }
        const mapped = classifyRuntimeError(error, 'RUNTIME_CRASHED', [credential]);
        mapped.started = true;
        mapped.processStatus = 'crashed';
        throw mapped;
      } finally {
        clearTimeout(timeout);
        ctx.signal?.removeEventListener('abort', relay);
      }
    }
  });
}

export function adapterIdentityKey(identity) {
  return JSON.stringify([identity.provider, identity.executorType, identity.runtime,
    identity.version, identity.model, identity.platform]);
}
