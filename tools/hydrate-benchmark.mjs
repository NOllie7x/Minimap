import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../server/migrations.js';
import { buildStateFromDatabase } from '../server/index.js';

const SCALES = [
  { name: '100x10', tasks: 100, eventsPerTask: 10, seed: 10010 },
  { name: '1000x10', tasks: 1000, eventsPerTask: 10, seed: 11010 },
  { name: '5000x10', tasks: 5000, eventsPerTask: 10, seed: 15010 },
  { name: '1000x100', tasks: 1000, eventsPerTask: 100, seed: 11100 }
];
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const SERVER_PRAGMAS = 'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;';
const TABLES = ['projects', 'tasks', 'task_events', 'memberships', 'peer_asks', 'idempotency_keys'];
const STATES = ['ready', 'in_progress', 'waiting', 'parked', 'done', 'closed'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const EVENT_ACTIONS = ['checkpoint', 'update', 'handoff', 'start', 'lease_acquired', 'lease_released', 'wait', 'resume', 'done'];
const ASK_TYPES = ['question', 'decision', 'fyi'];

function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.slice(2).find((item) => item.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function integerArg(name, fallback, min, max) {
  const value = Number(argValue(name, fallback));
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} 必须是 ${min} 到 ${max} 之间的整数`);
  return value;
}

const WARM_SAMPLES = integerArg('warm-samples', 5, 1, 20);
const STARTUP_SAMPLES = integerArg('startup-samples', 3, 1, 10);
const OUTPUT_FILE = path.resolve(argValue('output', 'docs/hydrate-benchmark-results.json'));
const SCHEMA = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function elapsedMs(started, ended = process.hrtime.bigint()) {
  return Number(ended - started) / 1e6;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function mulberry32(seed) {
  let value = seed >>> 0;
  return () => {
    value += 0x6D2B79F5;
    let result = value;
    result = Math.imul(result ^ (result >>> 15), result | 1);
    result ^= result + Math.imul(result ^ (result >>> 7), result | 61);
    return ((result ^ (result >>> 14)) >>> 0) / 4294967296;
  };
}

function stats(values, digits = 3) {
  if (!values.length) return { count: 0, min: null, median: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return {
    count: sorted.length,
    min: round(sorted[0], digits),
    median: round(median, digits),
    max: round(sorted[sorted.length - 1], digits)
  };
}

function pragmaValue(database, pragma) {
  const row = database.prepare(`PRAGMA ${pragma}`).get();
  return row ? Object.values(row)[0] : null;
}

function tableCounts(database) {
  return Object.fromEntries(TABLES.map((table) => [
    table,
    database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count
  ]));
}

function createDatabase(file) {
  const database = new DatabaseSync(file);
  database.exec(SERVER_PRAGMAS);
  database.exec(SCHEMA);
  runMigrations(database);
  return database;
}

function seedWorkload(database, { tasks, eventsPerTask, seed }) {
  const random = mulberry32(seed);
  const projectCount = 5;
  const projectRows = [];
  const membershipRows = [];
  const taskRows = [];
  const tickets = [];
  const actors = ['owner-0', 'owner-1', 'worker-a', 'worker-b', 'reviewer-a'];

  for (let index = 0; index < projectCount; index += 1) {
    const created = iso(BASE_MS + index * 1000);
    const project = {
      id: `prj_bench_${index}`,
      prefix: `BM${index}`,
      title: `Hydration Benchmark Project ${index}`,
      visibility: index === projectCount - 1 ? 'private' : 'shared',
      owner: `owner-${index % 2}`,
      created_at: created,
      archived_at: null
    };
    projectRows.push(project);
    membershipRows.push({
      id: `mem_bench_${index}_owner`,
      project_id: project.id,
      subject_id: project.owner,
      role: 'manager',
      status: 'active',
      created_at: created
    });
    for (const [offset, actor] of ['worker-a', 'worker-b', 'reviewer-a'].entries()) {
      membershipRows.push({
        id: `mem_bench_${index}_${offset}`,
        project_id: project.id,
        subject_id: actor,
        role: actor === 'reviewer-a' ? 'viewer' : 'writer',
        status: 'active',
        created_at: iso(BASE_MS + index * 1000 + offset + 1)
      });
    }
  }

  for (let index = 0; index < tasks; index += 1) {
    const project = projectRows[index % projectCount];
    const number = Math.floor(index / projectCount) + 1;
    const ticket = `${project.prefix}-${number}`;
    const state = STATES[index % STATES.length];
    const createdMs = BASE_MS + 10_000 + index * 1000;
    const updatedMs = createdMs + (index % 11) * 60_000;
    const inProgress = state === 'in_progress';
    const archived = index % 37 === 0 && state !== 'in_progress';
    const task = {
      id: `task_bench_${String(index).padStart(6, '0')}`,
      project_id: project.id,
      project_prefix: project.prefix,
      project_number: number,
      record_kind: index % 13 === 0 ? 'knowledge' : 'work',
      title: `Benchmark task ${index}`,
      brief: `Deterministic hydration workload for task ${ticket}; realistic brief text with context and acceptance notes.`,
      dri: actors[index % actors.length],
      priority: PRIORITIES[index % PRIORITIES.length],
      due_at: index % 5 === 0 ? iso(BASE_MS + 3 * 86_400_000 + index * 60_000) : null,
      current_step: `step ${index % 23}: validate benchmark path and evidence`,
      state,
      version: 1 + (index % 12),
      created_at: iso(createdMs),
      updated_at: iso(updatedMs),
      blocked_by: state === 'waiting' && index >= projectCount ? tickets[index - projectCount] : null,
      lease_owner: inProgress ? actors[2 + (index % 2)] : null,
      lease_expires_at: inProgress ? iso(BASE_MS + 30 * 86_400_000 + index * 1000) : null,
      lease_heartbeat_at: inProgress ? iso(updatedMs) : null,
      lease_generation: inProgress ? 1 + (index % 5) : index % 6,
      workspace: inProgress ? `/workspace/${project.prefix.toLowerCase()}` : null,
      branch: inProgress ? `bench/${project.prefix.toLowerCase()}` : null,
      archived_at: archived ? iso(updatedMs + 60_000) : null
    };
    taskRows.push(task);
    tickets.push(ticket);
  }

  const askRows = [];
  for (let index = 0; index < tasks; index += 10) {
    const task = taskRows[index];
    const createdMs = BASE_MS + 50_000 + index * 900;
    const answered = index % 20 === 0;
    askRows.push({
      id: `ask_bench_${String(index).padStart(6, '0')}`,
      task_id: task.id,
      request_type: ASK_TYPES[index % ASK_TYPES.length],
      recipient_id: 'reviewer-a',
      question: `Should task ${task.title} proceed with option ${index % 3}?`,
      options_json: JSON.stringify([`option-${index % 3}`, `option-${(index + 1) % 3}`]),
      answer_json: answered ? JSON.stringify({ value: `option-${index % 3}`, note: 'benchmark answer' }) : null,
      status: answered ? 'answered' : 'open',
      created_by: 'owner-0',
      created_at: iso(createdMs),
      answered_at: answered ? iso(createdMs + 30_000) : null
    });
  }

  const idempotencyRows = [];
  for (let index = 0; index < tasks; index += 20) {
    const task = taskRows[index];
    const actor = actorForTask(task);
    const logicalKey = `bench_idem_${index}`;
    const requestId = `req_bench_idem_${index}`;
    idempotencyRows.push({
      key: `${actor}:${logicalKey}`,
      actor,
      status: 201,
      body_json: JSON.stringify({
        task: { id: task.id, ticket: tickets[index], title: task.title, version: task.version },
        receipt: `rcpt_bench_${index}`,
        request_id: requestId
      }),
      created_at: task.created_at,
      request_hash: crypto.createHash('sha256').update(`${task.id}:${index}`).digest('hex'),
      request_id: requestId
    });
  }

  const insertProject = database.prepare(
    'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const insertMembership = database.prepare(
    'INSERT INTO memberships(id, project_id, subject_id, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const insertTask = database.prepare(`
    INSERT INTO tasks (
      id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
      priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
      lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEvent = database.prepare(
    'INSERT INTO task_events(id, task_id, action, actor, at, from_state, to_state, note, context_json, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertAsk = database.prepare(
    'INSERT INTO peer_asks(id, task_id, request_type, recipient_id, question, options_json, answer_json, status, created_by, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertIdempotency = database.prepare(
    'INSERT INTO idempotency_keys(key, actor, status, body_json, created_at, request_hash, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );

  database.exec('BEGIN IMMEDIATE');
  try {
    for (const project of projectRows) {
      insertProject.run(project.id, project.prefix, project.title, project.visibility, project.owner, project.created_at, project.archived_at);
    }
    for (const member of membershipRows) {
      insertMembership.run(member.id, member.project_id, member.subject_id, member.role, member.status, member.created_at);
    }
    for (const task of taskRows) {
      insertTask.run(
        task.id, task.project_id, task.project_prefix, task.project_number, task.record_kind,
        task.title, task.brief, task.dri, task.priority, task.due_at, task.current_step,
        task.state, task.version, task.created_at, task.updated_at, task.blocked_by,
        task.lease_owner, task.lease_expires_at, task.lease_heartbeat_at, task.lease_generation,
        task.workspace, task.branch, task.archived_at
      );
    }
    for (let taskIndex = 0; taskIndex < taskRows.length; taskIndex += 1) {
      const task = taskRows[taskIndex];
      const createdMs = Date.parse(task.created_at);
      for (let eventIndex = 0; eventIndex < eventsPerTask; eventIndex += 1) {
        const action = eventIndex === 0 ? 'add' : EVENT_ACTIONS[eventIndex % EVENT_ACTIONS.length];
        const fromState = eventIndex === 0 ? null : STATES[(taskIndex + eventIndex) % STATES.length];
        const toState = action === 'add' ? 'ready' : STATES[(taskIndex + eventIndex + 1) % STATES.length];
        const eventId = `evt_bench_${String(taskIndex).padStart(6, '0')}_${String(eventIndex).padStart(3, '0')}`;
        insertEvent.run(
          eventId,
          task.id,
          action,
          actors[(taskIndex + eventIndex) % actors.length],
          iso(createdMs + eventIndex * 60_000),
          fromState,
          toState,
          `Event ${eventIndex} on ${task.project_prefix}-${task.project_number}: deterministic hydration benchmark activity ${Math.floor(random() * 1000)}`,
          JSON.stringify({
            details: `Benchmark context for task ${task.id}, event ${eventIndex}`,
            links: eventIndex % 3 === 0 ? [`https://example.org/evidence/${taskIndex}/${eventIndex}`] : [],
            iteration: eventIndex,
            next_step: eventIndex % 4 === 0 ? `next benchmark step ${eventIndex + 1}` : null
          }),
          `req_bench_${String(taskIndex).padStart(6, '0')}_${String(eventIndex).padStart(3, '0')}`
        );
      }
    }
    for (const ask of askRows) {
      insertAsk.run(
        ask.id, ask.task_id, ask.request_type, ask.recipient_id, ask.question,
        ask.options_json, ask.answer_json, ask.status, ask.created_by, ask.created_at, ask.answered_at
      );
    }
    for (const row of idempotencyRows) {
      insertIdempotency.run(
        row.key, row.actor, row.status, row.body_json, row.created_at, row.request_hash, row.request_id
      );
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
}

function actorForTask(task) {
  if (task.dri === 'owner-0' || task.dri === 'owner-1') return task.dri;
  return task.dri;
}

function summarizeHydration(samples) {
  const repeats = samples.filter((sample) => sample.phase === 'repeat');
  const fields = (selector) => stats(repeats.map(selector));
  return {
    repeat_count: repeats.length,
    hydrate_ms: fields((sample) => sample.hydrate_ms),
    query_ms: fields((sample) => sample.stages.query_ms),
    json_parse_ms: fields((sample) => sample.stages.json_parse_ms),
    state_build_ms: fields((sample) => sample.stages.state_build_ms),
    profile_total_ms: fields((sample) => sample.stages.total_ms),
    heap_used_delta_bytes: fields((sample) => sample.heap_used_delta_bytes),
    heap_used_after_bytes: fields((sample) => sample.heap_used_after_bytes),
    rss_delta_bytes: fields((sample) => sample.rss_delta_bytes),
    rss_after_bytes: fields((sample) => sample.rss_after_bytes)
  };
}

function summarizeStartup(samples) {
  const fields = (selector) => stats(samples.map(selector));
  return {
    startup_total_ms: fields((sample) => sample.startup_total_ms),
    state_load_ms: fields((sample) => sample.state_load_ms),
    hydrate_ms: fields((sample) => sample.hydrate_ms),
    query_ms: fields((sample) => sample.stages.query_ms),
    json_parse_ms: fields((sample) => sample.stages.json_parse_ms),
    state_build_ms: fields((sample) => sample.stages.state_build_ms)
  };
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function measureServerStartup(dataDir, dbFile, sampleNumber) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      MINIMAP_DATA_DIR: dataDir,
      MINIMAP_DB_FILE: dbFile,
      MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json'),
      MINIMAP_PROFILE_HYDRATE: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  let hydrateProfile = null;
  let startupProfile = null;
  const started = process.hrtime.bigint();
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    output += text;
    buffer += text;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === 'minimap_hydrate_profile') hydrateProfile = parsed;
          if (parsed.type === 'minimap_startup_profile') startupProfile = parsed;
        } catch {
          // Ignore non-profile lines.
        }
      }
      newline = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const response = await fetch(`${base}/healthz`);
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        // Retry while server starts.
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!ready) throw new Error(`server did not become ready: ${output}`);
    const startupTotalMs = elapsedMs(started);
    for (let attempt = 0; attempt < 100 && (!hydrateProfile || !startupProfile); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!hydrateProfile || !startupProfile) throw new Error(`startup profile logs missing: ${output}`);
    return {
      sample: sampleNumber,
      startup_total_ms: round(startupTotalMs),
      state_load_ms: round(startupProfile.state_load_ms),
      hydrate_ms: round(hydrateProfile.total_ms),
      stages: {
        query_ms: round(hydrateProfile.query_ms),
        json_parse_ms: round(hydrateProfile.json_parse_ms),
        state_build_ms: round(hydrateProfile.state_build_ms),
        total_ms: round(hydrateProfile.total_ms)
      }
    };
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', resolve);
      });
    }
  }
}

async function checkLeaseGenerationCheckConstraint() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minimap-check-constraint-'));
  const dbFile = path.join(directory, 'check.db');
  try {
    const database = createDatabase(dbFile);
    try {
      database.prepare(
        'INSERT INTO projects(id, prefix, title, visibility, owner, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('prj_check', 'CHK', 'Constraint check', 'shared', 'owner', iso(BASE_MS), null);
      database.prepare(`
        INSERT INTO tasks (
          id, project_id, project_prefix, project_number, record_kind, title, brief, dri,
          priority, due_at, current_step, state, version, created_at, updated_at, blocked_by,
          lease_owner, lease_expires_at, lease_heartbeat_at, lease_generation, workspace, branch, archived_at
        ) VALUES (?, 'prj_check', 'CHK', 1, 'work', 'Constraint task', '', 'owner', 'normal', NULL, 'step', 'ready', 1, ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL)
      `).run('task_check', iso(BASE_MS), iso(BASE_MS));
      const attempt = (value) => {
        try {
          database.prepare('UPDATE tasks SET lease_generation = ? WHERE id = ?').run(value, 'task_check');
          return { value, rejected: false };
        } catch (error) {
          return { value, rejected: true, error: error.message };
        }
      };
      return {
        negative_rejected: attempt(-1).rejected,
        overflow_rejected: attempt(9007199254740992).rejected,
        fractional_rejected: attempt(1.5).rejected
      };
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const environment = {
  node: process.version,
  v8: process.versions.v8,
  sqlite: process.versions.sqlite || null,
  platform: `${os.platform()} ${os.release()}`,
  arch: os.arch(),
  cpu_model: os.cpus()[0]?.model || null,
  cpu_count: os.cpus().length,
  total_memory_bytes: os.totalmem(),
  total_memory_mb: round(os.totalmem() / 1024 / 1024, 1),
  gc_exposed: typeof global.gc === 'function',
  gc_invoked_before_each_hydration: typeof global.gc === 'function',
  os_page_cache_flushed: false
};

const results = {
  generated_at: new Date().toISOString(),
  benchmark_parameters: {
    warm_samples_per_scale: WARM_SAMPLES,
    startup_samples_per_scale: STARTUP_SAMPLES,
    data_generation_excluded_from_hydration_ms: true,
    output_file: OUTPUT_FILE
  },
  environment,
  sqlite: null,
  lease_generation_check_constraint: await checkLeaseGenerationCheckConstraint(),
  scales: []
};

for (const scale of SCALES) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `minimap-hydrate-${scale.name}-`));
  const dbFile = path.join(directory, 'benchmark.db');
  try {
    const seedStarted = process.hrtime.bigint();
    const database = createDatabase(dbFile);
    let rows;
    try {
      seedWorkload(database, scale);
      rows = tableCounts(database);
      if (!results.sqlite) {
        results.sqlite = {
          version: database.prepare('SELECT sqlite_version() AS version').get().version,
          journal_mode: pragmaValue(database, 'journal_mode'),
          synchronous: pragmaValue(database, 'synchronous'),
          foreign_keys: pragmaValue(database, 'foreign_keys'),
          busy_timeout: pragmaValue(database, 'busy_timeout'),
          cache_size: pragmaValue(database, 'cache_size'),
          page_size: pragmaValue(database, 'page_size'),
          mmap_size: pragmaValue(database, 'mmap_size')
        };
      }
    } finally {
      database.close();
    }
    const seedingMs = elapsedMs(seedStarted);
    const databaseFileSize = (await stat(dbFile)).size;
    let walFileSize = 0;
    try { walFileSize = (await stat(`${dbFile}-wal`)).size; } catch { /* no WAL file */ }

    const hydrationDatabase = new DatabaseSync(dbFile);
    hydrationDatabase.exec(SERVER_PRAGMAS);
    const hydrationSamples = [];
    try {
      for (let sampleIndex = 0; sampleIndex <= WARM_SAMPLES; sampleIndex += 1) {
        if (global.gc) global.gc();
        const before = process.memoryUsage();
        const started = process.hrtime.bigint();
        let built = buildStateFromDatabase(hydrationDatabase, { profile: true });
        const hydrateMs = elapsedMs(started);
        const expectedHydratedRows = {
          projects: rows.projects,
          tasks: rows.tasks,
          events: rows.task_events,
          memberships: rows.memberships,
          asks: rows.peer_asks,
          idempotency: rows.idempotency_keys
        };
        if (JSON.stringify(built.profile.rows) !== JSON.stringify(expectedHydratedRows)) {
          throw new Error(`Hydrated rows mismatch for ${scale.name}: ${JSON.stringify(built.profile.rows)} !== ${JSON.stringify(expectedHydratedRows)}`);
        }
        if (global.gc) global.gc();
        const after = process.memoryUsage();
        hydrationSamples.push({
          sample: sampleIndex + 1,
          phase: sampleIndex === 0 ? 'first' : 'repeat',
          hydrate_ms: round(hydrateMs),
          stages: {
            query_ms: round(built.profile.query_ms),
            json_parse_ms: round(built.profile.json_parse_ms),
            state_build_ms: round(built.profile.state_build_ms),
            total_ms: round(built.profile.total_ms)
          },
          heap_used_before_bytes: before.heapUsed,
          heap_used_after_bytes: after.heapUsed,
          heap_used_delta_bytes: after.heapUsed - before.heapUsed,
          rss_before_bytes: before.rss,
          rss_after_bytes: after.rss,
          rss_delta_bytes: after.rss - before.rss
        });
        built = null;
      }
    } finally {
      hydrationDatabase.close();
    }

    const startupSamples = [];
    for (let sample = 1; sample <= STARTUP_SAMPLES; sample += 1) {
      startupSamples.push(await measureServerStartup(directory, dbFile, sample));
    }

    const scaleResult = {
      name: scale.name,
      task_count: scale.tasks,
      events_per_task: scale.eventsPerTask,
      requested_events: scale.tasks * scale.eventsPerTask,
      rows,
      sqlite_file_bytes: databaseFileSize,
      sqlite_file_mb: round(databaseFileSize / 1024 / 1024, 3),
      wal_file_bytes: walFileSize,
      seeding_ms: round(seedingMs),
      hydration: {
        samples: hydrationSamples,
        summary: summarizeHydration(hydrationSamples)
      },
      server_startup: {
        samples: startupSamples,
        summary: summarizeStartup(startupSamples)
      }
    };
    results.scales.push(scaleResult);

    const summary = scaleResult.hydration.summary;
    const startup = scaleResult.server_startup.summary;
    console.log([
      `${scale.name}:`,
      `hydrate repeat median=${summary.hydrate_ms.median}ms max=${summary.hydrate_ms.max}ms`,
      `startup total median=${startup.startup_total_ms.median}ms`,
      `startup state_load median=${startup.state_load_ms.median}ms`,
      `heap delta median=${round(summary.heap_used_delta_bytes.median / 1024 / 1024, 3)}MB`,
      `db=${scaleResult.sqlite_file_mb}MB`
    ].join(' '));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
await writeFile(OUTPUT_FILE, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
console.log(`Hydration benchmark results written to ${OUTPUT_FILE}`);
