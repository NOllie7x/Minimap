#!/usr/bin/env node
// Local, deterministic CLI test boundary. It never calls a provider or network.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const scenarioIndex = process.argv.indexOf('--scenario');
const scenario = scenarioIndex >= 0 ? process.argv[scenarioIndex + 1] : 'success';
const credential = process.env.MINIMAP_RUN_CREDENTIAL || null;
const envKeys = Object.keys(process.env).sort();

function emit(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function recordWorkspace() {
  mkdirSync(path.join(process.cwd(), 'src'), { recursive: true });
  writeFileSync(path.join(process.cwd(), 'src', 'fixture-env.json'), JSON.stringify({
    envKeys,
    credentialPresent: credential !== null,
    pathEmpty: process.env.PATH === '',
    homeIsScratch: process.env.HOME === process.env.TEMP
      && process.env.USERPROFILE === process.env.TEMP
      && process.env.APPDATA === process.env.TEMP,
    genericIdentity: process.platform !== 'win32'
      || (process.env.USERNAME === 'minimap-run'
        && process.env.USERDOMAIN === 'minimap'
        && process.env.LOGONSERVER === '\\\\localhost'),
    runId: process.env.MINIMAP_RUN_ID,
    leaseGeneration: process.env.MINIMAP_LEASE_GENERATION
  }, null, 2));
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  recordWorkspace();
  const runId = process.env.MINIMAP_RUN_ID;
  emit({ kind: 'fixture-control', session: `cli-${runId}-${scenario}` });
  if (scenario === 'success') {
    emit({ kind: 'fixture-event', seq: 1, phase: 'progress', label: 'fixture running' });
    writeFileSync(path.join(process.cwd(), 'src', 'fixture-output.txt'), `completed:${input.length}\n`);
    process.exitCode = 0;
    return;
  }
  if (scenario === 'crash') {
    emit({ kind: 'fixture-event', seq: 1, phase: 'progress', label: 'before crash' });
    process.stderr.write('fixture stderr must not be persisted\n');
    process.exitCode = 7;
    return;
  }
  if (scenario === 'duplicate') {
    const item = { kind: 'fixture-event', seq: 1, phase: 'progress', label: 'duplicate receipt' };
    emit(item);
    emit(item);
    return;
  }
  if (scenario === 'malformed') {
    emit({ kind: 'fixture-event', seq: 0, phase: 'malformed', label: 'bad sequence' });
    return;
  }
  if (scenario === 'private') {
    emit({
      kind: 'fixture-event', seq: 1, phase: 'progress', label: 'private payload',
      privateProviderBlob: { raw: 'must-not-enter-business' }
    });
    return;
  }
  if (scenario === 'secret') {
    emit({ kind: 'fixture-event', seq: 1, phase: 'progress', label: `intentional ${credential}` });
    process.stderr.write(`stderr carries ${credential}\n`);
    process.exitCode = 3;
    return;
  }
  if (scenario === 'hang' || scenario === 'cancel') {
    emit({ kind: 'fixture-event', seq: 1, phase: 'progress', label: 'waiting for signal' });
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario === 'output-limit') {
    process.stdout.write('x'.repeat(256 * 1024));
    setInterval(() => {}, 1000);
    return;
  }
  process.exitCode = 2;
});
