import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TicketSourceConfig } from '../contracts/repo-config.ts';
import type { Ticket } from '../contracts/ticket.ts';
import {
  type SnapshotTicket,
  TICKETS_SNAPSHOT_VERSION,
  type TicketsSnapshot,
  TicketsSnapshotSchema,
} from '../contracts/tickets-snapshot.ts';

/** Where a repository's Tickets Snapshot lives, beside the host state file. */
export const ticketsSnapshotPath = (hostStatePath: string, source: TicketSourceConfig): string =>
  join(
    dirname(hostStatePath),
    'tickets',
    `${source.kind === 'github' ? source.repo.replace('/', '__') : `jira__${source.projectKey}`}.json`,
  );

/** Atomic write (tmp file + rename): Fractory Manager never sees a half-written file. */
export const writeTicketsSnapshot = async (
  path: string,
  snapshot: TicketsSnapshot,
): Promise<void> => {
  const valid = TicketsSnapshotSchema.parse(snapshot);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(valid, null, 2)}\n`);
  await rename(tmp, path);
};

/** `undefined` when there is no readable previous snapshot. */
export const readTicketsSnapshot = async (path: string): Promise<TicketsSnapshot | undefined> => {
  try {
    return TicketsSnapshotSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
};

export const toSnapshotTicket = (t: Ticket): SnapshotTicket => ({
  ref: t.ref,
  title: t.title,
  status: t.status,
  ...(t.parent && { parent: t.parent }),
  blockedBy: t.blockedBy,
  url: t.url,
  updatedAt: t.updatedAt,
});

/**
 * Record one read of the source. A read that worked replaces the Tickets; a failed one keeps the
 * previous Tickets and records why (nothing is written when there is no previous snapshot).
 */
export const recordTicketsSnapshot = async (input: {
  path: string;
  repoPath: string;
  now: Date;
  read: { tickets: Ticket[] } | { error: string };
}): Promise<void> => {
  const at = input.now.toISOString();
  if ('tickets' in input.read) {
    await writeTicketsSnapshot(input.path, {
      version: TICKETS_SNAPSHOT_VERSION,
      repoPath: input.repoPath,
      updatedAt: at,
      tickets: input.read.tickets.map(toSnapshotTicket),
    });
    return;
  }
  const previous = await readTicketsSnapshot(input.path);
  if (!previous) return;
  await writeTicketsSnapshot(input.path, {
    ...previous,
    readFailure: { at, message: input.read.error },
  });
};
