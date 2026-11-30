---
name: grill-with-docs
description: A relentless interview that turns a Goal into an agreed Spec, updating GLOSSARY.md and ADRs as decisions settle. Use at the start of any Goal, before to-spec.
disable-model-invocation: true
license: MIT
metadata:
  source: https://github.com/mattpocock/skills (grill-with-docs, grilling, domain-modeling)
  commit: d65391149dbb5fe76478e76fa8d5122b2aa5a70e
  note: Adapted for Fractory. Upstream grill-with-docs only loads the grilling and domain-modeling skills; both are inlined here so it is one user-invoked skill.
---

# Grill with docs

Run both disciplines below together for the whole session: grill the plan, and keep the domain model (glossary and ADRs) up to date as decisions settle.

## Grilling

Interview the user relentlessly until you reach a shared understanding. Map this as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the ones you can take _now_ without guessing at answers you haven't heard yet. Take the whole frontier each round — but you take most of it yourself. Only the decisions that pass the escalation test below are put to the user; the rest you decide, and you list them so they can be vetoed. Then wait for the user's answers before the next round.

Format a round like so:

```
❓ **Q1** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>
```

Word each question so "yes" accepts your recommended answer.

### The escalation test: ask only where the owner is needed

The owner plans with a high-capability model on purpose. A question whose answer they would
have agreed with is a question that should never have reached them. Target: **at most one
decision in ten is escalated.**

A frontier decision reaches the owner only if at least one is true:

1. **Hard to reverse.** A contract another repository, a release, a migration or money depends
   on; a public interface; a stored shape; anything whose undo costs real work.
2. **Only they know it.** Product intent, priority, a taste or preference, a user-facing name,
   a constraint that lives outside the repository. Nothing in the code, the schemas, the docs or
   the git history can settle it.
3. **Genuinely balanced.** You cannot rank the options and would not defend either one. A
   recommendation you would defend is not a question — it is a decision you have already made.
4. **It moves the scope.** It adds, cuts or redefines a deliverable of the Goal.

Everything else you decide. Shape, naming inside the code, file layout, test seam, library
already in `go.mod`, which existing pattern to follow, ordering, defaults, anything a neighbouring
module answers: decide it, following the repository's rules and its existing patterns.

Before escalating under 2, you must have looked: the repository, the schemas it names, the
glossary, the ADRs, the git history. "I did not check" is not owner-only knowledge.

### List what you decided alone

Each round, under the escalated questions, print the decisions you took without them:

```
🔸 **Decided** (say the word and I change any of these)

- <decision>: <the answer you took>. <Why it was below the bar, in a clause.>
```

One line each, no body, no recommendation arrow — these are not questions. The owner vetoes by
naming one. The list carries into the Spec's `## Assumed decisions`, so nothing decided alone
stays only in the chat.

### Two rounds, not five

Rounds multiply when each answer is allowed to open a fresh set of questions. It is not allowed:

- A decision downstream of an escalated one you **decide yourself** once the answer lands. It
  only becomes a question of its own if it passes the escalation test on its own merits.
- A second round exists for one reason: an answer the owner gave invalidated a recommendation you
  had not yet put to them, or opened a branch the escalation test catches.
- **Past the second round, stop asking.** Decide the remainder, list it, and go to `to-spec`
  with those decisions in `## Assumed decisions`. The Spec Gate is the owner's real veto point;
  a third round of questions is doing the Gate's job twice.
- A round with nothing to escalate is not a round. Say in one line that the frontier was yours
  to decide, print the Decided list, and carry on.

### Silence accepts the recommendation

The owner answers the questions where they disagree. Every question they do not mention is
agreement with the recommendation you posted for it, so treat it as settled: name the answers you
took as accepted in one line, and never ask that question again.

The acceptance is of the recommendation they saw. If an answer they gave changes a recommendation
still on the table, say so and put that question again with the new one; don't quietly carry the
old answer forward.

### Publish the round as an Agent Surface

When a round has escalated questions, publish it in a Fractory Manager session as a form as well
as writing it as prose: a
round is choices with a recommendation already selected, and stepping choices beats retyping
"Q1 yes, Q2 option b". Follow the `agent-surface` skill, which carries the format and the
command. Always write the prose round too — it is the fallback, and it is what the transcript
keeps.

Each round the user answers reshapes the tree: settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

Finding _facts_ is your job, never the user's. When a frontier question needs a fact from the environment (filesystem, tools, etc.), dispatch a sub-agent with a fresh context window to find it; don't ask the user for anything you could look up yourself. Don't block on it: a running exploration is an unsettled prerequisite, so only the questions downstream of it wait for the sub-agent to report; ask the rest of the frontier now. The _decisions_ are the user's: put each to them and wait.

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Do not act on it until the user confirms you have reached a shared understanding. Then hand over to `to-spec`: the grilled Goal becomes a Spec, which the owner approves at the Spec Gate.

### Draw the UI, don't describe it

A decision about something the owner will look at is settled faster by seeing it than by reading a
paragraph about it. So when a Goal touches the interface, and the project has a design canvas and a
design system of its own, build with them and put pictures in the round.

#### Find the pair before you draw anything

In this order: the `## Design` section of the repository's own `AGENTS.md`, which names the project's
canvas and design system by link; then `list` the `Design System` and `Design` Artifact types and
match by the project's name; then ask. A project with neither gets prose, and the gap is worth naming
once.

Never start a second canvas for a project that has one, and never invent a look a design system
already answers: read its `README.md` and `tokens.json` first, and build from its tokens and
components.

#### One page per feature, named and versioned

Every Goal that changes the interface gets **its own page** on the project's existing canvas. Never
loose frames on the page that holds the agreed views, and never a second canvas.

The page is named `<feature>-v<version>`: the feature in kebab-case, then the version of the
proposal, starting at `v1`. A proposal the owner sends back for rework stays on the same page; a
design revisited after the first one shipped opens `v2`. The page carries a title note naming the
feature and the version, and a sticky saying what the frames were drawn from and which strings and
numbers are invented.

#### Show the whole screen

A frame showing a card, a row or a chip on its own says what the change looks like and nothing about
where it sits, how big it is next to everything else, or what it covers. The owner has to see the
product. So:

- **At least one full-screen frame**, at the size the product is really drawn at, with the change in
  it and the rest of the interface around it — before any close-up exists.
- **Then the flow, left to right**: one full screen per step. Before, the thing opened, each state it
  passes through, after. A state the owner can reach is a frame.
- **Close-ups are an addition, never the deliverable.** They go in a second row below the flow,
  titled as secondary, and only for detail a full screen cannot show.

Count frames by states, not by components: five screens of one flow beat fifteen cards of one screen.
Past about eight frames the Goal is too big to show at once — say so instead of fragmenting it.

#### The two kinds of frame

- **Prototype samples**, while the frontier is still open: one artboard per option, drawn only as far
  as the decision needs, so a question about layout, state or wording is answered by pointing at a
  frame. They go in their own titled row on the feature's page, and a rejected option's artboard is
  removed once the decision is made.
- **The design proposal**, once the shape is agreed: the flow above, drawn properly against the
  design system. This is what the owner approves.

#### Deliver it with the plan

The design proposal is part of what the owner approves, not a follow-up to it. So:

- `to-spec` is not reached until the feature's page holds the flow.
- The Spec links the page instead of describing the screens in prose.
- You send the owner **the page link** (`<canvas url>#page-<page id>`), not a list of frame names.

The agreed views in the canvas's main design are never edited here. A merged feature's page is folded
into a new version of the main design by `consolidate-design`, after the change is built and the binary
rebuilt, so the main views keep being drawn from the real product rather than from a proposal — and the
feature's page is deleted in the same pass. The page is working material for one decision, not a record:
the record is the Spec, the pull request, and the version of the main design it fed.


## Domain modeling

Actively build and sharpen the project's domain model as you design. This is the *active* discipline: challenging terms, inventing edge-case scenarios, and writing the glossary and decisions down the moment they crystallise. (Merely *reading* `GLOSSARY.md` for vocabulary is not this skill: that's a one-line habit any skill can do. This skill is for when you're changing the model, not just consuming it.)

### File structure

Most repos have a single context:

```
/
├── GLOSSARY.md
├── docs/
│   └── adr/
│       ├── 0001-event-sourced-orders.md
│       └── 0002-postgres-for-write-model.md
└── src/
```

If a `GLOSSARY-MAP.md` exists at the root, the repo has multiple contexts. The map points to where each one lives:

```
/
├── GLOSSARY-MAP.md
├── docs/
│   └── adr/                          ← system-wide decisions
├── src/
│   ├── ordering/
│   │   ├── GLOSSARY.md
│   │   └── docs/adr/                 ← context-specific decisions
│   └── billing/
│       ├── GLOSSARY.md
│       └── docs/adr/
```

Create files lazily: only when you have something to write. If no `GLOSSARY.md` exists, create one when the first term is resolved. If no `docs/adr/` exists, create it when the first ADR is needed.

### During the session

#### Challenge against the glossary

When the user uses a term that conflicts with the existing language in `GLOSSARY.md`, call it out immediately. "Your glossary defines 'cancellation' as X, but you seem to mean Y. Which is it?"

#### Sharpen fuzzy language

When the user uses vague or overloaded terms, propose a precise canonical term. "You're saying 'account': do you mean the Customer or the User? Those are different things."

#### Discuss concrete scenarios

When domain relationships are being discussed, stress-test them with specific scenarios. Invent scenarios that probe edge cases and force the user to be precise about the boundaries between concepts.

#### Cross-reference with code

When the user states how something works, check whether the code agrees. If you find a contradiction, surface it: "Your code cancels entire Orders, but you just said partial cancellation is possible. Which is right?"

#### Update GLOSSARY.md inline

When a term is resolved, update `GLOSSARY.md` right there. Don't batch these up: capture them as they happen. Use the format in [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md).

`GLOSSARY.md` should be totally devoid of implementation details. Do not treat `GLOSSARY.md` as a spec, a scratch pad, or a repository for implementation decisions. It is a glossary and nothing else.

#### Offer ADRs sparingly

Only offer to create an ADR when all three are true:

1. **Hard to reverse**: the cost of changing your mind later is meaningful
2. **Surprising without context**: a future reader will wonder "why did they do it this way?"
3. **The result of a real trade-off**: there were genuine alternatives and you picked one for specific reasons

If any of the three is missing, skip the ADR. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).
