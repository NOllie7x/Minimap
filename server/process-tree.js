import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const TOKEN_PATTERN = /^[A-Za-z0-9_.:-]{16,128}$/;
const MAX_PROCESSES = 256;

function safeToken(value) {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    throw Object.assign(new Error('进程树所有权令牌无效'), {
      code:'INVALID_PROCESS_TREE_TOKEN', status:400
    });
  }
  return value;
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (!root) return null;
  const executable = path.join(
    root,'System32','WindowsPowerShell','v1.0','powershell.exe'
  );
  return existsSync(executable) ? executable : null;
}

function minimalEnvironment(token) {
  const root = process.env.SystemRoot || process.env.WINDIR;
  return {
    SystemRoot:root,
    WINDIR:root,
    PATH:path.join(root || '', 'System32'),
    TEMP:process.env.TEMP,
    TMP:process.env.TMP,
    MINIMAP_PROCESS_TREE_TOKEN:token
  };
}

async function invokePowerShell(script, token, timeoutMs) {
  const executable = powershellPath();
  if (!executable) {
    return { ok:false, code:'PROCESS_TREE_UNAVAILABLE', detail:'PowerShell unavailable' };
  }
  return await new Promise((resolve) => {
    const child = spawn(executable,[
      '-NoLogo','-NoProfile','-NonInteractive','-Command',script
    ],{
      shell:false,
      windowsHide:true,
      env:minimalEnvironment(token),
      stdio:['ignore','pipe','pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok:false, code:'PROCESS_TREE_TIMEOUT', detail:'PowerShell timed out' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const append = (current, chunk, limit) => {
      if (current.length >= limit) return current;
      return current + chunk.slice(0,limit - current.length);
    };
    child.stdout.on('data', chunk => {
      stdout = append(stdout,chunk,256 * 1024);
    });
    child.stderr.on('data', chunk => {
      stderr = append(stderr,chunk,16 * 1024);
    });
    child.once('error', error => finish({
      ok:false, code:'PROCESS_TREE_UNAVAILABLE', detail:error.message
    }));
    child.once('exit', code => {
      if (code !== 0) {
        finish({ ok:false, code:'PROCESS_TREE_QUERY_FAILED', detail:stderr.trim().slice(0,512) });
      } else finish({ ok:true, stdout });
    });
  });
}

const INSPECT_SCRIPT = `
$token = $env:MINIMAP_PROCESS_TREE_TOKEN
$items = @(Get-CimInstance Win32_Process -ErrorAction Stop |
  Where-Object {
    $_.CommandLine -and
    $_.CommandLine.IndexOf($token, [System.StringComparison]::Ordinal) -ge 0
  } |
  Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine)
$items | ConvertTo-Json -Compress -Depth 3
`;

function parseProcesses(result) {
  if (!result.ok) return result;
  const text = result.stdout.trim();
  if (!text) return { ok:true, processes:[] };
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { return { ok:false, code:'PROCESS_TREE_QUERY_FAILED', detail:'invalid JSON' }; }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length > MAX_PROCESSES) {
    return { ok:false, code:'PROCESS_TREE_LIMIT', detail:'matched process limit exceeded' };
  }
  return {
    ok:true,
    processes:list.map(item => ({
      pid:Number(item.ProcessId),
      parentPid:Number(item.ParentProcessId),
      creation:item.CreationDate ?? null,
      executable:item.ExecutablePath ?? null,
      commandLine:item.CommandLine ?? null
    })).filter(item => Number.isSafeInteger(item.pid) && item.pid > 0)
  };
}

export async function inspectOwnedProcesses(token, { timeoutMs = 8000 } = {}) {
  const safe = safeToken(token);
  if (process.platform !== 'win32') {
    return { ok:false, code:'PLATFORM_UNSUPPORTED', processes:[] };
  }
  return parseProcesses(await invokePowerShell(INSPECT_SCRIPT,safe,timeoutMs));
}

export function sameProcessIdentity(previous, current) {
  return Boolean(previous && current
    && Number.isSafeInteger(previous.pid) && previous.pid > 0
    && previous.pid === current.pid
    && typeof previous.creation === 'string' && previous.creation
    && previous.creation === current.creation
    && typeof previous.commandLine === 'string'
    && previous.commandLine === current.commandLine);
}

const STOP_SCRIPT = `
$ErrorActionPreference = 'Stop'
$token = $env:MINIMAP_PROCESS_TREE_TOKEN
$items = @(Get-CimInstance Win32_Process |
  Where-Object {
    $_.CommandLine -and
    $_.CommandLine.IndexOf($token, [System.StringComparison]::Ordinal) -ge 0
  })
foreach ($item in $items) {
  $current = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$item.ProcessId) -ErrorAction SilentlyContinue
  if ($current -and
      $current.ProcessId -eq $item.ProcessId -and
      $current.CommandLine -and
      $current.CommandLine.IndexOf($token, [System.StringComparison]::Ordinal) -ge 0 -and
      [string]$current.CreationDate -eq [string]$item.CreationDate) {
    Stop-Process -Id ([int]$item.ProcessId) -Force -ErrorAction SilentlyContinue
  }
}
`;

export async function terminateOwnedProcesses(token, {
  rootPid = null, waitMs = 5000, timeoutMs = 8000
} = {}) {
  const safe = safeToken(token);
  if (process.platform !== 'win32') {
    return {
      confirmed:false, reason:'PLATFORM_UNSUPPORTED', observed:[], remaining:[]
    };
  }
  const before = await inspectOwnedProcesses(safe,{ timeoutMs });
  if (!before.ok) {
    return {
      confirmed:false, reason:before.code, observed:[], remaining:[],
      detail:before.detail || null
    };
  }
  if (rootPid !== null) {
    const root = before.processes.find(process => process.pid === rootPid);
    if (!root && before.processes.length === 0) {
      return {
        confirmed:true, reason:'ALREADY_STOPPED', observed:[], remaining:[],
        identityVerified:true
      };
    }
    if (!root) {
      return {
        confirmed:false, reason:'ROOT_IDENTITY_NOT_FOUND',
        observed:before.processes, remaining:before.processes,
        identityVerified:false
      };
    }
  }
  const stop = await invokePowerShell(STOP_SCRIPT,safe,timeoutMs);
  if (!stop.ok) {
    return {
      confirmed:false, reason:stop.code, observed:before.processes,
      remaining:before.processes, detail:stop.detail || null
    };
  }
  const deadline = Date.now() + waitMs;
  let after = await inspectOwnedProcesses(safe,{ timeoutMs });
  while (after.ok && after.processes.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    after = await inspectOwnedProcesses(safe,{ timeoutMs });
  }
  if (!after.ok) {
    return {
      confirmed:false, reason:after.code, observed:before.processes,
      remaining:[], detail:after.detail || null
    };
  }
  return {
    confirmed:after.processes.length === 0,
    reason:after.processes.length === 0 ? 'CONFIRMED_STOPPED' : 'PROCESSES_REMAIN',
    observed:before.processes,
    remaining:after.processes,
    identityVerified:true
  };
}
