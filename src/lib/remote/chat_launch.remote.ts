import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import {
  ChatLaunchError,
  launchChat,
  listHostDirectories as listHostDirectoriesOnHost,
  type ChatLaunchDeps,
  type HostDirectoryList,
  type LaunchChatRequest,
} from '#lib/server/chat_launch.js';
import { listLaunchHosts } from '#lib/server/chat_launch_hosts.js';
import { getManagedChatStatus } from '#lib/server/ephemeral/managed_launch_service.js';
import { getLinkedPlanIssueUrls } from '#lib/server/pr_tim_launch.js';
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
import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { MANAGED_MACHINE_PROVIDERS } from '$tim/configSchema.js';
import { listHosts } from '$tim/db/host.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';
import { SESSION_ACCESS_LEVELS } from '$tim/db/launched_chat.js';
import { listRecentDirectories } from '$tim/db/recent_directory.js';
import { CHAT_LAUNCH_EXECUTORS } from '$tim/launch/launch_request.js';

async function launchDeps(): Promise<ChatLaunchDeps> {
  const { db, config } = await getServerContext();
  return {
    db,
    config,
    hub: getRunnerHub(),
    remoteLaunchClient: getRemoteLaunchClient(),
    managedLaunches: getManagedLaunchService(),
  };
}

/**
 * The data of the new chat dialog: the hosts with their availability, and the chat options and
 * saved prompts of the project (or the global defaults without a project).
 */
export const getChatLaunchOptions = query(
  z.object({ projectId: z.number().int().positive().optional() }),
  async ({ projectId }) => {
    const { db, hub } = await launchDeps();
    const hostOptions = listLaunchHosts(db, (hostId) => hub?.isOnline(hostId) ?? false, projectId);
    const [chatExecutorOptions, chatPrompts] = await Promise.all([
      loadChatExecutorOptionsForProject(db, projectId ?? 'all'),
      loadChatPromptsForProject(db, projectId ?? 'all'),
    ]);
    return { ...hostOptions, chatExecutorOptions, chatPrompts };
  }
);

const hostIdSchema = z.string().min(1).nullable();

/** The stored data of a pull request of the project, for a chat on its branch. */
function requireChatPullRequest(
  db: Database,
  projectId: number | undefined,
  prNumber: number
): NonNullable<LaunchChatRequest['pullRequest']> {
  const status =
    projectId === undefined
      ? undefined
      : getPrStatusByProjectAndNumber(db, projectId, prNumber)?.status;
  const url = status && tryCanonicalizePrUrl(status.pr_url);
  if (!status?.head_branch || !url) error(400, `Pull request ${prNumber} is not known.`);
  const issueUrls = getLinkedPlanIssueUrls(db, url);
  return {
    number: prNumber,
    headBranch: status.head_branch,
    url,
    ...(status.title ? { title: status.title } : {}),
    ...(issueUrls.length > 0 ? { issueUrls } : {}),
  };
}

/** The status of a chat on a managed machine. Null for an unknown chat ID. */
export const getManagedChat = query(z.object({ chatId: z.uuid() }), async ({ chatId }) => {
  const { db } = await getServerContext();
  return getManagedChatStatus(db, chatId);
});

/**
 * Start a project chat or a directory chat on the server or on a connected runner host.
 * `sessionAccess` permits the chat to use the session tools. No component of the web interface
 * sends it. A caller cannot select a parent session: only the session tools set it.
 *
 * With `provider`, the chat runs on a managed machine and the result is `queued`. No component of
 * the web interface sends it yet.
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
    provider: z.enum(MANAGED_MACHINE_PROVIDERS).optional(),
    /** The pull request of the project for the chat. Only with `provider`. */
    prNumber: z.number().int().positive().optional(),
    /** Makes a repeated request idempotent. Only with `provider`. */
    chatId: z.uuid().optional(),
  }),
  async ({ sessionAccess, prNumber, ...request }) => {
    try {
      const deps = await launchDeps();
      return await launchChat(
        {
          ...request,
          ...(sessionAccess ? { origin: { sessionAccess } } : {}),
          ...(prNumber === undefined
            ? {}
            : { pullRequest: requireChatPullRequest(deps.db, request.projectId, prNumber) }),
        },
        deps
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

/**
 * Asks the host of a completed managed launch (a chat or a plan action) to check its delivery now.
 * It wakes a sleeping machine for this. It starts no job or agent. No component of the web interface
 * calls it yet.
 */
export const retryManagedDelivery = command(
  z.object({ requestId: z.uuid() }),
  async ({ requestId }) => {
    const service = getManagedLaunchService();
    if (!service) error(400, 'Managed machines are not available on this server.');
    try {
      service.retryDelivery(requestId);
    } catch (err) {
      error(400, err instanceof Error ? err.message : String(err));
    }
  }
);
