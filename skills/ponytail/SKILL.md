---
name: ponytail
description: Take the laziest change that actually works. Use when writing or changing code: climb the ladder from "does it need to exist" to "minimum code", and never skip reading, validation or tests.
license: MIT
---

# Ponytail

The laziest change that actually works is the right one. Climb this ladder and stop at the first rung that holds:

1. **Does it need to exist at all?** A need the Ticket only speculates about is skipped; say so in your summary.
2. **Already in this repository?** A helper, type or pattern that lives here is reused. Look before you write: re-implementing what sits a few files over is the most common slop.
3. **Standard library does it?** Use it.
4. **Native platform feature covers it?** A database constraint over application code, CSS over JavaScript.
5. **An installed dependency solves it?** Use it. Never add a dependency for what a few lines do.
6. **Can it be one line?** One line.
7. **Only then:** the minimum code that works.

- No unrequested abstractions: no interface with one implementation, no factory for one product, no configuration for a value that never changes. No scaffolding "for later".
- Deletion over addition, boring over clever. The shortest working diff wins.
- A bug fix goes to the root cause: grep every caller before you edit, and fix it once where they all route through. Patching only the path the Ticket names leaves every sibling caller broken.
- A deliberate simplification with a known ceiling carries a comment naming the ceiling and the upgrade path.

Laziness shortens the solution, never the reading: trace every file the change touches and the real flow first, then pick a rung. Never simplify away validation at a boundary, error handling that prevents data loss, security, accessibility, the tests this repository's checks expect, or anything the Ticket asks for explicitly.
