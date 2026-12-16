import type { Database } from 'bun:sqlite';

import type { BoardflowApi, BoardflowIssuePullRequest } from '$common/boardflow/api.js';
import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { refreshPrStatus } from '$common/github/pr_status_service.js';
import { parseOwnerRepoFromRepositoryId } from '$common/github/pull_requests.js';
import {
  getPrStatusByProjectAndNumber,
  getPrStatusesForRepo,
  type PrStatusRow,
} from '$tim/db/pr_status.js';
import { getProjectById } from '$tim/db/project.js';
import { getStackPathToPr } from '$tim/shepherd_bot/stack.js';

/** The pull request whose head branch an inbox chat runs on. */
export interface InboxChatPullRequest {
  number: number;
  url: string;
  headBranch: string;
}

export type InboxChatPrCandidate = Pick<
  PrStatusRow,
  | 'owner'
  | 'repo'
  | 'pr_number'
  | 'pr_url'
  | 'state'
  | 'head_branch'
  | 'base_branch'
  | 'latest_commit_pushed_at'
  | 'pr_updated_at'
>;

function branchUpdatedAt(pr: InboxChatPrCandidate): number {
  return Date.parse(pr.latest_commit_pushed_at ?? pr.pr_updated_at ?? '') || 0;
}

/**
 * Choose the pull request for a chat about an issue, or null for the trunk branch. Only open PRs
 * count. With more than one, the top of the stack wins: a PR that another linked PR is stacked on
 * is not used. When more than one is left, because the stack splits or the PRs are in separate
 * stacks, the one with the most recently updated branch wins.
 *
 * `linked` has the PRs of the issue in the repository. `openPrs` has the open PRs of the
 * repository, so that an unlinked PR in the middle of a stack does not break the stack.
 */
export function selectInboxChatPullRequest(
  linked: readonly InboxChatPrCandidate[],
  openPrs: readonly InboxChatPrCandidate[]
): InboxChatPullRequest | null {
  const candidates = linked.filter((pr) => pr.state === 'open' && pr.head_branch);
  const candidateNumbers = new Set(candidates.map((pr) => pr.pr_number));
  const entries = [
    ...candidates,
    ...openPrs.filter((pr) => !candidateNumbers.has(pr.pr_number)),
  ].map((status) => ({ pr: { status }, depth: 0 }));

  const ancestors = new Set(
    candidates.flatMap((pr) =>
      getStackPathToPr(entries, pr.pr_number)
        .slice(0, -1)
        .map(({ status }) => status.pr_number)
    )
  );
  const tops = candidates.filter((pr) => !ancestors.has(pr.pr_number));
  // In a branch cycle, each PR is an ancestor of the others, so there is no top.
  const [selected] = (tops.length > 0 ? tops : candidates).toSorted(
    (a, b) => branchUpdatedAt(b) - branchUpdatedAt(a)
  );
  return selected?.head_branch
    ? { number: selected.pr_number, url: selected.pr_url, headBranch: selected.head_branch }
    : null;
}

/**
 * Find the pull request whose branch a chat about a Boardflow issue uses, or null for the trunk
 * branch. A chat runs in a checkout of the project, so only PRs of its repository count. An error
 * of Boardflow or GitHub does not stop the chat: the PRs that tim cannot read are ignored.
 */
export async function findInboxChatPullRequest(
  db: Database,
  projectId: number,
  issueIdentifier: string,
  options: {
    createApi: (projectId: number) => Promise<BoardflowApi | null>;
    refreshPr?: (db: Database, prUrl: string) => Promise<{ status: PrStatusRow }>;
  }
): Promise<InboxChatPullRequest | null> {
  const project = getProjectById(db, projectId);
  const repository = project ? parseOwnerRepoFromRepositoryId(project.repository_id) : null;
  if (!repository) return null;

  let issuePullRequests: BoardflowIssuePullRequest[];
  try {
    const api = await options.createApi(projectId);
    issuePullRequests = (await api?.getIssuePullRequests(issueIdentifier)) ?? [];
  } catch (err) {
    console.warn(`[boardflow_inbox] Could not read the pull requests of ${issueIdentifier}`, err);
    return null;
  }

  const urlPrefix = `https://github.com/${repository.owner}/${repository.repo}/pull/`.toLowerCase();
  const linked = new Map<number, PrStatusRow>();
  for (const { url, state } of issuePullRequests) {
    const prUrl = tryCanonicalizePrUrl(url);
    if (!prUrl?.toLowerCase().startsWith(urlPrefix)) continue;
    const number = Number(prUrl.slice(urlPrefix.length));
    const stored = getPrStatusByProjectAndNumber(db, projectId, number);
    if (stored) {
      linked.set(number, stored.status);
      continue;
    }
    if (state === 'merged' || state === 'closed') continue;
    try {
      const { status } = await (options.refreshPr ?? refreshPrStatus)(db, prUrl);
      linked.set(number, status);
    } catch (err) {
      console.warn(`[boardflow_inbox] Could not read the pull request ${prUrl}`, err);
    }
  }

  const prs = [...linked.values()];
  // The stack is only necessary to choose between PRs.
  const openPrs =
    prs.length > 1
      ? getPrStatusesForRepo(db, prs[0].owner, prs[0].repo).map(({ status }) => status)
      : [];
  return selectInboxChatPullRequest(prs, openPrs);
}
