import type { SessionStatus } from '#lib/types/session.js';

/**
 * True for sessions that may still run: active sessions, and sessions whose remote host is
 * offline. Use this for "is a plan running" checks. Controls need `status === 'active'`.
 */
export function isSessionRunning(status: SessionStatus): boolean {
  return status === 'active' || status === 'host_offline';
}

/** True for sessions that the user can dismiss: ended sessions and notifications. */
export function isSessionDismissable(status: SessionStatus): boolean {
  return !isSessionRunning(status);
}
