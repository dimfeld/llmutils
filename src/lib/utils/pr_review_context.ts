import { getContext, setContext } from 'svelte';

export const projectReviewContextKey = Symbol('project review links');

export function setBoardflowProjects(getIds: () => number[]): void {
  setContext(projectReviewContextKey, getIds);
}

export function useBoardflowProjects(): (projectId: string | number) => boolean {
  const getIds = getContext<(() => number[]) | undefined>(projectReviewContextKey);
  return (projectId: string | number): boolean => getIds?.().includes(Number(projectId)) ?? false;
}
