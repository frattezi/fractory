import { describe, expect, it } from 'vitest';
import { checkMemoryReachable } from '../src/runner/memory.ts';

const failing = (cause?: { code: string }) =>
  (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause });
  }) as unknown as typeof fetch;

describe('checkMemoryReachable', () => {
  it('reads any HTTP answer as reachable', async () => {
    const answer = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    expect(await checkMemoryReachable({}, answer)).toBe('reachable');
  });

  it('reads a refused connection as unreachable', async () => {
    expect(await checkMemoryReachable({}, failing({ code: 'ECONNREFUSED' }))).toBe('unreachable');
  });

  it('reads any other failure of the check as unknown', async () => {
    expect(await checkMemoryReachable({}, failing({ code: 'ETIMEDOUT' }))).toBe('unknown');
    expect(await checkMemoryReachable({}, failing())).toBe('unknown');
  });
});
