import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';

import { getHost, listHosts, type HostRow } from '$tim/db/host.js';
import { getProjectById } from '$tim/db/project.js';
import { recordRecentDirectory } from '$tim/db/recent_directory.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import {
  CHAT_LAUNCH_EXECUTORS,
  executeLaunch,
  type ChatLaunchSpec,
} from '$tim/launch/launch_request.js';
import { listDirectories } from '$tim/launch/list_directories.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';

import {
  buildDirectoryChatPrompt,
  buildProjectDirectoryChatPrompt,
  buildTrunkChatPrompt,
  spawnProjectChatProcess,
} from './plan_actions.js';
import type { RemoteLaunchClient } from './remote_launch.js';
import type { RunnerHub } from './runner_hub.js';

export type ChatLaunchExecutor = (typeof CHAT_LAUNCH_EXECUTORS)[number];

export interface LaunchChatRequest {
  /** The host to start the chat on. Null or omitted means the server host. */
  hostId?: string | null;
  /**
   * Start a chat of this server project: a trunk chat, or a chat in the project directory for a
   * directory project. Exactly one of `projectId` and `directory`.
   */
  projectId?: number;
  /** Start a chat without a project in this directory on the host. */
  directory?: string;
  executor: ChatLaunchExecutor;
  model?: string;
  initialPrompt?: string;
  title?: string;
}

export interface LaunchChatResult {
  status: 'started';
  chatId: string;
  /** The host where the chat runs. Null only when the server host is not registered. */
  hostId: string | null;
}

export interface ChatLaunchDeps {
  db: Database;
  hub: RunnerHub | null;
  remoteLaunchClient: RemoteLaunchClient | null;
  /** Replaces the real process start for launches on the server host, for tests. */
  spawn?: SpawnDetachedTimProcess;
}

/**
 * A chat launch that failed. `status` is 400 when the request is not valid (nothing was started),
 * and 500 when the start itself failed.
 */
export class ChatLaunchError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 500
  ) {
    super(message);
    this.name = 'ChatLaunchError';
  }
}

type ResolvedHost = { kind: 'server'; host: HostRow | null } | { kind: 'runner'; host: HostRow };

/** Find the host of a request. The server host is the default. Throws for an unusable host. */
function resolveHost(hostId: string | null | undefined, deps: ChatLaunchDeps): ResolvedHost {
  const serverHostId = deps.hub?.getServerHostId() ?? null;
  if (!hostId || hostId === serverHostId) {
    const host = serverHostId
      ? getHost(deps.db, serverHostId)
      : (listHosts(deps.db).find((row) => row.kind === 'server') ?? null);
    return { kind: 'server', host };
  }

  const host = getHost(deps.db, hostId);
  if (!host) {
    throw new ChatLaunchError(`Host ${hostId} does not exist.`, 400);
  }
  if (host.kind === 'server') {
    return { kind: 'server', host };
  }
  if (host.revoked_at) {
    throw new ChatLaunchError(`The token of host ${host.name} was revoked.`, 400);
  }
  if (!deps.hub?.isOnline(hostId) || !deps.remoteLaunchClient) {
    throw new ChatLaunchError(`Host ${host.name} is offline.`, 400);
  }
  return { kind: 'runner', host };
}

/**
 * Start a chat on the server or on a connected runner host: a trunk chat of a project, or a chat
 * without a project in a directory. All validation runs before a process start or a message to a
 * host. Throws `ChatLaunchError` with the error text (for a remote failure, the host's error).
 */
export async function launchChat(
  request: LaunchChatRequest,
  deps: ChatLaunchDeps
): Promise<LaunchChatResult> {
  const directory = request.directory?.trim() || undefined;
  const hasProject = request.projectId !== undefined;
  if (hasProject === (directory !== undefined)) {
    throw new ChatLaunchError('Choose either a project or a directory for the chat.', 400);
  }

  const resolved = resolveHost(request.hostId, deps);
  const hostId = resolved.host?.host_id ?? null;
  const chatId = randomUUID();
  const common = {
    chatId,
    executor: request.executor,
    ...(request.model ? { model: request.model } : {}),
    ...(request.title ? { title: request.title } : {}),
  };

  if (request.projectId !== undefined) {
    const project = getProjectById(deps.db, request.projectId);
    if (!project) {
      throw new ChatLaunchError(`Project ${request.projectId} does not exist.`, 400);
    }
    // A directory project has no Git repository: its chat runs in the project directory, with no
    // trunk setup. A runner host finds the kind in its own database.
    const isDirectoryProject = project.kind === 'directory';
    const prompt = isDirectoryProject
      ? buildProjectDirectoryChatPrompt(request.initialPrompt)
      : buildTrunkChatPrompt(request.initialPrompt);

    if (resolved.kind === 'server') {
      const cwd = getPrimaryWorkspacePath(deps.db, project.id);
      if (!cwd) {
        throw new ChatLaunchError('Project has no primary workspace', 400);
      }
      const result = await spawnProjectChatProcess(
        { ...common, cwd, prompt, projectKind: project.kind },
        deps.spawn
      );
      if (!result.success) {
        throw new ChatLaunchError(result.error, 500);
      }
      return { status: 'started', chatId, hostId };
    }

    await runRemoteLaunch(resolved.host, deps, {
      kind: 'chat',
      target: { type: 'project', repositoryId: project.repository_id },
      prompt,
      ...common,
    });
    return { status: 'started', chatId, hostId };
  }

  // A directory chat.
  const hostName = resolved.host?.name ?? 'the server';
  const spec: ChatLaunchSpec = {
    kind: 'chat',
    target: { type: 'directory', path: directory! },
    prompt: buildDirectoryChatPrompt(directory!, hostName, request.initialPrompt),
    ...common,
  };

  let cwd: string;
  if (resolved.kind === 'server') {
    const result = await executeLaunch(spec, deps.db, { spawn: deps.spawn, logPrefix: '[web-ui]' });
    if (!result.success) {
      throw new ChatLaunchError(result.error, 500);
    }
    cwd = result.cwd;
  } else {
    cwd = (await runRemoteLaunch(resolved.host, deps, spec)) ?? directory!;
  }

  if (hostId) {
    recordRecentDirectory(deps.db, hostId, cwd);
  }
  return { status: 'started', chatId, hostId };
}

/** Send a launch to a runner host and wait. Returns the directory that the host used. */
async function runRemoteLaunch(
  host: HostRow,
  deps: ChatLaunchDeps,
  spec: ChatLaunchSpec
): Promise<string | undefined> {
  const result = await deps.remoteLaunchClient!.requestLaunch(host.host_id, spec);
  if (!result.ok) {
    throw new ChatLaunchError(`Host ${host.name}: ${result.error}`, 500);
  }
  return result.cwd;
}

export interface HostDirectoryList {
  /** The resolved parent directory of the entries, or null when the listing failed. */
  parent: string | null;
  /** Names of the matching subdirectories. */
  entries: string[];
  error?: string;
}

/** List the subdirectories that match a partial path on a host, for the directory autocomplete. */
export async function listHostDirectories(
  hostId: string | null | undefined,
  input: string,
  deps: Pick<ChatLaunchDeps, 'db' | 'hub' | 'remoteLaunchClient'>
): Promise<HostDirectoryList> {
  let resolved: ResolvedHost;
  try {
    resolved = resolveHost(hostId, deps);
  } catch (err) {
    return { parent: null, entries: [], error: (err as Error).message };
  }

  const result =
    resolved.kind === 'server'
      ? await listDirectories(input)
      : await deps.remoteLaunchClient!.requestDirectoryList(resolved.host.host_id, input);
  return result.ok
    ? { parent: result.path, entries: result.entries }
    : { parent: null, entries: [], error: result.error };
}
