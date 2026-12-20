import type { SyncOperationPayload } from './types.js';

type SyncOperationType = SyncOperationPayload['type'];
type BaseRevisionTargetKind = 'plan' | 'task' | 'source_plan' | null;

const BASE_REVISION_TARGETS = {
  'plan.create': null,
  'plan.set_scalar': 'plan',
  'plan.patch_text': 'plan',
  'plan.add_task': null,
  'plan.update_task_text': 'task',
  'plan.mark_task_done': null,
  'plan.remove_task': 'task',
  'plan.add_dependency': null,
  'plan.remove_dependency': null,
  'plan.add_tag': null,
  'plan.remove_tag': null,
  'plan.add_list_item': null,
  'plan.remove_list_item': null,
  'plan.delete': 'plan',
  'plan.set_parent': 'plan',
  'plan.promote_task': 'source_plan',
  'plan_artifact.attach': null,
  'plan_artifact.soft_delete': null,
  'plan_artifact.restore': null,
  'plan_artifact.hard_delete': null,
  'project.upsert': null,
  'project.delete': null,
  'project_setting.set': null,
  'project_setting.delete': null,
} as const satisfies Record<SyncOperationType, BaseRevisionTargetKind>;

export function getBaseRevisionPlanUuid(payload: SyncOperationPayload): string | null {
  if (!('baseRevision' in payload) || typeof payload.baseRevision !== 'number') {
    return null;
  }
  switch (BASE_REVISION_TARGETS[payload.type]) {
    case 'source_plan':
      return payload.type === 'plan.promote_task' ? payload.sourcePlanUuid : null;
    case 'plan':
      return 'planUuid' in payload ? payload.planUuid : null;
    default:
      return null;
  }
}

export function getBaseRevisionTaskUuid(payload: SyncOperationPayload): string | null {
  if (
    BASE_REVISION_TARGETS[payload.type] === 'task' &&
    'taskUuid' in payload &&
    'baseRevision' in payload &&
    typeof payload.baseRevision === 'number'
  ) {
    return payload.taskUuid;
  }
  return null;
}
