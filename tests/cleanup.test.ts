import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanup } from '../src/cleanup/cleanup.ts';
import type { Exec } from '../src/github/exec.ts';
import { RunRegistry } from '../src/registry/registry.ts';
import { FakeGh, PR_URL, makePr, makeRun, memoryLogger } from './trigger-helpers.ts';

const ORIGIN_IS_APP =
  'origin\thttps://github.com/me/app.git (fetch)\norigin\thttps://github.com/me/app.git (push)\n';

const setup = async (remotes = ORIGIN_IS_APP) => {
  const root = await mkdtemp(join(tmpdir(), 'fractory-clean-'));
  const worktree = join(root, 'wt');
  await mkdir(worktree);
  const registry = new RunRegistry(join(root, 'runs'));
  const gh = new FakeGh();
  const calls: string[][] = [];
  const dirty = new Set<string>();
  let stacked: { number: number }[] = [];
  let editFails = false;
  let listing = '';
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    if (args.includes('worktree') && args.includes('list')) return listing;
    if (args.includes('status')) return dirty.has(args[1] as string) ? ' M file.ts\n' : '';
    if (args.includes('remote')) return remotes;
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(stacked);
    if (args[0] === 'pr' && args[1] === 'edit' && editFails) throw new Error('boom');
    return '';
  };
  const now = new Date('2026-06-20T00:00:00.000Z');
  const deps = {
    factory: {
      repos: ['/repo/app'],
      maxConcurrentRuns: 3,
      staleWorktreeDays: 7,
      registryDir: join(root, 'runs'),
      logDir: join(root, 'logs'),
      resources: false as const,
      hostStatePath: join(root, 'host.json'),
      automationsDir: join(root, 'automations'),
    },
    registry,
    gh,
    exec,
    now: () => now,
    log: memoryLogger(),
  };
  const removals = () => calls.filter((a) => a.includes('remove'));
  return {
    worktree,
    registry,
    gh,
    calls,
    dirty,
    deps,
    removals,
    /** What `git worktree list --porcelain` prints. */
    listWorktrees: (porcelain: string) => {
      listing = porcelain;
    },
    stackOn: (prs: { number: number }[], fails = false) => {
      stacked = prs;
      editFails = fails;
    },
  };
};

describe('cleanup', () => {
  it('removes the recorded worktree of a merged PR when it is clean, then prunes', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    const result = await cleanup(s.deps);
    expect(result.removed).toEqual([s.worktree]);
    expect(s.removals()).toEqual([['-C', '/repo/app', 'worktree', 'remove', s.worktree]]);
    expect(s.calls.at(-1)).toEqual(['-C', '/repo/app', 'worktree', 'prune']);
  });

  it('deletes the merged Run branch locally and on origin, never a branch Fractory did not name', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    const branch = 'fractory/1-add-thing-1';
    expect(s.calls).toContainEqual(['-C', '/repo/app', 'branch', '-D', branch]);
    expect(s.calls).toContainEqual(['-C', '/repo/app', 'push', 'origin', '--delete', branch]);

    const t = await setup();
    await t.registry.write(makeRun({ worktreePath: t.worktree, prUrl: PR_URL, branch: 'main' }));
    t.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(t.deps);
    expect(t.calls.some((a) => a.includes('branch') || a.includes('push'))).toBe(false);
  });

  it('retargets open PRs stacked on the merged branch before deleting it', async () => {
    const s = await setup();
    s.stackOn([{ number: 7 }]);
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    const edit = s.calls.findIndex((a) => a[0] === 'pr' && a[1] === 'edit');
    expect(s.calls[edit]).toEqual(['pr', 'edit', '7', '--repo', 'me/app', '--base', 'main']);
    expect(edit).toBeGreaterThan(-1);
    expect(edit).toBeLessThan(s.calls.findIndex((a) => a.includes('--delete')));
  });

  it('keeps the remote branch when a stacked PR could not be retargeted', async () => {
    const s = await setup();
    s.stackOn([{ number: 7 }], true);
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    expect(s.calls.some((a) => a.includes('--delete'))).toBe(false);
    expect(s.calls).toContainEqual(['-C', '/repo/app', 'branch', '-D', 'fractory/1-add-thing-1']);
  });

  it('deletes the remote branch on the remote that points at the PR repo, not an upstream origin', async () => {
    const s = await setup(
      'origin\thttps://github.com/upstream/app.git (push)\nfork\tgit@github.com:me/app.git (push)\n',
    );
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    const branch = 'fractory/1-add-thing-1';
    expect(s.calls).toContainEqual(['-C', '/repo/app', 'push', 'fork', '--delete', branch]);
    expect(s.calls.some((a) => a.includes('origin') && a.includes('--delete'))).toBe(false);
  });

  it('keeps the remote branch when no remote points at the PR repo', async () => {
    const s = await setup('origin\thttps://github.com/upstream/app.git (push)\n');
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    expect(s.calls.some((a) => a.includes('--delete'))).toBe(false);
    expect(s.calls).toContainEqual(['-C', '/repo/app', 'branch', '-D', 'fractory/1-add-thing-1']);
  });
  it('keeps the branch of a stale failed Run', async () => {
    const s = await setup();
    await s.registry.write(
      makeRun({
        worktreePath: s.worktree,
        status: 'failed',
        finishedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    expect((await cleanup(s.deps)).removed).toEqual([s.worktree]);
    expect(s.calls.some((a) => a.includes('push') || a.includes('-D'))).toBe(false);
  });

  it('sets cleanedAt after removing and never looks at that Run again', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    expect((await s.registry.get('r1'))?.cleanedAt).toBe('2026-06-20T00:00:00.000Z');

    s.gh.prs.set(PR_URL, new Error('must not be read'));
    const again = await cleanup(s.deps);
    expect(again.removed).toEqual([]);
    expect(again.skipped).toEqual([]);
    expect(s.removals()).toHaveLength(1);
  });

  it('keeps a merged PR worktree that has uncommitted changes and records the skip', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    s.dirty.add(s.worktree);
    const result = await cleanup(s.deps);
    expect(result.removed).toEqual([]);
    expect(result.skipped[0]?.reason).toMatch(/uncommitted/);
  });

  it('keeps worktrees of open PRs and of PRs whose state cannot be read', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'OPEN' }));
    expect((await cleanup(s.deps)).removed).toEqual([]);
    s.gh.prs.set(PR_URL, new Error('offline'));
    const result = await cleanup(s.deps);
    expect(result.removed).toEqual([]);
    expect(result.skipped[0]?.reason).toMatch(/unreadable/);
  });

  it('removes a failed Run worktree only after staleWorktreeDays', async () => {
    const s = await setup();
    await s.registry.write(
      makeRun({
        worktreePath: s.worktree,
        status: 'failed',
        finishedAt: '2026-06-18T00:00:00.000Z',
      }),
    );
    expect((await cleanup(s.deps)).removed).toEqual([]);
    await s.registry.update('r1', { finishedAt: '2026-06-01T00:00:00.000Z' });
    expect((await cleanup(s.deps)).removed).toEqual([s.worktree]);
    expect(s.removals()[0]).toContain('--force');
  });

  it('never touches a worktree an active Run is using', async () => {
    const s = await setup();
    await s.registry.write(
      makeRun({ worktreePath: s.worktree, prUrl: PR_URL, createdAt: '2026-06-01T00:00:00.000Z' }),
    );
    await s.registry.write(
      makeRun({ id: 'r2', key: 'k2', worktreePath: s.worktree, status: 'running', pid: 1 }),
    );
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    expect((await cleanup(s.deps)).removed).toEqual([]);
  });

  it('refuses a recorded path that is the main checkout and ignores missing paths', async () => {
    const s = await setup();
    await s.registry.write(
      makeRun({
        worktreePath: s.worktree,
        repoPath: s.worktree,
        status: 'failed',
        finishedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    s.deps.factory.repos = [s.worktree];
    expect((await cleanup(s.deps)).removed).toEqual([]);
    await s.registry.write(
      makeRun({
        id: 'gone',
        key: 'kg',
        worktreePath: '/does/not/exist',
        status: 'failed',
        finishedAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    expect((await cleanup(s.deps)).removed).toEqual([]);
  });

  it('unlocks a worktree before removing it', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ worktreePath: s.worktree, prUrl: PR_URL }));
    s.gh.prs.set(PR_URL, makePr({ state: 'MERGED' }));
    await cleanup(s.deps);
    const unlock = s.calls.findIndex((a) => a.includes('unlock'));
    expect(s.calls[unlock]).toEqual(['-C', '/repo/app', 'worktree', 'unlock', s.worktree]);
    expect(unlock).toBeLessThan(s.calls.findIndex((a) => a.includes('remove')));
  });

  it("locks an active Run's worktree before pruning, so the prune keeps its entry", async () => {
    const s = await setup();
    await s.registry.write(makeRun({ status: 'running', worktreePath: s.worktree }));
    s.listWorktrees(`worktree /repo/app\nHEAD abc\n\nworktree ${s.worktree}\nHEAD abc\n`);
    await cleanup(s.deps);
    const lock = s.calls.findIndex((a) => a.includes('lock'));
    expect(s.calls[lock]).toEqual([
      '-C',
      '/repo/app',
      'worktree',
      'lock',
      '--reason',
      'fractory: an active Run',
      s.worktree,
    ]);
    expect(lock).toBeLessThan(s.calls.findIndex((a) => a.includes('prune')));
  });

  it('prunes without locking again when the active worktree is already locked', async () => {
    const s = await setup();
    await s.registry.write(makeRun({ status: 'queued', worktreePath: s.worktree }));
    s.listWorktrees(`worktree ${s.worktree}\nHEAD abc\nlocked fractory Run r1\n`);
    await cleanup(s.deps);
    expect(s.calls.some((a) => a.includes('lock'))).toBe(false);
    expect(s.calls.at(-1)).toEqual(['-C', '/repo/app', 'worktree', 'prune']);
  });

  it("skips the prune when an active Run's entry is damaged, and still prunes other repos", async () => {
    const s = await setup();
    s.deps.factory.repos = ['/repo/app', '/repo/other'];
    await s.registry.write(makeRun({ status: 'running', worktreePath: s.worktree }));
    s.listWorktrees('worktree /repo/app\nHEAD abc\n');
    await cleanup(s.deps);
    expect(s.calls.filter((a) => a.includes('prune'))).toEqual([
      ['-C', '/repo/other', 'worktree', 'prune'],
    ]);
    expect(s.deps.log.lines.join('\n')).toContain(
      `git worktree prune skipped in /repo/app: the git entry of an active Run's worktree could not be locked (${s.worktree})`,
    );
  });
});
