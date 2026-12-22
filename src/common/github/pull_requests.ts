import { checkbox, input, select, Separator } from '@inquirer/prompts';
import { limitLines, singleLineWithPrefix } from '../formatting.ts';
import type { DetailedReviewComment } from '../rmpr_types.ts';
import { debugLog, error, log, warn } from '../../logging.ts';
import { parsePrOrIssueNumber } from './identifiers.ts';
import { getCurrentBranchName } from '../git.ts';
import { getGitRepository } from '../git.js';
import { getOctokit } from './octokit.js';
import { normalizeGitHubUsername } from './username.js';
import { resolveGitHubToken } from './token.js';

export interface CommentAuthor {
  login: string;
}

export interface CommentNode {
  id: string;
  databaseId: number;
  body: string;
  diffHunk: string;
  state: string;
  author: CommentAuthor | null;
}

export interface ReviewThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  line: number | null;
  originalLine: number;
  originalStartLine: number | null;
  path: string;
  diffSide: 'LEFT' | 'RIGHT';
  startDiffSide: 'LEFT' | 'RIGHT';
  startLine: number | null;
  subjectType: 'LINE';
  comments: { nodes: CommentNode[] };
}

export interface FileNode {
  path: string;
  changeType: 'ADDED' | 'DELETED' | 'MODIFIED';
}

export interface OpenPullRequest {
  number: number;
  title: string;
  headRefName: string;
  baseRefName?: string;
  isCrossRepository?: boolean;
  html_url: string;
  user: { login: string } | null;
}

export interface OpenPullRequestWithRequestedReviewers extends OpenPullRequest {
  requestedReviewers: Array<{ login: string }>;
}

export interface UserRelevantOpenPullRequests {
  authored: OpenPullRequest[];
  reviewing: OpenPullRequest[];
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  baseRefName: string;
  headRefName: string;
  files: { nodes: FileNode[] };
  reviewThreads: { nodes: ReviewThreadNode[] };
}

interface GraphQLResponse {
  repository: {
    pullRequest: PullRequest;
  };
}

interface GraphQlPullRequestDraftState {
  id: string;
  isDraft: boolean;
}

interface PullRequestDraftStateGraphQlResponse {
  repository: {
    pullRequest: GraphQlPullRequestDraftState | null;
  } | null;
}

const pullRequestDraftStateQuery = `
  query GetPullRequestDraftState($owner: String!, $repo: String!, $prNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        id
        isDraft
      }
    }
  }
`;

/**
 * Fetches all open pull requests for a repository
 * @param owner Repository owner
 * @param repo Repository name
 * @returns Array of open pull requests
 * @throws {Error} If GITHUB_TOKEN is not set or API request fails
 */
export async function fetchOpenPullRequests(
  owner: string,
  repo: string
): Promise<OpenPullRequest[]> {
  if (!resolveGitHubToken()) {
    throw new Error('GITHUB_TOKEN environment variable is not set');
  }

  const octokit = getOctokit();

  try {
    const prs = await octokit.paginate(octokit.rest.pulls.list, {
      owner,
      repo,
      state: 'open',
      per_page: 100,
    });

    return prs.map((pr) => ({
      number: pr.number,
      title: pr.title,
      headRefName: pr.head.ref,
      baseRefName: pr.base?.ref,
      isCrossRepository: pr.head.repo?.id !== pr.base.repo?.id,
      html_url: pr.html_url,
      user: pr.user ? { login: pr.user.login } : null,
    }));
  } catch (err) {
    error(
      `Failed to fetch open pull requests for ${owner}/${repo}:`,
      err instanceof Error ? err.message : String(err)
    );
    throw err;
  }
}

export function parseOwnerRepoFromRepositoryId(
  repositoryId: string
): { owner: string; repo: string } | null {
  const parts = repositoryId.split('__');
  if (parts.length < 3) {
    return null;
  }

  // Only support GitHub-hosted repositories
  if (parts[0] !== 'github.com') {
    return null;
  }

  const owner = parts.at(-2);
  const repo = parts.at(-1);
  if (!owner || !repo) {
    return null;
  }

  return { owner, repo };
}

export function constructGitHubRepositoryId(owner: string, repo: string): string {
  return `github.com__${owner}__${repo}`;
}

export function partitionUserRelevantOpenPrs(
  prs: OpenPullRequestWithRequestedReviewers[],
  username: string
): UserRelevantOpenPullRequests {
  const normalizedUsername = normalizeGitHubUsername(username);

  const authored: OpenPullRequest[] = [];
  const reviewing: OpenPullRequest[] = [];

  for (const pr of prs) {
    if (normalizeGitHubUsername(pr.user?.login ?? '') === normalizedUsername) {
      authored.push(pr);
    }

    if (
      pr.requestedReviewers.some(
        (reviewer) => normalizeGitHubUsername(reviewer.login) === normalizedUsername
      )
    ) {
      reviewing.push(pr);
    }
  }

  return { authored, reviewing };
}

/** Fetches all open PRs for a repo with reviewer info included. */
export async function fetchOpenPullRequestsWithReviewers(
  owner: string,
  repo: string
): Promise<OpenPullRequestWithRequestedReviewers[]> {
  if (!resolveGitHubToken()) {
    throw new Error('GITHUB_TOKEN environment variable is not set');
  }

  const octokit = getOctokit();

  try {
    const response = await octokit.rest.pulls.list({
      owner,
      repo,
      state: 'open',
      per_page: 100,
    });

    return response.data.map((pr) => ({
      number: pr.number,
      title: pr.title,
      headRefName: pr.head.ref,
      baseRefName: pr.base?.ref,
      html_url: pr.html_url,
      user: pr.user ? { login: pr.user.login } : null,
      requestedReviewers: (pr.requested_reviewers ?? [])
        .map((reviewer) =>
          'login' in reviewer && reviewer.login ? { login: reviewer.login } : null
        )
        .filter((reviewer): reviewer is { login: string } => reviewer !== null),
    }));
  } catch (err) {
    error(
      `Failed to fetch open pull requests with reviewers for ${owner}/${repo}:`,
      err instanceof Error ? err.message : String(err)
    );
    throw err;
  }
}

export async function fetchUserRelevantOpenPrs(
  owner: string,
  repo: string,
  username: string
): Promise<UserRelevantOpenPullRequests> {
  const openPrs = await fetchOpenPullRequestsWithReviewers(owner, repo);
  return partitionUserRelevantOpenPrs(openPrs, username);
}

export async function fetchPullRequestAndComments(
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ pullRequest: PullRequest }> {
  const octokit = getOctokit();

  const query = `
    query GetPullRequestThreads($owner: String!, $repo: String!, $prNumber: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $prNumber) {
          number
          title
          body
          baseRefName
          headRefName
          files(first:100) {
            nodes {
              path
              changeType
            }
          }
          reviewThreads(first: 100) {
            nodes {
              id
              isResolved
              isOutdated
              line
              originalLine
              originalStartLine
              path
              startDiffSide
              startLine
              subjectType
              comments(first: 100) {
                nodes {
                  id
                  databaseId
                  body
                  diffHunk
                  state
                  author {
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

  const response = await octokit.graphql<GraphQLResponse>(query, {
    owner,
    repo,
    prNumber,
  });

  debugLog(response);

  for (const thread of response.repository.pullRequest.reviewThreads.nodes) {
    for (const comment of thread.comments.nodes) {
      if (comment.body) {
        comment.body = comment.body.replaceAll(/\r\n|\r/g, '\n');
      }
    }
  }

  return {
    pullRequest: response.repository.pullRequest,
  };
}

export function getBaseBranch(data: Awaited<ReturnType<typeof fetchPullRequestAndComments>>) {
  return data.pullRequest.baseRefName;
}

/**
 * Detects the pull request to process, either from the provided identifier or by autodetecting based on the current branch.
 * @param prIdentifierArg The PR identifier provided by the user (e.g., "owner/repo#123" or "#123").
 * @returns The resolved PR identifier or null if detection fails.
 */
export async function detectPullRequest(prIdentifierArg: string | undefined): Promise<{
  owner: string;
  repo: string;
  number: number;
} | null> {
  let resolvedPrIdentifier = prIdentifierArg ? await parsePrOrIssueNumber(prIdentifierArg) : null;

  // If no PR identifier was provided or couldn't be parsed, try to autodetect
  if (!resolvedPrIdentifier) {
    // Get current branch name
    const currentBranch = await getCurrentBranchName();
    if (!currentBranch) {
      error('Could not determine current branch. Please specify a PR identifier manually.');
      process.exit(1);
    }

    // Get repository owner/name
    const repoInfo = await getGitRepository();
    if (!repoInfo) {
      error(
        'Could not determine GitHub repository. Make sure you are in a Git repository with a remote origin.'
      );
      process.exit(1);
    }

    const [owner, repo] = repoInfo.split('/');
    if (!owner || !repo) {
      error(`Invalid repository format: ${repoInfo}. Expected format: owner/repo`);
      process.exit(1);
    }

    try {
      // Fetch open PRs
      const openPrs = await fetchOpenPullRequests(owner, repo);

      // Find PRs where the head branch matches the current branch
      const matchingPrs = openPrs.filter(
        (pr: { headRefName: string }) => pr.headRefName === currentBranch
      );

      if (matchingPrs.length === 1) {
        // Single matching PR found
        const pr = matchingPrs[0];
        log(`Found PR #${pr.number} (${pr.title}) matching current branch "${currentBranch}"`);
        resolvedPrIdentifier = { owner, repo, number: pr.number };
      } else if (matchingPrs.length > 1) {
        // Multiple matching PRs - let user choose
        warn(`Found ${matchingPrs.length} PRs matching the current branch "${currentBranch}":`);
        const selectedPrNumber = await select({
          message: 'Select a PR to continue:',
          choices: matchingPrs.map(
            (pr: { number: number; title: string; user?: { login: string } | null }) => ({
              name: `#${pr.number}: ${pr.title} (${pr.user?.login || 'unknown'})`,
              value: pr.number,
            })
          ),
        });

        const selectedPr = matchingPrs.find(
          (pr: { number: number }) => pr.number === selectedPrNumber
        );
        if (selectedPr) {
          resolvedPrIdentifier = { owner, repo, number: selectedPr.number };
        } else {
          error('No PR selected. Exiting.');
          process.exit(1);
        }
      } else {
        // No matching PRs - let user select from all open PRs or enter manually
        log(`No open PRs found for branch "${currentBranch}".`);
        const selectedPrNumber = await select({
          message: 'Select a PR to continue or press Ctrl+C to exit:',
          choices: [
            ...openPrs.map(
              (pr: {
                number: number;
                title: string;
                headRefName: string;
                user?: { login: string } | null;
              }) => ({
                name: `#${pr.number}: ${pr.title} (${pr.headRefName} by ${pr.user?.login || 'unknown'})`,
                value: pr.number,
              })
            ),
            {
              name: 'Enter PR number manually',
              value: -1,
            },
          ],
        });

        if (selectedPrNumber === -1) {
          const manualPrNumber = parseInt(
            await input({
              message: 'Enter PR number:',
              validate: (input) => {
                const num = parseInt(input);
                return (!isNaN(num) && num > 0) || 'Please enter a valid PR number';
              },
            }),
            10
          );

          if (isNaN(manualPrNumber) || manualPrNumber <= 0) {
            error('Invalid PR number. Exiting.');
            process.exit(1);
          }
          resolvedPrIdentifier = { owner, repo, number: manualPrNumber };
        } else {
          const selectedPr = openPrs.find(
            (pr: { number: number }) => pr.number === selectedPrNumber
          );
          if (selectedPr) {
            resolvedPrIdentifier = { owner, repo, number: selectedPr.number };
          }
        }
      }
    } catch (e) {
      error(`Failed to autodetect PR: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  }

  return resolvedPrIdentifier;
}

export async function selectReviewComments(
  threads: ReviewThreadNode[],
  prNumber: number,
  prTitle: string
): Promise<DetailedReviewComment[]> {
  const LINE_PADDING = 4;
  const MAX_HEIGHT = process.stdout.rows - 25;

  if (threads.length === 0) {
    return [];
  }

  const groups = threads.map((thread) => {
    let start = Math.max(
      1,
      thread.startLine ?? thread.originalStartLine ?? thread.line ?? thread.originalLine ?? 1
    );
    let end = thread.line ?? thread.originalLine ?? start;

    let range = end - start + 1;
    let terminalExtra = Math.max(0, Math.floor((MAX_HEIGHT - 10 - range) / 2));
    let terminalStart = Math.max(1, start - terminalExtra);
    let terminalEnd = end + terminalExtra;

    const diff = parseDiff(thread.comments.nodes[0].diffHunk);
    const diffForTerminal = filterDiffToRange(diff?.changes, terminalStart, terminalEnd)
      .map((c) => c.content)
      .join('\n');

    const contextStart = Math.max(1, start - 3);
    const contextEnd = end + 3;
    const diffForContext = filterDiffToRange(diff?.changes, contextStart, contextEnd);

    const comments = thread.comments.nodes.map((comment) => ({
      name: singleLineWithPrefix(
        (comment.author?.login ?? 'Unknown') + ': ',
        comment.body,
        LINE_PADDING
      ),
      value: { comment, thread, diffForContext } satisfies DetailedReviewComment,
      short: `${thread.path}:${thread.line ?? 'N/A'}`,
      description:
        limitLines(diffForTerminal ?? '', Math.max(2, MAX_HEIGHT - 10)) +
        '\n\n' +
        limitLines(comment.body, 10),
    }));

    comments.sort((a, b) => {
      return a.value.comment.id.localeCompare(b.value.comment.id);
    });

    const lineRange = start && end && start !== end ? `${start}-${end}` : `${start ?? 'N/A'}`;

    return {
      path: thread.path,
      line: start ?? 0,
      choices: [new Separator(`== ${thread.path}:${lineRange} ==`), ...comments],
    };
  });

  groups.sort((a, b) => {
    if (a.path !== b.path) {
      return a.path.localeCompare(b.path);
    }
    return a.line - b.line;
  });

  const choices = groups.flatMap((group) => group.choices);

  const selected = await checkbox({
    message: `Select comments to address for PR #${prNumber} - ${prTitle}`,
    required: true,
    pageSize: 20,
    choices: choices,
  });

  return selected;
}

export interface DiffLine {
  content: string;
  oldLineNumber: number;
  newLineNumber: number;
}

function filterDiffToRange(changes: DiffLine[] | undefined, rangeStart: number, rangeEnd: number) {
  // Validate range
  if (
    !Number.isInteger(rangeStart) ||
    !Number.isInteger(rangeEnd) ||
    rangeStart < 1 ||
    rangeEnd < rangeStart
  ) {
    throw new Error(
      'Invalid range: start and end must be positive integers, and end must be >= start'
    );
  }

  return (changes || []).filter(
    (change) => change.newLineNumber >= rangeStart && change.newLineNumber <= rangeEnd
  );
}

export function parseDiff(diff: string) {
  // Find the hunk header (e.g., "@@ -6,4 +6,16 @@")
  const hunkHeaderRegex = /@@ -(\d+),(\d+) \+(\d+),(\d+) @@/;
  const match = diff.match(hunkHeaderRegex);

  if (!match) {
    return null;
  }

  // Extract line numbers
  const oldStart = parseInt(match[1], 10) - 1;
  const oldCount = parseInt(match[2], 10);
  const newStart = parseInt(match[3], 10) - 1;
  const newCount = parseInt(match[4], 10);

  // Split diff into lines
  const lines = diff.split('\n');

  // Track current line numbers for old and new files
  let currentOldLine = oldStart;
  let currentNewLine = newStart;

  // Extract changed lines within the specified range
  const changedLines: DiffLine[] = lines.slice(1).map((line) => {
    if (line.startsWith(' ')) {
      currentOldLine++;
      currentNewLine++;
    } else if (line.startsWith('-')) {
      currentOldLine++;
    } else if (line.startsWith('+')) {
      currentNewLine++;
    }

    return {
      content: line,
      oldLineNumber: currentOldLine,
      newLineNumber: currentNewLine,
    };
  });

  return {
    old: { start: oldStart, count: oldCount },
    new: { start: newStart, count: newCount },
    changes: changedLines,
  };
}

/**
 * Resolves a pull request review thread
 * @param threadId The GraphQL node ID of the review thread to resolve
 * @returns Promise that resolves to true if the thread was resolved successfully, false otherwise
 */
export async function resolveReviewThread(threadId: string): Promise<boolean> {
  const token = resolveGitHubToken();
  if (!token) {
    error('GITHUB_TOKEN is not set. Cannot resolve review thread.');
    return false;
  }

  const octokit = getOctokit();

  const mutation = `
    mutation ResolveReviewThread($threadId: ID!) {
      resolveReviewThread(input: { threadId: $threadId }) {
        thread {
          isResolved
        }
      }
    }
  `;

  try {
    const response: {
      resolveReviewThread: { thread: { isResolved: boolean } };
    } = await octokit.graphql(mutation, { threadId });
    const resolved = response.resolveReviewThread?.thread?.isResolved;
    if (resolved) {
      debugLog(`Successfully resolved review thread ${threadId}`);
    } else {
      warn(`resolveReviewThread mutation returned isResolved=false for thread ${threadId}`);
    }
    return resolved;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    warn(`Failed to resolve review thread ${threadId}: ${errorMessage}`);
    return false;
  }
}

/**
 * Sets the draft state of a pull request.
 * @returns Promise that resolves to true if the state was updated successfully, false otherwise.
 */
export async function setPullRequestDraftState(
  owner: string,
  repo: string,
  prNumber: number,
  draft: boolean
): Promise<boolean> {
  const token = resolveGitHubToken();
  if (!token) {
    error('GITHUB_TOKEN is not set. Cannot change pull request draft state.');
    return false;
  }

  const octokit = getOctokit();

  try {
    const response = await octokit.graphql<PullRequestDraftStateGraphQlResponse>(
      pullRequestDraftStateQuery,
      {
        owner,
        repo,
        prNumber,
      }
    );
    const pullRequest = response.repository?.pullRequest;
    if (!pullRequest) {
      warn(`Could not find pull request #${prNumber} in ${owner}/${repo}`);
      return false;
    }

    if (pullRequest.isDraft === draft) {
      debugLog(`Pull request #${prNumber} in ${owner}/${repo} is already in draft state ${draft}`);
      return true;
    }

    const mutation = draft
      ? `
        mutation ConvertPullRequestToDraft($pullRequestId: ID!) {
          convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) {
            pullRequest {
              isDraft
            }
          }
        }
      `
      : `
        mutation MarkPullRequestReadyForReview($pullRequestId: ID!) {
          markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
            pullRequest {
              isDraft
            }
          }
        }
      `;

    await octokit.graphql(mutation, {
      pullRequestId: pullRequest.id,
    });

    debugLog(
      `Successfully changed pull request #${prNumber} in ${owner}/${repo} to draft=${draft}`
    );
    return true;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    warn(
      `Failed to change draft state for pull request #${prNumber} in ${owner}/${repo}: ${errorMessage}`
    );
    return false;
  }
}

export type PullRequestBranchUpdateMethod = 'rebase' | 'merge';

/**
 * Update a pull request branch with the latest commits from its base branch, the same as
 * the "Update branch" button on GitHub. `rebase` rewrites the PR commits on top of the base;
 * `merge` adds a merge commit. GitHub rejects the update when the head is no longer
 * `expectedHeadSha` or when the update has conflicts.
 *
 * @throws {Error} If no token is configured, the PR is not found, or GitHub rejects the update
 */
export async function updatePullRequestBranch(
  owner: string,
  repo: string,
  prNumber: number,
  options: { method: PullRequestBranchUpdateMethod; expectedHeadSha?: string | null }
): Promise<void> {
  if (!resolveGitHubToken()) {
    throw new Error('GITHUB_TOKEN is not set. Cannot update the pull request branch.');
  }

  const octokit = getOctokit();
  const response = await octokit.graphql<PullRequestDraftStateGraphQlResponse>(
    pullRequestDraftStateQuery,
    { owner, repo, prNumber }
  );
  const pullRequest = response.repository?.pullRequest;
  if (!pullRequest) {
    throw new Error(`Could not find pull request #${prNumber} in ${owner}/${repo}`);
  }

  await octokit.graphql(
    `
      mutation UpdatePullRequestBranch(
        $pullRequestId: ID!
        $expectedHeadOid: GitObjectID
        $updateMethod: PullRequestBranchUpdateMethod
      ) {
        updatePullRequestBranch(
          input: {
            pullRequestId: $pullRequestId
            expectedHeadOid: $expectedHeadOid
            updateMethod: $updateMethod
          }
        ) {
          pullRequest {
            id
          }
        }
      }
    `,
    {
      pullRequestId: pullRequest.id,
      expectedHeadOid: options.expectedHeadSha ?? null,
      updateMethod: options.method === 'rebase' ? 'REBASE' : 'MERGE',
    }
  );
}

export interface PostedPullRequestComment {
  id: number;
  htmlUrl: string | null;
}

export interface PostedPullRequestReviewCommentReply {
  id: number;
  nodeId: string | null;
  htmlUrl: string | null;
  createdAt: string | null;
}

export interface GitHubRequestAuthOptions {
  authToken?: string;
}

/**
 * Posts a standalone issue comment to a pull request (the conversation timeline,
 * not a review or review-thread reply).
 */
export async function postPullRequestComment(
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  options: GitHubRequestAuthOptions = {}
): Promise<PostedPullRequestComment> {
  const octokit = getOctokit(options.authToken);
  const response = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body,
  });

  return {
    id: response.data.id,
    htmlUrl: response.data.html_url ?? null,
  };
}

export type IssueCommentReaction = 'eyes' | 'confused' | 'rocket' | '+1';

/** Adds a reaction to a PR conversation comment. Reactions do not send notifications. */
export async function addIssueCommentReaction(
  owner: string,
  repo: string,
  commentId: number,
  content: IssueCommentReaction,
  options: GitHubRequestAuthOptions = {}
): Promise<void> {
  const octokit = getOctokit(options.authToken);
  await octokit.rest.reactions.createForIssueComment({
    owner,
    repo,
    comment_id: commentId,
    content,
  });
}

/** Adds labels to a PR or issue. GitHub creates labels that do not exist in the repository. */
export async function addIssueLabels(
  owner: string,
  repo: string,
  issueNumber: number,
  labels: string[],
  options: GitHubRequestAuthOptions = {}
): Promise<void> {
  const octokit = getOctokit(options.authToken);
  await octokit.rest.issues.addLabels({
    owner,
    repo,
    issue_number: issueNumber,
    labels,
  });
}

/**
 * Requests reviews from one or more users on a pull request. GitHub returns 422 when a
 * reviewer is not a collaborator on the repository or is the PR author.
 */
export async function requestPullRequestReviewers(
  owner: string,
  repo: string,
  prNumber: number,
  reviewers: string[],
  options: GitHubRequestAuthOptions = {}
): Promise<void> {
  const octokit = getOctokit(options.authToken);
  await octokit.rest.pulls.requestReviewers({
    owner,
    repo,
    pull_number: prNumber,
    reviewers,
  });
}

export interface AssignableUser {
  login: string;
  isBot: boolean;
}

/**
 * Lists the users who can be assigned to issues and PRs in a repository. These are the
 * users with push access, which is the same group that can be requested as reviewers.
 * This endpoint needs only read access, unlike the collaborators endpoint.
 */
export async function fetchRepositoryAssignableUsers(
  owner: string,
  repo: string,
  options: GitHubRequestAuthOptions = {}
): Promise<AssignableUser[]> {
  const octokit = getOctokit(options.authToken);
  const users = await octokit.paginate(octokit.rest.issues.listAssignees, {
    owner,
    repo,
    per_page: 100,
  });
  return users.map((user) => ({ login: user.login, isBot: user.type === 'Bot' }));
}

/** Removes a label from a PR or issue. */
export async function removeIssueLabel(
  owner: string,
  repo: string,
  issueNumber: number,
  label: string,
  options: GitHubRequestAuthOptions = {}
): Promise<void> {
  const octokit = getOctokit(options.authToken);
  await octokit.rest.issues.removeLabel({
    owner,
    repo,
    issue_number: issueNumber,
    name: label,
  });
}

/**
 * Posts an immediate reply to an existing top-level pull request review comment.
 * Unlike addPullRequestReviewThreadReply without a review ID, this REST endpoint
 * publishes the reply immediately instead of creating a pending review.
 */
export async function createPullRequestReviewCommentReply(
  owner: string,
  repo: string,
  prNumber: number,
  commentId: number,
  body: string,
  options: GitHubRequestAuthOptions = {}
): Promise<PostedPullRequestReviewCommentReply> {
  const octokit = getOctokit(options.authToken);
  const response = await octokit.request(
    'POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies',
    {
      owner,
      repo,
      pull_number: prNumber,
      comment_id: commentId,
      body,
    }
  );

  const data = response.data as {
    id: number;
    node_id?: string | null;
    html_url?: string | null;
    created_at?: string | null;
  };

  return {
    id: data.id,
    nodeId: data.node_id ?? null,
    htmlUrl: data.html_url ?? null,
    createdAt: data.created_at ?? null,
  };
}

/** Returns the description of a pull request, or an empty string when it has none. */
export async function fetchPullRequestBody(
  owner: string,
  repo: string,
  prNumber: number,
  options: GitHubRequestAuthOptions = {}
): Promise<string> {
  const octokit = getOctokit(options.authToken);
  const response = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
  return response.data.body ?? '';
}

/** Replaces the description of a pull request. */
export async function updatePullRequestBody(
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  options: GitHubRequestAuthOptions = {}
): Promise<void> {
  const octokit = getOctokit(options.authToken);
  await octokit.rest.pulls.update({ owner, repo, pull_number: prNumber, body });
}

/**
 * Updates a standalone issue comment on a pull request.
 */
export async function updatePullRequestComment(
  owner: string,
  repo: string,
  commentId: number,
  body: string,
  options: GitHubRequestAuthOptions = {}
): Promise<PostedPullRequestComment> {
  const octokit = getOctokit(options.authToken);
  const response = await octokit.rest.issues.updateComment({
    owner,
    repo,
    comment_id: commentId,
    body,
  });

  return {
    id: response.data.id,
    htmlUrl: response.data.html_url ?? null,
  };
}

/**
 * Returns the first issue comment on a pull request whose body contains the given
 * marker string, or null if none exists. Used to make comment posting idempotent.
 */
export async function findPullRequestCommentByMarker(
  owner: string,
  repo: string,
  prNumber: number,
  marker: string,
  options: GitHubRequestAuthOptions = {}
): Promise<PostedPullRequestComment | null> {
  const octokit = getOctokit(options.authToken);
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });

  for (const comment of comments) {
    if (typeof comment.body === 'string' && comment.body.includes(marker)) {
      return { id: comment.id, htmlUrl: comment.html_url ?? null };
    }
  }

  return null;
}
