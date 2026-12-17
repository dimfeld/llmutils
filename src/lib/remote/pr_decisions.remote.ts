import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import { spawnPrDecideProcess } from '$lib/server/plan_actions.js';
import {
  getPrFixItemGroups,
  listStackDecisions,
  type PrFixItemGroups,
  type StackDecisionsSummary,
} from '$lib/server/pr_decisions.js';
import { launchPrTimCommand, type PrTimCommandLaunchResult } from '$lib/server/pr_tim_launch.js';
import { getSessionManager } from '$lib/server/session_context.js';
import { getStackActivity, stackUrlsForPr } from '$lib/server/stack_sessions.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';
import { countDecisions, loadDecisionPath } from '$tim/shepherd_bot/decisions.js';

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
  }),
  async ({ projectId, prNumber }): Promise<PrTimCommandLaunchResult> => {
    const { db } = await getServerContext();
    const status = getPrStatusByProjectAndNumber(db, projectId, prNumber)?.status;
    if (!status) {
      error(404, 'PR not found');
    }
    if (status.state !== 'open') {
      error(400, 'PR is not open');
    }
    if (countDecisions(loadDecisionPath(db, { ...status, prNumber })) === 0) {
      error(400, 'The PR and the PRs below it have no open decisions');
    }

    const activity = getStackActivity(stackUrlsForPr(db, status), getSessionManager());
    if (activity.busy) {
      return { status: 'already_running', connectionId: activity.connectionId };
    }
    return launchPrTimCommand('pr-decide', projectId, prNumber, spawnPrDecideProcess);
  }
);
