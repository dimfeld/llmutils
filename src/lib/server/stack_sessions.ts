import type { Database } from 'bun:sqlite';

import type { PrStatusRow } from '$tim/db/pr_status.js';
import { SHEPHERD_BOT_FIX_COMMANDS } from '$tim/shepherd_bot/fix_commands.js';
import { findOpenStackForPr } from '$tim/shepherd_bot/stack.js';

import { isPrLaunching } from './launch_lock.js';
import type { SessionManager } from './session_manager.js';

type StackSessionManager = Pick<SessionManager, 'hasActiveSessionForPr'>;

/** The PR URLs of the open stack that contains the PR, or only the PR when it is not open. */
export function stackUrlsForPr(
  db: Database,
  status: Pick<PrStatusRow, 'owner' | 'repo' | 'pr_number' | 'pr_url'>
): string[] {
  const stack = findOpenStackForPr(db, status);
  return stack.length > 0 ? stack.map((entry) => entry.pr.status.pr_url) : [status.pr_url];
}

export interface StackActivity {
  /** True while a fix session runs or starts for one of the PRs. */
  busy: boolean;
  /** The connection ID of the session. Not set while the session starts. */
  connectionId?: string;
}

/**
 * Only one fix session can run in a stack at the same time. Fixes on different levels of one
 * stack at the same time would make the branches diverge.
 */
export function getStackActivity(
  urls: readonly string[],
  sessionManager: StackSessionManager | null,
  /** Finds also the plan launches on managed machines. */
  db?: Database
): StackActivity {
  for (const url of urls) {
    const session = sessionManager?.hasActiveSessionForPr(url, [...SHEPHERD_BOT_FIX_COMMANDS]);
    if (session?.active) {
      return { busy: true, connectionId: session.connectionId };
    }
  }
  return { busy: urls.some((url) => isPrLaunching(url, db)) };
}

export function isStackBusy(
  urls: readonly string[],
  sessionManager: StackSessionManager | null,
  db?: Database
): boolean {
  return getStackActivity(urls, sessionManager, db).busy;
}
