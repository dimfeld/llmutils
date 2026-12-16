import { resolve } from '$app/paths';
import { toast } from 'svelte-sonner';

import type { BoardflowPreparationFinishedEvent } from '$lib/types/session.js';
import { showBrowserNotification } from '$lib/utils/browser_notifications.js';
import type { SessionManager } from './session_state.svelte.js';

/** The query parameter of the Inbox page that names the Boardflow thread to show. */
export const BOARDFLOW_INBOX_THREAD_PARAM = 'thread';

const TOAST_MS = 15_000;

export function boardflowInboxThreadUrl(projectId: number, threadId: number): string {
  return `${resolve(`/projects/${projectId}/inbox`)}?${BOARDFLOW_INBOX_THREAD_PARAM}=${threadId}`;
}

/**
 * Tell the user when the agent finished the preparation of a Boardflow inbox thread. The
 * notification opens the thread in the inbox. While the tim window has the focus, this is a
 * toast, otherwise a browser notification.
 */
export function initBoardflowNotifications(
  sessionManager: Pick<SessionManager, 'onEvent'>,
  navigate: (url: string) => void
): () => void {
  return sessionManager.onEvent((eventName, payload) => {
    if (eventName !== 'boardflow:prep-finished') return;
    const event = payload as BoardflowPreparationFinishedEvent;
    const title = event.failed
      ? `The draft reply failed: ${event.title}`
      : `Draft reply ready: ${event.title}`;
    const open = (): void => navigate(boardflowInboxThreadUrl(event.projectId, event.threadId));

    if (document.hasFocus()) {
      const show = event.failed ? toast.error : toast.success;
      show(title, { duration: TOAST_MS, action: { label: 'Show', onClick: open } });
      return;
    }
    showBrowserNotification({
      title,
      body: event.text ?? '',
      tag: `boardflow-inbox:${event.threadId}`,
      onClick: () => {
        window.focus();
        open();
      },
    });
  });
}
