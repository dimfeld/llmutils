import type { SessionClientEventName } from '$lib/types/session.js';

const PR_FIX_ITEM_COMMANDS: readonly string[] = ['pr-fix', 'pr-decide'];

/** True when a session that records PR fix items starts or ends. */
export function isPrFixSessionChange(eventName: SessionClientEventName, event: unknown): boolean {
  if (eventName !== 'session:new' && eventName !== 'session:disconnect') {
    return false;
  }
  const { session } = event as { session?: { sessionInfo?: { command?: string } } };
  return PR_FIX_ITEM_COMMANDS.includes(session?.sessionInfo?.command ?? '');
}
