import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRuntimeError, classifyRuntimeError } from './runtime-errors.js';
import { spawnWindowsJobProcess } from './windows-job-runner.js';

const OUTPUT_LIMIT = 128 * 1024;
const RECORD_LIMIT = 64 * 1024;
const STDERR_KEEP = 16 * 1024;

function adapterContractError(message) {
  return createRuntimeError('INVALID_ADAPTER_REQUEST', message);
}

function explicitTimeoutStopEvidence(decoded) {
  if (!decoded?.error || typeof decoded.error !== 'object'
      || Array.isArray(decoded.error)
      || !decoded.error.details || typeof decoded.error.details !== 'object'
      || Array.isArray(decoded.error.details)
      || !Object.hasOwn(decoded.error.details, 'stopConfirmed')) {
    return { present:false, confirmed:false };
  }
  return {
    present:true,
    confirmed:decoded.error.details.stopConfirmed === true
  };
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
  const legacy = value.budgetEnforcement === true;
  const supplied = value.budgetCapabilities && typeof value.budgetCapabilities === 'object'
    && !Array.isArray(value.budgetCapabilities) ? value.budgetCapabilities : {};
  const capability = resource => {
    const entry = supplied[resource] && typeof supplied[resource] === 'object'
      && !Array.isArray(supplied[resource]) ? supplied[resource] : {};
    return Object.freeze({
      enforce: typeof entry.enforce === 'boolean'
        ? entry.enforce : (resource === 'tool_calls' ? false : legacy),
      report: typeof entry.report === 'boolean'
        ? entry.report : (resource === 'tool_calls' ? false : legacy),
      observable: typeof entry.observable === 'boolean'
        ? entry.observable : (typeof entry.report === 'boolean' ? entry.report : (resource === 'tool_calls' ? false : legacy)),
      shrinkable: entry.shrinkable !== false
    });
  };
  const budgetCapabilities = Object.freeze({
    version: 'adapter-budget-capabilities-v1',
    tokens: capability('tokens'),
    cost_micros: capability('cost_micros'),
    wall_time_seconds: capability('wall_time_seconds'),
    turns: capability('turns'),
    tool_calls: capability('tool_calls')
  });
  const result = {
    workspaceContainment: value.workspaceContainment === true,
    environmentWhitelist: value.environmentWhitelist === true,
    outputLimit: value.outputLimit === true,
    cancellation: value.cancellation === true,
    commandPolicy: value.commandPolicy === true,
    networkDenial: value.networkDenial === true,
    subagentBounds: value.subagentBounds === true,
    budgetEnforcement: value.budgetEnforcement === true,
    budgetCapabilities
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

async function terminateLegacyProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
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
      let stopCause = null;
      let credential = null;
      let stopProcess = null;
      let stopPromise = null;
      let settlementClosed = false;
      let boundary = null;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      try {
        credential = requiresCredential ? ctx.credential : null;
        const env = childEnvFor(ctx, scratch, credential);
        let exited;
        let targetPid;
        if (process.platform === 'win32') {
          boundary = await spawnWindowsJobProcess({
            executable:resolvedExecutable,
            args:fixedArgs,
            env,
            cwd:ctx.workspacePath,
            directory:scratch
          });
          child = boundary.child;
          exited = boundary.exited;
          targetPid = boundary.pid;
          stopProcess = () => boundary.stop();
          started = true;
        } else {
          child = spawn(resolvedExecutable, fixedArgs, {
            cwd: ctx.workspacePath,
            env,
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: true
          });
          exited = waitForExit(child);
          const spawned = await new Promise((resolve, reject) => {
            child.once('spawn', () => resolve(true));
            child.once('error', reject);
          }).catch((error) => {
            throw classifyRuntimeError(error, 'RUNTIME_CRASHED', [credential]);
          });
          started = spawned === true;
          targetPid = child.pid ?? null;
          stopProcess = async () => ({
            confirmed:await terminateLegacyProcessTree(child),
            result:null,
            timedOut:false
          });
        }
        const requestStop = () => {
          if (!stopPromise) stopPromise = Promise.resolve(stopProcess());
          return stopPromise;
        };
        const abort = () => {
          if (settlementClosed || stopCause !== null) return;
          stopCause = 'cancel';
          requestStop().catch(() => {});
        };
        ctx.signal?.addEventListener('abort', abort, { once: true });
        if (ctx.signal?.aborted) abort();
        const timeoutMs = Math.max(1, Number(ctx.timeoutSeconds) || 300) * 1000;
        const timeout = setTimeout(() => {
          if (settlementClosed || stopCause !== null) return;
          stopCause = 'timeout';
          requestStop().catch(() => {});
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > OUTPUT_LIMIT) {
            if (stopCause === null) {
              stopCause = 'output';
              requestStop().catch(() => {});
            }
            return;
          }
          stdoutChunks.push(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderrBytes += chunk.length;
          if (stderrBytes > STDERR_KEEP) {
            if (stopCause === null) {
              stopCause = 'output';
              requestStop().catch(() => {});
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
          await ctx.onStarted({ runtimeSessionId: null, processId: targetPid });
        } catch (error) {
          const stopped = await requestStop().catch(() => ({
            confirmed:false,result:null,timedOut:false
          }));
          const wrapped = createRuntimeError('START_CONFIRMATION_FAILED', '启动确认写入失败', {
            details: {
              causeCode: error?.code || 'START_CONFIRM_FAILED',
              stopConfirmed: stopped.confirmed === true
            }
          });
          wrapped.started = true;
          wrapped.processStatus = 'unknown';
          throw wrapped;
        }
        const exit = await exited;
        settlementClosed = true;
        clearTimeout(timeout);
        ctx.signal?.removeEventListener('abort', abort);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const parsed = parseCanonicalOutput(stdout, decodeRecord, ctx.runId);
        sessionId = parsed.sessionId;
        const base = {
          runId: ctx.runId,
          runtimeSessionId: sessionId,
          processId: targetPid,
          events: parsed.events,
          usage: null,
          verification: { status: 'pending' }
        };
        if (stopCause !== null) {
          const stopped = await requestStop();
          const confirmed = stopped?.confirmed === true;
          const visibleExitCode = confirmed
            && (process.platform !== 'win32' || stopped?.naturalExit === true)
            ? exit.code : null;
          const visibleExitSignal = confirmed && process.platform !== 'win32'
            ? exit.signal : null;
          const naturalAfterCancel = stopCause === 'cancel'
            && stopped?.naturalExit === true;
          if (stopCause === 'output') {
            return { ...base, processStatus: confirmed ? 'crashed' : 'unknown',
              exitCode:visibleExitCode,exitSignal:visibleExitSignal,
              error: {
                code:'RUNTIME_OUTPUT_LIMIT',
                message:confirmed ? '执行器输出超过上限，已确认停止'
                  : '执行器输出超过上限，但尚未确认整个进程边界停止',
                details:{ limitBytes:OUTPUT_LIMIT,stopConfirmed:confirmed }
              } };
          }
          if (stopCause === 'timeout') {
            return { ...base, processStatus: confirmed ? 'timed_out' : 'unknown',
              exitCode:visibleExitCode,exitSignal:visibleExitSignal,
              error: {
                code:'RUN_TIMEOUT',
                message:confirmed ? '执行器超时，已确认停止'
                  : '执行器超时，但尚未确认整个进程边界停止',
                details:{ timeoutSeconds:ctx.timeoutSeconds,stopConfirmed:confirmed }
              } };
          }
          if (!naturalAfterCancel) {
            return { ...base, processStatus: confirmed ? 'cancelled' : 'unknown',
              exitCode:visibleExitCode,exitSignal:visibleExitSignal,
              error: confirmed ? null : {
                code:'CANCEL_NOT_CONFIRMED',message:'取消请求尚未得到停止确认',
                details:{ stopConfirmed:false }
              } };
          }
          stopCause = null;
        }
        if (process.platform === 'win32' && boundary?.result() !== 'exited-confirmed') {
          return { ...base, processStatus:'unknown',exitCode:null,exitSignal:null,
            error:{ code:'EXECUTION_UNCERTAIN',
              message:'主进程已退出，但受管进程边界未能确认全部后代已停止' } };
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
        if (stopProcess) {
          await Promise.resolve(stopProcess()).catch(() => ({
            confirmed:false,result:null,timedOut:false
          }));
        }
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
      let cause = null;
      const relay = () => {
        if (cause !== null) return;
        cause = 'cancel';
        controller.abort(ctx.signal.reason || 'parent_cancelled');
      };
      ctx.signal?.addEventListener('abort', relay, { once: true });
      const timeout = setTimeout(() => {
        if (cause !== null) return;
        cause = 'timeout';
        controller.abort('timeout');
      }, Math.max(1, Number(ctx.timeoutSeconds) || 300) * 1000);
      const credential = requiresCredential ? ctx.credential : null;
      const makeResult = (decoded = {}, overrides = {}) => {
        const status = decoded.processStatus || (decoded.error ? 'failed' : 'exited');
        return {
          runId: ctx.runId,
          runtimeSessionId: decoded.runtimeSessionId ?? null,
          processId: null,
          processStatus: status === 'failed' ? 'crashed' : status,
          exitCode: null,
          exitSignal: null,
          events: decoded.events ?? [],
          usage: decoded.usage ?? null,
          verification: decoded.verification ?? { status: 'pending' },
          error: decoded.error ?? null,
          ...overrides
        };
      };
      const unconfirmed = (code,details = {}) => {
        const mapped = createRuntimeError(
          code,
          code === 'RUN_TIMEOUT'
            ? 'API 调用超时且未确认停止'
            : 'API 调用尚未确认停止',
          { details:{ abortSent:true,stopConfirmed:false,...details } }
        );
        mapped.started = true;
        mapped.processStatus = 'unknown';
        return mapped;
      };
      try {
        try {
          await ctx.onStarted({ runtimeSessionId: null, processId: null });
        } catch (error) {
          const wrapped = createRuntimeError('START_CONFIRMATION_FAILED', '启动确认写入失败', {
            details: { causeCode: error?.code || 'START_CONFIRM_FAILED' }
          });
          wrapped.started = true;
          wrapped.processStatus = 'unknown';
          throw wrapped;
        }
        if (cause === 'cancel') {
          return makeResult({}, { processStatus:'cancelled', error:null });
        }
        if (cause === 'timeout') {
          return makeResult({}, {
            processStatus:'timed_out',
            error:{ code:'RUN_TIMEOUT',
              message:'API 调用在发出前已超时',
              details:{ timeoutSeconds:ctx.timeoutSeconds,abortSent:true,
                transportSettled:false,stopConfirmed:true,requestStarted:false } }
          });
        }
        const preSendAbort = Symbol('minimap-pre-send-abort');
        const invocation = Promise.resolve().then(() => {
          if (controller.signal.aborted) return preSendAbort;
          return request({
            runId: ctx.runId,
            model: ctx.model,
            reasoningLevel: ctx.reasoningLevel,
            credential,
            signal: controller.signal,
            budget: structuredClone(ctx.budget),
            permission: structuredClone(ctx.permissionScope),
            subagents: ctx.subagents || null
          });
        });
        const observed = invocation.then(
          value => ({ kind:'value',value }),
          error => ({ kind:'error',error })
        );
        let abortTimer = null;
        const abortNotice = new Promise((resolve) => {
          const schedule = () => {
            abortTimer = setTimeout(() => resolve({ kind:'unconfirmed' }),250);
          };
          if (controller.signal.aborted) schedule();
          else controller.signal.addEventListener('abort',schedule,{ once:true });
        });
        const outcome = await Promise.race([observed,abortNotice]);
        if (abortTimer) clearTimeout(abortTimer);
        if (outcome.kind === 'unconfirmed') {
          Promise.resolve(observed).then(async (late) => {
            if (late.kind !== 'value') return;
            try {
              const decodedLate = decode(late.value);
              if (!decodedLate || typeof decodedLate !== 'object' || Array.isArray(decodedLate)) return;
              if (typeof ctx.onLateResult === 'function') {
                await ctx.onLateResult(makeResult(decodedLate));
              }
            } catch { /* the unresolved reservation remains conservative */ }
          }).catch(() => {});
          throw unconfirmed(cause === 'cancel' ? 'CANCEL_NOT_CONFIRMED' : 'RUN_TIMEOUT',{
            transportSettled:false
          });
        }
        if (outcome.kind === 'value' && outcome.value === preSendAbort) {
          if (cause === 'cancel') {
            return makeResult({}, { processStatus:'cancelled', error:null,
              requestStarted:false, stopConfirmed:true });
          }
          return makeResult({}, {
            processStatus:'timed_out',
            error:{ code:'RUN_TIMEOUT', message:'API 调用在发出前已超时',
              details:{ timeoutSeconds:ctx.timeoutSeconds, abortSent:true,
                transportSettled:false, stopConfirmed:true, requestStarted:false } }
          });
        }
        if (outcome.kind === 'error') {
          if (cause === 'cancel') throw unconfirmed('CANCEL_NOT_CONFIRMED',{
            transportSettled:true,transportError:true
          });
          if (cause === 'timeout') throw unconfirmed('RUN_TIMEOUT',{
            transportSettled:true,transportError:true
          });
          const mapped = classifyRuntimeError(outcome.error, 'RUNTIME_CRASHED', [credential]);
          mapped.started = true;
          mapped.processStatus = 'crashed';
          throw mapped;
        }
        let decoded;
        try {
          decoded = decode(outcome.value);
        } catch (error) {
          if (cause === 'cancel') throw unconfirmed('CANCEL_NOT_CONFIRMED',{
            transportSettled:true,decoded:false
          });
          if (cause === 'timeout') throw unconfirmed('RUN_TIMEOUT',{
            transportSettled:true,decoded:false
          });
          throw error;
        }
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw adapterContractError('API 解码器必须返回规范对象');
        }
        if (cause === 'cancel') {
          if (decoded.processStatus === 'cancelled') {
            return makeResult(decoded,{ processStatus:'cancelled',error:decoded.error ?? null });
          }
          throw unconfirmed('CANCEL_NOT_CONFIRMED',{
            transportSettled:true,
            transportStatus:decoded.processStatus ?? null
          });
        }
        if (cause === 'timeout') {
          const stopEvidence = explicitTimeoutStopEvidence(decoded);
          const explicitUnconfirmed = stopEvidence.present && !stopEvidence.confirmed;
          if (!explicitUnconfirmed
              && ['timed_out','failed','crashed'].includes(decoded.processStatus)) {
            return makeResult(decoded,{
              error:{ code:'RUN_TIMEOUT',
                message:'API 调用超时，传输层返回明确失败结束状态',
                details:{ timeoutSeconds:ctx.timeoutSeconds,
                  abortSent:true,transportSettled:true,stopConfirmed:true,
                  transportStatus:decoded.processStatus } }
            });
          }
          return makeResult(decoded,{
            processStatus:'unknown',
            error:{ code:'RUN_TIMEOUT',
              message:explicitUnconfirmed
                ? 'API 调用超时，传输层明确报告尚未确认停止'
                : 'API 调用超时后未提供可信停止证据',
              details:{ timeoutSeconds:ctx.timeoutSeconds,
                abortSent:true,transportSettled:true,stopConfirmed:false,
                transportStatus:decoded.processStatus ?? null } }
          });
        }
        return makeResult(decoded);
      } catch (error) {
        if (error?.code && ['RUN_TIMEOUT','CANCEL_NOT_CONFIRMED',
          'START_CONFIRMATION_FAILED','RUN_CANCELLED'].includes(error.code)) {
          throw error;
        }
        if (cause === 'cancel') {
          throw unconfirmed('CANCEL_NOT_CONFIRMED');
        }
        if (cause === 'timeout') {
          throw unconfirmed('RUN_TIMEOUT');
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
