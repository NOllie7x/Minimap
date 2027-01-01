import http from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';
import { assertContextPackV2 } from './context-validator.js';
import { createRepository } from './repository.js';
import { canonicalJson } from './mission-domain.js';
import { normalizeAdapterEvents } from './adapter-contract.js';
import {
  auditDeniedMissionRunRequest, authorizeMissionRunRequest
} from './mission-run-access.js';
import {
  createMissionRunLauncher, createTrustedMissionRunContext
} from './mission-run-launcher.js';
import { createMissionRunLifecycleService } from './mission-run-lifecycle-service.js';
import { createMissionRunRecoveryService } from './mission-run-recovery.js';
import { createMissionScheduler } from './mission-scheduler.js';
import {
  createRunSupervisor, evaluateRunSchedulerActivation
} from './run-supervisor.js';
import { createGitWorkspaceObserver } from './git-workspace-observer.js';
import { createWorktreeManager } from './worktree-manager.js';
import { createIntegrationManager } from './integration-manager.js';
import { createProjectRepositoryAuthorizer } from './project-repository-authorization.js';
import { createCredentialStore } from './credential-store.js';
import { runtimeMatrix } from './runtime-catalog.js';
import { productionAdapters } from './runtime-adapter-registry.js';
import {
  createMissionGovernanceService, createTrustedMissionContext
} from './mission-governance-service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(process.env.MINIMAP_DATA_DIR || path.join(ROOT, 'var'));
const DB_FILE = path.resolve(process.env.MINIMAP_DB_FILE || path.join(DATA_DIR, 'minimap.db'));
if (process.env.MINIMAP_WORKTREE_ROOT !== undefined
    && process.env.MINIMAP_WORKTREE_ROOT !== ''
    && !path.isAbsolute(process.env.MINIMAP_WORKTREE_ROOT)) {
  throw new Error('MINIMAP_WORKTREE_ROOT 必须是绝对路径');
}
const WORKTREE_ROOT = path.resolve(
  process.env.MINIMAP_WORKTREE_ROOT || path.join(DATA_DIR, 'worktrees')
);
const GIT_EXECUTABLE = process.env.MINIMAP_GIT_EXECUTABLE
  ? path.resolve(process.env.MINIMAP_GIT_EXECUTABLE) : null;
const projectRepositoryAuthorizer = createProjectRepositoryAuthorizer({
  environment: process.env
});
const LEGACY_DATA_FILE = path.resolve(process.env.MINIMAP_DATA_FILE || path.join(DATA_DIR, 'minimap.json'));
const PUBLIC_DIR = path.join(ROOT, 'web');
const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || '127.0.0.1';
const DB_BUSY_TIMEOUT_MS = 5000;
const AUTH_MODE = process.env.MINIMAP_AUTH_MODE || 'local';
const TRUSTED_SUBJECT_HEADER = String(process.env.MINIMAP_TRUSTED_SUBJECT_HEADER || 'x-authenticated-subject').toLowerCase();
const TRUSTED_SIGNATURE_HEADER = String(process.env.MINIMAP_TRUSTED_SIGNATURE_HEADER || 'x-authenticated-signature').toLowerCase();
const TRUSTED_TIMESTAMP_HEADER = String(process.env.MINIMAP_TRUSTED_TIMESTAMP_HEADER || 'x-authenticated-timestamp').toLowerCase();
const TRUSTED_NONCE_HEADER = String(process.env.MINIMAP_TRUSTED_NONCE_HEADER || 'x-authenticated-nonce').toLowerCase();
const TRUSTED_HEADER_SECRET = process.env.MINIMAP_TRUSTED_HEADER_SECRET || '';
const TRUSTED_MAX_SKEW_SECONDS = integerEnv('MINIMAP_TRUSTED_MAX_SKEW_SECONDS', 300, 30, 3600);
const OIDC_ISSUER = String(process.env.MINIMAP_OIDC_ISSUER || '').replace(/\/$/, '');
const OIDC_AUDIENCE = String(process.env.MINIMAP_OIDC_AUDIENCE || '');
const OIDC_JWKS_URL = String(process.env.MINIMAP_OIDC_JWKS_URL || '');
const OIDC_ALGORITHMS = new Set(String(process.env.MINIMAP_OIDC_ALGORITHMS || 'RS256,ES256').split(',').map((item) => item.trim()).filter(Boolean));
const OIDC_SUBJECT_CLAIM = String(process.env.MINIMAP_OIDC_SUBJECT_CLAIM || 'sub');
const OIDC_CLOCK_SKEW_SECONDS = integerEnv('MINIMAP_OIDC_CLOCK_SKEW_SECONDS', 60, 0, 3600);
const OIDC_JWKS_CACHE_SECONDS = integerEnv('MINIMAP_OIDC_JWKS_CACHE_SECONDS', 300, 30, 86400);
const OIDC_AUTHORIZATION_ENDPOINT = String(process.env.MINIMAP_OIDC_AUTHORIZATION_ENDPOINT || '');
const OIDC_TOKEN_ENDPOINT = String(process.env.MINIMAP_OIDC_TOKEN_ENDPOINT || '');
const OIDC_CLIENT_ID = String(process.env.MINIMAP_OIDC_CLIENT_ID || '');
const OIDC_CLIENT_SECRET = String(process.env.MINIMAP_OIDC_CLIENT_SECRET || '');
const OIDC_REDIRECT_URI = String(process.env.MINIMAP_OIDC_REDIRECT_URI || '');
const OIDC_SCOPE = String(process.env.MINIMAP_OIDC_SCOPE || 'openid profile email');
const OIDC_POST_LOGIN_PATH = String(process.env.MINIMAP_OIDC_POST_LOGIN_PATH || '/');
const SESSION_SECRET = String(process.env.MINIMAP_SESSION_SECRET || '');
const SESSION_MAX_AGE_SECONDS = integerEnv('MINIMAP_SESSION_MAX_AGE_SECONDS', 3600, 300, 86400);
const OIDC_BROWSER_FIELDS = [OIDC_AUTHORIZATION_ENDPOINT, OIDC_TOKEN_ENDPOINT, OIDC_CLIENT_ID, OIDC_REDIRECT_URI, SESSION_SECRET].filter(Boolean);
const OIDC_BROWSER_ENABLED = OIDC_BROWSER_FIELDS.length === 5;
const SESSION_COOKIE_SECURE = process.env.MINIMAP_SESSION_COOKIE_SECURE === undefined
  ? OIDC_REDIRECT_URI.startsWith('https://')
  : booleanEnv('MINIMAP_SESSION_COOKIE_SECURE', true);
const RATE_LIMIT_REQUESTS = integerEnv('MINIMAP_RATE_LIMIT_REQUESTS', 600, 0, 1000000);
const RATE_LIMIT_WINDOW_SECONDS = integerEnv('MINIMAP_RATE_LIMIT_WINDOW_SECONDS', 60, 1, 86400);
const RUN_SCHEDULER_ENABLED = booleanEnv('MINIMAP_RUN_SCHEDULER_ENABLED', false);
const RUN_SCHEDULER_SCAN_INTERVAL_MS = integerEnv(
  'MINIMAP_RUN_SCHEDULER_SCAN_INTERVAL_MS', 1000, 100, 3600000
);
const RUN_SCHEDULER_HEARTBEAT_INTERVAL_MS = integerEnv(
  'MINIMAP_RUN_SCHEDULER_HEARTBEAT_INTERVAL_MS', 5000, 0, 3600000
);
const PRODUCTION_MISSION_RUN_VERIFIER = null;
const ALLOWED_ORIGINS = new Set(String(process.env.MINIMAP_ALLOWED_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean));
const ALLOW_INSECURE_BIND = booleanEnv('MINIMAP_ALLOW_INSECURE_BIND', false);
const ENABLE_HSTS = booleanEnv('MINIMAP_ENABLE_HSTS', false);
const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  ...(ENABLE_HSTS ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {})
});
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
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const rateBuckets = new Map();
const seenNonces = new Map();
let oidcJwksCache = { keys: [], expiresAt: 0 };
let oidcJwksFetch = null;
let oidcLastJwksRefreshAt = 0;

if (!['local', 'trusted-header', 'oidc'].includes(AUTH_MODE)) throw new Error(`不支持的 MINIMAP_AUTH_MODE：${AUTH_MODE}`);
if (!LOOPBACK_HOSTS.has(HOST) && AUTH_MODE === 'local' && !ALLOW_INSECURE_BIND) {
  throw new Error('local 身份模式只能绑定回环地址；共享部署请使用 trusted-header 或显式设置 MINIMAP_ALLOW_INSECURE_BIND=true');
}
if (AUTH_MODE === 'trusted-header' && Buffer.byteLength(TRUSTED_HEADER_SECRET, 'utf8') < 32) {
  throw new Error('trusted-header 模式要求 MINIMAP_TRUSTED_HEADER_SECRET 至少 32 字节');
}
if (AUTH_MODE === 'oidc') {
  if (!OIDC_ISSUER || !OIDC_AUDIENCE || !OIDC_JWKS_URL) {
    throw new Error('oidc 模式要求 MINIMAP_OIDC_ISSUER、MINIMAP_OIDC_AUDIENCE 和 MINIMAP_OIDC_JWKS_URL');
  }
  const jwksUrl = new URL(OIDC_JWKS_URL);
  if (!['http:', 'https:'].includes(jwksUrl.protocol)) throw new Error('MINIMAP_OIDC_JWKS_URL 必须使用 http 或 https');
  if (jwksUrl.protocol === 'http:' && !LOOPBACK_HOSTS.has(jwksUrl.hostname)) throw new Error('非回环 OIDC JWKS URL 必须使用 HTTPS');
  if (!OIDC_ALGORITHMS.size || [...OIDC_ALGORITHMS].some((algorithm) => !['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512'].includes(algorithm))) {
    throw new Error('MINIMAP_OIDC_ALGORITHMS 包含不支持的算法');
  }
  if (OIDC_BROWSER_FIELDS.length && !OIDC_BROWSER_ENABLED) {
    throw new Error('浏览器 OIDC 配置不完整；需要 authorization/token endpoint、client id、redirect uri 和 session secret');
  }
  if (OIDC_BROWSER_ENABLED) {
    if (Buffer.byteLength(SESSION_SECRET, 'utf8') < 32) throw new Error('MINIMAP_SESSION_SECRET 至少需要 32 字节');
    if (!OIDC_POST_LOGIN_PATH.startsWith('/') || OIDC_POST_LOGIN_PATH.startsWith('//')) throw new Error('MINIMAP_OIDC_POST_LOGIN_PATH 必须是站内绝对路径');
    for (const endpoint of [OIDC_AUTHORIZATION_ENDPOINT, OIDC_TOKEN_ENDPOINT, OIDC_REDIRECT_URI]) {
      const parsed = new URL(endpoint);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('OIDC 浏览器端点必须使用 http 或 https');
      if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname)) throw new Error('非回环 OIDC 浏览器端点必须使用 HTTPS');
    }
    if (!ALLOWED_ORIGINS.size) ALLOWED_ORIGINS.add(new URL(OIDC_REDIRECT_URI).origin);
  }
}

let state;
let database;
let repository;
let missionRunLauncher;
let missionRunLifecycleService;
let missionRunRecoveryService;
let missionRunScheduler;
let runSupervisor;
let missionGovernanceService;
let worktreeManager;
let integrationManager;
let stateRecoveryHealthy = true;

function now() { return new Date().toISOString(); }
function id(prefix) { return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`; }
function durationMs(started, ended = process.hrtime.bigint()) { return Number(ended - started) / 1e6; }
function integerEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
  return value;
}
function booleanEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  throw new Error(`${name} 必须是布尔值`);
}
function actor(req) {
  if (req.authSubject) return req.authSubject;
  if (AUTH_MODE === 'trusted-header') return String(req.headers[TRUSTED_SUBJECT_HEADER] || '');
  return String(req.headers['x-minimap-actor'] || 'local-dev');
}

function wakeRunSupervisor() {
  if (runSupervisor?.status().running) runSupervisor.wake();
}
function decodeBase64UrlJson(value) {
  if (typeof value !== 'string' || !value || value.length > 10000) throw new Error('invalid JWT segment');
  const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid JWT object');
  return parsed;
}

async function oidcKeys(force = false) {
  const timestamp = Date.now();
  if (!force && oidcJwksCache.keys.length && oidcJwksCache.expiresAt > timestamp) return oidcJwksCache.keys;
  if (oidcJwksFetch) return oidcJwksFetch;
  oidcJwksFetch = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(OIDC_JWKS_URL, { headers: { accept: 'application/json' }, signal: controller.signal });
      if (!response.ok) throw new Error(`JWKS returned ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body.keys) || !body.keys.length) throw new Error('JWKS has no keys');
      oidcJwksCache = { keys: body.keys, expiresAt: Date.now() + OIDC_JWKS_CACHE_SECONDS * 1000 };
      oidcLastJwksRefreshAt = Date.now();
      return oidcJwksCache.keys;
    } catch (error) {
      const providerError = new Error(`OIDC JWKS unavailable: ${error.message}`);
      providerError.code = 'AUTH_PROVIDER_UNAVAILABLE';
      throw providerError;
    } finally {
      clearTimeout(timer);
      oidcJwksFetch = null;
    }
  })();
  return oidcJwksFetch;
}

async function verifyOidcToken(token, expectedAudience = OIDC_AUDIENCE) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 65536) throw new Error('token size');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('token shape');
  const header = decodeBase64UrlJson(parts[0]);
  const claims = decodeBase64UrlJson(parts[1]);
  if (!OIDC_ALGORITHMS.has(header.alg)) throw new Error('unsupported algorithm');
  let keys = await oidcKeys(false);
  let jwk = keys.find((key) => (!header.kid || key.kid === header.kid) && (!key.use || key.use === 'sig') && (!key.alg || key.alg === header.alg));
  if (!jwk && header.kid && Date.now() - oidcLastJwksRefreshAt > 5000) {
    keys = await oidcKeys(true);
    jwk = keys.find((key) => key.kid === header.kid && (!key.use || key.use === 'sig') && (!key.alg || key.alg === header.alg));
  }
  if (!jwk) throw new Error('signing key not found');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const algorithm = {
    RS256: ['sha256'], RS384: ['sha384'], RS512: ['sha512'],
    ES256: ['sha256', { key, dsaEncoding: 'ieee-p1363' }],
    ES384: ['sha384', { key, dsaEncoding: 'ieee-p1363' }],
    ES512: ['sha512', { key, dsaEncoding: 'ieee-p1363' }]
  }[header.alg];
  const verifyKey = algorithm.length === 1 ? key : algorithm[1];
  const valid = crypto.verify(algorithm[0], Buffer.from(`${parts[0]}.${parts[1]}`), verifyKey, Buffer.from(parts[2], 'base64url'));
  if (!valid) throw new Error('signature');
  const timestamp = Math.floor(Date.now() / 1000);
  if (String(claims.iss || '').replace(/\/$/, '') !== OIDC_ISSUER) throw new Error('issuer');
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(expectedAudience)) throw new Error('audience');
  if (typeof claims.exp !== 'number' || claims.exp + OIDC_CLOCK_SKEW_SECONDS <= timestamp) throw new Error('expired');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - OIDC_CLOCK_SKEW_SECONDS > timestamp)) throw new Error('not active');
  const subject = claims[OIDC_SUBJECT_CLAIM];
  if (typeof subject !== 'string' || !subject.trim()) throw new Error('subject');
  return { subject: subject.trim(), claims };
}

function parseCookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return result;
}

function signOpaque(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  return `${body}.${signature}`;
}

function verifyOpaque(value, secret) {
  if (typeof value !== 'string' || value.length > 10000) return null;
  const index = value.lastIndexOf('.');
  if (index <= 0) return null;
  const body = value.slice(0, index);
  const signature = value.slice(index + 1);
  const expected = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
}

function sessionFromRequest(req) {
  if (!OIDC_BROWSER_ENABLED) return null;
  const session = verifyOpaque(parseCookies(req).minimap_session, SESSION_SECRET);
  if (!session || typeof session.sub !== 'string' || !session.sub || typeof session.exp !== 'number' || session.exp <= Math.floor(Date.now() / 1000)) return null;
  return session;
}

function appendSetCookie(res, value) {
  const existing = res.getHeader('set-cookie');
  const values = existing === undefined ? [] : (Array.isArray(existing) ? existing : [String(existing)]);
  res.setHeader('set-cookie', [...values, value]);
}

function cookieValue(name, value, options = {}) {
  const parts = [`${name}=${value}`, `Path=${options.path || '/'}`, 'HttpOnly', `SameSite=${options.sameSite || 'Lax'}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

function safeReturnPath(value, fallback = OIDC_POST_LOGIN_PATH) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !/[\r\n]/.test(value) ? value : fallback;
}

function redirect(res, location) {
  res.writeHead(302, {
    ...SECURITY_HEADERS,
    'cache-control': 'no-store',
    location,
    'x-request-id': res.requestId
  });
  res.end();
}

async function loginRedirect(req, res, url) {
  if (!OIDC_BROWSER_ENABLED) return error(res, 503, 'OIDC_BROWSER_DISABLED', '浏览器 OIDC 登录未配置');
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const returnTo = safeReturnPath(url.searchParams.get('return_to'));
  appendSetCookie(res, cookieValue('minimap_oidc_state', signOpaque({
    state,
    verifier,
    return_to: returnTo,
    exp: Math.floor(Date.now() / 1000) + 600
  }, SESSION_SECRET), { path: '/auth', maxAge: 600, secure: SESSION_COOKIE_SECURE }));
  const authorization = new URL(OIDC_AUTHORIZATION_ENDPOINT);
  authorization.searchParams.set('response_type', 'code');
  authorization.searchParams.set('client_id', OIDC_CLIENT_ID);
  authorization.searchParams.set('redirect_uri', OIDC_REDIRECT_URI);
  authorization.searchParams.set('scope', OIDC_SCOPE);
  authorization.searchParams.set('state', state);
  authorization.searchParams.set('code_challenge', challenge);
  authorization.searchParams.set('code_challenge_method', 'S256');
  return redirect(res, authorization.toString());
}

async function oidcCallback(req, res, url) {
  if (!OIDC_BROWSER_ENABLED) return error(res, 503, 'OIDC_BROWSER_DISABLED', '浏览器 OIDC 登录未配置');
  const stateCookie = verifyOpaque(parseCookies(req).minimap_oidc_state, SESSION_SECRET);
  appendSetCookie(res, cookieValue('minimap_oidc_state', '', { path: '/auth', maxAge: 0, secure: SESSION_COOKIE_SECURE }));
  if (!stateCookie || typeof stateCookie.exp !== 'number' || stateCookie.exp <= Math.floor(Date.now() / 1000)) return error(res, 400, 'OIDC_STATE_INVALID', '登录状态无效或已过期');
  const returnedState = String(url.searchParams.get('state') || '');
  const expectedState = String(stateCookie.state || '');
  if (returnedState.length !== expectedState.length || !crypto.timingSafeEqual(Buffer.from(returnedState), Buffer.from(expectedState))) {
    return error(res, 400, 'OIDC_STATE_INVALID', '登录 state 不匹配');
  }
  if (url.searchParams.get('error')) return error(res, 400, 'OIDC_LOGIN_FAILED', '身份提供方拒绝了登录');
  const code = String(url.searchParams.get('code') || '');
  if (!code) return error(res, 400, 'OIDC_CODE_MISSING', '缺少授权码');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let tokenPayload;
  try {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: OIDC_REDIRECT_URI,
      client_id: OIDC_CLIENT_ID,
      code_verifier: String(stateCookie.verifier || '')
    });
    const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
    if (OIDC_CLIENT_SECRET) headers.authorization = `Basic ${Buffer.from(`${OIDC_CLIENT_ID}:${OIDC_CLIENT_SECRET}`).toString('base64')}`;
    const response = await fetch(OIDC_TOKEN_ENDPOINT, { method: 'POST', headers, body, signal: controller.signal });
    if (!response.ok) throw new Error(`token endpoint returned ${response.status}`);
    tokenPayload = await response.json();
  } catch {
    return error(res, 502, 'OIDC_TOKEN_EXCHANGE_FAILED', '无法完成 OIDC 授权码交换');
  } finally {
    clearTimeout(timer);
  }
  if (!tokenPayload?.id_token) return error(res, 502, 'OIDC_ID_TOKEN_MISSING', '身份提供方没有返回 ID token');
  let identity;
  try {
    identity = await verifyOidcToken(tokenPayload.id_token, OIDC_CLIENT_ID);
  } catch {
    return error(res, 401, 'OIDC_ID_TOKEN_INVALID', 'ID token 校验失败');
  }
  const session = {
    sub: identity.subject,
    name: String(identity.claims.name || identity.claims.preferred_username || ''),
    email: String(identity.claims.email || ''),
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS
  };
  appendSetCookie(res, cookieValue('minimap_session', signOpaque(session, SESSION_SECRET), { maxAge: SESSION_MAX_AGE_SECONDS, secure: SESSION_COOKIE_SECURE }));
  return redirect(res, safeReturnPath(stateCookie.return_to, OIDC_POST_LOGIN_PATH));
}

async function authenticate(req) {
  if (AUTH_MODE === 'local') return { subject: actor(req) };
  if (AUTH_MODE === 'oidc') {
    const authorization = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      const session = sessionFromRequest(req);
      if (session) return { subject: session.sub, authType: 'session', session };
      return { error: ['AUTH_REQUIRED', '需要 Bearer OIDC 令牌或浏览器会话', 401] };
    }
    try {
      return { subject: (await verifyOidcToken(match[1].trim())).subject, authType: 'bearer' };
    } catch (error) {
      if (error.code === 'AUTH_PROVIDER_UNAVAILABLE') return { error: ['AUTH_PROVIDER_UNAVAILABLE', '身份提供方不可用', 503] };
      return { error: ['UNAUTHENTICATED', 'OIDC 令牌无效', 401] };
    }
  }
  const subject = String(req.headers[TRUSTED_SUBJECT_HEADER] || '').trim();
  const signature = String(req.headers[TRUSTED_SIGNATURE_HEADER] || '');
  const timestamp = String(req.headers[TRUSTED_TIMESTAMP_HEADER] || '');
  const nonce = String(req.headers[TRUSTED_NONCE_HEADER] || '').trim();
  if (!subject || !signature || !timestamp || !nonce) return { error: ['UNAUTHENTICATED', '需要可信网关身份、时间戳和 nonce'] };
  const unixSeconds = Number(timestamp);
  if (!Number.isInteger(unixSeconds) || Math.abs(Math.floor(Date.now() / 1000) - unixSeconds) > TRUSTED_MAX_SKEW_SECONDS) {
    return { error: ['UNAUTHENTICATED', '可信网关时间戳无效或已过期'] };
  }
  if (nonce.length < 8 || nonce.length > 200) return { error: ['UNAUTHENTICATED', '可信网关 nonce 格式无效'] };
  const nonceKey = `${subject}:${nonce}`;
  const nonceExpiry = seenNonces.get(nonceKey);
  if (nonceExpiry && nonceExpiry > Date.now()) return { error: ['UNAUTHENTICATED', '可信网关请求已被使用'] };
  const expected = crypto.createHmac('sha256', TRUSTED_HEADER_SECRET).update(`${subject}\n${timestamp}\n${nonce}`, 'utf8').digest('hex');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return { error: ['UNAUTHENTICATED', '可信网关身份签名无效'] };
  seenNonces.set(nonceKey, Date.now() + TRUSTED_MAX_SKEW_SECONDS * 2000);
  if (seenNonces.size > 20000) for (const [key, expiry] of seenNonces) if (expiry <= Date.now()) seenNonces.delete(key);
  return { subject };
}
function rateLimit(subject, req) {
  if (!RATE_LIMIT_REQUESTS) return { allowed: true, remaining: RATE_LIMIT_REQUESTS, resetAt: Date.now() + RATE_LIMIT_WINDOW_SECONDS * 1000 };
  const timestamp = Date.now();
  const key = `${subject}:${req.socket.remoteAddress || 'unknown'}`;
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= timestamp) {
    bucket = { count: 0, resetAt: timestamp + RATE_LIMIT_WINDOW_SECONDS * 1000 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 10000) for (const [entryKey, entry] of rateBuckets) if (entry.resetAt <= timestamp) rateBuckets.delete(entryKey);
  return { allowed: bucket.count <= RATE_LIMIT_REQUESTS, remaining: Math.max(0, RATE_LIMIT_REQUESTS - bucket.count), resetAt: bucket.resetAt };
}
function mutationOriginAllowed(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return false;
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  if (ALLOWED_ORIGINS.size) return ALLOWED_ORIGINS.has(origin);
  try {
    const parsed = new URL(origin);
    const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return parsed.host === forwardedHost;
  } catch {
    return false;
  }
}
function validDateTime(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value)); }
function emptyState() { return { schema_version: 2, projects: [], tasks: [], events: [], memberships: [], asks: [], idempotency: {}, next_numbers: {} }; }
function stateRowCounts(nextState) {
  return {
    projects: nextState.projects.length,
    tasks: nextState.tasks.length,
    events: nextState.events.length,
    memberships: nextState.memberships.length,
    asks: nextState.asks.length,
    idempotency: Object.keys(nextState.idempotency).length
  };
}
const MAX_SAFE_LEASE_GENERATION = Number.MAX_SAFE_INTEGER;
function validLeaseGeneration(value) { return Number.isSafeInteger(value) && value >= 0; }
function taskLeaseGeneration(task) {
  const value = task?.lease_generation ?? 0;
  if (!validLeaseGeneration(value)) throw new Error('Task 包含非法的 lease_generation');
  return value;
}
function legacyLeaseGeneration(task) {
  if (task.lease_generation === undefined || task.lease_generation === null) return task.lease_owner ? 1 : 0;
  if (!validLeaseGeneration(task.lease_generation)) throw new Error(`任务 ${task.id || task.ticket || ''} 包含非法的 lease_generation`);
  return task.lease_generation;
}
function parseExpectedLeaseGeneration(input) {
  if (input.expected_lease_generation === undefined) return { present: false, value: null };
  if (!validLeaseGeneration(input.expected_lease_generation)) return { error: 'expected_lease_generation 必须是非负安全整数' };
  return { present: true, value: input.expected_lease_generation };
}
function stableEventRequestId(event) {
  return typeof event.request_id === 'string' && event.request_id.length > 0 ? event.request_id : `legacy_${event.id}`;
}
function normalizeLegacy(input) {
  const base = emptyState();
  const source = input || {};
  base.projects = Array.isArray(source.projects) ? source.projects : [];
  base.tasks = Array.isArray(source.tasks) ? source.tasks.map((task) => ({ ...task, ticket: task.ticket || `${task.project_prefix}-${task.project_number}`, blocked_by: task.blocked_by ?? null, lease_generation: legacyLeaseGeneration(task) })) : [];
  base.events = Array.isArray(source.events) ? source.events.map((event) => ({ ...event, from_state: event.from_state ?? null, to_state: event.to_state ?? null, context: event.context || {}, request_id: stableEventRequestId(event) })) : [];
  base.memberships = Array.isArray(source.memberships) ? source.memberships : [];
  base.asks = Array.isArray(source.asks) ? source.asks : [];
  base.idempotency = source.idempotency && typeof source.idempotency === 'object' ? source.idempotency : {};
  base.next_numbers = source.next_numbers && typeof source.next_numbers === 'object' ? source.next_numbers : {};
  for (const project of base.projects) if (base.next_numbers[project.prefix] === undefined) base.next_numbers[project.prefix] = base.tasks.filter((task) => task.project_prefix === project.prefix).reduce((max, task) => Math.max(max, Number(task.project_number) || 0), 0);
  return base;
}

async function loadState() {
  const profile = process.env.MINIMAP_PROFILE_HYDRATE === '1';
  const loadStarted = profile ? process.hrtime.bigint() : 0n;
  await mkdir(DATA_DIR, { recursive: true });
  database = new DatabaseSync(DB_FILE);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, prefix TEXT NOT NULL UNIQUE, title TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'private')), owner TEXT NOT NULL, created_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), project_prefix TEXT NOT NULL, project_number INTEGER NOT NULL CHECK (project_number > 0), record_kind TEXT NOT NULL DEFAULT 'work' CHECK (record_kind IN ('work', 'knowledge')), title TEXT NOT NULL, brief TEXT NOT NULL DEFAULT '', dri TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')), due_at TEXT, current_step TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'in_progress', 'waiting', 'parked', 'done', 'closed')), version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, blocked_by TEXT, lease_owner TEXT, lease_expires_at TEXT, lease_heartbeat_at TEXT, lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0 AND lease_generation <= 9007199254740991), workspace TEXT, branch TEXT, archived_at TEXT, UNIQUE(project_prefix, project_number));
    CREATE TABLE IF NOT EXISTS task_events (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, from_state TEXT, to_state TEXT, note TEXT NOT NULL DEFAULT '', context_json TEXT NOT NULL DEFAULT '{}', request_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memberships (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), subject_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'writer', 'manager', 'admin')), status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, UNIQUE(project_id, subject_id));
    CREATE TABLE IF NOT EXISTS peer_asks (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), request_type TEXT NOT NULL CHECK (request_type IN ('question', 'decision', 'fyi')), recipient_id TEXT NOT NULL, question TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]', answer_json TEXT, status TEXT NOT NULL DEFAULT 'open', created_by TEXT NOT NULL, created_at TEXT NOT NULL, answered_at TEXT);
    CREATE TABLE IF NOT EXISTS idempotency_keys (key TEXT NOT NULL, actor TEXT NOT NULL, status INTEGER NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL, request_hash TEXT, request_id TEXT, PRIMARY KEY(key, actor));
    CREATE INDEX IF NOT EXISTS idx_task_events_task_at ON task_events(task_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_state ON tasks(project_prefix, state);
    CREATE INDEX IF NOT EXISTS idx_peer_asks_recipient_status ON peer_asks(recipient_id, status);
  `);
  try { database.exec('ALTER TABLE tasks ADD COLUMN blocked_by TEXT'); } catch { /* already present */ }
  runMigrations(database, { through: 13 });
  repository = createRepository({ database });
  worktreeManager = createWorktreeManager({
    database,
    repository,
    gitExecutable: GIT_EXECUTABLE,
    dataDir: DATA_DIR,
    worktreeRoot: WORKTREE_ROOT,
    projectRepositoryAuthorizer,
    reservedPaths: [
      DB_FILE,
      path.join(DATA_DIR, 'credentials'),
      path.join(DATA_DIR, 'backups'),
      path.join(DATA_DIR, 'tmp')
    ]
  });
  integrationManager = createIntegrationManager({
    database,
    repository,
    runtimeMatrix,
    worktreeManager,
    // Production registrations are intentionally empty in stage 4. Trusted
    // test/configuration callers may inject fixed commands in-process.
    stepChecks: [],
    finalChecks: []
  });
  missionGovernanceService = createMissionGovernanceService({
    repository,
    runtimeMatrix,
    worktreeManager
  });
  missionRunLauncher = createMissionRunLauncher({
    repository,
    runtimeMatrix,
    adapters: productionAdapters,
    worktreeManager,
    integrationManager,
    credentialStore: createCredentialStore({
      directory: path.join(DATA_DIR, 'credentials'),
      namespace: 'production'
    })
  });
  missionRunLifecycleService = createMissionRunLifecycleService({
    repository,
    runtimeMatrix,
    launcher: missionRunLauncher,
    verifier: PRODUCTION_MISSION_RUN_VERIFIER,
    worktreeManager,
    integrationManager
  });
  missionRunRecoveryService = createMissionRunRecoveryService({
    repository,
    runtimeMatrix,
    worktreeManager,
    workspaceObserver: createGitWorkspaceObserver({
      gitExecutable: GIT_EXECUTABLE
    }),
    managedRoots: [WORKTREE_ROOT],
    hostIdentity: os.hostname()
  });
  missionRunScheduler = createMissionScheduler({
    repository,
    lifecycle: missionRunLifecycleService,
    launcher: missionRunLauncher
  });
  runSupervisor = createRunSupervisor({
    scheduler: missionRunScheduler,
    worktreeManager,
    integrationManager,
    runRecoveryService: missionRunRecoveryService,
    scanIntervalMs: RUN_SCHEDULER_SCAN_INTERVAL_MS,
    heartbeatIntervalMs: RUN_SCHEDULER_HEARTBEAT_INTERVAL_MS
  });
  // Worktree → Integration → Run recovery must finish before any scheduling.
  await runSupervisor.recoverOnStartup();
  // Fail closed until both a reviewed Adapter and independent verifier are
  // explicitly registered in this server-owned assembly.
  const schedulerActivation = evaluateRunSchedulerActivation({
    requested: RUN_SCHEDULER_ENABLED,
    adapters: productionAdapters,
    verifier: PRODUCTION_MISSION_RUN_VERIFIER
  });
  if (schedulerActivation.allowed) {
    runSupervisor.start();
  }
  const projectRows = database.prepare('SELECT * FROM projects ORDER BY prefix').all();
  if (!projectRows.length && existsSync(LEGACY_DATA_FILE)) {
    state = normalizeLegacy(JSON.parse(await readFile(LEGACY_DATA_FILE, 'utf8')));
    const importUow = repository.begin();
    for (const project of state.projects) repository.insertProject(importUow, project);
    for (const member of state.memberships) repository.insertMembership(importUow, member);
    for (const task of state.tasks) repository.insertTask(importUow, task);
    for (const event of state.events) repository.insertTaskEvent(importUow, event);
    for (const ask of state.asks) repository.insertAsk(importUow, ask);
    for (const [compound, item] of Object.entries(state.idempotency || {})) {
      if (!item || typeof item !== 'object' || !('status' in item) || !('body' in item)) continue;
      const split = compound.indexOf(':');
      const who = split < 0 ? 'local-dev' : compound.slice(0, split);
      const key = split < 0 ? compound : compound.slice(split + 1);
      repository.insertIdempotency(importUow, who, key, item);
    }
    importUow.run();
    if (profile) console.log(JSON.stringify({ type: 'minimap_startup_profile', source: 'legacy_json', state_load_ms: durationMs(loadStarted), rows: stateRowCounts(state) }));
    return state;
  }
  hydrateState();
  if (profile) console.log(JSON.stringify({ type: 'minimap_startup_profile', source: 'sqlite', state_load_ms: durationMs(loadStarted), rows: stateRowCounts(state) }));
  return state;
}

export function buildStateFromDatabase(db, { profile = false } = {}) {
  const started = profile ? process.hrtime.bigint() : 0n;
  const projectRows = db.prepare('SELECT * FROM projects ORDER BY prefix').all();
  const taskRows = db.prepare('SELECT * FROM tasks ORDER BY project_prefix, project_number').all();
  const eventRows = db.prepare('SELECT * FROM task_events ORDER BY at').all();
  const membershipRows = db.prepare('SELECT * FROM memberships ORDER BY created_at').all();
  const askRows = db.prepare('SELECT * FROM peer_asks ORDER BY created_at').all();
  // Decision receipts are read on demand and never participate in legacy HTTP replay.
  const idemRows = db.prepare(`SELECT * FROM idempotency_keys
    WHERE NOT (key GLOB 'decision-v1-*' AND instr(key, ':') = 0) ORDER BY created_at`).all();
  const queryDone = profile ? process.hrtime.bigint() : 0n;

  const eventContexts = eventRows.map((event) => JSON.parse(event.context_json || '{}'));
  const askValues = askRows.map((ask) => ({
    options: JSON.parse(ask.options_json || '[]'),
    answer: ask.answer_json ? JSON.parse(ask.answer_json) : null
  }));
  const idempotencyBodies = idemRows.map((row) => JSON.parse(row.body_json));
  const parseDone = profile ? process.hrtime.bigint() : 0n;

  const nextState = emptyState();
  nextState.projects = projectRows;
  nextState.tasks = taskRows.map((task) => ({ ...task, ticket: `${task.project_prefix}-${task.project_number}`, blocked_by: task.blocked_by ?? null, lease_generation: taskLeaseGeneration(task) }));
  nextState.events = eventRows.map((event, index) => ({ ...event, context: eventContexts[index], request_id: stableEventRequestId(event) }));
  nextState.memberships = membershipRows;
  nextState.asks = askRows.map((ask, index) => ({ ...ask, ...askValues[index] }));
  for (let index = 0; index < idemRows.length; index += 1) {
    const row = idemRows[index];
    const storedKey = String(row.key).startsWith(`${row.actor}:`) ? String(row.key).slice(String(row.actor).length + 1) : row.key;
    nextState.idempotency[`${row.actor}:${storedKey}`] = {
      status: row.status,
      body: idempotencyBodies[index],
      created_at: row.created_at,
      request_hash: row.request_hash ?? null,
      request_id: row.request_id ?? null
    };
  }
  for (const project of nextState.projects) nextState.next_numbers[project.prefix] = nextState.tasks.filter((task) => task.project_prefix === project.prefix).reduce((max, task) => Math.max(max, Number(task.project_number) || 0), 0);
  const buildDone = profile ? process.hrtime.bigint() : 0n;
  return {
    state: nextState,
    profile: profile ? {
      total_ms: durationMs(started, buildDone),
      query_ms: durationMs(started, queryDone),
      json_parse_ms: durationMs(queryDone, parseDone),
      state_build_ms: durationMs(parseDone, buildDone),
      rows: stateRowCounts(nextState)
    } : null
  };
}

function hydrateState() {
  const profile = process.env.MINIMAP_PROFILE_HYDRATE === '1';
  const built = buildStateFromDatabase(database, { profile });
  state = built.state;
  stateRecoveryHealthy = true;
  if (profile) console.log(JSON.stringify({ type: 'minimap_hydrate_profile', ...built.profile }));
  return state;
}

function leaseView(task) {
  if (!task.lease_owner) return null;
  return {
    owner: task.lease_owner,
    expires_at: task.lease_expires_at,
    heartbeat_at: task.lease_heartbeat_at,
    lease_generation: taskLeaseGeneration(task),
    workspace: task.workspace,
    branch: task.branch
  };
}

function leaseActive(task) {
  return Boolean(task.lease_owner && task.lease_expires_at && Date.parse(task.lease_expires_at) > Date.now());
}

function clearLease(task) {
  task.lease_owner = null;
  task.lease_expires_at = null;
  task.lease_heartbeat_at = null;
  task.workspace = null;
  task.branch = null;
}

function addSystemEvent(task, action, note, context = {}, requestId = id('sys')) {
  const timestamp = now();
  const event = {
    id: id('evt'),
    task_id: task.id,
    action,
    actor: 'system',
    at: timestamp,
    from_state: 'in_progress',
    to_state: 'ready',
    note,
    context,
    request_id: requestId
  };
  state.events.push(event);
  return event;
}

async function recoverExpiredLeases(triggerRequestId = null) {
  // An old Task lease on a Mission may be the only evidence of an unmanaged executor.
  const expired = state.tasks.filter((task) => task.mission_id == null && task.lease_owner && task.lease_expires_at && Date.parse(task.lease_expires_at) <= Date.now());
  if (!expired.length) return [];
  const recoveryNow = now();
  const writes = [];
  const recovered = [];
  for (const task of expired) {
    const previous = leaseView(task);
    const expectedVersion = task.version;
    const expectedOwner = task.lease_owner;
    const expectedGeneration = taskLeaseGeneration(task);
    const expectedExpiresAt = task.lease_expires_at;
    task.state = 'ready';
    task.version += 1;
    task.updated_at = now();
    clearLease(task);
    const event = addSystemEvent(task, 'lease_expired', '租约已过期，任务恢复为就绪', { previous_lease: previous }, triggerRequestId || undefined);
    writes.push({ task, event, expectedVersion, expectedOwner, expectedGeneration, expectedExpiresAt });
    recovered.push({ ticket: task.ticket, version: task.version, previous_lease: previous });
  }
  executeTransaction((uow) => {
    for (const write of writes) {
      repository.recoverLease(uow, write.task, write.expectedVersion, write.expectedOwner, write.expectedGeneration, write.expectedExpiresAt, recoveryNow);
      repository.insertTaskEvent(uow, write.event);
    }
  });
  return recovered;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const contentType = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'cache-control': contentType.includes('json') ? 'no-store' : 'no-cache',
    'content-type': contentType,
    ...(res.requestId ? { 'x-request-id': res.requestId } : {}),
    ...headers
  });
  res.end(payload);
}
function sendErrorResponse(res, status, code, message, details = {}) {
  send(res, status, { error: { code, message, details }, request_id: res.requestId });
}
function error(res, status, code, message, details = {}) {
  if (!res.headersSent && !res.idempotencyResolved && res.idempotencyContext && status >= 400 && stateRecoveryHealthy) {
    const context = res.idempotencyContext;
    let committed = null;
    try { committed = repository.findIdempotency(context.actor, context.key); } catch { /* preserve route error */ }
    if (committed && respondFromIdempotencyRecord(res, context, committed)) return;
  }
  sendErrorResponse(res, status, code, message, details);
}
function body(req) {
  if (!req.__minimapBodyPromise) {
    req.__minimapBodyPromise = (async () => {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 2_000_000) throw Object.assign(new Error('请求体过大'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
      }
      if (!raw) return {};
      try {
        return JSON.parse(raw);
      } catch {
        throw Object.assign(new Error('请求体必须是 JSON'), { status: 400, code: 'INVALID_JSON' });
      }
    })();
  }
  return req.__minimapBodyPromise;
}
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
function publicTask(task) {
  const { lease_generation: _leaseGeneration, ...visibleTask } = task;
  return {
    ...visibleTask,
    events: state.events.filter((item) => item.task_id === task.id).sort((a, b) => b.at.localeCompare(a.at)),
    asks: state.asks.filter((ask) => ask.task_id === task.id).sort((a, b) => b.created_at.localeCompare(a.created_at))
  };
}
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
function requestFingerprint(req, pathname, url, input) {
  const query = new Map();
  for (const [key, value] of url.searchParams) {
    if (!query.has(key)) query.set(key, []);
    query.get(key).push(value);
  }
  const normalizedQuery = [...query.keys()].sort().map((key) => [key, query.get(key)]);
  const structured = canonicalJson({
    version: 1,
    method: String(req.method || '').toUpperCase(),
    path: pathname,
    query: normalizedQuery,
    body: input
  });
  return crypto.createHash('sha256').update(`minimap-idempotency-v1\n${structured}`, 'utf8').digest('hex');
}

function isLeaseHeartbeatPath(pathname) {
  return /^\/api\/v1\/tasks\/[^/]+\/lease\/heartbeat$/.test(pathname);
}

function idempotencyRouteKind(method, pathname) {
  if (String(method || '').toUpperCase() !== 'POST') return null;
  if (pathname === '/api/v1/projects') return 'project-create';
  if (pathname === '/api/v1/leases/claim') return 'lease-claim';
  if (pathname === '/api/v1/tasks') return 'task-create';
  if (/^\/api\/v1\/projects\/[^/]+\/(?:members|archive|restore)$/.test(pathname)) return 'project-manage';
  if (/^\/api\/v1\/tasks\/[^/]+\/(?:archive|restore|lease\/release|activity|transitions|peer-asks)$/.test(pathname)) return 'task-write';
  if (/^\/api\/v1\/peer-asks\/[^/]+\/answer$/.test(pathname)) return 'ask-answer';
  return null;
}

function authorizeIdempotentReplay(context) {
  const { kind, pathname, input, actor: subject } = context;
  const deny = (status, code, message) => ({ allowed: false, status, code, message });
  if (kind === 'project-create') return { allowed: true };
  if (kind === 'project-manage') {
    const match = /^\/api\/v1\/projects\/([^/]+)\/(?:members|archive|restore)$/.exec(pathname);
    const project = projectByPrefix(decodeURIComponent(match[1]).toUpperCase());
    if (!project || !canRead(project, subject)) return deny(404, 'NOT_FOUND', '资源不存在');
    if (!canManage(project, subject)) return deny(403, 'FORBIDDEN', '当前主体无权管理此项目');
    return { allowed: true };
  }
  if (kind === 'task-create') {
    const project = projectByPrefix(String(input.project || '').toUpperCase());
    if (!project) return deny(404, 'PROJECT_NOT_FOUND', '项目不存在');
    if (!canWrite(project, subject)) return deny(403, 'FORBIDDEN', '当前主体无权修改此项目');
    return { allowed: true };
  }
  if (kind === 'task-write') {
    const match = /^\/api\/v1\/tasks\/([^/]+)\/(?:archive|restore|lease\/release|activity|transitions|peer-asks)$/.exec(pathname);
    const task = taskByTicket(decodeURIComponent(match[1]));
    const project = task && projectForTask(task);
    if (!task || !project || !canRead(project, subject)) return deny(404, 'NOT_FOUND', '资源不存在');
    if (!canWrite(project, subject)) return deny(403, 'FORBIDDEN', '当前主体无权修改此项目');
    return { allowed: true };
  }
  if (kind === 'lease-claim') {
    if (input.ticket) {
      const task = taskByTicket(String(input.ticket).trim().toUpperCase());
      const project = task && projectForTask(task);
      if (!task || !project || !canRead(project, subject)) return deny(404, 'NOT_FOUND', '资源不存在');
      if (!canWrite(project, subject)) return deny(403, 'FORBIDDEN', '当前主体无权修改此项目');
    } else if (input.project) {
      const project = projectByPrefix(String(input.project).trim().toUpperCase());
      if (!project || !canRead(project, subject)) return deny(404, 'PROJECT_NOT_FOUND', '项目不存在');
      if (!canWrite(project, subject)) return deny(403, 'FORBIDDEN', '当前主体无权修改此项目');
    }
    return { allowed: true };
  }
  if (kind === 'ask-answer') {
    const match = /^\/api\/v1\/peer-asks\/([^/]+)\/answer$/.exec(pathname);
    const ask = state.asks.find((item) => item.id === decodeURIComponent(match[1]));
    const task = ask && state.tasks.find((item) => item.id === ask.task_id);
    const project = task && projectForTask(task);
    if (!ask || !task || !project || !canRead(project, subject)) return deny(404, 'NOT_FOUND', '请求不存在');
    if (ask.recipient_id !== subject && !canManage(project, subject)) return deny(403, 'FORBIDDEN', '只有指定接收者可以回答');
    return { allowed: true };
  }
  return deny(404, 'NOT_FOUND', '路径不存在');
}

function authorizeLegacyResponseRecord(record, subject) {
  const body = record.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { allowed: false, status: 403, code: 'FORBIDDEN', message: '无法确认历史幂等响应的资源访问权限' };
  }
  const projectRefs = new Set();
  const taskRefs = new Set();
  const askRefs = new Set();
  const addProject = (value) => { if (value) projectRefs.add(String(value)); };
  const addTask = (value) => { if (value) taskRefs.add(String(value)); };
  const addTaskObject = (task) => {
    if (!task || typeof task !== 'object') return;
    addTask(task.id);
    addTask(task.ticket);
    addProject(task.project_id);
    addProject(task.project_prefix);
  };
  if (body.project && typeof body.project === 'object') {
    addProject(body.project.id);
    addProject(body.project.prefix);
  }
  if (body.member && typeof body.member === 'object') addProject(body.member.project_id);
  if (body.task) addTaskObject(body.task);
  if (body.event && typeof body.event === 'object') addTask(body.event.task_id);
  if (body.ask && typeof body.ask === 'object') {
    addTask(body.ask.task_id);
    if (body.ask.id) askRefs.add(String(body.ask.id));
  }
  if (Array.isArray(body.recovered)) for (const item of body.recovered) addTask(item?.ticket);

  let sawResource = false;
  for (const ref of projectRefs) {
    sawResource = true;
    const project = state.projects.find((item) => item.id === ref || item.prefix === ref);
    if (!project || !canRead(project, subject)) return { allowed: false, status: 404, code: 'NOT_FOUND', message: '资源不存在' };
  }
  for (const ref of taskRefs) {
    sawResource = true;
    const task = state.tasks.find((item) => item.id === ref || item.ticket === ref);
    const project = task && projectForTask(task);
    if (!task || !project || !canRead(project, subject)) return { allowed: false, status: 404, code: 'NOT_FOUND', message: '资源不存在' };
  }
  for (const ref of askRefs) {
    sawResource = true;
    const ask = state.asks.find((item) => item.id === ref);
    const task = ask && state.tasks.find((item) => item.id === ask.task_id);
    const project = task && projectForTask(task);
    if (!ask || !task || !project || !canRead(project, subject)) return { allowed: false, status: 404, code: 'NOT_FOUND', message: '请求不存在' };
  }
  if (sawResource) return { allowed: true };
  const payloadKeys = Object.keys(body).filter((key) => key !== 'request_id');
  const noResourcePayload = payloadKeys.every((key) => {
    const value = body[key];
    return value === null || (Array.isArray(value) && value.length === 0) || (value && typeof value === 'object' && Object.keys(value).length === 0);
  });
  if (noResourcePayload) return { allowed: true };
  return { allowed: false, status: 403, code: 'FORBIDDEN', message: '无法确认历史幂等响应的资源访问权限' };
}

function respondFromIdempotencyRecord(res, context, record) {
  const legacy = record.request_hash === null || record.request_hash === undefined;
  if (!legacy && record.request_hash !== context.fingerprint) {
    res.idempotencyResolved = true;
    sendErrorResponse(res, 409, 'IDEMPOTENCY_KEY_CONFLICT', '该幂等键已用于不同的请求');
    return true;
  }
  if (!context.kind) return false;
  const authorization = authorizeIdempotentReplay(context);
  if (!authorization.allowed) {
    res.idempotencyResolved = true;
    sendErrorResponse(res, authorization.status, authorization.code, authorization.message);
    return true;
  }
  if (legacy) {
    const legacyAuthorization = authorizeLegacyResponseRecord(record, context.actor);
    if (!legacyAuthorization.allowed) {
      res.idempotencyResolved = true;
      sendErrorResponse(res, legacyAuthorization.status, legacyAuthorization.code, legacyAuthorization.message);
      return true;
    }
  }
  res.idempotencyResolved = true;
  send(res, record.status, record.body, { 'x-idempotent-replay': 'true' });
  return true;
}

async function prepareIdempotentRequest(req, res, subject, pathname, url) {
  const key = req.headers['idempotency-key'];
  const method = String(req.method || '').toUpperCase();
  if (!key || ['GET', 'HEAD', 'OPTIONS'].includes(method) || !pathname.startsWith('/api/v1/') || isLeaseHeartbeatPath(pathname)) return false;
  const input = await body(req);
  const context = {
    key,
    actor: subject,
    fingerprint: requestFingerprint(req, pathname, url, input),
    input,
    kind: idempotencyRouteKind(method, pathname),
    pathname
  };
  req.idempotencyContext = context;
  res.idempotencyContext = context;
  const committed = repository.findIdempotency(subject, key);
  if (!committed) return false;
  return respondFromIdempotencyRecord(res, context, committed);
}

function hydrateStateOrThrow(originalError) {
  try {
    hydrateState();
  } catch (recoveryError) {
    stateRecoveryHealthy = false;
    const failure = Object.assign(new Error('服务状态恢复失败，已暂停处理写请求'), {
      status: 503,
      code: 'STATE_RECOVERY_FAILED'
    });
    failure.cause = originalError || recoveryError;
    failure.recovery_error = recoveryError;
    throw failure;
  }
  if (originalError) throw originalError;
}

function executeTransaction(registerOps) {
  const uow = repository.begin();
  let outcome;
  try {
    registerOps(uow);
    outcome = uow.run();
  } catch (error) {
    return hydrateStateOrThrow(error);
  }
  if (!outcome?.committed) hydrateStateOrThrow();
  return outcome;
}

function commitWrite(req, res, status, bodyValue, registerOps) {
  const key = req.headers['idempotency-key'];
  const actorName = actor(req);
  const context = req.idempotencyContext;
  if (key && (!context || context.actor !== actorName || context.key !== key)) {
    throw Object.assign(new Error('幂等请求上下文缺失'), { status: 500, code: 'IDEMPOTENCY_CONTEXT_MISSING' });
  }
  let outcome;
  try {
    outcome = executeTransaction((uow) => {
      if (key) uow.guard(() => repository.findIdempotency(actorName, key));
      registerOps(uow);
      if (key) {
        const compound = `${actorName}:${key}`;
        const record = {
          status,
          body: bodyValue,
          created_at: now(),
          request_hash: context.fingerprint,
          request_id: bodyValue.request_id || res.requestId
        };
        repository.insertIdempotency(uow, actorName, key, record);
        state.idempotency[compound] = record;
      }
    });
  } catch (error) {
    if (key && stateRecoveryHealthy && !res.headersSent) {
      let committed = null;
      try { committed = repository.findIdempotency(actorName, key); } catch { /* preserve transaction error */ }
      if (committed && respondFromIdempotencyRecord(res, context, committed)) return;
    }
    throw error;
  }
  if (!outcome.committed) {
    if (key && respondFromIdempotencyRecord(res, context, outcome.value)) return;
    throw Object.assign(new Error('幂等事务中止但未找到已提交记录'), { status: 500, code: 'IDEMPOTENCY_ABORT_UNRESOLVED' });
  }
  // The transaction is final at this point. A response transport failure must not
  // trigger rollback or reload committed state from the database.
  send(res, status, bodyValue);
}

function respondCommittedResult(req, res, status, bodyValue) {
  if (req.headers['idempotency-key']) return commitWrite(req, res, status, bodyValue, () => {});
  return send(res, status, bodyValue);
}
function visibleProjects(subject, includeArchived = false) { return state.projects.filter((project) => canRead(project, subject) && (includeArchived || !project.archived_at)); }
function visibleTasks(subject, includeArchived = false) {
  const projects = new Map(visibleProjects(subject, includeArchived).map((project) => [project.prefix, project]));
  return state.tasks.filter((task) => projects.has(task.project_prefix) && (includeArchived || !task.archived_at));
}

async function route(req, res) {
  res.requestId = id('req'); req.requestId = res.requestId; const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); const pathname = url.pathname.replace(/^\/minimap(?=\/|$)/, '') || '/';
  if (pathname === '/healthz') return send(res, 200, { status: 'ok', service: 'minimap-local', request_id: res.requestId });
  if (pathname === '/readyz') {
    if (!stateRecoveryHealthy) return error(res, 503, 'STATE_RECOVERY_FAILED', '服务状态恢复失败，尚未就绪');
    return send(res, 200, { status: 'ready', schema_version: state.schema_version, request_id: res.requestId });
  }
  if (AUTH_MODE === 'oidc' && pathname === '/auth/login' && req.method === 'GET') return loginRedirect(req, res, url);
  if (AUTH_MODE === 'oidc' && pathname === '/auth/callback' && req.method === 'GET') return oidcCallback(req, res, url);
  if (AUTH_MODE === 'oidc' && pathname === '/auth/logout') {
    appendSetCookie(res, cookieValue('minimap_session', '', { maxAge: 0, secure: SESSION_COOKIE_SECURE }));
    return redirect(res, '/auth/login');
  }
  if (pathname === '/' || pathname === '/index.html') return serveStatic(res, 'index.html');
  const auth = await authenticate(req); if (auth.error) return error(res, auth.error[2] || 401, auth.error[0], auth.error[1]); const subject = auth.subject; req.authSubject = subject;
  const limit = rateLimit(subject, req);
  res.setHeader('x-ratelimit-limit', String(RATE_LIMIT_REQUESTS));
  res.setHeader('x-ratelimit-remaining', String(limit.remaining));
  res.setHeader('x-ratelimit-reset', String(Math.ceil(limit.resetAt / 1000)));
  if (!limit.allowed) {
    res.setHeader('retry-after', String(Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000))));
    return error(res, 429, 'RATE_LIMITED', '请求过于频繁');
  }
  if (!mutationOriginAllowed(req)) return error(res, 403, 'CSRF_ORIGIN_REJECTED', '请求来源不允许执行写操作');
  if (!stateRecoveryHealthy && pathname.startsWith('/api/v1/') && pathname !== '/api/v1/auth/session') return error(res, 503, 'STATE_RECOVERY_FAILED', '服务状态恢复失败，状态相关 API 已暂停');
  if (pathname === '/api/v1/auth/session' && req.method === 'GET') return send(res, 200, { authenticated: true, actor: subject, auth_mode: AUTH_MODE, auth_type: auth.authType || AUTH_MODE, display_name: auth.session?.name || null, email: auth.session?.email || null, request_id: res.requestId });
  if (pathname === '/api/v1/context' && req.method === 'GET') return send(res, 200, { service: 'minimap-local', actor: subject, auth_mode: AUTH_MODE, schema_version: state.schema_version, capabilities: [...Object.keys(TRANSITIONS), 'context_pack', 'lease_claim', 'lease_heartbeat', 'lease_release', 'lease_recovery'], context_pack_versions: [1, 2], activity_actions: [...ACTIVITY_ACTIONS], projects: visibleProjects(subject).map((project) => ({ prefix: project.prefix, title: project.title, visibility: project.visibility })), request_id: res.requestId });
  if (!pathname.startsWith('/api/v1/')) return serveStatic(res, pathname.slice(1));
  try {
    if (await prepareIdempotentRequest(req, res, subject, pathname, url)) return;
    const missionRunCreateMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/runs$/.exec(pathname);
    if (missionRunCreateMatch) {
      const project = projectByPrefix(decodeURIComponent(missionRunCreateMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'POST') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission Run 创建入口只支持 POST');
      }
      if (!checkWrite(res, project, subject)) return;
      const missionId = decodeURIComponent(missionRunCreateMatch[2]);
      const input = await body(req);
      if (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.getPrototypeOf(input) !== Object.prototype) {
        return error(res, 400, 'INVALID_RUN_LIFECYCLE_COMMAND', '请求体必须是 JSON 对象');
      }
      const idempotencyKey = input.idempotencyKey
        ?? (req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined);
      if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 256) {
        return error(res, 400, 'INVALID_RUN_LIFECYCLE_COMMAND',
          'Command 需要 idempotencyKey 或 Idempotency-Key');
      }
      const memberRole = membership(project.id,subject)?.role;
      const trustedRole = project.owner === subject || ['manager','admin'].includes(memberRole)
        ? (memberRole === 'admin' ? 'admin' : 'manager') : 'worker';
      const trusted = createTrustedMissionRunContext({
        actor:subject,projectId:project.id,missionId,role:trustedRole,actions:['create-run']
      });
      const result = missionRunLifecycleService.createExecutionRun(trusted,{
        ...input,
        missionId,
        idempotencyKey,
        requestId:input.requestId ?? res.requestId
      });
      return send(res,201,{result,request_id:res.requestId});
    }
    const missionRunCommandMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/runs\/([^/]+)\/commands\/(bind-workspace|prepare-workspace|enqueue|claim|completion-request|deliver-input|verify|retry|cancel)$/
        .exec(pathname);
    if (missionRunCommandMatch) {
      const project = projectByPrefix(decodeURIComponent(missionRunCommandMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'POST') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission Run 命令入口只支持 POST');
      }
      if (!checkWrite(res, project, subject)) return;
      const missionId = decodeURIComponent(missionRunCommandMatch[2]);
      const runId = decodeURIComponent(missionRunCommandMatch[3]);
      const commandName = missionRunCommandMatch[4];
      const input = await body(req);
      if (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.getPrototypeOf(input) !== Object.prototype) {
        return error(res, 400, 'INVALID_RUN_LIFECYCLE_COMMAND', '请求体必须是 JSON 对象');
      }
      const idempotencyKey = input.idempotencyKey
        ?? (req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined);
      if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 256) {
        return error(res, 400, 'INVALID_RUN_LIFECYCLE_COMMAND',
          'Command 需要 idempotencyKey 或 Idempotency-Key');
      }
      const commandMap = {
        'bind-workspace': ['bind-workspace',(service,context,value) => service.bindWorkspace(context,value)],
        'prepare-workspace': ['bind-workspace',(service,context,value) => service.prepareExecutionWorkspace(context,value)],
        enqueue: ['enqueue-run',(service,context,value) => service.enqueueExecutionRun(context,value)],
        claim: ['claim-run',(service,context,value) => service.claimExecutionRun(context,value)],
        'completion-request': ['complete-run',(service,context,value) => service.requestCompletion(context,value)],
        'deliver-input': ['input',(service,context,value) => service.deliverInput(context,value)],
        verify: ['verify-run',(service,context,value) => service.verifyRun(context,value)],
        retry: ['retry-run',(service,context,value) => service.retryRun(context,value)],
        cancel: ['cancel',(service,context,value) => service.cancelRun(context,value)]
      };
      const [action,invoke] = commandMap[commandName];
      const memberRole = membership(project.id,subject)?.role;
      const trustedRole = project.owner === subject || ['manager','admin'].includes(memberRole)
        ? (memberRole === 'admin' ? 'admin' : 'manager') : 'worker';
      const trusted = createTrustedMissionRunContext({
        actor:subject,projectId:project.id,missionId,role:trustedRole,actions:[action]
      });
      let result;
      try {
        result = await invoke(missionRunLifecycleService,trusted,{
          ...input,missionId,runId,idempotencyKey,requestId:input.requestId ?? res.requestId
        });
      } catch (caught) {
        if (['PERMISSION_DENIED','RUN_LEASE_NOT_HELD'].includes(caught?.code)) {
          await auditDeniedMissionRunRequest({
            repository, projectId:project.id, missionId, runId,
            actor:subject,
            generation:Number.isSafeInteger(input.expectedGeneration)
              && input.expectedGeneration >= 0 ? input.expectedGeneration : null,
            action:`run.command.${commandName}`,
            error:caught
          });
        }
        throw caught;
      }
      wakeRunSupervisor();
      return send(res,200,{result,request_id:res.requestId});
    }
    const missionRunLifecycleStatusMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/runs\/([^/]+)\/lifecycle-status$/
        .exec(pathname);
    if (missionRunLifecycleStatusMatch) {
      const project = projectByPrefix(decodeURIComponent(missionRunLifecycleStatusMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'GET') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission Run 状态入口只支持 GET');
      }
      const missionId = decodeURIComponent(missionRunLifecycleStatusMatch[2]);
      const runId = decodeURIComponent(missionRunLifecycleStatusMatch[3]);
      const memberRole = membership(project.id,subject)?.role;
      const trustedRole = project.owner === subject || ['manager','admin'].includes(memberRole)
        ? (memberRole === 'admin' ? 'admin' : 'manager') : 'worker';
      const trusted = createTrustedMissionRunContext({
        actor:subject,projectId:project.id,missionId,role:trustedRole,actions:['status']
      });
      return send(res,200,{
        result:missionRunLifecycleService.status(trusted,{missionId,runId}),
        request_id:res.requestId
      });
    }
    const missionRunRecoveryMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/recovery\/(scan|inspect|diagnose|retire)$/
        .exec(pathname);
    if (missionRunRecoveryMatch) {
      const project = projectByPrefix(decodeURIComponent(missionRunRecoveryMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'POST') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission Run 恢复入口只支持 POST');
      }
      if (!checkWrite(res, project, subject)) return;
      const missionId = decodeURIComponent(missionRunRecoveryMatch[2]);
      const operation = missionRunRecoveryMatch[3];
      const input = await body(req);
      if (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.getPrototypeOf(input) !== Object.prototype) {
        return error(res, 400, 'INVALID_RUN_LIFECYCLE_COMMAND', '请求体必须是 JSON 对象');
      }
      if (operation !== 'retire'
          && Object.keys(input).some(key => !['requestId'].includes(key))) {
        return error(res, 400, 'INVALID_RUN_LIFECYCLE_COMMAND',
          '恢复查询不接受额外输入字段');
      }
      const memberRole = membership(project.id,subject)?.role;
      const trustedRole = project.owner === subject || ['manager','admin'].includes(memberRole)
        ? (memberRole === 'admin' ? 'admin' : 'manager') : 'worker';
      const action = operation === 'retire' ? 'recovery-retire'
        : `recovery-${operation}`;
      const trusted = createTrustedMissionRunContext({
        actor:subject,projectId:project.id,missionId,role:trustedRole,actions:[action]
      });
      let result;
      if (operation === 'retire') {
        result = await missionRunRecoveryService.retireUncertain(trusted,{
          ...input,missionId,requestId:input.requestId ?? res.requestId
        });
      } else {
        const method = operation === 'scan' ? 'scanMission'
          : operation === 'inspect' ? 'inspectMission' : 'diagnose';
        result = await missionRunRecoveryService[method](trusted,{missionId});
      }
      return send(res,200,{result,request_id:res.requestId});
    }
    const adapterMatch = /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/runs\/([^/]+)\/adapter\/(launch|cancel|status)$/.exec(pathname);
    if (adapterMatch) {
      const project = projectByPrefix(decodeURIComponent(adapterMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      const missionId = decodeURIComponent(adapterMatch[2]);
      const runId = decodeURIComponent(adapterMatch[3]);
      const action = adapterMatch[4];
      const isStatus = action === 'status';
      if ((isStatus && req.method !== 'GET') || (!isStatus && req.method !== 'POST')) {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission Adapter 入口不支持该方法');
      }
      if (!isStatus && !checkWrite(res, project, subject)) return;
      const input = isStatus ? null : await body(req);
      if (!isStatus && (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.getPrototypeOf(input) !== Object.prototype
          || Object.keys(input).some(key =>
            !['expected_generation', 'idempotency_key', 'request_id'].includes(key)))) {
        return error(res, 400, 'INVALID_ADAPTER_REQUEST', 'Adapter 入口参数无效或包含受信字段');
      }
      const membershipRole = membership(project.id, subject)?.role;
      const trustedRole = ['manager', 'admin'].includes(membershipRole) ? membershipRole : 'worker';
      const trusted = createTrustedMissionRunContext({
        actor: subject,
        projectId: project.id,
        missionId,
        role: trustedRole,
        actions: [action]
      });
      if (isStatus) {
        return send(res, 200, {
          result: missionRunLauncher.status(trusted, { runId }),
          request_id: res.requestId
        });
      }
      const expectedGeneration = input.expected_generation;
      const idempotencyKey = input.idempotency_key;
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0
          || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 256
          || (input.request_id !== undefined && (typeof input.request_id !== 'string'
            || !input.request_id || input.request_id.length > 256))) {
        return error(res, 400, 'INVALID_ADAPTER_REQUEST', 'Adapter 入口需要有效的租约代际与幂等键');
      }
      try {
        const result = await missionRunLauncher[action](trusted, {
          runId,
          expectedGeneration,
          idempotencyKey,
          ...(typeof input.request_id === 'string' ? { requestId: input.request_id } : {})
        });
        return send(res, 200, { result, request_id: res.requestId });
      } catch (caught) {
        if (['PERMISSION_DENIED', 'RUN_LEASE_NOT_HELD', 'CREDENTIAL_SCOPE_MISMATCH',
          'BUDGET_EXHAUSTED'].includes(caught.code)) {
          await auditDeniedMissionRunRequest({
            repository, projectId: project.id, missionId, runId,
            actor: subject, generation: expectedGeneration,
            action: `run.adapter.${action}`, error: caught
          });
        }
        throw caught;
      }
    }
    const missionRunMatch = /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/runs\/([^/]+)\/(context|events|artifacts)$/.exec(pathname);
    if (missionRunMatch) {
      const project = projectByPrefix(decodeURIComponent(missionRunMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      const missionId = decodeURIComponent(missionRunMatch[2]);
      const runId = decodeURIComponent(missionRunMatch[3]);
      const suffix = missionRunMatch[4];
      const needsWrite = suffix === 'events' || suffix === 'artifacts';
      if ((suffix === 'context' && req.method !== 'GET')
          || (needsWrite && req.method !== 'POST')) {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission Run 入口不支持该方法');
      }
      if (needsWrite && !checkWrite(res, project, subject)) return;
      const input = needsWrite ? await body(req) : null;
      if (needsWrite && (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.getPrototypeOf(input) !== Object.prototype)) {
        return error(res, 400, 'INVALID_REQUEST', '请求体必须是 JSON 对象');
      }
      if (input) {
        const allowed = suffix === 'events'
          ? ['expected_generation', 'request_id', 'event']
          : ['expected_generation', 'request_id', 'artifact'];
        if (Object.keys(input).some(key => !allowed.includes(key))) {
          return error(res, 400, 'INVALID_REQUEST', 'Mission Run 入口不接受调用方覆盖受信字段');
        }
      }
      let rawGeneration;
      if (needsWrite) {
        rawGeneration = input.expected_generation;
      } else {
        const values = url.searchParams.getAll('expected_generation');
        if (values.length === 1 && /^(0|[1-9]\d*)$/.test(values[0])) {
          rawGeneration = Number(values[0]);
        }
      }
      const expectedGeneration = Number.isSafeInteger(rawGeneration) && rawGeneration >= 0
        ? rawGeneration
        : null;
      if (expectedGeneration === null) {
        return error(res, 400, 'PERMISSION_DENIED', 'expected_generation 无效');
      }
      const ids = { projectId: project.id, missionId, runId };
      const run = repository.getAgentRun({ projectId: project.id, missionId, id: runId });
      const mission = repository.getMission(project.id, missionId);
      const dispatch = run ? repository.getRunDispatch(ids) : null;
      if (!run || !mission) return error(res, 404, 'RUN_NOT_FOUND', '当前 Project 下不存在该 Mission Run');
      const action = suffix === 'context' ? 'run.context' : suffix === 'events' ? 'run.event' : 'run.artifact';
      let resourcePath = null;
      if (suffix === 'artifacts') {
        const artifact = input.artifact;
        if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
          return error(res, 400, 'INVALID_REQUEST', 'artifact 必须是对象');
        }
        if ((artifact.storage_kind || 'relative_path') === 'relative_path') {
          resourcePath = artifact.storage_ref;
        }
      }
      let authorization;
      try {
        const effectivePermissionScope = run.runType === 'execution'
          ? repository.getRunExecutionPolicy(ids).policy.permissionScope
          : null;
        authorization = await authorizeMissionRunRequest({
          run: { ...run, project_id: run.projectId, mission_id: run.missionId },
          dispatch,
          mission,
          actor: subject,
          expectedGeneration,
          action,
          tool: suffix === 'artifacts' ? 'create_artifact' : 'mcp_tool',
          resourcePath,
          effectivePermissionScope,
          artifactStorageKind: suffix === 'artifacts'
            ? (input.artifact.storage_kind ?? 'relative_path') : 'relative_path',
          worktreeManager
        });
      } catch (caught) {
        await auditDeniedMissionRunRequest({
          repository, projectId: project.id, missionId, runId,
          actor: subject, generation: expectedGeneration, action, error: caught
        });
        throw caught;
      }
      if (suffix === 'context') {
        return send(res, 200, {
          context: {
            project_id: project.id,
            mission_id: missionId,
            run_id: runId,
            run_type: run.runType,
            state: run.state,
            provider: run.provider,
            executor_type: run.executorType,
            model: run.model,
            reasoning_level: run.reasoningLevel ?? null,
            workspace_mode: run.workspaceMode,
            runtime_session_id: run.executorSessionId ?? null,
            allowed_tools: authorization.permissionScope.tools,
            read_scopes: authorization.permissionScope.read,
            write_scopes: authorization.permissionScope.write,
            network_mode: authorization.permissionScope.network.mode,
            external_side_effects: authorization.permissionScope.external_side_effects,
            disclaimer: 'Run 身份、权限与租约来自服务端；模型或调用方参数不能提升授权。'
          },
          request_id: res.requestId
        });
      }
      if (suffix === 'events') {
        const eventInput = input.event;
        if (!eventInput || typeof eventInput !== 'object' || Array.isArray(eventInput)
            || Object.getPrototypeOf(eventInput) !== Object.prototype) {
          return error(res, 400, 'INVALID_EXECUTION_INPUT', 'event 必须是 JSON 对象');
        }
        const allowedEvent = [
          'id', 'sequence', 'type', 'summary', 'payload',
          'runtime_agent_id', 'parent_runtime_agent_id'
        ];
        if (Object.keys(eventInput).some(key => !allowedEvent.includes(key))) {
          return error(res, 400, 'INVALID_EXECUTION_INPUT', 'event 包含不支持或私有字段');
        }
        let normalized;
        try {
          normalized = normalizeAdapterEvents([{
            id: eventInput.id,
            sequence: eventInput.sequence,
            type: eventInput.type,
            summary: eventInput.summary,
            payload: eventInput.payload ?? {},
            runtimeAgentId: eventInput.runtime_agent_id ?? null,
            parentRuntimeAgentId: eventInput.parent_runtime_agent_id ?? null
          }], { runId, secrets: [] })[0];
          const prior = repository.getRunEvent({
            projectId: project.id, missionId, id: normalized.id
          });
          if (!prior) {
            const latest = repository.getLatestAdapterSequence({
              projectId: project.id, missionId, runId
            });
            if (normalized.sequence <= latest) {
              const ordering = new Error('Adapter 事件 sequence 必须严格递增');
              ordering.status = 400;
              ordering.code = 'INVALID_ADAPTER_REQUEST';
              throw ordering;
            }
          }
        } catch (caught) {
          await auditDeniedMissionRunRequest({
            repository, projectId: project.id, missionId, runId,
            actor: subject, generation: expectedGeneration, action, error: caught
          });
          throw caught;
        }
        const written = repository.appendWorkerEvent({
          projectId: project.id,
          missionId,
          runId,
          actor: subject,
          expectedGeneration,
          event: {
            id: normalized.id,
            type: normalized.type,
            summary: normalized.summary,
            payload: {
              ...normalized.payload,
              adapter_sequence: normalized.sequence,
              ...(normalized.parentRuntimeAgentId
                ? { parent_runtime_agent_id: normalized.parentRuntimeAgentId } : {})
            },
            ...(normalized.runtimeAgentId ? { runtimeAgentId: normalized.runtimeAgentId } : {})
          }
        });
        return respondCommittedResult(req, res, 201, {
          event: written,
          request_id: res.requestId
        });
      }
      const artifactInput = input.artifact;
      const allowedArtifact = [
        'id', 'artifact_type', 'name', 'storage_kind', 'storage_ref', 'checksum',
        'size_bytes', 'mime_type', 'commit_id', 'metadata'
      ];
      if (Object.keys(artifactInput).some(key => !allowedArtifact.includes(key))) {
        return error(res, 400, 'INVALID_REQUEST', 'artifact 包含不支持字段');
      }
      let artifact;
      try {
        artifact = repository.createWorkerArtifact({
          projectId: project.id,
          missionId,
          runId,
          actor: subject,
          expectedGeneration,
          artifact: {
            id: artifactInput.id,
            artifactType: artifactInput.artifact_type,
            name: artifactInput.name,
            storageKind: artifactInput.storage_kind ?? 'relative_path',
            storageRef: artifactInput.storage_ref,
            checksum: artifactInput.checksum,
            sizeBytes: artifactInput.size_bytes,
            mimeType: artifactInput.mime_type ?? null,
            commitId: artifactInput.commit_id ?? null,
            metadata: artifactInput.metadata ?? {}
          }
        });
      } catch (caught) {
        if (['PERMISSION_DENIED','PATH_OUTSIDE_WORKSPACE','RUN_NOT_ACTIVE',
          'RUN_LEASE_NOT_HELD'].includes(caught?.code)) {
          await auditDeniedMissionRunRequest({
            repository, projectId:project.id, missionId, runId,
            actor:subject, generation:expectedGeneration, action:'run.artifact', error:caught
          });
        }
        throw caught;
      }
      return respondCommittedResult(req, res, 201, {
        artifact,
        request_id: res.requestId
      });
    }
    const integrationPrepareMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/integration\/prepare$/
        .exec(pathname);
    if (integrationPrepareMatch) {
      const project = projectByPrefix(
        decodeURIComponent(integrationPrepareMatch[1]).toUpperCase()
      );
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'POST') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Integration 准备入口只支持 POST');
      }
      if (!checkWrite(res, project, subject)) return;
      const memberRole = membership(project.id, subject)?.role;
      if (project.owner !== subject
          && !['manager', 'admin'].includes(memberRole)) {
        return error(res, 403, 'PERMISSION_DENIED',
          '只有 Mission 管理者可以调用 Integration');
      }
      const missionId = decodeURIComponent(integrationPrepareMatch[2]);
      const input = await body(req);
      const idempotencyKey = input?.idempotencyKey
        ?? (req.headers['idempotency-key']
          ? String(req.headers['idempotency-key']) : undefined);
      if (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key =>
            !['idempotencyKey', 'requestId'].includes(key))
          || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 256) {
        return error(res, 400, 'INTEGRATION_INPUT_INVALID',
          'Integration 准备命令字段或幂等键无效');
      }
      const result = await integrationManager.prepareFullIntegration({
        projectId: project.id,
        missionId,
        actor: subject,
        idempotencyKey
      });
      return send(res, 200, { result, request_id: res.requestId });
    }
    const integrationRollbackMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/integration\/([^/]+)\/rollback$/
        .exec(pathname);
    if (integrationRollbackMatch) {
      const project = projectByPrefix(
        decodeURIComponent(integrationRollbackMatch[1]).toUpperCase()
      );
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'POST') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Integration 回滚入口只支持 POST');
      }
      if (!checkWrite(res, project, subject)) return;
      const memberRole = membership(project.id, subject)?.role;
      if (project.owner !== subject
          && !['manager', 'admin'].includes(memberRole)) {
        return error(res, 403, 'PERMISSION_DENIED',
          '只有 Mission 管理者可以回滚 Integration');
      }
      const missionId = decodeURIComponent(integrationRollbackMatch[2]);
      const integrationId = decodeURIComponent(integrationRollbackMatch[3]);
      const input = await body(req);
      const idempotencyKey = input?.idempotencyKey
        ?? (req.headers['idempotency-key']
          ? String(req.headers['idempotency-key']) : undefined);
      if (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key =>
            !['idempotencyKey', 'requestId'].includes(key))
          || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 256) {
        return error(res, 400, 'INTEGRATION_INPUT_INVALID',
          'Integration 回滚命令字段或幂等键无效');
      }
      const result = await integrationManager.rollbackIntegration({
        projectId: project.id,
        missionId,
        integrationId,
        actor: subject,
        idempotencyKey
      });
      return send(res, 200, { result, request_id: res.requestId });
    }
    const integrationStatusMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/integration\/([^/]+)$/
        .exec(pathname);
    if (integrationStatusMatch) {
      const project = projectByPrefix(
        decodeURIComponent(integrationStatusMatch[1]).toUpperCase()
      );
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'GET') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Integration 状态入口只支持 GET');
      }
      return send(res, 200, {
        result: integrationManager.getStatus({
          projectId: project.id,
          missionId: decodeURIComponent(integrationStatusMatch[2]),
          integrationId: decodeURIComponent(integrationStatusMatch[3])
        }),
        request_id: res.requestId
      });
    }
    const worktreeCleanupMatch =
      /^\/api\/v1\/projects\/([^/]+)\/missions\/([^/]+)\/worktrees\/([^/]+)\/cleanup$/
        .exec(pathname);
    if (worktreeCleanupMatch) {
      const project = projectByPrefix(
        decodeURIComponent(worktreeCleanupMatch[1]).toUpperCase()
      );
      if (!checkRead(res, project, subject)) return;
      if (req.method !== 'POST') {
        return error(res, 405, 'METHOD_NOT_ALLOWED', 'Worktree 清理入口只支持 POST');
      }
      if (!checkWrite(res, project, subject)) return;
      const memberRole = membership(project.id, subject)?.role;
      if (project.owner !== subject
          && !['manager', 'admin'].includes(memberRole)) {
        return error(res, 403, 'PERMISSION_DENIED',
          '只有 Mission 管理者可以显式清理 Worktree');
      }
      const missionId = decodeURIComponent(worktreeCleanupMatch[2]);
      const workspaceId = decodeURIComponent(worktreeCleanupMatch[3]);
      const input = await body(req);
      const idempotencyKey = input?.idempotencyKey
        ?? (req.headers['idempotency-key']
          ? String(req.headers['idempotency-key']) : undefined);
      if (input === null || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key =>
            !['idempotencyKey', 'decisionId', 'requestId'].includes(key))
          || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
          || idempotencyKey.length > 256
          || typeof input.decisionId !== 'string' || !input.decisionId) {
        return error(res, 400, 'INVALID_WORKTREE_INPUT',
          'Worktree 清理需要幂等键和已批准 Decision');
      }
      const result = await worktreeManager.cleanupWorkspace({
        projectId: project.id,
        missionId,
        workspaceId,
        decisionId: input.decisionId,
        actor: subject,
        idempotencyKey,
        requestId: input.requestId ?? res.requestId
      });
      return send(res, 200, { result, request_id: res.requestId });
    }
    const missionMatch = /^\/api\/v1\/projects\/([^/]+)\/missions(?:\/([^/]+)(?:\/commands\/([^/]+))?)?$/.exec(pathname);
    if (missionMatch) {
      const project = projectByPrefix(decodeURIComponent(missionMatch[1]).toUpperCase());
      if (!checkRead(res, project, subject)) return;
      const missionId = missionMatch[2] ? decodeURIComponent(missionMatch[2]) : null;
      const commandName = missionMatch[3] ? decodeURIComponent(missionMatch[3]) : null;
      const member = membership(project.id, subject);
      const trustedRole = project.owner === subject ? 'owner'
        : (['manager', 'admin'].includes(member?.role) ? 'manager' : 'member');
      const missionContext = createTrustedMissionContext({
        actor: subject,
        projectId: project.id,
        role: trustedRole
      });
      if (!missionId && req.method === 'GET') {
        return send(res, 200, {
          items: repository.listMissions(project.id),
          request_id: res.requestId
        });
      }
      if (!missionId && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return;
        const input = await body(req);
        if (input === null || typeof input !== 'object' || Array.isArray(input)
            || Object.getPrototypeOf(input) !== Object.prototype) {
          return error(res, 400, 'INVALID_MISSION', '请求体必须是 JSON 对象');
        }
        const mission = missionGovernanceService.createMission(missionContext, input);
        hydrateStateOrThrow();
        return send(res, 201, { mission, request_id: res.requestId });
      }
      if (missionId && !commandName && req.method === 'GET') {
        return send(res, 200, {
          ...missionGovernanceService.readMission(missionContext, { missionId }),
          request_id: res.requestId
        });
      }
      if (missionId && commandName && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return;
        const commandMap = {
          'start-planning': (service, context, input) => service.startPlanning(context, input),
          'reopen-planning': (service, context, input) => service.reopenPlanning(context, input),
          'submit-plan': (service, context, input) => service.submitPlanDraft(context, input),
          'propose-plan': (service, context, input) => service.proposePlan(context, input),
          'review-plan': (service, context, input) => service.reviewPlan(context, input),
          'request-approval': (service, context, input) => service.requestPlanApproval(context, input),
          'resolve-approval': (service, context, input) => service.resolvePlanApproval(context, input),
          'block': (service, context, input) => service.blockMission(context, input),
          'resume': (service, context, input) => service.resumeMission(context, input),
          'cancel': (service, context, input) => service.cancelMission(context, input),
          'enter-synthesis': (service, context, input) => service.enterSynthesis(context, input),
          'reject-final': (service, context, input) => service.rejectFinalMission(context, input),
          'expire-decisions': (service, context, input) => service.expireDecisions(context, input),
          'create-decision': (service, context, input) => service.createHumanDecision(context, input),
          'resolve-decision': (service, context, input) => service.resolveHumanDecision(context, input)
        };
        if (!Object.hasOwn(commandMap, commandName)) {
          return error(res, 404, 'UNKNOWN_MISSION_COMMAND', '不允许的 Mission 服务命令');
        }
        const input = await body(req);
        if (input === null || typeof input !== 'object' || Array.isArray(input)
            || Object.getPrototypeOf(input) !== Object.prototype) {
          return error(res, 400, 'INVALID_MISSION_COMMAND', '命令请求体必须是 JSON 对象');
        }
        const idempotencyKey = input.idempotencyKey
          ?? (req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined);
        if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()
            || idempotencyKey.length > 256) {
          return error(res, 400, 'INVALID_MISSION_COMMAND', 'Mission 命令需要 idempotencyKey 或 Idempotency-Key');
        }
        const commandInput = {
          ...input,
          missionId,
          idempotencyKey,
          requestId: input.requestId ?? res.requestId
        };
        const result = await commandMap[commandName](
          missionGovernanceService, missionContext, commandInput
        );
        hydrateStateOrThrow();
        wakeRunSupervisor();
        return send(res, 200, { result, request_id: res.requestId });
      }
      return error(res, 405, 'METHOD_NOT_ALLOWED', 'Mission 路径不支持该方法');
    }
    if (pathname === '/api/v1/projects' && req.method === 'GET') return send(res, 200, { items: visibleProjects(subject, url.searchParams.get('include_archived') === '1'), request_id: res.requestId });
    if (pathname === '/api/v1/projects' && req.method === 'POST') {
      const input = await body(req); const prefix = String(input.prefix || '').trim().toUpperCase(); if (!/^[A-Z][A-Z0-9_]{0,15}$/.test(prefix) || !String(input.title || '').trim()) return error(res, 400, 'INVALID_PROJECT', '项目需要有效的 prefix 和 title'); if (projectByPrefix(prefix)) return error(res, 409, 'PROJECT_EXISTS', '项目 prefix 已存在');
      const project = { id: id('prj'), prefix, title: String(input.title).trim(), visibility: input.visibility === 'private' ? 'private' : 'shared', owner: subject, created_at: now(), archived_at: null }; const member = { id: id('mem'), project_id: project.id, subject_id: subject, role: 'manager', status: 'active', created_at: now() }; state.projects.push(project); state.next_numbers[prefix] = 0; state.memberships.push(member); const bodyValue = { project, receipt: receipt(), request_id: res.requestId }; commitWrite(req, res, 201, bodyValue, (uow) => { repository.insertProject(uow, project); repository.insertMembership(uow, member); }); return;
    }
    const projectMatch = /^\/api\/v1\/projects\/([^/]+)(?:\/(members|archive|restore))?$/.exec(pathname);
    if (projectMatch) {
      const project = projectByPrefix(decodeURIComponent(projectMatch[1]).toUpperCase()); if (!project || !checkRead(res, project, subject)) return;
      if (!projectMatch[2] && req.method === 'GET') return send(res, 200, { project, members: state.memberships.filter((item) => item.project_id === project.id), request_id: res.requestId });
      if (projectMatch[2] === 'archive' && req.method === 'POST') {
        if (!canManage(project, subject)) return error(res, 403, 'FORBIDDEN', '只有项目管理者可以归档项目');
        if (state.tasks.some((task) => task.project_prefix === project.prefix && task.state === 'in_progress')) return error(res, 409, 'PROJECT_HAS_ACTIVE_TASKS', '项目仍有进行中的任务，不能归档');
        project.archived_at = now();
        const bodyValue = { project, receipt: receipt(), request_id: res.requestId };
        commitWrite(req, res, 200, bodyValue, (uow) => repository.updateProject(uow, project));
        return;
      }
      if (projectMatch[2] === 'restore' && req.method === 'POST') {
        if (!canManage(project, subject)) return error(res, 403, 'FORBIDDEN', '只有项目管理者可以恢复项目');
        project.archived_at = null;
        const bodyValue = { project, receipt: receipt(), request_id: res.requestId };
        commitWrite(req, res, 200, bodyValue, (uow) => repository.updateProject(uow, project));
        return;
      }
      if (projectMatch[2] === 'members' && req.method === 'GET') return send(res, 200, { items: state.memberships.filter((item) => item.project_id === project.id), request_id: res.requestId });
      if (projectMatch[2] === 'members' && req.method === 'POST') {
        if (!canManage(project, subject)) return error(res, 403, 'FORBIDDEN', '只有项目管理者可以管理成员'); const input = await body(req); const memberSubject = String(input.subject_id || '').trim(); const role = String(input.role || 'member'); if (!memberSubject || !['viewer', 'member', 'writer', 'manager', 'admin'].includes(role)) return error(res, 400, 'INVALID_MEMBER', '成员需要 subject_id 和有效 role'); const existing = membership(project.id, memberSubject); const member = existing || { id: id('mem'), project_id: project.id, subject_id: memberSubject, role, status: 'active', created_at: now() }; if (existing) { existing.role = role; existing.status = 'active'; } else { member.role = role; state.memberships.push(member); } const bodyValue = { member: membership(project.id, memberSubject), receipt: receipt(), request_id: res.requestId }; commitWrite(req, res, 201, bodyValue, (uow) => { if (existing) repository.updateMembership(uow, existing); else repository.insertMembership(uow, member); }); return;
      }
    }
    if (pathname === '/api/v1/leases/claim' && req.method === 'POST') {
      const recovered = await recoverExpiredLeases(req.requestId);
      const input = await body(req);
      const ttlSeconds = input.ttl_seconds === undefined ? 120 : Number(input.ttl_seconds);
      if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86400) return error(res, 400, 'INVALID_LEASE', 'ttl_seconds 必须是 1 到 86400 之间的整数');
      const workspace = String(input.workspace || '').trim();
      if (!workspace || workspace.length > 2048) return error(res, 400, 'INVALID_LEASE', 'workspace 必须是非空路径');
      const branch = input.branch === undefined || input.branch === null ? null : String(input.branch).trim().slice(0, 255) || null;
      const projectPrefix = input.project ? String(input.project).trim().toUpperCase() : null;
      const requestedTicket = input.ticket ? String(input.ticket).trim().toUpperCase() : null;
      let candidates = visibleTasks(subject).filter((task) => task.mission_id == null && task.state === 'ready' && canWrite(projectForTask(task), subject));
      if (projectPrefix) candidates = candidates.filter((task) => task.project_prefix === projectPrefix);
      if (requestedTicket) {
        const existing = taskByTicket(requestedTicket);
        if (existing?.mission_id == null && existing?.lease_owner === subject && leaseActive(existing)) {
          return respondCommittedResult(req, res, 200, { task: publicTask(existing), lease: leaseView(existing), recovered, request_id: res.requestId });
        }
        candidates = candidates.filter((task) => task.ticket === requestedTicket);
      }
      const priorityOrder = { urgent: 0, high: 1, normal: 2, low: 3 };
      candidates.sort((a, b) => (priorityOrder[a.priority] - priorityOrder[b.priority]) || a.updated_at.localeCompare(b.updated_at));
      const task = candidates[0];
      if (!task) return respondCommittedResult(req, res, 200, { task: null, lease: null, recovered, request_id: res.requestId });
      const timestamp = now();
      const from = task.state;
      const expectedVersion = task.version;
      const expectedGeneration = taskLeaseGeneration(task);
      if (expectedGeneration >= MAX_SAFE_LEASE_GENERATION) return error(res, 409, 'LEASE_NOT_HELD', '租约代际已达安全整数上限');
      task.state = 'in_progress';
      task.version += 1;
      task.updated_at = timestamp;
      task.lease_owner = subject;
      task.lease_expires_at = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      task.lease_heartbeat_at = timestamp;
      task.lease_generation = expectedGeneration + 1;
      task.workspace = workspace;
      task.branch = branch;
      const event = addEvent(task, 'lease_acquired', req, `任务已由 ${subject} 领取`, { from_state: from, to_state: 'in_progress', context: { lease: leaseView(task) } });
      return commitWrite(req, res, 200, { task: publicTask(task), lease: leaseView(task), recovered, receipt: receipt(), request_id: res.requestId }, (uow) => {
        repository.claimLease(uow, task, expectedVersion, expectedGeneration);
        repository.insertTaskEvent(uow, event);
      });
    }
    if (pathname === '/api/v1/leases/mine' && req.method === 'GET') {
      const recovered = await recoverExpiredLeases(req.requestId);
      const items = visibleTasks(subject).filter((task) => task.mission_id == null && task.lease_owner === subject && leaseActive(task)).map((task) => ({ task: publicTask(task), lease: leaseView(task) }));
      return send(res, 200, { items, recovered, request_id: res.requestId });
    }
    if (pathname === '/api/v1/tasks' && req.method === 'GET') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 100); const offset = Math.max(Number(url.searchParams.get('cursor') || 0), 0); const project = url.searchParams.get('project')?.toUpperCase(); const stateFilter = url.searchParams.get('state'); const dri = url.searchParams.get('dri'); const priority = url.searchParams.get('priority');
      const items = visibleTasks(subject, url.searchParams.get('include_archived') === '1').filter((task) => (!project || task.project_prefix === project) && (!stateFilter || task.state === stateFilter) && (!dri || task.dri === dri) && (!priority || task.priority === priority)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)); const page = items.slice(offset, offset + limit); return send(res, 200, { items: page.map(publicTask), next_cursor: offset + limit < items.length ? String(offset + limit) : null, request_id: res.requestId });
    }
    if (pathname === '/api/v1/tasks' && req.method === 'POST') {
      const input = await body(req); const prefix = String(input.project || '').toUpperCase(); const project = projectByPrefix(prefix); if (!project) return error(res, 404, 'PROJECT_NOT_FOUND', '项目不存在'); if (project.archived_at) return error(res, 409, 'PROJECT_ARCHIVED', '归档项目不能创建任务'); if (!checkWrite(res, project, subject)) return; if (!String(input.title || '').trim() || !String(input.step || '').trim()) return error(res, 400, 'INVALID_TASK', '工单需要 title 和 step'); if (input.due_at !== undefined && input.due_at !== null && !validDateTime(input.due_at)) return error(res, 400, 'INVALID_TASK', 'due_at 必须是 UTC ISO-8601 时间');
       const number = (state.next_numbers[prefix] || 0) + 1; state.next_numbers[prefix] = number; const timestamp = now(); const task = { id: id('task'), ticket: `${prefix}-${number}`, project_prefix: prefix, project_id: project.id, project_number: number, record_kind: input.record_kind === 'knowledge' ? 'knowledge' : 'work', title: String(input.title).trim(), brief: String(input.brief || ''), dri: String(input.dri || subject), priority: ['low', 'normal', 'high', 'urgent'].includes(input.priority) ? input.priority : 'normal', due_at: input.due_at || null, current_step: String(input.step).trim(), state: 'ready', version: 1, created_at: timestamp, updated_at: timestamp, blocked_by: null, lease_owner: null, lease_expires_at: null, lease_heartbeat_at: null, lease_generation: 0, workspace: null, branch: null, archived_at: null }; state.tasks.push(task); const event = addEvent(task, 'add', req, `创建工单：${task.current_step}`, { from_state: null, to_state: 'ready' }); return commitWrite(req, res, 201, { task: publicTask(task), receipt: receipt(), next_step: task.current_step, request_id: res.requestId }, (uow) => { repository.insertTask(uow, task); repository.insertTaskEvent(uow, event); });
    }
    const taskMatch = /^\/api\/v1\/tasks\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (taskMatch) {
      const task = taskByTicket(decodeURIComponent(taskMatch[1])); const project = task && projectForTask(task); if (!task || !project || !checkRead(res, project, subject)) return; const suffix = taskMatch[2] || '';
      if (task.mission_id != null && req.method === 'POST' &&
          ['lease/heartbeat', 'lease/release', 'transitions', 'activity', 'archive', 'restore'].includes(suffix)) {
        return error(res, 409, 'MISSION_RUN_REQUIRED', 'Mission 工作流必须通过 Run 执行入口更新');
      }
      if (suffix === 'archive' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return;
        const input = await body(req);
        if (!checkExpected(res, task, input)) return;
        if (task.state === 'in_progress' || leaseActive(task)) return error(res, 409, 'TASK_ACTIVE', '进行中或已领取的任务不能归档');
        if (state.tasks.some((item) => item.blocked_by === task.ticket && !['done', 'closed'].includes(item.state))) return error(res, 409, 'TASK_HAS_DEPENDENTS', '仍有任务依赖此任务，不能归档');
        const from = task.state;
        const expectedVersion = task.version;
        task.archived_at = now();
        task.version += 1;
        task.updated_at = now();
        clearLease(task);
        const event = addEvent(task, 'archive', req, '任务已归档', { from_state: from, to_state: task.state });
        return commitWrite(req, res, 200, { task: publicTask(task), receipt: receipt(), request_id: res.requestId }, (uow) => {
          repository.archiveTask(uow, task, expectedVersion);
          repository.insertTaskEvent(uow, event);
        });
      }
      if (suffix === 'restore' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return;
        const input = await body(req);
        if (!checkExpected(res, task, input)) return;
        const from = task.state;
        const expectedVersion = task.version;
        task.archived_at = null;
        task.version += 1;
        task.updated_at = now();
        const event = addEvent(task, 'restore', req, '任务已恢复', { from_state: from, to_state: task.state });
        return commitWrite(req, res, 200, { task: publicTask(task), receipt: receipt(), request_id: res.requestId }, (uow) => {
          repository.restoreTask(uow, task, expectedVersion);
          repository.insertTaskEvent(uow, event);
        });
      }
      if (suffix === 'lease/heartbeat' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return;
        const input = await body(req);
        const generationInput = parseExpectedLeaseGeneration(input);
        if (generationInput.error) return error(res, 400, 'INVALID_LEASE', generationInput.error);
        const currentGeneration = taskLeaseGeneration(task);
        if (generationInput.present && generationInput.value !== currentGeneration) return error(res, 409, 'LEASE_NOT_HELD', '租约代际不匹配');
        if (!checkExpected(res, task, input)) return;
        if (task.state !== 'in_progress' || task.lease_owner !== subject) return error(res, 409, 'LEASE_NOT_HELD', '当前主体未持有此任务的有效租约');
        if (!leaseActive(task)) return error(res, 409, 'LEASE_EXPIRED', '任务租约已经过期，请重新领取');
        const ttlSeconds = input.ttl_seconds === undefined ? 120 : Number(input.ttl_seconds);
        if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86400) return error(res, 400, 'INVALID_LEASE', 'ttl_seconds 必须是 1 到 86400 之间的整数');
        const expectedGeneration = generationInput.present ? generationInput.value : currentGeneration;
        const expectedVersion = input.expected_version === undefined ? null : Number(input.expected_version);
        const timestamp = now();
        task.lease_heartbeat_at = timestamp;
        task.lease_expires_at = new Date(Date.now() + ttlSeconds * 1000).toISOString();
        executeTransaction((uow) => repository.renewLease(uow, task, expectedGeneration, timestamp, expectedVersion));
        const committedLease = repository.findTaskLease(task.id);
        if (!committedLease || committedLease.lease_owner !== subject || committedLease.lease_generation !== expectedGeneration) return error(res, 409, 'LEASE_NOT_HELD', '租约状态已变化');
        Object.assign(task, committedLease);
        return send(res, 200, { task: publicTask(task), lease: leaseView(task), request_id: res.requestId });
      }
      if (suffix === 'lease/release' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return;
        const input = await body(req);
        const generationInput = parseExpectedLeaseGeneration(input);
        if (generationInput.error) return error(res, 400, 'INVALID_LEASE', generationInput.error);
        const currentGeneration = taskLeaseGeneration(task);
        if (generationInput.present && generationInput.value !== currentGeneration) return error(res, 409, 'LEASE_NOT_HELD', '租约代际不匹配');
        if (!checkExpected(res, task, input)) return;
        if (task.state !== 'in_progress' || task.lease_owner !== subject) return error(res, 409, 'LEASE_NOT_HELD', '当前主体未持有此任务的有效租约');
        const expectedGeneration = generationInput.present ? generationInput.value : currentGeneration;
        const from = task.state;
        const expectedVersion = task.version;
        const expectedOwner = task.lease_owner;
        task.state = 'ready';
        task.version += 1;
        task.updated_at = now();
        clearLease(task);
        const event = addEvent(task, 'lease_released', req, input.note ? String(input.note).trim() : '任务租约已释放', { from_state: from, to_state: 'ready' });
        return commitWrite(req, res, 200, { task: publicTask(task), lease: null, receipt: receipt(), request_id: res.requestId }, (uow) => {
          repository.releaseLease(uow, task, expectedVersion, expectedOwner, expectedGeneration);
          repository.insertTaskEvent(uow, event);
        });
      }
      if (!suffix && req.method === 'GET') return send(res, 200, { task: publicTask(task), request_id: res.requestId });
      if (suffix === 'context-pack' && req.method === 'GET') {
        const options = contextOptions(url);
        if (options.error) return error(res, 400, options.error[0], options.error[1], options.error[2]);
        const context = options.version === 2 ? contextPackV2(task, options) : contextPack(task);
        if (options.version === 2) {
          const etag = `\"${task.ticket}:${task.version}:${url.searchParams.toString()}\"`;
          if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ...SECURITY_HEADERS, 'cache-control': 'no-store', etag, 'x-request-id': res.requestId }); return res.end(); }
          return send(res, 200, { context, request_id: res.requestId }, { etag });
        }
        return send(res, 200, { context: { ...context, request_id: res.requestId }, request_id: res.requestId });
      }
      if (suffix === 'events' && req.method === 'GET') return send(res, 200, { items: state.events.filter((event) => event.task_id === task.id).sort((a, b) => b.at.localeCompare(a.at)), request_id: res.requestId });
      if (suffix === 'activity' && req.method === 'POST') {
        if (!checkWrite(res, project, subject)) return; const input = await body(req); const action = String(input.action || 'log'); if (!ACTIVITY_ACTIONS.has(action) || !String(input.note || '').trim()) return error(res, 400, 'INVALID_ACTIVITY', '活动需要有效 action 和 note'); if (['done', 'closed'].includes(task.state)) return error(res, 409, 'TASK_LOCKED', '已完成工单需要先 reopen'); if (!checkExpected(res, task, input)) return;
         const from = task.state; const expectedVersion = task.version; if (action === 'update' || action === 'handoff') { if (!String(input.next_step || '').trim()) return error(res, 400, 'INVALID_NEXT_STEP', 'update/handoff 需要 next_step'); task.current_step = String(input.next_step).trim(); } if (action === 'handoff' && input.new_dri) task.dri = String(input.new_dri).trim(); task.version++; task.updated_at = now(); const event = addEvent(task, action, req, String(input.note).trim(), { from_state: from, to_state: task.state, context: { details: input.details || '', links: input.links || [], next_step: input.next_step || null, new_dri: input.new_dri || null } }); return commitWrite(req, res, 201, { event, task: publicTask(task), receipt: receipt(), next_step: task.current_step, request_id: res.requestId }, (uow) => { repository.updateTaskActivity(uow, task, expectedVersion); repository.insertTaskEvent(uow, event); });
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
        const from = task.state; const expectedVersion = task.version; task.state = transition.to; task.current_step = input.next_step ? String(input.next_step).trim() : task.current_step; if (input.transition === 'wait') task.blocked_by = input.blocked_by || null; if (input.transition === 'reopen' || input.transition === 'unpark') task.blocked_by = null; if (input.transition === 'transfer') task.dri = String(input.new_dri).trim(); if (task.state !== 'in_progress') clearLease(task); task.version++; task.updated_at = now(); const event = addEvent(task, input.transition, req, input.note || input.result || '', { from_state: from, to_state: task.state, context: { waiting_on: input.waiting_on || null, blocked_by: input.blocked_by || null, result: input.result || null, new_dri: input.new_dri || null } }); const resolvedTickets = []; const dependentWrites = [];
        if (input.transition === 'done') for (const dependent of state.tasks.filter((item) => item.blocked_by === task.ticket && item.state === 'waiting')) { const depExpectedVersion = dependent.version; dependent.blocked_by = null; dependent.state = 'ready'; dependent.version++; dependent.updated_at = now(); resolvedTickets.push(dependent.ticket); const depEvent = addEvent(dependent, 'dependency_resolved', req, `依赖 ${task.ticket} 已完成，工单恢复就绪`, { from_state: 'waiting', to_state: 'ready', context: { dependency: task.ticket } }); dependentWrites.push({ task: dependent, event: depEvent, expectedVersion: depExpectedVersion }); }
        return commitWrite(req, res, 200, { task: publicTask(task), event, resolved_dependents: resolvedTickets, receipt: receipt(), next_step: task.current_step, request_id: res.requestId }, (uow) => { repository.updateTaskTransition(uow, task, expectedVersion, task.state !== 'in_progress'); repository.insertTaskEvent(uow, event); for (const write of dependentWrites) { repository.resolveDependentTask(uow, write.task, write.expectedVersion); repository.insertTaskEvent(uow, write.event); } });
      }
    }
    const askTaskMatch = /^\/api\/v1\/tasks\/([^/]+)\/peer-asks$/.exec(pathname);
    if (askTaskMatch && req.method === 'POST') {
      const task = taskByTicket(decodeURIComponent(askTaskMatch[1])); const project = task && projectForTask(task); if (!task || !project || !checkRead(res, project, subject)) return; if (!checkWrite(res, project, subject)) return; const input = await body(req); if (!checkExpected(res, task, input)) return; const type = String(input.request_type || 'question'); const recipient = String(input.recipient_id || '').trim(); const question = String(input.question || '').trim(); if (!['question', 'decision', 'fyi'].includes(type) || !recipient || !question) return error(res, 400, 'INVALID_ASK', '请求需要 request_type、recipient_id 和 question');
       const expectedVersion = task.version; const ask = { id: id('ask'), task_id: task.id, request_type: type, recipient_id: recipient, question, options: Array.isArray(input.options) ? input.options : [], answer: null, status: 'open', created_by: subject, created_at: now(), answered_at: null }; state.asks.push(ask); task.version++; task.updated_at = now(); const event = addEvent(task, type, req, question, { context: { ask_id: ask.id, recipient_id: recipient, options: ask.options } }); return commitWrite(req, res, 201, { ask, task: publicTask(task), receipt: receipt(), request_id: res.requestId }, (uow) => { repository.insertAsk(uow, ask); repository.bumpTaskVersion(uow, task, expectedVersion); repository.insertTaskEvent(uow, event); });
    }
    const answerMatch = /^\/api\/v1\/peer-asks\/([^/]+)\/answer$/.exec(pathname);
    if (answerMatch && req.method === 'POST') {
       const ask = state.asks.find((item) => item.id === decodeURIComponent(answerMatch[1])); if (!ask) return error(res, 404, 'NOT_FOUND', '请求不存在'); const task = state.tasks.find((item) => item.id === ask.task_id); const project = projectForTask(task); if (!canRead(project, subject)) return error(res, 404, 'NOT_FOUND', '请求不存在'); if (ask.recipient_id !== subject && !canManage(project, subject)) return error(res, 403, 'FORBIDDEN', '只有指定接收者可以回答'); const input = await body(req); if (input.answer === undefined || input.answer === null || input.answer === '') return error(res, 400, 'ANSWER_REQUIRED', 'answer 不能为空'); if (ask.status !== 'open') return error(res, 409, 'ASK_ALREADY_ANSWERED', '请求已经处理'); const expectedVersion = task.version; ask.answer = { value: input.answer, note: input.note || '' }; ask.status = 'answered'; ask.answered_at = now(); task.version++; task.updated_at = now(); const event = addEvent(task, 'answer', req, input.note || `已回答 ${ask.request_type}`, { context: { ask_id: ask.id, answer: ask.answer } }); return commitWrite(req, res, 200, { ask, task: publicTask(task), receipt: receipt(), request_id: res.requestId }, (uow) => { repository.updateAsk(uow, ask, 'open'); repository.bumpTaskVersion(uow, task, expectedVersion); repository.insertTaskEvent(uow, event); });
    }
    if (pathname === '/api/v1/notifications/inbox' && req.method === 'GET') return send(res, 200, { items: state.asks.filter((ask) => ask.recipient_id === subject && ask.status === 'open').map((ask) => ({ ...ask, task: state.tasks.find((task) => task.id === ask.task_id)?.ticket || null })), request_id: res.requestId });
    if (pathname === '/api/v1/reports' && req.method === 'GET') { const tasks = visibleTasks(subject); return send(res, 200, { counts: Object.fromEntries([...STATES].map((key) => [key, tasks.filter((task) => task.state === key).length])), overdue: tasks.filter((task) => task.due_at && task.due_at < now() && !['done', 'closed'].includes(task.state)).map(publicTask), waiting: tasks.filter((task) => task.state === 'waiting').map(publicTask), active: tasks.filter((task) => task.state === 'in_progress').map(publicTask), recently_done: tasks.filter((task) => task.state === 'done').sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 20).map(publicTask), request_id: res.requestId }); }
    return error(res, 404, 'NOT_FOUND', '路径不存在');
  } catch (caught) { return error(res, caught.status || 500, caught.code || 'INTERNAL_ERROR', caught.message || '服务内部错误', caught.details || {}); }
}

async function serveStatic(res, name) { const safeName = path.normalize(name).replace(/^\.\.(?:[\\/]|$)/, ''); const file = path.join(PUBLIC_DIR, safeName); try { const content = await readFile(file); const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html'; send(res, 200, content.toString(), { 'content-type': `${type}; charset=utf-8` }); } catch { send(res, 404, 'Not Found'); } }

const entryFile = path.resolve(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === entryFile) {
  state = await loadState();
  const server = http.createServer((req, res) => route(req, res));
  server.listen(PORT, HOST, () => console.log(`Minimap running at http://${HOST}:${PORT}`));
}
