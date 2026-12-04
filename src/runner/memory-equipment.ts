import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MountConfig } from '@ai-hero/sandcastle';

/** Where the container reaches the owner's ai-memory server. */
export const MEMORY_HOST_URL = 'http://host.docker.internal:7777';
const HOOKS_MOUNT = '/home/agent/.ai-memory-hooks';
const MCP_SERVER = 'ai-memory';
/**
 * ASSUMPTION: ai-memory's tool names. Recall is the allow-list; the deny-list is belt and braces
 * for a permission mode that does not prompt. Adjust here if the server names its tools differently.
 */
export const MEMORY_READ_TOOLS = ['search', 'read', 'list', 'recall'].map(
  (t) => `mcp__${MCP_SERVER}__memory_${t}`,
);
export const MEMORY_WRITE_TOOLS = ['write', 'delete', 'patch', 'handoff'].map(
  (t) => `mcp__${MCP_SERVER}__memory_${t}`,
);

export interface MemoryEquipment {
  mounts: MountConfig[];
  /** Carries the token: for the agent's environment only, never for a log. */
  env: Record<string, string>;
  /** Merged into the Claude Code settings file the Run mounts. */
  settings: Record<string, unknown>;
}

/** `session-start.sh` → `SessionStart`: the hook scripts are named after Claude Code's events. */
const eventOf = (file: string) =>
  file
    .replace(/\.sh$/, '')
    .split(/[-_]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');

/**
 * Generates the Run's ai-memory files under `runDir` (never the worktree) and says what to mount
 * and set. Throws when the token or the hook scripts cannot be read; the caller then goes without.
 * ASSUMPTION: the scripts are `hooks/claude-code/<event-in-kebab-case>.sh` in the data directory.
 */
export const prepareMemoryEquipment = async (input: {
  runDir: string;
  project: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MemoryEquipment> => {
  const env = input.env ?? process.env;
  const dataDir = input.dataDir ?? env.AI_MEMORY_HOME ?? join(homedir(), '.ai-memory');
  const token = (await readFile(join(dataDir, 'token'), 'utf8')).trim();
  const hooksDir = join(dataDir, 'hooks', 'claude-code');
  const scripts = (await readdir(hooksDir)).filter((f) => f.endsWith('.sh')).sort();
  if (token === '' || scripts.length === 0) throw new Error('ai-memory has no token or hooks');

  await mkdir(input.runDir, { recursive: true });
  const markerPath = join(input.runDir, 'ai-memory.toml');
  const mcpPath = join(input.runDir, 'mcp.json');
  await writeFile(markerPath, `project = ${JSON.stringify(input.project)}\n`);
  await writeFile(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        [MCP_SERVER]: {
          type: 'http',
          url: `${MEMORY_HOST_URL}/mcp`,
          headers: { Authorization: 'Bearer ${AI_MEMORY_TOKEN}' },
        },
      },
    }),
  );
  return {
    mounts: [
      { hostPath: hooksDir, sandboxPath: HOOKS_MOUNT, readonly: true },
      { hostPath: markerPath, sandboxPath: '/home/agent/.ai-memory.toml', readonly: true },
      { hostPath: mcpPath, sandboxPath: '/home/agent/workspace/.mcp.json', readonly: true },
    ],
    env: { AI_MEMORY_HOOK_URL: MEMORY_HOST_URL, AI_MEMORY_TOKEN: token },
    settings: {
      hooks: Object.fromEntries(
        scripts.map((f) => [
          eventOf(f),
          [{ hooks: [{ type: 'command', command: `sh ${HOOKS_MOUNT}/${f}` }] }],
        ]),
      ),
      enableAllProjectMcpServers: true,
      enabledMcpjsonServers: [MCP_SERVER],
      permissions: { allow: MEMORY_READ_TOOLS, deny: MEMORY_WRITE_TOOLS },
    },
  };
};
