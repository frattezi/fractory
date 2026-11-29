import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TICKETS_SNAPSHOT_VERSION,
  TicketsSnapshotSchema,
} from '../src/contracts/tickets-snapshot.ts';
import { tick } from '../src/trigger/tick.ts';
import { makeHarness, makeTicket } from './trigger-helpers.ts';

type H = Awaited<ReturnType<typeof makeHarness>>;
const file = (h: H) => join(dirname(h.factory.hostStatePath), 'tickets', 'me__app.json');
const read = async (h: H) =>
  TicketsSnapshotSchema.parse(JSON.parse(await readFile(file(h), 'utf8')));

describe('TicketsSnapshotSchema', () => {
  it('rejects another version', () => {
    expect(
      TicketsSnapshotSchema.safeParse({
        version: TICKETS_SNAPSHOT_VERSION + 1,
        repoPath: '/r',
        updatedAt: '2026-06-01T10:00:00.000Z',
        tickets: [],
      }).success,
    ).toBe(false);
  });
});

describe('tick records the Tickets Snapshot', () => {
  it('writes every Ticket, whatever its status, atomically', async () => {
    const h = await makeHarness();
    h.source.tickets.set('github:me/app#1', makeTicket(1, 'backlog'));
    h.source.tickets.set('github:me/app#2', makeTicket(2, 'done'));
    h.source.tickets.set('github:me/app#3', {
      ...makeTicket(3, 'ready'),
      parent: 'github:me/app#1',
      blockedBy: ['github:me/app#2'],
    });
    await tick(h.deps);
    const snap = await read(h);
    expect(snap).toMatchObject({ repoPath: '/repo/app', updatedAt: '2026-06-01T10:00:01.000Z' });
    expect(snap.readFailure).toBeUndefined();
    expect(snap.tickets.map((t) => [t.ref, t.status])).toEqual([
      ['github:me/app#1', 'backlog'],
      ['github:me/app#2', 'done'],
      ['github:me/app#3', 'ready'],
    ]);
    expect(snap.tickets[2]).toEqual({
      ref: 'github:me/app#3',
      title: 'Add thing 3',
      status: 'ready',
      parent: 'github:me/app#1',
      blockedBy: ['github:me/app#2'],
      url: 'https://github.com/me/app/issues/3',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect((await readdir(dirname(file(h)))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps a parent that is outside the snapshot', async () => {
    const h = await makeHarness();
    h.source.tickets.set('github:me/app#5', {
      ...makeTicket(5, 'backlog'),
      parent: 'github:me/other#99',
    });
    await tick(h.deps);
    expect((await read(h)).tickets[0]?.parent).toBe('github:me/other#99');
  });

  it('keeps the previous Tickets and records the failure when the read fails', async () => {
    const h = await makeHarness();
    h.source.tickets.set('github:me/app#1', makeTicket(1, 'backlog'));
    await tick(h.deps);
    h.setNow(new Date('2026-06-01T10:03:00.000Z'));
    h.source.listAllError = new Error('tracker down');
    const summary = await tick(h.deps);
    const snap = await read(h);
    expect(summary.errors).toBe(1);
    expect(snap.tickets).toHaveLength(1);
    expect(snap.updatedAt).toBe('2026-06-01T10:00:01.000Z');
    expect(snap.readFailure).toEqual({ at: '2026-06-01T10:03:01.000Z', message: 'tracker down' });
    h.source.listAllError = undefined;
    await tick(h.deps);
    expect((await read(h)).readFailure).toBeUndefined();
  });

  it('writes nothing when the first read fails', async () => {
    const h = await makeHarness();
    h.source.listAllError = new Error('tracker down');
    await tick(h.deps);
    await expect(readFile(file(h), 'utf8')).rejects.toThrow();
  });
});
