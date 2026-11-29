import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  type PullRequestSnapshot,
  PullRequestSnapshotSchema,
} from '../contracts/pull-request-snapshot.ts';

/** Atomic write (tmp file + rename): Fractory Manager never sees a half-written file. */
export const writePullRequestSnapshot = async (
  path: string,
  snapshot: PullRequestSnapshot,
): Promise<void> => {
  const valid = PullRequestSnapshotSchema.parse(snapshot);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(valid, null, 2)}\n`);
  await rename(tmp, path);
};
