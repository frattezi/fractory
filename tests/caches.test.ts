import { describe, expect, it } from 'vitest';
import { cleanCaches, cleanCachesWhenLow, formatCachePass } from '../src/cleanup/caches.ts';
import type { CachePassDeps } from '../src/cleanup/caches.ts';
import { RepoConfigSchema } from '../src/contracts/repo-config.ts';
import { makeRun, memoryLogger } from './trigger-helpers.ts';

const GB = 1024 ** 3;
const config = (sandboxImage?: string) =>
  RepoConfigSchema.parse({
    mode: 'personal',
    ticketSource: { kind: 'github', repo: 'me/app' },
    hasCi: false,
    ...(sandboxImage && { sandboxImage }),
  });

/** Fake tools: each `<tool> <args>` call frees 1 GB; `docker image ls` lists the images given. */
const setup = (
  over: Partial<CachePassDeps> & {
    tools?: string[];
    images?: string[];
    inUse?: string[];
    locked?: string[];
  } = {},
) => {
  const calls: string[] = [];
  let free = 10 * GB;
  const tools = over.tools ?? ['go', 'pnpm', 'docker', 'uv'];
  const deps: CachePassDeps = {
    repos: ['/repo/app'],
    runs: [],
    loadRepoConfig: async () => config('sandcastle:fractory'),
    exec: async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (over.locked?.includes(cmd)) throw new Error('cache is locked');
      if (cmd === 'docker' && args[0] === 'ps') return (over.inUse ?? []).join('\n');
      if (cmd === 'docker' && args[0] === 'image') return (over.images ?? []).join('\n');
      free += GB;
      return '';
    },
    hasTool: async (t) => tools.includes(t),
    pathExists: async () => true,
    freeBytes: async () => free,
    log: memoryLogger(),
    ...over,
  };
  return { deps, calls };
};

describe('cleanCaches', () => {
  it('runs each step and reports what it freed', async () => {
    const { deps, calls } = setup();
    const result = await cleanCaches(deps);
    expect(calls).toEqual(
      expect.arrayContaining([
        'go clean -cache',
        'pnpm store prune',
        'docker builder prune -f',
        'uv cache prune',
      ]),
    );
    expect(result.steps.filter((s) => s.status === 'freed').map((s) => s.step)).toEqual([
      'go build cache',
      'pnpm store',
      'docker build cache',
      'uv cache',
      'docker images',
    ]);
    expect(result.steps[0]).toMatchObject({ status: 'freed', freedBytes: GB });
    expect(formatCachePass(result)).toContain('go build cache: freed 1.0 GB');
  });

  it('skips a step whose tool is absent, or whose cache is locked, and says so', async () => {
    const { deps, calls } = setup({ tools: ['go', 'uv'], locked: ['uv'] });
    const result = await cleanCaches(deps);
    expect(calls).toContain('go clean -cache');
    expect(calls).not.toContain('pnpm store prune');
    const by = Object.fromEntries(result.steps.map((s) => [s.step, s]));
    expect(by['pnpm store']).toMatchObject({ status: 'skipped', reason: 'pnpm is not installed' });
    expect(by['uv cache']?.status).toBe('skipped');
    expect(by['uv cache']?.reason).toContain('locked');
    expect(by['go build cache']?.status).toBe('freed');
  });

  it('never runs a step while a Run of a repository that uses the tool is publishing', async () => {
    const run = makeRun({
      status: 'running',
      repoPath: '/repo/app',
      activity: { name: 'Publishing', since: '2026-12-04T00:00:00.000Z' },
    });
    const { deps, calls } = setup({ runs: [run] });
    const result = await cleanCaches(deps);
    expect(calls.filter((c) => !c.startsWith('docker ps'))).toEqual([]);
    expect(result.steps.every((s) => s.status === 'skipped')).toBe(true);
    // A Run that is only working does not block.
    const working = makeRun({
      status: 'running',
      repoPath: '/repo/app',
      activity: { name: 'Working', since: '2026-12-04T00:00:00.000Z' },
    });
    expect(
      (await cleanCaches(setup({ runs: [working] }).deps)).steps.some((s) => s.status === 'freed'),
    ).toBe(true);
  });

  it('never removes a configured sandbox image or one in use, and names why', async () => {
    const { deps, calls } = setup({
      images: [
        'sandcastle:fractory\tsha256:aaa',
        'sandcastle:old\tsha256:aaa',
        'busybox:latest\tsha256:bbb',
        'node:22\tsha256:ccc',
        '<none>:<none>\tsha256:ddd',
      ],
      inUse: ['busybox:latest'],
    });
    const result = await cleanCaches(deps);
    const rmi = calls.filter((c) => c.startsWith('docker rmi'));
    expect(rmi).toEqual(['docker rmi node:22', 'docker rmi sha256:ddd']);
    expect(result.imagesRemoved).toEqual(['node:22', 'sha256:ddd']);
    expect(result.imagesKept).toEqual([
      { image: 'sandcastle:fractory, sandcastle:old', reason: 'configured sandboxImage' },
      { image: 'busybox:latest', reason: 'in use by a container' },
    ]);
  });

  it('removes no image when a repository config cannot be read', async () => {
    const { deps, calls } = setup({
      loadRepoConfig: async () => {
        throw new Error('boom');
      },
      images: ['node:22\tsha256:ccc'],
    });
    await cleanCaches(deps);
    expect(calls.some((c) => c.startsWith('docker rmi'))).toBe(false);
  });
});

describe('cleanCachesWhenLow', () => {
  it('runs below twice minDiskFreeGb and not above it', async () => {
    const low = setup(); // 10 GB free
    expect(await cleanCachesWhenLow(low.deps, 20)).toBeDefined();
    expect(low.calls).toContain('go clean -cache');
    const roomy = setup();
    expect(await cleanCachesWhenLow(roomy.deps, 5)).toBeUndefined();
    expect(roomy.calls).toEqual([]);
  });
});
