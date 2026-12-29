import type * as z from 'zod/v4';

import { resolveAgentSessionModel } from '$tim/agent_session_models.js';
import type { ApprovalTarget } from '$tim/db/agent_approval.js';
import { getHost, resolveHostReference } from '$tim/db/host.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import { getProjectByUuid, type Project } from '$tim/db/project.js';
import { ClaudeCodeExecutorName, CodexCliExecutorName } from '$tim/executors/schemas.js';
import type { startSessionArgumentsSchema } from '$tim/executors/shared/session_management_tools.js';
import { resolveLaunchDirectory } from '$tim/launch/launch_directory.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

import type { ApprovalAction } from './agent_approvals.js';
import {
  ChatLaunchError,
  prepareChatLaunch,
  type ChatLaunchDeps,
  type ChatLaunchExecutor,
  type PreparedChatLaunch,
} from './chat_launch.js';
import {
  loadChatExecutorOptionsForProject,
  loadAgentSessionOptionsForProject,
} from './plans_browser.js';
import { projectLabel } from './session_tool_targets.js';

/** Starts the child sessions of the session tools and of the approved batches of the agents. */

export interface SessionStartDeps extends ChatLaunchDeps {
  /** Called after a start, also when the start is not confirmed. */
  onSessionStarted?: (hostId: string | null) => void;
}

/** One session, without references that can get a different meaning later. It is stored as JSON. */
export interface SessionStart {
  /** Exactly one of `projectUuid` and `directory` is set. */
  projectUuid: string | null;
  directory: string | null;
  /** The requested host. Null means the host policy of the project selects it. */
  hostId: string | null;
  executor: ChatLaunchExecutor;
  model: string | null;
  prompt: string;
  title: string | null;
}

/** The payload of the operation `start_sessions`. */
export interface SessionBatch {
  sessions: SessionStart[];
}

/** Resolve the arguments of a tool. A session without a project needs a directory. */
export async function resolveSessionStart(
  deps: SessionStartDeps,
  args: z.infer<typeof startSessionArgumentsSchema>,
  project: Project | null,
  agent: boolean = false
): Promise<SessionStart> {
  const { db } = deps;
  const hostId = args.host ? resolveHostReference(db, args.host).host_id : null;
  const options = await (agent
    ? loadAgentSessionOptionsForProject(db, project?.id ?? 'all')
    : loadChatExecutorOptionsForProject(db, project?.id ?? 'all'));
  const executorName =
    args.executor && (args.executor === 'claude' ? ClaudeCodeExecutorName : CodexCliExecutorName);
  const selectedModel = agent ? resolveAgentSessionModel(args.model) : null;
  if (selectedModel && executorName && selectedModel.executor !== executorName) {
    throw new Error(`Model ${args.model} requires the ${selectedModel.executor} executor.`);
  }
  const candidates = options.filter((o) => !executorName || o.executor === executorName);
  const option = candidates.find((o) => args.model && o.model === args.model) ?? candidates[0];
  return {
    projectUuid: project?.uuid ?? null,
    directory: project ? null : (args.directory ?? null),
    hostId,
    executor: selectedModel?.executor ?? executorName ?? option?.executor ?? ClaudeCodeExecutorName,
    model: selectedModel?.model ?? args.model ?? option?.model ?? null,
    prompt: args.prompt,
    title: args.title ?? null,
  };
}

function requireStartProject(deps: SessionStartDeps, start: SessionStart): Project | null {
  if (start.projectUuid === null) return null;
  const project = getProjectByUuid(deps.db, start.projectUuid);
  if (!project) throw new Error('The project of the session does not exist any more.');
  return project;
}

function prepareSessionStart(
  deps: SessionStartDeps,
  start: SessionStart,
  project: Project | null,
  parentChatId: string
): PreparedChatLaunch {
  return prepareChatLaunch(
    {
      hostId: start.hostId,
      ...(project ? { projectId: project.id } : { directory: start.directory ?? undefined }),
      executor: start.executor,
      ...(start.model ? { model: start.model } : {}),
      initialPrompt: start.prompt,
      ...(start.title ? { title: start.title } : {}),
      origin: { parentChatId },
    },
    deps
  );
}

/**
 * Check a session, and describe exactly what would start and where. It starts nothing. Throws when
 * the session cannot start now.
 */
export function describeSessionStart(
  deps: SessionStartDeps,
  start: SessionStart,
  parentChatId: string
): ApprovalTarget {
  const project = requireStartProject(deps, start);
  const { target } = prepareSessionStart(deps, start, project, parentChatId);
  // Only the server can check its own directories before the start.
  if (!project && target.kind === 'server') resolveLaunchDirectory(target.path);

  const host =
    target.kind === 'provider'
      ? `A managed machine of ${MANAGED_PROVIDER_LABELS[target.provider]}`
      : (target.host?.name ?? 'the server');
  const agent = start.executor === ClaudeCodeExecutorName ? 'Claude' : 'Codex';
  return {
    projectId: project?.id ?? null,
    title: start.title ?? 'Session without a title',
    details: [
      ...(project ? [{ label: 'Project', value: projectLabel(project) }] : []),
      { label: 'Host', value: host },
      ...(target.kind === 'provider' ? [] : [{ label: 'Directory', value: target.path }]),
      { label: 'Agent', value: `${agent}, ${start.model ?? 'default model'}` },
    ],
    text: { label: 'Prompt', value: start.prompt },
  };
}

/** Start one session. Returns the text for the agent. Throws only when nothing was started. */
export async function startSession(
  deps: SessionStartDeps,
  start: SessionStart,
  parentChatId: string
): Promise<string> {
  const { db } = deps;
  const project = requireStartProject(deps, start);
  let chatId: string;
  let startHostId = start.hostId;
  let status = 'The session started.';
  let isQueued = false;
  try {
    const result = await prepareSessionStart(deps, start, project, parentChatId).start();
    chatId = result.chatId;
    startHostId = result.hostId;
    if (result.status === 'queued') {
      isQueued = true;
      status = 'The session is queued. It starts when its managed machine is ready.';
    }
  } catch (err) {
    if (!(err instanceof ChatLaunchError && err.unconfirmedChatId)) throw err;
    chatId = err.unconfirmedChatId;
    startHostId = getLaunchedChat(db, chatId)?.host_id ?? start.hostId;
    status = `The start is not confirmed: ${err.message} The session can still appear. Do not start it again before you check its state with ListTimSessions.`;
  }
  // A queued chat has no host yet. The dispatch of the launch reports its start.
  if (!isQueued) deps.onSessionStarted?.(startHostId);

  const hostName = startHostId ? (getHost(db, startHostId)?.name ?? startHostId) : 'the server';
  return [
    status,
    `Session ID: ${chatId}`,
    `Host: ${isQueued ? 'a managed machine' : hostName}`,
    project ? `Project: ${projectLabel(project)}` : `Directory: ${start.directory}`,
    'You automatically get a message when the session ends a turn, needs input, or ends.',
  ].join('\n');
}

export interface SessionBatchResult {
  text: string;
  /** The number of sessions that did not start. */
  failed: number;
}

/** Start each session one time, all together. A failure does not stop or hide the others. */
export async function startSessionBatch(
  deps: SessionStartDeps,
  starts: readonly SessionStart[],
  parentChatId: string
): Promise<SessionBatchResult> {
  const results = await Promise.allSettled(
    starts.map((start) => startSession(deps, start, parentChatId))
  );
  const lines = results.map((result, index) => {
    const title = starts[index].title;
    const name = `Session ${index + 1} of ${starts.length}${title ? ` (${title})` : ''}:`;
    if (result.status === 'fulfilled') return `${name}\n${result.value}`;
    const { reason } = result;
    return `${name}\nIt did not start: ${reason instanceof Error ? reason.message : String(reason)}`;
  });
  return {
    text: lines.join('\n\n'),
    failed: results.filter((result) => result.status === 'rejected').length,
  };
}

/** The action of the operation `start_sessions`. */
export function createSessionBatchAction(deps: SessionStartDeps): ApprovalAction<SessionBatch> {
  const parentOf = (conversation: { chat_id: string | null }): string => {
    if (!conversation.chat_id) throw new Error('The conversation has no chat that can start it.');
    return conversation.chat_id;
  };
  return {
    resolve: async ({ sessions }, conversation) =>
      sessions.map((start) => describeSessionStart(deps, start, parentOf(conversation))),
    execute: async ({ sessions }, conversation) => {
      const { text, failed } = await startSessionBatch(deps, sessions, parentOf(conversation));
      return { success: failed === 0, text };
    },
  };
}
