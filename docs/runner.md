# Run executor

`launchRun` (`src/runner/index.ts`) starts a queued Run as a detached host process
(`node --import tsx src/cli.ts run-exec <id>`) and records `pid` and `status: running` before it
returns. The host process calls `executeRun(runId, deps)` (`src/runner/execute.ts`).

## What a Run does

1. Reads the Ticket, `rules/run-agent.md` and, for follow-up Runs, the failing CI log
   (`gh run list --commit` + `gh run view --log-failed`), the review comment (`gh api`) or, for an
   `answer` Run, the owner's answer (`<runId>.answer.json`) and the answered Run's reason and
   question from the registry. The answer goes into the prompt as data, stated as the owner's
   binding decision; a part that cannot be read makes the prompt point at the Ticket's comments.
2. Creates the Run's worktree through Sandcastle (`createWorktree`, branch strategy `branch` on
   `record.branch`) from the Run's own base branch — `record.baseBranch` when it has one, the
   repository's `baseBranch` otherwise — and installs a `pre-push` hook that refuses `main`,
   `master` and that base branch, then chains to the repository's own `pre-push` hook. A Run that
   names no base of its own behaves exactly as one on the repository's base branch.
3. Loads the flow named by `.fractory.json` (`flow`, default `build`) from `flows/<name>.ts` and
   calls it with the worktree, the Docker sandbox and Mode-wired agents (see `docs/flows.md`). The
   flow decides how agents work and returns a `RunResult`.
4. Validates the result with `RunResultSchema`; a throw or an invalid value is `failed`. The
   `build` flow reads the last `<result>{...}</result>` block: missing or invalid is `failed`, no
   completion signal before the iterations ran out is `needs-human` / `budget-exhausted`. The Run
   record gets `mode`, `flow`, `agents` (e.g. `claude@work`) and `sessionId`.
5. On `done`: checks the branch has commits, (Work Mode) checks every commit message with
   `assertOutboundAllowed`, pushes, opens the PR against the Run's base branch or reuses the open
   one, moves the Ticket to `in_review`. Auto-merge refuses any PR whose base is not the
   repository's base branch, so a Run built on another Run's branch cannot land before it. `failed` and `needs-human` never push or open a PR.
6. Stopped for silence: Sandcastle stops an agent that prints nothing for `idleTimeoutSeconds`
   (`.fractory.json`, default 1800, at most 86400), which is what a long quiet command such as a
   test suite, a `-race` run or a container build looks like from outside. Fractory passes the
   repository's value to every `worktree.run`. Such a Run ends `failed` with `stoppedForSilence`
   on its record and a summary that says it was stopped rather than failed, names
   `idleTimeoutSeconds`, and lists what was not pushed: the branch's commits no remote has and the
   worktree's uncommitted files. Both stay where they are, and a Re-run continues on the branch.
   If the worktree cannot be read, the summary says so rather than claiming nothing was lost.
   Fractory sees only the agent's output stream, so it cannot tell a command still running from
   an agent that stopped: raise the setting for a repository whose commands are quiet for longer.
7. Failure Kind: a failed Run's record carries `failure.kind`, and `fractory runs` and
   `fractory status` show it. `publish`: a push or pull request failed. `restack`: a rebase could
   not finish. `timeout`: the idle timeout. `infra`: a host process died or could not start, or
   the Run could not get going. `flow`: the flow threw, could not be built or returned an invalid
   result. `agent`: the agent returned `failed`. Records written before it have no kind and show
   `-`.
   Recovery: in Personal Mode, when a Ticket's latest Run failed on `infra`, `publish`, `restack`
   or `timeout`, each tick starts one Recovery Run on the same branch (Trigger `recovery`, keyed
   `<ticketRef>:recovery:<runId>:<attempt>`). Its prompt carries the failure's kind, summary and
   the end of its log. `.fractory.json` `recovery: { "maxAttempts": n }` sets how many follow one
   failure (absent: 2; 0: none; ignored in Work Mode, which never recovers). The failed record's
   `failure.recovery` says `attempt`, `of` (the limit) and `spent`; once spent the Ticket waits for
   the owner. `agent` and `flow` failures never recover. Host Limits and blockers apply as to any
   Run.
7. `needs-human`: Personal Mode comments the question on the Ticket; Work Mode never posts it.
   The owner answers it in Fractory Manager (`A` on the Run's row), which writes
   `<registryDir>/<runId>.answer.json`. Until the next tick picks it up, `fractory status` lists
   the question as `(answered, waiting for the next tick)`.

## Answer Runs

`handleAnswers` in the tick (`src/trigger/tick.ts`) turns each answer file into a Run with the
`answer` Trigger (`{ kind: 'answer', runId }`), keyed `<ticketRef>:answer:<runId>`, on the Ticket's
branch. It skips, and logs why, an Answer whose key already has a Run, whose Run is not the
Ticket's latest or is not `needs-human`; it waits silently while a Run on the Ticket is queued or
running. Before queueing it posts the Answer on the Ticket (through `assertOutboundAllowed` in Work
Mode); a comment that cannot be posted is logged and the Run is queued anyway. Answer Runs launch
first, with Re-runs, before follow-ups and new Tickets. Fractory only reads answer files: Fractory
Manager is their only writer.

Structured output uses our own tag parsing rather than Sandcastle's `Output.object`, because
Sandcastle requires `maxIterations: 1` with it.

## Docker setup

Build the sandbox image once per repository (`sandcastle docker build-image`) and set its name in
`.fractory.json` as `sandboxImage`.

## Accounts and credentials

The account follows the Mode, with no override: Work Mode runs `claude@work`; Personal Mode runs
`claude@personal` and may run `opencode@personal`. OpenCode is refused in Work Mode.

Secrets live in the macOS Keychain and are read at run time with
`security find-generic-password -s <service> -w` (through an injectable exec). They are never
logged, never written to disk or the registry, and the host's own `CLAUDE_CODE_OAUTH_TOKEN` and
`ANTHROPIC_API_KEY` are ignored. Add the items once; you type the secret at the prompt:

```sh
# Claude subscriptions: run `claude setup-token` logged in to the right account, paste the token
security add-generic-password -s fractory.claude.work -a "$USER" -w
security add-generic-password -s fractory.claude.personal -a "$USER" -w
# OpenCode Go API key (Personal Mode only)
security add-generic-password -s fractory.opencode.personal -a "$USER" -w
```

| Profile | Keychain service | Env var in the sandbox |
| --- | --- | --- |
| `claude@work` | `fractory.claude.work` | `CLAUDE_CODE_OAUTH_TOKEN` |
| `claude@personal` | `fractory.claude.personal` | `CLAUDE_CODE_OAUTH_TOKEN` |
| `opencode@personal` | `fractory.opencode.personal` | `OPENCODE_API_KEY` |

A missing item ends the Run as `needs-human` / `needs-access` with the exact command above. Any
other Keychain failure (locked keychain) fails the Run: it proves nothing about the item.

The credential reaches the sandbox only as the agent provider's `env` (`claudeCode(model, { env })`).
Sandcastle merges env as `.sandcastle/.env` < sandbox provider env < agent provider env, so the
provider value wins for the same key. But a key defined only in `.sandcastle/.env` (for example
`ANTHROPIC_API_KEY` next to a Claude OAuth token) would still be forwarded, and an empty entry
falls back to the host's `process.env`. So `.sandcastle/.env` must not contain
`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `OPENCODE_API_KEY`: a Run whose repository has any
of them there fails before starting. `GH_TOKEN` and other keys are fine there. `gh` itself uses its
own authentication on the host; the sandbox does not receive it.

Open question, OpenCode: Sandcastle's own `opencode` init template documents `OPENCODE_API_KEY` as
the variable, and OpenCode's Go docs use `OPENCODE_API_KEY` as the key for its HTTP API; the docs
also store keys through `/connect` (its `auth.json`), and model ids look like
`opencode-go/<model>`. We have not run `opencode run` in a sandbox with only that variable, so
confirm it on the first Personal Mode OpenCode Run. If it is not picked up, the fallback is to
mount an `auth.json` through the Docker sandbox's `mounts`.

Models: `FRACTORY_MODEL` overrides the default Claude model (`claude-opus-5-5`);
`FRACTORY_OPENCODE_MODEL` the default OpenCode model (`opencode-go/kimi-k3`). Flows can pass their
own model to `ctx.agents.claude(model)` / `ctx.agents.opencode(model)`.

## Tests

`tests/runner-*.test.ts` inject Sandcastle, `git`, `gh` and the `TicketSource`; no Docker or
network. The `pre-push` script is exercised with a real `sh`.

## Pull Request Snapshot

Every tick records, for each managed Project whose ticket source is GitHub, a **Pull Request
Snapshot**: what the forge said about the Project's Followed Pull Requests (open pull requests the
gh-authenticated owner authored, or whose review was requested from the owner) at that moment.

- File: `<FACTORY_HOME>/pull-requests/<owner>__<name>.json`, one per Project, written atomically.
- Contract: `src/contracts/pull-request-snapshot.ts` (versioned). It carries `takenAt` and
  `tickIntervalSeconds` so a reader can tell a stale snapshot.
- Fractory Manager reads the file to draw its Pull Requests rail section; it never calls the forge.
- A failed fetch keeps the previous file and is logged; an empty list is written only when the
  forge answered with no pull requests.

## Tickets Snapshot

Every tick records, for each managed repository, a **Tickets Snapshot**: every Ticket the
repository's source knows (any status, so backlog and done count), with `ref`, `title`, `status`,
`parent`, `blockedBy`, `url` and `updatedAt`.

- File: `<FACTORY_HOME>/tickets/<owner>__<name>.json` (`jira__<projectKey>` for Jira), one per
  repository, written atomically. `fractory status --json` names it as `ticketsSnapshot`.
- Contract: `src/contracts/tickets-snapshot.ts` (versioned).
- Written from the same read of the source that queues Ready Tickets: no extra tracker call.
- `parent` is the ref the tracker gives even when that Ticket is outside the snapshot; a reader
  shows such Tickets as ungrouped.
- A failed read keeps the previous Tickets and sets `readFailure` (`at`, `message`); an empty list
  is written only when the source answered with no Tickets. `updatedAt` is the last good read.
- Fractory Manager reads the file; it never calls a tracker.

## Change report

`fractory report <ticketRef>... [--json]` prints, for the Tickets given, each Ticket, its Runs with
their Triggers and outcomes, its pull request (open, merged or closed) and merge commit, and the
files changed, as Markdown, or as JSON with `--json`. It reads Run records and the Pull Request
Snapshot, and calls git for the files; it calls no tracker and no forge. A Ticket with no Run, or
no pull request, is listed as such. A git read that fails is printed as `unknown`, not as none.
