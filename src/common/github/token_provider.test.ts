import { afterEach, describe, expect, test, vi } from 'vitest';

import { getOctokit } from './octokit.js';
import { hasGitHubCredentials } from './credentials.js';
import { resolveGitHubToken } from './token.js';
import { setGitHubTokenProvider } from './token_provider.js';
import { getGitHubUsername } from './user.js';

describe('GitHub token provider', () => {
  afterEach(() => {
    setGitHubTokenProvider(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test('replaces the personal token and gives no user', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'personal');
    expect(resolveGitHubToken()).toBe('personal');

    let calls = 0;
    setGitHubTokenProvider(async () => `installation-${++calls}`);

    expect(resolveGitHubToken()).toBeNull();
    expect(hasGitHubCredentials()).toBe(true);
    expect(await getGitHubUsername()).toBeNull();
    expect(await getGitHubUsername({ githubUsername: 'configured' })).toBe('configured');
    expect(calls).toBe(0);
  });

  test('gives each API request a current token, and other hosts none', async () => {
    const sent: Array<[string, string | null]> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push([url, new Headers(init.headers).get('authorization')]);
      return Response.json({ data: {} });
    });
    let calls = 0;
    setGitHubTokenProvider(async () => `installation-${++calls}`);
    const octokit = getOctokit();

    await octokit.request('GET /repos/{owner}/{repo}', { owner: 'acme', repo: 'app' });
    await octokit.graphql('query { viewer { login } }');
    await octokit.request('GET https://elsewhere.example/file');
    await getOctokit('explicit').request('GET /rate_limit');

    expect(sent).toEqual([
      ['https://api.github.com/repos/acme/app', 'token installation-1'],
      ['https://api.github.com/graphql', 'token installation-2'],
      ['https://elsewhere.example/file', null],
      ['https://api.github.com/rate_limit', 'token explicit'],
    ]);
  });
});
