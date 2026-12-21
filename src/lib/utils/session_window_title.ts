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
  | 'chatKind'
  | 'customTitle'
>;

/**
 * Label for a chat that the web interface started, or null for other sessions.
 * Most of these chats run on trunk. One that runs on the branch of a pull request always gets a
 * custom title when it starts, so it does not show this label. A chat in a plain directory is
 * "Chat". Sessions from older versions have no `chatKind`; they are trunk chats.
 */
export function projectChatLabel(
  sessionInfo: Pick<HeadlessSessionInfo, 'projectChatId' | 'chatKind'>
): string | null {
  if (!sessionInfo.projectChatId) return null;
  return sessionInfo.chatKind === 'directory' ? 'Chat' : 'Trunk Chat';
}

/**
 * Primary name of a session: the user-assigned title, then the trunk chat label, then the
 * command.
 */
export function sessionDisplayName(
  sessionInfo: Pick<HeadlessSessionInfo, 'command' | 'customTitle' | 'projectChatId' | 'chatKind'>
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
