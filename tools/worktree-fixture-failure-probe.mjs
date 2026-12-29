#!/usr/bin/env node
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  createWorktreeFixture, gitRun
} from './worktree-test-fixture.mjs';

const started = process.hrtime.bigint();
const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;
const expectFailure = process.argv.includes('--fail');
const label = process.env.MINIMAP_TEST_TEMPLATE_CACHE === '0' ? 'off' : 'on';
const fixtures = [];
let failure = null;
let readyMs = null;
let exitCode = 0;

try {
  for (let index = 1; index <= 3; index += 1) {
    const setup = await createWorktreeFixture({
      name: `failure-probe-${label}-${index}`
    });
    fixtures.push(setup);
    if (index === 3) {
      readyMs = elapsedMs();
      if (expectFailure) {
        const head = gitRun(
          setup.gitExecutable,
          ['rev-parse', 'HEAD'],
          path.join(setup.root, 'repo')
        ).stdout.trim();
        assert.equal(
          head,
          '0'.repeat(40),
          'intentional failure at the same post-preparation position'
        );
      }
    } else {
      await setup.cleanup();
      fixtures.pop();
    }
  }
} catch (error) {
  failure = {
    code: error?.code || null,
    message: error?.message || String(error),
    elapsed_ms: Math.round(elapsedMs() * 1000) / 1000
  };
  exitCode = 1;
} finally {
  for (const setup of fixtures) {
    try { await setup.cleanup(); } catch { /* fixture-owned temp root */ }
  }
}

console.log(JSON.stringify({
  template_cache: label,
  fixtures_before_probe: 3,
  third_fixture_ready_ms: readyMs === null ? null : Math.round(readyMs * 1000) / 1000,
  first_failure: failure,
  exit_code: exitCode
}));
process.exitCode = exitCode;
