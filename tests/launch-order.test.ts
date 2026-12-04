import { describe, expect, it } from 'vitest';
import { fairLaunchOrder } from '../src/policy/launch-order.ts';

interface Q {
  id: string;
  repoPath: string;
  createdAt: string;
  group?: number;
}
const at = (minute: number) => `2026-12-03T16:${String(minute).padStart(2, '0')}:00.000Z`;
const run = (id: string, repoPath: string, minute: number, group = 2): Q => ({
  id,
  repoPath,
  createdAt: at(minute),
  group,
});
const ids = (runs: Q[]) => runs.map((r) => r.id);
const order = (queued: Q[], running: Record<string, number> = {}) =>
  ids(fairLaunchOrder(queued, (r) => r.group ?? 2, new Map(Object.entries(running))));

describe('fairLaunchOrder', () => {
  it('interleaves repositories with unequal queues, oldest first on a tie', () => {
    const queued = [
      run('c1', 'cortadas', 1),
      run('c2', 'cortadas', 2),
      run('c3', 'cortadas', 3),
      run('c4', 'cortadas', 4),
      run('c5', 'cortadas', 5),
      run('f1', 'fractory', 10),
      run('f2', 'fractory', 11),
      run('a1', 'agent-manager', 20),
    ];
    expect(order(queued)).toEqual(['c1', 'f1', 'a1', 'c2', 'f2', 'c3', 'c4', 'c5']);
  });

  it('keeps a single repository in createdAt order', () => {
    const queued = [run('r3', 'app', 3), run('r1', 'app', 1), run('r2', 'app', 2)];
    expect(order(queued, { app: 2 })).toEqual(['r1', 'r2', 'r3']);
  });

  it('starts with the repository that has the fewest Runs running', () => {
    const queued = [run('c1', 'cortadas', 1), run('c2', 'cortadas', 2), run('f1', 'fractory', 9)];
    expect(order(queued, { cortadas: 2 })).toEqual(['f1', 'c1', 'c2']);
  });

  it('keeps launch groups ahead of fairness', () => {
    const queued = [
      run('c-ready', 'cortadas', 1),
      run('f-manual', 'fractory', 9, 0),
      run('c-ci', 'cortadas', 5, 1),
      run('f-ready', 'fractory', 2),
    ];
    // Picks in the earlier groups count against their repository in later ones.
    expect(order(queued)).toEqual(['f-manual', 'c-ci', 'c-ready', 'f-ready']);
  });
});
