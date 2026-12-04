import { z } from 'zod';

const RunListSchema = z.array(z.object({ databaseId: z.number().int() }));
const JobsSchema = z.object({
  jobs: z.array(
    z.object({
      databaseId: z.number().int(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullish(),
    }),
  ),
});

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);

/**
 * The log of every completed, failed job of the head commit's workflow run, loaded job by job:
 * `gh run view --log-failed` on the whole run refuses while any other job is still going.
 * `undefined` when no failed job has a log yet. A failed read throws; it proves nothing.
 */
export const loadFailedCiLog = async (
  gh: (args: string[]) => Promise<string>,
  headSha: string,
): Promise<string | undefined> => {
  const list = RunListSchema.parse(
    JSON.parse(
      await gh(['run', 'list', '--commit', headSha, '--json', 'databaseId', '--limit', '1']),
    ),
  );
  const id = list[0]?.databaseId;
  if (id === undefined) throw new Error('no workflow run for that commit');
  const { jobs } = JobsSchema.parse(
    JSON.parse(await gh(['run', 'view', String(id), '--json', 'jobs'])),
  );
  const logs: string[] = [];
  for (const job of jobs) {
    if (job.status.toUpperCase() !== 'COMPLETED') continue;
    if (!FAILED.has((job.conclusion ?? '').toUpperCase())) continue;
    const log = await gh(['run', 'view', '--job', String(job.databaseId), '--log-failed']);
    if (log.trim() !== '') logs.push(`## ${job.name}\n${log}`);
  }
  return logs.length > 0 ? logs.join('\n') : undefined;
};
