import { createRuntimeMatrix } from './runtime-capabilities.js';
import { buildAgentProfileSnapshot, canonicalJson } from './mission-domain.js';

// Reviewed inputs, independent of user-editable Agent Profiles. The DeepSeek
// version is a dated documentation snapshot, not a provider release number.
const reference = url => ({ url, status: 'supported', at: '2026-12-26T00:00:00.000Z' });
const exec = reference('https://developers.openai.com/codex/noninteractive/');
const mcp = reference('https://developers.openai.com/codex/mcp/');
const chat = reference('https://api-docs.deepseek.com/api/create-chat-completion/');
const probe = (check, level = 'interface') => ({
  check, level, status: 'supported', at: '2026-12-26T14:48:41.418Z'
});
const probe180 = (check, level = 'interface') => ({
  check, level, status: 'supported', at: '2026-12-27T03:31:14.265Z'
});

export const runtimeMatrix = createRuntimeMatrix([
  {
    identity: { provider: 'openai', executorType: 'cli', runtime: 'codex',
      version: '0.180.0-alpha.5.1', platform: 'win32' },
    claims: {
      native_subagents: { documentation: reference('https://developers.openai.com/codex/subagents/'),
        probe: probe('exec-subagents') },
      event_stream: { documentation: exec, probe: probe('exec-json') },
      supports_resume: { documentation: exec, probe: probe('exec-resume') },
      permission_config: { documentation: reference('https://developers.openai.com/codex/cli/reference/'),
        probe: probe('exec-sandbox-options') },
      supports_mcp: { documentation: mcp },
      mcp_config: { documentation: mcp, probe: probe('mcp-stdio-roundtrip', 'behavior') }
    }
  },
  {
    // Added after verifying the official npm native binary at 0.180.0 on
    // win32 and running the same bounded offline probe on 2026-12-27. The
    // historical prerelease row above is intentionally preserved unchanged.
    identity: { provider: 'openai', executorType: 'cli', runtime: 'codex',
      version: '0.180.0', platform: 'win32' },
    claims: {
      native_subagents: { documentation: reference('https://developers.openai.com/codex/subagents/'),
        probe: probe180('exec-subagents') },
      event_stream: { documentation: exec, probe: probe180('exec-json') },
      supports_resume: { documentation: exec, probe: probe180('exec-resume') },
      permission_config: { documentation: reference('https://developers.openai.com/codex/cli/reference/'),
        probe: probe180('exec-sandbox-options') },
      supports_mcp: { documentation: mcp },
      mcp_config: { documentation: mcp, probe: probe180('mcp-stdio-roundtrip', 'behavior') }
    }
  },
  {
    identity: { provider: 'deepseek', executorType: 'api', runtime: 'chat-completions',
      version: 'docs-2026-12-26' },
    claims: {
      supports_function_tools: { documentation: chat },
      streaming: { documentation: chat },
      usage_reporting: { documentation: chat },
      rate_limit: { documentation: reference('https://api-docs.deepseek.com/quick_start/rate_limit/') }
    }
  }
]);

// Recheck under the Run creation write lock. A catalog upgrade must never
// silently reinterpret a saved Profile or rewrite a previous Run.
export function snapshotForRun(profile, matrix = runtimeMatrix) {
  try {
    const bound = matrix.bind(profile);
    if (bound === profile.capabilities || canonicalJson(bound) === canonicalJson(profile.capabilities)) {
      return buildAgentProfileSnapshot(profile);
    }
  } catch (error) {
    if (error.code !== 'INVALID_RUNTIME_CAPABILITY') throw error;
  }
  throw Object.assign(new Error('请先更新 Profile 的 Runtime 绑定'), {
    status: 409, code: 'RUNTIME_BINDING_REQUIRED'
  });
}
