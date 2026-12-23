import { afterEach, describe, expect, test, vi } from 'vitest';
import * as octokitModule from './octokit.js';

// Mock the octokit module
vi.mock('./octokit.js', () => ({
  getOctokit: vi.fn(),
}));

describe('common/github/pr_status', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('fetchPrFullStatus normalizes checks, reviews, and labels', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          number: 42,
          author: { __typename: 'Bot', login: 'dependabot' },
          title: 'Add PR status monitoring',
          body: 'Line one\r\nLine two',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          mergedAt: null,
          headRefOid: 'abc123',
          baseRefName: 'main',
          headRefName: 'feature/pr-status',
          reviewDecision: 'APPROVED',
          mergeQueueEntry: { enqueuedAt: '2026-03-20T00:06:00.000Z' },
          additions: 42,
          deletions: 17,
          changedFiles: 3,
          labels: {
            nodes: [null, { name: 'backend', color: '00ff00' }],
          },
          reviews: {
            nodes: [
              null,
              {
                author: { login: 'reviewer-1' },
                state: 'APPROVED',
                body: 'Looks good\r\nfrom here.',
                submittedAt: '2026-03-20T00:00:00.000Z',
              },
              {
                author: null,
                state: 'COMMENTED',
                body: null,
                submittedAt: '2026-03-20T00:01:00.000Z',
              },
              {
                author: { __typename: 'Bot', login: 'df-reviewflow' },
                state: 'APPROVED',
                body: null,
                submittedAt: '2026-03-20T00:02:00.000Z',
              },
              {
                author: { __typename: 'Bot', login: 'other-bot[bot]' },
                state: 'COMMENTED',
                body: null,
                submittedAt: '2026-03-20T00:03:00.000Z',
              },
            ],
          },
          commits: {
            nodes: [
              {
                commit: {
                  pushedDate: '2026-03-20T00:05:00.000Z',
                  committedDate: '2026-03-20T00:04:30.000Z',
                  statusCheckRollup: {
                    state: 'FAILURE',
                    contexts: {
                      nodes: [
                        null,
                        {
                          __typename: 'CheckRun',
                          name: 'unit tests',
                          status: 'COMPLETED',
                          conclusion: 'SUCCESS',
                          detailsUrl: 'https://example.com/checks/1',
                          startedAt: '2026-03-20T00:00:00.000Z',
                          completedAt: '2026-03-20T00:02:00.000Z',
                        },
                        {
                          __typename: 'StatusContext',
                          context: 'buildkite',
                          state: 'PENDING',
                          targetUrl: 'https://example.com/status/2',
                          createdAt: '2026-03-20T00:03:00.000Z',
                        },
                        {
                          __typename: 'StatusContext',
                          context: 'legacy-ci',
                          state: 'ERROR',
                          targetUrl: null,
                          createdAt: '2026-03-20T00:04:00.000Z',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrFullStatus } = await import('./pr_status.ts');
    const result = await fetchPrFullStatus('owner', 'repo', 42);

    expect(graphql.mock.calls[0]?.[0]).not.toContain('replyTo');

    expect(result).toEqual({
      author: 'dependabot[bot]',
      number: 42,
      title: 'Add PR status monitoring',
      body: 'Line one\nLine two',
      state: 'open',
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergedAt: null,
      headSha: 'abc123',
      baseSha: undefined,
      baseRefName: 'main',
      headRefName: 'feature/pr-status',
      createdAt: undefined,
      updatedAt: undefined,
      reviewDecision: 'APPROVED',
      requestedReviewers: [],
      labels: [{ name: 'backend', color: '00ff00' }],
      reviews: [
        {
          author: 'reviewer-1',
          state: 'APPROVED',
          body: 'Looks good\nfrom here.',
          submittedAt: '2026-03-20T00:00:00.000Z',
        },
        {
          author: 'df-reviewflow[bot]',
          state: 'APPROVED',
          body: null,
          submittedAt: '2026-03-20T00:02:00.000Z',
        },
        {
          author: 'other-bot[bot]',
          state: 'COMMENTED',
          body: null,
          submittedAt: '2026-03-20T00:03:00.000Z',
        },
      ],
      checks: [
        {
          name: 'unit tests',
          status: 'completed',
          conclusion: 'success',
          detailsUrl: 'https://example.com/checks/1',
          startedAt: '2026-03-20T00:00:00.000Z',
          completedAt: '2026-03-20T00:02:00.000Z',
          source: 'check_run',
        },
        {
          name: 'buildkite',
          status: 'pending',
          conclusion: null,
          detailsUrl: 'https://example.com/status/2',
          startedAt: null,
          completedAt: null,
          source: 'status_context',
        },
        {
          name: 'legacy-ci',
          status: 'completed',
          conclusion: 'error',
          detailsUrl: null,
          startedAt: null,
          completedAt: '2026-03-20T00:04:00.000Z',
          source: 'status_context',
        },
      ],
      checkRollupState: 'failure',
      latestCommitPushedAt: '2026-03-20T00:05:00.000Z',
      mergeQueueEnqueuedAt: '2026-03-20T00:06:00.000Z',
      additions: 42,
      deletions: 17,
      changedFiles: 3,
    });
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  test('fetchPrFullStatus includes review requests from later pages', async () => {
    const graphql = vi.fn(async (_query: string, variables: { cursor?: string }) => ({
      repository: {
        pullRequest: variables.cursor
          ? {
              reviewRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ requestedReviewer: { __typename: 'User', login: 'second-reviewer' } }],
              },
            }
          : {
              number: 42,
              title: 'Paged review requests',
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              mergedAt: null,
              reviewDecision: 'REVIEW_REQUIRED',
              reviewRequests: {
                pageInfo: { hasNextPage: true, endCursor: 'page-2' },
                nodes: [{ requestedReviewer: { __typename: 'User', login: 'first-reviewer' } }],
              },
              labels: { nodes: [] },
              reviews: { nodes: [] },
              commits: { nodes: [] },
            },
      },
    }));
    vi.mocked(octokitModule.getOctokit).mockReturnValue({ graphql });

    const { fetchPrFullStatus } = await import('./pr_status.ts');
    const result = await fetchPrFullStatus('owner', 'repo', 42);

    expect(result.requestedReviewers).toEqual(['first-reviewer', 'second-reviewer']);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[1]?.[1]).toEqual({
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      cursor: 'page-2',
    });
  });

  test('fetchPrFullStatus reads the auto-merge request', async () => {
    const makePr = (autoMergeRequest: unknown) => ({
      number: 42,
      title: 'Auto-merge',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergedAt: null,
      reviewDecision: 'APPROVED',
      autoMergeRequest,
      reviewRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      labels: { nodes: [] },
      reviews: { nodes: [] },
      commits: { nodes: [] },
    });
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({
        repository: {
          pullRequest: makePr({ enabledAt: '2026-03-20T00:07:00.000Z', mergeMethod: 'SQUASH' }),
        },
      })
      .mockResolvedValueOnce({ repository: { pullRequest: makePr(null) } });
    vi.mocked(octokitModule.getOctokit).mockReturnValue({ graphql });

    const { fetchPrFullStatus } = await import('./pr_status.ts');

    expect((await fetchPrFullStatus('owner', 'repo', 42)).autoMerge).toEqual({
      enabledAt: '2026-03-20T00:07:00.000Z',
      mergeMethod: 'SQUASH',
    });
    expect((await fetchPrFullStatus('owner', 'repo', 42)).autoMerge).toBeNull();
    expect(graphql.mock.calls[0]?.[0]).toContain('autoMergeRequest');
  });

  test('fetchPrFullStatus keeps only the latest review per author', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          number: 49,
          title: 'Deduplicate reviews',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          mergedAt: null,
          headRefOid: 'def456',
          baseRefName: 'main',
          headRefName: 'feature/review-dedupe',
          reviewDecision: 'APPROVED',
          labels: {
            nodes: [],
          },
          reviews: {
            nodes: [
              {
                author: { login: 'reviewer-1' },
                state: 'CHANGES_REQUESTED',
                body: 'First pass',
                submittedAt: '2026-03-20T00:00:00.000Z',
              },
              {
                author: { login: 'reviewer-2' },
                state: 'COMMENTED',
                body: 'Comment',
                submittedAt: '2026-03-20T00:01:00.000Z',
              },
              {
                author: { login: 'reviewer-1' },
                state: 'APPROVED',
                body: 'Latest pass',
                submittedAt: '2026-03-20T00:02:00.000Z',
              },
              {
                author: { login: 'reviewer-2' },
                state: 'APPROVED',
                body: 'Ship it',
                submittedAt: '2026-03-20T00:03:00.000Z',
              },
            ],
          },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: 'SUCCESS',
                    contexts: {
                      nodes: [],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrFullStatus } = await import('./pr_status.ts');

    await expect(fetchPrFullStatus('owner', 'repo', 49)).resolves.toMatchObject({
      reviews: [
        {
          author: 'reviewer-1',
          state: 'APPROVED',
          body: 'Latest pass',
          submittedAt: '2026-03-20T00:02:00.000Z',
        },
        {
          author: 'reviewer-2',
          state: 'APPROVED',
          body: 'Ship it',
          submittedAt: '2026-03-20T00:03:00.000Z',
        },
      ],
    });
  });

  test('warns and falls back for unknown enum values', async () => {
    const warn = vi.fn(() => {});
    const originalWarn = console.warn;
    console.warn = warn;

    try {
      const graphql = vi.fn(async (_query: string, variables: { prNumber: number }) => {
        if (variables.prNumber === 46) {
          return {
            repository: {
              pullRequest: {
                number: 46,
                title: 'Unknown PR state fallback',
                state: 'SUPER_OPEN',
                isDraft: false,
                mergeable: 'MERGEABLE',
                mergedAt: null,
                headRefOid: 'ghi789',
                baseRefName: 'main',
                headRefName: 'feature/unknown-pr-state',
                reviewDecision: null,
                labels: {
                  nodes: [],
                },
                reviews: {
                  nodes: [],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'PENDING',
                          contexts: {
                            nodes: [],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        if (variables.prNumber === 47) {
          return {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'PENDING',
                          contexts: {
                            nodes: [
                              {
                                __typename: 'CheckRun',
                                name: 'mystery-check',
                                status: 'BLOCKED',
                                conclusion: null,
                                detailsUrl: null,
                                startedAt: null,
                                completedAt: null,
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        if (variables.prNumber === 48) {
          return {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'FAILURE',
                          contexts: {
                            nodes: [
                              {
                                __typename: 'CheckRun',
                                name: 'mystery-conclusion',
                                status: 'COMPLETED',
                                conclusion: 'MYSTERY',
                                detailsUrl: null,
                                startedAt: null,
                                completedAt: null,
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        if (variables.prNumber === 49) {
          return {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'MYSTERY',
                          contexts: {
                            nodes: [],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        if (variables.prNumber === 51) {
          return {
            repository: {
              pullRequest: {
                number: 51,
                title: 'Unknown review decision fallback',
                state: 'OPEN',
                isDraft: false,
                mergeable: 'MERGEABLE',
                mergedAt: null,
                headRefOid: 'jkl012',
                baseRefName: 'main',
                headRefName: 'feature/unknown-review-decision',
                reviewDecision: 'MYSTERY_DECISION',
                labels: {
                  nodes: [],
                },
                reviews: {
                  nodes: [],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'SUCCESS',
                          contexts: {
                            nodes: [],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        if (variables.prNumber === 52) {
          return {
            repository: {
              pullRequest: {
                number: 52,
                title: 'Unknown review state fallback',
                state: 'OPEN',
                isDraft: false,
                mergeable: 'MERGEABLE',
                mergedAt: null,
                headRefOid: 'mno345',
                baseRefName: 'main',
                headRefName: 'feature/unknown-review-state',
                reviewDecision: 'APPROVED',
                labels: {
                  nodes: [],
                },
                reviews: {
                  nodes: [
                    {
                      author: { login: 'reviewer-1' },
                      state: 'MYSTERY_REVIEW_STATE',
                      submittedAt: '2026-03-20T00:06:00.000Z',
                    },
                  ],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'SUCCESS',
                          contexts: {
                            nodes: [],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        if (variables.prNumber === 53) {
          return {
            repository: {
              pullRequest: {
                number: 53,
                title: 'Unknown mergeable fallback',
                state: 'OPEN',
                isDraft: false,
                mergeable: 'MYSTERY_MERGEABLE',
                mergedAt: null,
                headRefOid: 'pqr678',
                baseRefName: 'main',
                headRefName: 'feature/unknown-mergeable',
                reviewDecision: 'APPROVED',
                labels: {
                  nodes: [],
                },
                reviews: {
                  nodes: [],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'SUCCESS',
                          contexts: {
                            nodes: [],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }

        return {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        state: 'PENDING',
                        contexts: {
                          nodes: [
                            {
                              __typename: 'StatusContext',
                              context: 'legacy-status',
                              state: 'BLOCKED',
                              targetUrl: null,
                              createdAt: '2026-03-20T00:05:00.000Z',
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      });

      const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
      mockGetOctokit.mockReturnValue({
        graphql,
      });

      const { fetchPrCheckStatus, fetchPrFullStatus } = await import('./pr_status.ts');

      await expect(fetchPrFullStatus('owner', 'repo', 46)).resolves.toMatchObject({
        state: 'open',
      });
      await expect(fetchPrCheckStatus('owner', 'repo', 47)).resolves.toEqual({
        checks: [
          {
            name: 'mystery-check',
            status: 'pending',
            conclusion: null,
            detailsUrl: null,
            startedAt: null,
            completedAt: null,
            source: 'check_run',
          },
        ],
        checkRollupState: 'pending',
      });
      await expect(fetchPrCheckStatus('owner', 'repo', 48)).resolves.toEqual({
        checks: [
          {
            name: 'mystery-conclusion',
            status: 'completed',
            conclusion: null,
            detailsUrl: null,
            startedAt: null,
            completedAt: null,
            source: 'check_run',
          },
        ],
        checkRollupState: 'failure',
      });
      await expect(fetchPrCheckStatus('owner', 'repo', 49)).resolves.toEqual({
        checks: [],
        checkRollupState: null,
      });
      await expect(fetchPrCheckStatus('owner', 'repo', 50)).resolves.toEqual({
        checks: [
          {
            name: 'legacy-status',
            status: 'pending',
            conclusion: null,
            detailsUrl: null,
            startedAt: null,
            completedAt: null,
            source: 'status_context',
          },
        ],
        checkRollupState: 'pending',
      });
      await expect(fetchPrFullStatus('owner', 'repo', 51)).resolves.toMatchObject({
        reviewDecision: 'REVIEW_REQUIRED',
      });
      await expect(fetchPrFullStatus('owner', 'repo', 52)).resolves.toMatchObject({
        reviews: [
          {
            author: 'reviewer-1',
            state: 'COMMENTED',
            submittedAt: '2026-03-20T00:06:00.000Z',
          },
        ],
      });
      await expect(fetchPrFullStatus('owner', 'repo', 53)).resolves.toMatchObject({
        mergeable: 'UNKNOWN',
      });

      expect(warn).toHaveBeenCalledTimes(8);
      expect(warn).toHaveBeenNthCalledWith(
        1,
        'Unknown GitHub PR state: SUPER_OPEN. Falling back to open.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        2,
        'Unknown GitHub check status: BLOCKED. Falling back to pending.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        3,
        'Unknown GitHub check conclusion: MYSTERY. Falling back to null.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        4,
        'Unknown GitHub check rollup state: MYSTERY. Falling back to null.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        5,
        'Unknown GitHub status context state: BLOCKED. Falling back to pending.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        6,
        'Unknown GitHub review decision: MYSTERY_DECISION. Falling back to REVIEW_REQUIRED.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        7,
        'Unknown GitHub review state: MYSTERY_REVIEW_STATE. Falling back to COMMENTED.'
      );
      expect(warn).toHaveBeenNthCalledWith(
        8,
        'Unknown GitHub mergeable state: MYSTERY_MERGEABLE. Falling back to UNKNOWN.'
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  test('fetchPrCheckStatus returns lightweight normalized checks', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: 'PENDING',
                    contexts: {
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          databaseId: 123,
                          name: 'lint',
                          status: 'IN_PROGRESS',
                          conclusion: null,
                          detailsUrl: 'https://example.com/checks/lint',
                          startedAt: '2026-03-20T00:10:00.000Z',
                          completedAt: null,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrCheckStatus } = await import('./pr_status.ts');
    const result = await fetchPrCheckStatus('owner', 'repo', 43);

    expect(result).toEqual({
      checks: [
        {
          name: 'lint',
          status: 'in_progress',
          conclusion: null,
          detailsUrl: 'https://example.com/checks/lint',
          startedAt: '2026-03-20T00:10:00.000Z',
          completedAt: null,
          source: 'check_run',
        },
      ],
      checkRollupState: 'pending',
    });
  });

  test('fetchPrCheckStatus keeps the newest run when duplicate check names are unordered', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: 'FAILURE',
                    contexts: {
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          databaseId: 300,
                          name: 'Test',
                          status: 'COMPLETED',
                          conclusion: 'FAILURE',
                          detailsUrl: 'https://example.com/checks/new-failure',
                          startedAt: '2026-03-20T00:10:00.000Z',
                          completedAt: '2026-03-20T00:20:00.000Z',
                        },
                        {
                          __typename: 'CheckRun',
                          databaseId: 200,
                          name: 'Test',
                          status: 'COMPLETED',
                          conclusion: 'SKIPPED',
                          detailsUrl: 'https://example.com/checks/old-skipped',
                          startedAt: '2026-03-20T00:01:00.000Z',
                          completedAt: '2026-03-20T00:01:00.000Z',
                        },
                        {
                          __typename: 'CheckRun',
                          databaseId: 401,
                          name: 'Lint',
                          status: 'IN_PROGRESS',
                          conclusion: null,
                          detailsUrl: 'https://example.com/checks/new-running',
                          startedAt: '2026-03-20T00:30:00.000Z',
                          completedAt: null,
                        },
                        {
                          __typename: 'CheckRun',
                          databaseId: 400,
                          name: 'Lint',
                          status: 'COMPLETED',
                          conclusion: 'FAILURE',
                          detailsUrl: 'https://example.com/checks/old-failure',
                          startedAt: '2026-03-20T00:05:00.000Z',
                          completedAt: '2026-03-20T00:15:00.000Z',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    vi.mocked(octokitModule.getOctokit).mockReturnValue({ graphql });

    const { fetchPrCheckStatus } = await import('./pr_status.ts');

    await expect(fetchPrCheckStatus('owner', 'repo', 43)).resolves.toEqual({
      checks: [
        {
          name: 'Test',
          status: 'completed',
          conclusion: 'failure',
          detailsUrl: 'https://example.com/checks/new-failure',
          startedAt: '2026-03-20T00:10:00.000Z',
          completedAt: '2026-03-20T00:20:00.000Z',
          source: 'check_run',
        },
        {
          name: 'Lint',
          status: 'in_progress',
          conclusion: null,
          detailsUrl: 'https://example.com/checks/new-running',
          startedAt: '2026-03-20T00:30:00.000Z',
          completedAt: null,
          source: 'check_run',
        },
      ],
      checkRollupState: 'failure',
    });
  });

  test('fetchPrCheckStatus filters null check context nodes', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: 'SUCCESS',
                    contexts: {
                      nodes: [
                        null,
                        {
                          __typename: 'StatusContext',
                          context: 'required-check',
                          state: 'SUCCESS',
                          targetUrl: 'https://example.com/status/required-check',
                          createdAt: '2026-03-20T00:20:00.000Z',
                        },
                        null,
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrCheckStatus } = await import('./pr_status.ts');

    await expect(fetchPrCheckStatus('owner', 'repo', 48)).resolves.toEqual({
      checks: [
        {
          name: 'required-check',
          status: 'completed',
          conclusion: 'success',
          detailsUrl: 'https://example.com/status/required-check',
          startedAt: null,
          completedAt: '2026-03-20T00:20:00.000Z',
          source: 'status_context',
        },
      ],
      checkRollupState: 'success',
    });
  });

  test('normalizes EXPECTED status contexts and handles missing check rollups', async () => {
    const graphql = vi.fn(async (_query: string, variables: { prNumber: number }) => {
      if (variables.prNumber === 44) {
        return {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        state: 'EXPECTED',
                        contexts: {
                          nodes: [
                            {
                              __typename: 'StatusContext',
                              context: 'required-ci',
                              state: 'EXPECTED',
                              targetUrl: 'https://example.com/status/required-ci',
                              createdAt: '2026-03-20T00:05:00.000Z',
                            },
                            {
                              __typename: 'CheckRun',
                              name: 'bootstrap',
                              status: 'COMPLETED',
                              conclusion: 'STARTUP_FAILURE',
                              detailsUrl: null,
                              startedAt: '2026-03-20T00:00:00.000Z',
                              completedAt: '2026-03-20T00:01:00.000Z',
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      }

      if (variables.prNumber === 46) {
        return {
          repository: {
            pullRequest: {
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        state: 'EXPECTED',
                        contexts: { nodes: [] },
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      }

      return {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: null,
                  },
                },
              ],
            },
          },
        },
      };
    });

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrCheckStatus } = await import('./pr_status.ts');

    await expect(fetchPrCheckStatus('owner', 'repo', 44)).resolves.toEqual({
      checks: [
        {
          name: 'required-ci',
          status: 'pending',
          conclusion: null,
          detailsUrl: 'https://example.com/status/required-ci',
          startedAt: null,
          completedAt: null,
          source: 'status_context',
        },
        {
          name: 'bootstrap',
          status: 'completed',
          conclusion: 'startup_failure',
          detailsUrl: null,
          startedAt: '2026-03-20T00:00:00.000Z',
          completedAt: '2026-03-20T00:01:00.000Z',
          source: 'check_run',
        },
      ],
      // The startup failure makes the derived rollup fail even though GitHub reports EXPECTED
      checkRollupState: 'failure',
    });

    await expect(fetchPrCheckStatus('owner', 'repo', 45)).resolves.toEqual({
      checks: [],
      checkRollupState: null,
    });

    // With no checks to derive from, GitHub's rollup state is used
    await expect(fetchPrCheckStatus('owner', 'repo', 46)).resolves.toEqual({
      checks: [],
      checkRollupState: 'expected',
    });
  });

  test('fetchPrCheckStatus ignores superseded cancelled runs in the rollup state', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: 'FAILURE',
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          databaseId: 100,
                          name: 'Test',
                          status: 'COMPLETED',
                          conclusion: 'CANCELLED',
                          detailsUrl: 'https://example.com/checks/old-cancelled',
                          startedAt: '2026-03-20T00:00:00.000Z',
                          completedAt: '2026-03-20T00:02:00.000Z',
                        },
                        {
                          __typename: 'CheckRun',
                          databaseId: 101,
                          name: 'Test',
                          status: 'IN_PROGRESS',
                          conclusion: null,
                          detailsUrl: 'https://example.com/checks/new-running',
                          startedAt: '2026-03-20T00:03:00.000Z',
                          completedAt: null,
                        },
                        {
                          __typename: 'CheckRun',
                          databaseId: 102,
                          name: 'Review',
                          status: 'COMPLETED',
                          conclusion: 'SUCCESS',
                          detailsUrl: null,
                          startedAt: '2026-03-20T00:01:00.000Z',
                          completedAt: '2026-03-20T00:04:00.000Z',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    vi.mocked(octokitModule.getOctokit).mockReturnValue({ graphql });

    const { fetchPrCheckStatus } = await import('./pr_status.ts');
    const result = await fetchPrCheckStatus('owner', 'repo', 4960);

    expect(result.checks.map((check) => [check.name, check.status, check.conclusion])).toEqual([
      ['Test', 'in_progress', null],
      ['Review', 'completed', 'success'],
    ]);
    expect(result.checkRollupState).toBe('pending');
  });

  test('fetchPrCheckStatus uses the GitHub rollup state when the check list is truncated', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: 'FAILURE',
                    contexts: {
                      pageInfo: { hasNextPage: true },
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          databaseId: 100,
                          name: 'Test',
                          status: 'COMPLETED',
                          conclusion: 'SUCCESS',
                          detailsUrl: null,
                          startedAt: '2026-03-20T00:00:00.000Z',
                          completedAt: '2026-03-20T00:02:00.000Z',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }));

    vi.mocked(octokitModule.getOctokit).mockReturnValue({ graphql });

    const { fetchPrCheckStatus } = await import('./pr_status.ts');

    await expect(fetchPrCheckStatus('owner', 'repo', 61)).resolves.toMatchObject({
      checkRollupState: 'failure',
    });
  });

  test('throws when the requested PR is missing', async () => {
    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: null,
        },
      })),
    });

    const { fetchPrFullStatus } = await import('./pr_status.ts');

    await expect(fetchPrFullStatus('owner', 'repo', 99)).rejects.toThrow(
      'Pull request owner/repo#99 not found'
    );
  });

  test('fetchPrMergeableAndReviewDecision normalizes targeted fields', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          mergeable: 'CONFLICTING',
          reviewDecision: 'CHANGES_REQUESTED',
          reviews: {
            nodes: [
              {
                author: { login: 'reviewer' },
                state: 'CHANGES_REQUESTED',
                body: 'Please fix',
                submittedAt: '2026-03-21T00:00:00Z',
              },
              {
                author: { __typename: 'Bot', login: 'df-reviewflow' },
                state: 'COMMENTED',
                body: null,
                submittedAt: '2026-03-21T00:01:00Z',
              },
            ],
          },
        },
      },
    }));

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrMergeableAndReviewDecision } = await import('./pr_status.ts');
    await expect(fetchPrMergeableAndReviewDecision('owner', 'repo', 77)).resolves.toEqual({
      mergeable: 'CONFLICTING',
      reviewDecision: 'CHANGES_REQUESTED',
      reviews: [
        {
          author: 'reviewer',
          state: 'CHANGES_REQUESTED',
          body: 'Please fix',
          submittedAt: '2026-03-21T00:00:00Z',
        },
        {
          author: 'df-reviewflow[bot]',
          state: 'COMMENTED',
          body: null,
          submittedAt: '2026-03-21T00:01:00Z',
        },
      ],
    });

    expect(graphql.mock.calls[0]?.[0]).not.toContain('replyTo');
  });

  test('fetchPrIssueComments normalizes conversation comments and paginates', async () => {
    const graphql = vi.fn(async (_query: string, variables: { commentsCursor: string | null }) => {
      if (!variables.commentsCursor) {
        return {
          repository: {
            pullRequest: {
              comments: {
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                nodes: [
                  {
                    databaseId: 101,
                    author: { login: 'reviewer' },
                    body: 'First issue\r\nSecond issue',
                    createdAt: '2026-03-20T00:00:00.000Z',
                    updatedAt: '2026-03-20T00:30:00.000Z',
                    url: 'https://github.com/owner/repo/pull/12#issuecomment-1',
                  },
                  null,
                ],
              },
            },
          },
        };
      }

      return {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  author: null,
                  body: null,
                  createdAt: '2026-03-20T01:00:00.000Z',
                  url: 'https://github.com/owner/repo/pull/12#issuecomment-2',
                },
                {
                  author: { __typename: 'Bot', login: 'tim-task-implementation-machine' },
                  body: 'Review guide',
                  createdAt: '2026-03-20T02:00:00.000Z',
                  url: 'https://github.com/owner/repo/pull/12#issuecomment-3',
                },
              ],
            },
          },
        },
      };
    });

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrIssueComments } = await import('./pr_status.ts');
    const comments = await fetchPrIssueComments('owner', 'repo', 12);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(comments).toEqual([
      {
        databaseId: 101,
        author: 'reviewer',
        body: 'First issue\nSecond issue',
        createdAt: '2026-03-20T00:00:00.000Z',
        updatedAt: '2026-03-20T00:30:00.000Z',
        url: 'https://github.com/owner/repo/pull/12#issuecomment-1',
      },
      {
        databaseId: null,
        author: null,
        body: null,
        createdAt: '2026-03-20T01:00:00.000Z',
        updatedAt: null,
        url: 'https://github.com/owner/repo/pull/12#issuecomment-2',
      },
      {
        databaseId: null,
        author: 'tim-task-implementation-machine[bot]',
        body: 'Review guide',
        createdAt: '2026-03-20T02:00:00.000Z',
        updatedAt: null,
        url: 'https://github.com/owner/repo/pull/12#issuecomment-3',
      },
    ]);
  });

  test('fetchPrReviewThreads adds the bot suffix to bot comment authors', async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'thread-1',
                isResolved: false,
                isOutdated: false,
                line: 10,
                originalLine: 10,
                originalStartLine: null,
                path: 'src/index.ts',
                diffSide: 'RIGHT',
                startDiffSide: null,
                startLine: null,
                subjectType: 'LINE',
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'comment-1',
                      databaseId: 1,
                      body: 'Bot finding',
                      diffHunk: '@@ -1 +1 @@',
                      state: 'SUBMITTED',
                      createdAt: '2026-03-20T00:00:00.000Z',
                      author: { __typename: 'Bot', login: 'chatgpt-codex-connector' },
                    },
                    {
                      id: 'comment-2',
                      databaseId: 2,
                      body: 'Human reply',
                      diffHunk: '@@ -1 +1 @@',
                      state: 'SUBMITTED',
                      createdAt: '2026-03-20T00:01:00.000Z',
                      author: { __typename: 'User', login: 'reviewer' },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    }));

    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql,
    });

    const { fetchPrReviewThreads } = await import('./pr_status.ts');
    const threads = await fetchPrReviewThreads('owner', 'repo', 12);

    expect(threads[0]?.comments.map((comment) => comment.author)).toEqual([
      'chatgpt-codex-connector[bot]',
      'reviewer',
    ]);
  });

  test('fetchPrReviewThreads overlaps comment requests and preserves thread order', async () => {
    const thread = (id: string): object => ({
      id,
      comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: `cursor-${id}` } },
    });
    const first = Promise.withResolvers<void>();
    const commentResponse = (id: string): object => ({
      node: {
        comments: {
          nodes: [{ id: `comment-${id}`, body: id, author: null }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
    const graphql = vi.fn(
      async (_query: string, variables: { threadId?: string }): Promise<object> => {
        if (variables.threadId) {
          if (variables.threadId === 'one') await first.promise;
          return commentResponse(variables.threadId);
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [thread('one'), thread('two')],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
    );
    const getOctokit = vi.mocked(octokitModule.getOctokit);
    getOctokit.mockClear();
    getOctokit.mockReturnValue({ graphql });

    const { fetchPrReviewThreads } = await import('./pr_status.ts');
    const pending = fetchPrReviewThreads('owner', 'repo', 12, { authToken: 'test-token' });
    try {
      await vi.waitFor(() =>
        expect(graphql).toHaveBeenCalledWith(expect.any(String), {
          threadId: 'two',
          commentsCursor: 'cursor-two',
        })
      );
    } finally {
      first.resolve();
      await pending;
    }
    expect(
      (await pending).map(({ threadId, comments }) => [threadId, comments[0].commentId])
    ).toEqual([
      ['one', 'comment-one'],
      ['two', 'comment-two'],
    ]);
    expect(getOctokit.mock.calls).toEqual([['test-token'], ['test-token'], ['test-token']]);
  });

  test('fetchPrIssueComments throws when the requested PR is missing', async () => {
    const mockGetOctokit = vi.mocked(octokitModule.getOctokit);
    mockGetOctokit.mockReturnValue({
      graphql: vi.fn(async () => ({
        repository: {
          pullRequest: null,
        },
      })),
    });

    const { fetchPrIssueComments } = await import('./pr_status.ts');
    await expect(fetchPrIssueComments('owner', 'repo', 88)).rejects.toThrow(
      'Pull request owner/repo#88 not found'
    );
  });
});
