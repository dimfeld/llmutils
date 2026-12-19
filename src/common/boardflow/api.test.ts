import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { BoardflowApi, type BoardflowThreadSummary } from './api.js';
import { FakeBoardflow } from './test_helpers.js';

describe('BoardflowApi', () => {
  let server: ReturnType<typeof Bun.serve>;
  const patches: Array<{ path: string; body: { acknowledged?: boolean; others?: string[] } }> = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        if (req.method === 'PATCH') {
          patches.push({
            path: pathname,
            body: (await req.json()) as { acknowledged?: boolean; others?: string[] },
          });
          return Response.json({ data: {} });
        }
        await Bun.sleep(2_000);
        return Response.json({ data: {} });
      },
    });
  });

  afterAll(() => {
    void server.stop(true);
  });

  test('a request that gets no answer fails', async () => {
    const api = new BoardflowApi({ baseUrl: `http://localhost:${server.port}` }, { timeoutMs: 50 });
    await expect(api.me()).rejects.toThrow(/GET \/me did not answer in 0\.05 seconds/);
  });

  test('unacknowledges many items with few requests', async () => {
    const api = new BoardflowApi({ baseUrl: `http://localhost:${server.port}` });
    await api.unacknowledgeInboxItems([]);
    expect(patches).toEqual([]);

    const ids = Array.from({ length: 501 }, (_, index) => `in_${index}`);
    await api.unacknowledgeInboxItems(ids);
    expect(patches.map((patch) => patch.path)).toEqual([
      '/api/v1/inbox/in_0',
      '/api/v1/inbox/in_500',
    ]);
    expect(patches[0].body).toEqual({ acknowledged: false, others: ids.slice(1, 500) });
    expect(patches[1].body).toEqual({ acknowledged: false });
  });
});

describe('BoardflowApi issues and projects', () => {
  let boardflow: FakeBoardflow;
  let api: BoardflowApi;

  beforeEach(() => {
    boardflow = new FakeBoardflow();
    api = new BoardflowApi({ baseUrl: boardflow.url });
  });

  afterEach(() => boardflow.stop());

  test('lists the projects of all pages, and the people', async () => {
    expect((await api.listProjects()).map(({ id }) => id)).toEqual(['p_one', 'p_two']);
    expect((await api.listPeople()).map(({ id }) => id)).toEqual(['u_one', 'u_two']);
  });

  test('a retry with the same key after a lost response makes no second issue', async () => {
    const input = { title: 'A', body: 'B', status: 'triage', project_id: 'p_one' } as const;
    const create = (title: string): Promise<BoardflowThreadSummary> =>
      api.createIssue({ ...input, title }, { idempotencyKey: 'key-1' });
    boardflow.loseNextResponse = true;
    await expect(create('A')).rejects.toThrow('The response was lost');
    expect(await create('A')).toMatchObject({
      issue: { identifier: 'BF-1' },
      url: `${boardflow.url}/issues/BF-1`,
    });
    expect(boardflow.created).toEqual([{ path: '/issues', body: input, idempotencyKey: 'key-1' }]);
    await expect(create('C')).rejects.toMatchObject({
      status: 422,
      code: 'idempotency_key_reused',
    });
  });

  test('posts an update of a project', async () => {
    const input = { body: 'Done', progress: 50 };
    const update = await api.postProjectUpdate('p_two', input, { idempotencyKey: 'key-2' });
    expect(update).toMatchObject({ project_id: 'p_two', url: expect.stringContaining('p_two') });
    expect(boardflow.created).toEqual([
      { path: '/projects/p_two/updates', body: input, idempotencyKey: 'key-2' },
    ]);
  });
});
