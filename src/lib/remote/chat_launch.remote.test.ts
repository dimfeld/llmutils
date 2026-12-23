import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(async () => ({ success: true as const })),
}));

let db: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {}, db }),
}));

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

  test('does not accept a parent session', async () => {
    const request = {
      hostId: null,
      projectId,
      executor: 'claude' as const,
      parentChatId: 'other-chat',
      origin: { parentChatId: 'other-chat', sessionAccess: 'all' },
    };
    const result = await invokeCommand(startChatOnHost, request);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(getLaunchedChat(db, result.chatId)).toBeNull();
  });
});
