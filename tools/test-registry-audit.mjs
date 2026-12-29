#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  registeredTests
} from './test-registry.mjs';

const BASELINE_COMMIT = '2cc6da7ebeb103b148ee831f02eb0cc7b32bb8a3';
const baseline = spawnSync(
  'git',
  ['show', `${BASELINE_COMMIT}:tools/test-all.mjs`],
  {
    cwd: process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024
  }
);
if (baseline.status !== 0) {
  console.error(`[registry-audit] cannot read baseline: ${baseline.stderr || baseline.error?.message}`);
  process.exitCode = 1;
} else {
  const extracted = [];
  const pattern = /^\s*\['((?:[^'\\]|\\.)*)',\s*'([^']+)'(?:,\s*(\d+))?\]/gm;
  for (const match of baseline.stdout.matchAll(pattern)) {
    extracted.push({
      name: match[1].replace(/\\'/g, "'"),
      script: match[2],
      timeoutMs: match[3] ? Number(match[3]) : 300000
    });
  }
  const current = registeredTests.filter(item => /^S(?:0[1-9]|[1-3]\d|4[0-2])$/.test(item.id));
  const problems = [];
  if (extracted.length !== 42 || current.length !== 42) {
    problems.push(`expected 42 baseline and 42 current entries, got ${extracted.length} and ${current.length}`);
  }
  for (let index = 0; index < Math.min(extracted.length, current.length); index += 1) {
    const expected = extracted[index];
    const actual = current[index];
    const id = `S${String(index + 1).padStart(2, '0')}`;
    const same = actual.id === id
      && actual.name === expected.name
      && actual.script === expected.script
      && Array.isArray(actual.args) && actual.args.length === 0
      && (actual.cwd === '.' || actual.cwd === undefined)
      && actual.timeoutMs === expected.timeoutMs;
    if (!same) problems.push(`${id} differs from baseline`);
    console.log([
      id,
      same ? 'MATCH' : 'DIFF',
      `timeout_ms=${actual.timeoutMs}`,
      `script=${actual.script}`,
      `name=${actual.name}`
    ].join('\t'));
  }
  const additions = registeredTests
    .filter(item => !current.includes(item))
    .map(item => `${item.id}:${item.name}:${item.script}:${item.timeoutMs}`);
  console.log(`baseline=42 current_original=${current.length} additions=${additions.join(',')}`);
  if (problems.length) {
    for (const problem of problems) console.error(`[registry-audit] ${problem}`);
    process.exitCode = 1;
  }
}
