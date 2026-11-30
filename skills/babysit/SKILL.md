---
name: babysit
description: Drive a whole feature, across repositories, to main and verify it. Watch a Fractory repository's unfinished work through to merged. Use when the owner asks to babysit changes, to chase Runs or pull requests until they land, or to pick up Tickets whose Run failed or stopped for a human. Drives one Ticket at a time with `fractory babysit`.
license: MIT
---

# Babysitting: driving a feature to main

Babysitting drives a **feature** to main, not Runs: it follows every Ticket of the feature, in any
managed repository, until each has merged; answers the questions it can settle; escalates the rest;
and, once everything has merged, verifies the feature on the real product.

The factory starts Runs; it does not chase them. A Run that failed or stopped for a human is never
retried, and its Ticket is out of Ready, so nothing queues it again: the work sits there. A Ticket
built before the Ticket it depends on has merged fails on a base that is missing that change, and a
whole batch fails together.

Babysitting closes that loop. `fractory babysit` queues a Run where a Ticket has none, waits for the
Run to end, waits for the change to merge, and only then starts the next Ticket.

## Run the command, don't improvise the loop

```
fractory babysit [repoPath|spec.md]... [--ticket <ref>]... [--poll <seconds>] [--timeout-min <minutes>]
```

- A Spec path (`.md`): follows the Tickets that Spec mentions. Several repository paths and
  `--ticket` refs from different repositories may be mixed; they are ordered blockers first.
- A Ticket the stacking rules hold (a blocker has not finished) is never started by babysitting: it
  waits for the factory to start it.

- No `--ticket`: every unfinished Ticket in the repository, oldest Run first. Unfinished means its
  newest Run is queued, running, failed or needs-human, or is done with a pull request that has not
  merged. A Ticket with no Run at all is never started: babysitting chases work, it does not create
  it; nor is one the tracker already calls done, so a Ticket closed by hand or finished by work that
  landed another way is not re-queued for nothing.
- `--ticket` (repeatable): exactly these Tickets, **in the order given**. Order matters — give
  blockers before the Tickets that depend on them.
- It prints one line per state change and a summary, and exits non-zero when it stops or times out.
- While driving a Ticket it reads the Run registry only, and the tracker once per candidate when
  discovering Tickets. Pull request state comes from the tick, so the factory must be running
  (`fractory launchd install`), or nothing will ever merge.

In a Fractory Manager session, run it through the manager so your row shows 🍼 while it runs:

```
agent-manager mark babysit -- fractory babysit [repoPath] [--ticket <ref>]...
```

The mark lasts exactly as long as the command and passes its exit status through. The manager
drops a mark whose process is gone, so a killed wrapper leaves nothing behind and backgrounding
it is safe. Outside a managed session, or where `agent-manager` is not installed, run
`fractory babysit` bare.

Run it in the background and report what it prints. Never rebuild the loop out of `fractory runs`,
`sleep` and `gh` calls: the ordering, the adoption of an existing Run and the stop conditions are
code with tests, and a hand-rolled version gets them wrong.

## When it stops

It stops at the first Ticket that needs the owner, because the next Ticket would be built on a base
without this one's change. The summary names the Ticket, the Run and its question or failure.

- **needs-human**: yours first. Read the question against the Spec, the Ticket, the Assumed
  decisions and the code.
  - If those settle it, write the answer to a file and run
    `fractory answer <runId> --body-file <path>`. It writes `<runId>.answer.json` through the
    registry contract (and refuses a Run that is not needs-human); never edit the registry. The next
    tick starts a Run on the Ticket's branch with the answer. Then run `fractory babysit` again.
  - If it is a decision only the owner can make, put it to the owner — as an Agent Surface when you
    run in a Fractory Manager session — with the Run, the Ticket and your recommendation, and wait.
- **failed**: read the Run's log (`fractory runs` gives its path). A flake, a missing base or a host
  limit gets a re-run without asking (`fractory run <ticketRef>`, then babysit again). A failure on
  the Ticket's own terms goes to the owner with your diagnosis.
- **a pull request that cannot merge**: a pull request that was closed stops babysitting at once. A
  conflicting one does not: the tick queues a `conflict` follow-up Run that rebases the branch onto
  the base (the agent resolves conflicts), and babysitting adopts it like a CI follow-up. Only a
  conflict that Run already failed to clear on the current base SHA stops babysitting; the branch is
  then hands-off: the owner rebases it, or closes the pull request and lets a new Run rebuild the
  Ticket.
- **timed out**: check `fractory status` for a Held queue or a stuck tick before assuming the Ticket
  is at fault.

## When everything has merged

Rebuild whatever each repository's `rebuild` names (`fractory rebuild [repoPath...]`), then verify
the feature on the real product against its Spec's acceptance evidence. Do not report done before
that. Report the result, and open a Ticket for anything that does not hold.

## Rules that still apply

The `fractory` skill governs everything else: never commit to, push to or check out a branch
`fractory status` lists as hands-off, never edit the Run registry or kill a Run, and never pass a
Gate for the owner. Babysitting waits for merges; it does not merge. In Personal Mode the tick
merges a done Run's pull request by itself; in Work Mode a human reviews first, so babysitting a
Work Mode repository will wait at the PR Gate until that review happens — say so rather than
sitting silent.
