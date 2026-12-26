import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  buildAgentProfileSnapshot,
  canonicalJson,
  hashMissionPlan,
  hashProjectCharter,
  isValidCredentialReference
} from '../server/mission-domain.js';
import { createRepository } from '../server/repository.js';

const TEST_FILE = fileURLToPath(import.meta.url);
const SCHEMA_PATH = new URL('../schema.sql', import.meta.url);
const IS_WORKER = process.argv.includes('--worker');
const FIXED_NOW = '2030-01-01T00:00:00.000Z';
const INTERNAL_VALIDATOR = 'internal-test-fixture-not-a-validator';
let schemaSql = '';
let assertionCount = 0;

function expect(condition, message) {
  assertionCount += 1;
  if (!condition) throw new Error(`FAIL: ${message}`);
}

function expectThrows(fn, message, pattern = null) {
  let error = null;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  expect(Boolean(error), message);
  if (pattern) expect(pattern.test(String(error.message)), `${message} (message: ${error.message})`);
  return error;
}

function expectCode(fn, code, message) {
  const error = expectThrows(fn, message);
  expect(error.code === code, `${message} (expected ${code}, got ${error.code || 'no code'}: ${error.message})`);
  return error;
}

function seedProject(database, id, prefix, title = `Project ${prefix}`) {
  database.prepare(`
    INSERT INTO projects (id, prefix, title, visibility, owner, created_at, archived_at)
    VALUES (?, ?, ?, 'shared', 'owner', ?, NULL)
  `).run(id, prefix, title, FIXED_NOW);
}

function seedLegacyTask(database, {
  id,
  projectId = 'prj_a',
  prefix = 'PA',
  number = 1,
  state = 'ready',
  blockedBy = null
}) {
  database.prepare(`
    INSERT INTO tasks (
      id, project_id, project_prefix, project_number, record_kind, title, brief,
      dri, priority, due_at, current_step, state, version, created_at, updated_at,
      blocked_by, lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation,
      workspace, branch, archived_at, mission_id, workstream_key, source_plan_id
    ) VALUES (?, ?, ?, ?, 'work', ?, '', 'owner', 'normal', NULL, ?, ?, 1, ?, ?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL)
  `).run(
    id, projectId, prefix, number, `Task ${id}`, 'work', state,
    FIXED_NOW, FIXED_NOW, blockedBy
  );
}

function seedMissionTask(database, {
  id,
  projectId = 'prj_a',
  prefix = 'PA',
  number,
  missionId,
  planId,
  workstreamKey
}) {
  database.prepare(`
    INSERT INTO tasks (
      id, project_id, project_prefix, project_number, record_kind, title, brief,
      dri, priority, due_at, current_step, state, version, created_at, updated_at,
      blocked_by, lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation,
      workspace, branch, archived_at, mission_id, workstream_key, source_plan_id
    ) VALUES (?, ?, ?, ?, 'work', ?, '', 'owner', 'normal', NULL, 'work', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, ?, ?, ?)
  `).run(
    id, projectId, prefix, number, `Mission Task ${id}`,
    FIXED_NOW, FIXED_NOW, missionId, workstreamKey, planId
  );
}

function seedPeerAsk(database, {
  id,
  taskId,
  status = 'open'
}) {
  database.prepare(`
    INSERT INTO peer_asks (
      id, task_id, request_type, recipient_id, question, options_json,
      answer_json, status, created_by, created_at, answered_at
    ) VALUES (?, ?, 'question', 'peer', 'Need input', '[]', NULL, ?, 'owner', ?, NULL)
  `).run(id, taskId, status, FIXED_NOW);
}

function sampleCharter(overrides = {}) {
  return {
    goal: 'Ship the local MVP',
    constraints: ['single user', 'local Git'],
    acceptance_criteria: ['automated tests pass'],
    budget: { tokens: 10000, currency: 'USD' },
    ...overrides
  };
}

function samplePlan(overrides = {}) {
  return {
    goal: 'Deliver the Mission MVP',
    acceptance_criteria: ['tests pass'],
    assumptions: ['work happens locally'],
    risks: [],
    open_questions: [],
    integration_strategy: 'review and merge approved work',
    workstreams: [
      {
        key: 'api',
        title: 'API slice',
        scope: ['server/**']
      }
    ],
    ...overrides
  };
}

function createMemoryContext({ now = FIXED_NOW, projects = true } = {}) {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec(schemaSql);
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (9, ?)').run(now);
  if (projects) {
    seedProject(database, 'prj_a', 'PA');
    seedProject(database, 'prj_b', 'PB');
  }
  let clock = now;
  const repository = createRepository({
    database,
    clock: () => new Date(clock)
  });
  return {
    database,
    repository,
    advance(milliseconds) {
      clock = new Date(Date.parse(clock) + milliseconds).toISOString();
    },
    get now() {
      return clock;
    }
  };
}

function withContext(options, run) {
  if (typeof options === 'function') {
    run = options;
    options = {};
  }
  const context = createMemoryContext(options);
  try {
    run(context);
  } finally {
    context.database.close();
  }
}

function createCharter(repository, {
  id = 'charter_1',
  projectId = 'prj_a',
  expectedCurrentVersion = null,
  schemaVersion = 1,
  charter = sampleCharter(),
  createdBy = 'owner'
} = {}) {
  return repository.createProjectCharterVersion({
    id,
    projectId,
    expectedCurrentVersion,
    schemaVersion,
    charter,
    createdBy
  });
}

function createProfile(repository, {
  id = 'profile_1',
  projectId = 'prj_a',
  name = 'builder',
  role = 'implementer',
  provider = 'openai',
  executorType = 'codex',
  model = 'gpt-test',
  reasoningLevel = 'high',
  capabilities = { fs: 'unknown', shell: 'unknown' },
  permissionScope = { workspace: 'project', network: false },
  budget = { tokens: 5000 },
  credentialRef = 'env:OPENAI_API_KEY'
} = {}) {
  return repository.createAgentProfile({
    id,
    projectId,
    name,
    role,
    provider,
    executorType,
    model,
    reasoningLevel,
    capabilities,
    permissionScope,
    budget,
    credentialRef
  });
}

function createMissionFoundation(repository, {
  projectId = 'prj_a',
  missionId = 'mission_1',
  charterId = 'charter_1',
  profileId = 'profile_1',
  charter = sampleCharter(),
  concurrencyLimit = 1
} = {}) {
  const charterRecord = createCharter(repository, {
    id: charterId,
    projectId,
    charter
  });
  const profile = createProfile(repository, {
    id: profileId,
    projectId
  });
  const mission = repository.createMission({
    id: missionId,
    projectId,
    charterVersion: charterRecord.version,
    goal: 'Deliver the Mission MVP',
    workspaceRoot: 'C:/isolated/minimap-workspace',
    baseCommit: '0123456789abcdef',
    leadAgentId: profile.id,
    concurrencyLimit,
    budget: { tokens: 20000 },
    createdBy: 'owner'
  });
  return { charter: charterRecord, profile, mission };
}

function createDraftPlan(repository, mission, {
  id,
  expectedLatestVersion,
  schemaVersion = 1,
  plan = samplePlan(),
  createdBy = 'owner'
}) {
  return repository.createMissionPlan({
    id,
    projectId: mission.projectId,
    missionId: mission.id,
    expectedLatestVersion,
    schemaVersion,
    plan,
    createdBy
  });
}

function recordValidation(repository, plan, {
  outcome = 'valid',
  errors = outcome === 'invalid' ? [{ code: 'TEST_INVALID', message: 'fixture' }] : [],
  warnings = []
} = {}) {
  return repository.recordPlanValidationResult({
    projectId: plan.projectId,
    missionId: plan.missionId,
    planId: plan.id,
    planHash: plan.planHash,
    schemaVersion: plan.schemaVersion,
    validatorVersion: INTERNAL_VALIDATOR,
    outcome,
    errors,
    warnings
  });
}

function createValidatedPlan(repository, mission, {
  id,
  expectedLatestVersion,
  plan,
  schemaVersion = 1,
  outcome = 'valid',
  errors,
  warnings
} = {}) {
  const draft = createDraftPlan(repository, mission, {
    id,
    expectedLatestVersion,
    schemaVersion,
    plan
  });
  return recordValidation(repository, draft, { outcome, errors, warnings });
}

function createApprovalDecision(repository, plan, {
  id,
  expiresAt = null,
  requestedBy = 'planner',
  title = 'Approve plan',
  question = 'Approve this exact Mission Plan version?'
} = {}) {
  return repository.createPlanApprovalDecision({
    id,
    projectId: plan.projectId,
    missionId: plan.missionId,
    planId: plan.id,
    expectedPlanVersion: plan.version,
    expectedPlanHash: plan.planHash,
    requestedBy,
    title,
    question,
    context: { note: 'approval binding fixture' },
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' }
    ],
    riskLevel: 'medium',
    expiresAt
  });
}

function resolveApproval(repository, decision, plan, {
  outcome = 'approved',
  expectedCurrentApprovedPlanId = null,
  resolvedBy = 'project-owner',
  resolution = { outcome, note: 'reviewed' },
  expectedPlanId = plan.id,
  expectedPlanVersion = plan.version,
  expectedPlanHash = plan.planHash
} = {}) {
  return repository.resolvePlanApprovalDecision({
    decisionId: decision.id,
    projectId: plan.projectId,
    missionId: plan.missionId,
    expectedPlanId,
    expectedPlanVersion,
    expectedPlanHash,
    expectedCurrentApprovedPlanId,
    outcome,
    resolvedBy: outcome === 'cancelled' || outcome === 'expired' ? resolvedBy : resolvedBy,
    resolution
  });
}

function approvePlan(repository, plan, {
  decisionId,
  expectedCurrentApprovedPlanId = null,
  resolvedBy = 'project-owner'
} = {}) {
  const decision = createApprovalDecision(repository, plan, {
    id: decisionId ?? `approval_${plan.id}`
  });
  return resolveApproval(repository, decision, plan, {
    outcome: 'approved',
    expectedCurrentApprovedPlanId,
    resolvedBy
  });
}

function integrityIsClean(database, label) {
  const integrity = database.prepare('PRAGMA integrity_check').all();
  expect(integrity.length === 1 && integrity[0].integrity_check === 'ok', `${label}: integrity_check is ok`);
  const foreignKeys = database.prepare('PRAGMA foreign_key_check').all();
  expect(foreignKeys.length === 0, `${label}: foreign_key_check has no violations`);
}

function observeDatabase(database) {
  const events = [];
  return {
    events,
    database: {
      exec(sql) {
        const normalized = sql.trim().replace(/\s+/g, ' ');
        events.push({ phase: 'exec:start', sql: normalized });
        try {
          database.exec(sql);
          events.push({ phase: 'exec:ok', sql: normalized });
        } catch (error) {
          events.push({
            phase: 'exec:error',
            sql: normalized,
            message: error.message,
            code: error.code ?? null
          });
          throw error;
        }
      },
      prepare(sql) {
        const normalized = sql.trim().replace(/\s+/g, ' ');
        const statement = database.prepare(sql);
        return {
          get(...values) {
            return statement.get(...values);
          },
          all(...values) {
            return statement.all(...values);
          },
          run(...values) {
            events.push({ phase: 'run:start', sql: normalized });
            try {
              const result = statement.run(...values);
              events.push({
                phase: 'run:ok',
                sql: normalized,
                changes: Number(result.changes)
              });
              return result;
            } catch (error) {
              events.push({
                phase: 'run:error',
                sql: normalized,
                message: error.message,
                code: error.code ?? null
              });
              throw error;
            }
          }
        };
      }
    }
  };
}

function workerInvoke(repository, method, args) {
  switch (method) {
    case 'createProjectCharterVersion':
      return repository.createProjectCharterVersion(args);
    case 'createMissionPlan':
      return repository.createMissionPlan(args);
    case 'updateAgentProfile':
      return repository.updateAgentProfile(args.projectId, args.profileId, args.patch);
    case 'createHumanDecision':
      return repository.createHumanDecision(args);
    case 'resolveHumanDecision':
      return repository.resolveHumanDecision(args);
    case 'resolvePlanApprovalDecision':
      return repository.resolvePlanApprovalDecision(args);
    default:
      throw new Error(`Unsupported worker method: ${method}`);
  }
}

async function workerMain() {
  const databaseFile = process.argv[process.argv.indexOf('--worker') + 1];
  const database = new DatabaseSync(databaseFile);
  database.exec('PRAGMA foreign_keys = ON');
  database.exec('PRAGMA busy_timeout = 5000');
  const repository = createRepository({
    database,
    clock: () => new Date(FIXED_NOW)
  });
  let buffer = '';
  process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      let response;
      try {
        response = {
          id: message.id,
          ok: true,
          result: workerInvoke(repository, message.method, message.args)
        };
      } catch (error) {
        response = {
          id: message.id,
          ok: false,
          error: {
            status: error.status ?? null,
            code: error.code ?? null,
            message: error.message
          }
        };
      }
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
  process.stdin.on('end', () => database.close());
}

class WorkerClient {
  constructor(databaseFile) {
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.child = spawn(process.execPath, ['--no-warnings', TEST_FILE, '--worker', databaseFile], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.onStdout(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    this.child.on('error', (error) => this.readyReject(error));
    this.child.on('exit', (code) => {
      const error = new Error(`Worker exited with code ${code}: ${this.stderr}`);
      this.readyReject(error);
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    });
  }

  onStdout(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.ready === true) {
        this.readyResolve();
        continue;
      }
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      clearTimeout(entry.timer);
      this.pending.delete(message.id);
      entry.resolve(message);
    }
  }

  async invoke(method, args) {
    await this.ready;
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Worker timed out on ${method}: ${this.stderr}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, method, args })}\n`);
    });
  }

  async close() {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.child.stdin.end();
    await exited;
  }
}

function assertOneSuccess(outcomes, expectedCode, message) {
  const successes = outcomes.filter((outcome) => outcome.ok);
  const failures = outcomes.filter((outcome) => !outcome.ok);
  expect(successes.length === 1 && failures.length === 1, `${message}: one success and one conflict`);
  expect(
    failures[0]?.error?.code === expectedCode,
    `${message}: loser fails with ${expectedCode} (got ${failures[0]?.error?.code || 'none'})`
  );
}

function runDomainUtilityTests() {
  const planA = {
    goal: 'Deliver',
    nested: { z: 2, a: { y: 1, x: 0 } },
    items: ['first', 'second']
  };
  const planB = {
    items: ['first', 'second'],
    nested: { a: { x: 0, y: 1 }, z: 2 },
    goal: 'Deliver'
  };
  expect(
    hashMissionPlan({ schema_version: 1, plan: planA }) === hashMissionPlan({ schema_version: 1, plan: planB }),
    'Canonical object key order does not affect Plan Hash'
  );
  expect(
    canonicalJson(planA) === canonicalJson(planB),
    'canonicalJson recursively sorts object keys'
  );
  expect(
    hashMissionPlan({ schema_version: 1, plan: { items: [2, 1] } })
      !== hashMissionPlan({ schema_version: 1, plan: { items: [1, 2] } }),
    'Array order affects Plan Hash'
  );
  expect(
    hashMissionPlan({ schema_version: 1, plan: { value: 1 } })
      !== hashMissionPlan({ schema_version: 2, plan: { value: 1 } }),
    'Plan schema_version participates in Plan Hash'
  );
  expect(
    hashProjectCharter({ schema_version: 1, charter: { value: 1 } })
      !== hashMissionPlan({ schema_version: 1, plan: { value: 1 } }),
    'Charter and Plan domain prefixes isolate identical payloads'
  );

  const charterVector = {
    schema_version: 1,
    charter: {
      goal: 'Ship',
      constraints: ['local'],
      budget: { tokens: 1000, currency: 'USD' }
    }
  };
  const planVector = {
    schema_version: 2,
    plan: {
      goal: 'Deliver',
      acceptance_criteria: ['tests'],
      workstreams: [{
        key: 'api',
        depends_on: [],
        scope: ['src/**']
      }]
    }
  };
  expect(
    hashProjectCharter(charterVector) === '3e94704cd8c0c4be7ee30ecd08d54bb86e748f56cfcfa7fb73622a780bce53c7',
    'Project Charter fixed SHA-256 test vector matches'
  );
  expect(
    hashMissionPlan(planVector) === 'bfebefce6557256dcde70bf3ede198387eb89faf945e3832bad206dd7a8286ec',
    'Mission Plan fixed SHA-256 test vector matches'
  );

  expectThrows(() => canonicalJson({ value: undefined }), 'canonicalJson rejects undefined object values');
  expectThrows(() => canonicalJson([undefined]), 'canonicalJson rejects undefined array values');
  expectThrows(() => canonicalJson({ value: Number.NaN }), 'canonicalJson rejects NaN');
  expectThrows(() => canonicalJson({ value: Number.POSITIVE_INFINITY }), 'canonicalJson rejects Infinity');
  expectThrows(() => canonicalJson({ value: 1n }), 'canonicalJson rejects BigInt');
  expectThrows(() => canonicalJson(new Date()), 'canonicalJson rejects non-plain objects');
  const sparse = [];
  sparse.length = 1;
  expectThrows(() => canonicalJson(sparse), 'canonicalJson rejects sparse arrays');
  const circular = {};
  circular.self = circular;
  expectThrows(() => canonicalJson(circular), 'canonicalJson rejects circular references');
  const withArrayProperty = [];
  withArrayProperty.extra = true;
  expectThrows(() => canonicalJson(withArrayProperty), 'canonicalJson rejects non-index array properties');
  expect(
    canonicalJson({ text: '中文\n"quoted"\\path' }) === '{"text":"中文\\n\\"quoted\\"\\\\path"}',
    'canonicalJson preserves Unicode and escaping semantics'
  );

  const sourceProfile = {
    id: 'profile_snapshot',
    version: 3,
    name: 'builder',
    role: 'implementer',
    provider: 'openai',
    executorType: 'codex',
    model: 'gpt-test',
    reasoningLevel: 'high',
    capabilities: { nested: { supported: 'unknown' } },
    permissionScope: { workspace: 'project' },
    budget: { tokens: 1000 },
    credentialRef: 'env:OPENAI_API_KEY',
    apiKey: 'sk-plaintext-must-not-appear'
  };
  const snapshot = buildAgentProfileSnapshot(sourceProfile);
  expect(snapshot.snapshot_schema_version === 1 && snapshot.profile_id === 'profile_snapshot', 'Snapshot includes schema and profile identity');
  expect(snapshot.profile_version === 3 && snapshot.credential_ref === 'env:OPENAI_API_KEY', 'Snapshot includes configuration version and opaque credential reference');
  expect(!('apiKey' in snapshot), 'Snapshot whitelist excludes arbitrary secret fields');
  expect(!canonicalJson(snapshot).includes('sk-plaintext'), 'Snapshot never serializes plaintext credential content');
  sourceProfile.capabilities.nested.supported = 'supported';
  expect(snapshot.capabilities.nested.supported === 'unknown', 'Snapshot is isolated from source nested mutation');
  snapshot.permission_scope.workspace = 'machine';
  expect(sourceProfile.permissionScope.workspace === 'project', 'Snapshot nested mutation does not mutate source');
  expect(isValidCredentialReference('env:OPENAI_API_KEY'), 'env credential reference is accepted');
  expect(isValidCredentialReference('keychain:provider/prod'), 'keychain credential reference is accepted');
  expect(!isValidCredentialReference('sk-live-plaintext'), 'Plaintext credential content is rejected');
  expectThrows(
    () => buildAgentProfileSnapshot({ ...sourceProfile, credentialRef: 'sk-plaintext' }),
    'Snapshot builder rejects plaintext credential content'
  );
  expectThrows(
    () => buildAgentProfileSnapshot({ ...sourceProfile, capabilities: null }),
    'Snapshot builder rejects null capability objects instead of silently coercing them'
  );

  const structuredFingerprintInput = {
    version: 1,
    method: 'POST',
    path: '/api/v1/tasks',
    query: [['project', ['P1']]],
    body: {
      title: 'A',
      project: 'P1',
      nested: { b: 2, a: 1 },
      list: [1, 2]
    }
  };
  const canonicalFingerprintInput = canonicalJson(structuredFingerprintInput);
  expect(
    canonicalFingerprintInput
      === '{"body":{"list":[1,2],"nested":{"a":1,"b":2},"project":"P1","title":"A"},"method":"POST","path":"/api/v1/tasks","query":[["project",["P1"]]],"version":1}',
    'Shared canonicalJson preserves the existing HTTP fingerprint canonical input'
  );
  const httpFingerprint = crypto
    .createHash('sha256')
    .update(`minimap-idempotency-v1\n${canonicalFingerprintInput}`, 'utf8')
    .digest('hex');
  expect(
    httpFingerprint === 'db19cc202347f4c9ddae31dda26f76d1b1d1c8c481fa50ba59025c2580b247f9',
    'Existing HTTP idempotency fingerprint fixed vector remains compatible'
  );
}

function runCharterTests() {
  withContext(({ repository, database }) => {
    const charter1 = createCharter(repository, { id: 'charter_a1' });
    expect(charter1.version === 1 && /^[0-9a-f]{64}$/.test(charter1.charterHash), 'First Project Charter version is 1 with a SHA-256 hash');
    expect(repository.getProjectCharter('prj_a', 1)?.charter.goal === charter1.charter.goal, 'Charter can be read by Project and version');
    expect(repository.getLatestProjectCharter('prj_a')?.id === charter1.id, 'Latest Charter is returned');
    expect(repository.getProjectCharter('prj_b', 1) === null, 'Charter lookup is isolated by Project');

    const charter2 = createCharter(repository, {
      id: 'charter_a2',
      expectedCurrentVersion: 1,
      charter: sampleCharter({ constraints: ['local Git', 'no network'] })
    });
    expect(charter2.version === 2, 'Subsequent Charter version increments atomically');
    expect(repository.listProjectCharters('prj_a').map((item) => item.version).join(',') === '1,2', 'Charter versions preserve insertion order');
    expectCode(
      () => createCharter(repository, {
        id: 'charter_stale',
        expectedCurrentVersion: 1,
        charter: sampleCharter({ goal: 'stale' })
      }),
      'CHARTER_VERSION_CONFLICT',
      'Stale expectedCurrentVersion is rejected'
    );
    expectCode(
      () => repository.createProjectCharterVersion({
        projectId: 'prj_a',
        schemaVersion: 1,
        charter: sampleCharter(),
        createdBy: 'owner'
      }),
      'INVALID_CHARTER_EXPECTATION',
      'Charter creation requires an explicit expectedCurrentVersion'
    );

    const mission = repository.createMission({
      id: 'mission_charter_ref',
      projectId: 'prj_a',
      charterVersion: 1,
      goal: 'Keep charter reference',
      workspaceRoot: 'C:/isolated/charter-ref',
      createdBy: 'owner'
    });
    createCharter(repository, {
      id: 'charter_a3',
      expectedCurrentVersion: 2,
      charter: sampleCharter({ goal: 'Third charter' })
    });
    expect(repository.getMission('prj_a', mission.id).charterVersion === 1, 'New Charter version does not rewrite an existing Mission reference');

    expectCode(
      () => repository.createMission({
        id: 'mission_wrong_charter_project',
        projectId: 'prj_b',
        charterVersion: 1,
        goal: 'Cannot borrow another Project charter',
        workspaceRoot: 'C:/isolated/wrong-project',
        createdBy: 'owner'
      }),
      'CHARTER_NOT_FOUND',
      'Mission cannot reference a Charter that exists only in another Project'
    );
    expectThrows(
      () => database.prepare('UPDATE project_charters SET charter_json = ? WHERE id = ?')
        .run(JSON.stringify(sampleCharter({ goal: 'mutated' })), 'charter_a1'),
      'Charter content is immutable after insertion',
      /immutable/i
    );
    expectThrows(
      () => database.prepare('DELETE FROM project_charters WHERE id = ?').run('charter_a1'),
      'Charter versions cannot be deleted',
      /cannot be deleted/i
    );

    database.exec('DROP TRIGGER project_charters_v9_immutable_update');
    database.prepare('UPDATE project_charters SET charter_json = ? WHERE id = ?')
      .run(JSON.stringify(sampleCharter({ goal: 'tampered' })), 'charter_a1');
    expectCode(
      () => repository.getProjectCharter('prj_a', 1),
      'CHARTER_HASH_MISMATCH',
      'Repository detects stored Charter content and hash mismatch'
    );
    integrityIsClean(database, 'Charter tests');
  });
}

function runProfileTests() {
  withContext(({ repository, database }) => {
    const profile = repository.createAgentProfile({
      id: 'profile_a',
      projectId: 'prj_a',
      name: 'builder',
      role: 'implementer',
      provider: 'openai',
      executorType: 'codex',
      model: 'gpt-test',
      reasoningLevel: 'high',
      capabilities: { nested: { value: 1 } },
      permissionScope: { workspace: 'project' },
      budget: { tokens: 1000 },
      credentialRef: 'env:PROVIDER_KEY',
      apiKey: 'sk-must-not-be-stored'
    });
    expect(profile.version === 1 && profile.status === 'active', 'Agent Profile starts active at version 1');
    expect(!('apiKey' in profile) && !JSON.stringify(profile).includes('sk-must-not-be-stored'), 'Agent Profile ignores plaintext credential fields');
    const snapshot1 = repository.buildAgentProfileSnapshot('prj_a', profile.id);
    expect(snapshot1.profile_version === 1 && snapshot1.credential_ref === 'env:PROVIDER_KEY', 'Repository Snapshot uses current Profile configuration');

    const noOp = repository.updateAgentProfile('prj_a', profile.id, { expectedVersion: 1 });
    expect(noOp.version === 1 && noOp.updatedAt === profile.updatedAt, 'No-op Profile update does not increment version');
    const updated = repository.updateAgentProfile('prj_a', profile.id, {
      expectedVersion: 1,
      provider: 'anthropic',
      capabilities: { nested: { value: 2 } }
    });
    expect(updated.version === 2 && updated.provider === 'anthropic', 'Actual Profile change increments version atomically');
    expectCode(
      () => repository.updateAgentProfile('prj_a', profile.id, { expectedVersion: 1 }),
      'PROFILE_VERSION_CONFLICT',
      'Stale expectedVersion is rejected even for a no-op patch'
    );
    expectCode(
      () => repository.updateAgentProfile('prj_a', profile.id, { expectedVersion: 2, name: 'renamed' }),
      'INVALID_PROFILE_UPDATE',
      'Agent Profile name is stable and cannot be renamed'
    );
    expectCode(
      () => repository.updateAgentProfile('prj_a', profile.id, {
        expectedVersion: 2,
        credentialRef: 'sk-plaintext'
      }),
      'INVALID_CREDENTIAL_REFERENCE',
      'Profile update rejects plaintext credential content'
    );
    expect(snapshot1.profile_version === 1 && snapshot1.provider === 'openai' && snapshot1.capabilities.nested.value === 1, 'Previously built Snapshot is unaffected by later Profile updates');
    const snapshot2 = repository.buildAgentProfileSnapshot('prj_a', profile.id);
    expect(snapshot2.profile_version === 2 && snapshot2.provider === 'anthropic', 'New Snapshot reflects updated Profile');
    expect(repository.listAgentProfiles('prj_a').length === 1, 'Agent Profile list is scoped to Project');
    expect(repository.listAgentProfiles('prj_b').length === 0, 'Agent Profile list does not cross Projects');
    expect(repository.getAgentProfile('prj_b', profile.id) === null, 'Cross-Project Profile lookup is empty');
    expectCode(
      () => repository.updateAgentProfile('prj_b', profile.id, { expectedVersion: 2, model: 'other' }),
      'AGENT_PROFILE_NOT_FOUND',
      'Cross-Project Profile update is rejected'
    );
    expectThrows(
      () => database.prepare('UPDATE agent_profiles SET id = ? WHERE id = ?').run('profile_mutated', profile.id),
      'Agent Profile identity and Project fields are immutable',
      /immutable/i
    );
    expectCode(
      () => createProfile(repository, { id: 'profile_secret', name: 'secret', credentialRef: 'plain-token' }),
      'INVALID_CREDENTIAL_REFERENCE',
      'Profile creation rejects non-reference credential content'
    );
    integrityIsClean(database, 'Agent Profile tests');
  });
}

function runMissionTests() {
  withContext(({ repository, database }) => {
    const { mission, profile } = createMissionFoundation(repository, {
      missionId: 'mission_main',
      charterId: 'charter_main',
      profileId: 'profile_main',
      concurrencyLimit: 2
    });
    expect(
      mission.state === 'draft'
        && mission.concurrencyLimit === 2
        && mission.charterVersion === 1
        && mission.leadAgentId === profile.id,
      'Mission is created in draft state with a fixed Charter and Lead Agent'
    );
    expect(repository.getMission('prj_a', mission.id)?.goal === mission.goal, 'Mission can be read within its Project');
    expect(repository.getMission('prj_b', mission.id) === null, 'Mission lookup is scoped to Project');

    for (const concurrencyLimit of [0, 4, 1.5]) {
      expectCode(
        () => repository.createMission({
          id: `mission_bad_limit_${concurrencyLimit}`,
          projectId: 'prj_a',
          charterVersion: 1,
          goal: 'Invalid concurrency',
          workspaceRoot: 'C:/isolated/invalid',
          concurrencyLimit,
          createdBy: 'owner'
        }),
        'INVALID_MISSION',
        `Mission rejects concurrencyLimit ${concurrencyLimit}`
      );
    }
    expectCode(
      () => repository.createMission({
        id: 'mission_bad_budget',
        projectId: 'prj_a',
        charterVersion: 1,
        goal: 'Invalid budget',
        workspaceRoot: 'C:/isolated/invalid',
        budget: [],
        createdBy: 'owner'
      }),
      'INVALID_MISSION',
      'Mission rejects non-object budget JSON'
    );

    seedProject(database, 'prj_other', 'PO');
    const otherCharter = createCharter(repository, {
      id: 'charter_other',
      projectId: 'prj_other',
      charter: sampleCharter({ goal: 'Other project' })
    });
    const otherProfile = createProfile(repository, {
      id: 'profile_other',
      projectId: 'prj_other',
      name: 'other-builder'
    });
    expect(otherCharter.version === 1, 'Second Project can have its own Charter version 1');
    expectCode(
      () => repository.createMission({
        id: 'mission_cross_lead',
        projectId: 'prj_a',
        charterVersion: 1,
        goal: 'Cross-project lead',
        workspaceRoot: 'C:/isolated/cross-lead',
        leadAgentId: otherProfile.id,
        createdBy: 'owner'
      }),
      'LEAD_AGENT_NOT_FOUND',
      'Mission rejects a Lead Agent from another Project'
    );

    database.prepare("UPDATE agent_profiles SET status = 'disabled' WHERE id = ?").run(profile.id);
    expectCode(
      () => repository.createMission({
        id: 'mission_inactive_lead',
        projectId: 'prj_a',
        charterVersion: 1,
        goal: 'Inactive lead',
        workspaceRoot: 'C:/isolated/inactive-lead',
        leadAgentId: profile.id,
        createdBy: 'owner'
      }),
      'LEAD_AGENT_UNAVAILABLE',
      'Mission rejects an inactive Lead Agent'
    );
    database.prepare("UPDATE agent_profiles SET status = 'active' WHERE id = ?").run(profile.id);

    const updated = repository.updateMissionDraft('prj_a', mission.id, {
      goal: 'Updated draft goal',
      concurrencyLimit: 3,
      budget: { tokens: 30000 }
    });
    expect(
      updated.goal === 'Updated draft goal'
        && updated.concurrencyLimit === 3
        && updated.charterVersion === 1
        && updated.state === 'draft',
      'Mission draft update changes only whitelisted draft metadata'
    );
    for (const patch of [{ state: 'running' }, { projectId: 'prj_b' }, { charterVersion: 2 }]) {
      expectCode(
        () => repository.updateMissionDraft('prj_a', mission.id, patch),
        'INVALID_MISSION_UPDATE',
        `Mission draft update rejects forbidden field ${Object.keys(patch)[0]}`
      );
    }

    const secondMission = repository.createMission({
      id: 'mission_non_draft',
      projectId: 'prj_a',
      charterVersion: 1,
      goal: 'Non draft fixture',
      workspaceRoot: 'C:/isolated/non-draft',
      createdBy: 'owner'
    });
    database.prepare("UPDATE missions SET state = 'planning' WHERE id = ?").run(secondMission.id);
    expectCode(
      () => repository.updateMissionDraft('prj_a', secondMission.id, { goal: 'Not allowed' }),
      'MISSION_NOT_DRAFT',
      'Non-draft Mission cannot use the draft update method'
    );

    const plan = createDraftPlan(repository, mission, {
      id: 'plan_locking_context',
      expectedLatestVersion: null
    });
    expect(plan.version === 1, 'Draft Plan fixture exists before Mission context lock test');
    expectCode(
      () => repository.updateMissionDraft('prj_a', mission.id, { budget: { tokens: 1 } }),
      'MISSION_PLAN_CONTEXT_LOCKED',
      'Mission plan-context fields are locked after a Plan exists'
    );
    integrityIsClean(database, 'Mission tests');
  });
}

function runPlanTests() {
  withContext(({ repository, database }) => {
    const { mission } = createMissionFoundation(repository, {
      missionId: 'mission_plan',
      charterId: 'charter_plan',
      profileId: 'profile_plan'
    });
    const plan1 = createDraftPlan(repository, mission, {
      id: 'plan_1',
      expectedLatestVersion: null,
      plan: samplePlan({
        nested: { z: 2, a: 1 },
        workstreams: [{ title: 'API', key: 'api' }]
      })
    });
    expect(plan1.version === 1 && plan1.status === 'draft', 'First Mission Plan starts as draft version 1');
    expect(/^[0-9a-f]{64}$/.test(plan1.planHash), 'Mission Plan has a 64-character lowercase SHA-256 hash');
    const plan2 = createDraftPlan(repository, mission, {
      id: 'plan_2',
      expectedLatestVersion: 1,
      plan: samplePlan({
        workstreams: [{ key: 'api', title: 'API' }],
        nested: { a: 1, z: 2 }
      })
    });
    expect(plan2.version === 2, 'Plan versions increase monotonically inside a Mission');
    expect(plan2.planHash === plan1.planHash, 'Identical content in different Plan versions retains the same content hash');
    expect(
      repository.getLatestMissionPlan('prj_a', mission.id)?.id === plan2.id
        && repository.listMissionPlans('prj_a', mission.id).length === 2,
      'Latest and list Plan reads return stable version identity'
    );
    expectCode(
      () => createDraftPlan(repository, mission, {
        id: 'plan_stale',
        expectedLatestVersion: 1
      }),
      'PLAN_VERSION_CONFLICT',
      'Stale expectedLatestVersion is rejected'
    );
    for (const invalidField of [
      { version: 1 },
      { planHash: plan1.planHash },
      { status: 'approved' },
      { validationResult: { outcome: 'valid' } }
    ]) {
      expectCode(
        () => repository.createMissionPlan({
          id: `plan_forbidden_${Object.keys(invalidField)[0]}`,
          projectId: mission.projectId,
          missionId: mission.id,
          expectedLatestVersion: 2,
          schemaVersion: 1,
          plan: samplePlan(),
          createdBy: 'owner',
          ...invalidField
        }),
        'INVALID_PLAN',
        `Plan creation rejects caller-supplied ${Object.keys(invalidField)[0]}`
      );
    }
    expect(
      repository.verifyMissionPlanHash(plan1) === plan1.planHash,
      'verifyMissionPlanHash recomputes and matches stored Plan content'
    );
    expectCode(
      () => repository.verifyMissionPlanHash({
        schemaVersion: plan1.schemaVersion,
        plan: samplePlan({ goal: 'different content' }),
        planHash: plan1.planHash
      }),
      'PLAN_HASH_MISMATCH',
      'verifyMissionPlanHash rejects content that does not match the expected hash'
    );

    expectCode(
      () => recordValidation(repository, plan1, {
        outcome: 'valid',
        errors: [{ code: 'SHOULD_NOT_EXIST' }]
      }),
      'INVALID_PLAN_VALIDATION',
      'A valid validation result cannot contain errors'
    );
    expectCode(
      () => recordValidation(repository, plan1, { outcome: 'invalid', errors: [] }),
      'INVALID_PLAN_VALIDATION',
      'An invalid validation result requires at least one error'
    );
    const validated1 = recordValidation(repository, plan1, {
      outcome: 'valid',
      warnings: [{ code: 'INTERNAL_FIXTURE_WARNING' }]
    });
    expect(
      validated1.status === 'valid'
        && validated1.validationResult?.validator_version === INTERNAL_VALIDATOR
        && validated1.validationResult?.plan_id === plan1.id
        && validated1.validationResult?.plan_hash === plan1.planHash
        && validated1.validationResult?.schema_version === plan1.schemaVersion
        && validated1.validationResult?.errors.length === 0
        && validated1.validationResult?.warnings.length === 1,
      'Validation result is explicitly bound to Plan ID, Hash, Schema Version, outcome, and fixture validator version'
    );
    expectCode(
      () => recordValidation(repository, plan1, { outcome: 'valid' }),
      'PLAN_ALREADY_VALIDATED',
      'Recorded validation result cannot be silently overwritten'
    );
    expectCode(
      () => repository.recordPlanValidationResult({
        projectId: plan2.projectId,
        missionId: plan2.missionId,
        planId: plan2.id,
        planHash: 'f'.repeat(64),
        schemaVersion: plan2.schemaVersion,
        validatorVersion: INTERNAL_VALIDATOR,
        outcome: 'valid',
        errors: [],
        warnings: []
      }),
      'PLAN_HASH_MISMATCH',
      'Validation result bound to the wrong Plan Hash is rejected'
    );
    expectCode(
      () => repository.recordPlanValidationResult({
        projectId: plan2.projectId,
        missionId: plan2.missionId,
        planId: plan2.id,
        planHash: plan2.planHash,
        schemaVersion: plan2.schemaVersion + 1,
        validatorVersion: INTERNAL_VALIDATOR,
        outcome: 'valid',
        errors: [],
        warnings: []
      }),
      'PLAN_SCHEMA_VERSION_CONFLICT',
      'Validation result bound to the wrong Plan Schema Version is rejected'
    );
    const invalid2 = recordValidation(repository, plan2, {
      outcome: 'invalid',
      errors: [{ code: 'FIXTURE_ONLY', message: 'not a full validator result' }]
    });
    expect(invalid2.status === 'invalid', 'Invalid validation outcome is persisted with the Plan');

    expectThrows(
      () => database.prepare('UPDATE mission_plans SET plan_json = ? WHERE id = ?')
        .run(canonicalJson(samplePlan({ goal: 'mutated' })), plan1.id),
      'Plan content is immutable after insertion',
      /immutable/i
    );
    expectThrows(
      () => database.prepare('UPDATE mission_plans SET version = 99 WHERE id = ?').run(plan1.id),
      'Plan version is immutable after insertion',
      /immutable/i
    );
    expectThrows(
      () => database.prepare('UPDATE mission_plans SET validation_result_json = ? WHERE id = ?')
        .run('{}', plan1.id),
      'Recorded validation result is immutable',
      /validation result is immutable/i
    );

    database.exec('DROP TRIGGER mission_plans_v9_content_immutable_update');
    database.prepare('UPDATE mission_plans SET plan_json = ? WHERE id = ?')
      .run(canonicalJson(samplePlan({ goal: 'tampered after trigger drop' })), plan1.id);
    expectCode(
      () => repository.getMissionPlan('prj_a', mission.id, plan1.id),
      'PLAN_HASH_MISMATCH',
      'Repository detects stored Plan content and hash mismatch'
    );
    integrityIsClean(database, 'Mission Plan tests');
  });
}

function runHumanDecisionTests() {
  withContext(({ repository, database }) => {
    const { mission } = createMissionFoundation(repository, {
      missionId: 'mission_decision',
      charterId: 'charter_decision',
      profileId: 'profile_decision'
    });
    const decision = repository.createHumanDecision({
      id: 'decision_1',
      projectId: 'prj_a',
      missionId: mission.id,
      type: 'clarification',
      title: 'Clarify scope',
      question: 'Should this workstream include migration scripts?',
      context: { scope: 'binary' },
      options: [
        { id: 'yes', label: 'Include' },
        { id: 'no', label: 'Exclude' }
      ],
      riskLevel: 'high',
      requestedBy: 'planner'
    });
    expect(
      decision.status === 'pending'
        && decision.resolvedAt === null
        && decision.context.scope === 'binary'
        && decision.options.length === 2,
      'Generic Human Decision is created pending with normalized content'
    );
    expect(
      repository.getHumanDecision({
        projectId: 'prj_a',
        missionId: mission.id,
        id: decision.id
      })?.id === decision.id,
      'Human Decision is read with explicit Project and Mission scope'
    );
    expect(
      repository.listHumanDecisions({
        projectId: 'prj_a',
        missionId: mission.id,
        status: 'pending',
        type: 'clarification'
      }).length === 1,
      'Human Decision list supports explicit scope, status, and type filters'
    );
    const secondMission = repository.createMission({
      id: 'mission_decision_second',
      projectId: 'prj_a',
      charterVersion: 1,
      goal: 'Second mission fixture',
      workspaceRoot: 'C:/isolated/decision-second',
      createdBy: 'owner'
    });
    expect(
      repository.getHumanDecision({
        projectId: 'prj_a',
        missionId: secondMission.id,
        id: decision.id
      }) === null,
      'Mission-scoped Decision lookup does not cross Missions'
    );
    expect(
      repository.getHumanDecision({
        projectId: 'prj_b',
        missionId: null,
        id: decision.id
      }) === null,
      'Project-scoped Decision lookup does not cross Projects'
    );

    const resolved = repository.resolveHumanDecision({
      decisionId: decision.id,
      projectId: 'prj_a',
      missionId: mission.id,
      outcome: 'approved',
      resolvedBy: 'project-owner',
      resolution: { selectedOption: 'yes', note: 'approved fixture' }
    });
    expect(
      resolved.status === 'approved'
        && resolved.resolvedBy === 'project-owner'
        && resolved.resolution?.selectedOption === 'yes'
        && resolved.resolvedAt === FIXED_NOW,
      'Pending Decision resolves with trusted clock and explicit outcome'
    );
    expectCode(
      () => repository.resolveHumanDecision({
        decisionId: decision.id,
        projectId: 'prj_a',
        missionId: mission.id,
        outcome: 'rejected',
        resolvedBy: 'other-owner',
        resolution: { note: 'overwrite attempt' }
      }),
      'DECISION_ALREADY_RESOLVED',
      'Resolved Decision cannot be resolved again'
    );
    expectThrows(
      () => database.prepare("UPDATE human_decisions SET status = 'rejected' WHERE id = ?").run(decision.id),
      'Resolved Decision history cannot be rewritten',
      /immutable/i
    );
    expectThrows(
      () => database.prepare('DELETE FROM human_decisions WHERE id = ?').run(decision.id),
      'Resolved Decision cannot be deleted',
      /cannot be deleted/i
    );

    const expiring = repository.createHumanDecision({
      id: 'decision_expiring',
      projectId: 'prj_a',
      missionId: mission.id,
      type: 'budget_override',
      title: 'Expired approval',
      question: 'Approve?',
      requestedBy: 'planner',
      expiresAt: '2029-12-31T23:59:59.000Z'
    });
    expectCode(
      () => repository.resolveHumanDecision({
        decisionId: expiring.id,
        projectId: 'prj_a',
        missionId: mission.id,
        outcome: 'approved',
        resolvedBy: 'project-owner',
        resolution: { approved: true }
      }),
      'DECISION_EXPIRED',
      'Expired request cannot be normally approved'
    );
    const explicitlyExpired = repository.resolveHumanDecision({
      decisionId: expiring.id,
      projectId: 'prj_a',
      missionId: mission.id,
      outcome: 'expired'
    });
    expect(explicitlyExpired.status === 'expired', 'Expired Decision can be explicitly terminal without approval semantics');

    seedLegacyTask(database, { id: 'legacy_decision_task', number: 1 });
    seedPeerAsk(database, { id: 'peer_a', taskId: 'legacy_decision_task' });
    seedProject(database, 'prj_peer', 'PP');
    seedLegacyTask(database, {
      id: 'legacy_peer_task_b',
      projectId: 'prj_peer',
      prefix: 'PP',
      number: 1
    });
    seedPeerAsk(database, { id: 'peer_b', taskId: 'legacy_peer_task_b' });
    const projectDecision = repository.createHumanDecision({
      id: 'decision_project_peer',
      projectId: 'prj_a',
      missionId: null,
      relatedPeerAskId: 'peer_a',
      type: 'final_acceptance',
      title: 'Project-level decision',
      question: 'Should this Peer Ask be accepted?',
      requestedBy: 'planner'
    });
    expect(
      projectDecision.missionId === null
        && repository.listHumanDecisions({ projectId: 'prj_a', missionId: null }).length === 1,
      'Project-level Decision uses explicit null Mission scope'
    );
    expectCode(
      () => repository.createHumanDecision({
        id: 'decision_wrong_peer',
        projectId: 'prj_a',
        missionId: null,
        relatedPeerAskId: 'peer_b',
        type: 'clarification',
        title: 'Wrong peer',
        question: 'Invalid relation?',
        requestedBy: 'planner'
      }),
      'DECISION_RELATION_MISMATCH',
      'Decision rejects a related Peer Ask from another Project'
    );

    const otherFoundation = createMissionFoundation(repository, {
      projectId: 'prj_b',
      missionId: 'mission_other',
      charterId: 'charter_other_decision',
      profileId: 'profile_other_decision'
    });
    const otherPlan = createDraftPlan(repository, otherFoundation.mission, {
      id: 'plan_other_project',
      expectedLatestVersion: null
    });
    expectCode(
      () => repository.createHumanDecision({
        id: 'decision_wrong_project_plan',
        projectId: 'prj_a',
        missionId: mission.id,
        planId: otherPlan.id,
        type: 'clarification',
        title: 'Wrong project Plan',
        question: 'Should this be rejected?',
        requestedBy: 'planner'
      }),
      'PLAN_NOT_FOUND',
      'Decision rejects a Plan from another Project'
    );
    expectCode(
      () => repository.createHumanDecision({
        id: 'decision_wrong_mission',
        projectId: 'prj_a',
        missionId: otherFoundation.mission.id,
        type: 'clarification',
        title: 'Wrong Project/Mission pair',
        question: 'Should this be rejected?',
        requestedBy: 'planner'
      }),
      'MISSION_NOT_FOUND',
      'Decision rejects a Mission owned by another Project'
    );
    expectCode(
      () => repository.createHumanDecision({
        id: 'decision_run_recovery',
        projectId: 'prj_a',
        missionId: mission.id,
        type: 'run_recovery',
        title: 'Missing run identity',
        question: 'Retry without an associated Run?',
        requestedBy: 'planner'
      }),
      'INVALID_DECISION',
      'Decision creation rejects run_recovery without a Run ID'
    );
    expectCode(
      () => repository.createHumanDecision({
        id: 'decision_plan_approval_generic',
        projectId: 'prj_a',
        missionId: mission.id,
        type: 'plan_approval',
        title: 'Wrong entry point',
        question: 'Invalid?',
        requestedBy: 'planner'
      }),
      'UNSUPPORTED_DECISION_TYPE',
      'Plan Approval cannot be created through the generic Decision method'
    );

    const planForRelation = createValidatedPlan(repository, mission, {
      id: 'plan_decision_relation',
      expectedLatestVersion: null
    });
    approvePlan(repository, planForRelation, { decisionId: 'approval_relation' });
    database.prepare(`
      INSERT INTO tasks (
        id, project_id, project_prefix, project_number, record_kind, title, brief,
        dri, priority, due_at, current_step, state, version, created_at, updated_at,
        blocked_by, lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation,
        workspace, branch, archived_at, mission_id, workstream_key, source_plan_id
      ) VALUES ('mission_task_relation', 'prj_a', 'PA', 2, 'work', 'Task', '', 'owner', 'normal', NULL, 'work', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, ?, 'api', ?)
    `).run(FIXED_NOW, FIXED_NOW, mission.id, planForRelation.id);
    const relatedTaskDecision = repository.createHumanDecision({
      id: 'decision_related_task',
      projectId: 'prj_a',
      missionId: mission.id,
      planId: planForRelation.id,
      taskId: 'mission_task_relation',
      type: 'synthesis_exception',
      title: 'Task-specific decision',
      question: 'Continue?',
      requestedBy: 'planner'
    });
    expect(relatedTaskDecision.taskId === 'mission_task_relation', 'Decision accepts a Task and Plan materialized from the same approved Plan');

    const validatedOtherPlan = recordValidation(repository, otherPlan);
    const approvalDecision = createApprovalDecision(repository, validatedOtherPlan, { id: 'approval_other_plan' });
    expectCode(
      () => repository.resolveHumanDecision({
        decisionId: approvalDecision.id,
        projectId: 'prj_b',
        missionId: otherFoundation.mission.id,
        outcome: 'approved',
        resolvedBy: 'owner',
        resolution: { approved: true }
      }),
      'USE_PLAN_APPROVAL_TRANSACTION',
      'Generic Decision resolution cannot bypass Plan Approval transaction'
    );
    integrityIsClean(database, 'Human Decision tests');
  });
}

function runPlanApprovalTests() {
  withContext(({ repository, database }) => {
    const { mission, profile, charter } = createMissionFoundation(repository, {
      missionId: 'mission_approval',
      charterId: 'charter_approval',
      profileId: 'profile_approval'
    });
    const plan1 = createValidatedPlan(repository, mission, {
      id: 'plan_approval_1',
      expectedLatestVersion: null
    });
    const approval1 = createApprovalDecision(repository, plan1, {
      id: 'decision_approval_1'
    });
    expect(
      approval1.type === 'plan_approval'
        && approval1.status === 'pending'
        && approval1.planBinding?.planId === plan1.id
        && approval1.planBinding?.planVersion === 1
        && approval1.planBinding?.planHash === plan1.planHash,
      'Plan Approval Decision persists immutable Project, Mission, Plan version, and hash binding'
    );
    expectCode(
      () => resolveApproval(repository, approval1, plan1, { expectedPlanId: 'wrong-plan' }),
      'PLAN_BINDING_CONFLICT',
      'Plan Approval rejects a wrong Plan ID'
    );
    expectCode(
      () => resolveApproval(repository, approval1, plan1, { expectedPlanVersion: 99 }),
      'PLAN_BINDING_CONFLICT',
      'Plan Approval rejects a wrong Plan version'
    );
    expectCode(
      () => resolveApproval(repository, approval1, plan1, { expectedPlanHash: '0'.repeat(64) }),
      'PLAN_BINDING_CONFLICT',
      'Plan Approval rejects a wrong Plan hash'
    );
    expectCode(
      () => resolveApproval(repository, approval1, plan1, {
        expectedCurrentApprovedPlanId: 'unexpected-approved-plan'
      }),
      'EXPECTED_APPROVED_PLAN_CONFLICT',
      'Plan Approval rejects a stale expected current Approved Plan ID'
    );
    expectCode(
      () => repository.resolvePlanApprovalDecision({
        decisionId: approval1.id,
        projectId: plan1.projectId,
        missionId: plan1.missionId,
        expectedPlanId: plan1.id,
        expectedPlanVersion: plan1.version,
        expectedPlanHash: plan1.planHash,
        outcome: 'approved',
        resolvedBy: 'project-owner',
        resolution: { approved: true }
      }),
      'INVALID_DECISION',
      'Plan Approval requires expectedCurrentApprovedPlanId to be explicitly present'
    );

    const firstApproval = resolveApproval(repository, approval1, plan1);
    expect(
      firstApproval.decision.status === 'approved'
        && firstApproval.plan.status === 'approved'
        && firstApproval.plan.approvalDecisionId === approval1.id
        && firstApproval.plan.approvedBy === 'project-owner'
        && firstApproval.plan.approvedAt === firstApproval.decision.resolvedAt
        && firstApproval.supersededPlan === null
        && firstApproval.approvedPlan?.id === plan1.id,
      'First Plan approval atomically records matching Decision and Plan approval evidence'
    );
    expectCode(
      () => resolveApproval(repository, approval1, plan1),
      'DECISION_ALREADY_RESOLVED',
      'An already resolved Plan Approval Decision cannot be reused'
    );

    const plan2 = createValidatedPlan(repository, mission, {
      id: 'plan_approval_2',
      expectedLatestVersion: 1,
      plan: samplePlan({ goal: 'Second approved plan revision' })
    });
    const approval2 = createApprovalDecision(repository, plan2, {
      id: 'decision_approval_2'
    });
    expectCode(
      () => resolveApproval(repository, approval2, plan2, {
        expectedCurrentApprovedPlanId: null
      }),
      'EXPECTED_APPROVED_PLAN_CONFLICT',
      'A stale null expectation cannot overwrite an already approved Plan'
    );
    const secondApproval = resolveApproval(repository, approval2, plan2, {
      expectedCurrentApprovedPlanId: plan1.id
    });
    expect(
      secondApproval.plan.id === plan2.id
        && secondApproval.plan.status === 'approved'
        && secondApproval.supersededPlan?.id === plan1.id
        && secondApproval.supersededPlan?.status === 'superseded'
        && secondApproval.supersededPlan?.supersededAt === secondApproval.decision.resolvedAt
        && secondApproval.supersededPlan?.approvalDecisionId === approval1.id
        && secondApproval.supersededPlan?.approvedBy === 'project-owner'
        && secondApproval.supersededPlan?.approvedAt === firstApproval.plan.approvedAt,
      'Approving a newer Plan supersedes the old Plan without rewriting its approval evidence'
    );
    expect(
      repository.listMissionPlans('prj_a', mission.id)
        .filter((plan) => plan.status === 'approved').length === 1
        && repository.getApprovedMissionPlan('prj_a', mission.id)?.id === plan2.id,
      'A Mission has exactly one current Approved Plan'
    );
    const supersededHistory = repository.getMissionPlan('prj_a', mission.id, plan1.id);
    expect(
      supersededHistory.content === undefined
        && supersededHistory.plan.goal === plan1.plan.goal
        && supersededHistory.planHash === plan1.planHash
        && supersededHistory.validationResult.outcome === 'valid',
      'Superseded Plan retains its content, hash, and validation evidence'
    );
    expectCode(
      () => createApprovalDecision(repository, supersededHistory, {
        id: 'decision_reapprove_old'
      }),
      'PLAN_NOT_VALID',
      'An older superseded Plan cannot be approved over the newer Approved Plan'
    );

    const draftPlan = createDraftPlan(repository, mission, {
      id: 'plan_unvalidated',
      expectedLatestVersion: 2
    });
    expectCode(
      () => createApprovalDecision(repository, draftPlan, { id: 'decision_unvalidated' }),
      'PLAN_NOT_VALID',
      'An unvalidated draft Plan cannot request approval'
    );
    const invalidPlan = createValidatedPlan(repository, mission, {
      id: 'plan_invalid',
      expectedLatestVersion: 3,
      outcome: 'invalid'
    });
    expectCode(
      () => createApprovalDecision(repository, invalidPlan, { id: 'decision_invalid' }),
      'PLAN_NOT_VALID',
      'An invalid Plan cannot request approval'
    );

    const plan4 = createValidatedPlan(repository, mission, {
      id: 'plan_approval_4',
      expectedLatestVersion: 4,
      plan: samplePlan({ goal: 'Rejected plan candidate' })
    });
    expectCode(
      () => repository.createPlanApprovalDecision({
        id: 'decision_wrong_create_version',
        projectId: plan4.projectId,
        missionId: plan4.missionId,
        planId: plan4.id,
        expectedPlanVersion: 99,
        expectedPlanHash: plan4.planHash,
        requestedBy: 'planner',
        title: 'Wrong version',
        question: 'Invalid?'
      }),
      'PLAN_BINDING_CONFLICT',
      'Plan Approval request creation verifies the Plan version'
    );
    expectCode(
      () => repository.createPlanApprovalDecision({
        id: 'decision_wrong_create_hash',
        projectId: plan4.projectId,
        missionId: plan4.missionId,
        planId: plan4.id,
        expectedPlanVersion: plan4.version,
        expectedPlanHash: 'a'.repeat(64),
        requestedBy: 'planner',
        title: 'Wrong hash',
        question: 'Invalid?'
      }),
      'PLAN_BINDING_CONFLICT',
      'Plan Approval request creation verifies the Plan hash'
    );
    const approval4 = createApprovalDecision(repository, plan4, {
      id: 'decision_approval_4'
    });
    const rejected = resolveApproval(repository, approval4, plan4, {
      outcome: 'rejected',
      expectedCurrentApprovedPlanId: plan2.id,
      resolution: { outcome: 'rejected', reason: 'fixture rejection' }
    });
    expect(
      rejected.decision.status === 'rejected'
        && rejected.plan.status === 'rejected'
        && rejected.approvedPlan?.id === plan2.id,
      'Rejection records the Decision and Plan outcome without disturbing the current Approved Plan'
    );
    expect(
      repository.getMissionPlan('prj_a', mission.id, plan2.id)?.status === 'approved',
      'Rejected candidate leaves the earlier Approved Plan intact'
    );

    const plan5 = createValidatedPlan(repository, mission, {
      id: 'plan_approval_5',
      expectedLatestVersion: 5,
      plan: samplePlan({ goal: 'Expired and cancelled candidates' })
    });
    const expiredApproval = createApprovalDecision(repository, plan5, {
      id: 'decision_expired_approval',
      expiresAt: '2029-01-01T00:00:00.000Z'
    });
    expectCode(
      () => resolveApproval(repository, expiredApproval, plan5, {
        expectedCurrentApprovedPlanId: plan2.id
      }),
      'DECISION_EXPIRED',
      'Expired Plan Approval cannot approve a Plan'
    );
    const expiredResult = resolveApproval(repository, expiredApproval, plan5, {
      outcome: 'expired',
      expectedCurrentApprovedPlanId: plan2.id,
      resolution: { note: 'expired without approval' }
    });
    expect(
      expiredResult.decision.status === 'expired'
        && expiredResult.plan.status === 'valid'
        && expiredResult.approvedPlan?.id === plan2.id,
      'Explicit expiry terminates the request without changing Plan approval state'
    );
    const cancelledApproval = createApprovalDecision(repository, plan5, {
      id: 'decision_cancelled_approval'
    });
    const cancelledResult = resolveApproval(repository, cancelledApproval, plan5, {
      outcome: 'cancelled',
      expectedCurrentApprovedPlanId: plan2.id,
      resolution: { note: 'withdrawn by owner' }
    });
    expect(
      cancelledResult.decision.status === 'cancelled'
        && cancelledResult.plan.status === 'valid'
        && cancelledResult.approvedPlan?.id === plan2.id,
      'Cancellation terminates the request without approving or rejecting the Plan'
    );

    const plan6 = createValidatedPlan(repository, mission, {
      id: 'plan_approval_6',
      expectedLatestVersion: 6,
      plan: samplePlan({ goal: 'Multiple pending approval request fixture' })
    });
    const winningDecision = createApprovalDecision(repository, plan6, {
      id: 'decision_approval_6_win'
    });
    const stalePendingDecision = createApprovalDecision(repository, plan6, {
      id: 'decision_approval_6_pending'
    });
    resolveApproval(repository, winningDecision, plan6, {
      expectedCurrentApprovedPlanId: plan2.id
    });
    const cancelledAfterApproval = resolveApproval(repository, stalePendingDecision, plan6, {
      outcome: 'cancelled',
      expectedCurrentApprovedPlanId: plan6.id,
      resolution: { note: 'duplicate request withdrawn after a different request approved the Plan' }
    });
    expect(
      cancelledAfterApproval.decision.status === 'cancelled'
        && cancelledAfterApproval.plan.status === 'approved'
        && cancelledAfterApproval.approvedPlan?.id === plan6.id,
      'Cancelling a stale pending request does not rewrite an already Approved Plan'
    );

    const genericDecision = repository.createHumanDecision({
      id: 'decision_generic_wrong_type',
      projectId: mission.projectId,
      missionId: mission.id,
      planId: plan5.id,
      type: 'clarification',
      title: 'Generic decision',
      question: 'Not an approval',
      requestedBy: 'planner'
    });
    expectCode(
      () => repository.resolvePlanApprovalDecision({
        decisionId: genericDecision.id,
        projectId: mission.projectId,
        missionId: mission.id,
        expectedPlanId: plan5.id,
        expectedPlanVersion: plan5.version,
        expectedPlanHash: plan5.planHash,
        expectedCurrentApprovedPlanId: plan2.id,
        outcome: 'approved',
        resolvedBy: 'owner',
        resolution: { approved: true }
      }),
      'DECISION_NOT_PLAN_APPROVAL',
      'Plan Approval transaction rejects a Decision of the wrong type'
    );

    expect(
      charter.projectId === mission.projectId
        && profile.projectId === mission.projectId
        && repository.getApprovedMissionPlan('prj_a', mission.id)?.id === plan6.id,
      'Approval fixtures remain within one Project and one current Approved Plan'
    );
    const approvedCount = database.prepare(`
      SELECT COUNT(*) AS count FROM mission_plans
      WHERE project_id = ? AND mission_id = ? AND status = 'approved'
    `).get(mission.projectId, mission.id).count;
    expect(approvedCount === 1, 'Database has no second approved Plan after all transitions');
    integrityIsClean(database, 'Plan Approval tests');
  });
}

function runFaultInjectionTests() {
  const faultCases = [
    {
      name: 'before Decision update',
      triggerName: 'fault_before_decision_update',
      sql: `
        CREATE TRIGGER fault_before_decision_update
        BEFORE UPDATE OF status ON human_decisions
        WHEN OLD.id = 'decision_fault'
        BEGIN
          SELECT RAISE(ABORT, 'injected failure before Decision update');
        END
      `
    },
    {
      name: 'after Decision update and before old Plan supersede',
      triggerName: 'fault_before_old_plan_supersede',
      sql: `
        CREATE TRIGGER fault_before_old_plan_supersede
        BEFORE UPDATE OF status ON mission_plans
        WHEN OLD.id = 'plan_fault_1' AND NEW.status = 'superseded'
        BEGIN
          SELECT RAISE(ABORT, 'injected failure before old Plan supersede');
        END
      `
    },
    {
      name: 'after old Plan supersede and before new Plan approval',
      triggerName: 'fault_before_new_plan_approval',
      sql: `
        CREATE TRIGGER fault_before_new_plan_approval
        BEFORE UPDATE OF status ON mission_plans
        WHEN OLD.id = 'plan_fault_2' AND NEW.status = 'approved'
        BEGIN
          SELECT RAISE(ABORT, 'injected failure before new Plan approval');
        END
      `
    },
    {
      name: 'new Plan UPDATE aborts inside its AFTER UPDATE trigger',
      triggerName: 'fault_after_new_plan_update_statement',
      sql: `
        -- AFTER UPDATE belongs to the current UPDATE statement. RAISE(ABORT)
        -- rolls back that statement before run() returns; UnitOfWork then
        -- rolls back the earlier Decision and old-Plan writes.
        CREATE TRIGGER fault_after_new_plan_update_statement
        AFTER UPDATE OF status ON mission_plans
        WHEN NEW.id = 'plan_fault_2' AND NEW.status = 'approved'
        BEGIN
          SELECT RAISE(ABORT, 'injected failure inside new Plan UPDATE trigger');
        END
      `
    }
  ];

  for (const faultCase of faultCases) {
    withContext(({ repository, database }) => {
      const { mission } = createMissionFoundation(repository, {
        missionId: `mission_fault_${faultCase.triggerName}`,
        charterId: `charter_fault_${faultCase.triggerName}`,
        profileId: `profile_fault_${faultCase.triggerName}`
      });
      const plan1 = createValidatedPlan(repository, mission, {
        id: 'plan_fault_1',
        expectedLatestVersion: null,
        plan: samplePlan({ goal: 'Previously approved plan' })
      });
      const firstApproval = approvePlan(repository, plan1, {
        decisionId: 'decision_seed_fault_approval'
      });
      const plan2 = createValidatedPlan(repository, mission, {
        id: 'plan_fault_2',
        expectedLatestVersion: 1,
        plan: samplePlan({ goal: 'Candidate plan that must roll back' })
      });
      const approval = createApprovalDecision(repository, plan2, {
        id: 'decision_fault'
      });
      const beforeDecision = repository.getHumanDecision({
        projectId: mission.projectId,
        missionId: mission.id,
        id: approval.id
      });
      const beforePlan1 = repository.getMissionPlan(mission.projectId, mission.id, plan1.id);
      const beforePlan2 = repository.getMissionPlan(mission.projectId, mission.id, plan2.id);
      database.exec(faultCase.sql);
      expectThrows(
        () => resolveApproval(repository, approval, plan2, {
          expectedCurrentApprovedPlanId: plan1.id
        }),
        `Fault injection (${faultCase.name}) fails the approval transaction`,
        /injected failure/
      );

      const afterDecision = repository.getHumanDecision({
        projectId: mission.projectId,
        missionId: mission.id,
        id: approval.id
      });
      const afterPlan1 = repository.getMissionPlan(mission.projectId, mission.id, plan1.id);
      const afterPlan2 = repository.getMissionPlan(mission.projectId, mission.id, plan2.id);
      expect(
        afterDecision.status === 'pending'
          && afterDecision.resolution === beforeDecision.resolution
          && afterDecision.resolvedBy === beforeDecision.resolvedBy
          && afterDecision.resolvedAt === beforeDecision.resolvedAt,
        `Fault injection (${faultCase.name}) rolls back the Decision update`
      );
      expect(
        afterPlan1.status === 'approved'
          && afterPlan1.approvalDecisionId === beforePlan1.approvalDecisionId
          && afterPlan1.approvedBy === beforePlan1.approvedBy
          && afterPlan1.approvedAt === beforePlan1.approvedAt
          && afterPlan1.supersededAt === beforePlan1.supersededAt,
        `Fault injection (${faultCase.name}) preserves the previous Approved Plan`
      );
      expect(
        afterPlan2.status === 'valid'
          && afterPlan2.approvalDecisionId === null
          && afterPlan2.approvedBy === null
          && afterPlan2.approvedAt === null
          && afterPlan2.validatedAt === beforePlan2.validatedAt,
        `Fault injection (${faultCase.name}) leaves the target Plan in its original valid state`
      );
      expect(
        repository.getApprovedMissionPlan(mission.projectId, mission.id)?.id === plan1.id,
        `Fault injection (${faultCase.name}) preserves the current Approved Plan read model`
      );
      integrityIsClean(database, `Fault injection (${faultCase.name})`);

      database.exec(`DROP TRIGGER ${faultCase.triggerName}`);
      const retried = resolveApproval(repository, approval, plan2, {
        expectedCurrentApprovedPlanId: plan1.id
      });
      expect(
        retried.plan.status === 'approved'
          && retried.supersededPlan?.id === plan1.id
          && retried.supersededPlan?.status === 'superseded'
          && retried.decision.id === approval.id
          && retried.decision.status === 'approved',
        `Fault injection (${faultCase.name}) leaves the database usable for a clean retry`
      );
      expect(firstApproval.plan.id === plan1.id, 'Fault fixture used a previously approved baseline Plan');
    });
  }
}

function runCommitPhaseDeferredForeignKeyFaultTest() {
  withContext(({ repository, database }) => {
    const { mission } = createMissionFoundation(repository, {
      missionId: 'mission_commit_fault',
      charterId: 'charter_commit_fault',
      profileId: 'profile_commit_fault'
    });
    const plan1 = createValidatedPlan(repository, mission, {
      id: 'plan_commit_fault_1',
      expectedLatestVersion: null,
      plan: samplePlan({ goal: 'Previously approved plan before COMMIT fault' })
    });
    approvePlan(repository, plan1, {
      decisionId: 'decision_seed_commit_fault_approval'
    });
    const plan2 = createValidatedPlan(repository, mission, {
      id: 'plan_commit_fault_2',
      expectedLatestVersion: 1,
      plan: samplePlan({ goal: 'Candidate whose approval fails at COMMIT' })
    });
    const approval = createApprovalDecision(repository, plan2, {
      id: 'decision_commit_fault'
    });
    const beforeDecision = repository.getHumanDecision({
      projectId: mission.projectId,
      missionId: mission.id,
      id: approval.id
    });
    const beforePlan1 = repository.getMissionPlan(mission.projectId, mission.id, plan1.id);
    const beforePlan2 = repository.getMissionPlan(mission.projectId, mission.id, plan2.id);

    const foreignKeys = database.prepare('PRAGMA foreign_keys').get();
    expect(
      Number(foreignKeys.foreign_keys ?? Object.values(foreignKeys)[0]) === 1,
      'COMMIT fault injection database has foreign_keys enabled'
    );
    database.exec(`
      CREATE TABLE test_fault_parent (
        id INTEGER PRIMARY KEY
      );
      CREATE TABLE test_fault_child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL,
        FOREIGN KEY (parent_id)
          REFERENCES test_fault_parent(id)
          DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TRIGGER fault_new_plan_commit_deferred_fk
      AFTER UPDATE OF status ON mission_plans
      WHEN OLD.id = 'plan_commit_fault_2'
        AND OLD.status = 'valid'
        AND NEW.status = 'approved'
      BEGIN
        INSERT INTO test_fault_child (id, parent_id) VALUES (1, 999999);
      END;
    `);

    const beforeEvents = database.prepare('SELECT COUNT(*) AS n FROM run_events').get().n;
    const observed = observeDatabase(database);
    const observedRepository = createRepository({
      database: observed.database,
      clock: () => new Date(FIXED_NOW)
    });
    const commitError = expectThrows(
      () => resolveApproval(observedRepository, approval, plan2, {
        expectedCurrentApprovedPlanId: plan1.id
      }),
      'Deferred foreign-key violation causes Plan Approval COMMIT to fail',
      /FOREIGN KEY constraint failed/i
    );
    expect(commitError.code === 'ERR_SQLITE_ERROR', 'COMMIT failure preserves the SQLite error');

    const events = observed.events;
    const successfulWrites = events.filter((event) => event.phase === 'run:ok');
    const beginOkIndex = events.findIndex(
      (event) => event.phase === 'exec:ok' && event.sql === 'BEGIN IMMEDIATE'
    );
    const decisionWriteIndex = events.findIndex(
      (event) => event.phase === 'run:ok' && /^UPDATE human_decisions SET/.test(event.sql)
    );
    const oldPlanWriteIndex = events.findIndex(
      (event) => event.phase === 'run:ok' && event.sql.includes("SET status = 'superseded'")
    );
    const newPlanWriteIndex = events.findIndex(
      (event) => event.phase === 'run:ok' && event.sql.includes("SET status = 'approved'")
    );
    const eventWriteIndex = events.findIndex(
      (event) => event.phase === 'run:ok' && /^INSERT INTO run_events/.test(event.sql)
    );
    const commitStartIndex = events.findIndex(
      (event, index) => index > newPlanWriteIndex && event.phase === 'exec:start' && event.sql === 'COMMIT'
    );
    const commitErrorIndex = events.findIndex(
      (event, index) => index > commitStartIndex && event.phase === 'exec:error' && event.sql === 'COMMIT'
    );
    const rollbackOkIndex = events.findIndex(
      (event, index) => index > commitErrorIndex && event.phase === 'exec:ok' && event.sql === 'ROLLBACK'
    );

    expect(
      successfulWrites.length === 4 && successfulWrites.every((event) => event.changes === 1),
      'Decision, old Plan, new Plan and event each affect exactly one row'
    );
    expect(
      beginOkIndex >= 0
        && beginOkIndex < decisionWriteIndex
        && decisionWriteIndex >= 0
        && decisionWriteIndex < oldPlanWriteIndex
        && oldPlanWriteIndex < newPlanWriteIndex
        && newPlanWriteIndex < eventWriteIndex
        && eventWriteIndex < commitStartIndex
        && commitStartIndex < commitErrorIndex
        && commitErrorIndex < rollbackOkIndex,
      'Decision and both Plan updates precede event insertion, COMMIT failure and ROLLBACK'
    );
    expect(database.prepare('SELECT COUNT(*) AS n FROM run_events').get().n === beforeEvents,
      'COMMIT rollback leaves no approval event');
    expect(
      events.filter((event) => event.phase === 'run:error').length === 0,
      'Deferred foreign-key violation does not fail any UPDATE statement'
    );
    expect(
      events.find((event) => event.phase === 'exec:error')?.sql === 'COMMIT',
      'First SQLite execution error occurs at COMMIT, not during an earlier statement'
    );

    const afterDecision = observedRepository.getHumanDecision({
      projectId: mission.projectId,
      missionId: mission.id,
      id: approval.id
    });
    const afterPlan1 = observedRepository.getMissionPlan(mission.projectId, mission.id, plan1.id);
    const afterPlan2 = observedRepository.getMissionPlan(mission.projectId, mission.id, plan2.id);
    expect(
      afterDecision.status === 'pending'
        && afterDecision.resolution === beforeDecision.resolution
        && afterDecision.resolvedBy === beforeDecision.resolvedBy
        && afterDecision.resolvedAt === beforeDecision.resolvedAt,
      'COMMIT rollback restores the Decision to pending with its original resolution fields'
    );
    expect(
      afterPlan1.status === 'approved'
        && afterPlan1.planHash === beforePlan1.planHash
        && afterPlan1.approvalDecisionId === beforePlan1.approvalDecisionId
        && afterPlan1.approvedBy === beforePlan1.approvedBy
        && afterPlan1.approvedAt === beforePlan1.approvedAt
        && afterPlan1.supersededAt === beforePlan1.supersededAt,
      'COMMIT rollback restores the old Plan and preserves all original approval evidence'
    );
    expect(
      afterPlan2.status === 'valid'
        && afterPlan2.approvalDecisionId === null
        && afterPlan2.approvedBy === null
        && afterPlan2.approvedAt === null
        && afterPlan2.validatedAt === beforePlan2.validatedAt,
      'COMMIT rollback restores the new Plan to valid with no approval fields'
    );
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM test_fault_child').get().count === 0,
      'COMMIT rollback also removes the transaction-internal deferred-FK child row'
    );

    let transactionReuseError = null;
    try {
      database.exec('BEGIN IMMEDIATE');
      database.prepare('INSERT INTO test_fault_parent (id) VALUES (1)').run();
      database.exec('ROLLBACK');
    } catch (error) {
      transactionReuseError = error;
    }
    expect(transactionReuseError === null, 'Database transaction has ended and can start a new transaction');
    expect(
      database.prepare('SELECT COUNT(*) AS count FROM test_fault_parent').get().count === 0,
      'New transaction after COMMIT rollback is independently reversible'
    );
    integrityIsClean(database, 'Deferred FK COMMIT rollback');

    database.exec(`
      DROP TRIGGER fault_new_plan_commit_deferred_fk;
      DROP TABLE test_fault_child;
      DROP TABLE test_fault_parent;
    `);
    observed.events.length = 0;
    const retried = resolveApproval(observedRepository, approval, plan2, {
      expectedCurrentApprovedPlanId: plan1.id
    });
    expect(
      retried.decision.status === 'approved'
        && retried.plan.status === 'approved'
        && retried.supersededPlan?.id === plan1.id
        && retried.supersededPlan?.status === 'superseded',
      'After removing the COMMIT fault structure, the same Plan Approval commits normally'
    );
    expect(
      observed.events.some((event) => event.phase === 'exec:ok' && event.sql === 'COMMIT')
        && observed.events.every((event) => event.phase !== 'exec:error'),
      'Retried Plan Approval executes an error-free COMMIT'
    );
    integrityIsClean(database, 'Deferred FK COMMIT rollback retry');
  });
}

async function safeRemoveTempDirectory(directory) {
  const resolved = path.resolve(directory);
  const tempRoot = `${path.resolve(tmpdir())}${path.sep}`;
  if (!resolved.startsWith(tempRoot)) {
    throw new Error(`Refusing to remove non-temp path: ${resolved}`);
  }
  await rm(resolved, { recursive: true, force: true });
}

async function runConcurrencyTests() {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'minimap-mission-repository-'));
  const databaseFile = path.join(tempDirectory, 'concurrency.db');
  let workerA = null;
  let workerB = null;
  try {
    const database = new DatabaseSync(databaseFile);
    database.exec('PRAGMA foreign_keys = ON');
    database.prepare('PRAGMA journal_mode = WAL').get();
    database.exec(schemaSql);
    database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    database.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (9, ?)').run(FIXED_NOW);
    seedProject(database, 'prj_concurrent', 'PC', 'Concurrency Project');
    const repository = createRepository({
      database,
      clock: () => new Date(FIXED_NOW)
    });
    const charter = createCharter(repository, {
      id: 'concurrent_charter_1',
      projectId: 'prj_concurrent'
    });
    const profile = createProfile(repository, {
      id: 'concurrent_profile_1',
      projectId: 'prj_concurrent',
      name: 'concurrent-builder'
    });
    const mission = repository.createMission({
      id: 'concurrent_mission',
      projectId: 'prj_concurrent',
      charterVersion: charter.version,
      goal: 'Concurrency fixture mission',
      workspaceRoot: 'C:/isolated/concurrency',
      leadAgentId: profile.id,
      createdBy: 'owner'
    });
    const plan1 = createDraftPlan(repository, mission, {
      id: 'concurrent_plan_1',
      expectedLatestVersion: null
    });
    repository.createHumanDecision({
      id: 'concurrent_generic_decision',
      projectId: 'prj_concurrent',
      missionId: mission.id,
      type: 'clarification',
      title: 'Concurrent decision',
      question: 'Approve once?',
      requestedBy: 'planner'
    });

    const approvalMission = repository.createMission({
      id: 'concurrent_approval_mission',
      projectId: 'prj_concurrent',
      charterVersion: charter.version,
      goal: 'Concurrent approval fixture',
      workspaceRoot: 'C:/isolated/concurrency-approval',
      leadAgentId: profile.id,
      createdBy: 'owner'
    });
    const approvedBase = createValidatedPlan(repository, approvalMission, {
      id: 'concurrent_approved_base',
      expectedLatestVersion: null,
      plan: samplePlan({ goal: 'Approved base' })
    });
    approvePlan(repository, approvedBase, { decisionId: 'concurrent_seed_approval' });
    const candidate2 = createValidatedPlan(repository, approvalMission, {
      id: 'concurrent_candidate_2',
      expectedLatestVersion: 1,
      plan: samplePlan({ goal: 'Candidate 2' })
    });
    const candidate3 = createValidatedPlan(repository, approvalMission, {
      id: 'concurrent_candidate_3',
      expectedLatestVersion: 2,
      plan: samplePlan({ goal: 'Candidate 3' })
    });
    createApprovalDecision(repository, candidate2, { id: 'concurrent_approval_2' });
    createApprovalDecision(repository, candidate3, { id: 'concurrent_approval_3' });
    database.close();

    workerA = new WorkerClient(databaseFile);
    workerB = new WorkerClient(databaseFile);
    await Promise.all([workerA.ready, workerB.ready]);

    const question = { projectId: mission.projectId, missionId: mission.id,
      requestedBy: 'owner', type: 'clarification', title: 'Concurrent retry',
      question: 'Proceed?', idempotencyKey: 'same-question' };
    const retries = await Promise.all([workerA, workerB].map(worker =>
      worker.invoke('createHumanDecision', question)));
    expect(retries.every(reply => reply.ok) && retries[0].result.id === retries[1].result.id,
      'Independent connections receive the same Decision on retry');

    const charterOutcomes = await Promise.all([
      workerA.invoke('createProjectCharterVersion', {
        id: 'concurrent_charter_worker_a',
        projectId: 'prj_concurrent',
        expectedCurrentVersion: 1,
        schemaVersion: 1,
        charter: sampleCharter({ goal: 'Worker A charter' }),
        createdBy: 'worker-a'
      }),
      workerB.invoke('createProjectCharterVersion', {
        id: 'concurrent_charter_worker_b',
        projectId: 'prj_concurrent',
        expectedCurrentVersion: 1,
        schemaVersion: 1,
        charter: sampleCharter({ goal: 'Worker B charter' }),
        createdBy: 'worker-b'
      })
    ]);
    assertOneSuccess(
      charterOutcomes,
      'CHARTER_VERSION_CONFLICT',
      'Independent connections competing to create Charter version 2'
    );

    const profileOutcomes = await Promise.all([
      workerA.invoke('updateAgentProfile', {
        projectId: 'prj_concurrent',
        profileId: profile.id,
        patch: {
          expectedVersion: 1,
          provider: 'provider-a',
          model: 'model-a'
        }
      }),
      workerB.invoke('updateAgentProfile', {
        projectId: 'prj_concurrent',
        profileId: profile.id,
        patch: {
          expectedVersion: 1,
          provider: 'provider-b',
          model: 'model-b'
        }
      })
    ]);
    assertOneSuccess(
      profileOutcomes,
      'PROFILE_VERSION_CONFLICT',
      'Independent connections competing with the same Profile expectedVersion'
    );

    const planOutcomes = await Promise.all([
      workerA.invoke('createMissionPlan', {
        id: 'concurrent_plan_worker_a',
        projectId: 'prj_concurrent',
        missionId: mission.id,
        expectedLatestVersion: 1,
        schemaVersion: 1,
        plan: samplePlan({ goal: 'Worker A plan' }),
        createdBy: 'worker-a'
      }),
      workerB.invoke('createMissionPlan', {
        id: 'concurrent_plan_worker_b',
        projectId: 'prj_concurrent',
        missionId: mission.id,
        expectedLatestVersion: 1,
        schemaVersion: 1,
        plan: samplePlan({ goal: 'Worker B plan' }),
        createdBy: 'worker-b'
      })
    ]);
    assertOneSuccess(
      planOutcomes,
      'PLAN_VERSION_CONFLICT',
      'Independent connections competing to create Plan version 2'
    );

    const decisionOutcomes = await Promise.all([
      workerA.invoke('resolveHumanDecision', {
        decisionId: 'concurrent_generic_decision',
        projectId: 'prj_concurrent',
        missionId: mission.id,
        outcome: 'approved',
        resolvedBy: 'worker-a',
        resolution: { selectedBy: 'worker-a' }
      }),
      workerB.invoke('resolveHumanDecision', {
        decisionId: 'concurrent_generic_decision',
        projectId: 'prj_concurrent',
        missionId: mission.id,
        outcome: 'approved',
        resolvedBy: 'worker-b',
        resolution: { selectedBy: 'worker-b' }
      })
    ]);
    assertOneSuccess(
      decisionOutcomes,
      'DECISION_ALREADY_RESOLVED',
      'Independent connections competing to resolve one Decision'
    );

    const approvalOutcomes = await Promise.all([
      workerA.invoke('resolvePlanApprovalDecision', {
        decisionId: 'concurrent_approval_2',
        projectId: 'prj_concurrent',
        missionId: approvalMission.id,
        expectedPlanId: candidate2.id,
        expectedPlanVersion: candidate2.version,
        expectedPlanHash: candidate2.planHash,
        expectedCurrentApprovedPlanId: approvedBase.id,
        outcome: 'approved',
        resolvedBy: 'worker-a',
        resolution: { approvedBy: 'worker-a' }
      }),
      workerB.invoke('resolvePlanApprovalDecision', {
        decisionId: 'concurrent_approval_3',
        projectId: 'prj_concurrent',
        missionId: approvalMission.id,
        expectedPlanId: candidate3.id,
        expectedPlanVersion: candidate3.version,
        expectedPlanHash: candidate3.planHash,
        expectedCurrentApprovedPlanId: approvedBase.id,
        outcome: 'approved',
        resolvedBy: 'worker-b',
        resolution: { approvedBy: 'worker-b' }
      })
    ]);
    assertOneSuccess(
      approvalOutcomes,
      'EXPECTED_APPROVED_PLAN_CONFLICT',
      'Independent connections approving different Plans from the same expected current Approved Plan'
    );

    await workerA.close();
    workerA = null;
    await workerB.close();
    workerB = null;

    const inspector = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      expect(
        inspector.prepare('SELECT MAX(version) AS version FROM project_charters WHERE project_id = ?')
          .get('prj_concurrent').version === 2,
        'Concurrent Charter creation produces exactly one new version'
      );
      expect(
        inspector.prepare('SELECT version FROM agent_profiles WHERE id = ?').get(profile.id).version === 2,
        'Concurrent Profile update produces exactly one version increment'
      );
      expect(
        inspector.prepare('SELECT COUNT(*) AS count FROM mission_plans WHERE project_id = ? AND mission_id = ?')
          .get('prj_concurrent', mission.id).count === 2,
        'Concurrent Plan creation produces exactly one new version'
      );
      expect(
        inspector.prepare('SELECT status FROM human_decisions WHERE id = ?')
          .get('concurrent_generic_decision').status === 'approved',
        'Concurrent Decision resolution commits exactly one terminal outcome'
      );
      expect(inspector.prepare(`SELECT count(*) AS n FROM run_events
        WHERE type='human_decision.requested' AND json_extract(payload_json,'$.decisionId')=?`)
        .get(retries[0].result.id).n === 1, 'Concurrent retry writes one Decision event');
      const approvedRows = inspector.prepare(`
        SELECT id FROM mission_plans
        WHERE project_id = ? AND mission_id = ? AND status = 'approved'
      `).all('prj_concurrent', approvalMission.id);
      const supersededRows = inspector.prepare(`
        SELECT id FROM mission_plans
        WHERE project_id = ? AND mission_id = ? AND status = 'superseded'
      `).all('prj_concurrent', approvalMission.id);
      expect(
        approvedRows.length === 1 && supersededRows.length === 1 && supersededRows[0].id === approvedBase.id,
        'Concurrent Plan approvals leave exactly one approved Plan and one preserved superseded Plan'
      );
      integrityIsClean(inspector, 'Concurrent repository database');
    } finally {
      inspector.close();
    }
  } finally {
    if (workerA) await workerA.close();
    if (workerB) await workerB.close();
    await safeRemoveTempDirectory(tempDirectory);
  }
}

async function runMain() {
  schemaSql = await readFile(SCHEMA_PATH, 'utf8');
  console.log('Domain utilities...');
  runDomainUtilityTests();
  console.log('Project Charter repository...');
  runCharterTests();
  console.log('Agent Profile repository...');
  runProfileTests();
  console.log('Mission repository...');
  runMissionTests();
  console.log('Mission Plan repository...');
  runPlanTests();
  console.log('Human Decision repository...');
  runHumanDecisionTests();
  console.log('Plan Approval transactions...');
  runPlanApprovalTests();
  console.log('Transaction fault injection...');
  runFaultInjectionTests();
  console.log('Deferred foreign-key COMMIT fault injection...');
  runCommitPhaseDeferredForeignKeyFaultTest();
  console.log('Independent-connection concurrency...');
  await runConcurrencyTests();
  console.log(`Mission repository tests passed (${assertionCount} assertions).`);
}

if (IS_WORKER) {
  workerMain();
} else {
  await runMain();
}
