import PQueue from 'p-queue';
import type {
  StoredPrReviewThreadCommentInput,
  StoredPrReviewThreadInput,
} from '../../tim/db/pr_status.js';
import { deriveCheckRollupState, isRecognizedCheckState } from './check_classification.js';
import { getOctokit } from './octokit.js';
import { isBotLogin } from './username.js';

// Casing convention:
// - check/state rollup fields are normalized to lowercase for easier UI/status aggregation
// - review and mergeability enums stay in GitHub's uppercase form to match their source values
export type PrState = 'open' | 'closed' | 'merged';
export type PrMergeableState = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
export type PrReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
export type PrReviewState =
  | 'APPROVED'
  | 'CHANGES_REQUESTED'
  | 'COMMENTED'
  | 'PENDING'
  | 'DISMISSED';
export type PrCheckStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'waiting'
  | 'pending'
  | 'requested';
export type PrCheckConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'skipped'
  | 'timed_out'
  | 'action_required'
  | 'stale'
  | 'startup_failure'
  | 'error'
  | null;
export type PrCheckRollupState = 'success' | 'failure' | 'pending' | 'error' | 'expected' | null;

export interface PrStatusLabel {
  name: string;
  color: string | null;
}

export interface PrStatusReview {
  author: string;
  state: PrReviewState;
  body: string | null;
  submittedAt: string | null;
}

export interface PrIssueComment {
  /** The REST API comment id. */
  databaseId: number | null;
  author: string | null;
  body: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
}

export interface PrStatusCheckRun {
  name: string;
  status: PrCheckStatus;
  conclusion: PrCheckConclusion;
  detailsUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
  source: 'check_run' | 'status_context';
}

export interface PrFullStatus {
  number: number;
  author: string | null;
  title: string;
  /** The PR description. */
  body: string | null;
  state: PrState;
  isDraft: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
  mergeable: PrMergeableState;
  mergedAt: string | null;
  headSha: string | null;
  baseSha: string | null;
  baseRefName: string | null;
  headRefName: string | null;
  reviewDecision: PrReviewDecision;
  requestedReviewers?: string[];
  labels: PrStatusLabel[];
  reviews: PrStatusReview[];
  checks: PrStatusCheckRun[];
  checkRollupState: PrCheckRollupState;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  latestCommitPushedAt: string | null;
  /** When the PR entered the merge queue, or null when it is not queued. */
  mergeQueueEnqueuedAt: string | null;
  /** The auto-merge request, or null when auto-merge is off. Undefined when not fetched. */
  autoMerge?: PrAutoMergeState | null;
}

export interface PrAutoMergeState {
  enabledAt: string | null;
  mergeMethod: string | null;
}

export interface PrReviewRequestTimelineEvent {
  reviewer: string;
  action: 'requested' | 'removed';
  eventAt: string;
}

export interface PrDigestTimeline {
  reviewRequestEvents: PrReviewRequestTimelineEvent[];
  readyAt: string | null;
}

export interface PrCheckStatusResult {
  checks: PrStatusCheckRun[];
  checkRollupState: PrCheckRollupState;
}

export interface GitHubStatusFetchOptions {
  authToken?: string;
}

interface GraphQlActor {
  __typename?: string;
  login: string;
}

/**
 * GraphQL returns bot logins without the `[bot]` suffix (for example `df-reviewflow`), but REST
 * and webhook payloads include it. Add the suffix so stored logins match and bot checks work.
 */
function normalizeGraphQlActorLogin(actor: GraphQlActor): string {
  if (actor.__typename === 'Bot' && !isBotLogin(actor.login)) {
    return `${actor.login}[bot]`;
  }
  return actor.login;
}

interface GraphQlLabelNode {
  name: string;
  color: string | null;
}

interface GraphQlReviewNode {
  author: GraphQlActor | null;
  state: string;
  body: string | null;
  submittedAt: string | null;
}

interface GraphQlCheckRunNode {
  __typename: 'CheckRun';
  databaseId: number | null;
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

interface GraphQlStatusContextNode {
  __typename: 'StatusContext';
  context: string;
  state: string;
  targetUrl: string | null;
  createdAt: string | null;
}

type GraphQlCheckContextNode = GraphQlCheckRunNode | GraphQlStatusContextNode;

interface GraphQlStatusCheckRollup {
  state: string | null;
  contexts: {
    pageInfo?: { hasNextPage: boolean } | null;
    nodes: Array<GraphQlCheckContextNode | null> | null;
  } | null;
}

interface GraphQlCommitNode {
  commit: {
    pushedDate: string | null;
    committedDate: string | null;
    statusCheckRollup: GraphQlStatusCheckRollup | null;
  } | null;
}

interface GraphQlPullRequestFullStatus {
  number: number;
  author: GraphQlActor | null;
  title: string;
  body: string | null;
  state: string;
  isDraft: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  mergeable: string | null;
  mergedAt: string | null;
  headRefOid: string | null;
  baseRefOid: string | null;
  baseRefName: string | null;
  headRefName: string | null;
  reviewDecision: string | null;
  mergeQueueEntry: { enqueuedAt: string | null } | null;
  autoMergeRequest?: { enabledAt: string | null; mergeMethod: string | null } | null;
  reviewRequests: {
    pageInfo: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
    nodes: Array<{
      requestedReviewer:
        | { __typename: 'User'; login: string }
        | { __typename: string; login?: string | null }
        | null;
    } | null> | null;
  } | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels: { nodes: Array<GraphQlLabelNode | null> | null } | null;
  reviews: { nodes: Array<GraphQlReviewNode | null> | null } | null;
  commits: { nodes: Array<GraphQlCommitNode | null> | null } | null;
}

interface GraphQlPullRequestChecksOnly {
  commits: { nodes: Array<GraphQlCommitNode | null> | null } | null;
}

interface FullStatusGraphQlResponse {
  repository: {
    pullRequest: GraphQlPullRequestFullStatus | null;
  } | null;
}

interface ReviewRequestsGraphQlResponse {
  repository: {
    pullRequest: Pick<GraphQlPullRequestFullStatus, 'reviewRequests'> | null;
  } | null;
}

interface CheckStatusGraphQlResponse {
  repository: {
    pullRequest: GraphQlPullRequestChecksOnly | null;
  } | null;
}

interface GraphQlPullRequestMergeableStatus {
  mergeable: string | null;
  reviewDecision: string | null;
  reviews: { nodes: Array<GraphQlReviewNode | null> | null } | null;
}

interface MergeableStatusGraphQlResponse {
  repository: {
    pullRequest: GraphQlPullRequestMergeableStatus | null;
  } | null;
}

interface GraphQlReviewThreadCommentNode {
  id: string;
  databaseId: number | null;
  body: string | null;
  diffHunk: string | null;
  state: string | null;
  createdAt: string | null;
  author: GraphQlActor | null;
  replyTo: { id: string } | null;
}

interface GraphQlReviewThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  line: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  path: string;
  diffSide: string | null;
  startDiffSide: string | null;
  startLine: number | null;
  subjectType: string | null;
  comments: {
    pageInfo: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
    nodes: Array<GraphQlReviewThreadCommentNode | null> | null;
  };
}

interface ReviewThreadsGraphQlResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: {
          hasNextPage: boolean;
          endCursor: string | null;
        };
        nodes: Array<GraphQlReviewThreadNode | null> | null;
      };
    } | null;
  } | null;
}

interface ReviewThreadCommentsGraphQlResponse {
  node: {
    comments: {
      pageInfo: {
        hasNextPage: boolean;
        endCursor: string | null;
      };
      nodes: Array<GraphQlReviewThreadCommentNode | null> | null;
    };
  } | null;
}

interface ReviewThreadGraphQlResponse {
  node: GraphQlReviewThreadNode | null;
}

interface GraphQlIssueCommentNode {
  databaseId: number | null;
  author: GraphQlActor | null;
  body: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
}

interface IssueCommentsGraphQlResponse {
  repository: {
    pullRequest: {
      comments: {
        pageInfo: {
          hasNextPage: boolean;
          endCursor: string | null;
        };
        nodes: Array<GraphQlIssueCommentNode | null> | null;
      };
    } | null;
  } | null;
}

const fullStatusQuery = `
  query GetPrFullStatus($owner: String!, $repo: String!, $prNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        number
        author {
          __typename
          login
        }
        title
        body
        state
        isDraft
        createdAt
        updatedAt
        mergeable
        mergedAt
        additions
        deletions
        changedFiles
        headRefOid
        baseRefOid
        baseRefName
        headRefName
        labels(first: 20) {
          nodes {
            name
            color
          }
        }
        reviewDecision
        mergeQueueEntry {
          enqueuedAt
        }
        autoMergeRequest {
          enabledAt
          mergeMethod
        }
        reviewRequests(first: 100) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            requestedReviewer {
              __typename
              ... on User {
                login
              }
            }
          }
        }
        reviews(last: 50) {
          nodes {
            author {
              __typename
              login
            }
            state
            body
            submittedAt
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              pushedDate
              committedDate
              statusCheckRollup {
                state
                contexts(first: 100) {
                  pageInfo {
                    hasNextPage
                  }
                  nodes {
                    __typename
                    ... on CheckRun {
                      databaseId
                      name
                      status
                      conclusion
                      detailsUrl
                      startedAt
                      completedAt
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                      createdAt
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const reviewRequestsQuery = `
  query GetPrReviewRequests($owner: String!, $repo: String!, $prNumber: Int!, $cursor: String!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        reviewRequests(first: 100, after: $cursor) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            requestedReviewer {
              __typename
              ... on User {
                login
              }
            }
          }
        }
      }
    }
  }
`;

interface GraphQlReviewRequestTimelineNode {
  __typename: 'ReviewRequestedEvent' | 'ReviewRequestRemovedEvent';
  createdAt: string;
  requestedReviewer:
    | { __typename: 'User'; login: string }
    | { __typename: string; login?: string | null }
    | null;
}

interface GraphQlReadyTimelineNode {
  __typename: 'ReadyForReviewEvent' | 'ConvertToDraftEvent';
  createdAt: string;
}

type GraphQlDigestTimelineNode = GraphQlReviewRequestTimelineNode | GraphQlReadyTimelineNode;

interface DigestTimelineGraphQlResponse {
  repository: {
    pullRequest: {
      timelineItems: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<GraphQlDigestTimelineNode | null> | null;
      };
    } | null;
  } | null;
}

const digestTimelineQuery = `
  query GetPrDigestTimeline(
    $owner: String!,
    $repo: String!,
    $prNumber: Int!,
    $timelineCursor: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        timelineItems(
          first: 100,
          after: $timelineCursor,
          itemTypes: [
            READY_FOR_REVIEW_EVENT,
            CONVERT_TO_DRAFT_EVENT,
            REVIEW_REQUESTED_EVENT,
            REVIEW_REQUEST_REMOVED_EVENT
          ]
        ) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            __typename
            ... on ReadyForReviewEvent {
              createdAt
            }
            ... on ConvertToDraftEvent {
              createdAt
            }
            ... on ReviewRequestedEvent {
              createdAt
              requestedReviewer {
                __typename
                ... on User {
                  login
                }
              }
            }
            ... on ReviewRequestRemovedEvent {
              createdAt
              requestedReviewer {
                __typename
                ... on User {
                  login
                }
              }
            }
          }
        }
      }
    }
  }
`;

const checkStatusQuery = `
  query GetPrCheckStatus($owner: String!, $repo: String!, $prNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 100) {
                  pageInfo {
                    hasNextPage
                  }
                  nodes {
                    __typename
                    ... on CheckRun {
                      databaseId
                      name
                      status
                      conclusion
                      detailsUrl
                      startedAt
                      completedAt
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                      createdAt
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const mergeableStatusQuery = `
  query GetPrMergeableStatus($owner: String!, $repo: String!, $prNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        mergeable
        reviewDecision
        reviews(last: 50) {
          nodes {
            author {
              __typename
              login
            }
            state
            body
            submittedAt
          }
        }
      }
    }
  }
`;

const reviewThreadsQuery = `
  query GetPrReviewThreads(
    $owner: String!,
    $repo: String!,
    $prNumber: Int!,
    $threadsCursor: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        reviewThreads(first: 50, after: $threadsCursor) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            isResolved
            isOutdated
            line
            originalLine
            originalStartLine
            path
            diffSide
            startDiffSide
            startLine
            subjectType
            comments(first: 100) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                id
                databaseId
                body
                diffHunk
                state
                createdAt
                author {
                  __typename
                  login
                }
              }
            }
          }
        }
      }
    }
  }
`;

const issueCommentsQuery = `
  query GetPrIssueComments(
    $owner: String!,
    $repo: String!,
    $prNumber: Int!,
    $commentsCursor: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        comments(first: 100, after: $commentsCursor) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            databaseId
            author {
              __typename
              login
            }
            body
            createdAt
            updatedAt
            url
          }
        }
      }
    }
  }
`;

const reviewThreadCommentsQuery = `
  query GetPrReviewThreadComments($threadId: ID!, $commentsCursor: String) {
    node(id: $threadId) {
      ... on PullRequestReviewThread {
        comments(first: 100, after: $commentsCursor) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            databaseId
            body
            diffHunk
            state
            createdAt
            author {
              __typename
              login
            }
          }
        }
      }
    }
  }
`;

const reviewThreadQuery = `
  query GetPrReviewThread($threadId: ID!) {
    node(id: $threadId) {
      ... on PullRequestReviewThread {
        id
        isResolved
        isOutdated
        line
        originalLine
        originalStartLine
        path
        diffSide
        startDiffSide
        startLine
        subjectType
        comments(first: 100) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            databaseId
            body
            diffHunk
            state
            createdAt
            author {
              __typename
              login
            }
          }
        }
      }
    }
  }
`;

function normalizePrState(state: string): PrState {
  switch (state) {
    case 'OPEN':
      return 'open';
    case 'CLOSED':
      return 'closed';
    case 'MERGED':
      return 'merged';
    default:
      console.warn(`Unknown GitHub PR state: ${state}. Falling back to open.`);
      return 'open';
  }
}

function normalizeCheckStatus(status: string): PrCheckStatus {
  switch (status) {
    case 'QUEUED':
      return 'queued';
    case 'IN_PROGRESS':
      return 'in_progress';
    case 'COMPLETED':
      return 'completed';
    case 'WAITING':
      return 'waiting';
    case 'PENDING':
      return 'pending';
    case 'REQUESTED':
      return 'requested';
    default:
      console.warn(`Unknown GitHub check status: ${status}. Falling back to pending.`);
      return 'pending';
  }
}

function normalizeCheckConclusion(conclusion: string | null): PrCheckConclusion {
  if (conclusion === null) {
    return null;
  }

  switch (conclusion) {
    case 'SUCCESS':
      return 'success';
    case 'FAILURE':
      return 'failure';
    case 'NEUTRAL':
      return 'neutral';
    case 'CANCELLED':
      return 'cancelled';
    case 'SKIPPED':
      return 'skipped';
    case 'TIMED_OUT':
      return 'timed_out';
    case 'ACTION_REQUIRED':
      return 'action_required';
    case 'STALE':
      return 'stale';
    case 'STARTUP_FAILURE':
      return 'startup_failure';
    case 'ERROR':
      return 'error';
    default:
      console.warn(`Unknown GitHub check conclusion: ${conclusion}. Falling back to null.`);
      return null;
  }
}

function normalizeCheckRollupState(state: string | null): PrCheckRollupState {
  if (state === null) {
    return null;
  }

  switch (state) {
    case 'SUCCESS':
      return 'success';
    case 'FAILURE':
      return 'failure';
    case 'PENDING':
      return 'pending';
    case 'ERROR':
      return 'error';
    case 'EXPECTED':
      return 'expected';
    default:
      console.warn(`Unknown GitHub check rollup state: ${state}. Falling back to null.`);
      return null;
  }
}

function normalizeStatusContext(
  node: GraphQlStatusContextNode
): Pick<PrStatusCheckRun, 'status' | 'conclusion' | 'completedAt'> {
  switch (node.state) {
    case 'SUCCESS':
      return { status: 'completed', conclusion: 'success', completedAt: node.createdAt };
    case 'FAILURE':
      return { status: 'completed', conclusion: 'failure', completedAt: node.createdAt };
    case 'ERROR':
      return { status: 'completed', conclusion: 'error', completedAt: node.createdAt };
    case 'PENDING':
    case 'EXPECTED':
      return { status: 'pending', conclusion: null, completedAt: null };
    default:
      console.warn(`Unknown GitHub status context state: ${node.state}. Falling back to pending.`);
      return { status: 'pending', conclusion: null, completedAt: null };
  }
}

function normalizeReviewDecision(decision: string | null): PrReviewDecision {
  if (decision === null) {
    return null;
  }

  switch (decision) {
    case 'APPROVED':
      return 'APPROVED';
    case 'CHANGES_REQUESTED':
      return 'CHANGES_REQUESTED';
    case 'REVIEW_REQUIRED':
      return 'REVIEW_REQUIRED';
    default:
      console.warn(`Unknown GitHub review decision: ${decision}. Falling back to REVIEW_REQUIRED.`);
      return 'REVIEW_REQUIRED';
  }
}

function normalizeReviewState(state: string): PrReviewState {
  switch (state) {
    case 'APPROVED':
      return 'APPROVED';
    case 'CHANGES_REQUESTED':
      return 'CHANGES_REQUESTED';
    case 'COMMENTED':
      return 'COMMENTED';
    case 'PENDING':
      return 'PENDING';
    case 'DISMISSED':
      return 'DISMISSED';
    default:
      console.warn(`Unknown GitHub review state: ${state}. Falling back to COMMENTED.`);
      return 'COMMENTED';
  }
}

function normalizeMergeableState(mergeable: string | null): PrMergeableState {
  if (mergeable === null) {
    return null;
  }

  switch (mergeable) {
    case 'MERGEABLE':
      return 'MERGEABLE';
    case 'CONFLICTING':
      return 'CONFLICTING';
    case 'UNKNOWN':
      return 'UNKNOWN';
    default:
      console.warn(`Unknown GitHub mergeable state: ${mergeable}. Falling back to UNKNOWN.`);
      return 'UNKNOWN';
  }
}

function normalizeCheckRun(node: GraphQlCheckContextNode): PrStatusCheckRun {
  if (node.__typename === 'CheckRun') {
    return {
      name: node.name,
      status: normalizeCheckStatus(node.status),
      conclusion: normalizeCheckConclusion(node.conclusion),
      detailsUrl: node.detailsUrl,
      startedAt: node.startedAt,
      completedAt: node.completedAt,
      source: 'check_run',
    };
  }

  const normalizedStatusContext = normalizeStatusContext(node);
  return {
    name: node.context,
    status: normalizedStatusContext.status,
    conclusion: normalizedStatusContext.conclusion,
    detailsUrl: node.targetUrl,
    startedAt: null,
    completedAt: normalizedStatusContext.completedAt,
    source: 'status_context',
  };
}

function getCheckContextKey(node: GraphQlCheckContextNode): string {
  const name = node.__typename === 'CheckRun' ? node.name : node.context;
  return `${node.__typename}\u0000${name}`;
}

function getCheckContextTimestamp(node: GraphQlCheckContextNode): string | null {
  if (node.__typename === 'StatusContext') {
    return node.createdAt;
  }

  if (node.startedAt && node.completedAt) {
    return node.startedAt > node.completedAt ? node.startedAt : node.completedAt;
  }

  return node.completedAt ?? node.startedAt;
}

function isNewerCheckContext(
  candidate: GraphQlCheckContextNode,
  existing: GraphQlCheckContextNode
): boolean {
  if (
    candidate.__typename === 'CheckRun' &&
    existing.__typename === 'CheckRun' &&
    typeof candidate.databaseId === 'number' &&
    typeof existing.databaseId === 'number' &&
    candidate.databaseId !== existing.databaseId
  ) {
    return candidate.databaseId > existing.databaseId;
  }

  const candidateTimestamp = getCheckContextTimestamp(candidate);
  const existingTimestamp = getCheckContextTimestamp(existing);
  if (candidateTimestamp !== null && existingTimestamp !== null) {
    return candidateTimestamp >= existingTimestamp;
  }

  return candidateTimestamp !== null || existingTimestamp === null;
}

function keepLatestCheckContexts(
  nodes: Array<GraphQlCheckContextNode | null>
): GraphQlCheckContextNode[] {
  const latestByKey = new Map<string, GraphQlCheckContextNode>();

  for (const node of nodes) {
    if (node === null) {
      continue;
    }

    const key = getCheckContextKey(node);
    const existing = latestByKey.get(key);
    if (!existing || isNewerCheckContext(node, existing)) {
      latestByKey.set(key, node);
    }
  }

  return [...latestByKey.values()];
}

function getLatestCommitNode(commits: { nodes: Array<GraphQlCommitNode | null> | null } | null) {
  return commits?.nodes?.find((node): node is GraphQlCommitNode => node !== null)?.commit ?? null;
}

function getStatusRollupFromCommits(
  commits: { nodes: Array<GraphQlCommitNode | null> | null } | null
) {
  return getLatestCommitNode(commits)?.statusCheckRollup ?? null;
}

function normalizeChecks(
  commits: { nodes: Array<GraphQlCommitNode | null> | null } | null
): PrCheckStatusResult {
  const statusRollup = getStatusRollupFromCommits(commits);
  const checks = keepLatestCheckContexts(statusRollup?.contexts?.nodes ?? []).map(
    normalizeCheckRun
  );
  const githubRollupState = normalizeCheckRollupState(statusRollup?.state ?? null);

  // GitHub's rollup state includes superseded runs, such as a cancelled run that a newer
  // run of the same check replaced. Derive the state from the deduplicated checks instead,
  // unless the check list is incomplete or holds a state we do not recognize.
  const canDeriveRollupState =
    checks.length > 0 &&
    statusRollup?.contexts?.pageInfo?.hasNextPage !== true &&
    checks.every(isRecognizedCheckState);

  return {
    checks,
    checkRollupState: canDeriveRollupState ? deriveCheckRollupState(checks) : githubRollupState,
  };
}

function dedupeReviewsByLatestAuthorReview(reviews: PrStatusReview[]): PrStatusReview[] {
  const latestReviewByAuthor = new Map<string, PrStatusReview>();

  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index];
    const existingReview = latestReviewByAuthor.get(review.author);
    if (!existingReview) {
      latestReviewByAuthor.set(review.author, review);
      continue;
    }

    const reviewTime = review.submittedAt
      ? Date.parse(review.submittedAt)
      : Number.NEGATIVE_INFINITY;
    const existingReviewTime = existingReview.submittedAt
      ? Date.parse(existingReview.submittedAt)
      : Number.NEGATIVE_INFINITY;

    if (reviewTime > existingReviewTime) {
      latestReviewByAuthor.set(review.author, review);
    }
  }

  return reviews.filter((review) => latestReviewByAuthor.get(review.author) === review);
}

function normalizeMultilineText(value: string | null): string | null {
  return value?.replaceAll(/\r\n|\r/g, '\n') ?? null;
}

function normalizeReviewThreadComment(
  comment: GraphQlReviewThreadCommentNode
): StoredPrReviewThreadCommentInput {
  return {
    commentId: comment.id,
    databaseId: comment.databaseId,
    author: comment.author ? normalizeGraphQlActorLogin(comment.author) : null,
    body: normalizeMultilineText(comment.body),
    diffHunk: comment.diffHunk,
    state: comment.state,
    createdAt: comment.createdAt,
    replyToCommentId: comment.replyTo?.id ?? null,
  };
}

export async function normalizeReviewThread(
  thread: GraphQlReviewThreadNode,
  options: GitHubStatusFetchOptions
): Promise<StoredPrReviewThreadInput> {
  const initialComments = (thread.comments.nodes ?? [])
    .filter(
      (comment: GraphQlReviewThreadCommentNode | null): comment is GraphQlReviewThreadCommentNode =>
        comment !== null
    )
    .map(normalizeReviewThreadComment);
  const additionalComments = thread.comments.pageInfo.hasNextPage
    ? await fetchAllReviewThreadComments(thread.id, thread.comments.pageInfo.endCursor, options)
    : [];

  return {
    threadId: thread.id,
    path: thread.path,
    line: thread.line,
    originalLine: thread.originalLine,
    originalStartLine: thread.originalStartLine,
    startLine: thread.startLine,
    diffSide: thread.diffSide,
    startDiffSide: thread.startDiffSide,
    isResolved: thread.isResolved,
    isOutdated: thread.isOutdated,
    subjectType: thread.subjectType,
    comments: [...initialComments, ...additionalComments],
  };
}

async function fetchAllReviewThreadComments(
  threadId: string,
  afterCursor: string | null | undefined,
  options: GitHubStatusFetchOptions
): Promise<StoredPrReviewThreadCommentInput[]> {
  let commentsCursor: string | null = afterCursor ?? null;
  const comments: StoredPrReviewThreadCommentInput[] = [];

  while (true) {
    const response: ReviewThreadCommentsGraphQlResponse = await getOctokit(
      options.authToken
    ).graphql(reviewThreadCommentsQuery, {
      threadId,
      commentsCursor,
    });

    const threadNode = response.node;
    const connection = threadNode?.comments;
    if (!connection) {
      throw new Error(`Review thread ${threadId} not found`);
    }

    comments.push(
      ...(connection.nodes ?? [])
        .filter(
          (
            comment: GraphQlReviewThreadCommentNode | null
          ): comment is GraphQlReviewThreadCommentNode => comment !== null
        )
        .map(normalizeReviewThreadComment)
    );

    if (!connection.pageInfo.hasNextPage) {
      return comments;
    }

    commentsCursor = connection.pageInfo.endCursor;
  }
}

export async function fetchPrFullStatus(
  owner: string,
  repo: string,
  prNumber: number,
  options: GitHubStatusFetchOptions = {}
): Promise<PrFullStatus> {
  const response = await getOctokit(options.authToken).graphql<FullStatusGraphQlResponse>(
    fullStatusQuery,
    {
      owner,
      repo,
      prNumber,
    }
  );

  const pullRequest = response.repository?.pullRequest;
  if (!pullRequest) {
    throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
  }

  const reviewRequests = [...(pullRequest.reviewRequests?.nodes ?? [])];
  let reviewRequestsPageInfo = pullRequest.reviewRequests?.pageInfo;
  while (reviewRequestsPageInfo?.hasNextPage) {
    const cursor = reviewRequestsPageInfo.endCursor;
    if (!cursor) {
      throw new Error(`Review requests for ${owner}/${repo}#${prNumber} have no next cursor`);
    }
    const nextResponse = await getOctokit(options.authToken).graphql<ReviewRequestsGraphQlResponse>(
      reviewRequestsQuery,
      { owner, repo, prNumber, cursor }
    );
    const nextPullRequest = nextResponse.repository?.pullRequest;
    if (!nextPullRequest?.reviewRequests) {
      throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
    }
    reviewRequests.push(...(nextPullRequest.reviewRequests.nodes ?? []));
    reviewRequestsPageInfo = nextPullRequest.reviewRequests.pageInfo;
  }

  const normalizedChecks = normalizeChecks(pullRequest.commits);
  const normalizedReviews = dedupeReviewsByLatestAuthorReview(
    (pullRequest.reviews?.nodes ?? [])
      .filter(
        (review): review is GraphQlReviewNode => review !== null && Boolean(review.author?.login)
      )
      .map((review) => ({
        author: normalizeGraphQlActorLogin(review.author!),
        state: normalizeReviewState(review.state),
        body: normalizeMultilineText(review.body),
        submittedAt: review.submittedAt,
      }))
  );

  const latestCommit = getLatestCommitNode(pullRequest.commits);
  const latestCommitPushedAt = latestCommit?.pushedDate ?? latestCommit?.committedDate ?? null;

  return {
    number: pullRequest.number,
    author: pullRequest.author ? normalizeGraphQlActorLogin(pullRequest.author) : null,
    title: pullRequest.title,
    body: normalizeMultilineText(pullRequest.body ?? null),
    state: normalizePrState(pullRequest.state),
    isDraft: pullRequest.isDraft,
    createdAt: pullRequest.createdAt,
    updatedAt: pullRequest.updatedAt,
    mergeable: normalizeMergeableState(pullRequest.mergeable),
    mergedAt: pullRequest.mergedAt,
    headSha: pullRequest.headRefOid,
    baseSha: pullRequest.baseRefOid,
    baseRefName: pullRequest.baseRefName,
    headRefName: pullRequest.headRefName,
    reviewDecision: normalizeReviewDecision(pullRequest.reviewDecision),
    requestedReviewers: reviewRequests.flatMap((request) => {
      const reviewer = request?.requestedReviewer;
      return reviewer?.__typename === 'User' && reviewer.login ? [reviewer.login] : [];
    }),
    labels: (pullRequest.labels?.nodes ?? [])
      .filter((label): label is GraphQlLabelNode => label !== null)
      .map((label) => ({
        name: label.name,
        color: label.color,
      })),
    reviews: normalizedReviews,
    checks: normalizedChecks.checks,
    checkRollupState: normalizedChecks.checkRollupState,
    additions: pullRequest.additions ?? null,
    deletions: pullRequest.deletions ?? null,
    changedFiles: pullRequest.changedFiles ?? null,
    latestCommitPushedAt,
    mergeQueueEnqueuedAt: pullRequest.mergeQueueEntry?.enqueuedAt ?? null,
    ...(pullRequest.autoMergeRequest !== undefined
      ? {
          autoMerge: pullRequest.autoMergeRequest
            ? {
                enabledAt: pullRequest.autoMergeRequest.enabledAt,
                mergeMethod: pullRequest.autoMergeRequest.mergeMethod,
              }
            : null,
        }
      : {}),
  };
}

export async function fetchPrDigestTimeline(
  owner: string,
  repo: string,
  prNumber: number,
  isDraft: boolean,
  createdAt: string | null,
  options: GitHubStatusFetchOptions = {}
): Promise<PrDigestTimeline> {
  const reviewRequestEvents: PrReviewRequestTimelineEvent[] = [];
  const readinessEvents: Array<{ type: 'ready' | 'draft'; createdAt: string }> = [];
  let timelineCursor: string | null = null;

  while (true) {
    const response: DigestTimelineGraphQlResponse = await getOctokit(options.authToken).graphql(
      digestTimelineQuery,
      { owner, repo, prNumber, timelineCursor }
    );
    const pullRequest: NonNullable<DigestTimelineGraphQlResponse['repository']>['pullRequest'] =
      response.repository?.pullRequest ?? null;
    if (!pullRequest) {
      throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
    }

    for (const node of pullRequest.timelineItems.nodes ?? []) {
      if (!node) {
        continue;
      }
      if (node.__typename === 'ReadyForReviewEvent') {
        readinessEvents.push({ type: 'ready', createdAt: node.createdAt });
      } else if (node.__typename === 'ConvertToDraftEvent') {
        readinessEvents.push({ type: 'draft', createdAt: node.createdAt });
      } else if (
        node.__typename === 'ReviewRequestedEvent' ||
        node.__typename === 'ReviewRequestRemovedEvent'
      ) {
        const reviewer = node.requestedReviewer;
        if (reviewer?.__typename === 'User' && reviewer.login) {
          reviewRequestEvents.push({
            reviewer: reviewer.login,
            action: node.__typename === 'ReviewRequestedEvent' ? 'requested' : 'removed',
            eventAt: node.createdAt,
          });
        }
      }
    }

    if (!pullRequest.timelineItems.pageInfo.hasNextPage) {
      break;
    }
    timelineCursor = pullRequest.timelineItems.pageInfo.endCursor;
    if (!timelineCursor) {
      throw new Error(`GitHub returned an incomplete timeline for ${owner}/${repo}#${prNumber}`);
    }
  }

  let readyAt = isDraft ? null : createdAt;
  for (const event of readinessEvents.toSorted(
    (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt)
  )) {
    readyAt = event.type === 'ready' ? event.createdAt : null;
  }

  return { reviewRequestEvents, readyAt };
}

export async function fetchPrCheckStatus(
  owner: string,
  repo: string,
  prNumber: number,
  options: GitHubStatusFetchOptions = {}
): Promise<PrCheckStatusResult> {
  const response = await getOctokit(options.authToken).graphql<CheckStatusGraphQlResponse>(
    checkStatusQuery,
    {
      owner,
      repo,
      prNumber,
    }
  );

  const pullRequest = response.repository?.pullRequest;
  if (!pullRequest) {
    throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
  }

  return normalizeChecks(pullRequest.commits);
}

/**
 * Fetches the PR-level conversation (issue) comments, paginating through all
 * pages. These are distinct from review-thread comments and review summary
 * bodies; they are the comments shown in the PR's "Conversation" tab.
 */
export async function fetchPrIssueComments(
  owner: string,
  repo: string,
  prNumber: number,
  options: GitHubStatusFetchOptions = {}
): Promise<PrIssueComment[]> {
  const comments: PrIssueComment[] = [];
  let commentsCursor: string | null = null;

  while (true) {
    const response: IssueCommentsGraphQlResponse = await getOctokit(options.authToken).graphql(
      issueCommentsQuery,
      {
        owner,
        repo,
        prNumber,
        commentsCursor,
      }
    );

    const pullRequest = response.repository?.pullRequest;
    if (!pullRequest) {
      throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
    }

    for (const node of (pullRequest.comments.nodes ?? []).filter(
      (node: GraphQlIssueCommentNode | null): node is GraphQlIssueCommentNode => node !== null
    )) {
      comments.push({
        databaseId: node.databaseId ?? null,
        author: node.author ? normalizeGraphQlActorLogin(node.author) : null,
        body: normalizeMultilineText(node.body),
        createdAt: node.createdAt,
        updatedAt: node.updatedAt ?? null,
        url: node.url,
      });
    }

    if (!pullRequest.comments.pageInfo.hasNextPage) {
      return comments;
    }

    commentsCursor = pullRequest.comments.pageInfo.endCursor;
  }
}

export async function fetchPrReviewThreads(
  owner: string,
  repo: string,
  prNumber: number,
  options: GitHubStatusFetchOptions = {}
): Promise<StoredPrReviewThreadInput[]> {
  const reviewThreads: StoredPrReviewThreadInput[] = [];
  const queue = new PQueue({ concurrency: 4 });
  let threadsCursor: string | null = null;

  while (true) {
    const response: ReviewThreadsGraphQlResponse = await getOctokit(options.authToken).graphql(
      reviewThreadsQuery,
      {
        owner,
        repo,
        prNumber,
        threadsCursor,
      }
    );

    const repository = response.repository;
    const pullRequest = repository?.pullRequest;
    if (!pullRequest) {
      throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
    }

    const threads = (pullRequest.reviewThreads.nodes ?? []).filter(
      (node: GraphQlReviewThreadNode | null): node is GraphQlReviewThreadNode => node !== null
    );
    const results = await Promise.allSettled(
      threads.map((thread) => queue.add(() => normalizeReviewThread(thread, options)))
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
      reviewThreads.push(result.value);
    }

    if (!pullRequest.reviewThreads.pageInfo.hasNextPage) {
      return reviewThreads;
    }

    threadsCursor = pullRequest.reviewThreads.pageInfo.endCursor;
  }
}

export async function fetchPrReviewThread(
  threadId: string,
  options: GitHubStatusFetchOptions = {}
): Promise<StoredPrReviewThreadInput> {
  const response = await getOctokit(options.authToken).graphql<ReviewThreadGraphQlResponse>(
    reviewThreadQuery,
    {
      threadId,
    }
  );

  const thread = response.node;
  if (!thread) {
    throw new Error(`Review thread ${threadId} not found`);
  }

  return normalizeReviewThread(thread, options);
}

interface BranchComparisonGraphQlResponse {
  repository: {
    ref: {
      compare: {
        behindBy: number;
      } | null;
    } | null;
  } | null;
}

const branchComparisonQuery = `
  query GetBranchComparison($owner: String!, $repo: String!, $baseRef: String!, $headRef: String!) {
    repository(owner: $owner, name: $repo) {
      ref(qualifiedName: $baseRef) {
        compare(headRef: $headRef) {
          behindBy
        }
      }
    }
  }
`;

/**
 * Returns how many commits on `baseBranch` are missing from `headBranch`, or null when
 * GitHub cannot compare the two branches (for example, one of them was deleted).
 */
export async function fetchBranchBehindBy(
  owner: string,
  repo: string,
  baseBranch: string,
  headBranch: string,
  options: GitHubStatusFetchOptions = {}
): Promise<number | null> {
  const response = await getOctokit(options.authToken).graphql<BranchComparisonGraphQlResponse>(
    branchComparisonQuery,
    {
      owner,
      repo,
      baseRef: `refs/heads/${baseBranch}`,
      headRef: `refs/heads/${headBranch}`,
    }
  );

  const behindBy = response.repository?.ref?.compare?.behindBy;
  return typeof behindBy === 'number' ? behindBy : null;
}

export async function fetchPrMergeableAndReviewDecision(
  owner: string,
  repo: string,
  prNumber: number,
  options: GitHubStatusFetchOptions = {}
): Promise<{
  mergeable: PrMergeableState;
  reviewDecision: PrReviewDecision;
  reviews: PrStatusReview[];
}> {
  const response = await getOctokit(options.authToken).graphql<MergeableStatusGraphQlResponse>(
    mergeableStatusQuery,
    {
      owner,
      repo,
      prNumber,
    }
  );

  const pullRequest = response.repository?.pullRequest;
  if (!pullRequest) {
    throw new Error(`Pull request ${owner}/${repo}#${prNumber} not found`);
  }

  const reviews = dedupeReviewsByLatestAuthorReview(
    (pullRequest.reviews?.nodes ?? [])
      .filter(
        (review): review is GraphQlReviewNode => review !== null && Boolean(review.author?.login)
      )
      .map((review) => ({
        author: normalizeGraphQlActorLogin(review.author!),
        state: normalizeReviewState(review.state),
        body: normalizeMultilineText(review.body),
        submittedAt: review.submittedAt,
      }))
  );

  return {
    mergeable: normalizeMergeableState(pullRequest.mergeable),
    reviewDecision: normalizeReviewDecision(pullRequest.reviewDecision),
    reviews,
  };
}
