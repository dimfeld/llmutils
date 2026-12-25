import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';

import type { ManagedMachineProvider, TimConfig } from '$tim/configSchema.js';

import {
  getAgentConversation,
  getAgentIdentity,
  setAgentConversationChat,
  type AgentConversationRow,
} from '$tim/db/agent_conversation.js';
import type { HostRow } from '$tim/db/host.js';
import {
  deleteLaunchedChat,
  insertLaunchedChat,
  type SessionAccess,
} from '$tim/db/launched_chat.js';
import { getManagedLaunch, type ManagedLaunchTarget } from '$tim/db/managed_machine.js';
import { getProjectById, getProjectByUuid } from '$tim/db/project.js';
import { recordRecentDirectory } from '$tim/db/recent_directory.js';
import {
  SESSION_TOOL_LIMITS,
  type SessionToolSet,
} from '$tim/executors/shared/session_management_tools.js';
import type { ChatPullRequest } from '$tim/launch/action_spec.js';
import { buildRepositoryChatPrompt } from '$tim/launch/chat_prompts.js';
import {
  CHAT_LAUNCH_EXECUTORS,
  executeLaunch,
  type ChatLaunchSpec,
} from '$tim/launch/launch_request.js';
import { listDirectories } from '$tim/launch/list_directories.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';

import {
  buildDirectoryChatPrompt,
  buildProjectDirectoryChatPrompt,
  buildTrunkChatPrompt,
  spawnProjectChatProcess,
} from './plan_actions.js';
import { getManagedLaunchRefusal } from './ephemeral/launch_eligibility.js';
import type { ManagedLaunchService } from './ephemeral/managed_launch_service.js';
import type { RemoteLaunchClient } from './remote_launch.js';
import type { RunnerHub } from './runner_hub.js';
import {
  LaunchHostError,
  requireUnmanagedHost,
  resolveLaunchHostRow,
  selectLaunchHost,
} from './launch_host.js';

export type ChatLaunchExecutor = (typeof CHAT_LAUNCH_EXECUTORS)[number];

/** Who started a chat, and what it can do with other sessions. Only server code sets this. */
export interface ChatLaunchOrigin {
  /** The chat ID of the session whose agent started this chat. */
  parentChatId?: string;
  /** Permits the chat to use the session tools. */
  sessionAccess?: SessionAccess;
  /**
   * The chat is the process of this agent conversation. The launch binds the conversation to it, and
   * the chat gets the session tools with the scope of the agent. Not with `parentChatId` or
   * `sessionAccess`.
   */
  agentConversationId?: string;
}

export interface LaunchChatRequest {
  /**
   * The host to start the chat on. Null or omitted means the policy target, which can be a host or
   * a managed machine provider.
   */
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
  /** Who started the chat and its permission. A chat of a project always gets a record. */
  origin?: ChatLaunchOrigin;
  /** Run the chat of the project on a managed machine of this provider. */
  provider?: ManagedMachineProvider;
  /** Only with `provider`: run the chat on the branch of this pull request. */
  pullRequest?: ChatPullRequest & { issueUrls?: string[] };
  /**
   * Only with `provider`: the chat ID, which is also the ID of the launch request. A repeated
   * request with the same ID and content does not start a second chat.
   */
  chatId?: string;
}

export interface LaunchChatResult {
  /** `queued` is a managed launch: the machine is not ready yet. */
  status: 'started' | 'queued';
  chatId: string;
  /**
   * The host where the chat runs. Null when the server host is not registered, and for a `queued`
   * chat.
   */
  hostId: string | null;
}

export interface ChatLaunchDeps {
  db: Database;
  hub: RunnerHub | null;
  remoteLaunchClient: RemoteLaunchClient | null;
  /** Replaces the real process start for launches on the server host, for tests. */
  spawn?: SpawnDetachedTimProcess;
  /** Null or omitted when this server cannot do managed launches. */
  managedLaunches?: Pick<ManagedLaunchService, 'enqueueLaunch'> | null;
  /** The server config, for the checks of a managed launch. */
  config?: TimConfig;
}

/**
 * A chat launch that failed. `status` is 400 when the request is not valid (nothing was started),
 * and 500 when the start itself failed.
 *
 * `unconfirmedChatId` is set when the host did not answer in time. The chat with this ID may have
 * started and can still appear, so the caller must not assume that nothing runs.
 */
export class ChatLaunchError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 500,
    readonly unconfirmedChatId?: string
  ) {
    super(message);
    this.name = 'ChatLaunchError';
  }
}

/** The tools that the chat gets. A chat without an origin gets none. */
export function getSessionToolSet(
  origin: ChatLaunchOrigin | undefined
): SessionToolSet | undefined {
  if (origin?.agentConversationId) return 'agent';
  if (origin?.sessionAccess) return 'manager';
  return origin?.parentChatId ? 'child' : undefined;
}

/** The limit of the launch spec applies to the request together with the chat introduction. */
function assertPromptLength(prompt: string): void {
  const limit = SESSION_TOOL_LIMITS.messageCharacters;
  if (prompt.length > limit) {
    throw new ChatLaunchError(
      `The prompt is too long. With the chat introduction it has ${prompt.length} characters, and the limit is ${limit}.`,
      400
    );
  }
}

type ResolvedHost = { kind: 'server'; host: HostRow | null } | { kind: 'runner'; host: HostRow };

function resolveDirectoryHost(
  hostId: string | null | undefined,
  deps: ChatLaunchDeps
): ResolvedHost {
  const resolved = resolveLaunchHostRow(deps.db, deps.hub, hostId);
  if (resolved.kind === 'runner' && !deps.remoteLaunchClient) {
    throw new LaunchHostError(`Host ${resolved.host.name} is offline.`, 'host_offline');
  }
  return resolved;
}

/** Where a prepared chat runs. */
export type ChatLaunchTarget =
  | { kind: 'server' | 'runner'; host: HostRow | null; path: string }
  | { kind: 'provider'; provider: ManagedMachineProvider };

/** A chat that passed all checks. Nothing is stored or started yet. */
export interface PreparedChatLaunch {
  target: ChatLaunchTarget;
  /** Call it at most one time, and without a wait, because the state of the host can change. */
  start: () => Promise<LaunchChatResult>;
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
  return prepareChatLaunch(request, deps).start();
}

/** Validate a chat and select its host, without a change. Throws as `launchChat()`. */
export function prepareChatLaunch(
  request: LaunchChatRequest,
  deps: ChatLaunchDeps
): PreparedChatLaunch {
  const directory = request.directory?.trim() || undefined;
  const hasProject = request.projectId !== undefined;
  if (hasProject === (directory !== undefined)) {
    throw new ChatLaunchError('Choose either a project or a directory for the chat.', 400);
  }

  const conversation = requireAgentConversation(request, deps.db);
  const provider = request.provider ?? getPolicyProvider(request, deps.db);
  if (provider) {
    if (conversation) {
      // The conversation cannot be bound before the machine exists.
      throw new ChatLaunchError('The chat of an agent cannot run on a managed machine.', 400);
    }
    return prepareManagedChat(request, provider, deps);
  }
  if (request.pullRequest || request.chatId !== undefined) {
    throw new ChatLaunchError(
      'A pull request and a chat ID are only valid for a chat on a managed machine.',
      400
    );
  }

  const chatId = randomUUID();
  const sessionTools = getSessionToolSet(request.origin);
  const promptOptions = { startedBySession: request.origin?.parentChatId !== undefined };
  const common = {
    chatId,
    executor: request.executor,
    ...(request.model ? { model: request.model } : {}),
    ...(request.title ? { title: request.title } : {}),
    ...(sessionTools ? { sessionTools } : {}),
  };

  if (request.projectId !== undefined) {
    const project = getProjectById(deps.db, request.projectId);
    if (!project) {
      throw new ChatLaunchError(`Project ${request.projectId} does not exist.`, 400);
    }
    let selected;
    try {
      selected = selectLaunchHost(deps.db, deps.hub, {
        projectId: project.id,
        requestedHostId: request.hostId,
        acceptsHost: true,
      });
    } catch (err) {
      if (err instanceof LaunchHostError) throw new ChatLaunchError(err.message, 400);
      throw err;
    }
    const hostId = selected.host?.host_id ?? null;
    // A directory project has no Git repository: its chat runs in the project directory, with no
    // trunk setup.
    const isDirectoryProject = project.kind === 'directory';
    const prompt = isDirectoryProject
      ? buildProjectDirectoryChatPrompt(request.initialPrompt, promptOptions)
      : buildTrunkChatPrompt(request.initialPrompt, promptOptions);
    assertPromptLength(prompt);

    const target = { kind: selected.kind, host: selected.host, path: selected.path };

    if (selected.kind === 'server') {
      return {
        target,
        start: async () => {
          await startWithRecord(request, { chatId, hostId, conversation }, deps, async () => {
            const result = await spawnProjectChatProcess(
              { ...common, cwd: selected.path, prompt, projectKind: selected.projectKind },
              deps.spawn
            );
            if (!result.success) {
              throw new ChatLaunchError(result.error, 500);
            }
          });
          return { status: 'started', chatId, hostId };
        },
      };
    }

    if (!deps.remoteLaunchClient) {
      throw new ChatLaunchError(`Host ${selected.host!.name} is offline.`, 400);
    }
    return {
      target,
      start: async () => {
        await startWithRecord(request, { chatId, hostId, conversation }, deps, () =>
          runRemoteLaunch(selected.host!, deps, {
            kind: 'chat',
            target: {
              type: 'project',
              repositoryId: project.repository_id,
              path: selected.path,
              projectKind: selected.projectKind,
            },
            prompt,
            ...common,
          })
        );
        return { status: 'started', chatId, hostId };
      },
    };
  }

  // A directory chat.
  let resolved: ResolvedHost;
  try {
    resolved = resolveDirectoryHost(request.hostId, deps);
    if (resolved.kind === 'runner') requireUnmanagedHost(deps.db, resolved.host.host_id);
  } catch (err) {
    if (err instanceof LaunchHostError) throw new ChatLaunchError(err.message, 400);
    throw err;
  }
  const hostId = resolved.host?.host_id ?? null;
  const hostName = resolved.host?.name ?? 'the server';
  const prompt = buildDirectoryChatPrompt(
    directory!,
    hostName,
    request.initialPrompt,
    promptOptions
  );
  assertPromptLength(prompt);
  const spec: ChatLaunchSpec = {
    kind: 'chat',
    target: { type: 'directory', path: directory! },
    prompt,
    ...common,
  };

  return {
    target: { ...resolved, path: directory! },
    start: async () => {
      const chat = { chatId, hostId, conversation };
      const cwd = await startWithRecord(request, chat, deps, async () => {
        if (resolved.kind === 'runner') {
          return (await runRemoteLaunch(resolved.host, deps, spec)) ?? directory!;
        }
        const result = await executeLaunch(spec, deps.db, {
          spawn: deps.spawn,
          logPrefix: '[web-ui]',
        });
        if (!result.success) {
          throw new ChatLaunchError(result.error, 500);
        }
        return result.cwd;
      });

      if (hostId) {
        recordRecentDirectory(deps.db, hostId, cwd);
      }
      return { status: 'started', chatId, hostId };
    },
  };
}

/**
 * The conversation of an agent chat, or null for other chats. Checks that the agent can have the
 * requested chat.
 */
function requireAgentConversation(
  request: LaunchChatRequest,
  db: Database
): AgentConversationRow | null {
  const { origin } = request;
  const conversationId = origin?.agentConversationId;
  if (conversationId === undefined) return null;
  const refuse = (message: string): ChatLaunchError => new ChatLaunchError(message, 400);
  if (origin!.parentChatId !== undefined || origin!.sessionAccess !== undefined) {
    throw refuse('The chat of an agent cannot have an access level or a parent.');
  }
  const conversation = getAgentConversation(db, conversationId);
  if (!conversation) throw refuse(`Unknown agent conversation: ${conversationId}`);
  if (conversation.archived_at) throw refuse('The agent conversation is archived.');
  const identity = getAgentIdentity(db, conversation.agent_id)!;
  if (identity.scope === 'project') {
    const project = getProjectByUuid(db, identity.project_uuid!);
    if (!project || request.projectId !== project.id) {
      throw refuse('A project agent can start only a chat of its own project, not in a directory.');
    }
    if (!getProjectAgentSettings(db, project.id).enabled) {
      throw refuse('The agent of this project is disabled.');
    }
  }
  return conversation;
}

/** The provider of the project policy for a project chat without a host choice. */
function getPolicyProvider(
  request: LaunchChatRequest,
  db: Database
): ManagedMachineProvider | null {
  if (request.projectId === undefined || request.hostId) return null;
  const policy = getProjectHostPolicy(db, request.projectId);
  return 'provider' in policy ? policy.provider : null;
}

/**
 * Check a chat for a managed machine. `start` puts it in the queue. All checks run before the queue
 * gets the request, so a refusal creates nothing.
 */
function prepareManagedChat(
  request: LaunchChatRequest,
  provider: ManagedMachineProvider,
  deps: ChatLaunchDeps
): PreparedChatLaunch {
  const refuse = (message: string): ChatLaunchError => new ChatLaunchError(message, 400);
  if (request.directory?.trim() || request.projectId === undefined) {
    throw refuse('A chat on a managed machine needs a project, and cannot have a directory.');
  }
  if (request.hostId) {
    throw refuse('Choose either a host or a managed machine provider.');
  }
  const project = getProjectById(deps.db, request.projectId);
  if (!project) throw refuse(`Project ${request.projectId} does not exist.`);
  const chatId = request.chatId ?? randomUUID();
  const { pullRequest, origin } = request;
  // A repeated request keeps the stored data of the pull request, which can change meanwhile.
  const storedLaunch = getManagedLaunch(deps.db, chatId);
  const stored = storedLaunch?.target;
  const target: ManagedLaunchTarget =
    stored?.kind === 'project_chat' && stored.pullRequest?.number === pullRequest?.number
      ? stored
      : { kind: 'project_chat', ...(pullRequest ? { pullRequest } : {}) };
  const { managedLaunches, config } = deps;
  // Before the service check, so that the message names the missing prerequisite. A repeated
  // request gets the stored launch.
  if (config && !storedLaunch) {
    const refusal = getManagedLaunchRefusal(deps.db, config, {
      provider,
      project_id: project.id,
      target,
    });
    if (refusal !== null) throw refuse(refusal);
  }
  if (!managedLaunches || !config) {
    throw refuse('Managed launches are not available on this server. See the server log.');
  }
  assertPromptLength(
    buildRepositoryChatPrompt(request.initialPrompt, pullRequest, {
      startedBySession: origin?.parentChatId !== undefined,
    })
  );

  return {
    target: { kind: 'provider', provider },
    start: async () => {
      try {
        managedLaunches.enqueueLaunch({
          requestId: chatId,
          projectId: project.id,
          target,
          request: {
            executor: request.executor,
            model: request.model || undefined,
            initialPrompt: request.initialPrompt || undefined,
            title: request.title || undefined,
            parentChatId: origin?.parentChatId,
            sessionAccess: origin?.sessionAccess,
          },
        });
      } catch (error) {
        // The stored content is different, or the request is not valid.
        throw refuse(error instanceof Error ? error.message : String(error));
      }
      return { status: 'queued', chatId, hostId: null };
    },
  };
}

/**
 * Run `start`. A chat of a project, and a chat with the session tools, gets its `launched_chat`
 * record before the start, because the session can connect before the start returns. The chat of an
 * agent also gets the binding of its conversation. A failed start undoes both, but not when the chat
 * may still appear.
 */
async function startWithRecord<T>(
  request: LaunchChatRequest,
  chat: { chatId: string; hostId: string | null; conversation: AgentConversationRow | null },
  deps: ChatLaunchDeps,
  start: () => Promise<T>
): Promise<T> {
  const { origin } = request;
  const { chatId, hostId, conversation } = chat;
  if (request.projectId === undefined && !getSessionToolSet(origin)) {
    return start();
  }

  const { db } = deps;
  const previousChatId = db
    .transaction((): string | null => {
      insertLaunchedChat(db, {
        chatId,
        hostId,
        parentChatId: origin?.parentChatId,
        prompt: request.initialPrompt,
        sessionAccess: origin?.sessionAccess,
        agentId: conversation?.agent_id,
        projectId: request.projectId,
        title: request.title,
      });
      if (!conversation) return null;
      // Read here, because the binding can change during the checks of the host.
      const previous = getAgentConversation(db, conversation.id)!.chat_id;
      setAgentConversationChat(db, conversation.agent_id, conversation.id, chatId);
      return previous;
    })
    .immediate();
  try {
    return await start();
  } catch (err) {
    if (!(err instanceof ChatLaunchError && err.unconfirmedChatId)) {
      db.transaction(() => {
        if (conversation && getAgentConversation(db, conversation.id)?.chat_id === chatId) {
          setAgentConversationChat(db, conversation.agent_id, conversation.id, previousChatId);
        }
        deleteLaunchedChat(db, chatId);
      }).immediate();
    }
    throw err;
  }
}

/** Send a launch to a runner host and wait. Returns the directory that the host used. */
async function runRemoteLaunch(
  host: HostRow,
  deps: ChatLaunchDeps,
  spec: ChatLaunchSpec
): Promise<string | undefined> {
  const result = await deps.remoteLaunchClient!.requestLaunch(host.host_id, spec);
  if (!result.ok) {
    throw new ChatLaunchError(
      `Host ${host.name}: ${result.error}`,
      500,
      result.timedOut ? spec.chatId : undefined
    );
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
    resolved = resolveDirectoryHost(hostId, deps);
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
