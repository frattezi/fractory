import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MountConfig } from '@ai-hero/sandcastle';
import { type MemoryScope, discoverAiMemory } from './ai-memory.ts';

/** Where the container reaches the owner's ai-memory server; the port comes from its config. */
export const memoryHostUrl = (port: string) => `http://host.docker.internal:${port}`;
const HOOKS_MOUNT = '/home/agent/.ai-memory-hooks';
const MCP_SERVER = 'ai-memory';
/** ai-memory's real tool names. Every other `memory_*` tool writes, so the write list is a deny-list. */
const READ_TOOLS = [
  'memory_query',
  'memory_read_page',
  'memory_recent',
  'memory_briefing',
  'memory_explore',
  'memory_status',
  'memory_read_session_observations',
];
const WRITE_TOOLS = [
  'memory_write_page',
  'memory_patch_page',
  'memory_delete_page',
  'memory_write_pages_batch',
  'memory_restore_page',
  'memory_handoff_*',
  'memory_message_*',
  'memory_feedback',
  'memory_consolidate',
  'memory_auto_improve',
  'memory_forget_sweep',
  'memory_lint',
  'memory_install_self_routing',
  'memory_resolve_write_target',
];
const qualified = (tools: string[]) => tools.map((t) => `mcp__${MCP_SERVER}__${t}`);
export const MEMORY_READ_TOOLS = qualified(READ_TOOLS);
export const MEMORY_WRITE_TOOLS = qualified(WRITE_TOOLS);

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
  scope: MemoryScope;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<MemoryEquipment> => {
  const env = input.env ?? process.env;
  const { dataDir, tokenPath, port } = await discoverAiMemory(env, input.dataDir);
  const hostUrl = memoryHostUrl(port);
  const token = (await readFile(tokenPath, 'utf8')).trim();
  const hooksDir = join(dataDir, 'hooks', 'claude-code');
  const scripts = (await readdir(hooksDir)).filter((f) => f.endsWith('.sh')).sort();
  if (token === '' || scripts.length === 0) throw new Error('ai-memory has no token or hooks');

  await mkdir(input.runDir, { recursive: true });
  const markerPath = join(input.runDir, 'ai-memory.toml');
  const mcpPath = join(input.runDir, 'claude.json');
  await writeFile(
    markerPath,
    `workspace = ${JSON.stringify(input.scope.workspace)}\nproject = ${JSON.stringify(input.scope.project)}\n`,
  );
  await writeFile(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        [MCP_SERVER]: {
          type: 'http',
          url: `${hostUrl}/mcp`,
          headers: { Authorization: 'Bearer ${AI_MEMORY_AUTH_TOKEN}' },
        },
      },
    }),
  );
  return {
    mounts: [
      { hostPath: hooksDir, sandboxPath: HOOKS_MOUNT, readonly: true },
      { hostPath: markerPath, sandboxPath: '/home/agent/.ai-memory.toml', readonly: true },
      // User-scope MCP servers live in ~/.claude.json, outside the worktree.
      { hostPath: mcpPath, sandboxPath: '~/.claude.json', readonly: true },
    ],
    env: { AI_MEMORY_HOOK_URL: hostUrl, AI_MEMORY_AUTH_TOKEN: token },
    settings: {
      hooks: Object.fromEntries(
        scripts.map((f) => [
          eventOf(f),
          [{ hooks: [{ type: 'command', command: `sh ${HOOKS_MOUNT}/${f}` }] }],
        ]),
      ),
      permissions: { allow: MEMORY_READ_TOOLS, deny: MEMORY_WRITE_TOOLS },
    },
  };
};
