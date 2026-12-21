import * as path from 'path';

import type { PlanSchema } from './planSchema.js';
import { findPlanFileOnDisk } from './plans/find_plan_file.js';
import { isPlanPlanned, isWorkComplete } from './plans/plan_state_utils.js';
import { isUnderEpic } from './utils/hierarchy.js';
import { normalizeTags } from './utils/tags.js';

const PRIORITY_ORDER: Record<string, number> = {
  urgent: 5,
  high: 4,
  medium: 3,
  low: 2,
  maybe: 1,
};

export const READY_PLAN_SORT_FIELDS = ['priority', 'id', 'title', 'created', 'updated'] as const;

export type ReadyPlanSortField = (typeof READY_PLAN_SORT_FIELDS)[number];

export interface ReadyPlanFilterOptions {
  pendingOnly?: boolean;
  priority?: PlanSchema['priority'];
  limit?: number;
  sortBy?: ReadyPlanSortField;
  reverse?: boolean;
  epicId?: number;
}

function getDependency<T>(plans: Map<number, T>, dependency: number | string): T | undefined {
  if (typeof dependency === 'number') {
    return plans.get(dependency);
  }

  if (typeof dependency === 'string' && /^\d+$/.test(dependency)) {
    return plans.get(Number.parseInt(dependency, 10));
  }

  return undefined;
}

/**
 * Determines if a plan is "ready" to be worked on.
 *
 * A plan is considered ready if:
 * 1. It has the correct status (pending, queued, or in_progress)
 * 2. All its dependencies are work-complete (for example 'done' or 'needs_review')
 *
 * IMPORTANT: Unlike findNextReadyDependency and dependency_traversal which are used for
 * hierarchical workflows and skip plans without tasks, this function is used by the
 * `tim ready` command and MCP list-ready-plans tool. These are designed to show ALL
 * plans that are ready to have work done on them, including stub plans that need tasks
 * generated via `tim generate` or the MCP create-plan flow.
 *
 * Plans without tasks ARE considered ready here because:
 * - They may be stub plans awaiting task generation
 * - They may be epic/organizational plans
 * - The user should see them as available to work on (generate tasks, add details, etc.)
 *
 * This is intentionally different from findNextReadyDependency which focuses on
 * finding the next plan with actionable implementation tasks.
 */
export function isReadyPlan<T extends PlanSchema>(
  plan: T,
  allPlans: Map<number, T>,
  pendingOnly: boolean
): boolean {
  const status = plan.status ?? 'pending';
  const statusMatch = pendingOnly
    ? status === 'pending' || status === 'queued'
    : status === 'pending' || status === 'queued' || status === 'in_progress';

  if (!statusMatch) {
    return false;
  }

  // INTENTIONAL: We DO allow plans without tasks to be considered ready.
  // This differs from findNextReadyDependency's behavior. See function comment above.

  if (!plan.dependencies || plan.dependencies.length === 0) {
    return true;
  }

  return plan.dependencies.every((dependency) => {
    const dependencyPlan = getDependency(allPlans, dependency);
    return dependencyPlan != null && isWorkComplete(dependencyPlan);
  });
}

function comparePriority(a: PlanSchema, b: PlanSchema): number {
  const aPriority = a.priority ? (PRIORITY_ORDER[a.priority] ?? 0) : 0;
  const bPriority = b.priority ? (PRIORITY_ORDER[b.priority] ?? 0) : 0;
  return aPriority - bPriority;
}

function comparePlans<T extends PlanSchema>(
  a: T,
  b: T,
  sortBy: ReadyPlanSortField,
  reverse: boolean
): number {
  let comparison = 0;

  switch (sortBy) {
    case 'title': {
      const aValue = (a.title || a.goal || '').toLowerCase();
      const bValue = (b.title || b.goal || '').toLowerCase();
      comparison = aValue.localeCompare(bValue);
      break;
    }
    case 'id': {
      comparison = a.id - b.id;
      break;
    }
    case 'created': {
      const aValue = a.createdAt ?? '';
      const bValue = b.createdAt ?? '';
      comparison = aValue.localeCompare(bValue);
      if (comparison === 0) {
        comparison = a.id - b.id;
      }
      break;
    }
    case 'updated': {
      const aValue = a.updatedAt ?? '';
      const bValue = b.updatedAt ?? '';
      comparison = aValue.localeCompare(bValue);
      if (comparison === 0) {
        comparison = a.id - b.id;
      }
      break;
    }
    case 'priority':
    default: {
      const priorityComparison = comparePriority(b, a);
      if (priorityComparison !== 0) {
        comparison = priorityComparison;
      } else {
        comparison = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
        if (comparison === 0) {
          comparison = a.id - b.id;
        }
      }
      break;
    }
  }

  const sortMultiplier = reverse ? -1 : 1;

  return comparison * sortMultiplier;
}

export function sortReadyPlans<T extends PlanSchema>(
  plans: T[],
  sortBy: ReadyPlanSortField = 'priority',
  reverse = false
): T[] {
  const candidates = [...plans];
  candidates.sort((a, b) => comparePlans(a, b, sortBy, reverse));
  return candidates;
}

export function filterAndSortReadyPlans<T extends PlanSchema>(
  allPlans: Map<number, T>,
  options: ReadyPlanFilterOptions = {}
): T[] {
  const pendingOnly = options.pendingOnly ?? false;

  let candidates = Array.from(allPlans.values()).filter((plan) =>
    isReadyPlan(plan, allPlans, pendingOnly)
  );

  if (options.priority) {
    candidates = candidates.filter((plan) => plan.priority === options.priority);
  }

  if (options.epicId !== undefined) {
    const epicId = options.epicId;
    candidates = candidates.filter(
      (plan) => plan.id === epicId || isUnderEpic(plan, epicId, allPlans)
    );
  }

  const sortBy = options.sortBy ?? 'priority';
  const reverse = options.reverse ?? false;
  candidates = sortReadyPlans(candidates, sortBy, reverse);

  if (options.limit && options.limit > 0) {
    candidates = candidates.slice(0, options.limit);
  }

  return candidates;
}

export interface ReadyPlanJsonOptions {
  gitRoot?: string;
}

export function formatReadyPlansAsJson<T extends PlanSchema>(
  plans: T[],
  options: ReadyPlanJsonOptions = {}
): string {
  const { gitRoot } = options;
  const result = {
    count: plans.length,
    plans: plans.map((plan) => {
      const resolvedPath = gitRoot ? findPlanFileOnDisk(plan.id, gitRoot) : null;

      return {
        id: plan.id,
        title: plan.title || plan.goal || '',
        goal: plan.goal || '',
        priority: plan.priority,
        status: plan.status,
        taskCount: plan.tasks?.length ?? 0,
        completedTasks: plan.tasks?.filter((task) => task.done).length ?? 0,
        planned: isPlanPlanned(plan),
        needsGenerate: !isPlanPlanned(plan),
        dependencies: plan.dependencies ?? [],
        assignedTo: plan.assignedTo,
        filename: resolvedPath ? path.relative(gitRoot!, resolvedPath) : '',
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
        tags: normalizeTags(plan.tags),
      };
    }),
  };

  return JSON.stringify(result, null, 2);
}
