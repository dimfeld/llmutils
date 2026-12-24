// The GitHub commands of a managed machine: the setup, the git credential helper, and the gh
// launcher. See `docs/runner.md`.
//
// Git reads stdout of the helper, and programs read stdout of gh. Write nothing else there.

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { text } from 'node:stream/consumers';

import { log, writeStderr, writeStdout } from '../../logging.js';
import { loadMachineRunnerConfig } from '../plan_server/activation.js';
import type { CompleteRunnerConfig } from '../runner/config.js';
import { setupManagedGitHubAccess } from '../runner/github_setup.js';
import { ghLauncherPath } from '../runner/managed_github.js';
import { createRunnerServerApi } from '../runner/server_api.js';
import type { GithubTokenResponse } from '../runner/server_api_schema.js';

export async function requireManagedRunner(): Promise<CompleteRunnerConfig> {
  const runner = await loadMachineRunnerConfig();
  if (!runner?.managed) {
    throw new Error(
      'This command works only on a managed machine. The server configures such a machine with `tim runner configure --managed`.'
    );
  }
  return runner;
}

async function requestToken(): Promise<GithubTokenResponse> {
  return createRunnerServerApi(await requireManagedRunner()).getGithubToken();
}

export async function handleRunnerSetupGithubCommand(): Promise<void> {
  await requireManagedRunner();
  await setupManagedGitHubAccess();
  log('Configured git and gh to use GitHub tokens of the tim server.');
}

/** Parses the `key=value` lines that git writes to a credential helper. */
function parseCredentialAttributes(input: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const line of input.split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) attributes.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return attributes;
}

/** `owner/repo` of a git path such as `owner/repo.git`, in lowercase. */
function repositoryOfPath(gitPath: string): string {
  return gitPath
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

/** `store` and `erase` do nothing: a token is never kept. */
export async function handleRunnerGitCredentialCommand(operation: string): Promise<void> {
  if (operation !== 'get') return;
  const attributes = parseCredentialAttributes(await text(process.stdin));
  if (attributes.get('protocol') !== 'https' || attributes.get('host') !== 'github.com') return;

  try {
    const { token, repository } = await requestToken();
    const requested = repositoryOfPath(attributes.get('path') ?? '');
    if (requested !== repository.toLowerCase()) {
      throw new Error(
        `This machine has access to only ${repository}, not to ${requested || 'an unnamed repository'}.`
      );
    }
    writeStdout(`username=x-access-token\npassword=${token}\n`);
  } catch (err) {
    writeStderr(`tim: ${(err as Error).message}\n`);
    // Git must not ask another helper or the user.
    writeStdout('quit=1\n');
  }
}

/** The `gh` program on PATH that is not the launcher. */
async function findGh(): Promise<string> {
  const launcher = await fs.realpath(ghLauncherPath()).catch(() => ghLauncherPath());
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, 'gh');
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.realpath(candidate)) !== launcher) return candidate;
    } catch {
      // There is no program here.
    }
  }
  throw new Error('gh is not installed on this machine. Install the GitHub CLI, and try again.');
}

/** Variables that gh would use instead of, or in addition to, the token of the server. */
const PERSONAL_TOKEN_VARIABLES = ['GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

/**
 * Runs gh with a current token, and ends with its exit code or signal. Without a token, gh does not
 * run, so it never uses a login of this machine.
 */
export async function handleRunnerGhCommand(args: string[]): Promise<void> {
  const { token } = await requestToken();
  const env: NodeJS.ProcessEnv = { ...process.env, GH_TOKEN: token };
  for (const name of PERSONAL_TOKEN_VARIABLES) delete env[name];

  const child = spawn(await findGh(), args, { stdio: 'inherit', env });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  // The handlers of the CLI would end this process before gh ends.
  for (const signal of signals) {
    process.removeAllListeners(signal);
    process.on(signal, () => child.kill(signal));
  }
  const { code, signal } = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    process.exitCode = 128 + os.constants.signals[signal];
    return;
  }
  process.exitCode = code ?? 1;
}
