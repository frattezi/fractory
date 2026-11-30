import type { SandcastleAdapter } from './types.ts';

/** Sandbox setup died before the agent started (`git config --global` inside the sandbox). */
export const isSandboxSetupFailure = (error: unknown): boolean =>
  /Command failed \(exit 128\): git config --global/.test(
    error instanceof Error ? error.message : String(error),
  );

/**
 * Runs `attempt`, once more if sandbox setup failed. The cause of that failure (exit 128 from
 * `git config --global user.name` in the sandbox) could not be reproduced, so it is retried.
 */
export const retrySandboxSetup = async <T>(attempt: () => Promise<T>): Promise<T> => {
  try {
    return await attempt();
  } catch (error) {
    if (!isSandboxSetupFailure(error)) throw error;
    return attempt();
  }
};

/**
 * The real Sandcastle: one worktree per Run on its own branch, a Docker sandbox, and the agent
 * providers. Imported lazily so tests and tools that never start a Run don't load it.
 */
export const sandcastleAdapter = async (): Promise<SandcastleAdapter> => {
  const sandcastle = await import('@ai-hero/sandcastle');
  const { docker } = await import('@ai-hero/sandcastle/sandboxes/docker');
  const { noSandbox } = await import('@ai-hero/sandcastle/sandboxes/no-sandbox');
  return {
    createWorktree: ({ repoPath, branch, baseRef }) =>
      sandcastle.createWorktree({
        cwd: repoPath,
        branchStrategy: { type: 'branch', branch, baseBranch: baseRef },
      }),
    sandbox: (imageName, cpus, extra) =>
      docker({
        ...(imageName !== undefined && { imageName }),
        ...(cpus !== undefined && { cpus }),
        ...(extra?.mounts !== undefined && { mounts: extra.mounts }),
        ...(extra?.env !== undefined && { env: extra.env }),
      }),
    run: async (request) => {
      const result = await retrySandboxSetup(() =>
        sandcastle.run({
          cwd: request.cwd,
          agent: request.agent,
          promptFile: request.promptFile,
          maxIterations: request.maxIterations,
          completionSignal: request.completionSignal,
          logging: { type: 'file', path: request.logPath },
          sandbox: request.sandbox ?? noSandbox(),
          ...(request.name !== undefined && { name: request.name }),
        }),
      );
      return { stdout: result.stdout, iterations: result.iterations.length };
    },
    claudeCode: (model, options) => sandcastle.claudeCode(model, options),
    opencode: (model, options) => sandcastle.opencode(model, options),
  };
};
