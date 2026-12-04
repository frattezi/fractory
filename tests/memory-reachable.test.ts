import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkMemoryReachable } from '../src/runner/memory.ts';

const failing = (cause?: { code: string }) =>
  (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause });
  }) as unknown as typeof fetch;

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mem-'));
  await writeFile(join(dir, 'config.toml'), 'bind = "127.0.0.1:49374"\n');
});

describe('checkMemoryReachable', () => {
  it('reads any HTTP answer as reachable', async () => {
    const answer = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    expect(await checkMemoryReachable({}, answer, dir)).toBe('reachable');
  });

  it('reads a refused connection as unreachable', async () => {
    expect(await checkMemoryReachable({}, failing({ code: 'ECONNREFUSED' }), dir)).toBe(
      'unreachable',
    );
  });

  it('reads any other failure of the check as unknown', async () => {
    expect(await checkMemoryReachable({}, failing({ code: 'ETIMEDOUT' }), dir)).toBe('unknown');
    expect(await checkMemoryReachable({}, failing(), dir)).toBe('unknown');
  });

  it('reads an unreadable config as unknown, never unreachable', async () => {
    expect(await checkMemoryReachable({}, failing(), join(dir, 'none'))).toBe('unknown');
  });
});
