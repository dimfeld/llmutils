import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import {
  getPrFixItemGroups,
  listStackDecisions,
  type PrFixItemGroups,
  type StackDecisionsSummary,
} from '#lib/server/pr_decisions.js';
import { launchPrAction, type PrTimCommandLaunchResult } from '#lib/server/pr_tim_launch.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { getStackActivity, stackUrlsForPr } from '#lib/server/stack_sessions.js';
import { PR_DECIDE_MESSAGE_MAX_LENGTH } from '#lib/utils/pr_decide_target.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';
import type { PrFixItemRef } from '$tim/launch/action_spec.js';
import {
  countDecisions,
  loadDecisionPath,
  type PrDecisionsEntry,
} from '$tim/shepherd_bot/decisions.js';

/** The open stacks of a project that have review items which need a decision of the user. */
export const getStackDecisions = query(
  z.object({ projectId: z.string().regex(/^(\d+|all)$/) }),
  async ({ projectId }): Promise<StackDecisionsSummary[]> => {
    const { db } = await getServerContext();
    return listStackDecisions(db, projectId === 'all' ? 'all' : Number(projectId));
  }
);

/** The review items of a PR that `tim pr fix` sessions recorded. Null when there are none. */
export const getPrFixItems = query(
  z.object({ prUrl: z.string().url() }),
  async ({ prUrl }): Promise<PrFixItemGroups | null> => {
    const { db } = await getServerContext();
    return getPrFixItemGroups(db, prUrl);
  }
);

/** Start a session in which the user decides the open items of a PR and of the PRs below it. */
export const startPrDecide = command(
  z.object({
    projectId: z.number().int().positive(),
    prNumber: z.number().int().positive(),
    /** Decisions or instructions of the user for the session. */
    message: z.string().trim().max(PR_DECIDE_MESSAGE_MAX_LENGTH).optional(),
    /** The items in the order of the dialog. The numbers in `message` refer to this order. */
    itemIds: z.array(z.number().int().positive()).max(1000).optional(),
    /** Omit for the host that the project policy selects. */
    hostId: z.string().min(1).optional(),
  }),
  async ({ projectId, prNumber, message, itemIds, hostId }): Promise<PrTimCommandLaunchResult> => {
    const { db } = await getServerContext();
    const status = getPrStatusByProjectAndNumber(db, projectId, prNumber)?.status;
    if (!status) {
      error(404, 'PR not found');
    }
    if (status.state !== 'open') {
      error(400, 'PR is not open');
    }
    const decisionPath = loadDecisionPath(db, { ...status, prNumber });
    if (countDecisions(decisionPath) === 0) {
      error(400, 'The PR and the PRs below it have no open decisions');
    }

    return launchPrAction({
      commandName: 'pr-decide',
      projectId,
      prNumber,
      hostId,
      busy: () => {
        const activity = getStackActivity(stackUrlsForPr(db, status), getSessionManager(), db);
        return activity.busy
          ? { status: 'already_running', connectionId: activity.connectionId }
          : null;
      },
      // The server host gets the database IDs. A runner host has other IDs, so it gets names.
      decideItemIds: message ? itemIds : undefined,
      action: () => ({
        type: 'decide',
        ...(message ? { message } : {}),
        ...(message && itemIds?.length ? { items: itemRefs(decisionPath, itemIds) } : {}),
      }),
    });
  }
);

/**
 * The names of the items, in the same order. An item that is not open gets a name that no item has,
 * so that the items after it keep their numbers.
 */
function itemRefs(
  decisionPath: readonly PrDecisionsEntry[],
  itemIds: readonly number[]
): PrFixItemRef[] {
  const items = new Map(
    decisionPath.flatMap(({ decisions }) => decisions.map(({ item }) => [item.id, item]))
  );
  return itemIds.map((id) => {
    const item = items.get(id);
    const prNumber = item && parseInt(item.pr_url.slice(item.pr_url.lastIndexOf('/') + 1), 10);
    return item && prNumber
      ? { prNumber, sourceKey: item.source_key, itemNumber: item.item_number }
      : { prNumber: 1, sourceKey: `not-open:${id}`, itemNumber: 0 };
  });
}
