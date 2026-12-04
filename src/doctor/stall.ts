import type { Finding } from '../contracts/finding.ts';
import type { HostState } from '../contracts/host-state.ts';
import { ACTIVE_STATUSES, type RunRecord } from '../contracts/run.ts';
import { TICK_INTERVAL_SECONDS } from '../trigger/launchd.ts';

const MIN_MS = 60 * 1000;
/** Queued Runs with free slots for this long mean the tick is not starting them. */
const QUEUE_STALL_MS = 30 * MIN_MS;
/** Nothing merged for this long while work is queued or open. */
const MERGE_STALL_MS = 6 * 60 * MIN_MS;
/** A tick that has not completed for this many intervals. */
const TICK_STALE_INTERVALS = 3;
/** A Run is overlong past this many times its repository's median, and never below the floor. */
const OVERLONG_FACTOR = 3;
const OVERLONG_FLOOR_MS = 60 * MIN_MS;
/** Fewer finished Runs than this is no history to call a duration usual. */
const MIN_HISTORY = 3;

const ms = (iso: string): number => new Date(iso).getTime();
const minutes = (n: number): string => `${Math.round(n / MIN_MS)} min`;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/**
 * Findings that say the factory has stopped making progress, from the Run registry and the last
 * tick's host state alone. Pure. A Run's duration counts from `startedAt`. Ceiling: a Run recorded
 * before that field existed counts its elapsed time from creation (queue time included) and is left
 * out of the median; it ages out as new Runs finish.
 */
export const stallFindings = (input: {
  runs: RunRecord[];
  host: HostState | undefined;
  home: string;
  now: Date;
  maxConcurrentRuns: number;
}): Finding[] => {
  const { runs, host, home, maxConcurrentRuns } = input;
  const now = input.now.getTime();
  const findings: Finding[] = [];
  const queued = runs.filter((r) => r.status === 'queued');
  const running = runs.filter((r) => r.status === 'running');

  const oldestQueued = Math.min(...queued.map((r) => ms(r.createdAt)));
  if (
    queued.length > 0 &&
    running.length < maxConcurrentRuns &&
    now - oldestQueued > QUEUE_STALL_MS
  ) {
    const why = host?.held && host.reason ? ` The queue is Held: ${host.reason}.` : '';
    findings.push({
      kind: 'queue-stalled',
      repoPath: home,
      severity: 'needs-owner',
      observed: `${queued.length} Run${queued.length === 1 ? ' is' : 's are'} queued, ${running.length} of ${maxConcurrentRuns} slots in use, and the oldest has waited ${minutes(now - oldestQueued)}.${why}`,
      remedy: host?.held
        ? 'Free what the Hold reason names, or raise that limit with `fractory limits set`; the next tick reads the host again.'
        : '`fractory doctor` for the tick, then `fractory tick` to start the queue by hand.',
    });
  }

  for (const run of running) {
    const history = runs
      .filter(
        (r) => r.repoPath === run.repoPath && r.status === 'done' && r.finishedAt && r.startedAt,
      )
      .map((r) => ms(r.finishedAt as string) - ms(r.startedAt as string));
    if (history.length < MIN_HISTORY) continue;
    const usual = median(history);
    const elapsed = now - ms(run.startedAt ?? run.createdAt);
    if (elapsed > Math.max(OVERLONG_FACTOR * usual, OVERLONG_FLOOR_MS)) {
      findings.push({
        kind: 'run-overlong',
        repoPath: run.repoPath,
        severity: 'needs-owner',
        observed: `${run.ticketRef}: Run ${run.id} has been running ${minutes(elapsed)}; the usual for this repository is ${minutes(usual)}.`,
        remedy: `Read the log at ${run.logPath}; if the agent is stuck, \`fractory tick\` marks a dead Run failed, then \`fractory run ${run.ticketRef}\`.`,
      });
    }
  }

  const openPrs = runs.filter(
    (r) => r.status === 'done' && r.prUrl && r.prState !== 'MERGED' && r.prState !== 'CLOSED',
  );
  const merges = runs.filter((r) => r.prState === 'MERGED').map((r) => ms(r.updatedAt));
  if (merges.length > 0 && (queued.length > 0 || openPrs.length > 0)) {
    const last = Math.max(...merges);
    if (now - last > MERGE_STALL_MS) {
      findings.push({
        kind: 'merge-stalled',
        repoPath: home,
        severity: 'needs-owner',
        observed: `Nothing has merged for ${minutes(now - last)} while ${queued.length} Run${queued.length === 1 ? ' is' : 's are'} queued and ${openPrs.length} pull request${openPrs.length === 1 ? ' is' : 's are'} open.`,
        remedy:
          'Review and merge the open pull requests (`fractory doctor` lists them), or find what holds the queue.',
      });
    }
  }

  if (host && now - ms(host.updatedAt) > TICK_STALE_INTERVALS * TICK_INTERVAL_SECONDS * 1000) {
    findings.push({
      kind: 'tick-stale',
      repoPath: home,
      severity: 'needs-owner',
      observed: `The last tick completed ${minutes(now - ms(host.updatedAt))} ago, more than ${TICK_STALE_INTERVALS} intervals of ${TICK_INTERVAL_SECONDS} seconds.`,
      remedy:
        'Check the tick agent with `fractory launchd install`, and the tick log for an error or a hang.',
    });
  }

  const byTicket = new Map<string, RunRecord[]>();
  for (const r of runs) {
    if (!ACTIVE_STATUSES.includes(r.status)) continue;
    byTicket.set(r.ticketRef, [...(byTicket.get(r.ticketRef) ?? []), r]);
  }
  for (const [ticketRef, active] of byTicket) {
    if (active.length < 2) continue;
    findings.push({
      kind: 'ticket-doubled',
      repoPath: active[0]?.repoPath ?? home,
      severity: 'needs-owner',
      observed: `${ticketRef} has ${active.length} Runs active at once: ${active.map((r) => `${r.id} (${r.status})`).join(', ')}.`,
      remedy:
        'Let one finish and mark the other failed, or remove the queued Run record; two Runs push the same branch.',
    });
  }
  return findings;
};
