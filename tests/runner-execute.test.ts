import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type RepoConfig, RepoConfigSchema } from '../src/contracts/repo-config.ts';
import {
  RUN_RECORD_VERSION,
  type RunRecord,
  type Trigger,
  answerRequestPath,
  commentsFilePath,
  runKey,
} from '../src/contracts/run.ts';
import type { Ticket, TicketSource, TicketStatus } from '../src/contracts/ticket.ts';
import type { Flow } from '../src/flows/types.ts';
import { RunRegistry } from '../src/registry/registry.ts';
import type { Exec } from '../src/runner/exec.ts';
import { type ExecuteDeps, executeRun } from '../src/runner/execute.ts';
import { isIdleTimeout } from '../src/runner/silence.ts';
import type { SandcastleAdapter } from '../src/runner/types.ts';

const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({
  ref: 'github:me/repo#1',
  title: 'Add a thing',
  body: 'Do the thing.',
  url: 'https://github.com/me/repo/issues/1',
  status: 'in_progress',
  updatedAt: new Date().toISOString(),
  blockedBy: [],
  relationErrors: [],
  ...overrides,
});

const DEFAULT_KEYCHAIN: Record<string, string> = {
  'fractory.claude.work': 'work-token',
  'fractory.claude.personal': 'personal-token',
  'fractory.opencode.personal': 'oc-key',
};

const done = '<result>{"outcome":"done","summary":"Added it"}</result>';

interface AgentRequest {
  prompt: string;
  maxIterations: number;
  idleTimeoutSeconds?: number;
  completionSignal: string;
  logging: { type: string; path: string };
  agent: { name: string; env: Record<string, string> };
  sandbox: unknown;
}

interface Setup {
  /** `git remote -v` output; default: origin is me/repo. */
  remotes?: string;
  mode?: RepoConfig['mode'];
  trigger?: Trigger;
  stdout?: string;
  completed?: boolean;
  ticket?: Ticket;
  commitsAhead?: string;
  commitBody?: string;
  existingPr?: string;
  /** Whether `git ls-remote` finds the base branch on the remote. Default: yes. */
  baseOnRemote?: boolean;
  failOn?: (file: string, args: string[]) => boolean;
  /** What a `git push` throws, as execFile's error does: with the process's stdout and stderr. */
  pushError?: { stdout?: string; stderr?: string };
  /** The repository has its own pre-push hook at `/repo/.git/hooks/pre-push`. */
  repoHook?: boolean;
  /** What `docker run` (the hook in the sandbox) throws, as execFile's error does. */
  dockerError?: { stdout?: string; stderr?: string; code?: number };
  /** Keychain items present, by service. Default: the Claude items for both accounts. */
  keychain?: Record<string, string>;
  sandcastleEnv?: string;
  flow?: string;
  /** `idleTimeoutSeconds` in `.fractory.json`; default: left out. */
  idleTimeoutSeconds?: number;
  /** Raw extra `.fractory.json` fields, e.g. a Context Profile. */
  configExtra?: Record<string, unknown>;
  /** What `worktree.run` throws instead of returning. */
  runError?: unknown;
  /** Overrides on the queued Run record, e.g. its own base branch. */
  run?: Partial<RunRecord>;
  /** Answers a `git` call before the defaults do, when it returns a string. */
  git?: (args: string[]) => string | undefined;
  /** Answers a `gh` call before the defaults do, when it returns a string. */
  gh?: (args: string[]) => string | undefined;
}

const REPO_HOOK = '/repo/.git/hooks/pre-push';

const setup = async (options: Setup = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'exec-'));
  const gitDir = join(dir, 'gitdir');
  const registry = new RunRegistry(join(dir, 'runs'));
  const now = new Date().toISOString();
  const trigger = options.trigger ?? { kind: 'ticket-ready' };
  const record: RunRecord = {
    version: RUN_RECORD_VERSION,
    id: 'run1',
    key: runKey('github:me/repo#1', trigger),
    ticketRef: 'github:me/repo#1',
    repoPath: join(dir, 'repo'),
    trigger,
    status: 'queued',
    branch: 'fractory/1',
    logPath: join(dir, 'logs', 'run1.log'),
    createdAt: now,
    updatedAt: now,
    ...options.run,
  };
  await registry.write(record);

  const calls: { file: string; args: string[]; cwd?: string | undefined }[] = [];
  const exec: Exec = async (file, args, opts) => {
    calls.push({ file, args, cwd: opts?.cwd });
    if (options.pushError && args.includes('push'))
      throw Object.assign(new Error('Command failed: git push'), options.pushError);
    if (file === 'docker' && options.dockerError)
      throw Object.assign(new Error('Command failed: docker run'), options.dockerError);
    if (options.failOn?.(file, args)) throw new Error(`${file} ${args[0]} failed`);
    const key = `${file} ${args.join(' ')}`;
    if (file === 'security') {
      const service = args[args.indexOf('-s') + 1] ?? '';
      const secret = (options.keychain ?? DEFAULT_KEYCHAIN)[service];
      if (secret === undefined) throw Object.assign(new Error('security failed'), { code: 44 });
      return { stdout: `${secret}\n`, stderr: '' };
    }
    const out = (stdout: string) => ({ stdout, stderr: '' });
    const custom =
      file === 'git' ? options.git?.(args) : file === 'gh' ? options.gh?.(args) : undefined;
    if (custom !== undefined) return out(custom);
    if (key.includes('--absolute-git-dir')) return out(gitDir);
    if (options.repoHook && key.includes('--git-common-dir')) return out('/repo/.git');
    if (key.includes('--git-path')) return out('/repo/.git/hooks/pre-push');
    if (key === 'git remote get-url origin') return out('https://github.com/me/repo.git\n');
    if (key === 'git remote -v')
      return out(
        options.remotes ??
          'origin\thttps://github.com/me/repo.git (fetch)\norigin\thttps://github.com/me/repo.git (push)\n',
      );
    if (key.startsWith('git rev-parse fractory/')) return out('abcdef1234567890');
    if (key.includes('rev-list --count')) return out(options.commitsAhead ?? '2');
    if (key.startsWith('git log'))
      return out(`abc\x1f${options.commitBody ?? 'Add the thing'}\x1e`);
    if (key.startsWith('git ls-remote'))
      return out(options.baseOnRemote === false ? '' : `abc123\t${args.at(-1)}\n`);
    if (key.startsWith('gh pr list'))
      return out(options.existingPr ? JSON.stringify([{ url: options.existingPr }]) : '[]');
    if (key.startsWith('gh pr create')) return out('https://github.com/me/repo/pull/9\n');
    if (key.startsWith('gh run list')) return out('[{"databaseId":55}]');
    if (key.startsWith('gh run view 55 --json jobs'))
      return out(
        JSON.stringify({
          jobs: [
            { databaseId: 1, name: 'e2e 2/2', status: 'completed', conclusion: 'failure' },
            { databaseId: 2, name: 'e2e 1/2', status: 'in_progress', conclusion: null },
          ],
        }),
      );
    if (key.startsWith('gh run view')) return out('FAIL: test x');
    if (key.startsWith('gh api')) return out('{"body":"rename it","path":"a.ts"}');
    return out('');
  };

  const comments: string[] = [];
  const statuses: TicketStatus[] = [];
  const source: TicketSource = {
    listReady: async () => [],
    listAll: async () => [],
    get: async () => options.ticket ?? ticket(),
    setStatus: async (_ref, status) => {
      statuses.push(status);
    },
    comment: async (_ref, body) => {
      comments.push(body);
    },
  };

  const agentRequests: AgentRequest[] = [];
  const providers: { name: string; model: string; env: Record<string, string> }[] = [];
  const config = RepoConfigSchema.parse({
    mode: options.mode ?? 'personal',
    ticketSource: { kind: 'github', repo: 'me/repo' },
    hasCi: true,
    sandboxImage: 'sandcastle:test',
    maxIterations: 4,
    ...options.configExtra,
    ...(options.flow ? { flow: options.flow } : {}),
    ...(options.idleTimeoutSeconds === undefined
      ? {}
      : { idleTimeoutSeconds: options.idleTimeoutSeconds }),
  });
  const worktree = {
    branch: 'fractory/1',
    worktreePath: join(dir, 'wt'),
    run: async (request: AgentRequest) => {
      agentRequests.push(request);
      if (options.runError !== undefined) throw options.runError;
      return {
        stdout: options.stdout ?? done,
        iterations: [{ sessionId: 'sess-1' }],
        commits: [],
        branch: 'fractory/1',
        ...(options.completed === false ? {} : { completionSignal: '<promise>COMPLETE</promise>' }),
      };
    },
  };
  const worktreeRequests: { repoPath: string; branch: string; baseRef: string }[] = [];
  const sandcastle = {
    createWorktree: async (request: { repoPath: string; branch: string; baseRef: string }) => {
      worktreeRequests.push(request);
      return worktree;
    },
    sandbox: (image: string | undefined, cpus?: number, extra?: unknown) => ({
      name: 'docker',
      image,
      cpus,
      extra,
    }),
    claudeCode: (model: string, o: { env?: Record<string, string> }) => {
      const provider = { name: 'claude', model, env: o.env ?? {} };
      providers.push(provider);
      return provider;
    },
    opencode: (model: string, o: { env?: Record<string, string> }) => {
      const provider = { name: 'opencode', model, env: o.env ?? {} };
      providers.push(provider);
      return provider;
    },
  } as unknown as SandcastleAdapter;
  if (options.sandcastleEnv !== undefined) {
    await mkdir(join(dir, 'repo', '.sandcastle'), { recursive: true });
    await writeFile(join(dir, 'repo', '.sandcastle', '.env'), options.sandcastleEnv);
  }
  const deps: ExecuteDeps = {
    ticketSource: source,
    registry,
    exec,
    pid: 99,
    loadRepoConfig: async () => config,
    readRules: async () => 'RULES',
    readOwnerRules: async () => undefined,
    fetchMemoryPages: async () => {
      throw new Error('no memory in tests');
    },
    // Never the host's real ai-memory install: tests must not depend on the machine.
    memoryDataDir: join(dir, 'no-ai-memory'),
    sandcastle,
    lockDir: dir,
    hostSkillsDir: '/host/skills',
    pathExists: async (path) =>
      path.startsWith('/host/skills/') || (options.repoHook === true && path === REPO_HOOK),
    transcripts: { index: async () => new Map(), lines: async function* () {} },
  };
  const hookScript = () => readFile(join(gitDir, 'fractory-hooks', 'pre-push'), 'utf8');
  return {
    deps,
    registry,
    calls,
    comments,
    statuses,
    agentRequests,
    providers,
    record,
    dir,
    worktreeRequests,
    hookScript,
  };
};

const pushed = (calls: { file: string; args: string[] }[]) =>
  calls.filter((c) => c.file === 'git' && c.args.includes('push'));

const CODER = [
  'investigate-first',
  'lean-build',
  'ponytail',
  'safe-refactor',
  'surgical-patch',
  'verify-and-stop',
];
const mountsOf = (sandbox: unknown) =>
  (
    sandbox as {
      extra?: {
        mounts?: { hostPath: string; sandboxPath: string; readonly: boolean }[];
      };
    }
  ).extra?.mounts ?? [];
const skillNames = (sandbox: unknown) =>
  mountsOf(sandbox)
    .map((m) => m.sandboxPath)
    .filter((p) => p.startsWith('~/.claude/skills/'))
    .map((p) => p.slice('~/.claude/skills/'.length));

describe('executeRun Context Profile skills', () => {
  const profile = {
    contextProfiles: { coder: { skills: ['zeta', 'alpha', 'zeta'] } },
    flowContext: { build: 'coder' },
  };

  it('mounts the coder baseline and the repository .agents/skills with no profile', async () => {
    const t = await setup();
    const own = join(t.record.repoPath, '.agents', 'skills', 'mine');
    await mkdir(own, { recursive: true });
    await executeRun('run1', {
      ...t.deps,
      pathExists: async (path) => path.startsWith('/host/skills/') || path === own,
    });
    const mounts = mountsOf(t.agentRequests[0]?.sandbox);
    expect(skillNames(t.agentRequests[0]?.sandbox)).toEqual([...CODER, 'mine'].sort());
    expect(mounts.every((m) => m.readonly)).toBe(true);
    expect(mounts.find((m) => m.sandboxPath.endsWith('/mine'))?.hostPath).toBe(own);
  });

  it('adds a repository profile to the baseline: sorted, deduplicated, repository first', async () => {
    const t = await setup({ configExtra: profile });
    const repoSkill = join(t.record.repoPath, '.agents', 'skills', 'alpha');
    const result = await executeRun('run1', {
      ...t.deps,
      pathExists: async (path) => path.startsWith('/host/skills/') || path === repoSkill,
    });
    expect(result.status).not.toBe('needs-human');
    const mounts = mountsOf(t.agentRequests[0]?.sandbox);
    expect(skillNames(t.agentRequests[0]?.sandbox)).toEqual([...CODER, 'alpha', 'zeta'].sort());
    expect(mounts.find((m) => m.sandboxPath.endsWith('/alpha'))?.hostPath).toBe(repoSkill);
    expect(mounts.find((m) => m.sandboxPath.endsWith('/zeta'))?.hostPath).toBe('/host/skills/zeta');
  });

  it('stops needing access, naming the skill and both paths, before any agent starts', async () => {
    const t = await setup({ configExtra: profile });
    const result = await executeRun('run1', {
      ...t.deps,
      pathExists: async (path) => path.startsWith('/host/skills/') && !path.endsWith('/zeta'),
    });
    expect(result.status).toBe('needs-human');
    expect(result.result).toMatchObject({
      outcome: 'needs-human',
      reason: 'needs-access',
    });
    const question = (result.result as { question: string }).question;
    expect(question).toContain('"zeta"');
    expect(question).toContain('/host/skills/zeta');
    expect(question).toContain(join(t.record.repoPath, '.agents', 'skills', 'zeta'));
    expect(t.agentRequests).toHaveLength(0);
    expect(t.worktreeRequests).toHaveLength(0);
  });

  it('gives ctx.equip(name) that profile on the baseline, and ctx.sandbox the Flow default', async () => {
    const t = await setup({
      configExtra: {
        contextProfiles: {
          coder: { skills: ['zeta'] },
          review: { skills: ['alpha'] },
        },
        flowContext: { build: 'coder' },
      },
    });
    let seen: { dflt: unknown; same: unknown; review: unknown } | undefined;
    t.deps.loadFlow = flowOf(async (ctx) => {
      seen = {
        dflt: skillNames(ctx.sandbox),
        same: skillNames(ctx.equip().sandbox),
        review: skillNames(ctx.equip('review').sandbox),
      };
      expect(() => ctx.equip('nope')).toThrow(/nope/);
      return { outcome: 'done', summary: 'ok' };
    });
    await executeRun('run1', t.deps);
    expect(seen?.dflt).toEqual([...CODER, 'zeta'].sort());
    expect(seen?.same).toEqual(seen?.dflt);
    expect(seen?.review).toEqual([...CODER, 'alpha'].sort());
  });
});

describe('executeRun agent attribution', () => {
  it('mounts Claude Code settings with attribution off in Work Mode', async () => {
    const t = await setup({ mode: 'work' });
    await executeRun('run1', t.deps);
    const sandbox = t.agentRequests[0]?.sandbox as unknown as {
      extra?: { mounts?: { hostPath: string; sandboxPath: string }[] };
    };
    const mount = sandbox.extra?.mounts?.find((m) => m.sandboxPath === '~/.claude/settings.json');
    expect(mount).toBeDefined();
    expect(JSON.parse(await readFile(mount?.hostPath ?? '', 'utf8'))).toEqual({
      attribution: { commit: '', pr: '' },
      includeCoAuthoredBy: false,
    });
  });
  it('leaves Personal Mode without settings', async () => {
    const t = await setup({ mode: 'personal' });
    await executeRun('run1', t.deps);
    expect(skillNames(t.agentRequests[0]?.sandbox)).toEqual([...CODER].sort());
    expect(mountsOf(t.agentRequests[0]?.sandbox).map((m) => m.sandboxPath)).not.toContain(
      '~/.claude/settings.json',
    );
  });
});

describe("executeRun with Fractory's own .fractory.json", () => {
  it('mounts the fractory skill', async () => {
    const own = JSON.parse(await readFile('.fractory.json', 'utf8')) as Record<string, unknown>;
    const t = await setup({
      configExtra: {
        contextProfiles: own.contextProfiles,
        flowContext: own.flowContext,
      },
    });
    await executeRun('run1', t.deps);
    expect(skillNames(t.agentRequests[0]?.sandbox)).toEqual([...CODER, 'fractory'].sort());
  });
});

describe('executeRun Context Profile rules files', () => {
  const profile = {
    contextProfiles: { coder: { rules: ['docs/b.md', 'docs/a.md'] } },
    flowContext: { build: 'coder' },
  };

  it('appends them to the prompt, in order, with the output contract last', async () => {
    const t = await setup({ configExtra: profile });
    await mkdir(join(t.dir, 'wt', 'docs'), { recursive: true });
    await writeFile(join(t.dir, 'wt', 'docs', 'a.md'), 'AAA');
    await writeFile(join(t.dir, 'wt', 'docs', 'b.md'), 'BBB');
    await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt.indexOf('RULES')).toBeLessThan(prompt.indexOf('## Rules file: docs/b.md'));
    expect(prompt.indexOf('BBB')).toBeLessThan(prompt.indexOf('## Rules file: docs/a.md'));
    expect(prompt.indexOf('AAA')).toBeLessThan(prompt.indexOf('## How to finish'));
  });

  it('stops needing access, naming the repository, when there is no sandboxImage', async () => {
    const t = await setup({ configExtra: { sandboxImage: undefined } });
    const result = await executeRun('run1', t.deps);
    expect(result.status).toBe('needs-human');
    expect(result.result).toMatchObject({ outcome: 'needs-human', reason: 'needs-access' });
    expect((result.result as { question: string }).question).toContain('sandboxImage');
    expect(t.agentRequests).toHaveLength(0);
  });

  it('stops needing access, naming the path, before any agent starts', async () => {
    const t = await setup({ configExtra: profile });
    const result = await executeRun('run1', t.deps);
    expect(result.status).toBe('needs-human');
    expect(result.result).toMatchObject({ outcome: 'needs-human', reason: 'needs-access' });
    expect((result.result as { question: string }).question).toContain('docs/b.md');
    expect(t.agentRequests).toHaveLength(0);
  });
});

describe('executeRun', () => {
  it('caps the sandbox CPUs only when asked to', async () => {
    const capped = await setup();
    await executeRun('run1', { ...capped.deps, cpus: 4 });
    expect(capped.agentRequests[0]?.sandbox).toMatchObject({ name: 'docker', cpus: 4 });
    const open = await setup();
    await executeRun('run1', open.deps);
    expect(open.agentRequests[0]?.sandbox).toMatchObject({ cpus: undefined });
  });

  it("records the finished Run's token usage, or why it is unmeasured", async () => {
    const t = await setup();
    const measured = await executeRun('run1', {
      ...t.deps,
      transcripts: {
        index: async () => new Map([['sess-1', 'p']]),
        lines: async function* () {
          yield JSON.stringify({
            message: { id: 'm', usage: { input_tokens: 3, output_tokens: 4 } },
          });
        },
      },
    });
    expect(measured.tokens).toEqual({
      usage: { input: 3, output: 4, cacheCreation: 0, cacheRead: 0 },
    });

    const u = await setup();
    expect((await executeRun('run1', u.deps)).tokens).toEqual({ unmeasured: 'no-transcript' });
  });

  it('pushes, opens the PR, moves the Ticket to in_review and records everything', async () => {
    const t = await setup();
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.prUrl).toBe('https://github.com/me/repo/pull/9');
    expect(record.sessionId).toBe('sess-1');
    expect(record.worktreePath).toMatch(/wt$/);
    expect(record.result).toEqual({ outcome: 'done', summary: 'Added it' });
    expect(record.finishedAt).toBeDefined();
    expect(record.pid).toBe(99);
    expect(t.statuses).toEqual(['in_review']);

    const request = t.agentRequests[0];
    expect(request?.maxIterations).toBe(4);
    expect(request?.completionSignal).toBe('<promise>COMPLETE</promise>');
    expect(request?.logging).toEqual({ type: 'file', path: t.record.logPath });
    expect(request?.agent.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(request?.prompt).toContain('RULES');
    expect(request?.prompt).toContain('Add a thing');

    const push = pushed(t.calls)[0];
    expect(push?.args.slice(0, 2)).toEqual(['-c', expect.stringContaining('core.hooksPath=')]);
    expect(push?.args.slice(-3)).toEqual(['--set-upstream', 'origin', 'fractory/1']);
    expect((await t.registry.get('run1'))?.status).toBe('done');
  });

  it('in a fork, fetches from, pushes to and opens the PR on the remote that points at the repo', async () => {
    const t = await setup({
      remotes:
        'origin\thttps://github.com/upstream/repo.git (push)\nmine\tgit@github.com:Me/Repo.git (push)\n',
    });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(t.calls.some((c) => c.args.join(' ') === 'fetch mine main')).toBe(true);
    expect(pushed(t.calls)[0]?.args.slice(-3)).toEqual(['--set-upstream', 'mine', 'fractory/1']);
    const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
    expect(create?.args.slice(2, 4)).toEqual(['--repo', 'me/repo']);
  });

  it('builds a Run with no base of its own on the repository base branch', async () => {
    const t = await setup();
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(t.calls.some((c) => c.args.join(' ') === 'fetch origin main')).toBe(true);
    expect(t.worktreeRequests.map((r) => r.baseRef)).toEqual(['origin/main']);
    const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
    expect(create?.args[create.args.indexOf('--base') + 1]).toBe('main');
    const hook = await t.hookScript();
    expect(hook).toContain('refs/heads/main|refs/heads/master)');
  });

  it('branches a Run that names a base from it, opens its PR against it and protects it', async () => {
    const t = await setup({ run: { baseBranch: 'fractory/4-astro', baseSha: 'abc123' } });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe('fractory/4-astro');
    expect(record.baseSha).toBe('abc123');

    expect(t.calls.some((c) => c.args.join(' ') === 'fetch origin fractory/4-astro')).toBe(true);
    expect(t.calls.some((c) => c.args.join(' ') === 'fetch origin main')).toBe(false);
    expect(t.worktreeRequests.map((r) => r.baseRef)).toEqual(['origin/fractory/4-astro']);
    expect(
      t.calls.some((c) =>
        c.args.join(' ').startsWith('rev-list --count origin/fractory/4-astro..'),
      ),
    ).toBe(true);
    // Read again at publish time, then checked before the PR call; it is still there, unmerged.
    expect(
      new Set(t.calls.filter((c) => c.args[0] === 'ls-remote').map((c) => c.args.join(' '))),
    ).toEqual(new Set(['ls-remote --heads origin refs/heads/fractory/4-astro']));
    expect(t.calls.some((c) => c.args.includes('rebase'))).toBe(false);
    const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
    expect(create?.args[create.args.indexOf('--base') + 1]).toBe('fractory/4-astro');

    const hook = await t.hookScript();
    expect(hook).toContain('refs/heads/main|refs/heads/fractory/4-astro|refs/heads/master)');
  });

  it("tells a stacked Run's agent the branch it is built on and that its blocker's work is there", async () => {
    const t = await setup({ run: { baseBranch: 'fractory/4-astro' } });
    await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt).toContain('## Built on `fractory/4-astro`');
    expect(prompt).toContain('not from `main`');
    expect(prompt).toContain("That Ticket's work is already in the tree");
    expect(prompt.indexOf('Add a thing')).toBeLessThan(prompt.indexOf('## Built on'));
  });

  it('says nothing about a stack for a Run on the base branch', async () => {
    const t = await setup({ run: { baseBranch: 'main' } });
    await executeRun('run1', t.deps);
    expect(t.agentRequests[0]?.prompt).not.toContain('## Built on');
  });

  it('checks the base branch on the push remote once, then opens the PR', async () => {
    const t = await setup({
      remotes:
        'origin\thttps://github.com/upstream/repo.git (push)\nmine\tgit@github.com:Me/Repo.git (push)\n',
    });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    const checks = t.calls.filter((c) => c.args[0] === 'ls-remote');
    expect(checks.map((c) => c.args)).toEqual([
      ['ls-remote', '--heads', 'mine', 'refs/heads/main'],
    ]);
    const order = t.calls.map((c) => `${c.file} ${c.args.slice(0, 2).join(' ')}`);
    expect(order.indexOf('git ls-remote --heads')).toBeLessThan(order.indexOf('gh pr create'));
    expect(t.calls.some((c) => c.args.slice(0, 2).join(' ') === 'pr create')).toBe(true);
  });

  it('fails naming the base branch and remote, without a PR call, when the base is not on the remote', async () => {
    const t = await setup({ baseOnRemote: false });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.prUrl).toBeUndefined();
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain('base branch main is not on remote origin');
    expect(summary).toContain('push it');
    expect(summary).not.toContain('GraphQL');
    expect(t.calls.some((c) => c.args.slice(0, 2).join(' ') === 'pr create')).toBe(false);
    // The Run's branch was pushed and nothing deleted or rewrote it.
    expect(pushed(t.calls)).toHaveLength(1);
    expect(t.calls.some((c) => c.args.includes('--delete') || c.args.includes('-D'))).toBe(false);
    expect(t.statuses).toEqual([]);
  });

  it('opens the PR on a Re-run once the base branch is pushed', async () => {
    const missing = await setup({ baseOnRemote: false });
    expect((await executeRun('run1', missing.deps)).status).toBe('failed');
    const present = await setup({ baseOnRemote: true });
    const record = await executeRun('run1', present.deps);
    expect(record.status).toBe('done');
    expect(record.prUrl).toBe('https://github.com/me/repo/pull/9');
  });

  it('does not treat a failed ls-remote as a missing base branch', async () => {
    const t = await setup({ failOn: (file, args) => file === 'git' && args[0] === 'ls-remote' });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
  });

  it('fails before any work when no remote points at the repo', async () => {
    const t = await setup({ remotes: 'origin\thttps://github.com/upstream/repo.git (push)\n' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result).toMatchObject({ summary: expect.stringContaining('no git remote') });
    expect(t.agentRequests).toHaveLength(0);
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('never logs the credentials', async () => {
    const t = await setup();
    await executeRun('run1', t.deps);
    const log = await readFile(t.record.logPath, 'utf8');
    expect(log).toContain('flow result: done');
    expect(log).not.toContain('personal-token');
    expect(JSON.stringify(await t.registry.get('run1'))).not.toContain('personal-token');
  });

  it('reuses the open PR on a follow-up Run and feeds the CI log to the agent', async () => {
    const t = await setup({
      trigger: { kind: 'ci-failed', prNumber: 9, headSha: 'deadbeef' },
      existingPr: 'https://github.com/me/repo/pull/9',
    });
    const record = await executeRun('run1', t.deps);

    expect(record.prUrl).toBe('https://github.com/me/repo/pull/9');
    expect(t.calls.some((c) => c.args.slice(0, 2).join(' ') === 'pr create')).toBe(false);
    // Only the completed failed job's log is read; the in-progress job is left alone.
    const views = t.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'run view');
    expect(views.map((c) => c.args.join(' '))).toEqual([
      'run view 55 --json jobs',
      'run view --job 1 --log-failed',
    ]);
    expect(t.agentRequests[0]?.prompt).toContain('FAIL: test x');
  });

  it.each([
    ['ci-failed', { kind: 'ci-failed', prNumber: 9, headSha: 'deadbeef' }, 'run'],
    ['review-comment', { kind: 'review-comment', prNumber: 9, commentId: '77' }, 'api'],
  ] as const)(
    'fails with kind infra, starting no agent, when the %s material cannot be fetched',
    async (_name, trigger, command) => {
      const t = await setup({
        trigger,
        failOn: (file, args) => file === 'gh' && args[0] === command,
      });
      const record = await executeRun('run1', t.deps);
      expect(record.status).toBe('failed');
      expect(record.failure).toEqual({ kind: 'infra' });
      expect(t.agentRequests).toHaveLength(0);
    },
  );

  it('feeds a review comment to the agent', async () => {
    const t = await setup({ trigger: { kind: 'review-comment', prNumber: 9, commentId: '77' } });
    await executeRun('run1', t.deps);
    expect(t.agentRequests[0]?.prompt).toContain('rename it');
  });

  it('feeds unconsumed Agent Manager comments (path, line, body) to the agent', async () => {
    const t = await setup({ trigger: { kind: 'review-comment', prNumber: 9, commentId: 'am:c3' } });
    const earlier = { ...t.record, id: 'run0', key: 'github:me/repo#1:ticket-ready' };
    await t.registry.write({ ...earlier, trigger: { kind: 'ticket-ready' } });
    await t.registry.write({
      ...earlier,
      id: 'run-mid',
      key: runKey('github:me/repo#1', { kind: 'review-comment', prNumber: 9, commentId: 'am:c1' }),
      trigger: { kind: 'review-comment', prNumber: 9, commentId: 'am:c1' },
    });
    const c = (id: string, minute: number) => ({
      id,
      path: `src/${id}.ts`,
      line: minute,
      body: `body of ${id}`,
      createdAt: `2026-06-01T10:0${minute}:00.000Z`,
    });
    await writeFile(
      commentsFilePath(t.registry.dir, 'run0'),
      JSON.stringify({ version: 1, comments: [c('c1', 1), c('c2', 2), c('c3', 3), c('c4', 4)] }),
    );
    await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt).toContain('src/c2.ts:2\nbody of c2');
    expect(prompt).toContain('src/c3.ts:3\nbody of c3');
    expect(prompt).not.toContain('body of c1');
    expect(prompt).not.toContain('body of c4');
  });

  it('builds an answer follow-up from the answer file and the answered Run result', async () => {
    const t = await setup({ trigger: { kind: 'answer', runId: 'run0' } });
    await t.registry.write({
      ...t.record,
      id: 'run0',
      key: 'github:me/repo#1:ticket-ready',
      trigger: { kind: 'ticket-ready' },
      status: 'needs-human',
      result: { outcome: 'needs-human', reason: 'ambiguous-spec', question: 'Seconds or ms?' },
    });
    await writeFile(
      answerRequestPath(t.registry.dir, 'run0'),
      JSON.stringify({ version: 1, answeredAt: new Date().toISOString(), answer: 'Use ms.' }),
    );
    const record = await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(record.status).toBe('done');
    expect(prompt).toContain('`ambiguous-spec`');
    expect(prompt).toContain('<question>\nSeconds or ms?\n</question>');
    expect(prompt).toContain('<owner-answer>\nUse ms.\n</owner-answer>');
    expect(prompt).not.toContain('could not be read');
  });

  it('runs an answer Run whose answer file and answered Run are missing', async () => {
    const t = await setup({ trigger: { kind: 'answer', runId: 'gone' } });
    const record = await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(record.status).toBe('done');
    expect(prompt).toContain("The owner's answer could not be read");
    expect(prompt).toContain('question the earlier Run stopped with could not be read');
    expect(prompt).toContain("Ticket's comments");
  });

  it('records a follow-up Run as done when the agent named the result tag in prose', async () => {
    const t = await setup({
      trigger: { kind: 'review-comment', prNumber: 9, commentId: '77' },
      existingPr: 'https://github.com/me/repo/pull/9',
      stdout:
        'Renamed it. I did not touch the <result> contract.\n<result>{"outcome":"done","summary":"Renamed"}</result>\n<promise>COMPLETE</promise>',
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.result).toEqual({ outcome: 'done', summary: 'Renamed' });
  });

  it('fails the Run when the agent prints only a malformed result block', async () => {
    const t = await setup({ stdout: 'see <result> below\n<result>{"outcome":"done"</result>' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('fails the Run, without pushing, when the result block is missing', async () => {
    const t = await setup({ stdout: 'no result here' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(pushed(t.calls)).toHaveLength(0);
    expect(t.statuses).toEqual([]);
  });

  it('fails the Run when the result block is invalid', async () => {
    const t = await setup({ stdout: '<result>{"outcome":"maybe"}</result>' });
    expect((await executeRun('run1', t.deps)).status).toBe('failed');
  });

  it('stops with needs-human/budget-exhausted when iterations run out', async () => {
    const t = await setup({ stdout: 'still working', completed: false });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('needs-human');
    expect(record.result).toMatchObject({ outcome: 'needs-human', reason: 'budget-exhausted' });
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('comments the agent question on the Ticket in Personal Mode', async () => {
    const stdout =
      '<result>{"outcome":"needs-human","reason":"ambiguous-spec","question":"Which db?"}</result>';
    const t = await setup({ stdout });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('needs-human');
    expect(t.comments).toHaveLength(1);
    expect(t.comments[0]).toContain('Which db?');
  });

  it('never posts the question to the tracker in Work Mode', async () => {
    const stdout =
      '<result>{"outcome":"needs-human","reason":"needs-access","question":"Need a key"}</result>';
    const t = await setup({ mode: 'work', stdout });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('needs-human');
    expect(t.comments).toEqual([]);
    expect(t.statuses).toEqual([]);
  });

  it.each([
    ['work', undefined, true],
    ['personal', undefined, false],
    ['work', false, false],
    ['personal', true, true],
  ] as const)(
    'opens a %s Mode PR with draft override %s: --draft is %s',
    async (mode, draft, expected) => {
      const t = await setup({
        mode,
        configExtra: draft === undefined ? {} : { pullRequest: { draft } },
      });
      expect((await executeRun('run1', t.deps)).status).toBe('done');
      const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
      expect(create?.args.includes('--draft')).toBe(expected);
    },
  );

  it('falls back to neutral PR text in Work Mode when the text mentions the AI setup', async () => {
    const t = await setup({
      mode: 'work',
      ticket: ticket({ title: 'Ask Claude to fix it' }),
      stdout: '<result>{"outcome":"done","summary":"Done by the Claude agent"}</result>',
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
    const args = create?.args ?? [];
    expect(args[args.indexOf('--title') + 1]).toBe('Work on me/repo#1');
    expect(args[args.indexOf('--body') + 1]).not.toMatch(/claude/i);
  });

  it('refuses to push a Work Mode commit with an attribution trailer', async () => {
    const t = await setup({
      mode: 'work',
      commitBody: 'Add the thing\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(pushed(t.calls)).toHaveLength(0);
    expect(record.result).toMatchObject({ outcome: 'failed' });
  });

  it('fails when the agent says done but made no commits', async () => {
    const t = await setup({ commitsAhead: '0' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('closes the pull request and the Ticket when a conflict Run has nothing ahead of the base', async () => {
    const t = await setup({
      commitsAhead: '0',
      trigger: { kind: 'conflict', prNumber: 9, baseSha: 'abc' },
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(pushed(t.calls)).toHaveLength(0);
    const close = t.calls.find(
      (c) => c.file === 'gh' && c.args.slice(0, 2).join(' ') === 'pr close',
    );
    expect(close?.args.slice(0, 2)).toEqual(['pr', 'close']);
    expect(close?.args[2]).toBe('9');
    expect(t.comments).toHaveLength(1);
    expect(t.comments[0]).toContain('already on');
    expect(t.statuses).toEqual(['done']);
  });

  it('keeps the Run done when only the Ticket status update fails', async () => {
    const t = await setup();
    t.deps.ticketSource = {
      listReady: async () => [],
      listAll: async () => [],
      get: async () => ticket(),
      comment: async () => {},
      setStatus: async () => {
        throw new Error('tracker down');
      },
    };
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.prUrl).toBeDefined();
  });

  it('fails the Run when the hook cannot be installed, before starting the agent', async () => {
    const t = await setup({ failOn: (_f, args) => args[0] === 'config' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(t.agentRequests).toHaveLength(0);
  });

  it('does nothing for a Run that already finished', async () => {
    const t = await setup();
    await executeRun('run1', t.deps);
    t.agentRequests.length = 0;
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(t.agentRequests).toHaveLength(0);
  });

  it('throws for an unknown Run', async () => {
    const t = await setup();
    await expect(executeRun('nope', t.deps)).rejects.toThrow(/not found/);
  });
});

const flowOf = (flow: Flow) => async () => flow;

describe('flows, accounts and the executor shell', () => {
  it('records mode, flow and the agent profile the flow used', async () => {
    const t = await setup({ mode: 'work' });
    const record = await executeRun('run1', t.deps);
    expect(record).toMatchObject({ mode: 'work', flow: 'build', agents: ['claude@work'] });
    expect(t.providers[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('work-token');
  });

  it('uses the personal account in Personal Mode', async () => {
    const t = await setup();
    const record = await executeRun('run1', t.deps);
    expect(record.agents).toEqual(['claude@personal']);
    expect(t.providers[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('personal-token');
  });

  it('ignores credentials in the host environment', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'host-token');
    vi.stubEnv('ANTHROPIC_API_KEY', 'host-key');
    try {
      const t = await setup();
      await executeRun('run1', t.deps);
      expect(t.providers[0]?.env).toEqual({
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_OAUTH_TOKEN: 'personal-token',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lets a flow use OpenCode in Personal Mode and records both profiles', async () => {
    const t = await setup();
    t.deps.loadFlow = flowOf(async (ctx) => {
      await ctx.agents.claude();
      const agent = await ctx.agents.opencode('opencode-go/some-model');
      await ctx.worktree.run({ agent, sandbox: ctx.sandbox, prompt: 'x' });
      return { outcome: 'done', summary: 'ok' };
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.agents).toEqual(['claude@personal', 'opencode@personal']);
    expect(t.providers[1]).toMatchObject({
      name: 'opencode',
      model: 'opencode-go/some-model',
      env: { OPENCODE_API_KEY: 'oc-key' },
    });
    expect(record.sessionId).toBe('sess-1');
  });

  it('rejects OpenCode in Work Mode and never reads its Keychain item', async () => {
    const t = await setup({ mode: 'work' });
    t.deps.loadFlow = flowOf(async (ctx) => {
      await ctx.agents.opencode();
      return { outcome: 'done', summary: 'ok' };
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result).toMatchObject({ outcome: 'failed' });
    expect(JSON.stringify(record.result)).toContain('not allowed in work Mode');
    expect(t.calls.some((c) => c.file === 'security')).toBe(false);
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('ends needs-human/needs-access naming the Keychain service when the item is missing', async () => {
    const t = await setup({ mode: 'work', keychain: {} });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('needs-human');
    expect(record.result).toMatchObject({ outcome: 'needs-human', reason: 'needs-access' });
    expect(JSON.stringify(record.result)).toContain('fractory.claude.work');
    expect(record.agents).toBeUndefined();
    expect(t.comments).toEqual([]);
  });

  it('fails the Run for an unknown flow before creating the worktree', async () => {
    const t = await setup({ flow: 'ghost' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result).toMatchObject({
      summary: expect.stringContaining('Unknown flow "ghost"'),
    });
    expect(t.agentRequests).toHaveLength(0);
  });

  it('fails the Run when the flow returns something that is not a RunResult', async () => {
    const t = await setup();
    t.deps.loadFlow = flowOf((async () => ({ outcome: 'maybe' })) as unknown as Flow);
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('fails the Run when the flow throws', async () => {
    const t = await setup();
    t.deps.loadFlow = flowOf(async () => {
      throw new Error('kaboom');
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(JSON.stringify(record.result)).toContain('kaboom');
    expect(pushed(t.calls)).toHaveLength(0);
  });

  it('does not let a flow override the account through agent options', async () => {
    const t = await setup();
    t.deps.loadFlow = flowOf(async (ctx) => {
      await ctx.agents.claude(undefined, { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sneaky' } });
      return { outcome: 'failed', summary: 'x' };
    });
    await executeRun('run1', t.deps);
    expect(t.providers[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('personal-token');
  });

  it.each(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'])(
    'refuses to run when .sandcastle/.env defines %s',
    async (key) => {
      const t = await setup({ sandcastleEnv: `GH_TOKEN=x\n${key}=abc\n` });
      const record = await executeRun('run1', t.deps);
      expect(record.status).toBe('failed');
      expect(JSON.stringify(record.result)).toContain(key);
      expect(t.agentRequests).toHaveLength(0);
      expect(JSON.stringify(record)).not.toContain('abc');
    },
  );

  it('runs when .sandcastle/.env has only unrelated keys', async () => {
    const t = await setup({ sandcastleEnv: 'GH_TOKEN=x\n' });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
  });
});

describe('executeRun: Restack', () => {
  const BELOW = 'fractory/4-astro';
  const restack: Trigger = { kind: 'restack', fromSha: 'old-tip', tipSha: 'new-tip' };
  /** `git rev-parse` answers: the new tip below, the pushed branch, and HEAD before and after. */
  const shas = (heads: string[] = ['pushed', 'rebased']) => {
    const queue = [...heads];
    return (args: string[]): string | undefined => {
      if (args[0] !== 'rev-parse') return undefined;
      if (args[1] === `origin/${BELOW}`) return 'new-tip-sha';
      if (args[1] === 'origin/fractory/1') return 'pushed';
      if (args[1] === 'HEAD') return queue.shift() ?? 'rebased';
      return undefined;
    };
  };
  const restackSetup = (options: Setup = {}) => {
    const rev = shas();
    return setup({
      trigger: restack,
      run: { baseBranch: BELOW, baseSha: 'old-tip' },
      git: (args) =>
        args.join(' ') === 'log -1 --format=%cn%x1f%ce' ? 'Dev\x1fdev@example.com' : rev(args),
      ...options,
    });
  };
  const gitCalls = (t: Awaited<ReturnType<typeof setup>>) =>
    t.calls.filter((c) => c.file === 'git').map((c) => c.args.join(' '));

  it('rebases the branch onto the new tip, pushes it and opens no pull request', async () => {
    const t = await restackSetup();
    await t.registry.write({
      ...t.record,
      id: 'earlier',
      key: 'k-earlier',
      trigger: { kind: 'ticket-ready' },
      status: 'done',
      prUrl: 'https://github.com/me/repo/pull/9',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.result).toEqual({
      outcome: 'done',
      summary: `Rebased fractory/1 onto ${BELOW} at new-tip- and pushed it (rebased).`,
    });
    expect(record.baseSha).toBe('new-tip-sha');
    expect(record.prUrl).toBe('https://github.com/me/repo/pull/9');
    const git = gitCalls(t);
    expect(git).toContain(`fetch origin ${BELOW} fractory/1`);
    expect(git).toContain('merge-base --is-ancestor old-tip HEAD');
    expect(git).toContain(
      `-c user.name=Dev -c user.email=dev@example.com rebase --onto origin/${BELOW} old-tip`,
    );
    const push = pushed(t.calls);
    expect(push).toHaveLength(1);
    expect(push[0]?.args.slice(2)).toEqual([
      'push',
      '--force-with-lease=fractory/1:pushed',
      'origin',
      'fractory/1',
    ]);
    // A branch cleanup deleted is recreated from the pushed branch, never from the base.
    expect(t.worktreeRequests.map((r) => r.baseRef)).toEqual(['origin/fractory/1']);
    expect(await t.hookScript()).toContain(`refs/heads/${BELOW}`);
    expect(t.agentRequests).toEqual([]);
    expect(t.providers).toEqual([]);
    expect(t.calls.some((c) => c.file === 'gh')).toBe(false);
    expect(t.calls.some((c) => c.file === 'security')).toBe(false);
    expect(t.statuses).toEqual(['in_review']);
  });

  it('replays the whole branch when the old tip is not in its history', async () => {
    const t = await restackSetup({
      failOn: (file, args) => file === 'git' && args[0] === 'merge-base',
    });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(gitCalls(t)).toContain(
      `-c user.name=Dev -c user.email=dev@example.com rebase origin/${BELOW}`,
    );
  });

  it('a rebase that conflicts is aborted, pushes nothing and fails the Run naming the conflict', async () => {
    const t = await restackSetup({
      failOn: (file, args) =>
        file === 'git' && args.includes('rebase') && !args.includes('--abort'),
      git: (args) =>
        args.join(' ') === 'diff --name-only --diff-filter=U'
          ? 'src/a.ts\nsrc/b.ts\n'
          : shas()(args),
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result?.outcome).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain(
      `Rebasing fractory/1 onto ${BELOW} (new-tip-) conflicts in src/a.ts, src/b.ts`,
    );
    expect(summary).toContain('left as it was pushed for the owner');
    expect(gitCalls(t)).toContain('rebase --abort');
    expect(pushed(t.calls)).toEqual([]);
    expect(record.baseSha).toBe('old-tip');
    expect(t.statuses).toEqual([]);
  });

  it('a rebase that stops on no conflicted file is reported as failed, not as a conflict', async () => {
    const t = await restackSetup({
      failOn: (file, args) =>
        file === 'git' && args.includes('rebase') && !args.includes('--abort'),
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain(`Rebasing fractory/1 onto ${BELOW} (new-tip-) failed;`);
    expect(summary).not.toContain('conflict');
    expect(pushed(t.calls)).toEqual([]);
  });

  it('never rewrites a local branch that differs from the pushed one', async () => {
    const t = await restackSetup({ git: shas(['local-only']) });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result?.outcome === 'failed' && record.result.summary).toContain(
      'left for the owner',
    );
    expect(gitCalls(t).some((c) => c.includes('rebase'))).toBe(false);
    expect(pushed(t.calls)).toEqual([]);
  });

  it('a fetch that fails fails the Run without touching the branch', async () => {
    const t = await restackSetup({ failOn: (file, args) => file === 'git' && args[0] === 'fetch' });
    expect((await executeRun('run1', t.deps)).status).toBe('failed');
    expect(t.worktreeRequests).toEqual([]);
    expect(pushed(t.calls)).toEqual([]);
  });
});

describe('executeRun: a stacked Run with no recorded tip', () => {
  it('records the tip of the base it branched from', async () => {
    const t = await setup({
      run: { baseBranch: 'fractory/4-astro' },
      git: (args) => (args.join(' ') === 'rev-parse origin/fractory/4-astro' ? 'tip-a' : undefined),
    });
    expect((await executeRun('run1', t.deps)).baseSha).toBe('tip-a');
  });
});

describe('executeRun: a stacked Run whose blocker landed while it worked', () => {
  const BELOW = 'fractory/135-doc';
  const stacked = (
    options: Setup & {
      belowOnRemote?: boolean;
      belowMerged?: boolean;
      belowGoneAtStart?: boolean;
    } = {},
  ) => {
    const {
      belowOnRemote = true,
      belowMerged = false,
      belowGoneAtStart = false,
      ...rest
    } = options;
    let listed = 0;
    return setup({
      run: { baseBranch: BELOW, baseSha: 'blocker-tip' },
      ...rest,
      git: (args) => {
        const custom = rest.git?.(args);
        if (custom !== undefined) return custom;
        const line = args.join(' ');
        if (line === `ls-remote --heads origin refs/heads/${BELOW}`)
          // `belowOnRemote: false` is a blocker that merged while the Run worked: present at the start.
          return belowOnRemote || (!belowGoneAtStart && listed++ === 0)
            ? `bbb\trefs/heads/${BELOW}\n`
            : '';
        // The Run's own branch was never pushed.
        if (line === 'ls-remote --heads origin refs/heads/fractory/1') return '';
        if (line === 'rev-parse origin/main') return 'main-tip-sha';
        if (line === 'log -1 --format=%cn%x1f%ce') return 'Dev\x1fdev@example.com';
        return undefined;
      },
      gh: (args) =>
        args.join(' ').startsWith(`pr list --repo me/repo --head ${BELOW} --state merged`)
          ? belowMerged
            ? '[{"url":"https://github.com/me/repo/pull/135"}]'
            : '[]'
          : undefined,
    });
  };
  const gitCalls = (t: Awaited<ReturnType<typeof setup>>) =>
    t.calls.filter((c) => c.file === 'git').map((c) => c.args.join(' '));
  const prBase = (t: Awaited<ReturnType<typeof setup>>) => {
    const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
    return create?.args[create.args.indexOf('--base') + 1];
  };

  it('publishes against the repository base branch when the recorded base no longer resolves', async () => {
    const t = await stacked({ belowOnRemote: false });
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.result).toEqual({ outcome: 'done', summary: 'Added it' });
    expect(record.prUrl).toBe('https://github.com/me/repo/pull/9');
    expect(record.baseBranch).toBe('main');
    expect(record.baseSha).toBe('main-tip-sha');
    const git = gitCalls(t);
    expect(git).toContain('fetch origin main');
    expect(git).toContain(
      '-c user.name=Dev -c user.email=dev@example.com rebase --onto origin/main blocker-tip',
    );
    expect(git).toContain('rev-list --count origin/main..fractory/1');
    expect(git.some((c) => c.includes(`origin/${BELOW}..`))).toBe(false);
    expect(pushed(t.calls)[0]?.args.slice(2)).toEqual([
      'push',
      '--set-upstream',
      'origin',
      'fractory/1',
    ]);
    expect(prBase(t)).toBe('main');
    expect(t.statuses).toEqual(['in_review']);
  });

  it('starts on the base branch when the blocker merged and its branch is gone', async () => {
    const t = await stacked({ belowGoneAtStart: true, belowOnRemote: false, belowMerged: true });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe('main');
    expect(record.baseSha).toBe('main-tip-sha');
    expect(gitCalls(t)).toContain('fetch origin main');
    expect(prBase(t)).toBe('main');
  });

  it('fails at the start when the blocker branch is gone and it has not merged', async () => {
    const t = await stacked({ belowGoneAtStart: true, belowOnRemote: false });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain(`${BELOW} is no longer on origin`);
    expect(summary).toContain('not known to have merged');
    expect(pushed(t.calls)).toEqual([]);
  });

  it('publishes a Stack whose base merged as a squash without bringing back its commits', async () => {
    const t = await stacked({ belowMerged: true });
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe('main');
    const git = gitCalls(t);
    // Only the commits after the blocker's tip are replayed onto main.
    expect(git).toContain('merge-base --is-ancestor blocker-tip HEAD');
    const rebases = git.filter((c) => c.includes(' rebase '));
    expect(rebases).toEqual([
      '-c user.name=Dev -c user.email=dev@example.com rebase --onto origin/main blocker-tip',
    ]);
    expect(git.indexOf(rebases[0] ?? '')).toBeLessThan(
      git.indexOf('rev-list --count origin/main..fractory/1'),
    );
    expect(git.indexOf(rebases[0] ?? '')).toBeLessThan(git.findIndex((c) => c.includes(' push ')));
    expect(prBase(t)).toBe('main');
  });

  it('retargets the open pull request of a follow-up Run and replaces only the branch it read', async () => {
    const t = await stacked({
      belowMerged: true,
      existingPr: 'https://github.com/me/repo/pull/9',
      git: (args) =>
        args.join(' ') === 'ls-remote --heads origin refs/heads/fractory/1'
          ? 'pushed-sha\trefs/heads/fractory/1\n'
          : undefined,
    });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(pushed(t.calls)[0]?.args.slice(2)).toEqual([
      'push',
      '--force-with-lease=fractory/1:pushed-sha',
      '--set-upstream',
      'origin',
      'fractory/1',
    ]);
    const edit = t.calls.find((c) => c.file === 'gh' && c.args.slice(0, 2).join(' ') === 'pr edit');
    expect(edit?.args).toEqual([
      'pr',
      'edit',
      'https://github.com/me/repo/pull/9',
      '--repo',
      'me/repo',
      '--base',
      'main',
    ]);
  });

  it('replays the whole branch when the recorded tip is not in its history', async () => {
    const t = await stacked({
      belowOnRemote: false,
      failOn: (file, args) => file === 'git' && args[0] === 'merge-base',
    });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(gitCalls(t)).toContain(
      '-c user.name=Dev -c user.email=dev@example.com rebase origin/main',
    );
  });

  it('still fails with "made no commits" when the Run made none', async () => {
    const t = await stacked({ belowOnRemote: false, commitsAhead: '0' });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result?.outcome === 'failed' && record.result.summary).toContain(
      'made no commits',
    );
    expect(pushed(t.calls)).toEqual([]);
  });

  const publishConflict = (inProgress: boolean) =>
    stacked({
      belowOnRemote: false,
      failOn: (file, args) =>
        file === 'git' && args.includes('rebase') && !args.includes('--abort'),
      git: (args) => {
        const key = args.join(' ');
        if (key === 'diff --name-only --diff-filter=U') return 'src/a.ts\n';
        if (key.startsWith('log --reverse --oneline')) return 'c0ffee Raise the height\n';
        if (key === 'rev-parse --git-path rebase-merge') return inProgress ? tmpdir() : '/nowhere';
        if (key.includes('REBASE_HEAD')) return 'c0ffee'; // stale: git leaves it after a rebase
        return undefined;
      },
    });

  it('a rebase that conflicts at publish is left to the agent in a follow-up iteration, then published', async () => {
    const t = await publishConflict(false);
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(t.agentRequests).toHaveLength(2);
    expect(t.agentRequests[0]?.prompt).not.toContain('is in progress');
    const prompt = t.agentRequests[1]?.prompt ?? '';
    expect(prompt).toContain('A rebase onto `origin/main` is in progress');
    expect(prompt).toContain('<conflicted-files>\nsrc/a.ts\n</conflicted-files>');
    expect(prompt).toContain('<replayed-commits>\nc0ffee Raise the height\n</replayed-commits>');
    expect(gitCalls(t)).not.toContain('rebase --abort');
    expect(pushed(t.calls)).toHaveLength(1);
    expect(prBase(t)).toBe('main');
  });

  it('a publish-time conflict the agent cannot finish is aborted, the branch pushed as it was, and the Run fails', async () => {
    const t = await publishConflict(true);
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain('conflicts in src/a.ts');
    expect(summary).toContain('fractory/1 was pushed as it was for the owner');
    expect(gitCalls(t)).toContain('rebase --abort');
    expect(pushed(t.calls)).toHaveLength(1);
    expect(t.calls.some((c) => c.args.slice(0, 2).join(' ') === 'pr create')).toBe(false);
  });

  it('keeps the recorded base when the remote cannot be read', async () => {
    const t = await stacked({
      failOn: (file, args) => file === 'git' && args[0] === 'ls-remote',
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe(BELOW);
    expect(gitCalls(t).some((c) => c.includes('rebase'))).toBe(false);
    expect(prBase(t)).toBe(BELOW);
  });

  it('leaves an ordinary Run on the base branch alone', async () => {
    const t = await setup();
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(gitCalls(t).some((c) => c.includes('rebase'))).toBe(false);
    expect(t.calls.some((c) => c.args.includes('merged'))).toBe(false);
    expect(t.calls.filter((c) => c.args[0] === 'ls-remote')).toHaveLength(1);
    expect(gitCalls(t)).toContain('rev-list --count origin/main..fractory/1');
  });
});

describe('executeRun: a Run that adopts a branch an earlier Run left behind', () => {
  const BELOW = 'fractory/41-blocker';
  const adopting = (
    options: Setup & {
      belowOnRemote?: boolean;
      belowMerged?: boolean;
      /** Shas `merge-base --is-ancestor` finds in the branch's history. */
      inHistory?: string[];
    } = {},
  ) => {
    const {
      belowOnRemote = true,
      belowMerged = true,
      inHistory = ['blocker-tip'],
      ...rest
    } = options;
    return setup({
      ...rest,
      failOn: (file, args) =>
        rest.failOn?.(file, args) ||
        (file === 'git' &&
          args[0] === 'merge-base' &&
          args[1] === '--is-ancestor' &&
          !inHistory.includes(args[2] ?? '')),
      git: (args) => {
        const custom = rest.git?.(args);
        if (custom !== undefined) return custom;
        const line = args.join(' ');
        if (line === 'rev-parse --verify --quiet refs/heads/fractory/1') return 'old-head';
        if (line === `ls-remote --heads origin refs/heads/${BELOW}`)
          return belowOnRemote ? `bbb\trefs/heads/${BELOW}\n` : '';
        if (line === 'ls-remote --heads origin refs/heads/fractory/1')
          return 'pushed-sha\trefs/heads/fractory/1\n';
        if (line === 'rev-parse origin/main') return 'main-tip-sha';
        if (line === `rev-parse origin/${BELOW}`) return 'below-tip-sha';
        if (line === 'log -1 --format=%cn%x1f%ce') return 'Dev\x1fdev@example.com';
        return undefined;
      },
      gh: (args) =>
        args.join(' ').startsWith(`pr list --repo me/repo --head ${BELOW} --state merged`)
          ? belowMerged
            ? '[{"url":"https://github.com/me/repo/pull/41"}]'
            : '[]'
          : undefined,
    });
  };
  /** The Ticket's earlier Run, stacked on BELOW, that left the branch behind. */
  const earlier = (
    t: Awaited<ReturnType<typeof setup>>,
    overrides: Partial<RunRecord> = {},
  ): Promise<void> =>
    t.registry.write({
      ...t.record,
      id: 'earlier',
      key: 'k-earlier',
      trigger: { kind: 'ticket-ready' },
      status: 'failed',
      result: { outcome: 'failed', summary: 'Publishing failed' },
      baseBranch: BELOW,
      baseSha: 'blocker-tip',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    });
  const gitCalls = (t: Awaited<ReturnType<typeof setup>>) =>
    t.calls.filter((c) => c.file === 'git').map((c) => c.args.join(' '));
  const rebases = (t: Awaited<ReturnType<typeof setup>>) =>
    gitCalls(t).filter((c) => / rebase |^rebase /.test(c));
  const prBase = (t: Awaited<ReturnType<typeof setup>>) => {
    const create = t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
    return create?.args[create.args.indexOf('--base') + 1];
  };

  it('a Run queued after a failed Run replays only its own commits onto the base before working', async () => {
    const t = await adopting({ trigger: { kind: 'manual' } });
    await earlier(t);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe('main');
    expect(record.baseSha).toBe('main-tip-sha');
    // The blocker merged as a squash: only the commits after its tip are replayed onto main.
    expect(rebases(t)).toEqual([
      '-c user.name=Dev -c user.email=dev@example.com rebase --onto origin/main blocker-tip',
    ]);
    const git = gitCalls(t);
    expect(git).toContain('fetch origin main');
    expect(git).not.toContain(`fetch origin ${BELOW}`);
    expect(git).toContain('rev-list --count origin/main..fractory/1');
    // The branch is brought up to date before the agent works on it.
    expect(t.agentRequests).toHaveLength(1);
    expect(t.agentRequests[0]?.prompt).not.toContain('## Built on');
    expect(pushed(t.calls)[0]?.args.slice(2)).toEqual([
      'push',
      '--force-with-lease=fractory/1:pushed-sha',
      '--set-upstream',
      'origin',
      'fractory/1',
    ]);
    expect(prBase(t)).toBe('main');
  });

  it('an answer Run after needs-human falls back to the base branch when its recorded base is gone', async () => {
    const t = await adopting({
      trigger: { kind: 'answer', runId: 'earlier' },
      belowOnRemote: false,
      belowMerged: false,
    });
    await earlier(t, {
      status: 'needs-human',
      result: { outcome: 'needs-human', reason: 'ambiguous-spec', question: 'Which one?' },
    });
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe('main');
    expect(record.baseSha).toBe('main-tip-sha');
    expect(rebases(t)).toEqual([
      '-c user.name=Dev -c user.email=dev@example.com rebase --onto origin/main blocker-tip',
    ]);
    expect(gitCalls(t)).not.toContain(`fetch origin ${BELOW}`);
    expect(prBase(t)).toBe('main');
    expect(record.prUrl).toBe('https://github.com/me/repo/pull/9');
  });

  it('keeps a stack that still stands and brings the branch up to date with its blocker', async () => {
    const t = await adopting({
      trigger: { kind: 'answer', runId: 'earlier' },
      belowMerged: false,
    });
    await earlier(t, { status: 'needs-human' });
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe(BELOW);
    expect(record.baseSha).toBe('below-tip-sha');
    expect(rebases(t)).toEqual([
      `-c user.name=Dev -c user.email=dev@example.com rebase --onto origin/${BELOW} blocker-tip`,
    ]);
    expect(t.agentRequests[0]?.prompt).toContain(`## Built on \`${BELOW}\``);
    expect(await t.hookScript()).toContain(`refs/heads/${BELOW}`);
    expect(prBase(t)).toBe(BELOW);
  });

  it('replays the whole branch, letting git drop merged commits, when no recorded tip is in its history', async () => {
    const t = await adopting({ trigger: { kind: 'manual' }, inHistory: [] });
    await earlier(t, { baseBranch: undefined, baseSha: undefined });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(rebases(t)).toEqual([
      '-c user.name=Dev -c user.email=dev@example.com rebase origin/main',
    ]);
    expect(record.baseSha).toBe('main-tip-sha');
  });

  it('leaves a branch alone when the base tip is already in its history', async () => {
    const t = await adopting({ trigger: { kind: 'manual' }, inHistory: ['main-tip-sha'] });
    await earlier(t, { baseBranch: undefined, baseSha: undefined });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(rebases(t)).toEqual([]);
    expect(pushed(t.calls)[0]?.args.slice(2)).toEqual([
      'push',
      '--force-with-lease=fractory/1:pushed-sha',
      '--set-upstream',
      'origin',
      'fractory/1',
    ]);
  });

  const startConflict = async (inProgress: boolean, stdout?: string) => {
    const t = await adopting({
      trigger: { kind: 'manual' },
      ...(stdout === undefined ? {} : { stdout }),
      failOn: (file, args) =>
        file === 'git' && args.includes('rebase') && !args.includes('--abort'),
      git: (args) => {
        const key = args.join(' ');
        if (key === 'diff --name-only --diff-filter=U') return 'migrations/index.ts\nsrc/a.ts\n';
        if (key.startsWith('log --reverse --oneline')) return 'c0ffee Raise the height\n';
        if (key === 'rev-parse --git-path rebase-merge') return inProgress ? tmpdir() : '/nowhere';
        if (key.includes('REBASE_HEAD')) return 'c0ffee'; // stale: git leaves it after a rebase
        return undefined;
      },
    });
    await earlier(t);
    return t;
  };

  it('a rebase that conflicts is left in progress and the agent is told, as data, what to resolve', async () => {
    const t = await startConflict(false);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(t.agentRequests).toHaveLength(1);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt).toContain('A rebase onto `origin/main` is in progress');
    expect(prompt).toContain(
      '<conflicted-files>\nmigrations/index.ts\nsrc/a.ts\n</conflicted-files>',
    );
    expect(prompt).toContain('<replayed-commits>\nc0ffee Raise the height\n</replayed-commits>');
    expect(gitCalls(t)).not.toContain('rebase --abort');
    expect(record.baseSha).toBe('main-tip-sha');
    // REBASE_HEAD is stale (git leaves it after the rebase); rebase-merge is gone, so it publishes.
    expect(pushed(t.calls)).toHaveLength(1);
  });

  it('commits what a failed Run left uncommitted before the rebase, and starts the agent', async () => {
    let dirty = true;
    const t = await adopting({
      trigger: { kind: 'manual' },
      git: (args) => {
        const key = args.join(' ');
        if (key === 'status --porcelain') return dirty ? ' M src/a.ts\n?? src/new.ts\n' : '';
        if (args.includes('commit')) {
          dirty = false;
          return '';
        }
        return undefined;
      },
    });
    await earlier(t);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(t.agentRequests).toHaveLength(1);
    const git = gitCalls(t);
    const commit = git.findIndex((c) => c.includes(' commit '));
    expect(git[commit - 1]).toBe('add -A');
    expect(commit).toBeGreaterThan(-1);
    expect(commit).toBeLessThan(git.findIndex((c) => c.includes(' rebase ')));
    // The squash commit of a branch that starts here takes this subject, so it names the Ticket.
    expect(git[commit]).not.toContain('WIP');
    expect(git[commit]).toContain('-m Work on me/repo#1');
  });

  it('a worktree that cannot be committed fails the Run without calling it a conflict', async () => {
    const t = await adopting({
      trigger: { kind: 'manual' },
      failOn: (file, args) => file === 'git' && args.includes('commit'),
      git: (args) => (args.join(' ') === 'status --porcelain' ? ' M src/a.ts\n' : undefined),
    });
    await earlier(t);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain('uncommitted changes');
    expect(summary).not.toContain('conflict');
    expect(t.agentRequests).toEqual([]);
  });

  it('a rebase that fails without a conflict is reported as failed, not as a conflict', async () => {
    const t = await adopting({
      trigger: { kind: 'manual' },
      failOn: (file, args) =>
        file === 'git' && args.includes('rebase') && !args.includes('--abort'),
    });
    await earlier(t);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain('Bringing fractory/1 up to date with main (main-tip) failed;');
    expect(summary).not.toContain('conflict');
    expect(t.agentRequests).toEqual([]);
  });

  it('a branch an earlier Run already rebased is pushed with a lease on the remote tip', async () => {
    const t = await adopting({ trigger: { kind: 'manual' }, inHistory: ['main-tip-sha'] });
    await earlier(t);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(rebases(t)).toEqual([]);
    expect(pushed(t.calls)[0]?.args).toContain('--force-with-lease=fractory/1:pushed-sha');
  });

  it("publishes the agent's rebased commits without replaying the stacked rebase", async () => {
    const t = await startConflict(false);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe('main');
    // One rebase, the runner's own at the start; none at publish, and no abort.
    expect(rebases(t)).toHaveLength(1);
    expect(gitCalls(t)).not.toContain('rebase --abort');
    expect(pushed(t.calls)).toHaveLength(1);
  });

  it("moves a branch left on its pre-rebase commit to the agent's commit", async () => {
    const t = await adopting({
      trigger: { kind: 'manual' },
      failOn: (file, args) =>
        file === 'git' && args.includes('rebase') && !args.includes('--abort'),
      git: (args) => {
        const key = args.join(' ');
        if (key === 'diff --name-only --diff-filter=U') return 'src/a.ts\n';
        if (key === 'rev-parse HEAD') return 'agent-commit';
        if (key === 'rev-parse --verify refs/heads/fractory/1') return 'old-commit';
        if (key.includes('REBASE_HEAD')) return '';
        return undefined;
      },
    });
    await earlier(t);
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(gitCalls(t)).toContain('checkout -B fractory/1 agent-commit');
  });

  it('a rebase the agent leaves unfinished is aborted and stops the Run without publishing', async () => {
    const t = await startConflict(true);
    const record = await executeRun('run1', t.deps);

    expect(record.status).toBe('failed');
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain(
      'Bringing fractory/1 up to date with main (main-tip) conflicts in migrations/index.ts, src/a.ts',
    );
    expect(summary).toContain('nothing was published');
    expect(gitCalls(t)).toContain('rebase --abort');
    expect(pushed(t.calls)).toEqual([]);
    expect(t.statuses).toEqual([]);
  });

  it('a needs-human from the agent aborts the rebase and stops the Run for the owner', async () => {
    const t = await startConflict(
      true,
      '<result>{"outcome":"needs-human","reason":"ambiguous-spec","question":"Which height?"}</result>',
    );
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('needs-human');
    expect(gitCalls(t)).toContain('rebase --abort');
    expect(pushed(t.calls)).toEqual([]);
  });

  it('keeps the recorded base when the remote cannot be read', async () => {
    const t = await adopting({
      trigger: { kind: 'manual' },
      failOn: (file, args) => file === 'git' && args[0] === 'ls-remote',
    });
    await earlier(t);
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    expect(record.baseBranch).toBe(BELOW);
    expect(prBase(t)).toBe(BELOW);
  });
});

/** What Sandcastle's `worktree.run` rejects with when the agent prints nothing for too long. */
const idleError = (seconds: number): Error =>
  Object.assign(
    new Error(
      `Agent idle for ${seconds} seconds — no output received. Increase the idleTimeoutSeconds option to allow longer silences.`,
    ),
    { name: '(FiberFailure) AgentIdleTimeoutError' },
  );

describe('the idle timeout', () => {
  it('passes the default to the agent run, which is longer than a quiet test suite', async () => {
    const t = await setup();
    await executeRun('run1', t.deps);
    expect(t.agentRequests[0]?.idleTimeoutSeconds).toBe(1800);
  });

  it("passes the repository's value, and lets a flow that sets its own keep it", async () => {
    const t = await setup({ idleTimeoutSeconds: 2400 });
    await executeRun('run1', t.deps);
    expect(t.agentRequests[0]?.idleTimeoutSeconds).toBe(2400);

    const own = await setup({ idleTimeoutSeconds: 2400 });
    own.deps.loadFlow = flowOf(async (ctx) => {
      expect(ctx.idleTimeoutSeconds).toBe(2400);
      const agent = await ctx.agents.claude();
      await ctx.worktree.run({ agent, sandbox: ctx.sandbox, prompt: 'x' });
      await ctx.worktree.run({ agent, sandbox: ctx.sandbox, prompt: 'y', idleTimeoutSeconds: 60 });
      return { outcome: 'failed', summary: 'x' };
    });
    await executeRun('run1', own.deps);
    expect(own.agentRequests.map((r) => r.idleTimeoutSeconds)).toEqual([2400, 60]);
  });

  it('says a Run was stopped for silence, names the setting and lists the unpushed work', async () => {
    const t = await setup({
      idleTimeoutSeconds: 900,
      runError: idleError(900),
      git: (args) => {
        if (args[0] === 'log' && args.includes('--not')) return 'abc1234 Add it\ndef5678 Test it\n';
        if (args[0] === 'status') return ' M src/a.ts\n?? notes.md\n';
        return undefined;
      },
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.stoppedForSilence).toEqual({ idleTimeoutSeconds: 900 });
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toMatch(/^Stopped for silence, not failed/);
    expect(summary).not.toContain('The flow "build" failed');
    expect(summary).toContain('900 seconds');
    expect(summary).toContain('Raise idleTimeoutSeconds in .fractory.json');
    expect(summary).toContain('2 commits on fractory/1 never reached a remote');
    expect(summary).toContain('abc1234 Add it; def5678 Test it');
    expect(summary).toContain('a Re-run continues from them');
    expect(summary).toContain('Uncommitted changes to 2 files');
    expect(summary).toContain('src/a.ts, notes.md');
    expect(summary).toContain(join(t.dir, 'wt'));
    expect(pushed(t.calls)).toHaveLength(0);

    const log = t.calls.find((c) => c.file === 'git' && c.args[0] === 'log');
    expect(log?.args).toEqual([
      'log',
      '--format=%h %s',
      'fractory/1',
      '--not',
      'origin/main',
      '--remotes=origin',
    ]);
    expect(log?.cwd).toBe(join(t.dir, 'wt'));
  });

  it('says when a Run stopped for silence left nothing unpushed', async () => {
    const t = await setup({
      runError: idleError(1800),
      git: (args) => (args[0] === 'log' || args[0] === 'status' ? '' : undefined),
    });
    const record = await executeRun('run1', t.deps);
    expect(JSON.stringify(record.result)).toContain(
      'has no commits that are not already on a remote',
    );
  });

  it('never claims nothing was lost when the worktree cannot be read', async () => {
    const t = await setup({
      runError: idleError(1800),
      failOn: (file, args) => file === 'git' && args[0] === 'log',
    });
    const record = await executeRun('run1', t.deps);
    const summary = JSON.stringify(record.result);
    expect(record.stoppedForSilence).toEqual({ idleTimeoutSeconds: 1800 });
    expect(summary).toContain('could not be read');
    expect(summary).not.toContain('no commits');
  });

  it('keeps reporting other flow errors as the flow failing', async () => {
    const t = await setup({ runError: new Error('docker went away') });
    const record = await executeRun('run1', t.deps);
    expect(record.stoppedForSilence).toBeUndefined();
    expect(JSON.stringify(record.result)).toContain(
      'The flow \\"build\\" failed: docker went away',
    );
  });
});

describe('isIdleTimeout', () => {
  it("recognises Sandcastle's idle timeout by tag, name or message, and nothing else", () => {
    expect(isIdleTimeout(idleError(600))).toBe(true);
    expect(isIdleTimeout({ _tag: 'AgentIdleTimeoutError' })).toBe(true);
    expect(isIdleTimeout(new Error('Agent idle for 600 seconds — no output received.'))).toBe(true);
    expect(isIdleTimeout(new Error('Agent idle for 3 minutes'))).toBe(false);
    expect(isIdleTimeout(new Error('kaboom'))).toBe(false);
    expect(isIdleTimeout(undefined)).toBe(false);
    expect(isIdleTimeout('Agent idle for 600 seconds')).toBe(false);
  });
});

describe('executeRun pull request template', () => {
  const filled = '## What\n\nFilled in\n\n- [x] Tests';
  const withBody = `<result>${JSON.stringify({ outcome: 'done', summary: 'Added it', pullRequestBody: filled })}</result>`;
  const prCreate = (t: Awaited<ReturnType<typeof setup>>) =>
    t.calls.find((c) => c.args.slice(0, 2).join(' ') === 'pr create');
  const bodyOf = (t: Awaited<ReturnType<typeof setup>>) => {
    const args = prCreate(t)?.args ?? [];
    return args[args.indexOf('--body') + 1];
  };
  const put = async (t: Awaited<ReturnType<typeof setup>>, path: string, text: string) => {
    await mkdir(dirname(join(t.dir, 'wt', path)), { recursive: true });
    await writeFile(join(t.dir, 'wt', path), text);
  };

  it('gives the template to the worker and opens the PR with the body it returns', async () => {
    const t = await setup({ stdout: withBody });
    await put(t, '.github/pull_request_template.md', '## What\n\n- [ ] Tests');
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt).toContain(
      '<pull-request-template>\n## What\n\n- [ ] Tests\n</pull-request-template>',
    );
    expect(prompt.indexOf('<pull-request-template>')).toBeLessThan(
      prompt.indexOf('## How to finish'),
    );
    expect(bodyOf(t)).toBe(filled);
  });

  it("keeps today's body, and no template in the prompt, for a repository without one", async () => {
    const t = await setup({ stdout: withBody });
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(t.agentRequests[0]?.prompt).not.toContain('<pull-request-template>');
    expect(bodyOf(t)).toBe('Ticket: https://github.com/me/repo/issues/1\n\nAdded it');
  });

  it("falls back to today's body when the agent returns none and still opens the PR", async () => {
    const t = await setup();
    await put(t, '.github/pull_request_template.md', 'T');
    expect((await executeRun('run1', t.deps)).status).toBe('done');
    expect(bodyOf(t)).toBe('Ticket: https://github.com/me/repo/issues/1\n\nAdded it');
  });

  it('tries the three paths in order, first match winning', async () => {
    const t = await setup();
    await put(t, 'docs/pull_request_template.md', 'DOCS');
    await put(t, '.github/PULL_REQUEST_TEMPLATE.md', 'UPPER');
    await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt).toContain('UPPER');
    expect(prompt).not.toContain('DOCS');
  });

  it('logs a PULL_REQUEST_TEMPLATE directory and does not use it', async () => {
    const t = await setup();
    await put(t, '.github/PULL_REQUEST_TEMPLATE/a.md', 'A');
    await executeRun('run1', t.deps);
    expect(t.agentRequests[0]?.prompt).not.toContain('<pull-request-template>');
    expect(await readFile(t.record.logPath, 'utf8').catch(() => '')).toContain(
      'holds several templates',
    );
  });

  it('checks the body against the outbound policy in Work Mode', async () => {
    const leaky = `<result>${JSON.stringify({ outcome: 'done', summary: 'Added it', pullRequestBody: 'Written by Claude' })}</result>`;
    const t = await setup({ mode: 'work', stdout: leaky });
    await put(t, '.github/pull_request_template.md', 'T');
    await executeRun('run1', t.deps);
    expect(bodyOf(t)).not.toMatch(/claude/i);
  });
});

describe('executeRun when the push fails', () => {
  const REFUSED = "error: failed to push some refs to 'https://github.com/me/repo.git'";
  const hookRun = (t: Awaited<ReturnType<typeof setup>>) =>
    t.registry.list().then((all) => all.filter((r) => r.trigger.kind === 'hook-refused'));

  it('shows what a hook printed on stdout in the log and the summary, and queues one follow-up', async () => {
    const t = await setup({
      pushError: { stdout: '1 failed: test_cuts', stderr: `Installed 91 packages\n${REFUSED}` },
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.result).toMatchObject({ outcome: 'failed' });
    const summary = record.result?.outcome === 'failed' ? record.result.summary : '';
    expect(summary).toContain('1 failed: test_cuts');
    expect(await readFile(record.logPath, 'utf8')).toContain('1 failed: test_cuts');
    const queued = await hookRun(t);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      status: 'queued',
      branch: 'fractory/1',
      trigger: { kind: 'hook-refused', runId: 'run1', headSha: 'abcdef1234567890' },
    });
  });

  it('gives the follow-up Run the hook output', async () => {
    const t = await setup({ pushError: { stdout: '1 failed: test_cuts', stderr: REFUSED } });
    await executeRun('run1', t.deps);
    const refused = await t.registry.get('run1');
    const again = await setup({
      trigger: { kind: 'hook-refused', runId: 'prev', headSha: 'abcdef1234567890' },
    });
    await again.registry.write({ ...refused, id: 'prev', key: 'prev' } as RunRecord);
    await executeRun('run1', again.deps);
    expect(again.agentRequests[0]?.prompt).toContain('1 failed: test_cuts');
  });

  it('ends needs-human with the output when the same commit is refused again', async () => {
    const t = await setup({ pushError: { stdout: 'still failing', stderr: REFUSED } });
    await executeRun('run1', t.deps);
    const [followUp] = await hookRun(t);
    expect(followUp).toBeDefined();
    await t.registry.update('run1', { status: 'queued' });
    const second = await executeRun('run1', t.deps);
    expect(second.status).toBe('needs-human');
    expect(second.result).toMatchObject({ outcome: 'needs-human', reason: 'budget-exhausted' });
    expect(JSON.stringify(second.result)).toContain('still failing');
    expect(await hookRun(t)).toHaveLength(1);
  });

  it('still fails as before when the remote rejected the push', async () => {
    const t = await setup({
      pushError: {
        stderr: ` ! [rejected]        fractory/1 -> fractory/1 (stale info)\n${REFUSED}`,
      },
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(await hookRun(t)).toHaveLength(0);
  });
});

describe('executeRun with a repository pre-push hook', () => {
  const dockerCalls = (t: Awaited<ReturnType<typeof setup>>) =>
    t.calls.filter((c) => c.file === 'docker');

  it('runs the hook in the sandbox, then pushes from the host', async () => {
    const t = await setup({ repoHook: true });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('done');
    const [run] = dockerCalls(t);
    expect(run?.args).toEqual(expect.arrayContaining(['sandcastle:test', REPO_HOOK]));
    expect(pushed(t.calls)).toHaveLength(1);
    expect(await t.hookScript()).toContain("repo_hook=''");
  });

  it('pushes nothing and queues a follow-up when the hook fails in the sandbox', async () => {
    const t = await setup({
      repoHook: true,
      dockerError: { stdout: '1 failed: test_cuts', code: 1 },
    });
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(pushed(t.calls)).toHaveLength(0);
    expect(JSON.stringify(record.result)).toContain('1 failed: test_cuts');
    const all = await t.registry.list();
    expect(all.filter((r) => r.trigger.kind === 'hook-refused')).toHaveLength(1);
  });

  it('does not take docker for a failure of docker itself', async () => {
    const t = await setup({ repoHook: true, dockerError: { stderr: 'daemon down', code: 125 } });
    await executeRun('run1', t.deps);
    expect(pushed(t.calls)).toHaveLength(0);
    expect((await t.registry.list()).filter((r) => r.trigger.kind === 'hook-refused')).toHaveLength(
      0,
    );
  });

  it('leaves the hook to the host push when the repository opts out', async () => {
    const t = await setup({ repoHook: true, configExtra: { prePushHook: 'host' } });
    await executeRun('run1', t.deps);
    expect(dockerCalls(t)).toHaveLength(0);
    expect(pushed(t.calls)).toHaveLength(1);
    expect(await t.hookScript()).toContain(`repo_hook='${REPO_HOOK}'`);
  });
});

describe('specPathOf', () => {
  it('finds the path under ## Spec and nothing otherwise', async () => {
    const { specPathOf } = await import('../src/runner/execute.ts');
    expect(specPathOf('x\n\n## Spec\n\ndocs/specs/0012-a.md\n\n## What')).toBe(
      'docs/specs/0012-a.md',
    );
    expect(specPathOf('no spec here')).toBeUndefined();
  });
});

describe('memory baseline', () => {
  it('puts the pages in the prompt after the owner rules, and logs which', async () => {
    const t = await setup({});
    t.deps.readOwnerRules = async () => 'OWNERRULES';
    t.deps.fetchMemoryPages = async () => [
      { path: 'sessions/a.md', content: 'GOTCHA', updatedAt: '2026-01-01' },
    ];
    await executeRun('run1', t.deps);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    expect(prompt.indexOf('OWNERRULES')).toBeLessThan(prompt.indexOf('<memory-baseline>'));
    expect(prompt.indexOf('GOTCHA')).toBeLessThan(prompt.indexOf('## Ticket'));
    expect(await readFile(t.record.logPath, 'utf8')).toContain('sessions/a.md');
  });

  it('starts the agent without memory when the server is unreachable, and never logs the token', async () => {
    const t = await setup({});
    t.deps.fetchMemoryPages = async () => {
      throw new Error('connect ECONNREFUSED Bearer SECRET-TOKEN');
    };
    await executeRun('run1', t.deps);
    expect(t.agentRequests).toHaveLength(1);
    const prompt = t.agentRequests[0]?.prompt ?? '';
    const log = await readFile(t.record.logPath, 'utf8');
    expect(prompt).not.toContain('memory-baseline');
    expect(log).toContain('ai-memory unavailable');
    expect(prompt + log).not.toContain('SECRET-TOKEN');
  });
});

describe('ai-memory recall and capture', () => {
  const withDataDir = async (t: Awaited<ReturnType<typeof setup>>) => {
    const dataDir = join(t.dir, 'ai-memory-data');
    await mkdir(join(dataDir, 'hooks', 'claude-code'), { recursive: true });
    await writeFile(join(dataDir, 'auth-token'), 'SECRET-TOKEN\n');
    await writeFile(join(dataDir, 'config.toml'), 'bind = "127.0.0.1:49374"\n');
    await writeFile(join(dataDir, 'hooks', 'claude-code', 'session-start.sh'), '#!/bin/sh\n');
    t.deps.memoryDataDir = dataDir;
    return dataDir;
  };

  it.each(['work', 'personal'] as const)(
    'mounts hooks, settings, MCP config and marker in %s Mode',
    async (mode) => {
      const t = await setup({ mode });
      const dataDir = await withDataDir(t);
      await executeRun('run1', t.deps);
      const mounts = mountsOf(t.agentRequests[0]?.sandbox);
      const at = (p: string) => mounts.find((m) => m.sandboxPath === p);
      expect(at('/home/agent/.ai-memory-hooks')).toMatchObject({
        hostPath: join(dataDir, 'hooks', 'claude-code'),
        readonly: true,
      });
      expect(at('/home/agent/.ai-memory.toml')?.readonly).toBe(true);
      expect(at('~/.claude.json')?.readonly).toBe(true);
      expect(mounts.filter((m) => m.sandboxPath.startsWith('/home/agent/workspace/'))).toEqual([]);
      const settings = JSON.parse(
        await readFile(at('~/.claude/settings.json')?.hostPath ?? '', 'utf8'),
      );
      expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('session-start.sh');
      expect(settings.permissions.deny.join()).toContain('memory_delete_page');
      expect(Object.keys(settings.attribution ?? {}).length > 0).toBe(mode === 'work');
      const env = t.providers[0]?.env as Record<string, string>;
      expect(env.AI_MEMORY_HOOK_URL).toBe('http://host.docker.internal:49374');
      expect(env.AI_MEMORY_AUTH_TOKEN).toBe('SECRET-TOKEN');
      expect(env.AI_MEMORY_TOKEN).toBeUndefined();
      expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
      expect(await readFile(t.record.logPath, 'utf8')).not.toContain('SECRET-TOKEN');
      for (const m of mounts) {
        expect(await readFile(m.hostPath, 'utf8').catch(() => '')).not.toContain('SECRET-TOKEN');
      }
    },
  );

  it('goes without when ai-memory has no token, and says so', async () => {
    const t = await setup({ mode: 'personal' });
    t.deps.memoryDataDir = join(t.dir, 'missing');
    await executeRun('run1', t.deps);
    expect(t.agentRequests).toHaveLength(1);
    expect(mountsOf(t.agentRequests[0]?.sandbox).map((m) => m.sandboxPath)).not.toContain(
      '/home/agent/.ai-memory.toml',
    );
    expect(await readFile(t.record.logPath, 'utf8')).toContain('recall and capture unavailable');
  });
});

describe('executeRun worktree guard', () => {
  it('locks the Run worktree after creating it, so no prune can delete its git entry', async () => {
    const t = await setup({
      git: (args) =>
        args.includes('list') && args.includes('worktree')
          ? `worktree ${join(t.dir, 'wt')}\n`
          : undefined,
    });
    await executeRun('run1', t.deps);
    const lock = t.calls.find((c) => c.args.includes('lock'));
    expect(lock?.args).toEqual([
      '-C',
      join(t.dir, 'repo'),
      'worktree',
      'lock',
      '--reason',
      'fractory Run run1',
      join(t.dir, 'wt'),
    ]);
  });

  it('fails as infra, naming the folder, when an orphan worktree folder has no branch on the remote', async () => {
    const t = await setup({ baseOnRemote: false });
    const folder = join(t.dir, 'repo', '.sandcastle', 'worktrees', 'fractory-1');
    await mkdir(folder, { recursive: true });
    await mkdir(join(t.dir, 'repo', '.git', 'worktrees'), { recursive: true });
    await writeFile(
      join(folder, '.git'),
      `gitdir: ${join(t.dir, 'repo', '.git', 'worktrees', 'fractory-1')}\n`,
    );
    const record = await executeRun('run1', t.deps);
    expect(record.status).toBe('failed');
    expect(record.failure).toEqual({ kind: 'infra' });
    expect(record.result).toMatchObject({ summary: expect.stringContaining(folder) });
    expect(t.worktreeRequests).toEqual([]);
    expect(await readFile(join(folder, '.git'), 'utf8')).toContain('gitdir:');
  });
});
