import type { BoardflowInboxItem } from '../../common/boardflow/api.js';

/** A Boardflow inbox item as `GET /inbox` returns it, for tests. */
export function makeInboxItem(
  id: string,
  options: {
    reason?: BoardflowInboxItem['reason'];
    threadId?: string | null;
    issue?: { identifier: string; status: 'open' } | null;
    actorPersonId?: string;
    createdAt?: string;
    /** Null for an event without a message, such as a status change. */
    messageId?: string | null;
    eventType?: string;
    payload?: Record<string, unknown>;
  } = {}
): BoardflowInboxItem {
  const threadId = options.threadId === undefined ? 't_q1' : options.threadId;
  return {
    id,
    reason: options.reason ?? 'mention',
    created_at: options.createdAt ?? '2026-12-01T10:00:00.000Z',
    read_at: null,
    acknowledged_at: null,
    event: {
      id: `ev_${id}`,
      type: options.eventType ?? 'message.created',
      actor: {
        id: 'a_alice',
        type: 'person',
        display_name: 'Alice',
        person: {
          id: options.actorPersonId ?? 'u_alice',
          display_name: 'Alice',
          handle: 'alice',
        },
        label: 'Alice',
      },
      thread_id: threadId,
      message_id: options.messageId === undefined ? `m_${id}` : options.messageId,
      project_id: null,
      payload: options.payload ?? {},
      created_at: options.createdAt ?? '2026-12-01T10:00:00.000Z',
    },
    thread: threadId
      ? {
          id: threadId,
          title: `Thread ${threadId}`,
          url: `https://board.example.com/threads/${threadId}`,
          category: 'question',
          state: 'open',
          issue: options.issue ?? null,
        }
      : null,
    project: threadId
      ? null
      : { id: 'p_1', name: 'Platform', url: 'https://board.example.com/projects/p_1' },
    excerpt: `Excerpt of ${id}`,
    url: `https://board.example.com/threads/${threadId ?? 'x'}#m_${id}`,
  };
}
