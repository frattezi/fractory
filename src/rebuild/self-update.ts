import type { RepoConfig } from '../contracts/repo-config.ts';
import type { Logger } from '../trigger/support.ts';
import type { RunShell } from './rebuild.ts';

export interface SelfUpdateDeps {
  repoPath: string;
  config: RepoConfig;
  /** `git -C <repoPath> <args>`; resolves with stdout, rejects on a non-zero exit. */
  git: (args: string[]) => Promise<string>;
  runShell: RunShell;
  log: Logger;
}

export type SelfUpdateResult =
  | { status: 'current' }
  /** The checkout was left alone: dirty tree, another branch, diverged, or a git read failed. */
  | { status: 'skipped'; why: string }
  | { status: 'updated'; from: string; to: string }
  | { status: 'rolled-back'; from: string; to: string; failedStep: string };

/**
 * Fast-forwards Fractory's own checkout to `origin/<baseBranch>` and runs its `rebuild` steps.
 * Never touches a dirty tree, another branch or a diverged one (doctor reports those). A failing
 * step puts the checkout back on the previous commit. The caller holds the tick lock: no tick
 * runs while the code under it changes. A failed git read proves nothing and skips the update.
 * Ceiling: a rolled-back checkout keeps whatever `pnpm install` already changed in node_modules.
 */
export const selfUpdate = async (deps: SelfUpdateDeps): Promise<SelfUpdateResult> => {
  const { repoPath, config, git, runShell, log } = deps;
  const base = `origin/${config.baseBranch}`;
  const skip = (why: string): SelfUpdateResult => {
    log.warn(`self-update skipped: ${why}`);
    return { status: 'skipped', why };
  };
  const count = async (range: string): Promise<number> =>
    Number.parseInt((await git(['rev-list', '--count', range])).trim(), 10);

  let from: string;
  try {
    await git(['fetch', 'origin', config.baseBranch]);
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (branch !== config.baseBranch)
      return skip(`${branch} is checked out, not ${config.baseBranch}`);
    if ((await git(['status', '--porcelain'])).trim() !== '')
      return skip('the working tree is dirty');
    if ((await count(`${base}..HEAD`)) > 0)
      return skip(`${config.baseBranch} has diverged from ${base}`);
    if ((await count(`HEAD..${base}`)) === 0) return { status: 'current' };
    from = (await git(['rev-parse', 'HEAD'])).trim();
    await git(['merge', '--ff-only', base]);
  } catch (error) {
    return skip(`git failed in ${repoPath}: ${error instanceof Error ? error.message : error}`);
  }
  const to = (await git(['rev-parse', 'HEAD'])).trim();

  for (const command of config.rebuild ?? []) {
    const code = await runShell(command, repoPath).catch(() => 1);
    if (code === 0) continue;
    await git(['reset', '--hard', from]);
    log.error(`self-update ${from} -> ${to}: \`${command}\` failed, back on ${from}`);
    return { status: 'rolled-back', from, to, failedStep: command };
  }
  log.info(`self-update ${from} -> ${to}: rebuild passed`);
  return { status: 'updated', from, to };
};
