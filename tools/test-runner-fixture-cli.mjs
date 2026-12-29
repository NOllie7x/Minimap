#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { runRegisteredTests, launchTestProcess } from './test-runner.mjs';

const scenario = process.argv[2];
const runnerArgs = process.argv.slice(3);
const script = 'tools/test-runner-fixture-suite.mjs';
const suite = (id, name, mode, options = {}) => ({
  id,
  name,
  script,
  args: options.args || [mode],
  cwd: '.',
  timeoutMs: options.timeoutMs || 5000,
  parallelizable: options.parallelizable || false,
  ...(options.skipReason ? { skipReason: options.skipReason } : {}),
  ...(options.env ? { env: options.env } : {})
});

let manifest;
let launchProcessImpl = launchTestProcess;
let signalRef = {
  value: null,
  listeners: new Set(),
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  },
  set(signal) {
    if (this.value) return;
    this.value = signal;
    for (const listener of this.listeners) listener(signal);
  }
};

if (scenario === 'success') {
  manifest = [
    suite('A', 'First pass', 'pass', { args: ['pass', 'A'] }),
    suite('B', 'Second pass', 'pass', { args: ['pass', 'B'] })
  ];
} else if (scenario === 'exit7') {
  manifest = [
    suite('A', 'First pass', 'pass'),
    suite('B', 'Intentional seven', 'exit7'),
    suite('C', 'Must not run', 'pass')
  ];
} else if (scenario === 'skip-fail') {
  manifest = [
    suite('A', 'Skipped suite', 'pass', { skipReason: 'fixture skip' }),
    suite('B', 'Intentional seven', 'exit7'),
    suite('C', 'Must not run', 'pass')
  ];
} else if (scenario === 'startup-error') {
  manifest = [
    suite('A', 'Startup error', 'pass'),
    suite('B', 'Must not run', 'pass')
  ];
  launchProcessImpl = async (entry, args, cwd, processDir) => {
    if (entry.id === 'A') throw Object.assign(new Error('fixture startup failure'), {
      code: 'FIXTURE_SPAWN_FAILED'
    });
    return await launchTestProcess(entry, args, cwd, processDir);
  };
} else if (scenario === 'signal-exit') {
  manifest = [
    suite('A', 'Synthetic signal result', 'pass'),
    suite('B', 'Must not run', 'pass')
  ];
  launchProcessImpl = async (entry, args, cwd, processDir) => {
    const handle = await launchTestProcess(entry, args, cwd, processDir);
    if (entry.id !== 'A') return handle;
    return {
      ...handle,
      exited: handle.exited.then(() => ({
        code: null,
        signal: 'SIGTERM',
        error: null
      }))
    };
  };
} else if (scenario === 'timeout') {
  manifest = [
    suite('A', 'Timeout with descendants', 'timeout', {
      timeoutMs: 1000
    }),
    suite('B', 'Must not run', 'pass')
  ];
} else if (scenario === 'interrupt') {
  manifest = [
    suite('A', 'Interrupted with descendants', 'interrupt', {
      timeoutMs: 20000
    }),
    suite('B', 'Must not run', 'pass')
  ];
  const timer = setInterval(() => {
    const env = process.env.MINIMAP_FIXTURE_DIR;
    const ready = env ? `${env}/ready.json` : null;
    if (!ready) return;
    try {
      if (existsSync(ready)) {
        clearInterval(timer);
        signalRef.set('SIGTERM');
      }
    } catch { /* fixture poll */ }
  }, 25);
} else if (scenario === 'parallel') {
  manifest = [
    suite('A', 'Parallel A', 'wait', {
      args: ['wait', '220'], parallelizable: true
    }),
    suite('B', 'Parallel B', 'wait', {
      args: ['wait', '220'], parallelizable: true
    }),
    suite('C', 'Exclusive C', 'wait', {
      args: ['wait', '120']
    }),
    suite('D', 'Parallel D', 'wait', {
      args: ['wait', '120'], parallelizable: true
    })
  ];
} else if (scenario === 'parallel-fail') {
  manifest = [
    suite('A', 'Parallel peer to cancel', 'wait', {
      args: ['wait', '10000'], parallelizable: true
    }),
    suite('B', 'Parallel intentional seven', 'exit7', {
      parallelizable: true
    }),
    suite('C', 'Must not dispatch', 'pass', {
      parallelizable: true
    })
  ];
} else if (scenario === 'empty') {
  manifest = [];
} else if (scenario === 'duplicate') {
  manifest = [
    suite('A', 'First', 'pass'),
    suite('A', 'Duplicate', 'pass')
  ];
} else if (scenario === 'missing') {
  manifest = [{
    ...suite('A', 'Missing script', 'pass'),
    script: 'tools/does-not-exist-runner-fixture.mjs'
  }];
} else {
  throw new Error(`unknown fixture runner scenario: ${scenario}`);
}

const outcome = await runRegisteredTests({
  registry: manifest,
  argv: runnerArgs,
  signalRef,
  launchProcessImpl,
  runnerEnvironment: {
    commit: 'a'.repeat(40),
    git: {
      available: true,
      version: 'git fixture 1',
      status_sha256: 'b'.repeat(64),
      dirty_file_count: 0,
      tracked_diff_sha256: 'c'.repeat(64),
      untracked_code_sha256: 'd'.repeat(64),
      untracked_code_file_count: 0,
      collection_error: null
    },
    runtime: {
      node: process.version,
      npm: 'fixture-npm',
      platform: process.platform,
      release: 'fixture-os',
      arch: process.arch,
      cpu_model: 'fixture-cpu',
      cpu_count: 2,
      total_memory_bytes: 1024
    },
    config_sha256: 'e'.repeat(64)
  }
});
process.exitCode = outcome.exit_code;
