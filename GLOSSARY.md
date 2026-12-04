# Fractory

A personal software factory: the rules, skills and flows that turn a Goal into merged code, with humans stepping in only at defined points.

## Language

### The factory

**Fractory**:
The package of configuration, skills and deterministic flows that any agent session loads to work as the factory. It has no user interface of its own.
_Avoid_: Fractory TUI, the app

**Mode**:
The level of human oversight a repository requires: either Work Mode or Personal Mode. It belongs to the repository, not to the session.
_Avoid_: profile, environment

**Work Mode**:
The Mode for repositories shared with other developers, where every change passes human review before merge.

**Personal Mode**:
The Mode for repositories only the owner maintains, where changes merge without human review, with or without automated checks.

### Units of work

**Goal**:
An outcome the owner wants, stated before any design work has happened.
_Avoid_: task, job, stuff to do

**Spec**:
A Goal after it has been grilled and agreed: what will be built and why.
_Avoid_: PRD, design doc

**Ticket**:
One slice of a Spec small enough for a single agent to build and ship on its own.
_Avoid_: task, issue, story

**Quick Ticket**:
A Ticket written straight from a conversation for a small, settled change, with a short brief in place of a Spec. The owner approving the brief passes the Spec Gate for it.
_Avoid_: hotfix, chore

**Run**:
One agent attempt at one Ticket, from start to finish, without a human in the loop.
_Avoid_: job, execution, session

**Re-run**:
A new Run the owner asks for on a Ticket whose latest Run failed or needed a human, continuing on that Ticket's branch. Unlike a follow-up Run, which a Trigger starts, only the owner starts a Re-run.
_Avoid_: retry, restart

**Recovery Run**:
A follow-up Run the factory starts by itself on a Ticket whose latest Run failed on something an agent can fix: a push, a Restack, a timeout or the machine. It continues on the Ticket's branch with the failure in its prompt. Only Personal Mode starts one, and at most two follow one failure, or the number the repository's optional `recovery.maxAttempts` sets (zero turns them off). Unlike a Re-run, the owner never asks for it.
_Avoid_: retry, auto re-run, second attempt

**Activity**:
The step a running Run is on, as the flow or Fractory last reported it. It says what the Run is doing now, never how the Run ended.
_Avoid_: phase, stage, status

**Failure Kind**:
What a failed Run failed on, from a closed set Fractory writes on the record: infra, publish, restack, timeout, flow or agent. It decides whether a Recovery Run follows.
_Avoid_: error type, cause, reason

**Blocker**:
A Ticket another Ticket declares it depends on, written as a `Blocked by` line in the Relations section of its body. A blocker is satisfied once its Ticket is done in its own ticket source, and ready to build on once its latest Run is done with its pull request open. A Ticket with one blocker that is ready to build on starts as a Stack on it; otherwise, until every blocker is satisfied, the Ticket is a Held Ticket and no Run starts on it.
_Avoid_: dependency, parent, prerequisite

**Stack**:
A dependent Ticket's branch started from its blocker's branch rather than the repository's base branch, so it builds on work that is pushed but not yet merged. Its pull request is based on the blocker's branch and can never merge before it.
_Avoid_: chain, stacked diff

**Restack**:
A Run that only rebases a stacked branch onto its blocker's new tip and pushes it, started when a follow-up Run moved the branch underneath it. It implements nothing and opens no pull request.
_Avoid_: rebase Run, sync

**Held Ticket**:
A Ticket that is Ready but deliberately not queued, because a blocker is not built yet, it has several unmerged blockers, or its dependencies are invalid. It describes the Ticket, unlike Held, which describes the machine.
_Avoid_: blocked Run, waiting Run

### Human oversight

**Gate**:
A fixed point where work stops until a human approves it.
_Avoid_: checkpoint, approval step

**Spec Gate**:
The Gate where the owner approves a Spec. It applies in every Mode.

**Ticket Gate**:
The Gate where the owner approves how a Spec was split into Tickets. Required in Work Mode, optional in Personal Mode.

**PR Gate**:
The Gate where a human reviews a Run's change before it merges. Applies only in Work Mode.

**Auto-merge**:
Fractory merging a Personal Mode change by itself once the Run is done and the change is mergeable with passing or no checks. It never happens in Work Mode.

**Answer**:
The owner's reply to the question a Run stopped with when it needed a human. It starts a new Run on the Ticket's branch, with the question and the Answer in its prompt as the owner's binding decision, and it is posted on the Ticket so later Runs read it too. It never resumes the Run that asked.
_Avoid_: reply, response, input

**Trigger**:
A detectable change of state that starts a Run without anyone asking: a Ticket becoming ready, a failed check on a Run's change, a review comment on it, or an Answer to a Run's question.
_Avoid_: event, hook

**Host Limits**:
The ceilings on the machine's CPU and memory, both on the computer itself and in the sandbox where Runs execute, above which no new Run starts. Runs already running are never stopped by them.
_Avoid_: budget, capacity, quota

**Held**:
The state of the queue while the machine is over its Host Limits: queued Runs wait and start once it has room again. It describes the machine, not a Run.
_Avoid_: paused, throttled

**Babysitting**:
Driving a repository's unfinished Tickets to merged one at a time: queueing a Run where a Ticket has none, waiting for the Run and then for the merge before the next Ticket starts. It stops at the first Ticket that needs the owner and never merges anything itself.
_Avoid_: watching, polling, monitoring

**Doctor**:
One read-only sweep of every configured repository, reporting what the owner needs to decide or fix: Runs that stopped, work that should have started and did not, and parts of the machine that are not running. It changes nothing and starts no Run; each Finding names the command that would resolve it.
_Avoid_: health check, monitor, audit, lint, check

**Finding**:
One thing Doctor reports: what it observed, which repository it concerns, and the remedy the owner could apply. An observation the owner acts on, never an action the factory takes.
_Avoid_: error, alert, warning, issue

### Agents and flows

**Agent Profile**:
One coding agent paired with the Account it runs on, such as Claude on the personal Account.

**Account**:
Whose subscription pays for and answers for an agent's work: work or personal. It follows the Mode and cannot be overridden.

**Flow**:
The fixed sequence of steps a Run follows to turn a Ticket into a change. Each repository names the Flow it uses.

**Context Profile**:
The named set of skills and extra rules files a worker starts with, declared in a repository's `.fractory.json` and mapped to a Flow. It decides what a Run's agent knows, on top of the Coder Baseline; a Flow with no profile gets the baseline alone.
_Avoid_: context pack, skill set, agent config

**Coder Baseline**:
The built-in Context Profile, named `coder`, every Flow Run starts with in either Mode: the `ponytail` ladder, the owner's global rules, the project's maintained memory pages, the Spec its Ticket names, ai-memory recall and capture, and the coder skills. A repository's profile adds to it and never replaces it.
_Avoid_: default profile, base context

**Errand**:
One agent started on demand outside any Run, on the Account its repository's Mode selects and in a directory the caller names. It carries no Ticket, records nothing, and changes no branch; what it is for belongs to whoever started it.
_Avoid_: agent run, one-off Run, task, invocation

**Rebuild**:
Refreshing what the owner runs from a repository's current checkout, by running the commands its `.fractory.json` lists under `rebuild`. It never touches git and is only started by the owner, with `fractory rebuild`.
_Avoid_: deploy, update, sync

### Knowledge

**Rule**:
An instruction the owner writes on purpose to govern how agents work.
_Avoid_: memory, preference

**Learned Fact**:
Something the factory captured automatically while working, kept so later Runs don't rediscover it.
_Avoid_: rule, note
