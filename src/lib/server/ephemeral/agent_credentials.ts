/**
 * Supplies the agent credentials, the session variables, and the extra files of the server config
 * to a managed machine. Secrets go only in `env` or in an upload, never in `argv`.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import type { TimConfig } from '$tim/configSchema.js';
import {
  managedSecretValues,
  MANAGED_SESSION_ENV_FILE,
  type ManagedSessionEnv,
} from '$tim/runner/managed_session_env.js';
import { readCredential } from './credentials.js';
import { runGuestStep, type GuestMachine } from './guest_command.js';
import type { SpritesAdapter } from './sprites_adapter.js';
import { GUEST_PATH_LINE } from './tool_install.js';

export const MANAGED_EXECUTORS = ['claude-code', 'codex-cli'] as const;
export type ManagedExecutor = (typeof MANAGED_EXECUTORS)[number];

export type CredentialMachine = GuestMachine & Pick<SpritesAdapter, 'uploadFile'>;

/** What the server read from its config, before it sends anything. */
export interface AgentSupply {
  executors: ManagedExecutor[];
  sessionEnv: ManagedSessionEnv;
  codex: { authFile: Uint8Array<ArrayBuffer> } | { apiKey: string } | null;
  files: Array<{ target: string; content: Uint8Array<ArrayBuffer> }>;
  /** The values to remove from errors. */
  secrets: string[];
}

const COMMAND_TIMEOUT_MS = 2 * 60_000;

/** The hash of the auth.json that was uploaded last, relative to the home directory. */
const AUTH_MARKER = '.codex/.tim-auth-source-sha256';

/** Arguments: marker, hash. Prints `current` when the machine has the file of this hash. */
const AUTH_CHECK_SCRIPT = `if [ -f "$HOME/.codex/auth.json" ] && [ "$(cat "$HOME/$1" 2>/dev/null)" = "$2" ]; then echo current; fi`;

/** The key is in TIM_CODEX_API_KEY. Argument: marker. */
const API_KEY_SCRIPT = `set -eu
${GUEST_PATH_LINE}
rm -f "$HOME/$1"
printf %s "$TIM_CODEX_API_KEY" | { unset TIM_CODEX_API_KEY; codex login --with-api-key; }`;

/** Arguments: program and its arguments. */
const STATUS_SCRIPT = `${GUEST_PATH_LINE}
exec "$@"`;

const LOGIN_STATUS: Record<ManagedExecutor, string[]> = {
  'claude-code': ['claude', 'auth', 'status'],
  'codex-cli': ['codex', 'login', 'status'],
};

async function readServerFile(file: string): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return await Bun.file(file).bytes();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new Error(`Could not read the file ${file}: ${code}`);
  }
}

async function named<T>(setting: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new Error(`${setting}: ${(error as Error).message}`);
  }
}

/**
 * Reads the credentials of the listed executors, the `environment` variables, and the extra files.
 * An error names the setting, and contains no secret.
 */
export async function readAgentSupply(
  config: TimConfig,
  executors: readonly ManagedExecutor[]
): Promise<AgentSupply> {
  const settings = config.managedMachines ?? {};
  const sessionEnv: ManagedSessionEnv = { agent: {}, environment: {} };
  let codex: AgentSupply['codex'] = null;

  if (executors.includes('claude-code')) {
    const claude = settings.agents?.claudeCode;
    if (!claude) throw new Error('managedMachines.agents.claudeCode is not set');
    if ('oauthToken' in claude) {
      sessionEnv.agent.CLAUDE_CODE_OAUTH_TOKEN = await named(
        'managedMachines.agents.claudeCode.oauthToken',
        () => readCredential(claude.oauthToken)
      );
    } else {
      sessionEnv.agent.ANTHROPIC_API_KEY = await named(
        'managedMachines.agents.claudeCode.apiKey',
        () => readCredential(claude.apiKey)
      );
      // Without it, the Claude executor removes the API key.
      sessionEnv.agent.CLAUDE_API = 'true';
    }
  }

  if (executors.includes('codex-cli')) {
    const setting = settings.agents?.codex;
    if (!setting) throw new Error('managedMachines.agents.codex is not set');
    codex =
      'authFile' in setting
        ? {
            authFile: await named('managedMachines.agents.codex.authFile', () =>
              readServerFile(setting.authFile)
            ),
          }
        : {
            apiKey: await named('managedMachines.agents.codex.apiKey', () =>
              readCredential(setting.apiKey)
            ),
          };
  }

  for (const [name, reference] of Object.entries(settings.environment ?? {})) {
    sessionEnv.environment[name] = await named(`managedMachines.environment.${name}`, () =>
      readCredential(reference)
    );
  }

  const files: AgentSupply['files'] = [];
  for (const [index, file] of (settings.files ?? []).entries()) {
    files.push({
      target: file.target,
      content: await named(`managedMachines.files[${index}].source`, () =>
        readServerFile(file.source)
      ),
    });
  }

  const secrets = managedSecretValues(sessionEnv);
  if (codex && 'apiKey' in codex) secrets.push(codex.apiKey);
  return { executors: [...executors], sessionEnv, codex, files, secrets };
}

/** Writes the credentials to the machine, and checks the login of each listed executor. */
export async function supplyAgentCredentials(
  adapter: CredentialMachine,
  machineId: string,
  supply: AgentSupply
): Promise<void> {
  const { sessionEnv, codex, secrets } = supply;
  const step = (problem: string, script: string, args: string[], env?: Record<string, string>) =>
    runGuestStep(
      adapter,
      machineId,
      problem,
      {
        argv: ['/bin/sh', '-c', script, 'tim-credentials', ...args],
        env,
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
      secrets
    );

  const home = (await step('tim could not examine the machine', 'printf %s "$HOME"', [])).stdout;
  if (!home.startsWith('/')) throw new Error('The machine has no HOME directory');
  const upload = (file: string, content: Uint8Array<ArrayBuffer>): Promise<void> =>
    adapter.uploadFile(machineId, path.posix.join(home, file), content, 0o600);
  const text = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);

  // Written completely each time, so that removed settings disappear.
  await upload(MANAGED_SESSION_ENV_FILE, text(JSON.stringify(sessionEnv)));

  if (codex && 'apiKey' in codex) {
    await step('Codex could not log in with the API key', API_KEY_SCRIPT, [AUTH_MARKER], {
      TIM_CODEX_API_KEY: codex.apiKey,
    });
  } else if (codex) {
    // Codex changes the refresh token in its copy, so only a changed server file replaces it.
    const hash = createHash('sha256').update(codex.authFile).digest('hex');
    const check = await step(
      'tim could not examine the Codex login of the machine',
      AUTH_CHECK_SCRIPT,
      [AUTH_MARKER, hash]
    );
    if (check.stdout.trim() !== 'current') {
      await upload('.codex/auth.json', codex.authFile);
      await upload(AUTH_MARKER, text(hash));
    }
  }

  for (const file of supply.files) {
    await upload(path.posix.normalize(file.target.slice(2)), file.content);
  }

  for (const executor of supply.executors) {
    await step(
      `The login check of ${executor} failed`,
      STATUS_SCRIPT,
      LOGIN_STATUS[executor],
      executor === 'claude-code' ? sessionEnv.agent : undefined
    );
  }
}
