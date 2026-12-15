#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { createClient } from '../mcp/client.mjs';
import { runWorker } from './runner.mjs';

function usage() {
  console.log(`Minimap worker

  node worker/index.mjs status
  node worker/index.mjs claim [--project PREFIX] [--ticket PREFIX-1] [--workspace PATH] [--branch NAME] [--ttl SECONDS]
  node worker/index.mjs heartbeat TICKET EXPECTED_VERSION [--lease-generation N] [--ttl SECONDS]
  node worker/index.mjs release TICKET EXPECTED_VERSION [--lease-generation N] [--note TEXT]
  node worker/index.mjs run --workspace PATH --executor COMMAND [options]

Environment:
  MINIMAP_URL       default http://127.0.0.1:8765
  MINIMAP_ACTOR     default codex-worker
  MINIMAP_TIMEOUT_MS default 10000`);
}

function parseArgs(argv) {
  const command = argv[0];
  const positional = [];
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) {
      positional.push(item);
      continue;
    }
    const equals = item.indexOf('=');
    const rawKey = equals < 0 ? item.slice(2) : item.slice(2, equals);
    const key = rawKey.replaceAll('-', '_');
    if (equals >= 0) {
      const value = item.slice(equals + 1);
      if (key === 'executor_arg') (options.executor_arg ||= []).push(value);
      else options[key] = value;
      continue;
    }
    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      if (key === 'executor_arg') (options.executor_arg ||= []).push(next);
      else options[key] = next;
      index += 1;
    } else {
      options[key] = true;
    }
  }
  return { command, positional, options };
}

function workspacePath(value) {
  const resolved = path.resolve(String(value || process.cwd()));
  if (!statSync(resolved).isDirectory()) throw new Error(`workspace 不是目录：${resolved}`);
  return resolved;
}

function currentBranch(workspace) {
  try {
    return execFileSync('git', ['branch', '--show-current'], {
      cwd: workspace,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim() || null;
  } catch {
    return null;
  }
}

function integerOption(value, name, fallback, min, max) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
  return number;
}

function numberOption(value, name, fallback, min, max) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(number) || number < min || number > max) throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的数字`);
  return number;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

const args = process.argv.slice(2);
if (!args.length || ['help', '--help', '-h'].includes(args[0])) {
  usage();
  process.exit(0);
}

const { command, positional, options } = parseArgs(args);
const client = createClient({ actor: process.env.MINIMAP_WORKER_ACTOR || process.env.MINIMAP_ACTOR || 'codex-worker' });

try {
  if (command === 'status') {
    print(await client.getJson('/api/v1/leases/mine'));
  } else if (command === 'claim') {
    const workspace = workspacePath(options.workspace);
    const branch = options.branch === undefined ? currentBranch(workspace) : String(options.branch);
    const payload = {
      project: options.project ? String(options.project).toUpperCase() : undefined,
      ticket: options.ticket ? String(options.ticket).toUpperCase() : undefined,
      workspace,
      branch: branch || null,
      ttl_seconds: integerOption(options.ttl, '--ttl', 120, 1, 86400)
    };
    const result = await client.postJson('/api/v1/leases/claim', payload);
    print({ action: 'claim', ...result, command: undefined });
    if (!result.task) process.exitCode = 2;
  } else if (command === 'heartbeat') {
    const ticket = positional[0];
    const expectedVersion = integerOption(positional[1], 'EXPECTED_VERSION', undefined, 1, Number.MAX_SAFE_INTEGER);
    if (!ticket) throw new Error('heartbeat 需要 TICKET');
    const expectedLeaseGeneration = options.lease_generation === undefined
      ? undefined
      : integerOption(options.lease_generation, '--lease-generation', 0, 0, Number.MAX_SAFE_INTEGER);
    const payload = {
      expected_version: expectedVersion,
      ttl_seconds: integerOption(options.ttl, '--ttl', 120, 1, 86400)
    };
    if (expectedLeaseGeneration !== undefined) payload.expected_lease_generation = expectedLeaseGeneration;
    const result = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket.toUpperCase())}/lease/heartbeat`, payload);
    print({ action: 'heartbeat', ...result });
  } else if (command === 'release') {
    const ticket = positional[0];
    const expectedVersion = integerOption(positional[1], 'EXPECTED_VERSION', undefined, 1, Number.MAX_SAFE_INTEGER);
    if (!ticket) throw new Error('release 需要 TICKET');
    const expectedLeaseGeneration = options.lease_generation === undefined
      ? undefined
      : integerOption(options.lease_generation, '--lease-generation', 0, 0, Number.MAX_SAFE_INTEGER);
    const payload = {
      expected_version: expectedVersion,
      note: options.note ? String(options.note) : 'Worker 主动释放租约'
    };
    if (expectedLeaseGeneration !== undefined) payload.expected_lease_generation = expectedLeaseGeneration;
    const result = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket.toUpperCase())}/lease/release`, payload);
    print({ action: 'release', ...result });
  } else if (command === 'run') {
    const workspace = workspacePath(options.workspace);
    const branch = options.branch === undefined ? currentBranch(workspace) : String(options.branch);
    const executor = String(options.executor || process.env.MINIMAP_WORKER_EXECUTOR || '');
    if (!executor) throw new Error('run 需要 --executor 或 MINIMAP_WORKER_EXECUTOR');
    let executorArgs = options.executor_arg || [];
    if (!executorArgs.length && process.env.MINIMAP_WORKER_EXECUTOR_ARGS) {
      executorArgs = JSON.parse(process.env.MINIMAP_WORKER_EXECUTOR_ARGS);
      if (!Array.isArray(executorArgs) || executorArgs.some((item) => typeof item !== 'string')) throw new Error('MINIMAP_WORKER_EXECUTOR_ARGS 必须是字符串 JSON 数组');
    }
    const heartbeatSeconds = numberOption(options.heartbeat_seconds, '--heartbeat-seconds', 20, 0.2, 3600);
    const ttlSeconds = integerOption(options.ttl, '--ttl', 120, 1, 86400);
    if (ttlSeconds <= heartbeatSeconds) throw new Error('--ttl 必须大于 --heartbeat-seconds');
    const result = await runWorker(client, {
      project: options.project ? String(options.project).toUpperCase() : null,
      ticket: options.ticket ? String(options.ticket).toUpperCase() : null,
      workspace,
      branch: branch || null,
      executor,
      executorArgs,
      ttlSeconds,
      heartbeatSeconds,
      taskTimeoutSeconds: numberOption(options.task_timeout, '--task-timeout', 1800, 1, 86400),
      pollSeconds: numberOption(options.poll_seconds, '--poll-seconds', 2, 0.1, 3600),
      maxTasks: integerOption(options.max_tasks, '--max-tasks', 1000000, 1, 1000000),
      once: Boolean(options.once),
      logDir: options.log_dir ? path.resolve(String(options.log_dir)) : undefined
    });
    print({ action: 'worker_exit', ...result });
    if (result.idle) process.exitCode = 2;
    else if (result.result && !result.result.ok) process.exitCode = 1;
  } else {
    usage();
    throw new Error(`未知命令：${command}`);
  }
} catch (error) {
  const payload = typeof error.toJSON === 'function' ? error.toJSON() : { code: 'WORKER_ERROR', message: error.message };
  console.error(JSON.stringify(payload, null, 2));
  process.exitCode = 1;
}
