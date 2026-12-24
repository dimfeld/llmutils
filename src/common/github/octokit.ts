import { Octokit } from 'octokit';
import { debugLog } from '../../logging.js';
import { resolveGitHubToken } from './token.js';
import { getGitHubTokenProvider } from './token_provider.js';

/** The hosts that can receive a token of the token provider. */
const GITHUB_API_ORIGINS = ['https://api.github.com', 'https://uploads.github.com'];

export function getOctokit(authToken?: string | null): Octokit {
  const provider = authToken ? null : getGitHubTokenProvider();
  const octokit = new Octokit({
    auth: provider ? undefined : (authToken ?? resolveGitHubToken()),
  });

  if (provider) {
    // Get the token for each request, so that a long process continues after a token expires.
    octokit.hook.before('request', async (options) => {
      const { origin } = new URL(options.url, options.baseUrl);
      if (GITHUB_API_ORIGINS.includes(origin)) {
        options.headers.authorization = `token ${await provider()}`;
      }
    });
  }

  octokit.hook.wrap('request', async (request, options) => {
    const method = options.method ?? 'GET';
    const url = options.url ?? '';
    debugLog(`GitHub API ${method} ${url}`);

    const response = await request(options);

    const remaining = response.headers['x-ratelimit-remaining'];
    const used = response.headers['x-ratelimit-used'];
    const limit = response.headers['x-ratelimit-limit'];
    const resource = response.headers['x-ratelimit-resource'];

    debugLog(
      `GitHub API ${method} ${url} -> ${response.status}`,
      `(rate limit: ${used}/${limit} used, ${remaining} remaining${resource ? `, resource: ${resource}` : ''})`
    );
    debugLog('GitHub API response data:', response.data);

    return response;
  });

  return octokit;
}
