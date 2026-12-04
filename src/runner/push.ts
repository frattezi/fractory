import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What a failed process printed: its whole stdout and stderr (execFile's error carries both). */
export const processOutput = (error: unknown): string => {
  const { stdout, stderr } = (error ?? {}) as { stdout?: unknown; stderr?: unknown };
  const parts = [stdout, stderr].filter((p): p is string => typeof p === 'string' && p !== '');
  return parts.length > 0
    ? parts.join('\n').trim()
    : error instanceof Error
      ? error.message
      : String(error);
};

/**
 * A push a hook refused ends with git's "failed to push some refs" and has no per-ref status
 * line (` ! [rejected]`, ` ! [remote rejected]`) and no `fatal:` (auth, network): those are the remote's.
 */
export const isHookRefusal = (output: string): boolean =>
  output.includes('failed to push some refs') &&
  !/^\s*! \[/m.test(output) &&
  !/^fatal:/m.test(output);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const pidGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only a conclusive "no such process" frees the lock; a failed read proves nothing.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

/**
 * Runs `task` while holding the repository's publish lock, so the hooks of Runs finishing together
 * (each a full test suite) run one after the other. The lock is a directory holding the owner's
 * pid; a lock whose owner is gone is taken over. Ceiling: one host, polled, no fairness.
 */
export const withPublishLock = async <T>(
  repoPath: string,
  task: () => Promise<T>,
  options: { dir?: string; pollMs?: number } = {},
): Promise<T> => {
  const lock = join(
    options.dir ?? tmpdir(),
    `fractory-publish-${createHash('sha1').update(repoPath).digest('hex').slice(0, 16)}.lock`,
  );
  for (;;) {
    try {
      await mkdir(lock);
      await writeFile(join(lock, 'pid'), String(process.pid));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(await readFile(join(lock, 'pid'), 'utf8').catch(() => ''));
      if (pid > 0 && pidGone(pid)) await rm(lock, { recursive: true, force: true });
      else await sleep(options.pollMs ?? 500);
    }
  }
  try {
    return await task();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
};
