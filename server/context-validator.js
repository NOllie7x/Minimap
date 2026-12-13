const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const states = new Set(['ready', 'in_progress', 'waiting', 'parked', 'done', 'closed']);
const priorities = new Set(['low', 'normal', 'high', 'urgent']);
const requestTypes = new Set(['question', 'decision', 'fyi']);
const statuses = new Set(['open', 'answered']);
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function check(errors, value, path, type) {
  if (type === 'object' && !isObject(value)) errors.push(`${path} must be an object`);
  else if (type === 'array' && !Array.isArray(value)) errors.push(`${path} must be an array`);
  else if (type === 'string' && typeof value !== 'string') errors.push(`${path} must be a string`);
  else if (type === 'integer' && (!Number.isInteger(value))) errors.push(`${path} must be an integer`);
}
function required(errors, object, keys, path) { for (const key of keys) if (!(key in object)) errors.push(`${path}.${key} is required`); }
function date(errors, value, path, nullable = false) { if (nullable && value === null) return; if (typeof value !== 'string' || !DATE.test(value) || Number.isNaN(Date.parse(value))) errors.push(`${path} must be an ISO date-time`); }
function props(errors, object, allowed, path) { for (const key of Object.keys(object || {})) if (!allowed.has(key)) errors.push(`${path}.${key} is not allowed`); }
function activity(errors, value, path) {
  check(errors, value, path, 'object'); if (!isObject(value)) return;
  required(errors, value, ['event_id', 'action', 'actor', 'at', 'note', 'request_id'], path); props(errors, value, new Set(['event_id','action','actor','at','from_state','to_state','note','details','links','request_id']), path);
  for (const key of ['event_id','action','actor','note','details','request_id']) if (key in value) check(errors, value[key], `${path}.${key}`, 'string');
  date(errors, value.at, `${path}.at`); if ('links' in value) check(errors, value.links, `${path}.links`, 'array');
}
function request(errors, value, path) {
  check(errors, value, path, 'object'); if (!isObject(value)) return;
  required(errors, value, ['id','request_type','recipient_id','question','options','status','created_by','created_at'], path); props(errors, value, new Set(['id','request_type','recipient_id','question','options','answer','status','created_by','created_at','answered_at']), path);
  for (const key of ['id','recipient_id','question','created_by']) if (key in value) check(errors, value[key], `${path}.${key}`, 'string');
  if ('request_type' in value && !requestTypes.has(value.request_type)) errors.push(`${path}.request_type invalid`); if ('status' in value && !statuses.has(value.status)) errors.push(`${path}.status invalid`); if ('options' in value) check(errors, value.options, `${path}.options`, 'array'); date(errors, value.created_at, `${path}.created_at`); if ('answered_at' in value) date(errors, value.answered_at, `${path}.answered_at`, true);
}
export function validateContextPackV2(payload) {
  const errors = []; check(errors, payload, '$', 'object'); if (!isObject(payload)) return { valid: false, errors };
  required(errors, payload, ['context','request_id'], '$'); props(errors, payload, new Set(['context','request_id']), '$'); check(errors, payload.request_id, '$.request_id', 'string');
  const c = payload.context; check(errors, c, '$.context', 'object'); if (!isObject(c)) return { valid: !errors.length, errors };
  required(errors, c, ['schema_version','meta','task','resume','blockers','requests','activity','related','steps','goals','evidence','coverage','extensions'], '$.context');
  props(errors, c, new Set(['schema_version','meta','task','resume','blockers','requests','activity','related','steps','goals','evidence','coverage','extensions','resume_summary']), '$.context');
  if (c.schema_version !== 2) errors.push('$.context.schema_version must be 2');
  const meta = c.meta; check(errors, meta, '$.context.meta', 'object'); if (isObject(meta)) { required(errors, meta, ['ticket','project','generated_at','task_version','task_updated_at'], '$.context.meta'); date(errors, meta.generated_at, '$.context.meta.generated_at'); date(errors, meta.task_updated_at, '$.context.meta.task_updated_at'); }
  const task = c.task; check(errors, task, '$.context.task', 'object'); if (isObject(task)) { required(errors, task, ['id','ticket','record_kind','title','brief','state','priority','dri','due_at','current_step','created_at','updated_at'], '$.context.task'); props(errors, task, new Set(['id','ticket','record_kind','title','brief','state','priority','dri','due_at','current_step','created_at','updated_at']), '$.context.task'); if (!states.has(task.state)) errors.push('$.context.task.state invalid'); if (!priorities.has(task.priority)) errors.push('$.context.task.priority invalid'); date(errors, task.created_at, '$.context.task.created_at'); date(errors, task.updated_at, '$.context.task.updated_at'); date(errors, task.due_at, '$.context.task.due_at', true); }
  const resume = c.resume; check(errors, resume, '$.context.resume', 'object'); if (isObject(resume)) { required(errors, resume, ['next_step','last_checkpoint','last_handoff','summary','resume_summary'], '$.context.resume'); check(errors, resume.next_step, '$.context.resume.next_step', 'object'); if (isObject(resume.next_step)) { check(errors, resume.next_step.text, '$.context.resume.next_step.text', 'string'); check(errors, resume.next_step.source, '$.context.resume.next_step.source', 'string'); } if (resume.last_checkpoint !== null) activity(errors, resume.last_checkpoint, '$.context.resume.last_checkpoint'); if (resume.last_handoff !== null) activity(errors, resume.last_handoff, '$.context.resume.last_handoff'); }
  check(errors, c.blockers, '$.context.blockers', 'array'); if (Array.isArray(c.blockers)) c.blockers.forEach((b, i) => { check(errors, b, `$.context.blockers[${i}]`, 'object'); if (isObject(b)) { required(errors, b, ['kind','status'], `$.context.blockers[${i}]`); if (!['task','external'].includes(b.kind) || !['open','resolved'].includes(b.status)) errors.push(`$.context.blockers[${i}] enum invalid`); } });
  const requests = c.requests; check(errors, requests, '$.context.requests', 'object'); if (isObject(requests)) { required(errors, requests, ['open','recent_answered'], '$.context.requests'); for (const key of ['open','recent_answered']) { check(errors, requests[key], `$.context.requests.${key}`, 'array'); if (Array.isArray(requests[key])) requests[key].forEach((r, i) => request(errors, r, `$.context.requests.${key}[${i}]`)); } }
  const activityBlock = c.activity; check(errors, activityBlock, '$.context.activity', 'object'); if (isObject(activityBlock) && Array.isArray(activityBlock.recent)) activityBlock.recent.forEach((a, i) => activity(errors, a, `$.context.activity.recent[${i}]`));
  const related = c.related; check(errors, related, '$.context.related', 'object'); if (isObject(related)) for (const key of ['depends_on','blocking']) { check(errors, related[key], `$.context.related.${key}`, 'array'); }
  for (const key of ['steps','goals','evidence']) check(errors, c[key], `$.context.${key}`, 'array');
  const coverage = c.coverage; check(errors, coverage, '$.context.coverage', 'object'); if (isObject(coverage)) { required(errors, coverage, ['included','limits','omitted','unsupported'], '$.context.coverage'); for (const key of ['included','unsupported']) check(errors, coverage[key], `$.context.coverage.${key}`, 'array'); for (const key of ['activity','requests','dependencies']) if (coverage.omitted?.[key] !== undefined && (!Number.isInteger(coverage.omitted[key]) || coverage.omitted[key] < 0)) errors.push(`coverage.omitted.${key} invalid`); }
  check(errors, c.extensions, '$.context.extensions', 'object');
  return { valid: errors.length === 0, errors };
}
export function assertContextPackV2(payload) { const result = validateContextPackV2(payload); if (!result.valid) throw new Error(`context-pack v2 schema validation failed: ${result.errors.join('; ')}`); return payload; }
