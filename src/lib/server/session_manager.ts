import { EventEmitter } from 'node:events';

import type { Database } from 'bun:sqlite';

import { SvelteMap } from 'svelte/reactivity';
import type {
  HeadlessMessage,
  HeadlessServerMessage,
  HeadlessSessionInfo,
  SessionToolOutcome,
} from '../../logging/headless_protocol.js';
import {
  toProcessId,
  type SessionProcessControlOperation,
  type SessionProcessNode,
} from '../../common/session_process.js';
import type {
  SessionExecutorTerminationResult,
  SessionExecutorTerminationStatus,
  BoardflowPreparationFinishedEvent,
} from '#lib/types/session.js';
import type {
  FileChangeItem,
  PromptConfig,
  PromptType,
  StructuredMessage,
  TodoUpdateItem,
} from '../../logging/structured_messages.js';
import type { OutputOrigin, TunnelMessage } from '../../logging/tunnel_protocol.js';
import { debugLog } from '../../logging.js';
import { getProject, listProjects } from '$tim/db/project.js';
import { parseGitRemoteUrl } from '$common/git_url_parser.js';
import {
  RateLimitStore,
  extractClaudeRateLimit,
  extractCodexRateLimit,
} from './rate_limit_store.js';
import type { RateLimitState } from './rate_limit_store.js';
import { LaunchedChatLookup } from './session_tool_state.js';
import {
  ACTIVE_SESSION_MESSAGE_LIMITS,
  compactSessionMessages,
  estimateDisplayMessageBytes,
  estimateSessionMessageBytes,
  getInactiveSessionRetentionPolicy,
  getSessionLastActivityMs,
  resolveSessionRetentionConfig,
  type SessionRetentionConfig,
  type SessionRetentionConfigInput,
} from './session_retention.js';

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

export type StructuredMessagePayload = StructuredMessage extends infer T
  ? T extends StructuredMessage
    ? Omit<T, 'timestamp' | 'transportSource'>
    : never
  : never;

export interface StructuredMessageBody {
  type: 'structured';
  message: StructuredMessagePayload;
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

export interface KeyValuePairEntry {
  key: string;
  value: string;
}

export interface KeyValuePairsMessageBody {
  type: 'keyValuePairs';
  entries: KeyValuePairEntry[];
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
  rawType: StructuredMessage['type'] | TunnelMessage['type'] | string;
  /** Where raw stdout/stderr output originated (e.g. a workspace lifecycle command). */
  origin?: OutputOrigin;
  /** Agent or orchestrator that produced this message. */
  agentName?: string;
  /** A structured message of a child process, such as a subagent. */
  fromTunnel?: boolean;
  triggersNotification?: boolean;
}

export interface ActivePrompt {
  requestId: string;
  promptType: PromptType;
  promptConfig: PromptConfig;
  timeoutMs?: number;
}

export interface SessionPlanTask {
  title: string;
  description: string;
  done: boolean;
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

/** The remote host of a session that a runner relays. */
export interface SessionHost {
  hostId: string;
  hostName: string | null;
}

export interface MessagePayload {
  message: string;
  workspacePath: string;
  gitRemote: string | null;
  terminal?: {
    type: string;
    pane_id: string;
  };
}

export interface SessionSnapshot {
  sessions: SessionData[];
}

export interface SessionManagerEvents {
  'session:new': { session: SessionData };
  'session:update': { session: SessionData };
  'session:disconnect': { session: SessionData };
  'session:message': { connectionId: string; message: DisplayMessage };
  'session:plan-content': {
    connectionId: string;
    planContent: string;
    planTasks: SessionPlanTask[];
  };
  'session:process-tree': {
    connectionId: string;
    processTree: SessionProcessNode[];
  };
  'session:prompt': { connectionId: string; prompt: ActivePrompt };
  'session:prompt-cleared': { connectionId: string; requestId: string };
  'session:dismissed': { connectionId: string };
  'pr:updated': { prUrls: string[]; projectIds: number[] };
  'inbox:updated': { projectIds: number[] };
  'boardflow:prep-finished': BoardflowPreparationFinishedEvent;
  'rate-limit:updated': { state: RateLimitState };
  /** The state of a host changed (connection, report, error, revoke, or removal). */
  'host:updated': { hostId: string };
  /** Managed machines or managed launches changed. */
  'managed:updated': Record<string, never>;
  'agent-conversation:updated': { conversationId: string };
  /** Only for the server. It is not in `SESSION_EVENT_NAMES`, so web clients do not get it. */
  'session:tool-request': SessionToolRequestEvent;
}

/** A session asks the server to run a session tool. The request is only a claim: check it. */
export interface SessionToolRequestEvent {
  connectionId: string;
  requestId: string;
  tool: string;
  input: Record<string, unknown>;
}

type SessionEventName = keyof SessionManagerEvents;
type SessionEventListener<T extends SessionEventName> = (payload: SessionManagerEvents[T]) => void;
type AgentSender = (message: HeadlessServerMessage) => void;
export type PtySubscriber = (data: string) => void;

interface SessionInternals {
  deferredPromptEvents: ActivePrompt[];
  nextNotificationId: number;
  messageBytes: number;
}

interface PendingExecutorTermination {
  connectionId: string;
  executorId: string;
  resolve: (result: SessionExecutorTerminationResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The events that go to the web clients. */
const SESSION_EVENT_NAMES: SessionEventName[] = [
  'session:new',
  'session:update',
  'session:disconnect',
  'session:message',
  'session:plan-content',
  'session:process-tree',
  'session:prompt',
  'session:prompt-cleared',
  'session:dismissed',
  'pr:updated',
  'inbox:updated',
  'boardflow:prep-finished',
  'rate-limit:updated',
  'host:updated',
  'managed:updated',
  'agent-conversation:updated',
];

const NOTIFICATION_SEQ = 0;
const MAX_SNAPSHOT_MESSAGES = 500;
const EXECUTOR_TERMINATION_TIMEOUT_MS = 10_000;
const MAX_PTY_OUTPUT_CACHE_BYTES = 256 * 1024;
const INTERACTIVE_NOTIFICATION_EXCLUDED_COMMANDS = new Set(['agent', 'review-guide']);
// Also bound the cache by frame count so a flood of empty/tiny pty_output frames
// (which add ~0 decoded bytes) cannot grow `frames` without bound under the byte cap.
const MAX_PTY_OUTPUT_CACHE_FRAMES = 4096;

interface PtyOutputCache {
  frames: string[];
  byteCount: number;
}

function stripStructuredMessage(message: StructuredMessage): StructuredMessagePayload {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { timestamp, transportSource, ...payload } = message;
  return payload as StructuredMessagePayload;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The group of a session: the normalized Git remote, or else the workspace path. Sessions without
 * a remote on a remote host include the host ID, so that equal paths on two hosts do not share a
 * group. Local sessions keep `|<path>`, which HTTP notifications also use.
 */
export function sessionGroupKey(
  gitRemote?: string | null,
  workspacePath?: string | null,
  hostId?: string | null
): string {
  const normalizedRemote = normalizeSessionRemote(gitRemote);
  if (normalizedRemote) {
    return normalizedRemote;
  }

  if (hostId) {
    return `|${hostId}|${workspacePath ?? ''}`;
  }
  return `|${workspacePath ?? ''}`;
}

function normalizeSessionRemote(gitRemote?: string | null): string {
  if (!gitRemote) {
    return '';
  }

  const trimmedRemote = gitRemote.trim();
  if (!trimmedRemote) {
    return '';
  }

  const parsed = parseGitRemoteUrl(trimmedRemote);
  if (!parsed?.host || !parsed.fullName) {
    return trimmedRemote;
  }

  return `${parsed.host.toLowerCase()}/${parsed.fullName.toLowerCase()}`;
}

function terminalIdentityKey(
  terminalType?: string | null,
  terminalPaneId?: string | null
): string | null {
  if (!terminalType || !terminalPaneId) {
    return null;
  }

  return `${encodeURIComponent(terminalType)}:${encodeURIComponent(terminalPaneId)}`;
}

function getSessionTerminalIdentity(session: SessionData): string | null {
  return terminalIdentityKey(session.sessionInfo.terminalType, session.sessionInfo.terminalPaneId);
}

function getPayloadTerminalIdentity(payload: MessagePayload): string | null {
  return terminalIdentityKey(payload.terminal?.type, payload.terminal?.pane_id);
}

function notificationConnectionId(groupKey: string, terminalIdentity: string | null): string {
  return terminalIdentity
    ? `notification:${groupKey}:${terminalIdentity}`
    : `notification:${groupKey}`;
}

function selectSessionCandidate(
  candidates: SessionData[],
  terminalIdentity: string | null
): SessionData | undefined {
  if (terminalIdentity) {
    return candidates.find(
      (candidate) => getSessionTerminalIdentity(candidate) === terminalIdentity
    );
  }

  return candidates.length === 1 ? candidates[0] : undefined;
}

function estimateBase64DecodedByteLength(data: string): number {
  if (data.length === 0) {
    return 0;
  }

  let padding = 0;
  if (data.endsWith('==')) {
    padding = 2;
  } else if (data.endsWith('=')) {
    padding = 1;
  }

  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function formatTunnelMessage(
  connectionId: string,
  seq: number,
  message: TunnelMessage,
  sessionInfo?: Pick<HeadlessSessionInfo, 'command' | 'interactive'>
): DisplayMessage | null {
  switch (message.type) {
    case 'debug':
      return null;
    case 'structured': {
      try {
        const structured = message.message;
        // Validate that the payload is a plain object with a string type
        if (
          structured == null ||
          typeof structured !== 'object' ||
          Array.isArray(structured) ||
          typeof structured.type !== 'string'
        ) {
          return {
            id: `${connectionId}:${seq}`,
            seq,
            timestamp: new Date().toISOString(),
            category: 'log',
            bodyType: 'text',
            body: {
              type: 'text',
              text: `[malformed structured message]`,
            },
            rawType: 'unknown' as StructuredMessage['type'],
            agentName: message.agentName,
          };
        }
        const triggersNotification =
          structured.type === 'agent_session_end' &&
          structured.transportSource !== 'tunnel' &&
          sessionInfo?.interactive === true &&
          !INTERACTIVE_NOTIFICATION_EXCLUDED_COMMANDS.has(sessionInfo.command);
        const stripped = stripStructuredMessage(structured);
        return {
          id: `${connectionId}:${seq}`,
          seq,
          timestamp: structured.timestamp ?? new Date().toISOString(),
          category: 'structured',
          bodyType: 'structured',
          body: {
            type: 'structured',
            message: stripped,
          },
          rawType: structured.type,
          agentName: message.agentName,
          ...(structured.transportSource === 'tunnel' ? { fromTunnel: true } : {}),
          triggersNotification,
        };
      } catch {
        return {
          id: `${connectionId}:${seq}`,
          seq,
          timestamp: message.message?.timestamp ?? new Date().toISOString(),
          category: 'log',
          bodyType: 'text',
          body: {
            type: 'text',
            text: `[unknown: ${(message.message as { type?: string })?.type ?? 'no type'}]`,
          },
          rawType:
            (message.message as { type?: string })?.type ??
            ('unknown' as StructuredMessage['type']),
          agentName: message.agentName,
        };
      }
    }
    case 'stdout':
    case 'stderr':
      return {
        id: `${connectionId}:${seq}`,
        seq,
        timestamp: new Date().toISOString(),
        category: 'log',
        bodyType: 'monospaced',
        body: {
          type: 'monospaced',
          text: message.data,
        },
        rawType: message.type,
        origin: message.origin,
        agentName: message.agentName,
      };
    case 'log':
    case 'error':
    case 'warn':
      return {
        id: `${connectionId}:${seq}`,
        seq,
        timestamp: new Date().toISOString(),
        category: message.type === 'error' || message.type === 'warn' ? 'error' : 'log',
        bodyType: 'text',
        body: {
          type: 'text',
          text: message.args.join(' '),
        },
        rawType: message.type,
        agentName: message.agentName,
      };
    case 'process_register':
    case 'process_update':
    case 'process_exit':
    case 'process_remove':
    case 'terminate_executor_result':
      return null;
  }
}

/** Active sessions and sessions whose host is offline may still run. */
function isRunningStatus(status: SessionStatus): boolean {
  return status === 'active' || status === 'host_offline';
}

export class SessionManager {
  private readonly eventEmitter = new EventEmitter({ captureRejections: false });
  private readonly sessions = new SvelteMap<string, SessionData>();
  private readonly sessionsByPlanUuid = new SvelteMap<string, SessionData[]>();
  private readonly sessionsByPrUrl = new SvelteMap<string, SessionData[]>();
  private readonly senders = new Map<string, AgentSender>();
  private readonly pendingExecutorTerminations = new Map<string, PendingExecutorTermination>();
  private readonly ptySubscribers = new Map<string, Set<PtySubscriber>>();
  private readonly ptyOutputCaches = new Map<string, PtyOutputCache>();
  private readonly internals = new Map<string, SessionInternals>();
  private readonly rateLimitStore = new RateLimitStore();
  private projectIdByRemote: Map<string, number> | null = null;
  private sseSubscriberCount = 0;
  private readonly retentionConfig: SessionRetentionConfig;
  private readonly now: () => number;
  private readonly launchedChats: LaunchedChatLookup;
  private readonly pruneTimer: ReturnType<typeof setInterval> | null;

  constructor(
    private readonly db: Database,
    options: {
      retention?: SessionRetentionConfigInput;
      now?: () => number;
      autoPruneIntervalMs?: number;
      /** The ID of the server host. Launch records use it for chats on the server machine. */
      getServerHostId?: () => string | null;
    } = {}
  ) {
    this.eventEmitter.setMaxListeners(0);
    this.retentionConfig = resolveSessionRetentionConfig(options.retention);
    this.now = options.now ?? Date.now;
    this.launchedChats = new LaunchedChatLookup(
      db,
      this,
      options.getServerHostId ?? ((): null => null)
    );
    const autoPruneIntervalMs = options.autoPruneIntervalMs ?? 60_000;
    this.pruneTimer =
      autoPruneIntervalMs > 0
        ? setInterval(() => {
            this.pruneSessions();
          }, autoPruneIntervalMs)
        : null;
    this.pruneTimer?.unref?.();
  }

  stop(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
    }
    this.resolvePendingExecutorTerminations(undefined, 'request_failed');
  }

  private resolvePendingExecutorTerminations(
    connectionId: string | undefined,
    status: 'offline' | 'request_failed'
  ): void {
    for (const [requestId, pending] of this.pendingExecutorTerminations) {
      if (connectionId !== undefined && pending.connectionId !== connectionId) {
        continue;
      }
      clearTimeout(pending.timer);
      this.pendingExecutorTerminations.delete(requestId);
      pending.resolve({ executorId: pending.executorId, status });
    }
  }

  handleWebSocketConnect(
    connectionId: string,
    sendToAgent: AgentSender,
    startedAt?: string,
    host?: SessionHost
  ): SessionData {
    const connectedAt = startedAt ?? new Date().toISOString();
    const hostId = host?.hostId ?? null;
    const session: SessionData = {
      connectionId,
      sessionInfo: { command: 'unknown' },
      pty: false,
      status: 'active',
      hostId,
      hostName: host ? host.hostName : null,
      parentChatId: null,
      projectId: null,
      planContent: null,
      planTasks: [],
      processTree: [],
      messages: [],
      activePrompts: [],
      isReplaying: false,
      groupKey: sessionGroupKey(null, null, hostId),
      connectedAt,
      disconnectedAt: null,
    };

    this.sessions.set(connectionId, session);
    this.senders.set(connectionId, sendToAgent);
    this.internals.set(connectionId, {
      deferredPromptEvents: [],
      nextNotificationId: 0,
      messageBytes: 0,
    });
    this.syncSessionPlanIndex(session);
    this.syncSessionPrIndex(session);

    try {
      sendToAgent({
        type: 'notification_subscribers_changed',
        hasSubscribers: this.sseSubscriberCount > 0,
      });
    } catch {
      // Ignore initial sync failures; normal disconnect cleanup will follow.
    }

    this.emit('session:new', { session: this.cloneSessionMetadata(session) });

    return this.cloneSession(session);
  }

  handleWebSocketDisconnect(connectionId: string): SessionData | null {
    this.senders.delete(connectionId);
    this.resolvePendingExecutorTerminations(connectionId, 'offline');
    const session = this.sessions.get(connectionId);
    if (!session) {
      return null;
    }

    session.status = 'offline';
    session.disconnectedAt = new Date().toISOString();
    session.isReplaying = false;
    session.activePrompts = [];
    session.processTree = [];

    const internals = this.internals.get(connectionId);
    if (internals) {
      internals.deferredPromptEvents = [];
    }

    const compacted = this.compactInactiveSessionMessages(session);
    this.syncSessionPlanIndex(session);
    this.syncSessionPrIndex(session);
    this.emit('session:disconnect', { session: this.cloneSessionMetadata(session) });
    if (compacted) {
      this.emitSessionTranscriptUpdate(session);
    }
    this.pruneSessions();

    return this.cloneSession(session);
  }

  /**
   * The runner of the session's host disconnected. The session keeps its transcript and is not
   * pruned or compacted, but it has no controls until the host connects again.
   */
  markHostOffline(connectionId: string): SessionData | null {
    const session = this.sessions.get(connectionId);
    if (!session || session.status !== 'active') {
      return null;
    }

    this.senders.delete(connectionId);
    this.resolvePendingExecutorTerminations(connectionId, 'offline');
    session.status = 'host_offline';
    session.isReplaying = false;
    session.activePrompts = [];
    session.processTree = [];

    const internals = this.internals.get(connectionId);
    if (internals) {
      internals.deferredPromptEvents = [];
    }

    this.emit('session:update', { session: this.cloneSessionMetadata(session) });
    return this.cloneSession(session);
  }

  /**
   * Removes a session whatever its status, before a full replay of the same session is applied.
   * Used by the remote session relay, where the old session can still be active or host offline.
   */
  replaceSession(connectionId: string): boolean {
    return this.removeSession(connectionId);
  }

  handleWebSocketMessage(connectionId: string, message: HeadlessMessage): void {
    const session = this.sessions.get(connectionId);
    if (!session) {
      return;
    }

    switch (message.type) {
      case 'session_info': {
        const previousPlanUuid = session.sessionInfo.planUuid ?? null;
        const previousPrUrl = session.sessionInfo.linkedPrUrl ?? null;
        session.sessionInfo = {
          command: message.command,
          interactive: message.interactive,
          pty: message.pty,
          cols: message.cols,
          rows: message.rows,
          hidePlanDetails: message.hidePlanDetails,
          sessionId: message.sessionId,
          planId: message.planId,
          planUuid: message.planUuid,
          planTitle: message.planTitle,
          linkedPlanId: message.linkedPlanId,
          linkedPlanUuid: message.linkedPlanUuid,
          linkedPlanTitle: message.linkedPlanTitle,
          linkedPrUrl: message.linkedPrUrl,
          linkedPrNumber: message.linkedPrNumber,
          linkedPrTitle: message.linkedPrTitle,
          projectChatId: message.projectChatId,
          agentConversation: message.agentConversation,
          chatKind: message.chatKind,
          returnTo: message.returnTo,
          workspacePath: message.workspacePath,
          gitRemote: message.gitRemote,
          repositoryId: message.repositoryId,
          terminalPaneId: message.terminalPaneId,
          terminalType: message.terminalType,
          buildSha: message.buildSha,
          buildTime: message.buildTime,
          binaryPath: message.binaryPath,
          customTitle: message.customTitle,
          launchRequestId: message.launchRequestId,
        };
        session.pty = message.pty === true;
        session.groupKey = sessionGroupKey(
          message.gitRemote,
          message.workspacePath,
          session.hostId
        );
        // The session can only claim a chat ID. The record of the launch gives the parent.
        const launchedChat = this.launchedChats.rowForSession(session);
        session.parentChatId = launchedChat?.parent_chat_id ?? null;
        // A project agent can run outside the checkouts of its project, so its launch record
        // comes first.
        session.projectId =
          (message.agentConversation === 'project' ? launchedChat?.project_id : null) ??
          this.resolveProjectId(message.gitRemote, message.repositoryId);

        this.syncSessionPlanIndex(session, previousPlanUuid);
        this.syncSessionPrIndex(session, previousPrUrl);
        this.emit('session:update', { session: this.cloneSessionMetadata(session) });
        return;
      }
      case 'replay_start':
        session.isReplaying = true;
        this.internals.get(connectionId)!.deferredPromptEvents = [];
        this.syncSessionPlanIndex(session);
        this.syncSessionPrIndex(session);
        this.emit('session:update', { session: this.cloneSessionMetadata(session) });
        return;
      case 'replay_end': {
        session.isReplaying = false;
        const deferredPrompts = this.internals.get(connectionId)?.deferredPromptEvents ?? [];
        // Emit a full session snapshot so existing SSE clients catch up on replayed
        // messages that were intentionally not streamed as session:message events.
        // Then emit session:prompt for each deferred prompt so the client builds
        // the queue incrementally without duplication.
        this.syncSessionPlanIndex(session);
        this.syncSessionPrIndex(session);
        this.emit('session:update', { session: this.cloneSession(session) });
        for (const deferredPrompt of deferredPrompts) {
          session.activePrompts.push(cloneActivePrompt(deferredPrompt));
          this.emit('session:prompt', {
            connectionId,
            prompt: cloneActivePrompt(deferredPrompt),
          });
        }
        this.internals.get(connectionId)!.deferredPromptEvents = [];
        return;
      }
      case 'plan_content':
        session.planContent = message.content;
        session.planTasks = message.tasks ?? [];
        this.syncSessionPlanIndex(session);
        this.syncSessionPrIndex(session);
        this.emit('session:plan-content', {
          connectionId,
          planContent: message.content,
          planTasks: session.planTasks,
        });
        return;
      case 'process_tree_snapshot':
      case 'process_tree_update': {
        if (session.status !== 'active') {
          return;
        }
        session.processTree = message.processes.map((process) => ({ ...process }));
        this.emit('session:process-tree', {
          connectionId,
          processTree: session.processTree.map((process) => ({ ...process })),
        });
        return;
      }
      case 'executor_termination_result': {
        const pending = this.pendingExecutorTerminations.get(message.requestId);
        if (
          !pending ||
          pending.connectionId !== connectionId ||
          pending.executorId !== message.executorId
        ) {
          return;
        }

        clearTimeout(pending.timer);
        this.pendingExecutorTerminations.delete(message.requestId);
        pending.resolve({
          executorId: message.executorId,
          status: message.result as SessionExecutorTerminationStatus,
          ...(message.error ? { message: message.error } : {}),
        });
        return;
      }
      case 'output': {
        const displayMessage = formatTunnelMessage(
          connectionId,
          message.seq,
          message.message,
          session.sessionInfo
        );
        if (displayMessage) {
          session.messages.push(displayMessage);
          const internals = this.internals.get(connectionId);
          if (internals) {
            internals.messageBytes += estimateDisplayMessageBytes(displayMessage);
          }
        }

        if (message.message.type === 'structured' && message.message.message != null) {
          this.handleStructuredSideEffects(connectionId, session, message.message.message);
        }

        this.syncSessionPlanIndex(session);
        this.syncSessionPrIndex(session);
        if (displayMessage && !session.isReplaying) {
          this.emit('session:message', { connectionId, message: { ...displayMessage } });
        }
        if (displayMessage && this.compactActiveSessionMessages(session) && !session.isReplaying) {
          this.emitSessionTranscriptUpdate(session);
        }

        return;
      }
      case 'pty_output':
        if (session.pty) {
          this.broadcastPtyOutput(connectionId, message.data);
        }
        return;
      case 'session_tool_request':
        this.emit('session:tool-request', {
          connectionId,
          requestId: message.requestId,
          tool: message.tool,
          input: message.input,
        });
        return;
      case 'session_ended':
        // The agent is shutting down gracefully. This message confirms all prior
        // messages have been sent. The actual disconnect event will follow shortly.
        return;
    }
  }

  handleHttpNotification(payload: MessagePayload): SessionData {
    const now = new Date().toISOString();
    const groupKey = sessionGroupKey(payload.gitRemote, payload.workspacePath);
    const terminalIdentity = getPayloadTerminalIdentity(payload);

    const notificationCandidates = [...this.sessions.values()].filter(
      (session) => session.status === 'notification' && session.groupKey === groupKey
    );
    const existing =
      selectSessionCandidate(notificationCandidates, terminalIdentity) ??
      this.sessions.get(notificationConnectionId(groupKey, terminalIdentity));
    const connectionId =
      existing?.connectionId ?? notificationConnectionId(groupKey, terminalIdentity);
    const sessionInfo: HeadlessSessionInfo = {
      command: 'notification',
      interactive: false,
      workspacePath: payload.workspacePath,
      gitRemote: payload.gitRemote ?? undefined,
      terminalPaneId: payload.terminal?.pane_id,
      terminalType: payload.terminal?.type,
    };

    const session =
      existing ??
      ({
        connectionId,
        sessionInfo,
        pty: false,
        status: 'notification',
        hostId: null,
        hostName: null,
        parentChatId: null,
        projectId: this.resolveProjectId(payload.gitRemote),
        planContent: null,
        planTasks: [],
        processTree: [],
        messages: [],
        activePrompts: [],
        isReplaying: false,
        groupKey,
        connectedAt: now,
        disconnectedAt: now,
      } satisfies SessionData);

    const previousPlanUuid = existing?.sessionInfo.planUuid ?? null;
    const previousPrUrl = existing?.sessionInfo.linkedPrUrl ?? null;
    session.sessionInfo = sessionInfo;
    session.status = 'notification';
    session.disconnectedAt = now;
    session.processTree = [];
    session.projectId = this.resolveProjectId(payload.gitRemote);
    session.groupKey = groupKey;
    const existingInternals = this.internals.get(connectionId);
    if (!existingInternals) {
      this.internals.set(connectionId, {
        deferredPromptEvents: [],
        nextNotificationId: 0,
        messageBytes: 0,
      });
    }

    const displayMessage: DisplayMessage = {
      id: this.nextSyntheticMessageId(connectionId, 'notif'),
      seq: NOTIFICATION_SEQ,
      timestamp: now,
      category: 'log',
      bodyType: 'text',
      body: {
        type: 'text',
        text: payload.message,
      },
      rawType: 'log',
      triggersNotification: true,
    };
    session.messages.push(displayMessage);
    const internals = this.internals.get(connectionId);
    if (internals) {
      internals.messageBytes += estimateDisplayMessageBytes(displayMessage);
    }
    const compacted = this.compactInactiveSessionMessages(session);

    this.sessions.set(connectionId, session);
    this.syncSessionPlanIndex(session, previousPlanUuid);
    this.syncSessionPrIndex(session, previousPrUrl);
    // Use metadata-only clone to avoid duplicating the message that session:message also sends
    this.emit(existing ? 'session:update' : 'session:new', {
      session: this.cloneSessionMetadata(session),
    });
    this.emit('session:message', { connectionId, message: { ...displayMessage } });
    if (compacted) {
      this.emitSessionTranscriptUpdate(session);
    }
    this.pruneSessions();
    return this.cloneSession(session);
  }

  sendPromptResponse(
    connectionId: string,
    requestId: string,
    value: unknown
  ): 'sent' | 'no_session' | 'no_prompt' {
    const session = this.sessions.get(connectionId);
    if (!session) {
      return 'no_session';
    }

    const prompt = session.activePrompts.find(
      (activePrompt) => activePrompt.requestId === requestId
    );
    if (!prompt) {
      return 'no_prompt';
    }

    const sent = this.trySend(connectionId, {
      type: 'prompt_response',
      requestId,
      value,
    });

    if (sent) {
      session.activePrompts = session.activePrompts.filter(
        (activePrompt) => activePrompt.requestId !== requestId
      );
      this.syncSessionPlanIndex(session);
      this.syncSessionPrIndex(session);
      this.emit('session:prompt-cleared', { connectionId, requestId });
      return 'sent';
    }

    return 'no_session';
  }

  sendUserInput(connectionId: string, content: string): boolean {
    return this.trySend(connectionId, {
      type: 'user_input',
      content,
    });
  }

  /** Sends text from another session to the agent. The transcript shows `sourceName`. */
  sendInputFromSession(connectionId: string, content: string, sourceName: string): boolean {
    return this.trySend(connectionId, {
      type: 'user_input',
      content,
      source: 'session',
      sourceName,
    });
  }

  async terminateExecutor(
    connectionId: string,
    executorId: string
  ): Promise<SessionExecutorTerminationResult> {
    return this.requestExecutorControl(connectionId, executorId, 'terminate');
  }

  async endExecutor(
    connectionId: string,
    executorId: string
  ): Promise<SessionExecutorTerminationResult> {
    return this.requestExecutorControl(connectionId, executorId, 'end');
  }

  private async requestExecutorControl(
    connectionId: string,
    executorId: string,
    operation: SessionProcessControlOperation
  ): Promise<SessionExecutorTerminationResult> {
    const session = this.sessions.get(connectionId);
    if (!session) {
      return { executorId, status: 'session_not_found' };
    }
    if (session.status !== 'active' || !this.senders.has(connectionId)) {
      return { executorId, status: 'offline' };
    }

    const processId = toProcessId(executorId);
    if (!processId) {
      return { executorId, status: 'unknown_executor' };
    }

    const requestId = crypto.randomUUID();
    const resultPromise = new Promise<SessionExecutorTerminationResult>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingExecutorTerminations.get(requestId);
        if (!pending) {
          return;
        }
        this.pendingExecutorTerminations.delete(requestId);
        resolve({ executorId, status: 'request_timeout' });
      }, EXECUTOR_TERMINATION_TIMEOUT_MS);
      timer.unref?.();
      this.pendingExecutorTerminations.set(requestId, {
        connectionId,
        executorId,
        resolve,
        timer,
      });
    });

    if (
      !this.trySend(connectionId, {
        type: 'terminate_executor',
        requestId,
        executorId: processId,
        ...(operation !== 'terminate' ? { action: operation } : {}),
      })
    ) {
      const pending = this.pendingExecutorTerminations.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingExecutorTerminations.delete(requestId);
        pending.resolve({ executorId, status: 'offline' });
      }
    }

    return resultPromise;
  }

  sendPtyInput(connectionId: string, data: string): boolean {
    return this.trySend(connectionId, {
      type: 'pty_input',
      data,
    });
  }

  sendPtyResize(connectionId: string, cols: number, rows: number): boolean {
    return this.trySend(connectionId, {
      type: 'pty_resize',
      cols,
      rows,
    });
  }

  endSession(connectionId: string): boolean {
    return this.trySend(connectionId, { type: 'end_session' });
  }

  forceEndSession(connectionId: string): boolean {
    return this.trySend(connectionId, { type: 'force_end_session' });
  }

  /** Tells a session that this server accepts its session tool requests. */
  sendSessionToolsGranted(connectionId: string): boolean {
    return this.trySend(connectionId, { type: 'session_tools_granted' });
  }

  sendSessionToolResponse(
    connectionId: string,
    requestId: string,
    outcome: SessionToolOutcome
  ): boolean {
    return this.trySend(connectionId, { type: 'session_tool_response', requestId, ...outcome });
  }

  /**
   * Sets or clears (null/blank) the user-assigned title of a session. The title is applied
   * locally right away and sent to the live tim process, which owns it and re-reports it in
   * later session_info messages. Returns false when the session does not exist.
   */
  renameSession(connectionId: string, title: string | null): boolean {
    const session = this.sessions.get(connectionId);
    if (!session) {
      return false;
    }

    const customTitle = title?.trim() || undefined;
    session.sessionInfo = { ...session.sessionInfo, customTitle };
    this.trySend(connectionId, { type: 'set_session_title', title: customTitle ?? null });
    this.emit('session:update', { session: this.cloneSessionMetadata(session) });
    return true;
  }

  registerSSESubscriber(): void {
    this.sseSubscriberCount += 1;
    if (this.sseSubscriberCount === 1) {
      this.broadcastNotificationSubscribers(true);
    }
  }

  unregisterSSESubscriber(): void {
    this.sseSubscriberCount = Math.max(0, this.sseSubscriberCount - 1);
    if (this.sseSubscriberCount === 0) {
      this.broadcastNotificationSubscribers(false);
    }
  }

  registerPtySubscriber(connectionId: string, send: PtySubscriber): () => void {
    let subscribers = this.ptySubscribers.get(connectionId);
    if (!subscribers) {
      subscribers = new Set<PtySubscriber>();
      this.ptySubscribers.set(connectionId, subscribers);
    }

    subscribers.add(send);
    this.replayCachedPtyOutput(connectionId, send);

    return (): void => {
      this.unregisterPtySubscriber(connectionId, send);
    };
  }

  private unregisterPtySubscriber(connectionId: string, send: PtySubscriber): void {
    const subscribers = this.ptySubscribers.get(connectionId);
    if (!subscribers) {
      return;
    }

    subscribers.delete(send);
    if (subscribers.size === 0) {
      this.ptySubscribers.delete(connectionId);
    }
  }

  private broadcastPtyOutput(connectionId: string, data: string): void {
    this.appendPtyOutputCache(connectionId, data);

    const subscribers = this.ptySubscribers.get(connectionId);
    if (!subscribers) {
      return;
    }

    for (const subscriber of subscribers) {
      try {
        subscriber(data);
      } catch (error) {
        debugLog(`Removing PTY subscriber for connection ${connectionId} after send error:`, error);
        this.unregisterPtySubscriber(connectionId, subscriber);
      }
    }
  }

  private replayCachedPtyOutput(connectionId: string, subscriber: PtySubscriber): void {
    const cache = this.ptyOutputCaches.get(connectionId);
    if (!cache) {
      return;
    }

    for (const frame of cache.frames) {
      try {
        subscriber(frame);
      } catch (error) {
        debugLog(
          `Removing PTY subscriber for connection ${connectionId} after replay send error:`,
          error
        );
        this.unregisterPtySubscriber(connectionId, subscriber);
        return;
      }
    }
  }

  private appendPtyOutputCache(connectionId: string, data: string): void {
    const frameByteCount = estimateBase64DecodedByteLength(data);
    const cache = this.ptyOutputCaches.get(connectionId) ?? { frames: [], byteCount: 0 };

    cache.frames.push(data);
    cache.byteCount += frameByteCount;

    // Evict oldest frames while over either cap, but always keep at least the most
    // recent frame so a single oversized frame still replays a populated screen.
    while (
      (cache.byteCount > MAX_PTY_OUTPUT_CACHE_BYTES ||
        cache.frames.length > MAX_PTY_OUTPUT_CACHE_FRAMES) &&
      cache.frames.length > 1
    ) {
      const evictedFrame = cache.frames.shift();
      if (evictedFrame == null) {
        break;
      }
      cache.byteCount = Math.max(
        0,
        cache.byteCount - estimateBase64DecodedByteLength(evictedFrame)
      );
    }

    this.ptyOutputCaches.set(connectionId, cache);
  }

  private clearPtySessionState(connectionId: string): void {
    this.ptySubscribers.delete(connectionId);
    this.ptyOutputCaches.delete(connectionId);
  }

  private trySend(connectionId: string, message: HeadlessServerMessage): boolean {
    const sender = this.senders.get(connectionId);
    if (!sender) {
      return false;
    }

    try {
      sender(message);
      return true;
    } catch {
      // Socket may have closed between the check and the send
      this.senders.delete(connectionId);
      return false;
    }
  }

  dismissSession(connectionId: string): boolean {
    const session = this.sessions.get(connectionId);
    if (!session || session.status === 'active' || session.status === 'host_offline') {
      return false;
    }

    return this.removeSession(connectionId);
  }

  dismissInactiveSessions(): number {
    let dismissed = 0;
    for (const [connectionId, session] of this.sessions) {
      if (session.status !== 'active' && session.status !== 'host_offline') {
        dismissed += this.removeSession(connectionId) ? 1 : 0;
      }
    }
    return dismissed;
  }

  hasActiveSessionForPlan(
    planUuid: string,
    command?: string | string[]
  ): { active: boolean; connectionId?: string } {
    for (const session of this.sessionsByPlanUuid.get(planUuid) ?? []) {
      if (
        isRunningStatus(session.status) &&
        session.sessionInfo.planUuid === planUuid &&
        (command == null ||
          (Array.isArray(command)
            ? command.includes(session.sessionInfo.command)
            : session.sessionInfo.command === command))
      ) {
        return { active: true, connectionId: session.connectionId };
      }
    }

    return { active: false };
  }

  /**
   * The plan and command of each session with a plan that may still run (active or host
   * offline), on all hosts.
   */
  listRunningPlanSessions(): Array<{ planUuid: string; command: string }> {
    const result: Array<{ planUuid: string; command: string }> = [];
    for (const [planUuid, sessions] of this.sessionsByPlanUuid) {
      for (const session of sessions) {
        if (isRunningStatus(session.status) && session.sessionInfo.planUuid === planUuid) {
          result.push({ planUuid, command: session.sessionInfo.command });
        }
      }
    }
    return result;
  }

  hasActiveSessionForPr(
    canonicalPrUrl: string,
    command?: string | string[]
  ): { active: boolean; connectionId?: string } {
    for (const session of this.sessionsByPrUrl.get(canonicalPrUrl) ?? []) {
      if (
        isRunningStatus(session.status) &&
        session.sessionInfo.linkedPrUrl === canonicalPrUrl &&
        (command == null ||
          (Array.isArray(command)
            ? command.includes(session.sessionInfo.command)
            : session.sessionInfo.command === command))
      ) {
        return { active: true, connectionId: session.connectionId };
      }
    }

    return { active: false };
  }

  // Clones sessions with messages capped at MAX_SNAPSHOT_MESSAGES per session.
  getSessionSnapshot(): SessionSnapshot {
    this.pruneSessions();
    return {
      sessions: [...this.sessions.values()]
        .map((session) => this.cloneSession(session, MAX_SNAPSHOT_MESSAGES))
        .toSorted((a, b) => a.connectedAt.localeCompare(b.connectedAt)),
    };
  }

  getSessionMetadataSnapshot(): SessionSnapshot {
    this.pruneSessions();
    return {
      sessions: [...this.sessions.values()]
        .map((session) => this.cloneSessionMetadata(session))
        .toSorted((a, b) => a.connectedAt.localeCompare(b.connectedAt)),
    };
  }

  getSessionTranscript(connectionId: string): SessionData | null {
    const session = this.sessions.get(connectionId);
    return session ? this.cloneSession(session, MAX_SNAPSHOT_MESSAGES) : null;
  }

  /** The stored sessions, without a copy. Only for server code that reads them immediately. */
  getStoredSessions(): Iterable<Readonly<SessionData>> {
    return this.sessions.values();
  }

  /** One stored session, without a copy. See `getStoredSessions()`. */
  getStoredSession(connectionId: string): Readonly<SessionData> | null {
    return this.sessions.get(connectionId) ?? null;
  }

  hasSession(connectionId: string): boolean {
    return this.sessions.has(connectionId);
  }

  hasPtySession(connectionId: string): boolean {
    return this.sessions.get(connectionId)?.pty === true;
  }

  pruneSessions(nowMs: number = this.now()): { removed: number; compacted: number } {
    let removed = 0;
    let compacted = 0;
    const inactiveSessions: SessionData[] = [];

    for (const session of this.sessions.values()) {
      if (isRunningStatus(session.status) || session.activePrompts.length > 0) {
        continue;
      }

      const policy = getInactiveSessionRetentionPolicy(session.sessionInfo.command, session.status);
      if (nowMs - getSessionLastActivityMs(session) >= policy.ttlMs) {
        removed += this.removeSession(session.connectionId) ? 1 : 0;
        continue;
      }

      if (this.compactInactiveSessionMessages(session)) {
        compacted += 1;
        this.emitSessionTranscriptUpdate(session);
      }
      inactiveSessions.push(session);
    }

    inactiveSessions.sort((a, b) => getSessionLastActivityMs(a) - getSessionLastActivityMs(b));
    let inactiveBytes = inactiveSessions.reduce(
      (total, session) => total + estimateSessionMessageBytes(session),
      0
    );
    let inactiveCount = inactiveSessions.length;

    for (const session of inactiveSessions) {
      if (
        inactiveCount <= this.retentionConfig.maxInactiveSessions &&
        inactiveBytes <= this.retentionConfig.maxInactiveBytes
      ) {
        break;
      }

      const sessionBytes = estimateSessionMessageBytes(session);
      if (this.removeSession(session.connectionId)) {
        removed += 1;
        inactiveCount -= 1;
        inactiveBytes = Math.max(0, inactiveBytes - sessionBytes);
      }
    }

    return { removed, compacted };
  }

  getRateLimitState(): RateLimitState {
    return this.rateLimitStore.getState();
  }

  subscribe<T extends SessionEventName>(
    eventName: T,
    listener: SessionEventListener<T>
  ): () => void {
    this.eventEmitter.on(eventName, listener);
    return () => this.unsubscribe(eventName, listener);
  }

  unsubscribe<T extends SessionEventName>(eventName: T, listener: SessionEventListener<T>): void {
    this.eventEmitter.off(eventName, listener);
  }

  hasPrUpdateListeners(): boolean {
    return this.eventEmitter.listenerCount('pr:updated') > 0;
  }

  emitPrUpdate(prUrls: string[], projectIds: number[]): void {
    if (prUrls.length === 0) {
      return;
    }

    this.emit('pr:updated', { prUrls, projectIds });
  }

  hasInboxUpdateListeners(): boolean {
    return this.eventEmitter.listenerCount('inbox:updated') > 0;
  }

  emitInboxUpdate(projectIds: number[]): void {
    if (projectIds.length === 0) {
      return;
    }

    this.emit('inbox:updated', { projectIds });
  }

  /** Tell the web clients that the state of a host changed. */
  emitHostUpdated(hostId: string): void {
    this.emit('host:updated', { hostId });
  }

  /** Tell the web clients that managed machines or managed launches changed. */
  emitManagedUpdated(): void {
    this.emit('managed:updated', {});
  }

  /** Tell the web clients that the messages or the state of an agent conversation changed. */
  emitAgentConversationUpdated(conversationId: string): void {
    this.emit('agent-conversation:updated', { conversationId });
  }

  /** Tell the web clients that the agent finished a Boardflow inbox preparation. */
  emitBoardflowPreparationFinished(event: BoardflowPreparationFinishedEvent): void {
    this.emit('boardflow:prep-finished', event);
  }

  private emit<T extends SessionEventName>(eventName: T, payload: SessionManagerEvents[T]): void {
    this.eventEmitter.emit(eventName, payload);
  }

  private syncSessionPlanIndex(session: SessionData, previousPlanUuid?: string | null): void {
    const currentPlanUuid = session.sessionInfo.planUuid ?? null;
    const normalizedPreviousPlanUuid = previousPlanUuid ?? null;

    if (normalizedPreviousPlanUuid && normalizedPreviousPlanUuid !== currentPlanUuid) {
      this.removeSessionFromPlanIndex(session, normalizedPreviousPlanUuid);
    }

    if (!currentPlanUuid) {
      return;
    }

    const indexedSessions = this.sessionsByPlanUuid.get(currentPlanUuid);
    if (!indexedSessions) {
      this.sessionsByPlanUuid.set(currentPlanUuid, [session]);
      return;
    }

    const existingIndex = indexedSessions.findIndex(
      (indexedSession) => indexedSession.connectionId === session.connectionId
    );
    if (existingIndex === -1) {
      this.sessionsByPlanUuid.set(currentPlanUuid, [...indexedSessions, session]);
      return;
    }

    if (indexedSessions[existingIndex] !== session) {
      const nextSessions = [...indexedSessions];
      nextSessions[existingIndex] = session;
      this.sessionsByPlanUuid.set(currentPlanUuid, nextSessions);
    }
  }

  private removeSessionFromPlanIndex(session: SessionData, planUuidOverride?: string | null): void {
    const planUuid = planUuidOverride ?? session.sessionInfo.planUuid ?? null;
    if (!planUuid) {
      return;
    }

    const indexedSessions = this.sessionsByPlanUuid.get(planUuid);
    if (!indexedSessions) {
      return;
    }

    const nextSessions = indexedSessions.filter(
      (indexedSession) => indexedSession.connectionId !== session.connectionId
    );
    if (nextSessions.length === 0) {
      this.sessionsByPlanUuid.delete(planUuid);
      return;
    }

    if (nextSessions.length !== indexedSessions.length) {
      this.sessionsByPlanUuid.set(planUuid, nextSessions);
    }
  }

  private syncSessionPrIndex(session: SessionData, previousPrUrl?: string | null): void {
    const currentPrUrl = session.sessionInfo.linkedPrUrl ?? null;
    const normalizedPreviousPrUrl = previousPrUrl ?? null;

    if (normalizedPreviousPrUrl && normalizedPreviousPrUrl !== currentPrUrl) {
      this.removeSessionFromPrUrlIndex(session, normalizedPreviousPrUrl);
    }

    if (!currentPrUrl) {
      return;
    }

    const indexedSessions = this.sessionsByPrUrl.get(currentPrUrl);
    if (!indexedSessions) {
      this.sessionsByPrUrl.set(currentPrUrl, [session]);
      return;
    }

    const existingIndex = indexedSessions.findIndex(
      (indexedSession) => indexedSession.connectionId === session.connectionId
    );
    if (existingIndex === -1) {
      this.sessionsByPrUrl.set(currentPrUrl, [...indexedSessions, session]);
      return;
    }

    if (indexedSessions[existingIndex] !== session) {
      const nextSessions = [...indexedSessions];
      nextSessions[existingIndex] = session;
      this.sessionsByPrUrl.set(currentPrUrl, nextSessions);
    }
  }

  private removeSessionFromPrUrlIndex(session: SessionData, prUrlOverride?: string | null): void {
    const prUrl = prUrlOverride ?? session.sessionInfo.linkedPrUrl ?? null;
    if (!prUrl) {
      return;
    }

    const indexedSessions = this.sessionsByPrUrl.get(prUrl);
    if (!indexedSessions) {
      return;
    }

    const nextSessions = indexedSessions.filter(
      (indexedSession) => indexedSession.connectionId !== session.connectionId
    );
    if (nextSessions.length === 0) {
      this.sessionsByPrUrl.delete(prUrl);
      return;
    }

    if (nextSessions.length !== indexedSessions.length) {
      this.sessionsByPrUrl.set(prUrl, nextSessions);
    }
  }

  private broadcastNotificationSubscribers(hasSubscribers: boolean): void {
    const message: HeadlessServerMessage = {
      type: 'notification_subscribers_changed',
      hasSubscribers,
    };

    for (const [connectionId, sender] of this.senders) {
      try {
        sender(message);
      } catch {
        this.senders.delete(connectionId);
      }
    }
  }

  /**
   * Finds the project of a session: by repository ID first (this also links projects without a
   * remote), then by Git remote.
   */
  private resolveProjectId(gitRemote?: string | null, repositoryId?: string | null): number | null {
    if (repositoryId) {
      const projectId = getProject(this.db, repositoryId)?.id;
      if (projectId != null) {
        return projectId;
      }
    }

    const normalizedRemote = normalizeSessionRemote(gitRemote);
    if (!normalizedRemote) {
      return null;
    }

    const cached = this.getProjectIdByRemote();
    const projectId = cached.get(normalizedRemote);
    if (projectId != null) {
      return projectId;
    }

    this.projectIdByRemote = null;
    return this.getProjectIdByRemote().get(normalizedRemote) ?? null;
  }

  private getProjectIdByRemote(): Map<string, number> {
    if (this.projectIdByRemote) {
      return this.projectIdByRemote;
    }

    const projectEntries = new Map<string, number>();
    for (const project of listProjects(this.db).filter((project) => project.remote_url != null)) {
      const remoteUrl = project.remote_url as string;
      projectEntries.set(remoteUrl, project.id);
      const normalizedRemote = normalizeSessionRemote(remoteUrl);
      if (normalizedRemote && normalizedRemote !== remoteUrl) {
        projectEntries.set(normalizedRemote, project.id);
      }
    }

    this.projectIdByRemote = projectEntries;

    return this.projectIdByRemote;
  }

  private handleStructuredSideEffects(
    connectionId: string,
    session: SessionData,
    message: StructuredMessage
  ): void {
    if (message.type === 'llm_status' && !session.isReplaying) {
      const entries = extractClaudeRateLimit(message);
      if (entries && this.rateLimitStore.update(entries)) {
        this.emit('rate-limit:updated', { state: this.rateLimitStore.getState() });
      }
    }

    if (message.type === 'token_usage' && !session.isReplaying) {
      const entries = extractCodexRateLimit(message);
      if (entries && this.rateLimitStore.update(entries)) {
        this.emit('rate-limit:updated', { state: this.rateLimitStore.getState() });
      }
    }

    if (message.type === 'prompt_request') {
      if (typeof message.requestId !== 'string' || !isObjectRecord(message.promptConfig)) {
        return;
      }
      // Validate choices is an array (or absent) so cloneSession/PromptRenderer don't crash
      if (message.promptConfig.choices != null && !Array.isArray(message.promptConfig.choices)) {
        return;
      }

      const prompt: ActivePrompt = {
        requestId: message.requestId,
        promptType: message.promptType,
        promptConfig: message.promptConfig,
        timeoutMs: message.timeoutMs,
      };

      if (session.isReplaying) {
        const internals = this.internals.get(connectionId);
        if (internals) {
          internals.deferredPromptEvents.push(prompt);
        }
      } else {
        session.activePrompts = [...session.activePrompts, prompt];
        this.emit('session:prompt', { connectionId, prompt: cloneActivePrompt(prompt) });
      }
      return;
    }

    if (message.type === 'prompt_answered') {
      if (typeof message.requestId !== 'string') {
        return;
      }

      const requestId = message.requestId;
      const previousPromptCount = session.activePrompts.length;
      const internals = this.internals.get(connectionId);
      const previousDeferredPromptCount = internals?.deferredPromptEvents.length ?? 0;
      session.activePrompts = session.activePrompts.filter(
        (activePrompt) => activePrompt.requestId !== requestId
      );
      if (internals) {
        internals.deferredPromptEvents = internals.deferredPromptEvents.filter(
          (deferredPrompt) => deferredPrompt.requestId !== requestId
        );
      }
      const cleared =
        session.activePrompts.length !== previousPromptCount ||
        (internals?.deferredPromptEvents.length ?? 0) !== previousDeferredPromptCount;

      if (cleared && !session.isReplaying) {
        this.emit('session:prompt-cleared', { connectionId, requestId });
      }
      return;
    }

    if (message.type === 'prompt_cancelled') {
      if (typeof message.requestId !== 'string') {
        return;
      }
      const requestId = message.requestId;
      const previousPromptCount = session.activePrompts.length;
      const internals = this.internals.get(connectionId);
      const previousDeferredPromptCount = internals?.deferredPromptEvents.length ?? 0;
      session.activePrompts = session.activePrompts.filter(
        (activePrompt) => activePrompt.requestId !== requestId
      );
      if (internals) {
        internals.deferredPromptEvents = internals.deferredPromptEvents.filter(
          (deferredPrompt) => deferredPrompt.requestId !== requestId
        );
      }
      const cleared =
        session.activePrompts.length !== previousPromptCount ||
        (internals?.deferredPromptEvents.length ?? 0) !== previousDeferredPromptCount;

      if (cleared && !session.isReplaying) {
        this.emit('session:prompt-cleared', { connectionId, requestId });
      }
      return;
    }
  }

  private nextSyntheticMessageId(connectionId: string, prefix: string): string {
    const internals = this.internals.get(connectionId);
    if (!internals) {
      return `${connectionId}:${prefix}-fallback-${crypto.randomUUID()}`;
    }

    const notificationId = internals.nextNotificationId;
    internals.nextNotificationId += 1;
    return `${connectionId}:${prefix}-${notificationId}`;
  }

  private compactActiveSessionMessages(session: SessionData): boolean {
    const internals = this.internals.get(session.connectionId);
    if (
      session.messages.length <= ACTIVE_SESSION_MESSAGE_LIMITS.maxMessages &&
      (internals?.messageBytes ?? 0) <= ACTIVE_SESSION_MESSAGE_LIMITS.maxBytes
    ) {
      return false;
    }

    const result = compactSessionMessages(
      session.connectionId,
      session.messages,
      ACTIVE_SESSION_MESSAGE_LIMITS,
      0.8
    );
    if (result.changed) {
      this.setSessionMessages(session, result.messages);
    }
    return result.changed;
  }

  private compactInactiveSessionMessages(session: SessionData): boolean {
    const policy = getInactiveSessionRetentionPolicy(session.sessionInfo.command, session.status);
    const result = compactSessionMessages(session.connectionId, session.messages, policy);
    if (result.changed) {
      this.setSessionMessages(session, result.messages);
    }
    return result.changed;
  }

  private emitSessionTranscriptUpdate(session: SessionData): void {
    this.emit('session:update', { session: this.cloneSession(session) });
  }

  private setSessionMessages(session: SessionData, messages: DisplayMessage[]): void {
    session.messages = messages;
    const internals = this.internals.get(session.connectionId);
    if (internals) {
      internals.messageBytes = estimateSessionMessageBytes(session);
    }
  }

  private removeSession(connectionId: string): boolean {
    const session = this.sessions.get(connectionId);
    if (!session) {
      return false;
    }

    this.removeSessionFromPlanIndex(session);
    this.removeSessionFromPrUrlIndex(session);
    this.resolvePendingExecutorTerminations(connectionId, 'offline');
    this.sessions.delete(connectionId);
    this.senders.delete(connectionId);
    this.clearPtySessionState(connectionId);
    this.internals.delete(connectionId);
    this.emit('session:dismissed', { connectionId });
    return true;
  }

  private cloneSession(session: SessionData, messageLimit?: number): SessionData {
    const messages =
      messageLimit == null ? session.messages : session.messages.slice(-messageLimit);

    return {
      ...session,
      sessionInfo: { ...session.sessionInfo },
      planTasks: session.planTasks.map((task) => ({ ...task })),
      processTree: session.processTree.map((process) => ({ ...process })),
      messages: messages.map((message) => ({ ...message, body: cloneBody(message.body) })),
      activePrompts: !session.isReplaying ? session.activePrompts.map(cloneActivePrompt) : [],
    };
  }

  /** Clone session metadata without messages — used for events where messages aren't needed. */
  private cloneSessionMetadata(session: SessionData): SessionData {
    return {
      ...session,
      lastMessageAt: session.messages.at(-1)?.timestamp ?? null,
      sessionInfo: { ...session.sessionInfo },
      planTasks: session.planTasks.map((task) => ({ ...task })),
      processTree: session.processTree.map((process) => ({ ...process })),
      messages: [],
      activePrompts: !session.isReplaying ? session.activePrompts.map(cloneActivePrompt) : [],
    };
  }
}

function cloneActivePrompt(prompt: ActivePrompt): ActivePrompt {
  return {
    ...prompt,
    promptConfig: {
      ...prompt.promptConfig,
      choices: prompt.promptConfig.choices?.map((choice) => ({ ...choice })),
    },
  };
}

function cloneBody(body: DisplayMessageBody): DisplayMessageBody {
  switch (body.type) {
    case 'text':
    case 'monospaced':
      return { ...body };
    case 'todoList':
      return {
        ...body,
        items: body.items.map((item) => ({ ...item })),
      };
    case 'fileChanges':
      return {
        ...body,
        changes: body.changes.map((change) => ({ ...change })),
      };
    case 'keyValuePairs':
      return {
        ...body,
        entries: body.entries.map((entry) => ({ ...entry })),
      };
    case 'structured':
      return {
        type: 'structured',
        message: structuredClone(body.message),
      };
  }
}

export function subscribeToAllSessionEvents(
  manager: SessionManager,
  listener: <T extends SessionEventName>(eventName: T, payload: SessionManagerEvents[T]) => void
): () => void {
  const unsubscribers = SESSION_EVENT_NAMES.map((eventName) =>
    manager.subscribe(eventName, (payload) => listener(eventName, payload))
  );

  return () => {
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
  };
}
