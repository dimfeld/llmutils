import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getGitHubUsername } from '$common/github/user.js';
import {
  acknowledgeBoardflowInboxItems as acknowledgeItems,
  getBoardflowInboxPullRequest,
  getBoardflowLinkedPlans,
  getBoardflowPullRequestDetails,
  listBoardflowReplyTargets,
  type BoardflowInboxPullRequest,
  type BoardflowLinkedPlan,
  type BoardflowPullRequestDetails,
  reopenBoardflowItems,
  resolveBoardflowInboxTarget,
  sendBoardflowInboxReply as sendReply,
  startBoardflowInboxChat as startChat,
} from '$lib/server/boardflow_inbox.js';
import { getServerContext } from '$lib/server/init.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
} from '$lib/server/plans_browser.js';
import { getBoardflowInboxRunner, getSessionManager } from '$lib/server/session_context.js';
import {
  countOpenBoardflowInboxMessageItems,
  countUnseenBoardflowInboxItems,
  countUnseenBoardflowInboxPreparations,
  getBoardflowInboxThread,
  listOpenBoardflowInboxThreads,
  markBoardflowInboxItemsSeen,
  markBoardflowInboxPreparationSeen,
  requestBoardflowInboxPreparation,
  resolveBoardflowInboxPreparation,
  snoozeBoardflowInboxThread,
  type BoardflowInboxPrepStatus,
  type BoardflowInboxThreadKind,
  type BoardflowInboxThreadWithItems,
} from '$tim/db/boardflow_inbox.js';
import { getPlansByProject } from '$tim/db/plan.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';

export interface BoardflowInboxItemView {
  id: number;
  reason: string;
  actorLabel: string | null;
  /** What changed, such as "In progress → In review" for a status change. */
  detail: string | null;
  excerpt: string | null;
  /** The Boardflow message of the item, when the item is about a message. */
  messageId: string | null;
  /** The full text of the message, when tim fetched it. */
  messageBody: string | null;
  url: string;
  createdAt: string;
  unseen: boolean;
}

export interface BoardflowInboxThreadView {
  id: number;
  title: string;
  url: string;
  threadId: string | null;
  /** `review` is a request to review a pull request. */
  kind: BoardflowInboxThreadKind | 'review';
  category: string | null;
  issueIdentifier: string | null;
  issueStatus: string | null;
  boardProjectName: string | null;
  prepStatus: BoardflowInboxPrepStatus;
  prepError: string | null;
  summary: string | null;
  question: string | null;
  draftReply: string | null;
  contextNotes: string | null;
  needsReply: boolean | null;
  /** True when a message arrived after the agent made the results. */
  hasNewerMessages: boolean;
  /** True when a preparation finished or failed, and the user did not look at it yet. */
  prepUnseen: boolean;
  /**
   * True when an open item has a message. Only these threads get an agent preparation. For a
   * thread with only items such as status changes, the preparation fields are empty.
   */
  hasMessages: boolean;
  /** The chat ID of the last chat about the thread, when there is one. */
  chatId: string | null;
  replySentAt: string | null;
  replyUrl: string | null;
  lastEventAt: string;
  unseen: boolean;
  items: BoardflowInboxItemView[];
  /**
   * The message IDs that a reply can answer, newest first. The UI selects the first one by
   * default and sends its choice. Empty when the reply goes to the thread itself.
   */
  replyTargetMessageIds: string[];
  /** The plan of the handling project that links to the thread's issue, when there is one. */
  linkedPlan: BoardflowLinkedPlan | null;
  /**
   * The pull request of a review request. `url` of the thread is then its review page in
   * Boardflow. `href` is its tim page, or null when tim cannot show the PR. `status` is null when
   * tim does not track the PR.
   */
  pullRequest: (BoardflowInboxPullRequest & BoardflowPullRequestDetails) | null;
  /** The thread is hidden until this time. Only set for the threads in `snoozed`. */
  snoozedUntil: string | null;
}

export interface BoardflowInboxResponse {
  /** True when `boardflowInbox` is set and its project exists. */
  configured: boolean;
  /** The project that handles the inbox. */
  handlingProjectId: number | null;
  /** True when the requested view shows the inbox (all projects or the handling project). */
  visible: boolean;
  lastPollAt: string | null;
  lastError: string | null;
  threads: BoardflowInboxThreadView[];
  /** The threads that the user snoozed. They are not in `threads`. */
  snoozed: BoardflowInboxThreadView[];
  unseenCount: number;
}

function toThreadView(
  { thread, items, lastEventAt }: BoardflowInboxThreadWithItems,
  linkedPlans: ReadonlyMap<string, BoardflowLinkedPlan>,
  getPullRequestDetails: (pr: BoardflowInboxPullRequest) => BoardflowPullRequestDetails
) {
  const pullRequest = getBoardflowInboxPullRequest(thread);
  const itemViews: BoardflowInboxItemView[] = items.map((item) => ({
    id: item.id,
    reason: item.reason,
    actorLabel: item.actor_label,
    detail: item.detail,
    excerpt: item.excerpt,
    messageId: item.message_id,
    messageBody: item.message_body,
    url: item.url,
    createdAt: item.board_created_at,
    unseen: item.seen_at === null,
  }));
  // A preparation of earlier messages, which are acknowledged now, does not apply to items
  // without a message, such as a status change.
  const hasMessages = items.some((item) => item.message_id !== null);
  const { status, error, ...results } = resolveBoardflowInboxPreparation(thread, items);
  return {
    id: thread.id,
    title: thread.title,
    url: thread.url,
    threadId: thread.thread_id,
    kind: pullRequest ? 'review' : thread.kind,
    category: thread.category,
    issueIdentifier: thread.issue_identifier,
    issueStatus: thread.issue_status,
    boardProjectName: thread.board_project_name,
    prepStatus: status,
    prepError: error,
    ...results,
    prepUnseen: thread.prep_unseen === 1 && (status === 'ready' || status === 'failed'),
    hasMessages,
    chatId: thread.chat_id,
    replySentAt: thread.reply_sent_at,
    replyUrl: thread.reply_url,
    lastEventAt,
    unseen: itemViews.some((item) => item.unseen),
    items: itemViews,
    replyTargetMessageIds: listBoardflowReplyTargets(items),
    linkedPlan: thread.issue_identifier
      ? (linkedPlans.get(thread.issue_identifier.toUpperCase()) ?? null)
      : null,
    pullRequest: pullRequest ? { ...pullRequest, ...getPullRequestDetails(pullRequest) } : null,
    snoozedUntil: thread.snoozed_until,
  } satisfies BoardflowInboxThreadView;
}

async function getTarget() {
  const { db, config } = await getServerContext();
  return { db, config, target: resolveBoardflowInboxTarget(db, config) };
}

function isVisibleIn(projectId: string, handlingProjectId: number): boolean {
  return projectId === 'all' || Number(projectId) === handlingProjectId;
}

export const getBoardflowInbox = query(
  z.object({ projectId: z.string().regex(/^(\d+|all)$/) }),
  async ({ projectId }): Promise<BoardflowInboxResponse> => {
    const { db, config, target } = await getTarget();
    const status = getBoardflowInboxRunner()?.getStatus();
    if (!target || !isVisibleIn(projectId, target.projectId)) {
      return {
        configured: target !== null,
        handlingProjectId: target?.projectId ?? null,
        visible: false,
        lastPollAt: null,
        lastError: null,
        threads: [],
        snoozed: [],
        unseenCount: 0,
      };
    }
    const linkedPlans = getBoardflowLinkedPlans(getPlansByProject(db, target.projectId));
    const threads = listOpenBoardflowInboxThreads(db, target.projectId);
    const snoozed = listOpenBoardflowInboxThreads(db, target.projectId, { snoozed: true });
    const username = [...threads, ...snoozed].some(({ thread }) =>
      getBoardflowInboxPullRequest(thread)
    )
      ? await getGitHubUsername({ githubUsername: config.githubUsername })
      : null;
    const toView = (thread: BoardflowInboxThreadWithItems): BoardflowInboxThreadView =>
      toThreadView(thread, linkedPlans, (pr) => getBoardflowPullRequestDetails(db, pr, username));
    return {
      configured: true,
      handlingProjectId: target.projectId,
      visible: true,
      lastPollAt: status?.lastPollAt ?? null,
      lastError: status?.lastError ?? null,
      threads: threads.map(toView),
      snoozed: snoozed.map(toView),
      unseenCount: countUnseenBoardflowInboxItems(db, target.projectId),
    };
  }
);

/** The chat models and named prompts that the inbox's "Discuss" dialog shows. */
export const getBoardflowInboxChatOptions = query(
  z.object({ handlingProjectId: z.number().int().positive() }),
  async ({
    handlingProjectId,
  }): Promise<{ chatExecutorOptions: ChatExecutorOption[]; chatPrompts: ChatPrompt[] }> => {
    const { db } = await getServerContext();
    return {
      chatExecutorOptions: await loadChatExecutorOptionsForProject(db, handlingProjectId),
      chatPrompts: await loadChatPromptsForProject(db, handlingProjectId),
    };
  }
);

/** For the dot on the Inbox tab: new items, or agent results that the user did not look at. */
export const getBoardflowInboxDot = query(
  z.object({ projectId: z.string().regex(/^(\d+|all)$/) }),
  async ({ projectId }): Promise<{ hasNew: boolean }> => {
    const { db, target } = await getTarget();
    if (!target || !isVisibleIn(projectId, target.projectId)) {
      return { hasNew: false };
    }
    return {
      hasNew:
        countUnseenBoardflowInboxItems(db, target.projectId) > 0 ||
        countUnseenBoardflowInboxPreparations(db, target.projectId) > 0,
    };
  }
);

async function afterChange(projectId: number): Promise<void> {
  await Promise.all(
    ['all', String(projectId)].flatMap((scope) => [
      getBoardflowInbox({ projectId: scope }).refresh(),
      getBoardflowInboxDot({ projectId: scope }).refresh(),
    ])
  );
  try {
    getSessionManager().emitInboxUpdate([projectId]);
  } catch {
    // The session manager may not be initialized in tests or during startup.
  }
}

async function requireTargetProject(): Promise<{
  db: Awaited<ReturnType<typeof getServerContext>>['db'];
  projectId: number;
}> {
  const { db, target } = await getTarget();
  if (!target) {
    error(400, 'The Boardflow inbox is not configured');
  }
  return { db, projectId: target.projectId };
}

/** Mark the open items as seen, which clears the dot on the Inbox tab. */
export const markBoardflowInboxSeen = command(z.object({}), async (): Promise<void> => {
  const { db, projectId } = await requireTargetProject();
  if (markBoardflowInboxItemsSeen(db, projectId) > 0) {
    await afterChange(projectId);
  }
});

const threadSchema = z.object({ threadId: z.number().int().positive() });

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The local IDs of the inbox items that the page showed. The server acknowledges only these, so
 * an item that came in later stays in the inbox.
 */
const itemIdsSchema = z.array(z.number().int().positive()).max(5_000);

/** Acknowledge items. Returns the IDs of the items that were open, for an undo. */
export const acknowledgeBoardflowInboxItems = command(
  z.object({ itemIds: itemIdsSchema.min(1) }),
  async ({ itemIds }): Promise<{ itemIds: number[] }> => {
    const { db, projectId } = await requireTargetProject();
    try {
      const acknowledged = await acknowledgeItems(db, projectId, itemIds);
      await afterChange(projectId);
      return { itemIds: acknowledged };
    } catch (err) {
      error(502, `Could not acknowledge in Boardflow: ${errorMessage(err)}`);
    }
  }
);

/** Undo an acknowledgement. */
export const reopenBoardflowInboxItems = command(
  z.object({ itemIds: itemIdsSchema.min(1) }),
  async ({ itemIds }): Promise<void> => {
    const { db, projectId } = await requireTargetProject();
    try {
      await reopenBoardflowItems(db, projectId, itemIds);
      await afterChange(projectId);
    } catch (err) {
      error(502, `Could not reopen the items in Boardflow: ${errorMessage(err)}`);
    }
  }
);

const MAX_SNOOZE_MS = 366 * 24 * 60 * 60 * 1000;

/** Hide a thread until a time, or until it gets a new item. Null ends the snooze. */
export const snoozeBoardflowInbox = command(
  threadSchema.extend({ until: z.iso.datetime().nullable() }),
  async ({ threadId, until }): Promise<void> => {
    const { db, projectId } = await requireTargetProject();
    let snoozedUntil: string | null = null;
    if (until !== null) {
      const time = Date.parse(until);
      if (time <= Date.now() || time > Date.now() + MAX_SNOOZE_MS) {
        error(400, 'The snooze time must be in the next year');
      }
      // The same format as the times in the DB, because SQLite compares them as text.
      snoozedUntil = new Date(time).toISOString();
    }
    if (!snoozeBoardflowInboxThread(db, projectId, threadId, snoozedUntil)) {
      error(404, 'Boardflow inbox thread not found');
    }
    await afterChange(projectId);
  }
);

export const sendBoardflowInboxReply = command(
  threadSchema.extend({
    body: z.string().trim().min(1).max(65_536),
    replyToMessageId: z.string().min(1).max(64).optional(),
    itemIds: itemIdsSchema,
  }),
  async ({
    threadId,
    body,
    replyToMessageId,
    itemIds,
  }): Promise<{ url: string; acknowledgeError: string | null }> => {
    const { db } = await requireTargetProject();
    try {
      const { projectId, url, acknowledgeError } = await sendReply(db, threadId, body, {
        replyToMessageId,
        itemIds,
      });
      await afterChange(projectId);
      return { url, acknowledgeError };
    } catch (err) {
      error(502, `Could not send the reply: ${errorMessage(err)}`);
    }
  }
);

export const prepareBoardflowInboxThread = command(
  threadSchema.extend({ instructions: z.string().trim().max(4_000).optional() }),
  async ({ threadId, instructions }): Promise<void> => {
    const { db } = await requireTargetProject();
    const thread = getBoardflowInboxThread(db, threadId);
    if (!thread) {
      error(404, 'Boardflow inbox thread not found');
    }
    if (countOpenBoardflowInboxMessageItems(db, threadId) === 0) {
      error(400, 'This thread has no open messages to prepare a reply for');
    }
    if (!requestBoardflowInboxPreparation(db, threadId, instructions)) {
      error(409, 'A preparation already runs for this thread');
    }
    getBoardflowInboxRunner()?.kick();
    await afterChange(thread.project_id);
  }
);

/** The user looked at the results of a preparation. This clears the dot and the banner. */
export const markBoardflowInboxPrepSeen = command(threadSchema, async ({ threadId }) => {
  const { db, projectId } = await requireTargetProject();
  if (markBoardflowInboxPreparationSeen(db, projectId, threadId)) {
    await afterChange(projectId);
  }
});

/**
 * Start a chat about a thread. Without `initialPrompt`, the agent waits for the user. The server
 * chooses the branch and records the chat, so that the inbox can link to it.
 */
export const startBoardflowInboxChat = command(
  threadSchema.extend({
    executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
    model: z.string().min(1).optional(),
    initialPrompt: z.string().max(100_000).optional(),
    title: z.string().trim().max(200).optional(),
    /** The reply that the user typed, when it is not the draft of the preparation. */
    draftReply: z.string().max(65_536).optional(),
  }),
  async ({ threadId, executor, model, initialPrompt, title, draftReply }) => {
    const { db, projectId } = await requireTargetProject();
    const thread = getBoardflowInboxThread(db, threadId);
    if (thread?.project_id !== projectId) {
      error(404, 'Boardflow inbox thread not found');
    }
    const cwd = getPrimaryWorkspacePath(db, projectId);
    if (!cwd) {
      error(400, 'The project that handles the Boardflow inbox has no primary workspace');
    }
    let chatId: string;
    try {
      chatId = await startChat(db, thread, {
        cwd,
        executor,
        model,
        request: initialPrompt,
        withoutRequest: 'wait',
        title,
        draftReply,
      });
    } catch (err) {
      error(500, errorMessage(err));
    }
    await afterChange(projectId);
    return { status: 'started' as const, chatId };
  }
);

/** Poll Boardflow now. Returns when the poll is done. The inbox shows a poll error. */
export const refreshBoardflowInbox = command(z.object({}), async (): Promise<void> => {
  const { projectId } = await requireTargetProject();
  const runner = getBoardflowInboxRunner();
  if (!runner) {
    error(503, 'The Boardflow inbox runner is not running');
  }
  await runner.refresh();
  await afterChange(projectId);
});
