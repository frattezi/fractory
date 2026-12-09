import { dirname, join } from 'node:path';
import type { AutomationRunRecord } from '../contracts/automation.ts';
import type { FactoryConfig } from '../contracts/factory-config.ts';
import { HOST_STATE_VERSION, type HostState } from '../contracts/host-state.ts';
import { PULL_REQUEST_SNAPSHOT_VERSION } from '../contracts/pull-request-snapshot.ts';
import { type Mode, type RepoConfig, recoveryLimit } from '../contracts/repo-config.ts';
import type { TicketSourceConfig } from '../contracts/repo-config.ts';
import {
  AM_COMMENT_PREFIX,
  RECOVERABLE_KINDS,
  type RunRecord,
  type Trigger,
  answerKey,
  isRecoverable,
  rerunKey,
  runKey,
} from '../contracts/run.ts';
import type { TicketRef, TicketSource } from '../contracts/ticket.ts';
import type { BranchTip } from '../github/branch.ts';
import { type Gh, feedbackItems, summarizeChecks } from '../github/gh.ts';
import {
  byTicketOrder,
  describeHold,
  ownerMustFix,
  ownsRef,
  readBlockers,
  resolveDependencies,
} from '../policy/dependencies.ts';
import { fairLaunchOrder } from '../policy/launch-order.ts';
import { assertOutboundAllowed } from '../policy/outbound.ts';
import { type HostLoad, checkResources } from '../policy/resources.ts';
import { mayAutoMerge } from '../policy/workflow.ts';
import { listAnswerRequests, readAnswerRequest } from '../registry/answers.ts';
import { AutomationStore } from '../registry/automations.ts';
import { consumedCommentIds, pendingComments, readRunComments } from '../registry/comments.ts';
import { readHostState, writeHostState } from '../registry/host-state.ts';
import { writePullRequestSnapshot } from '../registry/pull-request-snapshot.ts';
import type { RunRegistry } from '../registry/registry.ts';
import { listRerunRequests } from '../registry/reruns.ts';
import { recordTicketsSnapshot, ticketsSnapshotPath } from '../registry/tickets-snapshot.ts';
import { pruneAutomationRuns } from './automation-prune.ts';
import { acceptAutomationRequests } from './automations.ts';
import { MAX_CONFLICT_FAILURES, trailingConflictFailures } from './conflict-streak.ts';
import { TICK_INTERVAL_SECONDS } from './launchd.ts';
import { type QueueInput, branchFor, queueRun, readTicketFacts } from './queue.ts';
import { type Logger, type PidState, acquireLock } from './support.ts';

export interface TickDeps {
  factory: FactoryConfig;
  registry: RunRegistry;
  loadRepoConfig(repoPath: string): Promise<RepoConfig>;
  createTicketSource(config: TicketSourceConfig, mode: Mode): TicketSource;
  gh: Gh;
  /** Reads a branch's tip on the repository's remote, to notice a stacked base that moved. */
  branchTip: BranchTip;
  launchRun(record: RunRecord, config: RepoConfig): Promise<void>;
  /** Starts a queued Automation Run's host process, recording its pid and `running`. */
  launchAutomationRun(record: AutomationRunRecord): Promise<void>;
  checkPid(pid: number): PidState;
  now(): Date;
  newId(): string;
  log: Logger;
  /** Reads the host before each launch when `factory.resources` is on. */
  hostLoad?: () => Promise<HostLoad>;
  /** Runs after the tick while the lock is still held (worktree cleanup). */
  afterTick?: () => Promise<void>;
}

export interface TickSummary {
  locked: boolean;
  markedDead: string[];
  queued: string[];
  launched: string[];
  merged: string[];
  ticketsDone: string[];
  errors: number;
  /** Held Tickets: Ready Tickets not queued this tick because of their blockers. */
  heldTickets: NonNullable<HostState['heldTickets']>;
  /** Why queued Runs were held back this tick by the resource limits. */
  held?: string;
  /** Automation requests read this tick (Spec 0003). */
  automations: {
    queued: string[];
    refused: string[];
    discarded: string[];
    /** Automation Run ids launched this tick. */
    launched: string[];
    /** Automation Run ids marked failed because their host process is gone. */
    markedDead: string[];
    /** Automation Run ids removed, with their logs and outputs, to keep each history's count. */
    pruned: string[];
  };
}

/**
 * Launch priority, before repositories take turns (`fairLaunchOrder`): what the owner asked for,
 * then follow-ups, Recoveries and Restacks (a stale stack holds back everything above it), then
 * newly Ready Tickets.
 */
const launchGroup = (run: RunRecord): number => {
  switch (run.trigger.kind) {
    case 'manual':
    case 'answer':
      return 0;
    case 'ci-failed':
    case 'conflict':
    case 'review-comment':
    case 'restack':
    case 'hook-refused':
    case 'recovery':
      return 1;
    case 'ticket-ready':
      return 2;
    default: {
      // A Trigger kind added without a group stops the build here.
      const unhandled: never = run.trigger;
      return unhandled;
    }
  }
};

type Launchable =
  | { kind: 'run'; run: RunRecord }
  | { kind: 'automation'; run: AutomationRunRecord };

const byCreatedAt = (a: RunRecord, b: RunRecord): number => a.createdAt.localeCompare(b.createdAt);
/** PR number from the newest Run's `.../pull/<n>` URL; reading it needs no network call. */
const prNumberOf = (runs: RunRecord[]): number | undefined => {
  const url = [...runs]
    .sort(byCreatedAt)
    .reverse()
    .find((r) => r.prUrl)?.prUrl;
  const n = url?.match(/\/pull\/(\d+)/)?.[1];
  return n ? Number(n) : undefined;
};
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const tick = async (deps: TickDeps): Promise<TickSummary> => {
  const summary: TickSummary = {
    locked: false,
    markedDead: [],
    queued: [],
    launched: [],
    merged: [],
    ticketsDone: [],
    errors: 0,
    heldTickets: [],
    automations: {
      queued: [],
      refused: [],
      discarded: [],
      launched: [],
      markedDead: [],
      pruned: [],
    },
  };
  const { log, registry, factory } = deps;
  const lock = await acquireLock(join(factory.logDir, 'tick.lock'), deps.now);
  if (!lock) {
    summary.locked = true;
    log.info('tick skipped: another tick holds the lock');
    return summary;
  }

  const fail = (what: string, error: unknown): void => {
    summary.errors++;
    log.error(`${what}: ${message(error)}`);
  };

  const repoConfigs = new Map<string, RepoConfig>();
  const sources = new Map<string, TicketSource>();

  /** Follow-up Runs reuse the branch of the Ticket's latest Run so the PR branch is continued. */
  const queueFollowUp = async (
    source: TicketSource,
    latest: RunRecord,
    trigger: Trigger,
    base: Pick<QueueInput, 'baseBranch' | 'baseSha'> = {},
  ): Promise<void> => {
    const { record, created } = await queueRun(deps, {
      ticketRef: latest.ticketRef,
      repoPath: latest.repoPath,
      trigger,
      branch: latest.branch,
      ...(await readTicketFacts(source, latest.ticketRef)),
      ...base,
      mode: latest.mode,
      flow: latest.flow,
    });
    if (!created) return;
    summary.queued.push(record.id);
    log.info(`queued ${trigger.kind} Run ${record.id} for ${latest.ticketRef}`);
    await source
      .setStatus(latest.ticketRef, 'in_progress')
      .catch((e) => fail(`status ${latest.ticketRef}`, e));
  };

  const automationStore = new AutomationStore(factory.automationsDir);

  /** Automation Run records; a failed listing is reported and treated as none this tick. */
  const listAutomationRuns = async (): Promise<AutomationRunRecord[]> => {
    try {
      return await automationStore.listAllRuns();
    } catch (error) {
      fail('Automation Runs', error);
      return [];
    }
  };

  /** Same rule as Runs: only a conclusive `dead` marks an Automation Run failed. */
  const markDeadAutomations = async (): Promise<void> => {
    for (const run of await listAutomationRuns()) {
      if (run.status !== 'running' || run.pid === undefined) continue;
      try {
        if (deps.checkPid(run.pid) !== 'dead') continue;
        // Re-read: the Run may have finished between our listing and the pid check.
        const fresh = await automationStore.getRun(run.automationId, run.id);
        if (!fresh || fresh.status !== 'running' || fresh.pid !== run.pid) continue;
        await automationStore.writeRun({
          ...fresh,
          status: 'failed',
          updatedAt: deps.now().toISOString(),
          result: { outcome: 'failed', summary: 'Host process exited without recording a result.' },
        });
        summary.automations.markedDead.push(run.id);
        log.warn(`Automation Run ${run.id} marked failed: pid ${run.pid} is gone`);
      } catch (error) {
        fail(`dead-run check of Automation Run ${run.id}`, error);
      }
    }
  };

  const markDead = async (repoPath: string): Promise<void> => {
    for (const run of await registry.list()) {
      if (run.repoPath !== repoPath || run.status !== 'running' || run.pid === undefined) continue;
      try {
        if (deps.checkPid(run.pid) !== 'dead') continue;
        // Re-read: the Run may have finished between our listing and the pid check.
        const fresh = await registry.get(run.id);
        if (!fresh || fresh.status !== 'running' || fresh.pid !== run.pid) continue;
        const stamp = deps.now().toISOString();
        await registry.update(run.id, {
          status: 'failed',
          finishedAt: stamp,
          result: { outcome: 'failed', summary: 'Host process exited without recording a result.' },
          failure: { kind: 'infra' },
        });
        summary.markedDead.push(run.id);
        log.warn(`Run ${run.id} marked failed: pid ${run.pid} is gone`);
      } catch (error) {
        fail(`dead-run check ${run.id}`, error);
      }
    }
  };

  const handlePrs = async (
    repoPath: string,
    config: RepoConfig,
    source: TicketSource,
    me: string | undefined,
  ): Promise<void> => {
    const runs = (await registry.list()).filter((r) => r.repoPath === repoPath);
    // One PR may be shared by many Runs; the Ticket's latest Run with that PR represents it.
    const latestByPr = new Map<string, RunRecord>();
    for (const run of [...runs].sort(byCreatedAt)) {
      if (run.prUrl) latestByPr.set(run.prUrl, run);
    }
    for (const [prUrl, latest] of latestByPr) {
      // A merged or closed PR cannot change: stop reading it.
      if (latest.prState === 'MERGED' || latest.prState === 'CLOSED') continue;
      try {
        const pr = await deps.gh.viewPr(repoPath, prUrl);
        const recordState = async (): Promise<void> => {
          for (const run of runs) {
            if (run.prUrl === prUrl && run.prState !== pr.state) {
              await registry.update(run.id, { prState: pr.state });
            }
          }
        };
        if (pr.state === 'MERGED') {
          const ticket = await source.get(latest.ticketRef);
          if (ticket.status !== 'done') {
            await source.setStatus(latest.ticketRef, 'done');
            summary.ticketsDone.push(latest.ticketRef);
            log.info(`${latest.ticketRef} done: ${prUrl} merged`);
          }
        }
        // Recorded after the Ticket moved: a failure above leaves the PR unrecorded and retried.
        await recordState();
        if (pr.state !== 'OPEN') continue;

        const ticketRuns = (await registry.list()).filter((r) => r.ticketRef === latest.ticketRef);
        if (ticketRuns.some((r) => r.status === 'queued' || r.status === 'running')) continue;
        const ticketLatest = [...ticketRuns].sort(byCreatedAt).at(-1) ?? latest;

        const checks = summarizeChecks(pr.statusCheckRollup);
        if (checks === 'failing') {
          // No failed job has a log yet (others still running): wait for the next tick.
          const ciLog = await deps.gh.failedCiLog(repoPath, pr.headRefOid).catch((e) => {
            log.warn(`could not load the CI log of ${prUrl}: ${message(e)}`);
            return undefined;
          });
          if (ciLog !== undefined) {
            await queueFollowUp(source, ticketLatest, {
              kind: 'ci-failed',
              prNumber: pr.number,
              headSha: pr.headRefOid,
            });
          }
          continue;
        }

        if (pr.mergeable === 'CONFLICTING') {
          // Repeated failures wait for the owner, who re-runs the Ticket.
          if (trailingConflictFailures(ticketRuns).length >= MAX_CONFLICT_FAILURES) {
            log.warn(
              `${prUrl} conflicts and ${MAX_CONFLICT_FAILURES} conflict Runs failed: waiting for the owner`,
            );
            continue;
          }
          // One Run per base movement: a failed read proves nothing, so wait for the next tick.
          const baseSha = await deps.branchTip(repoPath, config, pr.baseRefName).catch((e) => {
            log.warn(`could not read the tip of ${pr.baseRefName} for ${prUrl}: ${message(e)}`);
            return undefined;
          });
          if (baseSha !== undefined) {
            await queueFollowUp(source, ticketLatest, {
              kind: 'conflict',
              prNumber: pr.number,
              baseSha,
            });
            continue;
          }
        }

        // Without our own login we cannot tell our comments from a human's: wait, don't guess.
        if (me !== undefined) {
          const known = new Set(ticketRuns.map((r) => r.key));
          const comment = feedbackItems(pr).find(
            (f) =>
              f.author !== me &&
              !f.bot &&
              !known.has(
                runKey(latest.ticketRef, {
                  kind: 'review-comment',
                  prNumber: pr.number,
                  commentId: f.id,
                }),
              ),
          );
          if (comment) {
            await queueFollowUp(source, ticketLatest, {
              kind: 'review-comment',
              prNumber: pr.number,
              commentId: comment.id,
            });
            continue;
          }
        }

        const mayMerge = mayAutoMerge({
          config,
          checks,
          mergeable: pr.mergeable,
          baseBranch: pr.baseRefName,
          latestRunStatus: ticketLatest.status,
        });
        if (mayMerge) {
          await deps.gh.mergeSquash(repoPath, prUrl);
          summary.merged.push(prUrl);
          log.info(`merged ${prUrl}`);
        }
      } catch (error) {
        fail(`PR ${prUrl}`, error);
      }
    }
  };

  /**
   * Review comments Agent Manager wrote for a Run become one batched `review-comment` Trigger per
   * Ticket. Same rule as PR comments: nothing while a Run on the Ticket is active.
   */
  const handleAmComments = async (repoPath: string, source: TicketSource): Promise<void> => {
    const withComments = (await registry.list())
      .filter((r) => r.repoPath === repoPath)
      .sort(byCreatedAt);
    for (const run of withComments) {
      try {
        let comments: Awaited<ReturnType<typeof readRunComments>>;
        try {
          comments = await readRunComments(factory.registryDir, run.id);
        } catch (error) {
          log.warn(`invalid comments file for Run ${run.id}, skipped: ${message(error)}`);
          continue;
        }
        if (!comments) continue;
        const ticketRuns = (await registry.list()).filter((r) => r.ticketRef === run.ticketRef);
        const pending = pendingComments(comments, consumedCommentIds(ticketRuns));
        const newest = pending.at(-1);
        if (!newest) continue;
        if (ticketRuns.some((r) => r.status === 'queued' || r.status === 'running')) continue;
        const prNumber = prNumberOf(ticketRuns);
        if (prNumber === undefined) {
          log.warn(`comments on Run ${run.id} skipped: ${run.ticketRef} has no PR yet`);
          continue;
        }
        const ticketLatest = [...ticketRuns].sort(byCreatedAt).at(-1) ?? run;
        await queueFollowUp(source, ticketLatest, {
          kind: 'review-comment',
          prNumber,
          commentId: `${AM_COMMENT_PREFIX}${newest.id}`,
        });
      } catch (error) {
        fail(`comments of Run ${run.id}`, error);
      }
    }
  };

  /**
   * Re-run requests (`<runId>.rerun.json`, written by Fractory Manager) become a manual Run on the
   * Ticket's branch, keyed `<ticketRef>:rerun:<runId>` so one request yields one Run. The files are
   * never modified or deleted.
   */
  const handleReruns = async (repoPath: string, source: TicketSource): Promise<void> => {
    for (const runId of await listRerunRequests(factory.registryDir)) {
      try {
        const target = await registry.get(runId);
        if (!target || target.repoPath !== repoPath) continue;
        const key = rerunKey(target.ticketRef, runId);
        const all = await registry.list();
        if (all.some((r) => r.key === key)) continue;
        const latest = [...all.filter((r) => r.ticketRef === target.ticketRef)]
          .sort(byCreatedAt)
          .at(-1);
        if (latest?.id !== target.id) {
          log.info(
            `Re-run request for Run ${runId} skipped: it is not the latest Run of its Ticket`,
          );
          continue;
        }
        if (target.status !== 'failed' && target.status !== 'needs-human') {
          log.info(`Re-run request for Run ${runId} skipped: the Run is ${target.status}`);
          continue;
        }
        const { record } = await queueRun(deps, {
          ticketRef: target.ticketRef,
          repoPath,
          trigger: { kind: 'manual' },
          key,
          branch: target.branch,
          ...(await readTicketFacts(source, target.ticketRef)),
          mode: target.mode,
          flow: target.flow,
        });
        summary.queued.push(record.id);
        log.info(`queued Re-run ${record.id} of Run ${runId} for ${target.ticketRef}`);
        await source
          .setStatus(target.ticketRef, 'in_progress')
          .catch((e) => fail(`status ${target.ticketRef}`, e));
      } catch (error) {
        fail(`Re-run request ${runId}`, error);
      }
    }
  };

  /**
   * A Ticket the tracker already shows done needs no Run: its queued Runs and its failed Run that
   * a Recovery would retry end as `not-needed`, and the Ticket is left as it is. A failed read
   * proves nothing, so the Run stays as it was.
   */
  const handleClosedTickets = async (repoPath: string, source: TicketSource): Promise<void> => {
    const all = (await registry.list()).filter((r) => r.repoPath === repoPath).sort(byCreatedAt);
    const latestByTicket = new Map<TicketRef, RunRecord>();
    for (const run of all) latestByTicket.set(run.ticketRef, run);
    const candidates = all.filter(
      (r) =>
        (r.status === 'queued' &&
          (r.trigger.kind === 'ticket-ready' || r.trigger.kind === 'recovery')) ||
        (latestByTicket.get(r.ticketRef) === r && isRecoverable(r)),
    );
    for (const run of candidates) {
      try {
        const ticket = await source.get(run.ticketRef);
        if (ticket.status !== 'done') continue;
        const summary = `Not needed: ${run.ticketRef} is already done in the tracker.`;
        await registry.update(run.id, {
          status: 'not-needed',
          finishedAt: deps.now().toISOString(),
          result: { outcome: 'done', summary },
        });
        log.info(`${run.id} ${summary}`);
      } catch (error) {
        fail(`closed ticket check ${run.ticketRef}`, error);
      }
    }
  };

  /**
   * Personal Mode: a Ticket whose latest Run failed on a recoverable kind gets a Recovery Run on
   * the same branch, keyed by the failed Run and the attempt so a tick never starts two. At most
   * `recoveryLimit` follow one original failure; then the record says they are spent.
   */
  const handleRecoveries = async (
    repoPath: string,
    config: RepoConfig,
    source: TicketSource,
  ): Promise<void> => {
    const limit = recoveryLimit(config);
    if (limit === 0) return;
    const all = (await registry.list()).filter((r) => r.repoPath === repoPath).sort(byCreatedAt);
    const byTicket = new Map<TicketRef, RunRecord[]>();
    for (const run of all)
      byTicket.set(run.ticketRef, [...(byTicket.get(run.ticketRef) ?? []), run]);
    for (const [ref, runs] of byTicket) {
      try {
        const latest = runs.at(-1);
        if (latest?.status !== 'failed' || !latest.failure) continue;
        if (!RECOVERABLE_KINDS.includes(latest.failure.kind)) continue;
        const attempt = latest.trigger.kind === 'recovery' ? latest.trigger.attempt : 0;
        const spent = attempt >= limit;
        const recovery = { attempt, of: limit, spent };
        if (attempt > 0 || spent) {
          const known = latest.failure.recovery;
          if (known?.attempt !== attempt || known.of !== limit || known.spent !== spent) {
            await registry.update(latest.id, { failure: { ...latest.failure, recovery } });
          }
        }
        if (spent) {
          if (attempt > 0) {
            const original = [...runs]
              .reverse()
              .find((r) => r.status === 'failed' && r.trigger.kind !== 'recovery');
            if (original?.failure && original.failure.recovery?.spent !== true) {
              await registry.update(original.id, {
                failure: { ...original.failure, recovery: { attempt: 0, of: limit, spent: true } },
              });
            }
          }
          continue;
        }
        await queueFollowUp(source, latest, {
          kind: 'recovery',
          runId: latest.id,
          attempt: attempt + 1,
        });
      } catch (error) {
        fail(`recovery ${ref}`, error);
      }
    }
  };

  /**
   * Answer requests (`<runId>.answer.json`, written by Fractory Manager) become an `answer` Run on
   * the Ticket's branch, keyed `<ticketRef>:answer:<runId>` so one answer yields one Run. The answer
   * is first posted on the Ticket so it outlives the Run; a comment that cannot be posted never
   * holds the Run back. The files are never modified or deleted.
   */
  const handleAnswers = async (
    repoPath: string,
    config: RepoConfig,
    source: TicketSource,
  ): Promise<void> => {
    for (const runId of await listAnswerRequests(factory.registryDir)) {
      try {
        const target = await registry.get(runId);
        if (!target || target.repoPath !== repoPath) continue;
        const key = answerKey(target.ticketRef, runId);
        const all = await registry.list();
        if (all.some((r) => r.key === key)) {
          log.info(`answer for Run ${runId} skipped: Run ${key} already exists`);
          continue;
        }
        const ticketRuns = all.filter((r) => r.ticketRef === target.ticketRef);
        // Same rule as review comments: wait, silently, until the Ticket is idle.
        if (ticketRuns.some((r) => r.status === 'queued' || r.status === 'running')) continue;
        const latest = [...ticketRuns].sort(byCreatedAt).at(-1);
        if (latest?.id !== target.id) {
          log.info(`answer for Run ${runId} skipped: it is not the latest Run of its Ticket`);
          continue;
        }
        if (target.status !== 'needs-human') {
          log.info(`answer for Run ${runId} skipped: the Run is ${target.status}`);
          continue;
        }
        const request = await readAnswerRequest(factory.registryDir, runId);
        if (!request) continue;
        try {
          const question =
            target.result?.outcome === 'needs-human' ? target.result.question : undefined;
          const body =
            question === undefined
              ? `Answer:\n\n${request.answer}`
              : `Answer to "${question}":\n\n${request.answer}`;
          assertOutboundAllowed(body, config.mode);
          await source.comment(target.ticketRef, body);
        } catch (error) {
          log.warn(
            `could not post the answer for Run ${runId} on ${target.ticketRef}: ${message(error)}`,
          );
        }
        const { record, created } = await queueRun(deps, {
          ticketRef: target.ticketRef,
          repoPath,
          trigger: { kind: 'answer', runId },
          key,
          branch: target.branch,
          ...(await readTicketFacts(source, target.ticketRef)),
          mode: target.mode,
          flow: target.flow,
        });
        if (!created) continue;
        summary.queued.push(record.id);
        log.info(`queued answer Run ${record.id} of Run ${runId} for ${target.ticketRef}`);
        await source
          .setStatus(target.ticketRef, 'in_progress')
          .catch((e) => fail(`status ${target.ticketRef}`, e));
      } catch (error) {
        fail(`answer request ${runId}`, error);
      }
    }
  };

  /**
   * A Ticket stacked on another Ticket's branch whose tip moved since it was built gets one Restack
   * per new tip (keyed by it). Only an idle stack is restacked: the Ticket's latest Run is done with
   * its pull request open, and the latest Run on the branch below is done with its pull request
   * open too. A Restack that failed waits for the owner; a tip that cannot be read waits a tick.
   */
  const handleRestacks = async (
    repoPath: string,
    config: RepoConfig,
    source: TicketSource,
  ): Promise<void> => {
    const runs = (await registry.list()).filter((r) => r.repoPath === repoPath).sort(byCreatedAt);
    const byTicket = new Map<TicketRef, RunRecord[]>();
    for (const run of runs)
      byTicket.set(run.ticketRef, [...(byTicket.get(run.ticketRef) ?? []), run]);
    const isOpen = (ticketRuns: readonly RunRecord[]): boolean => {
      const withPr = ticketRuns.filter((r) => r.prUrl).at(-1);
      return withPr !== undefined && withPr.prState !== 'MERGED' && withPr.prState !== 'CLOSED';
    };
    const tips = new Map<string, Promise<string | undefined>>();
    const tipOf = (branch: string): Promise<string | undefined> => {
      let tip = tips.get(branch);
      if (!tip) {
        tip = deps.branchTip(repoPath, config, branch);
        tips.set(branch, tip);
      }
      return tip;
    };
    for (const [ref, ticketRuns] of [...byTicket].sort(([a], [b]) =>
      byTicketOrder({ ref: a }, { ref: b }),
    )) {
      try {
        const latest = ticketRuns.at(-1);
        if (latest?.status !== 'done' || !isOpen(ticketRuns)) continue;
        const built = ticketRuns.findLast(
          (r) => r.baseBranch !== undefined && r.baseSha !== undefined,
        );
        const base = built?.baseBranch;
        const fromSha = built?.baseSha;
        if (base === undefined || fromSha === undefined || base === config.baseBranch) continue;
        const below = runs.filter((r) => r.branch === base && r.ticketRef !== ref);
        if (below.at(-1)?.status !== 'done' || !isOpen(below)) continue;
        let tip: string | undefined;
        try {
          tip = await tipOf(base);
        } catch (error) {
          // A failed read proves nothing: the tip is not known to have moved.
          log.warn(`could not read the tip of ${base} for ${ref}: ${message(error)}`);
          continue;
        }
        if (tip === undefined || tip === fromSha) continue;
        await queueFollowUp(
          source,
          latest,
          { kind: 'restack', fromSha, tipSha: tip },
          { baseBranch: base, baseSha: fromSha },
        );
      } catch (error) {
        fail(`restack of ${ref}`, error);
      }
    }
  };

  /** The ticket sources of the other managed repositories; one that cannot be loaded is left out. */
  const managedSources = async (
    repoPath: string,
  ): Promise<{ ticketSource: RepoConfig['ticketSource']; source: TicketSource }[]> => {
    const found = await Promise.all(
      factory.repos
        .filter((other) => other !== repoPath)
        .map(async (other) => {
          try {
            const c = await deps.loadRepoConfig(other);
            return [
              {
                ticketSource: c.ticketSource,
                source: deps.createTicketSource(c.ticketSource, c.mode),
              },
            ];
          } catch (error) {
            log.warn(`could not load ${other} to read its Tickets: ${message(error)}`);
            return [];
          }
        }),
    );
    return found.flat();
  };

  /** Acts on the verdicts of `resolveDependencies`; it decides nothing about dependencies. */
  const queueReadyTickets = async (
    repoPath: string,
    config: RepoConfig,
    source: TicketSource,
  ): Promise<void> => {
    // One read serves the queue and the Tickets Snapshot: no extra tracker call.
    const path = ticketsSnapshotPath(factory.hostStatePath, config.ticketSource);
    let all: Awaited<ReturnType<TicketSource['listAll']>>;
    try {
      all = await source.listAll();
    } catch (error) {
      await recordTicketsSnapshot({
        path,
        repoPath,
        now: deps.now(),
        read: { error: message(error) },
      }).catch((e) => fail(`tickets snapshot ${repoPath}`, e));
      throw error;
    }
    await recordTicketsSnapshot({ path, repoPath, now: deps.now(), read: { tickets: all } }).catch(
      (e) => fail(`tickets snapshot ${repoPath}`, e),
    );
    const ready = all.filter((t) => t.status === 'ready');
    const byRef = new Map(ready.map((t) => [t.ref, t]));
    const others = await managedSources(repoPath);
    const blockers = await readBlockers(
      ready,
      config,
      source,
      (ref, error) =>
        // A failed read proves nothing: the blocker is not known to be done, so it holds.
        log.warn(`could not read blocker ${ref}: ${message(error)}`),
      (ref) => others.find((o) => ownsRef(o.ticketSource, ref))?.source,
    );
    const verdicts = resolveDependencies({
      ready,
      blockers,
      runs: await registry.list(),
      config,
    });
    for (const verdict of verdicts) {
      const ticket = byRef.get(verdict.ref);
      if (!ticket) continue;
      try {
        switch (verdict.kind) {
          case 'active':
            // A Ticket still marked Ready may already have a Run (e.g. `fractory run`).
            log.info(
              `${ticket.ref} already has ${verdict.run.status} Run ${verdict.run.id}; not queueing another`,
            );
            await source.setStatus(ticket.ref, 'in_progress');
            break;
          case 'hold': {
            // A Held Ticket stays Ready and untouched in the tracker; a later tick starts it.
            summary.heldTickets.push({
              repoPath,
              ticketRef: ticket.ref,
              blockers: verdict.holds.map((h) => h.blocker),
              holds: verdict.holds.map((h) => ({ blocker: h.blocker, reason: describeHold(h) })),
            });
            const text = `holding ${ticket.ref}: waiting on ${verdict.holds.map((h) => `${h.blocker} (${describeHold(h)})`).join(', ')}`;
            if (verdict.holds.some(ownerMustFix)) log.warn(text);
            else log.info(text);
            break;
          }
          case 'start': {
            const branch = branchFor(ticket.ref, ticket.title, config.mode, config.conventions);
            let baseSha: string | undefined;
            if (verdict.stackedOn !== undefined) {
              // The tip the stack starts from; unread, the Run records the one it branches from.
              baseSha = await deps
                .branchTip(repoPath, config, verdict.baseBranch)
                .catch((error: unknown) => {
                  log.warn(`could not read the tip of ${verdict.baseBranch}: ${message(error)}`);
                  return undefined;
                });
            }
            const { record, created } = await queueRun(deps, {
              ticketRef: ticket.ref,
              repoPath,
              trigger: { kind: 'ticket-ready' },
              branch,
              blockedBy: ticket.blockedBy,
              ticketTitle: ticket.title,
              ...(verdict.stackedOn !== undefined && { baseBranch: verdict.baseBranch, baseSha }),
              mode: config.mode,
              flow: config.flow,
            });
            if (!created) break;
            summary.queued.push(record.id);
            log.info(
              `queued ticket-ready Run ${record.id} for ${ticket.ref}${verdict.stackedOn ? ` on ${verdict.baseBranch}, the branch of ${verdict.stackedOn}` : ''}`,
            );
            await source.setStatus(ticket.ref, 'in_progress');
            break;
          }
        }
      } catch (error) {
        fail(`ready ticket ${ticket.ref}`, error);
      }
    }
  };

  /**
   * Runs and Automation Runs share one launch gate: the Host Limits, the per-tick launch cap and
   * the in-flight limit. Automation Runs go last, behind every Trigger kind, so a chore never
   * delays a Ticket.
   */
  const startQueued = async (): Promise<void> => {
    const all = await registry.list();
    const automationRuns = await listAutomationRuns();
    let running =
      all.filter((r) => r.status === 'running').length +
      automationRuns.filter((r) => r.status === 'running').length;
    const runningByRepo = new Map<string, number>();
    for (const r of all) {
      if (r.status === 'running') {
        runningByRepo.set(r.repoPath, (runningByRepo.get(r.repoPath) ?? 0) + 1);
      }
    }
    const queued: Launchable[] = [
      ...fairLaunchOrder(
        all.filter((r) => r.status === 'queued' && factory.repos.includes(r.repoPath)),
        launchGroup,
        runningByRepo,
      ).map((run) => ({ kind: 'run' as const, run })),
      ...automationRuns
        .filter((r) => r.status === 'queued')
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
        .map((run) => ({ kind: 'automation' as const, run })),
    ];
    let launchedCount = 0;
    const limits = factory.resources;
    let readings: HostState['readings'];
    let reason: string | undefined;

    const readHost = async (): Promise<HostLoad> => {
      if (!deps.hostLoad) return {};
      try {
        return await deps.hostLoad();
      } catch (error) {
        // A failed read proves nothing: it never holds the queue.
        log.warn(`could not read the host: ${message(error)}`);
        return {};
      }
    };

    for (const item of queued) {
      if (running >= factory.maxConcurrentRuns) break;
      if (limits) {
        if (launchedCount >= limits.maxLaunchesPerTick) break;
        const load = await readHost();
        readings = {
          ...(load.loadPerCore !== undefined && { loadPerCore: load.loadPerCore }),
          ...(load.loadAvgPerCore !== undefined && { loadAvgPerCore: load.loadAvgPerCore }),
          ...(load.hostMemoryFreeGb !== undefined && { hostMemoryFreeGb: load.hostMemoryFreeGb }),
          ...(load.swapOutMbPerSec !== undefined && { swapOutMbPerSec: load.swapOutMbPerSec }),
          ...(load.dockerMemoryFreeGb !== undefined && {
            dockerMemoryFreeGb: load.dockerMemoryFreeGb,
          }),
          ...(load.diskFreeGb !== undefined && { diskFreeGb: load.diskFreeGb }),
          dockerReachable: load.dockerReachable !== false,
          checkedAt: deps.now().toISOString(),
        };
        const verdict = checkResources(load, limits);
        if (!verdict.ok) {
          reason = verdict.reason;
          summary.held = verdict.reason;
          log.info(`holding ${queued.length - launchedCount} queued Run(s): ${verdict.reason}`);
          break;
        }
      }
      if (item.kind === 'automation') {
        try {
          await deps.launchAutomationRun(item.run);
          running++;
          launchedCount++;
          summary.automations.launched.push(item.run.id);
          log.info(`launched Automation Run ${item.run.id}`);
        } catch (error) {
          fail(`launch of Automation Run ${item.run.id}`, error);
        }
        continue;
      }
      const { run } = item;
      try {
        let config = repoConfigs.get(run.repoPath);
        if (!config) {
          config = await deps.loadRepoConfig(run.repoPath);
          repoConfigs.set(run.repoPath, config);
        }
        await deps.launchRun(run, config);
        running++;
        launchedCount++;
        summary.launched.push(run.id);
        log.info(`launched Run ${run.id}`);
      } catch (error) {
        fail(`launch ${run.id}`, error);
      }
    }
    await recordHostState({
      queued: Math.max(0, queued.length - launchedCount),
      readings,
      reason,
    });
  };

  /** Written every tick, atomically; a write failure never stops the tick. */
  const recordHostState = async (input: {
    queued: number;
    readings: HostState['readings'];
    reason: string | undefined;
  }): Promise<void> => {
    try {
      const stamp = deps.now().toISOString();
      const previous = await readHostState(factory.hostStatePath);
      const held = input.reason !== undefined;
      const heldSince = held ? (previous?.held && previous.heldSince) || stamp : undefined;
      await writeHostState(factory.hostStatePath, {
        version: HOST_STATE_VERSION,
        held,
        ...(input.reason !== undefined && { reason: input.reason }),
        ...(heldSince !== undefined && { heldSince }),
        ...(input.readings && { readings: input.readings }),
        ...(summary.heldTickets.length > 0 && { heldTickets: summary.heldTickets }),
        ...(previous?.selfUpdate && { selfUpdate: previous.selfUpdate }),
        queued: input.queued,
        updatedAt: stamp,
      });
    } catch (error) {
      fail('host state', error);
    }
  };

  /**
   * One Pull Request Snapshot per GitHub Project. A failed fetch (or an unknown owner) keeps the
   * previous file: an empty list would read as "no pull requests".
   */
  const recordPullRequestSnapshots = async (me: string | undefined): Promise<void> => {
    if (!me) return;
    for (const [repoPath, config] of repoConfigs) {
      if (config.ticketSource.kind !== 'github') continue;
      const repo = config.ticketSource.repo;
      try {
        const pullRequests = await deps.gh.listFollowedPullRequests(repo, me);
        await writePullRequestSnapshot(
          join(dirname(factory.hostStatePath), 'pull-requests', `${repo.replace('/', '__')}.json`),
          {
            version: PULL_REQUEST_SNAPSHOT_VERSION,
            repo,
            takenAt: deps.now().toISOString(),
            tickIntervalSeconds: TICK_INTERVAL_SECONDS,
            pullRequests,
          },
        );
      } catch (error) {
        fail(`pull request snapshot ${repoPath}`, error);
      }
    }
  };

  try {
    let me: string | undefined;
    try {
      me = await deps.gh.currentUser();
    } catch (error) {
      log.warn(
        `could not read the gh user; review comments are skipped this tick: ${message(error)}`,
      );
    }

    for (const repoPath of factory.repos) {
      try {
        const config = await deps.loadRepoConfig(repoPath);
        repoConfigs.set(repoPath, config);
        const source = deps.createTicketSource(config.ticketSource, config.mode);
        sources.set(repoPath, source);
        await markDead(repoPath);
        await handleReruns(repoPath, source);
        await handleAnswers(repoPath, config, source);
        await handleClosedTickets(repoPath, source);
        await handleRecoveries(repoPath, config, source);
        await handlePrs(repoPath, config, source, me);
        await handleAmComments(repoPath, source);
        await handleRestacks(repoPath, config, source);
        await queueReadyTickets(repoPath, config, source);
      } catch (error) {
        fail(`repo ${repoPath}`, error);
      }
    }
    await recordPullRequestSnapshots(me);
    await markDeadAutomations();
    // After Re-runs, before launches. Automation Runs live apart from the Run registry, so they
    // never set a Ticket status and never reach the pull-request path.
    const { errors, ...automations } = await acceptAutomationRequests(deps);
    summary.errors += errors;
    summary.automations = { ...summary.automations, ...automations };
    await startQueued();
    // Last: Runs that finished since the previous tick, or just now (dead or failed to launch).
    const pruned = await pruneAutomationRuns(deps);
    summary.errors += pruned.errors;
    summary.automations.pruned = pruned.pruned;
    if (deps.afterTick) {
      try {
        await deps.afterTick();
      } catch (error) {
        fail('cleanup', error);
      }
    }
  } finally {
    await lock.release();
  }
  log.info(
    `tick done: dead=${summary.markedDead.length} queued=${summary.queued.length} launched=${summary.launched.length} merged=${summary.merged.length} heldTickets=${summary.heldTickets.length} automations=${summary.automations.queued.length} automationsLaunched=${summary.automations.launched.length} automationsPruned=${summary.automations.pruned.length} errors=${summary.errors}`,
  );
  return summary;
};
