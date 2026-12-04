import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { NeedsHumanReasonSchema, RunResultSchema } from '../src/contracts/run.ts';
import { defaultReadRules } from '../src/runner/execute.ts';

describe('rules/run-agent.md', () => {
  it('names every needs-human reason and a RunResult example per outcome that validates', async () => {
    const text = await readFile(new URL('../rules/run-agent.md', import.meta.url), 'utf8');
    for (const reason of NeedsHumanReasonSchema.options) expect(text).toContain(`\`${reason}\``);

    const examples = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
    const valid = examples.flatMap((json) => {
      const candidate = JSON.parse(json);
      if (candidate.outcome === 'needs-human') candidate.reason = 'ambiguous-spec';
      return RunResultSchema.safeParse(candidate).success ? [candidate.outcome] : [];
    });
    expect(valid.sort()).toEqual(['done', 'failed', 'needs-human']);
  });

  it('describes the Answer path and that an answer is binding', async () => {
    const text = await readFile(new URL('../rules/run-agent.md', import.meta.url), 'utf8');
    expect(text).toContain('the owner answers your question');
    expect(text).toContain('continues on the same branch');
    expect(text).toContain('answered on its own');
    expect(text).toContain('it is binding');
  });

  it('tells the agent to take the laziest change that works, without cutting reading or validation', async () => {
    const text = await readFile(new URL('../rules/run-agent.md', import.meta.url), 'utf8');
    expect(text).toContain('## Simplicity');
    expect(text).toContain('laziest change that actually works');
    expect(text).not.toContain('No unrequested abstractions');
  });

  it('puts the ponytail body right after the base rules in every Run prompt', async () => {
    const rules = await readFile(new URL('../rules/run-agent.md', import.meta.url), 'utf8');
    const prompt = await defaultReadRules();
    expect(prompt.startsWith(rules.trimEnd())).toBe(true);
    const rest = prompt.slice(rules.trimEnd().length).trimStart();
    expect(rest.startsWith('# Ponytail')).toBe(true);
    for (const phrase of [
      'No unrequested abstractions',
      'root cause',
      'shortens the solution, never the reading',
    ])
      expect(rest).toContain(phrase);
    expect(rest).not.toContain('name: ponytail');
  });

  it('ships ponytail as a skill with valid frontmatter', async () => {
    const text = await readFile(new URL('../skills/ponytail/SKILL.md', import.meta.url), 'utf8');
    expect(text).toMatch(/^---\nname: ponytail\ndescription: .+\n/);
  });
});
