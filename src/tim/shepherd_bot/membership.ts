import type { Database } from 'bun:sqlite';

import {
  getPrShepherd,
  setPrShepherdBotEnabled,
  type PrShepherdSource,
} from '../db/pr_shepherd.js';
import type { PrStatusDetail } from '../db/pr_status.js';
import { insertShepherdBotTrigger, isShepherdBotRunning } from '../db/shepherd_bot.js';
import { findOpenStackForPr, getStackPathToPr } from './stack.js';
import { computeShepherdBotSnapshotForPr, getProjectIdForPrStatus } from './triggers.js';

export interface AddStackPathToShepherdBotOptions {
  /**
   * `auto` is for adds that the user did not ask for. They never add back a PR that the user
   * removed from the shepherd list, and PRs that they add to the list get the `auto` source.
   */
  source?: PrShepherdSource;
}

/**
 * Add the PRs from the root of the stack up to and including `prNumber` to the bot.
 * Returns the PR numbers that were added.
 */
export function addStackPathToShepherdBot(
  db: Database,
  detail: PrStatusDetail,
  now: Date = new Date(),
  options: AddStackPathToShepherdBotOptions = {}
): number[] {
  const stack = findOpenStackForPr(db, detail.status);
  const path = stack.length > 0 ? getStackPathToPr(stack, detail.status.pr_number) : [];
  const targets = path.length > 0 ? path : [detail];

  const added: number[] = [];
  for (const pr of targets) {
    const shepherd = getPrShepherd(db, pr.status.id);
    if (shepherd && shepherd.removed_at === null && shepherd.bot_enabled_at !== null) {
      continue;
    }
    const source = options.source ?? 'manual';
    if (source === 'auto' && shepherd && shepherd.removed_at !== null) {
      continue;
    }
    setPrShepherdBotEnabled(
      db,
      pr.status.id,
      true,
      computeShepherdBotSnapshotForPr(db, pr.status.pr_url),
      source
    );
    added.push(pr.status.pr_number);
  }

  const projectId = getProjectIdForPrStatus(db, detail.status);
  if (added.length > 0 && projectId !== null && isShepherdBotRunning(db, projectId)) {
    insertShepherdBotTrigger(db, {
      projectId,
      kind: 'prs_added',
      details: { prNumbers: added },
      dueAt: now,
    });
  }
  return added;
}

/** Remove every PR in the PR's open stack from the bot. Returns the PR numbers removed. */
export function removeStackFromShepherdBot(db: Database, detail: PrStatusDetail): number[] {
  const stack = findOpenStackForPr(db, detail.status);
  const targets = stack.length > 0 ? stack.map((entry) => entry.pr) : [detail];
  const removed: number[] = [];
  for (const pr of targets) {
    if (getPrShepherd(db, pr.status.id)?.bot_enabled_at != null) {
      setPrShepherdBotEnabled(db, pr.status.id, false);
      removed.push(pr.status.pr_number);
    }
  }
  return removed;
}
