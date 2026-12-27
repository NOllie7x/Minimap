import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmod, mkdir, readFile, rename, rm, stat, writeFile
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson, isJsonObject, isValidCredentialReference } from './mission-domain.js';
import { createRuntimeError } from './runtime-errors.js';

const SECRET_MAX_BYTES = 64 * 1024;
const ENVELOPE_MAX_BYTES = 256 * 1024;
const NAMESPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const REF_METADATA_FIELDS = ['projectId', 'provider', 'executorType', 'model', 'profileId', 'role',
  'scopeDigest', 'workerId', 'missionId'];
const requiredContextFields = ['projectId', 'provider', 'executorType', 'model', 'profileId', 'role', 'scopeDigest'];

function credentialError(code, message) {
  return createRuntimeError(code, message);
}

function validateMetadataValue(value, label, max = 256) {
  if (typeof value !== 'string' || !value || value.length > max || value.trim() !== value
      || !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw credentialError('CREDENTIAL_SCOPE_MISMATCH', `${label} 无效`);
  }
  return value;
}

export function credentialScopeDigest(permissionScope) {
  if (!isJsonObject(permissionScope)) throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '权限范围无效');
  return createHash('sha256').update(canonicalJson(permissionScope), 'utf8').digest('hex');
}

function normalizeBinding(input) {
  if (!isJsonObject(input)) throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '凭证绑定必须为对象');
  for (const key of Object.keys(input)) {
    if (!REF_METADATA_FIELDS.includes(key)) throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '凭证绑定包含未知字段');
  }
  const binding = {};
  for (const field of requiredContextFields) {
    binding[field] = field === 'scopeDigest'
      ? validateMetadataValue(input[field], field, 64)
      : validateMetadataValue(input[field], field);
  }
  if (!/^[a-f0-9]{64}$/.test(binding.scopeDigest)) {
    throw credentialError('CREDENTIAL_SCOPE_MISMATCH', 'scopeDigest 无效');
  }
  for (const field of ['workerId', 'missionId']) {
    if (input[field] !== undefined) binding[field] = validateMetadataValue(input[field], field);
  }
  return binding;
}

function bindingMatches(stored, context) {
  for (const field of requiredContextFields) {
    if (stored[field] !== context[field]) return false;
  }
  for (const field of ['workerId', 'missionId']) {
    if (stored[field] !== undefined && stored[field] !== context[field]) return false;
  }
  return true;
}

function validateRef(ref) {
  if (!isValidCredentialReference(ref) || !ref.startsWith('keychain:')) {
    throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '安全存储只接受 keychain: 开头的不透明凭证引用');
  }
  return ref;
}

function fileNameFor(namespace, ref) {
  return createHash('sha256').update(`${namespace}\0${ref}`, 'utf8').digest('hex') + '.cred';
}

function dpapiPowerShell() {
  if (process.platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!systemRoot) return null;
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(executable) ? executable : null;
}

const DPAPI_PROTECT = `
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($raw)
$out = [System.Security.Cryptography.ProtectedData]::Protect(
  $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($out))
`;

const DPAPI_UNPROTECT = `
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($raw)
$out = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($out))
`;

function encodedPowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function createDpapiBackend() {
  const executable = dpapiPowerShell();
  function transform(script, input, bytes) {
    if (!executable) {
      throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE', '当前平台没有可用的 Windows DPAPI 后端');
    }
    const payload = Buffer.from(input).toString('base64');
    const result = spawnSync(executable, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedPowerShell(script)
    ], {
      input: payload,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 10000,
      maxBuffer: ENVELOPE_MAX_BYTES * 2,
      env: { SystemRoot: process.env.SystemRoot || process.env.WINDIR }
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
      throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE', 'Windows DPAPI 调用失败');
    }
    const output = result.stdout.trim();
    if (!output || output.length > ENVELOPE_MAX_BYTES * 2 || !/^[A-Za-z0-9+/]+=*$/.test(output)) {
      throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE', 'Windows DPAPI 返回格式无效');
    }
    const decoded = Buffer.from(output, 'base64');
    if (decoded.length > bytes) throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE', '加密载荷超过上限');
    return decoded;
  }
  return Object.freeze({
    name: 'windows-dpapi-current-user',
    available: () => Boolean(executable),
    protect: plaintext => transform(DPAPI_PROTECT, plaintext, ENVELOPE_MAX_BYTES),
    unprotect: ciphertext => transform(DPAPI_UNPROTECT, ciphertext, ENVELOPE_MAX_BYTES)
  });
}

export function createCredentialStore({
  directory, namespace = 'production', backend = createDpapiBackend()
}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('Credential store directory 必须是绝对路径');
  }
  if (!NAMESPACE_PATTERN.test(namespace)) throw new Error('Credential store namespace 无效');
  if (!backend || typeof backend.protect !== 'function' || typeof backend.unprotect !== 'function') {
    throw new Error('Credential backend 无效');
  }
  const root = path.resolve(directory);

  function storeFile(ref) {
    return path.join(root, fileNameFor(namespace, ref));
  }

  function assertAvailable() {
    if (typeof backend.available === 'function' && !backend.available()) {
      throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE', '安全凭证后端不可用；不会回退到明文');
    }
  }

  async function readEnvelope(refInput) {
    const ref = validateRef(refInput);
    assertAvailable();
    let raw;
    try {
      if ((await stat(storeFile(ref))).size > ENVELOPE_MAX_BYTES) throw new Error('oversize');
      raw = await readFile(storeFile(ref), 'utf8');
    } catch {
      throw credentialError('CREDENTIAL_UNAVAILABLE', '指定的不透明凭证引用不可用');
    }
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw credentialError('CREDENTIAL_UNAVAILABLE', '安全凭证记录格式无效');
    }
    if (!isJsonObject(envelope) || envelope.version !== 1 || envelope.namespace !== namespace
        || envelope.ref !== ref || typeof envelope.ciphertext !== 'string'
        || !/^[A-Za-z0-9+/]+=*$/.test(envelope.ciphertext)) {
      throw credentialError('CREDENTIAL_UNAVAILABLE', '安全凭证记录完整性校验失败');
    }
    return envelope;
  }

  async function put({ ref: refInput, secret, binding: bindingInput }) {
    const ref = validateRef(refInput);
    assertAvailable();
    if (typeof secret !== 'string' || !secret || Buffer.byteLength(secret, 'utf8') > SECRET_MAX_BYTES
        || !secret.isWellFormed()) {
      throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '凭证内容超出限制');
    }
    const binding = normalizeBinding(bindingInput);
    const createdAt = new Date().toISOString();
    const inner = { version: 1, namespace, ref, binding, secret, createdAt };
    const plaintext = Buffer.from(canonicalJson(inner), 'utf8');
    let ciphertext;
    try {
      ciphertext = backend.protect(plaintext);
    } finally {
      plaintext.fill(0);
    }
    if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0 || ciphertext.length > ENVELOPE_MAX_BYTES) {
      throw credentialError('CREDENTIAL_BACKEND_UNAVAILABLE', '安全凭证后端返回了无效密文');
    }
    const envelope = {
      version: 1,
      namespace,
      ref,
      binding,
      ciphertext: ciphertext.toString('base64'),
      createdAt
    };
    await mkdir(root, { recursive: true });
    const target = storeFile(ref);
    const temporary = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, canonicalJson(envelope), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await chmod(temporary, 0o600).catch(() => {});
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
      ciphertext.fill(0);
      inner.secret = '';
    }
    return { ref, backend: backend.name || 'custom', createdAt };
  }

  async function inspectBinding({ ref, context }) {
    const envelope = await readEnvelope(ref);
    const normalized = normalizeBinding(context);
    if (!bindingMatches(envelope.binding, normalized)) {
      throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '凭证绑定与当前项目、Provider、执行身份或权限范围不一致');
    }
    return {
      ref: envelope.ref,
      backend: backend.name || 'custom',
      createdAt: envelope.createdAt,
      binding: structuredClone(envelope.binding)
    };
  }

  // Resolve only at the execution boundary. The returned string must never be
  // persisted, logged, placed in argv, or copied into an event/error object.
  async function resolve({ ref, context }) {
    const envelope = await readEnvelope(ref);
    const normalized = normalizeBinding(context);
    if (!bindingMatches(envelope.binding, normalized)) {
      throw credentialError('CREDENTIAL_SCOPE_MISMATCH', '凭证不能用于当前执行身份或权限范围');
    }
    let plaintext;
    let inner;
    try {
      plaintext = backend.unprotect(Buffer.from(envelope.ciphertext, 'base64'));
      inner = JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw credentialError('CREDENTIAL_UNAVAILABLE', '安全凭证无法解密或已失效');
    } finally {
      plaintext?.fill?.(0);
    }
    if (!isJsonObject(inner) || inner.version !== 1 || inner.namespace !== namespace
        || inner.ref !== envelope.ref || typeof inner.secret !== 'string'
        || canonicalJson(inner.binding) !== canonicalJson(envelope.binding)
        || !bindingMatches(inner.binding, normalized)) {
      throw credentialError('CREDENTIAL_UNAVAILABLE', '安全凭证绑定完整性校验失败');
    }
    const secret = inner.secret;
    inner.secret = '';
    return secret;
  }

  async function remove(ref) {
    const validated = validateRef(ref);
    await rm(storeFile(validated), { force: true });
  }

  async function clear() {
    await rm(root, { recursive: true, force: true });
  }

  return {
    backendName: backend.name || 'custom',
    available: () => !backend.available || backend.available(),
    put, inspectBinding, resolve, remove, clear
  };
}
