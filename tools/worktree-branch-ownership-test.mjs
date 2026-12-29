import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createIntegrationManager } from '../server/integration-manager.js';
import { createRepository } from '../server/repository.js';
import { createWorktreeManager } from '../server/worktree-manager.js';
import { createWorktreeFixture, gitRun, sha256, workstream } from './worktree-test-fixture.mjs';

const requested = new Set(process.argv.slice(2));
const cases = [];
const output = 'src/a/output.txt';
const personal = 'refs/heads/personal';

function scenario(id, name, test, options = {}) {
  cases.push({ id, name, test, options });
}

function helpers(s) {
  const main = s.mission.workspaceRoot;
  const other = join(s.root, 'other');
  const params = key => ({
    actor: 'owner', projectId: s.projectId, missionId: s.missionId, idempotencyKey: key
  });
  const row = (sql, ...args) => s.database.prepare(sql).get(...args);
  const git = (cwd, ...args) => gitRun(s.gitExecutable, args, cwd).stdout.trim();
  const optional = (cwd, ...args) => {
    const r = gitRun(s.gitExecutable, args, cwd, { allowFailure: true });
    return [r.status, r.stdout.trim()];
  };
  const oid = ref => optional(main, 'rev-parse', '--verify', ref);
  const registration = () => git(main, 'worktree', 'list', '--porcelain', '-z');
  function signature(cwd) {
    const files = new Set(git(cwd, 'ls-files', '-z').split('\0').filter(Boolean));
    files.add('local.txt');
    return {
      head: optional(cwd, 'rev-parse', '--verify', 'HEAD'),
      branch: optional(cwd, 'symbolic-ref', '-q', '--no-recurse', 'HEAD'),
      index: sha256(readFileSync(join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'index'))),
      files: [...files].map(p => [p, existsSync(join(cwd, p))
        ? sha256(readFileSync(join(cwd, p))) : null]),
      status: git(cwd, '--no-optional-locks', 'status', '--porcelain')
    };
  }
  // Exercise actual case aliases where available. On case-sensitive storage
  // create a second checkout of the exact ref to exercise the same invariant.
  function occupy(branch, cwd) {
    const alt = branch.replace(/^minimap\//, 'Minimap/');
    const alias = oid('refs/heads/' + alt)[0] === 0;
    if (alias) {
      if (cwd === main) git(main, 'switch', alt);
      else git(main, 'worktree', 'add', cwd, alt);
    } else {
      if (cwd !== main) git(main, 'worktree', 'add', '--detach', cwd, branch);
      git(cwd, 'symbolic-ref', 'HEAD', 'refs/heads/' + branch);
    }
    assert.equal(git(cwd, 'symbolic-ref', 'HEAD'), 'refs/heads/' + (alias ? alt : branch));
    assert.deepEqual(optional(cwd, 'rev-parse', '--verify', 'HEAD'), oid('refs/heads/' + branch));
    console.log('checkout:', alias ? 'case alias' : 'second exact checkout');
  }
  return { main, other, params, row, git, optional, oid, registration, signature, occupy };
}

async function verified(s) {
  const result = await s.executeRun(s.taskByKey('A'));
  assert.equal(result.verified.outcome, 'passed');
  return s.manager.getManagedByRun(s.projectId, s.missionId, result.created.runId);
}

function approve(s, managed) {
  const scope = { projectId: s.projectId, missionId: s.missionId };
  const decision = s.repository.createHumanDecision({
    ...scope, type: 'final_acceptance', title: 'M01', question: 'Clean A?', context: {},
    options: ['approve', 'reject'], riskLevel: 'low', requestedBy: 'owner',
    idempotencyKey: 'decision', requestId: 'decision'
  });
  s.repository.resolveHumanDecision({
    ...scope, decisionId: decision.id, outcome: 'approved', resolvedBy: 'owner',
    resolution: { reason: 'verified', workspaceIds: [managed.id], deleteBranches: true },
    idempotencyKey: 'approve', requestId: 'approve'
  });
  return decision.id;
}

function reopen(s) {
  s.database.close();
  const database = new DatabaseSync(s.databaseFile);
  database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  const { clock, runtimeMatrix, dataDir, worktreeRoot, gitExecutable, projectRepositoryAuthorizer } = s;
  const repository = createRepository({ database, clock, runtimeMatrix });
  const manager = createWorktreeManager({
    database, repository, clock, dataDir, worktreeRoot, gitExecutable, projectRepositoryAuthorizer,
    minFreeBytes: 1n, minFreePercent: 0
  });
  Object.assign(s, { database, repository, manager });
}

async function cleanupCase(s, id) {
  const { main, other, params, row, git, optional, oid, registration, signature, occupy } = helpers(s);
  const a = await verified(s);
  const ref = 'refs/heads/' + a.branch;
  const head = git(a.path, 'rev-parse', 'HEAD');
  const decisionId = approve(s, a);
  const clean = () => s.manager.cleanupWorkspace({
    ...params('cleanup'), workspaceId: a.id, decisionId
  });
  const events = () => row("SELECT count(*) n FROM run_events WHERE type='worktree.cleaned'").n;
  const state = () => row('SELECT state FROM managed_worktrees WHERE id=?', a.id).state;
  const operation = () => row("SELECT state,json_extract(evidence_json,'$.cleanupProgress.stage') stage,"
    + "json_extract(evidence_json,'$.receipt') receipt FROM worktree_operations WHERE operation_kind='cleanup'");
  const beforeMain = signature(main);
  if (id !== '93') {
    const lock = join(main, '.git', ref + '.lock');
    writeFileSync(lock, '', { flag: 'wx' });
    try { await assert.rejects(clean, { code: 'GIT_LOCKED' }); }
    finally { unlinkSync(lock); }
    assert.equal(existsSync(a.path), false);
    assert.deepEqual(oid(ref), [0, head]);
    assert.equal(operation().stage, 'branch_delete_intended');
    assert.equal(operation().state, 'git_applied');
    assert.equal(events(), 0);
  }
  switch (id) {
    case '87':
      git(main, 'worktree', 'add', '-b', 'personal', other, a.branch);
      git(main, 'symbolic-ref', ref, personal);
      assert.deepEqual(oid(personal), [0, head]);
      break;
    case '88':
    case '93':
      occupy(a.branch, other);
      break;
    case '89': {
      git(main, 'worktree', 'add', '-b', 'personal', other, 'main');
      mkdirSync(join(other, 'src/a'), { recursive: true });
      writeFileSync(join(other, output), 'conflicting user content\n');
      git(other, 'add', output);
      git(other, 'commit', '-m', 'personal');
      git(other, 'switch', a.branch);
      assert.equal(optional(other, 'rebase', 'personal')[0], 1);
      const name = git(other, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge/head-name');
      assert.equal(readFileSync(name, 'utf8').trim(), ref);
      assert.equal(optional(other, 'symbolic-ref', '-q', 'HEAD')[0], 1);
      break;
    }
    case '90':
      git(main, 'worktree', 'add', '--detach', other, head);
      break;
    case '91':
    case '92':
      git(main, 'symbolic-ref', ref, personal);
      assert.notEqual(oid(ref)[0], 0);
      break;
    case '94':
    case '99':
      git(main, 'branch', '-m', a.branch, 'saved');
      assert.notEqual(oid(ref)[0], 0);
      if (id === '94') {
        git(main, 'branch', a.branch, 'saved');
        assert.deepEqual(oid(ref), [0, head]);
      }
      break;
    case '95':
      git(main, 'pack-refs', '--all');
      assert.deepEqual(oid(ref), [0, head]);
      break;
    default: assert.fail('unknown fixture');
  }
  if (existsSync(other)) writeFileSync(join(other, 'local.txt'), 'untracked');
  const before = () => ({
    branch: oid(ref), link: optional(main, 'symbolic-ref', '-q', '--no-recurse', ref),
    personal: oid(personal), saved: oid('refs/heads/saved'), registration: registration(),
    managed: existsSync(a.path) ? signature(a.path) : null,
    other: existsSync(other) ? signature(other) : null
  });
  const initial = before();
  const op = operation();
  if (['90', '95'].includes(id)) {
    assert.equal((await clean()).branchDeleted, true);
    assert.equal((await clean()).replayed, true);
    assert.notEqual(oid(ref)[0], 0);
    assert.equal(state(), 'cleaned');
    assert.equal(operation().state, 'committed');
    assert.equal(events(), 1);
    if (initial.other) assert.deepEqual(signature(other), initial.other);
  } else {
    if (id === '92') {
      reopen(s);
      const scan = await s.manager.recoverOnStartup();
      assert.equal(scan.recoveredCount, 0);
      assert.equal(scan.blockedCount, 1);
      assert.equal(operation().state, 'manual');
    } else {
      const expected = ['88', '89'].includes(id) ? 'WORKTREE_CLEANUP_UNAVAILABLE'
        : ['94', '99'].includes(id) ? 'WORKTREE_RECOVERY_REQUIRED' : 'WORKTREE_IDENTITY_MISMATCH';
      await assert.rejects(clean, { code: expected });
      assert.deepEqual(operation(), op);
    }
    assert.deepEqual(before(), initial);
    assert.equal(state(), 'snapshot_ready');
    assert.equal(operation()?.receipt ?? null, null);
    assert.equal(events(), 0);
  }
  assert.deepEqual(signature(main), beforeMain);
}

for (const [id, name] of Object.entries({
  87: 'symref to checked out personal', 88: 'case alias during retry',
  89: 'conflicted rebase', 90: 'ordinary detached checkout',
  91: 'dangling symref during retry', 92: 'dangling symref on restart',
  93: 'case alias before first cleanup', 94: 'same OID recreation',
  95: 'packed branch'
})) scenario(id, name, cleanupCase);

async function resumeCase(s, id) {
  const { main, params, row, git, registration, signature, occupy } = helpers(s);
  await verified(s);
  const marker = join(s.root, 'step.fail');
  writeFileSync(marker, 'fail');
  const check = (key, code = 'process.exit(0)') => ({
    key, kind: key, executable: process.execPath, args: ['-e', code], timeoutMs: 15000
  });
  const manager = createIntegrationManager({
    ...s, worktreeManager: s.manager,
    stepChecks: [check('test', "if(require('node:fs').existsSync(" + JSON.stringify(marker)
      + "))process.exit(7)")],
    finalChecks: ['test', 'build', 'lint'].map(key => check(key))
  });
  const first = await manager.prepareFullIntegration(params('first'));
  assert.equal(first.state, 'checks_failed');
  const rollback = await manager.rollbackIntegration({
    ...params('rollback'), integrationId: first.integrationId
  });
  unlinkSync(marker);
  const target = row('SELECT w.path,w.branch FROM managed_worktrees w JOIN integration_bindings b '
    + 'ON b.workspace_id=w.id WHERE b.id=?', rollback.integrationId);
  if (id === '96') occupy(target.branch, main);
  else git(main, 'switch', '-c', 'personal', rollback.commit);
  const initial = signature(main);
  const tree = signature(target.path);
  const list = registration();
  const progress = () => row('SELECT current_commit,last_success_commit,'
    + '(SELECT count(*) FROM integration_commits WHERE integration_id=b.id) maps,'
    + '(SELECT count(*) FROM integration_checks WHERE integration_id=b.id) checks '
    + 'FROM integration_bindings b WHERE id=?', rollback.integrationId);
  const start = progress();
  assert.equal(start.maps, 0);
  assert.equal(start.checks, 0);
  assert.equal(initial.status, '');
  assert.deepEqual(initial.head, [0, rollback.commit]);
  assert.deepEqual(tree.head, initial.head);
  const resume = () => manager.prepareFullIntegration(params('resume'));
  if (id === '96') {
    await assert.rejects(resume, { code: 'WORKTREE_IDENTITY_MISMATCH' });
    assert.deepEqual(progress(), start);
    assert.deepEqual(signature(target.path), tree);
    assert.equal(registration(), list);
  } else {
    const advanced = await resume();
    assert.equal(advanced.verified, true);
    assert.equal(progress().maps, 1);
    assert.equal(progress().checks, 4);
    assert.notDeepEqual(signature(target.path).head, tree.head);
  }
  assert.deepEqual(signature(main), initial);
}

scenario('96', 'rollback target shared with primary', resumeCase);
scenario('97', 'rollback target separate from personal', resumeCase);

scenario('98', 'second checkout during Launcher preflight', async s => {
  const { other, occupy, signature, row, registration } = helpers(s);
  const run = await s.createRun(s.taskByKey('A'));
  const prepared = await s.prepareRun(run);
  await s.enqueueRun(run, prepared.version);
  const claim = await s.claimRun(run);
  const a = s.manager.getManagedByRun(s.projectId, s.missionId, run.runId);
  let before;
  s.adapter.preflight = async () => {
    occupy(a.branch, other);
    before = [signature(a.path), signature(other), registration()];
  };
  await assert.rejects(s.launchRun(run, claim.generation), { code: 'WORKTREE_IDENTITY_MISMATCH' });
  assert.ok(before);
  assert.deepEqual([signature(a.path), signature(other), registration()], before);
  assert.equal(s.adapterCounter.calls, 0);
  assert.equal(row("SELECT count(*) n FROM run_events WHERE run_id=? "
    + "AND type IN ('run.launch_requested','run.started')", run.runId).n, 0);
  assert.equal(row('SELECT state FROM agent_runs WHERE id=?', run.runId).state, 'dispatching');
}, { adapterOptions: { preflight: async () => {} } });

scenario('99', 'renamed after a known failed deletion', cleanupCase);

scenario('callback', 'second checkout in beforeApply', async s => {
  const { main, other, params, row, git, signature, occupy } = helpers(s);
  const source = await verified(s);
  const original = [signature(main), signature(source.path)];
  let calls = 0, target, initial;
  const manager = createIntegrationManager({
    ...s, worktreeManager: s.manager, stepChecks: [], finalChecks: [],
    beforeApply({ workspacePath }) {
      calls++;
      target = workspacePath;
      occupy(git(target, 'branch', '--show-current'), other);
      initial = [signature(target), signature(other)];
    }
  });
  await assert.rejects(manager.prepareFullIntegration(params('callback')), {
    code: 'WORKTREE_IDENTITY_MISMATCH'
  });
  assert.equal(calls, 1);
  assert.deepEqual([signature(main), signature(source.path)], original);
  assert.deepEqual([signature(target), signature(other)], initial);
  assert.equal(row('SELECT count(*) n FROM integration_commits').n, 0);
  assert.equal(row('SELECT count(*) n FROM integration_checks').n, 0);
});

let executed = 0;
for (const { id, name, test, options } of cases) {
  if (requested.size && !requested.has(id)) continue;
  const setup = await createWorktreeFixture({
    name: 'm01-' + id, workstreams: current => [workstream(current, 'A')], ...options
  });
  try {
    await test(setup, id);
    executed++;
    console.log('ok: M01', id, name);
  } finally {
    await setup.cleanup();
    assert.equal(existsSync(setup.root), false);
  }
}
assert.ok(executed > 0);
assert.equal(executed, requested.size || cases.length);
console.log('Worktree branch ownership passed:', executed);
