import type {
  DisplayMessage,
  SessionClientEvent,
  SessionData,
  SessionClientEventMap,
  SessionClientEventName,
  RateLimitState,
} from '#lib/types/session.js';

interface SessionMapLike {
  clear(): void;
  delete(key: string): boolean;
  get(key: string): SessionData | undefined;
  set(key: string, value: SessionData): Map<string, SessionData> | void;
}

interface SessionPlanMapLike {
  clear(): void;
  delete(key: string): boolean;
  get(key: string): SessionData[] | undefined;
  set(key: string, value: SessionData[]): Map<string, SessionData[]> | void;
}

export interface SessionStoreMutableState {
  sessions: SessionMapLike;
  sessionsByPlanUuid: SessionPlanMapLike;
  sessionsByPrUrl: SessionPlanMapLike;
  setInitialized(value: boolean): void;
  getSelectedSessionId(): string | null;
  setSelectedSessionId(value: string | null): void;
  setRateLimitState?(state: RateLimitState): void;
}

function syncSessionListIndex(
  index: SessionPlanMapLike,
  existing: SessionData | undefined,
  next: SessionData | undefined,
  getKey: (session: SessionData) => string | null | undefined
): void {
  const previousKey = existing ? (getKey(existing) ?? null) : null;
  const nextKey = next ? (getKey(next) ?? null) : null;

  if (previousKey && previousKey !== nextKey) {
    const previousSessions = index.get(previousKey);
    if (previousSessions) {
      const nextPreviousSessions = previousSessions.filter(
        (session) => session.connectionId !== existing?.connectionId
      );
      if (nextPreviousSessions.length === 0) {
        index.delete(previousKey);
      } else if (nextPreviousSessions.length !== previousSessions.length) {
        index.set(previousKey, nextPreviousSessions);
      }
    }
  }

  if (!nextKey || !next) {
    return;
  }

  const indexedSessions = index.get(nextKey);
  if (!indexedSessions) {
    index.set(nextKey, [next]);
    return;
  }

  const existingIndex = indexedSessions.findIndex(
    (session) => session.connectionId === next.connectionId
  );
  if (existingIndex === -1) {
    index.set(nextKey, [...indexedSessions, next]);
    return;
  }

  if (indexedSessions[existingIndex] !== next) {
    const updatedSessions = [...indexedSessions];
    updatedSessions[existingIndex] = next;
    index.set(nextKey, updatedSessions);
  }
}

/**
 * Message ids for each messages array, so that the duplicate check for an incoming
 * message does not scan the whole transcript. A replaced array gets a new set the
 * next time it is used.
 */
const messageIdsByArray = new WeakMap<DisplayMessage[], Set<string>>();

function getMessageIds(messages: DisplayMessage[]): Set<string> {
  let ids = messageIdsByArray.get(messages);
  if (!ids) {
    ids = new Set(messages.map((message) => message.id));
    messageIdsByArray.set(messages, ids);
  }
  return ids;
}

/** Maximum number of messages retained per session in the client-side store. */
export const MAX_CLIENT_MESSAGES = 5000;

/** Merge incoming session with existing, preserving local messages when server sends empty array. */
function mergeSessionPreservingMessages(
  existing: SessionData | undefined,
  incoming: SessionData
): SessionData {
  const normalizedIncoming = {
    ...incoming,
    processTree: incoming.processTree ?? existing?.processTree ?? [],
  };
  if (existing && incoming.messages.length === 0) {
    return { ...normalizedIncoming, messages: existing.messages };
  }
  return normalizedIncoming;
}

function syncSessionPlanIndex(
  state: SessionStoreMutableState,
  existing: SessionData | undefined,
  next: SessionData | undefined
): void {
  syncSessionListIndex(
    state.sessionsByPlanUuid,
    existing,
    next,
    (session) => session.sessionInfo.planUuid
  );
}

function syncSessionPrIndex(
  state: SessionStoreMutableState,
  existing: SessionData | undefined,
  next: SessionData | undefined
): void {
  syncSessionListIndex(
    state.sessionsByPrUrl,
    existing,
    next,
    (session) => session.sessionInfo.linkedPrUrl
  );
}

function setSession(
  state: SessionStoreMutableState,
  incoming: SessionData,
  existing = state.sessions.get(incoming.connectionId),
  preserveMessages = true
): void {
  state.sessions.set(
    incoming.connectionId,
    existing && preserveMessages ? mergeSessionPreservingMessages(existing, incoming) : incoming
  );
  syncSessionPlanIndex(state, existing, state.sessions.get(incoming.connectionId));
  syncSessionPrIndex(state, existing, state.sessions.get(incoming.connectionId));
}

export function parseSessionEventPayload<T>(data: string): T | null {
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
}

function toSessionClientEvent<TEventName extends SessionClientEventName>(
  eventName: TEventName,
  payload: SessionClientEventMap[TEventName]
): SessionClientEvent {
  return { eventName, payload } as SessionClientEvent;
}

export function applySessionEvent<TEventName extends SessionClientEventName>(
  eventName: TEventName,
  parsed: SessionClientEventMap[TEventName],
  state: SessionStoreMutableState
): void {
  const event = toSessionClientEvent(eventName, parsed);

  switch (event.eventName) {
    case 'session:list': {
      const previous = new Map<string, SessionData>();
      for (const session of event.payload.sessions) {
        const existing = state.sessions.get(session.connectionId);
        if (existing) previous.set(session.connectionId, existing);
      }
      state.sessions.clear();
      state.sessionsByPlanUuid.clear();
      state.sessionsByPrUrl.clear();
      for (const session of event.payload.sessions) {
        setSession(state, session, previous.get(session.connectionId));
      }
      break;
    }
    case 'session:sync-complete': {
      state.setInitialized(true);
      break;
    }
    case 'session:new': {
      setSession(state, event.payload.session);
      break;
    }
    case 'session:update': {
      setSession(state, event.payload.session);
      break;
    }
    case 'session:disconnect': {
      setSession(state, event.payload.session);
      break;
    }
    case 'session:message': {
      const session = state.sessions.get(event.payload.connectionId);
      if (!session) break;
      const ids = getMessageIds(session.messages);
      const { message } = event.payload;
      if (ids.has(message.id)) break;

      session.messages.push(message);
      ids.add(message.id);
      if (session.messages.length > MAX_CLIENT_MESSAGES) {
        // Trim in place so the id set stays attached to the same array.
        const removed = session.messages.splice(0, session.messages.length - MAX_CLIENT_MESSAGES);
        for (const removedMessage of removed) ids.delete(removedMessage.id);
      }
      // Re-set to trigger SvelteMap reactivity
      setSession(state, { ...session, lastMessageAt: message.timestamp });
      break;
    }
    case 'session:transcript': {
      const existing = state.sessions.get(event.payload.session.connectionId);
      if (existing) {
        setSession(
          state,
          { ...existing, messages: event.payload.session.messages },
          existing,
          false
        );
      }
      break;
    }
    case 'session:activity': {
      const session = state.sessions.get(event.payload.connectionId);
      if (session) setSession(state, { ...session, lastMessageAt: event.payload.timestamp });
      break;
    }
    case 'session:plan-content': {
      const session = state.sessions.get(event.payload.connectionId);
      if (session) {
        setSession(state, {
          ...session,
          planContent: event.payload.planContent,
          planTasks: event.payload.planTasks,
        });
      }
      break;
    }
    case 'session:process-tree': {
      const session = state.sessions.get(event.payload.connectionId);
      if (session) {
        setSession(state, {
          ...session,
          processTree: event.payload.processTree.map((process) => ({ ...process })),
        });
      }
      break;
    }
    case 'session:prompt': {
      const session = state.sessions.get(event.payload.connectionId);
      if (session) {
        setSession(state, {
          ...session,
          activePrompts: [...session.activePrompts, event.payload.prompt],
        });
      }
      break;
    }
    case 'session:prompt-cleared': {
      const session = state.sessions.get(event.payload.connectionId);
      if (session) {
        setSession(state, {
          ...session,
          activePrompts: session.activePrompts.filter(
            (prompt) => prompt.requestId !== event.payload.requestId
          ),
        });
      }
      break;
    }
    case 'session:dismissed': {
      const existing = state.sessions.get(event.payload.connectionId);
      if (existing) {
        syncSessionPlanIndex(state, existing, undefined);
        syncSessionPrIndex(state, existing, undefined);
      }
      state.sessions.delete(event.payload.connectionId);
      if (state.getSelectedSessionId() === event.payload.connectionId) {
        state.setSelectedSessionId(null);
      }
      break;
    }
    case 'pr:updated': {
      break;
    }
    case 'boardflow:prep-finished':
    case 'host:updated':
    case 'managed:updated':
    case 'agent-conversation:updated':
    case 'inbox:updated': {
      break;
    }
    case 'rate-limit:updated': {
      state.setRateLimitState?.(event.payload.state);
      break;
    }
  }
}
