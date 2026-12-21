import {
  SessionDiscoveryClient as BaseSessionDiscoveryClient,
  type SessionDiscoveryClientOptions,
  type SessionDiscoverySink,
} from '$tim/session_server/discovery.js';

import type { SessionManager } from './session_manager.js';

/** Builds a discovery sink that registers the sessions found on this machine in `SessionManager`. */
export function createSessionManagerDiscoverySink(
  sessionManager: SessionManager
): SessionDiscoverySink {
  return {
    connect: (sessionId, send, startedAt) => {
      sessionManager.handleWebSocketConnect(sessionId, send, startedAt);
    },
    message: (sessionId, message) => {
      sessionManager.handleWebSocketMessage(sessionId, message);
    },
    disconnect: (sessionId) => {
      sessionManager.handleWebSocketDisconnect(sessionId);
    },
    dismiss: (sessionId) => {
      sessionManager.dismissSession(sessionId);
    },
    hasOfflineSession: (sessionId) =>
      sessionManager
        .getSessionSnapshot()
        .sessions.some(
          (session) => session.connectionId === sessionId && session.status === 'offline'
        ),
  };
}

/** Session discovery for the web server: local sessions go into `SessionManager`. */
export class SessionDiscoveryClient extends BaseSessionDiscoveryClient {
  constructor(sessionManager: SessionManager, options: SessionDiscoveryClientOptions = {}) {
    super(createSessionManagerDiscoverySink(sessionManager), options);
  }
}
