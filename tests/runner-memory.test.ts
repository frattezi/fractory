import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MEMORY_CAP_CHARS,
  defaultFetchMemoryPages,
  memoryProjectOf,
  memorySection,
  selectMemory,
} from '../src/runner/memory.ts';
import { buildPrompt } from '../src/runner/prompt.ts';

const page = (path: string, content: string, updatedAt: string) => ({ path, content, updatedAt });

describe('memoryProjectOf', () => {
  it('prefers .ai-memory.toml, else the origin name', () => {
    expect(memoryProjectOf('project = "chores"\n', 'git@github.com:me/x.git')).toBe('chores');
    expect(memoryProjectOf(undefined, 'git@github.com:me/fractory.git\n')).toBe('fractory');
    expect(memoryProjectOf(undefined, 'https://github.com/me/fractory')).toBe('fractory');
    expect(memoryProjectOf(undefined, undefined)).toBeUndefined();
  });
});

describe('selectMemory', () => {
  it('orders by folder then path, and drops the oldest pages over the cap', () => {
    const big = 'x'.repeat(7000);
    const { included, omitted } = selectMemory([
      page('decisions/d.md', big, '2026-01-01'),
      page('gotchas/g.md', big, '2026-03-01'),
      page('_rules/r.md', 'short', '2026-02-01'),
    ]);
    expect(included.map((p) => p.path)).toEqual(['_rules/r.md', 'gotchas/g.md']);
    expect(omitted).toEqual(['decisions/d.md']);
    expect(memorySection(included, omitted)).toContain(`${MEMORY_CAP_CHARS} characters`);
  });
});

describe('defaultFetchMemoryPages', () => {
  it('sends the token only as a header and fails without echoing it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mem-'));
    await writeFile(join(dir, 'token'), 'SECRET-TOKEN\n');
    const seen: { url: string; auth: string }[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).authorization ?? '' });
      return Response.json({ pages: [{ path: 'gotchas/a.md', content: 'A', updated_at: 'u' }] });
    }) as unknown as typeof fetch;
    const pages = await defaultFetchMemoryPages({}, ok, dir)('p');
    expect(pages).toHaveLength(4);
    expect(seen[0]?.auth).toBe('Bearer SECRET-TOKEN');
    const bad = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    const error = await defaultFetchMemoryPages({}, bad, dir)('p').catch((e: Error) => e);
    expect(String(error)).not.toContain('SECRET-TOKEN');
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
