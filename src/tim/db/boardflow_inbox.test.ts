import { beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import {
  cancelBoardflowInboxPreparation,
  claimNextBoardflowInboxPreparation,
  classifyBoardflowInboxThread,
  completeBoardflowInboxPreparation,
  countOpenBoardflowInboxMessageItems,
  countUnseenBoardflowInboxItems,
  countUnseenBoardflowInboxPreparations,
  failBoardflowInboxPreparation,
  getBoardflowInboxThread,
  listBoardflowInboxItemsForThread,
  listBoardflowInboxThreadsNeedingChat,
  listOpenBoardflowInboxThreads,
  markBoardflowInboxItemsSeen,
  markBoardflowInboxItemsAcknowledged,
  markBoardflowInboxPreparationSeen,
  queueBoardflowInboxPreparations,
  recordBoardflowInboxReply,
  reopenBoardflowInboxItems,
  requestBoardflowInboxPreparation,
  resolveBoardflowInboxPreparation,
  setBoardflowInboxThreadChatId,
  snoozeBoardflowInboxThread,
  syncBoardflowInboxItems,
  takeFinishedBoardflowInboxPreparations,
} from './boardflow_inbox.js';
import { makeInboxItem, makeReviewRequestItem } from './boardflow_inbox_test_fixtures.js';
import { openDatabase } from './database.js';
import { getOrCreateProject } from './project.js';

describe('classifyBoardflowInboxThread', () => {
  test('mentions and replies are conversations, issue events are issues', () => {
    expect(classifyBoardflowInboxThread(['mention'], true)).toBe('conversation');
    expect(classifyBoardflowInboxThread(['subscribed_reply', 'status_change'], true)).toBe(
      'conversation'
    );
    expect(classifyBoardflowInboxThread(['assignment', 'status_change'], true)).toBe('issue');
    expect(classifyBoardflowInboxThread(['assignment'], false)).toBe('conversation');
    expect(classifyBoardflowInboxThread(['subscribed_update'], false)).toBe('update');
  });
});

describe('Boardflow inbox DB', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  test('groups items by thread and skips events of the user', () => {
    const result = syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1'),
        makeInboxItem('in_2', { reason: 'subscribed_reply', createdAt: '2026-12-01T11:00:00Z' }),
        makeInboxItem('in_3', { actorPersonId: 'u_me' }),
        makeInboxItem('in_4', {
          threadId: 't_issue',
          reason: 'assignment',
          issue: { identifier: 'BF-4', status: 'open' },
          createdAt: '2026-12-01T09:00:00Z',
        }),
        makeInboxItem('in_5', {
          threadId: null,
          reason: 'subscribed_update',
          createdAt: '2026-12-01T08:00:00Z',
        }),
      ],
      { complete: true, selfPersonId: 'u_me' }
    );
    expect(result).toEqual({ newItems: 4, acknowledgedItems: 0, changed: true });

    const threads = listOpenBoardflowInboxThreads(db, projectId);
    expect(threads.map((t) => [t.thread.thread_key, t.thread.kind, t.items.length])).toEqual([
      ['t_q1', 'conversation', 2],
      ['t_issue', 'issue', 1],
      ['item:in_5', 'update', 1],
    ]);
    expect(threads[1].thread.issue_identifier).toBe('BF-4');
    expect(threads[2].thread.title).toBe('Platform');

    // A second sync with the same items changes nothing.
    expect(
      syncBoardflowInboxItems(
        db,
        projectId,
        [makeInboxItem('in_1'), makeInboxItem('in_2', { reason: 'subscribed_reply' })],
        { complete: false, selfPersonId: 'u_me' }
      ).changed
    ).toBe(false);
  });

  test('a complete list acknowledges local items that Boardflow no longer lists', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1'), makeInboxItem('in_2')], {
      complete: true,
    });
    // An incomplete list does not acknowledge anything.
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: false });
    expect(listOpenBoardflowInboxThreads(db, projectId)[0].items).toHaveLength(2);

    const result = syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], {
      complete: true,
    });
    expect(result.acknowledgedItems).toBe(1);
    expect(
      listOpenBoardflowInboxThreads(db, projectId)[0].items.map((i) => i.board_item_id)
    ).toEqual(['in_1']);

    syncBoardflowInboxItems(db, projectId, [], { complete: true });
    expect(listOpenBoardflowInboxThreads(db, projectId)).toEqual([]);

    // An item that Boardflow lists as open again comes back.
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_2')], { complete: true });
    expect(
      listOpenBoardflowInboxThreads(db, projectId)[0].items.map((i) => i.board_item_id)
    ).toEqual(['in_2']);
  });

  test('groups review requests by pull request and shows who asked', () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeReviewRequestItem('in_1'),
        makeReviewRequestItem('in_2', { team: { org: 'Acme', slug: 'backend', name: 'Backend' } }),
      ],
      { complete: true }
    );
    const open = listOpenBoardflowInboxThreads(db, projectId);
    expect(open).toHaveLength(1);
    expect(open[0].thread).toMatchObject({
      title: 'Fix login',
      url: 'https://board.example.com/reviews/acme/app/42',
      thread_id: null,
      pr_repository: 'acme/app',
      pr_number: 42,
      pr_github_url: 'https://github.com/Acme/App/pull/42',
    });
    expect(open[0].items.map((item) => [item.actor_label, item.detail])).toEqual([
      ['alice-gh', null],
      ['alice-gh', 'For the team Backend'],
    ]);
  });

  test('updates review requests that were stored without their pull request', () => {
    const item = makeReviewRequestItem('in_1');
    const old = { ...item, event: { ...item.event, payload: {} } };
    syncBoardflowInboxItems(db, projectId, [old], { complete: true });
    expect(listOpenBoardflowInboxThreads(db, projectId)[0].thread.thread_key).toBe('item:in_1');

    const result = syncBoardflowInboxItems(db, projectId, [item], { complete: true });
    expect(result).toEqual({ newItems: 0, acknowledgedItems: 0, changed: true });
    const open = listOpenBoardflowInboxThreads(db, projectId);
    expect(open).toHaveLength(1);
    expect(open[0].thread).toMatchObject({ title: 'Fix login', pr_number: 42 });
    expect(open[0].items[0].actor_label).toBe('alice-gh');
    expect(syncBoardflowInboxItems(db, projectId, [item], { complete: true }).changed).toBe(false);
  });

  test('stores review requests and restores requests closed by earlier suppression', () => {
    const storedRequest = makeInboxItem('in_stored', {
      reason: 'review_request',
      eventType: 'review.requested',
    });
    const newRequest = makeInboxItem('in_new', {
      reason: 'review_request',
      eventType: 'review.requested',
    });
    syncBoardflowInboxItems(db, projectId, [storedRequest], { complete: true });
    syncBoardflowInboxItems(db, projectId, [], { complete: true });

    const result = syncBoardflowInboxItems(db, projectId, [storedRequest, newRequest], {
      complete: false,
    });
    expect(result).toEqual({ newItems: 1, acknowledgedItems: 0, changed: true });
    expect(
      listOpenBoardflowInboxThreads(db, projectId)[0].items.map((item) => item.board_item_id)
    ).toEqual([storedRequest.id, newRequest.id]);
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(2);
    expect(syncBoardflowInboxItems(db, projectId, [], { complete: false })).toEqual({
      newItems: 0,
      acknowledgedItems: 0,
      changed: false,
    });
    expect(syncBoardflowInboxItems(db, projectId, [], { complete: true }).acknowledgedItems).toBe(
      2
    );
  });

  test('stores a readable detail of each event and fills it in for older rows', () => {
    const statusChange = makeInboxItem('in_1', {
      reason: 'status_change',
      threadId: 't_issue',
      issue: { identifier: 'BF-7', status: 'open' },
      eventType: 'issue.status_changed',
      payload: { from: 'in_progress', to: 'in_review', resolution: null },
    });
    syncBoardflowInboxItems(db, projectId, [statusChange, makeInboxItem('in_2')], {
      complete: true,
    });
    const details = (): Record<string, string | null> =>
      Object.fromEntries(
        listOpenBoardflowInboxThreads(db, projectId)
          .flatMap((t) => t.items)
          .map((item) => [item.board_item_id, item.detail])
      );
    expect(details()).toEqual({ in_1: 'In progress → In review', in_2: null });

    // A row that tim stored before it kept details gets one on the next poll.
    db.prepare('UPDATE boardflow_inbox_item SET detail = NULL').run();
    const result = syncBoardflowInboxItems(db, projectId, [statusChange, makeInboxItem('in_2')], {
      complete: true,
    });
    expect(result.changed).toBe(true);
    expect(details()).toEqual({ in_1: 'In progress → In review', in_2: null });
  });

  test('tracks unseen items for the inbox dot', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(1);
    expect(countUnseenBoardflowInboxItems(db)).toBe(1);

    expect(markBoardflowInboxItemsSeen(db, projectId)).toBe(1);
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(0);

    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1'), makeInboxItem('in_2')], {
      complete: true,
    });
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(1);

    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    markBoardflowInboxItemsAcknowledged(
      db,
      listBoardflowInboxItemsForThread(db, thread.id).map((item) => item.id)
    );
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(0);
    expect(listOpenBoardflowInboxThreads(db, projectId)).toEqual([]);
  });

  test('queues, claims, and completes preparations of conversations only', () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1', { createdAt: '2026-12-01T09:00:00Z' }),
        makeInboxItem('in_2', { threadId: 't_q2', createdAt: '2026-12-01T08:00:00Z' }),
        makeInboxItem('in_3', {
          threadId: 't_issue',
          reason: 'status_change',
          issue: { identifier: 'BF-4', status: 'open' },
        }),
      ],
      { complete: true }
    );
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(2);
    // Already pending threads are not queued again.
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(0);

    // The thread with the oldest open item goes first, and only one runs at a time.
    const first = claimNextBoardflowInboxPreparation(db, projectId);
    expect(first?.thread_key).toBe('t_q2');
    expect(first?.prep_status).toBe('running');
    expect(claimNextBoardflowInboxPreparation(db, projectId)).toBeNull();

    expect(
      completeBoardflowInboxPreparation(db, first!.id, {
        summary: 'Alice asks about retries.',
        question: 'Should we retry?',
        draftReply: 'Yes, three times.',
        contextNotes: null,
        needsReply: true,
      })
    ).toBe(true);
    const done = getBoardflowInboxThread(db, first!.id)!;
    expect(done.prep_status).toBe('ready');
    expect(done.prepared_item_id).toBe(done.prep_item_id);
    expect(done.draft_reply).toBe('Yes, three times.');

    // A finished preparation cannot be completed again.
    expect(
      completeBoardflowInboxPreparation(db, first!.id, {
        summary: 'x',
        question: null,
        draftReply: null,
        contextNotes: null,
        needsReply: false,
      })
    ).toBe(false);

    // A new item in the prepared thread queues it again.
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1'),
        makeInboxItem('in_2', { threadId: 't_q2' }),
        makeInboxItem('in_9', { threadId: 't_q2', reason: 'subscribed_reply' }),
      ],
      { complete: false }
    );
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(1);
  });

  test('items without a message do not queue a preparation', () => {
    // An assignment of a thread that is not an issue makes a conversation, but it has no message.
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1', {
          reason: 'assignment',
          messageId: null,
          eventType: 'thread.assigned',
        }),
      ],
      { complete: true }
    );
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    expect(thread.kind).toBe('conversation');
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(0);

    // A message in the thread queues it.
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1', {
          reason: 'assignment',
          messageId: null,
          eventType: 'thread.assigned',
        }),
        makeInboxItem('in_2'),
      ],
      { complete: true }
    );
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(1);
    const claimed = claimNextBoardflowInboxPreparation(db, projectId)!;
    completeBoardflowInboxPreparation(db, claimed.id, {
      summary: 's',
      question: null,
      draftReply: null,
      contextNotes: null,
      needsReply: false,
    });

    // A later status change in the prepared conversation does not queue it again.
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1', {
          reason: 'assignment',
          messageId: null,
          eventType: 'thread.assigned',
        }),
        makeInboxItem('in_2'),
        makeInboxItem('in_3', {
          reason: 'status_change',
          messageId: null,
          eventType: 'thread.status_changed',
        }),
      ],
      { complete: true }
    );
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(0);
  });

  test('failed and cancelled preparations do not run again until asked or new items arrive', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    queueBoardflowInboxPreparations(db, projectId);
    const thread = claimNextBoardflowInboxPreparation(db, projectId)!;
    expect(failBoardflowInboxPreparation(db, thread.id, 'agent crashed')).toBe(true);
    expect(getBoardflowInboxThread(db, thread.id)?.prep_error).toBe('agent crashed');
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(0);

    expect(requestBoardflowInboxPreparation(db, thread.id)).toBe(true);
    const again = claimNextBoardflowInboxPreparation(db, projectId)!;
    expect(again.id).toBe(thread.id);
    expect(again.prep_error).toBeNull();
    // A running preparation cannot be requested again.
    expect(requestBoardflowInboxPreparation(db, thread.id)).toBe(false);

    expect(cancelBoardflowInboxPreparation(db, thread.id)).toBe(true);
    expect(getBoardflowInboxThread(db, thread.id)?.prep_status).toBe('none');
    expect(queueBoardflowInboxPreparations(db, projectId)).toBe(0);
  });

  test('a pending thread whose items were all handled is not claimed', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    queueBoardflowInboxPreparations(db, projectId);
    syncBoardflowInboxItems(db, projectId, [], { complete: true });
    expect(claimNextBoardflowInboxPreparation(db, projectId)).toBeNull();
    const thread = db.prepare('SELECT prep_status FROM boardflow_inbox_thread').get();
    expect(thread).toEqual({ prep_status: 'none' });
  });

  test('a thread whose open items have no message is not prepared', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    expect(countOpenBoardflowInboxMessageItems(db, thread.id)).toBe(1);
    queueBoardflowInboxPreparations(db, projectId);

    // The message is handled while the thread waits, and only a status change stays open.
    const statusChange = makeInboxItem('in_2', {
      reason: 'status_change',
      messageId: null,
      eventType: 'thread.status_changed',
    });
    syncBoardflowInboxItems(db, projectId, [statusChange], { complete: true });
    expect(countOpenBoardflowInboxMessageItems(db, thread.id)).toBe(0);
    expect(claimNextBoardflowInboxPreparation(db, projectId)).toBeNull();
    expect(getBoardflowInboxThread(db, thread.id)?.prep_status).toBe('none');

    // The user cannot ask for a preparation either.
    expect(requestBoardflowInboxPreparation(db, thread.id)).toBe(false);
    expect(getBoardflowInboxThread(db, thread.id)?.prep_status).toBe('none');
  });

  test('lists prepared direct mentions that need a chat', () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1'),
        makeInboxItem('in_2', { threadId: 't_q2', reason: 'subscribed_reply' }),
      ],
      { complete: true }
    );
    queueBoardflowInboxPreparations(db, projectId);
    for (let i = 0; i < 2; i += 1) {
      const thread = claimNextBoardflowInboxPreparation(db, projectId)!;
      completeBoardflowInboxPreparation(db, thread.id, {
        summary: 's',
        question: 'q',
        draftReply: 'd',
        contextNotes: null,
        needsReply: true,
      });
    }
    const needing = listBoardflowInboxThreadsNeedingChat(db, projectId);
    expect(needing.map((t) => t.thread_key)).toEqual(['t_q1']);

    setBoardflowInboxThreadChatId(db, needing[0].id, 'chat-1');
    expect(listBoardflowInboxThreadsNeedingChat(db, projectId)).toEqual([]);

    // A chat that could not start keeps the link to the last one.
    setBoardflowInboxThreadChatId(db, needing[0].id, null);
    expect(getBoardflowInboxThread(db, needing[0].id)?.chat_id).toBe('chat-1');

    // A later mention in the same thread needs a chat again, also after a reply.
    recordBoardflowInboxReply(db, needing[0].id, 'https://board.example.com/r');
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_3')], { complete: true });
    prepare(needing[0].id, 'A new draft');
    expect(listBoardflowInboxThreadsNeedingChat(db, projectId).map((t) => t.thread_key)).toEqual([
      't_q1',
    ]);
  });

  /** Run a preparation of the thread to the end. */
  function prepare(threadRowId: number, draftReply: string): void {
    expect(requestBoardflowInboxPreparation(db, threadRowId)).toBe(true);
    expect(claimNextBoardflowInboxPreparation(db, projectId)?.id).toBe(threadRowId);
    completeBoardflowInboxPreparation(db, threadRowId, {
      summary: 's',
      question: 'q',
      draftReply,
      contextNotes: null,
      needsReply: true,
    });
  }

  function shownPreparation(
    threadRowId: number
  ): ReturnType<typeof resolveBoardflowInboxPreparation> {
    return resolveBoardflowInboxPreparation(
      getBoardflowInboxThread(db, threadRowId)!,
      listBoardflowInboxItemsForThread(db, threadRowId, { openOnly: true })
    );
  }

  test('results show only while a message that they cover is open', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    const { thread, items } = listOpenBoardflowInboxThreads(db, projectId)[0];
    prepare(thread.id, 'Draft for in_1');
    expect(shownPreparation(thread.id)).toMatchObject({
      status: 'ready',
      draftReply: 'Draft for in_1',
      hasNewerMessages: false,
    });

    // A second message while the first one is open: the draft can still be useful.
    const second = makeInboxItem('in_2', { createdAt: '2026-12-01T11:00:00Z' });
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1'), second], { complete: true });
    expect(shownPreparation(thread.id)).toMatchObject({ status: 'ready', hasNewerMessages: true });

    // After the first message is handled, the draft does not answer anything that is open.
    markBoardflowInboxItemsAcknowledged(db, [items[0].id]);
    expect(shownPreparation(thread.id)).toMatchObject({
      status: 'none',
      summary: null,
      draftReply: null,
    });

    // An undo brings it back.
    reopenBoardflowInboxItems(db, [items[0].id]);
    expect(shownPreparation(thread.id).draftReply).toBe('Draft for in_1');

    // A failed second preparation does not make the old draft valid for the new message.
    requestBoardflowInboxPreparation(db, thread.id);
    claimNextBoardflowInboxPreparation(db, projectId);
    failBoardflowInboxPreparation(db, thread.id, 'agent crashed');
    markBoardflowInboxItemsAcknowledged(db, [items[0].id]);
    expect(shownPreparation(thread.id)).toMatchObject({
      status: 'failed',
      error: 'agent crashed',
      draftReply: null,
    });
  });

  test('a reply removes the draft, also when the items stay open', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    prepare(thread.id, 'Draft');
    recordBoardflowInboxReply(db, thread.id, 'https://board.example.com/r');
    expect(shownPreparation(thread.id)).toMatchObject({ status: 'none', draftReply: null });
    expect(countUnseenBoardflowInboxPreparations(db, projectId)).toBe(0);
  });

  test('a finished preparation is announced one time and stays unseen until the user looks', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    requestBoardflowInboxPreparation(db, thread.id, '  Say no  ');
    expect(getBoardflowInboxThread(db, thread.id)?.prep_instructions).toBe('Say no');
    expect(takeFinishedBoardflowInboxPreparations(db, projectId)).toEqual([]);
    prepare(thread.id, 'Draft');

    expect(takeFinishedBoardflowInboxPreparations(db, projectId).map((t) => t.id)).toEqual([
      thread.id,
    ]);
    expect(takeFinishedBoardflowInboxPreparations(db, projectId)).toEqual([]);

    expect(countUnseenBoardflowInboxPreparations(db, projectId)).toBe(1);
    expect(markBoardflowInboxPreparationSeen(db, projectId + 1, thread.id)).toBe(false);
    expect(markBoardflowInboxPreparationSeen(db, projectId, thread.id)).toBe(true);
    expect(countUnseenBoardflowInboxPreparations(db, projectId)).toBe(0);

    // The user handled the thread before tim announced the result.
    prepare(thread.id, 'Draft 2');
    syncBoardflowInboxItems(db, projectId, [], { complete: true });
    expect(takeFinishedBoardflowInboxPreparations(db, projectId)).toEqual([]);
    expect(countUnseenBoardflowInboxPreparations(db, projectId)).toBe(0);
  });

  test('a snoozed thread comes back at the time, on a new item, or when the agent is done', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    markBoardflowInboxItemsSeen(db, projectId);
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const open = (): number => listOpenBoardflowInboxThreads(db, projectId).length;
    const snoozed = (): number =>
      listOpenBoardflowInboxThreads(db, projectId, { snoozed: true }).length;

    expect(snoozeBoardflowInboxThread(db, projectId + 1, thread.id, later)).toBe(false);
    expect(snoozeBoardflowInboxThread(db, projectId, thread.id, later)).toBe(true);
    expect([open(), snoozed()]).toEqual([0, 1]);
    // No dot while it is snoozed, and a visit to the inbox does not mark it as seen.
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(0);
    expect(markBoardflowInboxItemsSeen(db, projectId)).toBe(0);

    // The time is over: the thread and the dot are back.
    const past = new Date(Date.now() - 1000).toISOString();
    db.prepare('UPDATE boardflow_inbox_thread SET snoozed_until = ?').run(past);
    expect([open(), snoozed()]).toEqual([1, 0]);
    expect(countUnseenBoardflowInboxItems(db, projectId)).toBe(1);

    // The same items do not end a snooze, but a new one does.
    snoozeBoardflowInboxThread(db, projectId, thread.id, later);
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    expect(snoozed()).toBe(1);
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1'), makeInboxItem('in_2')], {
      complete: true,
    });
    expect(open()).toBe(1);

    snoozeBoardflowInboxThread(db, projectId, thread.id, later);
    prepare(thread.id, 'Draft');
    expect(open()).toBe(1);

    snoozeBoardflowInboxThread(db, projectId, thread.id, later);
    snoozeBoardflowInboxThread(db, projectId, thread.id, null);
    expect(open()).toBe(1);
  });

  test('a list that Boardflow made before a user action does not undo the action', () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    const { items } = listOpenBoardflowInboxThreads(db, projectId)[0];
    const before = new Date(Date.now() - 1000).toISOString();
    const after = new Date(Date.now() + 1000).toISOString();

    markBoardflowInboxItemsAcknowledged(db, [items[0].id]);
    const sync = (listed: string[], listedAt: string): number => {
      syncBoardflowInboxItems(
        db,
        projectId,
        listed.map((id) => makeInboxItem(id)),
        { complete: true, listedAt }
      );
      return listOpenBoardflowInboxThreads(db, projectId).length;
    };
    expect(sync(['in_1'], before)).toBe(0);
    expect(sync(['in_1'], after)).toBe(1);

    markBoardflowInboxItemsAcknowledged(db, [items[0].id]);
    reopenBoardflowInboxItems(db, [items[0].id]);
    expect(sync([], before)).toBe(1);
    expect(sync([], after)).toBe(0);
  });
});
