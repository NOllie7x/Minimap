import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';

function usableExecutable(candidate) {
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return false;
    if (process.platform !== 'win32') accessSync(candidate, constants.X_OK);
    return path.isAbsolute(candidate);
  } catch {
    return false;
  }
}

export function resolveTestGitExecutable() {
  const configured = process.env.MINIMAP_GIT_EXECUTABLE;
  if (configured) {
    const resolved = path.resolve(configured);
    if (!usableExecutable(resolved)) {
      throw new Error(`MINIMAP_GIT_EXECUTABLE is not a usable absolute file: ${resolved}`);
    }
    return resolved;
  }

  const names = process.platform === 'win32' ? ['git.exe', 'git.cmd'] : ['git'];
  const pathValue = process.env.PATH || process.env.Path || '';
  for (const rawDirectory of pathValue.split(path.delimiter)) {
    const directory = rawDirectory.trim().replace(/^"(.*)"$/, '$1');
    if (!directory || !path.isAbsolute(directory)) continue;
    for (const name of names) {
      const candidate = path.resolve(directory, name);
      if (usableExecutable(candidate)) return candidate;
    }
  }

  const fallbacks = process.platform === 'win32'
    ? [
        process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe'),
        process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd', 'git.exe'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')
      ]
    : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  const fallback = fallbacks.filter(Boolean)
    .map(candidate => path.resolve(candidate))
    .find(usableExecutable);
  if (fallback) return fallback;
  throw new Error('测试需要 PATH 中可用的受信 Git 绝对路径');
}
