import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { BoardflowIssueTrackerClient } from './boardflow.js';

interface RecordedRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Headers;
  body: any;
}

const actor = (name: string, handle: string) => ({
  id: `a_${handle}`,
  type: 'person',
  display_name: name,
  person: { id: `u_${handle}`, display_name: name, handle },
  label: name,
});

function makeThread(overrides: Record<string, any> = {}): any {
  return {
    id: 't_issue12',
    title: 'Fix login',
    url: 'https://ignored.example/threads/t_issue12',
    author: actor('Dan', 'dan'),
    project: { id: 'p_proj', name: 'Auth', status: 'active' },
    labels: [{ id: 'l_1', name: 'bug', color: 'red' }],
    issue: {
      number: 12,
      identifier: 'BF-12',
      status: 'open',
      priority: 'high',
      category: 'bug',
      assignee: { id: 'u_sam', display_name: 'Sam', handle: 'sam' },
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    },
    created_at: '2026-01-01T00:00:00Z',
    last_activity_at: '2026-01-02T00:00:00Z',
    version: 4,
    messages: [
      {
        id: 'm_0',
        thread_id: 't_issue12',
        position: 0,
        author: actor('Dan', 'dan'),
        body: 'Login fails on Safari.',
        created_at: '2026-01-01T00:00:00Z',
        edited_at: null,
        url: 'https://ignored.example/threads/t_issue12#m_0',
      },
      {
        id: 'm_1',
        thread_id: 't_issue12',
        position: 1,
        author: actor('Sam', 'sam'),
        body: 'I can reproduce it.',
        created_at: '2026-01-01T01:00:00Z',
        edited_at: null,
        url: 'https://ignored.example/threads/t_issue12#m_1',
      },
    ],
    messages_truncated: false,
    relationships: [
      {
        id: 'rl_1',
        type: 'blocked_by',
        thread: {
          id: 't_issue3',
          title: 'Upgrade auth library',
          url: 'https://ignored.example/threads/t_issue3',
          issue: { identifier: 'BF-3', status: 'open' },
        },
      },
      {
        id: 'rl_2',
        type: 'related',
        thread: {
          id: 't_disc',
          title: 'A discussion',
          url: 'https://ignored.example/threads/t_disc',
          issue: null,
        },
      },
    ],
    ...overrides,
  };
}

describe('BoardflowIssueTrackerClient', () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let requests: RecordedRequest[];
  let thread: any;
  let patchStatus: number[];
  let mePerson: { id: string; display_name: string; handle: string } | null;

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

        if (req.method === 'GET' && url.pathname === '/api/v1/threads/BF-12') {
          return json({ data: thread });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/threads/t_disc') {
          return json({ data: { ...thread, id: 't_disc', issue: null } });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/threads/t_issue12/messages') {
          const allMessages = makeThread().messages;
          const cursor = url.searchParams.get('cursor');
          return cursor
            ? json({ data: [allMessages[1]], next_cursor: null })
            : json({ data: [allMessages[0]], next_cursor: 'page2' });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/projects/p_proj') {
          return json({ data: { id: 'p_proj', name: 'Auth', description: 'Auth work' } });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/issues') {
          return json({
            data: [makeThread({ messages: undefined }), { ...makeThread(), issue: null }],
            next_cursor: null,
          });
        }
        if (req.method === 'PATCH' && url.pathname === '/api/v1/issues/BF-12') {
          const status = patchStatus.shift() ?? 200;
          if (status !== 200) {
            return json({ error: { code: 'version_conflict', message: 'stale' } }, status);
          }
          thread = makeThread({ issue: { ...thread.issue, status: body.status } });
          return json({ data: thread });
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/me') {
          return json({ data: { actor: actor('Dan', 'dan'), person: mePerson } });
        }
        if (url.pathname === '/api/v1/threads/BF-403') {
          return new Response(null, { status: 302, headers: { location: '/login' } });
        }
        return json({ error: { code: 'not_found', message: 'Not found' } }, 404);
      },
    });
    baseUrl = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
  });

  beforeEach(() => {
    requests = [];
    thread = makeThread();
    patchStatus = [];
    mePerson = { id: 'u_dan', display_name: 'Dan', handle: 'dan' };
  });

  function makeClient(): BoardflowIssueTrackerClient {
    return new BoardflowIssueTrackerClient({
      type: 'boardflow',
      boardflow: { baseUrl, clientId: 'cid', clientSecret: 'secret' },
    });
  }

  test('fetchIssue maps the thread, comments, blockers and project', async () => {
    const result = await makeClient().fetchIssue('https://board.deviceflow.com/issues/bf-12');

    expect(result.issue).toMatchObject({
      id: 't_issue12',
      number: 'BF-12',
      title: 'Fix login',
      body: 'Login fails on Safari.',
      htmlUrl: `${baseUrl}/issues/BF-12`,
      state: 'open',
      user: { id: 'u_dan', login: 'dan', name: 'Dan' },
      assignees: [{ id: 'u_sam', login: 'sam', name: 'Sam' }],
      labels: [{ id: 'l_1', name: 'bug', color: 'red' }],
      blockedBy: [
        {
          id: 't_issue3',
          identifier: 'BF-3',
          title: 'Upgrade auth library',
          url: `${baseUrl}/issues/BF-3`,
        },
      ],
      project: { name: 'Auth', description: 'Auth work' },
    });
    expect(result.comments).toEqual([
      expect.objectContaining({
        id: 'm_1',
        body: 'I can reproduce it.',
        user: expect.objectContaining({ login: 'sam' }),
      }),
    ]);

    const first = requests[0];
    expect(first.headers.get('CF-Access-Client-Id')).toBe('cid');
    expect(first.headers.get('CF-Access-Client-Secret')).toBe('secret');
  });

  test('fetchIssue pages through messages when the detail is truncated', async () => {
    thread = makeThread({ messages: [], messages_truncated: true });
    const result = await makeClient().fetchIssue('BF-12');

    expect(result.issue.body).toBe('Login fails on Safari.');
    expect(result.comments.map((comment) => comment.id)).toEqual(['m_1']);
    const messageRequests = requests.filter((request) => request.path.endsWith('/messages'));
    expect(messageRequests.map((request) => request.search.get('cursor'))).toEqual([null, 'page2']);
  });

  test('fetchIssue rejects threads that are not issues', async () => {
    await expect(makeClient().fetchIssue('t_disc')).rejects.toThrow(/discussion, not an issue/);
  });

  test('fetchIssue explains a Cloudflare Access redirect', async () => {
    await expect(makeClient().fetchIssue('BF-403')).rejects.toThrow(/rejected the credentials/);
  });

  test('fetchAllOpenIssues asks for open statuses and skips non-issues', async () => {
    const issues = await makeClient().fetchAllOpenIssues();

    expect(issues.map((issue) => issue.number)).toEqual(['BF-12']);
    expect(requests[0].search.get('status')).toBe('triage,open,in_progress,in_review,blocked');
  });

  test('transitionIssueToInProgressIfReady moves an open issue to in_progress', async () => {
    const result = await makeClient().transitionIssueToInProgressIfReady('BF-12');

    expect(result).toEqual({
      identifier: 'BF-12',
      fromState: 'open',
      toState: 'in_progress',
      changed: true,
    });
    const patch = requests.find((request) => request.method === 'PATCH');
    expect(patch?.body).toEqual({ version: 4, status: 'in_progress' });
    expect(requests.some((request) => request.path === '/api/v1/me')).toBe(false);
  });

  test('transitionIssueToInProgressIfReady assigns an unassigned issue to the caller', async () => {
    thread = makeThread({ issue: { ...makeThread().issue, assignee: null } });
    const result = await makeClient().transitionIssueToInProgressIfReady('BF-12');

    expect(result).toEqual({
      identifier: 'BF-12',
      fromState: 'open',
      toState: 'in_progress',
      changed: true,
      assignedTo: 'Dan',
    });
    const patch = requests.find((request) => request.method === 'PATCH');
    expect(patch?.body).toEqual({
      version: 4,
      status: 'in_progress',
      assignee_person_id: 'u_dan',
    });
  });

  test('transitionIssueToInProgressIfReady leaves the issue unassigned for a team automation', async () => {
    thread = makeThread({ issue: { ...makeThread().issue, assignee: null } });
    mePerson = null;
    const result = await makeClient().transitionIssueToInProgressIfReady('BF-12');

    expect(result.changed).toBe(true);
    expect(result.assignedTo).toBeUndefined();
    const patch = requests.find((request) => request.method === 'PATCH');
    expect(patch?.body).toEqual({ version: 4, status: 'in_progress' });
  });

  test('transitionIssueToInProgressIfReady retries once after a version conflict', async () => {
    patchStatus = [409];
    const result = await makeClient().transitionIssueToInProgressIfReady('BF-12');

    expect(result.changed).toBe(true);
    expect(requests.filter((request) => request.method === 'PATCH')).toHaveLength(2);
  });

  test('transitionIssueToInProgressIfReady leaves started issues unchanged', async () => {
    thread = makeThread({ issue: { ...makeThread().issue, status: 'in_review' } });
    const result = await makeClient().transitionIssueToInProgressIfReady('BF-12');

    expect(result).toEqual({
      identifier: 'BF-12',
      fromState: 'in_review',
      changed: false,
      reason: 'not-ready-state',
    });
    expect(requests.some((request) => request.method === 'PATCH')).toBe(false);
  });

  test('the constructor requires credentials', () => {
    expect(() => new BoardflowIssueTrackerClient({ type: 'boardflow' })).toThrow(/BOARD_URL/);
  });
});
