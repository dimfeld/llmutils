import * as path from 'node:path';
import * as yaml from 'js-yaml';
import * as z from 'zod/v4';
import { getTimConfigRoot } from '../common/config_paths.js';
import {
  DEFAULT_SLACK_DAILY_DIGEST_WEEKDAYS,
  DEFAULT_SLACK_DAILY_DIGEST_STALE_AFTER_HOURS,
  DEFAULT_SLACK_DAILY_DIGEST_TIME,
  getDefaultSlackDailyDigestTimezone,
} from '../common/slack/slack_daily_digest_config.js';
import { quiet } from '../common/process.js';
import { normalizeGitHubUsername } from '../common/github/username.js';
import { debugLog, error, log, warn } from '../logging.js';
import {
  DEFAULT_MANAGED_MACHINE_IDLE_MINUTES,
  DEFAULT_MANAGED_MACHINE_MAX_ACTIVE,
  DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS,
  type InboxConfigInput,
  type ManagedMachinesConfig,
  type TimConfig,
  timConfigSchema,
  getDefaultConfig,
} from './configSchema.js';
import {
  RepositoryConfigResolver,
  type RepositoryConfigResolution,
} from './repository_config_resolver.ts';

class ConfigParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigParseError';
  }
}

function removeUnknownConfigKeys(
  config: unknown,
  issues: z.ZodIssue[]
): { config: unknown; paths: string[] } {
  const paths: string[] = [];
  const clonedConfig: unknown = structuredClone(config);

  for (const issue of issues) {
    if (issue.code !== 'unrecognized_keys') {
      continue;
    }

    const parentPath = issue.path.map(String);
    let parent: unknown = clonedConfig;
    for (const segment of issue.path) {
      if (typeof parent !== 'object' || parent === null) {
        parent = undefined;
        break;
      }
      parent = (parent as Record<string, unknown>)[String(segment)];
    }

    if (typeof parent !== 'object' || parent === null || Array.isArray(parent)) {
      continue;
    }

    for (const key of issue.keys) {
      delete (parent as Record<string, unknown>)[key];
      paths.push([...parentPath, key].join('.') || 'root');
    }
  }

  return { config: clonedConfig, paths };
}

function dedupeGitHubUsernames(usernames: string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];

  for (const username of usernames) {
    const normalizedUsername = normalizeGitHubUsername(username);
    if (seen.has(normalizedUsername)) {
      continue;
    }

    seen.add(normalizedUsername);
    deduped.push(username);
  }

  return deduped;
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merges repository-settable pull request inbox configuration across config layers.
 * Username lists are concatenated and deduplicated case-insensitively.
 */
export function mergeInboxConfig(
  mainConfig: InboxConfigInput | undefined,
  localConfig: InboxConfigInput | undefined
): InboxConfigInput | undefined {
  if (mainConfig === undefined && localConfig === undefined) {
    return undefined;
  }

  const mergedConfig: InboxConfigInput = { ...mainConfig, ...localConfig };
  const mainPrs = mainConfig?.prs;
  const localPrs = localConfig?.prs;
  if (mainPrs === undefined && localPrs === undefined) {
    return mergedConfig;
  }

  const mergedPrs: NonNullable<InboxConfigInput['prs']> = { ...mainPrs, ...localPrs };

  if (mainPrs?.ignoreUsers !== undefined || localPrs?.ignoreUsers !== undefined) {
    mergedPrs.ignoreUsers = dedupeGitHubUsernames([
      ...(mainPrs?.ignoreUsers ?? []),
      ...(localPrs?.ignoreUsers ?? []),
    ]);
  }

  mergedConfig.prs = mergedPrs;
  return mergedConfig;
}

function mergeChatPrompts(
  mainPrompts: TimConfig['chatPrompts'],
  localPrompts: NonNullable<TimConfig['chatPrompts']>
): NonNullable<TimConfig['chatPrompts']> {
  const byName = new Map<string, NonNullable<TimConfig['chatPrompts']>[number]>();
  for (const prompt of [...(mainPrompts ?? []), ...localPrompts]) {
    byName.set(prompt.name, prompt);
  }
  return [...byName.values()];
}

/**
 * Deeply merges two TimConfig objects, with localConfig overriding mainConfig.
 * Handles special cases like arrays and nested objects appropriately.
 */
function mergeConfigs(mainConfig: TimConfig, localConfig: TimConfig): TimConfig {
  const merged: TimConfig = { ...mainConfig, ...localConfig };

  function mergeConfigKey<KEY extends keyof TimConfig>(key: KEY) {
    let mainValue: TimConfig[KEY] = mainConfig[key];
    let localValue: TimConfig[KEY] = localConfig[key];

    if (localValue === undefined) {
      return;
    }

    if (Array.isArray(localValue)) {
      if (mainValue) {
        // @ts-expect-error hard to specify this is an array
        merged[key] = (mainValue as any[]).concat(localValue);
      } else {
        merged[key] = localValue;
      }
    } else if (
      typeof localValue === 'object' &&
      !Array.isArray(localValue) &&
      typeof mainValue === 'object' &&
      !Array.isArray(mainValue)
    ) {
      if (mainValue) {
        merged[key] = Object.assign({}, mainValue, localValue);
      } else {
        merged[key] = localValue;
      }
    } else {
      merged[key] = localValue;
    }
  }

  function mergeConfigKeyDeep<KEY extends keyof TimConfig>(key: KEY): void {
    const mainValue = mainConfig[key];
    const localValue = localConfig[key];

    if (localValue === undefined) {
      return;
    }

    if (isConfigObject(mainValue) && isConfigObject(localValue)) {
      const mergedValue: Record<string, unknown> = { ...mainValue, ...localValue };
      for (const [nestedKey, nestedLocalValue] of Object.entries(localValue)) {
        const nestedMainValue = (mainValue as Record<string, unknown>)[nestedKey];
        if (isConfigObject(nestedMainValue) && isConfigObject(nestedLocalValue)) {
          mergedValue[nestedKey] = mergeConfigValues(nestedMainValue, nestedLocalValue);
        }
      }
      merged[key] = mergedValue as TimConfig[KEY];
    } else {
      merged[key] = localValue;
    }
  }

  function mergeConfigValues(
    mainValue: Record<string, unknown>,
    localValue: Record<string, unknown>
  ): Record<string, unknown> {
    const mergedValue: Record<string, unknown> = { ...mainValue, ...localValue };
    for (const [nestedKey, nestedLocalValue] of Object.entries(localValue)) {
      const nestedMainValue = mainValue[nestedKey];
      if (isConfigObject(nestedMainValue) && isConfigObject(nestedLocalValue)) {
        mergedValue[nestedKey] = mergeConfigValues(nestedMainValue, nestedLocalValue);
      }
    }
    return mergedValue;
  }

  function dedupeLifecycleCommands(
    commands: NonNullable<TimConfig['lifecycle']>['commands'] = []
  ): NonNullable<TimConfig['lifecycle']>['commands'] {
    const seen = new Set<string>();
    const deduped: NonNullable<TimConfig['lifecycle']>['commands'] = [];

    // Iterate backwards so later/local commands take precedence over earlier/global commands.
    for (let i = commands.length - 1; i >= 0; i--) {
      const command = commands[i];
      if (!command) {
        continue;
      }

      const keys = [
        command.title ? `title:${command.title}` : undefined,
        command.command ? `command:${command.command}` : undefined,
      ].filter((key): key is string => Boolean(key));

      if (keys.length === 0) {
        deduped.push(command);
        continue;
      }

      if (keys.some((key) => seen.has(key))) {
        continue;
      }

      for (const key of keys) {
        seen.add(key);
      }
      deduped.push(command);
    }

    return deduped.toReversed();
  }

  // Do deep merge for select paths

  mergeConfigKey('answerPr');
  mergeConfigKey('autoexamples');
  mergeConfigKey('environment');
  mergeConfigKey('experimental');
  mergeConfigKey('modelApiKeys');
  mergeConfigKey('models');
  mergeConfigKey('notifications');
  mergeConfigKey('orchestrator');
  mergeConfigKey('paths');
  mergeConfigKey('postApplyCommands');
  mergeConfigKey('planning');
  mergeConfigKey('prCreation');
  mergeConfigKey('prFix');
  mergeConfigKey('ciFix');
  mergeConfigKey('proofGeneration');
  mergeConfigKey('prStacking');
  mergeConfigKey('githubWebhooks');
  mergeConfigKey('shepherdBot');
  mergeConfigKey('correct');
  mergeConfigKeyDeep('autoreview');
  mergeConfigKeyDeep('agents');
  mergeConfigKeyDeep('generate');
  mergeConfigKeyDeep('headless');
  mergeConfigKeyDeep('review');
  mergeConfigKeyDeep('reviewGuide');
  mergeConfigKeyDeep('smallTasks');
  mergeConfigKey('reviewGuideComments');
  mergeConfigKey('simplify');
  mergeConfigKey('subagents');
  mergeConfigKey('tags');
  mergeConfigKey('updateDocs');
  mergeConfigKey('workspaceCreation');
  mergeConfigKey('workspaceCleanup');

  // Handle chatPrompts: keep all prompts, and let a later prompt replace one with the same name
  // at its original position.
  if (localConfig.chatPrompts !== undefined) {
    merged.chatPrompts = mergeChatPrompts(mainConfig.chatPrompts, localConfig.chatPrompts);
  }

  // Handle inbox.prs: preserve scalar overrides and concatenate ignored usernames.
  if (localConfig.inbox !== undefined) {
    merged.inbox = mergeInboxConfig(mainConfig.inbox, localConfig.inbox);
  }

  // Handle executors: deep merge objects
  if (localConfig.executors !== undefined) {
    if (mainConfig.executors && localConfig.executors) {
      // Deep merge executor options
      const mergedExecutors: Record<string, any> = { ...mainConfig.executors };

      for (const [executorName, localOptions] of Object.entries(localConfig.executors)) {
        if (
          mergedExecutors[executorName] &&
          typeof localOptions === 'object' &&
          !Array.isArray(localOptions)
        ) {
          // If the executor exists in main config and local options is an object, merge them
          mergedExecutors[executorName] = {
            ...mergedExecutors[executorName],
            ...localOptions,
          };
        } else {
          // Otherwise, use the local config value directly
          mergedExecutors[executorName] = localOptions;
        }
      }

      merged.executors = mergedExecutors;
    } else {
      merged.executors = localConfig.executors;
    }
  }

  // Handle subagents: deep merge nested model maps
  if (localConfig.subagents !== undefined) {
    if (mainConfig.subagents && localConfig.subagents) {
      const mergedSubagents: Record<string, any> = { ...mainConfig.subagents };
      for (const [subagentName, localSubagentOptions] of Object.entries(localConfig.subagents)) {
        if (
          mergedSubagents[subagentName] &&
          typeof localSubagentOptions === 'object' &&
          !Array.isArray(localSubagentOptions)
        ) {
          const mainSubagentOptions = mergedSubagents[subagentName];
          mergedSubagents[subagentName] = {
            ...mainSubagentOptions,
            ...localSubagentOptions,
            model:
              mainSubagentOptions?.model || localSubagentOptions?.model
                ? {
                    ...mainSubagentOptions?.model,
                    ...localSubagentOptions?.model,
                  }
                : undefined,
          };
        } else {
          mergedSubagents[subagentName] = localSubagentOptions;
        }
      }
      merged.subagents = mergedSubagents;
    } else {
      merged.subagents = localConfig.subagents;
    }
  }

  // Handle orchestrator: deep merge nested model and effort maps
  if (localConfig.orchestrator !== undefined) {
    if (mainConfig.orchestrator && localConfig.orchestrator) {
      merged.orchestrator = {
        ...mainConfig.orchestrator,
        ...localConfig.orchestrator,
        model:
          mainConfig.orchestrator.model || localConfig.orchestrator.model
            ? {
                ...mainConfig.orchestrator.model,
                ...localConfig.orchestrator.model,
              }
            : undefined,
        effort:
          mainConfig.orchestrator.effort || localConfig.orchestrator.effort
            ? {
                ...mainConfig.orchestrator.effort,
                ...localConfig.orchestrator.effort,
              }
            : undefined,
      };
    } else {
      merged.orchestrator = localConfig.orchestrator;
    }
  }

  // Handle lifecycle.commands: concatenate command arrays while shallow-merging lifecycle object fields.
  // When only mainConfig has lifecycle, it's already in `merged` via the initial spread.
  if (localConfig.lifecycle !== undefined) {
    if (mainConfig.lifecycle && localConfig.lifecycle) {
      const mergedLifecycle: NonNullable<TimConfig['lifecycle']> = {
        ...mainConfig.lifecycle,
        ...localConfig.lifecycle,
      };
      if (mainConfig.lifecycle.commands || localConfig.lifecycle.commands) {
        mergedLifecycle.commands = dedupeLifecycleCommands([
          ...(mainConfig.lifecycle.commands ?? []),
          ...(localConfig.lifecycle.commands ?? []),
        ]);
      }
      if (mainConfig.lifecycle.env || localConfig.lifecycle.env) {
        mergedLifecycle.env = {
          ...mainConfig.lifecycle.env,
          ...localConfig.lifecycle.env,
        };
      }
      merged.lifecycle = mergedLifecycle;
    } else {
      merged.lifecycle = localConfig.lifecycle;
    }
  }

  // Handle subprocessMonitor.rules: concatenate rule arrays while scalar fields use local override.
  if (localConfig.subprocessMonitor !== undefined) {
    if (mainConfig.subprocessMonitor && localConfig.subprocessMonitor) {
      const mergedSubprocessMonitor: NonNullable<TimConfig['subprocessMonitor']> = {
        ...mainConfig.subprocessMonitor,
        ...localConfig.subprocessMonitor,
      };
      if (mainConfig.subprocessMonitor.rules || localConfig.subprocessMonitor.rules) {
        mergedSubprocessMonitor.rules = [
          ...(mainConfig.subprocessMonitor.rules ?? []),
          ...(localConfig.subprocessMonitor.rules ?? []),
        ];
      }
      merged.subprocessMonitor = mergedSubprocessMonitor;
    } else {
      merged.subprocessMonitor = localConfig.subprocessMonitor;
    }
  }

  return merged;
}

/**
 * Finds the absolute path to the tim configuration file.
 *
 * It searches in the following order:
 * 1. The path specified by `overridePath` (if provided).
 * 2. The default path `.tim/config/tim.yml` in the Git repository root.
 *
 * @param overridePath - An optional path explicitly provided by the user (e.g., via CLI flag).
 * @returns The absolute path to the configuration file if found, otherwise `null`.
 * @throws {Error} If `overridePath` is provided but the file does not exist.
 */
export async function findConfigPath(overridePath?: string): Promise<string | null> {
  const resolver = await RepositoryConfigResolver.create({ overridePath });
  const resolution = await resolver.resolve();
  return resolution.configPath;
}

/**
 * Finds the path to the global tim configuration file in <tim-config-root>/config.yml.
 * Skips loading if TIM_LOAD_GLOBAL_CONFIG env var is '0' or 'false'.
 */
export async function findGlobalConfigPath(): Promise<string | null> {
  const loadGlobalConfig = process.env.TIM_LOAD_GLOBAL_CONFIG;
  if (loadGlobalConfig === '0' || loadGlobalConfig === 'false') {
    debugLog('Skipping global configuration (TIM_LOAD_GLOBAL_CONFIG is disabled)');
    return null;
  }

  const configPath = path.join(getTimConfigRoot(), 'config.yml');
  const fileExists = await Bun.file(configPath).exists();

  if (fileExists) {
    debugLog(`Found global configuration at: ${configPath}`);
    return configPath;
  }

  return null;
}

let warnedAboutOldSyncSection = false;

/**
 * Replaces the old `sync` section with the top-level `nodeId`. The section can have any content.
 * Only `sync.nodeId` is used, and only when `nodeId` is not set. The config file does not change.
 */
function migrateOldSyncSection(config: TimConfig, configPath: string): TimConfig {
  const { sync, ...rest } = config;
  if (sync === undefined || sync === null) {
    return rest;
  }

  const section = isConfigObject(sync) ? sync : {};
  const oldNodeId =
    typeof section.nodeId === 'string' && section.nodeId ? section.nodeId : undefined;
  const hasOnlyNodeId = oldNodeId !== undefined && Object.keys(section).length === 1;
  if (!hasOnlyNodeId && !warnedAboutOldSyncSection) {
    warnedAboutOldSyncSection = true;
    warn(
      `Node sync was removed from tim, and the \`sync\` section in ${configPath} has no effect. ` +
        'Move `sync.nodeId` to the top-level `nodeId` key, and then delete the `sync` section.'
    );
  }

  const nodeId = rest.nodeId ?? oldNodeId;
  return nodeId === undefined ? rest : { ...rest, nodeId };
}

/**
 * Loads, parses, and validates the tim configuration from a given file path.
 *
 * @param configPath - The absolute path to the configuration file, or null if none was found/specified.
 * @returns The validated configuration object. Returns default configuration if configPath is null.
 * @throws {ConfigParseError} If the configuration file contains invalid YAML.
 * @throws {Error} If the configuration file exists but fails schema validation.
 */
export async function loadConfig(
  configPath: string | null,
  options: { stripNodeId?: boolean; stripSlack?: boolean; stripGitHubWebhooks?: boolean } = {}
): Promise<TimConfig> {
  if (configPath === null) {
    debugLog('No configuration file specified or found. Using default configuration.');
    return getDefaultConfig();
  }

  debugLog(`Loading configuration from: ${configPath}`);
  let fileContent: string;
  try {
    fileContent = await Bun.file(configPath).text();
  } catch {
    debugLog('File reading failed. Falling back to default configuration.');
    // Return default here as the file might just not exist.
    return getDefaultConfig();
  }

  let parsedYaml: any;
  try {
    parsedYaml = yaml.load(fileContent);
    // Handle cases where YAML parsing results in null or undefined for an empty file
    if (parsedYaml === null || typeof parsedYaml === 'undefined') {
      parsedYaml = {}; // Treat empty file as empty object for validation
    }
  } catch (err: any) {
    const message = `Error parsing YAML file ${configPath}: ${err.message}`;
    error(message);
    throw new ConfigParseError(message);
  }

  // The node ID, Slack, and GitHub webhook behavior are machine-local: when loading repo/local configs, strip
  // those keys before validation so a misconfigured repo can't break loading
  // and can't smuggle machine-local config into the merge result.
  if (
    (options.stripNodeId || options.stripSlack || options.stripGitHubWebhooks) &&
    parsedYaml &&
    typeof parsedYaml === 'object' &&
    !Array.isArray(parsedYaml)
  ) {
    const configRecord = parsedYaml as Record<string, unknown>;
    if (options.stripNodeId) {
      delete configRecord.nodeId;
      delete configRecord.sync;
      // The runner connection settings (with the host token) are machine-local too.
      delete configRecord.runner;
      // A checkout cannot change the provider account or the capacity limit.
      delete configRecord.managedMachines;
      // A checkout cannot move the directory of the overseer.
      delete configRecord.overseer;
    }
    if (options.stripSlack) {
      delete configRecord.slack;
    }
    if (options.stripGitHubWebhooks) {
      delete configRecord.githubWebhooks;
    }
  }

  let result = timConfigSchema.safeParse(parsedYaml);

  if (!result.success) {
    const unknownKeys = removeUnknownConfigKeys(parsedYaml, result.error.issues);
    if (unknownKeys.paths.length > 0) {
      warn(
        `Unknown configuration key${unknownKeys.paths.length === 1 ? '' : 's'} in ${configPath}: ${unknownKeys.paths.join(', ')}. Ignoring.`
      );
      result = timConfigSchema.safeParse(unknownKeys.config);
    }
  }

  if (!result.success) {
    const errorDetails = result.error.issues
      .map((issue) => `- ${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('\n');
    const errorMessage = `Invalid configuration in ${configPath}:\n${errorDetails}`;
    // Throw an error for validation failures as requested
    throw new Error(errorMessage);
  }

  debugLog(`Successfully loaded and validated configuration from ${configPath}`);

  return migrateOldSyncSection(result.data, configPath);
}

/**
 * Finds the path to a local override configuration file, which is tim.local.yml
 * in the same directory as the main config file.
 *
 * @param mainConfigPath - The path to the main configuration file
 * @returns The path to the local override config if it exists, null otherwise
 */
export async function findLocalConfigPath(mainConfigPath: string | null): Promise<string | null> {
  if (!mainConfigPath) {
    return null;
  }

  const dir = path.dirname(mainConfigPath);
  // Check for tim.local.yml first, then fall back to the old rmplan.local.yml name
  for (const localName of ['tim.local.yml', 'rmplan.local.yml']) {
    const localConfigPath = path.join(dir, localName);
    const fileExists = await Bun.file(localConfigPath).exists();

    if (fileExists) {
      debugLog(`Found local override configuration at: ${localConfigPath}`);
      return localConfigPath;
    }
  }

  return null;
}

let foundConfigs: Map<string, TimConfig> = new Map();

/**
 * Clears the configuration cache. This is primarily for testing purposes.
 */
export function clearConfigCache(): void {
  warnedAboutOldSyncSection = false;
  foundConfigs.clear();
}

export interface LoadEffectiveConfigOptions {
  /** When true, suppress informational messages like "Using external tim storage at ..." */
  quiet?: boolean;
  /** Resolve repository-local config relative to this cwd instead of process.cwd(). */
  cwd?: string;
}

function assertNotificationCommandConfigured(config: TimConfig): void {
  const notificationConfig = config.notifications;
  if (!notificationConfig) {
    return;
  }
  if (notificationConfig.enabled === false) {
    return;
  }
  if (!notificationConfig.command) {
    throw new Error('Notification command is required unless notifications are disabled.');
  }
}

function applyManagedMachineDefaults(
  managedMachines: ManagedMachinesConfig
): ManagedMachinesConfig {
  const sprites = managedMachines.providers?.sprites;
  if (managedMachines.provider !== 'sprites' && !sprites) {
    return managedMachines;
  }
  return {
    ...managedMachines,
    providers: {
      ...managedMachines.providers,
      sprites: {
        ...sprites,
        idleMinutes: sprites?.idleMinutes ?? DEFAULT_MANAGED_MACHINE_IDLE_MINUTES,
        sleepRetentionHours:
          sprites?.sleepRetentionHours ?? DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS,
        maxActiveMachines: sprites?.maxActiveMachines ?? DEFAULT_MANAGED_MACHINE_MAX_ACTIVE,
      },
    },
  };
}

function applyReadTimeDefaults(config: TimConfig): TimConfig {
  const withTopLevelDefaults: TimConfig = {
    ...config,
    ...(config.managedMachines
      ? { managedMachines: applyManagedMachineDefaults(config.managedMachines) }
      : {}),
    artifactRetentionDays: config.artifactRetentionDays ?? 30,
  };

  const slackWorkspaces = withTopLevelDefaults.slack?.workspaces;
  const defaultSlackDailyDigestTimezone = slackWorkspaces
    ? getDefaultSlackDailyDigestTimezone()
    : undefined;
  return slackWorkspaces
    ? {
        ...withTopLevelDefaults,
        slack: {
          ...withTopLevelDefaults.slack,
          workspaces: Object.fromEntries(
            Object.entries(slackWorkspaces).map(([workspaceName, workspaceConfig]) => [
              workspaceName,
              {
                ...workspaceConfig,
                dailyDigest: {
                  ...workspaceConfig.dailyDigest,
                  time: workspaceConfig.dailyDigest?.time ?? DEFAULT_SLACK_DAILY_DIGEST_TIME,
                  timezone:
                    workspaceConfig.dailyDigest?.timezone ?? defaultSlackDailyDigestTimezone,
                  staleAfterHours:
                    workspaceConfig.dailyDigest?.staleAfterHours ??
                    DEFAULT_SLACK_DAILY_DIGEST_STALE_AFTER_HOURS,
                  weekdays: workspaceConfig.dailyDigest?.weekdays ?? [
                    ...DEFAULT_SLACK_DAILY_DIGEST_WEEKDAYS,
                  ],
                },
              },
            ])
          ),
        },
      }
    : withTopLevelDefaults;
}

/**
 * Orchestrates finding, loading, parsing, and validating the tim configuration.
 * Handles errors gracefully and logs user-friendly messages.
 * If a tim.local.yml file exists in the same directory as the main config,
 * its settings will override the main config.
 *
 * @param overridePath - An optional path explicitly provided by the user (e.g., via CLI flag).
 * @param options - Optional configuration options (e.g., quiet mode)
 * @returns The effective TimConfig object (either loaded or default).
 * @throws {Error} If configuration loading fails due to file not found (for override) or validation errors.
 */
export async function loadEffectiveConfig(
  overridePath?: string,
  options: LoadEffectiveConfigOptions = {}
): Promise<TimConfig> {
  let resolution: RepositoryConfigResolution;
  const resolver = await RepositoryConfigResolver.create({ overridePath, cwd: options.cwd });
  resolution = await resolver.resolve();

  const cacheKey = overridePath ? path.resolve(overridePath) : (resolution.gitRoot ?? '');
  const cachedConfig = foundConfigs.get(cacheKey);
  if (cachedConfig) {
    return cachedConfig;
  }

  const configPath = resolution.configPath;

  try {
    const globalConfigPath = await findGlobalConfigPath();
    const resolvedConfigPath = configPath ? path.resolve(configPath) : null;
    const resolvedGlobalConfigPath = globalConfigPath ? path.resolve(globalConfigPath) : null;
    const configIsGlobal = Boolean(
      resolvedConfigPath &&
      resolvedGlobalConfigPath &&
      resolvedGlobalConfigPath === resolvedConfigPath
    );
    const shouldLoadGlobal = Boolean(globalConfigPath && !configIsGlobal);
    // The global config is the only legitimate source of machine-local config. When the user
    // explicitly points --config at the global file, treat that file as the
    // source instead of stripping those blocks as if it were a repo.
    const globalConfig =
      shouldLoadGlobal && globalConfigPath ? await loadConfig(globalConfigPath) : undefined;
    const configExists = configPath ? await Bun.file(configPath).exists() : false;
    const baseConfig = getDefaultConfig();
    const config = configExists
      ? await loadConfig(configPath, {
          stripNodeId: !configIsGlobal,
          stripSlack: !configIsGlobal,
          stripGitHubWebhooks: !configIsGlobal,
        })
      : undefined;
    const localConfigPath = await findLocalConfigPath(configPath);
    let effectiveConfig: TimConfig;

    // The node ID, Slack, and GitHub webhook config are machine-local and must come only from the global config
    // (or an explicit --config pointing at the global file).
    const machineLocalNodeId =
      globalConfig?.nodeId ?? (configIsGlobal ? config?.nodeId : undefined);
    const machineLocalRunner =
      globalConfig?.runner ?? (configIsGlobal ? config?.runner : undefined);
    const machineLocalManagedMachines =
      globalConfig?.managedMachines ?? (configIsGlobal ? config?.managedMachines : undefined);
    const machineLocalOverseer =
      globalConfig?.overseer ?? (configIsGlobal ? config?.overseer : undefined);
    const machineLocalSlack = globalConfig?.slack ?? (configIsGlobal ? config?.slack : undefined);
    const machineLocalGitHubWebhooks =
      globalConfig?.githubWebhooks ?? (configIsGlobal ? config?.githubWebhooks : undefined);

    if (globalConfig) {
      effectiveConfig = mergeConfigs(baseConfig, globalConfig);
    } else {
      effectiveConfig = baseConfig;
    }

    if (config) {
      effectiveConfig = mergeConfigs(effectiveConfig, config);
    }

    if (localConfigPath) {
      try {
        const localConfig = await loadConfig(localConfigPath, {
          stripNodeId: true,
          stripSlack: true,
          stripGitHubWebhooks: true,
        });
        effectiveConfig = mergeConfigs(effectiveConfig, localConfig);

        const configSources = [
          configPath && config ? `Main: ${configPath}` : 'Default config',
          shouldLoadGlobal && globalConfigPath ? `\nGlobal: ${globalConfigPath}` : null,
          `\nLocal override: ${localConfigPath}`,
        ].filter((entry): entry is string => entry !== null);

        debugLog('Loaded configuration files', ...configSources);
      } catch (localErr: any) {
        if (localErr instanceof ConfigParseError) {
          throw localErr;
        }

        warn(`Error loading local override configuration: ${localErr.message}`);
        warn('Continuing with main configuration only');

        if (!quiet && configPath && config) {
          log('Loaded configuration file', configPath);
        } else if (!quiet && globalConfigPath) {
          log('Loaded configuration file', globalConfigPath);
        }
      }
    } else {
      if (configPath && config) {
        debugLog('Loaded configuration file', configPath);
      } else if (shouldLoadGlobal && globalConfigPath) {
        debugLog('Loaded configuration file', globalConfigPath);
      }
    }

    // Restore the machine-local node ID from the global config; repo/local configs cannot influence it.
    if (machineLocalNodeId !== undefined) {
      effectiveConfig = { ...effectiveConfig, nodeId: machineLocalNodeId };
    } else {
      const { nodeId: _stripped, ...rest } = effectiveConfig;
      effectiveConfig = rest as TimConfig;
    }

    // Restore the runner settings from the global config; repo/local configs cannot set them.
    if (machineLocalRunner !== undefined) {
      effectiveConfig = { ...effectiveConfig, runner: machineLocalRunner };
    } else {
      const { runner: _stripped, ...rest } = effectiveConfig;
      effectiveConfig = rest as TimConfig;
    }

    // Restore the managed machine settings from the global config; repo/local configs cannot set them.
    if (machineLocalManagedMachines !== undefined) {
      effectiveConfig = { ...effectiveConfig, managedMachines: machineLocalManagedMachines };
    } else {
      const { managedMachines: _stripped, ...rest } = effectiveConfig;
      effectiveConfig = rest as TimConfig;
    }

    // Restore the overseer settings from the global config; repo/local configs cannot set them.
    if (machineLocalOverseer !== undefined) {
      effectiveConfig = { ...effectiveConfig, overseer: machineLocalOverseer };
    } else {
      const { overseer: _stripped, ...rest } = effectiveConfig;
      effectiveConfig = rest as TimConfig;
    }

    // Restore machine-local Slack from the global config; repo/local configs cannot influence it.
    if (machineLocalSlack !== undefined) {
      effectiveConfig = { ...effectiveConfig, slack: machineLocalSlack };
    } else {
      const { slack: _stripped, ...rest } = effectiveConfig;
      effectiveConfig = rest as TimConfig;
    }

    // Restore machine-local GitHub webhook settings from the global config; repo/local configs cannot influence it.
    if (machineLocalGitHubWebhooks !== undefined) {
      effectiveConfig = { ...effectiveConfig, githubWebhooks: machineLocalGitHubWebhooks };
    } else {
      const { githubWebhooks: _stripped, ...rest } = effectiveConfig;
      effectiveConfig = rest as TimConfig;
    }

    effectiveConfig = applyReadTimeDefaults(effectiveConfig);
    assertNotificationCommandConfigured(effectiveConfig);

    const configWithMetadata: TimConfig = {
      ...effectiveConfig,
      isUsingExternalStorage: resolution.usingExternalStorage,
      externalRepositoryConfigDir: resolution.repositoryConfigDir,
      resolvedConfigPath: configPath,
      repositoryConfigName: resolution.repositoryName,
      repositoryRemoteUrl: resolution.remoteUrl ?? null,
    };

    if (resolution.usingExternalStorage && resolution.repositoryConfigDir && !options.quiet) {
      log(`Using external tim storage at ${resolution.repositoryConfigDir}`);
    }

    foundConfigs.set(cacheKey, configWithMetadata);
    return configWithMetadata;
  } catch (err: any) {
    if (!(err instanceof ConfigParseError)) {
      error(`Error loading or validating configuration: ${err.message}`);
    }
    throw err;
  }
}

/**
 * Best-effort loader for global configuration, intended for notification fallbacks.
 * Returns the default config when the global config is missing or invalid.
 */
export async function loadGlobalConfigForNotifications(overridePath?: string): Promise<TimConfig> {
  const baseConfig = getDefaultConfig();
  try {
    const globalConfigPath = await findGlobalConfigPath();
    if (!globalConfigPath) {
      return baseConfig;
    }

    const resolvedGlobalPath = path.resolve(globalConfigPath);
    if (overridePath && path.resolve(overridePath) === resolvedGlobalPath) {
      return baseConfig;
    }

    const globalConfig = await loadConfig(globalConfigPath);
    return mergeConfigs(baseConfig, globalConfig);
  } catch (err) {
    debugLog('Failed to load global configuration for notification fallback:', err);
    return baseConfig;
  }
}
