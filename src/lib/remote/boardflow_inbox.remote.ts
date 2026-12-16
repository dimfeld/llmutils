import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getGitHubUsername } from '$common/github/user.js';
import {
  dismissBoardflowInboxThread as dismissThread,
  getBoardflowInboxPullRequest,
  getBoardflowLinkedPlans,
  getBoardflowPullRequestHref,
  listBoardflowReplyTargets,
  type BoardflowInboxPullRequest,
  type BoardflowLinkedPlan,
  resolveBoardflowInboxTarget,
  sendBoardflowInboxReply as sendReply,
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
  getBoardflowInboxThread,
  listOpenBoardflowInboxThreads,
  markBoardflowInboxItemsSeen,
  requestBoardflowInboxPreparation,
  type BoardflowInboxPrepStatus,
  type BoardflowInboxThreadKind,
  type BoardflowInboxThreadWithItems,
} from '$tim/db/boardflow_inbox.js';
import { getPlansByProject } from '$tim/db/plan.js';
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
  /**
   * True when an open item has a message. Only these threads get an agent preparation. For a
   * thread with only items such as status changes, the preparation fields are empty.
   */
  hasMessages: boolean;
  /** The trunk chat ID of a chat that the inbox started, when there is one. */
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
   * Boardflow. `href` is its tim page, or null when tim cannot show the PR.
   */
  pullRequest: (BoardflowInboxPullRequest & { href: string | null }) | null;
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
  unseenCount: number;
}

function toThreadView(
  { thread, items, lastEventAt }: BoardflowInboxThreadWithItems,
  linkedPlans: ReadonlyMap<string, BoardflowLinkedPlan>,
  getPullRequestHref: (pr: BoardflowInboxPullRequest) => string | null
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
    prepStatus: hasMessages ? thread.prep_status : 'none',
    prepError: hasMessages ? thread.prep_error : null,
    summary: hasMessages ? thread.summary : null,
    question: hasMessages ? thread.question : null,
    draftReply: hasMessages ? thread.draft_reply : null,
    contextNotes: hasMessages ? thread.context_notes : null,
    needsReply: !hasMessages || thread.needs_reply === null ? null : thread.needs_reply === 1,
    hasMessages,
    chatId: thread.chat_id === 'failed' ? null : thread.chat_id,
    replySentAt: thread.reply_sent_at,
    replyUrl: thread.reply_url,
    lastEventAt,
    unseen: itemViews.some((item) => item.unseen),
    items: itemViews,
    replyTargetMessageIds: listBoardflowReplyTargets(items),
    linkedPlan: thread.issue_identifier
      ? (linkedPlans.get(thread.issue_identifier.toUpperCase()) ?? null)
      : null,
    pullRequest: pullRequest ? { ...pullRequest, href: getPullRequestHref(pullRequest) } : null,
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
        unseenCount: 0,
      };
    }
    const linkedPlans = getBoardflowLinkedPlans(getPlansByProject(db, target.projectId));
    const threads = listOpenBoardflowInboxThreads(db, target.projectId);
    const username = threads.some(({ thread }) => getBoardflowInboxPullRequest(thread))
      ? await getGitHubUsername({ githubUsername: config.githubUsername })
      : null;
    return {
      configured: true,
      handlingProjectId: target.projectId,
      visible: true,
      lastPollAt: status?.lastPollAt ?? null,
      lastError: status?.lastError ?? null,
      threads: threads.map((thread) =>
        toThreadView(thread, linkedPlans, (pr) => getBoardflowPullRequestHref(db, pr, username))
      ),
      unseenCount: countUnseenBoardflowInboxItems(db, target.projectId),
    };
  }
);

/** For the dot on the Inbox tab. */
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

export const getBoardflowInboxDot = query(
  z.object({ projectId: z.string().regex(/^(\d+|all)$/) }),
  async ({ projectId }): Promise<{ hasNew: boolean }> => {
    const { db, target } = await getTarget();
    if (!target || !isVisibleIn(projectId, target.projectId)) {
      return { hasNew: false };
    }
    return { hasNew: countUnseenBoardflowInboxItems(db, target.projectId) > 0 };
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

export const dismissBoardflowInboxThread = command(
  threadSchema,
  async ({ threadId }): Promise<void> => {
    const { db } = await requireTargetProject();
    try {
      const { projectId } = await dismissThread(db, threadId);
      await afterChange(projectId);
    } catch (err) {
      error(502, `Could not dismiss the thread: ${errorMessage(err)}`);
    }
  }
);

export const sendBoardflowInboxReply = command(
  threadSchema.extend({
    body: z.string().trim().min(1).max(65_536),
    replyToMessageId: z.string().min(1).max(64).optional(),
  }),
  async ({ threadId, body, replyToMessageId }): Promise<{ url: string }> => {
    const { db } = await requireTargetProject();
    try {
      const { projectId, url } = await sendReply(db, threadId, body, { replyToMessageId });
      await afterChange(projectId);
      return { url };
    } catch (err) {
      error(502, `Could not send the reply: ${errorMessage(err)}`);
    }
  }
);

export const prepareBoardflowInboxThread = command(
  threadSchema,
  async ({ threadId }): Promise<void> => {
    const { db } = await requireTargetProject();
    const thread = getBoardflowInboxThread(db, threadId);
    if (!thread) {
      error(404, 'Boardflow inbox thread not found');
    }
    if (countOpenBoardflowInboxMessageItems(db, threadId) === 0) {
      error(400, 'This thread has no open messages to prepare a reply for');
    }
    if (!requestBoardflowInboxPreparation(db, threadId)) {
      error(409, 'A preparation already runs for this thread');
    }
    getBoardflowInboxRunner()?.kick();
    await afterChange(thread.project_id);
  }
);

export const refreshBoardflowInbox = command(z.object({}), async (): Promise<void> => {
  const { projectId } = await requireTargetProject();
  const runner = getBoardflowInboxRunner();
  if (!runner) {
    error(503, 'The Boardflow inbox runner is not running');
  }
  runner.kick();
  await afterChange(projectId);
});
