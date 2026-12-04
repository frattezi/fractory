import { describe, expect, it } from 'vitest';
import type { HostState } from '../src/contracts/host-state.ts';
import type { RunRecord } from '../src/contracts/run.ts';
import { stallFindings } from '../src/doctor/stall.ts';
import { watch } from '../src/watch/watch.ts';
import { makeRun } from './trigger-helpers.ts';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const ago = (min: number): string => new Date(NOW.getTime() - min * 60_000).toISOString();
const host = (over: Partial<HostState> = {}): HostState => ({
  version: 1,
  held: false,
  queued: 0,
  updatedAt: ago(1),
  ...over,
});
const find = (runs: RunRecord[], h: HostState | undefined = host(), max = 3) =>
  stallFindings({ runs, host: h, home: '/h/.fractory', now: NOW, maxConcurrentRuns: max });
const kinds = (runs: RunRecord[], h?: HostState) => find(runs, h).map((f) => f.kind);

describe('stallFindings', () => {
  it('reports nothing for a healthy factory', () => {
    const runs = [
      makeRun({ id: 'a', ticketRef: 'github:me/app#1', status: 'running', createdAt: ago(5) }),
      makeRun({ id: 'b', ticketRef: 'github:me/app#2', status: 'queued', createdAt: ago(2) }),
    ];
    expect(find(runs)).toEqual([]);
    expect(find([], undefined)).toEqual([]);
  });

  it('reports queued Runs with free slots, with the Hold reason', () => {
    const runs = [makeRun({ id: 'q', status: 'queued', createdAt: ago(45) })];
    expect(kinds(runs)).toEqual(['queue-stalled']);
    const [f] = find(runs, host({ held: true, reason: 'Docker memory 0.8 GB free < 1 GB' }));
    expect(f?.observed).toContain('Docker memory 0.8 GB free');
  });

  it('does not report a long queue when every slot is busy', () => {
    const runs = [
      makeRun({ id: 'a', ticketRef: 'github:me/app#1', status: 'running', createdAt: ago(5) }),
      makeRun({ id: 'q', ticketRef: 'github:me/app#2', status: 'queued', createdAt: ago(90) }),
    ];
    expect(find(runs, host(), 1)).toEqual([]);
  });

  it('reports a Run far beyond the usual duration of its repository', () => {
    const done = (i: number) =>
      makeRun({
        id: `d${i}`,
        ticketRef: `github:me/app#${10 + i}`,
        createdAt: ago(900),
        startedAt: ago(600),
        finishedAt: ago(580),
      });
    const slow = makeRun({
      id: 's',
      status: 'running',
      createdAt: ago(900),
      startedAt: ago(200),
    });
    expect(kinds([done(1), done(2), done(3), slow])).toEqual(['run-overlong']);
    // Queued for hours, running for minutes: not overlong, and queue time is not in the median.
    const fresh = { ...slow, startedAt: ago(9) };
    expect(kinds([done(1), done(2), done(3), fresh])).toEqual([]);
    // Finished Runs without a start time give no history.
    const old = (i: number) => ({ ...done(i), startedAt: undefined });
    expect(kinds([old(1), old(2), old(3), slow])).toEqual([]);
    // No history: nothing is "usual" yet.
    expect(kinds([slow])).toEqual([]);
  });

  it('reports no merge for a long stretch while work waits', () => {
    const merged = makeRun({
      id: 'm',
      ticketRef: 'github:me/app#9',
      prState: 'MERGED',
      prUrl: 'https://github.com/me/app/pull/9',
      updatedAt: ago(8 * 60),
    });
    const open = makeRun({
      id: 'o',
      ticketRef: 'github:me/app#2',
      prState: 'OPEN',
      prUrl: 'https://github.com/me/app/pull/2',
      updatedAt: ago(60),
    });
    expect(kinds([merged, open])).toEqual(['merge-stalled']);
    expect(kinds([merged])).toEqual([]);
    expect(kinds([{ ...merged, updatedAt: ago(30) }, open])).toEqual([]);
  });

  it('reports a tick that has not completed for several intervals', () => {
    expect(kinds([], host({ updatedAt: ago(20) }))).toEqual(['tick-stale']);
    expect(kinds([], host({ updatedAt: ago(5) }))).toEqual([]);
  });

  it('reports a Ticket with two active Runs', () => {
    const runs = [
      makeRun({ id: 'a', status: 'running', createdAt: ago(5) }),
      makeRun({ id: 'b', trigger: { kind: 'manual' }, status: 'queued', createdAt: ago(1) }),
    ];
    const [f] = find(runs);
    expect(f?.kind).toBe('ticket-doubled');
    expect(f?.observed).toContain('a (running), b (queued)');
  });
});

describe('watch', () => {
  const harness = (runsAt: (poll: number) => RunRecord[]) => {
    let clock = NOW.getTime();
    let polls = 0;
    return {
      polls: () => polls,
      deps: {
        listRuns: async () => runsAt(polls++),
        readHostState: async () => host({ updatedAt: new Date(clock).toISOString() }),
        home: '/h/.fractory',
        maxConcurrentRuns: 3,
        wait: async (ms: number) => {
          clock += ms;
        },
        now: () => new Date(clock),
      },
    };
  };

  it('returns the first Finding that appears', async () => {
    const h = harness((poll) => [
      makeRun({ id: 'q', status: 'queued', createdAt: ago(poll === 0 ? 5 : 40) }),
    ]);
    const found = await watch(h.deps, { pollMs: 60_000, timeoutMs: 3_600_000 });
    expect(found?.kind).toBe('queue-stalled');
    expect(h.polls()).toBeLessThan(5);
  });

  it('returns undefined when the timeout passes first', async () => {
    const h = harness(() => []);
    expect(await watch(h.deps, { pollMs: 60_000, timeoutMs: 600_000 })).toBeUndefined();
    expect(h.polls()).toBeGreaterThan(1);
  });
});
