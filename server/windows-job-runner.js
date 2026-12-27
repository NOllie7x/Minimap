import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const RUNNER_SOURCE = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class MinimapJobRunner {
  const uint KILL_ON_JOB_CLOSE = 0x2000;
  const int JobObjectBasicAccountingInformation = 1;
  const int JobObjectExtendedLimitInformation = 9;
  const int StartfUseStdHandles = 0x100;
  const int CreateSuspended = 0x4;
  const uint CreateNoWindow = 0x08000000;
  const uint Infinite = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(
    IntPtr job,int infoClass,ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info,uint length);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool QueryInformationJobObject(
    IntPtr job,int infoClass,out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info,
    uint length,out uint returned);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool TerminateJobObject(IntPtr job,uint exitCode);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcessW(
    string application,StringBuilder commandLine,IntPtr processAttributes,IntPtr threadAttributes,
    bool inheritHandles,uint creationFlags,IntPtr environment,string currentDirectory,
    ref STARTUPINFO startup,out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetExitCodeProcess(IntPtr process,out uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool TerminateProcess(IntPtr process,uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr GetStdHandle(int standardHandle);

  static string Quote(string value) {
    if (value.Length > 0 && value.IndexOfAny(new char[] {' ','\t','\n','\v','"'}) < 0) {
      return value;
    }
    StringBuilder output = new StringBuilder("\"");
    int slashes = 0;
    foreach (char item in value) {
      if (item == '\\') { slashes++; continue; }
      if (item == '"') {
        output.Append('\\',slashes * 2 + 1);
        output.Append('"');
        slashes = 0;
        continue;
      }
      if (slashes > 0) { output.Append('\\',slashes); slashes = 0; }
      output.Append(item);
    }
    if (slashes > 0) output.Append('\\',slashes * 2);
    output.Append('"');
    return output.ToString();
  }

  static string[] ReadTarget(string configFile) {
    using (BinaryReader reader = new BinaryReader(File.OpenRead(configFile),Encoding.UTF8)) {
      int count = reader.ReadInt32();
      if (count < 1 || count > 1025) throw new InvalidDataException("args");
      string[] items = new string[count];
      for (int index = 0; index < count; index++) {
        int length = reader.ReadInt32();
        if (length < 0 || length > 2048 * 4) throw new InvalidDataException("arg");
        byte[] bytes = reader.ReadBytes(length);
        if (bytes.Length != length) throw new InvalidDataException("arg");
        items[index] = Encoding.UTF8.GetString(bytes);
      }
      return items;
    }
  }

  static bool WaitForZeroProcesses(IntPtr job,int timeoutMs) {
    Stopwatch watch = Stopwatch.StartNew();
    while (watch.ElapsedMilliseconds <= timeoutMs) {
      JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
      uint returned;
      if (!QueryInformationJobObject(job,JobObjectBasicAccountingInformation,
          out accounting,(uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)),
          out returned)) {
        return false;
      }
      if (accounting.ActiveProcesses == 0) return true;
      Thread.Sleep(10);
    }
    return false;
  }

  static void WriteResult(string file,string value) {
    try { File.WriteAllText(file,value,new UTF8Encoding(false)); } catch {}
  }

  static int Main(string[] args) {
    if (args.Length != 4) return 0x4D49;
    string configFile = args[0];
    string pidFile = args[1];
    string cancelFile = args[2];
    string resultFile = args[3];
    IntPtr job = IntPtr.Zero;
    IntPtr process = IntPtr.Zero;
    IntPtr thread = IntPtr.Zero;
    try {
      string[] target = ReadTarget(configFile);
      job = CreateJobObjectW(IntPtr.Zero,null);
      if (job == IntPtr.Zero) throw new InvalidOperationException("job");
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits =
        new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE;
      if (!SetInformationJobObject(job,JobObjectExtendedLimitInformation,
          ref limits,(uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) {
        throw new InvalidOperationException("limits");
      }
      StringBuilder command = new StringBuilder();
      for (int index = 0; index < target.Length; index++) {
        if (index > 0) command.Append(' ');
        command.Append(Quote(target[index]));
      }
      STARTUPINFO startup = new STARTUPINFO();
      startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      startup.dwFlags = StartfUseStdHandles;
      startup.hStdInput = GetStdHandle(-10);
      startup.hStdOutput = GetStdHandle(-11);
      startup.hStdError = GetStdHandle(-12);
      PROCESS_INFORMATION created;
      if (!CreateProcessW(target[0],command,IntPtr.Zero,IntPtr.Zero,true,
          CreateSuspended | CreateNoWindow,IntPtr.Zero,null,ref startup,out created)) {
        WriteResult(resultFile,"spawn-error:" + Marshal.GetLastWin32Error().ToString());
        return 0x4D49;
      }
      process = created.hProcess;
      thread = created.hThread;
      if (!AssignProcessToJobObject(job,process)) {
        TerminateProcess(process,1);
        WriteResult(resultFile,"assign-error:" + Marshal.GetLastWin32Error().ToString());
        return 0x4D49;
      }
      File.WriteAllText(pidFile,created.dwProcessId.ToString(),new UTF8Encoding(false));
      if (ResumeThread(thread) == Infinite) {
        TerminateJobObject(job,1);
        WriteResult(resultFile,"resume-error:" + Marshal.GetLastWin32Error().ToString());
        return 0x4D49;
      }
      CloseHandle(thread);
      thread = IntPtr.Zero;
      while (true) {
        if (File.Exists(cancelFile)) {
          bool terminated = TerminateJobObject(job,0x4D4A);
          bool clear = WaitForZeroProcesses(job,2000);
          if (terminated && clear) {
            WriteResult(resultFile,"stopped-confirmed");
            return 0x4D4A;
          }
          WriteResult(resultFile,"stop-unconfirmed");
          return 0x4D4B;
        }
        uint wait = WaitForSingleObject(process,10);
        if (wait == 0) break;
        if (wait == Infinite) {
          WriteResult(resultFile,"wait-error:" + Marshal.GetLastWin32Error().ToString());
          return 0x4D4B;
        }
      }
      uint exitCode;
      if (!GetExitCodeProcess(process,out exitCode)) {
        WriteResult(resultFile,"exit-error:" + Marshal.GetLastWin32Error().ToString());
        return 0x4D4B;
      }
      bool empty = WaitForZeroProcesses(job,100);
      if (!empty) {
        TerminateJobObject(job,exitCode);
        empty = WaitForZeroProcesses(job,2000);
      }
      if (!empty) {
        WriteResult(resultFile,"exit-unconfirmed");
        return 0x4D4B;
      }
      WriteResult(resultFile,"exited-confirmed");
      return unchecked((int)exitCode);
    } catch (Exception) {
      WriteResult(resultFile,"runner-error:" + Marshal.GetLastWin32Error().ToString());
      return 0x4D49;
    } finally {
      if (thread != IntPtr.Zero) CloseHandle(thread);
      if (process != IntPtr.Zero) CloseHandle(process);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
}
`;

let runnerPath = null;
let runnerDirectory = null;
let runnerError = null;

function compileRunner() {
  if (runnerPath) return runnerPath;
  if (runnerError) throw runnerError;
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const candidates = [
    systemRoot && path.join(systemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
    systemRoot && path.join(systemRoot,'Microsoft.NET','Framework','v4.0.30319','csc.exe')
  ].filter(Boolean);
  const compiler = candidates.find(candidate => existsSync(candidate));
  if (!compiler) {
    runnerError = Object.assign(new Error('Windows Job Object runner compiler unavailable'), {
      code:'WINDOWS_JOB_BOUNDARY_UNAVAILABLE'
    });
    throw runnerError;
  }
  runnerDirectory = mkdtempSync(path.join(tmpdir(),'minimap-job-runner-'));
  const sourcePath = path.join(runnerDirectory,'MinimapJobRunner.cs');
  const outputPath = path.join(runnerDirectory,'MinimapJobRunner.exe');
  writeFileSync(sourcePath,RUNNER_SOURCE,'utf8');
  const result = spawnSync(compiler,[
    '/nologo','/target:exe',`/out:${outputPath}`,sourcePath
  ],{
    env:{
      SystemRoot:systemRoot,
      WINDIR:systemRoot,
      TEMP:runnerDirectory,
      TMP:runnerDirectory,
      PATH:path.join(systemRoot,'System32')
    },
    shell:false,
    windowsHide:true,
    encoding:'utf8',
    timeout:30000
  });
  if (result.error || result.status !== 0 || !existsSync(outputPath)) {
    try { rmSync(runnerDirectory,{ recursive:true,force:true }); }
    catch { /* best-effort temp cleanup */ }
    runnerError = Object.assign(new Error('Windows Job Object runner build failed'), {
      code:'WINDOWS_JOB_BOUNDARY_UNAVAILABLE'
    });
    throw runnerError;
  }
  runnerPath = outputPath;
  process.once('exit',() => {
    try { rmSync(runnerDirectory,{ recursive:true,force:true }); } catch { /* OS cleanup */ }
  });
  return runnerPath;
}

function writeBinaryArguments(file,items) {
  const parts = [Buffer.alloc(4)];
  parts[0].writeInt32LE(items.length);
  for (const item of items) {
    const bytes = Buffer.from(item,'utf8');
    const size = Buffer.alloc(4);
    size.writeInt32LE(bytes.length);
    parts.push(size,bytes);
  }
  writeFileSync(file,Buffer.concat(parts));
}

function readResult(file) {
  try { return readFileSync(file,'utf8').trim(); }
  catch { return null; }
}

function positivePid(file) {
  try {
    const value = Number(readFileSync(file,'utf8').trim());
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export async function spawnWindowsJobProcess({
  executable,args = [],env,cwd,directory,startupTimeoutMs = 5000
}) {
  const helper = compileRunner();
  const configFile = path.join(directory,'job-arguments.bin');
  const pidFile = path.join(directory,'job-pid.txt');
  const cancelFile = path.join(directory,'job-cancel.txt');
  const resultFile = path.join(directory,'job-result.txt');
  writeBinaryArguments(configFile,[executable,...args]);
  const child = spawn(helper,[configFile,pidFile,cancelFile,resultFile],{
    cwd,
    env,
    shell:false,
    windowsHide:true,
    stdio:['pipe','pipe','pipe']
  });
  let exitInfo = null;
  const exited = new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      exitInfo = value;
      resolve(value);
    };
    child.once('error',error => finish({ code:null,signal:null,error }));
    child.once('exit',(code,signal) => finish({ code,signal,error:null }));
  });
  const deadline = Date.now() + startupTimeoutMs;
  let targetPid = null;
  while (targetPid === null) {
    targetPid = positivePid(pidFile);
    if (targetPid !== null) break;
    if (exitInfo) {
      const detail = readResult(resultFile) || 'runner-exited';
      throw Object.assign(new Error(`Windows Job runner failed before target spawn: ${detail}`), {
        code:'RUNTIME_CRASHED'
      });
    }
    if (Date.now() >= deadline) {
      writeFileSync(cancelFile,'stop','utf8');
      try { child.kill(); } catch { /* exit promise remains observable */ }
      await Promise.race([exited,new Promise(resolve => setTimeout(resolve,500))]);
      throw Object.assign(new Error('Windows Job runner startup timed out'), {
        code:'START_CONFIRMATION_FAILED'
      });
    }
    await new Promise(resolve => setTimeout(resolve,10));
  }
  let stopPromise = null;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try { writeFileSync(cancelFile,'stop','utf8'); } catch { /* verify below */ }
      const settled = await Promise.race([
        exited.then(value => ({ kind:'exited',value })),
        new Promise(resolve => setTimeout(() => resolve({ kind:'timeout' }),3500))
      ]);
      if (settled.kind === 'timeout') {
        try { child.kill(); } catch { /* Job close is still the OS fallback */ }
        await Promise.race([exited,new Promise(resolve => setTimeout(resolve,1000))]);
      }
      const result = readResult(resultFile);
      return {
        confirmed:settled.kind === 'exited'
          && ['stopped-confirmed','exited-confirmed'].includes(result),
        naturalExit:settled.kind === 'exited' && result === 'exited-confirmed',
        result:result || null,
        timedOut:settled.kind === 'timeout'
      };
    })();
    return stopPromise;
  };
  return {
    child,
    pid:targetPid,
    exited,
    stop,
    result:() => readResult(resultFile),
    files:{ pidFile,cancelFile,resultFile }
  };
}
