---
name: consolidate-design
description: Fold shipped features' design pages into a new version of the project's main design — the canvas's agreed views, the design system, and the repository's design doc — then delete the feature pages. Use after a feature that changed the interface is merged and the product rebuilt, or when asked to consolidate, merge or tidy up feature designs.
license: MIT
---

# Consolidate design

`grill-with-docs` draws every interface change on **its own page** of the project's design canvas,
named `<feature>-v<version>`, and never touches the agreed views. That keeps a proposal from being
mistaken for the product — and it means the main design falls behind the moment a feature ships.

This skill closes that loop: it takes a shipped feature's page and folds its change into the
**main design representation** — the canvas's main design, the design system, and the repository's
design doc — so the three keep describing the product as it now is.

The main design is **versioned**. Every consolidation produces a new version of it, on its own page,
and leaves the version before it untouched. The owner can compare the two, and a bad consolidation
costs nothing to undo.

The rule that governs everything here, the same one `design-setup` runs on: **the code is the source
of truth.** A proposal is what the feature was *meant* to look like. The main views say what it
*does* look like, so every frame you write here is drawn from the built product, never copied from
the proposal.

## The gate: merged, built, rebuilt

A proposal and a shipped feature differ, often in small ways that only show when it runs. So
consolidation does not start until all three are true:

1. **Merged.** The feature's pull request is merged into the repository's base branch, and the local
   checkout has it (`git fetch`, then `git rev-list --count HEAD..origin/<base>` is 0 on the base
   branch, or the merge commit is in `HEAD`'s history).
2. **Built.** The change is in a binary or a running build you can drive — for a project installed
   from a build, that means `fractory rebuild` has run since the merge.
3. **Capturable.** You can reach the feature's states yourself, the way `design-setup` describes:
   drive the TUI on a throwaway `HOME` and its own socket, drive the browser, run the subcommand.

Any of the three missing: **stop and say which one**, and do not consolidate. Never redraw the main
views from the proposal's artboards to get past this — a frame that was never captured is the one
defect this whole arrangement exists to prevent.

Never create, delete or send anything in the owner's real data to produce a capture.

## 1. Read before you draw

In one pass:

- The repository's `## Design` section (`AGENTS.md` or `CLAUDE.md`): the canvas and design system
  links. No canvas: there is nothing to consolidate, and `design-setup` is the skill.
- The canvas's `project/canvas.json`: its `pages`, its `boards` and which page each board is on, its
  `notes`, its `designSystems`.
- The design system's `README.md` and `tokens.json`.
- The repository's design doc (`docs/design-system.md` or its equivalent).

Then name, in one line each, what the feature actually changed:

| changed | where it lands |
| --- | --- |
| a view's layout, content or states | the artboards for that view on the new version's page |
| a new view, card or dialog | a new artboard on the new version's page, in the row its kind belongs to |
| a token, glyph, state name or mark | the design system's `tokens.json`, its component guidelines, and the vocabulary tables in the repository's design doc |
| a reusable part | a component in the design system, naming the real package or file |
| nothing visible after all | say so and stop; the page is retired without a merge |

A change you cannot place in that table is a change you have not understood yet. Go back to the
captures.

## 2. Build the next version of the main design

The main design holds the **agreed views**, one artboard per view and per state, laid out in its
titled rows. Each version of it is a page of its own: page id `main-v<N>`, page name
`Main design · v<N>`. A main page with no version is v1; keep its id and name.

**One consolidation, one new version.** Gather every feature that passes the gate and has not been
folded in yet, and fold them all into the same new version. Never one version per feature.

1. **Find the current version**: the page the index's `launch.page` names, or the highest `main-v<N>`
   when it names none. Read every artboard on it.
2. **Create page `main-v<N+1>`** on the same canvas, and copy every artboard, title note and sticky of
   the current version to it, at the same positions. Artboard files go in `project/main-v<N+1>/`, so no
   file is shared between versions and an edit to one can never change the other. Repoint the relative
   links inside the copies (`support.js`, images, links between artboards).
3. **Edit only the copies:**
   - **Revise the artboard** of a view a feature changed, from the new captures. Keep the real strings,
     keys and numbers.
   - **Add an artboard** only for a view or surface the version does not have, in the row its kind
     belongs to, in a free spot that covers nothing.
   - **Leave out** the artboard of a view the product no longer has.
   - **Keep the proposal's flow on the feature page.** A version is an inventory of views and states,
     not a sequence of steps; a flow belongs to the feature that introduced it.
   - Every other artboard is carried over as it was.
4. **Say what the version is**: its provenance sticky names the version, the date, the release or commit
   it was captured from, the features folded in, and the artboards revised, added and left out. An
   artboard carried over without a new capture is named as carried over.
5. **Move `launch.page`** to the new page, last, once every artboard is on it.

The previous version is **never edited**: not its artboards, its notes, its name or its positions.
Earlier versions stay until the owner deletes them; list them in the report, and never remove one.

Follow the canvas's own revising rules: read each artboard file before copying it, read the index
again right before you send it, change only your keys, and move nothing the owner placed.

## 3. Then the design system, then the repository

- **Design system**: only if the feature introduced or changed a token, a glyph, a state, or a
  reusable part. Exact values from the file that defines them, one usage note per token saying what
  it is *for*. Revise the existing system; never start a second.
- **Repository design doc**: the same change in prose, with the file that defines it named. The
  sentence that the code is the source of truth stays, and the doc never grows a value the code does
  not have.
- Follow the repository's workflow for the doc: a branch or worktree that is not in
  `factoryBranches`, its commit convention, a pull request if that is how it works.

## 4. Retire the feature page

A consolidated feature page is **deleted**. The current version of the main design is the only record
of what the product looks like, and a shipped proposal kept beside it is a second answer to the same
question — the thing this whole arrangement exists to prevent. Earlier versions of the main design are
not proposals: each one is dated, and only the newest describes the product now. The history lives where history belongs: the merged pull request, the
Spec that linked the page, and the repository's design doc.

So the consolidation is not finished until the page is gone, every version of it:

- Every artboard that was on the feature's page, the flow frames, the close-ups and any rejected
  option's leftovers.
- The page entry itself, and its title note and stickies.
- Earlier versions of the same feature (`<feature>-v1` as well as `<feature>-v2`) — nothing of the
  proposal stays.

**Removing an artboard or a page is the owner's action in the canvas, not yours.** So the last thing
you do is ask them for it: name the page and list every artboard by title, say what you folded in and
where it went, and do not report the consolidation as done until they confirm the page is deleted. A
page you folded in but could not get deleted is the worst state of the three — say so plainly rather
than leaving it unmentioned.

## 5. Report

One line per thing: which views you redrew, what the captures were, and what went into the design
system and the doc. Then the link to the new version's page and to the version before it, the pull
request each change shipped in, and the deletion you are asking the owner for.

Do not link the feature page: it is on its way out, and a link invites it back as a reference.

A frame you could not capture is reported, never filled in.

## Checklist

- [ ] Merged, built and capturable, all three verified
- [ ] Every frame drawn from a capture of the built product, none copied from the proposal
- [ ] Each change placed in the table, or explained
- [ ] Every shipped, unconsolidated feature folded into one new version of the main design
- [ ] New version on its own page with its own files; the previous version untouched
- [ ] Provenance sticky written, and `launch.page` moved to the new version
- [ ] Design system and repository doc updated where the feature reached them
- [ ] Feature page and every version of it named for deletion, and confirmed deleted
- [ ] Nothing redrawn from the proposal to get past the gate
