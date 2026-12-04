import type { PullRequest } from '../contracts/pull-request-snapshot.ts';
import type { RunRecord } from '../contracts/run.ts';

/** What git said about one Ticket's branch. `undefined` means git could not be read, not "none". */
export interface GitFacts {
  mergeCommit?: string;
  files?: string[];
  /** Which sources failed, e.g. `git and gh`; set only for a field left unknown. */
  failed?: string;
}

export interface ReportInput {
  ticketRefs: string[];
  runs: RunRecord[];
  /** Open pull requests from the Pull Request Snapshot, any repository. */
  pullRequests: PullRequest[];
  git: (ticketRef: string, latest: RunRecord) => GitFacts;
}

export interface TicketReport {
  ref: string;
  title?: string;
  runs: {
    id: string;
    trigger: string;
    status: string;
    outcome: string;
    createdAt: string;
  }[];
  pullRequest?: { url: string; state: 'open' | 'merged' | 'closed' | 'unknown'; title?: string };
  mergeCommit?: string;
  files?: string[];
  failed?: string;
}

const outcomeOf = (run: RunRecord): string => {
  const r = run.result;
  if (!r) return run.status;
  if (r.outcome === 'needs-human') return `needs-human (${r.reason}): ${r.question}`;
  return `${r.outcome}: ${r.summary}`;
};

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Pure: Run records, the snapshot's pull requests and git facts in, one entry per Ticket out. */
export const buildReport = (input: ReportInput): TicketReport[] =>
  input.ticketRefs.map((ref) => {
    const runs = input.runs
      .filter((r) => r.ticketRef === ref)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const entry: TicketReport = {
      ref,
      runs: runs.map((r) => ({
        id: r.id,
        // A Trigger kind this reader does not know is printed as it is.
        trigger: r.trigger.kind,
        status: r.status,
        outcome: oneLine(outcomeOf(r)),
        createdAt: r.createdAt,
      })),
    };
    const latest = runs.at(-1);
    if (!latest) return entry;
    const title = [...runs].reverse().find((r) => r.ticketTitle)?.ticketTitle;
    if (title) entry.title = title;
    const prUrl = [...runs].reverse().find((r) => r.prUrl)?.prUrl;
    if (prUrl) {
      const open = input.pullRequests.find((p) => p.url === prUrl);
      const prState = [...runs].reverse().find((r) => r.prState)?.prState;
      entry.pullRequest = {
        url: prUrl,
        state: open ? 'open' : prState ? (prState.toLowerCase() as 'merged' | 'closed') : 'unknown',
        ...(open && { title: open.title }),
      };
    }
    const facts = input.git(ref, latest);
    if (facts.mergeCommit) entry.mergeCommit = facts.mergeCommit;
    if (facts.files) entry.files = facts.files;
    if (facts.failed) entry.failed = facts.failed;
    return entry;
  });

export const renderReportMarkdown = (tickets: TicketReport[]): string => {
  const out: string[] = ['# Change report', ''];
  for (const t of tickets) {
    out.push(`## ${t.ref}${t.title ? `: ${t.title}` : ''}`, '');
    out.push('Runs:');
    if (t.runs.length === 0) out.push('- none');
    for (const r of t.runs) out.push(`- ${r.id} (${r.trigger}): ${r.outcome}`);
    out.push('');
    out.push(
      t.pullRequest
        ? `Pull request: ${t.pullRequest.url} (${t.pullRequest.state})`
        : 'Pull request: none',
    );
    if (t.pullRequest?.state === 'merged') {
      out.push(
        `Merge commit: ${t.mergeCommit ?? `unknown (${t.failed ?? 'git'} could not be read)`}`,
      );
    }
    out.push('');
    if (t.runs.length > 0) {
      out.push('Files changed:');
      if (!t.files) out.push(`- unknown (${t.failed ?? 'git'} could not be read)`);
      else if (t.files.length === 0) out.push('- none');
      else for (const f of t.files) out.push(`- ${f}`);
      out.push('');
    }
  }
  return `${out.join('\n').trimEnd()}\n`;
};
