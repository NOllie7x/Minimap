import { createHash } from 'node:crypto';
import { MinimapMcpError } from './errors.mjs';

const TICKET_PATTERN = '^[A-Za-z][A-Za-z0-9_]*-[1-9][0-9]*$';
const STATES = ['ready', 'in_progress', 'waiting', 'parked', 'done', 'closed'];

export const TOOL_DEFINITIONS = [
  {
    name: 'minimap_context',
    description: 'Read the current Minimap actor, API capabilities, and visible projects. This tool never modifies data.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,15}$', description: 'Optional project prefix to filter the visible project list.' }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_queue',
    description: 'Read a compact task queue from Minimap. Defaults to ready tasks and never claims or changes a task.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,15}$', description: 'Optional project prefix.' },
        state: { type: 'string', enum: STATES, default: 'ready', description: 'Task state to read. Defaults to ready.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Maximum number of task summaries.' }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_ticket',
    description: 'Read one Minimap task and its handoff context-pack. The default is context-pack v2; this tool never modifies the task.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN, description: 'Full task ticket, for example OPS-7.' },
        version: { type: 'integer', enum: [1, 2], default: 2, description: 'Context-pack schema version.' },
        activity_limit: { type: 'integer', minimum: 0, maximum: 50, default: 8 },
        request_limit: { type: 'integer', minimum: 0, maximum: 50, default: 20 },
        dependency_depth: { type: 'integer', minimum: 0, maximum: 3, default: 1 }
      },
      required: ['ticket'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_start',
    description: 'Atomically start a ready Minimap task using its current version. Requires project write permission.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN },
        expected_version: { type: 'integer', minimum: 1, description: 'Version returned by minimap_ticket or minimap_queue.' },
        note: { type: 'string', description: 'Optional start note.' }
      },
      required: ['ticket', 'expected_version'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_update',
    description: 'Update the task current step and append a handoff activity using optimistic version checking.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN },
        expected_version: { type: 'integer', minimum: 1 },
        next_step: { type: 'string', minLength: 1 },
        note: { type: 'string', minLength: 1, description: 'What changed or why the next step changed.' }
      },
      required: ['ticket', 'expected_version', 'next_step', 'note'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_checkpoint',
    description: 'Append a checkpoint with evidence to a task using optimistic version checking.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN },
        expected_version: { type: 'integer', minimum: 1 },
        note: { type: 'string', minLength: 1 },
        details: { type: 'string' },
        links: { type: 'array', items: { type: 'string' } }
      },
      required: ['ticket', 'expected_version', 'note'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_wait',
    description: 'Move a task into waiting using a reason and optional blocking ticket.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN },
        expected_version: { type: 'integer', minimum: 1 },
        reason: { type: 'string', minLength: 1, description: 'External input or dependency being awaited.' },
        blocked_by: { type: 'string', pattern: TICKET_PATTERN, description: 'Optional blocking task ticket.' },
        note: { type: 'string' }
      },
      required: ['ticket', 'expected_version', 'reason'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_done',
    description: 'Mark an in-progress task done with a verified result and optimistic version checking.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN },
        expected_version: { type: 'integer', minimum: 1 },
        result: { type: 'string', minLength: 1, description: 'Verified outcome, including tests or evidence.' },
        note: { type: 'string' },
        next_step: { type: 'string' }
      },
      required: ['ticket', 'expected_version', 'result'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: 'minimap_ask',
    description: 'Create a Question, Decision, or FYI request on a task using optimistic version checking.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', pattern: TICKET_PATTERN },
        expected_version: { type: 'integer', minimum: 1 },
        request_type: { type: 'string', enum: ['question', 'decision', 'fyi'] },
        recipient_id: { type: 'string', minLength: 1 },
        question: { type: 'string', minLength: 1 },
        options: { type: 'array', items: { type: 'string' } }
      },
      required: ['ticket', 'expected_version', 'request_type', 'recipient_id', 'question'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];

function asObject(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MinimapMcpError('INVALID_ARGUMENT', '工具参数必须是对象');
  }
  return value;
}

function optionalString(value, name, pattern) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new MinimapMcpError('INVALID_ARGUMENT', `${name} 必须是字符串`);
  const normalized = value.trim();
  if (pattern && !new RegExp(pattern).test(normalized)) throw new MinimapMcpError('INVALID_ARGUMENT', `${name} 格式无效`);
  return normalized;
}

function optionalInteger(value, name, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new MinimapMcpError('INVALID_ARGUMENT', `${name} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return number;
}

function requiredString(value, name, pattern) {
  const result = optionalString(value, name, pattern);
  if (!result) throw new MinimapMcpError('INVALID_ARGUMENT', `${name} 为必填参数`);
  return result;
}

function requiredInteger(value, name, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === '') throw new MinimapMcpError('INVALID_ARGUMENT', `${name} 为必填参数`);
  return optionalInteger(value, name, undefined, min, max);
}

function optionalStringArray(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new MinimapMcpError('INVALID_ARGUMENT', `${name} 必须是字符串数组`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function taskSummary(task) {
  return {
    ticket: task.ticket,
    project_prefix: task.project_prefix,
    title: task.title,
    state: task.state,
    priority: task.priority,
    dri: task.dri,
    due_at: task.due_at ?? null,
    current_step: task.current_step,
    blocked_by: task.blocked_by ?? null,
    version: task.version,
    updated_at: task.updated_at
  };
}

function idempotencyKey(client, tool, ticket, version, payload) {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ actor: client.actor, tool, ticket, version, payload }))
    .digest('hex');
  return `mcp-${fingerprint}`;
}

function mutationResult(tool, ticket, data) {
  return {
    tool,
    read_only: false,
    ticket,
    state: data.task.state,
    version: data.task.version,
    receipt: data.receipt,
    request_id: data.request_id,
    next_step: data.next_step ?? data.task.current_step ?? null,
    ask_id: data.ask?.id ?? null
  };
}

export async function invokeTool(client, name, rawArguments) {
  const args = asObject(rawArguments);
  if (name === 'minimap_context') {
    const project = optionalString(args.project, 'project', '^[A-Za-z][A-Za-z0-9_]{0,15}$')?.toUpperCase();
    const data = await client.getJson('/api/v1/context');
    const projects = project ? data.projects.filter((item) => item.prefix === project) : data.projects;
    if (project && !projects.length) throw new MinimapMcpError('PROJECT_NOT_FOUND', `项目 ${project} 不存在或当前主体不可见`);
    return {
      tool: name,
      read_only: true,
      actor: data.actor,
      service: data.service,
      schema_version: data.schema_version,
      capabilities: data.capabilities,
      context_pack_versions: data.context_pack_versions,
      selected_project: project || null,
      projects,
      request_id: data.request_id
    };
  }

  if (name === 'minimap_queue') {
    const project = optionalString(args.project, 'project', '^[A-Za-z][A-Za-z0-9_]{0,15}$')?.toUpperCase();
    const state = optionalString(args.state, 'state') || 'ready';
    if (!STATES.includes(state)) throw new MinimapMcpError('INVALID_ARGUMENT', 'state 不是支持的任务状态');
    const limit = optionalInteger(args.limit, 'limit', 20, 1, 100);
    const data = await client.getJson('/api/v1/tasks', { project, state, limit });
    return {
      tool: name,
      read_only: true,
      filters: { project: project || null, state, limit },
      count: data.items.length,
      items: data.items.map(taskSummary),
      next_cursor: data.next_cursor ?? null,
      request_id: data.request_id
    };
  }

  if (name === 'minimap_ticket') {
    const ticket = optionalString(args.ticket, 'ticket', TICKET_PATTERN)?.toUpperCase();
    if (!ticket) throw new MinimapMcpError('INVALID_ARGUMENT', 'ticket 为必填参数');
    const version = optionalInteger(args.version, 'version', 2, 1, 2);
    const query = { version };
    if (version === 2) {
      query.activity_limit = optionalInteger(args.activity_limit, 'activity_limit', 8, 0, 50);
      query.request_limit = optionalInteger(args.request_limit, 'request_limit', 20, 0, 50);
      query.dependency_depth = optionalInteger(args.dependency_depth, 'dependency_depth', 1, 0, 3);
    }
    const data = await client.getJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/context-pack`, query);
    return {
      tool: name,
      read_only: true,
      ticket,
      context: data.context,
      request_id: data.request_id
    };
  }

  if (name === 'minimap_start') {
    const ticket = requiredString(args.ticket, 'ticket', TICKET_PATTERN).toUpperCase();
    const expectedVersion = requiredInteger(args.expected_version, 'expected_version');
    const note = optionalString(args.note, 'note') || '通过 MCP 开始处理';
    const payload = { transition: 'start', expected_version: expectedVersion, note };
    const data = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/transitions`, payload, {
      idempotencyKey: idempotencyKey(client, name, ticket, expectedVersion, payload)
    });
    return mutationResult(name, ticket, data);
  }

  if (name === 'minimap_update') {
    const ticket = requiredString(args.ticket, 'ticket', TICKET_PATTERN).toUpperCase();
    const expectedVersion = requiredInteger(args.expected_version, 'expected_version');
    const nextStep = requiredString(args.next_step, 'next_step');
    const note = requiredString(args.note, 'note');
    const payload = { action: 'update', expected_version: expectedVersion, next_step: nextStep, note };
    const data = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/activity`, payload, {
      idempotencyKey: idempotencyKey(client, name, ticket, expectedVersion, payload)
    });
    return mutationResult(name, ticket, data);
  }

  if (name === 'minimap_checkpoint') {
    const ticket = requiredString(args.ticket, 'ticket', TICKET_PATTERN).toUpperCase();
    const expectedVersion = requiredInteger(args.expected_version, 'expected_version');
    const note = requiredString(args.note, 'note');
    const payload = {
      action: 'checkpoint',
      expected_version: expectedVersion,
      note,
      details: optionalString(args.details, 'details') || '',
      links: optionalStringArray(args.links, 'links')
    };
    const data = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/activity`, payload, {
      idempotencyKey: idempotencyKey(client, name, ticket, expectedVersion, payload)
    });
    return mutationResult(name, ticket, data);
  }

  if (name === 'minimap_wait') {
    const ticket = requiredString(args.ticket, 'ticket', TICKET_PATTERN).toUpperCase();
    const expectedVersion = requiredInteger(args.expected_version, 'expected_version');
    const reason = requiredString(args.reason, 'reason');
    const blockedBy = optionalString(args.blocked_by, 'blocked_by', TICKET_PATTERN)?.toUpperCase();
    const note = optionalString(args.note, 'note') || reason;
    const payload = {
      transition: 'wait',
      expected_version: expectedVersion,
      waiting_on: reason,
      blocked_by: blockedBy || null,
      note
    };
    const data = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/transitions`, payload, {
      idempotencyKey: idempotencyKey(client, name, ticket, expectedVersion, payload)
    });
    return mutationResult(name, ticket, data);
  }

  if (name === 'minimap_done') {
    const ticket = requiredString(args.ticket, 'ticket', TICKET_PATTERN).toUpperCase();
    const expectedVersion = requiredInteger(args.expected_version, 'expected_version');
    const result = requiredString(args.result, 'result');
    const note = optionalString(args.note, 'note') || result;
    const nextStep = optionalString(args.next_step, 'next_step');
    const payload = {
      transition: 'done',
      expected_version: expectedVersion,
      result,
      note,
      ...(nextStep ? { next_step: nextStep } : {})
    };
    const data = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/transitions`, payload, {
      idempotencyKey: idempotencyKey(client, name, ticket, expectedVersion, payload)
    });
    return mutationResult(name, ticket, data);
  }

  if (name === 'minimap_ask') {
    const ticket = requiredString(args.ticket, 'ticket', TICKET_PATTERN).toUpperCase();
    const expectedVersion = requiredInteger(args.expected_version, 'expected_version');
    const requestType = requiredString(args.request_type, 'request_type');
    if (!['question', 'decision', 'fyi'].includes(requestType)) throw new MinimapMcpError('INVALID_ARGUMENT', 'request_type 必须是 question、decision 或 fyi');
    const payload = {
      request_type: requestType,
      expected_version: expectedVersion,
      recipient_id: requiredString(args.recipient_id, 'recipient_id'),
      question: requiredString(args.question, 'question'),
      options: optionalStringArray(args.options, 'options')
    };
    const data = await client.postJson(`/api/v1/tasks/${encodeURIComponent(ticket)}/peer-asks`, payload, {
      idempotencyKey: idempotencyKey(client, name, ticket, expectedVersion, payload)
    });
    return mutationResult(name, ticket, data);
  }

  throw new MinimapMcpError('UNKNOWN_TOOL', `未知工具：${name}`, { hint: '调用 tools/list 查看可用工具。' });
}
