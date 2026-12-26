import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';

const now = '2026-12-26T12:00:00.000Z';
const scope = { projectId: 'p', missionId: 'm' };
const other = { projectId: 'p', missionId: 'm2' };
const foreign = { projectId: 'p2', missionId: 'foreign' };
function open(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}

function approve(repo, id, previous) {
  const plan = repo.createMissionPlan({
    ...scope, id, expectedLatestVersion: previous ? 1 : null, schemaVersion: 1, createdBy: 'tester',
    plan: { goal: 'Test', acceptance_criteria: ['OK'], assumptions: [], risks: [], open_questions: [],
      integration_strategy: 'review', workstreams: [{ key: 'one', title: 'First', scope: ['src/**'] }] }
  });
  repo.recordPlanValidationResult({ ...scope, planId: id, planHash: plan.planHash, schemaVersion: 1,
    validatorVersion: 'fixture', outcome: 'valid', errors: [], warnings: [] });
  const binding = { ...scope, expectedPlanVersion: plan.version, expectedPlanHash: plan.planHash };
  const decision = repo.createPlanApprovalDecision({ ...binding, planId: id, requestedBy: 'tester', title: 'Plan', question: 'OK?' });
  repo.resolvePlanApprovalDecision({ ...binding, decisionId: decision.id, expectedPlanId: id,
    expectedCurrentApprovedPlanId: previous, outcome: 'approved', resolvedBy: 'tester', resolution: { ok: true } });
}

function seed(db, repo) {
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  runMigrations(db);
  populate(db, repo);
}

function populate(db, repo) {
  for (const projectId of ['p','p2']) {
    db.prepare('INSERT INTO projects(id,prefix,title,owner,created_at) VALUES (?,?,?,?,?)').run(projectId, projectId, projectId, 'tester', now);
    repo.createProjectCharterVersion({ projectId, expectedCurrentVersion: null, schemaVersion: 1, charter: { goal: 'Test' }, createdBy: 'tester' });
  }
  for (const id of ['agent','second','foreignAgent']) {
    repo.createAgentProfile({ id, projectId: id === 'foreignAgent' ? 'p2' : 'p', name: id, role: 'developer',
      provider: id === 'second' ? 'other' : 'local', model: 'demo', executorType: 'cli',
      capabilities: { shell: true }, permissionScope: { write: ['src'] }, budget: { tokens: 42 }, credentialRef: 'env:TEST_KEY' });
  }
  for (const {projectId,missionId} of [scope,other,foreign]) {
    repo.createMission({ projectId, id: missionId, charterVersion: 1, workspaceRoot: '/test', goal: 'Test', createdBy: 'tester' });
  }
}

export {now, scope, other, foreign, open, approve, seed, populate};
