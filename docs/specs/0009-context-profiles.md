# Spec 0009: Context Profiles, tailoring what a worker knows

Status: accepted (2026-12-01). Vocabulary: [GLOSSARY.md](../../GLOSSARY.md).

## Goal

A Run's agent starts with almost nothing. It gets the worktree, the text of
`rules/run-agent.md`, its Ticket and the output contract — and that is all. The skills the
owner writes and installs with `fractory install` land in `~/.claude/skills` on the host,
where only interactive sessions can reach them; inside the sandbox there is no
`~/.claude/skills` directory at all. So knowledge the owner has already written down, and
already trusts, cannot be given to the agent that needs it most.

The owner wants each worker to start with exactly the context its work needs, and nothing
else. A **Context Profile** is that named set: the skills a worker may load, and the extra
rules files appended to its prompt. A repository declares its profiles in `.fractory.json`
and maps one to each Flow, so what a worker knows is committed, reviewable in a pull
request, and different for a Flow that builds than for a Flow that reviews. A worker is
given a subset on purpose: a Run that can load `to-tickets` or `babysit` is a Run that can
decide things the factory decides.

## Non-goals

- **No memory in workers.** `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` stays in `BASE_AGENT_ENV`,
  no memory server reaches a sandbox, and no Run writes a Learned Fact. A Run's context
  stays reproducible from its Ticket, its Spec and the repository; knowledge a worker needs
  is a Rule in a rules file, which this Spec delivers.
- **No MCP servers.** Giving a worker an MCP server means a credential crossing into the
  sandbox and a second contract to validate. Its own Goal.
- **Not Errands or Automations.** `fractory errand` and Automation Runs keep today's
  context. They can take a profile later; this Spec changes Flow Runs only.
- **No new skills.** Nothing here writes a skill, edits one, or changes what
  `fractory install` copies to the host.
- **Not a sandbox image change.** Profiles resolve per Run; no profile change ever needs
  the image rebuilt.
- **No per-Ticket context.** A Ticket cannot ask for a skill. The repository decides.

## Solution

A repository's `.fractory.json` gains two optional fields:

```json
{
  "contextProfiles": {
    "coder": { "skills": ["fractory"], "rules": ["docs/testing-guide.md"] }
  },
  "flowContext": { "build": "coder" }
}
```

`contextProfiles` names each profile. `skills` lists skill directory names; `rules` lists
Markdown files, relative to the repository root, that are appended to the prompt. Both
default to empty, so a profile may give only skills or only rules. `flowContext` maps a
Flow's name to a profile name. A Flow with no entry gets what it gets today: no skills
mounted, no extra rules. A repository with neither field behaves exactly as it does now.

A Run whose Flow maps to a profile starts with each named skill mounted read-only at
`~/.claude/skills/<name>` inside its sandbox, so Claude Code discovers them the way it
discovers the owner's own. A skill is resolved from the repository's own
`.agents/skills/<name>` first and the host's `~/.claude/skills/<name>` second, matching the
precedence the repository rules already state for skills. Nothing is copied and nothing is
staged: the host directory is the mount source, and the mount is read-only, so a Run can
read a skill and can never edit one.

The profile's rules files are read from the Run's worktree and appended to the prompt after
`rules/run-agent.md` and before the output contract, in the order the profile lists them,
each under a heading naming its path. The output contract stays last, where it cannot be
edited away.

A profile that cannot be honoured stops the Run before the agent starts. A skill name that
resolves nowhere, a rules file that is missing, a `flowContext` entry naming a profile that
does not exist: each ends the Run as `needs-human` with reason `needs-access` and a question
naming what was missing and where it was looked for. A worker running with half its context
is worse than a Run that stops, because the Ticket comes back built the wrong way instead of
unbuilt.

Validation happens when the configuration is read, not when the mount is made. A skill name
must be kebab-case, and a rules path must be relative, must stay inside the repository, and
must end in `.md`; a path with `..` or a leading `/` is refused by the schema with the field
named, as every other boundary in Fractory is.

`fractory status` gains one line per Run-starting repository: the profile its Flow uses and
how many skills and rules files it carries, so the owner can see what workers are being given
without reading the config.

## User stories

1. As the owner, I want a repository to declare named Context Profiles in `.fractory.json`,
   so that what a worker knows is committed and reviewed like code.
2. As the owner, I want a profile mapped to a Flow, so that a Flow that builds and a Flow
   that reviews can be given different context.
3. As the owner, I want a worker to load only the skills its profile names, so that a Run
   cannot load the skills that decide the factory's own process.
4. As the owner, I want skills mounted read-only, so that a Run can never edit the skills my
   interactive sessions load.
5. As the owner, I want a repository's own `.agents/skills/` to win over my host skills, so
   that a repository can carry a skill of its own.
6. As the owner, I want extra rules files appended to the prompt, so that a repository's
   testing guide reaches a worker without being copied into `rules/run-agent.md`.
7. As the owner, I want the rules files named by path in the prompt, so that the agent can
   tell one rules file from another and from the base rules.
8. As the owner, I want the output contract to stay last in the prompt, so that extra rules
   can never displace what the host process needs back.
9. As the owner, I want a missing skill or rules file to stop the Run with a question naming
   it, so that I never read a pull request built without the context I intended.
10. As the owner, I want a bad profile refused when the config is read, with the field named,
    so that a typo is a configuration error and not a mystery at Run time.
11. As the owner, I want a repository with no profiles to behave exactly as it does today, so
    that this change starts no migration.
12. As the owner, I want `fractory status` to say which profile a repository's Flow uses, so
    that I can see what workers are being given without opening the config.
13. As the owner, I want profiles to change without rebuilding the sandbox image, so that
    tailoring context costs one commit.
14. As the owner, I want Fractory's own repository to use a profile, so that the factory
    exercises this on itself.
15. As the owner, I want no memory server and no auto-memory in a worker, so that two Runs of
    one Ticket start from the same context.

## Implementation decisions

A new contract module, `src/contracts/context-profile.ts`, holds `ContextProfileSchema` and
the two new `RepoConfigSchema` fields. Contracts change in their own commit, with every
caller updated, as the repository rules require.

```ts
export const ContextProfileSchema = z.object({
  skills: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).default([]),
  rules: z.array(z.string().regex(/^(?!\/)(?!.*\.\.)[\w./-]+\.md$/)).default([]),
});
```

`RepoConfig` gains `contextProfiles: z.record(ProfileName, ContextProfileSchema).optional()`
and `flowContext: z.record(FlowName, ProfileName).optional()`.

A new module `src/context/profile.ts` holds the resolution, as pure functions over injected
readers so no test touches Docker or a real home directory:

- `profileFor(config, flowName)` returns the named profile, `undefined` when the Flow has no
  entry, and throws a named error when the entry points at a profile that does not exist.
- `resolveSkills(profile, { repoPath, hostSkillsDir, exists })` returns one
  `MountConfig` per skill — `{ hostPath, sandboxPath: '~/.claude/skills/<name>', readonly: true }`
  — resolving `<repoPath>/.agents/skills/<name>` before `<hostSkillsDir>/<name>`, sorted and
  deduplicated by name so a Run's mounts are reproducible. An unresolvable name throws with
  both paths it looked in.
- `readProfileRules(profile, { repoPath, readFile })` returns `{ path, text }` per rules
  file, in the profile's order, throwing with the path when one is missing.

`src/runner/execute.ts` resolves the profile once per Run, before the worktree is created,
and converts a thrown resolution error into the `needs-human` / `needs-access` result
described above. The mounts reach the sandbox through the `SandcastleAdapter.sandbox`
third argument, `SandboxExtras.mounts`, which already exists and is already passed through
in `src/runner/sandcastle.ts` — Automation Runs use it today for their output directory.
The resolved rules reach the prompt through a new optional `contextRules` field on
`buildPrompt`'s input, rendered after the base rules and before the output contract. No Flow
changes: `flows/build.ts` keeps passing `ctx.sandbox` and `ctx.rules`, because both arrive
already tailored.

Each skill is mounted individually rather than staged into one directory and mounted whole.
A staging directory would have to be built, cleaned up after a crash, and kept consistent
with what the host has; individual read-only mounts have no copy, no lifetime and no
cleanup, and Docker creates the missing parent inside the container.

`GLOSSARY.md` gains **Context Profile** under "Agents and flows". `fractory install` is
untouched: it still installs Fractory's skills to the host, which is where this feature
mounts them from.

## Testing decisions

External behaviour only, through the seams that already exist, and the highest one that
shows the behaviour:

- **`tests/runner-execute.test.ts`** is the main seam. `SandcastleAdapter` is already faked
  there, so a Run whose config names a profile asserts the exact `mounts` handed to
  `sandbox()` and the prompt handed to the Flow — one test proving skills and rules arrive
  together, from the configuration, without Docker. The refusals are asserted here too: an
  unresolvable skill and a missing rules file each end the Run `needs-human` /
  `needs-access` with the path in the question, and no agent is started.
- **`tests/config.test.ts`** covers the schema: a profile with neither field, a bad skill
  name, a rules path that escapes the repository, and a `flowContext` entry naming an
  unknown profile.
- **`tests/runner-prompt.test.ts`** covers `buildPrompt` as a pure function: rules files in
  the profile's order, each under its path, after the base rules, with the output contract
  still last.
- **`tests/context-profile.test.ts`** covers resolution precedence directly, because the
  repository-over-host rule is the one thing the execute-level test cannot show twice over:
  a skill present in both places resolves to the repository's.

Prior art for the shape: `tests/runner-automation-execute.test.ts` already asserts mounts
passed to a faked sandbox, and `tests/package-install.test.ts` already works against a
temporary skills directory rather than the real `~/.claude`.

## Open questions

- Whether an Errand should take `--context <profile>`. Nothing blocks it; the resolver is
  already independent of the Run.
- Whether a profile should be able to name a skill by path rather than by name, for a skill
  that lives neither in the repository nor in the host skills directory. No use for it yet.
