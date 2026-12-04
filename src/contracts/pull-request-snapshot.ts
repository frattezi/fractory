import { z } from 'zod';

/**
 * Pull Request Snapshot: what the forge said about a Project's Followed Pull Requests at one
 * moment. Written by every tick, one file per GitHub Project, atomically, to
 * `<FACTORY_HOME>/pull-requests/<owner>__<name>.json` (the `pull-requests` directory beside
 * `FactoryConfig.hostStatePath`). Fractory Manager reads it to draw its Pull Requests rail section
 * and never calls the forge itself. Bump PULL_REQUEST_SNAPSHOT_VERSION on any breaking change.
 *
 * A Followed Pull Request is an open pull request in the Project that the gh-authenticated owner
 * authored (a Run's included) or whose review was requested from the owner.
 *
 * A failed fetch leaves the previous file in place: a snapshot is never an empty list written
 * because the forge could not be read. A reader tells a stale snapshot by `takenAt` against
 * `tickIntervalSeconds`.
 */
export const PULL_REQUEST_SNAPSHOT_VERSION = 1;

export const PullRequestSchema = z.object({
  url: z.string().url(),
  number: z.number().int().positive(),
  title: z.string(),
  /** The forge's own last-updated time of the pull request; absent when the forge did not give it. */
  updatedAt: z.string().datetime().optional(),
  authorLogin: z.string().optional(),
  ownerIsAuthor: z.boolean(),
  reviewRequested: z.boolean(),
  headBranch: z.string(),
  baseBranch: z.string(),
  draft: z.boolean(),
  mergeable: z.enum(['mergeable', 'conflicting', 'unknown']),
  checks: z.enum(['passing', 'failing', 'pending', 'none']),
  /** Names of the checks that failed; empty unless `checks` is `failing`. */
  failingChecks: z.array(z.string()),
  reviewDecision: z.enum(['approved', 'changes-requested', 'review-required']).optional(),
  unresolvedThreads: z.number().int().min(0),
  outdatedThreads: z.number().int().min(0),
  /** The owner has a draft (pending) review on this pull request. */
  pendingDraftReview: z.boolean(),
});
export type PullRequest = z.infer<typeof PullRequestSchema>;

export const PullRequestSnapshotSchema = z.object({
  version: z.literal(PULL_REQUEST_SNAPSHOT_VERSION),
  /** The Project, `owner/name`. */
  repo: z.string(),
  /** When the forge was read. */
  takenAt: z.string().datetime(),
  /** The tick interval in effect, in seconds. */
  tickIntervalSeconds: z.number().int().positive(),
  pullRequests: z.array(PullRequestSchema),
});
export type PullRequestSnapshot = z.infer<typeof PullRequestSnapshotSchema>;
