import { resolve } from 'node:path';
import { CODER_SKILLS } from '../context/profile.ts';
import type { HostState } from '../contracts/host-state.ts';
import type { Mode, RepoConfig } from '../contracts/repo-config.ts';
import { requiresPrGate, requiresTicketGate } from '../contracts/repo-config.ts';
import {
  ACTIVE_STATUSES,
  type FailureKind,
  type NeedsHumanReason,
  type RunRecord,
} from '../contracts/run.ts';
import type { MemoryReachability } from '../runner/memory.ts';
import {
  MAX_CONFLICT_FAILURES,
  lastFailure,
  trailingConflictFailures,
} from '../trigger/conflict-streak.ts';

/**
 * What an interactive agent (Claude Code, OpenCode) needs to know before working in a repository:
 * whether Fractory runs it, its Mode, and which branches belong to the factory right now. Pure, so
 * the answer comes from code, not from the agent reading the registry.
 */
export interface RepoStatus {
  repoPath: string;
  /** `.fractory.json` exists and the repo is listed in `~/.fractory/config.json`. */
  managed: boolean;
  /** `.fractory.json` exists but the repo is not in the factory config: no tick ever runs it. */
  configuredOnly: boolean;
  mode?: Mode;
  ticketGate?: boolean;
  /** The Context Profile the repository's Flow maps to; absent when it has none. */
  contextProfile?: { name: string; skills: number; rules: number };
  /** What every Flow Run's worker is given, before the repository's profile adds to it. */
  coderBaseline?: { skills: number };
  /** Whether the ai-memory server answers right now; `unknown` when the check itself failed. */
  memory?: MemoryReachability;
  prGate?: boolean;
  autoMerge?: boolean;
  activeRuns: {
    id: string;
    status: string;
    ticketRef: string;
    branch: string;
    worktreePath?: string;
  }[];
  /** The latest Run of each Ticket, when it failed: what it failed on (absent on older records). */
  failedRuns: { id: string; ticketRef: string; kind?: FailureKind }[];
  /** Open PRs Fractory made: a review comment or red CI starts a follow-up Run on that branch. */
  openPrs: { ticketRef: string; branch: string; prUrl: string }[];
  /**
   * Held Tickets from the last tick: Ready, but not started because of their blockers. `holds`
   * says why each blocker holds it; host states written before it existed carry only `blockers`.
   */
  waitingOnBlockers: {
    ticketRef: string;
    blockers: string[];
    holds?: { blocker: string; reason: string }[];
  }[];
  /** Open PRs whose `conflict` Runs failed repeatedly: no more are queued until the owner re-runs. */
  conflictStopped: { ticketRef: string; prUrl: string; lastFailure: string }[];
  needsHuman: {
    ticketRef: string;
    reason: NeedsHumanReason;
    question: string;
    runId: string;
    /** The owner has answered; the next tick queues the Run that carries the Answer. */
    answered?: boolean;
  }[];
  /** Every branch an agent must not commit to, push to, check out or rebase by hand. */
  factoryBranches: string[];
}

/** Latest Run per Ticket, for one repository. */
export const latestPerTicket = (runs: RunRecord[], repoPath: string): RunRecord[] => {
  const latest = new Map<string, RunRecord>();
  for (const run of runs) {
    if (resolve(run.repoPath) !== repoPath) continue;
    const seen = latest.get(run.ticketRef);
    if (!seen || seen.createdAt < run.createdAt) latest.set(run.ticketRef, run);
  }
  return [...latest.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
};

export const repoStatus = (input: {
  repoPath: string;
  config: RepoConfig | undefined;
  factoryRepos: string[];
  runs: RunRecord[];
  /** `heldTickets` of the last tick's host state, for every repo. */
  heldTickets?: HostState['heldTickets'];
  /** Run ids with an answer request in the registry dir. The caller reads them; this stays pure. */
  answeredRunIds?: readonly string[];
  /** The caller checks the server; absent reads as unknown. */
  memory?: MemoryReachability;
}): RepoStatus => {
  const repoPath = resolve(input.repoPath);
  const listed = input.factoryRepos.some((r) => resolve(r) === repoPath);
  const { config } = input;
  const status: RepoStatus = {
    repoPath,
    managed: config !== undefined && listed,
    configuredOnly: config !== undefined && !listed,
    activeRuns: [],
    failedRuns: [],
    openPrs: [],
    waitingOnBlockers: [],
    needsHuman: [],
    conflictStopped: [],
    factoryBranches: [],
  };
  if (!config) return status;
  status.mode = config.mode;
  status.ticketGate = requiresTicketGate(config);
  status.prGate = requiresPrGate(config);
  status.autoMerge = config.mode === 'personal';
  status.coderBaseline = { skills: CODER_SKILLS.length };
  status.memory = input.memory ?? 'unknown';
  const profileName = config.flowContext?.[config.flow];
  const profile = profileName === undefined ? undefined : config.contextProfiles?.[profileName];
  if (profileName !== undefined && profile) {
    status.contextProfile = {
      name: profileName,
      skills: profile.skills.length,
      rules: profile.rules.length,
    };
  }

  const answered = new Set(input.answeredRunIds ?? []);
  const branches = new Set<string>();
  for (const run of latestPerTicket(input.runs, repoPath)) {
    if (ACTIVE_STATUSES.includes(run.status)) {
      status.activeRuns.push({
        id: run.id,
        status: run.status,
        ticketRef: run.ticketRef,
        branch: run.branch,
        ...(run.worktreePath && { worktreePath: run.worktreePath }),
      });
      branches.add(run.branch);
      continue;
    }
    if (run.status === 'failed') {
      status.failedRuns.push({
        id: run.id,
        ticketRef: run.ticketRef,
        ...(run.failure && { kind: run.failure.kind }),
      });
    }
    const prOpen = run.prUrl && run.prState !== 'MERGED' && run.prState !== 'CLOSED';
    if (prOpen && run.prUrl) {
      status.openPrs.push({ ticketRef: run.ticketRef, branch: run.branch, prUrl: run.prUrl });
      branches.add(run.branch);
    }
    if (run.status === 'needs-human' && run.result?.outcome === 'needs-human') {
      status.needsHuman.push({
        ticketRef: run.ticketRef,
        reason: run.result.reason,
        question: run.result.question,
        runId: run.id,
        ...(answered.has(run.id) && { answered: true }),
      });
    }
  }
  // A failed Run carries no PR url: the Ticket's earlier Runs know the open PR.
  for (const ref of new Set(
    input.runs.filter((r) => r.repoPath === repoPath).map((r) => r.ticketRef),
  )) {
    const ticketRuns = input.runs.filter((r) => r.repoPath === repoPath && r.ticketRef === ref);
    const streak = trailingConflictFailures(ticketRuns);
    const last = streak.at(-1);
    const pr = [...ticketRuns].reverse().find((r) => r.prUrl);
    if (
      last &&
      pr?.prUrl &&
      streak.length >= MAX_CONFLICT_FAILURES &&
      pr.prState !== 'MERGED' &&
      pr.prState !== 'CLOSED'
    ) {
      status.conflictStopped.push({
        ticketRef: ref,
        prUrl: pr.prUrl,
        lastFailure: lastFailure(last),
      });
    }
  }
  status.waitingOnBlockers = (input.heldTickets ?? [])
    .filter((held) => resolve(held.repoPath) === repoPath)
    .map(({ ticketRef, blockers, holds }) => ({ ticketRef, blockers, ...(holds && { holds }) }));
  status.factoryBranches = [...branches].sort();
  return status;
};

export const formatStatus = (s: RepoStatus): string => {
  if (!s.managed && !s.configuredOnly) return `${s.repoPath}: not a Fractory repository.`;
  const lines = [
    `${s.repoPath}: ${s.managed ? 'managed by Fractory' : 'has .fractory.json but is not in ~/.fractory/config.json (no tick runs it)'}`,
    `Mode: ${s.mode}. Ticket Gate ${s.ticketGate ? 'on' : 'off'}, PR Gate ${s.prGate ? 'on' : 'off'}, auto-merge ${s.autoMerge ? 'on' : 'off'}.`,
  ];
  if (s.coderBaseline) {
    lines.push(
      `Coder Baseline: ${s.coderBaseline.skills} skills, ponytail, owner rules, memory pages. ai-memory: ${s.memory ?? 'unknown'}.`,
    );
  }
  if (s.contextProfile) {
    const { name, skills, rules } = s.contextProfile;
    lines.push(
      `Context Profile: ${name} (${skills} skill${skills === 1 ? '' : 's'}, ${rules} rules file${rules === 1 ? '' : 's'}).`,
    );
  }
  const section = (title: string, items: string[]): void => {
    lines.push(`${title}: ${items.length === 0 ? 'none' : ''}`);
    for (const item of items) lines.push(`  - ${item}`);
  };
  section(
    'Active Runs',
    s.activeRuns.map((r) => `${r.ticketRef} ${r.status} on ${r.branch}`),
  );
  section(
    'Failed Runs',
    s.failedRuns.map((r) => `${r.ticketRef} ${r.id}${r.kind ? ` failed on ${r.kind}` : ''}`),
  );
  section(
    'Open factory PRs',
    s.openPrs.map((p) => `${p.ticketRef} ${p.prUrl} (${p.branch})`),
  );
  section(
    'Waiting on blockers',
    s.waitingOnBlockers.map(
      (w) =>
        `${w.ticketRef} held by ${
          w.holds
            ? w.holds.map((h) => `${h.blocker} (${h.reason})`).join(', ')
            : w.blockers.join(', ')
        }`,
    ),
  );
  section('Waiting on the owner', [
    ...s.needsHuman.map(
      (n) =>
        `${n.ticketRef} ${n.reason}: ${n.question}${n.answered ? ' (answered, waiting for the next tick)' : ''}`,
    ),
    ...s.conflictStopped.map(
      (c) =>
        `${c.ticketRef} ${c.prUrl} conflicts and its conflict Runs failed repeatedly; re-run the Ticket to retry. Last failure: ${c.lastFailure}`,
    ),
  ]);
  section('Hands-off branches', s.factoryBranches);
  return lines.join('\n');
};

/** Host Limits state from the last tick: Held or not, why, since when, readings, queued Runs. */
export const formatHost = (host: HostState | undefined, now: Date): string => {
  if (!host) return 'Host: no tick has written the host state yet.';
  const queued = `${host.queued} Run${host.queued === 1 ? '' : 's'} queued`;
  const lines: string[] = [];
  if (host.held) {
    const minutes = host.heldSince
      ? Math.max(0, Math.round((now.getTime() - Date.parse(host.heldSince)) / 60_000))
      : undefined;
    lines.push(
      `Host: queue Held${minutes === undefined ? '' : ` ${minutes} min`}: ${host.reason ?? 'unknown reason'} (${queued}).`,
    );
  } else {
    lines.push(`Host: queue not Held (${queued}).`);
  }
  const r = host.readings;
  if (r) {
    const parts = [
      r.loadPerCore !== undefined && `CPU load ${r.loadPerCore.toFixed(2)} per core`,
      r.loadAvgPerCore !== undefined && `load average ${r.loadAvgPerCore.toFixed(2)} per core`,
      r.hostMemoryFreeGb !== undefined && `host memory ${r.hostMemoryFreeGb.toFixed(1)} GB free`,
      r.dockerMemoryFreeGb !== undefined &&
        `Docker memory ${r.dockerMemoryFreeGb.toFixed(1)} GB free`,
      !r.dockerReachable && 'Docker not reachable',
    ].filter(Boolean);
    lines.push(`Readings at ${r.checkedAt}: ${parts.join(', ') || 'none'}.`);
  }
  lines.push(`Updated ${host.updatedAt}.`);
  return lines.join('\n');
};
