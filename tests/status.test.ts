import { describe, expect, it } from 'vitest';
import type { RepoConfig } from '../src/contracts/repo-config.ts';
import { formatStatus, repoStatus } from '../src/status/status.ts';
import { makeRun } from './trigger-helpers.ts';

const personal = {
  mode: 'personal',
  ticketSource: { kind: 'github', repo: 'me/app' },
  hasCi: false,
  ticketGate: false,
  baseBranch: 'main',
  maxIterations: 10,
  flow: 'build',
} as RepoConfig;

const PR = 'https://github.com/me/app/pull/7';

describe('repoStatus Context Profile', () => {
  const withProfile = {
    ...personal,
    contextProfiles: { coder: { skills: ['a', 'b'], rules: ['docs/r.md'] } },
    flowContext: { build: 'coder' },
  } as RepoConfig;
  const status = (config: RepoConfig) =>
    formatStatus(
      repoStatus({ repoPath: '/repo/app', config, factoryRepos: ['/repo/app'], runs: [] }),
    );

  it('names the profile and counts its skills and rules files', () => {
    expect(status(withProfile)).toContain('Context Profile: coder (2 skills, 1 rules file).');
  });

  it('says nothing about a repository without a profile', () => {
    expect(status(personal)).not.toContain('Context Profile');
  });
});

describe('repoStatus', () => {
  it('says a repo without .fractory.json is not a Fractory repository', () => {
    const s = repoStatus({ repoPath: '/repo/app', config: undefined, factoryRepos: [], runs: [] });
    expect(s.managed).toBe(false);
    expect(s.configuredOnly).toBe(false);
    expect(formatStatus(s)).toMatch(/not a Fractory repository/);
  });

  it('flags a configured repo that no tick runs', () => {
    const s = repoStatus({ repoPath: '/repo/app', config: personal, factoryRepos: [], runs: [] });
    expect(s).toMatchObject({ managed: false, configuredOnly: true, mode: 'personal' });
  });

  it('lists active Runs, open PRs and needs-human questions from each Ticket latest Run', () => {
    const runs = [
      makeRun({
        id: 'a',
        key: 'ka',
        ticketRef: 'github:me/app#1',
        branch: 'fractory/1-a',
        status: 'running',
        pid: 1,
      }),
      makeRun({
        id: 'b',
        key: 'kb',
        ticketRef: 'github:me/app#2',
        branch: 'fractory/2-b',
        status: 'done',
        prUrl: PR,
      }),
      makeRun({
        id: 'c',
        key: 'kc',
        ticketRef: 'github:me/app#3',
        branch: 'fractory/3-c',
        status: 'done',
        prUrl: PR,
        prState: 'MERGED',
      }),
      makeRun({
        id: 'd',
        key: 'kd',
        ticketRef: 'github:me/app#4',
        branch: 'fractory/4-d',
        status: 'needs-human',
        result: { outcome: 'needs-human', reason: 'ambiguous-spec', question: 'Which flag?' },
      }),
      makeRun({
        id: 'e',
        key: 'ke',
        repoPath: '/repo/other',
        ticketRef: 'github:me/other#9',
        branch: 'fractory/9',
        status: 'running',
        pid: 2,
      }),
    ];
    const s = repoStatus({
      repoPath: '/repo/app',
      config: personal,
      factoryRepos: ['/repo/app'],
      runs,
    });
    expect(s.managed).toBe(true);
    expect(s.activeRuns.map((r) => r.id)).toEqual(['a']);
    expect(s.openPrs).toEqual([
      { ticketRef: 'github:me/app#2', branch: 'fractory/2-b', prUrl: PR },
    ]);
    expect(s.needsHuman).toEqual([
      {
        ticketRef: 'github:me/app#4',
        reason: 'ambiguous-spec',
        question: 'Which flag?',
        runId: 'd',
      },
    ]);
    expect(s.factoryBranches).toEqual(['fractory/1-a', 'fractory/2-b']);
    expect(s.autoMerge).toBe(true);
    expect(s.prGate).toBe(false);
  });

  it('uses only the latest Run of a Ticket', () => {
    const runs = [
      makeRun({
        id: 'old',
        key: 'k1',
        status: 'running',
        pid: 1,
        createdAt: '2026-06-01T00:00:00.000Z',
      }),
      makeRun({ id: 'new', key: 'k2', status: 'failed', createdAt: '2026-06-02T00:00:00.000Z' }),
    ];
    const s = repoStatus({
      repoPath: '/repo/app',
      config: personal,
      factoryRepos: ['/repo/app'],
      runs,
    });
    expect(s.activeRuns).toEqual([]);
  });

  it('reports a Held Ticket of this repo as waiting on its blockers', () => {
    const s = repoStatus({
      repoPath: '/repo/app',
      config: personal,
      factoryRepos: ['/repo/app'],
      runs: [],
      heldTickets: [
        { repoPath: '/repo/app', ticketRef: 'github:me/app#5', blockers: ['github:me/app#4'] },
        { repoPath: '/repo/lib', ticketRef: 'github:me/lib#2', blockers: ['github:me/lib#1'] },
      ],
    });
    expect(s.waitingOnBlockers).toEqual([
      { ticketRef: 'github:me/app#5', blockers: ['github:me/app#4'] },
    ]);
    expect(formatStatus(s)).toContain(
      'Waiting on blockers: \n  - github:me/app#5 held by github:me/app#4',
    );
  });

  it('says why each blocker holds a Held Ticket', () => {
    const holds = [
      { blocker: 'github:me/app#4', reason: 'not done: in progress, its latest Run running' },
      { blocker: 'github:me/lib#1', reason: 'in another repository' },
    ];
    const s = repoStatus({
      repoPath: '/repo/app',
      config: personal,
      factoryRepos: ['/repo/app'],
      runs: [],
      heldTickets: [
        {
          repoPath: '/repo/app',
          ticketRef: 'github:me/app#5',
          blockers: holds.map((h) => h.blocker),
          holds,
        },
      ],
    });
    expect(s.waitingOnBlockers[0]?.holds).toEqual(holds);
    expect(formatStatus(s)).toContain(
      '  - github:me/app#5 held by github:me/app#4 (not done: in progress, its latest Run running), github:me/lib#1 (in another repository)',
    );
  });

  describe('answered needs-human questions', () => {
    const waiting = [
      makeRun({
        id: 'd',
        key: 'kd',
        ticketRef: 'github:me/app#4',
        branch: 'fractory/4-d',
        status: 'needs-human',
        result: { outcome: 'needs-human', reason: 'ambiguous-spec', question: 'Which flag?' },
      }),
    ];
    const status = (answeredRunIds?: string[]) =>
      repoStatus({
        repoPath: '/repo/app',
        config: personal,
        factoryRepos: ['/repo/app'],
        runs: waiting,
        ...(answeredRunIds && { answeredRunIds }),
      });

    it('marks a question whose Run has an answer request as answered and waiting for the next tick', () => {
      const s = status(['d']);
      expect(s.needsHuman).toEqual([
        {
          ticketRef: 'github:me/app#4',
          reason: 'ambiguous-spec',
          question: 'Which flag?',
          runId: 'd',
          answered: true,
        },
      ]);
      expect(formatStatus(s)).toContain(
        '  - github:me/app#4 ambiguous-spec: Which flag? (answered, waiting for the next tick)',
      );
    });

    it('reports a question with no answer request exactly as before', () => {
      for (const s of [status(), status(['other-run'])]) {
        expect(s.needsHuman).toEqual([
          {
            ticketRef: 'github:me/app#4',
            reason: 'ambiguous-spec',
            question: 'Which flag?',
            runId: 'd',
          },
        ]);
        expect(formatStatus(s)).toContain('  - github:me/app#4 ambiguous-spec: Which flag?\n');
        expect(formatStatus(s)).not.toContain('answered');
      }
    });
  });

  it('lists a PR whose conflict Runs failed twice as waiting on the owner, with the last failure', () => {
    const conflict = (id: string, at: string, summary: string) =>
      makeRun({
        id,
        key: id,
        status: 'failed',
        trigger: { kind: 'conflict', prNumber: 7, baseSha: id },
        createdAt: at,
        result: { outcome: 'failed', summary },
      });
    const runs = [
      makeRun({ id: 'a', key: 'ka', prUrl: PR }),
      conflict('c1', '2026-05-31T11:00:00.000Z', 'first'),
      conflict('c2', '2026-05-31T12:00:00.000Z', 'second'),
    ];
    const s = repoStatus({
      repoPath: '/repo/app',
      config: personal,
      factoryRepos: ['/repo/app'],
      runs,
    });
    expect(s.conflictStopped).toEqual([
      { ticketRef: 'github:me/app#1', prUrl: PR, lastFailure: 'second' },
    ]);
    expect(formatStatus(s)).toMatch(
      /Waiting on the owner: \n {2}- github:me\/app#1 .*Last failure: second/,
    );
    const rerun = [
      ...runs,
      makeRun({
        id: 'm',
        key: 'km',
        trigger: { kind: 'manual' },
        createdAt: '2026-05-31T13:00:00.000Z',
      }),
    ];
    expect(
      repoStatus({
        repoPath: '/repo/app',
        config: personal,
        factoryRepos: ['/repo/app'],
        runs: rerun,
      }).conflictStopped,
    ).toEqual([]);
  });
});

describe('repoStatus failed Runs', () => {
  it('shows what a failed Run failed on, and nothing for a record without a kind', () => {
    const status = (run: ReturnType<typeof makeRun>) =>
      formatStatus(
        repoStatus({
          repoPath: '/repo/app',
          config: personal,
          factoryRepos: ['/repo/app'],
          runs: [run],
        }),
      );
    const failed = makeRun({ id: 'f', status: 'failed', repoPath: '/repo/app' });
    expect(status({ ...failed, failure: { kind: 'publish' } })).toContain('f failed on publish');
    expect(status(failed)).not.toContain('failed on');
  });
});
