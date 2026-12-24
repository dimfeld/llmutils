// GitHub access of a managed machine: tokens come from the tim server, and are only in memory.
// See `docs/runner.md`.

import * as os from 'node:os';
import * as path from 'node:path';

import {
  getGitHubTokenProvider,
  type GitHubTokenProvider,
} from '../../common/github/token_provider.js';
import type { CompleteRunnerConfig } from './config.js';
import { createRunnerServerApi } from './server_api.js';

/** A token with less time left is replaced. */
const RENEW_BUFFER_MS = 5 * 60 * 1000;

/** The path of the gh launcher that `tim runner setup-github` writes. */
export function ghLauncherPath(home: string = os.homedir()): string {
  return path.join(home, '.local/share/tim-runner/bin/gh');
}

/** The `gh` program for tim. On a managed machine it is the launcher, also with an unusual PATH. */
export function ghExecutable(): string {
  return getGitHubTokenProvider() ? ghLauncherPath() : 'gh';
}

/** Keeps the token of the server in this process until shortly before it expires. */
export function createManagedGitHubTokenProvider(
  runner: CompleteRunnerConfig
): GitHubTokenProvider {
  const api = createRunnerServerApi(runner);
  let current: { token: string; expiresAt: number } | null = null;
  let request: Promise<string> | null = null;

  const renew = async (): Promise<string> => {
    const { token, expiresAt } = await api.getGithubToken();
    current = { token, expiresAt: Date.parse(expiresAt) };
    return token;
  };

  return () => {
    if (current && current.expiresAt - Date.now() > RENEW_BUFFER_MS) {
      return Promise.resolve(current.token);
    }
    request ??= renew().finally(() => (request = null));
    return request;
  };
}
