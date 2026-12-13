#!/usr/bin/env node
import readline from 'node:readline';
import { createClient } from './client.mjs';
import { MinimapMcpError } from './errors.mjs';
import { invokeTool, TOOL_DEFINITIONS } from './tools.mjs';

const SERVER_INFO = { name: 'minimap-mcp', version: '0.1.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];
let client;

try {
  client = createClient();
} catch (error) {
  process.stderr.write(`minimap-mcp configuration error: ${error.message}\n`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

function toolResult(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    isError: false
  };
}

function toolError(error) {
  const payload = error instanceof MinimapMcpError
    ? error.toJSON()
    : { code: 'INTERNAL_ERROR', message: error?.message || String(error), hint: '查看 MCP 服务标准错误输出。' };
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: payload }, null, 2) }],
    isError: true
  };
}

async function handleRequest(message) {
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id;
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    if (hasId) sendError(id, -32600, 'Invalid Request');
    return;
  }

  if (message.method === 'initialize') {
    const requested = message.params?.protocolVersion;
    sendResult(id, {
      protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: 'Use minimap_queue to discover work and minimap_ticket to load a handoff before editing code. Write tools require the current task version, return a receipt, and must not be retried blindly after a version conflict.'
    });
    return;
  }

  if (!hasId && ['notifications/initialized', 'notifications/cancelled'].includes(message.method)) return;

  if (!hasId) return;
  if (message.method === 'ping') {
    sendResult(id, {});
    return;
  }
  if (message.method === 'tools/list') {
    sendResult(id, { tools: TOOL_DEFINITIONS });
    return;
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    if (typeof name !== 'string' || !name) {
      sendResult(id, toolError(new MinimapMcpError('INVALID_ARGUMENT', 'tools/call 缺少工具名称')));
      return;
    }
    if (!client) {
      sendResult(id, toolError(new MinimapMcpError('MINIMAP_UNAVAILABLE', 'MCP 客户端配置无效')));
      return;
    }
    try {
      sendResult(id, toolResult(await invokeTool(client, name, message.params?.arguments)));
    } catch (error) {
      sendResult(id, toolError(error));
    }
    return;
  }
  sendError(id, -32601, `Method not found: ${message.method}`);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let work = Promise.resolve();
input.on('line', (line) => {
  const raw = line.trim();
  if (!raw) return;
  work = work.then(async () => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    try {
      await handleRequest(message);
    } catch (error) {
      if (Object.prototype.hasOwnProperty.call(message, 'id')) sendError(message.id, -32603, 'Internal error', { code: 'INTERNAL_ERROR' });
      process.stderr.write(`minimap-mcp request error: ${error?.stack || error}\n`);
    }
  });
});
input.on('close', () => {
  work.finally(() => process.exit());
});
