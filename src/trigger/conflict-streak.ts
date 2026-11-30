import type { RunRecord } from '../contracts/run.ts';

/** Consecutive failed `conflict` Runs on one pull request after which no more are queued. */
export const MAX_CONFLICT_FAILURES = 2;

/**
 * The failed `conflict` Runs that end a Ticket's Runs, newest last. Any other Run after them (the
 * owner re-running the Ticket) resets the count, so it is the owner who restarts the retries.
 */
export const trailingConflictFailures = (ticketRuns: readonly RunRecord[]): RunRecord[] => {
  const sorted = [...ticketRuns].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const streak: RunRecord[] = [];
  for (const run of sorted.reverse()) {
    if (run.trigger.kind !== 'conflict' || run.status !== 'failed') break;
    streak.unshift(run);
  }
  return streak;
};

/** The last failure's summary, for `fractory status`. */
export const lastFailure = (run: RunRecord): string =>
  run.result?.outcome === 'failed' ? run.result.summary : 'no summary recorded';
