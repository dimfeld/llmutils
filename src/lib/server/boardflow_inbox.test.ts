import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { BoardflowApi, type BoardflowInboxItem } from '$common/boardflow/api.js';
import { openDatabase } from '$tim/db/database.js';
import {
  claimNextBoardflowInboxPreparation,
  completeBoardflowInboxPreparation,
  getBoardflowInboxThread,
  heartbeatBoardflowInboxPreparation,
  listOpenBoardflowInboxThreads,
  queueBoardflowInboxPreparations,
  syncBoardflowInboxItems,
} from '$tim/db/boardflow_inbox.js';
import { makeInboxItem } from '$tim/db/boardflow_inbox_test_fixtures.js';
import { upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

import {
  BoardflowInboxRunner,
  boardflowReplyIdempotencyKey,
  listBoardflowReplyTargets,
  dismissBoardflowInboxThread,
  getBoardflowLinkedPlans,
  getBoardflowPullRequestHref,
  resolveBoardflowInboxTarget,
  sendBoardflowInboxReply,
} from './boardflow_inbox.js';

interface RecordedRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Headers;
  body: any;
}

describe('Boardflow inbox server', () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let requests: RecordedRequest[];
  let inbox: BoardflowInboxItem[];
  let pageSize: number;
  let threadMessages: Array<{ id: string; body: string }>;
  let db: Database;
  let projectId: number;

  const createApi = async (): Promise<BoardflowApi> => new BoardflowApi({ baseUrl });

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === 'GET' ? undefined : await req.json();
        requests.push({
          method: req.method,
          path: url.pathname,
          search: url.searchParams,
          headers: req.headers,
          body,
        });
        const json = (payload: unknown, status = 200) => Response.json(payload, { status });

        if (url.pathname === '/api/v1/me') {
          return json({
            data: {
              actor: { id: 'a_me', type: 'agent', display_name: 'Me', person: null, label: 'Me' },
              person: { id: 'u_me', display_name: 'Me', handle: 'me' },
            },
          });
        }
        if (url.pathname === '/api/v1/inbox') {
          const offset = Number(url.searchParams.get('cursor') ?? 0);
          const page = inbox.slice(offset, offset + pageSize);
          const next = offset + pageSize < inbox.length ? String(offset + pageSize) : null;
          return json({ data: page, next_cursor: next, counts: { unread: 0, unacknowledged: 0 } });
        }
        if (url.pathname === '/api/v1/inbox/acknowledge') {
          inbox = inbox.filter((item) => !body.ids.includes(item.id));
          return json({ data: { acknowledged: body.ids.length } });
        }
        if (req.method === 'POST' && url.pathname === '/api/v1/threads/t_q1/messages') {
          return json({
            data: {
              id: 'm_reply',
              thread_id: 't_q1',
              position: 3,
              body: body.body,
              url: `${baseUrl}/threads/t_q1#m_reply`,
            },
          });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/threads/t_q1') {
          return json({
            data: {
              id: 't_q1',
              title: 'Thread t_q1',
              url: `${baseUrl}/threads/t_q1`,
              messages: threadMessages,
              messages_truncated: false,
              relationships: [],
            },
          });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/threads/t_down') {
          return json({ error: { code: 'internal', message: 'down' } }, 500);
        }
        if (url.pathname === '/api/v1/threads/t_fail/messages') {
          return json({ error: { code: 'conflict', message: 'archived' } }, 409);
        }
        return json({ error: { code: 'not_found', message: 'not found' } }, 404);
      },
    });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
  });

  beforeEach(() => {
    requests = [];
    inbox = [];
    pageSize = 200;
    threadMessages = [];
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo').id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
  });

  function makeRunner(
    overrides: Partial<ConstructorParameters<typeof BoardflowInboxRunner>[1]> = {}
  ): {
    runner: BoardflowInboxRunner;
    spawned: Array<{ threadRowId: number; cwd: string }>;
    chats: Array<{ chatId: string; executor: string; prompt: string }>;
    changes: number[][];
  } {
    const spawned: Array<{ threadRowId: number; cwd: string }> = [];
    const chats: Array<{ chatId: string; executor: string; prompt: string }> = [];
    const changes: number[][] = [];
    const runner = new BoardflowInboxRunner(db, {
      config: { boardflowInbox: { project: 'github.com__owner__repo' } },
      createApi,
      spawnPrepare: async (threadRowId, cwd) => {
        spawned.push({ threadRowId, cwd });
        return { success: true };
      },
      startChat: async (chatId, _cwd, executor, prompt) => {
        chats.push({ chatId, executor, prompt });
        return { success: true };
      },
      onChange: (projectIds) => changes.push(projectIds),
      isProcessAlive: () => true,
      ...overrides,
    });
    return { runner, spawned, chats, changes };
  }

  test('does nothing when the inbox is not configured', async () => {
    const { runner } = makeRunner({ config: {} });
    await runner.tick();
    expect(requests).toEqual([]);
    expect(runner.getStatus().configured).toBe(false);
    expect(resolveBoardflowInboxTarget(db, {})).toBeNull();
  });

  test('polls every page, skips own events, and starts one preparation', async () => {
    pageSize = 2;
    inbox = [
      makeInboxItem('in_1', { createdAt: '2026-12-01T09:00:00Z' }),
      makeInboxItem('in_2', { threadId: 't_q2', createdAt: '2026-12-01T10:00:00Z' }),
      makeInboxItem('in_3', { actorPersonId: 'u_me' }),
    ];
    const { runner, spawned, changes } = makeRunner();
    await runner.tick();

    expect(requests.filter((r) => r.path === '/api/v1/inbox')).toHaveLength(2);
    expect(requests.find((r) => r.path === '/api/v1/inbox')?.search.get('state')).toBe(
      'unacknowledged'
    );
    const threads = listOpenBoardflowInboxThreads(db, projectId);
    expect(threads.map((t) => t.thread.thread_key)).toEqual(['t_q2', 't_q1']);

    // The thread with the oldest item is prepared first, in the primary workspace.
    const t1 = threads.find((t) => t.thread.thread_key === 't_q1')!.thread;
    expect(spawned).toEqual([{ threadRowId: t1.id, cwd: '/work/repo' }]);
    expect(getBoardflowInboxThread(db, t1.id)?.prep_status).toBe('running');
    expect(changes).toEqual([[projectId]]);
    expect(runner.getStatus()).toMatchObject({
      configured: true,
      projectId,
      lastError: null,
    });

    // The next tick does not poll again before the interval, and waits for the running one.
    requests = [];
    await runner.tick();
    expect(requests).toEqual([]);
    expect(spawned).toHaveLength(1);
  });

  test('stores the full text of the messages of new items', async () => {
    threadMessages = [
      { id: 'm_other', body: 'An older message' },
      { id: 'm_in_1', body: 'The full text of the message.\n\nIt has **two** paragraphs.' },
    ];
    inbox = [
      makeInboxItem('in_1'),
      // The message is not in the thread: the excerpt is stored.
      makeInboxItem('in_2', { messageId: 'm_gone' }),
      // The thread is gone.
      makeInboxItem('in_3', { threadId: 't_missing' }),
      // Boardflow fails: tim tries again on the next poll.
      makeInboxItem('in_4', { threadId: 't_down' }),
      // A project update without a thread is not fetched.
      makeInboxItem('in_5', { threadId: null }),
    ];
    const { runner } = makeRunner({
      config: { boardflowInbox: { project: projectId, prepare: false } },
    });
    expect(await runner.poll(projectId)).toBe(true);

    const bodies = Object.fromEntries(
      (
        db.prepare('SELECT board_item_id, message_body FROM boardflow_inbox_item').all() as Array<{
          board_item_id: string;
          message_body: string | null;
        }>
      ).map((row) => [row.board_item_id, row.message_body])
    );
    expect(bodies).toEqual({
      in_1: 'The full text of the message.\n\nIt has **two** paragraphs.',
      in_2: 'Excerpt of in_2',
      in_3: 'Excerpt of in_3',
      in_4: null,
      in_5: null,
    });
    // One read for each thread.
    expect(
      requests
        .filter((r) => r.method === 'GET' && r.path.startsWith('/api/v1/threads/'))
        .map((r) => r.path)
        .sort()
    ).toEqual(['/api/v1/threads/t_down', '/api/v1/threads/t_missing', '/api/v1/threads/t_q1']);

    // The next poll reads only the thread that failed.
    requests = [];
    await runner.poll(projectId);
    expect(
      requests.filter((r) => r.path.startsWith('/api/v1/threads/')).map((r) => r.path)
    ).toEqual(['/api/v1/threads/t_down']);
  });

  test('does not prepare when preparation is off, but runs one that the user asked for', async () => {
    inbox = [makeInboxItem('in_1')];
    const { runner, spawned } = makeRunner({
      config: { boardflowInbox: { project: projectId, prepare: false } },
    });
    await runner.tick();
    expect(spawned).toEqual([]);

    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    db.prepare(`UPDATE boardflow_inbox_thread SET prep_status = 'pending' WHERE id = ?`).run(
      thread.id
    );
    await runner.tick();
    expect(spawned).toEqual([{ threadRowId: thread.id, cwd: '/work/repo' }]);
  });

  test('records a poll error and keeps the stored inbox', async () => {
    const { runner } = makeRunner({
      createApi: async () => new BoardflowApi({ baseUrl: 'http://127.0.0.1:1' }),
    });
    await runner.tick();
    expect(runner.getStatus().lastError).toBeTruthy();

    const noCredentials = makeRunner({ createApi: async () => null }).runner;
    await noCredentials.tick();
    expect(noCredentials.getStatus().lastError).toMatch(/not configured/);
  });

  test('a failed spawn marks the preparation as failed', async () => {
    inbox = [makeInboxItem('in_1')];
    const { runner } = makeRunner({
      spawnPrepare: async () => ({ success: false, error: 'no tim binary' }),
    });
    await runner.tick();
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    expect(thread.prep_status).toBe('failed');
    expect(thread.prep_error).toBe('no tim binary');
  });

  test('reconcile fails dead preparations and cancels handled ones', async () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [makeInboxItem('in_1'), makeInboxItem('in_2', { threadId: 't_q2' })],
      { complete: true }
    );
    queueBoardflowInboxPreparations(db, projectId);
    const first = claimNextBoardflowInboxPreparation(db, projectId)!;
    heartbeatBoardflowInboxPreparation(db, first.id, 4242);

    const killed: number[] = [];
    const { runner } = makeRunner({
      isProcessAlive: () => false,
      killProcess: (pid) => killed.push(pid),
    });
    expect(runner.reconcilePreparations()).toBe(true);
    expect(getBoardflowInboxThread(db, first.id)?.prep_status).toBe('failed');

    // The user handled the second thread in Boardflow while it was being prepared.
    const second = claimNextBoardflowInboxPreparation(db, projectId)!;
    heartbeatBoardflowInboxPreparation(db, second.id, 5151);
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    runner.reconcilePreparations();
    expect(killed).toEqual([5151]);
    expect(getBoardflowInboxThread(db, second.id)?.prep_status).toBe('none');
  });

  test('reconcile cancels a preparation when only items without a message stay open', async () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    queueBoardflowInboxPreparations(db, projectId);
    const thread = claimNextBoardflowInboxPreparation(db, projectId)!;
    heartbeatBoardflowInboxPreparation(db, thread.id, 6262);

    const killed: number[] = [];
    const { runner } = makeRunner({ killProcess: (pid) => killed.push(pid) });
    const statusChange = makeInboxItem('in_2', {
      reason: 'status_change',
      messageId: null,
      eventType: 'thread.status_changed',
    });
    syncBoardflowInboxItems(db, projectId, [statusChange], { complete: true });
    expect(runner.reconcilePreparations()).toBe(true);
    expect(killed).toEqual([6262]);
    expect(getBoardflowInboxThread(db, thread.id)?.prep_status).toBe('none');
  });

  test('starts a chat for a prepared direct mention when the setting is on', async () => {
    inbox = [makeInboxItem('in_1')];
    const { runner, chats } = makeRunner({
      config: {
        boardflowInbox: { project: projectId, autoStartChatForMentions: true },
      },
    });
    await runner.tick();
    expect(chats).toEqual([]);

    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    completeBoardflowInboxPreparation(db, thread.id, {
      summary: 'Alice asks about retries.',
      question: 'Do we retry?',
      draftReply: 'Yes.',
      contextNotes: null,
      needsReply: true,
    });
    await runner.tick();
    expect(chats).toHaveLength(1);
    expect(chats[0].executor).toBe('claude-code');
    expect(chats[0].prompt).toContain(thread.url);
    expect(getBoardflowInboxThread(db, thread.id)?.chat_id).toBe(chats[0].chatId);

    await runner.tick();
    expect(chats).toHaveLength(1);
  });

  test('dismiss acknowledges the open items in Boardflow and locally', async () => {
    inbox = [
      makeInboxItem('in_1'),
      makeInboxItem('in_2'),
      makeInboxItem('in_3', { threadId: 't_q2' }),
    ];
    syncBoardflowInboxItems(db, projectId, inbox, { complete: true });
    const thread = listOpenBoardflowInboxThreads(db, projectId).find(
      (t) => t.thread.thread_key === 't_q1'
    )!.thread;

    const result = await dismissBoardflowInboxThread(db, thread.id, { createApi });
    expect(result).toEqual({ projectId, acknowledged: 2 });
    const ack = requests.find((r) => r.path === '/api/v1/inbox/acknowledge');
    expect(ack?.body).toEqual({ ids: ['in_1', 'in_2'] });
    expect(listOpenBoardflowInboxThreads(db, projectId).map((t) => t.thread.thread_key)).toEqual([
      't_q2',
    ]);
  });

  test('a failed acknowledge keeps the thread in the inbox', async () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    await expect(
      dismissBoardflowInboxThread(db, thread.id, {
        createApi: async () => new BoardflowApi({ baseUrl: 'http://127.0.0.1:1' }),
      })
    ).rejects.toThrow();
    expect(listOpenBoardflowInboxThreads(db, projectId)).toHaveLength(1);
  });

  test('send posts the reply with an idempotency key, then acknowledges the thread', async () => {
    inbox = [makeInboxItem('in_1')];
    syncBoardflowInboxItems(db, projectId, inbox, { complete: true });
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;

    const result = await sendBoardflowInboxReply(db, thread.id, '  Yes, three times.  ', {
      createApi,
      replyToMessageId: 'm_in_1',
    });
    expect(result).toEqual({ projectId, url: `${baseUrl}/threads/t_q1#m_reply` });

    const post = requests.find((r) => r.method === 'POST' && r.path.endsWith('/messages'))!;
    expect(post.body).toEqual({ body: 'Yes, three times.', reply_to_id: 'm_in_1' });
    expect(post.headers.get('idempotency-key')).toBe(
      boardflowReplyIdempotencyKey(thread.id, 'Yes, three times.')
    );
    expect(requests.at(-1)?.path).toBe('/api/v1/inbox/acknowledge');
    expect(getBoardflowInboxThread(db, thread.id)?.reply_url).toBe(result.url);
    expect(listOpenBoardflowInboxThreads(db, projectId)).toEqual([]);
  });

  test('send does not choose a message when the caller gives none', async () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1', { createdAt: '2026-12-01T10:00:00.000Z' }),
        makeInboxItem('in_2', { createdAt: '2026-12-01T11:00:00.000Z' }),
      ],
      { complete: true }
    );
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;

    await sendBoardflowInboxReply(db, thread.id, 'On it.', { createApi });

    const post = requests.find((r) => r.method === 'POST' && r.path.endsWith('/messages'))!;
    expect(post.body).toEqual({ body: 'On it.' });
    expect(listOpenBoardflowInboxThreads(db, projectId)).toEqual([]);
  });

  test('send replies to the message that the caller chose', async () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1', { createdAt: '2026-12-01T10:00:00.000Z' }),
        makeInboxItem('in_2', { createdAt: '2026-12-01T11:00:00.000Z' }),
      ],
      { complete: true }
    );
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;

    await sendBoardflowInboxReply(db, thread.id, 'Done.', {
      createApi,
      replyToMessageId: 'm_in_1',
    });

    const post = requests.find((r) => r.method === 'POST' && r.path.endsWith('/messages'))!;
    expect(post.body).toEqual({ body: 'Done.', reply_to_id: 'm_in_1' });
  });

  test('send rejects a chosen message that is not a reply target of the thread', async () => {
    syncBoardflowInboxItems(
      db,
      projectId,
      [
        makeInboxItem('in_1'),
        makeInboxItem('in_2', { reason: 'assignment', eventType: 'issue.assigned' }),
        makeInboxItem('in_9', { threadId: 't_other' }),
      ],
      { complete: true }
    );
    const thread = listOpenBoardflowInboxThreads(db, projectId).find(
      (t) => t.thread.thread_key === 't_q1'
    )!.thread;

    for (const replyToMessageId of ['m_unknown', 'm_in_2', 'm_in_9']) {
      await expect(
        sendBoardflowInboxReply(db, thread.id, 'Done.', { createApi, replyToMessageId })
      ).rejects.toThrow(/not a message of this inbox thread/);
    }
    expect(requests.some((r) => r.method === 'POST')).toBe(false);
  });

  test('reply targets are newest first, without duplicates or items without a message', () => {
    expect(
      listBoardflowReplyTargets([
        { reason: 'mention', message_id: 'm_1' },
        { reason: 'subscribed_reply', message_id: 'm_2' },
        { reason: 'mention', message_id: 'm_2' },
        { reason: 'subscribed_reply', message_id: null },
        { reason: 'status_change', message_id: 'm_3' },
      ])
    ).toEqual(['m_2', 'm_1']);
    expect(listBoardflowReplyTargets([])).toEqual([]);
  });

  test('send rejects an empty reply and keeps the thread when the post fails', async () => {
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1', { threadId: 't_fail' })], {
      complete: true,
    });
    const thread = listOpenBoardflowInboxThreads(db, projectId)[0].thread;
    await expect(sendBoardflowInboxReply(db, thread.id, '   ', { createApi })).rejects.toThrow(
      /empty/
    );
    await expect(sendBoardflowInboxReply(db, thread.id, 'Hi', { createApi })).rejects.toThrow(
      /archived/
    );
    expect(requests.some((r) => r.path === '/api/v1/inbox/acknowledge')).toBe(false);
    expect(listOpenBoardflowInboxThreads(db, projectId)).toHaveLength(1);
  });

  test('idempotency keys differ for different text', () => {
    expect(boardflowReplyIdempotencyKey(1, 'a')).not.toBe(boardflowReplyIdempotencyKey(1, 'b'));
    expect(boardflowReplyIdempotencyKey(1, 'a')).toBe(boardflowReplyIdempotencyKey(1, 'a'));
  });
});

describe('getBoardflowLinkedPlans', () => {
  test('maps Boardflow issue keys to the first plan that links them', () => {
    const linked = getBoardflowLinkedPlans([
      {
        plan_id: 1,
        uuid: 'u1',
        title: 'First',
        issue: JSON.stringify([
          'https://github.com/acme/repo/issues/3',
          'https://board.example.com/issues/bf-12',
        ]),
      },
      {
        plan_id: 2,
        uuid: 'u2',
        title: 'Second',
        issue: JSON.stringify(['https://board.example.com/issues/BF-12/']),
      },
      {
        plan_id: 3,
        uuid: 'u3',
        title: null,
        issue: JSON.stringify(['https://board.example.com/threads/t_abc123']),
      },
      { plan_id: 4, uuid: 'u4', title: 'No issue', issue: null },
      { plan_id: 5, uuid: 'u5', title: 'Bad JSON', issue: 'not json' },
    ]);
    expect([...linked.entries()]).toEqual([['BF-12', { planId: 1, uuid: 'u1', title: 'First' }]]);
  });
});

describe('getBoardflowPullRequestHref', () => {
  const pr = { repository: 'acme/app', number: 42 };

  test('links to the project of the PR only when the PR page can show it', () => {
    const db = openDatabase(':memory:');
    expect(getBoardflowPullRequestHref(db, pr, 'me')).toBeNull();

    // Boardflow sends the repository in lowercase.
    const prProjectId = getOrCreateProject(db, 'github.com__Acme__App').id;
    expect(getBoardflowPullRequestHref(db, pr, 'me')).toBeNull();

    upsertPrStatus(db, {
      prUrl: 'https://github.com/Acme/App/pull/42',
      owner: 'Acme',
      repo: 'App',
      prNumber: 42,
      author: 'alice',
      title: 'Fix login',
      state: 'open',
      draft: false,
      requestedReviewers: ['Me'],
      lastFetchedAt: '2026-12-01T10:00:00.000Z',
    });
    const href = `/projects/${prProjectId}/prs/42`;
    expect(getBoardflowPullRequestHref(db, pr, 'me')).toBe(href);
    expect(getBoardflowPullRequestHref(db, pr, 'alice')).toBe(href);
    expect(getBoardflowPullRequestHref(db, pr, null)).toBe(href);
    expect(getBoardflowPullRequestHref(db, pr, 'other')).toBeNull();
  });
});
