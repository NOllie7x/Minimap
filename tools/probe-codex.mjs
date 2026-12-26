import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Explicit operator command only. Neither the service nor a Profile can start
// this probe. Never return raw output, an executable path or user configuration.
export function probeCodex(executable, spawn = spawnSync) {
  if (typeof executable !== 'string' || !isAbsolute(executable)) {
    throw new Error('请指定可信 Codex CLI 可执行文件的绝对路径');
  }
  const home = mkdtempSync(join(tmpdir(), 'minimap-probe-'));
  try {
    const env = { CODEX_HOME: home, HOME: home, USERPROFILE: home, TMP: home, TEMP: home,
      TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home };
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
    function run(...args) {
      const result = spawn(executable, args, { cwd: home, env, encoding: 'utf8', windowsHide: true,
        shell: false, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      return result.error || result.signal ? null : result;
    }
    const info = run('--version');
    const version = info?.status === 0 && /^codex-cli (\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.exec(info.stdout.trim())?.[1];
    if (!version) throw new Error('无法确认 Codex CLI 版本，未生成能力证据');
    const help = run('exec', '--help');
    function option(flag) {
      return help?.status === 0 && help.stdout.split(/\r?\n/).some(line => line.trim().split(/\s+/).includes(flag)) &&
        run('exec', flag, '--help')?.status === 0;
    }
    const bad = run('exec', '--sandbox', 'invalid', '--help');
    const sandbox = run('exec', '--sandbox', 'read-only', '--help')?.status === 0 &&
      bad?.status === 2 && bad.stderr.includes('--sandbox') && bad.stderr.includes('invalid');
    const resume = run('exec', 'resume', '--last', '--help');
    const name = 'minimap-probe';
    const command = 'minimap-probe-placeholder';
    function list() {
      const result = run('mcp', 'list', '--json');
      if (result?.status !== 0) return null;
      try {
        const items = JSON.parse(result.stdout);
        return Array.isArray(items) ? items : null;
      } catch { return null; }
    }
    const mcp = list()?.length === 0 && run('mcp', 'add', name, '--', command)?.status === 0 &&
      list()?.some(item => item?.name === name && item.enabled === true &&
        item.transport?.type === 'stdio' && item.transport.command === command) &&
      run('mcp', 'remove', name)?.status === 0 && list()?.length === 0;
    const checks = {
      'exec-json': option('--json') && /JSONL/i.test(help.stdout),
      'exec-resume': resume?.status === 0 && /codex exec resume/.test(resume.stdout),
      'exec-subagents': option('--subagents') && option('--no-subagents'),
      'exec-sandbox-options': sandbox,
      'mcp-stdio-roundtrip': mcp
    };
    return { provider: 'openai', executorType: 'cli', runtime: 'codex', version,
      platform: process.platform, at: new Date().toISOString(),
      checks: Object.fromEntries(Object.entries(checks).map(([key, ok]) => [key, {
        level: key === 'mcp-stdio-roundtrip' ? 'behavior' : 'interface',
        outcome: ok ? 'observed' : 'inconclusive'
      }])) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
