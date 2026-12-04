import type { RunResult } from '../src/contracts/run.ts';
import type { FlowContext } from '../src/flows/types.ts';

export const steps = [
  'Building the prompt',
  'Running the agent',
  'Reading the result',
] as const satisfies string[];

/** One agent, one `worktree.run`: implement the Ticket, or fix the CI failure / review comment. */
const build = async (ctx: FlowContext): Promise<RunResult> => {
  await ctx.activity(steps[0]);
  const prompt = ctx.buildPrompt({
    rules: ctx.rules,
    ticket: ctx.ticket,
    followUp: ctx.followUp,
  });
  await ctx.activity(steps[1]);
  const result = await ctx.worktree.run({
    agent: await ctx.agents.claude(),
    sandbox: ctx.sandbox,
    prompt,
    maxIterations: ctx.maxIterations,
    idleTimeoutSeconds: ctx.idleTimeoutSeconds,
    completionSignal: ctx.completionSignal,
    logging: { type: 'file', path: ctx.logPath },
  });

  await ctx.activity(steps[2]);
  const parsed = ctx.parseRunResult(result.stdout);
  if (parsed) return parsed;
  if (result.completionSignal !== undefined) {
    return { outcome: 'failed', summary: 'The agent finished without a valid result block.' };
  }
  return {
    outcome: 'needs-human',
    reason: 'budget-exhausted',
    question: `The agent used all ${ctx.maxIterations} iterations on ${ctx.ticket.ref} without finishing. Raise maxIterations or split the Ticket?`,
  };
};

export default build;
