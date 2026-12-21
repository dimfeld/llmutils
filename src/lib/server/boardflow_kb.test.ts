import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { BoardflowApi } from '$common/boardflow/api.js';
import {
  completeBoardflowKbRun,
  failBoardflowKbRun,
  getActiveBoardflowKbRun,
  getBoardflowKbRun,
  heartbeatBoardflowKbRun,
  requestBoardflowKbRun,
  startManualBoardflowKbRun,
} from '$tim/db/boardflow_kb_run.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

import {
  clearHostPolicy,
  getSkipMessages,
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
} from './host_policy.test-helpers.js';
import { BoardflowKbRunner, type BoardflowKbRunnerOptions } from './boardflow_kb.js';

describe('BoardflowKbRunner', () => {
  let db: Database;
  let projectId: number;
  let queue: string[];
  let queueReads: number;
  let spawned: Array<{ runId: number; cwd: string }>;

  function makeRunner(overrides: BoardflowKbRunnerOptions = {}): BoardflowKbRunner {
    return new BoardflowKbRunner(db, {
      listPendingItemIds: async () => {
        queueReads++;
        return [...queue];
      },
      spawnRun: async (runId, cwd) => {
        spawned.push({ runId, cwd });
        // The command stores its PID when it starts.
        heartbeatBoardflowKbRun(db, runId, 1234);
        return { success: true };
      },
      isProcessAlive: () => true,
      ...overrides,
    });
  }

  function request(eventId: string, prompt = 'Integrate the queue'): void {
    requestBoardflowKbRun(db, { projectId, prompt, eventId });
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
    queue = ['kbi_1', 'kbi_2'];
    queueReads = 0;
    spawned = [];
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
  });

  test('does not read the queue without a request', async () => {
    await makeRunner().tick();
    expect(queueReads).toBe(0);
    expect(spawned).toEqual([]);
  });

  test('starts one run in the primary workspace for all items', async () => {
    request('ev_1');
    request('ev_2', 'Newest prompt');
    await makeRunner().tick();

    const run = getActiveBoardflowKbRun(db, 'running')!;
    expect(spawned).toEqual([{ runId: run.id, cwd: '/work/repo' }]);
    expect(run).toMatchObject({ prompt: 'Newest prompt', item_ids: '["kbi_1","kbi_2"]' });
    expect(getActiveBoardflowKbRun(db, 'pending')).toBeNull();
  });

  test('keeps the pending run unchanged while the policy names a runner host', async () => {
    request('ev_1');
    const pending = getActiveBoardflowKbRun(db, 'pending')!;
    setRunnerHostPolicy(db, projectId, 'default');
    const runner = makeRunner();
    await runner.tick();
    // An empty queue does not mark the run as skipped.
    queue = [];
    await runner.tick();
    expect(queueReads).toBe(0);
    expect(spawned).toEqual([]);
    expect(getBoardflowKbRun(db, pending.id)).toEqual(pending);
    expect(getSkipMessages(vi.mocked(console.info))).toEqual([
      expect.stringContaining(SERVER_ONLY_MESSAGE),
    ]);

    queue = ['kbi_1'];
    clearHostPolicy(db, projectId);
    await runner.tick();
    expect(spawned).toEqual([{ runId: pending.id, cwd: '/work/repo' }]);
  });

  test('a manual run starts without a webhook and prevents concurrent runs', async () => {
    const manualRequest = { projectId, prompt: 'Stored prompt', itemIds: queue, pid: 1234 };
    const run = startManualBoardflowKbRun(db, manualRequest)!;
    expect(run).toMatchObject({
      status: 'running',
      event_id: null,
      prompt: 'Stored prompt',
      pid: 1234,
      item_ids: '["kbi_1","kbi_2"]',
    });
    request('ev_1');
    expect(startManualBoardflowKbRun(db, manualRequest)).toBeNull();
    const runner = makeRunner();
    await runner.tick();
    expect(spawned).toEqual([]);
    expect(getActiveBoardflowKbRun(db, 'pending')?.event_id).toBe('ev_1');

    expect(completeBoardflowKbRun(db, run.id)).toBe(true);
    await runner.tick();
    expect(spawned).toHaveLength(1);
  });

  test('starts no agent when the queue is empty', async () => {
    queue = [];
    request('ev_1');
    const id = getActiveBoardflowKbRun(db, 'pending')!.id;
    await makeRunner().tick();
    expect(spawned).toEqual([]);
    expect(getBoardflowKbRun(db, id)?.status).toBe('skipped');
  });

  test('postpones a request until the active run finishes', async () => {
    const runner = makeRunner();
    request('ev_1');
    await runner.tick();
    const firstId = spawned[0].runId;

    request('ev_2', 'Second prompt');
    await runner.tick();
    expect(spawned).toHaveLength(1);

    queue = ['kbi_3'];
    expect(completeBoardflowKbRun(db, firstId)).toBe(true);
    await runner.tick();
    expect(spawned).toHaveLength(2);
    expect(getActiveBoardflowKbRun(db, 'running')?.prompt).toBe('Second prompt');
  });

  test('checks the queue again after each run until it is empty', async () => {
    const runner = makeRunner();
    request('ev_1');
    await runner.tick();

    queue = ['kbi_2'];
    completeBoardflowKbRun(db, spawned[0].runId);
    await runner.tick();
    expect(spawned).toHaveLength(2);
    expect(getActiveBoardflowKbRun(db, 'running')?.prompt).toBe('Integrate the queue');

    queue = [];
    completeBoardflowKbRun(db, spawned[1].runId);
    await runner.tick();
    expect(spawned).toHaveLength(2);
    expect(getActiveBoardflowKbRun(db, 'pending')).toBeNull();
  });

  test('stops after a run without progress, and starts again for a new event', async () => {
    const runner = makeRunner();
    request('ev_1');
    await runner.tick();
    completeBoardflowKbRun(db, spawned[0].runId);
    await runner.tick();
    await runner.tick();
    expect(spawned).toHaveLength(1);
    expect(getActiveBoardflowKbRun(db, 'pending')).toBeNull();

    request('ev_2');
    await runner.tick();
    expect(spawned).toHaveLength(2);
  });

  test('a failed run does not repeat, but a waiting request still runs', async () => {
    const runner = makeRunner();
    request('ev_1');
    await runner.tick();
    failBoardflowKbRun(db, spawned[0].runId, 'broken');
    await runner.tick();
    expect(spawned).toHaveLength(1);

    request('ev_2');
    await runner.tick();
    request('ev_3');
    failBoardflowKbRun(db, spawned[1].runId, 'broken');
    await runner.tick();
    expect(spawned).toHaveLength(3);
  });

  test('keeps a request that comes while the empty queue is read', async () => {
    request('ev_1');
    const runner = makeRunner({
      listPendingItemIds: async () => {
        request('ev_2');
        return [];
      },
    });
    await runner.tick();
    expect(getActiveBoardflowKbRun(db, 'pending')?.event_id).toBe('ev_2');
  });

  test('keeps the request and waits when the queue cannot be read', async () => {
    let now = new Date('2026-12-15T12:00:00Z');
    let reads = 0;
    request('ev_1');
    const runner = makeRunner({
      now: () => now,
      listPendingItemIds: async () => {
        reads++;
        if (reads === 1) throw new Error('down');
        return queue;
      },
    });
    await runner.tick();
    await runner.tick();
    expect(reads).toBe(1);
    expect(getActiveBoardflowKbRun(db, 'pending')).not.toBeNull();

    now = new Date(now.getTime() + 60_000);
    await runner.tick();
    expect(spawned).toHaveLength(1);
  });

  test('a run whose process is gone fails and does not block the next request', async () => {
    let alive = true;
    const runner = makeRunner({ isProcessAlive: () => alive });
    request('ev_1');
    await runner.tick();
    request('ev_2');
    alive = false;
    await runner.tick();
    expect(getBoardflowKbRun(db, spawned[0].runId)?.status).toBe('failed');
    expect(spawned).toHaveLength(2);
    // The old process cannot finish the run any more.
    expect(completeBoardflowKbRun(db, spawned[0].runId)).toBe(false);
  });

  test('a run without new heartbeats fails although its PID exists', async () => {
    const runner = makeRunner();
    request('ev_1');
    await runner.tick();
    for (let i = 0; i < 20; i++) await runner.tick();
    expect(getActiveBoardflowKbRun(db, 'running')).not.toBeNull();
    await runner.tick();
    expect(getActiveBoardflowKbRun(db, 'running')).toBeNull();
  });

  test('a run that could not start is failed', async () => {
    request('ev_1');
    const id = getActiveBoardflowKbRun(db, 'pending')!.id;
    await makeRunner({ spawnRun: async () => ({ success: false, error: 'no tim' }) }).tick();
    expect(getBoardflowKbRun(db, id)).toMatchObject({ status: 'failed', note: 'no tim' });
  });

  test('the API client reads the stored prompt and all pages of pending items', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === 'GET' && url.pathname === '/api/v1/prompts/kb_integration') {
          return Response.json({ data: { body: 'Integrate the queue.\n' } });
        }
        if (
          url.pathname !== '/api/v1/kb/integrations' ||
          url.searchParams.get('state') !== 'pending'
        ) {
          return new Response('{}', { status: 404 });
        }
        return url.searchParams.get('cursor') === 'next'
          ? Response.json({ data: [{ id: 'kbi_2', state: 'pending' }], next_cursor: null })
          : Response.json({ data: [{ id: 'kbi_1', state: 'pending' }], next_cursor: 'next' });
      },
    });
    try {
      const api = new BoardflowApi({ baseUrl: `http://localhost:${server.port}` });
      expect(await api.getKbIntegrationPrompt()).toBe('Integrate the queue.\n');
      const items = await api.listPendingKbIntegrations();
      expect(items.map((item) => item.id)).toEqual(['kbi_1', 'kbi_2']);
    } finally {
      await server.stop(true);
    }
  });
});
