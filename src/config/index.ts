import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FACTORY_HOME,
  type FactoryConfig,
  FactoryConfigSchema,
} from '../contracts/factory-config.ts';
import {
  REPO_CONFIG_FILE,
  type RepoConfig,
  RepoConfigSchema,
  pullRequestIsDraft,
  requiresPrGate,
  requiresTicketGate,
} from '../contracts/repo-config.ts';
import type { Exec } from '../github/exec.ts';
import { describeWorkflow } from '../policy/workflow.ts';

export const factoryConfigPath = (home: string = FACTORY_HOME): string => join(home, 'config.json');

const readJson = async (path: string): Promise<unknown> => {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }
};

/** A missing file means "all defaults"; a present but invalid file is an error, never ignored. */
export const loadFactoryConfig = async (
  path: string = factoryConfigPath(),
): Promise<FactoryConfig> => {
  const raw = await readJson(path);
  const parsed = FactoryConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(`Invalid factory config ${path}: ${parsed.error.message}`);
  return parsed.data;
};

export const loadRepoConfig = async (repoPath: string): Promise<RepoConfig> => {
  const path = join(repoPath, REPO_CONFIG_FILE);
  const raw = await readJson(path);
  if (raw === undefined) throw new Error(`${path} not found (run \`fractory init ${repoPath}\`)`);
  const parsed = RepoConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid repo config ${path}: ${parsed.error.message}`);
  return parsed.data;
};

/**
 * Reads the config from the base branch's freshly fetched state, so a merged change to
 * `.fractory.json` applies before anyone pulls the checkout. Only a clean checkout on the base
 * branch is read this way (via `git show`, nothing in the checkout is touched); a dirty one, one on
 * another branch, or any failed git read keeps the local file, and says so when it may be stale.
 */
export const createFreshRepoConfigLoader =
  (exec: Exec, warn: (message: string) => void) =>
  async (repoPath: string): Promise<RepoConfig> => {
    const local = await loadRepoConfig(repoPath);
    const git = (...args: string[]) => exec('git', ['-C', repoPath, ...args]);
    const base = local.baseBranch;
    try {
      await git('fetch', 'origin', base);
      const [branch, dirty, remote] = await Promise.all([
        git('rev-parse', '--abbrev-ref', 'HEAD'),
        git('status', '--porcelain'),
        git('show', `origin/${base}:${REPO_CONFIG_FILE}`),
      ]);
      const remoteConfig = RepoConfigSchema.parse(JSON.parse(remote));
      if (JSON.stringify(remoteConfig) === JSON.stringify(local)) return local;
      if (branch.trim() === base && dirty.trim() === '') return remoteConfig;
      warn(
        `${repoPath}: ${REPO_CONFIG_FILE} differs on origin/${base}; checkout is not clean on ${base}, using the local file (stale)`,
      );
    } catch (error) {
      warn(
        `${repoPath}: could not read ${REPO_CONFIG_FILE} from origin/${base} (${(error as Error).message}); using the local file`,
      );
    }
    return local;
  };

/** The merged RepoConfig plus the two derived Gate decisions, for `fractory config show`. */
export const describeRepoConfig = (config: RepoConfig) => ({
  ...config,
  pullRequestDraft: pullRequestIsDraft(config),
  requiresTicketGate: requiresTicketGate(config),
  requiresPrGate: requiresPrGate(config),
  workflow: describeWorkflow(config),
});
