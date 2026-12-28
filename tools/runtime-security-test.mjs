import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  realpathSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCredentialStore, createDpapiBackend, credentialScopeDigest } from '../server/credential-store.js';
import { normalizeStrictPermissionScope } from '../server/mission-domain.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from '../server/mission-run-launcher.js';
import { createApiAdapter, createCliAdapter } from '../server/runtime-adapters.js';
import {
  authorizeFileAccess, authorizeHighRiskAction, authorizeRegisteredCommand,
  authorizeTool, resolveContainedPath, validateRelativeAgentPath
} from '../server/security-policy.js';
import {
  createRuntimeError, redactSecrets, serializeRuntimeError
} from '../server/runtime-errors.js';
import { normalizeAdapterEvents } from '../server/adapter-contract.js';
import { createClient } from '../mcp/client.mjs';
import { invokeTool } from '../mcp/tools.mjs';
import { runMigrations } from '../server/migrations.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
import {
  baseBudget, basePermission, closePreparedRun, completeSupportedStatuses,
  createFixtureRuntimeMatrix, createPreparedRun, fixtureIdentity
} from './runtime-integration-fixture.mjs';

const ROOT = mkdtempSync(path.join(tmpdir(), 'minimap-security-'));
let counter = 0;
function newRoot(name) {
  counter += 1;
  const directory = path.join(ROOT, `${counter}-${name}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function freshMarker(prefix = 'mm_fake') {
  return `${prefix}_${randomBytes(18).toString('hex')}`;
}

function createJunction(target, link) {
  try {
    symlinkSync(target, link, 'junction');
    return;
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const command = path.join(systemRoot, 'System32', 'cmd.exe');
  const result = spawnSync(command, ['/d', '/s', '/c', 'mklink', '/J', link, target], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 5000,
    env: {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      TEMP: tmpdir(),
      TMP: tmpdir()
    }
  });
  if (result.status !== 0) {
    throw new Error(`Windows Junction creation failed with status ${result.status}`);
  }
}

async function expectCode(action, code, expectedStatus = undefined) {
  let caught = null;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected ${code}`);
  assert.equal(caught.code, code);
  if (expectedStatus !== undefined) assert.equal(caught.status, expectedStatus);
  return caught;
}

function recursiveFiles(directory) {
  if (!existsSync(directory)) return [];
  const result = [];
  const stack = [directory];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(target);
      else if (entry.isFile()) result.push(target);
    }
  }
  return result;
}

function directoryContains(directory, marker) {
  return recursiveFiles(directory).some(file => readFileSync(file).toString('utf8').includes(marker));
}

function normalizedPermutation(permission) {
  return normalizeStrictPermissionScope(permission);
}

async function credentialCases() {
  const directory = path.join(newRoot('credentials'), 'store');
  const namespace = `security-test-${randomBytes(6).toString('hex')}`;
  const backend = createDpapiBackend();
  if (process.platform === 'win32') assert.equal(backend.available(), true);
  const store = createCredentialStore({ directory, namespace, backend });
  const permission = normalizedPermutation(basePermission());
  const binding = {
    projectId: 'p',
    provider: 'fixture',
    executorType: 'cli',
    model: 'fixture-model',
    profileId: 'profile-fixture',
    role: 'builder',
    scopeDigest: credentialScopeDigest(permission),
    workerId: 'fixture-worker',
    missionId: 'm'
  };
  const marker = freshMarker('dpapi_marker');
  const ref = 'keychain:test/security-one';
  try {
    await store.put({ ref, secret: marker, binding });
    assert.equal(backend.name, 'windows-dpapi-current-user');
    assert.equal(directoryContains(directory, marker), false);
    const inspected = await store.inspectBinding({ ref, context: binding });
    assert.equal(inspected.ref, ref);
    assert.equal((await store.resolve({ ref, context: binding })) === marker, true);
    for (const patch of [
      { projectId: 'other-project' }, { provider: 'other-provider' },
      { executorType: 'api' }, { model: 'other-model' },
      { profileId: 'other-profile' }, { role: 'other-role' },
      { scopeDigest: credentialScopeDigest(basePermission({ tools: ['read_file'] })) },
      { workerId: 'other-worker' }, { missionId: 'other-mission' }
    ]) {
      const caught = await expectCode(
        () => store.resolve({ ref, context: { ...binding, ...patch } }),
        'CREDENTIAL_SCOPE_MISMATCH', 403
      );
      assert.equal(JSON.stringify(caught).includes(marker), false);
    }
    await store.remove(ref);
    await expectCode(() => store.resolve({ ref, context: binding }), 'CREDENTIAL_UNAVAILABLE', 409);

    const corruptRef = 'keychain:test/corrupt';
    await store.put({ ref: corruptRef, secret: marker, binding });
    const files = recursiveFiles(directory);
    assert.equal(files.length, 1);
    writeFileSync(files[0], JSON.stringify({
      version: 1, namespace, ref: corruptRef, binding,
      ciphertext: 'AAAA', createdAt: new Date().toISOString()
    }));
    const corrupt = await expectCode(
      () => store.resolve({ ref: corruptRef, context: binding }),
      'CREDENTIAL_UNAVAILABLE', 409
    );
    assert.equal(JSON.stringify(corrupt).includes(marker), false);
    await store.remove(corruptRef);

    const unavailableDirectory = path.join(newRoot('credential-unavailable'), 'store');
    let protectCalled = false;
    const unavailable = createCredentialStore({
      directory: unavailableDirectory,
      namespace: 'unavailable-test',
      backend: {
        name: 'simulated-unavailable',
        available: () => false,
        protect: () => { protectCalled = true; return Buffer.from('never'); },
        unprotect: () => { protectCalled = true; return Buffer.from('never'); }
      }
    });
    await expectCode(
      () => unavailable.put({ ref: 'keychain:test/unavailable', secret: marker, binding }),
      'CREDENTIAL_BACKEND_UNAVAILABLE', 503
    );
    assert.equal(protectCalled, false);
    assert.equal(existsSync(unavailableDirectory), false);
  } finally {
    await store.clear().catch(() => {});
  }
  console.log('ok: current-user DPAPI, opaque binding, isolation, invalidation and no plaintext fallback');
}

async function pathCases() {
  const base = newRoot('paths');
  const workspace = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  const sibling = path.join(base, 'workspace-other');
  mkdirSync(path.join(workspace, 'sub'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(path.join(outside, 'escaped.txt'), 'outside');

  const missingInside = await resolveContainedPath(workspace, 'sub/not-created-yet.txt', 'new file');
  assert.equal(missingInside.toLowerCase().startsWith(workspace.toLowerCase()), true);
  await resolveContainedPath(workspace, path.join(workspace, 'sub', 'present.txt'), 'present file');

  for (const candidate of [
    '../escaped.txt',
    path.join(sibling, 'file.txt'),
    path.join(outside, 'escaped.txt'),
    process.platform === 'win32' ? 'Z:\\outside\\file.txt' : '/etc/passwd',
    '\\\\server\\share\\escaped.txt',
    '/etc/passwd'
  ]) {
    await expectCode(
      () => resolveContainedPath(workspace, candidate, 'escape'),
      'PATH_OUTSIDE_WORKSPACE', 403
    );
  }
  for (const candidate of [
    '../secret', 'a/../secret', 'C:\\secret.txt', '\\\\server\\share',
    'src/file.txt:stream', 'src/CON', 'src/trailing.', 'src/trailing '
  ]) {
    assert.throws(() => validateRelativeAgentPath(candidate), { code: 'PATH_OUTSIDE_WORKSPACE' });
  }

  const junction = path.join(workspace, 'junction');
  if (process.platform === 'win32') createJunction(outside, junction);
  else symlinkSync(outside, junction, 'dir');
  await expectCode(
    () => resolveContainedPath(workspace, 'junction/escaped.txt', 'junction escape'),
    'PATH_OUTSIDE_WORKSPACE', 403
  );
  const changed = path.join(workspace, 'changed');
  mkdirSync(changed);
  await resolveContainedPath(workspace, 'changed/file.txt', 'before change');
  rmSync(changed, { recursive: true, force: true });
  if (process.platform === 'win32') createJunction(outside, changed);
  else symlinkSync(outside, changed, 'dir');
  await expectCode(
    () => resolveContainedPath(workspace, 'changed/file.txt', 'after change'),
    'PATH_OUTSIDE_WORKSPACE', 403
  );

  let fileLinkCreated = false;
  try {
    symlinkSync(path.join(outside, 'escaped.txt'),
      path.join(workspace, 'linked-file.txt'), 'file');
    fileLinkCreated = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) throw error;
  }
  if (fileLinkCreated) {
    await expectCode(
      () => resolveContainedPath(workspace, 'linked-file.txt', 'file link'),
      'PATH_OUTSIDE_WORKSPACE', 403
    );
  } else {
    console.log('note: Windows file symlink creation denied by host policy; Junction escape was exercised');
  }
  if (process.platform === 'win32') {
    const upper = path.join(workspace.toUpperCase(), 'sub', 'case.new');
    await resolveContainedPath(workspace, upper, 'case-insensitive same root');
  }

  const permission = normalizedPermutation(basePermission());
  assert.equal(authorizeFileAccess(permission, 'read', 'SRC/read.txt'), 'SRC/read.txt');
  assert.equal(authorizeFileAccess(permission, 'write', 'src/new.txt'), 'src/new.txt');
  assert.throws(() => authorizeFileAccess(permission, 'write', 'src2/new.txt'),
    { code: 'PERMISSION_DENIED' });
  assert.throws(() => authorizeFileAccess(permission, 'read', '../outside.txt'),
    { code: 'PATH_OUTSIDE_WORKSPACE' });
  assert.equal(directoryContains(outside, 'outside'), true);
  console.log('ok: lexical paths, missing targets, Junction/symlink escape, TOCTOU and scope confusion');
}

function commandAndAuthorizationCases() {
  const permission = normalizedPermutation(basePermission());
  const registrations = new Map([[
    'fixture-local', { executable: process.execPath, args: ['--version'], shell: false }
  ]]);
  const command = authorizeRegisteredCommand({
    permissionScope: permission,
    commandId: 'fixture-local',
    registrations,
    arguments: ['--help']
  });
  assert.equal(command.executable, process.execPath);
  assert.equal(command.shell, false);
  assert.deepEqual(command.args, ['--version', '--help']);
  assert.throws(() => authorizeRegisteredCommand({
    permissionScope: permission, commandId: 'not-registered', registrations
  }), { code: 'COMMAND_POLICY_DENIED' });
  assert.throws(() => authorizeRegisteredCommand({
    permissionScope: normalizedPermutation(basePermission({ tools: ['read_file'] })),
    commandId: 'fixture-local', registrations
  }), { code: 'PERMISSION_DENIED' });
  assert.throws(() => authorizeRegisteredCommand({
    permissionScope: permission, commandId: 'fixture-local', registrations, arguments: ['a\0b']
  }), { code: 'COMMAND_POLICY_DENIED' });

  assert.throws(() => authorizeHighRiskAction(permission, 'delete_file', []),
    { code: 'PERMISSION_DENIED' });
  const publishPermission = normalizedPermutation(basePermission({
    deny: [],
    external_side_effects: { mode: 'allowlist', allow: ['publish'] }
  }));
  assert.throws(() => authorizeHighRiskAction(publishPermission, 'publish', []),
    { code: 'HIGH_RISK_ACTION_UNAUTHORIZED' });
  assert.throws(() => authorizeHighRiskAction(publishPermission, 'publish', ['publish']),
    { code: 'HIGH_RISK_ACTION_UNAUTHORIZED' });
  assert.equal(authorizeHighRiskAction(publishPermission, 'publish', [{
    action: 'publish', approved: true, decisionId: 'decision-1'
  }]), true);
  assert.throws(() => authorizeHighRiskAction(publishPermission, 'delete_file', [{
    action: 'delete_file', approved: true, decisionId: 'decision-2'
  }]), { code: 'PERMISSION_DENIED' });

  const networkDenied = normalizedPermutation(basePermission({ tools: ['network_request'] }));
  assert.throws(() => authorizeTool(networkDenied, 'network_request', 'network_request'),
    { code: 'PERMISSION_DENIED' });
  const networkAllowed = normalizedPermutation(basePermission({
    tools: ['network_request'],
    network: { mode: 'allowlist', hosts: ['api.example.test:443'] }
  }));
  assert.equal(authorizeTool(networkAllowed, 'network_request', 'network_request'), true);

  const marker = freshMarker('private');
  const text = `Bearer abcdefghijklmnop ${marker} sk-abcdefghijklmnop`;
  assert.equal(redactSecrets(text, [marker]).includes(marker), false);
  const splitRedacted = redactSecrets(['Bearer abcdef', 'ghijklmnop'].join(''), []);
  assert.equal(splitRedacted.includes('abcdefghijklmnop'), false);
  const error = createRuntimeError('RUNTIME_CRASHED', `failure ${marker}`, {
    secrets: [marker],
    details: {
      nested: { message: marker, authorization: 'Bearer abcdefghijklmnop' },
      long: marker.repeat(200)
    }
  });
  const serialized = JSON.stringify(serializeRuntimeError(error));
  assert.equal(serialized.includes(marker), false);
  assert.equal(serialized.includes('abcdefghijklmnop'), false);
  assert.throws(() => normalizeAdapterEvents([{
    id: 'bad-key', sequence: 1, type: 'run.progress', summary: 'x',
    payload: { nested: { access_token: marker } }
  }], { runId: 'run', secrets: [marker] }), { code: 'INVALID_ADAPTER_REQUEST' });
  assert.throws(() => normalizeAdapterEvents([{
    sequence: 1, type: 'run.progress', summary: 'missing stable id', payload: {}
  }], { runId: 'run', secrets: [] }), { code: 'INVALID_ADAPTER_REQUEST' });
  const safeEvents = normalizeAdapterEvents([{
    id: 'safe-redaction', sequence: 1, type: 'run.progress',
    summary: `progress ${marker}`,
    payload: { nested: { note: marker, count: 1 } }
  }], { runId: 'run', secrets: [marker] });
  assert.equal(JSON.stringify(safeEvents).includes(marker), false);
  assert.throws(() => normalizeAdapterEvents([{
    id: 'oversize', sequence: 1, type: 'run.progress', summary: 'oversize',
    payload: { chunks: Array.from({ length: 60 }, () => marker.repeat(100)) }
  }], { runId: 'run', secrets: [marker] }), { code: 'INVALID_ADAPTER_REQUEST' });
  console.log('ok: registered commands, independent high-risk grants, network policy and redaction');
}

function decodeFixtureRecord(raw) {
  if (raw?.kind === 'fixture-control') return { kind: 'control', sessionId: raw.session };
  if (raw?.kind === 'fixture-event') {
    return {
      kind: 'event',
      event: {
        id: `fixture-event:${raw.seq}`,
        sequence: raw.seq,
        type: 'run.progress',
        summary: `${raw.phase}: ${raw.label}`,
        payload: { phase: raw.phase }
      }
    };
  }
  return null;
}

async function launcherCredentialLeakCase() {
  const directory = path.join(newRoot('launcher-credential'), 'store');
  const namespace = `launcher-test-${randomBytes(6).toString('hex')}`;
  const store = createCredentialStore({ directory, namespace });
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const permission = normalizedPermutation(basePermission());
  const binding = {
    projectId: 'p', provider: identity.provider, executorType: 'cli',
    model: 'fixture-model', profileId: 'profile-fixture', role: 'builder',
    scopeDigest: credentialScopeDigest(permission), workerId: 'fixture-worker', missionId: 'm'
  };
  const marker = freshMarker('run_secret');
  const ref = 'keychain:test/launcher-secret';
  await store.put({ ref, secret: marker, binding });
  const prepared = createPreparedRun({
    root: newRoot('launcher-credential-workspace'),
    runtimeMatrix: matrix, identity, credentialRef: ref
  });
  const actual = createCliAdapter({
    identity,
    executable: process.execPath,
    args: [fileURLToPath(new URL('./mission-cli-fixture.mjs', import.meta.url)), '--scenario', 'secret'],
    decodeRecord: decodeFixtureRecord,
    requiresCredential: true,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, commandPolicy: true,
      networkDenial: true, budgetEnforcement: true
    }
  });
  const adapter = {
    ...actual,
    async execute(ctx) { return actual.execute(ctx); }
  };
  const launcher = createMissionRunLauncher({
    repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter],
    credentialStore: store
  });
  process.env.MINIMAP_TEST_PARENT_CANARY = freshMarker('parent_canary');
  const parentCanary = process.env.MINIMAP_TEST_PARENT_CANARY;
  try {
    const result = await launcher.launch(createTrustedMissionRunContext({
      actor: 'fixture-worker', projectId: 'p', missionId: 'm'
    }), {
      runId: prepared.run.id, expectedGeneration: 1, idempotencyKey: 'secret-launch'
    });
    assert.equal(result.exitCode, 3);
    assert.equal(result.error.code, 'RUNTIME_CRASHED');
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(JSON.stringify(result).includes(parentCanary), false);
    for (const table of ['agent_profiles', 'agent_runs', 'run_events', 'artifacts']) {
      const rows = prepared.database.prepare(`SELECT * FROM ${table}`).all();
      assert.equal(JSON.stringify(rows).includes(marker), false, `secret leaked in ${table}`);
    }
    assert.equal(directoryContains(prepared.run.worktreePath, marker), false);
    assert.equal(directoryContains(directory, marker), false);
    const envReport = JSON.parse(readFileSync(
      path.join(prepared.run.worktreePath, 'src', 'fixture-env.json'), 'utf8'
    ));
    assert.equal(envReport.credentialPresent, true);
    assert.equal(envReport.pathEmpty, true);
    assert.equal(envReport.homeIsScratch, true);
    assert.equal(envReport.genericIdentity, true);
    assert.equal(envReport.envKeys.includes('MINIMAP_RUN_CREDENTIAL'), true);
    assert.equal(envReport.envKeys.includes('MINIMAP_TEST_PARENT_CANARY'), false);
    assert.equal(envReport.envKeys.some(key =>
      /(?:api_?key|token|secret|password|credential)/i.test(key)
      && key !== 'MINIMAP_RUN_CREDENTIAL'), false);
  } finally {
    delete process.env.MINIMAP_TEST_PARENT_CANARY;
    closePreparedRun(prepared);
    await store.clear().catch(() => {});
  }
  console.log('ok: DPAPI resolved only at boundary; child env, DB, events, workspace and errors stay redacted');
}

async function networkEnforcementCase() {
  const identity = fixtureIdentity({ executorType: 'api' });
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const permission = basePermission({
    tools: ['run_tests', 'network_request'],
    network: { mode: 'allowlist', hosts: ['api.example.test:443'] }
  });
  const prepared = createPreparedRun({
    root: newRoot('network-enforcement'), runtimeMatrix: matrix, executorType: 'api',
    identity, permissionScope: permission
  });
  let external = 0;
  const adapter = createApiAdapter({
    identity,
    request: async () => { external += 1; return {}; },
    decode: () => ({ processStatus: 'exited' }),
    requiresCredential: false,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, networkDenial: false,
      commandPolicy: true, budgetEnforcement: true
    }
  });
  const launcher = createMissionRunLauncher({
    repository: prepared.repository, runtimeMatrix: matrix, adapters: [adapter]
  });
  try {
    const caught = await expectCode(() => launcher.launch(createTrustedMissionRunContext({
      actor: 'fixture-worker', projectId: 'p', missionId: 'm'
    }), {
      runId: prepared.run.id, expectedGeneration: 1, idempotencyKey: 'network-launch'
    }), 'RUNTIME_CAPABILITY_UNMET', 409);
    assert.equal(caught.details.capability, 'execution_boundary_enforcement');
    assert.equal(external, 0);
  } finally { closePreparedRun(prepared); }

  const unknownMatrix = createFixtureRuntimeMatrix({
    identity,
    statuses: completeSupportedStatuses({ permission_config: 'unknown' })
  });
  const unknownNetwork = createPreparedRun({
    root: newRoot('network-capability'), runtimeMatrix: unknownMatrix,
    executorType: 'api', identity, permissionScope: permission
  });
  let unknownExternal = 0;
  const unknownAdapter = createApiAdapter({
    identity,
    request: async () => { unknownExternal += 1; return {}; },
    decode: () => ({ processStatus: 'exited' }),
    requiresCredential: false,
    requiredTools: ['run_tests'],
    enforcement: {
      workspaceContainment: true, networkDenial: true,
      commandPolicy: true, budgetEnforcement: true
    }
  });
  const unknownLauncher = createMissionRunLauncher({
    repository: unknownNetwork.repository, runtimeMatrix: unknownMatrix,
    adapters: [unknownAdapter]
  });
  try {
    const caught = await expectCode(() => unknownLauncher.launch(
      createTrustedMissionRunContext({
        actor: 'fixture-worker', projectId: 'p', missionId: 'm'
      }),
      {
        runId: unknownNetwork.run.id, expectedGeneration: 1,
        idempotencyKey: 'unknown-network-launch'
      }
    ), 'RUNTIME_CAPABILITY_UNMET', 409);
    assert.equal(caught.details.capability, 'permission_config');
    assert.equal(unknownExternal, 0);
  } finally { closePreparedRun(unknownNetwork); }
  console.log('ok: network/allowlist request cannot start when the trusted adapter cannot enforce it');
}

async function mcpMissionAuthorizationCases() {
  const directory = newRoot('mcp-mission');
  const dbFile = path.join(directory, 'mission.db');
  const identity = fixtureIdentity();
  const matrix = createFixtureRuntimeMatrix({
    identity, statuses: completeSupportedStatuses()
  });
  const prepared = createPreparedRun({
    root: path.join(directory, 'workspace'), databasePath: dbFile,
    runtimeMatrix: matrix, identity
  });
  const { database: databaseConnection, repository } = prepared;
  const ids = { projectId: 'p', missionId: 'm' };
  repository.beginRunLaunch({
    ...ids, runId: prepared.run.id, actor: 'fixture-worker',
    expectedGeneration: 1, idempotencyKey: 'fixture-launch'
  });
  repository.confirmRunStarted({
    ...ids, runId: prepared.run.id, actor: 'fixture-worker', expectedGeneration: 1,
    idempotencyKey: 'fixture-started', executorSessionId: 'fixture-session', processId: 4242
  });
  const lookup = process.platform === 'win32'
    ? spawnSync('where.exe', ['git.exe'], { encoding: 'utf8' })
    : spawnSync('which', ['git'], { encoding: 'utf8' });
  const gitExecutable = path.resolve(
    process.env.MINIMAP_GIT_EXECUTABLE
      || String(lookup.stdout || '').split(/\r?\n/).find(Boolean).trim()
  );
  const runGit = (args, cwd) => {
    const result = spawnSync(gitExecutable, args, {
      cwd,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 15000
    });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const mainRepository = path.join(directory, 'repository');
  const worktreeRoot = path.join(directory, 'workspace');
  mkdirSync(mainRepository, { recursive: true });
  runGit(['init', '-b', 'main'], mainRepository);
  runGit(['config', 'user.name', 'Minimap Security'], mainRepository);
  runGit(['config', 'user.email', 'security@example.invalid'], mainRepository);
  writeFileSync(path.join(mainRepository, 'README.md'), '# Security fixture\n', 'utf8');
  runGit(['add', '--', 'README.md'], mainRepository);
  runGit(['commit', '-m', 'base'], mainRepository);
  const realBase = runGit(['rev-parse', 'HEAD'], mainRepository);
  rmSync(prepared.run.worktreePath, { recursive: true, force: true });
  runGit([
    'worktree', 'add', '-b', prepared.run.branch,
    prepared.run.worktreePath, realBase
  ], mainRepository);
  databaseConnection.prepare(
    'UPDATE missions SET workspace_root=?, base_commit=? WHERE project_id=? AND id=?'
  ).run(mainRepository, realBase, 'p', 'm');
  runMigrations(databaseConnection, { through: 12 });
  const manager = createWorktreeManager({
    database: databaseConnection,
    repository,
    gitExecutable,
    dataDir: directory,
    worktreeRoot,
    projectRepositoryAuthorizer: ({
      projectId, repositoryPath: requestedPath
    }) => ({
      allowed: projectId === 'p'
        && path.resolve(requestedPath).toLowerCase()
          === path.resolve(mainRepository).toLowerCase(),
      configuredPath: mainRepository
    }),
    reservedPaths: [
      dbFile,
      path.join(directory, 'credentials'),
      path.join(directory, 'backups'),
      path.join(directory, 'tmp')
    ],
    minFreeBytes: 1n,
    minFreePercent: 0,
    clock: prepared.clock
  });
  const mission = repository.getMission('p', 'm');
  const preflight = await manager.preflightMission({
    projectId: 'p', missionId: 'm', phase: 'planning'
  });
  const gate = manager.planningGate({
    preflight, phase: 'planning', actor: 'owner',
    idempotencyKey: 'security-mcp-binding'
  });
  const uow = repository.begin();
  gate.enforce(uow, {
    projectId: 'p', missionId: 'm', actor: 'owner', now: prepared.clock().toISOString()
  }, {
    missionRaw: { workspace_root: mission.workspaceRoot }
  });
  uow.run();
  const binding = manager.getBinding('p', 'm');
  const worktreeInfo = statSync(prepared.run.worktreePath, { bigint: true });
  const adminPath = realpathSync(
    runGit(['rev-parse', '--absolute-git-dir'], prepared.run.worktreePath)
  );
  const adminInfo = statSync(adminPath, { bigint: true });
  const rawRun = databaseConnection.prepare(
    'SELECT * FROM agent_runs WHERE id=?'
  ).get(prepared.run.id);
  databaseConnection.exec('BEGIN IMMEDIATE');
  try {
    databaseConnection.prepare(`INSERT INTO worktree_operations(
      id,project_id,mission_id,run_id,operation_kind,idempotency_key,
      request_hash,parameters_json,resource_key,state,evidence_json,
      created_by,created_at,updated_at
    ) VALUES (?, 'p','m',?,'create_run','security-mcp-create',?,'{}',?,
      'committed','{"receipt":{"workspaceId":"wt-security-mcp"}}','owner',?,?)`).run(
      'wt_security_mcp_op', prepared.run.id, '8'.repeat(64),
      `run:${prepared.run.id}`,
      prepared.clock().toISOString(), prepared.clock().toISOString()
    );
    databaseConnection.prepare(`INSERT INTO managed_worktrees(
      id,project_id,mission_id,owner_kind,owner_id,run_id,
      repository_binding_id,operation_id,resource_key,task_id,plan_id,
      attempt,agent_profile_id,agent_profile_version,path,path_key,branch,
      base_commit,baseline_kind,baseline_evidence_json,
      directory_dev,directory_ino,directory_birthtime_ns,
      git_admin_path,git_admin_dev,git_admin_ino,git_admin_birthtime_ns,
      state,created_at,updated_at
    ) VALUES ('wt-security-mcp','p','m','run',?,?,?,?,?,?,?,?,?,?,?,?,?,?,
      'mission_base','{}',?,?,?,?,?,?,?,'active',?,?)`).run(
      prepared.run.id, prepared.run.id, binding.id, 'wt_security_mcp_op',
      `run:${prepared.run.id}`, rawRun.task_id ?? '', rawRun.plan_id ?? '',
      rawRun.attempt, rawRun.agent_profile_id, rawRun.agent_profile_version,
      prepared.run.worktreePath, prepared.run.worktreePath.toLowerCase(),
      prepared.run.branch, prepared.run.baseCommit,
      String(worktreeInfo.dev), String(worktreeInfo.ino),
      String(worktreeInfo.birthtimeNs), adminPath,
      String(adminInfo.dev), String(adminInfo.ino),
      String(adminInfo.birthtimeNs),
      prepared.clock().toISOString(), prepared.clock().toISOString()
    );
    databaseConnection.exec('COMMIT');
  } catch (error) {
    databaseConnection.exec('ROLLBACK');
    throw error;
  }
  databaseConnection.prepare('INSERT INTO projects(id,prefix,title,owner,created_at) VALUES (?,?,?,?,?)')
    .run('p2', 'FIX2', 'Other project', 'owner', '2099-01-01T00:00:00.000Z');
  databaseConnection.prepare(`INSERT INTO memberships(
    id,project_id,subject_id,role,status,created_at
  ) VALUES (?,?,?,?,?,?)`).run(
    'mem-worker-p2', 'p2', 'fixture-worker', 'writer', 'active', '2099-01-01T00:00:00.000Z'
  );

  const artifactContent = 'artifact fixture\n';
  const artifactBytes = Buffer.from(artifactContent, 'utf8');
  const artifactChecksum = createHash('sha256').update(artifactBytes).digest('hex');
  mkdirSync(path.join(prepared.run.worktreePath, 'src'), { recursive: true });
  writeFileSync(path.join(prepared.run.worktreePath, 'src', 'result.txt'), artifactBytes);

  const port = 32000 + Math.floor(Math.random() * 6000);
  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR || process.env.SystemRoot,
      PORT: String(port),
      HOST: '127.0.0.1',
      MINIMAP_DB_FILE: dbFile,
      MINIMAP_DATA_DIR: directory,
      MINIMAP_WORKTREE_ROOT: worktreeRoot,
      MINIMAP_GIT_EXECUTABLE: gitExecutable,
      MINIMAP_PROJECT_REPOSITORIES: JSON.stringify({
        p: [mainRepository]
      }),
      MINIMAP_DATA_FILE: path.join(directory, 'no-legacy.json'),
      MINIMAP_AUTH_MODE: 'local'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let log = '';
  server.stdout.on('data', chunk => { log += chunk; });
  server.stderr.on('data', chunk => { log += chunk; });
  const exited = once(server, 'exit');
  try {
    for (let index = 0; index < 200 && !log.includes('Minimap running at')
        && server.exitCode === null; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.match(log, /Minimap running at/);
    const baseUrl = `http://127.0.0.1:${port}`;
    const worker = createClient({ baseUrl, actor: 'fixture-worker', authMode: 'local', timeoutMs: 10000 });
    const owner = createClient({ baseUrl, actor: 'owner', authMode: 'local', timeoutMs: 10000 });
    const scopeArgs = {
      project: 'FIX', mission_id: 'm', run_id: prepared.run.id, expected_generation: 1
    };
    const contextResult = await invokeTool(worker, 'minimap_run_context', scopeArgs);
    assert.equal(contextResult.context.run_id, prepared.run.id);
    assert.equal(contextResult.context.state, 'running');
    assert.ok(contextResult.context.allowed_tools.includes('mcp_tool'));

    const eventArgs = {
      ...scopeArgs,
      event: {
        id: 'mcp-event-1', sequence: 1, type: 'run.progress',
        summary: 'observable MCP progress', payload: { phase: 'work' }
      }
    };
    const firstEvent = await invokeTool(worker, 'minimap_run_event', eventArgs);
    assert.equal(firstEvent.event.id, 'mcp-event-1');
    const secondEvent = await invokeTool(worker, 'minimap_run_event', eventArgs);
    assert.equal(secondEvent.event.sequence, firstEvent.event.sequence);
    const eventCount = databaseConnection.prepare(
      "SELECT count(*) n FROM run_events WHERE id='mcp-event-1'"
    ).get().n;
    assert.equal(eventCount, 1);
    await expectCode(() => invokeTool(worker, 'minimap_run_event', {
      ...eventArgs,
      event: { ...eventArgs.event, summary: 'changed same id' }
    }), 'EVENT_ID_CONFLICT', 409);
    await expectCode(() => invokeTool(worker, 'minimap_run_event', {
      ...eventArgs,
      event: {
        id: 'mcp-event-out-of-order', sequence: 1, type: 'run.progress',
        summary: 'sequence must not go backwards', payload: {}
      }
    }), 'INVALID_ADAPTER_REQUEST', 400);
    assert.equal(databaseConnection.prepare(
      "SELECT count(*) n FROM run_events WHERE type='run.progress'"
    ).get().n, 1);

    const artifactResult = await invokeTool(worker, 'minimap_run_artifact', {
      ...scopeArgs,
      artifact_id: 'mcp-artifact-1',
      artifact_type: 'report',
      name: 'result.txt',
      storage_kind: 'relative_path',
      storage_ref: 'src/result.txt',
      checksum: artifactChecksum,
      size_bytes: artifactBytes.length,
      metadata: { source: 'mcp' }
    });
    assert.equal(artifactResult.artifact.id, 'mcp-artifact-1');
    assert.equal(artifactResult.artifact.verificationStatus, 'pending');

    const auditCount = () => databaseConnection.prepare(
      "SELECT count(*) n FROM run_events WHERE type='security.permission_denied'"
    ).get().n;
    const progressCount = () => databaseConnection.prepare(
      "SELECT count(*) n FROM run_events WHERE type='run.progress'"
    ).get().n;
    const artifactCount = () => databaseConnection.prepare(
      "SELECT count(*) n FROM artifacts WHERE id='mcp-artifact-1'"
    ).get().n;
    const baseAudit = auditCount();
    const baseProgress = progressCount();

    await expectCode(() => invokeTool(worker, 'minimap_run_event', {
      ...scopeArgs, expected_generation: 0, event: { ...eventArgs.event, id: 'stale-event', sequence: 2 }
    }), 'PERMISSION_DENIED', 403);
    assert.equal(progressCount(), baseProgress);
    assert.equal(auditCount(), baseAudit + 1);

    await expectCode(() => invokeTool(owner, 'minimap_run_context', scopeArgs),
      'PERMISSION_DENIED', 403);
    assert.equal(auditCount(), baseAudit + 2);

    await expectCode(() => invokeTool(worker, 'minimap_run_event', {
      ...scopeArgs,
      event: {
        id: 'forged-lifecycle', sequence: 3, type: 'run.started',
        summary: 'forged lifecycle', payload: {}
      }
    }), 'INVALID_ADAPTER_REQUEST', 400);
    assert.equal(progressCount(), baseProgress);
    assert.equal(auditCount(), baseAudit + 3);

    await expectCode(() => invokeTool(worker, 'minimap_run_artifact', {
      ...scopeArgs,
      artifact_id: 'escape-artifact',
      artifact_type: 'report', name: 'escape', storage_ref: '../escaped.txt',
      checksum: artifactChecksum, size_bytes: 1
    }), 'PATH_OUTSIDE_WORKSPACE', 403);
    assert.equal(artifactCount(), 1);
    assert.equal(auditCount(), baseAudit + 4);

    const forgedResponse = await fetch(
      `${baseUrl}/api/v1/projects/FIX/missions/m/runs/${encodeURIComponent(prepared.run.id)}/events`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-minimap-actor': 'fixture-worker'
        },
        body: JSON.stringify({
          expected_generation: 1,
          actor: 'owner',
          event: {
            id: 'forged-actor-event', sequence: 4, type: 'run.progress',
            summary: 'forged actor', payload: {}
          }
        })
      }
    );
    assert.equal(forgedResponse.status, 400);
    assert.equal((await forgedResponse.json()).error.code, 'INVALID_REQUEST');
    assert.equal(progressCount(), baseProgress);

    const oversizedArtifact = await fetch(
      `${baseUrl}/api/v1/projects/FIX/missions/m/runs/${encodeURIComponent(prepared.run.id)}/artifacts`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-minimap-actor': 'fixture-worker'
        },
        body: JSON.stringify({
          expected_generation: 1,
          artifact: {
            id: 'oversized-artifact', artifact_type: 'report', name: 'huge',
            storage_kind: 'relative_path', storage_ref: 'src/result.txt',
            checksum: artifactChecksum, size_bytes: 1024 * 1024 * 1024 + 1
          }
        })
      }
    );
    assert.equal(oversizedArtifact.status, 400);
    assert.equal((await oversizedArtifact.json()).error.code, 'INVALID_EXECUTION_INPUT');
    assert.equal(artifactCount(), 1);

    const lease = databaseConnection.prepare(
      'SELECT lease_expires_at FROM agent_runs WHERE id=?'
    ).get(prepared.run.id).lease_expires_at;
    databaseConnection.prepare(
      "UPDATE agent_runs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?"
    ).run(prepared.run.id);
    await expectCode(() => invokeTool(worker, 'minimap_run_context', scopeArgs),
      'PERMISSION_DENIED', 403);
    databaseConnection.prepare('UPDATE agent_runs SET lease_expires_at=? WHERE id=?')
      .run(lease, prepared.run.id);

    databaseConnection.prepare("UPDATE missions SET state='planning' WHERE id='m'").run();
    await expectCode(() => invokeTool(worker, 'minimap_run_context', scopeArgs),
      'PERMISSION_DENIED', 403);
    databaseConnection.prepare("UPDATE missions SET state='running' WHERE id='m'").run();

    await expectCode(() => invokeTool(worker, 'minimap_run_context', {
      ...scopeArgs, project: 'FIX2'
    }), 'MISSION_NOT_FOUND', 404);
    await expectCode(() => invokeTool(worker, 'minimap_run_context', {
      ...scopeArgs, mission_id: 'm2'
    }), 'MISSION_NOT_FOUND', 404);
    await expectCode(() => invokeTool(worker, 'minimap_run_context', {
      ...scopeArgs, run_id: 'run-other'
    }), 'RUN_NOT_FOUND', 404);
    assert.equal(progressCount(), baseProgress);
    assert.equal(artifactCount(), 1);

    const auditBeforeFailure = auditCount();
    databaseConnection.exec(`CREATE TRIGGER test_block_security_audit
      BEFORE INSERT ON run_events WHEN NEW.type='security.permission_denied'
      BEGIN SELECT RAISE(ABORT,'audit blocked'); END;`);
    try {
      await expectCode(() => invokeTool(worker, 'minimap_run_context', {
        ...scopeArgs, expected_generation: 0
      }), 'PERMISSION_DENIED', 403);
      assert.equal(auditCount(), auditBeforeFailure);
    } finally {
      databaseConnection.exec('DROP TRIGGER IF EXISTS test_block_security_audit');
    }
    assert.deepEqual(databaseConnection.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(databaseConnection.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    if (server.exitCode === null) {
      server.kill();
      await exited;
    }
    closePreparedRun(prepared);
  }
  console.log('ok: MCP Mission Run identity, lease, phase, scope, path, audit and no-side-effect denials');
}

try {
  await credentialCases();
  await pathCases();
  commandAndAuthorizationCases();
  await launcherCredentialLeakCase();
  await networkEnforcementCase();
  await mcpMissionAuthorizationCases();
  console.log('Runtime security and credential boundary passed');
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
