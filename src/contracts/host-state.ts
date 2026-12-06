import { z } from 'zod';

/**
 * Host state written by every tick to `FactoryConfig.hostStatePath` (`<FACTORY_HOME>/host.json`,
 * atomic write); Fractory Manager and `fractory status` read it. Bump HOST_STATE_VERSION on any
 * breaking change. Readings are taken only on ticks with a queued Run; `held` is false whenever
 * nothing is queued.
 */
export const HOST_STATE_VERSION = 1;

export const HostStateSchema = z.object({
  version: z.literal(HOST_STATE_VERSION),
  held: z.boolean(),
  /** Why the queue is Held, e.g. "Docker memory 0.8 GB free < 1 GB". */
  reason: z.string().optional(),
  /** When the current hold began. */
  heldSince: z.string().datetime().optional(),
  readings: z
    .object({
      /** How busy the CPU is, 0..1 (`HostLoad.loadPerCore`). */
      loadPerCore: z.number().optional(),
      /** 1-minute load average per core, uncapped (`HostLoad.loadAvgPerCore`). */
      loadAvgPerCore: z.number().optional(),
      /** Memory the system can hand out without swapping, in GB (`HostLoad.hostMemoryFreeGb`). */
      hostMemoryFreeGb: z.number().optional(),
      /** Swap-out rate over a short sample, in MB/s (`HostLoad.swapOutMbPerSec`). */
      swapOutMbPerSec: z.number().optional(),
      dockerMemoryFreeGb: z.number().optional(),
      /** Free space on the disk holding the factory, in GB (`HostLoad.diskFreeGb`). */
      diskFreeGb: z.number().optional(),
      dockerReachable: z.boolean(),
      checkedAt: z.string().datetime(),
    })
    .optional(),
  /**
   * Held Tickets: Ready Tickets the tick did not queue because of their blockers. Each names its
   * repository and the blockers holding it (refs, or the relation as written when it is not a
   * ref); `holds` says why each blocker holds it. Optional: still version 1.
   */
  heldTickets: z
    .array(
      z.object({
        repoPath: z.string(),
        ticketRef: z.string(),
        blockers: z.array(z.string()).min(1),
        holds: z
          .array(z.object({ blocker: z.string(), reason: z.string().min(1) }))
          .min(1)
          .optional(),
      }),
    )
    .optional(),
  /**
   * Set while Fractory's own checkout could not take its latest update: the rebuild step that
   * failed, so the checkout went back to `from` instead of `to`. Cleared by the next update that
   * passes, or when the checkout is up to date. Optional: still version 1.
   */
  selfUpdate: z
    .object({
      repoPath: z.string(),
      failedStep: z.string().min(1),
      from: z.string(),
      to: z.string(),
      at: z.string().datetime(),
    })
    .optional(),
  /** Runs still waiting to start when the tick ended. */
  queued: z.number().int().min(0),
  updatedAt: z.string().datetime(),
});
export type HostState = z.infer<typeof HostStateSchema>;
