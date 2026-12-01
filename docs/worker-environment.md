# The worker environment

A **worker** is the agent inside a Run: one Claude Code process, started by Sandcastle, working on
one Ticket. This document describes what that process can see — its filesystem, its environment,
its prompt — and how a repository tailors it with a Context Profile.

For the Run's lifecycle around the agent, see [runner.md](runner.md); for how a Flow sequences
agents, see [flows.md](flows.md).

## What a worker starts with

Every worker, in every repository, gets four things and only these four:

1. **Its worktree.** A git worktree on the Run's own branch, created by Sandcastle, mounted as the
   container's working directory. Whatever the repository commits is there, so a repository's own
   `AGENTS.md` and `CLAUDE.md` are loaded by Claude Code as usual. A `pre-push` hook refuses the
   base branch, so a worker cannot push over `main`.
2. **Its prompt.** Assembled by `buildPrompt` (`src/runner/prompt.ts`), described below.
3. **Its sandbox.** The Docker image the repository names in `sandboxImage`, with the CPU cap from
   `FactoryConfig.resources.cpusPerRun`. A repository that names no image runs the agent on the
   host.
4. **Its environment.** `BASE_AGENT_ENV` first, then anything the Flow passes, then the
   credentials for the Account the Mode selects — credentials last, so a Flow can never override
   which Account pays for the work.

Everything else is deliberately absent. The sandbox image carries no skills, no global
`~/.claude/CLAUDE.md`, and no MCP servers, and `BASE_AGENT_ENV` sets
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. A worker therefore has no memory: two Runs of one Ticket start
from the same context, and nothing a Run learns leaks into the owner's interactive sessions. A
worker that needs to know something is told, in a Rule or a skill, on purpose.

## The prompt, in order

`buildPrompt` joins these parts, in this order:

1. `rules/run-agent.md` — the base Rules every worker in every repository gets.
2. The Context Profile's rules files, in the profile's order, each under a
   `## Rules file: <path>` heading.
3. The Ticket: its ref, title, URL and body.
4. The stack section, when the Run is stacked on a blocker's branch.
5. The follow-up section, when the Run answers a CI failure, a review comment or an owner's
   Answer.
6. The rebase section, when a conflicting rebase was left in progress.
7. The output contract — what the host process needs back — always last, where nothing earlier can
   edit it away.

## Context Profiles

A **Context Profile** is a named set of skills and rules files, declared in a repository's
`.fractory.json` and mapped to a Flow. It is how a repository decides what its workers know.
Spec [0009](specs/0009-context-profiles.md) is the agreed design.

```json
{
  "contextProfiles": {
    "builder": { "skills": ["fractory"], "rules": ["docs/testing-guide.md"] }
  },
  "flowContext": { "build": "builder" }
}
```

`contextProfiles` names each profile; `skills` and `rules` both default to empty, so a profile may
give only one or the other. `flowContext` maps a Flow's name to a profile's name. A Flow with no
entry gets the base Rules and nothing more, which is what every repository did before profiles
existed — the fields are optional and change nothing by their absence.

Both fields are validated by `RepoConfigSchema` when the configuration is read. A skill name must
be kebab-case; a rules path must be relative, must stay inside the repository, and must end in
`.md`; and a `flowContext` entry naming a profile that is not declared is refused with the field
named. A typo is a configuration error, not a surprise at Run time.

### How a skill reaches the worker

Each skill the profile names is bind-mounted, read-only, at `~/.claude/skills/<name>` inside the
container, which is where Claude Code discovers personal skills. Nothing is copied and nothing is
staged: the host directory is the mount source. So a worker can read a skill and can never edit
one, and a profile change costs one commit rather than an image rebuild.

A skill is resolved from two places, in order:

1. `<repo>/.agents/skills/<name>` — the repository's own skill, which wins.
2. `<host skills dir>/<name>` — the owner's skills, `~/.claude/skills` by default, which is where
   `fractory install` puts the skills this repository ships.

Mounts are sorted and deduplicated by name, so one configuration always produces the same mounts.

### How a rules file reaches the worker

The profile's rules files are read from the Run's worktree, after it is created, and appended to
the prompt as described above. They are repository files, committed and reviewed like any other —
which is the point: a repository's testing guide can reach its workers without being copied into
Fractory's own `rules/run-agent.md`.

### When a profile cannot be honoured

A skill that resolves in neither place, a rules file missing from the worktree, or a `flowContext`
entry pointing at an undeclared profile ends the Run as `needs-human` with reason `needs-access`,
before any agent starts. The question names what was missing and where it was looked for.

This is deliberate. A worker running with half its context is worse than a Run that stops: the
Ticket comes back built the wrong way, which costs a review and a rebuild, instead of coming back
unbuilt with a one-line fix.

### Seeing what a repository gives its workers

`fractory status` prints one line for a repository whose Flow maps to a profile:

```
Context Profile: builder (1 skill, 0 rules files).
```

A repository with no profile prints nothing extra.

## Where this lives in the code

- `src/contracts/repo-config.ts` — `ContextProfileSchema`, the `contextProfiles` and `flowContext`
  fields, and the refinement that refuses an undeclared profile.
- `src/context/profile.ts` — `contextProfileFor`, `resolveSkills` and `ContextProfileError`. Pure
  functions over injected readers: no Docker, no real home directory.
- `src/runner/execute.ts` — resolves the profile, converts a `ContextProfileError` into the
  `needs-human` result, passes the mounts to the sandbox and the rules to `buildPrompt`.
- `src/runner/prompt.ts` — `buildPrompt` and `BASE_AGENT_ENV`.

## What a profile does not cover

- **Errands and Automation Runs.** `fractory errand` and Automations keep the untailored
  environment. They can take a profile later; nothing in the resolver depends on a Run.
- **MCP servers.** Giving a worker an MCP server means a credential crossing into the sandbox and
  a second contract to validate. Not in this design.
- **Memory.** See above: workers have none, by decision.
- **Per-Ticket context.** A Ticket cannot ask for a skill. The repository decides, in a file under
  review.
