import type { BoardflowInboxThreadView } from '$lib/remote/boardflow_inbox.remote.js';
import { humanizeBoardflowValue } from '$common/boardflow/inbox_detail.js';

export const BOARDFLOW_KIND_LABELS: Record<BoardflowInboxThreadView['kind'], string> = {
  conversation: 'Conversation',
  issue: 'Issue',
  update: 'Update',
  review: 'Review request',
};

export const BOARDFLOW_KIND_CLASSES: Record<BoardflowInboxThreadView['kind'], string> = {
  conversation: 'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300',
  issue: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  update: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  review: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
};

/**
 * A short sentence for one inbox item, such as "Alice mentioned you" or
 * "GitHub changed the status: In progress → In review".
 */
export function describeBoardflowInboxItem(item: {
  reason: string;
  actorLabel: string | null;
  detail?: string | null;
}): string {
  const sentence = describeBoardflowInboxReason(item);
  return item.detail ? `${sentence}: ${item.detail}` : sentence;
}

/** A Boardflow issue status such as `in_review`, as "In review". */
export function formatBoardflowIssueStatus(status: string): string {
  return humanizeBoardflowValue(status);
}

function describeBoardflowInboxReason(item: { reason: string; actorLabel: string | null }): string {
  const actor = item.actorLabel ?? 'Someone';
  switch (item.reason) {
    case 'mention':
      return `${actor} mentioned you`;
    case 'assignment':
      return `${actor} assigned you`;
    case 'subscribed_reply':
      return `${actor} replied`;
    case 'status_change':
      return `${actor} changed the status`;
    case 'subscribed_update':
      return `${actor} posted an update`;
    case 'review_request':
      return `${actor} requested your review`;
    default:
      return `${actor}: ${item.reason}`;
  }
}

/** The text that describes the preparation state, or null when there is nothing to show. */
export function describeBoardflowPrepStatus(thread: BoardflowInboxThreadView): string | null {
  switch (thread.prepStatus) {
    case 'pending':
      return 'Waiting for the agent to prepare a draft';
    case 'running':
      return 'The agent is reading the thread and the repository';
    case 'failed':
      return `The preparation failed: ${thread.prepError ?? 'unknown error'}`;
    default:
      return null;
  }
}

/**
 * True when a message is too long to show in full in the collapsed view (three lines), so
 * the inbox shows a "Show full message" button.
 */
export function isLongBoardflowMessage(text: string): boolean {
  return text.length > 240 || text.split('\n').length > 3;
}

/**
 * The label of a reply target in the "In reply to" list, such as
 * "Alice mentioned you · Can we retry the upload?". The text is cut to one short line.
 */
export function describeBoardflowReplyTarget(
  thread: Pick<BoardflowInboxThreadView, 'items'>,
  messageId: string
): string {
  // Items are oldest first; the newest item of the message describes it best.
  const item = thread.items.findLast((candidate) => candidate.messageId === messageId);
  if (!item) return messageId;
  const sentence = describeBoardflowInboxReason(item);
  const text = (item.messageBody ?? item.excerpt ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return sentence;
  const short = text.length > 80 ? `${text.slice(0, 79)}…` : text;
  return `${sentence} · ${short}`;
}

/** The results of an agent preparation that the inbox shows. */
export type BoardflowPreparation = Pick<
  BoardflowInboxThreadView,
  'summary' | 'question' | 'draftReply' | 'contextNotes' | 'needsReply'
>;

export function toBoardflowPreparation(thread: BoardflowPreparation): BoardflowPreparation {
  const { summary, question, draftReply, contextNotes, needsReply } = thread;
  return { summary, question, draftReply, contextNotes, needsReply };
}

/** True when the agent finished and its results are not the ones that the inbox shows. */
export function hasNewBoardflowPreparation(
  thread: BoardflowPreparation & Pick<BoardflowInboxThreadView, 'prepStatus'>,
  shown: BoardflowPreparation
): boolean {
  return (
    thread.prepStatus === 'ready' &&
    (thread.summary !== shown.summary ||
      thread.question !== shown.question ||
      thread.draftReply !== shown.draftReply ||
      thread.contextNotes !== shown.contextNotes ||
      thread.needsReply !== shown.needsReply)
  );
}

/**
 * The parts of the inbox, in the order that they show:
 * - `action`: conversations that can need a reply, and review requests.
 * - `issue`: assignments and status changes of issues.
 * - `update`: everything that needs nothing from the user. This part starts collapsed.
 */
export type BoardflowInboxGroup = 'action' | 'issue' | 'update';

export const BOARDFLOW_INBOX_GROUPS: readonly BoardflowInboxGroup[] = ['action', 'issue', 'update'];

export const BOARDFLOW_INBOX_GROUP_LABELS: Record<BoardflowInboxGroup, string> = {
  action: 'Needs your reply or review',
  issue: 'Issues',
  update: 'Updates',
};

/** The part of the inbox that a thread belongs to. */
export function groupBoardflowInboxThread(
  thread: Pick<BoardflowInboxThreadView, 'kind' | 'needsReply' | 'prepUnseen' | 'pullRequest'>
): BoardflowInboxGroup {
  // The user asked for these results, so they must not be in the collapsed part.
  if (thread.prepUnseen) return 'action';
  switch (thread.kind) {
    case 'review': {
      const status = thread.pullRequest?.status;
      const reviewed =
        status?.currentUserReview === 'approved' || status?.currentUserReview === 'reviewed';
      return status && (status.state !== 'open' || reviewed) ? 'update' : 'action';
    }
    case 'conversation':
      return thread.needsReply === false ? 'update' : 'action';
    case 'issue':
      return 'issue';
    default:
      return 'update';
  }
}

/**
 * The part that shows a thread during one visit. A conversation can move up, but not down: a
 * thread must not go into the collapsed part while the user looks at it.
 */
export function stableBoardflowInboxGroup(
  thread: Parameters<typeof groupBoardflowInboxThread>[0],
  previous: BoardflowInboxGroup | undefined
): BoardflowInboxGroup {
  const group = groupBoardflowInboxThread(thread);
  if (previous === undefined || thread.kind === 'review') return group;
  return BOARDFLOW_INBOX_GROUPS.indexOf(previous) < BOARDFLOW_INBOX_GROUPS.indexOf(group)
    ? previous
    : group;
}

export interface BoardflowSnoozeOption {
  label: string;
  until: Date;
}

const MORNING_HOUR = 9;

/** The times that the Snooze menu offers, in the time zone of the browser. */
export function getBoardflowSnoozeOptions(now: Date): BoardflowSnoozeOption[] {
  const morningIn = (days: number): Date =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, MORNING_HOUR);
  // Sunday is 0. On a Monday, the next Monday is in seven days.
  const daysToMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { label: '1 hour', until: new Date(now.getTime() + 60 * 60 * 1000) },
    { label: '4 hours', until: new Date(now.getTime() + 4 * 60 * 60 * 1000) },
    { label: 'Tomorrow morning', until: morningIn(1) },
    { label: 'Next Monday', until: morningIn(daysToMonday) },
  ];
}

export function formatBoardflowSnoozeTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
