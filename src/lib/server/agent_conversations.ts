import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';

import type { AgentConversationRole } from '$tim/agent_conversation_roles.js';
import { agentInstructionsPath } from '$tim/agent_instructions.js';
import {
  ensureAgentMemory,
  makeAgentDirectory,
  resolveAgentDirectory,
  type AgentDirectoryOwner,
} from '$tim/agent_memory.js';
import { effectiveAgentModel, validateAgentModelChoice } from '$tim/agent_model_choice.js';
import { ORCHESTRATOR_AGENT_NAME } from '$tim/agent_messaging/contracts.js';
import {
  appendAgentMessage,
  archiveAgentConversation,
  createTaskConversation,
  getAgentConversation,
  getAgentDefaults,
  getAgentConversationByChatId,
  getLastRecordedSessionSeq,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getReplacementAgentConversation,
  hasRecordedAgentOutput,
  listAgentMessagesBySourceRef,
  listBoundAgentConversations,
  recordAgentConversationNativeId,
  setAgentConversationChat,
  setAgentConversationTitle,
  setAgentConversationTurnInProgress,
  setAgentDefaults,
  setAgentMessageSourceRef,
  type AgentConversationRow,
  type AgentMessageRow,
  type AgentMessageSource,
  type AgentModelChoice,
} from '$tim/db/agent_conversation.js';
import {
  deleteLaunchedChat,
  getLaunchedChat,
  insertLaunchedChat,
  listChildLaunchedChats,
  moveChildLaunchedChats,
} from '$tim/db/launched_chat.js';
import {
  listWaitingManagedLaunchesOfParent,
  moveManagedLaunchParent,
} from '$tim/db/managed_machine.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import {
  spawnDetachedTimProcess,
  type SpawnDetachedTimProcess,
} from '$tim/launch/spawn_process.js';
import { isProcessAlive } from '$tim/session_server/discovery.js';
import { listSessionInfoFiles } from '$tim/session_server/runtime_dir.js';

import type { AgentConversationState } from '../types/agent_conversation.js';

import { loadAgentInstructions, saveAgentInstructions } from './agent_instructions.js';
import type { RunnerHub } from './runner_hub.js';
import type { DisplayMessage, SessionData, SessionManager } from './session_manager.js';
import {
  AGENT_WORK_TYPES,
  canReceiveInput,
  cutTextStart,
  deriveSessionState,
  LAUNCHED_CHAT_START_LIMIT_MS,
  LaunchedChatLookup,
  readTurnHistory,
} from './session_tool_state.js';

/**
 * Runs the conversations of the agents that the server owns. See `docs/agent-conversations.md`.
 *
 * A conversation has a provider thread (`native_id`), and one `tim chat` process at a time
 * (`chat_id`), which connects to the server with a `connectionId`. The process starts when a message
 * arrives, stops after an idle time, and a later process resumes the thread. After a failure, the
 * user can archive the conversation and start a new one.
 *
 * An agent has a main conversation and task conversations. Each one has its own thread, process,
 * queue, and idle time. They share the directory and the memory of the agent.
 */

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_STOP_TIMEOUT_MS = 30_000;
/** How often to check again a process that is busy, or that did not connect yet. */
const DEFAULT_RECHECK_MS = 5_000;
const DEFAULT_POLL_MS = 100;
const ERROR_TEXT_LIMIT = 2_000;
/** The title of a task conversation until its first message. */
const NEW_TASK_TITLE = 'New task';
const TASK_TITLE_LENGTH = 60;

/** A child session in one of these states keeps the process of its parent. */
const WORKING_CHILD_STATES: ReadonlySet<string> = new Set(['starting', 'working', 'needs_input']);
/** The messages that restart the idle time. */
const ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  ...AGENT_WORK_TYPES,
  'user_terminal_input',
  'agent_session_start',
  'agent_session_end',
  'prompt_request',
  'prompt_answered',
]);

export interface AgentConversationServiceDeps {
  db: Database;
  manager: SessionManager;
  hub: Pick<RunnerHub, 'getServerHostId' | 'isOnline'> | null;
  /** `overseer.directory` of the global config. */
  overseerDirectory?: string;
  /** Replaces the real process start, for tests. */
  spawn?: SpawnDetachedTimProcess;
  /** How long a process stays after its last activity. Default 30 minutes. */
  idleTimeoutMs?: number;
  /** How long a message waits for a process that is not ready. Default 2 minutes. */
  readyTimeoutMs?: number;
  /** A launch without a process or session is dead after this time. Default 2 minutes. */
  startLimitMs?: number;
  /** How long to wait for a process to end before the next step. Default 30 s. */
  stopTimeoutMs?: number;
  recheckMs?: number;
  pollMs?: number;
}

/** What is known about the process of the chat that a conversation is bound to. */
type ProcessState =
  | { state: 'none' | 'alive' | 'dead' }
  | { state: 'session'; session: Readonly<SessionData> };

export interface AgentConversationStatus {
  state: AgentConversationState;
  /** The connection of the live session, or null. */
  connectionId: string | null;
}

export class AgentConversationService {
  private readonly lookup: LaunchedChatLookup;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deadChats = new Set<string>();
  /** Chats whose process did not end when the server stopped it. They get no more input. */
  private readonly stuckChats = new Set<string>();
  /** The number of `sendMessage` calls of a conversation that did not settle. */
  private readonly pendingSends = new Map<string, number>();
  /** The last status that the clients were told about, to report only changes. */
  private readonly reportedStatus = new Map<string, string>();
  private discovered = false;
  private readonly discovery = Promise.withResolvers<void>();
  private unsubscribers: Array<() => void> = [];
  private stopped = false;

  constructor(private readonly deps: AgentConversationServiceDeps) {
    this.lookup = new LaunchedChatLookup(
      deps.db,
      deps.manager,
      () => deps.hub?.getServerHostId() ?? null
    );
  }

  start(): void {
    if (this.unsubscribers.length > 0) return;
    const { manager } = this.deps;
    const handle = (connectionId: string): void => this.handleSessionEvent(connectionId);
    this.unsubscribers = [
      manager.subscribe('session:update', ({ session }) => handle(session.connectionId)),
      manager.subscribe('session:prompt', ({ connectionId }) => handle(connectionId)),
      manager.subscribe('session:prompt-cleared', ({ connectionId }) => handle(connectionId)),
      manager.subscribe('session:message', ({ connectionId }) => handle(connectionId)),
      manager.subscribe('session:disconnect', ({ session }) => handle(session.connectionId)),
    ];
    for (const session of manager.getStoredSessions()) handle(session.connectionId);
  }

  /**
   * Stops all checks. The agent processes continue, and the next server finds them again. Call it
   * before the session discovery stops, because discovery then disconnects sessions that still run.
   */
  stop(): void {
    this.stopped = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.discovery.resolve();
  }

  /** The first local discovery is complete, so the state of each local process is known. */
  localDiscoveryComplete(): void {
    this.discovered = true;
    this.discovery.resolve();
    for (const conversation of listBoundAgentConversations(this.deps.db)) {
      this.settleLater(conversation.id);
    }
  }

  /** The main conversation of the overseer. It is created on the first call. No process starts. */
  getOrCreateOverseer(): AgentConversationRow {
    return this.getOrCreateMain();
  }

  /** Without a choice, a new main conversation gets the defaults of the agent. */
  private getOrCreateMain(replacesId?: string, choice?: AgentModelChoice): AgentConversationRow {
    const { db } = this.deps;
    const workingDirectory = this.overseerDirectory();
    makeAgentDirectory(workingDirectory);
    const agentId = getOrCreateGlobalAgent(db).id;
    const { provider, model } = choice ?? getAgentDefaults(db, agentId);
    return getOrCreateMainConversation(db, agentId, {
      title: 'Overseer',
      provider,
      model,
      workingDirectory,
      replacesId,
    });
  }

  /** The directory of the overseer for new conversations, and the place of its memory. */
  private overseerDirectory(): string {
    return resolveAgentDirectory(this.overseerOwner());
  }

  private overseerOwner(): AgentDirectoryOwner {
    return { role: 'overseer', configuredDirectory: this.deps.overseerDirectory };
  }

  /** The instructions that the user wrote for the overseer. */
  loadOverseerInstructions(): Promise<string> {
    return loadAgentInstructions(this.overseerOwner());
  }

  /** A process that runs keeps its earlier instructions. */
  saveOverseerInstructions(content: string): Promise<void> {
    return saveAgentInstructions(this.overseerOwner(), content);
  }

  /**
   * A new task conversation of the overseer. No process starts. `choice` replaces the defaults of
   * the agent for this conversation only.
   */
  createOverseerTask(choice?: AgentModelChoice): AgentConversationRow {
    const selected = choice && validateAgentModelChoice(choice);
    const main = this.getOrCreateOverseer();
    const { provider, model } = selected ?? getAgentDefaults(this.deps.db, main.agent_id);
    const task = createTaskConversation(this.deps.db, main.agent_id, {
      title: NEW_TASK_TITLE,
      provider,
      model,
      workingDirectory: this.overseerDirectory(),
    });
    this.deps.manager.emitAgentConversationUpdated(task.id);
    return task;
  }

  /** The provider and model of new conversations. Conversations that started keep their own. */
  setOverseerDefaults(choice: AgentModelChoice): void {
    const selected = validateAgentModelChoice(choice);
    const main = this.getOrCreateOverseer();
    setAgentDefaults(this.deps.db, main.agent_id, selected);
    this.deps.manager.emitAgentConversationUpdated(main.id);
  }

  /**
   * Store a message of the user and deliver it to the agent, which starts or resumes when no process
   * runs. The messages of one conversation are delivered in the order of the calls. A failed delivery
   * adds an `event` message and throws. Nothing is sent again automatically.
   */
  async sendMessage(conversationId: string, content: string): Promise<void> {
    const conversation = this.requireOverseerConversation(conversationId);
    assertNotArchived(conversation);
    const limit = SESSION_TOOL_LIMITS.messageCharacters;
    if (content.trim().length === 0 || content.length > limit) {
      throw new Error(`A message needs text, and at most ${limit} characters`);
    }

    this.addPendingSends(conversationId, 1);
    try {
      await this.enqueue(conversationId, () => this.deliver(conversationId, content));
    } finally {
      this.addPendingSends(conversationId, -1);
    }
  }

  /**
   * The state of a conversation and the connection of its live session. It changes nothing, so it can
   * be called often.
   */
  getStatus(conversationId: string): AgentConversationStatus {
    const conversation = this.requireConversation(conversationId);
    const chatId = conversation.chat_id;
    const session = chatId ? this.findSession(chatId) : null;
    const live = session?.status === 'active' ? session : null;
    const connectionId = live?.connectionId ?? null;
    const status = (state: AgentConversationState): AgentConversationStatus => ({
      state,
      connectionId,
    });
    const failed = conversation.last_error !== null;
    const stuck = chatId !== null && this.stuckChats.has(chatId);

    if (live && !stuck) {
      const history = readTurnHistory(live.messages);
      if (live.isReplaying || !history.agentStarted) return status('starting');
      if (live.activePrompts.length > 0) return status('waiting');
      if (history.current || conversation.turn_in_progress) return status('working');
      return status(failed ? 'failed' : 'idle');
    }

    // Before the first discovery, the session of a process that runs is not known yet.
    if (this.pendingSends.has(conversationId) || (chatId && !this.discovered)) {
      return status('starting');
    }
    if (live) return status('failed');
    if (chatId && this.readProcessState(conversation).state === 'alive') {
      return status(stuck || failed ? 'failed' : 'starting');
    }
    return status(failed ? 'failed' : 'asleep');
  }

  /**
   * Archive a failed conversation and create a new one of the same kind, without messages or a
   * provider thread. It has the provider and model of the old one, unless `choice` is given. For a
   * conversation that is archived already, returns the current main conversation, or the task that
   * replaced it.
   */
  async startNewConversation(
    conversationId: string,
    choice?: AgentModelChoice
  ): Promise<AgentConversationRow> {
    this.requireOverseerConversation(conversationId);
    const selected = choice && validateAgentModelChoice(choice);
    return this.enqueue(conversationId, async () => {
      let conversation = this.requireConversation(conversationId);
      if (conversation.archived_at) return this.currentConversation(conversation);
      if (this.getStatus(conversationId).state !== 'failed') {
        throw new Error('A new conversation can start only after a failure');
      }

      const chatId = conversation.chat_id;
      if (chatId) {
        const process = this.processState(conversation);
        if (process.state === 'session') {
          this.record(conversation, process.session);
          this.setTurnInProgress(conversation, false);
          await this.endProcess(chatId, process.session.connectionId);
        } else if (process.state === 'alive') {
          // Without a connection, it cannot be asked to end. It gets no more input.
          this.stuckChats.add(chatId);
        }
      }

      conversation = this.requireConversation(conversationId);
      const next = this.deps.db
        .transaction((): AgentConversationRow => {
          this.setTurnInProgress(conversation, false);
          archiveAgentConversation(this.deps.db, conversation.agent_id, conversation.id);
          const { provider, model } = selected ?? conversation;
          if (conversation.kind === 'main') {
            return this.getOrCreateMain(conversation.id, { provider, model });
          }
          return createTaskConversation(this.deps.db, conversation.agent_id, {
            title: conversation.title,
            provider,
            model,
            workingDirectory: this.overseerDirectory(),
            replacesId: conversation.id,
          });
        })
        .immediate();
      this.clearTimer(conversationId);
      this.notifyStatusChange(next.id);
      return next;
    });
  }

  /** The conversation that the user continues instead of an archived one. */
  private currentConversation(archived: AgentConversationRow): AgentConversationRow {
    if (archived.kind === 'main') return this.getOrCreateOverseer();
    let conversation = archived;
    while (conversation.archived_at) {
      const next = getReplacementAgentConversation(this.deps.db, conversation.id);
      if (!next) throw new Error(`No conversation replaced ${conversation.id}`);
      conversation = next;
    }
    return conversation;
  }

  /** Run the operations of one conversation one at a time, after the local discovery. */
  private enqueue<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const result = previous.then(async () => {
      await this.discovery.promise;
      this.assertRunning();
      try {
        return await operation();
      } finally {
        this.notifyStatusChange(conversationId);
      }
    });
    this.queues.set(
      conversationId,
      result.catch(() => {})
    );
    return result;
  }

  private addPendingSends(conversationId: string, change: 1 | -1): void {
    const count = (this.pendingSends.get(conversationId) ?? 0) + change;
    if (count > 0) this.pendingSends.set(conversationId, count);
    else this.pendingSends.delete(conversationId);
    this.notifyStatusChange(conversationId);
  }

  /** Tell the web clients when the state or the connection of a conversation changed. */
  private notifyStatusChange(conversationId: string): void {
    if (this.stopped) return;
    const { state, connectionId } = this.getStatus(conversationId);
    const status = `${state} ${connectionId}`;
    if (this.reportedStatus.get(conversationId) === status) return;
    this.reportedStatus.set(conversationId, status);
    this.deps.manager.emitAgentConversationUpdated(conversationId);
  }

  private assertRunning(): void {
    if (this.stopped) throw new Error('The agent conversation service stopped');
  }

  private async wait(): Promise<void> {
    await Bun.sleep(this.deps.pollMs ?? DEFAULT_POLL_MS);
    this.assertRunning();
  }

  private requireConversation(conversationId: string): AgentConversationRow {
    const conversation = getAgentConversation(this.deps.db, conversationId);
    if (!conversation) throw new Error(`Unknown agent conversation: ${conversationId}`);
    return conversation;
  }

  private requireOverseerConversation(conversationId: string): AgentConversationRow {
    const conversation = this.requireConversation(conversationId);
    if (conversation.agent_id !== getOrCreateGlobalAgent(this.deps.db).id) {
      throw new Error('Only conversations of the overseer can receive messages');
    }
    return conversation;
  }

  private async deliver(conversationId: string, content: string): Promise<void> {
    const readyTimeoutMs = this.deps.readyTimeoutMs ?? LAUNCHED_CHAT_START_LIMIT_MS;
    const deadline = Date.now() + readyTimeoutMs;
    this.nameTask(this.requireConversation(conversationId), content);
    for (;;) {
      let conversation = this.requireConversation(conversationId);
      assertNotArchived(conversation);
      const process = this.processState(conversation);
      if (process.state === 'none' || process.state === 'dead') {
        // Record the end of the earlier process before the new message.
        this.settle(conversationId);
        conversation = this.requireConversation(conversationId);
        await this.launch(conversation, content);
        this.schedule(conversationId);
        return;
      }
      if (
        process.state === 'session' &&
        !this.stuckChats.has(conversation.chat_id!) &&
        canReceiveInput(process.session)
      ) {
        this.sendToSession(conversation, process.session, content);
        this.schedule(conversationId);
        return;
      }
      if (Date.now() >= deadline) {
        const reason = 'The agent process did not become ready for input.';
        this.append(conversation, 'user', content);
        this.appendFailure(conversation, `The message was not delivered. ${reason}`);
        throw new Error(reason);
      }
      await this.wait();
    }
  }

  /** Before the process starts, so that the session and its records have the title. */
  private nameTask(conversation: AgentConversationRow, content: string): void {
    if (conversation.kind !== 'task' || conversation.title !== NEW_TASK_TITLE) return;
    if (conversation.archived_at) return;
    setAgentConversationTitle(
      this.deps.db,
      conversation.agent_id,
      conversation.id,
      taskTitle(content)
    );
  }

  private sendToSession(
    conversation: AgentConversationRow,
    session: Readonly<SessionData>,
    content: string
  ): void {
    const { db, manager } = this.deps;
    // Stored before the send, because the echo of the session can arrive during it.
    const message = this.append(conversation, 'user', content, conversation.chat_id!);
    this.setTurnInProgress(conversation, true);
    if (manager.sendUserInput(session.connectionId, content)) return;

    const reason = 'The connection to the agent process failed.';
    setAgentMessageSourceRef(db, conversation.agent_id, conversation.id, message.seq, null);
    this.setTurnInProgress(conversation, readTurnHistory(session.messages).current !== null);
    this.appendFailure(conversation, `The message was not delivered. ${reason}`);
    throw new Error(reason);
  }

  /** Start a new `tim chat` process that gets the message as its first prompt. */
  private async launch(conversation: AgentConversationRow, content: string): Promise<void> {
    const { db, hub } = this.deps;
    const chatId = randomUUID();
    const previousChatId = conversation.chat_id;
    // The process that started the sessions that still run. A replacement has none of its own, so
    // they are with the nearest conversation that it replaced and that has a process.
    let childSource = conversation;
    while (!childSource.chat_id && childSource.replaces_id) {
      childSource = this.requireConversation(childSource.replaces_id);
    }
    const childSourceChatId = childSource.chat_id;
    makeAgentDirectory(conversation.working_directory);
    // The memory belongs to the agent, so also a conversation in an earlier directory gets it.
    const memoryDirectory = ensureAgentMemory(this.overseerDirectory());

    const message = db
      .transaction((): AgentMessageRow => {
        const stored = this.append(conversation, 'user', content, chatId);
        setAgentConversationChat(db, conversation.agent_id, conversation.id, chatId);
        insertLaunchedChat(db, {
          chatId,
          hostId: hub?.getServerHostId() ?? null,
          title: conversation.title,
          agentId: conversation.agent_id,
        });
        // The new process controls the sessions that the agent started before.
        if (childSourceChatId) this.moveChildren(childSourceChatId, chatId);
        this.setTurnInProgress(conversation, true);
        return stored;
      })
      .immediate();

    const role: AgentConversationRole = 'overseer';
    let error: string | null = null;
    try {
      const result = await (this.deps.spawn ?? spawnDetachedTimProcess)({
        targetLabel: `agent conversation ${conversation.id}`,
        planId: null,
        cwd: conversation.working_directory,
        args: [
          'chat',
          '--executor',
          conversation.provider,
          '--project-chat-id',
          chatId,
          '--title',
          conversation.title,
          '--session-tools',
          'manager',
          '--no-terminal-input',
          '--agent-conversation',
          role,
          '--agent-memory-directory',
          memoryDirectory,
          '--agent-instructions-file',
          agentInstructionsPath(this.overseerDirectory()),
          ...(conversation.native_id ? ['--resume-thread', conversation.native_id] : []),
          ...(conversation.model ? ['--model', conversation.model] : []),
          // A message that starts with "-" is not an option.
          '--',
          content,
        ],
        logPrefix: '[agent-conversation]',
      });
      if (!result.success) error = result.error;
      else if (result.earlyExit) error = 'The process ended during its start.';
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (error === null) return;

    const reason = `The agent did not start: ${cutTextStart(error, ERROR_TEXT_LIMIT)}`;
    this.deadChats.add(chatId);
    db.transaction(() => {
      setAgentMessageSourceRef(db, conversation.agent_id, conversation.id, message.seq, null);
      setAgentConversationChat(db, conversation.agent_id, conversation.id, previousChatId);
      if (childSourceChatId) this.moveChildren(chatId, childSourceChatId);
      deleteLaunchedChat(db, chatId);
      this.setTurnInProgress(conversation, false);
      this.appendFailure(conversation, reason, `${chatId}:exit`);
    }).immediate();
    throw new Error(reason);
  }

  /** Also the children that still wait for a managed machine, which have no record yet. */
  private moveChildren(fromChatId: string, toChatId: string): void {
    moveChildLaunchedChats(this.deps.db, fromChatId, toChatId);
    moveManagedLaunchParent(this.deps.db, fromChatId, toChatId);
  }

  private append(
    conversation: AgentConversationRow,
    source: AgentMessageSource,
    content: string,
    sourceRef?: string,
    failure = false
  ): AgentMessageRow {
    const message = appendAgentMessage(this.deps.db, conversation.agent_id, conversation.id, {
      source,
      content,
      sourceRef,
      failure,
    });
    this.deps.manager.emitAgentConversationUpdated(conversation.id);
    return message;
  }

  /** An event that reports a failure. It sets the failure marker of the conversation. */
  private appendFailure(
    conversation: AgentConversationRow,
    content: string,
    sourceRef?: string
  ): void {
    this.append(conversation, 'event', content, sourceRef, true);
  }

  private setTurnInProgress(conversation: AgentConversationRow, inProgress: boolean): void {
    setAgentConversationTurnInProgress(
      this.deps.db,
      conversation.agent_id,
      conversation.id,
      inProgress
    );
  }

  /** The local session of a chat. A connected one comes first. */
  private findSession(chatId: string): Readonly<SessionData> | null {
    let ended: Readonly<SessionData> | null = null;
    for (const session of this.deps.manager.getStoredSessions()) {
      if (session.sessionInfo.projectChatId !== chatId || session.hostId !== null) continue;
      if (session.status === 'active') return session;
      ended = session;
    }
    return ended;
  }

  private hasLiveProcess(chatId: string): boolean {
    return listSessionInfoFiles().some(
      (info) => info.projectChatId === chatId && isProcessAlive(info.pid)
    );
  }

  /** As `readProcessState`, and it remembers a dead process. */
  private processState(conversation: AgentConversationRow): ProcessState {
    const process = this.readProcessState(conversation);
    if (process.state === 'dead') this.deadChats.add(conversation.chat_id!);
    return process;
  }

  private readProcessState(conversation: AgentConversationRow): ProcessState {
    const chatId = conversation.chat_id;
    if (!chatId) return { state: 'none' };
    const session = this.findSession(chatId);
    if (session?.status === 'active') return { state: 'session', session };
    if (this.hasLiveProcess(chatId)) return { state: 'alive' };

    // A process that connected once is dead now. A new launch can still be on its way.
    const connectedOnce =
      session !== null ||
      this.deadChats.has(chatId) ||
      getLastRecordedSessionSeq(this.deps.db, conversation.id, chatId) > 0;
    const startLimitMs = this.deps.startLimitMs ?? LAUNCHED_CHAT_START_LIMIT_MS;
    if (!connectedOnce && Date.now() - Date.parse(conversation.bound_at!) < startLimitMs) {
      return { state: 'alive' };
    }
    return { state: 'dead' };
  }

  private handleSessionEvent(connectionId: string): void {
    const session = this.deps.manager.getStoredSession(connectionId);
    const chatId = session?.sessionInfo.projectChatId;
    if (!session || !chatId) return;

    const conversation =
      session.hostId === null ? getAgentConversationByChatId(this.deps.db, chatId) : null;
    if (session.isReplaying) {
      if (conversation) this.notifyStatusChange(conversation.id);
      return;
    }
    if (!conversation) {
      // A child session changed, so its parent can have a different reason to stay or stop.
      const parentChatId = getLaunchedChat(this.deps.db, chatId)?.parent_chat_id;
      const parent = parentChatId ? getAgentConversationByChatId(this.deps.db, parentChatId) : null;
      if (parent && !this.timers.has(parent.id)) this.schedule(parent.id);
      return;
    }

    this.record(conversation, session);
    if (session.status !== 'active') this.settleLater(conversation.id);
    // The timer checks the last activity when it fires, so new activity needs no new timer.
    else if (!this.timers.has(conversation.id)) this.schedule(conversation.id);
    this.notifyStatusChange(conversation.id);
  }

  /**
   * Store the visible messages of the session that are not stored yet. The source reference
   * `<chatId>:<seq>` prevents duplicates when the session replays its history.
   */
  private record(conversation: AgentConversationRow, session: Readonly<SessionData>): void {
    if (session.isReplaying) return;
    const { db } = this.deps;
    const chatId = conversation.chat_id!;
    const lastSeq = getLastRecordedSessionSeq(db, conversation.id, chatId);
    for (const message of session.messages) {
      if (message.seq <= lastSeq || message.body.type !== 'structured') continue;
      if (!isMainAgent(message)) continue;
      const structured = message.body.message;
      const ref = `${chatId}:${message.seq}`;

      if (structured.type === 'llm_response') {
        if (!structured.isUserRequest && structured.text.trim()) {
          this.append(conversation, 'agent', structured.text, ref);
        }
      } else if (structured.type === 'user_terminal_input') {
        if (structured.source === 'session') {
          this.append(conversation, 'event', structured.content, ref);
          continue;
        }
        // The echo of a message that the service sent, which is stored already.
        const sent = listAgentMessagesBySourceRef(db, conversation.id, chatId).find(
          (stored) => stored.content.trim() === structured.content.trim()
        );
        if (sent) {
          setAgentMessageSourceRef(db, conversation.agent_id, conversation.id, sent.seq, ref);
        } else {
          this.append(conversation, 'user', structured.content, ref);
        }
      } else if (structured.type === 'agent_session_end') {
        if (message.triggersNotification && !structured.success) {
          this.appendFailure(conversation, describeFailedTurn(session.messages, message.seq), ref);
        }
      }
    }

    this.recordThreadId(conversation, session.messages);
    if (session.status !== 'active') return;
    const history = readTurnHistory(session.messages);
    // Before the first output, the marker of the delivery stays.
    if (history.current || history.completed.length > 0) {
      this.setTurnInProgress(
        conversation,
        history.current !== null ||
          listAgentMessagesBySourceRef(db, conversation.id, chatId).length > 0
      );
    }
  }

  /** A thread without a turn cannot be resumed, and the stored ID cannot change. */
  private recordThreadId(
    conversation: AgentConversationRow,
    messages: readonly DisplayMessage[]
  ): void {
    if (conversation.native_id) return;
    let threadId: string | undefined;
    let model: string | undefined;
    let hasTurn = false;
    for (const message of messages) {
      const { body } = message;
      if (body.type !== 'structured' || !isMainAgent(message)) continue;
      if (body.message.type === 'agent_session_start') {
        // Codex names its thread, and Claude its session.
        threadId =
          conversation.provider === 'claude' ? body.message.sessionId : body.message.threadId;
        model = body.message.model;
      }
      hasTurn ||=
        body.message.type === 'agent_session_end' || AGENT_WORK_TYPES.has(body.message.type);
    }
    if (threadId && hasTurn) {
      recordAgentConversationNativeId(
        this.deps.db,
        conversation.agent_id,
        conversation.id,
        threadId,
        effectiveAgentModel(conversation.provider, conversation.model, model)
      );
    }
  }

  private settleLater(conversationId: string): void {
    void this.enqueue(conversationId, async () => this.settle(conversationId)).catch((err) => {
      if (!this.stopped) console.error('[agent_conversation] Failed to check a process', err);
    });
  }

  /** Record the output of the current process, and its end when it is dead. */
  private settle(conversationId: string): void {
    let conversation = this.requireConversation(conversationId);
    const chatId = conversation.chat_id;
    if (!chatId) return;
    const session = this.findSession(chatId);
    if (session) this.record(conversation, session);
    conversation = this.requireConversation(conversationId);
    if (this.processState(conversation).state !== 'dead') {
      this.schedule(conversationId);
      return;
    }

    this.clearTimer(conversationId);
    // A long transcript is trimmed and can lose its start message, so that alone proves nothing.
    const neverStarted =
      session !== null &&
      !!conversation.turn_in_progress &&
      !hasRecordedAgentOutput(this.deps.db, conversation.id, chatId) &&
      !readTurnHistory(session.messages).agentStarted;
    if (neverStarted) {
      const ref = `${chatId}:exit`;
      if (listAgentMessagesBySourceRef(this.deps.db, conversation.id, ref).length === 0) {
        const error = findLastError(session.messages) ?? 'The process ended during its start.';
        this.appendFailure(conversation, `The agent did not start: ${error}`, ref);
      }
    } else if (conversation.turn_in_progress) {
      this.appendFailure(
        conversation,
        'The last turn was interrupted. tim did not repeat it.',
        `${chatId}:interrupted`
      );
    }
    this.setTurnInProgress(conversation, false);
  }

  private clearTimer(conversationId: string): void {
    clearTimeout(this.timers.get(conversationId));
    this.timers.delete(conversationId);
  }

  private setTimer(conversationId: string, delayMs: number, callback: () => void): void {
    this.clearTimer(conversationId);
    const timer = setTimeout(() => {
      this.timers.delete(conversationId);
      callback();
    }, delayMs);
    timer.unref?.();
    this.timers.set(conversationId, timer);
  }

  /** Set the timer for the next check of the process: for the idle stop, or for a later state. */
  private schedule(conversationId: string): void {
    if (this.stopped) return;
    const conversation = this.requireConversation(conversationId);
    const process = this.processState(conversation);
    const recheckMs = this.deps.recheckMs ?? DEFAULT_RECHECK_MS;
    if (process.state === 'alive') {
      this.setTimer(conversationId, recheckMs, () => this.settleLater(conversationId));
    } else if (process.state === 'session') {
      if (this.stuckChats.has(conversation.chat_id!)) return;
      if (this.isBusy(conversation, process.session)) {
        this.setTimer(conversationId, recheckMs, () => this.schedule(conversationId));
        return;
      }
      this.setTimer(conversationId, this.idleRemainingMs(conversation, process.session), () => {
        void this.enqueue(conversationId, () => this.stopIdle(conversationId)).catch((err) => {
          if (!this.stopped) console.error('[agent_conversation] Failed to stop a process', err);
        });
      });
    }
  }

  private isBusy(conversation: AgentConversationRow, session: Readonly<SessionData>): boolean {
    if (session.isReplaying || session.activePrompts.length > 0) return true;
    const history = readTurnHistory(session.messages);
    if (!history.agentStarted || history.current) return true;
    const { db, hub } = this.deps;
    if (listWaitingManagedLaunchesOfParent(db, conversation.chat_id!).length > 0) return true;
    return listChildLaunchedChats(db, conversation.chat_id!).some((row) =>
      WORKING_CHILD_STATES.has(
        deriveSessionState({
          session: this.lookup.sessionForRow(row),
          row,
          hostOnline: this.lookup.isSameHost(row.host_id, null) || !!hub?.isOnline(row.host_id!),
          nowMs: Date.now(),
        })
      )
    );
  }

  /** From the message times, so that a restart of the server does not restart the idle time. */
  private idleRemainingMs(
    conversation: AgentConversationRow,
    session: Readonly<SessionData>
  ): number {
    const last = session.messages.findLast(
      ({ body }) => body.type === 'structured' && ACTIVITY_TYPES.has(body.message.type)
    );
    const lastActivity = Date.parse(last?.timestamp ?? conversation.bound_at!);
    const idleTimeoutMs = this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    return Math.max(0, lastActivity + idleTimeoutMs - Date.now());
  }

  private async stopIdle(conversationId: string): Promise<void> {
    const conversation = this.requireConversation(conversationId);
    const process = this.processState(conversation);
    if (process.state !== 'session') return;
    const { session } = process;
    this.record(conversation, session);
    if (this.isBusy(conversation, session) || this.idleRemainingMs(conversation, session) > 0) {
      this.schedule(conversationId);
      return;
    }

    const chatId = conversation.chat_id!;
    // An idle stop is not an interruption.
    this.setTurnInProgress(conversation, false);
    if (await this.endProcess(chatId, session.connectionId)) this.clearTimer(conversationId);
  }

  /** End the process of a chat. Marks it as stuck and returns false when it does not end. */
  private async endProcess(chatId: string, connectionId: string): Promise<boolean> {
    const { manager } = this.deps;
    manager.endSession(connectionId);
    if (!(await this.waitForExit(chatId))) {
      manager.forceEndSession(connectionId);
      if (!(await this.waitForExit(chatId))) {
        this.stuckChats.add(chatId);
        console.warn(`[agent_conversation] The process of chat ${chatId} did not end`);
        return false;
      }
    }
    this.deadChats.add(chatId);
    return true;
  }

  /** Wait until the session is offline and its process is gone. */
  private async waitForExit(chatId: string): Promise<boolean> {
    const deadline = Date.now() + (this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
    while (this.findSession(chatId)?.status === 'active' || this.hasLiveProcess(chatId)) {
      if (Date.now() >= deadline) return false;
      await this.wait();
    }
    return true;
  }
}

function assertNotArchived(conversation: AgentConversationRow): void {
  if (conversation.archived_at) {
    throw new Error('This conversation is archived and is read-only.');
  }
}

/** The first line with text of the message, cut to a short title. */
function taskTitle(content: string): string {
  const line = content.trim().split('\n')[0].trim();
  const characters = Array.from(line);
  if (characters.length <= TASK_TITLE_LENGTH) return line;
  return `${characters.slice(0, TASK_TITLE_LENGTH).join('').trimEnd()}…`;
}

/** Nested agents and child processes are not part of the conversation. */
function isMainAgent({ agentName, fromTunnel }: DisplayMessage): boolean {
  // A root session gives its own output the name of the orchestrator.
  return !fromTunnel && (agentName === undefined || agentName === ORCHESTRATOR_AGENT_NAME);
}

function findLastError(messages: readonly DisplayMessage[]): string | null {
  const message = messages.findLast((candidate) => candidate.rawType === 'error');
  return message?.body.type === 'text' ? cutTextStart(message.body.text, ERROR_TEXT_LIMIT) : null;
}

/** The end of the turn at `endSeq` gives no cause, so add the last error of that turn. */
function describeFailedTurn(messages: readonly DisplayMessage[], endSeq: number): string {
  const earlier = messages.filter((message) => message.seq < endSeq);
  const previousEnd = earlier.findLastIndex((message) => message.rawType === 'agent_session_end');
  const error = findLastError(earlier.slice(previousEnd + 1));
  return `The turn ended without success.${error ? ` Last error: ${error}` : ''}`;
}
