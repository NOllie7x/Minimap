import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const port = 19765 + Math.floor(Math.random() * 500);
const apiBase = `http://127.0.0.1:${port}`;
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-mcp-'));
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: path.resolve('.'),
  env: {
    ...process.env,
    PORT: String(port),
    MINIMAP_DATA_DIR: dataDir,
    MINIMAP_DB_FILE: path.join(dataDir, 'minimap.db'),
    MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json')
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverOutput = '';
server.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
server.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });

const waitForExit = async (child, timeoutMs = 3000) => {
  if (child.exitCode !== null) return;
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
};

const waitForServer = async () => {
  let lastError;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${apiBase}/healthz`);
      if (response.ok) return;
      lastError = new Error(`healthz returned ${response.status}`);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`HTTP server did not start: ${serverOutput}${lastError ? `; ${lastError.message}` : ''}`);
};

const apiRequest = async (pathName, options = {}) => {
  const response = await fetch(`${apiBase}/api/v1${pathName}`, {
    ...options,
    headers: { 'content-type': 'application/json', 'x-minimap-actor': 'mcp-test', ...options.headers }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data)}`);
  return data;
};

function createMcpClient() {
  const processClient = spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      MINIMAP_URL: apiBase,
      MINIMAP_ACTOR: 'codex-mcp',
      MINIMAP_TIMEOUT_MS: '5000'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  const lines = readline.createInterface({ input: processClient.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      for (const { reject } of pending.values()) reject(new Error(`Invalid MCP output: ${line}`));
      pending.clear();
      return;
    }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    item.resolve(message);
  });
  processClient.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const send = (message) => processClient.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP request timed out: ${method}; stderr=${stderr}`));
    }, 5000);
    pending.set(id, {
      resolve: (message) => { clearTimeout(timer); resolve(message); },
      reject: (error) => { clearTimeout(timer); reject(error); }
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
  return { process: processClient, request, send, stderr: () => stderr };
}

const parseToolResult = (response) => {
  if (response.error) throw new Error(`JSON-RPC error: ${JSON.stringify(response.error)}`);
  const result = response.result;
  if (!result?.content?.[0]?.text) throw new Error('MCP tool result has no text content');
  return { value: JSON.parse(result.content[0].text), result };
};

let mcp;
try {
  await waitForServer();
  await apiRequest('/projects', {
    method: 'POST',
    body: JSON.stringify({ prefix: 'MCP', title: 'MCP integration', visibility: 'shared' })
  });
  await apiRequest('/projects/MCP/members', {
    method: 'POST',
    body: JSON.stringify({ subject_id: 'codex-mcp', role: 'writer' })
  });
  const created = await apiRequest('/tasks', {
    method: 'POST',
    body: JSON.stringify({
      project: 'MCP',
      title: 'Read task through MCP',
      brief: 'Verify the read-only adapter.',
      step: 'Load the task context and report the next step.'
    })
  });

  mcp = createMcpClient();
  const initialize = await mcp.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'minimap-mcp-test', version: '1.0.0' }
  });
  if (initialize.result?.serverInfo?.name !== 'minimap-mcp') throw new Error('MCP initialize response mismatch');
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const listed = await mcp.request('tools/list');
  const tools = listed.result?.tools || [];
  const names = tools.map((tool) => tool.name).sort();
  const expectedTools = [
    'minimap_ask',
    'minimap_checkpoint',
    'minimap_context',
    'minimap_done',
    'minimap_queue',
    'minimap_run_artifact',
    'minimap_run_context',
    'minimap_run_event',
    'minimap_start',
    'minimap_ticket',
    'minimap_update',
    'minimap_wait'
  ];
  if (JSON.stringify(names) !== JSON.stringify(expectedTools)) throw new Error(`Unexpected MCP tools: ${names.join(', ')}`);
  const readTools = new Set(['minimap_context', 'minimap_queue', 'minimap_run_context', 'minimap_ticket']);
  if (tools.some((tool) => tool.annotations?.readOnlyHint !== readTools.has(tool.name))) throw new Error('MCP read-only annotations mismatch');

  const contextCall = await mcp.request('tools/call', { name: 'minimap_context', arguments: {} });
  const context = parseToolResult(contextCall).value;
  if (context.actor !== 'codex-mcp' || !context.projects.some((project) => project.prefix === 'MCP')) throw new Error('MCP context result mismatch');

  const queueCall = await mcp.request('tools/call', { name: 'minimap_queue', arguments: { project: 'MCP' } });
  const queue = parseToolResult(queueCall).value;
  if (queue.count !== 1 || queue.items[0].ticket !== created.task.ticket || queue.items[0].state !== 'ready') throw new Error('MCP queue result mismatch');
  if (!queue.items[0].current_step.includes('Load the task context')) throw new Error('MCP queue omitted current step');

  const ticketCall = await mcp.request('tools/call', { name: 'minimap_ticket', arguments: { ticket: created.task.ticket, version: 2 } });
  const ticket = parseToolResult(ticketCall).value;
  if (ticket.context?.schema_version !== 2 || ticket.context?.task?.ticket !== created.task.ticket) throw new Error('MCP ticket context mismatch');
  if (!ticket.context?.resume?.resume_summary?.includes('Load the task context')) throw new Error('MCP ticket resume summary mismatch');

  const invalidCall = await mcp.request('tools/call', { name: 'minimap_ticket', arguments: { ticket: 'invalid' } });
  const invalid = parseToolResult(invalidCall);
  if (!invalid.result.isError || invalid.value.error?.code !== 'INVALID_ARGUMENT') throw new Error('MCP argument validation mismatch');

  const callTool = async (name, args) => {
    const response = await mcp.request('tools/call', { name, arguments: args });
    const parsed = parseToolResult(response);
    if (parsed.result.isError) throw new Error(`${name} failed: ${JSON.stringify(parsed.value)}`);
    return parsed.value;
  };

  const startArgs = { ticket: created.task.ticket, expected_version: 1, note: 'MCP test starts task' };
  const started = await callTool('minimap_start', startArgs);
  if (started.state !== 'in_progress' || started.version !== 2 || !started.receipt) throw new Error('MCP start result mismatch');
  const replayedStart = await callTool('minimap_start', startArgs);
  if (replayedStart.version !== 2 || replayedStart.receipt !== started.receipt) throw new Error('MCP start idempotency mismatch');

  const checkpoint = await callTool('minimap_checkpoint', {
    ticket: created.task.ticket,
    expected_version: 2,
    note: 'MCP checkpoint recorded',
    details: 'mcp integration verified',
    links: ['https://example.org/evidence']
  });
  if (checkpoint.version !== 3 || !checkpoint.receipt) throw new Error('MCP checkpoint result mismatch');

  const ask = await callTool('minimap_ask', {
    ticket: created.task.ticket,
    expected_version: 3,
    request_type: 'question',
    recipient_id: 'reviewer',
    question: 'Is the evidence sufficient?',
    options: ['yes', 'no']
  });
  if (ask.version !== 4 || !ask.ask_id) throw new Error('MCP ask result mismatch');

  const updated = await callTool('minimap_update', {
    ticket: created.task.ticket,
    expected_version: 4,
    next_step: 'Record the verified result.',
    note: 'Implementation checks passed.'
  });
  if (updated.version !== 5 || updated.next_step !== 'Record the verified result.') throw new Error('MCP update result mismatch');

  const completed = await callTool('minimap_done', {
    ticket: created.task.ticket,
    expected_version: 5,
    result: 'MCP lifecycle verified.',
    note: 'Integration test completed.'
  });
  if (completed.state !== 'done' || completed.version !== 6) throw new Error('MCP done result mismatch');

  const conflictCall = await mcp.request('tools/call', {
    name: 'minimap_ask',
    arguments: {
      ticket: created.task.ticket,
      expected_version: 1,
      request_type: 'fyi',
      recipient_id: 'reviewer',
      question: 'This must conflict.'
    }
  });
  const conflict = parseToolResult(conflictCall);
  if (!conflict.result.isError || conflict.value.error?.code !== 'VERSION_CONFLICT') throw new Error('MCP version conflict mapping mismatch');

  const waitingTask = await apiRequest('/tasks', {
    method: 'POST',
    body: JSON.stringify({ project: 'MCP', title: 'Wait through MCP', step: 'Wait for review.' })
  });
  const waitingStarted = await callTool('minimap_start', {
    ticket: waitingTask.task.ticket,
    expected_version: 1,
    note: 'Start waiting task.'
  });
  if (waitingStarted.version !== 2) throw new Error('MCP waiting task start mismatch');
  const waiting = await callTool('minimap_wait', {
    ticket: waitingTask.task.ticket,
    expected_version: 2,
    reason: 'Awaiting reviewer input.',
    note: 'Waiting through MCP.'
  });
  if (waiting.state !== 'waiting' || waiting.version !== 3 || !waiting.receipt) throw new Error('MCP wait result mismatch');

  console.log(`mcp integration passed: ${names.length} tools, lifecycle v6, waiting v3, context-pack v${ticket.context.schema_version}`);
} finally {
  if (mcp) {
    mcp.process.kill();
    await waitForExit(mcp.process);
  }
  server.kill();
  await waitForExit(server);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(dataDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (error.code !== 'EBUSY' || attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
