import { z } from 'zod';

/** Committed at `<repo>/.fractory.json`. The Mode belongs to the repository, never to a session. */
export const REPO_CONFIG_FILE = '.fractory.json';

export const ModeSchema = z.enum(['work', 'personal']);
export type Mode = z.infer<typeof ModeSchema>;

export const TicketSourceConfigSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('github'),
    /** `owner/name` */
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  }),
  z.object({
    kind: z.literal('jira'),
    /** e.g. `https://acme.atlassian.net` */
    baseUrl: z.string().url(),
    projectKey: z.string().min(1),
    /** Jira status names mapped to Fractory Ticket statuses. */
    statuses: z.object({
      ready: z.string(),
      inProgress: z.string(),
      inReview: z.string(),
      done: z.string(),
    }),
  }),
]);
export type TicketSourceConfig = z.infer<typeof TicketSourceConfigSchema>;

/**
 * Seconds a Run's agent may print nothing before Sandcastle stops it. Long enough for a quiet test
 * suite, a `-race` run or a container build to finish; Sandcastle's own 600 is not.
 */
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 1800;
/** A day: anything longer is a hung Run, not a slow suite. */
export const MAX_IDLE_TIMEOUT_SECONDS = 86_400;

/** What a worker may load (skill directory names) and the Markdown rules appended to its prompt. */
export const ContextProfileSchema = z.object({
  skills: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).default([]),
  rules: z.array(z.string().regex(/^(?!\/)(?!.*\.\.)[\w./-]+\.md$/)).default([]),
});
export type ContextProfile = z.infer<typeof ContextProfileSchema>;

export const PATTERN_PLACEHOLDERS = ['key', 'title', 'slug'] as const;

/** A template with at least one placeholder, every one of them a known name. */
const PatternSchema = z.string().superRefine((pattern, ctx) => {
  const names = [...pattern.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1] ?? '');
  const unknown = names.find((n) => !(PATTERN_PLACEHOLDERS as readonly string[]).includes(n));
  if (names.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'pattern must contain at least one placeholder' });
  } else if (unknown !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `unknown placeholder {${unknown}}; use {key}, {title} or {slug}`,
    });
  }
});

export const ConventionsSchema = z.object({
  titlePattern: PatternSchema.optional(),
  branchPattern: PatternSchema.optional(),
});
export type Conventions = z.infer<typeof ConventionsSchema>;

/** OpenCode models are named `<provider>/<model>`; Claude models carry no slash. */
export const isOpenCodeModel = (model: string): boolean => model.includes('/');

export const RepoConfigSchema = z
  .object({
    mode: ModeSchema,
    ticketSource: TicketSourceConfigSchema,
    /** Whether the repository has automated checks on pull requests. */
    hasCi: z.boolean(),
    /** Personal Mode only: opt into the Ticket Gate. Ignored in Work Mode, where it is always on. */
    ticketGate: z.boolean().default(false),
    baseBranch: z.string().default('main'),
    /** Docker image the Run's sandbox uses. */
    sandboxImage: z.string().optional(),
    /** Agent iterations before a Run stops with `budget-exhausted`. */
    maxIterations: z.number().int().positive().default(10),
    /**
     * Seconds the agent may be silent (no output at all, e.g. while it waits on the test suite)
     * before the Run is stopped for silence. Passed to Sandcastle as `idleTimeoutSeconds`.
     */
    idleTimeoutSeconds: z
      .number()
      .int()
      .positive()
      .max(MAX_IDLE_TIMEOUT_SECONDS)
      .default(DEFAULT_IDLE_TIMEOUT_SECONDS),
    /**
     * Where the repository's own `pre-push` hook runs when a Run publishes: `sandbox` (default) in
     * a container of the Run's image under its CPU share, `host` for a hook that needs the host.
     */
    prePushHook: z.enum(['sandbox', 'host']).default('sandbox'),
    /** The flow a Run executes: a file `flows/<flow>.ts` in Fractory. */
    flow: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .default('build'),
    /** `fractory rebuild`: shell commands run in order from the repo root. Absent means none. */
    rebuild: z.array(z.string().min(1)).optional(),
    /** The model a Run uses when the caller and `FRACTORY_MODEL` name none. Absent keeps the default. */
    model: z.string().min(1).optional(),
    /** Title and branch templates over `{key}`, `{title}` and `{slug}`. */
    conventions: ConventionsSchema.optional(),
    /** Personal Mode only: Recovery Runs per original failure; absent means 2, zero turns them off. */
    recovery: z.object({ maxAttempts: z.number().int().nonnegative() }).optional(),
    pullRequest: z.object({ draft: z.boolean().optional() }).optional(),
    /** Named Context Profiles. Absent means none. */
    contextProfiles: z.record(z.string(), ContextProfileSchema).optional(),
    /** Flow name to the name of a profile in `contextProfiles`. Absent means no Flow has one. */
    flowContext: z.record(z.string(), z.string()).optional(),
  })
  .superRefine((config, ctx) => {
    if (config.mode === 'work' && config.model !== undefined && isOpenCodeModel(config.model)) {
      ctx.addIssue({
        code: 'custom',
        path: ['model'],
        message: `model "${config.model}" is an OpenCode model; Work Mode allows Claude only`,
      });
    }
    for (const [flow, profile] of Object.entries(config.flowContext ?? {})) {
      if (!config.contextProfiles || !(profile in config.contextProfiles)) {
        ctx.addIssue({
          code: 'custom',
          path: ['flowContext', flow],
          message: `Context Profile "${profile}" is not declared in contextProfiles`,
        });
      }
    }
  });
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

/**
 * Work Mode always reviews code. Personal Mode never does: the owner decided merges are not a
 * Gate for personal projects, with or without CI (ADR 0005).
 */
export const requiresPrGate = (config: RepoConfig): boolean => config.mode === 'work';

export const requiresTicketGate = (config: RepoConfig): boolean =>
  config.mode === 'work' || config.ticketGate;

/** Absent, a pull request opens as a draft in Work Mode and ready for review in Personal Mode. */
export const pullRequestIsDraft = (config: RepoConfig): boolean =>
  config.pullRequest?.draft ?? config.mode === 'work';

export const DEFAULT_RECOVERY_ATTEMPTS = 2;

/** Recovery Runs that may follow one failure: always 0 in Work Mode (Spec 0011). */
export const recoveryLimit = (config: RepoConfig): number =>
  config.mode === 'work' ? 0 : (config.recovery?.maxAttempts ?? DEFAULT_RECOVERY_ATTEMPTS);
