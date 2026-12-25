import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import {
  getAgentConversation,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
} from '$tim/db/agent_conversation.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { upsertPrStatus } from '$tim/db/pr_status.js';
import { recordWorkspace } from '$tim/db/workspace.js';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(async () => ({ success: true as const })),
}));

let db: Database;
let enqueued: unknown[] = [];

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: { managedMachines: { provider: 'sprites' } }, db }),
}));

vi.mock('#lib/server/session_context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/session_context.js')>();
  return {
    ...actual,
    getManagedLaunchService: () => ({
      enqueueLaunch: (input: unknown) => enqueued.push(input),
    }),
  };
});

vi.mock('#lib/server/plan_actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/plan_actions.js')>();
  return { ...actual, spawnProjectChatProcess: spawnMock };
});

import { startChatOnHost } from './chat_launch.remote.js';

describe('startChatOnHost', () => {
  let dir: string;
  let projectId: number;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-launch-remote-'));
    db = openDatabase(':memory:');
    spawnMock.mockClear();
    enqueued = [];
    projectId = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' }).id;
    recordWorkspace(db, {
      projectId,
      taskId: 'primary',
      workspacePath: dir,
      workspaceType: 'primary',
    });
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('records the access level', async () => {
    const result = await invokeCommand(startChatOnHost, {
      hostId: null,
      projectId,
      executor: 'claude',
      sessionAccess: 'all',
    });
    expect(getLaunchedChat(db, result.chatId)).toMatchObject({
      session_access: 'all',
      parent_chat_id: null,
      project_id: projectId,
    });
  });

  test('does not accept a parent session or an agent grant', async () => {
    const agent = getOrCreateGlobalAgent(db);
    const conversation = getOrCreateMainConversation(db, agent.id, {
      title: 'Overseer',
      provider: 'codex',
      model: null,
      workingDirectory: dir,
    });
    const request = {
      hostId: null,
      projectId,
      executor: 'claude' as const,
      parentChatId: 'other-chat',
      agentId: agent.id,
      agentConversationId: conversation.id,
      origin: { parentChatId: 'other-chat', agentConversationId: conversation.id },
    };
    const result = await invokeCommand(startChatOnHost, request);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]?.[0]).not.toHaveProperty('sessionTools');
    // Only the record of the project of the chat, without a permission.
    expect(getLaunchedChat(db, result.chatId)).toMatchObject({
      project_id: projectId,
      parent_chat_id: null,
      session_access: null,
      agent_id: null,
    });
    expect(getAgentConversation(db, conversation.id)?.chat_id).toBeNull();

    for (const sessionAccess of ['agent', 'project']) {
      await expect(
        invokeCommand(startChatOnHost, { ...request, sessionAccess: sessionAccess as 'all' })
      ).rejects.toThrow();
    }
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  test('reads the pull request of the project for a managed chat', async () => {
    db.prepare("UPDATE project SET remote_url = 'git@github.com:acme/app.git'").run();
    db.prepare('UPDATE project SET repository_id = ?').run('github.com__acme__app');
    upsertPrStatus(db, {
      prUrl: 'https://github.com/acme/app/pull/7',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
      title: 'Add a feature',
      state: 'open',
      draft: false,
      headBranch: 'feature',
      lastFetchedAt: new Date().toISOString(),
    });
    const request = { hostId: null, projectId, executor: 'claude' as const };

    await expect(
      invokeCommand(startChatOnHost, { ...request, provider: 'sprites', prNumber: 8 })
    ).rejects.toMatchObject({ status: 400, body: { message: 'Pull request 8 is not known.' } });
    await expect(invokeCommand(startChatOnHost, { ...request, prNumber: 7 })).rejects.toMatchObject(
      { status: 400 }
    );
    await invokeCommand(startChatOnHost, { ...request, provider: 'sprites', prNumber: 7 });

    expect(enqueued).toEqual([
      expect.objectContaining({
        target: {
          kind: 'project_chat',
          pullRequest: {
            number: 7,
            headBranch: 'feature',
            url: 'https://github.com/acme/app/pull/7',
            title: 'Add a feature',
          },
        },
      }),
    ]);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
