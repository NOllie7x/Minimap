import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CODE_PATHS = [
  'tools', 'server', 'web', 'worker', 'mcp',
  'package.json', 'README.md', '.github'
];
const CONFIG_PATHS = [
  'package.json', 'schema.sql', '.github/workflows/ci.yml'
];

function digestBuffer(value) {
  return createHash('sha256').update(value).digest('hex');
}

function gitResult(cwd, args, { buffer = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: buffer ? undefined : 'utf8'
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    error: result.error?.message || null,
    stdout: result.stdout,
    stderr: buffer ? result.stderr?.toString('utf8') || '' : result.stderr || ''
  };
}

function relativeContained(root, target) {
  const relative = path.relative(root, target);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : null;
}

function configDigest(cwd) {
  const digest = createHash('sha256');
  for (const relative of CONFIG_PATHS) {
    const target = path.resolve(cwd, relative);
    digest.update(`${relative}\0`);
    if (existsSync(target)) digest.update(readFileSync(target));
    else digest.update('missing');
  }
  digest.update('package-lock.json\0');
  const lock = path.join(cwd, 'package-lock.json');
  if (existsSync(lock)) digest.update(readFileSync(lock));
  else digest.update('missing');
  return digest.digest('hex');
}

function untrackedCodeDigest(cwd) {
  const listed = gitResult(cwd, [
    'ls-files', '--others', '--exclude-standard', '-z', '--', ...CODE_PATHS
  ], { buffer: true });
  if (!listed.ok) {
    return { sha256: null, file_count: null, error: listed.error || listed.stderr || null };
  }
  const files = listed.stdout.toString('utf8').split('\0').filter(Boolean).sort();
  const digest = createHash('sha256');
  for (const relative of files) {
    const target = path.resolve(cwd, relative);
    if (!relativeContained(cwd, target)) {
      return { sha256: null, file_count: files.length, error: 'unsafe untracked code path' };
    }
    digest.update(`${relative}\0`);
    try {
      digest.update(readFileSync(target));
    } catch (error) {
      digest.update(`unreadable:${error.message}`);
    }
  }
  return { sha256: digest.digest('hex'), file_count: files.length, error: null };
}

function npmVersion() {
  const userAgent = process.env.npm_config_user_agent || '';
  const matched = /\bnpm\/([^\s]+)/.exec(userAgent);
  if (matched?.[1]) return matched[1];
  const executableDirectory = path.dirname(process.execPath);
  const candidates = [
    path.join(executableDirectory, 'node_modules', 'npm', 'package.json'),
    path.resolve(executableDirectory, '..', 'lib', 'node_modules', 'npm', 'package.json')
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (typeof parsed.version === 'string') return parsed.version;
    } catch { /* try the next standard npm layout */ }
  }
  return null;
}

export function digestTestEnvironment(environment) {
  return createHash('sha256').update(JSON.stringify(environment)).digest('hex');
}

export function collectTestEnvironment({ cwd = process.cwd() } = {}) {
  const commit = gitResult(cwd, ['rev-parse', 'HEAD']);
  const status = gitResult(cwd, [
    'status', '--porcelain=v1', '--untracked-files=all', '-z'
  ], { buffer: true });
  const trackedDiff = gitResult(cwd, [
    'diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--'
  ], { buffer: true });
  const gitVersion = gitResult(cwd, ['--version']);
  const untracked = untrackedCodeDigest(cwd);
  const statusBytes = status.ok ? status.stdout : Buffer.from('unavailable');
  const diffBytes = trackedDiff.ok ? trackedDiff.stdout : Buffer.from('unavailable');
  const statusEntries = status.ok
    ? status.stdout.toString('utf8').split('\0').filter(Boolean)
    : [];

  return {
    commit: commit.ok ? commit.stdout.trim() : null,
    git: {
      available: gitVersion.ok,
      version: gitVersion.ok ? gitVersion.stdout.trim() : null,
      status_sha256: digestBuffer(statusBytes),
      dirty_file_count: status.ok ? statusEntries.length : null,
      tracked_diff_sha256: digestBuffer(diffBytes),
      untracked_code_sha256: untracked.sha256,
      untracked_code_file_count: untracked.file_count,
      collection_error: [
        commit.ok ? null : commit.error || commit.stderr,
        status.ok ? null : status.error || status.stderr,
        trackedDiff.ok ? null : trackedDiff.error || trackedDiff.stderr,
        untracked.error
      ].filter(Boolean).join('; ') || null
    },
    runtime: {
      node: process.version,
      npm: npmVersion(),
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      cpu_model: os.cpus()[0]?.model || null,
      cpu_count: os.cpus().length,
      total_memory_bytes: os.totalmem()
    },
    config_sha256: configDigest(cwd)
  };
}
