import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import {
  ChatLaunchError,
  launchChat,
  listHostDirectories as listHostDirectoriesOnHost,
  type ChatLaunchDeps,
  type HostDirectoryList,
} from '$lib/server/chat_launch.js';
import { listChatLaunchHosts } from '$lib/server/chat_launch_hosts.js';
import { getServerContext } from '$lib/server/init.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
} from '$lib/server/plans_browser.js';
import { getRemoteLaunchClient, getRunnerHub } from '$lib/server/session_context.js';
import { listHosts } from '$tim/db/host.js';
import { SESSION_ACCESS_LEVELS } from '$tim/db/launched_chat.js';
import { listRecentDirectories } from '$tim/db/recent_directory.js';
import { CHAT_LAUNCH_EXECUTORS } from '$tim/launch/launch_request.js';

async function launchDeps(): Promise<ChatLaunchDeps> {
  const { db } = await getServerContext();
  return { db, hub: getRunnerHub(), remoteLaunchClient: getRemoteLaunchClient() };
}

/**
 * The data of the new chat dialog: the hosts with their availability, and the chat options and
 * saved prompts of the project (or the global defaults without a project).
 */
export const getChatLaunchOptions = query(
  z.object({ projectId: z.number().int().positive().optional() }),
  async ({ projectId }) => {
    const { db, hub } = await launchDeps();
    const hostOptions = listChatLaunchHosts(
      db,
      (hostId) => hub?.isOnline(hostId) ?? false,
      projectId
    );
    const [chatExecutorOptions, chatPrompts] = await Promise.all([
      loadChatExecutorOptionsForProject(db, projectId ?? 'all'),
      loadChatPromptsForProject(db, projectId ?? 'all'),
    ]);
    return { ...hostOptions, chatExecutorOptions, chatPrompts };
  }
);

const hostIdSchema = z.string().min(1).nullable();

/**
 * Start a project chat or a directory chat on the server or on a connected runner host.
 * `sessionAccess` permits the chat to use the session tools. No component of the web interface
 * sends it. A caller cannot select a parent session: only the session tools set it.
 */
export const startChatOnHost = command(
  z.object({
    hostId: hostIdSchema,
    projectId: z.number().int().positive().optional(),
    directory: z.string().trim().min(1).optional(),
    executor: z.enum(CHAT_LAUNCH_EXECUTORS),
    model: z.string().min(1).optional(),
    initialPrompt: z.string().max(100_000).optional(),
    title: z.string().trim().max(200).optional(),
    sessionAccess: z.enum(SESSION_ACCESS_LEVELS).optional(),
  }),
  async ({ sessionAccess, ...request }) => {
    try {
      return await launchChat(
        { ...request, ...(sessionAccess ? { origin: { sessionAccess } } : {}) },
        await launchDeps()
      );
    } catch (err) {
      if (err instanceof ChatLaunchError) error(err.status, err.message);
      throw err;
    }
  }
);

/**
 * The subdirectories that complete a partial path on a host, for the directory autocomplete.
 * A command, so that each request reads the host again and nothing is cached.
 */
export const listHostDirectories = command(
  z.object({ hostId: hostIdSchema, input: z.string().max(4096) }),
  async ({ hostId, input }): Promise<HostDirectoryList> =>
    listHostDirectoriesOnHost(hostId, input, await launchDeps())
);

/** The directories of the last directory chats that the web interface started on a host. */
export const getRecentDirectories = command(
  z.object({ hostId: hostIdSchema }),
  async ({ hostId }): Promise<string[]> => {
    const { db } = await getServerContext();
    const id = hostId ?? listHosts(db).find((host) => host.kind === 'server')?.host_id ?? null;
    return id ? listRecentDirectories(db, id).map((row) => row.path) : [];
  }
);
