import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PULL_REQUEST_SNAPSHOT_VERSION,
  type PullRequest,
  PullRequestSnapshotSchema,
} from '../src/contracts/pull-request-snapshot.ts';
import { createGh } from '../src/github/gh.ts';
import { tick } from '../src/trigger/tick.ts';
import { makeHarness } from './trigger-helpers.ts';

const pr: PullRequest = {
  url: 'https://github.com/me/app/pull/9',
  number: 9,
  title: 'Add thing',
  updatedAt: '2026-06-01T09:30:00Z',
  authorLogin: 'factory-bot',
  ownerIsAuthor: true,
  reviewRequested: false,
  headBranch: 'feat',
  baseBranch: 'main',
  draft: false,
  mergeable: 'mergeable',
  checks: 'failing',
  failingChecks: ['lint'],
  reviewDecision: 'changes-requested',
  unresolvedThreads: 2,
  outdatedThreads: 1,
  pendingDraftReview: true,
};
const sample = {
  version: PULL_REQUEST_SNAPSHOT_VERSION,
  repo: 'me/app',
  takenAt: '2026-06-01T10:00:00.000Z',
  tickIntervalSeconds: 180,
  pullRequests: [pr],
};

describe('PullRequestSnapshotSchema', () => {
  it('parses a recorded sample and keeps optional fields optional', () => {
    expect(PullRequestSnapshotSchema.parse(sample)).toEqual(sample);
    const { authorLogin: _a, reviewDecision: _r, updatedAt: _u, ...bare } = pr;
    expect(PullRequestSnapshotSchema.safeParse({ ...sample, pullRequests: [bare] }).success).toBe(
      true,
    );
  });
  it('rejects a malformed snapshot', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({ ...sample, pullRequests: [{ ...pr, checks: 'red' }] })
        .success,
    ).toBe(false);
    expect(PullRequestSnapshotSchema.safeParse({ ...sample, version: 2 }).success).toBe(false);
    expect(PullRequestSnapshotSchema.safeParse({ ...sample, takenAt: 'yesterday' }).success).toBe(
      false,
    );
  });
});

describe('tick records the Pull Request Snapshot', () => {
  const file = (h: Awaited<ReturnType<typeof makeHarness>>) =>
    join(dirname(h.factory.hostStatePath), 'pull-requests', 'me__app.json');

  it('writes the followed pull requests of a GitHub Project', async () => {
    const h = await makeHarness();
    h.gh.followed.set('me/app', [pr]);
    await tick(h.deps);
    const written = PullRequestSnapshotSchema.parse(JSON.parse(await readFile(file(h), 'utf8')));
    expect(written).toMatchObject({ repo: 'me/app', tickIntervalSeconds: 180, pullRequests: [pr] });
    expect((await readdir(dirname(file(h)))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('records an empty snapshot when the forge answered with no pull requests', async () => {
    const h = await makeHarness();
    await tick(h.deps);
    expect(JSON.parse(await readFile(file(h), 'utf8')).pullRequests).toEqual([]);
  });

  it('keeps the previous snapshot when the fetch fails', async () => {
    const h = await makeHarness();
    h.gh.followed.set('me/app', [pr]);
    await tick(h.deps);
    const before = await readFile(file(h), 'utf8');
    h.gh.followed.set('me/app', new Error('rate limited'));
    const summary = await tick(h.deps);
    expect(await readFile(file(h), 'utf8')).toBe(before);
    expect(summary.errors).toBe(1);
    expect(h.log.lines.join('\n')).toContain('rate limited');
  });

  it('writes nothing when the gh user is unknown', async () => {
    const h = await makeHarness();
    h.gh.user = new Error('not logged in');
    await tick(h.deps);
    await expect(readFile(file(h), 'utf8')).rejects.toThrow();
  });
});

describe('createGh.listFollowedPullRequests', () => {
  const node = (over: Record<string, unknown> = {}) => ({
    url: 'https://github.com/me/app/pull/1',
    number: 1,
    title: 'T',
    isDraft: true,
    headRefName: 'h',
    baseRefName: 'main',
    mergeable: 'CONFLICTING',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'other' },
    reviewThreads: {
      nodes: [
        { isResolved: false, isOutdated: true },
        { isResolved: true, isOutdated: false },
        { isResolved: false, isOutdated: false },
      ],
    },
    pending: { totalCount: 1 },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  { name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' },
                  { context: 'ci/legacy', state: 'SUCCESS' },
                ],
              },
            },
          },
        },
      ],
    },
    ...over,
  });

  it('maps GraphQL to the contract, merging authored and review-requested', async () => {
    const mine = node({
      url: 'https://github.com/me/app/pull/2',
      number: 2,
      author: { login: 'factory-bot' },
      reviewDecision: null,
      commits: { nodes: [] },
    });
    let args: string[] = [];
    const gh = createGh(async (_c, a) => {
      args = a;
      return JSON.stringify({
        data: { authored: { nodes: [mine, {}] }, requested: { nodes: [node(), mine] } },
      });
    });
    const prs = await gh.listFollowedPullRequests('me/app', 'factory-bot');
    expect(args).toContain('authored=repo:me/app is:pr is:open author:factory-bot');
    expect(args).toContain('requested=repo:me/app is:pr is:open review-requested:factory-bot');
    expect(prs).toHaveLength(2);
    expect(prs.find((p) => p.number === 1)).toMatchObject({
      ownerIsAuthor: false,
      reviewRequested: true,
      draft: true,
      mergeable: 'conflicting',
      checks: 'failing',
      failingChecks: ['build'],
      reviewDecision: 'review-required',
      unresolvedThreads: 2,
      outdatedThreads: 1,
      pendingDraftReview: true,
    });
    const own = prs.find((p) => p.number === 2);
    expect(own).toMatchObject({ ownerIsAuthor: true, reviewRequested: true, checks: 'none' });
    expect(own).not.toHaveProperty('reviewDecision');
    for (const p of prs)
      expect(PullRequestSnapshotSchema.shape.pullRequests.element.parse(p)).toBeTruthy();
  });
});
