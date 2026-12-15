import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createClient } from '../mcp/client.mjs';

const port = 20765 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const secret = 'security-integration-secret-0123456789abcdef';
const allowedOrigin = 'https://minimap.example.test';
const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-security-'));
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: path.resolve('.'),
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    MINIMAP_DATA_DIR: dataDir,
    MINIMAP_DB_FILE: path.join(dataDir, 'minimap.db'),
    MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json'),
    MINIMAP_AUTH_MODE: 'trusted-header',
    MINIMAP_TRUSTED_HEADER_SECRET: secret,
    MINIMAP_ADMINS: 'alice',
    MINIMAP_ALLOWED_ORIGINS: allowedOrigin,
    MINIMAP_RATE_LIMIT_REQUESTS: '20',
    MINIMAP_RATE_LIMIT_WINDOW_SECONDS: '60'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
let output = '';
server.stdout.on('data', (chunk) => { output += chunk.toString(); });
server.stderr.on('data', (chunk) => { output += chunk.toString(); });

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
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
      lastError = new Error(`healthz returned ${response.status}`);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`server did not start: ${output}${lastError ? `; ${lastError.message}` : ''}`);
};

const signedHeaders = (actor = 'alice', options = {}) => {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = options.nonce || crypto.randomUUID();
  const signature = options.signature || crypto.createHmac('sha256', secret).update(`${actor}\n${timestamp}\n${nonce}`).digest('hex');
  return {
    'content-type': 'application/json',
    'x-authenticated-subject': actor,
    'x-authenticated-signature': signature,
    'x-authenticated-timestamp': timestamp,
    'x-authenticated-nonce': nonce,
    ...(options.origin ? { origin: options.origin } : {})
  };
};

const request = async (pathName, { method = 'GET', headers, body } = {}) => {
  const response = await fetch(`${base}/api/v1${pathName}`, {
    method,
    headers: headers || signedHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await response.json();
  return { response, data };
};

try {
  await waitForServer();

  const unsigned = await fetch(`${base}/api/v1/context`);
  if (unsigned.status !== 401) throw new Error(`unsigned request expected 401, got ${unsigned.status}`);

  const valid = await request('/context');
  if (valid.response.status !== 200 || valid.data.actor !== 'alice') throw new Error('valid signed request failed');
  for (const [header, expected] of Object.entries({
    'content-security-policy': "default-src 'self'",
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cache-control': 'no-store'
  })) {
    if (!String(valid.response.headers.get(header) || '').includes(expected)) throw new Error(`missing security header ${header}`);
  }
  if (!valid.response.headers.get('x-request-id') || !valid.response.headers.get('x-ratelimit-limit')) throw new Error('missing request or rate-limit headers');

  const badSignature = await request('/context', { headers: signedHeaders('alice', { signature: '0'.repeat(64) }) });
  if (badSignature.response.status !== 401) throw new Error('bad signature was accepted');

  const expired = await request('/context', { headers: signedHeaders('alice', { timestamp: Math.floor(Date.now() / 1000) - 3600 }) });
  if (expired.response.status !== 401) throw new Error('expired signature was accepted');

  const replayHeaders = signedHeaders();
  const replayFirst = await request('/context', { headers: replayHeaders });
  const replaySecond = await request('/context', { headers: replayHeaders });
  if (replayFirst.response.status !== 200 || replaySecond.response.status !== 401) throw new Error('nonce replay protection failed');

  const crossSite = await request('/projects', {
    method: 'POST',
    headers: signedHeaders('alice', { origin: 'https://evil.example.test' }),
    body: { prefix: 'SEC', title: 'Security project', visibility: 'shared' }
  });
  if (crossSite.response.status !== 403 || crossSite.data.error?.code !== 'CSRF_ORIGIN_REJECTED') throw new Error('cross-site write was accepted');

  const created = await request('/projects', {
    method: 'POST',
    headers: signedHeaders('alice', { origin: allowedOrigin }),
    body: { prefix: 'SEC', title: 'Security project', visibility: 'shared' }
  });
  if (created.response.status !== 201 || created.data.project?.owner !== 'alice') throw new Error('allowed-origin write failed');

  const keyedHeaders = { ...signedHeaders('alice', { origin: allowedOrigin }), 'idempotency-key': 'security-replay-key' };
  const keyedProjectBody = { prefix: 'SEC2', title: 'Security replay project', visibility: 'shared' };
  const keyedCreated = await request('/projects', { method: 'POST', headers: keyedHeaders, body: keyedProjectBody });
  if (keyedCreated.response.status !== 201) throw new Error('keyed allowed-origin write failed');
  const replayWithoutCsrf = await request('/projects', {
    method: 'POST',
    headers: { ...signedHeaders('alice', { origin: 'https://evil.example.test' }), 'idempotency-key': 'security-replay-key' },
    body: keyedProjectBody
  });
  if (replayWithoutCsrf.response.status !== 403 || replayWithoutCsrf.data.error?.code !== 'CSRF_ORIGIN_REJECTED' || replayWithoutCsrf.response.headers.get('x-idempotent-replay')) throw new Error('idempotent replay bypassed CSRF checks');
  const replayWithoutAuth = await fetch(`${base}/api/v1/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'security-replay-key' },
    body: JSON.stringify(keyedProjectBody)
  });
  if (replayWithoutAuth.status !== 401) throw new Error('idempotent replay bypassed authentication');

  const trustedClient = createClient({
    baseUrl: base,
    env: {
      MINIMAP_CLIENT_AUTH_MODE: 'trusted-header',
      MINIMAP_ACTOR: 'alice',
      MINIMAP_TRUSTED_HEADER_SECRET: secret,
      MINIMAP_TIMEOUT_MS: '5000'
    }
  });
  const clientContext = await trustedClient.getJson('/api/v1/context');
  if (clientContext.actor !== 'alice' || trustedClient.authMode !== 'trusted-header') throw new Error('trusted MCP client authentication failed');

  let limited = null;
  for (let index = 0; index < 30; index += 1) {
    const result = await request('/context');
    if (result.response.status === 429) {
      limited = result;
      break;
    }
    if (result.response.status !== 200) throw new Error(`unexpected signed response ${result.response.status}`);
  }
  if (!limited || limited.data.error?.code !== 'RATE_LIMITED' || !limited.response.headers.get('retry-after')) throw new Error('rate limiter did not reject excess requests');

  const unsafe = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port + 1),
      HOST: '0.0.0.0',
      MINIMAP_DATA_DIR: path.join(dataDir, 'unsafe'),
      MINIMAP_AUTH_MODE: 'local'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let unsafeOutput = '';
  unsafe.stdout.on('data', (chunk) => { unsafeOutput += chunk.toString(); });
  unsafe.stderr.on('data', (chunk) => { unsafeOutput += chunk.toString(); });
  await waitForExit(unsafe);
  if (unsafe.exitCode === 0 || !unsafeOutput.includes('local 身份模式只能绑定回环地址')) throw new Error('unsafe public bind was not rejected');

  console.log('security integration passed: gateway and client signatures, nonce replay protection, origin check, headers, rate limit, bind guard');
} finally {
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
