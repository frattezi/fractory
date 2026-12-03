import { join } from 'node:path';
import type { FactoryConfig } from '../contracts/factory-config.ts';
import type { Conventions, Mode } from '../contracts/repo-config.ts';
import { RUN_RECORD_VERSION, type RunRecord, type Trigger, runKey } from '../contracts/run.ts';
import type { TicketRef, TicketSource } from '../contracts/ticket.ts';
import { assertOutboundAllowed } from '../policy/outbound.ts';
import type { RunRegistry } from '../registry/registry.ts';

export const slugify = (text: string, maxLength = 40): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');

/** `github:o/n#12` -> `12`, `jira:ABC-12` -> `abc-12`. */
const refSlug = (ref: TicketRef): string =>
  ref.startsWith('jira:') ? slugify(ref.slice(5)) : ref.slice(ref.lastIndexOf('#') + 1);

export { byTicketOrder } from '../policy/dependencies.ts';

/** `github:o/n#12` -> `12`, `jira:ABC-12` -> `ABC-12`. */
export const ticketKey = (ref: TicketRef): string =>
  ref.startsWith('jira:') ? ref.slice(5) : ref.slice(ref.lastIndexOf('#') + 1);

export const MAX_BRANCH_LENGTH = 60;

/** The one renderer for `titlePattern` and `branchPattern`: a placeholder means the same in both. */
export const renderPattern = (
  pattern: string,
  values: { key: string; title: string; slug: string },
): string =>
  pattern.replace(/\{(key|title|slug)\}/g, (_, name: 'key' | 'title' | 'slug') => values[name]);

/** The slug cut at a separator so a branch never ends mid-word; empty if no word fits. */
const cutSlug = (slug: string, maxLength: number): string => {
  if (slug.length <= maxLength) return slug;
  if (maxLength > 0 && slug[maxLength] === '-') return slug.slice(0, maxLength);
  const at = slug.lastIndexOf('-', maxLength);
  return at > 0 ? slug.slice(0, at) : '';
};

/** A Run's pull request title: the declared pattern, else the Ticket's title. */
export const pullRequestTitleFor = (
  ref: TicketRef,
  title: string,
  conventions: Conventions | undefined,
): string =>
  conventions?.titlePattern
    ? renderPattern(conventions.titlePattern, { key: ticketKey(ref), title, slug: slugify(title) })
    : title;

/** A branch from a declared pattern; `withTitle: false` leaves the title and slug parts out. */
const patternBranch = (
  pattern: string,
  ref: TicketRef,
  title: string,
  withTitle: boolean,
): string => {
  const key = ticketKey(ref);
  const bare = renderPattern(pattern, { key, title: '', slug: '' });
  const uses = pattern.match(/\{(?:title|slug)\}/g)?.length ?? 0;
  const slug = withTitle
    ? cutSlug(
        slugify(title, 200),
        Math.floor((MAX_BRANCH_LENGTH - bare.length) / Math.max(uses, 1)),
      )
    : '';
  return renderPattern(pattern, { key, title: slug, slug }).replace(/[^A-Za-z0-9]+$/, '');
};

/**
 * Branch for a new Run. Work Mode branches are shared names, so they carry no `fractory` prefix and
 * pass the outbound policy; the title part is dropped if it would trip the policy. A declared
 * `branchPattern` replaces the default shape.
 */
export const branchFor = (
  ref: TicketRef,
  title: string,
  mode: Mode,
  conventions?: Conventions,
): string => {
  const prefix = mode === 'work' ? 'feat' : 'fractory';
  const titleSlug = slugify(title);
  const pattern = conventions?.branchPattern;
  const candidates = pattern
    ? [patternBranch(pattern, ref, title, true), patternBranch(pattern, ref, title, false)]
    : [
        titleSlug ? `${prefix}/${refSlug(ref)}-${titleSlug}` : '',
        `${prefix}/${refSlug(ref)}`,
      ].filter(Boolean);
  let lastError: unknown;
  for (const branch of candidates) {
    try {
      assertOutboundAllowed(branch, mode);
      return branch;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

/** The Ticket's blockers and title as the tracker reports them now; a failed read proves nothing, so none. */
export const readTicketFacts = async (
  source: Pick<TicketSource, 'get'>,
  ref: TicketRef,
): Promise<{ blockedBy: TicketRef[]; ticketTitle?: string }> => {
  const ticket = await source.get(ref).catch(() => undefined);
  return { blockedBy: ticket?.blockedBy ?? [], ...(ticket && { ticketTitle: ticket.title }) };
};

export interface QueueInput {
  ticketRef: TicketRef;
  repoPath: string;
  trigger: Trigger;
  branch: string;
  /** Branch the Run is built on when it is not the repository's base branch (a stacked Run). */
  baseBranch?: string | undefined;
  /** Tip sha of `baseBranch` the Run is built on, when it was read. */
  baseSha?: string | undefined;
  /** Snapshot of the repo's Mode and flow, recorded so readers need no config. */
  mode?: Mode | undefined;
  flow?: string | undefined;
  /** The Ticket's blockers when queued; empty or absent records none. */
  blockedBy?: readonly TicketRef[] | undefined;
  /** The Ticket's title as the tracker has it; absent for Automation Runs or an unread Ticket. */
  ticketTitle?: string | undefined;
  /** Overrides the key derived from the Trigger (Re-runs need a deterministic manual key). */
  key?: string | undefined;
}

export interface QueueDeps {
  registry: RunRegistry;
  factory: Pick<FactoryConfig, 'logDir'>;
  now: () => Date;
  newId: () => string;
}

/** Writes a `queued` Run. Idempotent on the key: an existing Run with it is returned untouched. */
export const queueRun = async (
  deps: QueueDeps,
  input: QueueInput,
): Promise<{ record: RunRecord; created: boolean }> => {
  const key = input.key ?? runKey(input.ticketRef, input.trigger);
  const existing = (await deps.registry.list()).find((r) => r.key === key);
  if (existing) return { record: existing, created: false };
  const id = deps.newId();
  const stamp = deps.now().toISOString();
  const record: RunRecord = {
    version: RUN_RECORD_VERSION,
    id,
    key,
    ticketRef: input.ticketRef,
    repoPath: input.repoPath,
    trigger: input.trigger,
    status: 'queued',
    branch: input.branch,
    ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
    ...(input.blockedBy?.length ? { blockedBy: [...input.blockedBy] } : {}),
    ...(input.ticketTitle === undefined ? {} : { ticketTitle: input.ticketTitle }),
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(input.flow === undefined ? {} : { flow: input.flow }),
    logPath: join(deps.factory.logDir, `${id}.log`),
    createdAt: stamp,
    updatedAt: stamp,
  };
  await deps.registry.write(record);
  return { record, created: true };
};
