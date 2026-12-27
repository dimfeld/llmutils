import { resolve } from '$app/paths';
import type {
  ActivePrompt,
  SessionClientEvent,
  SessionClientEventMap,
  SessionClientEventName,
  SessionMessageEvent,
} from '#lib/types/session.js';
import {
  showBrowserNotification,
  closeNotification,
  closeAllNotifications,
  getActiveNotificationTags,
  type ShowNotificationOptions,
} from '#lib/utils/browser_notifications.js';
import { formatStructuredMessage } from '#lib/utils/message_formatting.js';
import type { SessionManager } from './session_state.svelte.js';

function toSessionClientEvent<TEventName extends SessionClientEventName>(
  eventName: TEventName,
  payload: SessionClientEventMap[TEventName]
): SessionClientEvent {
  return { eventName, payload } as SessionClientEvent;
}

function notificationTag(connectionId: string): string {
  return `session:${connectionId}`;
}

const NOTIFICATION_TAG_PREFIX = 'session:';

function buildSessionTitle(
  sessionManager: SessionManager,
  connectionId: string,
  prefix: string
): string {
  const session = sessionManager.sessions.get(connectionId);
  if (session?.sessionInfo.planTitle) {
    return `${prefix}: ${session.sessionInfo.planTitle}`;
  }
  return prefix;
}

function buildPromptBody(prompt: ActivePrompt): string {
  const config = prompt.promptConfig;
  return config.header || config.question || config.message;
}

function extractMessageText(event: SessionMessageEvent): string | null {
  const body = event.message.body;
  if (body.type === 'text') {
    return body.text;
  }
  if (body.type === 'structured') {
    const formatted = formatStructuredMessage(body.message);
    if (formatted?.type === 'text' || formatted?.type === 'monospaced') {
      return formatted.text;
    }
  }
  return null;
}

function sessionUrl(projectId: number | null, connectionId: string): string {
  return resolve(`projects/${projectId ?? 'all'}/sessions/${encodeURIComponent(connectionId)}`);
}

/** The sessions that a browser notification told the user about, by kind. */
const alertedSessions = new Set<string>();

/**
 * Whether the user got a session notification for this session, one time for each notification.
 * An agent report about the same event then needs no second alert.
 */
export function takeSessionAlert(connectionId: string, kind: 'prompt' | 'end'): boolean {
  return alertedSessions.delete(`${kind}:${connectionId}`);
}

function showSessionAlert(
  connectionId: string,
  kind: 'prompt' | 'end',
  options: Omit<ShowNotificationOptions, 'tag'>
): void {
  if (showBrowserNotification({ ...options, tag: notificationTag(connectionId) })) {
    alertedSessions.add(`${kind}:${connectionId}`);
  }
}

export function initSessionNotifications(
  sessionManager: SessionManager,
  navigate: (url: string) => void,
  /** True when an agent report replaces the turn end notification of this chat. */
  isReportedByAgent: (projectChatId: string) => boolean = () => false
): () => void {
  /** Track seen notification message IDs to avoid re-notifying on replayed messages. */
  const seenMessageIds = new Set<string>();

  const unsubscribe = sessionManager.onEvent((eventName, parsed) => {
    const event = toSessionClientEvent(eventName, parsed);

    switch (event.eventName) {
      case 'session:list': {
        // Reconcile: close browser notifications for sessions that no longer need attention.
        const activeConnectionIds = new Set(event.payload.sessions.map((s) => s.connectionId));
        // Record all existing message IDs so we don't re-notify on reconnect
        for (const session of event.payload.sessions) {
          for (const msg of session.messages) {
            if (msg.triggersNotification) {
              seenMessageIds.add(msg.id);
            }
          }
        }
        for (const tag of getActiveNotificationTags()) {
          if (!tag.startsWith(NOTIFICATION_TAG_PREFIX)) continue;
          const connectionId = tag.slice(NOTIFICATION_TAG_PREFIX.length);
          if (!activeConnectionIds.has(connectionId)) {
            // Session no longer exists
            closeNotification(tag);
            continue;
          }
          const session = event.payload.sessions.find((s) => s.connectionId === connectionId);
          if (session && session.activePrompts.length === 0) {
            // Session exists but prompt was cleared while disconnected
            closeNotification(tag);
          } else if (session && session.activePrompts.length > 0 && !document.hasFocus()) {
            // Refresh notification to reflect current oldest prompt
            showSessionAlert(connectionId, 'prompt', {
              title: buildSessionTitle(sessionManager, connectionId, 'Prompt'),
              body: buildPromptBody(session.activePrompts[0]),
              onClick: () => {
                window.focus();
                navigate(sessionUrl(session.projectId ?? null, connectionId));
              },
            });
          }
        }
        break;
      }
      case 'session:prompt': {
        if (document.hasFocus() || !sessionManager.initialized) break;
        const session = sessionManager.sessions.get(event.payload.connectionId);
        // Always show the oldest (first) prompt since that's what the UI renders
        const oldestPrompt = session?.activePrompts[0] ?? event.payload.prompt;
        showSessionAlert(event.payload.connectionId, 'prompt', {
          title: buildSessionTitle(sessionManager, event.payload.connectionId, 'Prompt'),
          body: buildPromptBody(oldestPrompt),
          onClick: () => {
            window.focus();
            navigate(sessionUrl(session?.projectId ?? null, event.payload.connectionId));
          },
        });
        break;
      }
      case 'session:message': {
        if (document.hasFocus() || !sessionManager.initialized) break;
        if (!event.payload.message.triggersNotification) break;
        // Skip already-seen messages (e.g. from reconciliation/replay)
        if (seenMessageIds.has(event.payload.message.id)) break;
        seenMessageIds.add(event.payload.message.id);
        const text = extractMessageText(event.payload);
        if (!text) break;
        const session = sessionManager.sessions.get(event.payload.connectionId);
        const chatId = session?.sessionInfo.projectChatId;
        const { body } = event.payload.message;
        // A failed turn has no report, so it keeps its notification.
        const succeeded =
          body.type === 'structured' &&
          body.message.type === 'agent_session_end' &&
          body.message.success;
        if (chatId && succeeded && isReportedByAgent(chatId)) break;
        showSessionAlert(event.payload.connectionId, 'end', {
          title: buildSessionTitle(sessionManager, event.payload.connectionId, 'Notification'),
          body: text,
          onClick: () => {
            window.focus();
            navigate(sessionUrl(session?.projectId ?? null, event.payload.connectionId));
          },
        });
        break;
      }
      case 'session:prompt-cleared': {
        const clearedSession = sessionManager.sessions.get(event.payload.connectionId);
        if (!clearedSession || clearedSession.activePrompts.length === 0) {
          closeNotification(notificationTag(event.payload.connectionId));
        } else if (!document.hasFocus()) {
          // Refresh notification to show the current oldest prompt
          const nextPrompt = clearedSession.activePrompts[0];
          showSessionAlert(event.payload.connectionId, 'prompt', {
            title: buildSessionTitle(sessionManager, event.payload.connectionId, 'Prompt'),
            body: buildPromptBody(nextPrompt),
            onClick: () => {
              window.focus();
              navigate(sessionUrl(clearedSession.projectId ?? null, event.payload.connectionId));
            },
          });
        }
        break;
      }
      case 'session:disconnect': {
        closeNotification(notificationTag(event.payload.session.connectionId));
        break;
      }
      case 'session:dismissed': {
        closeNotification(notificationTag(event.payload.connectionId));
        break;
      }
    }
  });

  return () => {
    unsubscribe();
    closeAllNotifications();
    alertedSessions.clear();
  };
}
