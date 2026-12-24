import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { launchChat, ChatLaunchError } from '#lib/server/chat_launch.js';
import { listLaunchHosts } from '#lib/server/chat_launch_hosts.js';
import { getServerContext } from '#lib/server/init.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
} from '#lib/server/plans_browser.js';
import {
  getManagedLaunchService,
  getRemoteLaunchClient,
  getRunnerHub,
} from '#lib/server/session_context.js';

/** The trunk chat button follows the host selected by the project's policy. */
export const getTrunkChatOptions = query(
  z.object({ projectId: z.number().int().positive() }),
  async ({ projectId }) => {
    const { db, config } = await getServerContext();
    const hub = getRunnerHub();
    const hostOptions = listLaunchHosts(db, (hostId) => hub?.isOnline(hostId) ?? false, projectId, {
      config,
      serviceAvailable: Boolean(getManagedLaunchService()),
    });
    const { preselected } = hostOptions;
    const isAvailable =
      preselected?.kind === 'provider'
        ? hostOptions.providers.some(
            (choice) => choice.provider === preselected.provider && choice.projectAvailable
          )
        : hostOptions.hosts.some(
            (host) =>
              (preselected?.hostId ? host.hostId === preselected.hostId : host.kind === 'server') &&
              host.projectAvailable
          );
    if (!isAvailable) {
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
    try {
      const { db, config } = await getServerContext();
      const result = await launchChat(
        { projectId, executor, model, initialPrompt, title },
        {
          db,
          config,
          hub: getRunnerHub(),
          remoteLaunchClient: getRemoteLaunchClient(),
          managedLaunches: getManagedLaunchService(),
        }
      );
      return { status: result.status, chatId: result.chatId };
    } catch (err) {
      if (err instanceof ChatLaunchError) error(err.status, err.message);
      throw err;
    }
  }
);
