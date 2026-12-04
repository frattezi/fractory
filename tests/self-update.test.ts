import { describe, expect, it } from 'vitest';
import { RepoConfigSchema } from '../src/contracts/repo-config.ts';
import { selfUpdate } from '../src/rebuild/self-update.ts';
import { silentLogger } from '../src/trigger/support.ts';

const config = RepoConfigSchema.parse({
  mode: 'personal',
  ticketSource: { kind: 'github', repo: 'me/fractory' },
  hasCi: false,
  ticketGate: false,
  baseBranch: 'main',
  rebuild: ['pnpm install', 'pnpm typecheck'],
});

const setup = (opts: {
  branch?: string;
  status?: string;
  ahead?: string;
  behind?: string;
  failing?: string;
}) => {
  const gitCalls: string[][] = [];
  const shellCalls: string[] = [];
  const deps = {
    repoPath: '/fractory',
    config,
    log: silentLogger,
    git: async (args: string[]) => {
      gitCalls.push(args);
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref')
        return `${opts.branch ?? 'main'}\n`;
      if (args[0] === 'status') return opts.status ?? '';
      if (args[0] === 'rev-list')
        return args[2] === 'origin/main..HEAD' ? (opts.ahead ?? '0') : (opts.behind ?? '2');
      if (args[0] === 'rev-parse')
        return gitCalls.some((c) => c[0] === 'merge') ? 'new\n' : 'old\n';
      return '';
    },
    runShell: async (command: string) => {
      shellCalls.push(command);
      return command === opts.failing ? 1 : 0;
    },
  };
  const mutated = () => gitCalls.some((c) => c[0] === 'merge' || c[0] === 'reset');
  return { deps, shellCalls, gitCalls, mutated };
};

describe('selfUpdate', () => {
  it('fast-forwards a clean checkout that is behind and rebuilds it', async () => {
    const t = setup({});
    expect(await selfUpdate(t.deps)).toEqual({ status: 'updated', from: 'old', to: 'new' });
    expect(t.gitCalls).toContainEqual(['merge', '--ff-only', 'origin/main']);
    expect(t.shellCalls).toEqual(['pnpm install', 'pnpm typecheck']);
  });

  it('does nothing when already current', async () => {
    const t = setup({ behind: '0' });
    expect(await selfUpdate(t.deps)).toEqual({ status: 'current' });
    expect(t.mutated()).toBe(false);
    expect(t.shellCalls).toEqual([]);
  });

  it('leaves a dirty tree alone', async () => {
    const t = setup({ status: ' M src/cli.ts\n' });
    expect(await selfUpdate(t.deps)).toMatchObject({
      status: 'skipped',
      why: expect.stringContaining('dirty'),
    });
    expect(t.mutated()).toBe(false);
    expect(t.shellCalls).toEqual([]);
  });

  it('leaves a diverged branch alone', async () => {
    const t = setup({ ahead: '1' });
    expect(await selfUpdate(t.deps)).toMatchObject({
      status: 'skipped',
      why: expect.stringContaining('diverged'),
    });
    expect(t.mutated()).toBe(false);
  });

  it('leaves another checked-out branch alone', async () => {
    const t = setup({ branch: 'wip' });
    expect(await selfUpdate(t.deps)).toMatchObject({ status: 'skipped' });
    expect(t.mutated()).toBe(false);
  });

  it('rolls back to the previous commit when a rebuild step fails', async () => {
    const t = setup({ failing: 'pnpm typecheck' });
    expect(await selfUpdate(t.deps)).toEqual({
      status: 'rolled-back',
      from: 'old',
      to: 'new',
      failedStep: 'pnpm typecheck',
    });
    expect(t.gitCalls).toContainEqual(['reset', '--hard', 'old']);
  });

  it('skips, without claiming anything, when git cannot be read', async () => {
    const t = setup({});
    const result = await selfUpdate({
      ...t.deps,
      git: async () => Promise.reject(new Error('offline')),
    });
    expect(result).toMatchObject({ status: 'skipped' });
  });
});
