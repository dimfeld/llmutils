import type { Database } from 'bun:sqlite';

import { getPlanByPlanId } from '$tim/db/plan.js';

import { planHref } from './object_hrefs.js';

/** The links of the plan numbers of one project. A number with no plan is not in the result. */
export function resolvePlanHrefs(
  db: Database,
  projectId: number,
  planNumbers: number[]
): Record<number, string> {
  return Object.fromEntries(
    planNumbers.flatMap((planNumber) => {
      const plan = getPlanByPlanId(db, projectId, planNumber);
      return plan ? [[planNumber, planHref(projectId, plan.uuid)!]] : [];
    })
  );
}
