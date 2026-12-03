# Spec 0010: A factory pull request follows the repository's conventions

Status: accepted (2026-12-03). Vocabulary: [GLOSSARY.md](../../GLOSSARY.md).

## Goal

A Run's pull request is the only thing colleagues see of the factory, and today it ignores every
convention the repository states. `caring/portal` documents its own rules in its `AGENTS.md` —
branch `CARE-1234-Short-Description`, pull request titled `CARE-1234: Title` — and keeps a
`.github/pull_request_template.md` with the sections its reviewers expect. A factory pull request
has none of it: the title is the Ticket's title verbatim, the branch is `feat/<issue-number>-<slug>`,
and the body is `Ticket: <url>` plus the agent's prose, because `gh pr create --body` suppresses the
template and Fractory has never known templates exist.

The worker is not at fault: Fractory writes the title, the branch and the body, so the convention is
unreachable from inside the Run even when the agent reads `AGENTS.md` and sees the rule.

Worse, the Ticket itself leaks. A Work Mode repository configured with a GitHub ticket source gets
Tickets created as issues in the employer's own repository, carrying the factory's document
structure — `## Spec`, `## What to build`, `## Blocked by`. `assertOutboundAllowed` passes them,
because it bans the words (Fractory, Sandcastle, Claude, AI) and not the shape.

So: a repository declares its conventions, Fractory honours them, and Work Mode text reads as a
developer's work in structure as well as in vocabulary.

## Non-goals

- **Not a tracker migration.** Moving a repository from GitHub issues to Jira is a configuration
  change the owner makes, and the Jira ticket source already exists. This Spec makes the
  conventions declarable and gives the tick the credentials it would need; it moves nothing.
- **No change to the default model.** The per-repository field is added; Runs keep building on
  `claude-sonnet-5-5` everywhere unless a repository says otherwise. The owner decided the default
  stays (2026-12-03).
- **Not a PR review.** Nothing here reads, judges or comments on the change itself.
- **No new Gate.** Opening a pull request as a draft is not a Gate; the PR Gate is unchanged.
- **Not retroactive.** Pull requests and issues the factory already created stay as they are.

## Solution

### The pull request body follows the repository's template

When the repository has a pull request template, its text is given to the worker in the prompt, and
the worker returns the filled body as part of its result. Fractory passes that body to
`gh pr create`. A repository with no template gets today's body: `Ticket: <url>` and the summary.

`RunResult` gains an optional `pullRequestBody` on the `done` outcome. When the prompt carried a
template and the agent returns no body, Fractory falls back to today's shape rather than failing the
Run: a missing field is a worse pull request, not a lost change.

Templates are read from `.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE.md` and
`docs/pull_request_template.md`, first match wins. A `.github/PULL_REQUEST_TEMPLATE/` directory of
several templates is out of scope: Fractory uses none of them and logs that it found them.

### The title and the branch follow the repository's patterns

`.fractory.json` gains an optional `conventions` object:

```json
{
  "conventions": {
    "titlePattern": "{key}: {title}",
    "branchPattern": "{key}-{slug}"
  }
}
```

`{key}` is the Ticket's key — `CARE-2826` from `jira:CARE-2826`, `2240` from a GitHub issue ref —
`{title}` is the Ticket's title, and `{slug}` is the slugified title, cut so the whole branch stays
within 60 characters and never ends mid-word. A repository that declares neither keeps today's
behaviour exactly: `feat/<key>-<slug>` in Work Mode, `fractory/<key>-<slug>` otherwise.

A pattern is validated when the configuration is read: it must contain at least one placeholder, and
every placeholder in it must be one of the three known names.

### A Work Mode pull request opens as a draft

`.fractory.json` gains `pullRequest: { draft?: boolean }`. It defaults to `true` in Work Mode and
`false` in Personal Mode: a Work Mode change is reviewed by a human before it merges, so it has no
business sitting in the ready-for-review queue the moment an agent finishes. Auto-merge is unaffected
— it never runs in Work Mode.

### Work Mode text reads as a developer's work in structure too

`assertOutboundAllowed` gains the factory's own document structure to its forbidden list for Work
Mode: the headings `## Spec`, `## What to build`, `## Acceptance criteria`, `## Blocked by`,
`## Relations`, and the words **Ticket**, **Run** and **Spec** used as the factory's nouns at the
start of a line. A Ticket body written for a Work Mode repository renders in a developer's shape
instead: a short description, what to build as prose, acceptance criteria as a plain checklist, and
related work as links, with no factory vocabulary.

This is the leak that matters: a colleague reading an issue in their own repository should see a
developer's issue, not a factory artifact.

### Jira credentials reach the tick

The Jira ticket source needs `JIRA_EMAIL` and `JIRA_API_TOKEN`. The tick runs under launchd with
only `PATH` and `HOME`, so a repository on Jira could never authenticate from it. Jira credentials
are read from the Keychain the way agent credentials already are, through the existing
`resolveCredentials` path, and never written into the launchd plist, where they would sit in
plaintext on disk. A missing item ends the operation with the `security add-generic-password`
command that would create it, as a missing agent credential already does.

### The model is declarable per repository

`.fractory.json` gains an optional `model`. A Run uses it when the caller and `FRACTORY_MODEL` name
none. The default is unchanged: `claude-sonnet-5-5`. Work Mode still allows Claude only, so a work
repository cannot name an OpenCode model, and the schema refuses one with the field named.

## User stories

1. As the owner, I want a factory pull request to use my repository's template, so that reviewers
   read the sections they expect.
2. As the owner, I want the worker to fill that template, so that the content is written by whoever
   made the change.
3. As the owner, I want a repository with no template to behave as it does today, so that this
   starts no migration.
4. As the owner, I want a pull request title that matches my repository's documented pattern, so
   that it is not the one pull request in the list that breaks the convention.
5. As the owner, I want the branch to match the same pattern, so that branch lists stay sorted and
   searchable by ticket key.
6. As the owner, I want a branch name that never ends mid-word, so that it reads as a person's
   branch.
7. As the owner, I want a malformed pattern refused when the configuration is read, with the field
   named, so that a typo is not discovered on a shared repository.
8. As the owner, I want a Work Mode pull request to open as a draft, so that a change nobody has
   looked at is not in my team's review queue.
9. As the owner, I want to override the draft default per repository, so that a repository with a
   different habit is not forced into mine.
10. As the owner, I want Work Mode text refused when it carries the factory's document structure,
    so that a colleague never reads a factory artifact in their own tracker.
11. As the owner, I want a Work Mode Ticket body written in a developer's shape, so that the
    refusal above has something to pass.
12. As the owner, I want Jira credentials read from the Keychain, so that moving a repository to
    Jira does not put a token in a plist on disk.
13. As the owner, I want a missing Jira credential to name the command that creates it, so that the
    remedy is in the error.
14. As the owner, I want to declare a repository's model in its configuration, so that I can raise
    one repository without changing code or affecting the others.
15. As the owner, I want the default model unchanged by this Spec, so that nothing gets more
    expensive by accident.
16. As the owner, I want a work repository refused an OpenCode model, so that the Account rules are
    not reachable through a new field.

## Implementation decisions

`src/contracts/repo-config.ts` gains `conventions`, `pullRequest` and `model`, each optional, each
validated where it is declared — placeholder names checked against the known set, and `model`
checked against the Mode's allowed agents. Contracts change in their own commit with every caller
updated.

`src/contracts/run.ts` gains `pullRequestBody: z.string().optional()` on the `done` member of
`RunResultSchema`. It is optional, so every existing Run record and every agent that does not know
about it still validates.

`src/runner/prompt.ts` renders a new prompt section carrying the template and instructing the agent
to return the filled body in its result, and `src/runner/execute.ts` reads the template before the
prompt is built, passes `--draft` where the configuration asks for it, and prefers
`result.pullRequestBody` over the fallback body. `src/trigger/queue.ts`'s `branchFor` and the title
composed in `execute.ts` both take the patterns, and the two share one renderer so a title and a
branch can never disagree about what `{key}` means.

`src/policy/outbound.ts` gains the structural patterns beside the word patterns. The Work Mode Ticket
body shape belongs to the `to-tickets` skill, which is where Ticket bodies are written, and the
policy is what enforces it.

Jira credentials follow the existing Keychain path in `src/runner/credentials.ts`; the adapter keeps
reading them from its injected env, so nothing in `src/adapters/jira.ts` changes except where that
env comes from.

## Testing decisions

External behaviour only, at the seams that already exist:

- **`tests/runner-execute.test.ts`**: with the `SandcastleAdapter` and `Exec` fakes, a Run on a
  repository that has a template passes the template into the prompt and the agent's returned body
  to `gh pr create`; one without a template keeps today's body; a Run whose agent returns no body
  falls back; a Work Mode Run passes `--draft` and a Personal Mode one does not.
- **`tests/config.test.ts`**: the new fields, each refusal, and the defaults for a configuration
  that declares none of them.
- **`tests/trigger.test.ts`** and the queue tests: a declared `branchPattern` produces the branch, an
  undeclared one keeps today's, and no branch ends mid-word or exceeds 60 characters.
- **`tests/policy.test.ts`**: each structural pattern refused in Work Mode and allowed in Personal
  Mode.
- **`tests/credentials.test.ts`**: the Jira item resolved from the faked Keychain, and the missing-item
  message naming its `security add-generic-password` command.

## Open questions

- Whether `.github/PULL_REQUEST_TEMPLATE/` (several templates) should be selectable per Ticket. No
  repository the factory manages uses one.
- Whether the Ticket key should be derivable from a Jira key mentioned in a GitHub issue's body, for
  a repository mid-migration. Not needed if the tracker moves wholesale.
