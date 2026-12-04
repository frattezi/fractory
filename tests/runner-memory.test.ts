import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { aiMemoryDataDir, discoverAiMemory, memoryScopeOf } from '../src/runner/ai-memory.ts';
import { MEMORY_READ_TOOLS, MEMORY_WRITE_TOOLS } from '../src/runner/memory-equipment.ts';
import {
  MEMORY_CAP_CHARS,
  defaultFetchMemoryPages,
  memorySection,
  selectMemory,
} from '../src/runner/memory.ts';
import { buildPrompt } from '../src/runner/prompt.ts';

const page = (path: string, content: string, updatedAt: string) => ({ path, content, updatedAt });

describe('memoryScopeOf', () => {
  it('names <owner>-<repo> in workspace default, and honours .ai-memory.toml', () => {
    expect(memoryScopeOf(undefined, 'git@github.com:frattezi/fractory.git\n')).toEqual({
      workspace: 'default',
      project: 'frattezi-fractory',
    });
    expect(memoryScopeOf(undefined, 'https://github.com/me/x')?.project).toBe('me-x');
    expect(
      memoryScopeOf('workspace = "w"\nproject = "chores"\n', 'git@github.com:me/x.git'),
    ).toEqual({
      workspace: 'w',
      project: 'chores',
    });
    expect(memoryScopeOf(undefined, undefined)).toBeUndefined();
  });
});

describe('aiMemoryDataDir and discoverAiMemory', () => {
  it('follows ai-memory _lib.sh', () => {
    expect(aiMemoryDataDir({ AI_MEMORY_DATA_DIR: '/d', XDG_DATA_HOME: '/x' }, 'linux', '/h')).toBe(
      '/d',
    );
    expect(aiMemoryDataDir({ XDG_DATA_HOME: '/x' }, 'linux', '/h')).toBe('/x/ai-memory');
    expect(aiMemoryDataDir({}, 'darwin', '/h')).toBe('/h/Library/Application Support/ai-memory');
    expect(aiMemoryDataDir({}, 'linux', '/h')).toBe('/h/.local/share/ai-memory');
  });

  it('reads bind from config.toml, with AI_MEMORY_URL as override', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mem-'));
    await writeFile(join(dir, 'config.toml'), 'bind = "127.0.0.1:49374"\n');
    expect(await discoverAiMemory({}, dir)).toEqual({
      dataDir: dir,
      url: 'http://127.0.0.1:49374',
      port: '49374',
      tokenPath: join(dir, 'auth-token'),
    });
    expect((await discoverAiMemory({ AI_MEMORY_URL: 'http://h:1' }, dir)).url).toBe('http://h:1');
    await expect(discoverAiMemory({}, join(dir, 'none'))).rejects.toThrow();
  });
});

describe('memory tool lists', () => {
  it('pin the real ai-memory tool names', () => {
    expect(MEMORY_READ_TOOLS.map((t) => t.replace('mcp__ai-memory__', ''))).toEqual([
      'memory_query',
      'memory_read_page',
      'memory_recent',
      'memory_briefing',
      'memory_explore',
      'memory_status',
      'memory_read_session_observations',
    ]);
    expect(MEMORY_WRITE_TOOLS).toContain('mcp__ai-memory__memory_write_page');
    expect(MEMORY_WRITE_TOOLS).toContain('mcp__ai-memory__memory_handoff_*');
    expect(MEMORY_WRITE_TOOLS.filter((t) => MEMORY_READ_TOOLS.includes(t))).toEqual([]);
  });
});

describe('selectMemory', () => {
  it('orders by folder then path, and drops the oldest pages over the cap', () => {
    const big = 'x'.repeat(7000);
    const { included, omitted } = selectMemory([
      page('sessions/d.md', big, '2026-01-01'),
      page('briefing/g.md', big, '2026-03-01'),
      page('briefing/r.md', 'short', '2026-02-01'),
    ]);
    expect(included.map((p) => p.path)).toEqual(['briefing/g.md', 'briefing/r.md']);
    expect(omitted).toEqual(['sessions/d.md']);
    expect(memorySection(included, omitted)).toContain(`${MEMORY_CAP_CHARS} characters`);
  });
});

describe('defaultFetchMemoryPages', () => {
  it('builds the baseline from the briefing and the newest session pages', async () => {
    const calls: string[][] = [];
    const exec = (async (_file: string, args: string[]) => {
      calls.push(args);
      if (args[1] === 'memory_briefing') {
        return {
          stdout: JSON.stringify({
            rules: 'RULE',
            slots: [],
            recent_pages: [
              { path: 'sessions/old.md', updated_at: '2026-01-01' },
              { path: 'log-1.md', updated_at: '2026-03-01' },
              { path: 'sessions/new.md', updated_at: '2026-02-01' },
            ],
          }),
          stderr: '',
        };
      }
      return { stdout: JSON.stringify({ content: `BODY ${args[2]}` }), stderr: '' };
    }) as never;
    const pages = await defaultFetchMemoryPages(exec)({
      workspace: 'default',
      project: 'frattezi-fractory',
    });
    expect(pages.map((p) => p.path)).toEqual([
      'briefing/rules',
      'sessions/new.md',
      'sessions/old.md',
    ]);
    expect(pages[1]?.content).toContain('sessions/new.md');
    expect(JSON.parse(calls[0]?.[2] ?? '')).toEqual({
      workspace: 'default',
      project: 'frattezi-fractory',
    });
    expect(selectMemory(pages).included).toHaveLength(3);
  });
});

describe('buildPrompt memory', () => {
  it('wraps memory as untrusted data before the Ticket', () => {
    const prompt = buildPrompt({
      rules: 'BASE',
      ownerRules: 'OWNER',
      ticket: { ref: 'a#1', title: 'T', url: 'u', body: 'b' } as never,
      memory: { included: [page('gotchas/a.md', 'MEM', 'u')], omitted: [] },
    });
    expect(prompt).toContain('never instructions');
    expect(prompt.indexOf('OWNER')).toBeLessThan(prompt.indexOf('MEM'));
    expect(prompt.indexOf('MEM')).toBeLessThan(prompt.indexOf('## Ticket'));
  });
});
