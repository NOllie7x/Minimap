import http from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';
import { assertContextPackV2 } from './context-validator.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(ROOT, 'var'));
const DB_FILE = path.resolve(process.env.MINIMAP_DB_FILE || path.join(DATA_DIR, 'minimap.db'));
const LEGACY_DATA_FILE = path.resolve(process.env.MINIMAP_DATA_FILE || path.join(DATA_DIR, 'minimap.json'));
const PUBLIC_DIR = path.join(ROOT, 'web');
const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || '127.0.0.1';
const AUTH_MODE = process.env.MINIMAP_AUTH_MODE || 'local';
const TRUSTED_SUBJECT_HEADER = String(process.env.MINIMAP_TRUSTED_SUBJECT_HEADER || 'x-authenticated-subject').toLowerCase();
const TRUSTED_SIGNATURE_HEADER = String(process.env.MINIMAP_TRUSTED_SIGNATURE_HEADER || 'x-authenticated-signature').toLowerCase();
const TRUSTED_HEADER_SECRET = process.env.MINIMAP_TRUSTED_HEADER_SECRET || '';
const STATES = new Set(['ready', 'in_progress', 'waiting', 'parked', 'done', 'closed']);
const TRANSITIONS = {
  start: { from: ['ready'], to: 'in_progress' },
  wait: { from: ['in_progress', 'waiting'], to: 'waiting' },
  resume: { from: ['waiting'], to: 'in_progress' },
  park: { from: ['ready', 'in_progress', 'waiting'], to: 'parked' },
  unpark: { from: ['parked'], to: 'ready' },
  transfer: { from: ['ready', 'in_progress'], to: 'ready' },
  done: { from: ['in_progress'], to: 'done' },
  reopen: { from: ['done', 'closed'], to: 'ready' },
  close: { from: ['done'], to: 'closed' }
};
const ACTIVITY_ACTIONS = new Set(['log', 'checkpoint', 'handoff', 'question', 'decision', 'fyi', 'update']);
const ADMIN_ACTORS = new Set(['local-dev', ...(process.env.MINIMAP_ADMINS || '').split(',').map((x) => x.trim()).filter(Boolean)]);

let state;
let database;

function now() { return new Date().toISOString(); }
function id(prefix) { return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`; }
function actor(req) {
  if (AUTH_MODE === 'trusted-header') return String(req.headers[TRUSTED_SUBJECT_HEADER] || '');
  return String(req.headers['x-minimap-actor'] || 'local-dev');
}
function authenticate(req) {
  if (AUTH_MODE !== 'trusted-header') return { subject: actor(req) };
  const subject = actor(req);
  const signature = String(req.headers[TRUSTED_SIGNATURE_HEADER] || '');
  if (!TRUSTED_HEADER_SECRET || !subject || !signature) return { error: ['UNAUTHENTICATED', '需要可信网关身份'] };
  const expected = crypto.createHmac('sha256', TRUSTED_HEADER_SECRET).update(subject, 'utf8').digest('hex');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return { error: ['UNAUTHENTICATED', '可信网关身份签名无效'] };
  return { subject };
}
function validDateTime(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value)); }
function emptyState() { return { schema_version: 2, projects: [], tasks: [], events: [], memberships: [], asks: [], idempotency: {}, next_numbers: {} }; }
function asNullable(value) { return value === undefined ? null : value; }

function normalizeLegacy(input) {
  const base = emptyState();
  const source = input || {};
  base.projects = Array.isArray(source.projects) ? source.projects : [];
  base.tasks = Array.isArray(source.tasks) ? source.tasks.map((task) => ({ ...task, ticket: task.ticket || `${task.project_prefix}-${task.project_number}`, blocked_by: task.blocked_by ?? null })) : [];
  base.events = Array.isArray(source.events) ? source.events.map((event) => ({ ...event, from_state: event.from_state ?? null, to_state: event.to_state ?? null, context: event.context || {}, request_id: event.request_id || id('legacy') })) : [];
  base.memberships = Array.isArray(source.memberships) ? source.memberships : [];
  base.asks = Array.isArray(source.asks) ? source.asks : [];
  base.idempotency = source.idempotency && typeof source.idempotency === 'object' ? source.idempotency : {};
  base.next_numbers = source.next_numbers && typeof source.next_numbers === 'object' ? source.next_numbers : {};
  for (const project of base.projects) if (base.next_numbers[project.prefix] === undefined) base.next_numbers[project.prefix] = base.tasks.filter((task) => task.project_prefix === project.prefix).reduce((max, task) => Math.max(max, Number(task.project_number) || 0), 0);
  return base;
}

async function loadState() {
  await mkdir(DATA_DIR, { recursive: true });
  database = new DatabaseSync(DB_FILE);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, prefix TEXT NOT NULL UNIQUE, title TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'private')), owner TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), project_prefix TEXT NOT NULL, project_number INTEGER NOT NULL CHECK (project_number > 0), record_kind TEXT NOT NULL DEFAULT 'work' CHECK (record_kind IN ('work', 'knowledge')), title TEXT NOT NULL, brief TEXT NOT NULL DEFAULT '', dri TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')), due_at TEXT, current_step TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'in_progress', 'waiting', 'parked', 'done', 'closed')), version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, blocked_by TEXT, UNIQUE(project_prefix, project_number));
    CREATE TABLE IF NOT EXISTS task_events (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, from_state TEXT, to_state TEXT, note TEXT NOT NULL DEFAULT '', context_json TEXT NOT NULL DEFAULT '{}', request_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memberships (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), subject_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'writer', 'manager', 'admin')), status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, UNIQUE(project_id, subject_id));
    CREATE TABLE IF NOT EXISTS peer_asks (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), request_type TEXT NOT NULL CHECK (request_type IN ('question', 'decision', 'fyi')), recipient_id TEXT NOT NULL, question TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]', answer_json TEXT, status TEXT NOT NULL DEFAULT 'open', created_by TEXT NOT NULL, created_at TEXT NOT NULL, answered_at TEXT);
    CREATE TABLE IF NOT EXISTS idempotency_keys (key TEXT NOT NULL, actor TEXT NOT NULL, status INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(key, actor));
    CREATE INDEX IF NOT EXISTS idx_task_events_task_at ON task_events(task_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_state ON tasks(project_prefix, state);
    CREATE INDEX IF NOT EXISTS idx_peer_asks_recipient_status ON peer_asks(recipient_id, status);
  `);
  try { database.exec('ALTER TABLE tasks ADD COLUMN blocked_by TEXT'); } catch { /* already present */ }
  runMigrations(database);
  const projectRows = database.prepare('SELECT * FROM projects ORDER BY prefix').all();
  const taskRows = database.prepare('SELECT * FROM tasks ORDER BY project_prefix, project_number').all();
  const eventRows = database.prepare('SELECT * FROM task_events ORDER BY at').all();
  const membershipRows = database.prepare('SELECT * FROM memberships ORDER BY created_at').all();
  const askRows = database.prepare('SELECT * FROM peer_asks ORDER BY created_at').all();
  const idemRows = database.prepare('SELECT * FROM idempotency_keys ORDER BY created_at').all();
  if (!projectRows.length && existsSync(LEGACY_DATA_FILE)) { state = normalizeLegacy(JSON.parse(await readFile(LEGACY_DATA_FILE, 'utf8'))); await persist(); return state; }
  state = emptyState();
  state.projects = projectRows;
  state.tasks = taskRows.map((task) => ({ ...task, ticket: `${task.project_prefix}-${task.project_number}`, blocked_by: task.blocked_by ?? null }));
  state.events = eventRows.map((event) => ({ ...event, context: JSON.parse(event.context_json || '{}'), request_id: event.request_id || id('legacy') }));
  state.memberships = membershipRows;
  state.asks = askRows.map((ask) => ({ ...ask, options: JSON.parse(ask.options_json || '[]'), answer: ask.answer_json ? JSON.parse(ask.answer_json) : null }));
  for (const row of idemRows) { const storedKey = String(row.key).startsWith(`${row.actor}:`) ? String(row.key).slice(String(row.actor).length + 1) : row.key; state.idempotency[`${row.actor}:${storedKey}`] = { status: row.status, body: JSON.parse(row.body_json), created_at: row.created_at }; }
  for (const project of state.projects) state.next_numbers[project.prefix] = state.tasks.filter((task) => task.project_prefix === project.prefix).reduce((max, task) => Math.max(max, Number(task.project_number) || 0), 0);
  return state;
}

async function persist() {
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec('DELETE FROM task_events; DELETE FROM peer_asks; DELETE FROM memberships; DELETE FROM tasks; DELETE FROM projects; DELETE FROM idempotency_keys;');
    const projectInsert = database.prepare('INSERT INTO projects (id,prefix,title,visibility,owner,created_at) VALUES (?,?,?,?,?,?)');
    for (const project of state.projects) projectInsert.run(project.id, project.prefix, project.title, project.visibility, project.owner, project.created_at);
    const taskInsert = database.prepare('INSERT INTO tasks (id,project_id,project_prefix,project_number,record_kind,title,brief,dri,priority,due_at,current_step,state,version,created_at,updated_at,blocked_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const task of state.tasks) taskInsert.run(task.id, task.project_id, task.project_prefix, task.project_number, task.record_kind, task.title, task.brief, task.dri, task.priority, asNullable(task.due_at), task.current_step, task.state, task.version, task.created_at, task.updated_at, asNullable(task.blocked_by));
    const eventInsert = database.prepare('INSERT INTO task_events (id,task_id,action,actor,at,from_state,to_state,note,context_json,request_id) VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const event of state.events) eventInsert.run(event.id, event.task_id, event.action, event.actor, event.at, asNullable(event.from_state), asNullable(event.to_state), event.note || '', JSON.stringify(event.context || {}), event.request_id || id('legacy'));
    const memberInsert = database.prepare('INSERT INTO memberships (id,project_id,subject_id,role,status,created_at) VALUES (?,?,?,?,?,?)');
    for (const member of state.memberships) memberInsert.run(member.id || id('mem'), member.project_id, member.subject_id, member.role, member.status || 'active', member.created_at || now());
    const askInsert = database.prepare('INSERT INTO peer_asks (id,task_id,request_type,recipient_id,question,options_json,answer_json,status,created_by,created_at,answered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const ask of state.asks) askInsert.run(ask.id, ask.task_id, ask.request_type, ask.recipient_id, ask.question, JSON.stringify(ask.options || []), ask.answer ? JSON.stringify(ask.answer) : null, ask.status, ask.created_by, ask.created_at, asNullable(ask.answered_at));
    const idemInsert = database.prepare('INSERT INTO idempotency_keys (key,actor,status,body_json,created_at) VALUES (?,?,?,?,?)');
    for (const [compound, item] of Object.entries(state.idempotency || {})) { const split = compound.indexOf(':'); const who = split < 0 ? 'local-dev' : compound.slice(0, split); const key = split < 0 ? compound : compound.slice(split + 1); idemInsert.run(`${who}:${key}`, who, item.status, JSON.stringify(item.body), item.created_at || now()); }
    database.exec('COMMIT');
  } catch (error) { database.exec('ROLLBACK'); throw error; }
}

function send(res, status, body, headers = {}) { const payload = typeof body === 'string' ? body : JSON.stringify(body); res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers }); res.end(payload); }
function error(res, status, code, message, details = {}) { send(res, status, { error: { code, message, details }, request_id: res.requestId }); }
async function body(req) { let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) throw Object.assign(new Error('请求体过大'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }); } if (!raw) return {}; try { return JSON.parse(raw); } catch { throw Object.assign(new Error('请求体必须是 JSON'), { status: 400, code: 'INVALID_JSON' }); } }
function projectByPrefix(prefix) { return state.projects.find((item) => item.prefix === prefix); }
function taskByTicket(ticket) { const match = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/.exec(ticket); return match ? state.tasks.find((item) => item.project_prefix === match[1] && item.project_number === Number(match[2])) : undefined; }
function projectForTask(task) { return projectByPrefix(task.project_prefix); }
function membership(projectId, subjectId) { return state.memberships.find((item) => item.project_id === projectId && item.subject_id === subjectId && item.status === 'active'); }
function isAdmin(subject) { return ADMIN_ACTORS.has(subject); }
function canRead(project, subject) { return Boolean(project && (project.visibility !== 'private' || isAdmin(subject) || project.owner === subject || membership(project.id, subject))); }
function canWrite(project, subject) { const role = membership(project?.id, subject)?.role; return Boolean(project && (isAdmin(subject) || project.owner === subject || ['member', 'writer', 'manager', 'admin'].includes(role))); }
function canManage(project, subject) { const role = membership(project?.id, subject)?.role; return Boolean(project && (isAdmin(subject) || project.owner === subject || ['manager', 'admin'].includes(role))); }
function dependencyByTicket(ticket) { return taskByTicket(String(ticket || '').trim()); }
function dependencyCycle(task, dependency) {
  const seen = new Set(); let current = dependency;
  while (current) {
    if (current.ticket === task.ticket) return true;
    if (seen.has(current.ticket)) return true;
    seen.add(current.ticket);
    current = dependencyByTicket(current.blocked_by);
  }
  return false;
}
function publicTask(task) { return { ...task, events: state.events.filter((item) => item.task_id === task.id).sort((a, b) => b.at.localeCompare(a.at)), asks: state.asks.filter((ask) => ask.task_id === task.id).sort((a, b) => b.created_at.localeCompare(a.created_at)) }; }
function contextPack(task) {
  const events = state.events.filter((item) => item.task_id === task.id).sort((a, b) => b.at.localeCompare(a.at));
  const asks = state.asks.filter((item) => item.task_id === task.id).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const dependency = task.blocked_by ? dependencyByTicket(task.blocked_by) : null;
  const waitEvent = events.find((event) => event.action === 'wait');
  const blocker = dependency
    ? { kind: 'task', ticket: dependency.ticket, title: dependency.title, state: dependency.state, current_step: dependency.current_step }
    : task.state === 'waiting'
      ? { kind: 'external', waiting_on: waitEvent?.context?.waiting_on || waitEvent?.note || '外部输入' }
      : null;
  const openAsks = asks.filter((ask) => ask.status === 'open').map((ask) => ({ id: ask.id, request_type: ask.request_type, recipient_id: ask.recipient_id, question: ask.question, options: ask.options || [] }));
  const recentActivity = events.slice(0, 8).map((event) => ({ action: event.action, actor: event.actor, at: event.at, note: event.note, details: event.context?.details || '', request_id: event.request_id }));
  const lines = [`${task.ticket} · ${task.title}`, `状态：${task.state}；负责人：${task.dri}；版本：${task.version}`, `下一步：${task.current_step}`];
  if (blocker) lines.push(blocker.kind === 'task' ? `阻塞：等待 ${blocker.ticket}（${blocker.state}）` : `等待：${blocker.waiting_on}`);
  if (openAsks.length) lines.push(`待处理请求：${openAsks.map((ask) => `${ask.request_type} → ${ask.recipient_id}: ${ask.question}`).join('；')}`);
  const checkpoint = events.find((event) => event.action === 'checkpoint');
  if (checkpoint) lines.push(`最近检查点：${checkpoint.note}${checkpoint.context?.details ? `（${checkpoint.context.details}）` : ''}`);
  return {
    schema_version: 1,
    generated_at: now(),
    ticket: task.ticket,
    project_prefix: task.project_prefix,
    record_kind: task.record_kind,
    title: task.title,
    brief: task.brief,
    state: task.state,
    dri: task.dri,
    priority: task.priority,
    due_at: task.due_at,
    version: task.version,
    created_at: task.created_at,
    updated_at: task.updated_at,
    current_step: task.current_step,
    blocker,
    open_requests: openAsks,
    recent_activity: recentActivity,
    // Keep the normalized fields above for agents while retaining a compact
    // handoff string that can be pasted into a new coding session.
    resume_summary: lines.join('\n')
  };
}

const CONTEXT_SECTIONS = new Set(['activity', 'requests', 'dependencies', 'steps', 'goals', 'evidence']);
function boundedNumber(value, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) return null;
  return number;
}
function contextOptions(url) {
  const version = url.searchParams.get('version') || '1';
  if (!['1', '2'].includes(version)) return { error: ['UNSUPPORTED_CONTEXT_VERSION', '不支持的上下文摘要版本', { supported: [1, 2] }] };
  if (version === '1') return { version: 1 };
  const activityLimit = boundedNumber(url.searchParams.get('activity_limit'), 8, 0, 50);
  const requestLimit = boundedNumber(url.searchParams.get('request_limit'), 20, 0, 50);
  const dependencyDepth = boundedNumber(url.searchParams.get('dependency_depth'), 1, 0, 3);
  if ([activityLimit, requestLimit, dependencyDepth].some((value) => value === null)) return { error: ['INVALID_CONTEXT_OPTIONS', '上下文摘要参数无效', { activity_limit: '0..50', request_limit: '0..50', dependency_depth: '0..3' }] };
  const includeValue = url.searchParams.get('include');
  const include = includeValue === null || includeValue.trim() === ''
    ? [...CONTEXT_SECTIONS]
    : [...new Set(includeValue.split(',').map((item) => item.trim()).filter(Boolean))];
  if (include.some((item) => !CONTEXT_SECTIONS.has(item))) return { error: ['INVALID_CONTEXT_OPTIONS', 'include 包含不支持的上下文分区', { supported: [...CONTEXT_SECTIONS] }] };
  return { version: 2, activityLimit, requestLimit, dependencyDepth, include };
}
function activityItem(event) {
  return {
    event_id: event.id,
    action: event.action,
    actor: event.actor,
    at: event.at,
    from_state: event.from_state ?? null,
    to_state: event.to_state ?? null,
    note: event.note || '',
    details: event.context?.details || '',
    links: Array.isArray(event.context?.links) ? event.context.links : [],
    request_id: event.request_id || ''
  };
}
function requestItem(ask) {
  return {
    id: ask.id,
    request_type: ask.request_type,
    recipient_id: ask.recipient_id,
    question: ask.question,
    options: ask.options || [],
    answer: ask.answer ?? null,
    status: ask.status,
    created_by: ask.created_by,
    created_at: ask.created_at,
    answered_at: ask.answered_at ?? null
  };
}
function relatedTask(task, relation) {
  return { ticket: task.ticket, title: task.title, state: task.state, current_step: task.current_step, relation };
}
function contextPackV2(task, options) {
  const project = projectForTask(task);
  const allEvents = state.events.filter((item) => item.task_id === task.id).sort((a, b) => b.at.localeCompare(a.at));
  const allAsks = state.asks.filter((item) => item.task_id === task.id).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const include = new Set(options.include);
  const events = include.has('activity') ? allEvents.slice(0, options.activityLimit) : [];
  const asks = include.has('requests') ? allAsks.slice(0, options.requestLimit) : [];
  const openAsks = asks.filter((ask) => ask.status === 'open').map(requestItem);
  const answeredAsks = asks.filter((ask) => ask.status === 'answered').map(requestItem);
  const checkpointEvent = allEvents.find((event) => event.action === 'checkpoint');
  const handoffEvent = allEvents.find((event) => event.action === 'handoff');
  const waitEvent = allEvents.find((event) => event.action === 'wait');
  const blockers = [];
  const dependsOn = [];
  const blocking = [];
  let dependencyTotal = task.blocked_by ? 1 : 0;
  let dependencyCursor = task.blocked_by ? dependencyByTicket(task.blocked_by) : null;
  const dependencySeen = new Set();
  while (dependencyCursor && !dependencySeen.has(dependencyCursor.ticket)) {
    dependencySeen.add(dependencyCursor.ticket);
    if (dependencyCursor.blocked_by) dependencyTotal += 1;
    dependencyCursor = dependencyByTicket(dependencyCursor.blocked_by);
  }
  if (include.has('dependencies') && options.dependencyDepth > 0) {
    let dependency = task.blocked_by ? dependencyByTicket(task.blocked_by) : null;
    let depth = 0;
    const seen = new Set();
    while (dependency && depth < options.dependencyDepth && !seen.has(dependency.ticket)) {
      seen.add(dependency.ticket);
      const resolved = ['done', 'closed'].includes(dependency.state);
      dependsOn.push(relatedTask(dependency, 'blocked_by'));
      blockers.push({ id: dependency.id, kind: 'task', status: resolved ? 'resolved' : 'open', ticket: dependency.ticket, title: dependency.title, state: dependency.state, current_step: dependency.current_step, waiting_on: null, condition: 'done', source_event_id: waitEvent?.id || null, created_at: waitEvent?.at || null, resolved_at: resolved ? dependency.updated_at : null });
      dependency = dependencyByTicket(dependency.blocked_by);
      depth += 1;
    }
    for (const candidate of state.tasks.filter((item) => item.blocked_by === task.ticket)) blocking.push(relatedTask(candidate, 'blocks'));
  }
  if (include.has('dependencies') && task.state === 'waiting' && !task.blocked_by) {
    blockers.push({ id: null, kind: 'external', status: 'open', ticket: null, title: null, state: null, current_step: null, waiting_on: waitEvent?.context?.waiting_on || waitEvent?.note || '外部输入', condition: null, source_event_id: waitEvent?.id || null, created_at: waitEvent?.at || null, resolved_at: null });
  }
  const lines = [`${task.ticket} · ${task.title}`, `状态：${task.state}；负责人：${task.dri}；版本：${task.version}`, `下一步：${task.current_step}`];
  for (const blocker of blockers.filter((item) => item.status === 'open')) lines.push(blocker.kind === 'task' ? `阻塞：等待 ${blocker.ticket}（${blocker.state}）` : `等待：${blocker.waiting_on}`);
  if (openAsks.length) lines.push(`待处理请求：${openAsks.map((ask) => `${ask.request_type} → ${ask.recipient_id}: ${ask.question}`).join('；')}`);
  if (checkpointEvent) lines.push(`最近检查点：${checkpointEvent.note}${checkpointEvent.context?.details ? `（${checkpointEvent.context.details}）` : ''}`);
  const omitted = {
    activity: include.has('activity') ? Math.max(0, allEvents.length - events.length) : allEvents.length,
    requests: include.has('requests') ? Math.max(0, allAsks.length - asks.length) : allAsks.length,
    dependencies: include.has('dependencies') ? Math.max(0, dependencyTotal + state.tasks.filter((item) => item.blocked_by === task.ticket).length - dependsOn.length - blocking.length) : (dependencyTotal + state.tasks.filter((item) => item.blocked_by === task.ticket).length)
  };
  const unsupported = ['steps', 'goals', 'evidence'];
  return {
    schema_version: 2,
    meta: { ticket: task.ticket, project: { prefix: project?.prefix || task.project_prefix, title: project?.title || '' }, generated_at: now(), task_version: task.version, task_updated_at: task.updated_at },
    task: { id: task.id, ticket: task.ticket, record_kind: task.record_kind, title: task.title, brief: task.brief, state: task.state, priority: task.priority, dri: task.dri, due_at: task.due_at, current_step: task.current_step, created_at: task.created_at, updated_at: task.updated_at },
    resume: { next_step: { text: task.current_step, source: 'task.current_step' }, last_checkpoint: checkpointEvent ? activityItem(checkpointEvent) : null, last_handoff: handoffEvent ? activityItem(handoffEvent) : null, summary: lines.join('\n'), resume_summary: lines.join('\n') },
    blockers,
    requests: { open: openAsks, recent_answered: answeredAsks },
    activity: { recent: events.map(activityItem), last_checkpoint: checkpointEvent?.id || null, last_handoff: handoffEvent?.id || null },
    related: { depends_on: dependsOn, blocking },
    steps: [], goals: [], evidence: [],
    coverage: { included: options.include, limits: { activity: options.activityLimit, requests: options.requestLimit, dependency_depth: options.dependencyDepth }, omitted, unsupported },
    extensions: {}
  };
}
function addEvent(task, action, req, note, extra = {}) { const event = { id: id('evt'), task_id: task.id, action, actor: actor(req), at: now(), from_state: extra.from_state ?? task.state, to_state: extra.to_state ?? task.state, note: note || '', context: extra.context || {}, request_id: req.requestId }; state.events.push(event); return event; }
function receipt() { return id('rcpt'); }
function checkRead(res, project, subject) { if (!canRead(project, subject)) { error(res, 404, 'NOT_FOUND', '资源不存在'); return false; } return true; }
function checkWrite(res, project, subject) { if (!canWrite(project, subject)) { error(res, 403, 'FORBIDDEN', '当前主体无权修改此项目'); return false; } return true; }
function checkExpected(res, task, input) { if (input.expected_version !== undefined && Number(input.expected_version) !== task.version) { error(res, 409, 'TASK_VERSION_CONFLICT', '工单已被其他人更新', { current_version: task.version, task: publicTask(task) }); return false; } return true; }
function replay(req, res) { const key = req.headers['idempotency-key']; if (!key || req.method === 'GET') return false; const saved = state.idempotency[`${actor(req)}:${key}`]; if (!saved) return false; send(res, saved.status, saved.body, { 'x-idempotent-replay': 'true' }); return true; }
async function writeResult(req, res, status, bodyValue) { const key = req.headers['idempotency-key']; if (key) { state.idempotency[`${actor(req)}:${key}`] = { status, body: bodyValue, created_at: now() }; await persist(); } send(res, status, bodyValue); }
function visibleProjects(subject) { return state.projects.filter((project) => canRead(project, subject)); }
function visibleTasks(subject) { const projects = new Set(visibleProjects(subject).map((project) => project.prefix)); return state.tasks.filter((task) => projects.has(task.project_prefix)); }

async function route(req, res) {
  res.requestId = id('req'); const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); const pathname = url.pathname.replace(/^\/minimap(?=\/|$)/, '') || '/'; const auth = authenticate(req); if (auth.error) return error(res, 401, auth.error[0], auth.error[1]); const subject = auth.subject;
  if (replay(req, res)) return;
  if (pathname === '/healthz') return send(res, 200, { status: 'ok', service: 'minimap-local', request_id: res.requestId });
  if (pathname === '/readyz') return send(res, 200, { status: 'ready', schema_version: state.schema_version, request_id: res.requestId });
  if (pathname === '/api/v1/context' && req.method === 'GET') return send(res, 200, { service: 'minimap-local', actor: subject, schema_version: state.schema_version, capabilities: [...Object.keys(TRANSITIONS), 'context_pack'], context_pack_versions: [1, 2], activity_actions: [...ACTIVITY_ACTIONS], projects: visibleProjects(subject).map((project) => ({ prefix: project.prefix, title: project.title, visibility: project.visibility })), request_id: res.requestId });
  if (pathname === '/' || pathname === '/index.html') return serveStatic(res, 'index.html');
  if (!pathname.startsWith('/api/v1/')) return serveStatic(res, pathname.slice(1));
  try {
    if (pathname === '/api/v1/projects' && req.method === 'GET') return send(res, 200, { items: visibleProjects(subject), request_id: res.requestId });
    if (pathname === '/api/v1/projects' && req.method === 'POST') {
      const input = await body(req); const prefix = String(input.prefix || '').trim().toUpperCase(); if (!/^[A-Z][A-Z0-9_]{0,15}$/.test(prefix) || !String(input.title || '').trim()) return error(res, 400, 'INVALID_PROJECT', '项目需要有效的 prefix 和 title'); if (projectByPrefix(prefix)) return error(res, 409, 'PROJECT_EXISTS', '项目 prefix 已存在');
      const project = { id: id('prj'), prefix, title: String(input.title).trim(), visibility: input.visibility === 'private' ? 'private' : 'shared', owner: subject, created_at: now() }; state.projects.push(project); state.next_numbers[prefix] = 0; state.memberships.push({ id: id('mem'), project_id: project.id, subject_id: subject, role: 'manager', status: 'active', created_at: now() }); await persist(); return writeResult(req, res, 201, { project, receipt: receipt(), request_id: res.requestId });
    }
    const projectMatch = /^\/api\/v1\/projects\/([^/]+)(?:\/(members))?$/.exec(pathname);
    if (projectMatch) {
      const project = projectByPrefix(decodeURIComponent(projectMatch[1]).toUpperCase()); if (!project || !checkRead(res, project, subject)) return;
      if (!projectMatch[2] && req.method === 'GET') return send(res, 200, { project, members: state.memberships.filter((item) => item.project_id === project.id), request_id: res.requestId });
      if (projectMatch[2] === 'members' && req.method === 'GET') return send(res, 200, { items: state.memberships.filter((item) => item.project_id === project.id), request_id: res.requestId });
      if (projectMatch[2] === 'members' && req.method === 'POST') {
        if (!canManage(project, subject)) return error(res, 403, 'FORBIDDEN', '只有项目管理者可以管理成员'); const input = await body(req); const memberSubject = String(input.subject_id || '').trim(); const role = String(input.role || 'member'); if (!memberSubject || !['viewer', 'member', 'writer', 'manager', 'admin'].includes(role)) return error(res, 400, 'INVALID_MEMBER', '成员需要 subject_id 和有效 role'); const existing = membership(project.id, memberSubject); if (existing) { existing.role = role; existing.status = 'active'; } else state.memberships.push({ id: id('mem'), project_id: project.id, subject_id: memberSubject, role, status: 'active', created_at: now() }); await persist(); return writeResult(req, res, 201, { member: membership(project.id, memberSubject), receipt: receipt(), request_id: res.requestId });
      }
    }
    if (pathname === '/api/v1/tasks' && req.method === 'GET') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 100); const offset = Math.max(Number(url.searchParams.get('cursor') || 0), 0); const project = url.searchParams.get('project')?.toUpperCase(); const stateFilter = url.searchParams.get('state'); const dri = url.searchParams.get('dri'); const priority = url.searchParams.get('priority');
      const items = visibleTasks(subject).filter((task) => (!project || task.project_prefix === project) && (!stateFilter || task.state === stateFilter) && (!dri || task.dri === dri) && (!priority || task.priority === priority)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)); const page = items.slice(offset, offset + limit); return send(res, 200, { items: page.map(publicTask), next_cursor: offset + limit < items.length ? String(offset + limit) : null, request_id: res.requestId });
    }
    if (pathname === '/api/v1/tasks' && req.method === 'POST') {
      const input = await body(req); const prefix = String(input.project || '').toUpperCase(); const project = projectByPrefix(prefix); if (!project) return error(res, 404, 'PROJECT_NOT_FOUND', '项目不存在'); if (!checkWrite(res, project, subject)) return; if (!String(input.title || '').trim() || !String(input.step || '').trim()) return error(res, 400, 'INVALID_TASK', '工单需要 title 和 step'); if (input.due_at !== undefined && input.due_at !== null && !validDateTime(input.due_at)) return error(res, 400, 'INVALID_TASK', 'due_at 必须是 UTC ISO-8601 时间');
      const number = (state.next_numbers[prefix] || 0) + 1; state.next_numbers[prefix] = number; const timestamp = now(); const task = { id: id('task'), ticket: `${prefix}-${number}`, project_prefix: prefix, project_id: project.id, project_number: number, record_kind: input.record_kind === 'knowledge' ? 'knowledge' : 'work', title: String(input.title).trim(), brief: String(input.brief || ''), dri: String(input.dri || subject), priority: ['low', 'normal', 'high', 'urgent'].includes(input.priority) ? input.priority : 'normal', due_at: input.due_at || null, current_step: String(input.step).trim(), state: 'ready', version: 1, created_at: timestamp, updated_at: timestamp, blocked_by: null }; state.tasks.push(task); addEvent(task, 'add', req, `创建工单：${task.current_step}`, { from_state: null, to_state: 'ready' }); await persist(); return writeResult(req, res, 201, { task: publicTask(task), receipt: receipt(), next_step: task.current_step, request_id: res.requestId });
    }
    const taskMatch = /^\/api\/v1\/tasks\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (taskMatch) {
      const task = taskByTicket(decodeURIComponent(taskMatch[1])); const project = task && projectForTask(task); if (!task || !project || !checkRead(res, project, subject)) return; const suffix = taskMatch[2] || '';
      if (!suffix && req.method === 'GET') return send(res, 200, { task: publicTask(task), request_id: res.requestId });
      if (suffix === 'context-pack' && req.method === 'GET') {
        const options = contextOptions(url);
        if (options.error) return error(res, 400, options.error[0], options.error[1], options.error[2]);
        const context = options.version === 2 ? contextPackV2(task, options) : contextPack(task);
        if (options.version === 2) {
          const etag = `\"${task.ticket}:${task.version}:${url.searchParams.toString()}\"`;
          if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); return res.end(); }
          return send(res, 200, { context, request_id: res.requestId }, { etag });
        }
        return send(res, 200, { context: { ...context, request_id: res.requestId }, request_id: res.requestId });
      }
      if (suffix === 'events' && req.method === 'GET') return send(res, 200, { items: state.events.filter((event) => event.task_id === task.id).sort((a, b) => b.at.localeCompare(a.at)), request_id: res.requestId });
      if (suffix === 'activity' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return; const input = await body(req); const action = String(input.action || 'log'); if (!ACTIVITY_ACTIONS.has(action) || !String(input.note || '').trim()) return error(res, 400, 'INVALID_ACTIVITY', '活动需要有效 action 和 note'); if (['done', 'closed'].includes(task.state)) return error(res, 409, 'TASK_LOCKED', '已完成工单需要先 reopen'); if (!checkExpected(res, task, input)) return;
        const from = task.state; if (action === 'update' || action === 'handoff') { if (!String(input.next_step || '').trim()) return error(res, 400, 'INVALID_NEXT_STEP', 'update/handoff 需要 next_step'); task.current_step = String(input.next_step).trim(); } if (action === 'handoff' && input.new_dri) task.dri = String(input.new_dri).trim(); task.version++; task.updated_at = now(); const event = addEvent(task, action, req, String(input.note).trim(), { from_state: from, to_state: task.state, context: { details: input.details || '', links: input.links || [], next_step: input.next_step || null, new_dri: input.new_dri || null } }); await persist(); return writeResult(req, res, 201, { event, task: publicTask(task), receipt: receipt(), next_step: task.current_step, request_id: res.requestId });
      }
      if (suffix === 'transitions' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return; const input = await body(req); const transition = TRANSITIONS[input.transition]; if (!transition) return error(res, 400, 'UNKNOWN_TRANSITION', '不支持的状态动作'); if (!checkExpected(res, task, input)) return; if (!transition.from.includes(task.state)) return error(res, 409, 'INVALID_TRANSITION', `当前状态 ${task.state} 不能执行 ${input.transition}`);
        if (input.transition === 'wait' && !String(input.waiting_on || input.blocked_by || '').trim()) return error(res, 400, 'WAITING_ON_REQUIRED', 'wait 需要 waiting_on 或 blocked_by'); if (input.transition === 'done' && !String(input.result || input.note || '').trim()) return error(res, 400, 'RESULT_REQUIRED', 'done 需要 result 或 note'); if (input.transition === 'transfer' && !String(input.new_dri || '').trim()) return error(res, 400, 'NEW_DRI_REQUIRED', 'transfer 需要 new_dri');
        if (input.transition === 'wait' && input.blocked_by) {
          const dependency = dependencyByTicket(input.blocked_by);
          if (!dependency) return error(res, 404, 'DEPENDENCY_NOT_FOUND', '阻塞依赖工单不存在');
          if (dependency.ticket === task.ticket) return error(res, 400, 'SELF_DEPENDENCY', '工单不能依赖自己');
          if (['done', 'closed'].includes(dependency.state)) return error(res, 409, 'DEPENDENCY_ALREADY_RESOLVED', '阻塞依赖已经完成，无需进入等待');
          if (dependencyCycle(task, dependency)) return error(res, 409, 'DEPENDENCY_CYCLE', '阻塞依赖会形成循环');
        }
        const from = task.state; task.state = transition.to; task.current_step = input.next_step ? String(input.next_step).trim() : task.current_step; if (input.transition === 'wait') task.blocked_by = input.blocked_by || null; if (input.transition === 'reopen' || input.transition === 'unpark') task.blocked_by = null; if (input.transition === 'transfer') task.dri = String(input.new_dri).trim(); task.version++; task.updated_at = now(); const event = addEvent(task, input.transition, req, input.note || input.result || '', { from_state: from, to_state: task.state, context: { waiting_on: input.waiting_on || null, blocked_by: input.blocked_by || null, result: input.result || null, new_dri: input.new_dri || null } }); const resolved = [];
        if (input.transition === 'done') for (const dependent of state.tasks.filter((item) => item.blocked_by === task.ticket && item.state === 'waiting')) { dependent.blocked_by = null; dependent.state = 'ready'; dependent.version++; dependent.updated_at = now(); resolved.push(dependent.ticket); addEvent(dependent, 'dependency_resolved', req, `依赖 ${task.ticket} 已完成，工单恢复就绪`, { from_state: 'waiting', to_state: 'ready', context: { dependency: task.ticket } }); }
        await persist(); return writeResult(req, res, 200, { task: publicTask(task), event, resolved_dependents: resolved, receipt: receipt(), next_step: task.current_step, request_id: res.requestId });
      }
    }
    const askTaskMatch = /^\/api\/v1\/tasks\/([^/]+)\/peer-asks$/.exec(pathname);
    if (askTaskMatch && req.method === 'POST') {
      const task = taskByTicket(decodeURIComponent(askTaskMatch[1])); const project = task && projectForTask(task); if (!task || !project || !checkRead(res, project, subject)) return; if (!checkWrite(res, project, subject)) return; const input = await body(req); const type = String(input.request_type || 'question'); const recipient = String(input.recipient_id || '').trim(); const question = String(input.question || '').trim(); if (!['question', 'decision', 'fyi'].includes(type) || !recipient || !question) return error(res, 400, 'INVALID_ASK', '请求需要 request_type、recipient_id 和 question');
      const ask = { id: id('ask'), task_id: task.id, request_type: type, recipient_id: recipient, question, options: Array.isArray(input.options) ? input.options : [], answer: null, status: 'open', created_by: subject, created_at: now(), answered_at: null }; state.asks.push(ask); task.version++; task.updated_at = now(); addEvent(task, type, req, question, { context: { ask_id: ask.id, recipient_id: recipient, options: ask.options } }); await persist(); return writeResult(req, res, 201, { ask, task: publicTask(task), receipt: receipt(), request_id: res.requestId });
    }
    const answerMatch = /^\/api\/v1\/peer-asks\/([^/]+)\/answer$/.exec(pathname);
    if (answerMatch && req.method === 'POST') {
      const ask = state.asks.find((item) => item.id === decodeURIComponent(answerMatch[1])); if (!ask) return error(res, 404, 'NOT_FOUND', '请求不存在'); const task = state.tasks.find((item) => item.id === ask.task_id); const project = projectForTask(task); if (!canRead(project, subject)) return error(res, 404, 'NOT_FOUND', '请求不存在'); if (ask.recipient_id !== subject && !canManage(project, subject)) return error(res, 403, 'FORBIDDEN', '只有指定接收者可以回答'); if (ask.status !== 'open') return error(res, 409, 'ASK_ALREADY_ANSWERED', '请求已经处理'); const input = await body(req); if (input.answer === undefined || input.answer === null || input.answer === '') return error(res, 400, 'ANSWER_REQUIRED', 'answer 不能为空'); ask.answer = { value: input.answer, note: input.note || '' }; ask.status = 'answered'; ask.answered_at = now(); task.version++; task.updated_at = now(); addEvent(task, 'answer', req, input.note || `已回答 ${ask.request_type}`, { context: { ask_id: ask.id, answer: ask.answer } }); await persist(); return writeResult(req, res, 200, { ask, task: publicTask(task), receipt: receipt(), request_id: res.requestId });
    }
    if (pathname === '/api/v1/notifications/inbox' && req.method === 'GET') return send(res, 200, { items: state.asks.filter((ask) => ask.recipient_id === subject && ask.status === 'open').map((ask) => ({ ...ask, task: state.tasks.find((task) => task.id === ask.task_id)?.ticket || null })), request_id: res.requestId });
    if (pathname === '/api/v1/reports' && req.method === 'GET') { const tasks = visibleTasks(subject); return send(res, 200, { counts: Object.fromEntries([...STATES].map((key) => [key, tasks.filter((task) => task.state === key).length])), overdue: tasks.filter((task) => task.due_at && task.due_at < now() && !['done', 'closed'].includes(task.state)).map(publicTask), waiting: tasks.filter((task) => task.state === 'waiting').map(publicTask), active: tasks.filter((task) => task.state === 'in_progress').map(publicTask), recently_done: tasks.filter((task) => task.state === 'done').sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 20).map(publicTask), request_id: res.requestId }); }
    return error(res, 404, 'NOT_FOUND', '路径不存在');
  } catch (caught) { return error(res, caught.status || 500, caught.code || 'INTERNAL_ERROR', caught.message || '服务内部错误'); }
}

async function serveStatic(res, name) { const safeName = path.normalize(name).replace(/^\.\.(?:[\\/]|$)/, ''); const file = path.join(PUBLIC_DIR, safeName); try { const content = await readFile(file); const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html'; send(res, 200, content.toString(), { 'content-type': `${type}; charset=utf-8` }); } catch { send(res, 404, 'Not Found'); } }

state = await loadState();
const server = http.createServer((req, res) => route(req, res));
server.listen(PORT, HOST, () => console.log(`Minimap running at http://${HOST}:${PORT}`));
