import type { PlanPickerOption } from '#lib/server/plan_picker_queries.js';

export function formatPlanPickerOption(option: PlanPickerOption): string {
  if (option.planId == null) {
    return `Unresolved plan: ${option.title ?? option.uuid}`;
  }

  return `#${option.planId}: ${option.title ?? 'Untitled'}`;
}
