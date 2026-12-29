#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import {
  createWorktreeFixture, gitRun
} from './worktree-test-fixture.mjs';

process.env.MINIMAP_TEST_TEMPLATE_CACHE = '1';

function migrationVersions(setup) {
  return setup.database.prepare(
    'SELECT version FROM schema_migrations ORDER BY version'
  ).all().map(row => Number(row.version));
}

function projectTitle(setup) {
  return setup.database.prepare(
    'SELECT title FROM projects WHERE id=?'
  ).get(setup.projectId).title;
}

async function main() {
  const a = await createWorktreeFixture({ name: 'template-isolation-a' });
  const b = await createWorktreeFixture({ name: 'template-isolation-b' });
  let c = null;
  try {
    const repoA = path.join(a.root, 'repo');
    const repoB = path.join(b.root, 'repo');
    assert.notEqual(a.root, b.root);
    assert.notEqual(repoA, repoB);
    assert.notEqual(a.databaseFile, b.databaseFile);
    assert.deepEqual(migrationVersions(a), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(migrationVersions(b), migrationVersions(a));
    const originalHead = gitRun(a.gitExecutable, ['rev-parse', 'HEAD'], repoA).stdout.trim();
    assert.match(originalHead, /^[0-9a-f]{40}$/);
    const originalTitleA = projectTitle(a);
    const originalTitleB = projectTitle(b);

    writeFileSync(path.join(repoA, 'README.md'), '# mutated by fixture A\n', 'utf8');
    unlinkSync(path.join(repoA, 'src', '.keep'));
    writeFileSync(path.join(repoA, '.git', 'fixture-a-only'), 'a', 'utf8');
    gitRun(a.gitExecutable, ['switch', '-c', 'fixture-a-branch'], repoA);
    a.database.prepare('UPDATE projects SET title=? WHERE id=?')
      .run('mutated by fixture A', a.projectId);
    a.database.prepare('DELETE FROM memberships WHERE project_id=?')
      .run(a.projectId);

    assert.equal(readFileSync(path.join(repoB, 'README.md'), 'utf8'), '# Worktree fixture\n');
    assert.equal(existsSync(path.join(repoB, 'src', '.keep')), true);
    assert.equal(existsSync(path.join(repoB, '.git', 'fixture-a-only')), false);
    assert.equal(gitRun(b.gitExecutable, ['rev-parse', 'HEAD'], repoB).stdout.trim(), originalHead);
    assert.equal(gitRun(b.gitExecutable, ['branch', '--show-current'], repoB).stdout.trim(), 'main');
    assert.equal(gitRun(b.gitExecutable, ['status', '--porcelain'], repoB).stdout.trim(), '');
    assert.equal(projectTitle(b), originalTitleB);
    assert.equal(b.database.prepare('SELECT count(*) n FROM memberships WHERE project_id=?')
      .get(b.projectId).n, 2);

    writeFileSync(path.join(repoB, 'README.md'), '# mutated by fixture B\n', 'utf8');
    b.database.prepare('UPDATE projects SET title=? WHERE id=?')
      .run('mutated by fixture B', b.projectId);
    assert.equal(readFileSync(path.join(repoA, 'README.md'), 'utf8'), '# mutated by fixture A\n');
    assert.equal(projectTitle(a), 'mutated by fixture A');

    await a.cleanup();
    assert.equal(existsSync(a.root), false);
    assert.equal(readFileSync(path.join(repoB, 'README.md'), 'utf8'), '# mutated by fixture B\n');
    assert.equal(projectTitle(b), 'mutated by fixture B');
    gitRun(b.gitExecutable, ['add', '--', 'README.md'], repoB);
    gitRun(b.gitExecutable, ['commit', '-m', 'fixture b remains writable'], repoB);
    assert.notEqual(gitRun(b.gitExecutable, ['rev-parse', 'HEAD'], repoB).stdout.trim(), originalHead);
    b.database.prepare('UPDATE projects SET title=? WHERE id=?')
      .run('fixture B still writable', b.projectId);
    assert.equal(projectTitle(b), 'fixture B still writable');

    c = await createWorktreeFixture({ name: 'template-isolation-c' });
    const repoC = path.join(c.root, 'repo');
    assert.equal(readFileSync(path.join(repoC, 'README.md'), 'utf8'), '# Worktree fixture\n');
    assert.equal(existsSync(path.join(repoC, 'src', '.keep')), true);
    assert.equal(existsSync(path.join(repoC, '.git', 'fixture-a-only')), false);
    assert.equal(gitRun(c.gitExecutable, ['branch', '--show-current'], repoC).stdout.trim(), 'main');
    assert.equal(gitRun(c.gitExecutable, ['status', '--porcelain'], repoC).stdout.trim(), '');
    assert.equal(projectTitle(c), originalTitleA.replace('template-isolation-a', 'template-isolation-c'));
    assert.deepEqual(migrationVersions(c), migrationVersions(b));
    console.log('ok: cached repository/database preparation is copied into independent writable fixtures');
  } finally {
    try { await a.cleanup(); } catch { /* may already be cleaned */ }
    try { await b.cleanup(); } catch { /* best effort */ }
    try { await c?.cleanup(); } catch { /* best effort */ }
  }
  console.log('Worktree fixture template isolation tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
