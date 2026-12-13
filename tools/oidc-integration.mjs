import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createClient } from '../mcp/client.mjs';

const apiPort = 21265 + Math.floor(Math.random() * 500);
const jwksPort = apiPort + 500;
const base = `http://127.0.0.1:${apiPort}`;
const issuer = 'https://issuer.example.test';
const audience = 'minimap-api';
const subject = 'oidc-user';
const browserClientId = 'minimap-browser';
const browserSubject = 'oidc-browser-user';
let capturedVerifier = '';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'oidc-test-key', use: 'sig', alg: 'RS256' };

const jwksServer = http.createServer(async (req, res) => {
  if (req.url === '/jwks.json') {
    const body = JSON.stringify({ keys: [publicJwk] });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(body);
    return;
  }
  if (req.url === '/token' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    capturedVerifier = form.get('code_verifier') || '';
    if (form.get('grant_type') !== 'authorization_code' || form.get('code') !== 'test-code' || form.get('client_id') !== browserClientId || !capturedVerifier) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_request' }));
      return;
    }
    const idToken = signToken({
      claims: {
        aud: browserClientId,
        sub: browserSubject,
        name: 'OIDC Browser User',
        email: 'browser@example.test'
      }
    });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ access_token: 'not-used', token_type: 'Bearer', id_token: idToken }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve, reject) => {
  jwksServer.once('error', reject);
  jwksServer.listen(jwksPort, '127.0.0.1', resolve);
});

const dataDir = await mkdtemp(path.join(tmpdir(), 'minimap-oidc-'));
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: path.resolve('.'),
  env: {
    ...process.env,
    PORT: String(apiPort),
    HOST: '127.0.0.1',
    MINIMAP_DATA_DIR: dataDir,
    MINIMAP_DB_FILE: path.join(dataDir, 'minimap.db'),
    MINIMAP_DATA_FILE: path.join(dataDir, 'missing.json'),
    MINIMAP_AUTH_MODE: 'oidc',
    MINIMAP_OIDC_ISSUER: issuer,
    MINIMAP_OIDC_AUDIENCE: audience,
    MINIMAP_OIDC_JWKS_URL: `http://127.0.0.1:${jwksPort}/jwks.json`,
    MINIMAP_OIDC_AUTHORIZATION_ENDPOINT: `http://127.0.0.1:${jwksPort}/authorize`,
    MINIMAP_OIDC_TOKEN_ENDPOINT: `http://127.0.0.1:${jwksPort}/token`,
    MINIMAP_OIDC_CLIENT_ID: browserClientId,
    MINIMAP_OIDC_REDIRECT_URI: `${base}/auth/callback`,
    MINIMAP_SESSION_SECRET: 'browser-session-secret-0123456789abcdef',
    MINIMAP_SESSION_COOKIE_SECURE: 'false',
    MINIMAP_ADMINS: `${subject},${browserSubject}`,
    MINIMAP_RATE_LIMIT_REQUESTS: '1000'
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

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const signToken = (overrides = {}, signingKey = privateKey) => {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: 'oidc-test-key', ...(overrides.header || {}) };
  const claims = {
    iss: issuer,
    aud: audience,
    sub: subject,
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    ...(overrides.claims || {})
  };
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), signingKey).toString('base64url');
  return `${signingInput}.${signature}`;
};

const request = async (pathName, { method = 'GET', token, body } = {}) => {
  const response = await fetch(`${base}/api/v1${pathName}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { response, data: await response.json() };
};

try {
  await waitForServer();
  const missing = await request('/context');
  if (missing.response.status !== 401) throw new Error('missing OIDC token was accepted');

  const token = signToken();
  const context = await request('/context', { token });
  if (context.response.status !== 200 || context.data.actor !== subject) throw new Error('valid OIDC token failed');

  const wrongAudience = await request('/context', { token: signToken({ claims: { aud: 'another-api' } }) });
  if (wrongAudience.response.status !== 401) throw new Error('wrong audience was accepted');
  const expired = await request('/context', { token: signToken({ claims: { exp: Math.floor(Date.now() / 1000) - 300 } }) });
  if (expired.response.status !== 401) throw new Error('expired OIDC token was accepted');
  const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const badSignature = await request('/context', { token: signToken({}, otherKey.privateKey) });
  if (badSignature.response.status !== 401) throw new Error('invalid OIDC signature was accepted');

  const created = await request('/projects', {
    method: 'POST',
    token,
    body: { prefix: 'OIDC', title: 'OIDC project', visibility: 'shared' }
  });
  if (created.response.status !== 201 || created.data.project.owner !== subject) throw new Error('OIDC write attribution failed');

  const client = createClient({
    baseUrl: base,
    authMode: 'oidc',
    oidcToken: token,
    env: { MINIMAP_TIMEOUT_MS: '5000' }
  });
  const clientContext = await client.getJson('/api/v1/context');
  if (clientContext.actor !== subject || client.authMode !== 'oidc') throw new Error('OIDC MCP client authentication failed');

  const publicRoot = await fetch(`${base}/`);
  if (publicRoot.status !== 200 || !String(publicRoot.headers.get('content-type')).includes('text/html')) throw new Error('public login shell failed');

  const login = await fetch(`${base}/auth/login?return_to=/`, { redirect: 'manual' });
  if (login.status !== 302) throw new Error('OIDC login did not redirect');
  const authorization = new URL(login.headers.get('location'));
  if (authorization.searchParams.get('code_challenge_method') !== 'S256' || !authorization.searchParams.get('code_challenge')) throw new Error('OIDC PKCE challenge missing');
  const loginState = authorization.searchParams.get('state');
  const stateCookie = login.headers.getSetCookie().find((cookie) => cookie.startsWith('minimap_oidc_state='));
  if (!stateCookie) throw new Error('OIDC state cookie missing');
  const stateCookiePair = stateCookie.split(';')[0];

  const callback = await fetch(`${base}/auth/callback?code=test-code&state=${encodeURIComponent(loginState)}`, {
    redirect: 'manual',
    headers: { cookie: stateCookiePair }
  });
  if (callback.status !== 302 || callback.headers.get('location') !== '/') throw new Error('OIDC callback failed');
  const sessionCookie = callback.headers.getSetCookie().find((cookie) => cookie.startsWith('minimap_session='));
  if (!sessionCookie || !capturedVerifier) throw new Error('OIDC session cookie or PKCE verifier missing');
  const sessionCookiePair = sessionCookie.split(';')[0];

  const browserContext = await fetch(`${base}/api/v1/context`, { headers: { cookie: sessionCookiePair } }).then(async (response) => ({ response, data: await response.json() }));
  if (browserContext.response.status !== 200 || browserContext.data.actor !== browserSubject) throw new Error('OIDC browser session failed');
  const browserSession = await fetch(`${base}/api/v1/auth/session`, { headers: { cookie: sessionCookiePair } }).then(async (response) => ({ response, data: await response.json() }));
  if (browserSession.data.display_name !== 'OIDC Browser User' || browserSession.data.auth_type !== 'session') throw new Error('OIDC browser session metadata failed');

  const browserWrite = await fetch(`${base}/api/v1/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookiePair, origin: base },
    body: JSON.stringify({ prefix: 'BROWSER', title: 'Browser OIDC project', visibility: 'shared' })
  });
  if (browserWrite.status !== 201) throw new Error(`OIDC browser write failed: ${browserWrite.status}`);

  const tampered = await fetch(`${base}/api/v1/context`, { headers: { cookie: `${sessionCookiePair}x` } });
  if (tampered.status !== 401) throw new Error('tampered OIDC session was accepted');
  const logout = await fetch(`${base}/auth/logout`, { redirect: 'manual', headers: { cookie: sessionCookiePair } });
  if (logout.status !== 302 || !logout.headers.getSetCookie().some((cookie) => cookie.startsWith('minimap_session=;'))) throw new Error('OIDC logout did not clear session');

  console.log('oidc integration passed: bearer JWT, PKCE browser login, signed session, logout, MCP client');
} finally {
  server.kill();
  await waitForExit(server);
  await new Promise((resolve) => jwksServer.close(resolve));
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
