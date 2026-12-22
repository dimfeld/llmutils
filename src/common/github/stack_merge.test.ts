import type { Octokit } from 'octokit';
import { describe, expect, test, vi } from 'vitest';

import {
  enableAutoMerge,
  fetchStackMergeInfo,
  getAsyncMergeResult,
  startAsyncMerge,
  writeNativePrStack,
} from './stack_merge.js';

function graphQlPr(number: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `PR_${number}`,
    number,
    title: `PR ${number}`,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    headRefOid: 'a'.repeat(40),
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    isInMergeQueue: false,
    isMergeQueueEnabled: true,
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    stackEntry: null,
    ...overrides,
  };
}

function fakeOctokit(handlers: { graphql?: unknown; request?: unknown }): Octokit {
  return {
    graphql: handlers.graphql ?? vi.fn(),
    request: handlers.request ?? vi.fn(),
  } as unknown as Octokit;
}

describe('fetchStackMergeInfo', () => {
  test('reads the native stack in position order', async () => {
    const stack = {
      number: 4,
      size: 2,
      baseRefName: 'main',
      entries: {
        nodes: [
          { position: 2, pullRequest: graphQlPr(11, { stackEntry: { position: 2 } }) },
          { position: 1, pullRequest: graphQlPr(10, { stackEntry: { position: 1 } }) },
        ],
      },
    };
    const graphql = vi.fn(async () => ({
      repository: {
        mergeCommitAllowed: false,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: 'SQUASH',
        pr0: { ...graphQlPr(10, { stackEntry: { position: 1 } }), stack },
        pr1: { ...graphQlPr(11, { stackEntry: { position: 2 } }), stack },
      },
    }));

    const info = await fetchStackMergeInfo('example', 'repo', [10, 11], {
      octokit: fakeOctokit({ graphql }),
    });

    expect(info.allowedMergeMethods).toEqual(['SQUASH', 'REBASE']);
    expect(info.defaultMergeMethod).toBe('SQUASH');
    expect(info.prs.map((pr) => pr.number)).toEqual([10, 11]);
    expect(info.prs[0].checkState).toBe('SUCCESS');
    expect(info.prs[0].nativeStack).toEqual({
      number: 4,
      size: 2,
      baseRefName: 'main',
      position: 1,
    });
    expect(info.nativeStack?.entries.map((entry) => [entry.position, entry.pr.number])).toEqual([
      [1, 10],
      [2, 11],
    ]);
    const query = (graphql.mock.calls[0] as unknown as [string])[0];
    expect(query).toContain('pr0: pullRequest(number: 10)');
    expect(query).toContain('pr1: pullRequest(number: 11)');
  });

  test('returns no native stack for PRs outside one, and skips missing PRs', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: false,
        rebaseMergeAllowed: false,
        viewerDefaultMergeMethod: 'MERGE',
        pr0: { ...graphQlPr(10), stack: null },
        pr1: null,
      },
    }));

    const info = await fetchStackMergeInfo('example', 'repo', [10, 99], {
      octokit: fakeOctokit({ graphql }),
    });

    expect(info.nativeStack).toBeNull();
    expect(info.prs.map((pr) => pr.number)).toEqual([10]);
    expect(info.prs[0].nativeStack).toBeNull();
  });
});

describe('startAsyncMerge', () => {
  test('returns the pending request from a 202 response', async () => {
    const request = vi.fn(async () => ({
      status: 202,
      data: { status: 'pending', details: { uuid: 'abc' } },
    }));

    const result = await startAsyncMerge(
      'example',
      'repo',
      11,
      { mergeMethod: 'SQUASH', expectedHeadSha: 'b'.repeat(40) },
      { octokit: fakeOctokit({ request }) }
    );

    expect(result).toEqual({ status: 'pending', uuid: 'abc', message: null, sha: null });
    expect(request).toHaveBeenCalledWith(
      'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge-async',
      {
        owner: 'example',
        repo: 'repo',
        pull_number: 11,
        merge_action: 'default',
        merge_method: 'squash',
        sha: 'b'.repeat(40),
      }
    );
  });

  test('leaves out the merge method when none is given', async () => {
    const request = vi.fn(async () => ({ status: 202, data: { status: 'pending', uuid: 'u' } }));

    await startAsyncMerge('example', 'repo', 11, {}, { octokit: fakeOctokit({ request }) });

    expect(request).toHaveBeenCalledWith(
      'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge-async',
      { owner: 'example', repo: 'repo', pull_number: 11, merge_action: 'default' }
    );
  });

  test('treats a 409 as the pending request that already exists', async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error('Conflict'), {
        status: 409,
        response: { data: { status: 'pending', details: { uuid: 'existing' } } },
      });
    });

    const result = await startAsyncMerge(
      'example',
      'repo',
      11,
      {},
      {
        octokit: fakeOctokit({ request }),
      }
    );

    expect(result.status).toBe('pending');
    expect(result.uuid).toBe('existing');
  });

  test('rethrows other errors', async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error('Pull request is a draft'), { status: 400 });
    });

    await expect(
      startAsyncMerge('example', 'repo', 11, {}, { octokit: fakeOctokit({ request }) })
    ).rejects.toThrow('Pull request is a draft');
  });

  test('a 200 response without a final status counts as merged', async () => {
    const request = vi.fn(async () => ({ status: 200, data: {} }));

    const result = await startAsyncMerge(
      'example',
      'repo',
      11,
      {},
      {
        octokit: fakeOctokit({ request }),
      }
    );

    expect(result.status).toBe('merged');
  });
});

describe('getAsyncMergeResult', () => {
  test('reads a failed result with its message', async () => {
    const request = vi.fn(async () => ({
      status: 200,
      data: { status: 'failed', details: { message: 'Required check failed' } },
    }));

    const result = await getAsyncMergeResult('example', 'repo', 11, 'abc', {
      octokit: fakeOctokit({ request }),
    });

    expect(result).toEqual({
      status: 'failed',
      uuid: 'abc',
      message: 'Required check failed',
      sha: null,
    });
    expect(request).toHaveBeenCalledWith(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/merge-async/{uuid}',
      { owner: 'example', repo: 'repo', pull_number: 11, uuid: 'abc' }
    );
  });

  test('treats an unknown status as pending', async () => {
    const request = vi.fn(async () => ({ status: 200, data: { status: 'processing' } }));

    const result = await getAsyncMergeResult('example', 'repo', 11, 'abc', {
      octokit: fakeOctokit({ request }),
    });

    expect(result.status).toBe('pending');
  });
});

describe('enableAutoMerge', () => {
  test('sends includeStack and the merge method', async () => {
    const graphql = vi.fn(async () => ({}));

    await enableAutoMerge(
      'PR_11',
      { mergeMethod: 'SQUASH', includeStack: true, expectedHeadOid: 'c'.repeat(40) },
      { octokit: fakeOctokit({ graphql }) }
    );

    expect(graphql).toHaveBeenCalledWith(expect.stringContaining('enablePullRequestAutoMerge'), {
      pullRequestId: 'PR_11',
      mergeMethod: 'SQUASH',
      includeStack: true,
      expectedHeadOid: 'c'.repeat(40),
    });
  });
});

test('uses the REST create and add routes for native stack membership', async () => {
  const request = vi.fn(async () => undefined);
  const deps = { octokit: fakeOctokit({ request }) };

  await writeNativePrStack('example', 'repo', null, [8, 3], deps);
  await writeNativePrStack('example', 'repo', 9, [5, 4], deps);

  expect(request.mock.calls).toEqual([
    [
      'POST /repos/{owner}/{repo}/stacks',
      {
        owner: 'example',
        repo: 'repo',
        pull_requests: [8, 3],
        headers: { 'X-GitHub-Api-Version': '2026-03-10' },
      },
    ],
    [
      'POST /repos/{owner}/{repo}/stacks/{stack_number}/add',
      {
        owner: 'example',
        repo: 'repo',
        stack_number: 9,
        pull_requests: [5, 4],
        headers: { 'X-GitHub-Api-Version': '2026-03-10' },
      },
    ],
  ]);
});
