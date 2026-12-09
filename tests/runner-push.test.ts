import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isHookRefusal, processOutput, withPublishLock } from '../src/runner/push.ts';

describe('push output', () => {
  it('joins stdout and stderr', () => {
    expect(processOutput({ stdout: 'out', stderr: 'err' })).toBe('out\nerr');
  });
  it('tells a hook refusal from a remote rejection and from a failed connection', () => {
    const tail = "error: failed to push some refs to 'x'";
    expect(isHookRefusal(`1 failed\n${tail}`)).toBe(true);
    expect(isHookRefusal(` ! [rejected] a -> a (stale info)\n${tail}`)).toBe(false);
    expect(isHookRefusal(`fatal: Authentication failed\n${tail}`)).toBe(false);
  });
});

describe('withPublishLock', () => {
  it('runs two publishes of one repository one after the other', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lock-'));
    const events: string[] = [];
    const publish = (name: string) =>
      withPublishLock(
        '/repo',
        async () => {
          events.push(`${name} start`);
          await new Promise((r) => setTimeout(r, 50));
          events.push(`${name} end`);
        },
        { dir, pollMs: 5 },
      );
    await Promise.all([publish('a'), publish('b')]);
    // The lock promises no overlap, not an order: either publish may take it first.
    const [first, second] = events[0] === 'a start' ? ['a', 'b'] : ['b', 'a'];
    expect(events).toEqual([`${first} start`, `${first} end`, `${second} start`, `${second} end`]);
  });
});
