import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseWorktreeList } from './git-runtime.js';
import { createRuntimeError } from './runtime-errors.js';

const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function uncertain(reason) {
  throw createRuntimeError('WORKTREE_IDENTITY_MISMATCH',
    '无法证明受管分支的直接引用、归属或占用状态', { details: { reason } });
}

// Never follow a worktree's pointer into an arbitrary user directory. All
// paths below are relative to the previously authenticated Git common-dir.
async function metadata(root, relative, directory = false) {
  let file = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || /[\\:\0]/.test(part)) {
      uncertain('INVALID_GIT_PATH');
    }
    file = path.join(file, part);
    let info;
    try {
      info = await lstat(file, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      uncertain('GIT_METADATA_UNREADABLE');
    }
    const last = index === parts.length - 1;
    if (info.isSymbolicLink() || ((directory || !last)
      ? !info.isDirectory() : !info.isFile())) uncertain('UNSAFE_GIT_METADATA');
    if (last) return { file, info };
  }
}

function identity(info) {
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}

async function checkCommonDirectory(binding) {
  const info = await lstat(binding.gitCommonDir, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()
      || identity(info) !== identity(binding.gitCommonIdentity)) {
    uncertain('COMMON_DIR_CHANGED');
  }
}

async function contents(entry, limit = 8192) {
  const handle = await open(entry.file, 'r');
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || identity(info) !== identity(entry.info)
        || info.size > BigInt(limit)) uncertain('GIT_METADATA_CHANGED');
    const buffer = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== Number(info.size)) uncertain('GIT_METADATA_CHANGED');
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// A dangling symref is still a ref. For loose refs check the object stored
// under the name, without following it. For packed/other stores ask Git.
export async function observeBranch(git, binding, branch) {
  await checkCommonDirectory(binding);
  const ref = 'refs/heads/' + branch;
  const loose = await metadata(binding.gitCommonDir, ref);
  if (loose) {
    const oid = (await contents(loose)).toString('utf8').trimEnd();
    if (!OID.test(oid)) uncertain('NOT_DIRECT_BRANCH');
    return { exists: true, oid, loose };
  }
  const opts = { cwd: binding.repositoryRealPath, allowNonZero: true };
  const symbolic = await git.run(['symbolic-ref', '--quiet', '--no-recurse', ref], opts);
  if (symbolic.exitCode !== 1 || symbolic.truncated || symbolic.timedOut
      || symbolic.stderr.length) uncertain('NOT_DIRECT_BRANCH');
  const present = await git.run(['show-ref', '--verify', '--quiet', ref], opts);
  if (present.exitCode === 1 && !present.stderr.length && !present.truncated
      && !present.timedOut) return { exists: false, oid: null, loose: null };
  if (!present.ok) uncertain('UNREADABLE_BRANCH');
  const current = await git.run(['show-ref', '--verify', '--hash', ref], opts);
  const oid = current.stdout.toString('utf8').trim();
  if (!current.ok || !OID.test(oid)) uncertain('UNREADABLE_BRANCH');
  return { exists: true, oid, loose: null };
}

// The branch log survives pack-refs. Bind both its file identity and its
// complete bytes, never a human-readable reflog message or an OID alone.
export async function branchContinuity(binding, branch, observed) {
  if (!observed.exists) uncertain('BRANCH_MISSING');
  await checkCommonDirectory(binding);
  const ref = 'refs/heads/' + branch;
  const log = await metadata(binding.gitCommonDir, 'logs/' + ref);
  const entry = log || observed.loose;
  if (!entry || !entry.info.ino || !entry.info.size) uncertain('NO_BRANCH_PROOF');
  const bytes = await contents(entry, 8 * 1024 * 1024);
  return createHash('sha256').update(JSON.stringify([
    ref, observed.oid, log ? 'log' : 'loose', identity(entry.info)
  ])).update(bytes).digest('hex');
}

// During rebase and bisect the worktree can be detached but Git still
// reserves the original branch. --update-refs can reserve more than one.
async function reservations(common, count) {
  const linked = await metadata(common, 'worktrees', true);
  const ids = linked ? await readdir(linked.file) : [];
  if (ids.length + 1 !== count) uncertain('INCOMPLETE_WORKTREE_LIST');
  const result = new Set();
  for (const id of [null, ...ids]) {
    const admin = id === null ? common
      : (await metadata(common, 'worktrees/' + id, true))?.file;
    if (!admin) uncertain('WORKTREE_ADMIN_MISSING');
    const names = await readdir(admin);
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      if (!names.includes(dir)) continue;
      const name = await metadata(admin, dir + '/head-name');
      if (!name) uncertain('INCOMPLETE_REBASE');
      const ref = (await contents(name)).toString('utf8').trimEnd();
      if (ref.startsWith('refs/')) result.add(ref);
      else if (ref !== 'detached HEAD') uncertain('INVALID_REBASE_HEAD');
      const updates = await metadata(admin, dir + '/update-refs');
      if (updates) {
        const lines = (await contents(updates, 1024 * 1024)).toString('utf8').trimEnd();
        if (lines) {
          const values = lines.split(/\r?\n/);
          for (let i = 0; i < values.length; i += 3) {
            if (!values[i].startsWith('refs/') || !OID.test(values[i + 1])
                || !OID.test(values[i + 2])) uncertain('INVALID_REBASE_UPDATES');
            result.add(values[i]);
          }
        }
      }
    }
    if (names.includes('BISECT_START')) {
      const start = await metadata(admin, 'BISECT_START');
      if (!start) uncertain('INCOMPLETE_BISECT');
      const name = (await contents(start)).toString('utf8').trimEnd();
      if (!name) uncertain('INVALID_BISECT_HEAD');
      result.add(name.startsWith('refs/') ? name : 'refs/heads/' + name);
    }
  }
  return result;
}

// ownerPath is the one permitted checkout. A physical deletion permits none.
export async function assertBranchOwnership({
  git, binding, branch, expectedHead, ownerPath, samePath
}) {
  const branchRef = 'refs/heads/' + branch;
  const listed = await git.run(['worktree', 'list', '--porcelain', '-z'], {
    cwd: binding.repositoryRealPath
  });
  const raw = listed.stdout.toString('utf8');
  if (!listed.ok || listed.truncated || listed.stderr.length
      || !raw.endsWith('\0\0') || raw.includes('\ufffd')) {
    uncertain('INCOMPLETE_WORKTREE_LIST');
  }
  const blocks = raw.slice(0, -2).split('\0\0');
  for (const block of blocks) {
    const fields = block.split('\0');
    if (!fields[0].startsWith('worktree ')
        || fields.filter(field => field.startsWith('HEAD ')).length !== 1
        || fields.filter(field => field.startsWith('branch ') || field === 'detached').length !== 1) {
      uncertain('INVALID_WORKTREE_LIST');
    }
  }
  const records = parseWorktreeList(listed.stdout);
  if (!records.length || records.length !== blocks.length
      || records.some(item => item.bare || !path.isAbsolute(item.worktree)
        || !OID.test(item.head) || Boolean(item.branchRef) === item.detached)
      || !samePath(records[0].worktree, binding.repositoryRealPath)) {
    uncertain('INVALID_WORKTREE_LIST');
  }
  if (ownerPath) {
    const owners = records.filter(item => samePath(item.worktree, ownerPath));
    if (owners.length !== 1 || owners[0].branchRef !== branchRef
        || owners[0].head !== expectedHead) uncertain('WORKTREE_OWNER_MISMATCH');
  }
  const observed = await observeBranch(git, binding, branch);
  if (!observed.exists || observed.oid !== expectedHead) uncertain('BRANCH_CHANGED');
  const candidates = await reservations(binding.gitCommonDir, records.length);
  for (const item of records) {
    if (item.branchRef && !(ownerPath && samePath(item.worktree, ownerPath))) {
      candidates.add(item.branchRef);
    }
  }
  let occupants = 0;
  for (const ref of candidates) {
    if (ref === branchRef) {
      occupants++;
      continue;
    }
    if (!ref.startsWith('refs/') || ref.includes('\ufffd')) uncertain('INVALID_WORKTREE_BRANCH');
    const other = await metadata(binding.gitCommonDir, ref);
    // Compare the actual files, including case and short-path aliases.
    // A distinct loose ref with the same object is not a conflict.
    if ((other && observed.loose && identity(other.info) === identity(observed.loose.info))
        || ((!other || !observed.loose) && ref.toLowerCase() === branchRef.toLowerCase())) {
      occupants++;
    }
  }
  if (occupants) {
    throw createRuntimeError(ownerPath
      ? 'WORKTREE_IDENTITY_MISMATCH' : 'WORKTREE_CLEANUP_UNAVAILABLE',
    '目标 branch 正被主工作区、其他工作树或 Git 操作占用', {
      details: {
        reason: 'BRANCH_CHECKED_OUT', branchRef,
        ...(ownerPath ? { otherOccupantCount: occupants } : { occupantCount: occupants })
      }
    });
  }
  return observed;
}
