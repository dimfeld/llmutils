import { randomUUID } from 'node:crypto';
import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { spawnTrunkChatProcess } from '$lib/server/plan_actions.js';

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
