import type { HeadlessSessionInfo } from '$lib/types/session.js';

type SessionWindowTitleInfo = Pick<
  HeadlessSessionInfo,
  | 'command'
  | 'planId'
  | 'planTitle'
  | 'linkedPlanId'
  | 'linkedPlanTitle'
  | 'linkedPrNumber'
  | 'linkedPrTitle'
  | 'projectChatId'
  | 'customTitle'
>;

/**
 * Label for a chat that the web interface started for a project, or null for other sessions.
 * Most of these chats run on trunk. One that runs on the branch of a pull request always gets a
 * custom title when it starts, so it does not show this label.
 */
export function projectChatLabel(
  sessionInfo: Pick<HeadlessSessionInfo, 'projectChatId'>
): string | null {
  return sessionInfo.projectChatId ? 'Trunk Chat' : null;
}

/**
 * Primary name of a session: the user-assigned title, then the trunk chat label, then the
 * command.
 */
export function sessionDisplayName(
  sessionInfo: Pick<HeadlessSessionInfo, 'command' | 'customTitle' | 'projectChatId'>
): string {
  return sessionInfo.customTitle || projectChatLabel(sessionInfo) || sessionInfo.command;
}

/** Format the title used by a floating session window and its minimized button. */
export function formatSessionWindowTitle(sessionInfo: SessionWindowTitleInfo): string {
  if (sessionInfo.customTitle) return sessionInfo.customTitle;
  const planId = sessionInfo.planId ?? sessionInfo.linkedPlanId;
  const planTitle = sessionInfo.planTitle ?? sessionInfo.linkedPlanTitle;
  const plan =
    planId != null || planTitle
      ? [planId != null ? `#${planId}` : null, planTitle].filter(Boolean).join(': ')
      : null;
  const pr =
    sessionInfo.linkedPrNumber != null || sessionInfo.linkedPrTitle
      ? [
          sessionInfo.linkedPrNumber != null ? `PR #${sessionInfo.linkedPrNumber}` : 'PR',
          sessionInfo.linkedPrTitle,
        ]
          .filter(Boolean)
          .join(': ')
      : null;

  return (
    [plan, pr].filter(Boolean).join(' · ') ||
    (projectChatLabel(sessionInfo) ?? sessionInfo.command) ||
    'Session'
  );
}
