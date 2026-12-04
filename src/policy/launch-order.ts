/** What the launch order needs of a queued Run. */
export interface Queued {
  repoPath: string;
  createdAt: string;
}

/**
 * The order queued Runs are offered to the launch gate. Launch groups come first, as before.
 * Within a group, repositories take turns: the next Run comes from the repository with the
 * fewest Runs running or already ahead of it in this order, and a tie goes to the oldest Run.
 * So one busy repository cannot starve the others, and a single repository keeps its
 * `createdAt` order.
 */
export const fairLaunchOrder = <T extends Queued>(
  queued: readonly T[],
  groupOf: (run: T) => number,
  runningByRepo: ReadonlyMap<string, number>,
): T[] => {
  const load = new Map(runningByRepo);
  const sorted = [...queued].sort(
    (a, b) => groupOf(a) - groupOf(b) || a.createdAt.localeCompare(b.createdAt),
  );
  const order: T[] = [];
  let start = 0;
  while (start < sorted.length) {
    const group = groupOf(sorted[start] as T);
    let end = start;
    while (end < sorted.length && groupOf(sorted[end] as T) === group) end++;
    // Each repository's Runs in this group, oldest first.
    const lanes = new Map<string, T[]>();
    for (const run of sorted.slice(start, end)) {
      const lane = lanes.get(run.repoPath);
      if (lane) lane.push(run);
      else lanes.set(run.repoPath, [run]);
    }
    for (let left = end - start; left > 0; left--) {
      let pick: { repo: string; head: T; load: number } | undefined;
      for (const [repo, lane] of lanes) {
        const head = lane[0];
        if (head === undefined) continue;
        const repoLoad = load.get(repo) ?? 0;
        if (
          pick === undefined ||
          repoLoad < pick.load ||
          (repoLoad === pick.load && head.createdAt < pick.head.createdAt)
        ) {
          pick = { repo, head, load: repoLoad };
        }
      }
      if (pick === undefined) break;
      lanes.get(pick.repo)?.shift();
      load.set(pick.repo, pick.load + 1);
      order.push(pick.head);
    }
    start = end;
  }
  return order;
};
