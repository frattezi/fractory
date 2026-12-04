import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createFreshRepoConfigLoader,
  describeRepoConfig,
  loadFactoryConfig,
  loadRepoConfig,
} from '../src/config/index.ts';
import { DEFAULT_IDLE_TIMEOUT_SECONDS, pullRequestIsDraft } from '../src/contracts/repo-config.ts';

const tmp = () => mkdtemp(join(tmpdir(), 'fractory-config-'));

describe('loadFactoryConfig', () => {
  it('uses defaults when the file is missing', async () => {
    const config = await loadFactoryConfig(join(await tmp(), 'config.json'));
    expect(config).toMatchObject({ repos: [], maxConcurrentRuns: 3, staleWorktreeDays: 7 });
  });

  it('merges a partial file with defaults and rejects invalid values', async () => {
    const dir = await tmp();
    const path = join(dir, 'config.json');
    await writeFile(path, JSON.stringify({ repos: ['/a'], maxConcurrentRuns: 1 }));
    expect(await loadFactoryConfig(path)).toMatchObject({
      repos: ['/a'],
      maxConcurrentRuns: 1,
      staleWorktreeDays: 7,
    });
    await writeFile(path, JSON.stringify({ maxConcurrentRuns: 0 }));
    await expect(loadFactoryConfig(path)).rejects.toThrow(/Invalid factory config/);
    await writeFile(path, '{nope');
    await expect(loadFactoryConfig(path)).rejects.toThrow(/not valid JSON/);
  });
});

describe('loadRepoConfig conventions', () => {
  const load = async (extra: Record<string, unknown>, mode = 'personal') => {
    const dir = await tmp();
    await writeFile(
      join(dir, '.fractory.json'),
      JSON.stringify({
        mode,
        ticketSource: { kind: 'github', repo: 'me/app' },
        hasCi: true,
        ...extra,
      }),
    );
    return loadRepoConfig(dir);
  };

  it('accepts model, conventions and pullRequest.draft and shows them', async () => {
    const declared = {
      model: 'claude-sonnet-5-5',
      conventions: { titlePattern: '{key}: {title}', branchPattern: '{key}-{slug}' },
      pullRequest: { draft: false },
    };
    expect(describeRepoConfig(await load(declared, 'work'))).toMatchObject({
      ...declared,
      pullRequestDraft: false,
    });
    expect((await load({ conventions: {} })).conventions).toEqual({});
  });

  it('declares none of the three by default', async () => {
    const config = await load({});
    expect(config.model).toBeUndefined();
    expect(config.conventions).toBeUndefined();
    expect(config.pullRequest).toBeUndefined();
  });

  it('refuses an OpenCode model in Work Mode, naming the field', async () => {
    await expect(load({ model: 'opencode-go/kimi-k3' }, 'work')).rejects.toThrow(/model/);
    expect((await load({ model: 'opencode-go/kimi-k3' })).model).toBe('opencode-go/kimi-k3');
  });

  it('refuses a pattern with no or an unknown placeholder, naming the field', async () => {
    await expect(load({ conventions: { titlePattern: 'Fix' } })).rejects.toThrow(/titlePattern/);
    await expect(load({ conventions: { branchPattern: '{key}-{nope}' } })).rejects.toThrow(
      /branchPattern/,
    );
  });

  it('resolves pullRequest.draft from the Mode when absent', async () => {
    expect(pullRequestIsDraft(await load({}, 'work'))).toBe(true);
    expect(pullRequestIsDraft(await load({}))).toBe(false);
    expect(pullRequestIsDraft(await load({ pullRequest: { draft: false } }, 'work'))).toBe(false);
    expect(pullRequestIsDraft(await load({ pullRequest: { draft: true } }))).toBe(true);
  });
});

describe('loadRepoConfig', () => {
  it('loads with defaults and computes the Gates', async () => {
    const dir = await tmp();
    await writeFile(
      join(dir, '.fractory.json'),
      JSON.stringify({
        mode: 'personal',
        ticketSource: { kind: 'github', repo: 'me/app' },
        hasCi: true,
      }),
    );
    const config = await loadRepoConfig(dir);
    expect(config).toMatchObject({ baseBranch: 'main', maxIterations: 10, ticketGate: false });
    expect(config.idleTimeoutSeconds).toBe(DEFAULT_IDLE_TIMEOUT_SECONDS);
    // A quiet test suite that runs 530 to 690 seconds must fit in the default.
    expect(config.idleTimeoutSeconds).toBeGreaterThan(690);
    expect(describeRepoConfig(config)).toMatchObject({
      requiresPrGate: false,
      requiresTicketGate: false,
    });
    expect(describeRepoConfig({ ...config, mode: 'work' })).toMatchObject({
      requiresPrGate: true,
      requiresTicketGate: true,
    });
  });

  it('takes the idle timeout from the file and refuses a bad one', async () => {
    const dir = await tmp();
    const write = (idleTimeoutSeconds: unknown) =>
      writeFile(
        join(dir, '.fractory.json'),
        JSON.stringify({
          mode: 'personal',
          ticketSource: { kind: 'github', repo: 'me/app' },
          hasCi: true,
          idleTimeoutSeconds,
        }),
      );
    await write(3600);
    const config = await loadRepoConfig(dir);
    expect(config.idleTimeoutSeconds).toBe(3600);
    expect(describeRepoConfig(config)).toMatchObject({ idleTimeoutSeconds: 3600 });
    for (const bad of [0, -5, 1.5, '900', 86_401]) {
      await write(bad);
      await expect(loadRepoConfig(dir)).rejects.toThrow(/Invalid repo config/);
    }
  });

  it('reads Context Profiles and refuses malformed ones naming the field', async () => {
    const dir = await tmp();
    const write = (extra: unknown) =>
      writeFile(
        join(dir, '.fractory.json'),
        JSON.stringify({
          mode: 'personal',
          ticketSource: { kind: 'github', repo: 'me/app' },
          hasCi: true,
          ...(extra as object),
        }),
      );
    await write({
      contextProfiles: { coder: { skills: ['fractory'], rules: ['docs/a.md'] }, bare: {} },
      flowContext: { build: 'coder' },
    });
    const config = await loadRepoConfig(dir);
    expect(config.contextProfiles?.bare).toEqual({ skills: [], rules: [] });
    expect(describeRepoConfig(config)).toMatchObject({ flowContext: { build: 'coder' } });

    await write({});
    const plain = await loadRepoConfig(dir);
    expect(plain.contextProfiles).toBeUndefined();
    expect(plain.flowContext).toBeUndefined();

    const refused: [unknown, RegExp][] = [
      [{ contextProfiles: { p: { skills: ['Bad_Name'] } } }, /skills/],
      [{ contextProfiles: { p: { rules: ['/etc/x.md'] } } }, /rules/],
      [{ contextProfiles: { p: { rules: ['../x.md'] } } }, /rules/],
      [{ contextProfiles: { p: { rules: ['docs/x.txt'] } } }, /rules/],
      [{ contextProfiles: { p: {} }, flowContext: { build: 'missing' } }, /flowContext/],
      [{ flowContext: { build: 'missing' } }, /flowContext/],
    ];
    for (const [extra, field] of refused) {
      await write(extra);
      await expect(loadRepoConfig(dir)).rejects.toThrow(field);
    }
  });

  it('explains a missing or invalid file', async () => {
    const dir = await tmp();
    await expect(loadRepoConfig(dir)).rejects.toThrow(/fractory init/);
    await writeFile(join(dir, '.fractory.json'), JSON.stringify({ mode: 'x' }));
    await expect(loadRepoConfig(dir)).rejects.toThrow(/Invalid repo config/);
  });
});

describe('createFreshRepoConfigLoader', () => {
  const base = { mode: 'personal', ticketSource: { kind: 'github', repo: 'me/app' }, hasCi: true };
  const setup = async (branch: string, dirty: string) => {
    const dir = await tmp();
    await writeFile(join(dir, '.fractory.json'), JSON.stringify(base));
    const calls: string[][] = [];
    const warnings: string[] = [];
    const exec = async (_cmd: string, args: string[]) => {
      const git = args.slice(2);
      calls.push(git);
      if (git[0] === 'rev-parse') return `${branch}\n`;
      if (git[0] === 'status') return dirty;
      if (git[0] === 'show') return JSON.stringify({ ...base, sandboxImage: 'sandcastle:new' });
      return '';
    };
    const load = createFreshRepoConfigLoader(exec, (m) => warnings.push(m));
    return { dir, calls, warnings, load };
  };

  it('uses the newer config from the fetched base branch', async () => {
    const { dir, load, calls } = await setup('main', '');
    expect((await load(dir)).sandboxImage).toBe('sandcastle:new');
    expect(calls[0]).toEqual(['fetch', 'origin', 'main']);
  });

  it('leaves a dirty checkout alone and uses the local file', async () => {
    const { dir, load, warnings, calls } = await setup('main', ' M src/a.ts\n');
    expect((await load(dir)).sandboxImage).toBeUndefined();
    expect(warnings[0]).toContain('stale');
    expect(calls.every((c) => ['fetch', 'rev-parse', 'status', 'show'].includes(c[0] ?? ''))).toBe(
      true,
    );
  });

  it('leaves a checkout on a feature branch alone', async () => {
    const { dir, load, warnings } = await setup('feature/x', '');
    expect((await load(dir)).sandboxImage).toBeUndefined();
    expect(warnings[0]).toContain('stale');
  });

  it('falls back to the local file when git fails', async () => {
    const dir = await tmp();
    await writeFile(join(dir, '.fractory.json'), JSON.stringify(base));
    const warnings: string[] = [];
    const load = createFreshRepoConfigLoader(
      async () => {
        throw new Error('offline');
      },
      (m) => warnings.push(m),
    );
    expect((await load(dir)).mode).toBe('personal');
    expect(warnings[0]).toContain('offline');
  });
});
