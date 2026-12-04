import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface AiMemoryLocation {
  dataDir: string;
  /** Where the server answers on the host. `AI_MEMORY_URL` overrides the configured `bind`. */
  url: string;
  /** The port, for reaching the same server from a container. */
  port: string;
  tokenPath: string;
}

/** Same rule as ai-memory's own `_lib.sh` `ai_memory_state_dir`. */
export const aiMemoryDataDir = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string =>
  env.AI_MEMORY_DATA_DIR ||
  (env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'ai-memory') : undefined) ||
  (platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'ai-memory')
    : join(home, '.local', 'share', 'ai-memory'));

/**
 * Finds the data dir, the server URL (the `bind` of `<dataDir>/config.toml`) and the token file.
 * Rejects when the config cannot be read: callers treat that as "unknown", never as "down".
 */
export const discoverAiMemory = async (
  env: NodeJS.ProcessEnv = process.env,
  dataDir: string = aiMemoryDataDir(env),
): Promise<AiMemoryLocation> => {
  const tokenPath = join(dataDir, 'auth-token');
  const override = env.AI_MEMORY_URL;
  const config = await readFile(join(dataDir, 'config.toml'), 'utf8').catch((e: unknown) => {
    if (override) return '';
    throw e;
  });
  const bind = /^\s*bind\s*=\s*["']([^"']+)["']/m.exec(config)?.[1];
  if (!override && !bind) throw new Error('ai-memory config.toml has no bind');
  const url = override ?? `http://${bind}`;
  const port = /:(\d+)(?:\/|$)/.exec(url)?.[1] ?? /:(\d+)$/.exec(bind ?? '')?.[1];
  if (!port) throw new Error('ai-memory server has no port');
  return { dataDir, url, port, tokenPath };
};

export interface MemoryScope {
  workspace: string;
  project: string;
}

const tomlString = (toml: string, key: string) =>
  new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(toml)?.[1];

/**
 * Where ai-memory files a repository: `.ai-memory.toml`'s `workspace`/`project`, else
 * `<owner>-<repo>` from `origin` in workspace `default`.
 */
export const memoryScopeOf = (
  tomlText: string | undefined,
  originUrl: string | undefined,
): MemoryScope | undefined => {
  const fromOrigin = /([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/.exec(originUrl?.trim() ?? '');
  const project =
    (tomlText && tomlString(tomlText, 'project')) ||
    (fromOrigin ? `${fromOrigin[1]}-${fromOrigin[2]}` : undefined);
  if (!project) return undefined;
  return { workspace: (tomlText && tomlString(tomlText, 'workspace')) || 'default', project };
};
