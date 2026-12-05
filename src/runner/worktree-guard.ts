import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** Runs a process and resolves with its stdout; rejects on a non-zero exit. */
export type RunProcess = (file: string, args: string[]) => Promise<string>;

/** Where Sandcastle puts the worktree of `branch`: the branch name with `/` turned into `-`. */
export const sandcastleWorktreePath = (repoPath: string, branch: string): string =>
  join(repoPath, '.sandcastle', 'worktrees', branch.replaceAll('/', '-'));

const real = (path: string): Promise<string | undefined> => realpath(path).catch(() => undefined);

export interface ListedWorktree {
  path: string;
  locked: boolean;
}

/** Parses `git worktree list --porcelain`. An entry git cannot read is not listed at all. */
export const parseWorktreeList = (porcelain: string): ListedWorktree[] =>
  porcelain
    .split(/\n\n+/)
    .map((block) => block.split('\n'))
    .flatMap((lines) => {
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      if (path === undefined) return [];
      return [
        { path, locked: lines.some((line) => line === 'locked' || line.startsWith('locked ')) },
      ];
    });

/**
 * Locks a Run's worktree so `git worktree prune` never deletes its admin entry. A Run's sandbox
 * mounts the repository's whole `.git`, and inside it every other worktree's path is missing:
 * a `git worktree prune` there (an agent tidying up) deletes every entry that is not locked.
 * True when the worktree is locked afterwards; false when git does not list it (its admin entry
 * is missing or damaged), which proves nothing about whether it is still in use.
 */
export const lockWorktree = async (
  run: RunProcess,
  repoPath: string,
  worktreePath: string,
  reason: string,
): Promise<boolean> => {
  const target = (await real(worktreePath)) ?? resolve(worktreePath);
  const entries = parseWorktreeList(
    await run('git', ['-C', repoPath, 'worktree', 'list', '--porcelain']),
  );
  let listed: ListedWorktree | undefined;
  for (const entry of entries) {
    if (((await real(entry.path)) ?? resolve(entry.path)) === target) listed = entry;
  }
  if (listed === undefined) return false;
  if (!listed.locked) {
    await run('git', ['-C', repoPath, 'worktree', 'lock', '--reason', reason, worktreePath]);
  }
  return true;
};

/** Unlocks a worktree before it is removed. Not locked, or already gone: nothing to do. */
export const unlockWorktree = async (
  run: RunProcess,
  repoPath: string,
  worktreePath: string,
): Promise<void> => {
  await run('git', ['-C', repoPath, 'worktree', 'unlock', worktreePath]).catch(() => undefined);
};

/** A worktree folder whose admin entry is gone, and that cannot be re-created without losing work. */
export class OrphanWorktreeError extends Error {}

const isFile = (path: string): Promise<boolean> =>
  stat(path).then(
    (s) => s.isFile(),
    () => false,
  );

/** Whether `adminDir` is an entry of the repository's `.git/worktrees`, symlinks resolved. */
const isEntryOf = async (adminDir: string, repoPath: string): Promise<boolean> => {
  const worktrees = await real(join(repoPath, '.git', 'worktrees'));
  const parent = await real(dirname(adminDir));
  return (
    worktrees !== undefined && parent === worktrees && !['.', '..'].includes(basename(adminDir))
  );
};

/**
 * The admin directory a worktree folder points at, when the folder is an orphan: its `.git` file
 * names an entry under `.git/worktrees/` that is missing, or that lacks the `gitdir` or `HEAD`
 * git needs to use it. Undefined for a missing folder, a healthy worktree, or anything else.
 */
const orphanAdminDir = async (
  repoPath: string,
  folder: string,
): Promise<{ adminDir: string } | undefined> => {
  const pointer = await readFile(join(folder, '.git'), 'utf8').catch(() => undefined);
  const gitdir = pointer === undefined ? undefined : /^gitdir: (.+)$/m.exec(pointer.trim())?.[1];
  if (gitdir === undefined) return undefined;
  const adminDir = resolve(folder, gitdir.trim());
  if (!(await isEntryOf(adminDir, repoPath))) return undefined;
  const healthy =
    (await isFile(join(adminDir, 'gitdir'))) && (await isFile(join(adminDir, 'HEAD')));
  return healthy ? undefined : { adminDir };
};

/**
 * True when the files in `folder` are exactly the tree of `sha`, ignored files aside. Uses a
 * throwaway index, because the folder's own index went with its admin entry.
 */
const matchesTree = async (
  run: RunProcess,
  repoPath: string,
  folder: string,
  sha: string,
): Promise<boolean> => {
  const scratch = await mkdtemp(join(tmpdir(), 'fractory-orphan-'));
  try {
    const git = (...args: string[]) =>
      run('env', [
        `GIT_INDEX_FILE=${join(scratch, 'index')}`,
        'git',
        `--git-dir=${join(repoPath, '.git')}`,
        `--work-tree=${folder}`,
        ...args,
      ]);
    await git('read-tree', sha);
    const changed = await git('diff', '--name-only');
    const untracked = await git('ls-files', '--others', '--exclude-standard');
    return changed.trim() === '' && untracked.trim() === '';
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

/**
 * Handles the folder Sandcastle would put `branch`'s worktree in when it is an orphan (Sandcastle
 * would fail with "already exists"). When the branch is on `remote` and the folder holds nothing
 * but the branch's committed files, the folder and what is left of its admin entry are deleted so
 * the worktree can be created again. Otherwise it throws: uncommitted work is never deleted.
 * Resolves true when it deleted an orphan.
 */
export const recoverOrphanWorktree = async (
  run: RunProcess,
  options: { repoPath: string; branch: string; remote: string },
): Promise<boolean> => {
  const { repoPath, branch, remote } = options;
  const folder = sandcastleWorktreePath(repoPath, branch);
  const orphan = await orphanAdminDir(repoPath, folder);
  if (orphan === undefined) return false;

  const git = (...args: string[]) => run('git', ['-C', repoPath, ...args]);
  const listed = (await git('ls-remote', '--heads', remote, `refs/heads/${branch}`)).trim();
  const remoteSha = listed.split(/\s+/)[0];
  if (!remoteSha) {
    throw new OrphanWorktreeError(
      `${folder} has lost its git worktree entry and ${branch} is not on ${remote}, so it may hold the only copy of the work. Left for the owner: recover what it holds, then delete the folder.`,
    );
  }
  await git('fetch', remote, branch);
  const localSha = (
    await git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).catch(() => '')
  ).trim();
  const tips = [...new Set([localSha, remoteSha].filter((sha) => sha !== ''))];
  let clean = false;
  for (const sha of tips) {
    if (await matchesTree(run, repoPath, folder, sha)) {
      clean = true;
      break;
    }
  }
  if (!clean) {
    throw new OrphanWorktreeError(
      `${folder} has lost its git worktree entry and holds changes that are not committed on ${branch}. Left for the owner: recover them, then delete the folder.`,
    );
  }
  await rm(folder, { recursive: true, force: true });
  await rm(orphan.adminDir, { recursive: true, force: true });
  if (localSha === '') await git('branch', branch, remoteSha);
  return true;
};
