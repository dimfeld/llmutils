import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { isPrApproved } from '$common/github/review_requests.js';
import { loadProofConfiguredForProject } from '$lib/server/plans_browser.js';
import { loadListProofStatus } from '$lib/server/proof_currency.js';
import { withRequiredCheckRollupStates } from '$lib/server/required_check_rollup.js';
import type { EpicProofReason, EpicReadyForProof } from '$lib/utils/epic_proof.js';
import { countUnresolvedReviewThreads, summarizeCheckRollup } from '$lib/utils/pr_shepherd.js';
import { getPrStatusForPlan, type PrStatusDetail } from '$tim/db/pr_status.js';
import { listProjects } from '$tim/db/project.js';
import { readLatestProofRun } from '$tim/db/proof_run.js';
import type { PlanSchema } from '$tim/planSchema.js';
import { loadCachedProofSummary } from '$tim/proof/display.js';
import { buildEpicProofScope, type EpicProofScope } from '$tim/proof/epic_scope.js';
import { loadProofScopePlans } from '$tim/proof/epic_tips.js';

/** An epic in these statuses gets no final proof run. */
const CLOSED_EPIC_STATUSES = new Set(['done', 'cancelled', 'deferred']);

interface ChildPrs {
  /** The linked PRs, without the PRs that were closed and not merged. */
  prs: PrStatusDetail[];
  /** tim has the state of each PR in the plan. */
  complete: boolean;
}

function loadChildPrs(db: Database, plan: PlanSchema): ChildPrs {
  const explicitUrls = [
    ...new Set((plan.pullRequest ?? []).flatMap((url) => tryCanonicalizePrUrl(url) ?? [])),
  ];
  const linked = getPrStatusForPlan(db, plan.uuid!, explicitUrls, { includeReviewThreads: true });
  const linkedUrls = new Set(linked.map(({ status }) => status.pr_url));
  return {
    prs: linked.filter(({ status }) => status.state !== 'closed'),
    complete: explicitUrls.every((url) => linkedUrls.has(url)),
  };
}

/**
 * True when the author finished the review of a child plan. The status can stay `needs_review`
 * when a PR became ready without a review request, so PRs that are not drafts are also sufficient.
 */
function isChildReviewed(plan: PlanSchema, { prs, complete }: ChildPrs): boolean {
  if (plan.status === 'reviewed' || plan.status === 'done') {
    return true;
  }
  return (
    plan.status === 'needs_review' &&
    complete &&
    prs.length > 0 &&
    prs.every(({ status }) => status.state === 'merged' || status.draft === 0)
  );
}

function isChildMerged(plan: PlanSchema, { prs }: ChildPrs): boolean {
  return prs.length > 0
    ? prs.every(({ status }) => status.state === 'merged')
    : plan.status === 'done';
}

/** The child plans with their PRs when all of them are implemented and reviewed, else null. */
function loadReviewedChildren(
  db: Database,
  scope: EpicProofScope
): { plan: PlanSchema; childPrs: ChildPrs }[] | null {
  const hasUnfinished = scope.leftOut.some(
    ({ plan }) => plan.status !== 'cancelled' && plan.status !== 'deferred'
  );
  if (hasUnfinished) {
    return null;
  }
  const children: { plan: PlanSchema; childPrs: ChildPrs }[] = [];
  for (const plan of scope.plans) {
    const childPrs = loadChildPrs(db, plan);
    if (!isChildReviewed(plan, childPrs)) {
      return null;
    }
    children.push({ plan, childPrs });
  }
  return children;
}

/** Why the epic needs a proof run. Null when it has a good result for the current code. */
async function getProofReason(
  db: Database,
  epicUuid: string,
  timeoutMs?: number
): Promise<EpicProofReason | null> {
  const read = readLatestProofRun(db, epicUuid);
  // A result without a scope is from before the epic had implemented child plans.
  if (!read || !('run' in read) || !read.run.result.scope) {
    return 'no_result';
  }
  const summary =
    (await loadListProofStatus(db, { planUuid: epicUuid }, timeoutMs)) ??
    loadCachedProofSummary(db, epicUuid, null);
  if (summary?.currency?.state === 'stale') {
    return 'stale';
  }
  return summary?.overall === 'failed' || summary?.overall === 'not_verified'
    ? summary.overall
    : null;
}

function buildHints(db: Database, prs: PrStatusDetail[]): EpicReadyForProof['hints'] {
  // Two child plans can have the same PR.
  const openPrs = withRequiredCheckRollupStates(db, [
    ...new Map(
      prs.filter(({ status }) => status.state === 'open').map((pr) => [pr.status.id, pr])
    ).values(),
  ]);
  return {
    unresolvedThreads: openPrs.reduce((sum, pr) => sum + countUnresolvedReviewThreads(pr), 0),
    failingPrs: openPrs.filter(
      ({ status }) => summarizeCheckRollup(status.check_rollup_state) === 'failing'
    ).length,
    unapprovedPrs: openPrs.filter((pr) => !isPrApproved(pr)).length,
  };
}

/** True when an epic above the plan is in `epicIds`. */
function hasAncestorIn(
  plan: PlanSchema,
  byId: ReadonlyMap<number, PlanSchema>,
  epicIds: ReadonlySet<number>
): boolean {
  const seen = new Set([plan.id]);
  for (let id = plan.parent; id && !seen.has(id); id = byId.get(id)?.parent) {
    if (epicIds.has(id)) return true;
    seen.add(id);
  }
  return false;
}

async function listProjectEpicsReadyForProof(
  db: Database,
  projectId: number,
  timeoutMs?: number
): Promise<EpicReadyForProof[]> {
  const plans = loadProofScopePlans(db, projectId);
  const reviewedEpics = plans.flatMap((epic) => {
    if (!epic.epic || CLOSED_EPIC_STATUSES.has(epic.status)) {
      return [];
    }
    try {
      const scope = buildEpicProofScope(epic, plans);
      const children = scope && loadReviewedChildren(db, scope);
      return children ? [{ epic, children }] : [];
    } catch (err) {
      // The child plans depend on each other in a cycle, so a proof run is not possible.
      console.warn(`[proof] Could not check if epic ${epic.id} is ready: ${err as Error}`);
      return [];
    }
  });

  if (reviewedEpics.length === 0 || !(await loadProofConfiguredForProject(db, projectId))) {
    return [];
  }

  // The proof run of an epic also covers the epics below it.
  const byId = new Map(plans.map((plan) => [plan.id, plan]));
  const reviewedIds = new Set(reviewedEpics.map(({ epic }) => epic.id));
  const outermost = reviewedEpics.filter(({ epic }) => !hasAncestorIn(epic, byId, reviewedIds));

  const ready = await Promise.all(
    outermost.map(async ({ epic, children }): Promise<EpicReadyForProof | null> => {
      const reason = await getProofReason(db, epic.uuid!, timeoutMs);
      return (
        reason && {
          planUuid: epic.uuid!,
          planId: epic.id,
          title: epic.title ?? null,
          projectId,
          reason,
          planCount: children.length,
          merged: children.every(({ plan, childPrs }) => isChildMerged(plan, childPrs)),
          hints: buildHints(
            db,
            children.flatMap(({ childPrs }) => childPrs.prs)
          ),
        }
      );
    })
  );
  return ready.filter((epic) => epic !== null);
}

/**
 * The epics that are ready for the final proof run and need one: all child plans are implemented
 * and reviewed, and the epic has no good proof result for the current code. Epics that are not
 * merged come first, because a fix session is still possible for them.
 */
export async function listEpicsReadyForProof(
  db: Database,
  projectId: number | 'all',
  options: { timeoutMs?: number } = {}
): Promise<EpicReadyForProof[]> {
  const projectIds = projectId === 'all' ? listProjects(db).map(({ id }) => id) : [projectId];
  const epics = await Promise.all(
    projectIds.map((id) => listProjectEpicsReadyForProof(db, id, options.timeoutMs))
  );
  return epics
    .flat()
    .toSorted((a, b) => Number(a.merged) - Number(b.merged) || b.planId - a.planId);
}
