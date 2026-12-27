import type { SessionManager } from './session_manager.js';
import type { SessionDiscoveryClient } from './session_discovery.js';
import type { WebSocketServerHandle } from './ws_server.js';
import type { AutoRunScheduler } from './auto_run.js';
import type { PrShepherdMonitor } from './pr_shepherd.js';
import type { ShepherdBotRunner } from './shepherd_bot.js';
import type { DraftPreparationRunner } from './draft_preparation.js';
import type { TriageBotRunner } from './triage_bot.js';
import type { CorrectRunner } from './correct.js';
import type { BoardflowInboxRunner } from './boardflow_inbox.js';
import type { BoardflowKbRunner } from './boardflow_kb.js';
import type { ScheduledTaskRunner } from './scheduled_tasks.js';
import type { OperationLogPruner } from '$tim/sync/retention.js';
import type { RunnerHub } from './runner_hub.js';
import type { RemoteSessionRelay } from './remote_sessions.js';
import type { RemoteLaunchClient } from './remote_launch.js';
import type { RemoteResultCommandClient } from './remote_result_command.js';
import type { ChildSessionNotices } from './child_session_notices.js';
import type { AgentConversationService } from './agent_conversations.js';
import type { AgentEventDelivery } from './agent_event_delivery.js';
import type { SessionToolService } from './session_tools.js';
import type { ManagedLaunchService } from './ephemeral/managed_launch_service.js';

export interface WebhookPollerHandle {
  stop: () => void;
}

export interface SlackNotifierHandle {
  stop: () => void;
  kick: () => Promise<void>;
}

export interface DailyDigestSchedulerHandle {
  stop: () => void;
  runNow: () => Promise<void>;
}

interface SessionContextState {
  manager: SessionManager | null;
  server: WebSocketServerHandle | null;
  discoveryClient: SessionDiscoveryClient | null;
  webhookPoller: WebhookPollerHandle | null;
  slackNotifier: SlackNotifierHandle | null;
  dailyDigestScheduler: DailyDigestSchedulerHandle | null;
  autoRunScheduler: AutoRunScheduler | null;
  prShepherdMonitor: PrShepherdMonitor | null;
  shepherdBotRunner: ShepherdBotRunner | null;
  draftPreparationRunner: DraftPreparationRunner | null;
  triageBotRunner: TriageBotRunner | null;
  correctRunner: CorrectRunner | null;
  boardflowInboxRunner: BoardflowInboxRunner | null;
  boardflowKbRunner: BoardflowKbRunner | null;
  scheduledTaskRunner: ScheduledTaskRunner | null;
  operationLogPruner: OperationLogPruner | null;
  runnerHub: RunnerHub | null;
  remoteSessionRelay: RemoteSessionRelay | null;
  remoteLaunchClient: RemoteLaunchClient | null;
  remoteResultCommandClient: RemoteResultCommandClient | null;
  sessionToolService: SessionToolService | null;
  childSessionNotices: ChildSessionNotices | null;
  agentConversationService: AgentConversationService | null;
  agentEventDelivery: AgentEventDelivery | null;
  managedLaunchService: ManagedLaunchService | null;
  initPromise: Promise<SessionManager> | null;
}

const sessionContextKey = Symbol.for('tim.web.sessionContext');

function getState(): SessionContextState {
  const globalState = globalThis as typeof globalThis & {
    [sessionContextKey]?: SessionContextState;
  };

  globalState[sessionContextKey] ??= {
    manager: null,
    server: null,
    discoveryClient: null,
    webhookPoller: null,
    slackNotifier: null,
    dailyDigestScheduler: null,
    autoRunScheduler: null,
    prShepherdMonitor: null,
    shepherdBotRunner: null,
    draftPreparationRunner: null,
    triageBotRunner: null,
    correctRunner: null,
    boardflowInboxRunner: null,
    boardflowKbRunner: null,
    scheduledTaskRunner: null,
    operationLogPruner: null,
    runnerHub: null,
    remoteSessionRelay: null,
    remoteLaunchClient: null,
    remoteResultCommandClient: null,
    sessionToolService: null,
    childSessionNotices: null,
    agentConversationService: null,
    agentEventDelivery: null,
    managedLaunchService: null,
    initPromise: null,
  };

  return globalState[sessionContextKey];
}

export function getAutoRunScheduler(): AutoRunScheduler | null {
  return getState().autoRunScheduler;
}

export function setAutoRunScheduler(scheduler: AutoRunScheduler | null): void {
  getState().autoRunScheduler = scheduler;
}

export function getPrShepherdMonitor(): PrShepherdMonitor | null {
  return getState().prShepherdMonitor ?? null;
}

export function setPrShepherdMonitor(monitor: PrShepherdMonitor | null): void {
  getState().prShepherdMonitor = monitor;
}

export function getShepherdBotRunner(): ShepherdBotRunner | null {
  return getState().shepherdBotRunner ?? null;
}

export function setShepherdBotRunner(runner: ShepherdBotRunner | null): void {
  getState().shepherdBotRunner = runner;
}

export function getDraftPreparationRunner(): DraftPreparationRunner | null {
  return getState().draftPreparationRunner ?? null;
}

export function setDraftPreparationRunner(runner: DraftPreparationRunner | null): void {
  getState().draftPreparationRunner = runner;
}

export function getTriageBotRunner(): TriageBotRunner | null {
  return getState().triageBotRunner ?? null;
}

export function setTriageBotRunner(runner: TriageBotRunner | null): void {
  getState().triageBotRunner = runner;
}

export function getCorrectRunner(): CorrectRunner | null {
  return getState().correctRunner ?? null;
}

export function setCorrectRunner(runner: CorrectRunner | null): void {
  getState().correctRunner = runner;
}

export function getBoardflowInboxRunner(): BoardflowInboxRunner | null {
  return getState().boardflowInboxRunner ?? null;
}

export function setBoardflowInboxRunner(runner: BoardflowInboxRunner | null): void {
  getState().boardflowInboxRunner = runner;
}

export function getBoardflowKbRunner(): BoardflowKbRunner | null {
  return getState().boardflowKbRunner ?? null;
}

export function setBoardflowKbRunner(runner: BoardflowKbRunner | null): void {
  getState().boardflowKbRunner = runner;
}

export function getScheduledTaskRunner(): ScheduledTaskRunner | null {
  return getState().scheduledTaskRunner ?? null;
}

export function setScheduledTaskRunner(runner: ScheduledTaskRunner | null): void {
  getState().scheduledTaskRunner = runner;
}

export function getSessionManager(): SessionManager {
  const manager = getState().manager;
  if (!manager) {
    throw new Error('Session manager has not been initialized');
  }

  return manager;
}

export function setSessionManager(manager: SessionManager | null): void {
  getState().manager = manager;
}

export function getWebSocketServerHandle(): WebSocketServerHandle | null {
  return getState().server;
}

export function setWebSocketServerHandle(server: WebSocketServerHandle | null): void {
  getState().server = server;
}

export function getSessionDiscoveryClient(): SessionDiscoveryClient | null {
  return getState().discoveryClient;
}

export function setSessionDiscoveryClient(discoveryClient: SessionDiscoveryClient | null): void {
  getState().discoveryClient = discoveryClient;
}

export function getWebhookPoller(): WebhookPollerHandle | null {
  return getState().webhookPoller;
}

export function setWebhookPoller(webhookPoller: WebhookPollerHandle | null): void {
  getState().webhookPoller = webhookPoller;
}

export function getSlackNotifier(): SlackNotifierHandle | null {
  return getState().slackNotifier;
}

export function setSlackNotifier(slackNotifier: SlackNotifierHandle | null): void {
  getState().slackNotifier = slackNotifier;
}

export function getDailyDigestScheduler(): DailyDigestSchedulerHandle | null {
  return getState().dailyDigestScheduler;
}

export function setDailyDigestScheduler(
  dailyDigestScheduler: DailyDigestSchedulerHandle | null
): void {
  getState().dailyDigestScheduler = dailyDigestScheduler;
}

export function getOperationLogPruner(): OperationLogPruner | null {
  return getState().operationLogPruner ?? null;
}

export function setOperationLogPruner(pruner: OperationLogPruner | null): void {
  getState().operationLogPruner = pruner;
}

export function getRunnerHub(): RunnerHub | null {
  return getState().runnerHub ?? null;
}

export function setRunnerHub(hub: RunnerHub | null): void {
  getState().runnerHub = hub;
}

/** The relay of the sessions on runner hosts. Set together with the runner hub. */
export function getRemoteSessionRelay(): RemoteSessionRelay | null {
  return getState().remoteSessionRelay ?? null;
}

export function setRemoteSessionRelay(relay: RemoteSessionRelay | null): void {
  getState().remoteSessionRelay = relay;
}

/** Runs the session tools of authorized chats and child sessions. */
export function getSessionToolService(): SessionToolService | null {
  return getState().sessionToolService ?? null;
}

export function setSessionToolService(service: SessionToolService | null): void {
  getState().sessionToolService = service;
}

/** Tells parent sessions about their child sessions. */
export function getChildSessionNotices(): ChildSessionNotices | null {
  return getState().childSessionNotices ?? null;
}

export function setChildSessionNotices(notices: ChildSessionNotices | null): void {
  getState().childSessionNotices = notices;
}

/** Delivers reports about sessions to the agent conversations. */
export function getAgentEventDelivery(): AgentEventDelivery | null {
  return getState().agentEventDelivery ?? null;
}

export function setAgentEventDelivery(delivery: AgentEventDelivery | null): void {
  getState().agentEventDelivery = delivery;
}

/** Runs the agent conversations that the server owns. */
export function getAgentConversationService(): AgentConversationService | null {
  return getState().agentConversationService ?? null;
}

export function setAgentConversationService(service: AgentConversationService | null): void {
  getState().agentConversationService = service;
}

/** Runs the launches on managed machines. Null when managed machines are not set up. */
export function getManagedLaunchService(): ManagedLaunchService | null {
  return getState().managedLaunchService ?? null;
}

export function setManagedLaunchService(service: ManagedLaunchService | null): void {
  getState().managedLaunchService = service;
}

/** Sends launch and directory listing requests to runner hosts. Set together with the hub. */
export function getRemoteLaunchClient(): RemoteLaunchClient | null {
  return getState().remoteLaunchClient ?? null;
}

export function setRemoteLaunchClient(client: RemoteLaunchClient | null): void {
  getState().remoteLaunchClient = client;
}

/** Sends result commands of scheduled tasks to runner hosts. Set together with the hub. */
export function getRemoteResultCommandClient(): RemoteResultCommandClient | null {
  return getState().remoteResultCommandClient ?? null;
}

export function setRemoteResultCommandClient(client: RemoteResultCommandClient | null): void {
  getState().remoteResultCommandClient = client;
}

export function getSessionInitPromise(): Promise<SessionManager> | null {
  return getState().initPromise;
}

export function setSessionInitPromise(promise: Promise<SessionManager> | null): void {
  getState().initPromise = promise;
}
