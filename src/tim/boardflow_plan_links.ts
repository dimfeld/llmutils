/**
 * Boardflow issue links for plans in a plan tree.
 *
 * When `tim generate` splits a Boardflow-linked plan into child plans, the children do not
 * get Boardflow issues of their own. Progress is still tracked on the parent's issue:
 * - The PR of a plan that is linked to the issue itself closes the issue.
 * - The PR of a descendant plan is related to the issue of its nearest linked ancestor.
 * - The PR of the final descendant closes that issue. A descendant is final when all of the
 *   other leaf plans under the linked ancestor are finished or already have a PR. So the last
 *   PR that is created closes the issue.
 */

import { parseBoardflowUrl } from '../common/boardflow/identifiers.js';
import type { PlanSchema } from './planSchema.js';

export type BoardflowPrRelation = 'closing' | 'related';

export interface BoardflowPlanIssue {
  /** The issue key, such as `BF-12`. */
  identifier: string;
  /** The issue URL that the plan stores. */
  url: string;
}

export interface BoardflowAncestorIssue extends BoardflowPlanIssue {
  /** The ID of the ancestor plan that is linked to the issue. */
  planId: number;
}

export interface BoardflowPrLink extends BoardflowPlanIssue {
  relation: BoardflowPrRelation;
  /** `plan`: the plan links to the issue itself. `ancestor`: a parent plan does. */
  source: 'plan' | 'ancestor';
}

/**
 * Statuses of a sibling plan that do not stop the current plan from being final. A plan that
 * is done or waits for review has delivered its work. Cancelled and deferred plans are not
 * part of the issue any more.
 */
const SETTLED_STATUSES: ReadonlySet<string> = new Set([
  'needs_review',
  'review_deferred',
  'reviewed',
  'done',
  'cancelled',
  'deferred',
]);

/** The Boardflow issues (not threads) that the plan links to directly. */
export function getBoardflowPlanIssues(plan: Pick<PlanSchema, 'issue'>): BoardflowPlanIssue[] {
  const issues: BoardflowPlanIssue[] = [];
  for (const url of plan.issue ?? []) {
    const parsed = parseBoardflowUrl(url);
    if (parsed && !parsed.identifier.startsWith('t_')) {
      issues.push({ identifier: parsed.identifier.toUpperCase(), url });
    }
  }
  return issues;
}

/** The Boardflow issue of the nearest ancestor that has one, or null. */
export function findBoardflowAncestorIssue(
  plan: Pick<PlanSchema, 'parent'>,
  plansById: ReadonlyMap<number, PlanSchema>
): BoardflowAncestorIssue | null {
  const visited = new Set<number>();
  let parentId = plan.parent;
  while (typeof parentId === 'number' && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = plansById.get(parentId);
    if (!parent) {
      return null;
    }
    const [issue] = getBoardflowPlanIssues(parent);
    if (issue) {
      return { ...issue, planId: parentId };
    }
    parentId = parent.parent;
  }
  return null;
}

/** The plans under `rootId` that have no children of their own. */
function leafDescendants(rootId: number, plansById: ReadonlyMap<number, PlanSchema>): PlanSchema[] {
  const childrenByParent = new Map<number, PlanSchema[]>();
  for (const plan of plansById.values()) {
    if (typeof plan.parent === 'number' && typeof plan.id === 'number') {
      const list = childrenByParent.get(plan.parent) ?? [];
      list.push(plan);
      childrenByParent.set(plan.parent, list);
    }
  }
  const leaves: PlanSchema[] = [];
  const visited = new Set<number>([rootId]);
  const stack = [...(childrenByParent.get(rootId) ?? [])];
  while (stack.length > 0) {
    const plan = stack.pop()!;
    if (visited.has(plan.id!)) continue;
    visited.add(plan.id!);
    const children = childrenByParent.get(plan.id!) ?? [];
    if (children.length === 0) {
      leaves.push(plan);
    } else {
      stack.push(...children);
    }
  }
  return leaves;
}

/** True when the plan has delivered its work, or will not deliver any. */
export function isSettledForBoardflowIssue(
  plan: Pick<PlanSchema, 'status' | 'pullRequest'>
): boolean {
  return SETTLED_STATUSES.has(plan.status ?? 'pending') || (plan.pullRequest?.length ?? 0) > 0;
}

/**
 * True when the plan is the final plan under the linked ancestor: every other leaf plan
 * under the ancestor is settled.
 */
export function isFinalPlanForBoardflowIssue(
  plan: Pick<PlanSchema, 'id'>,
  ancestorPlanId: number,
  plansById: ReadonlyMap<number, PlanSchema>
): boolean {
  return leafDescendants(ancestorPlanId, plansById)
    .filter((leaf) => leaf.id !== plan.id)
    .every(isSettledForBoardflowIssue);
}

/** The Boardflow issues that the PR of this plan must link to, and how. */
export function resolveBoardflowPrLinks(
  plan: Pick<PlanSchema, 'id' | 'parent' | 'issue'>,
  plansById: ReadonlyMap<number, PlanSchema>
): BoardflowPrLink[] {
  const links: BoardflowPrLink[] = getBoardflowPlanIssues(plan).map((issue) => ({
    ...issue,
    relation: 'closing',
    source: 'plan',
  }));
  const ancestor = findBoardflowAncestorIssue(plan, plansById);
  if (ancestor && !links.some((link) => link.identifier === ancestor.identifier)) {
    const final =
      typeof plan.id === 'number' && isFinalPlanForBoardflowIssue(plan, ancestor.planId, plansById);
    links.push({
      identifier: ancestor.identifier,
      url: ancestor.url,
      relation: final ? 'closing' : 'related',
      source: 'ancestor',
    });
  }
  return links;
}

/**
 * Keep only one closing PR for an ancestor's issue. When another PR (not one of this plan's
 * PRs) already closes the issue and is not closed, the link of this PR becomes related. This
 * covers a PR update of an earlier sibling after the final sibling's PR exists.
 */
export function applyExistingClosingPullRequests(
  link: BoardflowPrLink,
  existing: ReadonlyArray<{ url: string; state: string; relation: string }>,
  ownPrUrls: readonly string[]
): BoardflowPrLink {
  if (link.source !== 'ancestor' || link.relation !== 'closing') {
    return link;
  }
  const own = new Set(ownPrUrls.map((url) => url.toLowerCase()));
  const otherClosing = existing.some(
    (pr) => pr.relation === 'closing' && pr.state !== 'closed' && !own.has(pr.url.toLowerCase())
  );
  return otherClosing ? { ...link, relation: 'related' } : link;
}
