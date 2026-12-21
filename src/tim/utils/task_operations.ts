import type { PlanSchema } from '../planSchema.js';

export type Task = NonNullable<PlanSchema['tasks']>[number];

/**
 * Find the index of the first task whose title contains the provided search string.
 * Matching is case-insensitive and uses substring search.
 */
export function findTaskByTitle(tasks: Task[], title: string): number {
  const query = title.trim().toLowerCase();
  if (!query) {
    return -1;
  }

  return tasks.findIndex((task) => task.title.trim().toLowerCase().includes(query));
}
