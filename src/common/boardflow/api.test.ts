import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { BoardflowApi } from './api.js';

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
