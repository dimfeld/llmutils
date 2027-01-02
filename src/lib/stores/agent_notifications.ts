import type { AgentUnreadReport, AgentUnreadState } from '#lib/types/agent_conversation.js';
import { isAgentSubtabView } from '#lib/utils/agent_list.js';
import { closeNotification, showBrowserNotification } from '#lib/utils/browser_notifications.js';
import { agentUnread } from './agent_unread.svelte.js';
import { takeSessionAlert } from './session_notifications.js';
import type { SessionManager } from './session_state.svelte.js';

/** Set to `off` when the user turns the agent alerts off in this browser. */
const ALERT_SETTING_KEY = 'tim:agent-alerts';

export function agentAlertsEnabled(): boolean {
  return globalThis.localStorage?.getItem(ALERT_SETTING_KEY) !== 'off';
}

export function setAgentAlertsEnabled(enabled: boolean): void {
  if (enabled) globalThis.localStorage?.removeItem(ALERT_SETTING_KEY);
  else globalThis.localStorage?.setItem(ALERT_SETTING_KEY, 'off');
}

let reportingChatIds: ReadonlySet<string> = new Set();

/** Whether the alert of a report replaces the turn end notification of this agent process. */
export function isTurnReportedByAgent(projectChatId: string): boolean {
  return agentAlertsEnabled() && reportingChatIds.has(projectChatId);
}

function reportTag(report: AgentUnreadReport): string {
  return `agent:${report.conversationId}:${report.seq}`;
}

/** The session already gave a notification about the event of this report. */
function hasSessionAlert({ trigger }: AgentUnreadReport): boolean {
  const connectionId = trigger?.sessionHref?.split('/').at(-1);
  if (!connectionId) return false;
  return takeSessionAlert(
    decodeURIComponent(connectionId),
    trigger!.kind === 'needs_input' ? 'prompt' : 'end'
  );
}

function isViewing(report: AgentUnreadReport): boolean {
  if (!document.hasFocus()) return false;
  return (
    `${location.pathname}${location.search}` === report.href ||
    isAgentSubtabView(location.pathname, location.search, report)
  );
}

/**
 * Keeps the unread agent reports current, and shows one browser notification for each new report.
 * The reports of the first load give no notification.
 */
export function initAgentNotifications(
  sessionManager: SessionManager,
  load: () => Promise<AgentUnreadState>,
  navigate: (url: string) => void
): () => void {
  const seen = new Set<string>();
  const shown = new Set<string>();
  let isFirstLoad = true;
  let requested = 0;
  let applied = 0;
  let stopped = false;

  async function refresh(): Promise<void> {
    const request = ++requested;
    let state: AgentUnreadState;
    try {
      state = await load();
    } catch (err) {
      // Keep the last value. The next event tries again.
      console.warn('Failed to load the unread agent reports:', err);
      return;
    }
    // A slow answer must not replace a newer one.
    if (stopped || request < applied) return;
    applied = request;
    agentUnread.reports = state.reports;
    reportingChatIds = new Set(state.reportingChatIds);

    const unread = new Set(state.reports.map(reportTag));
    for (const tag of shown) {
      if (!unread.has(tag)) {
        closeNotification(tag);
        shown.delete(tag);
      }
    }
    for (const report of state.reports) {
      const tag = reportTag(report);
      if (seen.has(tag)) continue;
      seen.add(tag);
      if (isFirstLoad || hasSessionAlert(report) || !agentAlertsEnabled() || isViewing(report)) {
        continue;
      }
      const notification = showBrowserNotification({
        title: report.agentName,
        body: report.preview,
        tag,
        onClick: () => {
          window.focus();
          navigate(report.href);
        },
      });
      if (notification) shown.add(tag);
    }
    isFirstLoad = false;
  }

  const unsubscribe = sessionManager.onEvent((eventName) => {
    // `session:list` arrives after each connection, so nothing is missed during a disconnect.
    if (eventName === 'agent-conversation:updated' || eventName === 'session:list') void refresh();
  });
  void refresh();

  return () => {
    stopped = true;
    unsubscribe();
    for (const tag of shown) closeNotification(tag);
    agentUnread.reports = [];
    reportingChatIds = new Set();
  };
}
