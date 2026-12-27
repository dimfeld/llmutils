import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { Database } from 'bun:sqlite';

import { getProjectDisplayName } from '$common/project_display.js';
import type { AgentConversationRole } from '$tim/agent_conversation_roles.js';
import { agentInstructionsPath } from '$tim/agent_instructions.js';
import {
  ensureAgentMemory,
  makeAgentDirectory,
  resolveAgentDirectory,
  resolveProjectAgentsDirectory,
  type AgentDirectoryOwner,
} from '$tim/agent_memory.js';
import { effectiveAgentModel, validateAgentModelChoice } from '$tim/agent_model_choice.js';
import { ORCHESTRATOR_AGENT_NAME } from '$tim/agent_messaging/contracts.js';
import type { AgentApprovalRow } from '$tim/db/agent_approval.js';
import {
  appendAgentMessage,
  archiveAgentConversation,
  createTaskConversation,
  escalateAgentConversationReportTurn,
  startAgentConversationReportTurn,
  getAgentConversation,
  getAgentDefaults,
  getAgentConversationByChatId,
  getAgentIdentity,
  getLastRecordedSessionSeq,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  getReplacementAgentConversation,
  hasRecordedAgentOutput,
  listAgentConversations,
  listAgentMessagesBySourceRef,
  listBoundAgentConversations,
  listProjectAgentIdentities,
  recordAgentConversationNativeId,
  setAgentConversationChat,
  setAgentConversationEventTurn,
  type AgentEventTurn,
  setAgentConversationTitle,
  setAgentConversationTurnInProgress,
  setAgentDefaults,
  setAgentMessageSourceRef,
  type AgentConversationRow,
  type AgentIdentityRow,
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
import { getProjectByUuid, getProjectNameUsername, type Project } from '$tim/db/project.js';
import { getProjectSettingWithMetadata } from '$tim/db/project_settings.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import {
  spawnDetachedTimProcess,
  type SpawnDetachedTimProcess,
} from '$tim/launch/spawn_process.js';
import type { TimConfig } from '$tim/configSchema.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';
import {
  PROJECT_AGENT_SETTING_KEY,
  projectAgentSettingSchema,
  type ProjectAgentSettings,
} from '$tim/project_agent/settings.js';
import { isProcessAlive } from '$tim/session_server/discovery.js';
import { listSessionInfoFiles } from '$tim/session_server/runtime_dir.js';
import { writeProjectSettingSet } from '$tim/sync/write_router.js';

import type { AgentConversationState } from '../types/agent_conversation.js';

import { AgentApprovals, type ApprovalActions, type ApprovalProposal } from './agent_approvals.js';
import { loadAgentInstructions, saveAgentInstructions } from './agent_instructions.js';
import {
  AgentRequests,
  type ConversationActivity,
  type IncomingMessage,
  type PendingAgentRequest,
} from './agent_requests.js';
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
 *
 * The server has one overseer, and one agent for each project that enabled it. The project setting
 * is the only source of the settings of a project agent.
 */

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_STOP_TIMEOUT_MS = 30_000;
/** How often to check again a process that is busy, or that did not connect yet. */
const DEFAULT_RECHECK_MS = 5_000;
const DEFAULT_POLL_MS = 100;
/** A CLI or a remote host can change the settings of a project agent without this server. */
const DEFAULT_RECONCILE_MS = 10_000;
const DISABLED_TURN_TEXT = 'The agent was disabled during a turn. tim did not repeat it.';
const DISABLED_ERROR = 'The agent of this project is disabled.';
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
  // The idle time starts again when research ends.
  'research_agents',
]);

/** The agent that a conversation belongs to. */
export type AgentOwner = { role: 'overseer' } | { role: 'project'; projectUuid: string };

export interface AgentConversationServiceDeps {
  db: Database;
  config: TimConfig;
  manager: SessionManager;
  hub: Pick<RunnerHub, 'getServerHostId' | 'isOnline'> | null;
  /** `overseer.directory` of the global config. */
  overseerDirectory?: string;
  /** What the agents can do after an approval of the user. Without an action, it is refused. */
  approvalActions?: ApprovalActions;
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
  /** How often to check the settings of the project agents. Default 10 s. */
  reconcileMs?: number;
  /** How long a delegated answer must be without new output. Default 2 s. */
  requestSettleMs?: number;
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
  /** Chats that ended, or must end, because their agent was disabled. That is not a failure. */
  private readonly disabledChats = new Set<string>();
  /** Conversations with a queued stop of their disabled agent. */
  private readonly disabling = new Set<string>();
  /** The settings of each project agent at the last check, to report only changes. */
  private readonly seenSettings = new Map<string, string>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private discovered = false;
  private readonly discovery = Promise.withResolvers<void>();
  private unsubscribers: Array<() => void> = [];
  private stopped = false;
  private readonly requests: AgentRequests;
  private readonly approvals: AgentApprovals;

  constructor(private readonly deps: AgentConversationServiceDeps) {
    this.lookup = new LaunchedChatLookup(
      deps.db,
      deps.manager,
      () => deps.hub?.getServerHostId() ?? null
    );
    this.requests = new AgentRequests({
      db: deps.db,
      hub: deps.hub,
      lookup: this.lookup,
      settleMs: deps.requestSettleMs,
      conversations: {
        isReady: () => this.isReady(),
        isProjectAgentEnabled: (projectUuid) => this.isEnabled({ role: 'project', projectUuid }),
        createRequestTask: (projectUuid, content) =>
          this.createTask({ role: 'project', projectUuid }, undefined, taskTitle(content)),
        send: (conversationId, message) => this.send(conversationId, message),
        currentConversation: (archived) => this.currentConversation(archived),
        readActivity: (conversation) => this.readActivity(conversation),
      },
    });
    this.approvals = new AgentApprovals({
      db: deps.db,
      actions: deps.approvalActions ?? {},
      conversations: {
        isReady: () => this.isReady(),
        send: (conversationId, message) => this.send(conversationId, message),
        currentConversation: (archived) => this.currentConversation(archived),
        changed: (conversationId) => this.approvalChanged(conversationId),
      },
    });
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
    this.reconcileTimer = setInterval(() => {
      try {
        this.reconcile();
      } catch (err) {
        console.error('[agent_conversation] Failed to check the project agents', err);
      }
    }, this.deps.reconcileMs ?? DEFAULT_RECONCILE_MS);
    this.reconcileTimer.unref?.();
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
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    this.requests.stop();
    this.discovery.resolve();
  }

  /** The first local discovery is complete, so the state of each local process is known. */
  localDiscoveryComplete(): void {
    this.discovered = true;
    this.discovery.resolve();
    for (const conversation of listBoundAgentConversations(this.deps.db)) {
      this.settleLater(conversation.id);
    }
    this.approvals.failInterrupted();
    this.reconcile();
    this.requests.sendUnsent();
  }

  /**
   * Apply the current settings of the project agents: give them their defaults, and stop every
   * process of a disabled agent. The processes end in the background.
   */
  reconcile(): void {
    if (this.stopped) return;
    const { db, manager } = this.deps;
    for (const agent of listProjectAgentIdentities(db)) {
      const project = getProjectByUuid(db, agent.project_uuid!);
      const settings = project ? getProjectAgentSettings(db, project.id) : null;
      if (settings) this.mirrorDefaults(agent.id, settings);
      const conversations = listAgentConversations(db, agent.id);

      const seen = JSON.stringify(settings);
      if (this.seenSettings.get(agent.id) !== seen) {
        this.seenSettings.set(agent.id, seen);
        const main = conversations.find((each) => each.kind === 'main' && !each.archived_at);
        if (main) manager.emitAgentConversationUpdated(main.id);
      }
      if (settings?.enabled) continue;
      for (const conversation of conversations) {
        if (conversation.chat_id) this.settleLater(conversation.id);
      }
    }
    this.requests.checkAll();
    this.approvals.deliverAll();
  }

  /** The identity of an agent. A project agent gets the defaults of its project setting. */
  getAgent(owner: AgentOwner): AgentIdentityRow {
    const { db } = this.deps;
    if (owner.role === 'overseer') return getOrCreateGlobalAgent(db);
    const project = this.requireProject(owner.projectUuid);
    const agent = getOrCreateProjectAgent(db, owner.projectUuid);
    this.mirrorDefaults(agent.id, getProjectAgentSettings(db, project.id));
    return agent;
  }

  /**
   * The main conversation of an agent. It is created on the first call, without a choice with the
   * defaults of the agent. No process starts.
   */
  getOrCreateMain(
    owner: AgentOwner,
    replacesId?: string,
    choice?: AgentModelChoice
  ): AgentConversationRow {
    const { db } = this.deps;
    const workingDirectory = this.newWorkingDirectory(owner);
    const agentId = this.getAgent(owner).id;
    const { provider, model } = choice ?? getAgentDefaults(db, agentId);
    const title =
      owner.role === 'overseer'
        ? 'Overseer'
        : `${getProjectDisplayName(this.requireProject(owner.projectUuid), getProjectNameUsername())} agent`;
    return getOrCreateMainConversation(db, agentId, {
      title,
      provider,
      model,
      workingDirectory,
      replacesId,
    });
  }

  /** The instructions that the user wrote for an agent. */
  loadInstructions(owner: AgentOwner): Promise<string> {
    return loadAgentInstructions(this.directoryOwner(owner));
  }

  /** A process that runs keeps its earlier instructions. */
  saveInstructions(owner: AgentOwner, content: string): Promise<void> {
    return saveAgentInstructions(this.directoryOwner(owner), content);
  }

  /**
   * A new task conversation of an agent. No process starts. `choice` replaces the defaults of the
   * agent for this conversation only.
   */
  createTask(
    owner: AgentOwner,
    choice?: AgentModelChoice,
    title: string = NEW_TASK_TITLE
  ): AgentConversationRow {
    const selected = choice && validateAgentModelChoice(choice);
    this.assertEnabled(owner);
    const main = this.getOrCreateMain(owner);
    const { provider, model } = selected ?? getAgentDefaults(this.deps.db, main.agent_id);
    const task = createTaskConversation(this.deps.db, main.agent_id, {
      title,
      provider,
      model,
      workingDirectory: this.newWorkingDirectory(owner),
    });
    this.deps.manager.emitAgentConversationUpdated(task.id);
    return task;
  }

  /**
   * The provider and model of new conversations. Conversations that started keep their own. For a
   * project agent, they are in the project setting, and `baseRevision` is the revision of that
   * setting that the user saw.
   */
  async setDefaults(
    owner: AgentOwner,
    choice: AgentModelChoice,
    baseRevision?: number
  ): Promise<void> {
    const selected = validateAgentModelChoice(choice);
    this.assertEnabled(owner);
    const { db, config, manager } = this.deps;
    const main = this.getOrCreateMain(owner);
    if (owner.role === 'overseer') {
      setAgentDefaults(db, main.agent_id, selected);
      manager.emitAgentConversationUpdated(main.id);
      return;
    }

    const project = this.requireProject(owner.projectUuid);
    // An enabled agent has a valid setting.
    const stored = getProjectSettingWithMetadata(db, project.id, PROJECT_AGENT_SETTING_KEY)!;
    await writeProjectSettingSet(
      db,
      config,
      project.id,
      PROJECT_AGENT_SETTING_KEY,
      { ...projectAgentSettingSchema.parse(stored.value), ...selected },
      baseRevision ?? stored.revision
    );
    this.reconcile();
  }

  private mirrorDefaults(agentId: string, settings: ProjectAgentSettings): void {
    const current = getAgentDefaults(this.deps.db, agentId);
    if (current.provider === settings.provider && current.model === settings.model) return;
    setAgentDefaults(this.deps.db, agentId, {
      provider: settings.provider,
      model: settings.model,
    });
  }

  private requireProject(projectUuid: string): Project {
    const project = getProjectByUuid(this.deps.db, projectUuid);
    if (!project) throw new Error(`Unknown project: ${projectUuid}`);
    return project;
  }

  private ownerOf(conversation: AgentConversationRow): AgentOwner {
    const identity = getAgentIdentity(this.deps.db, conversation.agent_id)!;
    return identity.scope === 'global'
      ? { role: 'overseer' }
      : { role: 'project', projectUuid: identity.project_uuid! };
  }

  private isEnabled(owner: AgentOwner): boolean {
    if (owner.role === 'overseer') return true;
    const project = getProjectByUuid(this.deps.db, owner.projectUuid);
    return !!project && getProjectAgentSettings(this.deps.db, project.id).enabled;
  }

  private assertEnabled(owner: AgentOwner): void {
    if (!this.isEnabled(owner)) throw new Error(DISABLED_ERROR);
  }

  private directoryOwner(owner: AgentOwner): AgentDirectoryOwner {
    return owner.role === 'overseer'
      ? { role: 'overseer', configuredDirectory: this.deps.overseerDirectory }
      : owner;
  }

  /** The place of the memory and the instructions of an agent. */
  private agentDirectory(owner: AgentOwner): string {
    return resolveAgentDirectory(this.directoryOwner(owner));
  }

  /**
   * The directory of a new conversation: the primary workspace of the project when it is on this
   * server, or else the directory of the agent.
   */
  private newWorkingDirectory(owner: AgentOwner): string {
    if (owner.role === 'project') {
      const project = this.requireProject(owner.projectUuid);
      const workspace = getPrimaryWorkspacePath(this.deps.db, project.id);
      if (workspace && isDirectory(workspace)) return workspace;
    }
    const directory = this.agentDirectory(owner);
    makeAgentDirectory(directory);
    return directory;
  }

  /**
   * Store a message of the user and deliver it to the agent, which starts or resumes when no process
   * runs. The messages of one conversation are delivered in the order of the calls. A failed delivery
   * adds an `event` message and throws. Nothing is sent again automatically.
   */
  async sendMessage(conversationId: string, content: string): Promise<void> {
    const conversation = this.requireConversation(conversationId);
    this.assertEnabled(this.ownerOf(conversation));
    assertNotArchived(conversation);
    const limit = SESSION_TOOL_LIMITS.messageCharacters;
    if (content.trim().length === 0 || content.length > limit) {
      throw new Error(`A message needs text, and at most ${limit} characters`);
    }

    await this.send(conversationId, { source: 'user', content });
  }

  /**
   * Send a request of an overseer conversation to the agent of a project. It returns at once, and one
   * reply goes to that conversation later.
   */
  delegate(originConversationId: string, projectUuid: string, request: string): { id: string } {
    return this.requests.delegate(originConversationId, projectUuid, request);
  }

  /** The requests of a conversation that have no delivered reply. */
  listPendingRequests(originConversationId: string): PendingAgentRequest[] {
    return this.requests.listPending(originConversationId);
  }

  /** Store an action that needs the approval of the user. The user decides on a card. */
  requestApproval(proposal: ApprovalProposal): Promise<AgentApprovalRow> {
    return this.approvals.request(proposal);
  }

  /** The approvals that a conversation shows as cards. */
  listApprovals(conversationId: string): AgentApprovalRow[] {
    return this.approvals.listCards(conversationId);
  }

  hasPendingApproval(conversationId: string): boolean {
    return this.approvals.isPending(conversationId);
  }

  /**
   * The decision of the user about one approval. Only the web command of the user can call it. A
   * session tool or a message must never lead here.
   */
  decideApproval(
    conversationId: string,
    approvalId: string,
    decision: 'approve' | 'reject'
  ): Promise<void> {
    return this.approvals.decide(conversationId, approvalId, decision);
  }

  /** The current turn of a conversation escalated an event, so it does not report to the user. */
  noteEscalation(conversationId: string): void {
    escalateAgentConversationReportTurn(this.deps.db, conversationId);
    this.deps.manager.emitAgentConversationUpdated(conversationId);
  }

  private approvalChanged(conversationId: string): void {
    if (!this.stopped) this.deps.manager.emitAgentConversationUpdated(conversationId);
  }

  /** The service did not stop, and it knows the state of each local process. */
  isReady(): boolean {
    return !this.stopped && this.discovered;
  }

  /**
   * The conversation that gets a report for this one, when a delivery can succeed now: its agent is
   * enabled, it has no failure, no process of it is stuck, and it is not starting. For an archived conversation, this is
   * the one that replaced it.
   */
  eventTarget(conversationId: string): AgentConversationRow | null {
    let conversation = getAgentConversation(this.deps.db, conversationId);
    if (!conversation || !this.isEnabled(this.ownerOf(conversation))) return null;
    if (conversation.archived_at) conversation = this.currentConversation(conversation);
    if (conversation.last_error !== null) return null;
    if (conversation.chat_id && this.stuckChats.has(conversation.chat_id)) return null;
    // A process that is not ready yet would make the send wait, and fail after the time limit. The
    // change of the state to ready causes a new try.
    if (this.getStatus(conversation.id).state === 'starting') return null;
    return conversation;
  }

  /** Queue a message, deliver it, and start the process when necessary. */
  async send(conversationId: string, message: IncomingMessage): Promise<void> {
    this.addPendingSends(conversationId, 1);
    try {
      await this.enqueue(conversationId, () => this.deliver(conversationId, message));
    } finally {
      this.addPendingSends(conversationId, -1);
      this.requests.check(conversationId);
    }
  }

  private readActivity(conversation: AgentConversationRow): ConversationActivity {
    if (this.pendingSends.has(conversation.id) || conversation.turn_in_progress) return 'busy';
    if (this.approvals.isOpen(conversation.id)) return 'busy';
    const process = this.readProcessState(conversation);
    if (process.state === 'alive') return 'busy';
    if (process.state !== 'session') return 'ended';
    if (this.isBusy(conversation, process.session)) return 'busy';
    return { lastSeq: process.session.messages.at(-1)?.seq ?? 0 };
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
      if (failed) return status('failed');
      return status(this.approvals.isPending(conversationId) ? 'waiting' : 'idle');
    }

    // Before the first discovery, the session of a process that runs is not known yet.
    if (this.pendingSends.has(conversationId) || (chatId && !this.discovered)) {
      return status('starting');
    }
    if (live) return status('failed');
    if (chatId && this.readProcessState(conversation).state === 'alive') {
      return status(stuck || failed ? 'failed' : 'starting');
    }
    if (failed) return status('failed');
    return status(this.approvals.isPending(conversationId) ? 'waiting' : 'asleep');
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
    const owner = this.ownerOf(this.requireConversation(conversationId));
    this.assertEnabled(owner);
    const selected = choice && validateAgentModelChoice(choice);
    return this.enqueue(conversationId, async () => {
      this.assertEnabled(owner);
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
          this.approvals.expire(conversation.id);
          const { provider, model } = selected ?? conversation;
          if (conversation.kind === 'main') {
            return this.getOrCreateMain(owner, conversation.id, { provider, model });
          }
          return createTaskConversation(this.deps.db, conversation.agent_id, {
            title: conversation.title,
            provider,
            model,
            workingDirectory: this.newWorkingDirectory(owner),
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
    if (archived.kind === 'main') return this.getOrCreateMain(this.ownerOf(archived));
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
        this.requests.check(conversationId);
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

  private async deliver(conversationId: string, message: IncomingMessage): Promise<void> {
    const readyTimeoutMs = this.deps.readyTimeoutMs ?? LAUNCHED_CHAT_START_LIMIT_MS;
    const deadline = Date.now() + readyTimeoutMs;
    const owner = this.ownerOf(this.requireConversation(conversationId));
    this.assertEnabled(owner);
    this.nameTask(this.requireConversation(conversationId), message.content);
    for (;;) {
      // The user can disable the agent while the message waits.
      this.assertEnabled(owner);
      let conversation = this.requireConversation(conversationId);
      assertNotArchived(conversation);
      const process = this.processState(conversation);
      if (process.state === 'none' || process.state === 'dead') {
        // Record the end of the earlier process before the new message.
        this.settle(conversationId);
        conversation = this.requireConversation(conversationId);
        await this.launch(conversation, message);
        this.schedule(conversationId);
        return;
      }
      if (
        process.state === 'session' &&
        !this.stuckChats.has(conversation.chat_id!) &&
        canReceiveInput(process.session)
      ) {
        this.sendToSession(conversation, process.session, message);
        this.schedule(conversationId);
        return;
      }
      if (Date.now() >= deadline) {
        const reason = 'The agent process did not become ready for input.';
        this.appendIncoming(conversation, message);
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
    message: IncomingMessage
  ): void {
    const { db, manager } = this.deps;
    const { source, content, senderName = 'tim' } = message;
    // Stored before the send, because the echo of the session can arrive during it.
    const stored = this.appendIncoming(conversation, message, conversation.chat_id!);
    this.setTurnInProgress(conversation, true);
    const sent =
      source === 'user'
        ? manager.sendUserInput(session.connectionId, content)
        : manager.sendInputFromSession(session.connectionId, content, senderName);
    if (sent) return;

    const reason = 'The connection to the agent process failed.';
    setAgentMessageSourceRef(db, conversation.agent_id, conversation.id, stored.seq, null);
    this.setTurnInProgress(conversation, readTurnHistory(session.messages).current !== null);
    this.appendFailure(conversation, `The message was not delivered. ${reason}`);
    throw new Error(reason);
  }

  /** Start a new `tim chat` process that gets the message as its first prompt. */
  private async launch(
    conversation: AgentConversationRow,
    message: IncomingMessage
  ): Promise<void> {
    const { content } = message;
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
    const owner = this.ownerOf(conversation);
    const agentDirectory = this.agentDirectory(owner);
    // The memory belongs to the agent, so also a conversation in an earlier directory gets it.
    const memoryDirectory = ensureAgentMemory(agentDirectory);
    const projectId =
      owner.role === 'project' ? this.requireProject(owner.projectUuid).id : undefined;

    const storedMessage = db
      .transaction((): AgentMessageRow => {
        const stored = this.appendIncoming(conversation, message, chatId);
        setAgentConversationChat(db, conversation.agent_id, conversation.id, chatId);
        insertLaunchedChat(db, {
          chatId,
          hostId: hub?.getServerHostId() ?? null,
          title: conversation.title,
          agentId: conversation.agent_id,
          projectId,
        });
        // The new process controls the sessions that the agent started before.
        if (childSourceChatId) this.moveChildren(childSourceChatId, chatId);
        this.setTurnInProgress(conversation, true);
        return stored;
      })
      .immediate();

    const role: AgentConversationRole = owner.role;
    let error: string | null = null;
    try {
      // Only a directory of an agent is created. A missing checkout stays missing.
      const directory = conversation.working_directory;
      if (owner.role === 'overseer' || directory === agentDirectory) makeAgentDirectory(directory);
      else if (!isDirectory(directory)) {
        throw new Error(`The directory ${directory} does not exist. Start a new conversation.`);
      }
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
          role === 'overseer' ? 'overseer' : 'agent',
          '--no-terminal-input',
          '--agent-conversation',
          role,
          '--agent-memory-directory',
          memoryDirectory,
          '--agent-instructions-file',
          agentInstructionsPath(agentDirectory),
          ...(role === 'overseer'
            ? ['--project-agents-directory', resolveProjectAgentsDirectory()]
            : []),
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
      setAgentMessageSourceRef(db, conversation.agent_id, conversation.id, storedMessage.seq, null);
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
    failure = false,
    attribution?: IncomingMessage['attribution']
  ): AgentMessageRow {
    const message = appendAgentMessage(this.deps.db, conversation.agent_id, conversation.id, {
      source,
      content,
      sourceRef,
      failure,
      attribution,
    });
    this.deps.manager.emitAgentConversationUpdated(conversation.id);
    return message;
  }

  /** Store a message that tim delivers, with the records of its sender. */
  private appendIncoming(
    conversation: AgentConversationRow,
    message: IncomingMessage,
    sourceRef?: string
  ): AgentMessageRow {
    return this.deps.db
      .transaction((): AgentMessageRow => {
        const stored = this.append(
          conversation,
          message.source,
          message.content,
          sourceRef,
          false,
          message.attribution
        );
        this.markEventTurn(conversation, stored, message.eventTurn);
        message.onStored?.();
        return stored;
      })
      .immediate();
  }

  /**
   * Whether tim started the current turn for an event. An event that arrives during a turn does not
   * change who started it, and each other message ends the mark.
   */
  private markEventTurn(
    conversation: AgentConversationRow,
    { source, seq }: AgentMessageRow,
    eventTurn: AgentEventTurn = source === 'event' ? 2 : 0
  ): void {
    if (source === 'event' && conversation.turn_in_progress) return;
    setAgentConversationEventTurn(this.deps.db, conversation.agent_id, conversation.id, eventTurn);
    startAgentConversationReportTurn(this.deps.db, conversation.id, seq, eventTurn !== 0);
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
      if (parent) this.requests.check(parent.id);
      return;
    }

    this.record(conversation, session);
    if (session.status !== 'active') this.settleLater(conversation.id);
    // The timer checks the last activity when it fires, so new activity needs no new timer. A
    // process of a disabled agent must stop as soon as it connects.
    else if (!this.timers.has(conversation.id) || this.isDisabled(conversation)) {
      this.schedule(conversation.id);
    }
    this.notifyStatusChange(conversation.id);
    this.requests.check(conversation.id);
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
    // The end of a process that is stopped because of a disable is not a failure.
    const disabled = this.disabledChats.has(chatId) || this.isDisabled(conversation);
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
        // The echo of a message that the service sent, which is stored already.
        const sent = listAgentMessagesBySourceRef(db, conversation.id, chatId).find(
          (stored) => stored.content.trim() === structured.content.trim()
        );
        if (sent) {
          setAgentMessageSourceRef(db, conversation.agent_id, conversation.id, sent.seq, ref);
        } else {
          const source = structured.source === 'session' ? 'event' : 'user';
          const stored = this.append(conversation, source, structured.content, ref);
          this.markEventTurn(conversation, stored);
        }
      } else if (structured.type === 'agent_session_end') {
        if (message.triggersNotification && !structured.success && !disabled) {
          this.appendFailure(conversation, describeFailedTurn(session.messages, message.seq), ref);
        }
      }
    }

    this.recordThreadId(conversation, session.messages);
    if (session.status !== 'active') return;
    const history = readTurnHistory(session.messages);
    // Before the first output, the marker of the delivery stays.
    if (history.current || history.completed.length > 0) {
      const inProgress =
        history.current !== null ||
        listAgentMessagesBySourceRef(db, conversation.id, chatId).length > 0;
      if (!inProgress || !disabled) this.setTurnInProgress(conversation, inProgress);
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
    if (this.disabledChats.has(chatId) || this.isDisabled(conversation)) {
      this.noteDisabledTurn(conversation, chatId);
      return;
    }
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
    const conversation = getAgentConversation(this.deps.db, conversationId);
    // A delete of the project also deletes the conversations of its agent.
    if (!conversation) return;
    const process = this.processState(conversation);
    const recheckMs = this.deps.recheckMs ?? DEFAULT_RECHECK_MS;
    // A disabled agent stops also when it is busy.
    if (process.state === 'session' && this.isDisabled(conversation)) {
      this.clearTimer(conversationId);
      this.stopDisabledLater(conversation);
      return;
    }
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

  private isDisabled(conversation: AgentConversationRow): boolean {
    return !this.isEnabled(this.ownerOf(conversation));
  }

  private stopDisabledLater(conversation: AgentConversationRow): void {
    const { id, chat_id: chatId } = conversation;
    if (this.stuckChats.has(chatId!) || this.disabling.has(id)) return;
    this.disabling.add(id);
    void this.enqueue(id, () => this.stopDisabled(id))
      .catch((err) => {
        if (!this.stopped) console.error('[agent_conversation] Failed to stop a process', err);
      })
      .finally(() => this.disabling.delete(id));
  }

  /** End the process of a disabled agent, also during a turn. */
  private async stopDisabled(conversationId: string): Promise<void> {
    const conversation = this.requireConversation(conversationId);
    const process = this.processState(conversation);
    // The agent can be enabled again meanwhile.
    if (process.state !== 'session' || !this.isDisabled(conversation)) {
      this.settle(conversationId);
      return;
    }
    const chatId = conversation.chat_id!;
    this.record(conversation, process.session);
    this.noteDisabledTurn(this.requireConversation(conversationId), chatId);
    await this.endProcess(chatId, process.session.connectionId);
  }

  private noteDisabledTurn(conversation: AgentConversationRow, chatId: string): void {
    this.disabledChats.add(chatId);
    if (!conversation.turn_in_progress) return;
    this.append(conversation, 'event', DISABLED_TURN_TEXT, `${chatId}:disabled`);
    this.setTurnInProgress(conversation, false);
  }

  private isBusy(conversation: AgentConversationRow, session: Readonly<SessionData>): boolean {
    if (session.isReplaying || session.activePrompts.length > 0) return true;
    const history = readTurnHistory(session.messages);
    if (!history.agentStarted || history.current) return true;
    if (this.approvals.isOpen(conversation.id)) return true;
    if (hasActiveResearch(session.messages)) return true;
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

function isDirectory(directory: string): boolean {
  return fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false;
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

/** The latest report of the process about its research subagents. */
function hasActiveResearch(messages: readonly DisplayMessage[]): boolean {
  const report = messages.findLast((message) => message.rawType === 'research_agents');
  const body = report?.body;
  return (
    body?.type === 'structured' &&
    body.message.type === 'research_agents' &&
    body.message.active > 0
  );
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
