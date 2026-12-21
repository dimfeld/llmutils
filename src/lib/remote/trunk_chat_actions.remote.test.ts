import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeQuery } from '$lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

let currentDb: Database;

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {}, db: currentDb }),
}));

import { getTrunkChatOptions } from './trunk_chat_actions.remote.js';

describe('getTrunkChatOptions', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trunk-chat-'));
    currentDb = openDatabase(':memory:');
  });

  afterEach(async () => {
    currentDb.close(false);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('is available only with a primary workspace', async () => {
    const projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    expect(await invokeQuery(getTrunkChatOptions, { projectId })).toEqual({
      available: false,
      chatExecutorOptions: [],
      chatPrompts: [],
    });

    recordWorkspace(currentDb, { projectId, workspacePath: dir, workspaceType: 'primary' });
    const options = await invokeQuery(getTrunkChatOptions, { projectId });
    expect(options.available).toBe(true);
    expect(options.chatExecutorOptions.length).toBeGreaterThan(0);
  });
});
