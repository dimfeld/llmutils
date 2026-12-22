import type { Database } from 'bun:sqlite';

import { fetchPullRequestBody, updatePullRequestBody } from '../../common/github/pull_requests.js';
import { log, warn } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import type { PrStatusRow } from '../db/pr_status.js';
import { setPrBody } from '../db/pr_status_content.js';
import { getLatestProofRun } from '../db/proof_run.js';
import { refreshProofState } from '../results/proof_state.js';
import type { PlanSchema } from '../planSchema.js';
import { loadProofDisplay } from './display.js';
import { removeProofBlocks, setProofBlocks } from './pr_body.js';
import { findPlanPrStack } from './push_target.js';

async function editPrBody(
  db: Database,
  pr: PrStatusRow,
  edit: (body: string) => string
): Promise<void> {
  try {
    const body = await fetchPullRequestBody(pr.owner, pr.repo, pr.pr_number);
    const nextBody = edit(body);
    if (nextBody === body) {
      return;
    }
    await updatePullRequestBody(pr.owner, pr.repo, pr.pr_number, nextBody);
    setPrBody(db, pr.id, nextBody);
    log(`Updated the proof result in the description of ${pr.pr_url}`);
  } catch (err) {
    warn(`Could not update the proof result in the description of ${pr.pr_url}: ${err as Error}`);
  }
}

/**
 * Makes the PR body of a plan agree with its newest proof result and the valid manual checks. In a split stack, only the top PR
 * shows the result, because only it has the complete plan. Does nothing without a stored result or
 * an open linked PR. An error is only a warning.
 */
export async function updateProofResultInPr(
  plan: Pick<PlanSchema, 'uuid' | 'branch' | 'pullRequest'>
): Promise<void> {
  try {
    const db = getDatabase();
    if (plan.uuid) await refreshProofState(plan.uuid);
    const run = plan.uuid ? getLatestProofRun(db, plan.uuid) : null;
    const stack = run ? findPlanPrStack(db, plan) : undefined;
    if (!run || !stack || !plan.uuid) {
      return;
    }
    // The manual checks of the user count, when they are valid for the head of the top PR.
    const display = await loadProofDisplay(db, { planUuid: plan.uuid, prUrl: stack.tip.pr_url });
    const result = display?.result ?? run.result;
    await editPrBody(db, stack.tip, (body) => setProofBlocks(body, result));
    for (const pr of stack.lower) {
      await editPrBody(db, pr, removeProofBlocks);
    }
  } catch (err) {
    warn(`Could not update the proof result in the PR description: ${err as Error}`);
  }
}
