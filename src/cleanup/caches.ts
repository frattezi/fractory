import { join } from 'node:path';
import type { RepoConfig } from '../contracts/repo-config.ts';
import type { RunRecord } from '../contracts/run.ts';
import type { Exec } from '../github/exec.ts';
import type { Logger } from '../trigger/support.ts';

const BYTES_PER_GB = 1024 ** 3;

/** The cache pass starts by itself when free disk falls below this many times `minDiskFreeGb`. */
export const AUTO_CLEAN_FACTOR = 2;

/** Free GB below which the cache pass runs by itself (and `doctor` reports it). */
export const autoCleanThresholdGb = (minDiskFreeGb: number): number =>
  minDiskFreeGb * AUTO_CLEAN_FACTOR;

export interface CachePassDeps {
  repos: string[];
  /** Every Run record; one `Publishing` its branch blocks the steps of the tools its repo uses. */
  runs: RunRecord[];
  loadRepoConfig: (repoPath: string) => Promise<RepoConfig>;
  /** `docker`, `go`, ... `rejects` on a non-zero exit. */
  exec: Exec;
  /** Whether the tool is installed; a failed answer is not "absent", so it must throw instead. */
  hasTool: (tool: string) => Promise<boolean>;
  pathExists: (path: string) => Promise<boolean>;
  /** Free bytes on the factory's disk; a step's freed size is the difference around it. */
  freeBytes: () => Promise<number>;
  log: Logger;
}

export interface CacheStepResult {
  step: string;
  /** `freed` when the step ran; `skipped` says why in `reason`. */
  status: 'freed' | 'skipped';
  freedBytes?: number;
  reason?: string;
}

export interface CachePassResult {
  steps: CacheStepResult[];
  /** Docker image references removed. */
  imagesRemoved: string[];
  imagesKept: { image: string; reason: string }[];
}

interface Step {
  name: string;
  tool: string;
  /** Files whose presence in a repository means it uses the tool. */
  markers: string[];
  /** True when every repository with a configured `sandboxImage` uses it. */
  usedBySandbox?: boolean;
  args: string[];
}

const STEPS: Step[] = [
  { name: 'go build cache', tool: 'go', markers: ['go.mod'], args: ['clean', '-cache'] },
  {
    name: 'pnpm store',
    tool: 'pnpm',
    markers: ['pnpm-lock.yaml'],
    args: ['store', 'prune'],
  },
  {
    name: 'docker build cache',
    tool: 'docker',
    markers: [],
    usedBySandbox: true,
    args: ['builder', 'prune', '-f'],
  },
  {
    name: 'uv cache',
    tool: 'uv',
    markers: ['uv.lock', 'pyproject.toml'],
    args: ['cache', 'prune'],
  },
];

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The safe remedies, one per tool: each skipped (and reported so) when the tool is missing, a Run
 * of a repository that uses it is publishing, or the tool refuses (a locked cache). Docker images
 * are removed only when neither a configured `sandboxImage` nor in use. Never throws on a step.
 */
export const cleanCaches = async (deps: CachePassDeps): Promise<CachePassResult> => {
  const { log } = deps;
  const result: CachePassResult = { steps: [], imagesRemoved: [], imagesKept: [] };

  // Which repositories use which tool, and the sandbox images they name. A repo whose config
  // cannot be read is unknown, not unused: it blocks every step and keeps every image.
  const configs = new Map<string, RepoConfig | undefined>();
  for (const repo of deps.repos) {
    configs.set(repo, await deps.loadRepoConfig(repo).catch(() => undefined));
  }
  const unknownRepo = [...configs.values()].some((c) => c === undefined);
  const publishing = new Set(
    deps.runs
      .filter((r) => r.status === 'running' && r.activity?.name === 'Publishing')
      .map((r) => r.repoPath),
  );

  const blockedBy = async (step: Step): Promise<string | undefined> => {
    for (const repo of publishing) {
      const config = configs.get(repo);
      const uses =
        config === undefined ||
        (step.usedBySandbox && config.sandboxImage !== undefined) ||
        (
          await Promise.all(
            step.markers.map((m) => deps.pathExists(join(repo, m)).catch(() => true)),
          )
        ).some(Boolean);
      if (uses) return `a Run of ${repo} is publishing`;
    }
    return undefined;
  };

  const measure = async (run: () => Promise<void>): Promise<number> => {
    const before = await deps.freeBytes().catch(() => undefined);
    await run();
    const after = await deps.freeBytes().catch(() => undefined);
    return before === undefined || after === undefined ? 0 : Math.max(0, after - before);
  };

  const skip = (step: string, reason: string): void => {
    result.steps.push({ step, status: 'skipped', reason });
    log.info(`cache pass skipped ${step}: ${reason}`);
  };

  for (const step of STEPS) {
    try {
      if (!(await deps.hasTool(step.tool))) {
        skip(step.name, `${step.tool} is not installed`);
        continue;
      }
      const blocked = await blockedBy(step);
      if (blocked) {
        skip(step.name, blocked);
        continue;
      }
      const freedBytes = await measure(async () => {
        await deps.exec(step.tool, step.args);
      });
      result.steps.push({ step: step.name, status: 'freed', freedBytes });
    } catch (error) {
      skip(step.name, `${step.tool} refused: ${message(error)}`);
    }
  }

  await pruneImages(deps, configs, unknownRepo, publishing.size > 0, result, measure);
  return result;
};

const pruneImages = async (
  deps: CachePassDeps,
  configs: Map<string, RepoConfig | undefined>,
  unknownRepo: boolean,
  anyPublishing: boolean,
  result: CachePassResult,
  measure: (run: () => Promise<void>) => Promise<number>,
): Promise<void> => {
  const name = 'docker images';
  const skip = (reason: string): void => {
    result.steps.push({ step: name, status: 'skipped', reason });
    deps.log.info(`cache pass skipped ${name}: ${reason}`);
  };
  try {
    if (!(await deps.hasTool('docker'))) return skip('docker is not installed');
    if (unknownRepo)
      return skip('a repository config could not be read, so its sandboxImage is unknown');
    if (anyPublishing) return skip('a Run is publishing');

    const sandbox = new Set(
      [...configs.values()].flatMap((c) => (c?.sandboxImage ? [c.sandboxImage] : [])),
    );
    const inUse = new Set(
      (await deps.exec('docker', ['ps', '-a', '--format', '{{.Image}}']))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    );
    // One row per image reference: "<ref>\t<id>". An image is kept when any of its references,
    // or its id, is a sandbox image or is in use, so a second tag never exposes it.
    const byId = new Map<string, string[]>();
    for (const line of (
      await deps.exec('docker', [
        'image',
        'ls',
        '--no-trunc',
        '--format',
        '{{.Repository}}:{{.Tag}}\t{{.ID}}',
      ])
    ).split('\n')) {
      const [ref, id] = line.trim().split('\t');
      if (ref && id) byId.set(id, [...(byId.get(id) ?? []), ref]);
    }
    const doomed: { id: string; refs: string[] }[] = [];
    for (const [id, refs] of byId) {
      const label = refs.filter((r) => r !== '<none>:<none>').join(', ') || id;
      const known = (set: Set<string>): boolean =>
        set.has(id) ||
        set.has(id.replace(/^sha256:/, '').slice(0, 12)) ||
        refs.some((r) => set.has(r));
      if (known(sandbox))
        result.imagesKept.push({ image: label, reason: 'configured sandboxImage' });
      else if (known(inUse))
        result.imagesKept.push({ image: label, reason: 'in use by a container' });
      else doomed.push({ id, refs });
    }
    const freedBytes = await measure(async () => {
      for (const { id, refs } of doomed) {
        const tagged = refs.filter((r) => r !== '<none>:<none>');
        const label = tagged.join(', ') || id;
        try {
          await deps.exec('docker', ['rmi', ...(tagged.length > 0 ? tagged : [id])]);
          result.imagesRemoved.push(label);
        } catch (error) {
          result.imagesKept.push({
            image: label,
            reason: `docker refused removal: ${message(error)}`,
          });
        }
      }
    });
    result.steps.push({ step: name, status: 'freed', freedBytes });
  } catch (error) {
    skip(`docker refused: ${message(error)}`);
  }
};

/**
 * Runs the cache pass when free disk is below the automatic threshold. An unreadable disk proves
 * nothing and starts nothing. Returns undefined when it did not run.
 */
export const cleanCachesWhenLow = async (
  deps: CachePassDeps,
  minDiskFreeGb: number,
): Promise<CachePassResult | undefined> => {
  const free = await deps.freeBytes().catch(() => undefined);
  if (free === undefined || free / BYTES_PER_GB >= autoCleanThresholdGb(minDiskFreeGb)) return;
  deps.log.info(`free disk ${(free / BYTES_PER_GB).toFixed(1)} GB is low: cleaning caches`);
  return cleanCaches(deps);
};

const gb = (bytes: number): string => `${(bytes / BYTES_PER_GB).toFixed(1)} GB`;

export const formatCachePass = (r: CachePassResult): string =>
  [
    'Caches:',
    ...r.steps.map((s) =>
      s.status === 'freed'
        ? `  ${s.step}: freed ${gb(s.freedBytes ?? 0)}`
        : `  ${s.step}: skipped (${s.reason})`,
    ),
    ...r.imagesRemoved.map((i) => `  image removed: ${i}`),
    ...r.imagesKept.map((i) => `  image kept: ${i.image} (${i.reason})`),
  ].join('\n');
