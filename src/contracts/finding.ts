import { z } from 'zod';

/**
 * What `fractory doctor` reports (Spec 0006): one observation about one configured repository,
 * with the remedy the owner could apply. Findings are data; rendering is a separate function over
 * the array, so the human output and `--json` cannot disagree. A new kind is one enum entry.
 */
export const FindingKindSchema = z.enum([
  /** The Ticket's latest Run stopped `needs-human` and carries a question for the owner. */
  'needs-human',
  /** The Ticket's latest Run `failed`, or stopped `needs-human` because its budget ran out. */
  'run-failed',
  /** The repository could not be read: its directory or `.fractory.json` is missing or invalid. */
  'unreachable',
  /** The Ticket's latest Run is done and its pull request is still open, not merged. */
  'pr-unmerged',
  /** A Ready Ticket free to start has no Run and no pull request. */
  'ready-not-started',
  /** The last tick Held a Ticket on its blockers, and every one of them is now satisfied. */
  'held-unblocked',
  /** A Run's worktree is still on disk more than `staleWorktreeDays` after the Run ended. */
  'stale-worktree',
  /** The queue is Held over Host Limits; the Finding carries the reading that holds it. */
  'host-held',
  /** `fractory rebuild` would compile a dirty checkout, or one behind `origin/<baseBranch>`. */
  'rebuild-stale',
  /** Free disk is below `minDiskFreeGb`, or near it: `fractory cleanup` frees the caches. */
  'disk-low',
  /** The launchd agent is not loaded: no tick is running at all. */
  'launchd-not-loaded',
  /** Runs are queued and slots are free, for longer than the stall threshold. */
  'queue-stalled',
  /** A Run has been running far beyond its repository's usual duration. */
  'run-overlong',
  /** Nothing has merged for a long stretch while Runs are queued or pull requests are open. */
  'merge-stalled',
  /** The tick has not completed for several intervals. */
  'tick-stale',
  /** A Ticket has two Runs running or queued at once. */
  'ticket-doubled',
  /** The repository has no `sandboxImage`, so a Flow Run there is refused. */
  'no-sandbox-image',
]);
export type FindingKind = z.infer<typeof FindingKindSchema>;

/** Two values only: a third would invite argument about the middle. */
export const FindingSeveritySchema = z.enum(['needs-owner', 'informational']);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FindingSchema = z.object({
  kind: FindingKindSchema,
  /**
   * The repository the Finding concerns. A Finding about the whole machine (`host-held`,
   * `launchd-not-loaded`) names the factory home, `~/.fractory`, instead.
   */
  repoPath: z.string().min(1),
  severity: FindingSeveritySchema,
  /** What was observed, as a sentence. */
  observed: z.string().min(1),
  /** The command or step that would resolve it, as text. Doctor itself never applies it. */
  remedy: z.string().min(1),
});
export type Finding = z.infer<typeof FindingSchema>;
