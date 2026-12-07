import { join } from 'node:path';
import { z } from 'zod';
import { ModeSchema } from './repo-config.ts';
import { TicketRefSchema } from './ticket.ts';

/**
 * The Run registry is the public contract between Fractory (writer) and the
 * Agent Manager fork (reader): one JSON file per Run at `<registryDir>/<id>.json`.
 * Bump RUN_RECORD_VERSION on any breaking change (see ADR 0002).
 */
export const RUN_RECORD_VERSION = 1;

export const TriggerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ticket-ready') }),
  z.object({ kind: z.literal('ci-failed'), prNumber: z.number().int(), headSha: z.string() }),
  z.object({
    kind: z.literal('review-comment'),
    prNumber: z.number().int(),
    commentId: z.string(),
  }),
  /** The open PR turned `CONFLICTING` with the base branch at `baseSha`: bring the branch up to date. */
  z.object({ kind: z.literal('conflict'), prNumber: z.number().int(), baseSha: z.string().min(1) }),
  z.object({ kind: z.literal('manual') }),
  /** The owner answered the `needs-human` question of Run `runId` (Spec 0005). */
  z.object({ kind: z.literal('answer'), runId: z.string().min(1) }),
  /**
   * The Run's base branch (`baseBranch`) moved from `fromSha` to `tipSha`: rebase the branch onto
   * the new tip and push it, nothing else (Spec 0004).
   */
  z.object({
    kind: z.literal('restack'),
    fromSha: z.string().min(1),
    tipSha: z.string().min(1),
  }),
  /**
   * A repository's pre-push hook refused the push of `headSha` from Run `runId`: fix what its
   * output (in that Run's summary) names, on the same branch.
   */
  z.object({
    kind: z.literal('hook-refused'),
    runId: z.string().min(1),
    headSha: z.string().min(1),
  }),
  /** Attempt `attempt` at recovering failed Run `runId` (Spec 0011). */
  z.object({ kind: z.literal('recovery'), runId: z.string().min(1), attempt: z.number().int() }),
]);
export type Trigger = z.infer<typeof TriggerSchema>;

/** What a failed Run failed on (Spec 0011). */
export const FailureKindSchema = z.enum([
  'infra',
  'publish',
  'restack',
  'timeout',
  'flow',
  'agent',
]);
export type FailureKind = z.infer<typeof FailureKindSchema>;

export const RunFailureSchema = z.object({
  kind: FailureKindSchema,
  /** Set on a failed Recovery Run, and on the original once its recoveries are spent. */
  recovery: z
    .object({ attempt: z.number().int(), of: z.number().int(), spent: z.boolean() })
    .optional(),
});
export type RunFailure = z.infer<typeof RunFailureSchema>;

/** What a running Run is doing now; cleared when the Run ends. */
export const RunActivitySchema = z.object({
  name: z.string(),
  since: z.string().datetime(),
  /** Zero-based index of `name` in `steps`. */
  step: z.number().int().nonnegative().optional(),
  steps: z.array(z.string()).optional(),
});
export type RunActivity = z.infer<typeof RunActivitySchema>;

export const NeedsHumanReasonSchema = z.enum([
  'ambiguous-spec',
  'needs-access',
  'destructive-op',
  'budget-exhausted',
]);
export type NeedsHumanReason = z.infer<typeof NeedsHumanReasonSchema>;

/** What the agent must return at the end of a Run (validated as Sandcastle structured output). */
export const RunResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('done'),
    summary: z.string(),
    /** The repository's pull request template, filled in; absent when there was none to fill. */
    pullRequestBody: z.string().optional(),
  }),
  z.object({ outcome: z.literal('failed'), summary: z.string() }),
  z.object({
    outcome: z.literal('needs-human'),
    reason: NeedsHumanReasonSchema,
    question: z.string().min(1),
  }),
]);
export type RunResult = z.infer<typeof RunResultSchema>;

/** `not-needed`: the tracker already shows the Ticket done, so the Run ended without work (not a failure). */
export const RunStatusSchema = z.enum([
  'queued',
  'running',
  'done',
  'failed',
  'needs-human',
  'not-needed',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

const TokenCount = z.number().int().nonnegative();

/** Tokens a Run's agent sessions used, summed from the agent's transcript. No currency. */
export const TokenUsageSchema = z.object({
  input: TokenCount,
  output: TokenCount,
  cacheCreation: TokenCount,
  cacheRead: TokenCount,
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

/** Why a Run has no token count. Never estimated: it is listed and counted instead. */
export const UnmeasuredReasonSchema = z.enum([
  'no-session',
  'no-transcript',
  'agent-keeps-no-transcript',
  'transcript-unreadable',
]);
export type UnmeasuredReason = z.infer<typeof UnmeasuredReasonSchema>;

/** A Run's token usage, or the reason it is unmeasured. */
export const RunTokensSchema = z.union([
  z.object({ usage: TokenUsageSchema }),
  z.object({ unmeasured: UnmeasuredReasonSchema }),
]);

export const RunRecordSchema = z.object({
  version: z.literal(RUN_RECORD_VERSION),
  id: z.string(),
  /** Idempotency key: the Trigger script never starts two Runs with the same key. */
  key: z.string(),
  ticketRef: TicketRefSchema,
  repoPath: z.string(),
  trigger: TriggerSchema,
  status: RunStatusSchema,
  branch: z.string(),
  /**
   * Branch the Run is built on: its worktree is created from it, its PR targets it and its
   * pre-push hook refuses it. Absent means the repository's base branch. Optional: still version 1.
   */
  baseBranch: z.string().min(1).optional(),
  /** Tip sha of `baseBranch` the Run started from. Optional: still version 1. */
  baseSha: z.string().min(1).optional(),
  /** Ticket Refs the Ticket was blocked by when the Run was queued; absent when none. Optional: still version 1. */
  blockedBy: z.array(TicketRefSchema).min(1).optional(),
  /** The Ticket's title as the tracker has it, in full; absent for Automation Runs. Optional: still version 1. */
  ticketTitle: z.string().optional(),
  worktreePath: z.string().optional(),
  prUrl: z.string().url().optional(),
  /** Agent conversation id captured by Sandcastle, for resume/fork. */
  sessionId: z.string().optional(),
  logPath: z.string(),
  /** Snapshot of the repo's Mode and flow when the Run was queued, so readers need no config. */
  mode: ModeSchema.optional(),
  flow: z.string().optional(),
  /** Agent profiles the flow used, as `kind@account` labels (e.g. `claude@personal`). */
  agents: z.array(z.string()).optional(),
  /** Host process running the Run, to detect dead Runs. */
  pid: z.number().int().optional(),
  /** When the host process was launched (the Run left the queue). Optional: still version 1. */
  startedAt: z.string().datetime().optional(),
  result: RunResultSchema.optional(),
  /**
   * Set when the Run was stopped for printing nothing for `idleTimeoutSeconds`, rather than
   * failing on its own terms. Optional: still version 1.
   */
  stoppedForSilence: z.object({ idleTimeoutSeconds: z.number().int().positive() }).optional(),
  /** What the Run is doing now. Optional: still version 1. */
  activity: RunActivitySchema.optional(),
  /** What a failed Run failed on. Optional: still version 1. */
  failure: RunFailureSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  /** Token usage when the Run finished, or why it is unmeasured. Optional: still version 1. */
  tokens: RunTokensSchema.optional(),
  /** Last PR state `tick` read; MERGED/CLOSED PRs are never read again. Optional: still version 1. */
  prState: z.enum(['OPEN', 'MERGED', 'CLOSED']).optional(),
  /** When cleanup removed the worktree; cleanup skips Runs that have it. Optional: still version 1. */
  cleanedAt: z.string().datetime().optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

/** The branch a Run is built on: its own base, or the repository's when it names none. */
export const runBaseBranch = (
  record: Pick<RunRecord, 'baseBranch'>,
  repoBaseBranch: string,
): string => record.baseBranch ?? repoBaseBranch;

export const ACTIVE_STATUSES: readonly RunStatus[] = ['queued', 'running'];

export const runKey = (ticketRef: string, trigger: Trigger): string => {
  switch (trigger.kind) {
    case 'ticket-ready':
      return `${ticketRef}:ticket-ready`;
    case 'ci-failed':
      return `${ticketRef}:ci-failed:${trigger.headSha}`;
    case 'conflict':
      return `${ticketRef}:conflict:${trigger.baseSha}`;
    case 'review-comment':
      return `${ticketRef}:review-comment:${trigger.commentId}`;
    case 'manual':
      return `${ticketRef}:manual:${Date.now()}`;
    case 'answer':
      return answerKey(ticketRef, trigger.runId);
    case 'restack':
      return `${ticketRef}:restack:${trigger.tipSha}`;
    case 'hook-refused':
      return `${ticketRef}:hook-refused:${trigger.headSha}`;
    case 'recovery':
      return `${ticketRef}:recovery:${trigger.runId}:${trigger.attempt}`;
  }
};

/**
 * Review comments written by the Agent Manager fork at `<registryDir>/<runId>.comments.json`
 * (atomic write). Fractory only reads this file; Agent Manager owns it. Consumption is derived
 * from existing Run keys (`am:<comment id>`), so the file is never rewritten.
 */
export const RUN_COMMENTS_VERSION = 1;

export const RunCommentSchema = z.object({
  id: z.string().min(1),
  path: z.string(),
  line: z.number().int(),
  body: z.string(),
  createdAt: z.string().datetime(),
});
export type RunComment = z.infer<typeof RunCommentSchema>;

export const RunCommentsFileSchema = z.object({
  version: z.literal(RUN_COMMENTS_VERSION),
  comments: z.array(RunCommentSchema),
});
export type RunCommentsFile = z.infer<typeof RunCommentsFileSchema>;

/**
 * Re-run requests written by Fractory Manager at `<registryDir>/<runId>.rerun.json` (atomic
 * write). Fractory only reads them and never modifies or deletes one. The Run a request creates
 * has key `<ticketRef>:rerun:<runId>`, so one request yields one Run.
 */
export const RERUN_REQUEST_VERSION = 1;

export const RerunRequestSchema = z.object({
  version: z.literal(RERUN_REQUEST_VERSION),
  requestedAt: z.string().datetime(),
});
export type RerunRequest = z.infer<typeof RerunRequestSchema>;

export const RERUN_SUFFIX = '.rerun.json';

export const rerunRequestPath = (registryDir: string, runId: string): string =>
  join(registryDir, `${runId}${RERUN_SUFFIX}`);

export const rerunKey = (ticketRef: string, runId: string): string => `${ticketRef}:rerun:${runId}`;

/**
 * Answer requests written by Fractory Manager at `<registryDir>/<runId>.answer.json` (atomic
 * write): the owner's answer to the `needs-human` question of Run `runId`. Fractory only reads
 * them and never modifies or deletes one. The Run an answer creates has key
 * `<ticketRef>:answer:<runId>`, so one answer yields one Run.
 */
export const ANSWER_REQUEST_VERSION = 1;

export const AnswerRequestSchema = z.object({
  version: z.literal(ANSWER_REQUEST_VERSION),
  answeredAt: z.string().datetime(),
  answer: z.string().min(1),
});
export type AnswerRequest = z.infer<typeof AnswerRequestSchema>;

export const ANSWER_SUFFIX = '.answer.json';

export const answerRequestPath = (registryDir: string, runId: string): string =>
  join(registryDir, `${runId}${ANSWER_SUFFIX}`);

export const answerKey = (ticketRef: string, runId: string): string =>
  `${ticketRef}:answer:${runId}`;

export const commentsFilePath = (registryDir: string, runId: string): string =>
  join(registryDir, `${runId}.comments.json`);

/** `commentId` prefix marking a review-comment Trigger that came from Agent Manager. */
export const AM_COMMENT_PREFIX = 'am:';

/** Failure Kinds an agent can fix; `agent` and `flow` fail the same way again. */
export const RECOVERABLE_KINDS: readonly FailureKind[] = ['infra', 'publish', 'restack', 'timeout'];

/**
 * A failed Run on a recoverable kind whose recoveries are not spent: a Recovery Run is, or will
 * be, on its way (Personal Mode only; Work Mode never recovers).
 */
export const isRecoverable = (run: Pick<RunRecord, 'status' | 'failure'>): boolean =>
  run.status === 'failed' &&
  run.failure !== undefined &&
  RECOVERABLE_KINDS.includes(run.failure.kind) &&
  run.failure.recovery?.spent !== true;
