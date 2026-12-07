import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { MountConfig, Worktree } from '@ai-hero/sandcastle';
import { z } from 'zod';
import {
  ContextProfileError,
  equippedProfile,
  listRepoSkills,
  resolveSkills,
} from '../context/profile.ts';
import { type AgentKind, profileFor, profileLabel } from '../contracts/agents.ts';
import { FactoryConfigSchema } from '../contracts/factory-config.ts';
import {
  type ContextProfile,
  REPO_CONFIG_FILE,
  type RepoConfig,
  RepoConfigSchema,
  pullRequestIsDraft,
} from '../contracts/repo-config.ts';
import {
  AM_COMMENT_PREFIX,
  type FailureKind,
  type RunRecord,
  type RunResult,
  RunResultSchema,
  runBaseBranch,
} from '../contracts/run.ts';
import type { Ticket, TicketSource } from '../contracts/ticket.ts';
import { loadFlow } from '../flows/load.ts';
import type { Flow, FlowAgents } from '../flows/types.ts';
import { loadFailedCiLog } from '../github/ci-log.ts';
import { assertOutboundAllowed, forbiddenMatches } from '../policy/outbound.ts';
import { readAnswerRequest } from '../registry/answers.ts';
import {
  consumedCommentIds,
  formatAmComments,
  pendingComments,
  readRunComments,
} from '../registry/comments.ts';
import { RunRegistry } from '../registry/registry.ts';
import { type TranscriptStore, fileTranscriptStore, measureRun } from '../tokens/tokens.ts';
import { pullRequestTitleFor, queueRun } from '../trigger/queue.ts';
import { memoryScopeOf } from './ai-memory.ts';
import { MissingCredentialError, refuseEnvCredentials, resolveCredentials } from './credentials.ts';
import { type Exec, FRACTORY_ROOT, defaultExec } from './exec.ts';
import { HookFailed, installPrePushHook, runHookInSandbox } from './hook.ts';
import { prepareMemoryEquipment } from './memory-equipment.ts';
import { type FetchMemoryPages, defaultFetchMemoryPages, selectMemory } from './memory.ts';
import {
  BASE_AGENT_ENV,
  COMPLETION_SIGNAL,
  type FollowUp,
  type RebaseInProgress,
  buildPrompt,
  formatReviewComment,
  parseRunResult,
  truncateTail,
} from './prompt.ts';
import { isHookRefusal, processOutput, withPublishLock } from './push.ts';
import { remoteFor } from './remote.ts';
import { retrySandboxSetup, sandcastleAdapter } from './sandcastle.ts';
import { isIdleTimeout, silenceSummary } from './silence.ts';
import { findPullRequestTemplate } from './template.ts';
import type { SandcastleAdapter } from './types.ts';
import { lockWorktree, recoverOrphanWorktree } from './worktree-guard.ts';

export interface ExecuteDeps {
  /** The tracker for the repo, or a factory given the repo's config. Part B builds the real one. */
  ticketSource: TicketSource | ((config: RepoConfig) => TicketSource);
  registry?: RunRegistry;
  sandcastle?: SandcastleAdapter;
  /** Replaces the flow loader (tests). */
  loadFlow?: (name: string) => Promise<Flow>;
  /** Runs `git`, `gh` and `security` (Keychain reads). */
  exec?: Exec;
  loadRepoConfig?: (repoPath: string) => Promise<RepoConfig>;
  /** Contents of `rules/run-agent.md`. */
  readRules?: () => Promise<string>;
  /** The owner's `~/.agents/AGENTS.md`; undefined when the file does not exist. */
  readOwnerRules?: () => Promise<string | undefined>;
  /** Lists the project's ai-memory pages; a rejection means memory is unavailable. */
  fetchMemoryPages?: FetchMemoryPages;
  /** ai-memory's data directory (token, hooks); defaults to ai-memory's own rule. */
  memoryDataDir?: string;
  pid?: number;
  /** CPU cap for the Run's container (`FactoryConfig.resources.cpusPerRun`); none when unset. */
  cpus?: number;
  /** Where agent transcripts are read from to record a Run's token usage; `~/.claude/projects` by default. */
  transcripts?: TranscriptStore;
  /** The owner's skills directory, second place a Context Profile's skills resolve; `~/.claude/skills` by default. */
  hostSkillsDir?: string;
  /** Whether a path exists (tests); a read that fails for another reason than absence throws. */
  pathExists?: (path: string) => Promise<boolean>;
  /** Where the per-repository publish lock lives (tests); the OS temp directory by default. */
  lockDir?: string;
}

/** Hook refusals one Ticket's follow-up Runs may chase before the owner is asked. */
const MAX_HOOK_FOLLOW_UPS = 2;

const GhPrListSchema = z.array(z.object({ url: z.string().url() }));

const defaultLoadRepoConfig = async (repoPath: string): Promise<RepoConfig> =>
  RepoConfigSchema.parse(JSON.parse(await readFile(join(repoPath, REPO_CONFIG_FILE), 'utf8')));

const pathExists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );

/** The base rules, then the body of the `ponytail` skill, both read from Fractory's own checkout. */
export const defaultReadRules = async (): Promise<string> => {
  const rules = await readFile(join(FRACTORY_ROOT, 'rules', 'run-agent.md'), 'utf8');
  const skill = await readFile(join(FRACTORY_ROOT, 'skills', 'ponytail', 'SKILL.md'), 'utf8');
  return `${rules.trimEnd()}\n\n${skill.replace(/^---\n[\s\S]*?\n---\n/, '').trim()}\n`;
};

export const defaultReadOwnerRules = (): Promise<string | undefined> =>
  readFile(join(homedir(), '.agents', 'AGENTS.md'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    },
  );

/** The `docs/specs/*.md` path under the Ticket body's `## Spec` heading, if any. */
export const specPathOf = (body: string): string | undefined =>
  /^##\s+Spec\s*\n+\s*`?(docs\/specs\/[\w.-]+\.md)`?\s*$/m.exec(body)?.[1];

/**
 * Coders run on Sonnet: a Ticket is scoped work against rules that already say what to do.
 * An evaluating step (judging, reviewing) asks for the stronger model itself, as
 * `ctx.agents.claude('claude-opus-5-5')`.
 */
const RUN_CLAUDE_MODEL = 'claude-sonnet-5-5';
const DEFAULT_OPENCODE_MODEL = 'opencode-go/kimi-k3';

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Text that goes to a shared system: the preferred text if allowed in this Mode, else the fallback. */
const outboundText = (preferred: string, fallback: string, mode: RepoConfig['mode']): string => {
  if (forbiddenMatches(preferred).length === 0 || mode !== 'work') return preferred;
  assertOutboundAllowed(fallback, mode);
  return fallback;
};

/** Subject of the commit that keeps a previous Run's uncommitted work: the Ticket's PR title. */
const leftoverSubject = (record: RunRecord, config: RepoConfig): string => {
  const fallback = `Work on ${ticketKey(record.ticketRef)}`;
  const title = record.ticketTitle
    ? pullRequestTitleFor(record.ticketRef, record.ticketTitle, config.conventions)
    : fallback;
  return outboundText(title, fallback, config.mode);
};

/**
 * The real worktree, except `run` reports the agent session id of the latest iteration, counts
 * its iterations and gets the repository's idle timeout unless the flow passed its own.
 */
export const wrapWorktree = (
  worktree: Worktree,
  idleTimeoutSeconds: number,
  onSession: (id: string) => void,
  onIterations: (count: number) => void,
  onSetupRetry: (error: unknown) => void,
): Worktree =>
  new Proxy(worktree, {
    get(target, prop) {
      if (prop === 'run') {
        return async (options: Parameters<Worktree['run']>[0]) => {
          const result = await retrySandboxSetup(
            () =>
              target.run({
                ...options,
                idleTimeoutSeconds: options.idleTimeoutSeconds ?? idleTimeoutSeconds,
              }),
            onSetupRetry,
          );
          onIterations(result.iterations.length);
          const id = [...result.iterations].reverse().find((i) => i.sessionId)?.sessionId;
          if (id) onSession(id);
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

const ticketKey = (ref: string): string => ref.slice(ref.indexOf(':') + 1);

/** Where a Run's branch goes: the git remote, and the GitHub repo when Tickets live on GitHub. */
interface PushTarget {
  remote: string;
  repo?: string;
}

/** A rebase that conflicted and was left in progress in the worktree, for the agent to finish. */
interface LeftRebase {
  rebase: RebaseInProgress;
  /** What conflicted, for the owner: ends before the "the rebase was aborted" clause. */
  summary: string;
  detail: string;
  tipSha: string;
  /** The remote tip of the branch before the rebase, for the lease of the later push. */
  lease?: string | undefined;
}

/**
 * How a rebase that did not finish ended: a conflict only when git stopped on conflicted files.
 * Anything else (a dirty worktree, a missing ref) failed before a commit was replayed.
 */
const rebaseOutcome = (files: string[], stopped: boolean): string =>
  stopped ? `conflicts${files.length > 0 ? ` in ${files.join(', ')}` : ''}` : 'failed';

/** Thrown by `publish` when its rebase conflicted and was left in progress. */
/** A `conflict` Run's branch has nothing ahead of the base: its change is already there. */
/** Claude Code settings for a Work Mode Run: no commit or pull request attribution (`includeCoAuthoredBy` is the legacy key). */
export const WORK_MODE_CLAUDE_SETTINGS = {
  attribution: { commit: '', pr: '' },
  includeCoAuthoredBy: false,
} as const;

class NoCommits extends Error {
  constructor() {
    super('the agent reported done but made no commits');
    this.name = 'NoCommits';
  }
}

class AlreadyOnBase extends Error {
  constructor(readonly base: string) {
    super(`nothing is left to publish: the change is already on ${base}`);
    this.name = 'AlreadyOnBase';
  }
}

/** A pre-push hook refused the push; `output` is everything it printed. */
class HookRefused extends Error {
  constructor(
    readonly output: string,
    readonly headSha: string,
  ) {
    super(`a pre-push hook refused the push:\n${output}`);
  }
}

class RebaseConflict extends Error {
  constructor(
    readonly left: LeftRebase,
    readonly baseRef: string,
    readonly base: string,
  ) {
    super(left.summary);
  }
}

class Executor {
  private readonly registry: RunRegistry;
  private readonly exec: Exec;
  private readonly transcripts: TranscriptStore;

  constructor(private readonly deps: ExecuteDeps) {
    this.registry = deps.registry ?? new RunRegistry(FactoryConfigSchema.parse({}).registryDir);
    this.exec = deps.exec ?? defaultExec;
    this.transcripts =
      deps.transcripts ?? fileTranscriptStore(join(homedir(), '.claude', 'projects'));
  }

  private async log(record: RunRecord, line: string): Promise<void> {
    try {
      await mkdir(dirname(record.logPath), { recursive: true });
      await appendFile(record.logPath, `[fractory ${new Date().toISOString()}] ${line}\n`);
    } catch {
      // Logging must never fail a Run.
    }
  }

  /** Names the step a running Run is on; a failed write must not stop the Run. */
  private async setActivity(id: string, name: string, steps?: string[]): Promise<void> {
    const step = steps?.indexOf(name);
    await this.registry
      .update(id, {
        activity: {
          name,
          since: new Date().toISOString(),
          ...(steps && {
            steps,
            ...(step !== undefined && step >= 0 && { step }),
          }),
        },
      })
      .catch(() => undefined);
  }

  private async git(cwd: string, ...args: string[]): Promise<string> {
    return (await this.exec('git', args, { cwd })).stdout.trim();
  }

  private readonly runProcess = async (file: string, args: string[]): Promise<string> =>
    (await this.exec(file, args)).stdout;

  /**
   * Sandcastle's worktree for the Run's branch, after any orphan folder an earlier Run left is
   * dealt with, locked so no `git worktree prune` (on the host or in a sandbox) deletes its entry.
   */
  private async prepareWorktree(
    record: RunRecord,
    sandcastle: SandcastleAdapter,
    remote: string,
    baseRef: string,
  ) {
    const { repoPath, branch } = record;
    if (await recoverOrphanWorktree(this.runProcess, { repoPath, branch, remote })) {
      await this.log(record, `re-creating the worktree of ${branch}: its git entry was lost`);
    }
    const worktree = await sandcastle.createWorktree({
      repoPath,
      branch,
      baseRef,
    });
    const locked = await lockWorktree(
      this.runProcess,
      repoPath,
      worktree.worktreePath,
      `fractory Run ${record.id}`,
    ).catch(() => false);
    if (!locked) await this.log(record, `could not lock the worktree ${worktree.worktreePath}`);
    return worktree;
  }

  /**
   * Whether a rebase is stopped in the worktree: git keeps `rebase-merge` or `rebase-apply` in the
   * git dir while one is, and removes it when the rebase ends. `REBASE_HEAD` outlives the rebase.
   */
  private async rebaseInProgress(cwd: string): Promise<boolean> {
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const path = await this.git(cwd, 'rev-parse', '--git-path', dir).catch(() => '');
      if (
        path !== '' &&
        (await stat(resolve(cwd, path)).then(
          () => true,
          () => false,
        ))
      )
        return true;
    }
    return false;
  }

  private async abortRebase(record: RunRecord, cwd: string): Promise<void> {
    // `git rebase --abort` fails when none is in progress; there is then nothing to abort.
    if (!(await this.rebaseInProgress(cwd))) return;
    await this.exec('git', ['rebase', '--abort'], { cwd }).catch(async (abortError) => {
      await this.log(record, `could not abort the rebase: ${message(abortError)}`);
    });
  }

  /**
   * The agent finished a rebase in the sandbox: make the Run's branch carry its commits. Synced
   * commits can leave the worktree on a detached HEAD while the branch still names the pre-rebase
   * commit, which a later publish would replay.
   */
  private async adoptAgentRebase(record: RunRecord, cwd: string): Promise<void> {
    try {
      const head = await this.git(cwd, 'rev-parse', 'HEAD');
      const branchTip = await this.git(cwd, 'rev-parse', '--verify', `refs/heads/${record.branch}`);
      if (head && head !== branchTip) {
        await this.exec('git', ['checkout', '-B', record.branch, head], {
          cwd,
        });
        await this.log(record, `${record.branch} now carries the agent's rebased commits`);
      }
    } catch (error) {
      await this.log(
        record,
        `could not move ${record.branch} to the agent's commit: ${message(error)}`,
      );
    }
  }

  /**
   * A previous Run may have left changes uncommitted; a rebase refuses a dirty worktree. Keep them
   * as a work-in-progress commit first. Failing here is not a conflict, so it throws.
   */
  private async commitLeftovers(
    record: RunRecord,
    config: RepoConfig,
    cwd: string,
    identity: string[],
  ): Promise<void> {
    try {
      if ((await this.git(cwd, 'status', '--porcelain')) === '') return;
      await this.exec('git', ['add', '-A'], { cwd });
      await this.exec(
        'git',
        [
          ...identity,
          'commit',
          '--no-verify',
          '-m',
          // A squash merge of a branch with this one commit takes its subject, so name the Ticket.
          leftoverSubject(record, config),
        ],
        { cwd },
      );
      await this.log(record, 'committed the work an earlier Run left in the worktree');
    } catch (error) {
      throw new Error(
        `Could not commit the uncommitted changes in the worktree before updating ${record.branch}: ${message(error)}`,
      );
    }
  }

  /**
   * Run a rebase. One that conflicts is left in progress for the agent to finish, with the
   * conflicted files and the commits being replayed; a failure with no conflict is aborted.
   */
  private async rebaseOrLeave(
    record: RunRecord,
    config: RepoConfig,
    cwd: string,
    identity: string[],
    onto: string,
    from: string | undefined,
  ): Promise<{ rebase?: RebaseInProgress; files: string[]; detail: string } | undefined> {
    await this.commitLeftovers(record, config, cwd, identity);
    const commits = (
      await this.git(cwd, 'log', '--reverse', '--oneline', `${from ?? onto}..HEAD`).catch(() => '')
    )
      .split('\n')
      .filter(Boolean);
    try {
      await this.exec('git', [...identity, 'rebase', ...(from ? ['--onto', onto, from] : [onto])], {
        cwd,
      });
      return undefined;
    } catch (error) {
      const files = (await this.git(cwd, 'diff', '--name-only', '--diff-filter=U').catch(() => ''))
        .split('\n')
        .filter(Boolean);
      if (files.length === 0) {
        await this.abortRebase(record, cwd);
        return { files, detail: message(error) };
      }
      return {
        rebase: { onto, conflictedFiles: files, commits },
        files,
        detail: message(error),
      };
    }
  }

  /** The comments this Run was queued for: those up to `newestId` no earlier Run consumed. */
  private async amComments(record: RunRecord, newestId: string): Promise<string | undefined> {
    try {
      const ticketRuns = (await this.registry.list()).filter(
        (r) => r.ticketRef === record.ticketRef && r.id !== record.id,
      );
      for (const run of ticketRuns) {
        const comments = await readRunComments(this.registry.dir, run.id).catch(() => undefined);
        if (!comments?.some((c) => c.id === newestId)) continue;
        const pending = pendingComments(comments, consumedCommentIds(ticketRuns), newestId);
        return pending.length > 0 ? formatAmComments(pending) : undefined;
      }
    } catch {
      // Falls through: the prompt tells the agent the comments could not be read.
    }
    return undefined;
  }

  /**
   * The answered Run's question and the owner's answer, both read from the registry. A part that
   * cannot be read is left undefined: the prompt then points the agent at the Ticket's comments.
   */
  private async answerFollowUp(record: RunRecord, runId: string): Promise<FollowUp> {
    const request = await readAnswerRequest(this.registry.dir, runId);
    if (!request) await this.log(record, `could not read the answer request of Run ${runId}`);
    const answered = await this.registry.get(runId).catch(() => undefined);
    const result = answered?.result;
    const asked = result?.outcome === 'needs-human' ? result : undefined;
    if (!asked) await this.log(record, `could not read the needs-human question of Run ${runId}`);
    return {
      kind: 'answer',
      reason: asked?.reason,
      question: asked?.question,
      answer: request?.answer,
    };
  }

  private async followUp(record: RunRecord): Promise<FollowUp | undefined> {
    const { trigger } = record;
    const cwd = record.repoPath;
    if (trigger.kind === 'answer') return this.answerFollowUp(record, trigger.runId);
    if (trigger.kind === 'recovery') {
      const failed = await this.registry.get(trigger.runId).catch(() => undefined);
      const text = failed
        ? await readFile(failed.logPath, 'utf8').catch(() => undefined)
        : undefined;
      if (!failed || text === undefined) {
        await this.log(record, `could not read the failed Run ${trigger.runId} or its log`);
      }
      return {
        kind: 'recovery',
        failureKind: failed?.failure?.kind,
        summary: failed?.result?.outcome === 'failed' ? failed.result.summary : undefined,
        log: text,
      };
    }
    if (trigger.kind === 'hook-refused') {
      const refused = await this.registry.get(trigger.runId).catch(() => undefined);
      const result = refused?.result;
      if (!result) await this.log(record, `could not read the hook output of Run ${trigger.runId}`);
      return {
        kind: 'hook-refused',
        output: result?.outcome === 'failed' ? result.summary : undefined,
      };
    }
    if (trigger.kind === 'ci-failed') {
      try {
        const log = await loadFailedCiLog(
          async (args) => (await this.exec('gh', args, { cwd })).stdout,
          trigger.headSha,
        );
        if (log === undefined) throw new Error('no failed job has a log yet');
        return { kind: 'ci-failed', prNumber: trigger.prNumber, log };
      } catch (error) {
        await this.log(record, `could not fetch the CI log: ${message(error)}`);
        return {
          kind: 'ci-failed',
          prNumber: trigger.prNumber,
          log: undefined,
        };
      }
    }
    if (trigger.kind === 'review-comment' && trigger.commentId.startsWith(AM_COMMENT_PREFIX)) {
      const comment = await this.amComments(
        record,
        trigger.commentId.slice(AM_COMMENT_PREFIX.length),
      );
      if (!comment) await this.log(record, 'could not read the Agent Manager comments');
      return { kind: 'review-comment', prNumber: trigger.prNumber, comment };
    }
    if (trigger.kind === 'review-comment') {
      for (const kind of ['pulls', 'issues']) {
        try {
          const json = (
            await this.exec(
              'gh',
              ['api', `repos/{owner}/{repo}/${kind}/comments/${trigger.commentId}`],
              {
                cwd,
              },
            )
          ).stdout;
          const comment = formatReviewComment(json);
          if (comment)
            return {
              kind: 'review-comment',
              prNumber: trigger.prNumber,
              comment,
            };
        } catch {
          // Try the other comment kind.
        }
      }
      await this.log(record, 'could not fetch the review comment');
      return {
        kind: 'review-comment',
        prNumber: trigger.prNumber,
        comment: undefined,
      };
    }
    return undefined;
  }

  /**
   * The remote a Run fetches from and pushes to. With GitHub Tickets it must point at the
   * configured repo: in a fork `origin` may be the upstream project, so a Run refuses to start
   * rather than fail at the push after all its work.
   */
  private async resolveRemote(record: RunRecord, config: RepoConfig): Promise<PushTarget> {
    if (config.ticketSource.kind !== 'github') return { remote: 'origin' };
    const { repo } = config.ticketSource;
    const remotes = await this.git(record.repoPath, 'remote', '-v');
    const remote = remoteFor(remotes, repo);
    if (!remote) {
      throw new Error(
        `no git remote of ${record.repoPath} points at ${repo}; add one with: git remote add origin https://github.com/${repo}.git`,
      );
    }
    return { remote, repo };
  }

  private async memoryScope(worktreePath: string) {
    const toml = await readFile(join(worktreePath, '.ai-memory.toml'), 'utf8').catch(
      () => undefined,
    );
    const origin = toml
      ? undefined
      : (
          await this.exec('git', ['remote', 'get-url', 'origin'], {
            cwd: worktreePath,
          })
        ).stdout;
    const scope = memoryScopeOf(toml, origin);
    if (scope === undefined) throw new Error('no ai-memory project for this repository');
    return scope;
  }

  /** Recall and capture files for the Run; a failure leaves the Run without them, never failed. */
  private async memoryEquipment(record: RunRecord, worktreePath: string) {
    try {
      return await prepareMemoryEquipment({
        runDir: join(dirname(record.logPath), `${record.id}.ai-memory`),
        scope: await this.memoryScope(worktreePath),
        ...(this.deps.memoryDataDir !== undefined && {
          dataDir: this.deps.memoryDataDir,
        }),
      });
    } catch {
      await this.log(record, 'ai-memory recall and capture unavailable; Run goes without them');
      return undefined;
    }
  }

  private async memoryBaseline(record: RunRecord, worktreePath: string) {
    try {
      const scope = await this.memoryScope(worktreePath);
      const pages = await (this.deps.fetchMemoryPages ?? defaultFetchMemoryPages(this.exec))(scope);
      const picked = selectMemory(pages);
      await this.log(
        record,
        `memory baseline (${scope.workspace}/${scope.project}): ${picked.included.map((p) => p.path).join(', ') || 'no pages'}${picked.omitted.length > 0 ? `; left out by the cap: ${picked.omitted.join(', ')}` : ''}`,
      );
      return picked;
    } catch {
      // The error text is not logged: it could carry request details. A failed read proves nothing.
      await this.log(record, 'ai-memory unavailable; prompt goes without the memory baseline');
      return undefined;
    }
  }

  /** `<remote>/<base>` when it can be fetched, otherwise the local base branch. */
  private async resolveBaseRef(record: RunRecord, remote: string, base: string): Promise<string> {
    try {
      await this.exec('git', ['fetch', remote, base], { cwd: record.repoPath });
      return `${remote}/${base}`;
    } catch (error) {
      await this.log(
        record,
        `could not fetch ${remote}/${base}, using the local branch: ${message(error)}`,
      );
      return base;
    }
  }

  private async commitMessages(
    worktree: string,
    baseRef: string,
    branch: string,
  ): Promise<string[]> {
    const out = await this.git(worktree, 'log', '--format=%H%x1f%B%x1e', `${baseRef}..${branch}`);
    return out
      .split('\x1e')
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  /**
   * Refuse to open a PR against a base branch the remote does not have: GitHub answers that with
   * a pile of GraphQL errors that never name the branch. Only an answered `ls-remote` with no
   * matching ref proves the branch is missing; a failed read is logged and the PR call goes ahead.
   */
  private async assertBaseOnRemote(
    record: RunRecord,
    worktree: string,
    remote: string,
    base: string,
  ): Promise<void> {
    let refs: string;
    try {
      refs = (
        await this.exec('git', ['ls-remote', '--heads', remote, `refs/heads/${base}`], {
          cwd: worktree,
        })
      ).stdout;
    } catch (error) {
      await this.log(record, `could not list ${base} on ${remote}: ${message(error)}`);
      return;
    }
    if (refs.trim() === '') {
      throw new Error(
        `base branch ${base} is not on remote ${remote}; push it (git push ${remote} ${base}) and re-run the Ticket`,
      );
    }
  }

  /** `-c user.name=… -c user.email=…` of the branch tip's committer, so a rebase keeps it. */
  private async tipCommitter(cwd: string): Promise<string[]> {
    const [name = '', email = ''] = (await this.git(cwd, 'log', '-1', '--format=%cn%x1f%ce')).split(
      '\x1f',
    );
    return name && email ? ['-c', `user.name=${name}`, '-c', `user.email=${email}`] : [];
  }

  /**
   * Why a stacked Run's base is no longer the branch to publish against: the remote no longer has
   * it, or its pull request merged. Undefined when the base still stands or could not be read: a
   * failed read proves nothing, so the recorded base is kept.
   */
  private async baseLanded(
    record: RunRecord,
    worktree: string,
    target: PushTarget,
    base: string,
  ): Promise<string | undefined> {
    const missing = await this.baseMissing(record, worktree, target, base);
    if (missing === undefined) return undefined;
    if (missing) return `${base} is no longer on ${target.remote}`;
    return this.baseMerged(record, worktree, target, base);
  }

  /** True when the remote lists no such branch; undefined when it could not be read. */
  private async baseMissing(
    record: RunRecord,
    worktree: string,
    target: PushTarget,
    base: string,
  ): Promise<boolean | undefined> {
    try {
      const refs = (
        await this.exec('git', ['ls-remote', '--heads', target.remote, `refs/heads/${base}`], {
          cwd: worktree,
        })
      ).stdout;
      return refs.trim() === '';
    } catch (error) {
      await this.log(record, `could not list ${base} on ${target.remote}: ${message(error)}`);
      return undefined;
    }
  }

  private async baseMerged(
    record: RunRecord,
    worktree: string,
    target: PushTarget,
    base: string,
  ): Promise<string | undefined> {
    try {
      const merged = GhPrListSchema.parse(
        JSON.parse(
          (
            await this.exec(
              'gh',
              [
                'pr',
                'list',
                ...(target.repo ? ['--repo', target.repo] : []),
                '--head',
                base,
                '--state',
                'merged',
                '--json',
                'url',
                '--limit',
                '1',
              ],
              { cwd: worktree },
            )
          ).stdout,
        ),
      );
      if (merged[0]) return `the pull request of ${base} merged (${merged[0].url})`;
    } catch (error) {
      await this.log(record, `could not read the pull requests of ${base}: ${message(error)}`);
    }
    return undefined;
  }

  /**
   * The base a finished Run publishes against, read again now rather than trusted from when it was
   * queued: a stacked Run's blocker may have merged while it worked. A blocker that landed leaves
   * the repository's base branch as the Run's base, and only the Run's own commits (those after
   * the recorded `baseSha`) are rebased onto it, so a blocker merged as a squash is not brought
   * back as different commits. A rebase that conflicts is left in progress and thrown as a
   * `RebaseConflict`, for the agent to finish; if it cannot, it is aborted, the branch is pushed as
   * it was and publishing fails for the owner.
   */
  private async settleBase(
    record: RunRecord,
    config: RepoConfig,
    worktree: string,
    baseRef: string,
    hooksDir: string,
    target: PushTarget,
  ): Promise<{
    record: RunRecord;
    baseRef: string;
    base: string;
    lease?: string;
    moved: boolean;
  }> {
    const recorded = runBaseBranch(record, config.baseBranch);
    const kept = { record, baseRef, base: recorded, moved: false };
    if (recorded === config.baseBranch) return kept;
    const landed = await this.baseLanded(record, worktree, target, recorded);
    if (landed === undefined) return kept;

    const base = config.baseBranch;
    const { remote } = target;
    const { branch } = record;
    await this.log(record, `${landed}; publishing ${branch} against ${base}`);
    const newRef = await this.resolveBaseRef(record, remote, base);
    const tipSha = await this.git(worktree, 'rev-parse', newRef);
    const ownCommitsFrom =
      record.baseSha === undefined
        ? undefined
        : await this.exec('git', ['merge-base', '--is-ancestor', record.baseSha, 'HEAD'], {
            cwd: worktree,
          }).then(
            () => record.baseSha,
            () => undefined,
          );
    // A branch a follow-up Run already pushed is replaced only if it is still where it was read.
    const pushedSha = await this.exec(
      'git',
      ['ls-remote', '--heads', remote, `refs/heads/${branch}`],
      { cwd: worktree },
    ).then(
      (out) => out.stdout.trim().split(/\s/)[0] || undefined,
      async (error) => {
        await this.log(record, `could not list ${branch} on ${remote}: ${message(error)}`);
        return undefined;
      },
    );
    const identity = await this.tipCommitter(worktree);
    await this.log(record, `rebasing ${branch} onto ${newRef} (${tipSha.slice(0, 8)})`);
    const conflict = await this.rebaseOrLeave(
      record,
      config,
      worktree,
      identity,
      newRef,
      ownCommitsFrom,
    );
    if (conflict) {
      const summary = `${landed}, and rebasing ${branch} onto ${base} (${tipSha.slice(0, 8)}) ${rebaseOutcome(conflict.files, conflict.rebase !== undefined)}`;
      if (!conflict.rebase) {
        throw new Error(
          `${summary}; the rebase was aborted and ${await this.pushAsItWas(record, worktree, hooksDir, target)}. ${conflict.detail}`,
        );
      }
      throw new RebaseConflict(
        {
          rebase: conflict.rebase,
          summary,
          detail: conflict.detail,
          tipSha,
          lease: pushedSha,
        },
        newRef,
        base,
      );
    }
    const updated = await this.registry.update(record.id, {
      baseBranch: base,
      baseSha: tipSha,
    });
    return {
      record: updated,
      baseRef: newRef,
      base,
      moved: true,
      ...(pushedSha === undefined ? {} : { lease: pushedSha }),
    };
  }

  /** Push the branch unchanged so its work reaches the remote; says where it was left. */
  private async pushAsItWas(
    record: RunRecord,
    worktree: string,
    hooksDir: string,
    target: PushTarget,
  ): Promise<string> {
    const { branch } = record;
    try {
      await this.exec(
        'git',
        ['-c', `core.hooksPath=${hooksDir}`, 'push', '--set-upstream', target.remote, branch],
        { cwd: worktree },
      );
      return `${branch} was pushed as it was for the owner`;
    } catch (pushError) {
      return `${branch} could not be pushed (${message(pushError)}) and is left in ${worktree}`;
    }
  }

  /** The tip of the Run's branch when it already exists locally: an earlier Run left it behind. */
  private async adoptedTip(record: RunRecord): Promise<string | undefined> {
    const sha = await this.git(
      record.repoPath,
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${record.branch}`,
    ).catch(() => '');
    return sha || undefined;
  }

  /**
   * For a Run that adopts a branch: the base it is built on, inherited from the Ticket's latest
   * earlier Run on that branch when its own record names none (a Re-run or an answer Run is queued
   * without one), and the tips of base branches the Ticket's Runs started from, newest first. A
   * failed read of the registry inherits nothing; the branch is then replayed whole.
   */
  private async adoptionHistory(
    record: RunRecord,
  ): Promise<{ record: RunRecord; forkCandidates: string[] }> {
    let earlier: RunRecord[] = [];
    try {
      earlier = (await this.registry.list())
        .filter(
          (r) =>
            r.ticketRef === record.ticketRef && r.branch === record.branch && r.id !== record.id,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } catch (error) {
      await this.log(
        record,
        `could not read the earlier Runs of ${record.ticketRef}: ${message(error)}`,
      );
    }
    const forkCandidates = [
      ...new Set(
        [record, ...[...earlier].reverse()]
          .map((r) => r.baseSha)
          .filter((sha): sha is string => sha !== undefined),
      ),
    ];
    if (record.baseBranch !== undefined) return { record, forkCandidates };
    const built = earlier.findLast((r) => r.baseBranch !== undefined);
    if (built?.baseBranch === undefined) return { record, forkCandidates };
    await this.log(record, `${record.branch} was built on ${built.baseBranch} by Run ${built.id}`);
    const updated = await this.registry.update(record.id, {
      baseBranch: built.baseBranch,
      ...(built.baseSha === undefined ? {} : { baseSha: built.baseSha }),
    });
    return { record: updated, forkCandidates };
  }

  /**
   * Bring an adopted branch up to date with its base before the agent works on it, so the pull
   * request carries only the Ticket's own commits. Those are the commits after the newest recorded
   * base tip still in the branch's history: commits below it are already on the base, even when it
   * landed as a squash. With no such tip the whole branch is replayed, and git drops what the base
   * already has. A rebase that conflicts is left in progress for the agent to finish; the caller
   * aborts it, leaving the branch as it was, if the agent does not.
   */
  private async bringUpToDate(
    record: RunRecord,
    config: RepoConfig,
    cwd: string,
    baseRef: string,
    base: string,
    forkCandidates: readonly string[],
    remote: string,
  ): Promise<
    | {
        record: RunRecord;
        lease?: string;
        conflict?: undefined;
        left?: undefined;
      }
    | {
        conflict: string;
        record: RunRecord;
        left?: LeftRebase;
        lease?: undefined;
      }
  > {
    const { branch } = record;
    const tipSha = await this.git(cwd, 'rev-parse', baseRef);
    const inHistory = (sha: string): Promise<boolean> =>
      this.exec('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], {
        cwd,
      }).then(
        () => true,
        () => false,
      );
    const pushedSha = await this.exec(
      'git',
      ['ls-remote', '--heads', remote, `refs/heads/${branch}`],
      { cwd },
    ).then(
      (out) => out.stdout.trim().split(/\s/)[0] || undefined,
      async (error) => {
        await this.log(record, `could not list ${branch} on ${remote}: ${message(error)}`);
        return undefined;
      },
    );
    if (await inHistory(tipSha)) {
      const updated =
        record.baseSha === tipSha
          ? record
          : await this.registry.update(record.id, { baseSha: tipSha });
      // An earlier Run may have rebased the branch already: the push still replaces the remote's.
      return {
        record: updated,
        ...(pushedSha === undefined ? {} : { lease: pushedSha }),
      };
    }
    let forkPoint: string | undefined;
    for (const sha of forkCandidates) {
      if (await inHistory(sha)) {
        forkPoint = sha;
        break;
      }
    }
    const identity = await this.tipCommitter(cwd);
    await this.log(
      record,
      `bringing ${branch} up to date: rebasing ${forkPoint ? `the commits after ${forkPoint.slice(0, 8)}` : 'it'} onto ${baseRef} (${tipSha.slice(0, 8)})`,
    );
    const failed = await this.rebaseOrLeave(record, config, cwd, identity, baseRef, forkPoint);
    if (failed) {
      const summary = `Bringing ${branch} up to date with ${base} (${tipSha.slice(0, 8)}) ${rebaseOutcome(failed.files, failed.rebase !== undefined)}`;
      return {
        record,
        conflict: `${summary}; the rebase was aborted, nothing was published and ${branch} is left as it was for the owner. ${failed.detail}`,
        ...(failed.rebase && {
          left: {
            rebase: failed.rebase,
            summary,
            detail: failed.detail,
            tipSha,
            lease: pushedSha,
          },
        }),
      };
    }
    const updated = await this.registry.update(record.id, { baseSha: tipSha });
    return {
      record: updated,
      ...(pushedSha === undefined ? {} : { lease: pushedSha }),
    };
  }

  /** A failed read proves nothing: only a Ticket the tracker answers for as done counts. */
  private async isDone(source: TicketSource, ref: string): Promise<boolean> {
    try {
      return (await source.get(ref)).status === 'done';
    } catch {
      return false;
    }
  }

  /** The Ticket's change is already on the base: close its open PR and the Ticket, saying so. */
  private async closeAsLanded(
    record: RunRecord,
    config: RepoConfig,
    source: TicketSource,
    cwd: string,
    base: string,
    target: PushTarget,
  ): Promise<RunRecord> {
    const body = `This change is already on ${base}, so there is nothing left to merge. Closing.`;
    try {
      assertOutboundAllowed(body, config.mode);
      const trigger = record.trigger;
      const prNumber = trigger.kind === 'conflict' ? String(trigger.prNumber) : '';
      const repoArgs = target.repo ? ['--repo', target.repo] : [];
      await this.exec('gh', ['pr', 'close', prNumber, ...repoArgs, '--comment', body], { cwd });
      await source.comment(record.ticketRef, body);
      await source.setStatus(record.ticketRef, 'done');
    } catch (error) {
      await this.log(record, `publishing failed: ${message(error)}`);
      return this.finish(record.id, {
        status: 'failed',
        result: {
          outcome: 'failed',
          summary: `Closing the landed change failed: ${message(error)}`,
        },
        failure: { kind: 'publish' },
      });
    }
    await this.log(record, `already on ${base}: closed the pull request and the Ticket`);
    return this.finish(record.id, {
      status: 'done',
      result: {
        outcome: 'done',
        summary: `Already on ${base}; closed the pull request and the Ticket.`,
      },
    });
  }

  /**
   * A refused push is a failed check, not a lost Run: queue a follow-up on the same branch with the
   * hook's output, unless this commit was refused before or the Ticket spent its follow-ups.
   */
  private async hookRefused(
    record: RunRecord,
    error: HookRefused,
    source: TicketSource,
  ): Promise<RunRecord> {
    const summary = `Publishing failed: ${error.message}`;
    await this.log(record, summary);
    const spent = (await this.registry.list()).filter(
      (r) => r.ticketRef === record.ticketRef && r.trigger.kind === 'hook-refused',
    ).length;
    const queued =
      spent < MAX_HOOK_FOLLOW_UPS
        ? await queueRun(
            {
              registry: this.registry,
              factory: { logDir: dirname(record.logPath) },
              now: () => new Date(),
              newId: () => randomUUID(),
            },
            {
              ticketRef: record.ticketRef,
              repoPath: record.repoPath,
              trigger: {
                kind: 'hook-refused',
                runId: record.id,
                headSha: error.headSha,
              },
              branch: record.branch,
              ...(record.ticketTitle === undefined ? {} : { ticketTitle: record.ticketTitle }),
              ...(record.baseBranch === undefined ? {} : { baseBranch: record.baseBranch }),
              ...(record.baseSha === undefined ? {} : { baseSha: record.baseSha }),
              mode: record.mode,
              flow: record.flow,
            },
          )
        : undefined;
    if (queued?.created) {
      await this.log(record, `queued Run ${queued.record.id} to fix what the hook refused`);
      await source
        .setStatus(record.ticketRef, 'in_progress')
        .catch((e) => this.log(record, `could not update the Ticket status: ${message(e)}`));
      return this.finish(record.id, {
        status: 'failed',
        result: { outcome: 'failed', summary },
        failure: { kind: 'publish' },
      });
    }
    return this.finish(record.id, {
      status: 'needs-human',
      result: {
        outcome: 'needs-human',
        reason: 'budget-exhausted',
        question: `The repository's pre-push hook refused ${error.headSha.slice(0, 8)} on ${record.branch} and the follow-up Runs did not get past it. Its output:\n${truncateTail(error.output)}\nWhat should change so the hook passes?`,
      },
    });
  }

  /** Push the branch and open the PR, or reuse the open one. Returns the PR url. */
  private async publish(
    queued: RunRecord,
    config: RepoConfig,
    ticket: Ticket,
    worktree: string,
    queuedBaseRef: string,
    hooksDir: string,
    summary: string,
    pullRequestBody: string | undefined,
    target: PushTarget,
    /** Remote tip of the branch before the Run rebased the branch it adopted. */
    adoptedLease?: string,
    /** The base was already moved to the repository's base (a conflict the agent resolved). */
    movedAlready = false,
    sandboxHook?: { path: string; gitDir: string },
  ): Promise<string> {
    const repoArgs = target.repo ? ['--repo', target.repo] : [];
    await this.setActivity(queued.id, 'Publishing');
    const settled = await this.settleBase(
      queued,
      config,
      worktree,
      queuedBaseRef,
      hooksDir,
      target,
    );
    const { record, baseRef, base } = settled;
    const moved = settled.moved || movedAlready;
    const lease = settled.lease ?? adoptedLease;
    const ahead = Number(
      await this.git(worktree, 'rev-list', '--count', `${baseRef}..${record.branch}`),
    );
    if (!(ahead > 0)) {
      // Only a follow-up has earlier work that may have landed elsewhere; a first Run still fails.
      if (record.trigger.kind === 'conflict') throw new AlreadyOnBase(base);
      throw new NoCommits();
    }

    if (config.mode === 'work') {
      for (const entry of await this.commitMessages(worktree, baseRef, record.branch)) {
        const [sha = '', body = ''] = entry.split('\x1f');
        const matches = forbiddenMatches(body);
        if (matches.length > 0) {
          throw new Error(
            `commit ${sha.slice(0, 8)} message is not allowed in Work Mode (${matches.join(', ')}); not pushed`,
          );
        }
      }
    }

    if (
      sandboxHook &&
      config.sandboxImage !== undefined &&
      (await (this.deps.pathExists ?? pathExists)(sandboxHook.path))
    ) {
      const headSha = await this.git(worktree, 'rev-parse', record.branch);
      const url = (
        await this.exec('git', ['remote', 'get-url', target.remote], {
          cwd: worktree,
        })
      ).stdout.trim();
      try {
        await runHookInSandbox({
          exec: this.exec,
          image: config.sandboxImage,
          cpus: this.deps.cpus,
          worktreePath: worktree,
          hook: sandboxHook,
          branch: record.branch,
          headSha,
          remote: target.remote,
          url,
        });
      } catch (error) {
        if (error instanceof HookFailed) throw new HookRefused(error.output, headSha);
        throw error;
      }
    }

    try {
      await withPublishLock(
        record.repoPath,
        () =>
          this.exec(
            'git',
            [
              '-c',
              `core.hooksPath=${hooksDir}`,
              'push',
              ...(lease === undefined ? [] : [`--force-with-lease=${record.branch}:${lease}`]),
              '--set-upstream',
              target.remote,
              record.branch,
            ],
            { cwd: worktree },
          ),
        this.deps.lockDir === undefined ? {} : { dir: this.deps.lockDir },
      );
    } catch (error) {
      const output = processOutput(error);
      if (!isHookRefusal(output)) throw error;
      throw new HookRefused(output, await this.git(worktree, 'rev-parse', record.branch));
    }

    const existing = GhPrListSchema.parse(
      JSON.parse(
        (
          await this.exec(
            'gh',
            [
              'pr',
              'list',
              ...repoArgs,
              '--head',
              record.branch,
              '--state',
              'open',
              '--json',
              'url',
              '--limit',
              '1',
            ],
            { cwd: worktree },
          )
        ).stdout,
      ),
    );
    if (existing[0]) {
      // Pushing the branch updated it; one whose base landed now targets the repository's base.
      if (moved) {
        await this.exec('gh', ['pr', 'edit', existing[0].url, ...repoArgs, '--base', base], {
          cwd: worktree,
        }).catch(async (error) => {
          await this.log(
            record,
            `could not retarget ${existing[0]?.url} to ${base}: ${message(error)}`,
          );
        });
      }
      return existing[0].url;
    }

    await this.assertBaseOnRemote(record, worktree, target.remote, base);

    const key = ticketKey(ticket.ref);
    const title = outboundText(
      pullRequestTitleFor(ticket.ref, ticket.title, config.conventions),
      `Work on ${key}`,
      config.mode,
    );
    // A "Ticket:" label is the factory's structure, which Work Mode text must not carry.
    const header = config.mode === 'work' ? ticket.url : `Ticket: ${ticket.url}`;
    // The agent's filled template, or today's body when there is none (or the agent returned none).
    const body = outboundText(
      pullRequestBody?.trim() ? pullRequestBody : `${header}\n\n${summary}`,
      header,
      config.mode,
    );
    assertOutboundAllowed(title, config.mode);
    assertOutboundAllowed(body, config.mode);
    const created = await this.exec(
      'gh',
      [
        'pr',
        'create',
        ...repoArgs,
        '--base',
        base,
        '--head',
        record.branch,
        '--title',
        title,
        '--body',
        body,
        ...(pullRequestIsDraft(config) ? ['--draft'] : []),
      ],
      { cwd: worktree },
    );
    const url = created.stdout.trim().split('\n').at(-1) ?? '';
    return z.string().url().parse(url);
  }

  /**
   * Why a Run stopped for silence and what it leaves: its commits no remote has and its
   * uncommitted files. A failed read is reported as unread, never as "nothing was lost".
   */
  private async silenceSummary(
    record: RunRecord,
    config: RepoConfig,
    worktreePath: string,
    baseRef: string,
    target: PushTarget,
  ): Promise<string> {
    const report = {
      idleTimeoutSeconds: config.idleTimeoutSeconds,
      branch: record.branch,
      worktreePath,
    };
    try {
      const log = await this.git(
        worktreePath,
        'log',
        '--format=%h %s',
        record.branch,
        '--not',
        baseRef,
        `--remotes=${target.remote}`,
      );
      const status = (await this.exec('git', ['status', '--porcelain'], { cwd: worktreePath }))
        .stdout;
      const left = {
        commits: log.split('\n').filter(Boolean),
        uncommitted: status
          .split('\n')
          .map((line) => line.slice(3).trim())
          .filter(Boolean),
      };
      return silenceSummary({ ...report, left });
    } catch (error) {
      await this.log(record, `could not read what the Run left: ${message(error)}`);
      return silenceSummary({
        ...report,
        left: undefined,
        readError: message(error),
      });
    }
  }

  private agents(
    sandcastle: SandcastleAdapter,
    config: RepoConfig,
    used: Set<string>,
    memoryEnv: Record<string, string> = {},
  ): FlowAgents {
    const wire = async <O extends { env?: Record<string, string> | undefined }>(
      kind: AgentKind,
      options: O | undefined,
      build: (env: Record<string, string>) => ReturnType<FlowAgents['claude']>,
    ) => {
      const profile = profileFor(kind, config.mode);
      const credentials = await resolveCredentials(profile, this.exec);
      // Credentials last: a flow cannot override the account.
      const provider = await build({
        ...BASE_AGENT_ENV,
        ...memoryEnv,
        ...options?.env,
        ...credentials,
      });
      used.add(profileLabel(profile));
      return provider;
    };
    return {
      claude: (model, options) =>
        wire('claude', options, async (env) =>
          sandcastle.claudeCode(model ?? process.env.FRACTORY_MODEL ?? RUN_CLAUDE_MODEL, {
            ...options,
            env,
          }),
        ),
      opencode: (model, options) =>
        wire('opencode', options, async (env) =>
          sandcastle.opencode(
            model ?? process.env.FRACTORY_OPENCODE_MODEL ?? DEFAULT_OPENCODE_MODEL,
            { ...options, env },
          ),
        ),
    };
  }

  async run(runId: string): Promise<RunRecord> {
    const initial = await this.registry.get(runId);
    if (!initial) throw new Error(`Run ${runId} not found`);
    if (!['queued', 'running'].includes(initial.status)) return initial;

    try {
      return await this.runInner(initial);
    } catch (error) {
      await this.log(initial, `run failed: ${message(error)}`);
      return this.finish(initial.id, {
        status: 'failed',
        result: { outcome: 'failed', summary: message(error) },
        failure: { kind: 'infra' },
      });
    }
  }

  private async finish(id: string, patch: Partial<RunRecord>): Promise<RunRecord> {
    const current = await this.registry.get(id);
    const tokens = current
      ? await measureRun({ ...current, ...patch }, this.transcripts).catch(
          // A failed read proves nothing: record why, never a guess.
          () => ({ unmeasured: 'transcript-unreadable' as const }),
        )
      : undefined;
    return this.registry.update(id, {
      ...patch,
      ...(tokens && { tokens }),
      finishedAt: new Date().toISOString(),
    });
  }

  /**
   * A Restack (Spec 0004): rebase the Run's branch onto the new tip of the branch it is stacked on
   * and push it. No agent, no prompt, no pull request. A rebase that conflicts is aborted, so the
   * branch stays exactly as it was pushed, and the Run fails for the owner to decide.
   */
  private async restack(
    initial: RunRecord,
    config: RepoConfig,
    source: TicketSource,
    fromSha: string,
  ): Promise<RunRecord> {
    let record = initial;
    const base = record.baseBranch;
    if (base === undefined) throw new Error('a Restack needs the branch it is stacked on');
    const { branch } = record;
    const target = await this.resolveRemote(record, config);
    const { remote } = target;
    await this.exec('git', ['fetch', remote, base, branch], {
      cwd: record.repoPath,
    });
    const baseRef = `${remote}/${base}`;
    const branchRef = `${remote}/${branch}`;
    const tipSha = await this.git(record.repoPath, 'rev-parse', baseRef);
    const pushedSha = await this.git(record.repoPath, 'rev-parse', branchRef);

    const sandcastle = this.deps.sandcastle ?? (await sandcastleAdapter());
    // A branch cleanup deleted locally is recreated from the pushed one, never from the base.
    const worktree = await this.prepareWorktree(record, sandcastle, remote, branchRef);
    const cwd = worktree.worktreePath;
    record = await this.registry.update(record.id, { worktreePath: cwd });
    const head = await this.git(cwd, 'rev-parse', 'HEAD');
    if (head !== pushedSha) {
      throw new Error(
        `local ${branch} is at ${head.slice(0, 8)} but ${branchRef} is at ${pushedSha.slice(0, 8)}; not restacked, left for the owner`,
      );
    }
    const { hooksDir } = await installPrePushHook({
      worktreePath: cwd,
      baseBranch: config.baseBranch,
      runBaseBranch: base,
      exec: this.exec,
    });

    // Replay only the branch's own commits when the old tip is known: the base may have been
    // rewritten (a restacked blocker), and its old commits must not come along.
    const ownCommitsFrom = await this.exec(
      'git',
      ['merge-base', '--is-ancestor', fromSha, 'HEAD'],
      {
        cwd,
      },
    ).then(
      () => fromSha,
      () => undefined,
    );
    // Rebased commits keep the committer of the branch tip, not whoever runs the host.
    const identity = await this.tipCommitter(cwd);
    await this.log(record, `rebasing ${branch} onto ${baseRef} (${tipSha.slice(0, 8)})`);
    try {
      await this.exec(
        'git',
        [
          ...identity,
          'rebase',
          ...(ownCommitsFrom ? ['--onto', baseRef, ownCommitsFrom] : [baseRef]),
        ],
        { cwd },
      );
    } catch (error) {
      const conflicted = await this.git(cwd, 'diff', '--name-only', '--diff-filter=U').catch(
        () => '',
      );
      await this.exec('git', ['rebase', '--abort'], { cwd }).catch(async (abortError) => {
        await this.log(record, `could not abort the rebase: ${message(abortError)}`);
      });
      const files = conflicted.split('\n').filter(Boolean);
      const summary = `Rebasing ${branch} onto ${base} (${tipSha.slice(0, 8)}) ${rebaseOutcome(files, files.length > 0)}; the rebase was aborted and ${branch} is left as it was pushed for the owner. ${message(error)}`;
      await this.log(record, summary);
      return this.finish(record.id, {
        status: 'failed',
        result: { outcome: 'failed', summary },
        failure: { kind: 'restack' },
      });
    }

    await this.exec(
      'git',
      [
        '-c',
        `core.hooksPath=${hooksDir}`,
        'push',
        `--force-with-lease=${branch}:${pushedSha}`,
        remote,
        branch,
      ],
      { cwd },
    );
    const newHead = await this.git(cwd, 'rev-parse', 'HEAD');
    const prUrl = [...(await this.registry.list())]
      .filter((r) => r.ticketRef === record.ticketRef && r.prUrl)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1)?.prUrl;
    try {
      await source.setStatus(record.ticketRef, 'in_review');
    } catch (error) {
      await this.log(record, `restacked but the Ticket status was not updated: ${message(error)}`);
    }
    return this.finish(record.id, {
      status: 'done',
      baseSha: tipSha,
      ...(prUrl === undefined ? {} : { prUrl }),
      result: {
        outcome: 'done',
        summary: `Rebased ${branch} onto ${base} at ${tipSha.slice(0, 8)} and pushed it (${newHead.slice(0, 8)}).`,
      },
    });
  }

  private async runInner(initial: RunRecord): Promise<RunRecord> {
    let record = await this.registry.update(initial.id, {
      status: 'running',
      pid: this.deps.pid ?? process.pid,
    });
    const config = await (this.deps.loadRepoConfig ?? defaultLoadRepoConfig)(record.repoPath);
    record = await this.registry.update(record.id, {
      mode: config.mode,
      flow: config.flow,
    });
    const source =
      typeof this.deps.ticketSource === 'function'
        ? this.deps.ticketSource(config)
        : this.deps.ticketSource;

    if (record.trigger.kind === 'restack') {
      await this.setActivity(record.id, 'Restacking');
      return this.restack(record, config, source, record.trigger.fromSha);
    }

    const ticket = await source.get(record.ticketRef);
    if (
      ticket.status === 'done' &&
      (record.trigger.kind === 'ticket-ready' || record.trigger.kind === 'recovery')
    ) {
      // Closed outside the factory: do not reopen it, change its labels or retry it.
      const summary = `Not needed: ${record.ticketRef} is already done in the tracker.`;
      await this.log(record, summary);
      return this.finish(record.id, {
        status: 'not-needed',
        result: { outcome: 'done', summary },
      });
    }
    const rules = await (this.deps.readRules ?? defaultReadRules)();
    const followUp = await this.followUp(record);
    // Material Fractory could not load is a failure of Fractory's, not a question for the owner.
    const missing =
      followUp?.kind === 'ci-failed' && followUp.log === undefined
        ? 'the failing CI log'
        : followUp?.kind === 'review-comment' && followUp.comment === undefined
          ? 'the review comment'
          : undefined;
    if (missing !== undefined) {
      const summary = `Could not load ${missing} for PR #${record.trigger.kind === 'ci-failed' || record.trigger.kind === 'review-comment' ? record.trigger.prNumber : ''}; no agent was started.`;
      await this.log(record, summary);
      return this.finish(record.id, {
        status: 'failed',
        result: { outcome: 'failed', summary },
        failure: { kind: 'infra' },
      });
    }

    await refuseEnvCredentials(record.repoPath);
    const flow = await (this.deps.loadFlow ?? loadFlow)(config.flow);
    await this.setActivity(record.id, 'Preparing the worktree');

    const target = await this.resolveRemote(record, config);
    // A branch an earlier Run left behind is adopted, and brought up to date before it is worked on.
    const adopted = (await this.adoptedTip(record)) !== undefined;
    let forkCandidates: string[] = [];
    if (adopted) {
      const history = await this.adoptionHistory(record);
      record = history.record;
      forkCandidates = history.forkCandidates;
      const recorded = runBaseBranch(record, config.baseBranch);
      if (recorded !== config.baseBranch) {
        const landed = await this.baseLanded(record, record.repoPath, target, recorded);
        if (landed !== undefined) {
          await this.log(record, `${landed}; building ${record.branch} on ${config.baseBranch}`);
          record = await this.registry.update(record.id, {
            baseBranch: config.baseBranch,
          });
        }
      }
    }
    let startedOnBase = false;
    const stackedOn = runBaseBranch(record, config.baseBranch);
    if (!adopted && stackedOn !== config.baseBranch) {
      // A blocker that merged first has no branch left to build on; its work is on the base branch.
      if ((await this.baseMissing(record, record.repoPath, target, stackedOn)) === true) {
        const merged = await this.baseMerged(record, record.repoPath, target, stackedOn);
        if (merged === undefined) {
          throw new Error(
            `${stackedOn} is no longer on ${target.remote} and its pull request is not known to have merged, so ${record.branch} has nothing to build on`,
          );
        }
        await this.log(record, `${merged}; building ${record.branch} on ${config.baseBranch}`);
        record = await this.registry.update(record.id, {
          baseBranch: config.baseBranch,
        });
        startedOnBase = true;
      }
    }
    const baseRef = await this.resolveBaseRef(
      record,
      target.remote,
      runBaseBranch(record, config.baseBranch),
    );
    if (
      !adopted &&
      record.baseBranch !== undefined &&
      (record.baseSha === undefined || startedOnBase)
    ) {
      // The tip the stack starts from: a later Restack compares the blocker's branch with it.
      const baseSha = await this.git(record.repoPath, 'rev-parse', baseRef).catch(() => '');
      if (baseSha) record = await this.registry.update(record.id, { baseSha });
    }
    // Every profile a Flow may equip, resolved now so `equip` stays synchronous; a failure is kept
    // for the profile it belongs to and only ends the Run when the Flow asks for that profile.
    const defaultProfile = config.flowContext?.[config.flow];
    const profileNames = [
      ...new Set([defaultProfile, ...Object.keys(config.contextProfiles ?? {})]),
    ];
    const equipment = new Map<
      string | undefined,
      { profile: ContextProfile; mounts: MountConfig[] } | ContextProfileError
    >();
    const repoSkills = await listRepoSkills(record.repoPath);
    for (const name of profileNames) {
      try {
        const profile = equippedProfile(config, config.flow, repoSkills, name);
        const mounts = await resolveSkills(profile, {
          repoPath: record.repoPath,
          hostSkillsDir: this.deps.hostSkillsDir ?? join(homedir(), '.claude', 'skills'),
          exists: this.deps.pathExists ?? pathExists,
        });
        equipment.set(name, { profile, mounts });
      } catch (error) {
        if (!(error instanceof ContextProfileError)) throw error;
        equipment.set(name, error);
      }
    }
    const needsAccess = (error: ContextProfileError) =>
      this.log(record, error.message).then(() =>
        this.finish(record.id, {
          status: 'needs-human',
          result: {
            outcome: 'needs-human',
            reason: 'needs-access',
            question: error.message,
          },
        }),
      );
    const defaultEquipment = equipment.get(defaultProfile);
    if (defaultEquipment instanceof ContextProfileError) return needsAccess(defaultEquipment);
    // Every Flow Run is sandboxed (Spec 0012); the schema stays loose for Automation Runs on the host.
    if (config.sandboxImage === undefined) {
      return needsAccess(
        new ContextProfileError(
          `${record.repoPath} has no sandboxImage in .fractory.json, and every Flow Run needs one. Which sandbox image should its Runs use?`,
        ),
      );
    }
    const extraMounts: MountConfig[] = [];
    const sandcastle = this.deps.sandcastle ?? (await sandcastleAdapter());
    const worktree = await this.prepareWorktree(record, sandcastle, target.remote, baseRef);
    const rulesOf = new Map<string | undefined, { path: string; content: string }[]>();
    for (const [name, found] of equipment) {
      if (found instanceof ContextProfileError) continue;
      const rules: { path: string; content: string }[] = [];
      try {
        for (const path of found.profile.rules) {
          const full = join(worktree.worktreePath, path);
          const content = await readFile(full, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            throw new ContextProfileError(
              `The Context Profile names the rules file "${path}", but ${full} does not exist in the worktree. Add it to the repository.`,
            );
          });
          rules.push({ path, content });
        }
        rulesOf.set(name, rules);
      } catch (error) {
        if (!(error instanceof ContextProfileError)) throw error;
        equipment.set(name, error);
      }
    }
    const defaultFailed = equipment.get(defaultProfile);
    if (defaultFailed instanceof ContextProfileError) return needsAccess(defaultFailed);
    // Neither the owner's rules nor the Spec may stop a Run: a failed read leaves a gap, not a failure.
    const ownerRules = await (this.deps.readOwnerRules ?? defaultReadOwnerRules)().catch(
      () => undefined,
    );
    if (ownerRules === undefined) {
      await this.log(
        record,
        'owner rules (~/.agents/AGENTS.md) not available; prompt goes without',
      );
    }
    const specPath = specPathOf(ticket.body);
    const spec =
      specPath === undefined
        ? undefined
        : {
            path: specPath,
            content: await readFile(join(worktree.worktreePath, specPath), 'utf8').catch(
              () => undefined,
            ),
          };
    // Memory is background: an unreachable server or a failed read leaves a gap, never a failure.
    const memory = await this.memoryBaseline(record, worktree.worktreePath);
    const memoryKit = await this.memoryEquipment(record, worktree.worktreePath);
    extraMounts.push(...(memoryKit?.mounts ?? []));
    const settings = {
      ...(config.mode === 'work' ? WORK_MODE_CLAUDE_SETTINGS : {}),
      ...memoryKit?.settings,
    };
    if (Object.keys(settings).length > 0) {
      // Claude Code adds a Co-Authored-By trailer unless its settings turn attribution off.
      const settingsPath = join(dirname(record.logPath), `${record.id}.claude-settings.json`);
      await mkdir(dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify(settings));
      extraMounts.push({
        hostPath: settingsPath,
        sandboxPath: '~/.claude/settings.json',
        readonly: true,
      });
    }
    const pullRequestTemplate = await findPullRequestTemplate(worktree.worktreePath, (line) =>
      this.log(record, line),
    );
    let adoptedLease: string | undefined;
    let startLeft: LeftRebase | undefined;
    if (adopted) {
      const updated = await this.bringUpToDate(
        record,
        config,
        worktree.worktreePath,
        baseRef,
        runBaseBranch(record, config.baseBranch),
        forkCandidates,
        target.remote,
      );
      record = await this.registry.update(updated.record.id, {
        worktreePath: worktree.worktreePath,
      });
      if (updated.conflict !== undefined && !updated.left) {
        await this.log(record, updated.conflict);
        return this.finish(record.id, {
          status: 'failed',
          result: { outcome: 'failed', summary: updated.conflict },
          failure: { kind: 'restack' },
        });
      }
      // A conflict is left in progress for the agent; the Run stops for the owner only if it fails.
      startLeft = updated.left;
      adoptedLease = updated.lease ?? updated.left?.lease;
    }
    const { hooksDir, sandboxHook } = await installPrePushHook({
      worktreePath: worktree.worktreePath,
      baseBranch: config.baseBranch,
      runBaseBranch: record.baseBranch,
      repoHook: config.prePushHook,
      exec: this.exec,
    });
    record = await this.registry.update(record.id, {
      worktreePath: worktree.worktreePath,
    });
    await this.log(
      record,
      `worktree ready at ${worktree.worktreePath}; running flow ${config.flow}`,
    );

    const usedAgents = new Set<string>();
    let sessionId: string | undefined;
    let iterationsUsed = 0;
    let silenced = false;
    // What the last flow run failed on; the agent unless the flow or the clock says otherwise.
    let failureKind: FailureKind = 'agent';
    const tracked = wrapWorktree(
      worktree,
      config.idleTimeoutSeconds,
      (id) => {
        sessionId = id;
      },
      (count) => {
        iterationsUsed += count;
      },
      (error) => {
        void this.log(
          record,
          `sandbox setup failed, retrying once: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
        );
      },
    );
    const stack =
      record.baseBranch !== undefined && record.baseBranch !== config.baseBranch
        ? { baseBranch: record.baseBranch, repoBaseBranch: config.baseBranch }
        : undefined;
    const runFlow = async (
      rebase: RebaseInProgress | undefined,
      maxIterations: number,
    ): Promise<RunResult> => {
      // The sandbox and prompt builder of one profile on the Coder Baseline; a stacked Run's
      // prompt says where it stands, whatever the flow passes.
      const equip = (name?: string) => {
        const key = name ?? defaultProfile;
        const found = equipment.get(key);
        if (found === undefined) {
          throw new ContextProfileError(
            `The Flow asked for Context Profile "${name}", which is not declared in contextProfiles`,
          );
        }
        if (found instanceof ContextProfileError) throw found;
        const profileRules = rulesOf.get(key) ?? [];
        const mounts = [...found.mounts, ...extraMounts];
        return {
          sandbox: sandcastle.sandbox(config.sandboxImage, this.deps.cpus, {
            mounts,
          }),
          buildPrompt: ((input) =>
            buildPrompt({
              ...input,
              stack: input.stack ?? stack,
              rebase: input.rebase ?? rebase,
              profileRules: input.profileRules ?? profileRules,
              ownerRules: input.ownerRules ?? ownerRules,
              spec: input.spec ?? spec,
              memory: input.memory ?? memory,
              pullRequestTemplate: input.pullRequestTemplate ?? pullRequestTemplate,
            })) as typeof buildPrompt,
        };
      };
      let flowResult: unknown;
      try {
        flowResult = await flow({
          ticket,
          repoConfig: config,
          followUp,
          rules,
          worktree: tracked,
          ...equip(undefined),
          equip,
          agents: this.agents(sandcastle, config, usedAgents, memoryKit?.env),
          logPath: record.logPath,
          maxIterations,
          idleTimeoutSeconds: config.idleTimeoutSeconds,
          completionSignal: COMPLETION_SIGNAL,
          parseRunResult,
          activity: (name) => this.setActivity(record.id, name, flow.steps),
        });
      } catch (error) {
        silenced = isIdleTimeout(error);
        failureKind = silenced ? 'timeout' : 'flow';
        if (silenced) {
          await this.log(record, `stopped for silence: ${message(error)}`);
          flowResult = {
            outcome: 'failed',
            summary: await this.silenceSummary(
              record,
              config,
              worktree.worktreePath,
              baseRef,
              target,
            ),
          };
        } else {
          flowResult =
            error instanceof ContextProfileError
              ? {
                  outcome: 'needs-human',
                  reason: 'needs-access',
                  question: error.message,
                }
              : error instanceof MissingCredentialError
                ? {
                    outcome: 'needs-human',
                    reason: 'needs-access',
                    question: error.question,
                  }
                : {
                    outcome: 'failed',
                    summary: `The flow "${config.flow}" failed: ${message(error)}`,
                  };
        }
      }
      const validated = RunResultSchema.safeParse(flowResult);
      if (!validated.success) failureKind = 'flow';
      return validated.success
        ? validated.data
        : {
            outcome: 'failed',
            summary: `The flow "${config.flow}" returned an invalid result: ${validated.error.message}`,
          };
    };
    let result = await runFlow(startLeft?.rebase, config.maxIterations);
    record = await this.registry.update(record.id, {
      ...(usedAgents.size > 0 ? { agents: [...usedAgents] } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    await this.log(record, `flow result: ${result.outcome}`);

    let movedByAgent = false;
    if (startLeft) {
      if (result.outcome === 'done' && !(await this.rebaseInProgress(worktree.worktreePath))) {
        await this.adoptAgentRebase(record, worktree.worktreePath);
        // A rebase onto the repository's base ends the stack: publish must not replay it.
        movedByAgent = startLeft.rebase.onto === `${target.remote}/${config.baseBranch}`;
        record = await this.registry.update(record.id, {
          baseSha: startLeft.tipSha,
          ...(movedByAgent ? { baseBranch: config.baseBranch } : {}),
        });
      } else {
        // Not finished: the branch is left as it was for the owner.
        await this.abortRebase(record, worktree.worktreePath);
        if (result.outcome === 'done') {
          const summary = `${startLeft.summary}; the agent did not finish the rebase, so it was aborted, nothing was published and ${record.branch} is left as it was for the owner. ${startLeft.detail}`;
          result = { outcome: 'failed', summary };
          failureKind = 'restack';
        }
      }
    }

    if (result.outcome === 'needs-human') {
      if (config.mode === 'personal') {
        try {
          const body = `Needs a human (${result.reason}): ${result.question}\n\nAnswer with: fractory answer ${record.id} --body-file <path>`;
          assertOutboundAllowed(body, config.mode);
          await source.comment(record.ticketRef, body);
        } catch (error) {
          await this.log(record, `could not comment on the Ticket: ${message(error)}`);
        }
      }
      return this.finish(record.id, { status: 'needs-human', result });
    }
    if (result.outcome === 'failed') {
      return this.finish(record.id, {
        status: 'failed',
        result,
        failure: { kind: failureKind },
        ...(silenced
          ? {
              stoppedForSilence: {
                idleTimeoutSeconds: config.idleTimeoutSeconds,
              },
            }
          : {}),
      });
    }

    try {
      const publish = (
        rec: RunRecord,
        ref: string,
        lease: string | undefined,
        moved?: boolean,
      ): Promise<string> =>
        this.publish(
          rec,
          config,
          ticket,
          worktree.worktreePath,
          ref,
          hooksDir,
          result.summary,
          pullRequestTemplate === undefined ? undefined : result.pullRequestBody,
          target,
          lease,
          moved,
          sandboxHook,
        );
      let prUrl: string;
      try {
        prUrl = await publish(record, baseRef, adoptedLease, movedByAgent || undefined);
      } catch (error) {
        if (!(error instanceof RebaseConflict)) throw error;
        // The base moved under the finished work: the agent resolves the conflict in a follow-up
        // iteration, within what is left of the Run's budget.
        const { left } = error;
        await this.log(record, `${left.summary}; asking the agent to resolve it`);
        const remaining = config.maxIterations - iterationsUsed;
        const again = remaining > 0 ? await runFlow(left.rebase, remaining) : undefined;
        if (again?.outcome === 'done' && !(await this.rebaseInProgress(worktree.worktreePath))) {
          await this.adoptAgentRebase(record, worktree.worktreePath);
          record = await this.registry.update(record.id, {
            baseBranch: error.base,
            baseSha: left.tipSha,
          });
          prUrl = await publish(record, error.baseRef, left.lease ?? adoptedLease, true);
        } else {
          await this.abortRebase(record, worktree.worktreePath);
          const where = await this.pushAsItWas(record, worktree.worktreePath, hooksDir, target);
          throw new Error(
            `${left.summary}; the agent did not finish the rebase, so it was aborted and ${where}. ${left.detail}`,
          );
        }
      }
      record = await this.registry.update(record.id, { prUrl });
      try {
        await source.setStatus(record.ticketRef, 'in_review');
      } catch (error) {
        await this.log(
          record,
          `PR is open but the Ticket status was not updated: ${message(error)}`,
        );
      }
      return this.finish(record.id, { status: 'done', result });
    } catch (error) {
      if (error instanceof AlreadyOnBase) {
        return this.closeAsLanded(
          record,
          config,
          source,
          worktree.worktreePath,
          error.base,
          target,
        );
      }
      if (error instanceof HookRefused) {
        return this.hookRefused(record, error, source);
      }
      if (error instanceof NoCommits && (await this.isDone(source, record.ticketRef))) {
        const summary = `Not needed: ${record.ticketRef} is already done in the tracker and the agent made no commits.`;
        await this.log(record, summary);
        return this.finish(record.id, {
          status: 'not-needed',
          result: { outcome: 'done', summary },
        });
      }
      await this.log(record, `publishing failed: ${message(error)}`);
      return this.finish(record.id, {
        status: 'failed',
        result: {
          outcome: 'failed',
          summary: `Publishing failed: ${message(error)}`,
        },
        failure: { kind: 'publish' },
      });
    }
  }
}

/** Entry for `fractory run-exec <id>`: runs the Run to completion and records its final state. */
export const executeRun = (runId: string, deps: ExecuteDeps): Promise<RunRecord> =>
  new Executor(deps).run(runId);
