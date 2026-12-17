import * as fs from 'node:fs/promises';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import {
  isAiResponseBody,
  isPlanArtifactsCommentBody,
} from '../../common/github/comment_markers.js';
import { parsePrOrIssueNumber } from '../../common/github/identifiers.js';
import { isAutoReviewBodyWithoutIssues } from '../../common/github/pr_reviews.js';
import { fetchPrIssueComments, type PrIssueComment } from '../../common/github/pr_status.js';
import { refreshPrStatus } from '../../common/github/pr_status_service.js';
import { isBotReviewer } from '../../common/github/review_requests.js';
import { isReviewGuideCommentBody } from '../../common/github/review_guide_comment_marker.js';
import { log, warn } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { getPrDecisionsDedupeKey, upsertInboxItem } from '../db/inbox_item.js';
import { getPrDraftPreparation } from '../db/pr_draft_preparation.js';
import {
  formatPrFixItemRef,
  formatPrFixSourceKey,
  getHeldThreadIds,
  getRecordedPrFeedback,
  isPrFeedbackHandled,
  listOpenPrDecisions,
  listPrFixItems,
  parsePrFixSourceKey,
  PR_FIX_OUTCOMES,
  storePrFixItems,
  type PrFixItem,
  type PrFixItemInput,
} from '../db/pr_fix_item.js';
import {
  getPrStatusByUrl,
  type PrReviewRow,
  type PrReviewThreadDetail,
  type PrStatusDetail,
  type PrStatusRow,
} from '../db/pr_status.js';
import { findOpenStackForPr } from '../shepherd_bot/stack.js';
import { getProjectIdForPrStatus } from '../shepherd_bot/triggers.js';

// ---------------------------------------------------------------------------
// Work selection

/**
 * `interactive`: the user decides the unclear items in the session. `unattended`: the session
 * handles the clear items, records the unclear items as open decisions, and ends.
 */
export type PrFixMode = 'interactive' | 'unattended';

export interface PrFixThread {
  thread: PrReviewThreadDetail;
  prUrl: string;
}

/**
 * PR-level feedback that is not represented as a review thread: review summary
 * bodies and conversation (issue) comments. These are fetched at fix time and
 * embedded in the prompt so the agent can act on issues raised there too.
 */
export interface PrAdditionalFeedback {
  prUrl: string;
  reviewSummaries: PrReviewRow[];
  issueComments: PrIssueComment[];
}

export interface PrFixWork {
  /** The feedback that the session must handle. */
  threads: PrFixThread[];
  feedback: PrAdditionalFeedback[];
  /** Feedback that the session must not act on. */
  context: {
    threads: PrFixThread[];
    feedback: PrAdditionalFeedback[];
  };
  /** False when there is nothing that justifies a session. */
  hasWork: boolean;
}

export type PrFixAuthorType = 'bot' | 'person';

export function getPrFixAuthorType(author: string | null): PrFixAuthorType {
  return author !== null && isBotReviewer(author) ? 'bot' : 'person';
}

/**
 * The author type of a review thread, from its first comment. An agent creates threads with the
 * user's account, so a thread that starts with an agent comment also counts as a bot thread.
 */
export function getPrFixThreadAuthorType(thread: PrReviewThreadDetail): PrFixAuthorType {
  const first = thread.comments[0];
  return isAiResponseBody(first?.body) ? 'bot' : getPrFixAuthorType(first?.author ?? null);
}

export function getPrFixThreadUpdatedAt(thread: PrReviewThreadDetail): string | null {
  return thread.comments.reduce<string | null>(
    (latest, comment) =>
      comment.created_at && (!latest || Date.parse(comment.created_at) > Date.parse(latest))
        ? comment.created_at
        : latest,
    null
  );
}

/** The source key of a conversation comment, or null when GitHub did not give its ID. */
export function getIssueCommentSourceKey(comment: PrIssueComment): string | null {
  return comment.databaseId
    ? formatPrFixSourceKey({ kind: 'comment', databaseId: comment.databaseId })
    : null;
}

export function getIssueCommentUpdatedAt(comment: PrIssueComment): string | null {
  return comment.updatedAt ?? comment.createdAt;
}

/** The source key of a review summary, or null when the review is not submitted. */
export function getReviewSourceKey(
  review: Pick<PrReviewRow, 'author' | 'submitted_at'>
): string | null {
  return review.submitted_at
    ? formatPrFixSourceKey({
        kind: 'review',
        author: review.author,
        submittedAt: review.submitted_at,
      })
    : null;
}

type FeedbackPlacement = 'work' | 'work-if-other-work' | 'context' | 'omit';

/**
 * Put the feedback of the PRs into work and context. The comments that tim posts itself are not
 * feedback, so they are no reason to start a session.
 */
export function selectPrFixWork(
  db: Database,
  prStatuses: readonly PrStatusDetail[],
  additionalFeedback: readonly PrAdditionalFeedback[],
  mode: PrFixMode
): PrFixWork {
  const work: PrFixWork = {
    threads: [],
    feedback: [],
    context: { threads: [], feedback: [] },
    hasWork: false,
  };

  for (const detail of prStatuses) {
    const prUrl = detail.status.pr_url;
    const held = mode === 'unattended' ? getHeldThreadIds(db, detail) : new Set<string>();
    for (const thread of detail.reviewThreads ?? []) {
      if (thread.thread.is_resolved) {
        continue;
      }
      (held.has(thread.thread.thread_id) ? work.context.threads : work.threads).push({
        thread,
        prUrl,
      });
    }
  }
  work.hasWork = work.threads.length > 0;

  for (const { prUrl, reviewSummaries, issueComments } of additionalFeedback) {
    const recorded = getRecordedPrFeedback(db, prUrl);
    const isContext = (
      sourceKey: string | null,
      updatedAt: string | null,
      body: string | null
    ): boolean => {
      if (isAiResponseBody(body)) {
        return true;
      }
      const record = sourceKey === null ? undefined : recorded.get(sourceKey);
      return (
        isPrFeedbackHandled(record, updatedAt) && (mode === 'unattended' || !record.hasOpenDecision)
      );
    };

    const placeReview = (review: PrReviewRow): FeedbackPlacement => {
      // A pending review is a draft that its author did not submit.
      if (
        !review.body?.trim() ||
        review.state === 'PENDING' ||
        isAutoReviewBodyWithoutIssues(review.body)
      ) {
        return 'omit';
      }
      return isContext(getReviewSourceKey(review), review.submitted_at, review.body)
        ? 'context'
        : 'work';
    };
    const placeComment = (comment: PrIssueComment): FeedbackPlacement => {
      if (isPlanArtifactsCommentBody(comment.body)) {
        return 'omit';
      }
      if (
        isContext(
          getIssueCommentSourceKey(comment),
          getIssueCommentUpdatedAt(comment),
          comment.body
        )
      ) {
        return 'context';
      }
      return isReviewGuideCommentBody(comment.body) ? 'work-if-other-work' : 'work';
    };

    const reviews = reviewSummaries.map((review) => ({ review, place: placeReview(review) }));
    const comments = issueComments.map((comment) => ({ comment, place: placeComment(comment) }));
    work.hasWork ||= [...reviews, ...comments].some(({ place }) => place === 'work');

    const select = (places: FeedbackPlacement[]): PrAdditionalFeedback => ({
      prUrl,
      reviewSummaries: reviews.filter((e) => places.includes(e.place)).map((e) => e.review),
      issueComments: comments.filter((e) => places.includes(e.place)).map((e) => e.comment),
    });
    work.feedback.push(select(['work', 'work-if-other-work']));
    work.context.feedback.push(select(['context']));
  }

  return work;
}

// ---------------------------------------------------------------------------
// The record command

const timestampSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be a date and time');

const prFixItemFileSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            sourceKey: z
              .string()
              .refine(
                (value) => parsePrFixSourceKey(value) !== null,
                'must be a source key from the prompt, such as "thread:<ID>", "comment:<ID>", or "review:<author>:<time>"'
              ),
            itemNumber: z.number().int().min(1),
            outcome: z.enum(PR_FIX_OUTCOMES),
            sourceUpdatedAt: timestampSchema.nullish(),
            title: z.string().min(1).nullish(),
            author: z.string().nullish(),
            path: z.string().nullish(),
            line: z.number().int().positive().nullish(),
            originalText: z.string().nullish(),
            action: z.string().nullish(),
            behaviorChange: z.boolean().nullish(),
            fixBranch: z.string().min(1).nullish(),
            options: z.array(z.string().min(1)).nullish(),
            recommendation: z.string().nullish(),
            context: z.string().nullish(),
            duplicateOf: z.string().nullish(),
          })
          .strict()
      )
      .min(1),
  })
  .strict();

type PrFixItemFileEntry = z.infer<typeof prFixItemFileSchema>['items'][number];

export interface RecordPrFixItemsOptions {
  /** Replace only the items with the same source key and number, and keep the other items. */
  updateItems?: boolean;
  jobId?: number;
}

export interface RecordPrFixItemsDependencies {
  refreshPrStatus?: (db: Database, prUrl: string) => Promise<unknown>;
  fetchPrIssueComments?: (
    owner: string,
    repo: string,
    prNumber: number
  ) => Promise<PrIssueComment[]>;
}

function entryRef(entry: Pick<PrFixItemFileEntry, 'sourceKey' | 'itemNumber'>): string {
  return formatPrFixItemRef(entry.sourceKey, entry.itemNumber);
}

/**
 * True when the cached PR data has the thread or the review. The cache keeps only the latest
 * review of each author, so an earlier review of the same author is also valid.
 */
function isKnownThreadOrReview(detail: PrStatusDetail, sourceKey: string): boolean {
  const source = parsePrFixSourceKey(sourceKey);
  if (source?.kind === 'thread') {
    return (detail.reviewThreads ?? []).some(
      (thread) => thread.thread.thread_id === source.threadId
    );
  }
  return (
    source?.kind === 'review' &&
    detail.reviews.some(
      (review) =>
        review.author === source.author &&
        review.submitted_at !== null &&
        Date.parse(review.submitted_at) >= Date.parse(source.submittedAt)
    )
  );
}

/**
 * Validate the content of a record file and store its items. Nothing is stored when one item is
 * not valid. Returns the items as they are stored.
 */
export async function recordPrFixItems(
  db: Database,
  prUrl: string,
  content: unknown,
  options: RecordPrFixItemsOptions = {},
  deps: RecordPrFixItemsDependencies = {}
): Promise<PrFixItemInput[]> {
  const parsed = prFixItemFileSchema.safeParse(content);
  if (!parsed.success) {
    throw new Error(`The record file is not valid:\n${z.prettifyError(parsed.error)}`);
  }
  const entries = parsed.data.items;

  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entryRef(entry))) {
      problems.push(`${entryRef(entry)}: the file has this item more than one time`);
    }
    seen.add(entryRef(entry));
  }

  const refresh = deps.refreshPrStatus ?? refreshPrStatus;
  const load = (): PrStatusDetail | null =>
    getPrStatusByUrl(db, prUrl, { includeReviewThreads: true });
  let detail = load();
  const stored = new Map(
    listPrFixItems(db, prUrl).map((item) => [
      formatPrFixItemRef(item.source_key, item.item_number),
      item,
    ])
  );
  // A source with records was examined when the records were made.
  const validKeys = new Set([...stored.values()].map((item) => item.source_key));
  const commentKeys = new Set<string>();
  const otherKeys = new Set<string>();
  for (const { sourceKey } of entries) {
    if (!validKeys.has(sourceKey)) {
      const isComment = parsePrFixSourceKey(sourceKey)?.kind === 'comment';
      (isComment ? commentKeys : otherKeys).add(sourceKey);
    }
  }

  // A thread that the agent just made is not in the cache yet.
  const hasUnknownKey = (): boolean =>
    detail === null || [...otherKeys].some((key) => !isKnownThreadOrReview(detail!, key));
  if (hasUnknownKey()) {
    await refresh(db, prUrl);
    detail = load();
  }
  if (!detail) {
    throw new Error(`No data is available for the pull request ${prUrl}`);
  }
  for (const key of otherKeys) {
    if (isKnownThreadOrReview(detail, key)) {
      validKeys.add(key);
    }
  }
  if (commentKeys.size > 0) {
    const { owner, repo, pr_number: prNumber } = detail.status;
    const comments = await (deps.fetchPrIssueComments ?? fetchPrIssueComments)(
      owner,
      repo,
      prNumber
    );
    for (const comment of comments) {
      const key = getIssueCommentSourceKey(comment);
      if (key) {
        validKeys.add(key);
      }
    }
  }

  const headBranch = detail.status.head_branch;
  const stackBranches = findOpenStackForPr(db, detail.status).flatMap((entry) =>
    entry.pr.status.head_branch ? [entry.pr.status.head_branch] : []
  );
  const branches = stackBranches.length > 0 ? stackBranches : headBranch ? [headBranch] : [];

  const items: PrFixItemInput[] = [];
  for (const entry of entries) {
    const ref = entryRef(entry);
    const problem = (text: string): void => {
      problems.push(`${ref}: ${text}`);
    };
    if (!validKeys.has(entry.sourceKey)) {
      problem(`the source does not belong to ${prUrl}`);
    }

    const previous = options.updateItems ? stored.get(ref) : undefined;
    const item = toItemInput(entry, previous, detail, options.jobId ?? null);
    if (!item.title) {
      problem('"title" is necessary');
    }
    if ((item.outcome === 'fixed' || item.outcome === 'declined') && !item.action) {
      problem(`"action" is necessary for the outcome "${item.outcome}"`);
    }
    if (
      item.outcome === 'needs_decision' &&
      (!item.originalText || item.options.length === 0 || !item.recommendation)
    ) {
      problem(
        '"originalText", "options", and "recommendation" are necessary for the outcome "needs_decision"'
      );
    }
    if (item.outcome === 'duplicate' && !item.duplicateOf) {
      problem('"duplicateOf" is necessary for the outcome "duplicate"');
    }
    if (item.outcome !== 'duplicate' && entry.duplicateOf) {
      problem('"duplicateOf" is only for the outcome "duplicate"');
    }
    if (parsePrFixSourceKey(entry.sourceKey)?.kind === 'comment' && !item.sourceUpdatedAt) {
      problem('"sourceUpdatedAt" is necessary for a conversation comment');
    }
    if (!item.fixBranch) {
      problem('"fixBranch" is necessary, because the branch of the PR is not known');
    } else if (entry.fixBranch && !branches.includes(entry.fixBranch)) {
      problem(
        `the branch "${entry.fixBranch}" is not in the open stack of the PR. Use one of: ${branches.join(', ')}`
      );
    }
    items.push(item);
  }

  // The items that exist after the transaction, so that each duplicate refers to one of them.
  const replacedSources = new Set(options.updateItems ? [] : entries.map((e) => e.sourceKey));
  const outcomes = new Map<string, string>([
    ...[...stored]
      .filter(([, item]) => !replacedSources.has(item.source_key))
      .map(([ref, item]) => [ref, item.outcome] as const),
    ...items.map((item) => [entryRef(item), item.outcome] as const),
  ]);
  for (const item of items) {
    if (item.duplicateOf === null) {
      continue;
    }
    const target = outcomes.get(item.duplicateOf);
    if (target === undefined) {
      problems.push(
        `${entryRef(item)}: "duplicateOf" names the item "${item.duplicateOf}", which does not exist`
      );
    } else if (target === 'duplicate') {
      problems.push(
        `${entryRef(item)}: "duplicateOf" must name the first item, but "${item.duplicateOf}" is also a duplicate`
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(`No items were recorded. Correct these problems:\n- ${problems.join('\n- ')}`);
  }

  storePrFixItems(db, prUrl, items, { updateItems: options.updateItems });
  return items;
}

/** Combine an entry of the file with the stored item that it updates. */
function toItemInput(
  entry: PrFixItemFileEntry,
  previous: PrFixItem | undefined,
  detail: PrStatusDetail,
  jobId: number | null
): PrFixItemInput {
  const source = parsePrFixSourceKey(entry.sourceKey);
  let sourceUpdatedAt = entry.sourceUpdatedAt ?? previous?.source_updated_at ?? null;
  if (sourceUpdatedAt === null && source?.kind === 'review') {
    sourceUpdatedAt = source.submittedAt;
  } else if (sourceUpdatedAt === null && source?.kind === 'thread') {
    const thread = detail.reviewThreads?.find(
      (candidate) => candidate.thread.thread_id === source.threadId
    );
    sourceUpdatedAt = thread ? getPrFixThreadUpdatedAt(thread) : null;
  }

  return {
    sourceKey: entry.sourceKey,
    itemNumber: entry.itemNumber,
    outcome: entry.outcome,
    jobId,
    sourceUpdatedAt,
    title: entry.title ?? previous?.title ?? '',
    fixBranch: entry.fixBranch ?? previous?.fix_branch ?? detail.status.head_branch ?? '',
    author: entry.author ?? previous?.author ?? null,
    path: entry.path ?? previous?.path ?? null,
    line: entry.line ?? previous?.line ?? null,
    originalText: entry.originalText ?? previous?.original_text ?? null,
    action: entry.action ?? previous?.action ?? null,
    behaviorChange: entry.behaviorChange ?? previous?.behavior_change ?? false,
    options: entry.options ?? previous?.options ?? [],
    recommendation: entry.recommendation ?? previous?.recommendation ?? null,
    context: entry.context ?? previous?.context ?? null,
    duplicateOf:
      entry.outcome === 'duplicate' ? (entry.duplicateOf ?? previous?.duplicate_of ?? null) : null,
  };
}

export interface RecordPrFixItemsCommandOptions extends RecordPrFixItemsOptions {
  input: string;
}

export async function handlePrRecordFixItemsCommand(
  prIdentifier: string,
  options: RecordPrFixItemsCommandOptions
): Promise<void> {
  const pr = await parsePrOrIssueNumber(prIdentifier);
  if (!pr) {
    throw new Error(`Could not parse pull request identifier: ${prIdentifier}`);
  }
  const prUrl = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;

  let content: unknown;
  try {
    content = JSON.parse(await fs.readFile(options.input, 'utf8'));
  } catch (err) {
    throw new Error(`Could not read the JSON file ${options.input}: ${(err as Error).message}`);
  }

  const items = await recordPrFixItems(getDatabase(), prUrl, content, options);
  const counts = PR_FIX_OUTCOMES.flatMap((outcome) => {
    const count = items.filter((item) => item.outcome === outcome).length;
    return count > 0 ? [`${count} ${outcome}`] : [];
  });
  log(`Recorded ${items.length} items for ${prUrl}: ${counts.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Inbox

/**
 * True while the draft preparation of the PR runs its fix session. When the PR became ready during
 * the session, the preparation ends without a result.
 */
function isDraftPreparationSession(db: Database, status: PrStatusRow): boolean {
  const preparation = getPrDraftPreparation(db, status.id);
  return (
    status.draft !== 0 && preparation?.state === 'fixing' && preparation.fix_started_at !== null
  );
}

/**
 * Write one inbox item for each PR that got open decisions since `since`, the start of an
 * unattended session. Returns the URLs of those PRs. The session of a draft preparation gets no
 * item here, because the preparation writes one item for its result.
 */
export async function notifyNewPrDecisions(
  db: Database,
  prUrls: readonly string[],
  since: Date,
  deps: Pick<RecordPrFixItemsDependencies, 'refreshPrStatus'> = {}
): Promise<string[]> {
  const sinceIso = since.toISOString();
  const countNew = (prUrl: string): number =>
    listOpenPrDecisions(db, prUrl).filter((item) => item.updated_at >= sinceIso).length;

  const notified: string[] = [];
  for (const prUrl of prUrls) {
    if (countNew(prUrl) === 0) {
      continue;
    }
    // The session can have resolved threads that are still unresolved in the cache.
    try {
      await (deps.refreshPrStatus ?? refreshPrStatus)(db, prUrl);
    } catch (err) {
      warn(`Could not refresh ${prUrl} after the session: ${(err as Error).message}`);
    }
    const count = countNew(prUrl);
    const status = getPrStatusByUrl(db, prUrl)?.status;
    if (count === 0 || !status || isDraftPreparationSession(db, status)) {
      continue;
    }

    upsertInboxItem(db, {
      projectId: getProjectIdForPrStatus(db, status),
      kind: 'shepherd_bot',
      dedupeKey: getPrDecisionsDedupeKey(prUrl),
      prUrl,
      prNumber: status.pr_number,
      repo: `${status.owner}/${status.repo}`,
      prTitle: status.title,
      actor: 'tim',
      summary: `A PR fix session for #${status.pr_number} left ${count} review ${count === 1 ? 'item that needs' : 'items that need'} your decision.`,
    });
    notified.push(prUrl);
  }
  return notified;
}
