---
name: to-spec
description: Turn a grilled Goal into a Spec file at docs/specs/NNNN-slug.md and pass the Spec Gate. Use after grill-with-docs, when the owner says the Goal is agreed; does not interview and never creates Tickets.
license: MIT
metadata:
  source: https://github.com/mattpocock/skills (to-spec)
  commit: d65391149dbb5fe76478e76fa8d5122b2aa5a70e
  note: Adapted for Fractory vocabulary; writes a file in the repo instead of publishing to a tracker.
---

Take the current conversation and the codebase and write a **Spec**: a Goal after it has been grilled and agreed. Do NOT interview; synthesise what is already settled. If something is still open, say so and send the owner back to `grill-with-docs` rather than guessing.

## Process

1. Read `GLOSSARY.md` and `docs/adr/` and use their vocabulary. Never invent a synonym for Goal, Spec, Ticket, Run, Gate or Mode.
2. Explore the code the Spec touches, if you have not already.
3. Sketch the test seams. Prefer existing seams, use the highest one possible, and aim for one. Confirm them with the owner.
4. Pick the number: list `docs/specs/`, take the highest `NNNN` and add one (four digits, `0001` when empty). The file is `docs/specs/NNNN-<kebab-slug>.md`.
5. Write the Spec with the template below.
6. If the Goal changes the interface, `grill-with-docs` left a design proposal on its own page of
   the project's design canvas, named `<feature>-v<version>`. Link that page from the Spec's
   `## Design` section and do not describe the screens in prose. If the Goal touches the interface
   and no such page exists, the Goal is not grilled: send the owner back to `grill-with-docs`.
7. **Pass the Spec Gate.** The owner's yes to the Goal's decisions and design during `grill-with-docs` passes it. Commit and merge the Spec, set `Status: accepted (<date>)`, and list the process decisions you made (layout, test seams, Ticket slicing, blockers) so the owner can veto them. Then go on to `to-tickets` without stopping. Stop only when the decisions or the design were not approved: tell the owner where the file is, ask them to approve it, and do not run `to-tickets` until they do.

In a Work Mode repo (`fractory config show` reports `"mode": "work"`) the Spec is committed to a shared repository: write it as a developer would, with no mention of Fractory, agents, Claude or AI tooling.

## Template

```md
# Spec NNNN: <title>

Status: draft. Vocabulary: [GLOSSARY.md](../../GLOSSARY.md).

## Goal

The outcome the owner wants, in one or two paragraphs, from the user's perspective.

## Non-goals

What this Spec deliberately does not do.

## Solution

How it behaves from the user's perspective.

## Design

The link to this feature's page on the design canvas, `<canvas url>#page-<feature>-v<version>`,
and one line on what the flow shows. The link is point-in-time: `consolidate-design` deletes the page
once the change ships and the main views carry it, so name the page as well as linking it. Omit the
section for a Goal with no interface change.

## User stories

A long, numbered list: "As an <actor>, I want <feature>, so that <benefit>". Cover every aspect.

## Implementation decisions

Modules built or changed, their interfaces, schema or API contracts, architectural calls. No file
paths or code snippets that go stale; the exception is a type shape or state machine that prose
cannot state precisely.

## Testing decisions

What makes a good test here (external behaviour only), the seams, which modules are tested, prior art.

## Open questions

Anything that does not block the work.
```
