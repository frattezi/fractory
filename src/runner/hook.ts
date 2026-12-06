import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Exec } from './exec.ts';
import { processOutput } from './push.ts';

const SAFE_BRANCH = /^\w[\w./-]*$/;

/**
 * Branches no Run may ever push to: the repository's base branch, the branch the Run is built on
 * (when it names one), `main` and `master`.
 */
export const protectedBranches = (baseBranch: string, runBaseBranch?: string): string[] => [
  ...new Set([baseBranch, ...(runBaseBranch ? [runBaseBranch] : []), 'main', 'master']),
];

/**
 * A `pre-push` hook that refuses pushes to the protected branches, then hands the
 * same arguments and stdin to the repository's own `pre-push` hook (when it has one).
 */
export const renderPrePushHook = (options: {
  baseBranch: string;
  /** The branch the Run is built on, when it is not the repository's base branch. */
  runBaseBranch?: string | undefined;
  repoHookPath: string;
}): string => {
  const { baseBranch, runBaseBranch, repoHookPath } = options;
  const branches = protectedBranches(baseBranch, runBaseBranch);
  for (const name of branches) {
    // The names are embedded in a shell script: refuse anything that is not a plain branch name.
    if (!SAFE_BRANCH.test(name)) throw new Error(`Unsafe branch name for hook: ${name}`);
  }
  if (repoHookPath.includes("'")) throw new Error(`Unsafe hook path: ${repoHookPath}`);
  const cases = branches.map((name) => `refs/heads/${name}`).join('|');
  return `#!/bin/sh
# Installed for a Run: it must never push to its base branch, main or master.
input=$(cat)
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$remote_ref" in
    ${cases})
      echo "pre-push: refusing to push to \${remote_ref#refs/heads/}" >&2
      exit 1
      ;;
  esac
done <<EOF_FRACTORY
$input
EOF_FRACTORY
repo_hook='${repoHookPath}'
if [ -x "$repo_hook" ]; then
  printf '%s\\n' "$input" | "$repo_hook" "$@"
  exit $?
fi
exit 0
`;
};

const CONFIG_LOCKED = /could not lock config file/i;

/**
 * Concurrent Runs on one repository share its `.git/config`; git refuses a write while another
 * process holds `config.lock`. The lock is held for milliseconds, so a short retry clears it.
 */
const retryConfigLock = async <T>(
  write: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  attempts = 6,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? (error as Error).message);
      if (attempt >= attempts || !CONFIG_LOCKED.test(stderr)) throw error;
      await sleep(100 * attempt);
    }
  }
};

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface InstalledHook {
  /** Directory used as `core.hooksPath` for the worktree. */
  hooksDir: string;
  /** The repository's own pre-push hook and its shared git dir, when it is to run in the sandbox. */
  sandboxHook?: { path: string; gitDir: string };
}

/** `docker run` itself failed (daemon, image, mount): not a verdict of the hook. */
const DOCKER_ERROR_EXIT = 125;

/**
 * Runs the repository's pre-push hook in a container of the Run's image, with the worktree, the
 * shared git dir and the hook's directory mounted at their host paths, and the Run's CPU share.
 * Resolves when the hook passes; rejects with the hook's output as `HookFailed`. Ceiling: the hook
 * gets the pushed ref on stdin but no remote sha (zeros), which no hook of ours reads.
 */
export class HookFailed extends Error {
  constructor(readonly output: string) {
    super(`the pre-push hook failed in the sandbox:\n${output}`);
  }
}

export const runHookInSandbox = async (options: {
  exec: Exec;
  image: string;
  cpus?: number | undefined;
  worktreePath: string;
  hook: { path: string; gitDir: string };
  branch: string;
  headSha: string;
  remote: string;
  url: string;
}): Promise<void> => {
  const { exec, image, cpus, worktreePath, hook, branch, headSha, remote, url } = options;
  const mounts = [...new Set([worktreePath, hook.gitDir, dirname(hook.path)])].flatMap((dir) => [
    '-v',
    `${dir}:${dir}`,
  ]);
  // The hook reads the pushed refs on stdin, as git feeds it.
  const script = 'printf "%s\\n" "$1" | "$2" "$3" "$4"';
  const stdin = `refs/heads/${branch} ${headSha} refs/heads/${branch} ${'0'.repeat(40)}`;
  try {
    await exec(
      'docker',
      [
        'run',
        '--rm',
        ...(cpus === undefined ? [] : ['--cpus', String(cpus)]),
        ...mounts,
        '-w',
        worktreePath,
        image,
        'sh',
        '-c',
        script,
        'pre-push',
        stdin,
        hook.path,
        remote,
        url,
      ],
      { cwd: worktreePath },
    );
  } catch (error) {
    if ((error as { code?: unknown }).code === DOCKER_ERROR_EXIT) throw error;
    throw new HookFailed(processOutput(error));
  }
};

/**
 * Installs the hook in the worktree's private git dir and points the worktree's
 * `core.hooksPath` at it, so the repository's own hooks directory is left untouched.
 */
export const installPrePushHook = async (options: {
  worktreePath: string;
  baseBranch: string;
  runBaseBranch?: string | undefined;
  /** Where the repository's own hook runs; `sandbox` leaves it out of the host-side hook. */
  repoHook?: 'sandbox' | 'host';
  exec: Exec;
  sleep?: (ms: number) => Promise<void>;
}): Promise<InstalledHook> => {
  const {
    worktreePath,
    baseBranch,
    runBaseBranch,
    repoHook = 'host',
    exec,
    sleep = defaultSleep,
  } = options;
  const inSandbox = repoHook === 'sandbox';
  const git = async (...args: string[]): Promise<string> =>
    (await exec('git', args, { cwd: worktreePath })).stdout.trim();

  const gitDir = await git('rev-parse', '--absolute-git-dir');
  const hooksDir = join(gitDir, 'fractory-hooks');
  const hookFile = join(hooksDir, 'pre-push');

  // The repository's own hook, read from the repo config and the shared git dir, never through
  // `--git-path hooks`: once a Run reuses this worktree, that follows the worktree's
  // core.hooksPath to this very hook, which would then call itself until fork() fails.
  const commonDir = await git('rev-parse', '--path-format=absolute', '--git-common-dir');
  const configured = await git('config', '--local', '--get', 'core.hooksPath').catch(() => '');
  const repoHooksDir = configured
    ? isAbsolute(configured)
      ? configured
      : resolve(worktreePath, configured)
    : join(commonDir, 'hooks');
  const candidate = join(repoHooksDir, 'pre-push');
  const repoHookPath = resolve(candidate) === resolve(hookFile) ? '' : candidate;

  await mkdir(hooksDir, { recursive: true });
  await writeFile(
    hookFile,
    renderPrePushHook({
      baseBranch,
      runBaseBranch,
      repoHookPath: inSandbox ? '' : repoHookPath,
    }),
  );
  await chmod(hookFile, 0o755);

  // Shared by every worktree: write it only once, so parallel Runs rarely touch .git/config.
  const enabled = await git('config', '--get', 'extensions.worktreeConfig').catch(() => '');
  if (enabled !== 'true') {
    await retryConfigLock(() => git('config', 'extensions.worktreeConfig', 'true'), sleep);
  }
  await retryConfigLock(() => git('config', '--worktree', 'core.hooksPath', hooksDir), sleep);
  return {
    hooksDir,
    ...(inSandbox &&
      repoHookPath !== '' && {
        sandboxHook: { path: repoHookPath, gitDir: commonDir },
      }),
  };
};
