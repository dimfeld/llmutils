import * as path from 'node:path';
import * as z from 'zod/v4';
import { DEFAULT_EXECUTOR } from './constants.js';
import {
  ClaudeCodeExecutorName,
  CodexCliExecutorName,
  claudeCodeReasoningEffortSchema,
  claudeCodeOptionsSchema,
  codexReasoningLevelSchema,
  codexCliOptionsSchema,
} from './executors/schemas.js';
import { branchPrefixSchema } from './branch_prefix.js';
import {
  SLACK_DAILY_DIGEST_WEEKDAYS,
  SLACK_DAILY_DIGEST_TIME_PATTERN,
  isValidIanaTimeZone,
} from '../common/slack/slack_daily_digest_config.js';
import { RESERVED_TIM_ENVIRONMENT_VARIABLE_SET } from './environment_templates.js';
import { HOST_ID_PATTERN } from './runner/protocol.js';

const subagentDifficultyModelsSchema = z
  .object({
    low: z
      .object({ claude: z.string().optional(), codex: z.string().optional() })
      .strict()
      .optional(),
    high: z
      .object({ claude: z.string().optional(), codex: z.string().optional() })
      .strict()
      .optional(),
  })
  .strict()
  .optional()
  .describe('Model overrides by difficulty and executor; omitted difficulty uses high');

/**
 * Schema for a single command to be executed after applying changes.
 */
export const postApplyCommandSchema = z.object({
  /** User-friendly title for logging purposes. */
  title: z.string(),
  /** The command string to execute. */
  command: z.string(),
  /** Optional working directory for the command. Defaults to the repository root. */
  workingDirectory: z.string().optional(),
  /** Optional environment variables for the command. */
  env: z.record(z.string(), z.string()).optional(),
  /** Whether to allow the command to fail without stopping the process. Defaults to false. */
  allowFailure: z.boolean().optional().default(false),
  /** Whether to hide command output only the command succeeds. Defaults to false. */
  hideOutputOnSuccess: z.boolean().optional().default(false),
});

export const lifecycleCommandContextSchema = z.enum([
  'agent',
  'review',
  'proof',
  'pr-fix',
  'ci-fix',
  'shell',
  'autoreview',
]);
export type LifecycleCommandContext = z.infer<typeof lifecycleCommandContextSchema>;

export const lifecycleCommandSchema = z
  .object({
    title: z.string(),
    command: z
      .string()
      .optional()
      .describe(
        'Command to run at startup. Omit to declare a shutdown-only command (requires a shutdown command).'
      ),
    mode: z
      .enum(['run', 'daemon'])
      .optional()
      .describe(
        'Whether to run the command and wait for it to finish or run it in the background.'
      ),
    check: z
      .string()
      .optional()
      .describe('Command to check if a daemon mode lifecycle command has finished initializting'),
    shutdown: z.string().optional().describe('Command to shutdown a daemon mode lifecycle command'),
    workingDirectory: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    allowFailure: z.boolean().optional(),
    onlyWorkspaceType: z.enum(['auto', 'standard', 'primary']).optional(),
    runIn: z
      .array(lifecycleCommandContextSchema)
      .optional()
      .describe(
        'Optional list of command contexts in which this lifecycle command should run. Omit to run in all contexts.'
      ),
  })
  .superRefine((cmd, ctx) => {
    if (!cmd.command && !cmd.shutdown) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A lifecycle command must define "command", "shutdown", or both.',
        path: ['command'],
      });
    }

    if (!cmd.command && cmd.mode === 'daemon') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A daemon-mode lifecycle command requires a "command" to run.',
        path: ['command'],
      });
    }
  });

export const subprocessMonitorMatcherSchema = z.union([
  z.string().min(1),
  z
    .object({
      regex: z.string().min(1),
      flags: z.string().optional(),
    })
    .strict(),
]);

export const subprocessMonitorRuleSchema = z
  .object({
    match: z.union([
      subprocessMonitorMatcherSchema,
      z.array(subprocessMonitorMatcherSchema).min(1),
    ]),
    timeoutSeconds: z.number().int().positive(),
    description: z.string().optional(),
  })
  .strict();

/**
 * Schema for notification command configuration.
 */
export const notificationCommandSchema = z
  .object({
    /** The command string to execute. */
    command: z.string().optional(),
    /** Optional working directory for the command. Defaults to the repository root. */
    workingDirectory: z.string().optional(),
    /** Optional environment variables for the command. */
    env: z.record(z.string(), z.string()).optional(),
    /** Whether notifications are enabled. */
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * Schema for workspace creation configuration.
 */
export const workspaceCreationConfigSchema = z.object({
  /**
   * Method to use for cloning/copying the repository.
   * - 'git': Standard git clone (default)
   * - 'cp': Copy using cp command (requires sourceDirectory)
   * - 'cow': Copy using filesystem copy-on-write/reflink when supported (requires sourceDirectory)
   * - 'mac-cow': Alias for 'cow'
   */
  cloneMethod: z.enum(['git', 'cp', 'cow', 'mac-cow']).optional(),
  /**
   * URL of the repository to clone.
   * Required for 'git' method. If not provided for git method, it will be inferred from the current repository's remote origin.
   */
  repositoryUrl: z.string().optional(),
  /**
   * Local source directory to copy from.
   * Required for 'cp', 'cow', and 'mac-cow' methods. Should be an absolute path or relative to the main repository root.
   */
  sourceDirectory: z.string().optional(),
  /**
   * Directory where clones should be created.
   * Defaults to a project-specific directory under the tim data directory.
   * Can be an absolute path or relative to the main repository root.
   */
  cloneLocation: z.string().optional(),
  /**
   * Array of commands to run after a clone is created and a new branch is checked out.
   */
  postCloneCommands: z.array(postApplyCommandSchema).optional(),
  /**
   * Array of commands to run when reusing an existing workspace after it is prepared.
   */
  workspaceUpdateCommands: z.array(postApplyCommandSchema).optional(),
  /**
   * Whether creating/reusing workspaces should create/check out a task branch.
   * Defaults to true when unspecified.
   */
  createBranch: z.boolean().optional(),
  /**
   * Additional glob patterns to copy when using filesystem-based clone methods.
   * Allows including files that are normally ignored by Git.
   */
  copyAdditionalGlobs: z.array(z.string()).optional(),
  /**
   * Defaults to true. Auto-selection only uses and creates workspaces of type 'auto'.
   * Set to false to allow standard workspaces when the repository has no auto workspaces.
   */
  requireAutoType: z.boolean().optional(),
});

export type WorkspaceCreationConfig = z.infer<typeof workspaceCreationConfigSchema>;

/**
 * Schema for automatic cleanup of 'auto' type workspaces.
 * Defaults are applied in `resolveWorkspaceCleanupSettings()`, not here.
 */
export const workspaceCleanupConfigSchema = z
  .object({
    /** Whether automatic workspace cleanup runs. Defaults to true. */
    enabled: z.boolean().optional(),
    /**
     * Number of days after creation before an 'auto' workspace is disabled for
     * auto-selection. Defaults to 7.
     */
    disableAfterDays: z.number().nonnegative().optional(),
    /**
     * Number of days after a workspace is disabled before its directory is deleted.
     * Defaults to 3.
     */
    deleteAfterDays: z.number().nonnegative().optional(),
  })
  .strict();

export type WorkspaceCleanupConfig = z.infer<typeof workspaceCleanupConfigSchema>;

export const slackWorkspaceConfigSchema = z
  .object({
    token: z.string().optional(),
    reviewNotifier: z
      .object({
        enabled: z.boolean().optional(),
      })
      .strict()
      .optional(),
    dailyDigest: z
      .object({
        enabled: z.boolean().optional(),
        time: z
          .string()
          .regex(
            SLACK_DAILY_DIGEST_TIME_PATTERN,
            'Slack dailyDigest.time must be HH:MM in 24-hour time (e.g. "00:00", "09:30")'
          )
          .optional(),
        timezone: z
          .string()
          .refine(isValidIanaTimeZone, {
            message:
              'Slack dailyDigest.timezone must be a valid IANA time zone (e.g. "America/New_York")',
          })
          .optional(),
        staleAfterHours: z.number().positive().optional(),
        weekdays: z
          .array(z.enum(SLACK_DAILY_DIGEST_WEEKDAYS))
          .min(1, 'Slack dailyDigest.weekdays must include at least one weekday')
          .optional(),
        reviewGroups: z
          .array(
            z
              .object({
                name: z.string().min(1, 'Slack dailyDigest.reviewGroups[].name must not be empty'),
                label: z
                  .string()
                  .min(1, 'Slack dailyDigest.reviewGroups[].label must not be empty'),
              })
              .strict()
          )
          .min(1, 'Slack dailyDigest.reviewGroups must include at least one group')
          .optional(),
        defaultGroupName: z
          .string()
          .min(1, 'Slack dailyDigest.defaultGroupName must not be empty')
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const slackConfigSchema = z
  .object({
    workspaces: z.record(z.string(), slackWorkspaceConfigSchema).optional(),
  })
  .strict();

export const runnerConfigSchema = z
  .object({
    serverUrl: z
      .url({ protocol: /^wss?$/ })
      .optional()
      .describe('WebSocket URL of the tim server, for example ws://server.tailnet:8123'),
    hostId: z
      .string()
      .regex(HOST_ID_PATTERN, 'Use lowercase letters, digits, "-", "_", or "."; at most 64')
      .optional()
      .describe('ID of this host, as registered on the server with `tim host add`'),
    name: z.string().min(1).optional().describe('Display name of this host'),
    token: z.string().min(1).optional().describe('Host token from `tim host add`'),
    managed: z
      .boolean()
      .optional()
      .describe(
        'True on a machine that the server created. It gets GitHub tokens from the server, and never uses a personal token.'
      ),
  })
  .strict();

export type RunnerConfig = z.infer<typeof runnerConfigSchema>;

export const MANAGED_MACHINE_PROVIDERS = ['sprites'] as const;
export type ManagedMachineProvider = (typeof MANAGED_MACHINE_PROVIDERS)[number];

export const DEFAULT_MANAGED_MACHINE_IDLE_MINUTES = 5;
export const DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS = 24;
export const DEFAULT_MANAGED_MACHINE_MAX_ACTIVE = 3;

const absolutePathSchema = z
  .string()
  .refine((value) => path.isAbsolute(value), 'The path must be absolute');

/** Names a secret. It never contains the secret. */
export const credentialReferenceSchema = z
  .union([
    z
      .object({
        env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Must be an environment variable name'),
      })
      .strict(),
    z.object({ file: absolutePathSchema }).strict(),
  ])
  .describe(
    'Where to read a secret: exactly one of `env` (variable name) or `file` (absolute path)'
  );

export type CredentialReference = z.infer<typeof credentialReferenceSchema>;

const spritesProviderSchema = z
  .object({
    organization: z.string().min(1).optional().describe('Sprites organization'),
    token: credentialReferenceSchema.optional(),
    idleMinutes: z
      .number()
      .positive()
      .optional()
      .describe(`Idle period of a machine. Default ${DEFAULT_MANAGED_MACHINE_IDLE_MINUTES}`),
    sleepRetentionHours: z
      .number()
      .positive()
      .optional()
      .describe(
        `Time to keep a sleeping machine. Default ${DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS}`
      ),
    maxActiveMachines: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(`Limit of active machines. Default ${DEFAULT_MANAGED_MACHINE_MAX_ACTIVE}`),
  })
  .strict();

/** Variables that tim controls on a managed machine, or that would give it a personal token. */
const RESERVED_MANAGED_VARIABLES = new Set([
  'PATH',
  'HOME',
  'ALLOW_ALL_TOOLS',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
]);

/** Home-relative paths that tim writes on a managed machine. */
const RESERVED_MANAGED_TARGETS = [
  '.gitconfig',
  '.config/tim',
  '.local/share/tim-runner',
  '.local/bin/tim',
  '.codex/auth.json',
];

const managedVariableNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Must be an environment variable name')
  .refine(
    (name) => !RESERVED_MANAGED_VARIABLES.has(name) && !name.startsWith('TIM_'),
    'This variable is reserved'
  );

/** Returns why a file target is not permitted, or null. */
function managedFileTargetProblem(target: string): string | null {
  if (!target.startsWith('~/')) return 'The target must start with "~/"';
  const relative = target.slice(2);
  if (relative.split('/').includes('..')) return 'The target must not contain ".."';
  const normalized = path.posix.normalize(relative);
  if (normalized === '.' || normalized.startsWith('/') || normalized.endsWith('/')) {
    return 'The target must name a file';
  }
  const reserved = RESERVED_MANAGED_TARGETS.some(
    (entry) => normalized === entry || normalized.startsWith(`${entry}/`)
  );
  return reserved ? 'tim controls this file, so it cannot be a target' : null;
}

const managedFileSchema = z
  .object({
    source: absolutePathSchema.describe('Absolute path of the file on the server'),
    target: z
      .string()
      .superRefine((target, context) => {
        const problem = managedFileTargetProblem(target);
        if (problem) context.addIssue({ code: 'custom', message: problem });
      })
      .describe('Path on the machine. It starts with "~/".'),
  })
  .strict();

const managedAgentsSchema = z
  .object({
    claudeCode: z
      .union([
        z.object({ oauthToken: credentialReferenceSchema }).strict(),
        z.object({ apiKey: credentialReferenceSchema }).strict(),
      ])
      .optional()
      .describe('Claude Code credential: exactly one of `oauthToken` or `apiKey`'),
    codex: z
      .union([
        z.object({ authFile: absolutePathSchema }).strict(),
        z.object({ apiKey: credentialReferenceSchema }).strict(),
      ])
      .optional()
      .describe('Codex credential: exactly one of `authFile` (auth.json) or `apiKey`'),
  })
  .strict();

export const managedMachinesConfigSchema = z
  .object({
    provider: z
      .enum(MANAGED_MACHINE_PROVIDERS)
      .optional()
      .describe('The enabled provider (`sprites` is Sprites 2). Unset disables managed machines.'),
    runnerUrl: z
      .url({ protocol: /^wss?$/ })
      .optional()
      .describe('WebSocket URL that managed machines use to reach this server'),
    timSourcePath: absolutePathSchema
      .optional()
      .describe('Absolute path of the tim source checkout used to build the runner'),
    tailscale: z
      .object({
        clientId: z.string().min(1).optional(),
        clientSecret: credentialReferenceSchema.optional(),
        tag: z
          .string()
          .regex(/^tag:[A-Za-z][A-Za-z0-9-]*$/, 'Must be "tag:<name>"')
          .optional(),
        tailnet: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    providers: z.object({ sprites: spritesProviderSchema.optional() }).strict().optional(),
    agents: managedAgentsSchema.optional(),
    environment: z
      .record(managedVariableNameSchema, credentialReferenceSchema)
      .optional()
      .describe('More environment variables of sessions and of the project setup script'),
    files: z.array(managedFileSchema).optional().describe('More files to copy to each machine'),
  })
  .strict();

export type ManagedMachinesConfig = z.infer<typeof managedMachinesConfigSchema>;

/** A path that stays inside the repository. This does not look at the filesystem. */
function isRepositoryRelativePath(value: string): boolean {
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    return false;
  }
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../');
}

export type SlackWorkspaceConfig = z.infer<typeof slackWorkspaceConfigSchema>;
export type SlackConfigInput = z.infer<typeof slackConfigSchema>;

export const githubWebhooksConfigSchema = z
  .object({
    planStatusUpdates: z
      .boolean()
      .optional()
      .describe('Whether GitHub webhook ingestion may automatically update linked plan statuses'),
    reviewGuideComments: z
      .boolean()
      .optional()
      .describe(
        'Whether to generate review guide comments on pull requests (default false). Gates both the manual command and the webhook auto-trigger.'
      ),
    reviewCommands: z
      .boolean()
      .optional()
      .describe(
        'Whether this machine responds to `/tim review` PR comments by posting an automatic review (default false). The project must also opt in with `tim pr review-command enable`.'
      ),
    ignoreSideEffectsBefore: z
      .string()
      .datetime()
      .optional()
      .describe(
        'Suppress webhook-derived outbound side effects, such as Slack review-request notifications and automatic review-guide comments, for events before this timestamp.'
      ),
  })
  .strict();

export type GitHubWebhooksConfigInput = z.infer<typeof githubWebhooksConfigSchema>;

export const inboxPrsConfigSchema = z
  .object({
    enabled: z
      .boolean()
      .optional()
      .describe(
        'Whether pull request inbox notifications are enabled. Defaults to true when GitHub webhooks are configured.'
      ),
    ignoreUsers: z
      .array(z.string())
      .optional()
      .describe(
        'GitHub usernames whose comments/reviews never create inbox items. Merged (concatenated and deduped) across global, repo, and local config. [bot]-suffixed logins are always ignored.'
      ),
  })
  .strict();

export const inboxConfigSchema = z
  .object({
    prs: inboxPrsConfigSchema.optional().describe('Pull request inbox notification behavior'),
  })
  .strict();

export type InboxConfigInput = z.infer<typeof inboxConfigSchema>;

export const proofGenerationSchema = z
  .object({
    mode: z
      .enum(['never', 'after-completion'])
      .optional()
      .describe('When to run proof generation during agent execution'),
    instructions: z
      .string()
      .optional()
      .describe('Project-specific prompt material for generating proof artifacts'),
    executor: z.string().optional().describe('Executor to use for proof generation'),
    model: z.string().optional().describe('Model to use for proof generation'),
    maxFixRounds: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Maximum number of fix sessions for proof failures. The default is 2, and 0 starts no fix session'
      ),
  })
  .strict();

export const prStackingSchema = z
  .object({
    autoStack: z
      .boolean()
      .optional()
      .describe('Enable automatic post-completion PR stacking; disabled when absent'),
    minChangedLines: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Minimum additions plus deletions required before the post-completion PR stacking phase runs'
      ),
    executor: z
      .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
      .optional()
      .describe('Executor to use for PR stacking'),
    model: z.string().optional().describe('Model to use for PR stacking'),
  })
  .strict();

/**
 * The media host routes from root and returns root-absolute signed URLs, so the configured
 * `baseUrl` must be origin-only: an http(s) URL with no credentials, no path prefix, no query,
 * and no fragment. A path-prefixed base would PUT to the prefix while the returned signed URL
 * resolves from root, producing comment URLs that do not match the upload endpoint.
 */
export function isOriginOnlyHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    (url.pathname === '/' || url.pathname === '') &&
    url.search === '' &&
    url.hash === ''
  );
}

export const mediaHostSchema = z
  .object({
    baseUrl: z.url().refine(isOriginOnlyHttpUrl, {
      message:
        'mediaHost.baseUrl must be an origin-only http(s) URL (no path, query, fragment, or credentials)',
    }),
  })
  .strict();

export interface MediaHostConfiguredConfig {
  mediaHost?: {
    baseUrl?: string;
  };
}

export function getMediaHostUploadConfig(
  config: MediaHostConfiguredConfig | null | undefined
): { baseUrl: string; apiKey: string } | null {
  const baseUrl = config?.mediaHost?.baseUrl;
  const apiKey = process.env.MEDIA_HOST_API_KEY;
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) return null;
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) return null;
  if (!isOriginOnlyHttpUrl(baseUrl)) return null;

  return { baseUrl, apiKey };
}

export function isMediaHostConfigured(
  config: MediaHostConfiguredConfig | null | undefined
): boolean {
  return getMediaHostUploadConfig(config) !== null;
}

const environmentVariableNameSchema = z
  .string()
  .regex(
    /^[A-Z_][A-Z0-9_]*$/,
    'Environment variable names must use uppercase letters, digits, and underscores, and must not start with a digit'
  );

export const timEnvironmentVariableNameSchema = environmentVariableNameSchema.refine(
  (name) => !RESERVED_TIM_ENVIRONMENT_VARIABLE_SET.has(name),
  {
    message: 'Reserved TIM built-in environment variables cannot be configured',
  }
);

export const timEnvironmentEntrySchema = z.union([
  z.string(),
  z
    .object({
      value: z.string(),
      precedence: z.enum(['override-dotenv']).optional(),
    })
    .strict(),
]);

export const timEnvironmentConfigSchema = z
  .record(timEnvironmentVariableNameSchema, timEnvironmentEntrySchema)
  .describe('Project-level environment variables rendered at process launch time');

/** Executor and model option shown by the web Chat dialog and Fix Unresolved dropdown. */
export const chatExecutorOptionSchema = z
  .object({
    executor: z
      .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
      .describe('Executor to use for the chat session'),
    model: z.string().min(1).optional().describe('Optional model to use for the chat session'),
  })
  .strict()
  .superRefine((options, ctx) => {
    // This check runs on each item only as a placeholder for the array-level
    // uniqueness check below.
    if (options.model?.trim() === '') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Model must not be empty',
        path: ['model'],
      });
    }
  });

const chatExecutorOptionsSchema = z
  .array(chatExecutorOptionSchema)
  .min(1)
  .superRefine((options, ctx) => {
    const seen = new Set<string>();
    for (const [index, option] of options.entries()) {
      const key = `${option.executor}:${option.model ?? ''}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Chat executor and model options must be unique',
          path: [index],
        });
      }
      seen.add(key);
    }
  });

/** A named prompt that the web Chat dialog can copy into its initial prompt field. */
export const chatPromptSchema = z
  .object({
    name: z.string().trim().min(1).describe('Name shown in the Chat dialog'),
    prompt: z.string().min(1).describe('Text to put in the initial prompt field'),
  })
  .strict();

const chatPromptsSchema = z.array(chatPromptSchema);

/**
 * Main configuration schema for tim.
 */
export const timConfigSchema = z
  .object({
    /** Executable to use for tim commands launched by the web UI. */
    timPath: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Executable path to use for tim commands launched by the web UI'),
    /** GitHub username used for project-wide PR filtering. */
    githubUsername: z.string().optional().describe('GitHub username for PR filtering'),
    /** Prefix to prepend to auto-generated branch names. */
    branchPrefix: branchPrefixSchema.optional(),
    /** Require a configured branch prefix for commands that create branches. */
    requireBranchPrefix: z
      .boolean()
      .optional()
      .describe(
        'If true, commands that create branches will fail unless a branchPrefix is configured (via repo config or project setting).'
      ),
    /** Retention threshold in days for artifact purge cleanup. */
    artifactRetentionDays: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Number of days to retain purge-eligible plan artifacts'),
    /** Stable ID of this machine. Read from the global config only. */
    nodeId: z
      .string()
      .min(1)
      .optional()
      .describe('Stable ID of this machine. It is used only in the global config.'),
    /** Connection settings for `tim runner`. Read from the global config only. */
    runner: runnerConfigSchema
      .optional()
      .describe(
        'Machine-local settings for `tim runner`, which connects this machine to a tim server. It is used only in the global config. Set it with `tim runner configure`.'
      ),
    /** Settings of the overseer agent. Read from the global config only. */
    overseer: z
      .object({
        directory: z
          .string()
          .refine(
            (value) => path.isAbsolute(value) || value.startsWith('~/'),
            'Must be an absolute path or a path that starts with "~/"'
          )
          .optional()
          .describe(
            'Directory of the overseer agent, which holds its memory. Default: `agents/overseer` in the tim configuration directory.'
          ),
      })
      .strict()
      .optional()
      .describe(
        'Machine-local settings of the overseer agent. It is used only in the global config.'
      ),
    /** Settings of server-created machines. Read from the global config only. */
    managedMachines: managedMachinesConfigSchema
      .optional()
      .describe(
        'Settings for machines that the server creates on a provider. It is used only in the global config.'
      ),
    managedMachineSetupScript: z
      .string()
      .min(1)
      .refine(
        isRepositoryRelativePath,
        'Must be a path inside the repository, relative to its root'
      )
      .optional()
      .describe(
        'Setup script of this project for managed machines, relative to the repository root. The project config sets it.'
      ),
    /** Old node sync section. The loader moves `sync.nodeId` to `nodeId` and drops the rest. */
    sync: z
      .unknown()
      .optional()
      .describe('Deprecated. Node sync was removed. Move `sync.nodeId` to the top-level `nodeId`.'),
    /** Slack workspace configuration for outbound review-request notifications. */
    slack: slackConfigSchema
      .optional()
      .describe('Machine-local Slack workspace configuration for outbound notifications'),
    /** GitHub webhook ingestion behavior. */
    githubWebhooks: githubWebhooksConfigSchema
      .optional()
      .describe('Machine-local GitHub webhook ingestion behavior'),
    /** PR shepherd bot settings. */
    shepherdBot: z
      .object({
        executor: z
          .enum(['codex-cli', 'claude-code'])
          .optional()
          .describe('Executor for shepherd bot runs (default codex-cli)'),
        model: z
          .string()
          .min(1)
          .optional()
          .describe('Model for shepherd bot runs (default gpt-6-luna)'),
        maxRunsPerHour: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Maximum shepherd bot runs per project per hour (default 60)'),
      })
      .strict()
      .optional()
      .describe('PR shepherd bot settings'),
    /** Issue triage bot settings. Per-project choices are in the `triageBot` project setting. */
    triageBot: z
      .object({
        executor: z
          .enum(['codex-cli', 'claude-code'])
          .optional()
          .describe('Executor for triage bot runs (default claude-code)'),
        model: z.string().min(1).optional().describe('Model for triage bot runs (default sonnet)'),
      })
      .strict()
      .optional()
      .describe('Issue triage bot settings'),
    /** `tim correct`: finds mistakes that repeat in review findings. */
    correct: z
      .object({
        authors: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Include the PRs of these GitHub logins (default: githubUsername). The value "all" includes every author'
          ),
        executor: z
          .enum(['codex-cli', 'claude-code'])
          .optional()
          .describe('Executor for grouping and proposals (default claude-code)'),
        model: z
          .string()
          .min(1)
          .optional()
          .describe('Model for grouping and proposals (default Claude Opus)'),
      })
      .strict()
      .optional()
      .describe('Settings for tim correct'),
    /**
     * Boardflow inbox. The web server polls the Boardflow inbox of the user and shows the
     * items in the Inbox tab. Set it in the global config, because one tim project handles
     * the whole inbox.
     */
    boardflowInbox: z
      .object({
        project: z
          .union([z.number().int().positive(), z.string().min(1)])
          .describe(
            'The tim project that handles the Boardflow inbox: a project ID or a repository ID (such as github.com__owner__repo)'
          ),
        pollIntervalSeconds: z
          .number()
          .int()
          .min(30)
          .max(3600)
          .optional()
          .describe('Seconds between inbox polls (default 120)'),
        prepare: z
          .boolean()
          .optional()
          .describe(
            'Start a background agent automatically for each new conversation, to read it and draft a reply (default false: only when you ask for it)'
          ),
        executor: z
          .enum(['codex-cli', 'claude-code'])
          .optional()
          .describe('Executor for the background preparation (default codex-cli)'),
        model: z.string().min(1).optional().describe('Model for the background preparation'),
        autoStartChatForMentions: z
          .boolean()
          .optional()
          .describe(
            'Start an interactive chat when the preparation of a direct mention finishes (default false)'
          ),
        chatExecutor: z
          .enum(['claude-code', 'codex-cli'])
          .optional()
          .describe('Executor for chats that the inbox starts (default claude-code)'),
      })
      .strict()
      .optional()
      .describe('Boardflow inbox settings'),
    boardflowDelegation: z
      .object({
        project: z
          .union([z.number().int().positive(), z.string().min(1)])
          .optional()
          .describe(
            'The tim project that handles issues delegated to the tim agent in Boardflow: a project ID or a repository ID. Default: boardflowInbox.project'
          ),
        labelProjects: z
          .array(
            z
              .object({
                label: z.string().min(1).describe('A Boardflow label name. Case is ignored.'),
                project: z
                  .union([z.number().int().positive(), z.string().min(1)])
                  .describe(
                    'The tim project that handles delegated issues with this label: a project ID or a repository ID'
                  ),
              })
              .strict()
          )
          .optional()
          .describe(
            'Send delegated issues to a different tim project by label. The first entry whose label is on the issue wins. Issues without a matching label go to boardflowDelegation.project.'
          ),
        kbIntegration: z
          .object({
            executor: z
              .enum(['claude-code', 'codex-cli'])
              .optional()
              .describe('Executor for KB integration runs (default claude-code)'),
            model: z
              .string()
              .min(1)
              .optional()
              .describe('Model for KB integration runs (default opus for claude-code)'),
          })
          .strict()
          .optional()
          .describe(
            'The agent that handles the Boardflow KB integration queue. It runs in boardflowDelegation.project.'
          ),
      })
      .strict()
      .optional()
      .describe('Boardflow delegation (agent webhook) settings'),
    /** Experimental features that are disabled unless explicitly enabled. */
    experimental: z
      .object({
        /** Enable the dormant agent-messaging session snapshot for new agent runs. */
        agentMessaging: z.boolean().optional(),
        /** Assign implementation and tests to the implementer without a tester agent. */
        implementerTests: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe('Experimental features'),
    /** Pull request inbox notification behavior. */
    inbox: inboxConfigSchema.optional().describe('PR inbox notification behavior (repo-settable)'),
    /** Project-level environment variables rendered at process launch time. */
    environment: timEnvironmentConfigSchema.optional(),
    /** Executor and model choices shown in the web Chat dialog. */
    chat: chatExecutorOptionsSchema
      .optional()
      .describe('Executor and model choices for web chat sessions'),
    agentSession: chatExecutorOptionSchema
      .optional()
      .describe('Default executor and model for sessions started by overseer and project agents'),
    /**
     * Prompts shown in the web Chat dialog. The global, repository, and local configs merge,
     * and a later config replaces a prompt with the same name.
     */
    chatPrompts: chatPromptsSchema
      .optional()
      .describe('Named prompts that the web Chat dialog can put in the initial prompt field'),
    /** Issue tracking service to use for import commands and issue-related operations. Defaults to 'github'. */
    issueTracker: z
      .enum(['github', 'linear', 'boardflow'])
      .optional()
      .describe('Issue tracking service to use for import commands and issue-related operations'),
    /**
     * Other issue trackers that this project also uses. `issueTracker` stays the default.
     * URLs always go to the tracker that owns them, and bare keys go to a tracker by prefix.
     */
    additionalIssueTrackers: z
      .array(z.enum(['github', 'linear', 'boardflow']))
      .optional()
      .describe(
        'Other issue trackers that this project also uses. issueTracker stays the default tracker.'
      ),
    /** Boardflow settings. */
    boardflow: z
      .object({
        issuePrefix: z
          .string()
          .regex(
            /^[A-Za-z][A-Za-z0-9]*$/,
            'The issue prefix must be letters and digits, such as BF'
          )
          .optional()
          .describe('The prefix of Boardflow issue keys. Default: BF'),
      })
      .optional()
      .describe('Boardflow issue tracker settings'),
    /** An array of commands to run after changes are successfully applied by the agent. */
    postApplyCommands: z.array(postApplyCommandSchema).optional(),
    /** Notification hook configuration for agent/review completion. */
    notifications: notificationCommandSchema
      .optional()
      .describe('Configuration for notification hooks when agent/review commands finish'),
    lifecycle: z
      .object({
        commands: z.array(lifecycleCommandSchema).optional(),
        env: z
          .record(environmentVariableNameSchema, z.string().nullable())
          .optional()
          .describe(
            'Environment variable values to merge into a workspace .env file when the workspace is selected'
          ),
      })
      .strict()
      .optional()
      .describe('Lifecycle commands to run before and after tim command execution'),
    subprocessMonitor: z
      .object({
        pollIntervalSeconds: z.number().int().positive().optional(),
        rules: z.array(subprocessMonitorRuleSchema).optional(),
      })
      .strict()
      .optional()
      .describe('Opt-in timeout rules for subprocesses spawned by agent executors'),
    headless: z
      .object({
        url: z.string().optional().describe('WebSocket URL for headless output streaming'),
        listenAddress: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            'Address on which the WebSocket server of the web interface listens (default: 127.0.0.1). TIM_WS_LISTEN_ADDRESS overrides this value.'
          ),
        token: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            'Bearer token that non-loopback clients of the WebSocket server of the web interface must send. TIM_WS_TOKEN overrides this value. Do not commit this value.'
          ),
        sessionRetention: z
          .object({
            maxInactiveSessions: z.number().int().positive().optional(),
            maxInactiveBytes: z.number().int().positive().optional(),
          })
          .strict()
          .optional()
          .describe('Memory limits for completed web sessions'),
      })
      .strict()
      .optional()
      .describe('Configuration for headless output streaming'),
    paths: z
      .object({
        docs: z
          .array(z.string())
          .optional()
          .describe(
            'Paths to directories to search for .md and .mdc documentation files to auto-include'
          ),
        trackingFile: z
          .string()
          .optional()
          .describe('Path to workspace tracking file (default: ~/.config/tim/workspaces.json)'),
      })
      .optional(),
    planAutocompleteStatus: z
      .enum(['needs_review', 'done'])
      .optional()
      .describe('Target status for automatic plan completion transitions'),
    tags: z
      .object({
        allowed: z
          .array(z.string())
          .optional()
          .describe('List of allowed tags. If set, only these tags can be added to plans.'),
      })
      .strict()
      .optional()
      .describe('Configuration for plan tags, including allowlists'),
    /** An array of strings or {find, example} pairs to automatically include as examples when they appear in prompts. */
    autoexamples: z
      .array(
        z.union([
          z.string(),
          z.object({
            find: z
              .string()
              .describe('String to search for in the prompt to trigger this example.'),
            example: z
              .string()
              .describe('Example string to pass as --example argument when find matches.'),
          }),
        ])
      )
      .optional(),
    /** Model specifications for different tim operations */
    models: z
      .object({
        execution: z.string().optional().describe('Model spec for tim run model'),
        answerPr: z.string().optional().describe('Model spec for tim answer-pr model'),
        convert_yaml: z
          .string()
          .optional()
          .describe('Model spec for tim markdown-to-yaml extraction'),
      })
      .optional(),
    /** Executor and model used for small, self-contained helper tasks. */
    smallTasks: z
      .object({
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Executor for small helper tasks (default: codex-cli)'),
        model: z
          .string()
          .optional()
          .describe('Model for small helper tasks (default: gpt-6-luna:medium)'),
      })
      .strict()
      .optional()
      .describe('Defaults for small helper tasks such as PR creation and review issue merging'),
    /** Default settings for answer-pr command */
    answerPr: z
      .object({
        mode: z
          .enum(['hybrid', 'inline', 'separate'])
          .optional()
          .describe('Default mode for answer-pr command'),
        comment: z
          .boolean()
          .optional()
          .describe('Default value for whether to add comments after processing'),
        commit: z
          .boolean()
          .optional()
          .describe('Default value for whether to commit changes after processing'),
      })
      .optional(),
    /** Default settings for PR creation */
    prCreation: z
      .object({
        draft: z
          .boolean()
          .optional()
          .describe('Whether PRs should be created as drafts by default'),
        titlePrefix: z.string().optional().describe('Prefix to add to PR titles when creating PRs'),
        autoCreatePr: z
          .enum(['never', 'done', 'needs_review', 'always'])
          .optional()
          .describe(
            'Automatically create a PR when agent completes. Values: never, done, needs_review, always'
          ),
      })
      .strict()
      .optional()
      .describe('Configuration for PR creation behavior'),
    /** Default settings for PR review thread fixes */
    prFix: z
      .object({
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Executor to use for PR review thread fixes'),
        model: z.string().optional().describe('Model to use for PR review thread fixes'),
        effort: z
          .union([claudeCodeReasoningEffortSchema, codexReasoningLevelSchema])
          .optional()
          .describe('Reasoning effort to use for PR review thread fixes'),
        /** Executor and model choices shown by the web Fix Unresolved dropdown. */
        options: chatExecutorOptionsSchema
          .optional()
          .describe('Executor and model choices for the web Fix Unresolved dropdown'),
      })
      .strict()
      .optional()
      .describe('Configuration for the pr fix command'),
    /** Default settings for CI failure fixes */
    ciFix: z
      .object({
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Executor to use for CI failure fixes'),
        model: z.string().optional().describe('Model to use for CI failure fixes'),
        effort: z
          .union([claudeCodeReasoningEffortSchema, codexReasoningLevelSchema])
          .optional()
          .describe('Reasoning effort to use for CI failure fixes'),
        ignoredChecks: z
          .array(z.string())
          .optional()
          .describe(
            'Failing check names that fix-ci should ignore, for example checks that pr fix handles. Each entry matches the full check name; * matches any characters.'
          ),
        instructions: z
          .string()
          .optional()
          .describe(
            'Repository-specific guidance added to the CI fix prompt, for example how to fix common failures that are not obvious from the logs'
          ),
      })
      .strict()
      .optional()
      .describe('Configuration for the ci-fix command'),
    /** Default settings for the autoreview command */
    autoreview: z
      .object({
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Executor to use for autoreview sessions'),
        model: z.string().optional().describe('Model to use for autoreview sessions'),
        effort: z
          .union([claudeCodeReasoningEffortSchema, codexReasoningLevelSchema])
          .optional()
          .describe('Reasoning effort to use for autoreview sessions'),
      })
      .strict()
      .optional()
      .describe('Configuration for the autoreview command'),
    developmentWorkflow: z
      .enum(['pr-based', 'trunk-based', 'squash-rebase'])
      .optional()
      .describe(
        'Development workflow: pr-based creates pull requests, trunk-based uses direct integration, or squash-rebase finalizes completed plan branches after execution.'
      ),
    /** Default settings for the generate command */
    generate: z
      .object({
        queueWhenDone: z
          .boolean()
          .optional()
          .describe('Queue plans for automatic execution after generation completes'),
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Default executor to use for the generate command'),
        linearChildIssueLabel: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Label to apply to Linear issues created for child plans during generation'),
        model: z
          .object({
            claude: z.string().optional().describe('Model override for claude-code generation'),
            codex: z.string().optional().describe('Model override for codex-cli generation'),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional()
      .describe('Configuration for tim generate defaults'),
    /** Custom API key environment variables for specific models or model prefixes */
    modelApiKeys: z
      .record(z.string(), z.string().describe('Environment variable name to use for API key'))
      .optional()
      .describe(
        'Map of model ID or prefix to environment variable name for API key. ' +
          'Example: {"openai/": "MY_OPENAI_KEY", "anthropic/claude-opus-5-5": "CLAUDE_OPUS_KEY"}'
      ),
    /** Default executor to use when not specified via --executor option */
    defaultExecutor: z.string().optional().describe('Default executor to use for plan execution'),
    /** Default orchestrator to use for the agent command main loop */
    defaultOrchestrator: z
      .string()
      .optional()
      .describe('Default orchestrator to use for the agent command main loop'),
    /** Model and effort overrides for the agent command main loop orchestrator. */
    orchestrator: z
      .object({
        model: z
          .object({
            claude: z.string().optional().describe('Model override for claude-code orchestrator'),
            codex: z.string().optional().describe('Model override for codex-cli orchestrator'),
          })
          .strict()
          .optional(),
        effort: z
          .object({
            claude: claudeCodeReasoningEffortSchema
              .optional()
              .describe('Reasoning effort override for claude-code orchestrator'),
            codex: codexReasoningLevelSchema
              .optional()
              .describe('Reasoning effort override for codex-cli orchestrator'),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional()
      .describe('Model and effort overrides for the agent command main loop orchestrator'),
    /** Whether terminal input is enabled during Claude Code execution in tim agent */
    terminalInput: z
      .boolean()
      .optional()
      .describe('Whether terminal input is enabled during Claude Code execution in tim agent'),
    /** Default executor to use for subagents in the agent command */
    defaultSubagentExecutor: z
      .enum(['codex-cli', 'claude-code', 'dynamic'])
      .optional()
      .describe(
        'Default executor to use for subagents in the agent command (codex-cli, claude-code, or dynamic)'
      ),
    /** Instructions for the orchestrator when choosing between claude-code and codex-cli for subagent execution in dynamic mode */
    dynamicSubagentInstructions: z
      .string()
      .optional()
      .describe(
        'Instructions for the orchestrator when choosing between claude-code and codex-cli for subagent execution in dynamic mode'
      ),
    quality: z
      .enum(['hobby', 'production'])
      .optional()
      .describe(
        'Code quality requirements: production (default) or hobby. Hobby keeps correctness, code style, and visual fidelity, but reduces defensive hardening requirements.'
      ),
    /**
     * How prescriptive the orchestrator should be when instructing subagents. This only changes
     * the orchestration prompt wording; it is independent of the model and executor settings.
     */
    orchestratorInstructionMode: z
      .enum(['detailed', 'delegated'])
      .optional()
      .describe(
        'How the orchestrator instructs subagents: "detailed" (default) spells out files, behavior, constraints, and verification for less capable subagents; "delegated" points capable subagents at the plan tasks and lets them work out the specifics'
      ),
    /** Model overrides for specific subagent types and executors. */
    subagents: z
      .object({
        implementer: z
          .object({
            modelByDifficulty: subagentDifficultyModelsSchema,
            model: z
              .object({
                claude: z.string().optional().describe('Model override for claude-code execution'),
                codex: z.string().optional().describe('Model override for codex-cli execution'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        tester: z
          .object({
            modelByDifficulty: subagentDifficultyModelsSchema,
            model: z
              .object({
                claude: z.string().optional().describe('Model override for claude-code execution'),
                codex: z.string().optional().describe('Model override for codex-cli execution'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        tddTests: z
          .object({
            modelByDifficulty: subagentDifficultyModelsSchema,
            model: z
              .object({
                claude: z.string().optional().describe('Model override for claude-code execution'),
                codex: z.string().optional().describe('Model override for codex-cli execution'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        reviewer: z
          .object({
            model: z
              .object({
                claude: z.string().optional().describe('Model override for claude-code execution'),
                codex: z.string().optional().describe('Model override for codex-cli execution'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        /**
         * The advisor is optional. The orchestrator only learns that it exists when both an
         * executor and a model for that executor are configured here.
         */
        advisor: z
          .object({
            modelByDifficulty: subagentDifficultyModelsSchema,
            executor: z
              .enum(['claude-code', 'codex-cli'])
              .optional()
              .describe('Executor used for advisor consultations'),
            model: z
              .object({
                claude: z.string().optional().describe('Model override for claude-code execution'),
                codex: z.string().optional().describe('Model override for codex-cli execution'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional()
      .describe('Per-subagent model overrides keyed by executor (claude, codex)'),
    /** Configuration for automatic workspace creation. */
    workspaceCreation: workspaceCreationConfigSchema.optional(),
    /** Configuration for automatic disabling and deletion of old 'auto' workspaces. */
    workspaceCleanup: workspaceCleanupConfigSchema.optional(),
    /** Planning-related configuration options */
    planning: z
      .object({
        direct_mode: z
          .boolean()
          .optional()
          .describe('Default behavior for direct mode in generate and prepare commands'),
        claude_mode: z
          .boolean()
          .optional()
          .describe('Default behavior for Claude mode in generate and prepare commands'),
        instructions: z
          .string()
          .optional()
          .describe('Path to a planning document file to include in all planning prompts'),
      })
      .optional(),
    /** Compaction command configuration */
    compaction: z
      .object({
        defaultExecutor: z
          .string()
          .optional()
          .describe('Default executor to use when compacting plans'),
        defaultModel: z
          .string()
          .optional()
          .describe('Default model identifier to use for compaction prompts'),
        minimumAgeDays: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Minimum age in days before a plan becomes eligible for compaction'),
        sections: z
          .object({
            details: z
              .boolean()
              .optional()
              .describe('Whether the details section should be compacted'),
            research: z
              .boolean()
              .optional()
              .describe('Whether the research section should be compacted'),
          })
          .optional(),
      })
      .optional(),
    /** Custom instructions for specialized agents */
    agents: z
      .object({
        implementer: z
          .object({
            instructions: z
              .string()
              .optional()
              .describe('Path to custom instructions file for the implementer agent'),
          })
          .optional(),
        tester: z
          .object({
            instructions: z
              .string()
              .optional()
              .describe('Path to custom instructions file for the tester agent'),
          })
          .optional(),
        tddTests: z
          .object({
            instructions: z
              .string()
              .optional()
              .describe('Path to custom instructions file for the tdd-tests agent'),
          })
          .optional(),
        reviewer: z
          .object({
            instructions: z
              .string()
              .optional()
              .describe('Path to custom instructions file for the reviewer agent'),
          })
          .optional(),
        advisor: z
          .object({
            instructions: z
              .string()
              .optional()
              .describe('Path to custom instructions file for the advisor agent'),
          })
          .optional(),
      })
      .strict()
      .optional()
      .describe(
        'Custom instructions for implementer, tester, tdd-tests, reviewer, and advisor agents'
      ),
    /** Review-specific configuration options */
    review: z
      .object({
        /** Default executor for reviews */
        defaultExecutor: z
          .enum(['claude-code', 'codex-cli', 'both'])
          .optional()
          .describe('Default executor to use for review execution'),
        /** Model override for the Codex structural simplification review pass. */
        structuralModel: z
          .object({
            codex: z
              .string()
              .optional()
              .describe('Model override for codex-cli structural simplification review'),
          })
          .strict()
          .optional(),
        /** Default focus areas for reviews (security, performance, testing, etc.) */
        focusAreas: z
          .array(z.string())
          .optional()
          .describe('Default focus areas for reviews such as security, performance, testing'),
        /** Output format for review results */
        outputFormat: z
          .enum(['json', 'markdown', 'terminal'])
          .optional()
          .describe('Format for review output: json, markdown, or terminal'),
        /** Path where review results should be saved */
        saveLocation: z
          .string()
          .optional()
          .describe('Directory path where review results should be saved'),
        /** Automatically save review results to .rmfilter/reviews/ directory */
        autoSave: z
          .boolean()
          .optional()
          .describe(
            'Automatically save review results with metadata to .rmfilter/reviews/ directory'
          ),
        /** Path to custom review instructions file */
        customInstructionsPath: z
          .string()
          .optional()
          .describe('Path to file containing custom review instructions'),
        /** Glob patterns to exclude from review */
        excludePatterns: z
          .array(z.string())
          .optional()
          .describe('Glob patterns for files/directories to exclude from review'),
        /**
         * Whether a full-scope review with findings consults the advisor for a remediation
         * plan. Only meaningful when `subagents.advisor` is configured; defaults to enabled
         * there, so this exists to turn the extra consultation off.
         */
        remediationPlan: z
          .boolean()
          .optional()
          .describe(
            'Consult the configured advisor after a full-scope review with findings to produce a remediation plan'
          ),
      })
      .strict()
      .optional()
      .describe('Configuration options for the review command'),
    /** Review guide-specific configuration options */
    reviewGuide: z
      .object({
        /** Executor to use for generating the review guide */
        executor: z.enum(['claude-code', 'codex-cli']).optional(),
        /** Model overrides for review guide executors */
        model: z
          .object({
            claude: z.string().optional().describe('Model override for claude-code execution'),
            codex: z.string().optional().describe('Model override for codex-cli execution'),
          })
          .strict()
          .optional()
          .describe('Legacy model override used for both guide and issue generation'),
        /** Model overrides for the final review-guide generation pass. */
        guideModel: z
          .object({
            claude: z
              .string()
              .optional()
              .describe('Model override for claude-code guide generation'),
            codex: z.string().optional().describe('Model override for codex-cli guide generation'),
          })
          .strict()
          .optional(),
        /** Model overrides for issue and simplification review passes. */
        issuesModel: z
          .object({
            claude: z
              .string()
              .optional()
              .describe('Model override for claude-code issue generation'),
            codex: z.string().optional().describe('Model override for codex-cli issue generation'),
          })
          .strict()
          .optional(),
        /** Model overrides for the Codex structural simplification review pass. */
        structuralModel: z
          .object({
            codex: z
              .string()
              .optional()
              .describe('Model override for codex-cli structural simplification review'),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional()
      .describe('Configuration options for the review guide command'),
    /** PR review-guide comment configuration options */
    reviewGuideComments: z
      .object({
        reviewConcurrency: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Maximum concurrent automatic PR reviews on this machine (default 2)'),
        executor: z.enum(['claude-code', 'codex-cli']).optional(),
        modelProvider: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Codex model provider for guide comments, reviews, and child agents'),
        model: z
          .object({
            claude: z.string().optional().describe('Model override for claude-code execution'),
            codex: z.string().optional().describe('Model override for codex-cli execution'),
          })
          .strict()
          .optional(),
        /** Extra project-specific directions for concise PR review-guide comments */
        instructions: z
          .string()
          .optional()
          .describe('Extra directions to include in PR review-guide comment prompts'),
      })
      .strict()
      .optional()
      .describe('Configuration options for PR review-guide comments'),
    /**
     * Executor-specific options mapped by executor name.
     * Each executor has its own schema:
     * - claude-code: claudeCodeOptionsSchema (tools configuration, MCP settings)
     * - copy-only: copyOnlyOptionsSchema (no options)
     * - copy-paste: copyPasteOptionsSchema (executionModel)
     * - direct-call: directCallOptionsSchema (executionModel)
     * - codex-cli: codexCliOptionsSchema (simpleMode, reasoning levels)
     */
    executors: z
      .object({
        [ClaudeCodeExecutorName]: claudeCodeOptionsSchema.optional(),
        [CodexCliExecutorName]: codexCliOptionsSchema.optional(),
      })
      .partial()
      .optional()
      .describe('Options for each executor'),
    /**
     * Documentation update settings.
     */
    updateDocs: z
      .object({
        /**
         * When to automatically update documentation during agent execution.
         * - 'never': Don't automatically update docs (default)
         * - 'after-iteration': Update docs after each agent loop iteration
         * - 'after-completion': Update docs only when the entire plan is complete
         * - 'after-review': Update docs only when the agent run finishes without review issues
         * - 'manual': Skip docs in agent; use 'tim finish' to run finalization
         */
        mode: z
          .enum(['never', 'after-iteration', 'after-completion', 'after-review', 'manual'])
          .optional()
          .describe('When to automatically update docs during agent execution'),
        /** Model to use for documentation updates */
        model: z.string().optional().describe('Model to use for documentation updates'),
        /** Executor to use for documentation updates */
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Executor to use for documentation updates'),
        /** Files or patterns to include - only these files should be edited */
        include: z
          .array(z.string())
          .optional()
          .describe(
            'Descriptions of files or patterns to include - only these files should be edited during doc updates'
          ),
        /** Files or patterns to exclude - these files should never be edited */
        exclude: z
          .array(z.string())
          .optional()
          .describe(
            'Descriptions of files or patterns to exclude - these files should never be edited during doc updates'
          ),
        /** Deprecated: retained for backward compatibility, but ignored by agent execution */
        applyLessons: z
          .boolean()
          .optional()
          .describe(
            'Deprecated: retained for backward compatibility, but ignored by agent execution'
          ),
      })
      .strict()
      .optional()
      .describe('Configuration for automatic documentation updates'),
    simplify: z
      .object({
        mode: z
          .enum(['never', 'after-completion'])
          .optional()
          .describe('When to run the simplify pass during agent execution'),
        model: z.string().optional().describe('Model to use for the simplify pass'),
        executor: z
          .enum([ClaudeCodeExecutorName, CodexCliExecutorName])
          .optional()
          .describe('Executor to use for the simplify pass'),
        include: z
          .array(z.string())
          .optional()
          .describe('Descriptions of files or patterns to include during simplify'),
        exclude: z
          .array(z.string())
          .optional()
          .describe('Descriptions of files or patterns to exclude during simplify'),
      })
      .strict()
      .optional()
      .describe('Configuration for the post-plan simplify pass'),
    proofGeneration: proofGenerationSchema
      .optional()
      .describe('Configuration for proof artifact generation'),
    prStacking: prStackingSchema
      .optional()
      .describe('Configuration for splitting a completed change into a stack of reviewable PRs'),
    mediaHost: mediaHostSchema
      .optional()
      .describe('Media host server used to upload and serve signed artifact URLs'),
  })
  .describe('Repository-level configuration for tim');

export interface TimRuntimeConfigMetadata {
  isUsingExternalStorage?: boolean;
  externalRepositoryConfigDir?: string;
  resolvedConfigPath?: string | null;
  repositoryConfigName?: string;
  repositoryRemoteUrl?: string | null;
}

export type TimConfig = z.output<typeof timConfigSchema> & TimRuntimeConfigMetadata;
export type TimConfigInput = z.input<typeof timConfigSchema>;
export type CiFixConfig = NonNullable<z.output<typeof timConfigSchema>['ciFix']>;
export type ProofGenerationConfig = z.output<typeof proofGenerationSchema>;
export type PrStackingConfig = z.output<typeof prStackingSchema>;
export type MediaHostConfig = z.output<typeof mediaHostSchema>;
export type TimEnvironmentConfig = z.output<typeof timEnvironmentConfigSchema>;
export type ChatExecutorOption = z.output<typeof chatExecutorOptionSchema>;
export type ChatPrompt = z.output<typeof chatPromptSchema>;
export type PostApplyCommand = z.output<typeof postApplyCommandSchema>;
export type LifecycleCommand = z.infer<typeof lifecycleCommandSchema>;
export type NotificationCommand = z.output<typeof notificationCommandSchema>;
export type SubprocessMonitorMatcher = z.output<typeof subprocessMonitorMatcherSchema>;
export type SubprocessMonitorRule = z.output<typeof subprocessMonitorRuleSchema>;

/**
 * Returns a default configuration object.
 * This is used when no configuration file is found or specified.
 */
export function getDefaultConfig(): TimConfig {
  return {
    quality: 'production',
    issueTracker: 'github',
    postApplyCommands: [],
    defaultExecutor: DEFAULT_EXECUTOR,
    workspaceCreation: undefined,
    prCreation: { draft: true },
  };
}
