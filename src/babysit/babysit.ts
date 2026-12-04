import { type RunRecord, isRecoverable } from '../contracts/run.ts';

/**
 * Babysitting: drive a repository's unfinished Tickets to merged, one at a time.
 *
 * The factory starts Runs but never retries one that failed or stopped for a human, and a Ticket
 * whose Run failed is left out of Ready, so nothing queues it again. Babysitting closes that loop:
 * for each Ticket in turn it queues a Run when there is none, waits for the Run to end, waits for
 * its change to merge, and only then moves to the next Ticket — so a Ticket is never built on a
 * base that is missing the Ticket before it.
 *
 * It reads state from the Run registry only. The tick refreshes a Run's `prState` every few
 * minutes, so no network call is needed here and the whole loop is testable with a fake clock.
 */

export type BabysitOutcome =
  /** Every Ticket reached a merged pull request. */
  | 'merged'
  /** A Run ended `failed` or `needs-human`: the owner decides what happens next. */
  | 'stopped'
  /** The deadline passed while waiting for a Run or a merge. */
  | 'timed-out';

export interface BabysitTicketResult {
  ticketRef: string;
  /** The Ticket's title from its Run record, when the Run has one. */
  ticketTitle?: string;
  outcome: BabysitOutcome;
  runId?: string;
  /** The Run's summary or question when it stopped. */
  detail?: string;
}

export interface BabysitSummary {
  outcome: BabysitOutcome;
  tickets: BabysitTicketResult[];
}

export interface BabysitDeps {
  /** Every Run in the registry, re-read on each poll. */
  listRuns: () => Promise<RunRecord[]>;
  /** Queues a manual Run on the Ticket's branch and returns it. */
  queueManualRun: (ticketRef: string) => Promise<RunRecord>;
  /** Resolves after the given delay; injected so tests need no real clock. */
  wait: (ms: number) => Promise<void>;
  now: () => Date;
  /** One line per state change, for the owner watching a terminal. */
  out: (line: string) => void;
  /**
   * Whether the tracker already considers the Ticket finished. Used only when discovering the
   * Tickets to drive: a Ticket closed by hand, or finished by work that landed another way, has a
   * failed Run as its newest and would otherwise be re-queued for nothing. Tickets the caller
   * named explicitly are never filtered. A read that fails proves nothing, so the Ticket stays.
   */
  isTicketFinished?: (ticketRef: string) => Promise<boolean>;
  /**
   * Whether failures of this repository recover (Personal Mode). Absent means they do. A read
   * that fails returns true: waiting out the deadline is safer than stopping a recovering Ticket.
   */
  recoversFailures?: (repoPath: string) => Promise<boolean>;
  /**
   * Why the Run's pull request cannot merge, or undefined when nothing blocks it. A conflict
   * the factory's `conflict` Run already failed to clear on the current base SHA is the case that
   * matters: nothing else will fix it, so the pull request would sit open until the deadline. A read that fails returns undefined, because a
   * failed read of external state proves nothing.
   */
  prBlockedReason?: (run: RunRecord) => Promise<string | undefined>;
  /**
   * The Tickets that must merge before this one, in any repository. Used to order the Tickets to
   * drive. A read that fails returns nothing: the given order stands.
   */
  blockersOf?: (ticketRef: string) => Promise<string[]>;
  /**
   * Whether the stacking rules hold the Ticket (a blocker outside the Tickets being driven has not
   * finished). A held Ticket with no Run is never started here: babysitting waits for the factory
   * to start it. A read that fails returns false, so the Ticket is not waited on forever.
   */
  isHeld?: (ticketRef: string) => Promise<boolean>;
}

export interface BabysitInput {
  /** Resolved paths of the repositories whose unfinished Tickets are discovered when none is named. */
  repoPaths: string[];
  /** The Tickets to drive, from any repository; ordered blockers first. Empty means every unfinished Ticket. */
  tickets?: string[];
  pollMs: number;
  /** Deadline for one Ticket: from queueing its Run to its change merging. */
  perTicketMs: number;
  deps: BabysitDeps;
}

const byCreatedAt = (a: RunRecord, b: RunRecord): number => a.createdAt.localeCompare(b.createdAt);

const ACTIVE = new Set(['queued', 'running']);

/** A failed Run whose recovery is still to come or under way: the Ticket is in flight. */
const recovering = async (deps: BabysitDeps, run: RunRecord): Promise<boolean> =>
  isRecoverable(run) && (await deps.recoversFailures?.(run.repoPath).catch(() => true)) !== false;

/** A stopped Run whose Ticket the tracker already calls done needs nobody. A failed read proves nothing. */
const ticketDone = async (deps: BabysitDeps, run: RunRecord): Promise<boolean> =>
  STOPPED.has(run.status) &&
  (await deps.isTicketFinished?.(run.ticketRef).catch(() => false)) === true;
const STOPPED = new Set(['failed', 'needs-human']);

/** The Ticket's newest Run (a ref names one repository), or undefined when it has none. */
export const latestRun = (runs: RunRecord[], ticketRef: string): RunRecord | undefined =>
  runs
    .filter((r) => r.ticketRef === ticketRef)
    .sort(byCreatedAt)
    .at(-1);

/** A Ticket is settled once its newest Run is `done` and that Run's pull request has merged. */
export const isSettled = (run: RunRecord | undefined): boolean =>
  run?.status === 'done' && run.prState === 'MERGED';

/**
 * Tickets this repository has not finished, oldest Run first: the newest Run is active, stopped, or
 * done with a pull request that has not merged. A Ticket whose newest Run is `done` and merged is
 * left out, and so is one with no Run at all — babysitting never starts work the factory has not
 * been asked for.
 */
export const unfinishedTickets = (runs: RunRecord[], repoPaths: string | string[]): string[] => {
  const paths = [repoPaths].flat();
  const latest = new Map<string, RunRecord>();
  for (const run of runs.filter((r) => paths.includes(r.repoPath)).sort(byCreatedAt)) {
    latest.set(run.ticketRef, run);
  }
  return [...latest.values()]
    .filter((run) => !isSettled(run) && run.prState !== 'CLOSED')
    .sort(byCreatedAt)
    .map((run) => run.ticketRef);
};

const detailOf = (run: RunRecord): string | undefined => {
  const result = run.result;
  if (!result) return undefined;
  const text = result.outcome === 'needs-human' ? result.question : result.summary;
  return text.replace(/\s+/g, ' ').trim() || undefined;
};

/** The Ticket's ref, followed by its title in parentheses when the Run records one. */
const named = (ticketRef: string, run: RunRecord | undefined): string =>
  run?.ticketTitle ? `${ticketRef} (${run.ticketTitle})` : ticketRef;

const short = (id: string): string => id.slice(0, 8);

/**
 * Drives one Ticket: adopt or queue its Run, wait for the Run to end, then wait for the merge.
 * Returns as soon as the Ticket is settled, a Run stops, or the deadline passes.
 */
const babysitTicket = async (
  input: BabysitInput,
  ticketRef: string,
): Promise<BabysitTicketResult> => {
  const { deps, pollMs, perTicketMs } = input;
  const deadline = deps.now().getTime() + perTicketMs;

  let run = latestRun(await deps.listRuns(), ticketRef);
  let label = named(ticketRef, run);
  const titled = (r: RunRecord | undefined) =>
    r?.ticketTitle ? { ticketTitle: r.ticketTitle } : {};
  if (isSettled(run)) {
    deps.out(`${label}: already merged`);
    return { ticketRef, ...titled(run), outcome: 'merged', ...(run && { runId: run.id }) };
  }

  if (run && ACTIVE.has(run.status)) {
    deps.out(`${label}: adopting Run ${short(run.id)} (${run.status})`);
  } else if (!run && (await deps.isHeld?.(ticketRef).catch(() => false))) {
    // The stacking rules hold it: the factory starts it when its blockers are done, not babysitting.
    deps.out(`${label}: held by its blockers, waiting for the factory to start it`);
    while (deps.now().getTime() < deadline) {
      await deps.wait(pollMs);
      if (latestRun(await deps.listRuns(), ticketRef)) {
        return babysitTicket(
          { ...input, perTicketMs: Math.max(0, deadline - deps.now().getTime()) },
          ticketRef,
        );
      }
    }
    deps.out(`${label}: still held at the deadline`);
    return { ticketRef, outcome: 'timed-out' };
  } else if (run && (await ticketDone(deps, run))) {
    deps.out(`${label}: Run ${short(run.id)} ${run.status}, but the Ticket is done`);
    return { ticketRef, ...titled(run), outcome: 'merged', runId: run.id };
  } else if (run && (await recovering(deps, run))) {
    deps.out(`${label}: Run ${short(run.id)} failed, waiting for its Recovery Run`);
  } else if (!run || STOPPED.has(run.status)) {
    // A Run that stopped is never retried by the factory: ask for a new one on the same branch.
    run = await deps.queueManualRun(ticketRef);
    label = named(ticketRef, run);
    deps.out(`${label}: queued Run ${short(run.id)}`);
  } else {
    deps.out(`${label}: Run ${short(run.id)} is done, waiting for the merge`);
  }

  const runId = run.id;
  while (deps.now().getTime() < deadline) {
    const current = latestRun(await deps.listRuns(), ticketRef);
    label = named(ticketRef, current ?? run);
    if (current && current.id !== runId && ACTIVE.has(current.status)) {
      // A follow-up Run (red checks, a review comment) took over: that is the one to wait for.
      deps.out(`${label}: ${current.trigger.kind} Run ${short(current.id)} took over`);
      return babysitTicket(
        { ...input, perTicketMs: Math.max(0, deadline - deps.now().getTime()) },
        ticketRef,
      );
    }
    if (current && (await ticketDone(deps, current))) {
      deps.out(`${label}: Run ${short(current.id)} ${current.status}, but the Ticket is done`);
      return { ticketRef, ...titled(current), outcome: 'merged', runId: current.id };
    }
    if (current && STOPPED.has(current.status) && !(await recovering(deps, current))) {
      deps.out(`${label}: Run ${short(current.id)} ${current.status}`);
      const detail = detailOf(current);
      return {
        ticketRef,
        ...titled(current),
        outcome: 'stopped',
        runId: current.id,
        ...(detail !== undefined && { detail }),
      };
    }
    if (isSettled(current)) {
      deps.out(`${label}: merged`);
      return { ticketRef, ...titled(current), outcome: 'merged', runId: current?.id ?? runId };
    }
    if (current?.status === 'done' && current.prUrl && deps.prBlockedReason) {
      const reason = await deps.prBlockedReason(current).catch(() => undefined);
      if (reason !== undefined) {
        deps.out(`${label}: ${reason}`);
        return {
          ticketRef,
          ...titled(current),
          outcome: 'stopped',
          runId: current.id,
          detail: reason,
        };
      }
    }
    await deps.wait(pollMs);
  }
  deps.out(`${label}: still unfinished at the deadline`);
  return { ticketRef, ...titled(run), outcome: 'timed-out', runId };
};

/** The unfinished Tickets of a repository, minus the ones the tracker already calls finished. */
const discover = async (repoPaths: string[], deps: BabysitDeps): Promise<string[]> => {
  const candidates = unfinishedTickets(await deps.listRuns(), repoPaths);
  const { isTicketFinished } = deps;
  if (!isTicketFinished) return candidates;
  const kept: string[] = [];
  for (const ticketRef of candidates) {
    // A failed read proves nothing: keep the Ticket rather than assume it is finished.
    const finished = await isTicketFinished(ticketRef).catch(() => false);
    if (finished) {
      deps.out(`${ticketRef}: skipped, the tracker already calls it finished`);
      continue;
    }
    kept.push(ticketRef);
  }
  return kept;
};

/**
 * Orders Tickets blockers first. Blockers outside the list are ignored (the stacking rules hold
 * the Ticket until they are done); the given order breaks ties and a cycle keeps its given order.
 */
export const orderByBlockers = async (
  tickets: string[],
  blockersOf?: (ticketRef: string) => Promise<string[]>,
): Promise<string[]> => {
  if (!blockersOf) return tickets;
  const inList = new Set(tickets);
  const blockers = new Map<string, string[]>();
  for (const t of tickets) {
    const read = await blockersOf(t).catch(() => []);
    blockers.set(
      t,
      read.filter((b) => inList.has(b) && b !== t),
    );
  }
  const ordered: string[] = [];
  const placed = new Set<string>();
  while (ordered.length < tickets.length) {
    const next =
      tickets.find((t) => !placed.has(t) && blockers.get(t)?.every((b) => placed.has(b))) ??
      tickets.find((t) => !placed.has(t));
    if (next === undefined) break;
    placed.add(next);
    ordered.push(next);
  }
  return ordered;
};

/**
 * Babysits the given Tickets, blockers first, stopping at the first one that needs the owner: the next
 * Ticket would be built on a base without this one's change, which is how a batch of dependent
 * Tickets fails together.
 */
export const babysit = async (input: BabysitInput): Promise<BabysitSummary> => {
  const { deps } = input;
  const wanted = input.tickets?.length ? input.tickets : await discover(input.repoPaths, deps);
  const tickets = await orderByBlockers([...new Set(wanted)], deps.blockersOf);
  if (tickets.length === 0) {
    deps.out('Nothing to babysit: every Ticket with a Run has merged.');
    return { outcome: 'merged', tickets: [] };
  }
  deps.out(`Babysitting ${tickets.length} Ticket(s): ${tickets.join(', ')}`);

  const results: BabysitTicketResult[] = [];
  for (const ticketRef of tickets) {
    const result = await babysitTicket(input, ticketRef);
    results.push(result);
    if (result.outcome !== 'merged') return { outcome: result.outcome, tickets: results };
  }
  deps.out('All Tickets merged.');
  return { outcome: 'merged', tickets: results };
};

export const formatBabysitSummary = (summary: BabysitSummary): string => {
  const lines = summary.tickets.map((t) => {
    const parts = [
      `${t.ticketTitle ? `${t.ticketRef} (${t.ticketTitle})` : t.ticketRef}: ${t.outcome}`,
    ];
    if (t.runId) parts.push(`Run ${short(t.runId)}`);
    if (t.detail) parts.push(t.detail);
    return `  - ${parts.join(' · ')}`;
  });
  const head =
    summary.outcome === 'merged'
      ? `Babysitting finished: ${summary.tickets.length} Ticket(s) merged.`
      : `Babysitting ${summary.outcome === 'stopped' ? 'stopped: a Run needs the owner.' : 'timed out.'}`;
  return [head, ...lines].join('\n');
};
