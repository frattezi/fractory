# Runs start equipped: memory, owner rules and coder skills

Spec 0009 kept workers bare on purpose: no memory, no MCP server, no new skills, so two Runs of
one Ticket would start from the same context. In practice that made workers worse than the
owner's interactive sessions at the same work, and ADR 0004's claim that ai-memory captures
Runs was never true inside the sandbox. We now give every Flow Run, in both Modes, a built-in
`coder` baseline: the `ponytail` ladder and the owner's global rules in the prompt, the project's
maintained ai-memory pages as a capped baseline, read-only ai-memory recall over MCP, ai-memory's
capture hooks, and the coder skills mounted. Reproducibility is kept where it matters: the
baseline is fetched deterministically and logged, the agent never writes memory on purpose, and
ai-memory stays the only store for Learned Facts (ADR 0004 stands, now true). The ai-memory server
is the only MCP server a Run gets, and every Flow Run is sandboxed, so no worker ever sees the
owner's host connectors.
