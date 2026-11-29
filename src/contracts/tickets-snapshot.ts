import { z } from 'zod';
import { TicketRefSchema, TicketStatusSchema } from './ticket.ts';

/**
 * Tickets Snapshot: every Ticket a repository's source knows, at one moment. Written by every
 * tick, one file per managed repository, atomically, to `<FACTORY_HOME>/tickets/<name>.json`
 * (`<owner>__<name>` for GitHub, `jira__<projectKey>` for Jira; the `tickets` directory beside
 * `FactoryConfig.hostStatePath`). Fractory Manager reads it to group Tickets by topic (`parent`)
 * and to draw their stage (`status`); it never calls a tracker. Bump TICKETS_SNAPSHOT_VERSION on
 * any breaking change.
 *
 * `parent` is the ref the tracker gives, even when that Ticket is not in `tickets`: a reader shows
 * such a Ticket as ungrouped.
 *
 * A failed read of the source keeps the previous `tickets` and sets `readFailure`; it never writes
 * an empty list. A successful read clears `readFailure`.
 */
export const TICKETS_SNAPSHOT_VERSION = 1;

export const SnapshotTicketSchema = z.object({
  ref: TicketRefSchema,
  title: z.string(),
  status: TicketStatusSchema,
  parent: TicketRefSchema.optional(),
  blockedBy: z.array(TicketRefSchema),
  url: z.string().url(),
  updatedAt: z.string().datetime(),
});
export type SnapshotTicket = z.infer<typeof SnapshotTicketSchema>;

export const TicketsSnapshotSchema = z.object({
  version: z.literal(TICKETS_SNAPSHOT_VERSION),
  repoPath: z.string(),
  /** When `tickets` was last read from the source successfully. */
  updatedAt: z.string().datetime(),
  tickets: z.array(SnapshotTicketSchema),
  /** The most recent failed read, set only while it is newer than `updatedAt`. */
  readFailure: z.object({ at: z.string().datetime(), message: z.string() }).optional(),
});
export type TicketsSnapshot = z.infer<typeof TicketsSnapshotSchema>;
