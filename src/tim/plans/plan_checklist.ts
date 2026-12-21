import { parsePlanScenarios } from '../proof/acceptance_scenarios.js';
import type { PlanSchema } from '../planSchema.js';

export interface PlanChecklistItem {
  title: string;
  description?: string;
}

export interface AcceptanceChecklistItem {
  id: string;
  title: string;
}

type PlanChecklistSource = Pick<PlanSchema, 'details' | 'tasks'>;

export function getOpenFollowUpItems(plan: Pick<PlanSchema, 'tasks'>): PlanChecklistItem[] {
  return (plan.tasks ?? [])
    .filter((task) => !task.done)
    .map((task) => ({
      title: task.title,
      ...(task.description ? { description: task.description } : {}),
    }));
}

export function getAcceptanceChecklist(
  plan: Pick<PlanSchema, 'details'>
): AcceptanceChecklistItem[] {
  return parsePlanScenarios(plan.details ?? '').map(({ id, title }) => ({ id, title }));
}

export function formatPlanChecklistForPrompt(plan: PlanChecklistSource): string[] {
  const lines: string[] = [];
  const scenarios = getAcceptanceChecklist(plan);
  const openFollowUpItems = getOpenFollowUpItems(plan);

  if (scenarios.length > 0) {
    lines.push(
      '**Acceptance Scenarios:**',
      ...scenarios.map(({ id, title }) => `- ${id}: ${title}`),
      'The full text of each scenario is in the plan details. The changes must satisfy each scenario.'
    );
  }

  if (openFollowUpItems.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('**Open Follow-up Items:**');
    for (const item of openFollowUpItems) {
      lines.push(`- ${item.title}`);
      if (item.description) {
        lines.push(...item.description.split(/\r?\n/).map((line) => `  ${line}`));
      }
    }
  }

  return lines;
}
