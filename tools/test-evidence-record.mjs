#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { registeredTests } from './test-registry.mjs';
import {
  collectTestEnvironment, digestTestEnvironment
} from './test-environment.mjs';
import {
  createEvidenceRecord, evaluateReuse
} from './test-evidence.mjs';
import { digestRegistry } from './test-runner.mjs';

function option(argv, name) {
  const prefix = `--${name}=`;
  const item = argv.find(value => value.startsWith(prefix));
  return item ? item.slice(prefix.length) : null;
}

function fail(code, message) {
  console.error(`[test-evidence] ${code}: ${message}`);
  process.exitCode = 1;
}

const argv = process.argv.slice(2);
const reportPath = option(argv, 'report');
if (!reportPath) {
  fail('REPORT_REQUIRED', 'usage: node tools/test-evidence-record.mjs --report=<path> [--output=<path>] [--executor=<name>] [--command=<text>] [--reason=<text>]');
} else {
  try {
    const report = JSON.parse(readFileSync(path.resolve(reportPath), 'utf8'));
    const record = createEvidenceRecord(report, {
      executedBy: option(argv, 'executor')
        || process.env.USERNAME || process.env.USER || 'unknown',
      command: option(argv, 'command')
        || `${process.platform === 'win32' ? 'npm.cmd' : 'npm'} test${
          report.argv?.length ? ` -- ${report.argv.join(' ')}` : ''
        }`,
      reason: option(argv, 'reason') || 'final same-version complete regression',
      referenceScope: option(argv, 'scope') || 'full regression and listed dependent checks'
    });
    const current = collectTestEnvironment({ cwd: process.cwd() });
    current.environment_sha256 = digestTestEnvironment(current);
    const reuse = evaluateReuse(record, {
      ...current,
      registry_sha256: digestRegistry(registeredTests),
      execution: {
        mode: report.mode,
        jobs_requested: report.jobs_requested,
        selected_ids: report.scope.selected_ids
      }
    });
    if (!reuse.reusable) {
      fail(
        'CURRENT_STATE_MISMATCH',
        reuse.reasons.map(item => item.code).join(', ')
      );
    } else {
      const output = option(argv, 'output');
      const text = `${JSON.stringify(record, null, 2)}\n`;
      if (output) {
        const target = path.resolve(output);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, text, 'utf8');
        console.log(target);
      } else {
        process.stdout.write(text);
      }
    }
  } catch (error) {
    fail(error.code || 'EVIDENCE_RECORD_FAILED', error.message);
  }
}
