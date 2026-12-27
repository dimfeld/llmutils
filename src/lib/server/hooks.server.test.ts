import { Database } from 'bun:sqlite';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runMigrations } from '$tim/db/migrations.js';
import type { CorrectRunRow } from '$tim/db/correct.js';
import type { CorrectRunnerOptions } from './correct.js';
import type { ScheduledTaskRunnerOptions } from './scheduled_tasks.js';
import type { SessionDiscoveryClient } from './session_discovery.js';
import type { SessionManager } from './session_manager.js';
import type { WebSocketServerHandle } from './ws_server.js';

describe('hooks.server init', () => {
  const databases: Database[] = [];

  function createDb(): Database {
    const db = new Database(':memory:');
    runMigrations(db);
    databases.push(db);
    return db;
  }

  const sessionShutdownKey = Symbol.for('tim.web.sessionShutdown');

  function createFakeManager(): SessionManager {
    return {
      stop: vi.fn(),
      subscribe: () => () => {},
      getStoredSessions: () => [],
    } as unknown as SessionManager;
  }

  beforeEach(async () => {
    vi.resetModules();
    // The conversation service must not use the real tim configuration directory.
    vi.stubEnv('XDG_CONFIG_HOME', path.join(os.tmpdir(), 'hooks-server-test-config'));
    vi.doMock('#lib/server/auto_run.js', () => ({
      AutoRunScheduler: class {
        start(): void {}
        stop(): void {}
      },
    }));
    // The tests use a fake DB, and the real node ID would be written to the global config.
    vi.doMock('#lib/server/runner_hub.js', () => ({
      RunnerHub: class {
        start(): void {}
        stop(): void {}
        setSessionHandler(): void {}
        setLaunchHandler(): void {}
        setScheduledTaskHandler(): void {}
        setResultCommandHandler(): void {}
        setDeliveryHandler(): void {}
        getServerHostId(): string {
          return 'test-node';
        }
        isOnline(): boolean {
          return false;
        }
      },
    }));
    vi.doMock('$tim/sync/config.js', () => ({
      getLocalNodeId: async (): Promise<string> => 'test-node',
    }));
    const sessionContext = await import('./session_context.js');
    sessionContext.setRunnerHub(null);
    sessionContext.getAutoRunScheduler()?.stop();
    sessionContext.setAutoRunScheduler(null);
    sessionContext.getSessionToolService()?.stop();
    sessionContext.setSessionToolService(null);
    sessionContext.getAgentEventDelivery()?.stop();
    sessionContext.setAgentEventDelivery(null);
    sessionContext.getAgentConversationService()?.stop();
    sessionContext.setAgentConversationService(null);
    sessionContext.getChildSessionNotices()?.stop();
    sessionContext.setChildSessionNotices(null);
    (sessionContext.setSessionManager as unknown as (manager: null) => void)(null);
    (sessionContext.setWebSocketServerHandle as unknown as (server: null) => void)(null);
    sessionContext.setSessionDiscoveryClient(null);
    sessionContext.setWebhookPoller(null);
    sessionContext.setSlackNotifier(null);
    sessionContext.setDailyDigestScheduler(null);
    sessionContext.getOperationLogPruner()?.stop();
    sessionContext.setOperationLogPruner(null);
    sessionContext.setSessionInitPromise(null);
    const globalState = globalThis as typeof globalThis & {
      [sessionShutdownKey]?: { cleanup: (() => void) | null };
    };
    globalState[sessionShutdownKey]?.cleanup?.();
    delete globalState[sessionShutdownKey];
  });

  afterEach(async () => {
    const sessionContext = await import('./session_context.js');
    sessionContext.getAutoRunScheduler()?.stop();
    sessionContext.setAutoRunScheduler(null);
    sessionContext.getSessionToolService()?.stop();
    sessionContext.setSessionToolService(null);
    sessionContext.getAgentEventDelivery()?.stop();
    sessionContext.setAgentEventDelivery(null);
    sessionContext.getAgentConversationService()?.stop();
    sessionContext.setAgentConversationService(null);
    sessionContext.getChildSessionNotices()?.stop();
    sessionContext.setChildSessionNotices(null);
    (sessionContext.setSessionManager as unknown as (manager: null) => void)(null);
    (sessionContext.setWebSocketServerHandle as unknown as (server: null) => void)(null);
    sessionContext.setSessionDiscoveryClient(null);
    sessionContext.setWebhookPoller(null);
    sessionContext.setSlackNotifier(null);
    sessionContext.setDailyDigestScheduler(null);
    sessionContext.getOperationLogPruner()?.stop();
    sessionContext.setOperationLogPruner(null);
    sessionContext.setSessionInitPromise(null);
    sessionContext.setRunnerHub(null);
    const globalState = globalThis as typeof globalThis & {
      [sessionShutdownKey]?: { cleanup: (() => void) | null };
    };
    globalState[sessionShutdownKey]?.cleanup?.();
    delete globalState[sessionShutdownKey];
    vi.resetModules();
    vi.clearAllMocks();
    for (const db of databases.splice(0)) db.close(false);
    vi.doUnmock('#lib/server/init.js');
    vi.doUnmock('#lib/server/auto_run.js');
    vi.doUnmock('#lib/server/runner_hub.js');
    vi.doUnmock('$tim/sync/config.js');
    vi.doUnmock('#lib/server/daily_digest.js');
    vi.doUnmock('#lib/server/session_discovery.js');
    vi.doUnmock('#lib/server/slack_notifier.js');
    vi.doUnmock('$tim/sync/retention.js');
    vi.doUnmock('#lib/server/webhook_poller.js');
    vi.doUnmock('#lib/server/ws_server.js');
    vi.unstubAllEnvs();
  });

  test('init creates the session manager and starts the websocket server once', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const serverHandle = { port: 8123, stop: vi.fn() };
    const startWebSocketServer = vi.fn().mockReturnValue(serverHandle);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return {
        ...actual,
        startWebSocketServer,
      };
    });

    const hooks = await import('../../hooks.server.js');
    const sessionContext = await import('./session_context.js');

    await hooks.init();
    await hooks.init();

    expect(getServerContext).toHaveBeenCalledTimes(2);
    expect(startWebSocketServer).toHaveBeenCalledTimes(1);
    expect(startWebSocketServer).toHaveBeenCalledWith(expect.anything(), config, {
      getRunnerHub: sessionContext.getRunnerHub,
      getRunnerApi: expect.any(Function),
    });
    expect(sessionContext.getRunnerHub()).not.toBeNull();
    // The runner API uses the current hub, also when it changes after the server start.
    const { getRunnerApi } = startWebSocketServer.mock.calls[0][2];
    const response = await getRunnerApi()(new Request('http://server/tim-runner/api/projects'));
    expect(response.status).toBe(405);
    const hub = sessionContext.getRunnerHub();
    sessionContext.setRunnerHub(null);
    expect(getRunnerApi()).toBeNull();
    sessionContext.setRunnerHub(hub);
    expect(sessionContext.getSessionManager()).toEqual(expect.anything());
    expect(sessionContext.getWebSocketServerHandle()).toBe(serverHandle);
    expect(sessionContext.getSessionInitPromise()).toEqual(expect.any(Promise));
  });

  test('init starts the daily digest scheduler when daily digests are enabled', async () => {
    const config = {
      headless: { url: 'ws://localhost:8123/tim-agent' },
      slack: { workspaces: { work: { token: 'xoxb-token' } } },
    };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const schedulerHandle = { stop: vi.fn(), runNow: vi.fn() };
    const shouldStartDailyDigest = vi.fn().mockReturnValue(true);
    const startDailyDigestScheduler = vi.fn().mockReturnValue(schedulerHandle);
    const serverHandle = { port: 8123, stop: vi.fn() };
    const startWebSocketServer = vi.fn().mockReturnValue(serverHandle);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/daily_digest.js', async () => {
      const actual = await vi.importActual<typeof import('./daily_digest.js')>('./daily_digest.js');
      return {
        ...actual,
        shouldStartDailyDigest,
        startDailyDigestScheduler,
      };
    });
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return {
        ...actual,
        startWebSocketServer,
      };
    });

    const hooks = await import('../../hooks.server.js');
    const sessionContext = await import('./session_context.js');

    await hooks.init();

    expect(shouldStartDailyDigest).toHaveBeenCalledWith(db, config);
    expect(startDailyDigestScheduler).toHaveBeenCalledWith(db, config);
    expect(sessionContext.getDailyDigestScheduler()).toBe(schedulerHandle);
  });

  test('init starts the correct runner, and the shutdown stops it', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const getServerContext = vi.fn().mockResolvedValue({ config, db: createDb() });
    const onSpy = vi.spyOn(process, 'on');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => ({
      ...(await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js')),
      startWebSocketServer: vi.fn().mockReturnValue({ port: 8123, stop: vi.fn() }),
    }));

    const sessionContext = await import('./session_context.js');
    sessionContext.getCorrectRunner()?.stop();
    sessionContext.setCorrectRunner(null);
    const { CorrectRunner } = await import('./correct.js');
    const start = vi.spyOn(CorrectRunner.prototype, 'start');
    const stop = vi.spyOn(CorrectRunner.prototype, 'stop');
    const hooks = await import('../../hooks.server.js');
    await hooks.init();
    await hooks.init();

    expect(sessionContext.getCorrectRunner()).toBeInstanceOf(CorrectRunner);
    expect(start).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();

    const emitInboxUpdate = vi.spyOn(sessionContext.getSessionManager(), 'emitInboxUpdate');
    const runner = sessionContext.getCorrectRunner() as unknown as {
      options: CorrectRunnerOptions;
    };
    runner.options.onRunEnded?.({ project_id: 7 } as CorrectRunRow);
    expect(emitInboxUpdate).toHaveBeenCalledWith([7]);

    const shutdown = onSpy.mock.calls.findLast(([signal]) => signal === 'SIGTERM')?.[1];
    (shutdown as () => void)();
    expect(stop).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(0);
    sessionContext.setCorrectRunner(null);
  });

  test('init starts the scheduled task runner, and the shutdown stops it', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const getServerContext = vi.fn().mockResolvedValue({ config, db: createDb() });
    const onSpy = vi.spyOn(process, 'on');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => ({
      ...(await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js')),
      startWebSocketServer: vi.fn().mockReturnValue({ port: 8123, stop: vi.fn() }),
    }));

    const sessionContext = await import('./session_context.js');
    sessionContext.getScheduledTaskRunner()?.stop();
    sessionContext.setScheduledTaskRunner(null);
    const { ScheduledTaskRunner } = await import('./scheduled_tasks.js');
    const start = vi.spyOn(ScheduledTaskRunner.prototype, 'start');
    const stop = vi.spyOn(ScheduledTaskRunner.prototype, 'stop');
    const hooks = await import('../../hooks.server.js');
    await hooks.init();
    await hooks.init();

    expect(sessionContext.getScheduledTaskRunner()).toBeInstanceOf(ScheduledTaskRunner);
    expect(start).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();

    const emitInboxUpdate = vi.spyOn(sessionContext.getSessionManager(), 'emitInboxUpdate');
    const runner = sessionContext.getScheduledTaskRunner() as unknown as {
      options: ScheduledTaskRunnerOptions;
    };
    runner.options.onInboxChange?.([7]);
    expect(emitInboxUpdate).toHaveBeenCalledWith([7]);

    const shutdown = onSpy.mock.calls.findLast(([signal]) => signal === 'SIGTERM')?.[1];
    (shutdown as () => void)();
    expect(stop).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(0);
    sessionContext.setScheduledTaskRunner(null);
  });

  test('init stops and removes the scheduled task runner when startup fails', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const getServerContext = vi.fn().mockResolvedValue({ config, db: createDb() });
    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => ({
      ...(await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js')),
      startWebSocketServer: vi.fn(() => {
        throw new Error('port in use');
      }),
    }));

    const sessionContext = await import('./session_context.js');
    sessionContext.getScheduledTaskRunner()?.stop();
    sessionContext.setScheduledTaskRunner(null);
    const { ScheduledTaskRunner } = await import('./scheduled_tasks.js');
    const stop = vi.spyOn(ScheduledTaskRunner.prototype, 'stop');
    const hooks = await import('../../hooks.server.js');
    await expect(hooks.init()).rejects.toThrow('port in use');
    expect(stop).toHaveBeenCalledOnce();
    expect(sessionContext.getScheduledTaskRunner()).toBeNull();
  });

  test('init clears the init promise when startup fails', async () => {
    const failure = new Error('boom');
    const getServerContext = vi.fn().mockRejectedValue(failure);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return actual;
    });

    const hooks = await import('../../hooks.server.js');
    const sessionContext = await import('./session_context.js');

    await expect(hooks.init()).rejects.toThrow('boom');
    expect(sessionContext.getSessionInitPromise()).toBeNull();
  });

  test('init registers process shutdown handlers that stop the websocket server', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const stop = vi.fn();
    const serverHandle = { port: 8123, stop };
    const startWebSocketServer = vi.fn().mockReturnValue(serverHandle);
    const onSpy = vi.spyOn(process, 'on');
    const offSpy = vi.spyOn(process, 'off');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return {
        ...actual,
        startWebSocketServer,
      };
    });

    const hooks = await import('../../hooks.server.js');

    await hooks.init();

    const sigtermHandler = onSpy.mock.calls.find(([signal]) => signal === 'SIGTERM')?.[1];
    const sigintHandler = onSpy.mock.calls.find(([signal]) => signal === 'SIGINT')?.[1];

    expect(sigtermHandler).toEqual(expect.any(Function));
    expect(sigintHandler).toEqual(expect.any(Function));

    (sigtermHandler as () => void)();
    (sigintHandler as () => void)();

    expect(stop).toHaveBeenCalledTimes(2);
    expect(exitSpy).toHaveBeenCalledTimes(2);
    expect(exitSpy).toHaveBeenCalledWith(0);

    vi.resetModules();
    const sessionContext = await import('./session_context.js');
    (sessionContext.setSessionManager as unknown as (manager: null) => void)(null);
    (sessionContext.setWebSocketServerHandle as unknown as (server: null) => void)(null);
    sessionContext.setSessionInitPromise(null);

    const hooksReloaded = await import('../../hooks.server.js');
    await hooksReloaded.init();

    expect(offSpy).toHaveBeenCalledWith('SIGTERM', sigtermHandler);
    expect(offSpy).toHaveBeenCalledWith('SIGINT', sigintHandler);
  });

  test('init failure only tears down resources created during that attempt', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const reusedServerHandle = { port: 8123, stop: vi.fn() };
    const reusedManager = createFakeManager();
    const failingDiscoveryClient = {
      start: vi.fn().mockRejectedValue(new Error('discovery boom')),
      stop: vi.fn(),
    };

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    class FailingSessionDiscoveryClient {
      constructor() {
        return failingDiscoveryClient;
      }
    }

    vi.doMock('#lib/server/session_discovery.js', () => ({
      SessionDiscoveryClient: FailingSessionDiscoveryClient,
    }));

    const sessionContext = await import('./session_context.js');
    (sessionContext.setSessionManager as unknown as (manager: object) => void)(reusedManager);
    sessionContext.setWebSocketServerHandle(reusedServerHandle as any);
    sessionContext.setSessionDiscoveryClient(null);

    const hooks = await import('../../hooks.server.js');

    await expect(hooks.init()).rejects.toThrow('discovery boom');

    expect(failingDiscoveryClient.stop).toHaveBeenCalledTimes(1);
    expect(reusedServerHandle.stop).not.toHaveBeenCalled();
    expect(sessionContext.getSessionManager()).toBe(reusedManager);
    expect(sessionContext.getWebSocketServerHandle()).toBe(reusedServerHandle);
    expect(sessionContext.getSessionDiscoveryClient()).toBeNull();
    expect(sessionContext.getSessionInitPromise()).toBeNull();
  });

  test('init stores the webhook poller when webhook polling is enabled', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const serverHandle = { port: 8123, stop: vi.fn() };
    const startWebSocketServer = vi.fn().mockReturnValue(serverHandle);
    const pollerHandle = { stop: vi.fn() };
    const startWebhookPoller = vi.fn().mockReturnValue(pollerHandle);
    const isWebhookPollingEnabled = vi.fn().mockReturnValue(true);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return {
        ...actual,
        startWebSocketServer,
      };
    });
    vi.doMock('#lib/server/webhook_poller.js', () => ({
      isWebhookPollingEnabled,
      startWebhookPoller,
    }));

    const hooks = await import('../../hooks.server.js');
    const sessionContext = await import('./session_context.js');

    await hooks.init();

    expect(startWebhookPoller).toHaveBeenCalledTimes(1);
    expect(startWebhookPoller).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        onPrUpdated: expect.any(Function),
      })
    );
    expect(sessionContext.getWebhookPoller()).toBe(pollerHandle);
  });

  test('process shutdown stops the webhook poller', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const serverHandle = { port: 8123, stop: vi.fn() };
    const startWebSocketServer = vi.fn().mockReturnValue(serverHandle);
    const pollerHandle = { stop: vi.fn() };
    const startWebhookPoller = vi.fn().mockReturnValue(pollerHandle);
    const isWebhookPollingEnabled = vi.fn().mockReturnValue(true);
    const onSpy = vi.spyOn(process, 'on');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return {
        ...actual,
        startWebSocketServer,
      };
    });
    vi.doMock('#lib/server/webhook_poller.js', () => ({
      isWebhookPollingEnabled,
      startWebhookPoller,
    }));

    const hooks = await import('../../hooks.server.js');

    await hooks.init();

    const sigtermHandler = onSpy.mock.calls.find(([signal]) => signal === 'SIGTERM')?.[1];
    expect(sigtermHandler).toEqual(expect.any(Function));

    (sigtermHandler as () => void)();

    expect(pollerHandle.stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('init failure stops a webhook poller created during that attempt', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const getServerContext = vi.fn().mockResolvedValue({ config, db });
    const serverHandle = { port: 8123, stop: vi.fn() };
    const startWebSocketServer = vi.fn().mockReturnValue(serverHandle);
    const pollerHandle = { stop: vi.fn() };
    const startWebhookPoller = vi.fn().mockReturnValue(pollerHandle);
    const isWebhookPollingEnabled = vi.fn().mockReturnValue(true);
    const failingDiscoveryClient = {
      start: vi.fn().mockRejectedValue(new Error('discovery boom')),
      stop: vi.fn(),
    };

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/ws_server.js', async () => {
      const actual = await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js');
      return {
        ...actual,
        startWebSocketServer,
      };
    });
    class FailingSessionDiscoveryClient {
      constructor() {
        return failingDiscoveryClient;
      }
    }

    vi.doMock('#lib/server/session_discovery.js', () => ({
      SessionDiscoveryClient: FailingSessionDiscoveryClient,
    }));
    vi.doMock('#lib/server/webhook_poller.js', () => ({
      isWebhookPollingEnabled,
      startWebhookPoller,
    }));

    const hooks = await import('../../hooks.server.js');
    const sessionContext = await import('./session_context.js');

    await expect(hooks.init()).rejects.toThrow('discovery boom');

    expect(pollerHandle.stop).toHaveBeenCalledTimes(1);
    expect(sessionContext.getWebhookPoller()).toBeNull();
  });

  test('init stops a stale webhook poller on HMR re-init when polling is disabled', async () => {
    const stalePoller = { stop: vi.fn() };
    const isWebhookPollingEnabled = vi.fn().mockReturnValue(false);
    const startWebhookPoller = vi.fn();
    const getServerContext = vi.fn().mockResolvedValue({ config: {}, db: createDb() });

    vi.doMock('#lib/server/init.js', () => ({ getServerContext }));
    vi.doMock('#lib/server/webhook_poller.js', () => ({
      isWebhookPollingEnabled,
      startWebhookPoller,
    }));

    const sessionContext = await import('./session_context.js');
    // Simulate a previously successful init — initPromise is set and resolved.
    const fakeManager = createFakeManager();
    sessionContext.setSessionManager(fakeManager);
    sessionContext.setSessionInitPromise(Promise.resolve(fakeManager));
    sessionContext.setWebhookPoller(stalePoller);

    const hooks = await import('../../hooks.server.js');

    await hooks.init();

    expect(stalePoller.stop).toHaveBeenCalledTimes(1);
    expect(startWebhookPoller).not.toHaveBeenCalled();
    expect(sessionContext.getWebhookPoller()).toBeNull();
  });

  describe('operation log pruner', () => {
    const OLD = '2000-01-01T00:00:00.000Z';

    function createDbWithOldOperation(): Database {
      const db = new Database(':memory:');
      runMigrations(db);
      db.prepare(
        `INSERT INTO sync_operation (
           operation_uuid, project_uuid, origin_node_id, target_key, operation_type, payload,
           created_at, applied_at
         ) VALUES (?, ?, 'node', 'plan:1', 'plan.add_tag', '{}', ?, ?)`
      ).run(crypto.randomUUID(), crypto.randomUUID(), OLD, OLD);
      return db;
    }

    function operationCount(db: Database): number {
      return (db.prepare('SELECT COUNT(*) AS n FROM sync_operation').get() as { n: number }).n;
    }

    function mockServer(db: Database, startWebSocketServer: () => unknown): void {
      // The config has no sync section.
      const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
      vi.doMock('#lib/server/init.js', () => ({
        getServerContext: vi.fn().mockResolvedValue({ config, db }),
      }));
      vi.doMock('#lib/server/ws_server.js', async () => ({
        ...(await vi.importActual<typeof import('./ws_server.js')>('./ws_server.js')),
        startWebSocketServer,
      }));
    }

    test('starts with no sync config, and the shutdown stops it', async () => {
      const db = createDbWithOldOperation();
      mockServer(db, () => ({ port: 8123, stop: vi.fn() }));
      const onSpy = vi.spyOn(process, 'on');
      vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      const sessionContext = await import('./session_context.js');
      const hooks = await import('../../hooks.server.js');

      await hooks.init();
      expect(operationCount(db)).toBe(0);
      const pruner = sessionContext.getOperationLogPruner();
      expect(pruner).not.toBeNull();

      await hooks.init();
      expect(sessionContext.getOperationLogPruner()).toBe(pruner);

      const stop = vi.spyOn(pruner!, 'stop');
      const shutdown = onSpy.mock.calls.findLast(([signal]) => signal === 'SIGTERM')?.[1];
      (shutdown as () => void)();
      expect(stop).toHaveBeenCalledOnce();
    });

    test('starts on re-init when the slot is empty', async () => {
      const db = createDbWithOldOperation();
      mockServer(db, vi.fn());
      const sessionContext = await import('./session_context.js');
      const manager = createFakeManager();
      sessionContext.setSessionManager(manager);
      sessionContext.setSessionInitPromise(Promise.resolve(manager));
      const hooks = await import('../../hooks.server.js');

      await hooks.init();

      expect(operationCount(db)).toBe(0);
      expect(sessionContext.getOperationLogPruner()).not.toBeNull();
    });

    test('is stopped and removed when startup fails', async () => {
      const stop = vi.fn();
      const startOperationLogPruner = vi.fn(() => ({ stop }));
      vi.doMock('$tim/sync/retention.js', () => ({ startOperationLogPruner }));
      mockServer(createDbWithOldOperation(), () => {
        throw new Error('port in use');
      });
      const sessionContext = await import('./session_context.js');
      const hooks = await import('../../hooks.server.js');

      await expect(hooks.init()).rejects.toThrow('port in use');

      expect(startOperationLogPruner).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(sessionContext.getOperationLogPruner()).toBeNull();
    });
  });

  test('init with an existing server starts every missing service', async () => {
    const config = { headless: { url: 'ws://localhost:8123/tim-agent' } };
    const db = createDb();
    const slackNotifier = { stop: vi.fn(), kick: vi.fn() };
    const digestScheduler = { stop: vi.fn(), runNow: vi.fn() };
    const startWebSocketServer = vi.fn();
    const onSpy = vi.spyOn(process, 'on');
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    vi.doMock('#lib/server/init.js', () => ({
      getServerContext: vi.fn().mockResolvedValue({ config, db }),
    }));
    vi.doMock('#lib/server/slack_notifier.js', () => ({
      shouldStartSlackNotifier: () => true,
      startSlackNotifier: () => slackNotifier,
    }));
    vi.doMock('#lib/server/daily_digest.js', () => ({
      shouldStartDailyDigest: () => true,
      startDailyDigestScheduler: () => digestScheduler,
      updateDailyDigestMessagesForPrUrls: vi.fn(),
    }));
    vi.doMock('#lib/server/ws_server.js', () => ({ startWebSocketServer }));

    const sessionContext = await import('./session_context.js');
    sessionContext.setSessionManager(createFakeManager());
    sessionContext.setWebSocketServerHandle({
      port: 8123,
      stop: vi.fn(),
    } as unknown as WebSocketServerHandle);
    const stopDiscovery = vi.fn();
    sessionContext.setSessionDiscoveryClient({
      stop: stopDiscovery,
      getTrackedSessionIds: () => [],
    } as unknown as SessionDiscoveryClient);
    const hooks = await import('../../hooks.server.js');

    await hooks.init();

    expect(startWebSocketServer).not.toHaveBeenCalled();
    expect(sessionContext.getSlackNotifier()).toBe(slackNotifier);
    expect(sessionContext.getDailyDigestScheduler()).toBe(digestScheduler);
    expect(sessionContext.getOperationLogPruner()).not.toBeNull();

    // Discovery disconnects sessions that still run, so these services must stop first.
    const stopNotices = vi.spyOn(sessionContext.getChildSessionNotices()!, 'stop');
    const stopTools = vi.spyOn(sessionContext.getSessionToolService()!, 'stop');
    const stopConversations = vi.spyOn(sessionContext.getAgentConversationService()!, 'stop');

    const shutdown = onSpy.mock.calls.findLast(([signal]) => signal === 'SIGTERM')?.[1];
    (shutdown as () => void)();
    for (const stop of [stopNotices, stopTools, stopConversations]) {
      expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
        stopDiscovery.mock.invocationCallOrder[0]
      );
    }
    expect(slackNotifier.stop).toHaveBeenCalledOnce();
    expect(digestScheduler.stop).toHaveBeenCalledOnce();
  });
});

describe('hooks.server handleError', () => {
  test('logs unexpected errors and framework errors, but not expected ones', async () => {
    const { handleError } = await import('../../hooks.server.js');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = new URL('http://localhost/missing?token=secret');
    const event = { request: new Request(url), url } as Parameters<typeof handleError>[0]['event'];
    const failure = new Error('boom');
    const notFound = { status: 404, message: 'Not Found' };

    try {
      // Returning nothing keeps SvelteKit's default status and message.
      expect(handleError({ kind: 'unknown', error: failure, event })).toBeUndefined();
      handleError({ kind: 'framework', error: notFound, event });
      handleError({ kind: 'app', error: { status: 409, message: 'Conflict' }, event });
      handleError({
        kind: 'validation',
        error: { status: 400, message: 'Bad Request' },
        issues: [],
        event,
      });

      expect(consoleError.mock.calls).toEqual([[failure], ['GET /missing', notFound]]);
    } finally {
      consoleError.mockRestore();
    }
  });
});
