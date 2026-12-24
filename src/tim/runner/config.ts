import { runnerConfigSchema, type RunnerConfig, type TimConfig } from '../configSchema.js';

/** Environment variables that override the `runner` config section. */
export const RUNNER_ENV = {
  serverUrl: 'TIM_RUNNER_SERVER_URL',
  token: 'TIM_RUNNER_TOKEN',
} as const;

export const RUNNER_CONFIGURE_COMMAND =
  'tim runner configure --server <url> --host-id <id> --token <token> [--name <name>]';

/**
 * Returns the runner settings of this machine: the `runner` section of the global config, with
 * `TIM_RUNNER_SERVER_URL` and `TIM_RUNNER_TOKEN` overrides. Throws when an override is invalid.
 * Values can be missing; use `requireRunnerConfig()` before connecting.
 */
export function resolveRunnerConfig(
  config: Pick<TimConfig, 'runner'>,
  env: NodeJS.ProcessEnv = process.env
): RunnerConfig {
  const resolved: RunnerConfig = { ...config.runner };
  const serverUrl = env[RUNNER_ENV.serverUrl]?.trim();
  if (serverUrl) {
    resolved.serverUrl = serverUrl;
  }
  const token = env[RUNNER_ENV.token]?.trim();
  if (token) {
    resolved.token = token;
  }

  const result = runnerConfigSchema.safeParse(resolved);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid runner configuration: ${problems}`);
  }
  return result.data;
}

export type CompleteRunnerConfig = Required<Pick<RunnerConfig, 'serverUrl' | 'hostId' | 'token'>> &
  Pick<RunnerConfig, 'name' | 'managed'>;

/** Names of the required runner settings that are missing. */
export function missingRunnerConfigKeys(runner: RunnerConfig): string[] {
  const missing: string[] = [];
  if (!runner.serverUrl) missing.push(`runner.serverUrl (or ${RUNNER_ENV.serverUrl})`);
  if (!runner.hostId) missing.push('runner.hostId');
  if (!runner.token) missing.push(`runner.token (or ${RUNNER_ENV.token})`);
  return missing;
}

/** Returns the complete runner settings, or throws an error that names the missing values. */
export function requireRunnerConfig(runner: RunnerConfig): CompleteRunnerConfig {
  const missing = missingRunnerConfigKeys(runner);
  if (missing.length > 0) {
    throw new Error(
      `The runner is not configured. Missing: ${missing.join(', ')}.\n` +
        `Register this host on the server with \`tim host add <name>\`, then run:\n  ${RUNNER_CONFIGURE_COMMAND}`
    );
  }
  return runner as CompleteRunnerConfig;
}

const DEFAULT_SERVER_PORT = 8123;

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The command that configures a runner for a registered host. */
export function buildRunnerConfigureCommand(input: {
  serverUrl: string;
  hostId: string;
  token: string;
  name?: string;
}): string {
  const parts = [
    'tim runner configure',
    `--server ${shellQuote(input.serverUrl)}`,
    `--host-id ${shellQuote(input.hostId)}`,
    `--token ${shellQuote(input.token)}`,
  ];
  if (input.name) {
    parts.push(`--name ${shellQuote(input.name)}`);
  }
  return parts.join(' ');
}

function isWildcardOrLoopback(address: string): boolean {
  return ['0.0.0.0', '::', '[::]', '127.0.0.1', '::1', '[::1]', 'localhost'].includes(
    address.toLowerCase()
  );
}

/**
 * A best guess of the URL that a runner on another machine uses to reach this server: the
 * listen address when it is a specific address, else the hostname of this machine, with the
 * port of the WebSocket server. The user can override it.
 */
export function guessRunnerServerUrl(
  config: Pick<TimConfig, 'headless'>,
  hostname: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  let port = DEFAULT_SERVER_PORT;
  const configuredUrl = env.TIM_HEADLESS_URL?.trim() || config.headless?.url;
  if (configuredUrl) {
    try {
      const parsed = Number.parseInt(new URL(configuredUrl).port, 10);
      if (Number.isInteger(parsed)) port = parsed;
    } catch {
      // Keep the default port.
    }
  }
  const envPort = Number.parseInt(env.TIM_WS_PORT ?? '', 10);
  if (Number.isInteger(envPort) && envPort > 0) {
    port = envPort;
  }

  const listenAddress = env.TIM_WS_LISTEN_ADDRESS?.trim() || config.headless?.listenAddress;
  const host =
    listenAddress && !isWildcardOrLoopback(listenAddress)
      ? listenAddress.includes(':') && !listenAddress.startsWith('[')
        ? `[${listenAddress}]`
        : listenAddress
      : hostname;
  return `ws://${host}:${port}`;
}
