# Spec 0011: A quiet factory

Status: accepted (2026-12-03). Vocabulary: [GLOSSARY.md](../../GLOSSARY.md).

## Goal

The owner runs many agents at once and wants to be called for decisions: an ambiguous Spec, an
architecture or interface check, a destructive step. Today the factory also calls them for
chores. On 2026-12-03 the registry held 68 failed and 19 needs-human Runs. Only two of them were
real: 31 failures were a push that did not go through, 9 a sandbox timeout, 7 a Restack that
could not rebase, and 16 of the 19 questions were `needs-access`, not a question about the work.
A failed Run stops its Ticket until the owner asks for a Re-run, so every one of those lands on
one person.

In Personal Mode the factory should recover from its own failures before it asks, say what a
running Run is doing, say what a failed Run failed on, stop reporting Runs whose Ticket is
already done, and end a feature with a written account of what changed.

## Non-goals

- **Work Mode behaviour.** A failed Run in a Work Mode repository stops as it does today. The
  new fields are written in both Modes; Recovery Runs start only in Personal Mode.
- **External Triggers.** Starting Runs from events outside the tracker is its own Goal.
- **Guessing at questions.** `ambiguous-spec` and `destructive-op` still stop for the owner.
  Nothing here answers a question on the owner's behalf.
- **An acknowledge command.** With finished Tickets excluded and failures recovered, the
  remaining stopped Runs are ones the owner acts on. The manager's solved mark stays as it is.
- **Publishing the change report.** Fractory writes the report as a file. Publishing it as a
  page is the babysit skill's step, because it needs a tool Fractory does not have.

## Solution

**Activity.** While a Run is running, its record names the step it is on. Fractory sets the
steps it owns itself (preparing the worktree, publishing, restacking); a flow reports its own
through the flow context, and may declare its ordered list of steps up front so a reader can
draw how far along the Run is. A flow that reports nothing still gets Fractory's own steps.

**Failure kind.** A failed Run's record says what it failed on, as one of a closed set. Fractory
sets it at each place it writes a failure, so no reader has to match the summary's text.

**Recovery Run.** In Personal Mode, when a Ticket's latest Run failed on a recoverable kind, the
tick starts a Recovery Run on the same branch. Its prompt carries the failure's kind, its summary
and the end of its log, and asks the agent to fix the cause and finish the work. At most two
Recovery Runs follow one original failure. When the second also fails, the Ticket stops for the
owner exactly as a failure does today, and its record says the recoveries are spent.

**Finished Tickets.** A stopped Run whose Ticket is done in its ticket source needs nobody.
Doctor reports it as informational, and Babysitting treats that Ticket as finished.

**needs-access.** A Run that stops because Fractory itself could not load something (a review
comment, a CI log) is a failure of kind `infra`, which recovers, not a question for the owner.
`needs-access` remains for what only the owner can grant: a missing Keychain item, an undeclared
Context Profile.

**Change report.** `fractory report <ticket>…` prints, for the Tickets of a feature, each
Ticket, its Runs with their Triggers and outcomes, its pull request and merge commit, and the
files changed. Babysitting ends by writing it.

## User stories

1. As the owner, I want a running Run to say which step it is on, so that "running" tells me
   whether it is coding, testing, reviewing or publishing.
2. As the owner, I want a failed Run to say what it failed on, so that I can tell a push that
   did not go through from a change the agent could not make.
3. As the owner of a Personal Mode repository, I want a push, Restack, timeout or infrastructure
   failure recovered without me, so that I am not called for chores an agent can do.
4. As the owner, I want a failure that survived two recoveries to reach me with all three
   summaries, so that I start from what was already tried.
5. As the owner, I want a recovery never to run in a Work Mode repository, so that my work flow
   stays as I set it.
6. As the owner, I want Doctor to stop listing stopped Runs whose Ticket is done, so that its
   needs-owner Findings are things I can act on.
7. As the owner, I want a Run that could not load its own follow-up material to recover, so that
   I am not asked a question that is really a failed fetch.
8. As someone babysitting a feature, I want Babysitting to wait through a recovery instead of
   stopping at the first failure, so that a recovered Ticket still reaches merged.
9. As the owner, I want one command that lists everything a feature changed, so that every
   feature ends with the same account.
10. As a flow author, I want to report a step with one call, so that my flow's stages show up
    without my writing to the registry.
11. As a reader of Run records, I want every new field optional, so that records written before
    this change still parse.

## Implementation decisions

**Run record, still version 1, every field optional:**

```ts
activity: { name: string; since: datetime; step?: number; steps?: string[] }
failure:  { kind: 'infra' | 'publish' | 'restack' | 'timeout' | 'flow' | 'agent';
            recovery?: { attempt: number; of: number; spent: boolean } }
```

- `activity.name` is free text chosen by whoever reports it. `steps` is the declared ordered
  list when the flow gave one, and `step` the zero-based index of `name` in it.
- `activity` is cleared when the Run ends.
- `failure.kind`: `publish` for a push or pull request that failed, `restack` for a rebase that
  could not finish, `timeout` for the idle timeout and the sandbox limit, `infra` for a host
  process that died, a sandbox that would not start or follow-up material that could not be
  loaded, `flow` for a flow that threw or could not be built, `agent` for a result the agent
  returned as failed.
- `recovery` is set on a failed Run that is itself a Recovery Run, and on the original once its
  recoveries are spent.

**Trigger.** A new kind, `{ kind: 'recovery', runId, attempt }`, keyed
`<ticketRef>:recovery:<runId>:<attempt>`. Readers that switch on the kind must tolerate one they
do not know.

**Which kinds recover.** `infra`, `publish`, `restack`, `timeout`. `agent` and `flow` do not: the
agent already said it could not do the work, and a broken flow fails the same way again.

**Repository rule.** `recovery: { maxAttempts: number }` in `.fractory.json`, optional. Absent
means 2 in Personal Mode. It is ignored in Work Mode. Zero turns recovery off.

**Flow context.** `ctx.activity(name)` and an optional `steps` export on a flow module. The
built-in `build` flow declares and reports its steps.

**Doctor and Babysitting** read the Ticket's status from the Tickets Snapshot. No new field
carries a Ticket's state: the snapshot already lists every Ticket with its status, and the
manager already reads it.

**Babysitting** treats a failed Run with a recoverable kind and unspent recoveries as still in
flight.

**Change report.** A pure function from Run records and the pull request snapshot to Markdown,
behind `fractory report`, with `--json`.

## Testing decisions

One seam: the tick and the runner driven with fake adapters and a fake clock, as the existing
trigger and execute tests do. A test asserts on the Run records written and the Runs started,
never on internals.

- A failure at each write site carries the expected kind.
- A recoverable failure in Personal Mode starts one Recovery Run per tick until two are spent,
  and none in Work Mode.
- A record without the new fields parses; a record with an unknown Trigger kind is skipped by
  nothing that worked before.
- Doctor and Babysitting with a done Ticket in the snapshot.
- The report's Markdown for a three-Ticket stack, as a golden file.

## Open questions

- Whether a Recovery Run should use a different Agent Profile than the Run it recovers.
