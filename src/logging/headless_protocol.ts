import type { TunnelMessage } from './tunnel_protocol.js';
import type {
  ProcessId,
  SessionProcessControlOperation,
  SessionProcessNode,
  SessionProcessTerminationResultEvent,
} from '../common/session_process.js';

export type ProjectChatKind = 'trunk' | 'directory';

export interface HeadlessSessionInfo {
  sessionId?: string;
  command: string;
  interactive?: boolean;
  pty?: boolean;
  cols?: number;
  rows?: number;
  hidePlanDetails?: boolean;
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
  chatKind?: ProjectChatKind;
  returnTo?: string;
  workspacePath?: string;
  gitRemote?: string;
  /** The tim project's repository ID, when the location belongs to a known identity. */
  repositoryId?: string;
  terminalPaneId?: string;
  terminalType?: string;
  buildSha?: string;
  buildTime?: string;
  binaryPath?: string;
  /** The ID of the launch that started the process. */
  launchRequestId?: string;
  /** User-assigned display name for the session, set from the web UI. */
  customTitle?: string;
}

export interface HeadlessSessionInfoMessage extends HeadlessSessionInfo {
  type: 'session_info';
}

export interface HeadlessOutputMessage {
  type: 'output';
  seq: number;
  message: TunnelMessage;
}

export interface HeadlessPtyOutputMessage {
  type: 'pty_output';
  data: string;
}

export interface HeadlessReplayStartMessage {
  type: 'replay_start';
}

export interface HeadlessReplayEndMessage {
  type: 'replay_end';
}

export interface HeadlessPlanContentMessage {
  type: 'plan_content';
  content: string;
  tasks?: HeadlessPlanTask[];
}

export interface HeadlessPlanTask {
  title: string;
  description: string;
  done: boolean;
}

export interface HeadlessSessionEndedMessage {
  type: 'session_ended';
}

/** Complete process-tree state sent during the initial handshake/replay. */
export interface HeadlessProcessTreeSnapshotMessage {
  type: 'process_tree_snapshot';
  processes: SessionProcessNode[];
}

/** Complete process-tree state sent after a live registry change. */
export interface HeadlessProcessTreeUpdateMessage {
  type: 'process_tree_update';
  processes: SessionProcessNode[];
}

/** Result of a targeted executor termination request. */
export type HeadlessExecutorTerminationResultMessage = {
  type: 'executor_termination_result';
} & SessionProcessTerminationResultEvent;

/**
 * Request to run a session tool on the server. It goes to one connection that sent
 * `session_tools_granted`, and is not part of the history.
 */
export interface HeadlessSessionToolRequestMessage {
  type: 'session_tool_request';
  requestId: string;
  tool: string;
  input: Record<string, unknown>;
}

export type HeadlessMessage =
  | HeadlessSessionInfoMessage
  | HeadlessOutputMessage
  | HeadlessPtyOutputMessage
  | HeadlessReplayStartMessage
  | HeadlessReplayEndMessage
  | HeadlessPlanContentMessage
  | HeadlessSessionEndedMessage
  | HeadlessProcessTreeSnapshotMessage
  | HeadlessProcessTreeUpdateMessage
  | HeadlessExecutorTerminationResultMessage
  | HeadlessSessionToolRequestMessage;

/** Server→client message: response to a prompt_request. */
export interface HeadlessPromptResponseServerMessage {
  type: 'prompt_response';
  requestId: string;
  value?: unknown;
  error?: string;
}

/** Server→client message: free-form input from the GUI, or from another session. */
export interface HeadlessUserInputServerMessage {
  type: 'user_input';
  content: string;
  /** `session` when the text comes from another session and not from the user. */
  source?: 'session';
  /** The name of the session that sent the text. Only with `source`. */
  sourceName?: string;
}

/** Server→client message: raw PTY input bytes encoded as base64. */
export interface HeadlessPtyInputServerMessage {
  type: 'pty_input';
  data: string;
}

/** Server→client message: PTY terminal resize request. */
export interface HeadlessPtyResizeServerMessage {
  type: 'pty_resize';
  cols: number;
  rows: number;
}

/** Server→client message: request that the running session end gracefully. */
export interface HeadlessEndSessionServerMessage {
  type: 'end_session';
}

/** Server→client message: request that the running session receive SIGTERM. */
export interface HeadlessForceEndSessionServerMessage {
  type: 'force_end_session';
}

/** Server→client request to terminate one opaque executor node. */
export interface HeadlessTerminateExecutorServerMessage {
  type: 'terminate_executor';
  requestId: string;
  executorId: ProcessId;
  /** Omitted for backwards-compatible SIGTERM termination. */
  action?: SessionProcessControlOperation;
}

/** Server→client message: set or clear (null) the user-assigned session title. */
export interface HeadlessSetSessionTitleServerMessage {
  type: 'set_session_title';
  title: string | null;
}

/** Server→client message: browser notification subscriber status update. */
export interface HeadlessNotificationSubscribersMessage {
  type: 'notification_subscribers_changed';
  hasSubscribers: boolean;
}

/**
 * Server→client message: this connection accepts session tool requests. The server sends it only to
 * a session with authorization, and checks the authorization again for each request.
 */
export interface HeadlessSessionToolsGrantedServerMessage {
  type: 'session_tools_granted';
}

/** The text result of a session tool, or the error text. Both are for the agent. */
export type SessionToolOutcome = { ok: true; result: string } | { ok: false; error: string };

/** Server→client message: response to a session_tool_request. */
export type HeadlessSessionToolResponseServerMessage = {
  type: 'session_tool_response';
  requestId: string;
} & SessionToolOutcome;

/** Discriminated union of all server→client messages over the headless websocket. */
export type HeadlessServerMessage =
  | HeadlessPromptResponseServerMessage
  | HeadlessUserInputServerMessage
  | HeadlessPtyInputServerMessage
  | HeadlessPtyResizeServerMessage
  | HeadlessEndSessionServerMessage
  | HeadlessForceEndSessionServerMessage
  | HeadlessTerminateExecutorServerMessage
  | HeadlessSetSessionTitleServerMessage
  | HeadlessNotificationSubscribersMessage
  | HeadlessSessionToolsGrantedServerMessage
  | HeadlessSessionToolResponseServerMessage;
