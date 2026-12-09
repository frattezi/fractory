import { z } from 'zod';
import type { PullRequest } from '../contracts/pull-request-snapshot.ts';
import { loadFailedCiLog } from './ci-log.ts';
import { type Exec, defaultExec } from './exec.ts';

const AuthorSchema = z
  .object({ login: z.string().nullish(), is_bot: z.boolean().nullish() })
  .nullish();

const CheckSchema = z.object({
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  /** StatusContext entries (legacy commit statuses) use `state` instead. */
  state: z.string().nullish(),
});

export const PrViewSchema = z.object({
  number: z.number().int(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  mergeable: z.string().default('UNKNOWN'),
  /** The branch the PR merges into. */
  baseRefName: z.string(),
  headRefOid: z.string(),
  statusCheckRollup: z
    .array(CheckSchema)
    .nullish()
    .transform((v) => v ?? []),
  reviews: z
    .array(
      z.object({
        id: z.string(),
        author: AuthorSchema,
        body: z.string().nullish(),
        state: z.string().nullish(),
      }),
    )
    .default([]),
  comments: z
    .array(z.object({ id: z.string(), author: AuthorSchema, body: z.string().nullish() }))
    .default([]),
});
export type PrView = z.infer<typeof PrViewSchema>;

export type ChecksSummary = 'none' | 'pending' | 'passing' | 'failing';

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILING = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

/** `failing` wins over `pending`: a red check on the head sha is actionable now. */
export const summarizeChecks = (checks: PrView['statusCheckRollup']): ChecksSummary => {
  if (checks.length === 0) return 'none';
  let pending = false;
  for (const check of checks) {
    const verdict = (check.conclusion || check.state || '').toUpperCase();
    const completed = !check.status || check.status.toUpperCase() === 'COMPLETED';
    if (FAILING.has(verdict)) return 'failing';
    if (!completed || !PASSING.has(verdict)) pending = true;
  }
  return pending ? 'pending' : 'passing';
};

export interface ReviewFeedback {
  id: string;
  author: string | undefined;
  /** `gh` flags bot accounts (`is_bot`); GitHub Apps also carry a `[bot]` login suffix. */
  bot: boolean;
}

const isBot = (a: z.infer<typeof AuthorSchema>): boolean =>
  a?.is_bot === true || (a?.login ?? '').endsWith('[bot]');

/** Review bodies and PR comments, bots included (see `bot`), oldest first. Plain approvals are not feedback. */
export const feedbackItems = (pr: PrView): ReviewFeedback[] => {
  const reviews = pr.reviews
    .filter((r) => {
      const state = (r.state ?? '').toUpperCase();
      if (state === 'CHANGES_REQUESTED') return true;
      return state === 'COMMENTED' && (r.body ?? '').trim() !== '';
    })
    .map((r) => ({ id: r.id, author: r.author?.login ?? undefined, bot: isBot(r.author) }));
  const comments = pr.comments
    .filter((c) => (c.body ?? '').trim() !== '')
    .map((c) => ({ id: c.id, author: c.author?.login ?? undefined, bot: isBot(c.author) }));
  return [...reviews, ...comments];
};

export interface Gh {
  viewPr(cwd: string, pr: string): Promise<PrView>;
  mergeSquash(cwd: string, pr: string): Promise<void>;
  /** Merge commit and changed files as the forge records them; works once the branch is deleted. */
  prMergeFacts(cwd: string, pr: string): Promise<{ mergeCommit?: string; files: string[] }>;
  /** Login of the gh-authenticated user, i.e. the author of the factory's own comments. */
  currentUser(): Promise<string>;
  /** Open pull requests of `repo` (`owner/name`) that `me` authored or was asked to review. */
  listFollowedPullRequests(repo: string, me: string): Promise<PullRequest[]>;
  /** Log of the completed failed jobs of the commit's workflow run; `undefined` until one exists. */
  failedCiLog(cwd: string, headSha: string): Promise<string | undefined>;
}

const PR_FIELDS = `
  url number title updatedAt isDraft headRefName baseRefName mergeable reviewDecision
  author { login }
  reviewThreads(first: 100) { nodes { isResolved isOutdated } }
  pending: reviews(states: PENDING, first: 1) { totalCount }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion }
    ... on StatusContext { context state }
  } } } } } }`;

const QUERY = `query($authored: String!, $requested: String!) {
  authored: search(query: $authored, type: ISSUE, first: 50) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  requested: search(query: $requested, type: ISSUE, first: 50) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
}`;

const GqlPrSchema = z.object({
  url: z.string(),
  number: z.number().int(),
  title: z.string(),
  updatedAt: z.string().datetime().nullish(),
  isDraft: z.boolean(),
  headRefName: z.string(),
  baseRefName: z.string(),
  mergeable: z.string(),
  reviewDecision: z.string().nullish(),
  author: AuthorSchema,
  reviewThreads: z.object({
    nodes: z.array(z.object({ isResolved: z.boolean(), isOutdated: z.boolean() })),
  }),
  pending: z.object({ totalCount: z.number().int() }),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          statusCheckRollup: z
            .object({
              contexts: z.object({
                nodes: z.array(
                  z.object({
                    name: z.string().nullish(),
                    context: z.string().nullish(),
                    status: z.string().nullish(),
                    conclusion: z.string().nullish(),
                    state: z.string().nullish(),
                  }),
                ),
              }),
            })
            .nullish(),
        }),
      }),
    ),
  }),
});
const FollowedResponseSchema = z.object({
  data: z.object({
    authored: z.object({ nodes: z.array(z.unknown()) }),
    requested: z.object({ nodes: z.array(z.unknown()) }),
  }),
});

const DECISIONS = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes-requested',
  REVIEW_REQUIRED: 'review-required',
} as const;

export const createGh = (exec: Exec = defaultExec): Gh => ({
  async viewPr(cwd, pr) {
    const stdout = await exec(
      'gh',
      [
        'pr',
        'view',
        pr,
        '--json',
        'number,state,mergeable,baseRefName,statusCheckRollup,reviews,comments,headRefOid',
      ],
      { cwd },
    );
    return PrViewSchema.parse(JSON.parse(stdout));
  },
  async prMergeFacts(cwd, pr) {
    const stdout = await exec('gh', ['pr', 'view', pr, '--json', 'mergeCommit,files'], { cwd });
    const parsed = z
      .object({
        mergeCommit: z.object({ oid: z.string() }).nullish(),
        files: z.array(z.object({ path: z.string() })),
      })
      .parse(JSON.parse(stdout));
    return {
      ...(parsed.mergeCommit && { mergeCommit: parsed.mergeCommit.oid }),
      files: parsed.files.map((f) => f.path),
    };
  },
  failedCiLog: (cwd, headSha) => loadFailedCiLog((args) => exec('gh', args, { cwd }), headSha),
  async mergeSquash(cwd, pr) {
    await exec('gh', ['pr', 'merge', pr, '--squash'], { cwd });
  },
  async currentUser() {
    const stdout = await exec('gh', ['api', 'user', '--jq', '.login']);
    const login = stdout.trim();
    if (!login) throw new Error('gh api user returned no login');
    return login;
  },
  /**
   * Ceiling: one search page (50 per list) and the first 100 review threads and 100 checks of each
   * pull request. Upgrade path: paginate with `pageInfo`.
   */
  async listFollowedPullRequests(repo, me) {
    const stdout = await exec('gh', [
      'api',
      'graphql',
      '-f',
      `query=${QUERY}`,
      '-f',
      `authored=repo:${repo} is:pr is:open author:${me}`,
      '-f',
      `requested=repo:${repo} is:pr is:open review-requested:${me}`,
    ]);
    const { data } = FollowedResponseSchema.parse(JSON.parse(stdout));
    const parse = (nodes: unknown[]) =>
      // Search nodes that are not pull requests come back as `{}`.
      nodes
        .filter((n) => Object.keys(n as object).length > 0)
        .map((n) => GqlPrSchema.parse(n));
    const requested = new Set(parse(data.requested.nodes).map((p) => p.url));
    const byUrl = new Map<string, z.infer<typeof GqlPrSchema>>();
    for (const p of [...parse(data.authored.nodes), ...parse(data.requested.nodes)]) {
      byUrl.set(p.url, p);
    }
    return [...byUrl.values()].map((p): PullRequest => {
      const checks = (p.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []).map(
        (c) => ({ ...c, name: c.name ?? c.context ?? '' }),
      );
      const login = p.author?.login ?? undefined;
      const decision = p.reviewDecision
        ? DECISIONS[p.reviewDecision as keyof typeof DECISIONS]
        : undefined;
      return {
        url: p.url,
        number: p.number,
        title: p.title,
        ...(login !== undefined && { authorLogin: login }),
        ...(p.updatedAt && { updatedAt: p.updatedAt }),
        ownerIsAuthor: login === me,
        reviewRequested: requested.has(p.url),
        headBranch: p.headRefName,
        baseBranch: p.baseRefName,
        draft: p.isDraft,
        mergeable:
          p.mergeable === 'MERGEABLE'
            ? 'mergeable'
            : p.mergeable === 'CONFLICTING'
              ? 'conflicting'
              : 'unknown',
        checks: summarizeChecks(checks),
        failingChecks: checks.filter((c) => summarizeChecks([c]) === 'failing').map((c) => c.name),
        ...(decision !== undefined && { reviewDecision: decision }),
        unresolvedThreads: p.reviewThreads.nodes.filter((t) => !t.isResolved).length,
        outdatedThreads: p.reviewThreads.nodes.filter((t) => t.isOutdated).length,
        pendingDraftReview: p.pending.totalCount > 0,
      };
    });
  },
});
