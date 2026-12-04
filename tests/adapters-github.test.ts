import { describe, expect, it, vi } from 'vitest';
import { createTicket, createTicketSource } from '../src/adapters/index.ts';
import type { ExecFn } from '../src/adapters/index.ts';
import { TicketNotFoundError } from '../src/contracts/ticket.ts';
import { OutboundPolicyError } from '../src/policy/outbound.ts';

const config = { kind: 'github', repo: 'acme/app' } as const;
const ref = 'github:acme/app#7' as const;

const issue = (over: Record<string, unknown> = {}) => ({
  number: 7,
  title: 'Add login',
  body: 'Details',
  url: 'https://github.com/acme/app/issues/7',
  state: 'OPEN',
  labels: [],
  updatedAt: '2026-01-02T03:04:05Z',
  ...over,
});

/** Records every gh call; `respond` answers by the first two args (`issue view`, `label create`...). */
const fakeExec = (respond: (args: string[]) => string | Error = () => '') => {
  const calls: string[][] = [];
  const exec: ExecFn = async (cmd, args) => {
    expect(cmd).toBe('gh');
    calls.push(args);
    const out = respond(args);
    if (out instanceof Error) throw out;
    return out;
  };
  return { exec, calls };
};

const sleep = vi.fn(async (_ms: number) => {});

describe('github adapter', () => {
  it('maps labels and state to ticket status', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ labels: [] }, 'backlog'],
      [{ labels: [{ name: 'fractory:ready' }] }, 'ready'],
      [{ labels: [{ name: 'fractory:in-progress' }] }, 'in_progress'],
      [{ labels: [{ name: 'fractory:in-review' }] }, 'in_review'],
      [{ state: 'CLOSED', labels: [{ name: 'fractory:in-review' }] }, 'done'],
    ];
    for (const [over, expected] of cases) {
      const { exec } = fakeExec(() => JSON.stringify(issue(over)));
      const ticket = await createTicketSource(config, { exec, sleep }).get(ref);
      expect(ticket.status).toBe(expected);
      expect(ticket.ref).toBe(ref);
    }
  });

  it('lists ready issues through gh issue list', async () => {
    const { exec, calls } = fakeExec(() =>
      JSON.stringify([issue({ labels: [{ name: 'fractory:ready' }], body: null })]),
    );
    const tickets = await createTicketSource(config, { exec, sleep }).listReady();
    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.body).toBe('');
    expect(calls[0]).toEqual(
      expect.arrayContaining(['issue', 'list', '--label', 'fractory:ready', '--json']),
    );
  });

  it('swaps labels in one edit and creates the labels once', async () => {
    const { exec, calls } = fakeExec((args) =>
      args[1] === 'view'
        ? JSON.stringify(issue({ labels: [{ name: 'fractory:ready' }, { name: 'bug' }] }))
        : '',
    );
    const source = createTicketSource(config, { exec, sleep });
    await source.setStatus(ref, 'in_progress');
    await source.setStatus(ref, 'in_progress');

    const creates = calls.filter((c) => c[0] === 'label' && c[1] === 'create');
    expect(creates).toHaveLength(3);
    expect(creates.every((c) => c.includes('--force'))).toBe(true);
    const edit = calls.find((c) => c[1] === 'edit');
    expect(edit).toEqual(
      expect.arrayContaining([
        '--add-label',
        'fractory:in-progress',
        '--remove-label',
        'fractory:ready',
      ]),
    );
    expect(edit?.join(' ')).not.toContain('bug');
  });

  it('closes the issue and strips fractory labels for done', async () => {
    const { exec, calls } = fakeExec((args) =>
      args[1] === 'view' ? JSON.stringify(issue({ labels: [{ name: 'fractory:in-review' }] })) : '',
    );
    await createTicketSource(config, { exec, sleep }).setStatus(ref, 'done');
    expect(calls.some((c) => c[1] === 'edit' && c.includes('--remove-label'))).toBe(true);
    expect(calls.some((c) => c[1] === 'close')).toBe(true);
  });

  it('reopens a closed issue moved back to ready', async () => {
    const { exec, calls } = fakeExec((args) =>
      args[1] === 'view' ? JSON.stringify(issue({ state: 'CLOSED' })) : '',
    );
    await createTicketSource(config, { exec, sleep }).setStatus(ref, 'ready');
    const order = calls.filter((c) => c[0] === 'issue').map((c) => c[1]);
    expect(order).toEqual(['view', 'reopen', 'edit']);
  });

  it('does nothing when the status is already set', async () => {
    const { exec, calls } = fakeExec((args) =>
      args[1] === 'view' ? JSON.stringify(issue({ labels: [{ name: 'fractory:ready' }] })) : '',
    );
    await createTicketSource(config, { exec, sleep }).setStatus(ref, 'ready');
    expect(calls.some((c) => c[1] === 'edit' || c[1] === 'close' || c[1] === 'reopen')).toBe(false);
  });

  it('retries rate-limited gh calls with backoff, then gives up after 4 attempts', async () => {
    const wait = vi.fn(async (_ms: number) => {});
    let n = 0;
    const flaky = fakeExec(() =>
      ++n < 3 ? new Error('gh: API rate limit exceeded') : JSON.stringify(issue()),
    );
    const ticket = await createTicketSource(config, { exec: flaky.exec, sleep: wait }).get(ref);
    expect(ticket.title).toBe('Add login');
    expect(wait.mock.calls.map((c) => c[0])).toEqual([500, 1000]);

    const dead = fakeExec(() => new Error('HTTP 502: Bad Gateway'));
    await expect(
      createTicketSource(config, { exec: dead.exec, sleep: wait }).get(ref),
    ).rejects.toThrow('502');
    expect(dead.calls).toHaveLength(4);
  });

  it('does not retry other gh failures', async () => {
    const { exec, calls } = fakeExec(() => new Error('HTTP 404: Not Found'));
    await expect(createTicketSource(config, { exec, sleep }).get(ref)).rejects.toThrow('404');
    expect(calls).toHaveLength(1);
  });

  it('says a Ticket does not exist only when gh cannot resolve the issue', async () => {
    const { exec } = fakeExec(
      () =>
        new Error(
          'gh issue view failed: GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)',
        ),
    );
    const error = await createTicketSource(config, { exec, sleep })
      .get(ref)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TicketNotFoundError);
    expect(error).toMatchObject({ ref });

    const offline = fakeExec(() => new Error('error connecting to api.github.com'));
    const other = await createTicketSource(config, { exec: offline.exec, sleep })
      .get(ref)
      .catch((e: unknown) => e);
    expect(other).not.toBeInstanceOf(TicketNotFoundError);
  });

  it('rejects invalid gh responses', async () => {
    const bad = [
      JSON.stringify({ number: 7 }),
      'not json',
      JSON.stringify(issue({ updatedAt: 'yesterday' })),
    ];
    for (const out of bad) {
      const { exec } = fakeExec(() => out);
      await expect(createTicketSource(config, { exec, sleep }).get(ref)).rejects.toThrow();
    }
  });

  it('rejects refs from another repo or tracker', async () => {
    const { exec } = fakeExec();
    const source = createTicketSource(config, { exec, sleep });
    await expect(source.get('github:other/app#7')).rejects.toThrow('other/app');
    await expect(source.get('jira:ABC-1')).rejects.toThrow('Not a GitHub');
  });

  it('accepts a ref under the name the repository had before a rename', async () => {
    const { exec, calls } = fakeExec((args) => {
      if (args[0] === 'api') return args[1] === 'repos/acme/old-app' ? 'acme/app\n' : 'other/app\n';
      return JSON.stringify(issue({ state: 'CLOSED' }));
    });
    const source = createTicketSource(config, { exec, sleep });
    const ticket = await source.get('github:acme/old-app#7');
    expect(ticket).toMatchObject({ ref, status: 'done' });
    await source.get('github:acme/old-app#7');
    expect(calls.filter((c) => c[0] === 'api')).toEqual([
      ['api', 'repos/acme/old-app', '--jq', '.full_name'],
    ]);
    await expect(source.get('github:acme/other#7')).rejects.toThrow('belongs to acme/other');
  });

  it('rejects a ref from another repo when GitHub cannot be asked', async () => {
    const { exec } = fakeExec((args) => (args[0] === 'api' ? new Error('offline') : ''));
    await expect(createTicketSource(config, { exec, sleep }).get('github:x/y#1')).rejects.toThrow(
      'belongs to x/y',
    );
  });

  it('matches its own repository whatever the case', async () => {
    const { exec, calls } = fakeExec(() => JSON.stringify(issue()));
    await createTicketSource(config, { exec, sleep }).get('github:Acme/App#7');
    expect(calls.some((c) => c[0] === 'api')).toBe(false);
  });

  describe('outbound policy', () => {
    it('blocks Work Mode comments that mention the AI setup, before calling gh', async () => {
      const { exec, calls } = fakeExec();
      const source = createTicketSource(config, { exec, sleep, mode: 'work' });
      await expect(source.comment(ref, 'Done by Claude')).rejects.toBeInstanceOf(
        OutboundPolicyError,
      );
      expect(calls).toHaveLength(0);
      await source.comment(ref, 'Fixed in #12');
      expect(calls[0]).toEqual(
        expect.arrayContaining(['issue', 'comment', '7', '--body', 'Fixed in #12']),
      );
    });

    it('allows the same text in Personal Mode', async () => {
      const { exec, calls } = fakeExec();
      await createTicketSource(config, { exec, sleep, mode: 'personal' }).comment(
        ref,
        'Done by Claude',
      );
      expect(calls).toHaveLength(1);
    });
  });

  describe('createTicket', () => {
    it('writes a Relations section with full refs that reads back as the same relations', async () => {
      let written = '';
      const { exec, calls } = fakeExec((args) => {
        if (args[1] === 'create') {
          written = args[args.indexOf('--body') + 1] ?? '';
          return 'https://github.com/acme/app/issues/7';
        }
        return args[1] === 'view' ? JSON.stringify(issue({ body: written })) : '';
      });
      const input = {
        title: 'T',
        body: 'B',
        status: 'backlog',
        parent: 'github:acme/app#1',
        blockedBy: ['github:acme/app#2', 'github:other/lib#3', 'jira:ABC-4'],
      } as const;
      const created = await createTicket(
        config,
        { ...input, blockedBy: [...input.blockedBy] },
        { exec, sleep },
      );
      const create = calls.find((c) => c[1] === 'create') ?? [];
      expect(create[create.indexOf('--body') + 1]).toBe(
        'B\n\n## Relations\n\nBlocked by: github:acme/app#2\nBlocked by: github:other/lib#3\nBlocked by: jira:ABC-4\nParent: github:acme/app#1',
      );

      const ticket = await createTicketSource(config, { exec, sleep }).get(created.ref);
      expect(ticket).toMatchObject({
        blockedBy: input.blockedBy,
        parent: input.parent,
        relationErrors: [],
      });
    });

    it('reads blockers from the older prose form against its own repository', async () => {
      const body = 'B\n\nParent: #1\nBlocked by #2\nBlocked by other/lib#3';
      const { exec } = fakeExec(() => JSON.stringify([issue({ body })]));
      const [ticket] = await createTicketSource(config, { exec, sleep }).listReady();
      expect(ticket).toMatchObject({
        blockedBy: ['github:acme/app#2', 'github:other/lib#3'],
        parent: 'github:acme/app#1',
        relationErrors: [],
      });
    });

    it('reads no blockers without a Relations section and reports a malformed ref', async () => {
      const plain = fakeExec(() => JSON.stringify(issue({ body: null })));
      const none = await createTicketSource(config, { exec: plain.exec, sleep }).get(ref);
      expect(none.blockedBy).toEqual([]);
      expect(none.parent).toBeUndefined();
      expect(none.relationErrors).toEqual([]);

      const body = 'B\n\n## Relations\n\nBlocked by: github:acme/app#2, acme-app-3';
      const bad = fakeExec(() => JSON.stringify(issue({ body })));
      const ticket = await createTicketSource(config, { exec: bad.exec, sleep }).get(ref);
      expect(ticket.blockedBy).toEqual(['github:acme/app#2']);
      expect(ticket.relationErrors).toEqual(['Blocked by: "acme-app-3" is not a Ticket ref']);
    });

    it('checks relation lines against the outbound policy too', async () => {
      const { exec, calls } = fakeExec();
      await expect(
        createTicket(
          config,
          { title: 'T', body: 'B', status: 'backlog', blockedBy: ['github:fractory/x#1'] },
          { exec, sleep, mode: 'work' },
        ),
      ).rejects.toThrow(OutboundPolicyError);
      expect(calls).toHaveLength(0);
    });

    it('creates a ready issue and returns it', async () => {
      const { exec, calls } = fakeExec((args) => {
        if (args[1] === 'create') return 'https://github.com/acme/app/issues/7\n';
        if (args[1] === 'view')
          return JSON.stringify(issue({ labels: [{ name: 'fractory:ready' }] }));
        return '';
      });
      const ticket = await createTicket(
        config,
        { title: 'T', body: 'B', status: 'ready' },
        { exec, sleep },
      );
      expect(ticket).toEqual({ ref, url: 'https://github.com/acme/app/issues/7' });
      const create = calls.find((c) => c[0] === 'issue' && c[1] === 'create');
      expect(create).toEqual(
        expect.arrayContaining(['--title', 'T', '--body', 'B', '--label', 'fractory:ready']),
      );
      expect(calls.some((c) => c[0] === 'label')).toBe(true);
    });

    it('applies no label when not ready', async () => {
      const { exec, calls } = fakeExec((args) =>
        args[1] === 'create' ? 'https://github.com/acme/app/issues/7' : JSON.stringify(issue()),
      );
      await createTicket(config, { title: 'T', body: 'B', status: 'backlog' }, { exec, sleep });
      expect(calls.find((c) => c[1] === 'create')).not.toContain('--label');
    });

    it('applies the outbound policy to title and body', async () => {
      const { exec, calls } = fakeExec();
      const options = { exec, sleep, mode: 'work' } as const;
      await expect(
        createTicket(config, { title: 'Ask Claude', body: 'x', status: 'backlog' }, options),
      ).rejects.toThrow(OutboundPolicyError);
      await expect(
        createTicket(config, { title: 'x', body: 'Generated with AI', status: 'backlog' }, options),
      ).rejects.toThrow(OutboundPolicyError);
      expect(calls).toHaveLength(0);
    });
  });
});
