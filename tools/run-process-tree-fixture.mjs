import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const role = option('--role');
const token = option('--token');
const manifest = option('--manifest');
const keepMs = Number(option('--keep-ms') || 30000);
const script = path.resolve(process.argv[1]);

if (!role || !token || !manifest) process.exit(64);

function writeStatus(file, value) {
  writeFileSync(file,JSON.stringify({
    role,
    token,
    pid:process.pid,
    ...value
  }));
}

if (role === 'parent') {
  const child = spawn(process.execPath,[
    script,'--role','child','--token',token,'--manifest',manifest,
    '--keep-ms',String(keepMs)
  ],{ stdio:'ignore', windowsHide:true, env:process.env });
  writeStatus(`${manifest}.parent`,{ childPid:child.pid });
} else if (role === 'child') {
  const grandchild = spawn(process.execPath,[
    script,'--role','grandchild','--token',token,'--manifest',manifest,
    '--keep-ms',String(keepMs)
  ],{ stdio:'ignore', windowsHide:true, env:process.env });
  writeStatus(`${manifest}.child`,{ grandchildPid:grandchild.pid });
} else if (role === 'grandchild') {
  writeStatus(`${manifest}.grandchild`,{});
} else {
  process.exit(65);
}

setTimeout(() => process.exit(0),keepMs);
setInterval(() => {},1000);
