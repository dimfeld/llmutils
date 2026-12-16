import type { Database } from 'bun:sqlite';

import type { BoardflowInboxItem, BoardflowInboxReason } from '../../common/boardflow/api.js';
import { describeBoardflowEventDetail } from '../../common/boardflow/inbox_detail.js';
import {
  boardflowPullRequestLabel,
  parseBoardflowReviewRequest,
} from '../../common/boardflow/review_request.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Local copy of the Boardflow inbox of the user. All of it is local-only (no sync), because
 * each node polls Boardflow itself.
 *
 * - `boardflow_inbox_thread`: one row for each Boardflow thread that has inbox items. Items
 *   without a thread (project updates) get a row of their own, with the key `item:<id>`. Review
 *   requests also have no thread. They get one row for each pull request (`pr:<repo>#<n>`). The
 *   row also holds the result of the background preparation (summary, question, draft reply).
 * - `boardflow_inbox_item`: one row for each Boardflow inbox item.
 *
 * Boardflow is the source of truth for the acknowledged state. A thread is in the tim inbox
 * while it has at least one item that is not acknowledged.
 */

export type BoardflowInboxThreadKind = 'conversation' | 'issue' | 'update';
export type BoardflowInboxPrepStatus = 'none' | 'pending' | 'running' | 'ready' | 'failed';

export interface BoardflowInboxThreadRow {
  id: number;
  project_id: number;
  thread_key: string;
  thread_id: string | null;
  title: string;
  url: string;
  category: string | null;
  issue_identifier: string | null;
  issue_status: string | null;
  board_project_name: string | null;
  /** The pull request of a review request: `owner/repo` in lowercase. */
  pr_repository: string | null;
  pr_number: number | null;
  pr_github_url: string | null;
  kind: BoardflowInboxThreadKind;
  prep_status: BoardflowInboxPrepStatus;
  prep_pid: number | null;
  prep_started_at: string | null;
  prep_heartbeat_at: string | null;
  /** The highest local item ID that the running preparation covers. */
  prep_item_id: number | null;
  /** The highest local item ID that the last finished preparation covered. */
  prepared_item_id: number | null;
  prep_error: string | null;
  summary: string | null;
  question: string | null;
  draft_reply: string | null;
  context_notes: string | null;
  needs_reply: number | null;
  chat_id: string | null;
  reply_sent_at: string | null;
  reply_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface BoardflowInboxItemRow {
  id: number;
  project_id: number;
  thread_row_id: number;
  board_item_id: string;
  reason: BoardflowInboxReason;
  event_type: string | null;
  actor_label: string | null;
  message_id: string | null;
  excerpt: string | null;
  /**
   * The full text of the message of the item. The excerpt is cut, so the poller fetches the
   * message from the thread. NULL until it is fetched.
   */
  message_body: string | null;
  /** A readable detail of the event, such as "In progress → In review". */
  detail: string | null;
  url: string;
  board_created_at: string;
  board_read_at: string | null;
  /** When the user saw the item in the tim inbox. Unseen items show a dot on the Inbox tab. */
  seen_at: string | null;
  acknowledged_at: string | null;
  created_at: string;
}

/** Reasons that ask the user to take part in a conversation. */
const CONVERSATION_REASONS: ReadonlySet<string> = new Set(['mention', 'subscribed_reply']);

/**
 * The kind of a thread, from the reasons of its open items:
 * - `conversation`: a mention or a reply. The background preparation drafts a reply.
 * - `issue`: an assignment or a status change of an issue. The triage bot handles issues.
 * - `update`: everything else, such as project updates.
 */
export function classifyBoardflowInboxThread(
  reasons: readonly string[],
  isIssue: boolean
): BoardflowInboxThreadKind {
  if (reasons.some((reason) => CONVERSATION_REASONS.has(reason))) {
    return 'conversation';
  }
  if (isIssue) {
    return 'issue';
  }
  // An assignment of a thread that is not an issue is still a request to take part.
  if (reasons.includes('assignment')) {
    return 'conversation';
  }
  return 'update';
}

export function boardflowInboxThreadKey(
  item: Pick<BoardflowInboxItem, 'id' | 'thread' | 'event'>
): string {
  if (item.thread) {
    return item.thread.id;
  }
  const pr = parseBoardflowReviewRequest(item.event);
  return pr ? `pr:${boardflowPullRequestLabel(pr)}` : `item:${item.id}`;
}

export interface SyncBoardflowInboxResult {
  /** Items that tim did not have before. */
  newItems: number;
  /** Items that are now acknowledged because Boardflow no longer lists them as open. */
  acknowledgedItems: number;
  /** True when anything that the UI shows changed. */
  changed: boolean;
}

/**
 * Store the open inbox items that Boardflow returned. When `complete` is true, the list has
 * all open items, so local items that are not in it are marked as acknowledged (the user
 * handled them somewhere else). Items from the user are skipped except assignments.
 */
export function syncBoardflowInboxItems(
  db: Database,
  projectId: number,
  items: readonly BoardflowInboxItem[],
  options: { complete: boolean; selfPersonId?: string | null }
): SyncBoardflowInboxResult {
  return db
    .transaction((): SyncBoardflowInboxResult => {
      let newItems = 0;
      let changed = false;
      const touchedThreads = new Set<number>();
      const openIds = new Set<string>();

      const upsertThread = db.prepare(`
        INSERT INTO boardflow_inbox_thread (
          project_id, thread_key, thread_id, title, url, category, issue_identifier,
          issue_status, board_project_name, pr_repository, pr_number, pr_github_url, kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'update')
        ON CONFLICT(project_id, thread_key) DO UPDATE SET
          title = excluded.title,
          url = excluded.url,
          category = excluded.category,
          issue_identifier = excluded.issue_identifier,
          issue_status = excluded.issue_status,
          board_project_name = excluded.board_project_name,
          pr_repository = excluded.pr_repository,
          pr_number = excluded.pr_number,
          pr_github_url = excluded.pr_github_url
        RETURNING id
      `);
      const findItem = db.prepare(
        `SELECT id, thread_row_id, acknowledged_at, board_read_at, detail, actor_label
         FROM boardflow_inbox_item WHERE project_id = ? AND board_item_id = ?`
      );
      const insertItem = db.prepare(`
        INSERT INTO boardflow_inbox_item (
          project_id, thread_row_id, board_item_id, reason, event_type, actor_label,
          message_id, excerpt, detail, url, board_created_at, board_read_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of items) {
        if (
          options.selfPersonId &&
          item.event.actor.person?.id === options.selfPersonId &&
          item.reason !== 'assignment'
        ) {
          continue;
        }
        openIds.add(item.id);
        const pr = item.thread ? null : parseBoardflowReviewRequest(item.event);
        // The URL of a review request is the review page of the pull request in Boardflow.
        const threadUrl = pr ? item.url : (item.thread?.url ?? item.project?.url ?? item.url);
        const title = pr
          ? (pr.title ?? boardflowPullRequestLabel(pr))
          : (item.thread?.title ?? item.project?.name ?? 'Boardflow update');
        // Boardflow records review requests as the GitHub automation. Show who asked.
        const actorLabel =
          pr?.requestedBy ?? (item.event.actor.label || item.event.actor.display_name);
        const threadRow = upsertThread.get(
          projectId,
          boardflowInboxThreadKey(item),
          item.thread?.id ?? null,
          title,
          threadUrl,
          item.thread?.category ?? null,
          item.thread?.issue?.identifier ?? null,
          item.thread?.issue?.status ?? null,
          item.project?.name ?? null,
          pr?.repository ?? null,
          pr?.number ?? null,
          pr?.githubUrl ?? null
        ) as { id: number };

        const detail = describeBoardflowEventDetail(item.event.type, item.event.payload);
        const existing = findItem.get(projectId, item.id) as {
          id: number;
          thread_row_id: number;
          acknowledged_at: string | null;
          board_read_at: string | null;
          detail: string | null;
          actor_label: string | null;
        } | null;
        if (
          existing &&
          pr &&
          (existing.thread_row_id !== threadRow.id || existing.actor_label !== actorLabel)
        ) {
          // Review requests that tim stored before it read the pull request from the event.
          db.prepare(
            'UPDATE boardflow_inbox_item SET thread_row_id = ?, actor_label = ? WHERE id = ?'
          ).run(threadRow.id, actorLabel, existing.id);
          changed = true;
          touchedThreads.add(threadRow.id);
        }
        if (!existing) {
          insertItem.run(
            projectId,
            threadRow.id,
            item.id,
            item.reason,
            item.event.type,
            actorLabel,
            item.event.message_id,
            item.excerpt,
            detail,
            item.url,
            item.created_at,
            item.read_at
          );
          newItems += 1;
          changed = true;
          touchedThreads.add(threadRow.id);
        } else if (existing.acknowledged_at !== null) {
          // Boardflow lists the item as open again, for example after an undo.
          db.prepare(
            'UPDATE boardflow_inbox_item SET acknowledged_at = NULL, board_read_at = ? WHERE id = ?'
          ).run(item.read_at, existing.id);
          changed = true;
          touchedThreads.add(threadRow.id);
        } else if (existing.board_read_at !== item.read_at || existing.detail !== detail) {
          // Items that tim stored before it kept details get them on the next poll.
          db.prepare(
            'UPDATE boardflow_inbox_item SET board_read_at = ?, detail = ? WHERE id = ?'
          ).run(item.read_at, detail, existing.id);
          if (existing.detail !== detail) {
            changed = true;
          }
        }
      }

      let acknowledgedItems = 0;
      const open = db
        .prepare(
          `SELECT id, board_item_id, thread_row_id FROM boardflow_inbox_item
           WHERE project_id = ? AND acknowledged_at IS NULL
             AND ?`
        )
        .all(projectId, options.complete) as Array<{
        id: number;
        board_item_id: string;
        thread_row_id: number;
      }>;
      const acknowledge = db.prepare(
        `UPDATE boardflow_inbox_item SET acknowledged_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
      );
      for (const row of open) {
        if (!openIds.has(row.board_item_id)) {
          acknowledge.run(row.id);
          acknowledgedItems += 1;
          touchedThreads.add(row.thread_row_id);
        }
      }
      if (acknowledgedItems > 0) {
        changed = true;
      }

      for (const threadRowId of touchedThreads) {
        updateThreadKind(db, threadRowId);
      }

      return { newItems, acknowledgedItems, changed };
    })
    .immediate();
}

function updateThreadKind(db: Database, threadRowId: number): void {
  const thread = getBoardflowInboxThread(db, threadRowId);
  if (!thread) {
    return;
  }
  const reasons = (
    db
      .prepare(
        'SELECT DISTINCT reason FROM boardflow_inbox_item WHERE thread_row_id = ? AND acknowledged_at IS NULL'
      )
      .all(threadRowId) as Array<{ reason: string }>
  ).map((row) => row.reason);
  if (reasons.length === 0) {
    return;
  }
  const kind = classifyBoardflowInboxThread(reasons, thread.issue_identifier !== null);
  if (kind !== thread.kind) {
    db.prepare(
      `UPDATE boardflow_inbox_thread SET kind = ?, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
    ).run(kind, threadRowId);
  }
}

export function getBoardflowInboxThread(
  db: Database,
  threadRowId: number
): BoardflowInboxThreadRow | null {
  return (
    (db.prepare('SELECT * FROM boardflow_inbox_thread WHERE id = ?').get(threadRowId) as
      | BoardflowInboxThreadRow
      | undefined) ?? null
  );
}

export function listBoardflowInboxItemsForThread(
  db: Database,
  threadRowId: number,
  options: { openOnly?: boolean } = {}
): BoardflowInboxItemRow[] {
  return db
    .prepare(
      `SELECT * FROM boardflow_inbox_item WHERE thread_row_id = ?
       ${options.openOnly ? 'AND acknowledged_at IS NULL' : ''}
       ORDER BY board_created_at, id`
    )
    .all(threadRowId) as BoardflowInboxItemRow[];
}

export interface BoardflowInboxItemNeedingBody {
  id: number;
  message_id: string;
  thread_id: string;
  excerpt: string | null;
}

/** Open items that have a message whose full text is not stored yet, oldest first. */
export function listBoardflowInboxItemsNeedingMessageBody(
  db: Database,
  projectId: number
): BoardflowInboxItemNeedingBody[] {
  return db
    .prepare(
      `SELECT i.id, i.message_id, t.thread_id, i.excerpt
       FROM boardflow_inbox_item i
       JOIN boardflow_inbox_thread t ON t.id = i.thread_row_id
       WHERE i.project_id = ? AND i.acknowledged_at IS NULL
         AND i.message_id IS NOT NULL AND i.message_body IS NULL AND t.thread_id IS NOT NULL
       ORDER BY i.board_created_at, i.id`
    )
    .all(projectId) as BoardflowInboxItemNeedingBody[];
}

/** Store the full message text of inbox items. */
export function setBoardflowInboxItemMessageBodies(
  db: Database,
  bodies: ReadonlyArray<{ itemId: number; body: string }>
): void {
  if (bodies.length === 0) {
    return;
  }
  db.transaction((): void => {
    const update = db.prepare('UPDATE boardflow_inbox_item SET message_body = ? WHERE id = ?');
    for (const { itemId, body } of bodies) {
      update.run(body, itemId);
    }
  }).immediate();
}

export interface BoardflowInboxThreadWithItems {
  thread: BoardflowInboxThreadRow;
  /** The open (not acknowledged) items, oldest first. */
  items: BoardflowInboxItemRow[];
  /** The time of the newest open item. */
  lastEventAt: string;
}

/** The threads that have open items, newest activity first. */
export function listOpenBoardflowInboxThreads(
  db: Database,
  projectId: number
): BoardflowInboxThreadWithItems[] {
  const threads = db
    .prepare(
      `SELECT t.*, MAX(i.board_created_at) AS last_event_at
       FROM boardflow_inbox_thread t
       JOIN boardflow_inbox_item i ON i.thread_row_id = t.id AND i.acknowledged_at IS NULL
       WHERE t.project_id = ?
       GROUP BY t.id
       ORDER BY last_event_at DESC, t.id DESC`
    )
    .all(projectId) as Array<BoardflowInboxThreadRow & { last_event_at: string }>;
  return threads.map(({ last_event_at: lastEventAt, ...thread }) => ({
    thread,
    items: listBoardflowInboxItemsForThread(db, thread.id, { openOnly: true }),
    lastEventAt,
  }));
}

/** Open items that the user did not see yet. All projects when `projectId` is omitted. */
export function countUnseenBoardflowInboxItems(db: Database, projectId?: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM boardflow_inbox_item
       WHERE acknowledged_at IS NULL AND seen_at IS NULL
       ${projectId === undefined ? '' : 'AND project_id = ?'}`
    )
    .get(...(projectId === undefined ? [] : [projectId])) as { count: number };
  return row.count;
}

/** Mark all open items of the project as seen. Returns the number of changed items. */
export function markBoardflowInboxItemsSeen(db: Database, projectId: number): number {
  return db
    .prepare(
      `UPDATE boardflow_inbox_item SET seen_at = ${SQL_NOW_ISO_UTC}
       WHERE project_id = ? AND seen_at IS NULL AND acknowledged_at IS NULL`
    )
    .run(projectId).changes;
}

/** Mark the open items of a thread as acknowledged. Returns their Boardflow IDs. */
export function markBoardflowInboxThreadAcknowledged(
  db: Database,
  threadRowId: number,
  boardItemIds?: readonly string[]
): string[] {
  return db
    .transaction((): string[] => {
      const open = listBoardflowInboxItemsForThread(db, threadRowId, { openOnly: true }).filter(
        (item) => !boardItemIds || boardItemIds.includes(item.board_item_id)
      );
      const update = db.prepare(
        `UPDATE boardflow_inbox_item SET acknowledged_at = ${SQL_NOW_ISO_UTC}, seen_at = COALESCE(seen_at, ${SQL_NOW_ISO_UTC}) WHERE id = ?`
      );
      for (const item of open) {
        update.run(item.id);
      }
      return open.map((item) => item.board_item_id);
    })
    .immediate();
}

// ---------------------------------------------------------------------------
// Background preparation

/**
 * SQL condition: the thread (`boardflow_inbox_thread`) has an open item with a message. Only
 * such threads need the agent. Items such as status changes or assignments have no message.
 */
const OPEN_MESSAGE_ITEM_EXISTS = `EXISTS (
  SELECT 1 FROM boardflow_inbox_item mi
  WHERE mi.thread_row_id = boardflow_inbox_thread.id
    AND mi.acknowledged_at IS NULL
    AND mi.message_id IS NOT NULL
)`;

/**
 * Queue a preparation for each conversation thread that has open message items that the last
 * preparation did not cover. Items without a message, such as status changes or assignments,
 * do not start a preparation. Returns the number of queued threads.
 */
export function queueBoardflowInboxPreparations(db: Database, projectId: number): number {
  return db
    .prepare(
      `UPDATE boardflow_inbox_thread SET prep_status = 'pending', updated_at = ${SQL_NOW_ISO_UTC}
       WHERE project_id = ?
         AND kind = 'conversation'
         AND thread_id IS NOT NULL
         AND prep_status IN ('none', 'ready', 'failed')
         AND EXISTS (
           SELECT 1 FROM boardflow_inbox_item i
           WHERE i.thread_row_id = boardflow_inbox_thread.id
             AND i.acknowledged_at IS NULL
             AND i.message_id IS NOT NULL
             AND i.id > COALESCE(boardflow_inbox_thread.prepared_item_id, 0)
         )`
    )
    .run(projectId).changes;
}

/**
 * Ask for a preparation of one thread, for example from the UI. False when it is running or
 * when the thread has no open message items (nothing for the agent to answer).
 */
export function requestBoardflowInboxPreparation(db: Database, threadRowId: number): boolean {
  return (
    db
      .prepare(
        `UPDATE boardflow_inbox_thread SET prep_status = 'pending', prep_error = NULL,
           updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND thread_id IS NOT NULL AND prep_status != 'running'
           AND ${OPEN_MESSAGE_ITEM_EXISTS}`
      )
      .run(threadRowId).changes > 0
  );
}

export function listRunningBoardflowInboxPreparations(db: Database): BoardflowInboxThreadRow[] {
  return db
    .prepare(`SELECT * FROM boardflow_inbox_thread WHERE prep_status = 'running'`)
    .all() as BoardflowInboxThreadRow[];
}

/**
 * Mark the oldest pending thread of the project as running and return it. Returns null when
 * nothing is pending or a preparation already runs for the project.
 */
export function claimNextBoardflowInboxPreparation(
  db: Database,
  projectId: number
): BoardflowInboxThreadRow | null {
  return db
    .transaction((): BoardflowInboxThreadRow | null => {
      const running = db
        .prepare(
          `SELECT 1 FROM boardflow_inbox_thread WHERE project_id = ? AND prep_status = 'running' LIMIT 1`
        )
        .get(projectId);
      if (running) {
        return null;
      }
      // Threads whose open items have no message, such as a status change, do not need an
      // agent. This also covers messages that were acknowledged while the thread was pending.
      db.prepare(
        `UPDATE boardflow_inbox_thread SET prep_status = 'none'
         WHERE project_id = ? AND prep_status = 'pending' AND NOT ${OPEN_MESSAGE_ITEM_EXISTS}`
      ).run(projectId);
      const next = db
        .prepare(
          `SELECT t.id, MAX(i.id) AS max_item_id FROM boardflow_inbox_thread t
           JOIN boardflow_inbox_item i ON i.thread_row_id = t.id AND i.acknowledged_at IS NULL
           WHERE t.project_id = ? AND t.prep_status = 'pending'
           GROUP BY t.id
           ORDER BY MAX(i.board_created_at), t.id
           LIMIT 1`
        )
        .get(projectId) as { id: number; max_item_id: number } | null;
      if (!next) {
        // Pending threads without open items do not need a preparation any more.
        db.prepare(
          `UPDATE boardflow_inbox_thread SET prep_status = 'none'
           WHERE project_id = ? AND prep_status = 'pending'`
        ).run(projectId);
        return null;
      }
      db.prepare(
        `UPDATE boardflow_inbox_thread SET prep_status = 'running', prep_pid = NULL,
           prep_started_at = ${SQL_NOW_ISO_UTC}, prep_heartbeat_at = ${SQL_NOW_ISO_UTC},
           prep_item_id = ?, prep_error = NULL, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ?`
      ).run(next.max_item_id, next.id);
      return getBoardflowInboxThread(db, next.id);
    })
    .immediate();
}

export function heartbeatBoardflowInboxPreparation(
  db: Database,
  threadRowId: number,
  pid?: number
): void {
  db.prepare(
    `UPDATE boardflow_inbox_thread
     SET prep_heartbeat_at = ${SQL_NOW_ISO_UTC}, prep_pid = COALESCE(?, prep_pid)
     WHERE id = ? AND prep_status = 'running'`
  ).run(pid ?? null, threadRowId);
}

export interface BoardflowInboxPreparationResult {
  summary: string;
  question: string | null;
  draftReply: string | null;
  contextNotes: string | null;
  needsReply: boolean;
}

/** Store the result of a preparation. Returns false when the preparation is not running. */
export function completeBoardflowInboxPreparation(
  db: Database,
  threadRowId: number,
  result: BoardflowInboxPreparationResult
): boolean {
  return (
    db
      .prepare(
        `UPDATE boardflow_inbox_thread SET prep_status = 'ready', prep_pid = NULL,
           prepared_item_id = prep_item_id, prep_error = NULL,
           summary = ?, question = ?, draft_reply = ?, context_notes = ?, needs_reply = ?,
           updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND prep_status = 'running'`
      )
      .run(
        result.summary,
        result.question,
        result.draftReply,
        result.contextNotes,
        result.needsReply ? 1 : 0,
        threadRowId
      ).changes > 0
  );
}

/**
 * Record a failed preparation. The items that it covered count as prepared, so the runner
 * does not try again until new items arrive or the user asks.
 */
export function failBoardflowInboxPreparation(
  db: Database,
  threadRowId: number,
  error: string
): boolean {
  return (
    db
      .prepare(
        `UPDATE boardflow_inbox_thread SET prep_status = 'failed', prep_pid = NULL,
           prepared_item_id = prep_item_id, prep_error = ?, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND prep_status = 'running'`
      )
      .run(error, threadRowId).changes > 0
  );
}

export function setBoardflowInboxThreadChatId(
  db: Database,
  threadRowId: number,
  chatId: string
): void {
  db.prepare(
    `UPDATE boardflow_inbox_thread SET chat_id = ?, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
  ).run(chatId, threadRowId);
}

export function recordBoardflowInboxReply(
  db: Database,
  threadRowId: number,
  replyUrl: string
): void {
  db.prepare(
    `UPDATE boardflow_inbox_thread SET reply_sent_at = ${SQL_NOW_ISO_UTC}, reply_url = ?,
       updated_at = ${SQL_NOW_ISO_UTC}
     WHERE id = ?`
  ).run(replyUrl, threadRowId);
}

/** Stop tracking a running preparation, for example because the thread was handled. */
export function cancelBoardflowInboxPreparation(db: Database, threadRowId: number): boolean {
  return (
    db
      .prepare(
        `UPDATE boardflow_inbox_thread SET prep_status = 'none', prep_pid = NULL,
           prepared_item_id = prep_item_id, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND prep_status IN ('running', 'pending')`
      )
      .run(threadRowId).changes > 0
  );
}

/** Open items of the thread that have a message. Only these need the agent. */
export function countOpenBoardflowInboxMessageItems(db: Database, threadRowId: number): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM boardflow_inbox_item
         WHERE thread_row_id = ? AND acknowledged_at IS NULL AND message_id IS NOT NULL`
      )
      .get(threadRowId) as { count: number }
  ).count;
}

/**
 * Threads whose preparation is ready, that have an open direct mention and need a reply, and
 * that have no chat yet. The runner starts a chat for them when the setting is on.
 */
export function listBoardflowInboxThreadsNeedingChat(
  db: Database,
  projectId: number
): BoardflowInboxThreadRow[] {
  return db
    .prepare(
      `SELECT * FROM boardflow_inbox_thread t
       WHERE t.project_id = ? AND t.prep_status = 'ready' AND t.chat_id IS NULL
         AND t.needs_reply = 1 AND t.reply_sent_at IS NULL
         AND EXISTS (
           SELECT 1 FROM boardflow_inbox_item i
           WHERE i.thread_row_id = t.id AND i.acknowledged_at IS NULL AND i.reason = 'mention'
         )
       ORDER BY t.id`
    )
    .all(projectId) as BoardflowInboxThreadRow[];
}
