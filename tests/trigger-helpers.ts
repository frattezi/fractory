import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutomationRunRecord } from '../src/contracts/automation.ts';
import type { FactoryConfig } from '../src/contracts/factory-config.ts';
import type { PullRequest } from '../src/contracts/pull-request-snapshot.ts';
import type { RepoConfig } from '../src/contracts/repo-config.ts';
import { RUN_RECORD_VERSION, type RunRecord, runKey } from '../src/contracts/run.ts';
import {
  type Ticket,
  TicketNotFoundError,
  type TicketRef,
  type TicketSource,
  type TicketStatus,
} from '../src/contracts/ticket.ts';
import { type Gh, type PrView, PrViewSchema } from '../src/github/gh.ts';
import { AutomationStore } from '../src/registry/automations.ts';
import { RunRegistry } from '../src/registry/registry.ts';
import type { Logger, PidState } from '../src/trigger/support.ts';
import type { TickDeps } from '../src/trigger/tick.ts';

export const personalRepo: RepoConfig = {
  mode: 'personal',
  ticketSource: { kind: 'github', repo: 'me/app' },
  hasCi: true,
  ticketGate: false,
  baseBranch: 'main',
  maxIterations: 10,
  idleTimeoutSeconds: 1800,
  prePushHook: 'sandbox',
  flow: 'build',
};
export const workRepo: RepoConfig = { ...personalRepo, mode: 'work' };

export const makeTicket = (
  n: number,
  status: TicketStatus = 'ready',
  title = `Add thing ${n}`,
): Ticket => ({
  ref: `github:me/app#${n}` as TicketRef,
  title,
  body: 'body',
  url: `https://github.com/me/app/issues/${n}`,
  status,
  updatedAt: '2026-01-01T00:00:00.000Z',
  blockedBy: [],
  relationErrors: [],
});

export class FakeSource implements TicketSource {
  tickets = new Map<string, Ticket>();
  /** When true, setStatus records the change but listReady keeps returning the Ticket. */
  stickyReady = false;
  statusCalls: [string, TicketStatus][] = [];
  /** Refs the tracker answers do not exist; any other unknown ref fails to read. */
  missing = new Set<string>();
  /** Every ref `get` was asked for, in order. */
  gets: string[] = [];
  constructor(tickets: Ticket[] = []) {
    for (const t of tickets) this.tickets.set(t.ref, t);
  }
  async listReady(): Promise<Ticket[]> {
    return [...this.tickets.values()].filter((t) => t.status === 'ready');
  }
  /** When set, listAll fails with it. */
  listAllError: Error | undefined;
  async listAll(): Promise<Ticket[]> {
    if (this.listAllError) throw this.listAllError;
    return [...this.tickets.values()];
  }
  async get(ref: TicketRef): Promise<Ticket> {
    this.gets.push(ref);
    if (this.missing.has(ref)) throw new TicketNotFoundError(ref);
    const t = this.tickets.get(ref);
    if (!t) throw new Error(`no ${ref}`);
    return t;
  }
  async setStatus(ref: TicketRef, status: TicketStatus): Promise<void> {
    this.statusCalls.push([ref, status]);
    const t = this.tickets.get(ref);
    if (t && !this.stickyReady) this.tickets.set(ref, { ...t, status });
  }
  comments: [string, string][] = [];
  /** When set, `comment` throws it instead of recording the comment. */
  commentError: Error | undefined;
  async comment(ref: TicketRef, body: string): Promise<void> {
    if (this.commentError) throw this.commentError;
    this.comments.push([ref, body]);
  }
}

export const makePr = (overrides: Record<string, unknown> = {}): PrView =>
  PrViewSchema.parse({
    number: 7,
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    baseRefName: 'main',
    headRefOid: 'sha1',
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [],
    comments: [],
    ...overrides,
  });

export class FakeGh implements Gh {
  prs = new Map<string, PrView | Error>();
  merges: string[] = [];
  user: string | Error = 'factory-bot';
  /** Followed pull requests by `owner/name`; a repo not here has none. */
  followed = new Map<string, PullRequest[] | Error>();
  async listFollowedPullRequests(repo: string): Promise<PullRequest[]> {
    const found = this.followed.get(repo) ?? [];
    if (found instanceof Error) throw found;
    return found;
  }
  async viewPr(_cwd: string, pr: string): Promise<PrView> {
    const found = this.prs.get(pr);
    if (!found) throw new Error(`no PR ${pr}`);
    if (found instanceof Error) throw found;
    return found;
  }
  mergeFacts: { mergeCommit?: string; files: string[] } | Error = new Error('no merge facts');
  async prMergeFacts(): Promise<{ mergeCommit?: string; files: string[] }> {
    if (this.mergeFacts instanceof Error) throw this.mergeFacts;
    return this.mergeFacts;
  }
  /** Set when no failed job has a log yet. */
  ciLogMissing = false;
  async failedCiLog(): Promise<string | undefined> {
    return this.ciLogMissing ? undefined : 'FAIL: test x';
  }
  async mergeSquash(_cwd: string, pr: string): Promise<void> {
    this.merges.push(pr);
  }
  async currentUser(): Promise<string> {
    if (this.user instanceof Error) throw this.user;
    return this.user;
  }
}

export const memoryLogger = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`INFO ${m}`),
    warn: (m) => lines.push(`WARN ${m}`),
    error: (m) => lines.push(`ERROR ${m}`),
  };
};

export const PR_URL = 'https://github.com/me/app/pull/7';

export interface Harness {
  deps: TickDeps;
  registry: RunRegistry;
  factory: FactoryConfig;
  source: FakeSource;
  gh: FakeGh;
  launched: string[];
  /** Automation Run ids, in launch order; their stubbed pids are 5001, 5002, ... */
  launchedAutomations: string[];
  log: ReturnType<typeof memoryLogger>;
  pids: Map<number, PidState>;
  configs: Map<string, RepoConfig | Error>;
  /** Remote branch tips by branch; a branch not here is absent on the remote. */
  tips: Map<string, string | Error>;
  /** Every branch whose tip was read, in order. */
  tipReads: string[];
  setNow(date: Date): void;
}

export const makeHarness = async (
  options: { repos?: string[]; maxConcurrentRuns?: number; config?: RepoConfig } = {},
): Promise<Harness> => {
  const root = await mkdtemp(join(tmpdir(), 'fractory-tick-'));
  const repos = options.repos ?? ['/repo/app'];
  const factory: FactoryConfig = {
    repos,
    maxConcurrentRuns: options.maxConcurrentRuns ?? 3,
    staleWorktreeDays: 7,
    registryDir: join(root, 'runs'),
    logDir: join(root, 'logs'),
    // Host Limits are off so tests keep their meaning; resource tests switch them on.
    resources: false,
    hostStatePath: join(root, 'host.json'),
    automationsDir: join(root, 'automations'),
  };
  const registry = new RunRegistry(factory.registryDir);
  const source = new FakeSource();
  const gh = new FakeGh();
  const log = memoryLogger();
  const launched: string[] = [];
  const launchedAutomations: string[] = [];
  const automationStore = new AutomationStore(factory.automationsDir);
  const pids = new Map<number, PidState>();
  const configs = new Map<string, RepoConfig | Error>(
    repos.map((r) => [r, options.config ?? personalRepo]),
  );
  const tips = new Map<string, string | Error>();
  const tipReads: string[] = [];
  let now = new Date('2026-06-01T10:00:00.000Z');
  let counter = 0;
  const deps: TickDeps = {
    factory,
    registry,
    async loadRepoConfig(repoPath) {
      const c = configs.get(repoPath);
      if (!c) throw new Error(`no config ${repoPath}`);
      if (c instanceof Error) throw c;
      return c;
    },
    createTicketSource: () => source,
    gh,
    async branchTip(_repoPath, _config, branch) {
      tipReads.push(branch);
      const tip = tips.get(branch);
      if (tip instanceof Error) throw tip;
      return tip;
    },
    async launchRun(record) {
      launched.push(record.id);
      await registry.update(record.id, { status: 'running', pid: 4000 + launched.length });
    },
    async launchAutomationRun(record: AutomationRunRecord) {
      launchedAutomations.push(record.id);
      await automationStore.writeRun({
        ...record,
        status: 'running',
        pid: 5000 + launchedAutomations.length,
      });
    },
    checkPid: (pid) => pids.get(pid) ?? 'alive',
    now: () => {
      // each reading advances the clock so createdAt orders Runs deterministically
      now = new Date(now.getTime() + 1000);
      return now;
    },
    newId: () => `run-${++counter}`,
    log,
  };
  return {
    deps,
    registry,
    factory,
    source,
    gh,
    launched,
    launchedAutomations,
    log,
    pids,
    configs,
    tips,
    tipReads,
    setNow: (d) => {
      now = d;
    },
  };
};

export const makeRun = (overrides: Partial<RunRecord> = {}): RunRecord => {
  const id = overrides.id ?? 'r1';
  const ticketRef = overrides.ticketRef ?? 'github:me/app#1';
  const trigger = overrides.trigger ?? { kind: 'ticket-ready' as const };
  return {
    version: RUN_RECORD_VERSION,
    id,
    key: runKey(ticketRef, trigger),
    ticketRef,
    repoPath: '/repo/app',
    trigger,
    status: 'done',
    branch: 'fractory/1-add-thing-1',
    logPath: `/logs/${id}.log`,
    createdAt: '2026-05-31T10:00:00.000Z',
    updatedAt: '2026-05-31T10:00:00.000Z',
    ...overrides,
  };
};

export const writeJson = async (path: string, value: unknown): Promise<void> => {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value));
};
