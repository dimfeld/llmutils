import process from 'node:process';
import { inspect } from 'node:util';

import type { TimConfig } from '$tim/configSchema.js';
import { resolveHeadlessUrl } from '$tim/headless.js';

import { parseHeadlessMessage } from '../../logging/headless_message_utils.js';
import { RUNNER_ARTIFACT_PATH_PREFIX } from '$tim/plan_server/api_schema.js';
import { RUNNER_API_PATH_PREFIX, RUNNER_PATH } from '$tim/runner/protocol.js';
import { getBearerToken, hasValidBearerToken } from '../../webhooks/security.js';
import { PtyTicketStore } from './pty_tickets.js';
import type { RunnerAuthResult, RunnerConnection, RunnerHub } from './runner_hub.js';
import type { MessagePayload, SessionManager } from './session_manager.js';

const DEFAULT_WS_PORT = 8123;
const DEFAULT_LISTEN_ADDRESS = '127.0.0.1';
const DEFAULT_AGENT_PATH = '/tim-agent';
const NOTIFICATION_PATH = '/messages';
const PTY_PATH = '/pty';
const MAX_LOG_STRING_LENGTH = 200;
/** The default of Bun is 10 seconds. A short network stop must not cut the transfer of a file. */
const ARTIFACT_IDLE_TIMEOUT_SECONDS = 120;

interface AgentWebSocketData {
  kind: 'agent';
  connectionId: string;
}

interface PtyWebSocketData {
  kind: 'pty';
  connectionId: string;
  unsubscribe?: () => void;
}

interface RunnerWebSocketData {
  kind: 'runner';
  hub: RunnerHub;
  auth: RunnerAuthResult;
  connection?: RunnerConnection | null;
}

type WebSocketData = AgentWebSocketData | PtyWebSocketData | RunnerWebSocketData;

export interface StartWebSocketServerOptions {
  /**
   * Returns the hub for `tim runner` connections. It is read for each request, so that a hub
   * that is created later (for example after HMR) is used. Without a hub, the runner path
   * refuses connections.
   */
  getRunnerHub?: () => RunnerHub | null;
  /**
   * Returns the handler for the runner HTTP API. It is also read for each request. The handler
   * checks the host token.
   */
  getRunnerApi?: () => ((request: Request) => Promise<Response>) | null;
}

export interface WebSocketServerHandle {
  port: number;
  /** Creates a short-lived, single-use ticket for one `/pty` connection to this session. */
  createPtyTicket: (connectionId: string) => string;
  stop: () => void;
}

function isValidPort(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 65535;
}

function parsePortString(value?: string | null): number | null {
  if (!value?.trim()) {
    return null;
  }

  const parsed = Number.parseInt(value, 10);
  return isValidPort(parsed) ? parsed : null;
}

export interface HeadlessServerConfig {
  port: number;
  agentPath: string;
  listenAddress: string;
  /** Secret. Do not send it to the browser. */
  token?: string;
}

export function resolveHeadlessServerConfig(
  config: Pick<TimConfig, 'headless'>
): HeadlessServerConfig {
  const envPort = parsePortString(process.env.TIM_WS_PORT);
  const resolvedUrl = resolveHeadlessUrl(config);

  let port = DEFAULT_WS_PORT;
  let agentPath = DEFAULT_AGENT_PATH;

  try {
    const url = new URL(resolvedUrl);
    const parsedPort = parsePortString(url.port);
    if (parsedPort != null) {
      port = parsedPort;
    }
    // Always use the pathname from the resolved URL. The default URL
    // (ws://localhost:8123/tim-agent) provides /tim-agent, and custom URLs
    // are used as-is so the server matches exactly where agents connect.
    agentPath = url.pathname;
  } catch {
    // Ignore invalid URLs and use defaults.
  }

  // TIM_WS_PORT env var overrides the port from the URL.
  if (envPort != null) {
    port = envPort;
  }

  const listenAddress =
    process.env.TIM_WS_LISTEN_ADDRESS?.trim() ||
    config.headless?.listenAddress ||
    DEFAULT_LISTEN_ADDRESS;
  const token = process.env.TIM_WS_TOKEN?.trim() || config.headless?.token;

  return { port, agentPath, listenAddress, token };
}

/** @deprecated Use resolveHeadlessServerConfig instead */
export function resolveHeadlessServerPort(config: Pick<TimConfig, 'headless'>): number {
  return resolveHeadlessServerConfig(config).port;
}

function truncateLogString(value: string): string {
  if (value.length <= MAX_LOG_STRING_LENGTH) {
    return value;
  }

  return `${value.slice(0, MAX_LOG_STRING_LENGTH)}...(${value.length - MAX_LOG_STRING_LENGTH} more chars)`;
}

function sanitizeMessageForLog(value: unknown): unknown {
  if (typeof value === 'string') {
    return truncateLogString(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMessageForLog(item));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [key, sanitizeMessageForLog(nestedValue)])
    );
  }

  return value;
}

function normalizeHostname(value: string): string {
  return value.toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

function isLoopbackHostname(value: string): boolean {
  const hostname = normalizeHostname(value);
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function isLoopbackAddress(address: string): boolean {
  return address === '::1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/i.test(address);
}

/**
 * A proxy on this machine (for example, `tailscale serve`) connects from a loopback address for
 * remote clients, so a request with a forwarding header is not local.
 */
function isLocalRequest(request: Request, clientAddress: string | undefined): boolean {
  return (
    clientAddress !== undefined &&
    isLoopbackAddress(clientAddress) &&
    !request.headers.has('Forwarded') &&
    !request.headers.has('X-Forwarded-For')
  );
}

function isAllowedPtyOrigin(request: Request, requestUrl: URL): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) {
    return true;
  }

  try {
    const originUrl = new URL(origin);
    const originHost = normalizeHostname(originUrl.hostname);
    const requestHost = normalizeHostname(requestUrl.hostname);

    // The web app runs on a different localhost port than this Bun.serve websocket.
    // Accept local browser origins and same-host deployments, but reject foreign sites.
    return isLoopbackHostname(originHost) || originHost === requestHost;
  } catch {
    return false;
  }
}

interface PtyResizeFrame {
  type: 'resize';
  cols: number;
  rows: number;
}

function isPtyResizeFrame(value: unknown): value is PtyResizeFrame {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const frame = value as Record<string, unknown>;
  const cols = frame.cols;
  const rows = frame.rows;
  return (
    frame.type === 'resize' &&
    Number.isInteger(cols) &&
    Number.isInteger(rows) &&
    typeof cols === 'number' &&
    typeof rows === 'number' &&
    cols > 0 &&
    rows > 0
  );
}

function decodeWebSocketMessage(rawMessage: string | BufferSource): string {
  return typeof rawMessage === 'string' ? rawMessage : new TextDecoder().decode(rawMessage);
}

export function startWebSocketServer(
  sessionManager: SessionManager,
  config: Pick<TimConfig, 'headless'>,
  options: StartWebSocketServerOptions = {}
): WebSocketServerHandle {
  const { port, agentPath, listenAddress, token } = resolveHeadlessServerConfig(config);
  const ptyTickets = new PtyTicketStore();

  if (!token && !isLoopbackHostname(listenAddress) && !isLoopbackAddress(listenAddress)) {
    console.warn(
      `[ws_server] The WebSocket server listens on ${listenAddress}, but no token is set. ` +
        'It rejects non-loopback clients, except browser terminals. ' +
        'Set TIM_WS_TOKEN or headless.token to let other clients connect.'
    );
  }

  const server = Bun.serve<WebSocketData>({
    port,
    hostname: listenAddress,
    fetch(request, serverRef) {
      const url = new URL(request.url);

      // The runner paths have their own, stricter check: they always need a host token, also from
      // loopback, so that the host is always known. A host token gives no access to other paths.
      if (url.pathname === RUNNER_PATH) {
        return handleRunnerRequest(request, serverRef, options.getRunnerHub?.() ?? null);
      }
      if (url.pathname.startsWith(RUNNER_API_PATH_PREFIX)) {
        if (url.pathname.startsWith(RUNNER_ARTIFACT_PATH_PREFIX)) {
          serverRef.timeout(request, ARTIFACT_IDLE_TIMEOUT_SECONDS);
        }
        const handleRunnerApi = options.getRunnerApi?.();
        return handleRunnerApi
          ? handleRunnerApi(request)
          : Response.json(
              { ok: false, error: 'The runner API is not available.' },
              { status: 503 }
            );
      }

      const ptyConnectionId = url.searchParams.get('connectionId')?.trim();
      const ptyTicket = url.searchParams.get('ticket');
      const hasValidPtyTicket =
        url.pathname === PTY_PATH &&
        !!ptyConnectionId &&
        !!ptyTicket &&
        ptyTickets.isValid(ptyTicket, ptyConnectionId);

      // This check must stay before the path routing, so that it applies to all paths.
      const isAuthorized =
        isLocalRequest(request, serverRef.requestIP(request)?.address) ||
        (token !== undefined && hasValidBearerToken(request, token)) ||
        hasValidPtyTicket;
      if (!isAuthorized) {
        return new Response('Unauthorized\n', { status: 401 });
      }

      if (url.pathname === agentPath) {
        if (request.method !== 'GET') {
          return new Response('Method Not Allowed\n', {
            status: 405,
            headers: { Allow: 'GET' },
          });
        }

        const connectionId = crypto.randomUUID();
        if (
          serverRef.upgrade(request, {
            data: { kind: 'agent', connectionId },
          })
        ) {
          return;
        }

        return new Response('WebSocket upgrade failed\n', { status: 400 });
      }

      if (url.pathname === NOTIFICATION_PATH) {
        if (request.method !== 'POST') {
          return new Response('Method Not Allowed\n', {
            status: 405,
            headers: { Allow: 'POST' },
          });
        }

        return handleNotificationRequest(request, sessionManager);
      }

      if (url.pathname === PTY_PATH) {
        if (request.method !== 'GET') {
          return new Response('Method Not Allowed\n', {
            status: 405,
            headers: { Allow: 'GET' },
          });
        }

        if (!ptyConnectionId) {
          return new Response('Missing connectionId\n', { status: 400 });
        }

        if (!isAllowedPtyOrigin(request, url)) {
          return new Response('Forbidden\n', { status: 403 });
        }

        if (
          serverRef.upgrade(request, {
            data: { kind: 'pty', connectionId: ptyConnectionId },
          })
        ) {
          if (hasValidPtyTicket) {
            ptyTickets.consume(ptyTicket);
          }
          return;
        }

        return new Response('WebSocket upgrade failed\n', { status: 400 });
      }

      return new Response('Not Found\n', { status: 404 });
    },
    websocket: {
      open(ws) {
        if (ws.data.kind === 'runner') {
          ws.data.connection = ws.data.hub.handleOpen(
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            ws.data.auth
          );
          return;
        }

        const { connectionId, kind } = ws.data;
        if (kind === 'pty') {
          // Forward each base64 pty_output frame to this browser viewer. We do
          // not inspect ws.send's return value: interactive terminal output is
          // assumed to stay bounded, so we rely on Bun's internal send buffer
          // rather than implementing explicit backpressure/corking here. If a
          // PTY ever produces sustained high-volume output for a slow client,
          // revisit with a drop/cork policy.
          ws.data.unsubscribe = sessionManager.registerPtySubscriber(connectionId, (data) => {
            ws.send(data);
          });
          return;
        }

        sessionManager.handleWebSocketConnect(connectionId, (message) => {
          ws.send(JSON.stringify(message));
        });
      },
      message(ws, rawMessage) {
        if (ws.data.kind === 'runner') {
          if (ws.data.connection) {
            try {
              ws.data.hub.handleMessage(ws.data.connection, decodeWebSocketMessage(rawMessage));
            } catch (error) {
              console.warn('[ws_server] Error handling runner message', error);
            }
          }
          return;
        }

        const payload = decodeWebSocketMessage(rawMessage);
        if (ws.data.kind === 'pty') {
          handlePtyBrowserMessage(sessionManager, ws.data.connectionId, payload);
          return;
        }

        const message = parseHeadlessMessage(payload);
        console.log(
          '[ws_server] Received WebSocket message',
          inspect(
            {
              connectionId: ws.data.connectionId,
              message: sanitizeMessageForLog(message ?? { malformedPayload: payload }),
            },
            { depth: 5 }
          )
        );
        if (!message) {
          console.warn('[ws_server] Ignoring malformed WebSocket message');
          return;
        }
        try {
          sessionManager.handleWebSocketMessage(ws.data.connectionId, message);
        } catch (error) {
          console.warn('[ws_server] Error handling WebSocket message', error);
        }
      },
      close(ws) {
        if (ws.data.kind === 'runner') {
          if (ws.data.connection) {
            ws.data.hub.handleClose(ws.data.connection);
          }
          return;
        }

        if (ws.data.kind === 'pty') {
          ws.data.unsubscribe?.();
          ws.data.unsubscribe = undefined;
          return;
        }

        sessionManager.handleWebSocketDisconnect(ws.data.connectionId);
      },
    },
  });

  return {
    port: server.port ?? port,
    createPtyTicket: (connectionId: string): string => ptyTickets.create(connectionId),
    stop: () => server.stop(true),
  };
}

function handleRunnerRequest(
  request: Request,
  serverRef: Bun.Server<WebSocketData>,
  hub: RunnerHub | null
): Response | undefined {
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed\n', { status: 405, headers: { Allow: 'GET' } });
  }
  // Only the Authorization header is accepted, never a token in the URL.
  const token = getBearerToken(request);
  if (!token) {
    return new Response('Unauthorized\n', { status: 401 });
  }
  if (!hub) {
    return new Response('Runner connections are not available\n', { status: 503 });
  }

  // Upgrade also for an unknown or revoked token: the runner cannot read the HTTP status of a
  // failed upgrade, so the hub sends it a typed error and closes the socket.
  const auth = hub.authenticateToken(token);
  if (serverRef.upgrade(request, { data: { kind: 'runner', hub, auth } })) {
    return;
  }
  return new Response('WebSocket upgrade failed\n', { status: 400 });
}

function handlePtyBrowserMessage(
  sessionManager: SessionManager,
  connectionId: string,
  payload: string
): void {
  const trimmedPayload = payload.trim();

  // Browser PTY text frames are either resize controls
  // ({ type: "resize", cols, rows }) or opaque base64 keystroke payloads.
  if (trimmedPayload.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmedPayload);
    } catch {
      console.warn('[ws_server] Ignoring malformed PTY control frame');
      return;
    }

    if (!isPtyResizeFrame(parsed)) {
      console.warn('[ws_server] Ignoring invalid PTY resize frame');
      return;
    }

    sessionManager.sendPtyResize(connectionId, parsed.cols, parsed.rows);
    return;
  }

  sessionManager.sendPtyInput(connectionId, payload);
}

function isValidNotificationPayload(payload: unknown): payload is MessagePayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as MessagePayload).message === 'string' &&
    typeof (payload as MessagePayload).workspacePath === 'string'
  );
}

async function handleNotificationRequest(
  request: Request,
  sessionManager: SessionManager
): Promise<Response> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return new Response('Invalid JSON\n', { status: 400 });
  }

  if (!isValidNotificationPayload(payload)) {
    return new Response('Missing required fields: message, workspacePath\n', { status: 400 });
  }

  sessionManager.handleHttpNotification(payload);
  return new Response(null, { status: 202 });
}
