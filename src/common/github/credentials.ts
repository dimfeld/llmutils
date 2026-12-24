import { resolveGitHubToken } from './token.js';
import { getGitHubTokenProvider } from './token_provider.js';

/** True when GitHub API calls can have a token: from the provider, or a personal token. */
export function hasGitHubCredentials(): boolean {
  return getGitHubTokenProvider() !== null || !!resolveGitHubToken();
}
