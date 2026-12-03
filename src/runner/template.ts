import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Where a repository keeps its pull request template, first match wins. */
export const PULL_REQUEST_TEMPLATE_PATHS = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
] as const;

const TEMPLATE_DIRECTORY = '.github/PULL_REQUEST_TEMPLATE';

/**
 * The repository's pull request template text, or undefined when it has none. A directory of
 * several templates is not used: `log` is told it exists. A read error other than "absent" throws.
 */
export const findPullRequestTemplate = async (
  root: string,
  log: (line: string) => Promise<void>,
): Promise<string | undefined> => {
  for (const path of PULL_REQUEST_TEMPLATE_PATHS) {
    try {
      const text = await readFile(join(root, path), 'utf8');
      if (text.trim() !== '') return text;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EISDIR' && code !== 'ENOTDIR') throw error;
    }
  }
  const directory = await stat(join(root, TEMPLATE_DIRECTORY)).catch(() => undefined);
  if (directory?.isDirectory()) {
    await log(`${TEMPLATE_DIRECTORY}/ holds several templates; none is used for the pull request`);
  }
  return undefined;
};
