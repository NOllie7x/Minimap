import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { mapHttpError, MinimapMcpError, unavailableError } from './errors.mjs';

function normalizeBaseUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('MINIMAP_URL 必须使用 http 或 https');
  return url.toString().replace(/\/$/, '');
}

export function createClient(options = {}) {
  const env = options.env || process.env;
  const baseUrl = normalizeBaseUrl(options.baseUrl || env.MINIMAP_URL || 'http://127.0.0.1:8765');
  const actor = String(options.actor || env.MINIMAP_ACTOR || 'codex-mcp').trim();
  if (!actor) throw new MinimapMcpError('AUTH_REQUIRED', 'MINIMAP_ACTOR 不能为空');
  const oidcToken = String(options.oidcToken || env.MINIMAP_OIDC_TOKEN || '');
  const oidcTokenFile = String(options.oidcTokenFile || env.MINIMAP_OIDC_TOKEN_FILE || '');
  const authMode = String(options.authMode || env.MINIMAP_CLIENT_AUTH_MODE || (env.MINIMAP_TRUSTED_HEADER_SECRET ? 'trusted-header' : (oidcToken || oidcTokenFile ? 'oidc' : 'local')));
  if (!['local', 'trusted-header', 'oidc'].includes(authMode)) throw new MinimapMcpError('AUTH_REQUIRED', 'MINIMAP_CLIENT_AUTH_MODE 必须是 local、trusted-header 或 oidc');
  const trustedSecret = String(options.trustedSecret || env.MINIMAP_TRUSTED_HEADER_SECRET || '');
  if (authMode === 'trusted-header' && Buffer.byteLength(trustedSecret, 'utf8') < 32) {
    throw new MinimapMcpError('AUTH_REQUIRED', 'trusted-header 客户端要求至少 32 字节的 MINIMAP_TRUSTED_HEADER_SECRET');
  }
  const trustedHeaders = {
    subject: String(options.trustedSubjectHeader || env.MINIMAP_TRUSTED_SUBJECT_HEADER || 'x-authenticated-subject').toLowerCase(),
    signature: String(options.trustedSignatureHeader || env.MINIMAP_TRUSTED_SIGNATURE_HEADER || 'x-authenticated-signature').toLowerCase(),
    timestamp: String(options.trustedTimestampHeader || env.MINIMAP_TRUSTED_TIMESTAMP_HEADER || 'x-authenticated-timestamp').toLowerCase(),
    nonce: String(options.trustedNonceHeader || env.MINIMAP_TRUSTED_NONCE_HEADER || 'x-authenticated-nonce').toLowerCase()
  };
  const timeoutMs = Number(options.timeoutMs || env.MINIMAP_TIMEOUT_MS || 10000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    throw new MinimapMcpError('INVALID_ARGUMENT', 'MINIMAP_TIMEOUT_MS 必须是 1000 到 120000 之间的整数');
  }
  const fetchImpl = options.fetchImpl || fetch;
  if (authMode === 'oidc' && !oidcToken && !oidcTokenFile) throw new MinimapMcpError('AUTH_REQUIRED', 'oidc 客户端要求 MINIMAP_OIDC_TOKEN 或 MINIMAP_OIDC_TOKEN_FILE');
  const authenticationHeaders = async () => {
    if (authMode === 'local') return { 'x-minimap-actor': actor };
    if (authMode === 'oidc') {
      const token = oidcTokenFile ? (await readFile(oidcTokenFile, 'utf8')).trim() : oidcToken;
      if (!token) throw new MinimapMcpError('AUTH_REQUIRED', 'OIDC token 文件为空');
      return { authorization: `Bearer ${token}` };
    }
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID();
    const signature = crypto.createHmac('sha256', trustedSecret).update(`${actor}\n${timestamp}\n${nonce}`, 'utf8').digest('hex');
    return {
      [trustedHeaders.subject]: actor,
      [trustedHeaders.timestamp]: timestamp,
      [trustedHeaders.nonce]: nonce,
      [trustedHeaders.signature]: signature
    };
  };

  return {
    baseUrl,
    actor,
    authMode,
    async requestJsonWithMeta(method, pathName, options = {}) {
      const url = new URL(`${baseUrl}${pathName}`);
      for (const [key, value] of Object.entries(options.query || {})) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            ...(await authenticationHeaders()),
            ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {})
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          signal: controller.signal
        });
        const raw = await response.text();
        let payload;
        try {
          payload = raw ? JSON.parse(raw) : {};
        } catch {
          throw new MinimapMcpError('INVALID_SERVER_RESPONSE', 'Minimap API 返回了无效 JSON', {
            status: response.status,
            details: { body: raw.slice(0, 500) }
          });
        }
        if (!response.ok) throw mapHttpError(pathName, response.status, payload);
        return { data: payload, status: response.status, headers: response.headers };
      } catch (error) {
        if (error instanceof MinimapMcpError) throw error;
        throw unavailableError(error);
      } finally {
        clearTimeout(timer);
      }
    },
    async requestJson(method, pathName, options = {}) {
      return (await this.requestJsonWithMeta(method, pathName, options)).data;
    },
    getJson(pathName, query = {}) {
      return this.requestJson('GET', pathName, { query });
    },
    postJson(pathName, bodyValue, options = {}) {
      return this.requestJson('POST', pathName, { ...options, body: bodyValue });
    },
    postJsonWithMeta(pathName, bodyValue, options = {}) {
      return this.requestJsonWithMeta('POST', pathName, { ...options, body: bodyValue });
    }
  };
}
