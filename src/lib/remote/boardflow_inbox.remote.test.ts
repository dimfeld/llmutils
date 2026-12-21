import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand } from '$lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import {
  getBoardflowInboxThread,
  listOpenBoardflowInboxThreads,
  syncBoardflowInboxItems,
} from '$tim/db/boardflow_inbox.js';
import { makeInboxItem } from '$tim/db/boardflow_inbox_test_fixtures.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { SERVER_ONLY_MESSAGE, setRunnerHostPolicy } from '$lib/server/host_policy.test-helpers.js';
import { spawnProjectChatProcess } from '$lib/server/plan_actions.js';

let currentDb: Database;

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: { boardflowInbox: { project: 'github.com__owner__repo' } },
    db: currentDb,
  }),
}));
vi.mock('$lib/server/plan_actions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/server/plan_actions.js')>()),
  spawnProjectChatProcess: vi.fn(async () => ({ success: true })),
}));

import { startBoardflowInboxChat } from './boardflow_inbox.remote.js';

describe('startBoardflowInboxChat', () => {
  let projectId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    currentDb = openDatabase(':memory:');
    projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  afterEach(() => {
    currentDb.close(false);
  });

  function addThread(threadProjectId: number): number {
    syncBoardflowInboxItems(currentDb, threadProjectId, [makeInboxItem('in_1')], {
      complete: true,
    });
    return listOpenBoardflowInboxThreads(currentDb, threadProjectId)[0].thread.id;
  }

  test('starts a chat that waits for the user, and records it', async () => {
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/work/repo',
      workspaceType: 'primary',
    });
    const threadId = addThread(projectId);
    const result = await invokeCommand(startBoardflowInboxChat, {
      threadId,
      executor: 'claude-code',
      model: 'opus',
    });

    expect(getBoardflowInboxThread(currentDb, threadId)?.chat_id).toBe(result.chatId);
    expect(spawnProjectChatProcess).toHaveBeenCalledTimes(1);
    const launch = vi.mocked(spawnProjectChatProcess).mock.calls[0][0];
    expect(launch).toMatchObject({
      chatId: result.chatId,
      cwd: '/work/repo',
      executor: 'claude-code',
      model: 'opus',
    });
    expect(launch.prompt).toContain("Wait for the user's first question");
  });

  test('rejects a thread of a different project, and a project without a workspace', async () => {
    const otherThreadId = addThread(
      getOrCreateProject(currentDb, 'github.com__owner__other', { origin: 'created' }).id
    );
    await expect(
      invokeCommand(startBoardflowInboxChat, { threadId: otherThreadId, executor: 'claude-code' })
    ).rejects.toMatchObject({ status: 404 });

    const threadId = addThread(projectId);
    await expect(
      invokeCommand(startBoardflowInboxChat, { threadId, executor: 'claude-code' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'Project owner/repo is not on the server.' },
    });
    expect(spawnProjectChatProcess).not.toHaveBeenCalled();
  });

  test('rejects a project whose policy names a runner host', async () => {
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/work/repo',
      workspaceType: 'primary',
    });
    setRunnerHostPolicy(currentDb, projectId);
    const threadId = addThread(projectId);
    await expect(
      invokeCommand(startBoardflowInboxChat, { threadId, executor: 'claude-code' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining(SERVER_ONLY_MESSAGE) },
    });
    expect(spawnProjectChatProcess).not.toHaveBeenCalled();
    expect(getBoardflowInboxThread(currentDb, threadId)?.chat_id).toBeNull();
  });
});
