import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { capabilityNames, createRuntimeMatrix } from '../server/runtime-capabilities.js';
import { runtimeMatrix } from '../server/runtime-catalog.js';
import { createRepository } from '../server/repository.js';
import { seed, open, now, scope } from './execution-fixture.mjs';
import { probeCodex } from './probe-codex.mjs';

const invalid = { code: 'INVALID_RUNTIME_CAPABILITY' };
const identity = { provider: 'demo', executorType: 'api', runtime: 'fixture', version: '1.0' };
const documentation = { url: 'https://example.test/docs', status: 'supported', at: now };
const probe = { check: 'fixture', level: 'behavior', status: 'supported', at: now };
const positive = { documentation, probe };
const negative = { documentation: { ...documentation, status: 'unsupported' }, probe: { ...probe, status: 'unsupported' } };
const claims = {
  native_subagents: negative, supports_resume: positive, supports_mcp: { documentation },
  supports_interrupt: { probe }, streaming: { documentation, probe: negative.probe },
  usage_reporting: { documentation, probe: { ...probe, level: 'interface' } }
};
const row = { identity, claims };
const matrix = createRuntimeMatrix([row, { identity: { ...identity, model: 'specific' }, claims: { supports_resume: negative } }]);
const generic = matrix.resolve(identity);
assert.deepEqual(Object.keys(generic.features), capabilityNames);
assert.equal(generic.features.supports_resume.status, 'supported');
assert.equal(generic.features.native_subagents.status, 'unsupported');
for (const [name, expected] of Object.entries({
  supports_mcp: 'unverified', supports_interrupt: 'unconfirmed_reference', streaming: 'conflict',
  usage_reporting: 'interface_only', context_isolation: 'no_evidence'
})) {
  assert.equal(generic.features[name].status, 'unknown');
  assert.equal(generic.features[name].reason, expected);
}
assert.equal(matrix.resolve({ ...identity, model: 'specific' }).features.supports_resume.status, 'unsupported');
assert.equal(matrix.resolve({ ...identity, model: 'specific' }).features.native_subagents.status, 'unknown');
assert.equal(matrix.resolve({ ...identity, model: 'model-with-subagents' }).features.native_subagents.status, 'unsupported');
for (const field of ['provider', 'executorType', 'runtime', 'version', 'platform']) {
  const miss = matrix.resolve({ ...identity, [field]: 'different' });
  assert.equal(miss.revision, null);
  assert.ok(Object.values(miss.features).every(f => f.status === 'unknown'));
}
assert.throws(() => createRuntimeMatrix([row, row]), invalid);
for (const bad of [{}, { version: '' }, { version: ' 1' }, { provider: 'a\0b' }, { model: 3 }, { wrong: 1 }]) {
  assert.throws(() => matrix.resolve(Object.keys(bad).length ? { ...identity, ...bad } : bad), invalid);
}
for (const bad of [
  { typo: positive }, { supports_resume: true }, { supports_resume: { status: 'supported' } },
  { supports_resume: { probe: { ...probe, level: 'self-report' } } },
  { supports_resume: { probe: { ...probe, status: true } } },
  { supports_resume: { documentation: { ...documentation, at: 'today' } } },
  { supports_resume: { documentation: { ...documentation, url: 'https://key@example.test/docs' } } },
  { supports_resume: { documentation: { ...documentation, url: 'https://example.test/?secret=1' } } }
]) assert.throws(() => createRuntimeMatrix([{ identity, claims: bad }]), invalid);
generic.features.supports_resume.status = 'unknown';
assert.equal(matrix.resolve(identity).features.supports_resume.status, 'supported');
const reversed = Object.fromEntries(Object.entries(claims).reverse());
assert.equal(createRuntimeMatrix([{ identity, claims: reversed }]).resolve(identity).revision, generic.revision);
const revised = createRuntimeMatrix([{ identity, claims: { ...claims, supports_resume: negative } }]);
assert.notEqual(revised.resolve(identity).revision, generic.revision);
console.log('ok: strict evidence, three states, exact scope, model precedence and stable revision');

const bound = matrix.bind({ ...identity, model: 'any', capabilities: { runtime_name: 'fixture', runtime_version: '1.0' } });
const snapshot = { provider: 'demo', executor_type: 'api', model: 'any', capabilities: bound };
assert.equal(matrix.compareRequirements(snapshot, { supports_resume: 'supported', native_subagents: 'unsupported' }).matches, true);
for (const expected of ['supported', 'unsupported']) {
  const check = matrix.compareRequirements(snapshot, { shared_filesystem: expected });
  assert.deepEqual(check.unmet, [{ name: 'shared_filesystem', expected, actual: 'unknown' }]);
  assert.equal(check.matches, false);
}
assert.throws(() => matrix.compareRequirements(snapshot, { streaming: 'unknown' }), invalid);
assert.throws(() => matrix.compareRequirements(snapshot, { typo: 'supported' }), invalid);
for (const malformed of [
  undefined, null, [],
  { ...snapshot, provider: null },
  { ...snapshot, capabilities: { ...bound, runtime_name: '' } }
]) {
  assert.equal(matrix.inspectSnapshot(malformed).reason, 'invalid_snapshot');
  const check = matrix.compareRequirements(malformed, { supports_resume: 'supported' });
  assert.equal(check.reason, 'invalid_snapshot');
  assert.equal(check.matches, false);
  assert.deepEqual(check.unmet, [{ name: 'supports_resume', expected: 'supported', actual: 'unknown' }]);
}
assert.equal(revised.inspectSnapshot(snapshot).reason, 'stale');
assert.equal(revised.compareRequirements(snapshot, { supports_resume: 'supported' }).matches, false);
assert.equal(matrix.inspectSnapshot({ ...snapshot, model: 'specific' }).reason, 'stale');
assert.equal(matrix.inspectSnapshot({ ...snapshot, capabilities: { ...bound, runtime_platform: 'elsewhere' } }).reason, 'platform_mismatch');
const forgedStatus = Object.fromEntries(capabilityNames.map(name => [name, 'supported']));
assert.throws(() => matrix.bind({
  ...identity,
  model: 'any',
  capabilities: { runtime_name: 'fixture', runtime_version: '1.0', runtime_status: forgedStatus }
}), invalid);
bound.runtime_status.native_subagents = 'supported';
assert.equal(matrix.compareRequirements(snapshot, { native_subagents: 'supported' }).matches, false);
assert.equal(matrix.compareRequirements({ capabilities: { native_subagents: 'supported' } }, {}).matches, true);
console.log('ok: explicit requirements, no implicit grants, stale and untrusted snapshots');

// A separate truth table checks both positive and negative requirements.
// Unknown can never establish isolation by proving that sharing is absent.
const observations = [undefined, 'unknown', 'unsupported', 'supported'];
let combinations = 0;
for (const doc of observations) for (const test of observations) for (const level of ['interface', 'behavior']) {
  const claim = {};
  if (doc) claim.documentation = { ...documentation, status: doc };
  if (test) claim.probe = { ...probe, level, status: test };
  const cases = Object.fromEntries(capabilityNames.map(name => [name, claim]));
  const subject = createRuntimeMatrix([{ identity, claims: cases }]);
  const capabilities = subject.bind({ ...identity, model: 'any',
    capabilities: { runtime_name: 'fixture', runtime_version: '1.0' } });
  for (const name of capabilityNames) {
    const matches = ['supported', 'unsupported'].filter(status =>
      subject.compareRequirements({ ...snapshot, capabilities }, { [name]: status }).matches);
    const expected = level === 'behavior' && doc === test && ['supported', 'unsupported'].includes(test) ? [test] : [];
    assert.deepEqual(matches, expected);
    combinations++;
  }
}
console.log('ok:', combinations, 'capability and evidence combinations');

const db = open(':memory:');
try {
  const repo = createRepository({ database: db, clock: () => now });
  seed(db, repo);
  const caps = { runtime_name: 'chat-completions', runtime_version: 'docs-2026-12-26' };
  const input = { id: 'runtime', projectId: 'p', name: 'test', provider: 'deepseek', executorType: 'api',
    role: 'planner', model: 'example', capabilities: caps };
  for (const capabilities of [
    { runtime_name: 'x' }, { runtime_version: 'x' }, { runtime_status: {} },
    { ...caps, native_subagents: 'supported' }, { ...caps, runtime_capability_version: 'wrong' },
    { ...caps, runtime_status: { supports_mcp: 'supported' } }
  ]) assert.throws(() => repo.createAgentProfile({ ...input, capabilities }), invalid);
  const profile = repo.createAgentProfile(input);
  assert.match(profile.capabilities.runtime_capability_version, /^rc1-[a-f0-9]{64}$/);
  assert.equal(profile.capabilities.runtime_status.supports_function_tools, 'unknown');
  assert.deepEqual(repo.updateAgentProfile('p', 'runtime', { expectedVersion: 1, capabilities: caps }), profile);
  const runInput = { ...scope, agentProfileId: 'runtime', expectedProfileVersion: 1,
    runType: 'planner', logicalRunKey: 'planner:runtime' };
  const run = repo.createAgentRun(runInput);
  assert.deepEqual(run.profileSnapshot.capabilities, profile.capabilities);
  assert.equal(runtimeMatrix.inspectSnapshot(run.profileSnapshot).reason, 'matched');
  assert.throws(() => repo.updateAgentProfile('p', 'runtime', { expectedVersion: 1, provider: 'other' }), invalid);
  assert.equal(repo.getAgentProfile('p', 'runtime').version, 1);
  assert.throws(() => repo.updateAgentProfile('p', 'runtime', { expectedVersion: 1, executorType: 'cli' }), invalid);
  assert.equal(repo.getAgentProfile('p', 'runtime').version, 1);
  const updated = repo.updateAgentProfile('p', 'runtime', { expectedVersion: 1, provider: 'other', capabilities: caps });
  assert.equal(updated.capabilities.runtime_capability_version, null);
  assert.deepEqual(repo.getAgentRun({ ...scope, id: run.id }), run);
  assert.equal(runtimeMatrix.inspectSnapshot(repo.buildAgentProfileSnapshot('p', 'runtime')).reason, 'unknown_runtime');
  assert.equal(runtimeMatrix.inspectSnapshot(repo.buildAgentProfileSnapshot('p', 'agent')).reason, 'unbound');
  for (const stale of [caps, { ...updated.capabilities, runtime_capability_version: 'stale' }]) {
    db.prepare("UPDATE agent_profiles SET capabilities_json=? WHERE id='runtime'").run(JSON.stringify(stale));
    assert.throws(() => repo.createAgentRun({ ...runInput, expectedProfileVersion: 2 }),
      { status: 409, code: 'RUNTIME_BINDING_REQUIRED' });
  }
  assert.equal(repo.listMissionRuns(scope).length, 1);
  assert.equal(repo.listRunEventsAfterCursor(scope).length, 1);
  repo.createAgentProfile({ id: 'legacy-forged', projectId: 'p', name: 'legacy forged', role: 'developer',
    provider: 'local', executorType: 'cli', model: 'demo',
    capabilities: { native_subagents: 'supported', supports_mcp: 'supported' } });
  const legacyRun = repo.createAgentRun({ ...scope, agentProfileId: 'legacy-forged', expectedProfileVersion: 1,
    runType: 'planner', logicalRunKey: 'planner:legacy-forged' });
  assert.equal(runtimeMatrix.inspectSnapshot(legacyRun.profileSnapshot).reason, 'unbound');
  assert.equal(runtimeMatrix.compareRequirements(legacyRun.profileSnapshot,
    { native_subagents: 'supported' }).matches, false);
  assert.equal(runtimeMatrix.compareRequirements(legacyRun.profileSnapshot,
    { native_subagents: 'unsupported' }).matches, false);
} finally { db.close(); }
console.log('ok: repository binding, immutable Run, safe legacy fallback and atomic rejection');

let home;
function fakeSpawn(exe, args, options) {
  assert.equal(exe, process.execPath);
  assert.equal(options.shell, false);
  assert.equal(options.env.CODEX_HOME, options.cwd);
  assert.equal(options.env.HOME, options.cwd);
  assert.equal(options.env.OPENAI_API_KEY, undefined);
  assert.ok(options.timeout > 0 && options.maxBuffer > 0);
  assert.ok(args[0] === '--version' || args.at(-1) === '--help' || args[0] === 'mcp');
  home = options.cwd;
  if (args[0] === '--version') return { status: 0, stdout: 'codex-cli 1.2.3' };
  if (args[0] === 'mcp') return { status: 0, stdout: 'malformed secret' };
  return { status: 1, stdout: '--json JSONL --subagents --no-subagents', stderr: 'secret' };
}
const failed = probeCodex(process.execPath, fakeSpawn);
assert.ok(Object.values(failed.checks).every(value => value.outcome === 'inconclusive'));
assert.equal(failed.checks['exec-json'].level, 'interface');
assert.equal(failed.checks['mcp-stdio-roundtrip'].level, 'behavior');
assert.equal(JSON.stringify(failed).includes('secret'), false);
assert.equal(existsSync(home), false);
assert.throws(() => probeCodex('relative', fakeSpawn), /绝对路径/);
assert.throws(() => probeCodex(process.execPath, () => ({ error: new Error('timeout') })), /版本/);
const cli = spawnSync(process.execPath, ['tools/runtime-matrix.mjs', '--json'], { encoding: 'utf8' });
assert.equal(cli.status, 0);
assert.deepEqual(JSON.parse(cli.stdout).runtimes, runtimeMatrix.list());
const codex = runtimeMatrix.list().find(item => item.runtime === 'codex');
const codexAlpha = runtimeMatrix.list().find(item => item.runtime === 'codex'
  && item.version === '0.180.0-alpha.5.1');
const codexStable = runtimeMatrix.list().find(item => item.runtime === 'codex'
  && item.version === '0.180.0');
const deepseek = runtimeMatrix.list().find(item => item.runtime === 'chat-completions');
for (const row of runtimeMatrix.list()) assert.deepEqual(Object.keys(row.features), capabilityNames);
assert.equal(codex.features.mcp_config.status, 'supported');
assert.equal(codex.features.supports_mcp.status, 'unknown');
assert.equal(codex.features.native_subagents.status, 'unknown');
assert.equal(codexAlpha.revision,
  'rc1-b93b342628f13af6b2d87ab73a00a625fdb9229965821fc0dbd18e28fcf9adad');
assert.ok(codexStable);
assert.match(codexStable.revision, /^rc1-[a-f0-9]{64}$/);
assert.equal(codexStable.features.mcp_config.status, 'supported');
assert.equal(codexStable.features.supports_mcp.status, 'unknown');
assert.equal(codexStable.features.native_subagents.status, 'unknown');
for (const name of ['supports_function_tools', 'streaming', 'usage_reporting', 'rate_limit']) {
  assert.equal(deepseek.features[name].status, 'unknown');
  assert.equal(deepseek.features[name].reason, 'unverified');
}
const codexBinding = runtimeMatrix.bind({ provider: 'openai', executorType: 'cli', model: 'any',
  capabilities: { runtime_name: 'codex', runtime_version: '0.180.0-alpha.5.1' } });
assert.equal(codexBinding.runtime_platform, process.platform);
if (process.platform === 'win32') {
  assert.match(codexBinding.runtime_capability_version, /^rc1-[a-f0-9]{64}$/);
  assert.equal(codexBinding.runtime_status.mcp_config, 'supported');
  assert.equal(runtimeMatrix.inspectSnapshot({ provider: 'openai', executor_type: 'cli', model: 'any',
    capabilities: codexBinding }).reason, 'matched');
} else {
  assert.equal(codexBinding.runtime_capability_version, null);
  assert.ok(Object.values(codexBinding.runtime_status).every(status => status === 'unknown'));
}
console.log('ok: isolated bounded probe, sanitized failures, machine-readable matrix');
