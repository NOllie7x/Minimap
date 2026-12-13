#!/usr/bin/env node
const base = (process.env.MINIMAP_URL || 'http://localhost:8765').replace(/\/$/, '');
const subject = process.env.MINIMAP_ACTOR || 'local-dev';

function usage() {
  console.log(`Minimap CLI

  tasks context
  tasks project list
  tasks project add PREFIX TITLE [--private]
  tasks add TITLE --project OPS --step NEXT_STEP [--brief TEXT] [--priority low|normal|high|urgent]
  tasks list [--project OPS] [--state ready] [--dri SUBJECT] [--priority high]
  tasks show OPS-1
  tasks brief OPS-1 [--text] [--version 2] [--activity-limit 20]
  tasks context OPS-1 [--text] [--version 2] [--activity-limit 20]
  tasks start OPS-1 NOTE
  tasks log OPS-1 NOTE [--action checkpoint] [--details TEXT]
  tasks update OPS-1 NEXT_STEP NOTE
  tasks wait OPS-1 WAITING_ON [--blocked-by OPS-2] [--note NOTE]
  tasks resume OPS-1 NOTE
  tasks park OPS-1 NOTE
  tasks unpark OPS-1 NOTE
  tasks transfer OPS-1 NEW_DRI NOTE
  tasks done OPS-1 RESULT
  tasks reopen OPS-1 REASON
  tasks ask OPS-1 --type decision --to SUBJECT --question TEXT
  tasks answer ASK_ID ANSWER
  tasks inbox
  tasks reports`);
}

function parseOptions(args) {
  const positional = [];
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (!item.startsWith('--')) { positional.push(item); continue; }
    const key = item.slice(2).replaceAll('-', '_');
    const next = args[index + 1];
    if (next && !next.startsWith('--')) { options[key] = next; index += 1; } else options[key] = true;
  }
  return { positional, options };
}

async function request(path, options = {}) {
  const response = await fetch(`${base}/api/v1${path}`, { headers: { 'content-type': 'application/json', 'x-minimap-actor': subject, ...options.headers }, ...options });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!response.ok) { const message = data.error?.message || `HTTP ${response.status}`; throw new Error(`${message} (${data.error?.code || response.status})`); }
  return data;
}

function print(value, options = {}) {
  const summary = value?.context?.resume_summary || value?.context?.resume?.resume_summary;
  if (options.text && summary) {
    console.log(summary);
    return;
  }
  console.log(JSON.stringify(value, null, 2));
}
function required(value, name) { if (!value) throw new Error(`${name} 必填`); return value; }
function noteFrom(positional, start = 1) { return positional.slice(start).join(' ').trim(); }

const args = process.argv.slice(2);
if (!args.length || args.includes('--help') || args.includes('-h')) { usage(); process.exit(0); }
const command = args.shift();
const parsed = parseOptions(args);
const { positional, options } = parsed;
try {
  let result;
  if (command === 'context' && !positional.length) result = await request('/context');
  else if (command === 'context' || command === 'brief') {
    const query = new URLSearchParams();
    if (options.version) query.set('version', options.version);
    if (options.activity_limit !== undefined) query.set('activity_limit', options.activity_limit);
    if (options.request_limit !== undefined) query.set('request_limit', options.request_limit);
    if (options.dependency_depth !== undefined) query.set('dependency_depth', options.dependency_depth);
    if (options.include) query.set('include', options.include);
    result = await request(`/tasks/${required(positional[0], 'ticket')}/context-pack${query.size ? `?${query}` : ''}`);
  }
  else if (command === 'inbox') result = await request('/notifications/inbox');
  else if (command === 'reports') result = await request('/reports');
  else if (command === 'project') {
    const subcommand = positional.shift();
    if (subcommand === 'list') result = await request('/projects');
    else if (subcommand === 'add') { const prefix = required(positional.shift(), 'prefix'); const title = required(positional.join(' '), 'title'); result = await request('/projects', { method: 'POST', headers: { 'idempotency-key': `cli-project-${Date.now()}` }, body: JSON.stringify({ prefix, title, visibility: options.private ? 'private' : 'shared' }) }); }
    else throw new Error('project 需要 list 或 add');
  } else if (command === 'add') {
    const title = required(positional.join(' '), 'title'); const project = required(options.project, '--project'); const step = required(options.step, '--step');
    result = await request('/tasks', { method: 'POST', headers: { 'idempotency-key': `cli-task-${Date.now()}` }, body: JSON.stringify({ project, title, step, brief: options.brief || '', priority: options.priority || 'normal', due_at: options.due_at || null, dri: options.dri || subject }) });
  } else if (command === 'list') {
    const query = new URLSearchParams(); for (const key of ['project', 'state', 'dri', 'priority']) if (options[key]) query.set(key, options[key]); result = await request(`/tasks${query.size ? `?${query}` : ''}`);
  } else if (command === 'show') result = await request(`/tasks/${required(positional[0], 'ticket')}`);
  else if (['start', 'resume', 'park', 'unpark', 'done', 'reopen'].includes(command)) {
    const ticket = required(positional[0], 'ticket'); const note = required(noteFrom(positional), 'note'); const payload = { transition: command, note }; if (command === 'done') payload.result = note; result = await request(`/tasks/${ticket}/transitions`, { method: 'POST', headers: { 'idempotency-key': `cli-${command}-${ticket}-${Date.now()}` }, body: JSON.stringify(payload) });
  } else if (command === 'wait') {
    const ticket = required(positional[0], 'ticket'); const waitingOn = required(positional[1], 'waiting_on'); result = await request(`/tasks/${ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'wait', waiting_on: waitingOn, blocked_by: options.blocked_by || null, note: options.note || waitingOn }) });
  } else if (command === 'transfer') {
    const ticket = required(positional[0], 'ticket'); const newDri = required(positional[1], 'new_dri'); const note = required(noteFrom(positional, 2), 'note'); result = await request(`/tasks/${ticket}/transitions`, { method: 'POST', body: JSON.stringify({ transition: 'transfer', new_dri: newDri, note }) });
  } else if (command === 'update') {
    const ticket = required(positional[0], 'ticket'); const nextStep = required(positional[1], 'next_step'); const note = required(noteFrom(positional, 2), 'note'); result = await request(`/tasks/${ticket}/activity`, { method: 'POST', body: JSON.stringify({ action: 'update', next_step: nextStep, note }) });
  } else if (command === 'log') {
    const ticket = required(positional[0], 'ticket'); const note = required(noteFrom(positional), 'note'); result = await request(`/tasks/${ticket}/activity`, { method: 'POST', body: JSON.stringify({ action: options.action || 'checkpoint', note, details: options.details || '', links: options.link ? [options.link] : [] }) });
  } else if (command === 'ask') {
    const ticket = required(positional[0], 'ticket'); const type = required(options.type, '--type'); const recipient = required(options.to, '--to'); const question = required(options.question, '--question'); result = await request(`/tasks/${ticket}/peer-asks`, { method: 'POST', body: JSON.stringify({ request_type: type, recipient_id: recipient, question, options: options.option ? [options.option] : [] }) });
  } else if (command === 'answer') {
    const askId = required(positional[0], 'ask_id'); const answer = required(positional.slice(1).join(' '), 'answer'); result = await request(`/peer-asks/${askId}/answer`, { method: 'POST', body: JSON.stringify({ answer }) });
  } else throw new Error(`未知命令 ${command}`);
  print(result, options);
} catch (error) { console.error(`tasks: ${error.message}`); process.exitCode = 1; }
