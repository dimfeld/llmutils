import * as os from 'node:os';
import process from 'node:process';
import type { Database } from 'bun:sqlite';
import type { TimConfig } from '$tim/configSchema.js';

import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';

import {
  shouldStartDailyDigest,
  startDailyDigestScheduler,
  updateDailyDigestMessagesForPrUrls,
} from '#lib/server/daily_digest.js';
import { getServerContext } from '#lib/server/init.js';
import { AutoRunScheduler } from '#lib/server/auto_run.js';
import { PrShepherdMonitor } from '#lib/server/pr_shepherd.js';
import { ShepherdBotRunner } from '#lib/server/shepherd_bot.js';
import { DraftPreparationRunner } from '#lib/server/draft_preparation.js';
import { TriageBotRunner } from '#lib/server/triage_bot.js';
import { CorrectRunner } from '#lib/server/correct.js';
import { BoardflowInboxRunner } from '#lib/server/boardflow_inbox.js';
import { BoardflowKbRunner } from '#lib/server/boardflow_kb.js';
import { RemoteScheduledTaskRuns } from '#lib/server/scheduled_task_remote_runs.js';
import { ScheduledTaskRunner } from '#lib/server/scheduled_tasks.js';
import { handleRunnerApiRequest } from '#lib/server/runner_api.js';
import { RunnerHub } from '#lib/server/runner_hub.js';
import { getVersionString } from '$tim/build_info.js';
import { getLocalNodeId } from '$tim/sync/config.js';
import {
  emitPrUpdatesForIngestResult,
  getProjectIdsForPrUrls,
} from '#lib/server/pr_event_utils.js';
import {
  getDailyDigestScheduler,
  getAutoRunScheduler,
  getPrShepherdMonitor,
  getShepherdBotRunner,
  getDraftPreparationRunner,
  getTriageBotRunner,
  getCorrectRunner,
  getBoardflowInboxRunner,
  getBoardflowKbRunner,
  getScheduledTaskRunner,
  getSessionToolService,
  getAgentConversationService,
  getChildSessionNotices,
  getAgentEventDelivery,
  getManagedLaunchService,
  setManagedLaunchService,
  getRemoteLaunchClient,
  getRunnerHub,
  getSessionDiscoveryClient,
  getSessionInitPromise,
  getSessionManager,
  getSlackNotifier,
  getOperationLogPruner,
  getWebSocketServerHandle,
  getWebhookPoller,
  setSessionDiscoveryClient,
  setRemoteSessionRelay,
  setRemoteLaunchClient,
  setRemoteResultCommandClient,
  setDailyDigestScheduler,
  setAutoRunScheduler,
  setPrShepherdMonitor,
  setShepherdBotRunner,
  setDraftPreparationRunner,
  setTriageBotRunner,
  setCorrectRunner,
  setBoardflowInboxRunner,
  setBoardflowKbRunner,
  setScheduledTaskRunner,
  setSessionToolService,
  setAgentConversationService,
  setChildSessionNotices,
  setAgentEventDelivery,
  setRunnerHub,
  setSessionInitPromise,
  setSessionManager,
  setSlackNotifier,
  setOperationLogPruner,
  setWebSocketServerHandle,
  setWebhookPoller,
} from '#lib/server/session_context.js';
import { shouldStartSlackNotifier, startSlackNotifier } from '#lib/server/slack_notifier.js';
import { SessionDiscoveryClient } from '#lib/server/session_discovery.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { AgentConversationService } from '#lib/server/agent_conversations.js';
import { ChildSessionNotices } from '#lib/server/child_session_notices.js';
import { AgentEventDelivery } from '#lib/server/agent_event_delivery.js';
import { createSessionBatchAction } from '#lib/server/session_starts.js';
import { SessionToolService } from '#lib/server/session_tools.js';
import { createAdminApprovalActions } from '#lib/server/agent_admin_tools.js';
import { createPlanDeleteAction } from '#lib/server/agent_plan_tools.js';
import {
  createPlanActionBatchAction,
  createPlanMergeAction,
} from '#lib/server/agent_plan_actions.js';
import { createPrActionApprovalAction } from '#lib/server/agent_pr_actions.js';
import { createPrMergeApprovalActions } from '#lib/server/agent_pr_merge.js';
import { RemoteSessionRelay } from '#lib/server/remote_sessions.js';
import { createManagedLaunchService } from '#lib/server/ephemeral/managed_launch_service.js';
import {
  loadLaunchReservations,
  settleLaunch,
  watchLaunchSessions,
} from '#lib/server/launch_lock.js';
import { RemoteLaunchClient } from '#lib/server/remote_launch.js';
import { RemoteResultCommandClient } from '#lib/server/remote_result_command.js';
import { isWebhookPollingEnabled, startWebhookPoller } from '#lib/server/webhook_poller.js';
import { startWebSocketServer } from '#lib/server/ws_server.js';
import { startOperationLogPruner } from '$tim/sync/retention.js';

interface SessionShutdownState {
  cleanup: (() => void) | null;
}

const sessionShutdownKey = Symbol.for('tim.web.sessionShutdown');

function getSessionShutdownState(): SessionShutdownState {
  const globalState = globalThis as typeof globalThis & {
    [sessionShutdownKey]?: SessionShutdownState;
  };

  globalState[sessionShutdownKey] ??= {
    cleanup: null,
  };

  return globalState[sessionShutdownKey];
}

function registerShutdownHandlers(stop: () => void): void {
  const state = getSessionShutdownState();
  state.cleanup?.();

  const shutdown = () => {
    stop();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  state.cleanup = () => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
  };
}

function registerCurrentShutdownHandlers(): void {
  // The closure intentionally reads service handles from session_context lazily
  // at signal time, so HMR-started services replace the value in the slot rather
  // than capturing a stale handle. Do not refactor to capture handles by value.
  registerShutdownHandlers(() => {
    getOperationLogPruner()?.stop();
    getAutoRunScheduler()?.stop();
    getPrShepherdMonitor()?.stop();
    getShepherdBotRunner()?.stop();
    getDraftPreparationRunner()?.stop();
    getTriageBotRunner()?.stop();
    getCorrectRunner()?.stop();
    getBoardflowInboxRunner()?.stop();
    getBoardflowKbRunner()?.stop();
    getScheduledTaskRunner()?.stop();
    getDailyDigestScheduler()?.stop();
    getSlackNotifier()?.stop();
    getWebhookPoller()?.stop();
    // Before discovery, which disconnects each session when it stops. The sessions still run.
    getChildSessionNotices()?.stop();
    getAgentEventDelivery()?.stop();
    getAgentConversationService()?.stop();
    getSessionToolService()?.stop();
    getManagedLaunchService()?.stop();
    getSessionDiscoveryClient()?.stop();
    getRunnerHub()?.stop();
    getWebSocketServerHandle()?.stop();
    getSessionManager().stop();
  });
}

function ensureAutoRunScheduler(db: Database): boolean {
  if (getAutoRunScheduler()) return false;
  const scheduler = new AutoRunScheduler(db, () => {
    try {
      return getSessionManager();
    } catch {
      // The session manager may not be initialized yet.
      return null;
    }
  });
  scheduler.start();
  setAutoRunScheduler(scheduler);
  return true;
}

function ensurePrShepherdMonitor(db: Database): boolean {
  if (getPrShepherdMonitor()) return false;
  const monitor = new PrShepherdMonitor(db, {
    getSessionManager: () => {
      try {
        return getSessionManager();
      } catch {
        return null;
      }
    },
  });
  monitor.start();
  setPrShepherdMonitor(monitor);
  return true;
}

function ensureShepherdBotRunner(db: Database, config: TimConfig): boolean {
  if (getShepherdBotRunner()) return false;
  const runner = new ShepherdBotRunner(db, {
    config,
    getSessionManager: () => {
      try {
        return getSessionManager();
      } catch {
        return null;
      }
    },
  });
  runner.start();
  setShepherdBotRunner(runner);
  return true;
}

function ensureDraftPreparationRunner(db: Database): boolean {
  if (getDraftPreparationRunner()) return false;
  const runner = new DraftPreparationRunner(db, {
    getSessionManager: () => {
      try {
        return getSessionManager();
      } catch {
        return null;
      }
    },
  });
  runner.start();
  setDraftPreparationRunner(runner);
  return true;
}

function ensureTriageBotRunner(db: Database): boolean {
  if (getTriageBotRunner()) return false;
  const runner = new TriageBotRunner(db);
  runner.start();
  setTriageBotRunner(runner);
  return true;
}

function ensureCorrectRunner(db: Database): boolean {
  if (getCorrectRunner()) return false;
  const runner = new CorrectRunner(db, {
    // The process of the run can add an inbox item, but it cannot send events to the browser.
    onRunEnded: (run) => {
      try {
        getSessionManager().emitInboxUpdate([run.project_id]);
      } catch {
        // The session manager may not be initialized yet.
      }
    },
  });
  runner.start();
  setCorrectRunner(runner);
  return true;
}

function ensureBoardflowInboxRunner(db: Database, config: TimConfig): boolean {
  if (getBoardflowInboxRunner()) return false;
  const runner = new BoardflowInboxRunner(db, {
    config,
    onChange: (projectIds) => {
      try {
        getSessionManager().emitInboxUpdate(projectIds);
      } catch {
        // The session manager may not be initialized yet.
      }
    },
    onPreparationFinished: (preparation) => {
      try {
        getSessionManager().emitBoardflowPreparationFinished(preparation);
      } catch {
        // The session manager may not be initialized yet.
      }
    },
  });
  runner.start();
  setBoardflowInboxRunner(runner);
  return true;
}

function ensureBoardflowKbRunner(db: Database): boolean {
  if (getBoardflowKbRunner()) return false;
  const runner = new BoardflowKbRunner(db);
  runner.start();
  setBoardflowKbRunner(runner);
  return true;
}

function ensureScheduledTaskRunner(db: Database): boolean {
  if (getScheduledTaskRunner()) return false;
  const runner = new ScheduledTaskRunner(db, {
    // The process of a run can add an inbox item, but it cannot send events to the browser.
    onInboxChange: (projectIds) => {
      try {
        getSessionManager().emitInboxUpdate(projectIds);
      } catch {
        // The session manager may not be initialized yet.
      }
    },
  });
  runner.start();
  setScheduledTaskRunner(runner);
  return true;
}

async function ensureRunnerHub(db: Database, config: TimConfig): Promise<boolean> {
  if (getRunnerHub()) return false;
  const hub = new RunnerHub(db, {
    serverHost: {
      hostId: await getLocalNodeId(config),
      name: os.hostname(),
      platform: process.platform,
      version: getVersionString(),
    },
    onHostUpdated: (hostId) => {
      try {
        getSessionManager().emitHostUpdated(hostId);
      } catch {
        // The session manager may not be initialized yet.
      }
    },
  });
  const relay = new RemoteSessionRelay(
    hub,
    db,
    () => {
      try {
        return getSessionManager();
      } catch {
        // The session manager may not be initialized yet.
        return null;
      }
    },
    {
      onSessionSync: (hostId, sessionIds) => {
        getChildSessionNotices()?.hostSynced(hostId, sessionIds);
        getManagedLaunchService()?.handleSessionSync();
      },
    }
  );
  hub.setSessionHandler(relay);
  hub.setDeliveryHandler((hostId, message) =>
    getManagedLaunchService()?.applyDeliveryReport(hostId, message)
  );
  // Results that no request waits for, for example after a restart of this server.
  loadLaunchReservations(db);
  const launchClient = new RemoteLaunchClient(hub, {
    onUnclaimedResult: (hostId, requestId, result) => {
      settleLaunch(requestId, result, hostId);
      void getAutoRunScheduler()
        ?.handleLaunchResult(hostId, requestId, result)
        .catch(console.error);
      getDraftPreparationRunner()?.handleLaunchResult(hostId, requestId, result);
      getManagedLaunchService()?.applyRemoteResult(hostId, requestId, result);
    },
  });
  hub.setLaunchHandler(launchClient);
  const resultCommandClient = new RemoteResultCommandClient(hub);
  hub.setResultCommandHandler(resultCommandClient);
  hub.setScheduledTaskHandler(
    new RemoteScheduledTaskRuns(
      db,
      { hub, resultCommandClient },
      {
        onInboxChange: (projectId) => {
          try {
            getSessionManager().emitInboxUpdate([projectId]);
          } catch {
            // The session manager may not be initialized yet.
          }
        },
      }
    )
  );
  hub.start();
  setRunnerHub(hub);
  setRemoteSessionRelay(relay);
  setRemoteLaunchClient(launchClient);
  setRemoteResultCommandClient(resultCommandClient);
  return true;
}

/** Needs the session manager and the runner hub. */
function ensureSessionToolService(db: Database, config: TimConfig): boolean {
  if (getSessionToolService()) return false;
  const service = new SessionToolService({
    db,
    config,
    // The managed launch service can start after this service.
    get managedLaunches() {
      return getManagedLaunchService();
    },
    hub: getRunnerHub(),
    remoteLaunchClient: getRemoteLaunchClient(),
    manager: getSessionManager(),
    onSessionStarted: (hostId) => getChildSessionNotices()?.sessionStarted(hostId),
    onAgentEvent: () => getAgentEventDelivery()?.schedule(),
    // The agent conversation service can start after this service.
    get agentConversations() {
      return getAgentConversationService();
    },
  });
  service.start();
  setSessionToolService(service);
  return true;
}

/** Needs the session manager and the runner hub. */
function ensureChildSessionNotices(db: Database): boolean {
  if (getChildSessionNotices()) return false;
  const notices = new ChildSessionNotices({
    db,
    hub: getRunnerHub(),
    manager: getSessionManager(),
    getTrackedSessionIds: () => getSessionDiscoveryClient()?.getTrackedSessionIds() ?? [],
    // The delivery service can start after this service.
    onAgentEvent: () => getAgentEventDelivery()?.schedule(),
  });
  notices.start();
  setChildSessionNotices(notices);
  return true;
}

/** Needs the session manager and the runner hub. It starts no agent process. */
function ensureAgentConversationService(db: Database, config: TimConfig): boolean {
  if (getAgentConversationService()) return false;
  const service = new AgentConversationService({
    db,
    config,
    hub: getRunnerHub(),
    manager: getSessionManager(),
    overseerDirectory: config.overseer?.directory,
    approvalActions: {
      delete_plan: createPlanDeleteAction(db, config),
      ...createPrMergeApprovalActions(db),
      ...createAdminApprovalActions(db, config, getRunnerHub(), (hostId) =>
        getSessionManager().emitHostUpdated(hostId)
      ),
      start_plan_actions: createPlanActionBatchAction({
        db,
        manager: getSessionManager(),
        hub: getRunnerHub(),
      }),
      merge_plan: createPlanMergeAction({
        db,
        manager: getSessionManager(),
        hub: getRunnerHub(),
      }),
      start_pr_actions: createPrActionApprovalAction({
        db,
        manager: getSessionManager(),
        hub: getRunnerHub(),
      }),
      start_sessions: createSessionBatchAction({
        db,
        config,
        // The managed launch service can start after this service.
        get managedLaunches() {
          return getManagedLaunchService();
        },
        hub: getRunnerHub(),
        remoteLaunchClient: getRemoteLaunchClient(),
        onSessionStarted: (hostId) => getChildSessionNotices()?.sessionStarted(hostId),
      }),
    },
  });
  service.start();
  setAgentConversationService(service);
  return true;
}

/** Needs the session manager, the runner hub, and the agent conversation service. */
function ensureAgentEventDelivery(db: Database): boolean {
  const conversations = getAgentConversationService();
  if (getAgentEventDelivery() || !conversations) return false;
  const delivery = new AgentEventDelivery({
    db,
    hub: getRunnerHub(),
    manager: getSessionManager(),
    conversations,
  });
  delivery.start();
  setAgentEventDelivery(delivery);
  return true;
}

/**
 * Needs the session manager and the runner hub. A config that cannot run managed launches does not
 * stop the server.
 */
async function ensureManagedLaunchService(db: Database, config: TimConfig): Promise<boolean> {
  const hub = getRunnerHub();
  const client = getRemoteLaunchClient();
  if (getManagedLaunchService() || !config.managedMachines?.provider || !hub || !client) {
    return false;
  }
  try {
    const service = await createManagedLaunchService({
      db,
      config,
      hub,
      client,
      manager: getSessionManager(),
      onLocationsChanged: (hostId) => getSessionManager().emitHostUpdated(hostId),
      onChanged: () => getSessionManager().emitManagedUpdated(),
      onDispatched: (hostId) => getChildSessionNotices()?.sessionStarted(hostId),
      onChildNotStarted: (parentChatId) => getChildSessionNotices()?.childEnded(parentChatId),
      onUnparentedNotStarted: (requestId) => getAgentEventDelivery()?.launchNotStarted(requestId),
    });
    service.start();
    setManagedLaunchService(service);
    return true;
  } catch (error) {
    console.error('[managed_launch] Managed launches are not available', error);
    return false;
  }
}

function ensureOperationLogPruner(db: Database): boolean {
  if (getOperationLogPruner()) return false;
  setOperationLogPruner(startOperationLogPruner({ db }));
  return true;
}

export const init: ServerInit = async () => {
  const existingPromise = getSessionInitPromise();
  if (existingPromise) {
    await existingPromise;
    const { config, db } = await getServerContext();
    ensureAutoRunScheduler(db);
    ensurePrShepherdMonitor(db);
    ensureShepherdBotRunner(db, config);
    ensureDraftPreparationRunner(db);
    ensureTriageBotRunner(db);
    ensureCorrectRunner(db);
    ensureBoardflowInboxRunner(db, config);
    ensureBoardflowKbRunner(db);
    ensureScheduledTaskRunner(db);
    ensureOperationLogPruner(db);
    await ensureRunnerHub(db, config);
    ensureSessionToolService(db, config);
    if (ensureChildSessionNotices(db)) getChildSessionNotices()?.localDiscoveryComplete();
    if (ensureAgentConversationService(db, config)) {
      getAgentConversationService()?.localDiscoveryComplete();
    }
    if (ensureAgentEventDelivery(db)) getAgentEventDelivery()?.localDiscoveryComplete();
    await ensureManagedLaunchService(db, config);
    registerCurrentShutdownHandlers();
    // Handle poller state changes during HMR re-init.
    const existingPoller = getWebhookPoller();
    if (existingPoller && !isWebhookPollingEnabled()) {
      existingPoller.stop();
      setWebhookPoller(null);
    }
    const existingSlackNotifier = getSlackNotifier();
    if (existingSlackNotifier) {
      if (!shouldStartSlackNotifier(config)) {
        existingSlackNotifier.stop();
        setSlackNotifier(null);
      }
    } else if (shouldStartSlackNotifier(config)) {
      const slackNotifier = startSlackNotifier(db, config);
      if (slackNotifier) {
        setSlackNotifier(slackNotifier);
        registerCurrentShutdownHandlers();
      }
    }
    const existingDailyDigestScheduler = getDailyDigestScheduler();
    if (existingDailyDigestScheduler) {
      if (!shouldStartDailyDigest(db, config)) {
        existingDailyDigestScheduler.stop();
        setDailyDigestScheduler(null);
      }
    } else if (shouldStartDailyDigest(db, config)) {
      const dailyDigestScheduler = startDailyDigestScheduler(db, config);
      if (dailyDigestScheduler) {
        setDailyDigestScheduler(dailyDigestScheduler);
        registerCurrentShutdownHandlers();
      }
    }
    return;
  }

  const existingServer = getWebSocketServerHandle();
  const existingDiscoveryClient = getSessionDiscoveryClient();
  const existingWebhookPoller = getWebhookPoller();
  const existingSlackNotifier = getSlackNotifier();
  const existingDailyDigestScheduler = getDailyDigestScheduler();
  if (existingServer && existingDiscoveryClient) {
    const { config, db } = await getServerContext();
    ensureAutoRunScheduler(db);
    ensurePrShepherdMonitor(db);
    ensureShepherdBotRunner(db, config);
    ensureDraftPreparationRunner(db);
    ensureTriageBotRunner(db);
    ensureCorrectRunner(db);
    ensureBoardflowInboxRunner(db, config);
    ensureBoardflowKbRunner(db);
    ensureScheduledTaskRunner(db);
    ensureOperationLogPruner(db);
    await ensureRunnerHub(db, config);
    ensureSessionToolService(db, config);
    if (ensureChildSessionNotices(db)) getChildSessionNotices()?.localDiscoveryComplete();
    if (ensureAgentConversationService(db, config)) {
      getAgentConversationService()?.localDiscoveryComplete();
    }
    if (ensureAgentEventDelivery(db)) getAgentEventDelivery()?.localDiscoveryComplete();
    await ensureManagedLaunchService(db, config);
    if (!existingSlackNotifier && shouldStartSlackNotifier(config)) {
      const slackNotifier = startSlackNotifier(db, config);
      if (slackNotifier) {
        setSlackNotifier(slackNotifier);
      }
    }
    if (!existingDailyDigestScheduler && shouldStartDailyDigest(db, config)) {
      const dailyDigestScheduler = startDailyDigestScheduler(db, config);
      if (dailyDigestScheduler) {
        setDailyDigestScheduler(dailyDigestScheduler);
      }
    }
    registerCurrentShutdownHandlers();
    return;
  }

  const createdResources = {
    manager: false,
    server: false,
    discoveryClient: false,
    webhookPoller: false,
    slackNotifier: false,
    dailyDigestScheduler: false,
    autoRunScheduler: false,
    prShepherdMonitor: false,
    shepherdBotRunner: false,
    draftPreparationRunner: false,
    triageBotRunner: false,
    correctRunner: false,
    boardflowInboxRunner: false,
    boardflowKbRunner: false,
    scheduledTaskRunner: false,
    operationLogPruner: false,
    runnerHub: false,
    sessionToolService: false,
    childSessionNotices: false,
    agentConversationService: false,
    agentEventDelivery: false,
    managedLaunchService: false,
  };

  const initPromise = (async () => {
    const { config, db } = await getServerContext();
    createdResources.autoRunScheduler = ensureAutoRunScheduler(db);
    createdResources.prShepherdMonitor = ensurePrShepherdMonitor(db);
    createdResources.shepherdBotRunner = ensureShepherdBotRunner(db, config);
    createdResources.draftPreparationRunner = ensureDraftPreparationRunner(db);
    createdResources.triageBotRunner = ensureTriageBotRunner(db);
    createdResources.correctRunner = ensureCorrectRunner(db);
    createdResources.boardflowInboxRunner = ensureBoardflowInboxRunner(db, config);
    createdResources.boardflowKbRunner = ensureBoardflowKbRunner(db);
    createdResources.scheduledTaskRunner = ensureScheduledTaskRunner(db);
    createdResources.operationLogPruner = ensureOperationLogPruner(db);
    createdResources.runnerHub = await ensureRunnerHub(db, config);
    const sessionManager = existingServer
      ? getSessionManager()
      : new SessionManager(db, {
          retention: config.headless?.sessionRetention,
          getServerHostId: () => getRunnerHub()?.getServerHostId() ?? null,
        });
    const serverHandle =
      existingServer ??
      startWebSocketServer(sessionManager, config, {
        getRunnerHub,
        getRunnerApi: () => {
          const hub = getRunnerHub();
          if (!hub) return null;
          return (request) =>
            handleRunnerApiRequest(request, {
              db,
              config,
              hub,
              onHostUpdated: (hostId) => getSessionManager().emitHostUpdated(hostId),
              onPrsUpdated: (prUrls) =>
                getSessionManager().emitPrUpdate(prUrls, getProjectIdsForPrUrls(db, prUrls)),
              onInboxUpdated: (projectId) => getSessionManager().emitInboxUpdate([projectId]),
            });
        },
      });
    const discoveryClient = existingDiscoveryClient ?? new SessionDiscoveryClient(sessionManager);
    const webhookPoller =
      existingWebhookPoller ??
      startWebhookPoller(db, {
        sessionManager,
        onPrUpdated: (result) => {
          try {
            emitPrUpdatesForIngestResult(db, result, sessionManager);
          } catch (err) {
            console.warn('[webhook_poller] Failed to emit PR update event', err);
          }
          void getSlackNotifier()
            ?.kick()
            .catch((err) =>
              console.warn('[slack_notifier] Failed to kick notifier after PR ingest', err)
            );
          if (result.prsUpdated.length > 0) {
            void updateDailyDigestMessagesForPrUrls(db, config, result.prsUpdated).catch((err) =>
              console.warn('[daily_digest] Failed to update digest messages after PR ingest', err)
            );
          }
        },
      });
    const slackNotifier =
      existingSlackNotifier ??
      (shouldStartSlackNotifier(config) ? startSlackNotifier(db, config) : null);
    const dailyDigestScheduler =
      existingDailyDigestScheduler ??
      (shouldStartDailyDigest(db, config) ? startDailyDigestScheduler(db, config) : null);

    // Store references before await so they are tracked for cleanup on failure.
    if (!existingServer) {
      createdResources.manager = true;
      createdResources.server = true;
      setSessionManager(sessionManager);
      watchLaunchSessions(sessionManager);
      setWebSocketServerHandle(serverHandle);
    }
    if (!existingDiscoveryClient) {
      createdResources.discoveryClient = true;
      setSessionDiscoveryClient(discoveryClient);
    }
    if (!existingWebhookPoller && webhookPoller) {
      createdResources.webhookPoller = true;
      setWebhookPoller(webhookPoller);
    }
    if (!existingSlackNotifier && slackNotifier) {
      createdResources.slackNotifier = true;
      setSlackNotifier(slackNotifier);
    }
    if (!existingDailyDigestScheduler && dailyDigestScheduler) {
      createdResources.dailyDigestScheduler = true;
      setDailyDigestScheduler(dailyDigestScheduler);
    }

    // Before discovery, so that they see each session that connects.
    createdResources.childSessionNotices = ensureChildSessionNotices(db);
    createdResources.agentConversationService = ensureAgentConversationService(db, config);
    createdResources.agentEventDelivery = ensureAgentEventDelivery(db);
    createdResources.sessionToolService = ensureSessionToolService(db, config);
    createdResources.managedLaunchService = await ensureManagedLaunchService(db, config);

    await discoveryClient.start();
    getChildSessionNotices()?.localDiscoveryComplete();
    getAgentConversationService()?.localDiscoveryComplete();
    getAgentEventDelivery()?.localDiscoveryComplete();

    registerCurrentShutdownHandlers();

    return sessionManager;
  })().catch((error) => {
    // Clean up only resources created during this failed init attempt.
    if (createdResources.childSessionNotices) {
      getChildSessionNotices()?.stop();
      setChildSessionNotices(null);
    }
    if (createdResources.agentEventDelivery) {
      getAgentEventDelivery()?.stop();
      setAgentEventDelivery(null);
    }
    if (createdResources.agentConversationService) {
      getAgentConversationService()?.stop();
      setAgentConversationService(null);
    }
    if (createdResources.sessionToolService) {
      getSessionToolService()?.stop();
      setSessionToolService(null);
    }
    if (createdResources.managedLaunchService) {
      getManagedLaunchService()?.stop();
      setManagedLaunchService(null);
    }
    if (createdResources.autoRunScheduler) {
      getAutoRunScheduler()?.stop();
      setAutoRunScheduler(null);
    }
    if (createdResources.prShepherdMonitor) {
      getPrShepherdMonitor()?.stop();
      setPrShepherdMonitor(null);
    }
    if (createdResources.shepherdBotRunner) {
      getShepherdBotRunner()?.stop();
      setShepherdBotRunner(null);
    }
    if (createdResources.draftPreparationRunner) {
      getDraftPreparationRunner()?.stop();
      setDraftPreparationRunner(null);
    }
    if (createdResources.triageBotRunner) {
      getTriageBotRunner()?.stop();
      setTriageBotRunner(null);
    }
    if (createdResources.correctRunner) {
      getCorrectRunner()?.stop();
      setCorrectRunner(null);
    }
    if (createdResources.boardflowInboxRunner) {
      getBoardflowInboxRunner()?.stop();
      setBoardflowInboxRunner(null);
    }
    if (createdResources.boardflowKbRunner) {
      getBoardflowKbRunner()?.stop();
      setBoardflowKbRunner(null);
    }
    if (createdResources.scheduledTaskRunner) {
      getScheduledTaskRunner()?.stop();
      setScheduledTaskRunner(null);
    }
    if (createdResources.operationLogPruner) {
      getOperationLogPruner()?.stop();
      setOperationLogPruner(null);
    }
    if (createdResources.runnerHub) {
      getRunnerHub()?.stop();
      setRunnerHub(null);
      setRemoteSessionRelay(null);
      setRemoteLaunchClient(null);
      setRemoteResultCommandClient(null);
    }
    if (createdResources.discoveryClient) {
      const discoveryClient = getSessionDiscoveryClient();
      if (discoveryClient) {
        discoveryClient.stop();
        setSessionDiscoveryClient(null);
      }
    }
    if (createdResources.webhookPoller) {
      const webhookPoller = getWebhookPoller();
      if (webhookPoller) {
        webhookPoller.stop();
        setWebhookPoller(null);
      }
    }
    if (createdResources.slackNotifier) {
      const slackNotifier = getSlackNotifier();
      if (slackNotifier) {
        slackNotifier.stop();
        setSlackNotifier(null);
      }
    }
    if (createdResources.dailyDigestScheduler) {
      const dailyDigestScheduler = getDailyDigestScheduler();
      if (dailyDigestScheduler) {
        dailyDigestScheduler.stop();
        setDailyDigestScheduler(null);
      }
    }
    if (createdResources.server) {
      const serverHandle = getWebSocketServerHandle();
      if (serverHandle) {
        serverHandle.stop();
        setWebSocketServerHandle(null);
      }
    }
    if (createdResources.manager) {
      setSessionManager(null);
    }
    setSessionInitPromise(null);
    throw error;
  });

  setSessionInitPromise(initPromise);
  await initPromise;
};

export const handle: Handle = async ({ event, resolve }) => resolve(event);

export const handleError: HandleServerError = ({ kind, error, event }) => {
  // Expected `error(...)` and validation failures are normal responses, so do not log them.
  if (kind === 'app' || kind === 'validation') return;
  if (kind === 'framework') {
    // The error does not name the request. Do not log the query string.
    console.error(`${event.request.method} ${event.url.pathname}`, error);
    return;
  }
  console.error(error);
};
