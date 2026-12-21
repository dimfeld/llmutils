import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';

import {
  claimNextBoardflowInboxPreparation,
  getBoardflowInboxThread,
  requestBoardflowInboxPreparation,
  syncBoardflowInboxItems,
} from '../db/boardflow_inbox.js';
import { makeInboxItem } from '../db/boardflow_inbox_test_fixtures.js';
import { openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';

// The agent, the workspace, and the config of the machine are replaced. Everything else is real.
const mocks = vi.hoisted(() => ({
  db: null as unknown,
  workspaceDir: '',
  execute: vi.fn(),
  setupTrunkWorkspace: vi.fn(),
}));

vi.mock('../db/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/database.js')>()),
  getDatabase: () => mocks.db,
}));
vi.mock('../configLoader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configLoader.js')>()),
  loadEffectiveConfig: async () => ({ boardflowInbox: { project: 1 } }),
}));
vi.mock('../executors/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../executors/index.js')>()),
  buildExecutorAndLog: () => ({ execute: mocks.execute }),
}));
vi.mock('../workspace/workspace_setup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/workspace_setup.js')>()),
  setupTrunkWorkspace: mocks.setupTrunkWorkspace,
}));
vi.mock('../../logging/tunnel_client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging/tunnel_client.js')>()),
  isTunnelActive: () => true,
}));

import { handleBoardflowInboxPrepareCommand } from './boardflow_inbox.js';

const OUTPUT = {
  summary: 'Alice asks about retries.',
  question: 'Do we retry?',
  draftReply: 'Yes, three times.',
  contextNotes: 'src/http/retry.ts',
  needsReply: true,
};

describe('handleBoardflowInboxPrepareCommand', () => {
  let server: ReturnType<typeof Bun.serve>;
  let db: Database;
  let projectId: number;
  let threadId: number;
  let readItems: string[];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (req.method === 'PATCH' && pathname.startsWith('/api/v1/inbox/')) {
          readItems.push(pathname.split('/').at(-1)!);
          return Response.json({ data: {} });
        }
        if (pathname === '/api/v1/threads/t_q1') {
          const author = { id: 'a', type: 'person', display_name: 'Alice', label: 'Alice' };
          return Response.json({
            data: {
              id: 't_q1',
              title: 'Retries',
              url: 'https://board.example.com/threads/t_q1',
              author,
              issue: null,
              project: null,
              messages: [
                { id: 'm_in_1', author, body: 'Do we retry on 503?', created_at: '2026-12-01' },
              ],
              messages_truncated: false,
              relationships: [],
            },
          });
        }
        return Response.json(
          { error: { code: 'not_found', message: 'not found' } },
          { status: 404 }
        );
      },
    });
  });

  afterAll(() => {
    void server.stop(true);
  });

  beforeEach(async () => {
    readItems = [];
    db = openDatabase(':memory:');
    mocks.db = db;
    mocks.workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'boardflow-inbox-'));
    mocks.execute.mockReset();
    mocks.setupTrunkWorkspace.mockReset();
    mocks.setupTrunkWorkspace.mockResolvedValue(mocks.workspaceDir);
    vi.stubEnv('BOARD_URL', `http://localhost:${server.port}`);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    syncBoardflowInboxItems(db, projectId, [makeInboxItem('in_1')], { complete: true });
    threadId = (db.prepare('SELECT id FROM boardflow_inbox_thread').get() as { id: number }).id;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(mocks.workspaceDir, { recursive: true, force: true });
  });

  function claim(instructions?: string): void {
    requestBoardflowInboxPreparation(db, threadId, instructions);
    claimNextBoardflowInboxPreparation(db, projectId);
  }

  test('runs the agent in the workspace and stores its result', async () => {
    mocks.execute.mockResolvedValue({ content: JSON.stringify(OUTPUT) });
    claim('Say that we retry three times');
    await handleBoardflowInboxPrepareCommand(String(threadId), {});

    const prompt = mocks.execute.mock.calls[0][0] as string;
    expect(prompt).toContain('Do we retry on 503?');
    expect(prompt).toContain('Say that we retry three times');
    expect(readItems).toEqual(['in_1']);
    expect(getBoardflowInboxThread(db, threadId)).toMatchObject({
      prep_status: 'ready',
      summary: OUTPUT.summary,
      draft_reply: OUTPUT.draftReply,
      needs_reply: 1,
      prep_unseen: 1,
      prep_pid: null,
    });

    // A second run with instructions gets the first draft.
    claim('Make it shorter');
    await handleBoardflowInboxPrepareCommand(String(threadId), {});
    expect(mocks.execute.mock.calls[1][0]).toContain(OUTPUT.draftReply);
  });

  test.each([
    ['the agent fails', () => mocks.execute.mockRejectedValue(new Error('agent crashed'))],
    ['the output is not valid', () => mocks.execute.mockResolvedValue('agent crashed')],
    [
      'no workspace is free',
      () => mocks.setupTrunkWorkspace.mockRejectedValue(new Error('agent crashed')),
    ],
  ])('marks the preparation as failed when %s', async (_name, arrange) => {
    arrange();
    claim();
    await expect(handleBoardflowInboxPrepareCommand(String(threadId), {})).rejects.toThrow();
    const thread = getBoardflowInboxThread(db, threadId)!;
    expect(thread.prep_status).toBe('failed');
    expect(thread.prep_error).toBeTruthy();
    expect(thread.prep_unseen).toBe(1);
  });

  test('rejects a wrong ID and a preparation that the server did not start', async () => {
    await expect(handleBoardflowInboxPrepareCommand('abc', {})).rejects.toThrow(/Invalid/);
    await expect(handleBoardflowInboxPrepareCommand('999', {})).rejects.toThrow(/not found/);
    await expect(handleBoardflowInboxPrepareCommand(String(threadId), {})).rejects.toThrow(
      /is not running/
    );
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
