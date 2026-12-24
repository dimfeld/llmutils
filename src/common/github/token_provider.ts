/** Returns a current token. It can make a request, and throws when no token is available. */
export type GitHubTokenProvider = () => Promise<string>;

let tokenProvider: GitHubTokenProvider | null = null;

/**
 * A managed machine registers a provider of GitHub App tokens at the start of the CLI. Personal
 * tokens are then never used.
 */
export function setGitHubTokenProvider(provider: GitHubTokenProvider | null): void {
  tokenProvider = provider;
}

export function getGitHubTokenProvider(): GitHubTokenProvider | null {
  return tokenProvider;
}
