import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  OrphanWorktreeError,
  type RunProcess,
  lockWorktree,
  parseWorktreeList,
  recoverOrphanWorktree,
  sandcastleWorktreePath,
  unlockWorktree,
} from '../src/runner/worktree-guard.ts';

// Real git on throwaway repositories: what is under test is how git itself treats the entries.
const execFileAsync = promisify(execFile);
const run: RunProcess = async (file, args) => (await execFileAsync(file, args)).stdout;
const git = (cwd: string, ...args: string[]) => run('git', ['-C', cwd, ...args]);

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

const BRANCH = 'fractory/7-do-it';

/** A clone of a bare `origin` with one commit on main; `pushed` puts BRANCH on origin too. */
const repo = async (pushed = true) => {
  const root = await mkdtemp(join(tmpdir(), 'fractory-guard-'));
  const origin = join(root, 'origin.git');
  const clone = join(root, 'repo');
  await run('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
  await run('git', ['clone', '--quiet', origin, clone]);
  for (const [key, value] of [
    ['user.name', 'Test'],
    ['user.email', 'test@example.com'],
    ['commit.gpgsign', 'false'],
  ] as const) {
    await git(clone, 'config', key, value);
  }
  await writeFile(join(clone, '.gitignore'), 'node_modules/\n');
  await writeFile(join(clone, 'a.txt'), 'one\n');
  await git(clone, 'add', '.');
  await git(clone, 'commit', '--quiet', '-m', 'first');
  await git(clone, 'push', '--quiet', 'origin', 'main');
  const folder = sandcastleWorktreePath(clone, BRANCH);
  await git(clone, 'worktree', 'add', '--quiet', '-b', BRANCH, folder, 'main');
  await writeFile(join(folder, 'b.txt'), 'two\n');
  await git(folder, 'add', '.');
  await git(folder, 'commit', '--quiet', '-m', 'second');
  if (pushed) await git(folder, 'push', '--quiet', 'origin', BRANCH);
  const adminDir = join(clone, '.git', 'worktrees', 'fractory-7-do-it');
  return { root, clone, folder, adminDir };
};

describe('lockWorktree', () => {
  it('keeps the entry through a prune that sees its folder missing, as a prune inside a sandbox does', async () => {
    const r = await repo();
    const other = join(r.root, 'other');
    await git(r.clone, 'worktree', 'add', '--quiet', '-b', 'other', other, 'main');
    expect(await lockWorktree(run, r.clone, r.folder, 'fractory Run 1')).toBe(true);
    // Idempotent: an already locked worktree is left as it is.
    expect(await lockWorktree(run, r.clone, r.folder, 'fractory Run 1')).toBe(true);

    // Inside a sandbox the other worktrees' paths do not exist.
    await rename(r.folder, `${r.folder}-away`);
    await rename(other, `${other}-away`);
    await git(r.clone, 'worktree', 'prune');
    await rename(`${r.folder}-away`, r.folder);

    expect(await exists(join(r.adminDir, 'gitdir'))).toBe(true);
    expect(await exists(join(r.clone, '.git', 'worktrees', 'other'))).toBe(false);
    expect((await git(r.folder, 'status', '--porcelain')).trim()).toBe('');
  });

  it('answers false for a worktree whose entry git cannot read', async () => {
    const r = await repo();
    await rm(r.adminDir, { recursive: true });
    await mkdir(join(r.adminDir, 'commondir'), { recursive: true });
    expect(await lockWorktree(run, r.clone, r.folder, 'fractory Run 1')).toBe(false);
  });

  it('unlocks so the worktree can be removed', async () => {
    const r = await repo();
    await lockWorktree(run, r.clone, r.folder, 'fractory Run 1');
    await unlockWorktree(run, r.clone, r.folder);
    await unlockWorktree(run, r.clone, r.folder);
    await git(r.clone, 'worktree', 'remove', r.folder);
    expect(await exists(r.folder)).toBe(false);
  });
});

describe('parseWorktreeList', () => {
  it('reads paths and locks, with or without a reason', () => {
    expect(
      parseWorktreeList(
        'worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/a\nHEAD abc\nlocked\n\nworktree /r/b\nHEAD abc\nlocked fractory Run 1\n\nworktree /r/c\nHEAD abc\ndetached\n',
      ),
    ).toEqual([
      { path: '/r', locked: false },
      { path: '/r/a', locked: true },
      { path: '/r/b', locked: true },
      { path: '/r/c', locked: false },
    ]);
  });
});

describe('recoverOrphanWorktree', () => {
  const options = (clone: string) => ({ repoPath: clone, branch: BRANCH, remote: 'origin' });

  it('leaves a healthy worktree and a missing folder alone', async () => {
    const r = await repo();
    expect(await recoverOrphanWorktree(run, options(r.clone))).toBe(false);
    await git(r.clone, 'worktree', 'remove', r.folder);
    expect(await recoverOrphanWorktree(run, options(r.clone))).toBe(false);
  });

  it('deletes a clean orphan whose branch is on the remote, so the worktree can be added again', async () => {
    const r = await repo();
    await mkdir(join(r.folder, 'node_modules'));
    await writeFile(join(r.folder, 'node_modules', 'ignored.js'), '');
    await rm(r.adminDir, { recursive: true });
    await expect(git(r.clone, 'worktree', 'add', r.folder, BRANCH)).rejects.toThrow(
      /already exists/,
    );

    expect(await recoverOrphanWorktree(run, options(r.clone))).toBe(true);
    expect(await exists(r.folder)).toBe(false);
    await git(r.clone, 'worktree', 'add', '--quiet', r.folder, BRANCH);
    expect(await readFile(join(r.folder, 'b.txt'), 'utf8')).toBe('two\n');
  });

  it('deletes what is left of a damaged entry, as a bind mount recreates it', async () => {
    const r = await repo();
    await rm(r.adminDir, { recursive: true });
    await mkdir(join(r.adminDir, 'commondir'), { recursive: true });
    expect(await recoverOrphanWorktree(run, options(r.clone))).toBe(true);
    expect(await exists(r.adminDir)).toBe(false);
    await git(r.clone, 'worktree', 'add', '--quiet', r.folder, BRANCH);
  });

  it('recreates the local branch from the remote when it is gone', async () => {
    const r = await repo();
    await rm(r.adminDir, { recursive: true });
    await git(r.clone, 'branch', '-D', BRANCH);
    expect(await recoverOrphanWorktree(run, options(r.clone))).toBe(true);
    expect((await git(r.clone, 'rev-parse', BRANCH)).trim()).toBe(
      (await git(r.clone, 'rev-parse', `origin/${BRANCH}`)).trim(),
    );
  });

  it('refuses, naming the folder, when it holds changes or untracked files', async () => {
    for (const change of ['a.txt', 'new.txt']) {
      const r = await repo();
      await writeFile(join(r.folder, change), 'edited\n');
      await rm(r.adminDir, { recursive: true });
      const attempt = recoverOrphanWorktree(run, options(r.clone));
      await expect(attempt).rejects.toThrow(OrphanWorktreeError);
      await expect(attempt).rejects.toThrow(r.folder);
      expect(await readFile(join(r.folder, change), 'utf8')).toBe('edited\n');
    }
  });

  it('refuses when the branch is not on the remote', async () => {
    const r = await repo(false);
    await rm(r.adminDir, { recursive: true });
    await expect(recoverOrphanWorktree(run, options(r.clone))).rejects.toThrow(/is not on origin/);
    expect(await exists(join(r.folder, 'b.txt'))).toBe(true);
  });
});
