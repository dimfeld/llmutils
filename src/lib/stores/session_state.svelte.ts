import { resolve } from '$app/paths';
import {
  dismissInactiveSessions,
  dismissSession,
  endExecutor as endExecutorRemote,
  endSession as endSessionRemote,
  forceEndSession as forceEndSessionRemote,
  renameSession as renameSessionRemote,
  sendSessionPromptResponse,
  sendSessionUserInput,
  terminateExecutor as terminateExecutorRemote,
} from '#lib/remote/session_actions.remote.js';
import type {
  SessionClientEvent,
  SessionClientEventMap,
  SessionClientEventName,
  SessionData,
  SessionExecutorTerminationResult,
  SessionGroup,
  RateLimitState,
} from '#lib/types/session.js';
import { createContext } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import {
  applySessionEvent,
  parseSessionEventPayload,
  type SessionStoreMutableState,
} from './session_state_events.js';
import { getSessionGroupKey, getSessionGroupLabel } from './session_group_utils.js';
import { nestChildSessions } from '#lib/utils/session_nesting.js';
import { isSessionRunning } from '#lib/utils/session_status.js';

export { getSessionGroupKey, getSessionGroupLabel } from './session_group_utils.js';

export type ConnectionStatus = 'connected' | 'reconnecting' | 'disconnected';

interface ProjectInfo {
  id: number;
  name: string;
}

export type SessionEventCallback = <TEventName extends SessionClientEventName>(
  eventName: TEventName,
  parsed: SessionClientEventMap[TEventName]
) => void;

function toSessionClientEvent<TEventName extends SessionClientEventName>(
  eventName: TEventName,
  payload: SessionClientEventMap[TEventName]
): SessionClientEvent {
  return { eventName, payload } as SessionClientEvent;
}

/** Commands that run one short, automatic job. They sort below other active sessions. */
const ONE_OFF_SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'shepherd-bot',
  'triage-bot',
  'correct',
  'boardflow-inbox',
  'boardflow-kb',
  'scheduled-task',
  'review-guide',
  'review-guide-comment',
  'draft-review',
]);

/** Long-running agent commands. They sort below other active sessions, above one-off sessions. */
const AGENT_SESSION_COMMANDS: ReadonlySet<string> = new Set(['agent', 'agent-multi']);

function sessionListRank(session: SessionData): number {
  if (session.status === 'offline') return 3;
  if (ONE_OFF_SESSION_COMMANDS.has(session.sessionInfo.command)) return 2;
  if (AGENT_SESSION_COMMANDS.has(session.sessionInfo.command)) return 1;
  return 0;
}

/**
 * Sort active sessions first, then active agent sessions, then active one-off sessions
 * (Shepherd, review guides), then inactive (offline) sessions. Within each rank, newest
 * connection first.
 */
export function compareSessionsForList(a: SessionData, b: SessionData): number {
  const rankDiff = sessionListRank(a) - sessionListRank(b);
  if (rankDiff !== 0) return rankDiff;
  return b.connectedAt.localeCompare(a.connectedAt);
}

export class SessionManager {
  sessions = new SvelteMap<string, SessionData>();
  private unreadNotifications = new SvelteMap<string, boolean>();
  initialized = $state(false);
  selectedSessionId: string | null = $state(null);
  private lastSelectedSessionIds = new SvelteMap<string, string>();
  connectionStatus: ConnectionStatus = $state('disconnected');
  currentProjectId: string | null = $state(null);
  projectsById = new SvelteMap<number, ProjectInfo>();
  rateLimitState: RateLimitState = $state.raw({ entries: [] });
  sessionsByPlanUuid = new SvelteMap<string, SessionData[]>();
  sessionsByPrUrl = new SvelteMap<string, SessionData[]>();

  eventSource: EventSource | null = null;
  private transcriptSources = new Map<string, EventSource>();
  private transcriptRefCounts = new Map<string, number>();
  reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  reconnectDelay = 1000;
  readonly MAX_RECONNECT_DELAY = 30000;

  private eventCallbacks: SessionEventCallback[] = [];

  showOverseerSessions = $state(false);

  sessionGroups = $derived.by(() => {
    // Using plain Map here since this is a local computation variable, not reactive state
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const groupMap = new Map<string, { projectId: number | null; sessions: SessionData[] }>();
    for (const session of this.sessions.values()) {
      if (!this.isSessionVisible(session)) continue;
      const groupKey = getSessionGroupKey(session.projectId, session.groupKey);
      const existing = groupMap.get(groupKey);
      if (existing) {
        existing.sessions.push(session);
      } else {
        groupMap.set(groupKey, {
          projectId: session.projectId,
          sessions: [session],
        });
      }
    }

    const groups: SessionGroup[] = [];
    for (const [groupKey, { projectId, sessions }] of groupMap) {
      groups.push({
        groupKey,
        label: this.groupLabel(groupKey, projectId, sessions[0]?.hostName ?? null),
        projectId,
        sessions: sessions.sort(compareSessionsForList),
        nestingLevels: new Map(),
      });
    }

    // Labels come from the sessions of the group itself, so nest after the labels are made.
    const nested = nestChildSessions(groups, compareSessionsForList);
    const currentId = this.currentProjectId != null ? Number(this.currentProjectId) : null;
    nested.sort((a, b) => {
      const aIsCurrent = currentId != null && a.projectId === currentId;
      const bIsCurrent = currentId != null && b.projectId === currentId;
      if (aIsCurrent && !bIsCurrent) return -1;
      if (!aIsCurrent && bIsCurrent) return 1;
      return a.label.localeCompare(b.label);
    });

    return nested;
  });

  selectedSession = $derived.by(() => {
    if (!this.selectedSessionId) return null;
    return this.sessions.get(this.selectedSessionId) ?? null;
  });

  needsAttention = $derived.by(() => {
    for (const session of this.sessions.values()) {
      if (this.hasSessionAttention(session)) {
        return true;
      }
    }

    return false;
  });

  private groupLabel(groupKey: string, projectId: number | null, hostName: string | null): string {
    if (projectId != null) {
      const project = this.projectsById.get(projectId);
      if (project) {
        return getSessionGroupLabel(groupKey, project.name, hostName);
      }
    }

    return getSessionGroupLabel(groupKey, undefined, hostName);
  }

  onEvent(callback: SessionEventCallback): () => void {
    this.eventCallbacks.push(callback);
    return () => {
      this.eventCallbacks = this.eventCallbacks.filter((cb) => cb !== callback);
    };
  }

  selectSession(id: string | null, routeProjectId?: string): void {
    this.selectedSessionId = id;
    // Only remember sessions that actually exist in the map to avoid
    // poisoning the per-project memory with stale/nonexistent connection IDs
    if (id != null && routeProjectId != null && this.sessions.has(id)) {
      this.lastSelectedSessionIds.set(routeProjectId, id);
    }
  }

  getLastSelectedSessionId(routeProjectId: string): string | null {
    return this.lastSelectedSessionIds.get(routeProjectId) ?? null;
  }

  private findMostRecentSessionId(): string | null {
    let mostRecent: { connectionId: string; connectedAt: string } | null = null;
    for (const session of this.sessions.values()) {
      if (!mostRecent || session.connectedAt > mostRecent.connectedAt) {
        mostRecent = { connectionId: session.connectionId, connectedAt: session.connectedAt };
      }
    }
    return mostRecent?.connectionId ?? null;
  }

  acknowledgeSessionAttention(connectionId: string): void {
    this.unreadNotifications.delete(connectionId);
  }

  hasSessionAttention(session: SessionData): boolean {
    if (session.activePrompts.length > 0) {
      return true;
    }

    return this.unreadNotifications.get(session.connectionId) === true;
  }

  isSessionVisible(session: SessionData): boolean {
    return this.showOverseerSessions || session.sessionInfo.agentConversation !== 'overseer';
  }

  hasVisibleSessionAttention(projectId: number | null): boolean {
    for (const session of this.sessions.values()) {
      if (
        (projectId === null || session.projectId === projectId) &&
        this.isSessionVisible(session) &&
        this.hasSessionAttention(session)
      ) {
        return true;
      }
    }
    return false;
  }

  hasActiveSessionForPr(
    canonicalPrUrl: string,
    command?: string | string[]
  ): { active: boolean; connectionId?: string } {
    for (const session of this.sessionsByPrUrl.get(canonicalPrUrl) ?? []) {
      if (
        isSessionRunning(session.status) &&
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

  sessionsWithNotification = $derived.by(() => {
    const result: SessionData[] = [];
    for (const session of this.sessions.values()) {
      if (session.status === 'active' && this.unreadNotifications.get(session.connectionId)) {
        result.push(session);
      }
    }
    return result;
  });

  setCurrentProjectId(id: string | null): void {
    this.currentProjectId = id;
  }

  setProjects(projects: Array<{ id: number; displayName: string }>): void {
    this.projectsById.clear();
    for (const p of projects) {
      this.projectsById.set(p.id, { id: p.id, name: p.displayName });
    }
  }

  private handleSseEvent<TEventName extends SessionClientEventName>(
    eventName: TEventName,
    data: string
  ): void {
    const parsed = parseSessionEventPayload<SessionClientEventMap[TEventName]>(data);
    if (!parsed) {
      return;
    }

    const state: SessionStoreMutableState = {
      sessions: this.sessions,
      sessionsByPlanUuid: this.sessionsByPlanUuid,
      sessionsByPrUrl: this.sessionsByPrUrl,
      setInitialized: (value) => {
        this.initialized = value;
      },
      getSelectedSessionId: () => this.selectedSessionId,
      setSelectedSessionId: (value) => {
        this.selectedSessionId = value;
      },
      setRateLimitState: (rateLimitState) => {
        this.rateLimitState = rateLimitState;
      },
    };

    // The main stream carries notification messages only. Transcript streams own message
    // state, and their messages already advance the session, so activity events for an
    // open transcript would only cause a second update of the same session.
    const event = toSessionClientEvent(eventName, parsed);
    const ownedByTranscript =
      event.eventName === 'session:message' ||
      (event.eventName === 'session:activity' &&
        this.transcriptSources.has(event.payload.connectionId));
    if (!ownedByTranscript) applySessionEvent(eventName, parsed, state);
    this.reconcileAcknowledgedNotifications(eventName, parsed);

    for (const callback of this.eventCallbacks) {
      try {
        callback(eventName, parsed);
      } catch (e) {
        // Rethrow asynchronously so the error surfaces but doesn't break other callbacks
        queueMicrotask(() => {
          throw e;
        });
      }
    }
  }

  private reconcileAcknowledgedNotifications<TEventName extends SessionClientEventName>(
    eventName: TEventName,
    parsed: SessionClientEventMap[TEventName]
  ): void {
    const event = toSessionClientEvent(eventName, parsed);

    switch (event.eventName) {
      case 'session:list': {
        const sessions = event.payload.sessions;
        const activeSessionIds = new Set(sessions.map((session) => session.connectionId));

        for (const connectionId of this.transcriptSources.keys()) {
          if (!activeSessionIds.has(connectionId)) this.closeTranscript(connectionId);
        }

        for (const connectionId of this.unreadNotifications.keys()) {
          if (!activeSessionIds.has(connectionId)) {
            this.unreadNotifications.delete(connectionId);
          }
        }

        const staleProjectIds: string[] = [];
        for (const [projectId, connectionId] of this.lastSelectedSessionIds) {
          if (!activeSessionIds.has(connectionId)) {
            staleProjectIds.push(projectId);
          }
        }
        if (staleProjectIds.length > 0) {
          const fallback = this.findMostRecentSessionId();
          for (const projectId of staleProjectIds) {
            if (fallback) {
              this.lastSelectedSessionIds.set(projectId, fallback);
            } else {
              this.lastSelectedSessionIds.delete(projectId);
            }
          }
        }
        break;
      }
      case 'session:new': {
        const session = event.payload.session;
        if (session.status === 'notification') {
          this.unreadNotifications.set(session.connectionId, true);
        }
        break;
      }
      case 'session:message': {
        const { connectionId, message } = event.payload;
        if (message.triggersNotification) {
          this.unreadNotifications.set(connectionId, true);
        }
        break;
      }
      case 'session:dismissed': {
        const { connectionId } = event.payload;
        this.closeTranscript(connectionId);
        this.unreadNotifications.delete(connectionId);
        const affectedProjectIds: string[] = [];
        for (const [projectId, lastId] of this.lastSelectedSessionIds) {
          if (lastId === connectionId) {
            affectedProjectIds.push(projectId);
          }
        }
        if (affectedProjectIds.length > 0) {
          const dismissFallback = this.findMostRecentSessionId();
          for (const projectId of affectedProjectIds) {
            if (dismissFallback) {
              this.lastSelectedSessionIds.set(projectId, dismissFallback);
            } else {
              this.lastSelectedSessionIds.delete(projectId);
            }
          }
        }
        break;
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.connectionStatus = 'reconnecting';
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSse();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.MAX_RECONNECT_DELAY);
  }

  private connectSse(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }

    this.initialized = false;

    const url = resolve('api/sessions/events');
    const es = new EventSource(url);
    this.eventSource = es;

    es.onopen = () => {
      this.connectionStatus = 'connected';
      this.reconnectDelay = 1000;
    };

    es.onerror = () => {
      es.close();
      if (this.eventSource === es) {
        this.eventSource = null;
        this.scheduleReconnect();
      }
    };

    const eventTypes: SessionClientEventName[] = [
      'session:list',
      'session:sync-complete',
      'session:new',
      'session:update',
      'session:disconnect',
      'session:message',
      'session:activity',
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

    for (const eventType of eventTypes) {
      es.addEventListener(eventType, (event: MessageEvent) => {
        this.handleSseEvent(eventType, event.data);
      });
    }
  }

  connect(): void {
    if (this.eventSource) return;
    this.connectSse();
  }

  /**
   * Subscribe to the full transcript of a session. Returns a release function. The
   * transcript stream closes when every caller that opened it has released it, so
   * idle streams do not use up the browser's per-origin connection limit.
   */
  openSession(connectionId: string): () => void {
    this.transcriptRefCounts.set(
      connectionId,
      (this.transcriptRefCounts.get(connectionId) ?? 0) + 1
    );
    if (!this.transcriptSources.has(connectionId)) {
      const source = new EventSource(
        resolve(`api/sessions/events?connectionId=${encodeURIComponent(connectionId)}`)
      );
      this.transcriptSources.set(connectionId, source);
      source.addEventListener('session:transcript', (event: MessageEvent) => {
        const payload = parseSessionEventPayload<SessionClientEventMap['session:transcript']>(
          event.data
        );
        if (payload) this.applyTranscriptEvent('session:transcript', payload);
      });
      source.addEventListener('session:message', (event: MessageEvent) => {
        const payload = parseSessionEventPayload<SessionClientEventMap['session:message']>(
          event.data
        );
        if (payload) this.applyTranscriptEvent('session:message', payload);
      });
    }

    // A release from before the stream was closed and opened again must not affect the new one.
    const openedSource = this.transcriptSources.get(connectionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.transcriptSources.get(connectionId) !== openedSource) return;
      const remaining = (this.transcriptRefCounts.get(connectionId) ?? 0) - 1;
      if (remaining > 0) {
        this.transcriptRefCounts.set(connectionId, remaining);
      } else {
        this.closeTranscript(connectionId);
      }
    };
  }

  hasOpenTranscript(connectionId: string): boolean {
    return this.transcriptSources.has(connectionId);
  }

  private closeTranscript(connectionId: string): void {
    this.transcriptSources.get(connectionId)?.close();
    this.transcriptSources.delete(connectionId);
    this.transcriptRefCounts.delete(connectionId);
  }

  private applyTranscriptEvent<TEventName extends 'session:transcript' | 'session:message'>(
    eventName: TEventName,
    payload: SessionClientEventMap[TEventName]
  ): void {
    applySessionEvent(eventName, payload, {
      sessions: this.sessions,
      sessionsByPlanUuid: this.sessionsByPlanUuid,
      sessionsByPrUrl: this.sessionsByPrUrl,
      setInitialized: (value) => {
        this.initialized = value;
      },
      getSelectedSessionId: () => this.selectedSessionId,
      setSelectedSessionId: (value) => {
        this.selectedSessionId = value;
      },
    });
  }

  disconnect(): void {
    for (const source of this.transcriptSources.values()) source.close();
    this.transcriptSources.clear();
    this.transcriptRefCounts.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connectionStatus = 'disconnected';
    this.initialized = false;
    this.reconnectDelay = 1000;
  }

  async sendPromptResponse(
    connectionId: string,
    requestId: string,
    value: unknown
  ): Promise<boolean> {
    try {
      await sendSessionPromptResponse({
        connectionId,
        requestId,
        value,
      });
      return true;
    } catch {
      return false;
    }
  }

  async sendUserInput(connectionId: string, content: string): Promise<boolean> {
    try {
      await sendSessionUserInput({
        connectionId,
        content,
      });
      return true;
    } catch {
      return false;
    }
  }

  async terminateExecutor(
    connectionId: string,
    executorId: string
  ): Promise<SessionExecutorTerminationResult> {
    try {
      return await terminateExecutorRemote({ connectionId, executorId });
    } catch (error) {
      return {
        executorId,
        status: 'request_failed',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async endExecutor(
    connectionId: string,
    executorId: string
  ): Promise<SessionExecutorTerminationResult> {
    try {
      return await endExecutorRemote({ connectionId, executorId });
    } catch (error) {
      return {
        executorId,
        status: 'request_failed',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async endSession(connectionId: string): Promise<boolean> {
    try {
      await endSessionRemote({ connectionId });
      return true;
    } catch {
      return false;
    }
  }

  async forceEndSession(connectionId: string): Promise<boolean> {
    try {
      await forceEndSessionRemote({ connectionId });
      return true;
    } catch {
      return false;
    }
  }

  async renameSession(connectionId: string, title: string | null): Promise<boolean> {
    try {
      await renameSessionRemote({ connectionId, title });
      return true;
    } catch {
      return false;
    }
  }

  async dismissSession(connectionId: string): Promise<boolean> {
    try {
      await dismissSession({ connectionId });
      this.unreadNotifications.delete(connectionId);
      return true;
    } catch {
      return false;
    }
  }

  async dismissInactiveSessions(): Promise<boolean> {
    try {
      await dismissInactiveSessions();
      return true;
    } catch {
      return false;
    }
  }
}

const [getSessionManagerContext, setSessionManagerContext] = createContext<SessionManager>();

export function setSessionManager(): SessionManager {
  return setSessionManagerContext(new SessionManager());
}

export function useSessionManager(): SessionManager {
  return getSessionManagerContext();
}
