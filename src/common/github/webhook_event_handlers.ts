import type { Database } from 'bun:sqlite';
import { canonicalizePrUrl } from './identifiers.js';
import { getProjectPlanBranchMatches } from './project_pr_service.js';
import { constructGitHubRepositoryId } from './pull_requests.js';
import { classifyCheckRun, getRequiredCheckNames } from './required_check_rollup.js';
import type { BranchMergeRequirementsDetail } from '../../tim/db/branch_merge_requirements.js';
import { getProject } from '../../tim/db/project.js';
import { findOpenShepherdedPrsByBranch } from '../../tim/db/pr_shepherd.js';
import {
  clearPrReviewGuideComment,
  upsertPrReviewGuideComment,
} from '../../tim/db/pr_status_content.js';
import { isReviewGuideCommentBody } from './review_guide_comment_marker.js';
import {
  clearPrCheckRuns,
  getKnownRepoFullNames,
  getPrStatusByRepoAndNumber,
  getPrStatusByUrl,
  recomputeCheckRollupState,
  setPrMergeQueueDequeue,
  upsertPrCheckRunByName,
  upsertPrReviewByAuthor,
  upsertPrReviewRequestByReviewer,
  upsertPrStatusMetadata,
} from '../../tim/db/pr_status.js';

/** Identifies a PR that needs a follow-up API refresh (mergeable/review_decision). */
export interface PrRefreshTarget {
  owner: string;
  repo: string;
  prNumber: number;
  /** Human-readable label for error messages. */
  operation: string;
  /** Type of refresh operation. */
  type: 'mergeable' | 'review_threads';
  /** Optional review thread node ID for targeted thread refreshes. */
  threadId?: string;
}

export type PrDraftTransition = 'became_ready' | 'became_draft';

export type InboxSignalKind =
  | 'review_requested'
  | 'pr_comment'
  | 'pr_merged'
  | 'pr_approved'
  | 'ci_failure'
  | 'merge_queue_removed';

interface InboxSignalBase {
  /** Owner/repository full name. */
  repo: string;
  prNumber: number;
  /** Canonical GitHub pull request URL. */
  prUrl: string;
  prTitle?: string | null;
  /** Pull request author login, when available. */
  prAuthor?: string | null;
  actor: string;
  /** GitHub account type (for example, User or Bot), when known. */
  actorType?: string | null;
  /** Comment excerpt, failing check name, or dequeue reason. */
  summary?: string | null;
  /** Best-effort timestamp for the event. */
  eventAt: string;
}

export interface ReviewRequestedInboxSignal extends InboxSignalBase {
  kind: 'review_requested';
  /** Login of the user GitHub requested to review the pull request. */
  requestedReviewer: string;
}

export interface OtherInboxSignal extends InboxSignalBase {
  kind: Exclude<InboxSignalKind, 'review_requested'>;
  /**
   * For a `pr_comment` that is a reply in a review thread: the database ID of the first comment
   * of the thread.
   */
  reviewThreadRootCommentId?: number;
}

export type InboxSignal = ReviewRequestedInboxSignal | OtherInboxSignal;

/** A review submitted on a known PR, surfaced so callers can run side effects. */
export interface ReviewSubmission {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  author: string;
  /** GitHub account type of the review author (e.g. 'User' or 'Bot'), when the payload has it. */
  authorType: string | null;
  /** Uppercased review state: APPROVED, CHANGES_REQUESTED, or COMMENTED. */
  state: string;
  submittedAt: string | null;
}

export interface WebhookHandlerResult {
  updated: boolean;
  prUrl?: string;
  prUrls?: string[];
  /** PRs that need a follow-up API refresh. Callers should deduplicate before executing. */
  apiRefreshTargets?: PrRefreshTarget[];
  prDraftTransition?: PrDraftTransition | null;
  /**
   * True when this event represents a PR entering the ready-for-review state:
   * either opened directly as a non-draft PR or transitioned from draft to ready.
   */
  prReadyForReview?: boolean;
  /** True when this event added a review request to a known PR. */
  prReviewRequested?: boolean;
  /** Present when a pull_request_review "submitted" event landed on a known PR. */
  reviewSubmission?: ReviewSubmission;
  inboxSignals?: InboxSignal[];
}

interface ParsedRepoInfo {
  owner: string;
  repo: string;
  fullName: string;
}

interface ParsedPullRequestPayload {
  action: string | null;
  reason: string | null;
  sender: {
    login: string;
    type: string | null;
  } | null;
  repository: ParsedRepoInfo;
  pullRequest: {
    number: number;
    title: string | null;
    body: string | null;
    author: string | null;
    state: string;
    draft: boolean;
    headSha: string | null;
    baseSha: string | null;
    baseRef: string | null;
    headRef: string | null;
    mergedAt: string | null;
    updatedAt: string | null;
    additions: number | null;
    deletions: number | null;
    changedFiles: number | null;
    labels: Array<{ name: string; color: string | null }>;
    requestedReviewers: string[];
    requestedReviewerLogin: string | null;
    /**
     * The auto-merge request: null when auto-merge is off, undefined when the payload does not
     * have the field.
     */
    autoMerge: { mergeMethod: string | null } | null | undefined;
  };
}

interface ParsedIssueCommentPayload {
  action: string | null;
  repository: ParsedRepoInfo;
  issue: {
    number: number;
    title: string | null;
    author: string | null;
    isPullRequest: boolean;
  };
  comment: {
    id: number | null;
    body: string | null;
    author: string;
    authorType: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    url: string | null;
  };
}

interface ParsedReviewPayload {
  action: string | null;
  repository: ParsedRepoInfo;
  pullRequestNumber: number;
  review: {
    author: string;
    authorType: string | null;
    state: string;
    body: string | null;
    submittedAt: string | null;
  };
}

interface ParsedCheckRunPayload {
  repository: ParsedRepoInfo;
  checkRun: {
    name: string;
    status: string;
    conclusion: string | null;
    detailsUrl: string | null;
    startedAt: string | null;
    completedAt: string | null;
    pullRequests: Array<{ number: number }>;
  };
}

interface ParsedReviewThreadPayload {
  action: string;
  repository: ParsedRepoInfo;
  pullRequest: {
    number: number;
    title: string | null;
    author: string | null;
    state: string;
    draft: boolean;
    headSha: string | null;
    baseSha: string | null;
    baseRef: string | null;
    headRef: string | null;
    mergedAt: string | null;
    updatedAt: string | null;
    additions: number | null;
    deletions: number | null;
    changedFiles: number | null;
    labels: Array<{ name: string; color: string | null }>;
    requestedReviewers: string[];
    requestedReviewerLogin: string | null;
  };
  thread: {
    id: string | null;
    isResolved: boolean | null;
  } | null;
  comment: {
    id: string | null;
    body: string | null;
    author: string | null;
    authorType: string | null;
    createdAt: string | null;
    /** Database ID of the first comment of the thread, when this comment is a reply. */
    inReplyToId: number | null;
  } | null;
}

function getNowIsoString(): string {
  return new Date().toISOString();
}

export function getCommentExcerpt(body: string | null): string | null {
  if (body === null) {
    return null;
  }

  const excerpt = body.replaceAll(/\r\n|\r|\n/g, ' ').trim();
  return excerpt.length > 0 ? excerpt.slice(0, 200) : null;
}

function parseActor(value: unknown): { login: string; type: string | null } | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const login = (value as { login?: unknown }).login;
  if (typeof login !== 'string') {
    return null;
  }

  const type = (value as { type?: unknown }).type;
  return { login, type: typeof type === 'string' ? type : null };
}

function parseRepository(payload: unknown): ParsedRepoInfo | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const repository = (payload as { repository?: unknown }).repository;
  if (!repository || typeof repository !== 'object') {
    return null;
  }

  const fullName = (repository as { full_name?: unknown }).full_name;
  if (typeof fullName !== 'string') {
    return null;
  }

  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) {
    return null;
  }

  return { owner, repo, fullName };
}

function parseLabels(labels: unknown): Array<{ name: string; color: string | null }> {
  if (!Array.isArray(labels)) {
    return [];
  }

  return labels.flatMap((label) => {
    if (!label || typeof label !== 'object') {
      return [];
    }

    const name = (label as { name?: unknown }).name;
    if (typeof name !== 'string') {
      return [];
    }

    const color = (label as { color?: unknown }).color;
    return [{ name, color: typeof color === 'string' ? color : null }];
  });
}

function parseRequestedReviewers(requestedReviewers: unknown): string[] {
  if (!Array.isArray(requestedReviewers)) {
    return [];
  }

  return requestedReviewers.flatMap((reviewer) => {
    if (!reviewer || typeof reviewer !== 'object') {
      return [];
    }

    const login = (reviewer as { login?: unknown }).login;
    return typeof login === 'string' ? [login] : [];
  });
}

function parseRequestedReviewer(requestedReviewer: unknown): string | null {
  if (!requestedReviewer || typeof requestedReviewer !== 'object') {
    return null;
  }

  const login = (requestedReviewer as { login?: unknown }).login;
  return typeof login === 'string' ? login : null;
}

function parsePullRequestPayload(payload: unknown): ParsedPullRequestPayload | null {
  const repository = parseRepository(payload);
  if (!repository || !payload || typeof payload !== 'object') {
    return null;
  }

  const pullRequest = (payload as { pull_request?: unknown }).pull_request;
  if (!pullRequest || typeof pullRequest !== 'object') {
    return null;
  }

  const number = (pullRequest as { number?: unknown }).number;
  const state = (pullRequest as { state?: unknown }).state;
  const draft = (pullRequest as { draft?: unknown }).draft;
  if (typeof number !== 'number' || typeof state !== 'string' || typeof draft !== 'boolean') {
    return null;
  }

  const head = (pullRequest as { head?: unknown }).head;
  const base = (pullRequest as { base?: unknown }).base;
  const user = (pullRequest as { user?: unknown }).user;
  const mergedAt = (pullRequest as { merged_at?: unknown }).merged_at;
  const updatedAt = (pullRequest as { updated_at?: unknown }).updated_at;
  const additions = (pullRequest as { additions?: unknown }).additions;
  const deletions = (pullRequest as { deletions?: unknown }).deletions;
  const changedFiles = (pullRequest as { changed_files?: unknown }).changed_files;
  const title = (pullRequest as { title?: unknown }).title;
  const body = (pullRequest as { body?: unknown }).body;
  const reason = (payload as { reason?: unknown }).reason;
  const sender = parseActor((payload as { sender?: unknown }).sender);
  const requestedReviewer =
    (payload as { requested_reviewer?: unknown }).requested_reviewer ??
    (pullRequest as { requested_reviewer?: unknown }).requested_reviewer;

  return {
    action:
      typeof (payload as { action?: unknown }).action === 'string'
        ? ((payload as { action?: string }).action ?? null)
        : null,
    reason: typeof reason === 'string' ? reason : null,
    sender,
    repository,
    pullRequest: {
      number,
      title: typeof title === 'string' ? title : null,
      body: normalizeLineEndings(typeof body === 'string' ? body : null),
      author:
        user && typeof user === 'object' && typeof (user as { login?: unknown }).login === 'string'
          ? ((user as { login: string }).login ?? null)
          : null,
      state,
      draft,
      headSha:
        head && typeof head === 'object' && typeof (head as { sha?: unknown }).sha === 'string'
          ? ((head as { sha: string }).sha ?? null)
          : null,
      baseSha:
        base && typeof base === 'object' && typeof (base as { sha?: unknown }).sha === 'string'
          ? ((base as { sha: string }).sha ?? null)
          : null,
      baseRef:
        base && typeof base === 'object' && typeof (base as { ref?: unknown }).ref === 'string'
          ? ((base as { ref: string }).ref ?? null)
          : null,
      headRef:
        head && typeof head === 'object' && typeof (head as { ref?: unknown }).ref === 'string'
          ? ((head as { ref: string }).ref ?? null)
          : null,
      mergedAt: typeof mergedAt === 'string' ? mergedAt : null,
      updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
      additions: typeof additions === 'number' ? additions : null,
      deletions: typeof deletions === 'number' ? deletions : null,
      changedFiles: typeof changedFiles === 'number' ? changedFiles : null,
      labels: parseLabels((pullRequest as { labels?: unknown }).labels),
      requestedReviewers: parseRequestedReviewers(
        (pullRequest as { requested_reviewers?: unknown }).requested_reviewers
      ),
      requestedReviewerLogin: parseRequestedReviewer(requestedReviewer),
      autoMerge: parseAutoMerge(pullRequest),
    },
  };
}

function parseAutoMerge(pullRequest: object): { mergeMethod: string | null } | null | undefined {
  if (!('auto_merge' in pullRequest)) {
    return undefined;
  }
  const autoMerge = (pullRequest as { auto_merge?: unknown }).auto_merge;
  if (!autoMerge || typeof autoMerge !== 'object') {
    return null;
  }
  const mergeMethod = (autoMerge as { merge_method?: unknown }).merge_method;
  return { mergeMethod: typeof mergeMethod === 'string' ? mergeMethod.toUpperCase() : null };
}

function parseIssueCommentPayload(payload: unknown): ParsedIssueCommentPayload | null {
  const repository = parseRepository(payload);
  if (!repository || !payload || typeof payload !== 'object') {
    return null;
  }

  const issue = (payload as { issue?: unknown }).issue;
  const comment = (payload as { comment?: unknown }).comment;
  if (!issue || typeof issue !== 'object' || !comment || typeof comment !== 'object') {
    return null;
  }

  const number = (issue as { number?: unknown }).number;
  const title = (issue as { title?: unknown }).title;
  const issueAuthor = parseActor((issue as { user?: unknown }).user);
  const issuePullRequest = (issue as { pull_request?: unknown }).pull_request;
  const commentAuthor = parseActor((comment as { user?: unknown }).user);
  const commentId = (comment as { id?: unknown }).id;
  const body = (comment as { body?: unknown }).body;
  const createdAt = (comment as { created_at?: unknown }).created_at;
  const updatedAt = (comment as { updated_at?: unknown }).updated_at;
  const htmlUrl = (comment as { html_url?: unknown }).html_url;

  if (typeof number !== 'number' || !commentAuthor) {
    return null;
  }

  return {
    action:
      typeof (payload as { action?: unknown }).action === 'string'
        ? ((payload as { action?: string }).action ?? null)
        : null,
    repository,
    issue: {
      number,
      title: typeof title === 'string' ? title : null,
      author: issueAuthor?.login ?? null,
      isPullRequest: Boolean(issuePullRequest && typeof issuePullRequest === 'object'),
    },
    comment: {
      id: typeof commentId === 'number' ? commentId : null,
      body: normalizeLineEndings(typeof body === 'string' ? body : null),
      author: commentAuthor.login,
      authorType: commentAuthor.type,
      createdAt: typeof createdAt === 'string' ? createdAt : null,
      updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
      url: typeof htmlUrl === 'string' ? htmlUrl : null,
    },
  };
}

function parseReviewPayload(payload: unknown): ParsedReviewPayload | null {
  const repository = parseRepository(payload);
  if (!repository || !payload || typeof payload !== 'object') {
    return null;
  }

  const review = (payload as { review?: unknown }).review;
  const pullRequest = (payload as { pull_request?: unknown }).pull_request;
  if (!review || typeof review !== 'object' || !pullRequest || typeof pullRequest !== 'object') {
    return null;
  }

  const author = (review as { user?: { login?: unknown } }).user?.login;
  const authorType = (review as { user?: { type?: unknown } }).user?.type;
  const state = (review as { state?: unknown }).state;
  const body = (review as { body?: unknown }).body;
  const submittedAt = (review as { submitted_at?: unknown }).submitted_at;
  const number = (pullRequest as { number?: unknown }).number;
  const action = (payload as { action?: unknown }).action;

  if (typeof author !== 'string' || typeof state !== 'string' || typeof number !== 'number') {
    return null;
  }

  return {
    action: typeof action === 'string' ? action : null,
    repository,
    pullRequestNumber: number,
    review: {
      author,
      authorType: typeof authorType === 'string' ? authorType : null,
      state,
      body: typeof body === 'string' ? body.replaceAll(/\r\n|\r/g, '\n') : null,
      submittedAt: typeof submittedAt === 'string' ? submittedAt : null,
    },
  };
}

function parseCheckRunPayload(payload: unknown): ParsedCheckRunPayload | null {
  const repository = parseRepository(payload);
  if (!repository || !payload || typeof payload !== 'object') {
    return null;
  }

  const checkRun = (payload as { check_run?: unknown }).check_run;
  if (!checkRun || typeof checkRun !== 'object') {
    return null;
  }

  const name = (checkRun as { name?: unknown }).name;
  const status = (checkRun as { status?: unknown }).status;
  const conclusion = (checkRun as { conclusion?: unknown }).conclusion;
  const detailsUrl = (checkRun as { details_url?: unknown }).details_url;
  const startedAt = (checkRun as { started_at?: unknown }).started_at;
  const completedAt = (checkRun as { completed_at?: unknown }).completed_at;
  const pullRequests = (checkRun as { pull_requests?: unknown }).pull_requests;

  if (typeof name !== 'string' || typeof status !== 'string') {
    return null;
  }

  return {
    repository,
    checkRun: {
      name,
      status,
      conclusion: typeof conclusion === 'string' ? conclusion : null,
      detailsUrl: typeof detailsUrl === 'string' ? detailsUrl : null,
      startedAt: typeof startedAt === 'string' ? startedAt : null,
      completedAt: typeof completedAt === 'string' ? completedAt : null,
      pullRequests: Array.isArray(pullRequests)
        ? pullRequests.flatMap((pullRequest) => {
            if (!pullRequest || typeof pullRequest !== 'object') {
              return [];
            }

            const number = (pullRequest as { number?: unknown }).number;
            return typeof number === 'number' ? [{ number }] : [];
          })
        : [],
    },
  };
}

function parseReviewThreadPayload(payload: unknown): ParsedReviewThreadPayload | null {
  const repository = parseRepository(payload);
  if (!repository || !payload || typeof payload !== 'object') {
    return null;
  }

  const action = (payload as { action?: unknown }).action;
  const pullRequest = (payload as { pull_request?: unknown }).pull_request;
  const thread = (payload as { thread?: unknown }).thread;
  const comment = (payload as { comment?: unknown }).comment;
  if (!pullRequest || typeof pullRequest !== 'object' || typeof action !== 'string') {
    return null;
  }

  const number = (pullRequest as { number?: unknown }).number;
  const state = (pullRequest as { state?: unknown }).state;
  const draft = (pullRequest as { draft?: unknown }).draft;
  const head = (pullRequest as { head?: unknown }).head;
  const base = (pullRequest as { base?: unknown }).base;
  const user = (pullRequest as { user?: unknown }).user;
  const mergedAt = (pullRequest as { merged_at?: unknown }).merged_at;
  const updatedAt = (pullRequest as { updated_at?: unknown }).updated_at;
  const additions = (pullRequest as { additions?: unknown }).additions;
  const deletions = (pullRequest as { deletions?: unknown }).deletions;
  const changedFiles = (pullRequest as { changed_files?: unknown }).changed_files;
  const title = (pullRequest as { title?: unknown }).title;
  const requestedReviewer = (pullRequest as { requested_reviewer?: unknown }).requested_reviewer;
  const requestedReviewers = (pullRequest as { requested_reviewers?: unknown }).requested_reviewers;
  const labels = (pullRequest as { labels?: unknown }).labels;

  if (typeof number !== 'number' || typeof state !== 'string' || typeof draft !== 'boolean') {
    return null;
  }

  // Extract thread data if available
  let parsedThread: { id: string | null; isResolved: boolean | null } | null = null;
  if (thread && typeof thread === 'object') {
    const threadId = (thread as { id?: unknown; node_id?: unknown }).id;
    const threadNodeId = (thread as { node_id?: unknown }).node_id;
    const isResolved = (thread as { is_resolved?: unknown }).is_resolved;
    parsedThread = {
      id:
        typeof threadId === 'string'
          ? threadId
          : typeof threadNodeId === 'string'
            ? threadNodeId
            : null,
      isResolved: typeof isResolved === 'boolean' ? isResolved : null,
    };
  }

  // Extract comment data if available
  let parsedComment: {
    id: string | null;
    body: string | null;
    author: string | null;
    authorType: string | null;
    createdAt: string | null;
    inReplyToId: number | null;
  } | null = null;
  if (comment && typeof comment === 'object') {
    const commentId = (comment as { id?: unknown; node_id?: unknown }).id;
    const commentNodeId = (comment as { node_id?: unknown }).node_id;
    const body = (comment as { body?: unknown }).body;
    const commentUser = (comment as { user?: unknown }).user;
    const createdAt = (comment as { created_at?: unknown }).created_at;
    const inReplyToId = (comment as { in_reply_to_id?: unknown }).in_reply_to_id;
    parsedComment = {
      id:
        typeof commentNodeId === 'string'
          ? commentNodeId
          : typeof commentId === 'string'
            ? commentId
            : typeof commentId === 'number'
              ? String(commentId)
              : null,
      body: typeof body === 'string' ? body : null,
      author:
        typeof commentUser === 'object' && commentUser
          ? (commentUser as { login?: string | null }).login || null
          : null,
      authorType:
        typeof commentUser === 'object' && commentUser
          ? (commentUser as { type?: string | null }).type || null
          : null,
      createdAt: typeof createdAt === 'string' ? createdAt : null,
      inReplyToId: typeof inReplyToId === 'number' ? inReplyToId : null,
    };
  }

  return {
    action,
    repository,
    pullRequest: {
      number,
      title: typeof title === 'string' ? title : null,
      author:
        typeof user === 'object' && user ? (user as { login?: string | null }).login || null : null,
      state,
      draft,
      headSha:
        typeof head === 'object' && head ? (head as { sha?: string | null }).sha || null : null,
      baseSha:
        typeof base === 'object' && base ? (base as { sha?: string | null }).sha || null : null,
      baseRef:
        typeof base === 'object' && base ? (base as { ref?: string | null }).ref || null : null,
      headRef:
        typeof head === 'object' && head ? (head as { ref?: string | null }).ref || null : null,
      mergedAt: typeof mergedAt === 'string' ? mergedAt : null,
      updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
      additions: typeof additions === 'number' ? additions : null,
      deletions: typeof deletions === 'number' ? deletions : null,
      changedFiles: typeof changedFiles === 'number' ? changedFiles : null,
      labels: parseLabels(labels),
      requestedReviewers: parseRequestedReviewers(requestedReviewers),
      requestedReviewerLogin: parseRequestedReviewer(requestedReviewer),
    },
    thread: parsedThread,
    comment: parsedComment,
  };
}

export interface WebhookHandlerOptions {
  knownRepos?: Set<string>;
  /** Delivery timestamp used as a fallback when an inbox signal has no payload timestamp. */
  receivedAt?: string;
}

function normalizeLineEndings(value: string | null): string | null {
  return value?.replaceAll(/\r\n|\r/g, '\n') ?? null;
}

function getSignalEventAt(eventAt: string | null, options?: WebhookHandlerOptions): string {
  return eventAt ?? options?.receivedAt ?? getNowIsoString();
}

function isKnownRepository(db: Database, fullName: string, knownRepos?: Set<string>): boolean {
  return (knownRepos ?? getKnownRepoFullNames(db)).has(fullName);
}

function getCanonicalPrUrl(owner: string, repo: string, prNumber: number): string {
  return canonicalizePrUrl(`https://github.com/${owner}/${repo}/pull/${prNumber}`);
}

function getPullRequestEventActor(
  parsed: ParsedPullRequestPayload
): { actor: string; actorType: string | null } | null {
  if (parsed.sender?.login) {
    return { actor: parsed.sender.login, actorType: parsed.sender.type };
  }

  if (parsed.pullRequest.author) {
    return { actor: parsed.pullRequest.author, actorType: null };
  }

  return null;
}

/**
 * Store, update, or remove the tim review guide comment for an issue comment event.
 * Returns true when the stored value changed.
 */
function applyReviewGuideCommentEvent(db: Database, parsed: ParsedIssueCommentPayload): boolean {
  const commentId = parsed.comment.id;
  const isDelete = parsed.action === 'deleted';
  if (
    commentId === null ||
    (!isDelete && parsed.action !== 'created' && parsed.action !== 'edited')
  ) {
    return false;
  }

  const guideBody = isReviewGuideCommentBody(parsed.comment.body) ? parsed.comment.body : null;
  if (parsed.action === 'created' && guideBody === null) {
    // A new comment that is not the guide comment cannot change the stored guide comment.
    return false;
  }

  return db
    .transaction((): boolean => {
      const existing = getPrStatusByRepoAndNumber(
        db,
        parsed.repository.owner,
        parsed.repository.repo,
        parsed.issue.number
      );
      if (!existing) {
        return false;
      }

      if (isDelete || guideBody === null) {
        // An edit can remove the marker. Then the comment is no longer the guide comment.
        return clearPrReviewGuideComment(db, existing.id, commentId);
      }

      return upsertPrReviewGuideComment(db, existing.id, {
        commentId,
        body: guideBody,
        url: parsed.comment.url,
        updatedAt: parsed.comment.updatedAt ?? parsed.comment.createdAt,
      });
    })
    .immediate();
}

export function handleIssueCommentEvent(
  db: Database,
  payload: unknown,
  options?: WebhookHandlerOptions
): WebhookHandlerResult {
  const parsed = parseIssueCommentPayload(payload);
  if (
    !parsed ||
    !isKnownRepository(db, parsed.repository.fullName, options?.knownRepos) ||
    !parsed.issue.isPullRequest
  ) {
    return { updated: false };
  }

  const { owner, repo } = parsed.repository;
  const prUrl = getCanonicalPrUrl(owner, repo, parsed.issue.number);
  const guideCommentChanged = applyReviewGuideCommentEvent(db, parsed);
  if (parsed.action !== 'created') {
    return guideCommentChanged ? { updated: true, prUrl } : { updated: false };
  }

  return {
    updated: guideCommentChanged,
    ...(guideCommentChanged ? { prUrl } : {}),
    inboxSignals: [
      {
        kind: 'pr_comment',
        repo: parsed.repository.fullName,
        prNumber: parsed.issue.number,
        prUrl,
        prTitle: parsed.issue.title,
        prAuthor: parsed.issue.author,
        actor: parsed.comment.author,
        actorType: parsed.comment.authorType,
        summary: getCommentExcerpt(parsed.comment.body),
        eventAt: getSignalEventAt(parsed.comment.createdAt, options),
      },
    ],
  };
}

/**
 * The auto-merge state to store for a `pull_request` webhook event, or undefined to keep the
 * stored value. GitHub ends auto-merge when the PR closes or merges.
 */
function getWebhookAutoMerge(
  action: string | null,
  state: string,
  autoMerge: { mergeMethod: string | null } | null | undefined,
  storedEnabledAt: string | null,
  eventTime: string
): { enabledAt: string; mergeMethod: string | null } | null | undefined {
  if (state !== 'open' || action === 'auto_merge_disabled') {
    return null;
  }
  if (action === 'auto_merge_enabled') {
    return { enabledAt: eventTime, mergeMethod: autoMerge?.mergeMethod ?? null };
  }
  if (autoMerge) {
    return { enabledAt: storedEnabledAt ?? eventTime, mergeMethod: autoMerge.mergeMethod };
  }
  return autoMerge === null ? null : undefined;
}

export function handlePullRequestEvent(
  db: Database,
  payload: unknown,
  options?: WebhookHandlerOptions
): WebhookHandlerResult {
  const parsed = parsePullRequestPayload(payload);
  if (!parsed || !isKnownRepository(db, parsed.repository.fullName, options?.knownRepos)) {
    return { updated: false };
  }

  const { owner, repo } = parsed.repository;
  const { pullRequest } = parsed;
  const prUrl = getCanonicalPrUrl(owner, repo, pullRequest.number);
  const state =
    pullRequest.state === 'closed' ? (pullRequest.mergedAt ? 'merged' : 'closed') : 'open';
  const eventTime = pullRequest.updatedAt ?? getNowIsoString();
  const signalEventTime = getSignalEventAt(pullRequest.updatedAt, options);
  const { updated, isNewRow, prDraftTransition } = db
    .transaction((nextOwner: string, nextRepo: string) => {
      const repositoryId = constructGitHubRepositoryId(nextOwner, nextRepo);
      const project = getProject(db, repositoryId);
      const insertPlanPrLink = db.prepare(
        "INSERT OR IGNORE INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, 'auto')"
      );
      const existing = getPrStatusByRepoAndNumber(db, nextOwner, nextRepo, pullRequest.number);
      const previousHeadSha = existing?.head_sha ?? null;
      const wasDraft = existing ? Boolean(existing.draft) : null;
      let reviewRequestChanged = false;
      const isPushAction =
        parsed.action === 'synchronize' ||
        parsed.action === 'opened' ||
        parsed.action === 'reopened';
      const enteredReadyForReview =
        state === 'open' &&
        (parsed.action === 'ready_for_review' ||
          (parsed.action === 'opened' && !pullRequest.draft));
      const nextDetail = upsertPrStatusMetadata(db, {
        prUrl,
        owner: nextOwner,
        repo: nextRepo,
        prNumber: pullRequest.number,
        author: pullRequest.author,
        title: pullRequest.title,
        body: pullRequest.body,
        state,
        draft: pullRequest.draft,
        mergeable: null,
        headSha: pullRequest.headSha,
        baseSha: pullRequest.baseSha,
        baseBranch: pullRequest.baseRef,
        headBranch: pullRequest.headRef,
        requestedReviewers: pullRequest.requestedReviewers,
        reviewDecision: null,
        checkRollupState: null,
        mergedAt: pullRequest.mergedAt,
        additions: pullRequest.additions,
        deletions: pullRequest.deletions,
        changedFiles: pullRequest.changedFiles,
        prUpdatedAt: pullRequest.updatedAt,
        lastFetchedAt: getNowIsoString(),
        labels: pullRequest.labels,
        latestCommitPushedAt: isPushAction ? (pullRequest.updatedAt ?? null) : undefined,
        readyAt: pullRequest.draft ? null : enteredReadyForReview ? eventTime : undefined,
        // Other actions do not report merge queue membership, so they keep the stored value.
        mergeQueueEnqueuedAt:
          parsed.action === 'enqueued' && state === 'open'
            ? signalEventTime
            : parsed.action === 'dequeued' || state !== 'open'
              ? null
              : undefined,
        // GitHub ends auto-merge when the PR closes or merges.
        autoMerge: getWebhookAutoMerge(
          parsed.action,
          state,
          pullRequest.autoMerge,
          existing?.auto_merge_enabled_at ?? null,
          signalEventTime
        ),
      });

      if (!nextDetail) {
        throw new Error(`Failed to load PR status detail for ${prUrl}`);
      }

      // Keep the last removal from the merge queue, so that the shepherd bot can diagnose it.
      // A stale event (not applied) does not change it.
      if (nextDetail.changed) {
        if (parsed.action === 'dequeued' && state === 'open') {
          setPrMergeQueueDequeue(db, nextDetail.status.id, {
            dequeuedAt: signalEventTime,
            reason: parsed.reason,
          });
        } else if (parsed.action === 'enqueued' && state === 'open') {
          setPrMergeQueueDequeue(db, nextDetail.status.id, null);
        }
      }

      const prDraftTransition: PrDraftTransition | null =
        wasDraft === null || !nextDetail.changed
          ? null
          : wasDraft && !pullRequest.draft
            ? 'became_ready'
            : !wasDraft && pullRequest.draft
              ? 'became_draft'
              : parsed.action === 'ready_for_review' && state === 'open' && !pullRequest.draft
                ? 'became_ready'
                : parsed.action === 'converted_to_draft' && state === 'open' && pullRequest.draft
                  ? 'became_draft'
                  : null;

      if (parsed.action === 'review_requested' && pullRequest.requestedReviewerLogin) {
        reviewRequestChanged =
          upsertPrReviewRequestByReviewer(db, nextDetail.status.id, {
            reviewer: pullRequest.requestedReviewerLogin,
            action: 'requested',
            eventAt: eventTime,
          }) || reviewRequestChanged;
      } else if (parsed.action === 'review_request_removed' && pullRequest.requestedReviewerLogin) {
        reviewRequestChanged =
          upsertPrReviewRequestByReviewer(db, nextDetail.status.id, {
            reviewer: pullRequest.requestedReviewerLogin,
            action: 'removed',
            eventAt: eventTime,
          }) || reviewRequestChanged;
      }

      const headShaChanged =
        nextDetail.changed &&
        previousHeadSha !== null &&
        pullRequest.headSha !== null &&
        previousHeadSha !== pullRequest.headSha;

      if (headShaChanged) {
        clearPrCheckRuns(db, nextDetail.status.id);
        db.prepare('UPDATE pr_status SET check_rollup_state = NULL WHERE id = ?').run(
          nextDetail.status.id
        );
      }

      // Auto-link idempotently based on persisted head_branch, not gated on whether
      // this specific event's metadata was applied. A stale event still has the correct
      // branch on the current row, and plans created after the original event need linking.
      if (project && nextDetail.status.head_branch) {
        const branchMatches =
          getProjectPlanBranchMatches(db, project.id).get(nextDetail.status.head_branch) ?? [];
        for (const match of branchMatches) {
          insertPlanPrLink.run(match.planUuid, nextDetail.status.id);
        }
      }

      return {
        updated: nextDetail.changed || reviewRequestChanged,
        isNewRow: !existing,
        prDraftTransition,
      };
    })
    .immediate(owner, repo);

  // Trigger targeted API fetch for new rows (any action that creates the row)
  // and for specific actions that change mergeable/review_decision on existing rows
  const needsApiRefresh =
    updated &&
    (isNewRow ||
      parsed.action === 'opened' ||
      parsed.action === 'synchronize' ||
      parsed.action === 'reopened' ||
      parsed.action === 'ready_for_review');

  // A PR enters the ready-for-review state either by being opened directly as a
  // non-draft PR or by transitioning from draft to ready. Both cases require the
  // metadata to have actually changed so duplicate/stale deliveries don't re-fire.
  const prReadyForReview =
    updated &&
    state === 'open' &&
    (parsed.action === 'ready_for_review' || (parsed.action === 'opened' && !pullRequest.draft));

  const inboxSignals: InboxSignal[] = [];
  const eventActor = getPullRequestEventActor(parsed);
  if (parsed.action === 'review_requested' && pullRequest.requestedReviewerLogin && eventActor) {
    inboxSignals.push({
      kind: 'review_requested',
      repo: parsed.repository.fullName,
      prNumber: pullRequest.number,
      prUrl,
      prTitle: pullRequest.title,
      prAuthor: pullRequest.author,
      actor: eventActor.actor,
      actorType: eventActor.actorType,
      requestedReviewer: pullRequest.requestedReviewerLogin,
      eventAt: signalEventTime,
    });
  }

  if (parsed.action === 'dequeued' && eventActor) {
    // Plan 407 suppresses this signal when the same ingest run also reports a merge.
    inboxSignals.push({
      kind: 'merge_queue_removed',
      repo: parsed.repository.fullName,
      prNumber: pullRequest.number,
      prUrl,
      prTitle: pullRequest.title,
      prAuthor: pullRequest.author,
      actor: eventActor.actor,
      actorType: eventActor.actorType,
      summary: parsed.reason,
      eventAt: signalEventTime,
    });
  }

  if (parsed.action === 'closed' && pullRequest.mergedAt && eventActor) {
    inboxSignals.push({
      kind: 'pr_merged',
      repo: parsed.repository.fullName,
      prNumber: pullRequest.number,
      prUrl,
      prTitle: pullRequest.title,
      prAuthor: pullRequest.author,
      actor: eventActor.actor,
      actorType: eventActor.actorType,
      eventAt: pullRequest.mergedAt,
    });
  }

  return {
    updated,
    prUrl,
    ...(prDraftTransition ? { prDraftTransition } : {}),
    ...(prReadyForReview ? { prReadyForReview: true } : {}),
    ...(updated && parsed.action === 'review_requested' ? { prReviewRequested: true } : {}),
    apiRefreshTargets: needsApiRefresh
      ? [
          {
            owner,
            repo,
            prNumber: pullRequest.number,
            operation: 'mergeable/review_decision refresh',
            type: 'mergeable',
          },
        ]
      : [],
    ...(inboxSignals.length > 0 ? { inboxSignals } : {}),
  };
}

export function handlePullRequestReviewEvent(
  db: Database,
  payload: unknown,
  options?: WebhookHandlerOptions
): WebhookHandlerResult {
  const parsed = parseReviewPayload(payload);
  if (!parsed || !isKnownRepository(db, parsed.repository.fullName, options?.knownRepos)) {
    console.log('[webhook-handler] pull_request_review ignored: unparsable or unknown repo');
    return { updated: false };
  }

  const { owner, repo } = parsed.repository;
  const row = getPrStatusByRepoAndNumber(db, owner, repo, parsed.pullRequestNumber);
  console.log(
    `[webhook-handler] pull_request_review repo=${owner}/${repo} pr=${parsed.pullRequestNumber} author=${parsed.review.author} state=${parsed.review.state} row=${row ? 'found' : 'missing'}`
  );
  // Known limitation: review events that arrive before the PR row exists are dropped.
  // A later pull_request event or manual full refresh will backfill the missing state.
  if (!row) {
    return { updated: false };
  }

  const updated = upsertPrReviewByAuthor(db, row.id, {
    author: parsed.review.author,
    state: parsed.review.state.toUpperCase(),
    body: parsed.review.body,
    submittedAt: parsed.review.submittedAt,
  });

  const reviewState = parsed.review.state.toUpperCase();
  const affectsReviewDecision =
    reviewState === 'APPROVED' ||
    reviewState === 'CHANGES_REQUESTED' ||
    reviewState === 'DISMISSED';
  console.log(
    `[webhook-handler] pull_request_review updated=${updated} affectsReviewDecision=${affectsReviewDecision}`
  );

  // Surface genuinely submitted reviews (not edited/dismissed events) so callers can run
  // side effects such as Slack reactions. Reported even when the upsert was a no-op,
  // since duplicate deliveries are already filtered upstream by delivery ID.
  const isSubmittedReviewState =
    reviewState === 'APPROVED' ||
    reviewState === 'CHANGES_REQUESTED' ||
    reviewState === 'COMMENTED';
  const reviewSubmission =
    parsed.action === 'submitted' && isSubmittedReviewState
      ? {
          owner,
          repo,
          prNumber: parsed.pullRequestNumber,
          prUrl: row.pr_url,
          author: parsed.review.author,
          authorType: parsed.review.authorType,
          state: reviewState,
          submittedAt: parsed.review.submittedAt,
        }
      : undefined;

  const inboxSignals: InboxSignal[] = [];
  const reviewEventAt = getSignalEventAt(parsed.review.submittedAt, options);
  if (parsed.action === 'submitted' && reviewState === 'APPROVED') {
    inboxSignals.push({
      kind: 'pr_approved',
      repo: parsed.repository.fullName,
      prNumber: parsed.pullRequestNumber,
      prUrl: row.pr_url,
      prTitle: row.title,
      prAuthor: row.author,
      actor: parsed.review.author,
      actorType: parsed.review.authorType,
      eventAt: reviewEventAt,
    });
  }

  const reviewCommentExcerpt = getCommentExcerpt(parsed.review.body);
  if (
    parsed.action === 'submitted' &&
    (reviewState === 'COMMENTED' || reviewState === 'CHANGES_REQUESTED') &&
    reviewCommentExcerpt !== null
  ) {
    inboxSignals.push({
      kind: 'pr_comment',
      repo: parsed.repository.fullName,
      prNumber: parsed.pullRequestNumber,
      prUrl: row.pr_url,
      prTitle: row.title,
      prAuthor: row.author,
      actor: parsed.review.author,
      actorType: parsed.review.authorType,
      summary: reviewCommentExcerpt,
      eventAt: reviewEventAt,
    });
  }

  return {
    updated,
    prUrl: row.pr_url,
    ...(reviewSubmission ? { reviewSubmission } : {}),
    ...(inboxSignals.length > 0 ? { inboxSignals } : {}),
    apiRefreshTargets:
      updated && affectsReviewDecision
        ? [
            {
              owner,
              repo,
              prNumber: parsed.pullRequestNumber,
              operation: 'review_decision refresh',
              type: 'mergeable',
            },
          ]
        : [],
  };
}

export function handlePullRequestReviewThreadEvent(
  db: Database,
  payload: unknown,
  options?: WebhookHandlerOptions
): WebhookHandlerResult {
  const parsed = parseReviewThreadPayload(payload);
  if (!parsed) {
    console.log('[webhook-handler] pull_request_review_thread/comment ignored: unparsable payload');
    return { updated: false };
  }

  const { action, repository, pullRequest } = parsed;
  const canonicalPrUrl = getCanonicalPrUrl(repository.owner, repository.repo, pullRequest.number);

  // Get the existing PR status to ensure it exists
  const existing = getPrStatusByUrl(db, canonicalPrUrl);
  if (!existing) {
    console.warn(`[webhook] Review thread event for unknown PR: ${canonicalPrUrl}`);
    return { updated: false };
  }

  console.log(
    `[webhook-handler] review-thread event action=${action} pr=${canonicalPrUrl} thread=${parsed.thread?.id ?? 'none'} comment=${parsed.comment?.id ?? 'none'} resolved=${parsed.thread?.isResolved ?? 'unknown'}`
  );

  if (
    parsed.thread?.id &&
    parsed.thread.isResolved !== null &&
    (action === 'resolved' || action === 'unresolved')
  ) {
    const existingThread = db
      .prepare(
        `
          SELECT id
          FROM pr_review_thread
          WHERE pr_status_id = ? AND thread_id = ?
        `
      )
      .get(existing.status.id, parsed.thread.id) as { id: number } | null;

    if (existingThread) {
      db.prepare(
        `
          UPDATE pr_review_thread
          SET is_resolved = ?
          WHERE pr_status_id = ? AND thread_id = ?
        `
      ).run(parsed.thread.isResolved ? 1 : 0, existing.status.id, parsed.thread.id);

      console.log(
        `[webhook-handler] review-thread event applied locally pr=${canonicalPrUrl} thread=${parsed.thread.id} resolved=${parsed.thread.isResolved}`
      );

      return {
        updated: true,
        prUrl: canonicalPrUrl,
        apiRefreshTargets: [],
      };
    }
  }

  // Return a target to refresh review threads for this PR
  const apiRefreshTargets: PrRefreshTarget[] = [
    {
      owner: repository.owner,
      repo: repository.repo,
      prNumber: pullRequest.number,
      operation: `review thread ${action}`,
      type: 'review_threads',
      threadId: parsed.thread?.id ?? undefined,
    },
  ];

  const commentExcerpt = getCommentExcerpt(parsed.comment?.body ?? null);
  const inboxSignals: InboxSignal[] = [];
  if (action === 'created' && parsed.comment?.author && commentExcerpt !== null) {
    inboxSignals.push({
      kind: 'pr_comment',
      repo: repository.fullName,
      prNumber: pullRequest.number,
      prUrl: canonicalPrUrl,
      prTitle: pullRequest.title,
      prAuthor: pullRequest.author,
      actor: parsed.comment.author,
      actorType: parsed.comment.authorType,
      summary: commentExcerpt,
      eventAt: getSignalEventAt(parsed.comment.createdAt, options),
      ...(parsed.comment.inReplyToId !== null
        ? { reviewThreadRootCommentId: parsed.comment.inReplyToId }
        : {}),
    });
  }

  return {
    updated: true,
    prUrl: canonicalPrUrl,
    apiRefreshTargets,
    ...(inboxSignals.length > 0 ? { inboxSignals } : {}),
  };
}

export function handleCheckRunEvent(
  db: Database,
  payload: unknown,
  options?: WebhookHandlerOptions
): WebhookHandlerResult {
  const parsed = parseCheckRunPayload(payload);
  if (!parsed || !isKnownRepository(db, parsed.repository.fullName, options?.knownRepos)) {
    return { updated: false };
  }

  const { owner, repo } = parsed.repository;
  const prUrls = new Set<string>();
  const inboxSignals: InboxSignal[] = [];
  const requiredCheckCache = new Map<string, BranchMergeRequirementsDetail | null>();

  for (const pullRequest of parsed.checkRun.pullRequests) {
    const row = getPrStatusByRepoAndNumber(db, owner, repo, pullRequest.number);
    // Known limitation: check_run events that arrive before the PR row exists are dropped.
    // A later pull_request event or manual full refresh will backfill the missing state.
    if (!row) {
      continue;
    }

    db.transaction((nextRowId: number) => {
      upsertPrCheckRunByName(db, nextRowId, {
        name: parsed.checkRun.name,
        source: 'check_run',
        status: parsed.checkRun.status,
        conclusion: parsed.checkRun.conclusion,
        detailsUrl: parsed.checkRun.detailsUrl,
        startedAt: parsed.checkRun.startedAt,
        completedAt: parsed.checkRun.completedAt,
      });
      recomputeCheckRollupState(db, nextRowId);
    }).immediate(row.id);
    prUrls.add(row.pr_url);

    if (
      parsed.checkRun.status === 'completed' &&
      classifyCheckRun(parsed.checkRun) === 'failing' &&
      getRequiredCheckNames(db, row, requiredCheckCache).includes(parsed.checkRun.name)
    ) {
      const conclusion = parsed.checkRun.conclusion;
      inboxSignals.push({
        kind: 'ci_failure',
        repo: parsed.repository.fullName,
        prNumber: pullRequest.number,
        prUrl: row.pr_url,
        prTitle: row.title,
        prAuthor: row.author,
        actor: parsed.checkRun.name,
        summary: conclusion ? `${parsed.checkRun.name} (${conclusion})` : parsed.checkRun.name,
        eventAt: getSignalEventAt(parsed.checkRun.completedAt, options),
      });
    }
  }

  return {
    updated: prUrls.size > 0,
    prUrls: [...prUrls],
    ...(inboxSignals.length > 0 ? { inboxSignals } : {}),
  };
}

function parsePushPayload(
  payload: unknown
): { repository: ParsedRepoInfo; branch: string; deleted: boolean } | null {
  const repository = parseRepository(payload);
  if (!repository || !payload || typeof payload !== 'object') {
    return null;
  }

  const ref = (payload as { ref?: unknown }).ref;
  if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) {
    return null;
  }

  const branch = ref.slice('refs/heads/'.length);
  if (!branch) {
    return null;
  }

  return {
    repository,
    branch,
    deleted: (payload as { deleted?: unknown }).deleted === true,
  };
}

/**
 * A push to a branch can change the mergeable state and the "behind base" count of the
 * PRs that use the branch as their base or head. GitHub sends no pull_request event when
 * only the base branch moves, so this is the only signal for new conflicts on a quiet PR.
 *
 * To keep the GitHub API cost low, only PRs in the shepherd list are refreshed.
 */
export function handlePushEvent(
  db: Database,
  payload: unknown,
  options?: WebhookHandlerOptions
): WebhookHandlerResult {
  const parsed = parsePushPayload(payload);
  if (
    !parsed ||
    parsed.deleted ||
    !isKnownRepository(db, parsed.repository.fullName, options?.knownRepos)
  ) {
    return { updated: false };
  }

  const { owner, repo } = parsed.repository;
  const shepherdedPrs = findOpenShepherdedPrsByBranch(db, {
    owner,
    repo,
    branch: parsed.branch,
  });
  if (shepherdedPrs.length === 0) {
    return { updated: false };
  }

  return {
    updated: false,
    prUrls: shepherdedPrs.map((pr) => pr.status.pr_url),
    apiRefreshTargets: shepherdedPrs.map((pr) => ({
      owner: pr.status.owner,
      repo: pr.status.repo,
      prNumber: pr.status.pr_number,
      operation: `mergeable refresh after push to ${parsed.branch}`,
      type: 'mergeable',
    })),
  };
}

// TODO: Handle check_suite events when we need suite-level catch-up for missing individual check_run payloads.
// TODO: Handle status events by mapping commit SHA updates back to matching PRs.
