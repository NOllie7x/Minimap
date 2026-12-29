import { writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createRepository } from '../server/repository.js';
import { createWorktreeManager } from '../server/worktree-manager.js';

const payload = JSON.parse(process.argv[2]);
const database = new DatabaseSync(payload.databaseFile);
database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');

const clock = () => new Date(payload.now);
const repository = createRepository({ database, clock });
const manager = createWorktreeManager({
  database,
  dataDir: payload.dataDir,
  worktreeRoot: payload.worktreeRoot,
  gitExecutable: payload.gitExecutable,
  repository,
  clock,
  minFreeBytes: 1n,
  minFreePercent: 0,
  projectRepositoryAuthorizer: ({ projectId, repositoryPath, action }) => {
    if (projectId !== payload.projectId || repositoryPath !== payload.main) {
      throw new Error('unexpected repository authorization request');
    }
    if (action === 'cleanup-branch-delete') {
      writeSync(1, 'interrupt cleanup-branch-delete');
      process.exit(73);
    }
    return { allowed: true, configuredPath: payload.main };
  }
});

await manager.cleanupWorkspace(payload.req);
throw new Error('cleanup did not reach the branch-delete authorization point');
