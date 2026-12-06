import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type CliEnv, main, parseArgs } from '../src/cli.ts';
import { PULL_REQUEST_SNAPSHOT_VERSION } from '../src/contracts/pull-request-snapshot.ts';
import { ANSWER_REQUEST_VERSION, answerRequestPath } from '../src/contracts/run.ts';
import { AutomationStore } from '../src/registry/automations.ts';
import { RunRegistry } from '../src/registry/registry.ts';
import {
  FakeGh,
  FakeSource,
  makeRun,
  makeTicket,
  memoryLogger,
  writeJson,
} from './trigger-helpers.ts';

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'fractory-cli-'));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await writeFile(
    join(repo, '.fractory.json'),
    JSON.stringify({ mode: 'work', ticketSource: { kind: 'github', repo: 'me/app' }, hasCi: true }),
  );
  const registryDir = join(root, 'runs');
  await writeFile(
    join(root, 'config.json'),
    JSON.stringify({
      repos: [repo],
      registryDir,
      logDir: join(root, 'logs'),
      hostStatePath: join(root, 'host.json'),
      automationsDir: join(root, 'automations'),
      resources: false,
    }),
  );
  await mkdir(join(root, 'launchd'));
  const template = await readFile(
    join(process.cwd(), 'launchd', 'com.fractory.tick.plist.template'),
    'utf8',
  );
  await writeFile(join(root, 'launchd', 'com.fractory.tick.plist.template'), template);

  const out: string[] = [];
  const launchctlCalls: string[][] = [];
  const source = new FakeSource([makeTicket(5)]);
  const env: CliEnv = {
    out: (l) => out.push(l),
    cwd: repo,
    factoryConfigPath: join(root, 'config.json'),
    rootDir: root,
    home: root,
    launchAgentsDir: join(root, 'LaunchAgents'),
    uid: 501,
    exec: async () => '',
    checkMemory: async () => 'reachable',
    runShell: async () => 0,
    gh: new FakeGh(),
    launchctl: async (args) => {
      launchctlCalls.push(args);
    },
    resolveBin: (name) => (name === 'docker' ? undefined : `/opt/tools/${name}`),
    createTicketSource: () => source,
    createTicket: async (_c, input, options) => ({
      ref: 'github:me/app#99',
      url: `https://example.test/${input.title}?${options.mode}`,
    }),
    launchRun: vi.fn(async () => {}),
    launchAutomationRun: vi.fn(async () => {}),
    makeLogger: () => memoryLogger(),
    agents: {
      sandcastle: async () => {
        throw new Error('no sandcastle in this test');
      },
      exec: async () => ({ stdout: '', stderr: '' }),
    },
    now: () => new Date('2026-06-01T00:00:00.000Z'),
    newId: () => 'manual-1',
    machine: () => ({ cores: 8, memoryGb: 16 }),
  };
  return { root, repo, env, out, source, launchctlCalls, registry: new RunRegistry(registryDir) };
};

describe('parseArgs', () => {
  it('handles positionals, --k v, --k=v, booleans and repeatable flags', () => {
    expect(
      parseArgs([
        'x',
        '--mode',
        'work',
        '--github=a/b',
        '--ci',
        '--blocked-by',
        'jira:A-1',
        '--blocked-by',
        'jira:A-2',
      ]),
    ).toEqual({
      positionals: ['x'],
      flags: { mode: 'work', github: 'a/b', ci: true, 'blocked-by': ['jira:A-1', 'jira:A-2'] },
    });
    expect(() => parseArgs(['--mode'])).toThrow(/needs a value/);
  });
});

describe('fractory CLI', () => {
  it('config show prints the merged config with computed Gates', async () => {
    const { env, out } = await setup();
    expect(await main(['config', 'show'], env)).toBe(0);
    expect(JSON.parse(out[0] as string)).toMatchObject({
      mode: 'work',
      baseBranch: 'main',
      idleTimeoutSeconds: 1800,
      requiresTicketGate: true,
      requiresPrGate: true,
    });
  });

  it('config show includes the workflow description', async () => {
    const { env, out } = await setup();
    expect(await main(['config', 'show'], env)).toBe(0);
    expect(JSON.parse(out[0] as string).workflow.rules.length).toBeGreaterThan(5);
  });

  it('rules prints readable text, or JSON with --json', async () => {
    const { env, out } = await setup();
    expect(await main(['rules'], env)).toBe(0);
    expect(out[0]).toContain('PR Gate');
    expect(out[0]).toContain('Concurrency');
    out.length = 0;
    expect(await main(['rules', '--json'], env)).toBe(0);
    expect(JSON.parse(out[0] as string)).toMatchObject({ mode: 'work', account: 'work' });
  });

  it('status reports the Mode and hands-off branches of the current repo, or says it is not one', async () => {
    const { env, out, registry, root } = await setup();
    await registry.write(makeRun({ repoPath: env.cwd, status: 'running', pid: 1 }));
    expect(await main(['status', '--json'], env)).toBe(0);
    expect(JSON.parse(out[0] as string)).toMatchObject({
      managed: true,
      mode: 'work',
      prGate: true,
      autoMerge: false,
      factoryBranches: ['fractory/1-add-thing-1'],
    });
    out.length = 0;
    expect(await main(['status', root], env)).toBe(0);
    expect(out[0]).toMatch(/not a Fractory repository/);
  });

  it('status shows the Coder Baseline and memory reachability, in text and JSON; a failed check is unknown', async () => {
    const { env, out } = await setup();
    expect(await main(['status'], env)).toBe(0);
    expect(out.join('\n')).toMatch(/Coder Baseline: 6 skills.*ai-memory: reachable/);
    out.length = 0;
    expect(
      await main(['status', '--json'], { ...env, checkMemory: async () => 'unreachable' }),
    ).toBe(0);
    expect(JSON.parse(out[0] as string)).toMatchObject({
      coderBaseline: { skills: 6 },
      memory: 'unreachable',
    });
    out.length = 0;
    const failing = {
      ...env,
      checkMemory: async () => {
        throw new Error('boom');
      },
    };
    expect(await main(['status', '--json'], failing)).toBe(0);
    expect(JSON.parse(out[0] as string)).toMatchObject({ memory: 'unknown' });
  });

  it('status marks a needs-human question whose answer request is waiting for the next tick', async () => {
    const { env, out, registry, root } = await setup();
    await registry.write(
      makeRun({
        id: 'asked',
        repoPath: env.cwd,
        status: 'needs-human',
        result: { outcome: 'needs-human', reason: 'ambiguous-spec', question: 'Which flag?' },
      }),
    );
    expect(await main(['status'], env)).toBe(0);
    expect(out[0]).toContain('ambiguous-spec: Which flag?\n');
    await writeFile(
      answerRequestPath(join(root, 'runs'), 'asked'),
      JSON.stringify({
        version: ANSWER_REQUEST_VERSION,
        answeredAt: '2026-06-01T00:00:00.000Z',
        answer: 'Use --force.',
      }),
    );
    out.length = 0;
    expect(await main(['status'], env)).toBe(0);
    expect(out[0]).toContain('Which flag? (answered, waiting for the next tick)');
    out.length = 0;
    expect(await main(['status', '--json'], env)).toBe(0);
    expect(JSON.parse(out[0] as string).needsHuman[0]).toMatchObject({
      runId: 'asked',
      answered: true,
    });
  });

  it('answer writes a schema-valid answer file for a needs-human Run and refuses others', async () => {
    const { env, out, registry, root } = await setup();
    await registry.write(
      makeRun({
        id: 'asked',
        status: 'needs-human',
        result: { outcome: 'needs-human', reason: 'ambiguous-spec', question: 'Which flag?' },
      }),
    );
    await registry.write(makeRun({ id: 'busy', status: 'running' }));
    const body = join(root, 'answer.md');
    await writeFile(body, 'Use --force.\n');
    expect(await main(['answer', 'asked', '--body-file', body], env)).toBe(0);
    const written = JSON.parse(
      await readFile(answerRequestPath(join(root, 'runs'), 'asked'), 'utf8'),
    );
    expect(written).toMatchObject({ version: ANSWER_REQUEST_VERSION, answer: 'Use --force.' });
    expect(await main(['answer', 'busy', '--body-file', body], env)).not.toBe(0);
    expect(await main(['answer', 'nope', '--body-file', body], env)).not.toBe(0);
    await writeFile(body, '  \n');
    expect(await main(['answer', 'asked', '--body-file', body], env)).not.toBe(0);
    expect(out.length).toBeGreaterThan(0);
  });

  it('status shows the host state from host.json, in text and JSON', async () => {
    const { env, out, root } = await setup();
    expect(await main(['status'], env)).toBe(0);
    expect(out[0]).toContain('no tick has written the host state yet');
    out.length = 0;
    expect(await main(['status', '--json'], env)).toBe(0);
    expect(JSON.parse(out[0] as string).host).toBeNull();

    const host = {
      version: 1,
      held: true,
      reason: 'Docker memory 0.8 GB free < 1 GB',
      heldSince: '2026-05-31T23:18:00.000Z',
      readings: {
        dockerMemoryFreeGb: 0.8,
        dockerReachable: true,
        checkedAt: '2026-05-31T23:59:00.000Z',
      },
      queued: 2,
      updatedAt: '2026-05-31T23:59:00.000Z',
    };
    await writeFile(join(root, 'host.json'), JSON.stringify(host));
    out.length = 0;
    await main(['status'], env);
    expect(out[0]).toContain('queue Held 42 min: Docker memory 0.8 GB free < 1 GB (2 Runs queued)');
    out.length = 0;
    await main(['status', '--json'], env);
    expect(JSON.parse(out[0] as string).host).toEqual(host);
  });

  it('status names the Held Tickets of the repo from host.json', async () => {
    const { env, out, root } = await setup();
    await writeFile(
      join(root, 'host.json'),
      JSON.stringify({
        version: 1,
        held: false,
        heldTickets: [
          { repoPath: env.cwd, ticketRef: 'github:me/app#5', blockers: ['jira:ABC-4'] },
        ],
        queued: 0,
        updatedAt: '2026-05-31T23:59:00.000Z',
      }),
    );
    await main(['status'], env);
    expect(out[0]).toContain('github:me/app#5 held by jira:ABC-4');
    out.length = 0;
    await main(['status', '--json'], env);
    expect(JSON.parse(out[0] as string).waitingOnBlockers).toEqual([
      { ticketRef: 'github:me/app#5', blockers: ['jira:ABC-4'] },
    ]);
  });

  it('tick writes host.json through the injected sysctl and docker, with Host Limits on by default', async () => {
    const { env, root } = await setup();
    await writeFile(
      join(root, 'config.json'),
      JSON.stringify({
        repos: [env.cwd],
        registryDir: join(root, 'runs'),
        logDir: join(root, 'logs'),
        hostStatePath: join(root, 'host.json'),
        automationsDir: join(root, 'automations'),
      }),
    );
    const calls: string[] = [];
    env.exec = async (cmd, args) => {
      calls.push(`${cmd} ${args[0]}`);
      if (cmd === 'docker' && args[0] === 'info') throw new Error('daemon down');
      return '';
    };
    await main(['tick'], env);
    const host = JSON.parse(await readFile(join(root, 'host.json'), 'utf8'));
    expect(host).toMatchObject({ held: true, reason: 'Docker is not reachable', queued: 1 });
    expect(calls).toContain('docker info');
    expect(calls).toContain('sysctl -n');
  });

  it('config defaults Host Limits on and accepts resources: false', async () => {
    const { loadFactoryConfig } = await import('../src/config/index.ts');
    const dir = await mkdtemp(join(tmpdir(), 'fractory-cfg-'));
    const path = join(dir, 'config.json');
    expect((await loadFactoryConfig(path)).resources).toEqual({
      maxLoadPerCore: 0.75,
      maxLoadAvgPerCore: 2,
      minHostMemoryFreeGb: 2,
      maxSwapOutMbPerSec: 20,
      minDockerMemoryFreeGb: 1,
      minDiskFreeGb: 20,
      maxLaunchesPerTick: 1,
      cpusPerRun: 4,
    });
    await writeFile(path, JSON.stringify({ resources: { cpusPerRun: 2 } }));
    expect((await loadFactoryConfig(path)).resources).toMatchObject({
      cpusPerRun: 2,
      maxLoadPerCore: 0.75,
    });
    await writeFile(path, JSON.stringify({ resources: false }));
    expect((await loadFactoryConfig(path)).resources).toBe(false);
    expect((await loadFactoryConfig(path)).hostStatePath).toMatch(/host\.json$/);
  });

  it('run queues a manual Run on the Ticket branch and runs lists it', async () => {
    const { env, out, registry } = await setup();
    expect(await main(['run', 'github:me/app#5'], env)).toBe(0);
    const [run] = await registry.list();
    expect(run).toMatchObject({
      id: 'manual-1',
      status: 'queued',
      trigger: { kind: 'manual' },
      branch: 'feat/5-add-thing-5',
    });
    out.length = 0;
    expect(await main(['runs'], env)).toBe(0);
    expect(out[0]).toContain('manual-1');
    expect(out[0]).toContain('queued');
    expect(out[0]).toContain('MODE');
    expect(out[0]).toContain('AGENTS');
    expect(out[0]).toMatch(/TICKET\s+TITLE\s+TRIGGER/);
  });

  it('runs shows the Ticket title cut to 40 characters, and - when missing', async () => {
    const { env, out, registry } = await setup();
    await main(['run', 'github:me/app#5'], env);
    const [run] = await registry.list();
    if (!run) throw new Error('no Run recorded');
    await registry.write({ ...run, ticketTitle: 'x'.repeat(50) });
    out.length = 0;
    await main(['runs'], env);
    expect(out[0]).toContain(`${'x'.repeat(39)}…`);
    expect(out[0]).not.toContain('x'.repeat(40));
    const { ticketTitle: _, ...bare } = run;
    await registry.write(bare);
    out.length = 0;
    await main(['runs'], env);
    expect(out[0]).toMatch(/github:me\/app#5\s+-\s+manual/);
  });

  describe('automations', () => {
    const automationRun = (
      store: AutomationStore,
      automationId: string,
      id: string,
      over = {},
    ) => ({
      version: 1 as const,
      id,
      automationId,
      firedFor: '2026-06-01T07:00:00.000Z',
      status: 'done' as const,
      startedAt: '2026-06-01T07:00:05.000Z',
      updatedAt: '2026-06-01T07:01:35.000Z',
      logPath: store.logPath(automationId, id),
      outputPath: store.outputPath(automationId, id),
      ...over,
    });

    it('lists Automation Runs newest first with their Automation, instant, status, duration and paths', async () => {
      const { root, env, out } = await setup();
      const store = new AutomationStore(join(root, 'automations'));
      await store.writeRun(automationRun(store, 'digest', 'digest-old'));
      await store.writeRun(
        automationRun(store, 'report', 'report-new', {
          firedFor: '2026-06-02T07:00:00.000Z',
          startedAt: '2026-06-02T07:00:00.000Z',
          updatedAt: '2026-06-02T07:00:00.000Z',
          status: 'running',
        }),
      );
      expect(await main(['automations'], env)).toBe(0);
      const lines = (out[0] as string).split('\n');
      expect(lines[0]).toMatch(/AUTOMATION\s+FIRED FOR\s+STATUS\s+DURATION\s+LOG\s+OUTPUT/);
      expect(lines[1]).toContain('report');
      expect(lines[1]).toContain('2026-06-02T07:00:00.000Z');
      expect(lines[1]).toMatch(/running\s+-\s/);
      expect(lines[1]).toContain(store.logPath('report', 'report-new'));
      expect(lines[2]).toContain('digest');
      expect(lines[2]).toMatch(/done\s+1m30s\s/);
      expect(lines[2]).toContain(store.outputPath('digest', 'digest-old'));
      expect(lines).toHaveLength(3);
    });

    it('prints the same information as JSON with --json', async () => {
      const { root, env, out } = await setup();
      const store = new AutomationStore(join(root, 'automations'));
      await store.writeRun(automationRun(store, 'digest', 'digest-old'));
      await store.writeRun(
        automationRun(store, 'digest', 'digest-new', {
          firedFor: '2026-06-02T07:00:00.000Z',
          status: 'queued',
        }),
      );
      expect(await main(['automations', '--json'], env)).toBe(0);
      expect(JSON.parse(out[0] as string)).toEqual([
        {
          id: 'digest-new',
          automationId: 'digest',
          firedFor: '2026-06-02T07:00:00.000Z',
          status: 'queued',
          startedAt: '2026-06-01T07:00:05.000Z',
          updatedAt: '2026-06-01T07:01:35.000Z',
          durationMs: null,
          logPath: store.logPath('digest', 'digest-new'),
          outputPath: store.outputPath('digest', 'digest-new'),
        },
        {
          id: 'digest-old',
          automationId: 'digest',
          firedFor: '2026-06-01T07:00:00.000Z',
          status: 'done',
          startedAt: '2026-06-01T07:00:05.000Z',
          updatedAt: '2026-06-01T07:01:35.000Z',
          durationMs: 90_000,
          logPath: store.logPath('digest', 'digest-old'),
          outputPath: store.outputPath('digest', 'digest-old'),
        },
      ]);
    });

    it('prints an empty list and succeeds when the records directory is absent', async () => {
      const { env, out } = await setup();
      expect(await main(['automations'], env)).toBe(0);
      expect(out).toEqual(['No Automation Runs.']);
      out.length = 0;
      expect(await main(['automations', '--json'], env)).toBe(0);
      expect(JSON.parse(out[0] as string)).toEqual([]);
    });

    it('prints an empty list when the records directory is empty', async () => {
      const { root, env, out } = await setup();
      await mkdir(join(root, 'automations', 'requests'), { recursive: true });
      expect(await main(['automations', '--json'], env)).toBe(0);
      expect(JSON.parse(out[0] as string)).toEqual([]);
      out.length = 0;
      expect(await main(['automations'], env)).toBe(0);
      expect(out).toEqual(['No Automation Runs.']);
    });

    it('leaves out a record this release cannot understand', async () => {
      const { root, env, out } = await setup();
      const store = new AutomationStore(join(root, 'automations'));
      await store.writeRun(automationRun(store, 'digest', 'digest-old'));
      await writeFile(
        join(root, 'automations', 'digest', 'future.json'),
        JSON.stringify({ version: 99, id: 'future' }),
      );
      await writeFile(join(root, 'automations', 'digest', 'broken.json'), '{ not json');
      expect(await main(['automations', '--json'], env)).toBe(0);
      expect(JSON.parse(out[0] as string).map((r: { id: string }) => r.id)).toEqual(['digest-old']);
    });

    it('appears in the help', async () => {
      const { env, out } = await setup();
      expect(await main(['help'], env)).toBe(0);
      expect(out[0]).toContain('automations [--json]');
    });
  });

  it('run takes the Ticket out of Ready so the tick does not queue a second Run', async () => {
    const { env, source } = await setup();
    expect(await main(['run', 'github:me/app#5'], env)).toBe(0);
    expect(source.statusCalls).toEqual([['github:me/app#5', 'in_progress']]);
  });

  it('run refuses a Ticket with an active Run, and accepts one whose last Run failed', async () => {
    const { env, registry } = await setup();
    await registry.write(makeRun({ id: 'old', ticketRef: 'github:me/app#5', status: 'running' }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(['run', 'github:me/app#5'], env)).toBe(1);
    expect(err.mock.calls.flat().join(' ')).toContain('Run old');
    err.mockRestore();
    expect(await registry.list()).toHaveLength(1);
    await registry.write(makeRun({ id: 'old', ticketRef: 'github:me/app#5', status: 'failed' }));
    expect(await main(['run', 'github:me/app#5'], env)).toBe(0);
    expect(await registry.list()).toHaveLength(2);
  });

  it('run rejects a Ticket no configured repo owns', async () => {
    const { env } = await setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(['run', 'github:other/thing#1'], env)).toBe(1);
    err.mockRestore();
  });

  it('tick runs end to end with injected deps', async () => {
    const { env, out, registry } = await setup();
    await main(['tick'], env);
    expect(JSON.parse(out[0] as string)).toMatchObject({
      locked: false,
      queued: ['manual-1'],
      launched: ['manual-1'],
    });
    expect((await registry.list())[0]?.ticketRef).toBe('github:me/app#5');
  });

  it('launchd install writes the plist and calls launchctl only through the injected function', async () => {
    const { env, root, launchctlCalls } = await setup();
    expect(await main(['launchd', 'install'], env)).toBe(0);
    const plist = await readFile(join(root, 'LaunchAgents', 'com.fractory.tick.plist'), 'utf8');
    expect(plist).toContain('<integer>180</integer>');
    expect(plist).toContain('/opt/tools');
    expect(plist).toContain('<string>tick</string>');
    expect(plist).not.toContain('{{');
    expect(launchctlCalls.at(-1)).toEqual([
      'bootstrap',
      'gui/501',
      join(root, 'LaunchAgents', 'com.fractory.tick.plist'),
    ]);

    expect(await main(['launchd', 'uninstall'], env)).toBe(0);
    await expect(stat(join(root, 'LaunchAgents', 'com.fractory.tick.plist'))).rejects.toThrow();
    expect(launchctlCalls.at(-1)?.[0]).toBe('bootout');
  });

  it('tickets create refuses Ready while the Ticket Gate is on', async () => {
    const { env, repo } = await setup();
    await writeFile(join(repo, 'body.md'), 'Do it');
    const spy = vi.fn(env.createTicket);
    env.createTicket = spy;
    const args = [
      'tickets',
      'create',
      '--title',
      'T',
      '--body-file',
      'body.md',
      '--status',
      'ready',
    ];
    expect(await main(args, env)).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('tickets create passes the repo mode and relations to the adapter', async () => {
    const { env, out, repo } = await setup();
    await writeFile(join(repo, 'body.md'), 'Do it');
    const spy = vi.fn(env.createTicket);
    env.createTicket = spy;
    expect(
      await main(
        [
          'tickets',
          'create',
          '--title',
          'T',
          '--body-file',
          'body.md',
          '--status',
          'backlog',
          '--blocked-by',
          'github:me/app#1',
        ],
        env,
      ),
    ).toBe(0);
    expect(spy).toHaveBeenCalledWith(
      { kind: 'github', repo: 'me/app' },
      { title: 'T', body: 'Do it', status: 'backlog', blockedBy: ['github:me/app#1'] },
      { mode: 'work' },
    );
    expect(JSON.parse(out[0] as string)).toMatchObject({ ref: 'github:me/app#99' });
  });

  it('prints help and fails on an unknown command', async () => {
    const { env, out } = await setup();
    expect(await main(['nope'], env)).toBe(1);
    expect(out[0]).toContain('Usage: fractory');
  });

  it.each(['help', '--help', '-h'])('prints help and succeeds on %s', async (spelling) => {
    const { env, out } = await setup();
    expect(await main([spelling], env)).toBe(0);
    expect(out[0]).toContain('Usage: fractory');
  });

  it('prints help and succeeds with no arguments', async () => {
    const { env, out } = await setup();
    expect(await main([], env)).toBe(0);
    expect(out[0]).toContain('Usage: fractory');
  });

  it('keeps unused fixtures honest', () => {
    expect(makeRun().id).toBe('r1');
  });
});

const A = 'github:me/app#1';
const B = 'github:me/app#2';
const C = 'github:me/app#3';

describe('fractory report', () => {
  const run = async (extra: string[] = []) => {
    const { env, out, root, registry } = await setup();
    const reg = registry;
    await reg.write(
      makeRun({
        id: 'r1',
        ticketRef: A,
        ticketTitle: 'Add the thing',
        prUrl: 'https://github.com/me/app/pull/11',
        prState: 'MERGED',
        result: { outcome: 'done', summary: 'Added it.' },
      }),
    );
    await reg.write(
      makeRun({
        id: 'r2',
        ticketRef: B,
        ticketTitle: 'Use the thing',
        branch: 'fractory/2-use',
        status: 'failed',
        result: { outcome: 'failed', summary: 'CI broke\nbadly.' },
        createdAt: '2026-05-31T10:00:00.000Z',
      }),
    );
    await reg.write(
      makeRun({
        id: 'r3',
        ticketRef: B,
        ticketTitle: 'Use the thing',
        branch: 'fractory/2-use',
        trigger: { kind: 'ci-failed', prNumber: 12, headSha: 'abc' },
        prUrl: 'https://github.com/me/app/pull/12',
        result: { outcome: 'done', summary: 'Fixed CI.' },
        createdAt: '2026-05-31T11:00:00.000Z',
      }),
    );
    await writeJson(join(dirname(join(root, 'host.json')), 'pull-requests', 'me__app.json'), {
      version: PULL_REQUEST_SNAPSHOT_VERSION,
      repo: 'me/app',
      takenAt: '2026-06-01T00:00:00.000Z',
      tickIntervalSeconds: 60,
      pullRequests: [
        {
          url: 'https://github.com/me/app/pull/12',
          number: 12,
          title: 'Use the thing',
          ownerIsAuthor: true,
          reviewRequested: false,
          headBranch: 'fractory/2-use',
          baseBranch: 'main',
          draft: false,
          mergeable: 'mergeable',
          checks: 'passing',
          failingChecks: [],
          unresolvedThreads: 0,
          outdatedThreads: 0,
          pendingDraftReview: false,
        },
      ],
    });
    env.exec = async (_cmd, args) => {
      const a = args.join(' ');
      if (a.includes('--grep=(#11)')) return 'deadbeef\n';
      if (a.includes('show --name-only')) return 'src/a.ts\ntests/a.test.ts\n';
      if (a.includes('main...fractory/2-use')) return 'src/b.ts\n';
      throw new Error('git unavailable');
    };
    const code = await main(['report', A, B, C, ...extra], env);
    return { code, text: out.join('\n') };
  };

  it('prints the Markdown for a three-Ticket stack (golden)', async () => {
    const { code, text } = await run();
    expect(code).toBe(0);
    const golden = await readFile(join(import.meta.dirname, 'fixtures/report-stack.md'), 'utf8');
    expect(`${text}\n`).toBe(golden);
  });

  it('prints the same data as JSON', async () => {
    const { text } = await run(['--json']);
    const data = JSON.parse(text);
    expect(data.map((t: { ref: string }) => t.ref)).toEqual([A, B, C]);
    expect(data[0].mergeCommit).toBe('deadbeef');
    expect(data[1].runs).toHaveLength(2);
    expect(data[2].runs).toEqual([]);
    expect(data[2].pullRequest).toBeUndefined();
  });

  describe('when the branch is gone', () => {
    const gone = async (facts: FakeGh['mergeFacts'], extra: string[] = []) => {
      const { env, out, registry } = await setup();
      await registry.write(
        makeRun({
          id: 'r1',
          ticketRef: A,
          prUrl: 'https://github.com/me/app/pull/11',
          prState: 'MERGED',
          result: { outcome: 'done', summary: 'Added it.' },
        }),
      );
      (env.gh as FakeGh).mergeFacts = facts;
      env.exec = async () => {
        throw new Error('git unavailable');
      };
      await main(['report', A, ...extra], env);
      return out.join('\n');
    };

    it('reads the merge commit and files from the pull request', async () => {
      const facts = { mergeCommit: 'cafe1234', files: ['src/x.ts'] };
      const text = await gone(facts);
      expect(text).toContain('Merge commit: cafe1234');
      expect(text).toContain('- src/x.ts');
      const [t] = JSON.parse(await gone(facts, ['--json']));
      expect(t.mergeCommit).toBe('cafe1234');
      expect(t.files).toEqual(['src/x.ts']);
    });

    it('says which sources failed when both do', async () => {
      const text = await gone(new Error('gh down'));
      expect(text).toContain('Merge commit: unknown (git and gh could not be read)');
      expect(text).toContain('- unknown (git and gh could not be read)');
    });
  });

  it('needs a Ticket ref', async () => {
    const { env } = await setup();
    expect(await main(['report'], env)).toBe(1);
  });
});
