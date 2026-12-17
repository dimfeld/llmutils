import type { Database } from 'bun:sqlite';

import { isAiResponseBody } from '../../common/github/comment_markers.js';
import { canonicalizePrUrl } from '../../common/github/identifier_urls.js';
import type {
  PrReviewThreadCommentRow,
  PrReviewThreadDetail,
  PrStatusDetail,
} from './pr_status.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

export const PR_FIX_OUTCOMES = ['fixed', 'declined', 'needs_decision', 'duplicate'] as const;

export type PrFixOutcome = (typeof PR_FIX_OUTCOMES)[number];

interface PrFixItemRow {
  id: number;
  pr_url: string;
  job_id: number | null;
  outcome: PrFixOutcome;
  source_key: string;
  item_number: number;
  source_updated_at: string | null;
  thread_id: string | null;
  fix_branch: string;
  author: string | null;
  path: string | null;
  line: number | null;
  title: string;
  original_text: string | null;
  action: string | null;
  behavior_change: number;
  options: string | null;
  recommendation: string | null;
  context: string | null;
  duplicate_of: string | null;
  created_at: string;
  updated_at: string;
}

/** One piece of review feedback that a `tim pr fix` session handled. */
export interface PrFixItem extends Omit<PrFixItemRow, 'behavior_change' | 'options'> {
  behavior_change: boolean;
  options: string[];
}

export interface PrFixItemInput {
  sourceKey: string;
  itemNumber: number;
  outcome: PrFixOutcome;
  title: string;
  fixBranch: string;
  jobId: number | null;
  sourceUpdatedAt: string | null;
  author: string | null;
  path: string | null;
  line: number | null;
  originalText: string | null;
  action: string | null;
  behaviorChange: boolean;
  options: string[];
  recommendation: string | null;
  context: string | null;
  /** The item reference of the first item, only for the outcome `duplicate`. */
  duplicateOf: string | null;
}

// ---------------------------------------------------------------------------
// Keys

export type PrFixSource =
  | { kind: 'thread'; threadId: string }
  | { kind: 'comment'; databaseId: number }
  | { kind: 'review'; author: string; submittedAt: string };

export function formatPrFixSourceKey(source: PrFixSource): string {
  switch (source.kind) {
    case 'thread':
      return `thread:${source.threadId}`;
    case 'comment':
      return `comment:${source.databaseId}`;
    case 'review':
      return `review:${source.author}:${source.submittedAt}`;
    default: {
      const unknownSource: never = source;
      throw new Error(`Unknown PR fix source: ${JSON.stringify(unknownSource)}`);
    }
  }
}

/** Parse a source key. Returns null when the key does not have a known form. */
export function parsePrFixSourceKey(key: string): PrFixSource | null {
  const thread = /^thread:(\S+)$/.exec(key);
  if (thread) {
    return { kind: 'thread', threadId: thread[1] };
  }
  const comment = /^comment:(\d+)$/.exec(key);
  if (comment) {
    return { kind: 'comment', databaseId: Number(comment[1]) };
  }
  // A GitHub login has no colon, but the time has.
  const review = /^review:([^:\s]+):(\S+)$/.exec(key);
  if (review) {
    return { kind: 'review', author: review[1], submittedAt: review[2] };
  }
  return null;
}

/** The text that identifies one item of a PR, as used in `duplicate_of`. */
export function formatPrFixItemRef(sourceKey: string, itemNumber: number): string {
  return `${sourceKey}#${itemNumber}`;
}

function itemRef(item: Pick<PrFixItem, 'source_key' | 'item_number'>): string {
  return formatPrFixItemRef(item.source_key, item.item_number);
}

// ---------------------------------------------------------------------------
// Reads

function toPrFixItem(row: PrFixItemRow): PrFixItem {
  return {
    ...row,
    behavior_change: row.behavior_change !== 0,
    options: row.options ? (JSON.parse(row.options) as string[]) : [],
  };
}

/** All recorded items of a PR, in the order in which they were recorded. */
export function listPrFixItems(db: Database, prUrl: string): PrFixItem[] {
  const rows = db
    .prepare('SELECT * FROM pr_fix_item WHERE pr_url = ? ORDER BY id')
    .all(canonicalizePrUrl(prUrl)) as PrFixItemRow[];
  return rows.map(toPrFixItem);
}

// An item with a thread is open while the stored thread is not resolved. An item without a
// thread is open until a later record gives it a final outcome.
const UNRESOLVED_ITEMS_SQL = `
  SELECT item.*
  FROM pr_fix_item item
  LEFT JOIN pr_status status ON status.pr_url = item.pr_url
  LEFT JOIN pr_review_thread thread
    ON thread.pr_status_id = status.id AND thread.thread_id = item.thread_id
  WHERE item.outcome = ?
    AND (item.thread_id IS NULL OR thread.is_resolved = 0)
`;

/** The open decisions in the review feedback of one PR. */
export function listOpenPrDecisions(db: Database, prUrl: string): PrFixItem[] {
  const rows = db
    .prepare(`${UNRESOLVED_ITEMS_SQL} AND item.pr_url = ? ORDER BY item.id`)
    .all('needs_decision', canonicalizePrUrl(prUrl)) as PrFixItemRow[];
  return rows.map(toPrFixItem);
}

export interface PrFixDecision {
  item: PrFixItem;
  /** The unresolved sources that report the same issue. They are always on the same PR. */
  duplicates: PrFixItem[];
}

/** The open decisions in the review feedback of all PRs of a repository, with their duplicates. */
export function listOpenRepoDecisions(
  db: Database,
  repo: { owner: string; repo: string }
): PrFixDecision[] {
  const list = (outcome: PrFixOutcome): PrFixItem[] =>
    (
      db
        .prepare(
          `${UNRESOLVED_ITEMS_SQL} AND status.owner = ? AND status.repo = ? ORDER BY item.id`
        )
        .all(outcome, repo.owner, repo.repo) as PrFixItemRow[]
    ).map(toPrFixItem);

  const decisions = list('needs_decision');
  if (decisions.length === 0) {
    return [];
  }
  const duplicates = list('duplicate');
  return decisions.map((item) => ({
    item,
    duplicates: duplicates.filter(
      (duplicate) => duplicate.pr_url === item.pr_url && duplicate.duplicate_of === itemRef(item)
    ),
  }));
}

function isLater(time: string | null, reference: string | null): boolean {
  if (!time) {
    return false;
  }
  return !reference || Date.parse(time) > Date.parse(reference);
}

function latestTime(times: ReadonlyArray<string | null>): string | null {
  return times.reduce<string | null>(
    (latest, time) => (isLater(time, latest) ? time : latest),
    null
  );
}

/** The comments of a thread after the given time, without the replies of agents. */
export function getNewPrFixThreadComments(
  thread: PrReviewThreadDetail,
  recordedAt: string | null
): PrReviewThreadCommentRow[] {
  return thread.comments.filter(
    (comment) => isLater(comment.created_at, recordedAt) && !isAiResponseBody(comment.body)
  );
}

export interface PrFixThreadState {
  threadId: string;
  /** The thread waits for a decision of the user, so an unattended session must not handle it. */
  held: boolean;
  /**
   * The time of the latest comment after the items of the thread were recorded, without the
   * replies of agents. Null when there is none, or when the thread has no recorded items.
   */
  newCommentAt: string | null;
}

/** The state of each unresolved review thread of a PR. The detail must include review threads. */
export function getUnresolvedPrFixThreadStates(
  db: Database,
  detail: Pick<PrStatusDetail, 'status' | 'reviewThreads'>
): PrFixThreadState[] {
  const unresolved = (detail.reviewThreads ?? []).filter((thread) => !thread.thread.is_resolved);
  if (unresolved.length === 0) {
    return [];
  }

  const items = listPrFixItems(db, detail.status.pr_url);
  const openRefs = new Set(listOpenPrDecisions(db, detail.status.pr_url).map(itemRef));
  return unresolved.map((thread) => getThreadState(thread, items, openRefs));
}

function getThreadState(
  thread: PrReviewThreadDetail,
  items: readonly PrFixItem[],
  openRefs: ReadonlySet<string>
): PrFixThreadState {
  const threadId = thread.thread.thread_id;
  const sourceKey = formatPrFixSourceKey({ kind: 'thread', threadId });
  const records = items.filter((item) => item.source_key === sourceKey);
  if (records.length === 0) {
    return { threadId, held: false, newCommentAt: null };
  }

  const recordedAt = latestTime(records.map((item) => item.source_updated_at));
  const newCommentAt = latestTime(
    getNewPrFixThreadComments(thread, recordedAt).map((comment) => comment.created_at)
  );
  const waitsForDecision = records.some(
    (item) =>
      openRefs.has(itemRef(item)) || (item.duplicate_of !== null && openRefs.has(item.duplicate_of))
  );
  return { threadId, held: waitsForDecision && newCommentAt === null, newCommentAt };
}

/** The IDs of the unresolved threads that an unattended session must not handle again. */
export function getHeldThreadIds(
  db: Database,
  detail: Pick<PrStatusDetail, 'status' | 'reviewThreads'>
): Set<string> {
  return new Set(
    getUnresolvedPrFixThreadStates(db, detail)
      .filter((state) => state.held)
      .map((state) => state.threadId)
  );
}

export interface RecordedPrFeedback {
  /** The time of the last change of the source that the session saw. */
  sourceUpdatedAt: string | null;
  hasOpenDecision: boolean;
}

/** The recorded sources of a PR that are not review threads, keyed by source key. */
export function getRecordedPrFeedback(
  db: Database,
  prUrl: string
): Map<string, RecordedPrFeedback> {
  const openRefs = new Set(listOpenPrDecisions(db, prUrl).map(itemRef));
  const result = new Map<string, RecordedPrFeedback>();
  for (const item of listPrFixItems(db, prUrl)) {
    if (item.thread_id !== null) {
      continue;
    }
    const previous = result.get(item.source_key);
    result.set(item.source_key, {
      sourceUpdatedAt: latestTime([previous?.sourceUpdatedAt ?? null, item.source_updated_at]),
      hasOpenDecision: previous?.hasOpenDecision === true || openRefs.has(itemRef(item)),
    });
  }
  return result;
}

/** True when the source has records and did not change after them. */
export function isPrFeedbackHandled(
  recorded: RecordedPrFeedback | undefined,
  updatedAt: string | null
): recorded is RecordedPrFeedback {
  return recorded !== undefined && !isLater(updatedAt, recorded.sourceUpdatedAt);
}

// ---------------------------------------------------------------------------
// Writes

/**
 * Store items of a PR in one transaction. By default, the items of a source replace all earlier
 * items of that source. With `updateItems`, they replace only the items with the same number.
 */
export function storePrFixItems(
  db: Database,
  prUrl: string,
  items: readonly PrFixItemInput[],
  options: { updateItems?: boolean } = {}
): void {
  const canonicalPrUrl = canonicalizePrUrl(prUrl);
  db.transaction((): void => {
    if (!options.updateItems) {
      const remove = db.prepare('DELETE FROM pr_fix_item WHERE pr_url = ? AND source_key = ?');
      for (const sourceKey of new Set(items.map((item) => item.sourceKey))) {
        remove.run(canonicalPrUrl, sourceKey);
      }
    }

    const insert = db.prepare(`
      INSERT INTO pr_fix_item (
        pr_url, source_key, item_number, job_id, outcome, source_updated_at, thread_id,
        fix_branch, author, path, line, title, original_text, action, behavior_change, options,
        recommendation, context, duplicate_of
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pr_url, source_key, item_number) DO UPDATE SET
        job_id = excluded.job_id,
        outcome = excluded.outcome,
        source_updated_at = excluded.source_updated_at,
        fix_branch = excluded.fix_branch,
        author = excluded.author,
        path = excluded.path,
        line = excluded.line,
        title = excluded.title,
        original_text = excluded.original_text,
        action = excluded.action,
        behavior_change = excluded.behavior_change,
        options = excluded.options,
        recommendation = excluded.recommendation,
        context = excluded.context,
        duplicate_of = excluded.duplicate_of,
        updated_at = ${SQL_NOW_ISO_UTC}
    `);
    for (const item of items) {
      const source = parsePrFixSourceKey(item.sourceKey);
      insert.run(
        canonicalPrUrl,
        item.sourceKey,
        item.itemNumber,
        item.jobId,
        item.outcome,
        item.sourceUpdatedAt,
        source?.kind === 'thread' ? source.threadId : null,
        item.fixBranch,
        item.author,
        item.path,
        item.line,
        item.title,
        item.originalText,
        item.action,
        item.behaviorChange ? 1 : 0,
        item.options.length > 0 ? JSON.stringify(item.options) : null,
        item.recommendation,
        item.context,
        item.duplicateOf
      );
    }
  }).immediate();
}
