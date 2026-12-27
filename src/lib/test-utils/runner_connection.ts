import type { Database } from 'bun:sqlite';

import { RemoteLaunchClient, type RemoteLaunchClientOptions } from '#lib/server/remote_launch.js';
import { RemoteResultCommandClient } from '#lib/server/remote_result_command.js';
import { handleRunnerApiRequest, type RunnerApiDeps } from '#lib/server/runner_api.js';
import { RemoteSessionRelay, type RemoteSessionRelayOptions } from '#lib/server/remote_sessions.js';
import { RunnerHub } from '#lib/server/runner_hub.js';
import type { RunnerDeliveryReportHandler } from '#lib/server/runner_hub.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { startWebSocketServer } from '#lib/server/ws_server.js';
import type { TimConfig } from '$tim/configSchema.js';
import { createRunnerHost } from '$tim/db/host.js';
import {
  createPlanServerClient,
  type PlanServerClient,
  type PlanServerClientOptions,
} from '$tim/plan_server/client.js';
import {
  RUNNER_PATH,
  RUNNER_CAPABILITIES,
  RUNNER_PROTOCOL_VERSION,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';
import type { FetchFunction } from '$tim/runner/server_api.js';

const WebSocketWithHeaders = WebSocket as unknown as new (
  url: string,
  init: { headers: Record<string, string> }
) => WebSocket;

export async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface TestRunner {
  /** The server messages that this connection received. */
  messages: ServerToRunnerMessage[];
  /** Returns false when the connection is closed, like the real runner client. */
  send: (message: RunnerToServerMessage) => boolean;
  close: () => Promise<void>;
}

/** A real hub, session relay, launch client, result command client, and WebSocket server on port 0. The server host is `server-node`. */
export class RunnerTestServer {
  readonly hub: RunnerHub;
  readonly client: RemoteLaunchClient;
  readonly resultCommandClient: RemoteResultCommandClient;
  /** The host of each change that the runner HTTP API made. */
  readonly apiHostUpdates: string[] = [];
  /** The project of each inbox change that the runner HTTP API made. */
  readonly apiInboxUpdates: number[] = [];
  readonly manager: SessionManager;
  private readonly server: ReturnType<typeof startWebSocketServer>;
  private readonly hosts = new Map<string, { token: string; name: string }>();
  private readonly sockets: WebSocket[] = [];

  constructor(
    private readonly db: Database,
    options: RemoteLaunchClientOptions &
      Pick<RemoteSessionRelayOptions, 'onSessionSync'> & {
        resultCommandTimeoutMs?: number;
        onDeliveryReport?: RunnerDeliveryReportHandler;
        /** While true, the runner HTTP API answers 503 and the WebSocket still works. */
        isApiDown?: () => boolean;
        mintRepositoryToken?: RunnerApiDeps['mintRepositoryToken'];
      } = {}
  ) {
    this.manager = new SessionManager(db, {
      autoPruneIntervalMs: 0,
      getServerHostId: () => this.hub.getServerHostId(),
    });
    this.hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
    });
    this.hub.setSessionHandler(
      new RemoteSessionRelay(this.hub, db, () => this.manager, {
        onSessionSync: options.onSessionSync,
      })
    );
    this.hub.setDeliveryHandler(options.onDeliveryReport ?? null);
    this.client = new RemoteLaunchClient(this.hub, options);
    this.hub.setLaunchHandler(this.client);
    this.resultCommandClient = new RemoteResultCommandClient(this.hub, {
      timeoutMs: options.resultCommandTimeoutMs,
    });
    this.hub.setResultCommandHandler(this.resultCommandClient);
    this.hub.start();
    const previousPort = process.env.TIM_WS_PORT;
    process.env.TIM_WS_PORT = '0';
    try {
      this.server = startWebSocketServer(
        this.manager,
        { headless: {} },
        {
          getRunnerHub: () => this.hub,
          getRunnerApi: () => async (request) =>
            options.isApiDown?.()
              ? new Response('Unavailable', { status: 503 })
              : handleRunnerApiRequest(request, {
                  db: this.db,
                  config: { nodeId: 'server-node' } as TimConfig,
                  hub: this.hub,
                  onHostUpdated: (hostId) => this.apiHostUpdates.push(hostId),
                  onInboxUpdated: (projectId) => this.apiInboxUpdates.push(projectId),
                  mintRepositoryToken: options.mintRepositoryToken,
                }),
        }
      );
    } finally {
      if (previousPort === undefined) delete process.env.TIM_WS_PORT;
      else process.env.TIM_WS_PORT = previousPort;
    }
  }

  /** The server URL for a runner config. */
  get url(): string {
    return `ws://127.0.0.1:${this.server.port}`;
  }

  /** Registers a host and returns its token. */
  addHost(hostId: string, name: string = hostId): string {
    const { token } = createRunnerHost(this.db, { name, hostId });
    this.hosts.set(hostId, { token, name });
    return token;
  }

  /** Uses a host that an earlier server with this database registered. */
  useHost(hostId: string, token: string, name: string = hostId): void {
    this.hosts.set(hostId, { token, name });
  }

  /** Returns a plan server client with the token of a host. It adds a new host. */
  createPlanClient(
    hostId: string,
    { fetchImpl, ...options }: PlanServerClientOptions & { fetchImpl?: FetchFunction } = {}
  ): PlanServerClient {
    const token = this.hosts.get(hostId)?.token ?? this.addHost(hostId);
    return createPlanServerClient({ serverUrl: this.url, hostId, token }, fetchImpl, options);
  }

  /** Connects a runner host and waits for `welcome`. */
  async connect(
    hostId: string,
    onMessage?: (message: ServerToRunnerMessage, runner: TestRunner) => void,
    /** An empty list is a runner of an older version. */
    capabilities: readonly string[] = RUNNER_CAPABILITIES
  ): Promise<TestRunner> {
    const ws = new WebSocketWithHeaders(`ws://127.0.0.1:${this.server.port}${RUNNER_PATH}`, {
      headers: { Authorization: `Bearer ${this.hosts.get(hostId)?.token}` },
    });
    this.sockets.push(ws);
    const closed = new Promise<void>((resolve) => {
      ws.addEventListener('close', () => resolve());
    });
    const runner: TestRunner = {
      messages: [],
      send: (message) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(JSON.stringify(message));
        return true;
      },
      close: async () => {
        ws.close();
        await closed;
        await waitUntil(() => !this.hub.isOnline(hostId));
      },
    };
    ws.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as ServerToRunnerMessage;
      runner.messages.push(message);
      onMessage?.(message, runner);
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    runner.send({
      type: 'hello',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      hostId,
      name: this.hosts.get(hostId)?.name ?? hostId,
      platform: 'darwin',
      version: 'v1',
      capabilities: [...capabilities],
    });
    await waitUntil(() => runner.messages.some((message) => message.type === 'welcome'));
    return runner;
  }

  stop(): void {
    for (const ws of this.sockets) ws.close();
    this.hub.stop();
    this.server.stop();
    this.manager.stop();
  }
}
