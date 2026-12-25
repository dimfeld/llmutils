import type { AgentConversationRow } from '$tim/db/agent_conversation.js';
import { listAgentLaunches, type AgentLaunchRow } from '$tim/db/agent_launch.js';
import { listConversationLaunchedChats, type LaunchedChatRow } from '$tim/db/launched_chat.js';
import {
  getManagedLaunch,
  listWaitingManagedLaunchesOfParent,
  type ManagedLaunch,
} from '$tim/db/managed_machine.js';
import { getProjectById } from '$tim/db/project.js';

import type { RelatedWork, RelatedWorkEntry, RelatedWorkState } from '../types/related_work.js';

import {
  isHostOffline,
  launchHostName,
  launchTitle,
  refreshAgentLaunch,
  type AgentLaunchDeps,
} from './agent_launches.js';
import { planHref, prHref } from './object_hrefs.js';
import {
  cutTextStart,
  deriveSessionState,
  LaunchedChatLookup,
  readTurnHistory,
  sessionDisplayName,
  sessionHostName,
  type SessionToolTarget,
} from './session_tool_state.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The work that an agent conversation started: its child chats and its plan and PR actions. The
 * caller verifies that the user can read the conversation. See `docs/agent-conversations.md`.
 */

export const RELATED_WORK_LIMITS = {
  entries: 50,
  promptCharacters: 300,
  resultCharacters: 1_000,
} as const;

interface Candidate {
  createdAt: string;
  build: () => RelatedWorkEntry;
}

function sessionLink(connectionId: string): RelatedWorkEntry['link'] {
  return {
    href: `/projects/all/sessions/${encodeURIComponent(connectionId)}`,
    label: 'Open session',
  };
}

function projectName(deps: AgentLaunchDeps, projectId: number | null): string | null {
  const project = projectId === null ? null : getProjectById(deps.db, projectId);
  return project ? projectLabel(project) : null;
}

function shortPrompt(prompt: string | null | undefined): string | null {
  if (!prompt) return null;
  const limit = RELATED_WORK_LIMITS.promptCharacters;
  return prompt.length <= limit ? prompt : `${prompt.slice(0, limit)}…`;
}

function actionTargetLink(row: AgentLaunchRow): RelatedWorkEntry['link'] {
  if (row.plan_uuid !== null) {
    return { href: planHref(row.project_id, row.plan_uuid)!, label: 'Open plan' };
  }
  return { href: prHref(row.project_id, row.pr_number, row.pr_url)!.href, label: 'Open PR' };
}

function actionEntry(deps: AgentLaunchDeps, stored: AgentLaunchRow): RelatedWorkEntry {
  const row = refreshAgentLaunch(deps, stored);
  const session = row.session_id ? deps.manager.getStoredSession(row.session_id) : null;
  let state: RelatedWorkState = row.state;
  if (state === 'running' || state === 'unconfirmed') {
    if (session ? session.status === 'host_offline' : isHostOffline(deps, row)) state = 'offline';
    else if (session && session.activePrompts.length > 0) state = 'needs_input';
  }
  const ended = row.state === 'finished' || row.state === 'failed';
  return {
    id: row.request_id,
    kind: 'action',
    title: launchTitle(deps.db, row),
    action: row.action,
    project: projectName(deps, row.project_id),
    host: launchHostName(deps.db, row),
    state,
    prompt: null,
    result:
      ended && row.result ? cutTextStart(row.result, RELATED_WORK_LIMITS.resultCharacters) : null,
    error: row.error,
    connectionId: session?.connectionId ?? null,
    link: session ? sessionLink(session.connectionId) : actionTargetLink(row),
    createdAt: row.created_at,
  };
}

function chatState(
  deps: AgentLaunchDeps,
  lookup: LaunchedChatLookup,
  { row, session }: SessionToolTarget & { row: LaunchedChatRow },
  launch: ManagedLaunch | null
): RelatedWorkState {
  if (launch?.state === 'cancelled' || launch?.state === 'failed') return launch.state;
  if (!session && (launch?.state === 'queued' || launch?.state === 'assigned')) return 'queued';
  const state = deriveSessionState({
    session,
    row,
    hostOnline: lookup.isSameHost(row.host_id, null) || !!deps.hub?.isOnline(row.host_id!),
    nowMs: Date.now(),
  });
  switch (state) {
    // Without a session, nothing confirms the start yet.
    case 'starting':
      return session ? 'running' : 'unconfirmed';
    case 'working':
      return 'running';
    case 'needs_input':
    case 'idle':
      return state;
    case 'host_offline':
      return 'offline';
    case 'ended': {
      const lastTurn = session ? readTurnHistory(session.messages).completed.at(-1) : undefined;
      return lastTurn?.success === false ? 'failed' : 'finished';
    }
    default: {
      const unknownState: never = state;
      throw new Error(`Unknown session state: ${String(unknownState)}`);
    }
  }
}

function chatEntry(
  deps: AgentLaunchDeps,
  lookup: LaunchedChatLookup,
  row: LaunchedChatRow
): RelatedWorkEntry {
  const target = { id: row.chat_id, row, session: lookup.sessionForRow(row) };
  const launch = getManagedLaunch(deps.db, row.chat_id);
  const state = chatState(deps, lookup, target, launch);
  const connectionId = target.session?.connectionId ?? null;
  return {
    id: row.chat_id,
    kind: 'chat',
    title: sessionDisplayName(target),
    action: 'chat',
    project: projectName(deps, row.project_id),
    host: sessionHostName(deps.db, target),
    state,
    prompt: shortPrompt(row.prompt),
    result: row.last_result
      ? cutTextStart(
          row.last_result,
          RELATED_WORK_LIMITS.resultCharacters,
          row.last_result_characters ?? undefined
        )
      : null,
    error: state === 'failed' ? (launch?.last_error ?? null) : null,
    connectionId,
    link: connectionId ? sessionLink(connectionId) : null,
    createdAt: row.created_at,
  };
}

/** A chat that waits for its managed machine has no record yet. Its launch ID is its chat ID. */
function waitingChatEntry(deps: AgentLaunchDeps, launch: ManagedLaunch): RelatedWorkEntry {
  return {
    id: launch.request_id,
    kind: 'chat',
    title: launch.request.title ?? `chat ${launch.request_id.slice(0, 8)}`,
    action: 'chat',
    project: projectName(deps, launch.project_id),
    host: 'a managed machine',
    state: 'queued',
    prompt: shortPrompt(launch.request.initialPrompt),
    result: null,
    error: null,
    connectionId: null,
    link: null,
    createdAt: launch.created_at,
  };
}

export function listRelatedWork(
  deps: AgentLaunchDeps,
  conversation: Pick<AgentConversationRow, 'id' | 'chat_id'>
): RelatedWork {
  const { db, manager, hub } = deps;
  const lookup = new LaunchedChatLookup(db, manager, () => hub?.getServerHostId() ?? null);
  const chats = listConversationLaunchedChats(db, conversation.id);
  const recorded = new Set(chats.map((row) => row.chat_id));
  const waiting = conversation.chat_id
    ? listWaitingManagedLaunchesOfParent(db, conversation.chat_id).filter(
        (launch) => !recorded.has(launch.request_id)
      )
    : [];
  const candidates: Candidate[] = [
    ...listAgentLaunches(db, conversation.id).map((row) => ({
      createdAt: row.created_at,
      build: () => actionEntry(deps, row),
    })),
    ...chats.map((row) => ({
      createdAt: row.created_at,
      build: () => chatEntry(deps, lookup, row),
    })),
    ...waiting.map((launch) => ({
      createdAt: launch.created_at,
      build: () => waitingChatEntry(deps, launch),
    })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    conversationId: conversation.id,
    entries: candidates.slice(0, RELATED_WORK_LIMITS.entries).map((candidate) => candidate.build()),
    total: candidates.length,
  };
}
