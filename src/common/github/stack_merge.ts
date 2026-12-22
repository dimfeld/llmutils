import type { Octokit } from 'octokit';

import { getOctokit } from './octokit.js';

/**
 * Merge and auto-merge for PR stacks.
 *
 * GitHub native stacks (`PullRequest.stack`) merge as a unit: a merge or auto-merge request on
 * the PR at position N covers positions 1..N. Only the asynchronous merge endpoint
 * (`PUT /repos/{owner}/{repo}/pulls/{n}/merge-async`) can merge a stack; the legacy merge
 * endpoint and the `mergePullRequest` mutation cannot.
 */

export type StackMergeMethod = 'MERGE' | 'SQUASH' | 'REBASE';

export interface StackMergePrInfo {
  /** GraphQL node ID. */
  id: string;
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  isCrossRepository?: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  /** GitHub's merge state, such as CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, or UNKNOWN. */
  mergeStateStatus: string | null;
  mergeable: string | null;
  reviewDecision: string | null;
  checkState: string | null;
  isInMergeQueue: boolean;
  isMergeQueueEnabled: boolean;
  /** The auto-merge request that covers this PR, if any. */
  autoMerge: {
    enabledAt: string | null;
    mergeMethod: string | null;
    prNumber: number | null;
  } | null;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
  /** The native GitHub stack of this PR, if it is in one. */
  nativeStack: { number: number; size: number; baseRefName: string; position: number } | null;
}

export interface NativeStackInfo {
  number: number;
  size: number;
  baseRefName: string;
  /** The PRs of the stack, ordered from the bottom (position 1) up. */
  entries: Array<{ position: number; pr: StackMergePrInfo }>;
}

export interface StackMergeInfo {
  allowedMergeMethods: StackMergeMethod[];
  defaultMergeMethod: StackMergeMethod | null;
  /** The requested PRs, in the requested order. A PR that GitHub did not return is left out. */
  prs: StackMergePrInfo[];
  /** The native stack of the first requested PR that is in one. */
  nativeStack: NativeStackInfo | null;
}

const PR_FIELDS = `
  id
  number
  title
  url
  state
  isDraft
  isCrossRepository
  headRefName
  baseRefName
  headRefOid
  mergeStateStatus
  mergeable
  reviewDecision
  isInMergeQueue
  isMergeQueueEnabled
  autoMergeRequest(includeStack: true) {
    enabledAt
    mergeMethod
    pullRequest {
      number
    }
  }
  viewerCanEnableAutoMerge(includeStack: true)
  viewerCanDisableAutoMerge(includeStack: true)
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup {
          state
        }
      }
    }
  }
  stackEntry {
    position
  }
`;

interface GraphQlPr {
  id: string;
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  mergeStateStatus: string | null;
  mergeable: string | null;
  reviewDecision: string | null;
  isInMergeQueue: boolean | null;
  isMergeQueueEnabled: boolean | null;
  autoMergeRequest: {
    enabledAt: string | null;
    mergeMethod: string | null;
    pullRequest: { number: number } | null;
  } | null;
  viewerCanEnableAutoMerge: boolean | null;
  viewerCanDisableAutoMerge: boolean | null;
  commits: {
    nodes: Array<{ commit: { statusCheckRollup: { state: string } | null } } | null> | null;
  } | null;
  stackEntry: { position: number } | null;
}

interface GraphQlStack {
  number: number;
  size: number;
  baseRefName: string;
  entries: {
    nodes: Array<{ position: number; pullRequest: GraphQlPr | null } | null> | null;
  } | null;
}

type GraphQlPrWithStack = GraphQlPr & { stack: GraphQlStack | null };

interface StackMergeInfoResponse {
  repository:
    | ({
        mergeCommitAllowed: boolean;
        squashMergeAllowed: boolean;
        rebaseMergeAllowed: boolean;
        viewerDefaultMergeMethod: string | null;
      } & Record<string, unknown>)
    | null;
}

function toMergeMethod(value: string | null | undefined): StackMergeMethod | null {
  return value === 'MERGE' || value === 'SQUASH' || value === 'REBASE' ? value : null;
}

function toPrInfo(pr: GraphQlPr, stack: GraphQlStack | null): StackMergePrInfo {
  return {
    id: pr.id,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    isCrossRepository: pr.isCrossRepository,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headRefOid: pr.headRefOid,
    mergeStateStatus: pr.mergeStateStatus,
    mergeable: pr.mergeable,
    reviewDecision: pr.reviewDecision,
    checkState: pr.commits?.nodes?.[0]?.commit.statusCheckRollup?.state ?? null,
    isInMergeQueue: pr.isInMergeQueue ?? false,
    isMergeQueueEnabled: pr.isMergeQueueEnabled ?? false,
    autoMerge: pr.autoMergeRequest
      ? {
          enabledAt: pr.autoMergeRequest.enabledAt,
          mergeMethod: pr.autoMergeRequest.mergeMethod,
          prNumber: pr.autoMergeRequest.pullRequest?.number ?? null,
        }
      : null,
    viewerCanEnableAutoMerge: pr.viewerCanEnableAutoMerge ?? false,
    viewerCanDisableAutoMerge: pr.viewerCanDisableAutoMerge ?? false,
    nativeStack:
      stack && pr.stackEntry
        ? {
            number: stack.number,
            size: stack.size,
            baseRefName: stack.baseRefName,
            position: pr.stackEntry.position,
          }
        : null,
  };
}

/**
 * Loads the merge state of PRs and of the native stack that they are in. Call it with the PRs
 * of a stack that tim inferred, from the bottom up.
 */
export async function fetchStackMergeInfo(
  owner: string,
  repo: string,
  prNumbers: number[],
  options: { octokit?: Octokit } = {}
): Promise<StackMergeInfo> {
  if (prNumbers.length === 0) {
    throw new Error('No PRs to load');
  }

  const octokit = options.octokit ?? getOctokit();
  const prSelections = prNumbers
    .map(
      (prNumber, index) => `
        pr${index}: pullRequest(number: ${Math.trunc(prNumber)}) {
          ...StackMergePrFields
          stack {
            number
            size
            baseRefName
            entries(first: 100) {
              nodes {
                position
                pullRequest {
                  ...StackMergePrFields
                }
              }
            }
          }
        }`
    )
    .join('\n');

  const query = `
    query StackMergeInfo($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        mergeCommitAllowed
        squashMergeAllowed
        rebaseMergeAllowed
        viewerDefaultMergeMethod
        ${prSelections}
      }
    }

    fragment StackMergePrFields on PullRequest {
      ${PR_FIELDS}
    }
  `;

  const response = await octokit.graphql<StackMergeInfoResponse>(query, { owner, repo });
  const repository = response.repository;
  if (!repository) {
    throw new Error(`Could not find repository ${owner}/${repo}`);
  }

  const allowedMergeMethods: StackMergeMethod[] = [];
  if (repository.mergeCommitAllowed) allowedMergeMethods.push('MERGE');
  if (repository.squashMergeAllowed) allowedMergeMethods.push('SQUASH');
  if (repository.rebaseMergeAllowed) allowedMergeMethods.push('REBASE');

  const prs: StackMergePrInfo[] = [];
  let nativeStack: NativeStackInfo | null = null;
  prNumbers.forEach((_prNumber, index) => {
    const pr = repository[`pr${index}`] as GraphQlPrWithStack | null | undefined;
    if (!pr) {
      return;
    }
    prs.push(toPrInfo(pr, pr.stack));

    if (!nativeStack && pr.stack) {
      const stack = pr.stack;
      const entries = (stack.entries?.nodes ?? [])
        .filter(
          (entry): entry is { position: number; pullRequest: GraphQlPr } =>
            entry != null && entry.pullRequest != null
        )
        .map((entry) => ({
          position: entry.position,
          pr: toPrInfo(entry.pullRequest, stack),
        }))
        .sort((a, b) => a.position - b.position);
      nativeStack = {
        number: stack.number,
        size: stack.size,
        baseRefName: stack.baseRefName,
        entries,
      };
    }
  });

  return {
    allowedMergeMethods,
    defaultMergeMethod: toMergeMethod(repository.viewerDefaultMergeMethod),
    prs,
    nativeStack,
  };
}

/**
 * Returns true when an open PR has `branch` as its head branch. A PR whose base is such a
 * branch is stacked on that PR, even when it is not in a native GitHub stack.
 */
export async function isBranchHeadOfOpenPr(
  owner: string,
  repo: string,
  branch: string,
  options: { octokit?: Octokit } = {}
): Promise<boolean> {
  const octokit = options.octokit ?? getOctokit();
  const response = await octokit.graphql<{
    repository: { pullRequests: { totalCount: number } } | null;
  }>(
    `
      query OpenPrsWithHead($owner: String!, $repo: String!, $branch: String!) {
        repository(owner: $owner, name: $repo) {
          pullRequests(headRefName: $branch, states: OPEN, first: 1) {
            totalCount
          }
        }
      }
    `,
    { owner, repo, branch }
  );
  return (response.repository?.pullRequests.totalCount ?? 0) > 0;
}

export type AsyncMergeStatus = 'pending' | 'merged' | 'enqueued' | 'failed';

export interface AsyncMergeResult {
  status: AsyncMergeStatus;
  /** Set for a pending request. Use it to poll the result. */
  uuid: string | null;
  message: string | null;
  /** The merge commit, for a merged result. */
  sha: string | null;
}

interface AsyncMergeResponseBody {
  status?: string;
  uuid?: string;
  message?: string;
  sha?: string;
  details?: { uuid?: string; message?: string; sha?: string } | null;
}

function toAsyncMergeStatus(value: string | undefined): AsyncMergeStatus {
  switch (value) {
    case 'merged':
    case 'enqueued':
    case 'failed':
    case 'pending':
      return value;
    default:
      // An unknown status is not final, so the caller keeps polling.
      return 'pending';
  }
}

function parseAsyncMergeBody(body: unknown): AsyncMergeResult {
  const data = (body ?? {}) as AsyncMergeResponseBody;
  return {
    status: toAsyncMergeStatus(data.status),
    uuid: data.details?.uuid ?? data.uuid ?? null,
    message: data.details?.message ?? data.message ?? null,
    sha: data.details?.sha ?? data.sha ?? null,
  };
}

function getErrorStatus(err: unknown): number | null {
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    return err.status;
  }
  return null;
}

function getErrorBody(err: unknown): unknown {
  if (err && typeof err === 'object' && 'response' in err) {
    const response = (err as { response?: { data?: unknown } }).response;
    return response?.data;
  }
  return undefined;
}

/**
 * Starts an asynchronous merge of a PR. For a PR in a native stack, GitHub merges (or queues)
 * every open PR below it in the stack too, as one unit. GitHub checks the rules when the merge
 * runs, so a rule failure shows up as a `failed` result when you poll.
 *
 * @throws {Error} When GitHub rejects the request, for example because a PR is a draft.
 */
export async function startAsyncMerge(
  owner: string,
  repo: string,
  prNumber: number,
  options: { mergeMethod?: StackMergeMethod | null; expectedHeadSha?: string | null } = {},
  deps: { octokit?: Octokit } = {}
): Promise<AsyncMergeResult> {
  const octokit = deps.octokit ?? getOctokit();
  try {
    const response = await octokit.request(
      'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge-async',
      {
        owner,
        repo,
        pull_number: prNumber,
        merge_action: 'default',
        ...(options.mergeMethod ? { merge_method: options.mergeMethod.toLowerCase() } : {}),
        ...(options.expectedHeadSha ? { sha: options.expectedHeadSha } : {}),
      }
    );
    const result = parseAsyncMergeBody(response.data);
    // 200 means the PR is already merged or already in the merge queue.
    if (response.status === 200 && result.status === 'pending') {
      return { ...result, status: 'merged' };
    }
    return result;
  } catch (err) {
    // 409: a merge request is already pending. Poll that request.
    if (getErrorStatus(err) === 409) {
      const result = parseAsyncMergeBody(getErrorBody(err));
      return { ...result, status: 'pending' };
    }
    throw err;
  }
}

/** Reads the result of an asynchronous merge. GitHub keeps results for 24 hours. */
export async function getAsyncMergeResult(
  owner: string,
  repo: string,
  prNumber: number,
  uuid: string,
  deps: { octokit?: Octokit } = {}
): Promise<AsyncMergeResult> {
  const octokit = deps.octokit ?? getOctokit();
  const response = await octokit.request(
    'GET /repos/{owner}/{repo}/pulls/{pull_number}/merge-async/{uuid}',
    { owner, repo, pull_number: prNumber, uuid }
  );
  const result = parseAsyncMergeBody(response.data);
  return { ...result, uuid: result.uuid ?? uuid };
}

/**
 * Turns on auto-merge. With `includeStack`, the request covers every eligible PR below this
 * one in its native stack, and the group merges when all of them meet the merge requirements.
 */
export async function enableAutoMerge(
  pullRequestId: string,
  options: {
    mergeMethod?: StackMergeMethod | null;
    includeStack: boolean;
    expectedHeadOid?: string | null;
  },
  deps: { octokit?: Octokit } = {}
): Promise<void> {
  const octokit = deps.octokit ?? getOctokit();
  await octokit.graphql(
    `
      mutation EnableStackAutoMerge(
        $pullRequestId: ID!
        $mergeMethod: PullRequestMergeMethod
        $includeStack: Boolean
        $expectedHeadOid: GitObjectID
      ) {
        enablePullRequestAutoMerge(
          input: {
            pullRequestId: $pullRequestId
            mergeMethod: $mergeMethod
            includeStack: $includeStack
            expectedHeadOid: $expectedHeadOid
          }
        ) {
          pullRequest {
            id
          }
        }
      }
    `,
    {
      pullRequestId,
      mergeMethod: options.mergeMethod ?? null,
      includeStack: options.includeStack,
      expectedHeadOid: options.expectedHeadOid ?? null,
    }
  );
}

/** Turns off auto-merge. With `includeStack`, it turns off the stack request that covers the PR. */
export async function disableAutoMerge(
  pullRequestId: string,
  options: { includeStack: boolean },
  deps: { octokit?: Octokit } = {}
): Promise<void> {
  const octokit = deps.octokit ?? getOctokit();
  await octokit.graphql(
    `
      mutation DisableStackAutoMerge($pullRequestId: ID!, $includeStack: Boolean) {
        disablePullRequestAutoMerge(
          input: { pullRequestId: $pullRequestId, includeStack: $includeStack }
        ) {
          pullRequest {
            id
          }
        }
      }
    `,
    { pullRequestId, includeStack: options.includeStack }
  );
}

/** Creates a GitHub stack or appends PRs to its tip. Give the PR numbers from bottom to top. */
export async function writeNativePrStack(
  owner: string,
  repo: string,
  stackNumber: number | null,
  prNumbers: number[],
  deps: { octokit?: Octokit } = {}
): Promise<void> {
  const octokit = deps.octokit ?? getOctokit();
  const params = {
    owner,
    repo,
    pull_requests: prNumbers,
    headers: { 'X-GitHub-Api-Version': '2026-03-10' },
  };
  if (stackNumber === null) {
    await octokit.request('POST /repos/{owner}/{repo}/stacks', params);
  } else {
    await octokit.request('POST /repos/{owner}/{repo}/stacks/{stack_number}/add', {
      ...params,
      stack_number: stackNumber,
    });
  }
}
