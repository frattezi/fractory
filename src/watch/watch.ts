import type { Finding } from '../contracts/finding.ts';
import type { HostState } from '../contracts/host-state.ts';
import type { RunRecord } from '../contracts/run.ts';
import { stallFindings } from '../doctor/stall.ts';

export interface WatchDeps {
  listRuns: () => Promise<RunRecord[]>;
  readHostState: () => Promise<HostState | undefined>;
  home: string;
  maxConcurrentRuns: number;
  wait: (ms: number) => Promise<void>;
  now: () => Date;
}

/**
 * Polls the stall checks until one yields a Finding, which it returns, or until `timeoutMs`
 * passes, which returns undefined. A poll whose read fails proves nothing and is tried again.
 */
export const watch = async (
  deps: WatchDeps,
  options: { pollMs: number; timeoutMs: number },
): Promise<Finding | undefined> => {
  const deadline = deps.now().getTime() + options.timeoutMs;
  for (;;) {
    try {
      const [runs, host] = await Promise.all([
        deps.listRuns(),
        deps.readHostState().catch(() => undefined),
      ]);
      const [first] = stallFindings({
        runs,
        host,
        home: deps.home,
        now: deps.now(),
        maxConcurrentRuns: deps.maxConcurrentRuns,
      });
      if (first) return first;
    } catch {
      // Unreadable registry this poll: not a stall.
    }
    if (deps.now().getTime() + options.pollMs > deadline) return undefined;
    await deps.wait(options.pollMs);
  }
};
