import { randomUUID } from 'node:crypto';
import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
} from '$lib/server/plans_browser.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { spawnTrunkChatProcess } from '$lib/server/plan_actions.js';

/** The data for the Trunk Chat button. A project without a primary workspace has no trunk chats. */
export const getTrunkChatOptions = query(
  z.object({ projectId: z.number().int().positive() }),
  async ({ projectId }) => {
    const { db } = await getServerContext();
    if (!getPrimaryWorkspacePath(db, projectId)) {
      return { available: false, chatExecutorOptions: [], chatPrompts: [] };
    }
    const [chatExecutorOptions, chatPrompts] = await Promise.all([
      loadChatExecutorOptionsForProject(db, projectId),
      loadChatPromptsForProject(db, projectId),
    ]);
    return { available: true, chatExecutorOptions, chatPrompts };
  }
);

const startTrunkChatSchema = z.object({
  projectId: z.number().int().positive(),
  executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
  model: z.string().min(1).optional(),
  initialPrompt: z.string().max(100_000).optional(),
  title: z.string().trim().max(200).optional(),
});

export const startTrunkChat = command(
  startTrunkChatSchema,
  async ({ projectId, executor, model, initialPrompt, title }) => {
    const { db } = await getServerContext();
    const cwd = getPrimaryWorkspacePath(db, projectId);
    if (!cwd) error(400, 'Project has no primary workspace');

    const chatId = randomUUID();
    const result = await spawnTrunkChatProcess(chatId, cwd, executor, model, {
      initialPrompt,
      ...(title ? { title } : {}),
    });
    if (!result.success) error(500, result.error);
    return { status: 'started' as const, chatId };
  }
);
