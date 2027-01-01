/**
 * Client-side types for session data, mirroring the server-side types from session_manager.ts.
 * These cannot be imported from #lib/server/ because bun:sqlite is not available client-side.
 */

import type { StructuredMessage } from '../../logging/structured_messages.js';
import type { OutputOrigin } from '../../logging/tunnel_protocol.js';
import type {
  SessionProcessNode as DomainSessionProcessNode,
  SessionProcessTerminationResult,
} from '../../common/session_process.js';

export type {
  SessionProcessKind,
  SessionProcessState,
  SessionProcessTerminationResult,
} from '../../common/session_process.js';

/**
 * `offline` means the session ended. `host_offline` means the runner of the session's remote host
 * disconnected while the session was active; the session may still run on the host.
 */
export type SessionStatus = 'active' | 'offline' | 'host_offline' | 'notification';

export type MessageCategory = 'log' | 'error' | 'structured';

export type MessageBodyType =
  | 'text'
  | 'monospaced'
  | 'todoList'
  | 'fileChanges'
  | 'keyValuePairs'
  | 'structured';

/** The structured message with transport-only fields stripped. Distributive to preserve discriminated union narrowing. */
export type StructuredMessagePayload = StructuredMessage extends infer T
  ? T extends StructuredMessage
    ? Omit<T, 'timestamp' | 'transportSource'>
    : never
  : never;

export type TodoUpdateStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'unknown';

export interface TodoUpdateItem {
  label: string;
  status: TodoUpdateStatus;
  detail?: string;
}

export type FileChangeKind = 'added' | 'updated' | 'removed';

export interface FileChangeItem {
  path: string;
  kind: FileChangeKind;
  diff?: string;
}

export interface KeyValuePairEntry {
  key: string;
  value: string;
}

export interface TextMessageBody {
  type: 'text';
  text: string;
}

export interface MonospacedMessageBody {
  type: 'monospaced';
  text: string;
}

export interface TodoListMessageBody {
  type: 'todoList';
  items: TodoUpdateItem[];
  explanation?: string;
}

export interface FileChangesMessageBody {
  type: 'fileChanges';
  changes: FileChangeItem[];
  status?: string;
}

export interface KeyValuePairsMessageBody {
  type: 'keyValuePairs';
  entries: KeyValuePairEntry[];
}

export interface StructuredMessageBody {
  type: 'structured';
  message: StructuredMessagePayload;
}

export type DisplayMessageBody =
  | TextMessageBody
  | MonospacedMessageBody
  | TodoListMessageBody
  | FileChangesMessageBody
  | KeyValuePairsMessageBody
  | StructuredMessageBody;

export interface DisplayMessage {
  id: string;
  seq: number;
  timestamp: string;
  category: MessageCategory;
  bodyType: MessageBodyType;
  body: DisplayMessageBody;
  rawType: string;
  /** Where raw stdout/stderr output originated (e.g. a workspace lifecycle command). */
  origin?: OutputOrigin;
  /** Agent or orchestrator that produced this message. */
  agentName?: string;
  triggersNotification?: boolean;
}

export type PromptType = 'input' | 'confirm' | 'select' | 'checkbox' | 'prefix_select';

export interface PromptChoiceConfig {
  name: string;
  value: string | number | boolean;
  description?: string;
  checked?: boolean;
}

export interface PromptConfig {
  message: string;
  header?: string;
  question?: string;
  default?: string | number | boolean;
  choices?: PromptChoiceConfig[];
  pageSize?: number;
  command?: string;
  validationHint?: string;
  /** An agent is stuck and asks for help. Only these prompts can be answered by another agent. */
  helpRequest?: boolean;
}

export interface ActivePrompt {
  requestId: string;
  promptType: PromptType;
  promptConfig: PromptConfig;
  timeoutMs?: number;
}

export interface HeadlessSessionInfo {
  command: string;
  interactive?: boolean;
  pty?: boolean;
  cols?: number;
  rows?: number;
  hidePlanDetails?: boolean;
  sessionId?: string;
  planId?: number;
  planUuid?: string;
  planTitle?: string;
  linkedPlanId?: number;
  linkedPlanUuid?: string;
  linkedPlanTitle?: string;
  linkedPrUrl?: string;
  linkedPrNumber?: number;
  linkedPrTitle?: string;
  projectChatId?: string;
  agentConversation?: 'overseer' | 'project';
  /** Set with `projectChatId`: a trunk (or PR branch) chat, or a chat in a plain directory. */
  chatKind?: 'trunk' | 'directory';
  returnTo?: string;
  workspacePath?: string;
  gitRemote?: string;
  /** The tim project's repository ID. Links sessions of projects without a remote. */
  repositoryId?: string;
  terminalPaneId?: string;
  terminalType?: string;
  buildSha?: string;
  buildTime?: string;
  binaryPath?: string;
  customTitle?: string;
  /** The ID of the launch that started the process. */
  launchRequestId?: string;
}

export interface SessionPlanTask {
  title: string;
  description: string;
  done: boolean;
}

/** Client transport form of the common process node; opaque IDs are strings on the wire. */
export type SessionProcessNode = Omit<
  DomainSessionProcessNode,
  'processId' | 'parentProcessId' | 'ownerProcessId'
> & {
  processId: string;
  parentProcessId?: string;
  ownerProcessId?: string;
};

export type SessionExecutorTerminationStatus =
  | SessionProcessTerminationResult
  | 'offline'
  | 'session_not_found'
  | 'request_failed';

export interface SessionExecutorTerminationResult {
  executorId: string;
  status: SessionExecutorTerminationStatus;
  message?: string;
}

export interface SessionData {
  connectionId: string;
  sessionInfo: HeadlessSessionInfo;
  pty: boolean;
  status: SessionStatus;
  /** The host that runs the session, or null for a session on the server machine. */
  hostId: string | null;
  /** The display name of `hostId`. Null for a session on the server machine. */
  hostName: string | null;
  /** The chat ID of the session that started this one, from the server's record of the launch. */
  parentChatId: string | null;
  projectId: number | null;
  planContent: string | null;
  planTasks: SessionPlanTask[];
  processTree: SessionProcessNode[];
  messages: DisplayMessage[];
  lastMessageAt?: string | null;
  activePrompts: ActivePrompt[];
  isReplaying: boolean;
  groupKey: string;
  connectedAt: string;
  disconnectedAt: string | null;
}

export interface SessionGroup {
  groupKey: string;
  label: string;
  projectId: number | null;
  /** In display order: each child session is directly below its parent. */
  sessions: SessionData[];
  /** The nesting level of the child sessions, by connection ID. Other sessions have no entry. */
  nestingLevels: ReadonlyMap<string, number>;
}

/** SSE event payloads */
export interface SessionListEvent {
  sessions: SessionData[];
}

export interface SessionNewEvent {
  session: SessionData;
}

export interface SessionUpdateEvent {
  session: SessionData;
}

export interface SessionDisconnectEvent {
  session: SessionData;
}

export interface SessionMessageEvent {
  connectionId: string;
  message: DisplayMessage;
}

export interface SessionTranscriptEvent {
  session: SessionData;
}

export interface SessionActivityEvent {
  connectionId: string;
  timestamp: string;
}

export interface SessionPlanContentEvent {
  connectionId: string;
  planContent: string;
  planTasks: SessionPlanTask[];
}

export interface SessionProcessTreeEvent {
  connectionId: string;
  processTree: SessionProcessNode[];
}

export interface SessionPromptEvent {
  connectionId: string;
  prompt: ActivePrompt;
}

export interface SessionPromptClearedEvent {
  connectionId: string;
  requestId: string;
}

export interface SessionDismissedEvent {
  connectionId: string;
}

export interface SessionSyncCompleteEvent {}

export interface PrUpdatedEvent {
  prUrls: string[];
  projectIds: number[];
}

export interface InboxUpdatedEvent {
  projectIds: number[];
}

/** A Boardflow inbox preparation that finished or failed. */
export interface BoardflowPreparationFinishedEvent {
  projectId: number;
  /** The local ID of the inbox thread. */
  threadId: number;
  title: string;
  failed: boolean;
  text: string | null;
}

export type RateLimitProvider = 'claude' | 'codex';

export interface RateLimitEntry {
  provider: RateLimitProvider;
  label: string;
  usedPercent: number | null;
  belowThreshold: boolean;
  windowMinutes: number;
  resetsAtMs: number | null;
  updatedAt: string;
}

export interface RateLimitState {
  entries: RateLimitEntry[];
}

export interface RateLimitUpdatedEvent {
  state: RateLimitState;
}

export interface HostUpdatedEvent {
  hostId: string;
}

export interface SessionClientEventMap {
  'session:list': SessionListEvent;
  'session:sync-complete': SessionSyncCompleteEvent;
  'session:new': SessionNewEvent;
  'session:update': SessionUpdateEvent;
  'session:disconnect': SessionDisconnectEvent;
  'session:message': SessionMessageEvent;
  'session:transcript': SessionTranscriptEvent;
  'session:activity': SessionActivityEvent;
  'session:plan-content': SessionPlanContentEvent;
  'session:process-tree': SessionProcessTreeEvent;
  'session:prompt': SessionPromptEvent;
  'session:prompt-cleared': SessionPromptClearedEvent;
  'session:dismissed': SessionDismissedEvent;
  'pr:updated': PrUpdatedEvent;
  'inbox:updated': InboxUpdatedEvent;
  'boardflow:prep-finished': BoardflowPreparationFinishedEvent;
  'rate-limit:updated': RateLimitUpdatedEvent;
  'host:updated': HostUpdatedEvent;
  'managed:updated': Record<string, never>;
  'agent-conversation:updated': { conversationId: string };
}

export type SessionClientEventName = keyof SessionClientEventMap;

export type SessionClientEvent = {
  [TEventName in SessionClientEventName]: {
    eventName: TEventName;
    payload: SessionClientEventMap[TEventName];
  };
}[SessionClientEventName];
