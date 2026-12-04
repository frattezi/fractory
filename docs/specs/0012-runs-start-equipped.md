# Spec 0012: Runs start equipped, a coder with memory, rules and skills

Status: accepted (2026-12-03). Vocabulary: [GLOSSARY.md](../../GLOSSARY.md).
Supersedes the "No memory in workers", "No MCP servers" and "No new skills" non-goals of
[Spec 0009](0009-context-profiles.md). Decision record: [ADR 0008](../adr/0008-runs-start-equipped.md).

## Goal

A Run's agent is under-equipped. A review of every managed repository on 2026-12-03 found:

- **No memory.** `rules/run-agent.md` and ADR 0004 say ai-memory captures Learned Facts inside
  Runs, but no sandbox image carries ai-memory, its hooks or its MCP server, and built-in
  auto-memory is off. A sandboxed Run neither recalls nor captures anything, so the gotchas and
  decisions the owner's interactive sessions accumulate never reach the agent that builds.
- **No owner rules.** The owner's global rules (`~/.agents/AGENTS.md`: how they test, how they
  want code shaped, No Token Architecture) never reach a Run. Only `rules/run-agent.md`, the
  repository's own `AGENTS.md` and the Ticket do. The Spec a Ticket points at is not given either.
- **No skills in six of nine repositories.** Only three declare a Context Profile, and
  Fractory's own profile mounts `fractory`, a skill for working *alongside* the factory, not for
  writing code. A repository's `.agents/skills/` is invisible to Claude Code without a profile.
- **Two classes of worker.** Two repositories have no `sandboxImage`, so their Runs run on the
  host with the owner's whole `~/.claude`: every skill, every hook and every MCP server,
  Gmail and Drive included, one of them a Work Mode repository.

The owner wants every Run, in Work and Personal Mode alike, to start as a **coder**: specialised
in writing code, holding the `ponytail` simplicity ladder as a reflex, with a good baseline of
memory and of the owner's rules, and with the tooling to look up more as it works. The same
equipment must be pluggable per agent call, so a Flow that runs several agents can give each the
context its step needs.

## Non-goals

- **No model change.** Coders stay on Sonnet (`RUN_CLAUDE_MODEL`).
- **No host MCP servers in Runs.** Gmail, Drive, Docs and the rest never reach a sandbox. The
  ai-memory server is the only MCP server a Run gets.
- **Not Automations or Errands.** Automation Runs and `fractory errand` keep today's context.
  Chores' Automations that need the owner's connectors are untouched.
- **No Learned Facts written by the agent on purpose.** The agent recalls; capture stays the
  hooks' job, as ADR 0004 says. The agent never calls a memory write tool.
- **No per-Ticket context.** The repository and the Flow decide what an agent gets.

## Solution

### The coder baseline

Fractory ships a built-in Context Profile named `coder`. Every Flow Run gets it unless its Flow
maps to a repository profile, and a repository profile extends it rather than replacing it: its
skills and rules are added to the baseline's. The baseline is the same in Work and Personal Mode.

The `coder` baseline gives the agent, in prompt order:

1. `rules/run-agent.md`, as today.
2. **Ponytail.** The body of Fractory's `ponytail` skill, inlined so the ladder is applied on
   every Run rather than only when the agent thinks to load it. The ladder lives once, in the
   skill; the "Simplicity" section of `rules/run-agent.md` becomes a pointer to it.
3. **Owner rules.** The owner's `~/.agents/AGENTS.md`, under a heading that says it governs
   interactive sessions too, and that `rules/run-agent.md` and the repository's `AGENTS.md` win
   where they conflict.
4. The repository profile's rules files, as Spec 0009 delivers them.
5. **Memory baseline.** The project's ai-memory briefing (`rules` and `slots` from
   `memory_briefing`) and the bodies of its newest `sessions/` pages, newest first, fetched on the
   host when the Run starts, capped in size and wrapped as untrusted historical data.
6. The Ticket, then **the Spec** it names under `## Spec`, read from the worktree.
7. Follow-up, stack, rebase and template sections, and the output contract last, as today.

It mounts read-only, as skills the agent can load when a step calls for them: `ponytail`,
`lean-build`, `surgical-patch`, `safe-refactor`, `investigate-first`, `verify-and-stop`, plus
every skill in the repository's own `.agents/skills/`.

### Memory inside the sandbox

A Run talks to the owner's ai-memory server on the host, reached from the container at
`host.docker.internal`:

- **Recall.** The ai-memory MCP server is configured for the agent over HTTP, read tools only,
  so it can query the project's history beyond the baseline as it works.
- **Capture.** ai-memory's Claude Code lifecycle hooks (POSIX `sh` and `curl`, no host binary)
  are mounted read-only and pointed at the host server, so a Run's session is captured into the
  repository's ai-memory project like any interactive session. A generated `.ai-memory.toml`
  mounted above the workspace names that project, so a Run is never filed under `workspace`.
- The server's auth token is read by Fractory on the host and passed in the agent's environment.
  It is never logged and never written into the worktree.

If ai-memory cannot be reached when the Run starts, the Run goes ahead without memory and its
log says so: a failed read proves nothing, and a coder without memory is still a coder.

### Pluggable per agent call

A Flow names the profile for an agent where it calls it. `ctx.equip(name?)` returns the sandbox
and the prompt builder for that profile, built on the `coder` baseline; with no name it returns
the Flow's mapped profile. `ctx.sandbox` and `ctx.buildPrompt` stay, equal to `ctx.equip()`, so
`flows/build.ts` and any existing Flow keep working unchanged.

### Every Flow Run is sandboxed

A Flow Run in a repository with no `sandboxImage` stops before the agent starts, as
`needs-human` / `needs-access`, asking for an image. `chores` and `modular-monolith` get theirs
(both already have a `.sandcastle/Dockerfile` and a built image).

## User stories

1. As the owner, I want every Run to start with the `coder` baseline, so that no repository's
   worker starts with nothing.
2. As the owner, I want the ponytail ladder in every Run's prompt, so that workers write the
   shortest change that works without having to choose to load a skill.
3. As the owner, I want my global rules in every Run's prompt, so that a worker tests, shapes
   code and decides the way I asked my interactive sessions to.
4. As the owner, I want the repository's rules and `rules/run-agent.md` to win over my global
   rules, so that a repository's conventions are never overridden by a general preference.
5. As the owner, I want the Spec a Ticket names given to the worker, so that it builds against
   the agreed intent, not only the Ticket's summary.
6. As the owner, I want the project's maintained memory pages in the prompt, so that a worker
   starts with the gotchas and decisions already learned.
7. As the owner, I want a worker to query ai-memory as it works, so that it can look up history
   the baseline did not include.
8. As the owner, I want a Run's session captured into the repository's ai-memory project, so that
   what a Run learns reaches the next Run and my own sessions.
9. As the owner, I want an unreachable ai-memory server to leave a note in the log rather than
   stop the Run, so that memory trouble never halts the factory.
10. As the owner, I want the coder skills mounted in every Run, so that a worker can load the
    process for a bug fix, a refactor or an investigation when the step calls for it.
11. As the owner, I want a repository's own `.agents/skills/` mounted without listing them, so
    that a skill a repository carries is never invisible to its own worker.
12. As the owner, I want a repository profile to add to the baseline, so that tailoring never
    means losing the baseline.
13. As a Flow author, I want to choose the profile for each agent I call, so that a reviewing
    step and a building step can know different things.
14. As the owner, I want all of this identical in Work and Personal Mode, so that a work
    repository's worker is as capable as a personal one.
15. As the owner, I want no Flow Run on the host, so that no worker sees my Gmail, Drive or any
    host MCP server.
16. As the owner, I want `fractory status` to show what a repository's workers are given, so
    that I can see the baseline, the profile and whether memory is reachable.

## Implementation decisions

- **Contracts.** `ContextProfileSchema` is unchanged in shape; the built-in `coder` profile is
  code, not configuration, and repository profiles are merged onto it (skills by name, rules in
  order, baseline first). A contract change, if any, lands in its own commit.
- **Ponytail** returns as `skills/ponytail/SKILL.md` in this repository, installed to the host
  by `fractory install` like every Fractory skill. Its Run version drops the persistence,
  intensity and output-style sections, which govern interactive chat, and the line that tests
  are optional: a repository's test rules always apply. The prompt builder reads it from
  Fractory's own checkout, like `rules/run-agent.md`.
- **Owner rules** are read from `~/.agents/AGENTS.md` through an injected reader. A missing file
  leaves the section out and logs it.
- **Memory baseline** is fetched through a small injected function over the `ai-memory call` CLI
  (which resolves the server, data dir and auth itself), with a fixed character cap and a stable order, so the same store gives the same
  prompt. Which project a repository maps to follows ai-memory's own routing (the repository's
  `.ai-memory.toml` `workspace`/`project`, else `<owner>-<repo>` from its `origin` in workspace
  `default`).
- **Sandbox wiring.** The MCP configuration (mounted at `~/.claude.json`, never under the workspace), hooks settings and `.ai-memory.toml` are generated
  per Run into the Run's own directory under `$FRACTORY_HOME` and mounted read-only; nothing is
  written into the worktree. The hooks directory mounts read-only from the host's ai-memory data
  directory. No sandbox image needs ai-memory installed.
- **`ctx.equip`** is added to `FlowContext`; profile resolution moves from `execute.ts` into
  the context module so a Flow can resolve more than one profile in a Run. Resolution errors keep
  Spec 0009's behaviour: `needs-human` / `needs-access` naming what is missing.
- **Sandbox requirement** is enforced when a Flow Run starts, not in the config schema, so a
  repository whose Automations run on the host keeps a valid config.
- `rules/run-agent.md`'s "Learned Facts" section is corrected to say what Runs actually have.
  ADR 0008 records the reversal of Spec 0009's memory non-goal.

## Testing decisions

External behaviour through the seams that exist, highest first:

- **`tests/runner-execute.test.ts`** with the faked `SandcastleAdapter`: a Run's prompt holds
  the baseline sections in order; the mounts include the coder skills, the repository's skills,
  the hooks and the generated configs; the agent env carries the memory token and the log does
  not; an unreachable memory server still starts the agent; a repository without `sandboxImage`
  ends `needs-human` / `needs-access` with no agent started.
- **`tests/prompt.test.ts`** for section order and the untrusted-data wrapping of memory.
- **`tests/context-profile.test.ts`** (or the existing profile tests) for merging a repository
  profile onto `coder` and for `ctx.equip` resolving a named profile.
- The memory fetcher, owner-rules reader and ai-memory HTTP are injected; no test reaches the
  network or a real home directory.

## Rollout

- `modular-monolith`'s `.fractory.json` is local to the machine (excluded from git), so the owner's
  session sets its `sandboxImage` directly.
- `chores` sets `sandboxImage` in its own Ticket.
- The sandbox requirement Ticket is blocked by `chores`' Ticket, so no Run is refused on the way.

## Open questions

- Whether the memory baseline cap (start at 12,000 characters) is right; tune from Run logs.
