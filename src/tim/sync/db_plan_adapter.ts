import type { Database } from 'bun:sqlite';
import { removeAssignment } from '../db/assignment.js';
import {
  deletePlanStateInTransaction,
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
  writePlanStateInTransaction,
  type PlanDependencyRow,
  type PlanTagRow,
} from '../db/plan.js';
import { SQL_NOW_ISO_UTC } from '../db/sql_utils.js';
import type { ProjectRow } from './apply_types.js';
import {
  clonePlanWithBump,
  type ApplyOperationToAdapter,
  type ApplyOperationToPlan,
  type ApplyOperationToTask,
} from './operation_fold.js';
import { recordSyncTombstone } from './tombstones.js';
import type { SyncOperationEnvelope } from './types.js';

/**
 * Holds the plan state that one operation reads and changes. `flush()` writes the changed plans.
 * A plan is loaded with all of its columns, so columns that operations do not carry, for example
 * base_commit and base_change_id, keep their values.
 */
export class DbPlanAdapter implements ApplyOperationToAdapter {
  private readonly plans = new Map<string, ApplyOperationToPlan | null>();
  private readonly tasks = new Map<string, ApplyOperationToTask[]>();
  private readonly dependencies = new Map<string, PlanDependencyRow[]>();
  private readonly tags = new Map<string, PlanTagRow[]>();
  private readonly touchedPlans = new Set<string>();
  private maxResolvedPlanId = 0;

  constructor(
    private readonly db: Database,
    readonly project: ProjectRow,
    private readonly envelope: SyncOperationEnvelope
  ) {}

  getPlan(planUuid: string): ApplyOperationToPlan | null {
    this.ensureLoaded(planUuid);
    const plan = this.plans.get(planUuid) ?? null;
    return plan ? { ...plan } : null;
  }

  getTaskByUuid(taskUuid: string): ApplyOperationToTask | null {
    for (const tasks of this.tasks.values()) {
      const task = tasks.find((item) => item.uuid === taskUuid);
      if (task) {
        return { ...task };
      }
    }
    return (
      (this.db
        .prepare('SELECT * FROM plan_task WHERE uuid = ?')
        .get(taskUuid) as ApplyOperationToTask | null) ?? null
    );
  }

  setPlan(plan: ApplyOperationToPlan): void {
    this.plans.set(plan.uuid, { ...plan });
    this.touchedPlans.add(plan.uuid);
  }

  deletePlan(planUuid: string): void {
    this.plans.set(planUuid, null);
    this.tasks.set(planUuid, []);
    this.dependencies.set(planUuid, []);
    this.tags.set(planUuid, []);
    this.touchedPlans.add(planUuid);
  }

  getTasks(planUuid: string): ApplyOperationToTask[] {
    this.ensureLoaded(planUuid);
    return (this.tasks.get(planUuid) ?? []).map((task) => ({ ...task }));
  }

  setTasks(planUuid: string, tasks: ApplyOperationToTask[]): void {
    this.tasks.set(
      planUuid,
      tasks.map((task) => ({ ...task }))
    );
    this.touchedPlans.add(planUuid);
  }

  getDependencies(planUuid: string): PlanDependencyRow[] {
    this.ensureLoaded(planUuid);
    return (this.dependencies.get(planUuid) ?? []).map((dependency) => ({ ...dependency }));
  }

  setDependencies(planUuid: string, dependencies: PlanDependencyRow[]): void {
    this.dependencies.set(
      planUuid,
      dependencies.map((dependency) => ({ ...dependency }))
    );
    this.touchedPlans.add(planUuid);
  }

  getTags(planUuid: string): PlanTagRow[] {
    this.ensureLoaded(planUuid);
    return (this.tags.get(planUuid) ?? []).map((tag) => ({ ...tag }));
  }

  setTags(planUuid: string, tags: PlanTagRow[]): void {
    this.tags.set(
      planUuid,
      tags.map((tag) => ({ ...tag }))
    );
    this.touchedPlans.add(planUuid);
  }

  resolveLocalPlanId(planUuid: string | null | undefined): number | null {
    if (!planUuid) {
      return null;
    }
    return this.getPlan(planUuid)?.plan_id ?? null;
  }

  resolvePlanCreateNumericPlanId(requestedPlanId: number | undefined): number {
    const planId = resolvePlanCreateNumericPlanId(this.db, this.project.id, requestedPlanId);
    this.maxResolvedPlanId = Math.max(this.maxResolvedPlanId, planId);
    return planId;
  }

  onPlanDeleted(planUuid: string): void {
    const plan = this.plans.get(planUuid);
    const revision = plan ? plan.revision + 1 : 1;
    recordSyncTombstone(this.db, {
      entityType: 'plan',
      entityKey: `plan:${planUuid}`,
      projectUuid: this.envelope.projectUuid,
      deletionOperationUuid: this.envelope.operationUuid,
      deletedRevision: revision,
      originNodeId: this.envelope.originNodeId,
    });
    for (const task of this.getTasks(planUuid)) {
      if (!task.uuid) {
        continue;
      }
      recordSyncTombstone(this.db, {
        entityType: 'task',
        entityKey: `task:${task.uuid}`,
        projectUuid: this.envelope.projectUuid,
        deletionOperationUuid: this.envelope.operationUuid,
        deletedRevision: task.revision + 1,
        originNodeId: this.envelope.originNodeId,
      });
    }
    // Remove the references that other plans have to this plan.
    const owners = this.db
      .prepare(
        `
          SELECT plan_uuid FROM plan_dependency WHERE depends_on_uuid = ?1
          UNION
          SELECT uuid FROM plan WHERE parent_uuid = ?1 OR base_plan_uuid = ?1
        `
      )
      .all(planUuid) as Array<{ plan_uuid: string }>;
    for (const { plan_uuid: ownerUuid } of owners) {
      const owner = ownerUuid === planUuid ? null : this.getPlan(ownerUuid);
      if (!owner) {
        continue;
      }
      this.setDependencies(
        ownerUuid,
        this.getDependencies(ownerUuid).filter(
          (dependency) => dependency.depends_on_uuid !== planUuid
        )
      );
      this.setPlan(
        clonePlanWithBump(owner, {
          parent_uuid: owner.parent_uuid === planUuid ? null : owner.parent_uuid,
          base_plan_uuid: owner.base_plan_uuid === planUuid ? null : owner.base_plan_uuid,
        })
      );
    }
    removeAssignment(this.db, this.project.id, planUuid);
  }

  onTaskDeleted(taskUuid: string, revision: number): void {
    recordSyncTombstone(this.db, {
      entityType: 'task',
      entityKey: `task:${taskUuid}`,
      projectUuid: this.envelope.projectUuid,
      deletionOperationUuid: this.envelope.operationUuid,
      deletedRevision: revision + 1,
      originNodeId: this.envelope.originNodeId,
    });
  }

  flush(): void {
    for (const planUuid of this.touchedPlans) {
      const plan = this.plans.get(planUuid) ?? null;
      if (!plan) {
        deletePlanStateInTransaction(this.db, planUuid);
        continue;
      }
      writePlanStateInTransaction(this.db, {
        plan,
        tasks: this.getTasks(planUuid),
        dependencyUuids: this.getDependencies(planUuid).map((row) => row.depends_on_uuid),
        tags: this.getTags(planUuid).map((row) => row.tag),
      });
      this.db
        .prepare('DELETE FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
        .run('plan', `plan:${planUuid}`);
    }
    if (this.maxResolvedPlanId > 0) {
      setProjectHighestPlanId(this.db, this.project.id, this.maxResolvedPlanId);
    }
  }

  private ensureLoaded(planUuid: string): void {
    if (this.plans.has(planUuid)) {
      return;
    }
    this.plans.set(planUuid, getPlanByUuid(this.db, planUuid));
    this.tasks.set(planUuid, getPlanTasksByUuid(this.db, planUuid));
    this.dependencies.set(planUuid, getPlanDependenciesByUuid(this.db, planUuid));
    this.tags.set(planUuid, getPlanTagsByUuid(this.db, planUuid));
  }
}

function nextFreePlanId(db: Database, projectId: number): number {
  // Use max(highest_plan_id, MAX(plan_id)) + 1 so we never reuse an ID already
  // reserved by `reserveNextPlanId` (which bumps highest_plan_id ahead of any
  // actual plan row insert). MAX(plan_id) is still folded in to defend against
  // backfills/imports that bypass the project counter.
  const row = db
    .prepare(
      `SELECT
         max(
           COALESCE((SELECT MAX(plan_id) FROM plan WHERE project_id = ?), 0),
           COALESCE((SELECT highest_plan_id FROM project WHERE id = ?), 0)
         ) + 1 AS next_id`
    )
    .get(projectId, projectId) as { next_id: number };
  return row.next_id;
}

/**
 * Keep the ID that the creator requested. Creators reserve their IDs with
 * `reserveNextPlanId()`, so `highest_plan_id` is usually already at or above this ID and is
 * not a sign of a collision. Only an ID that a different plan has gets a new number.
 */
function resolvePlanCreateNumericPlanId(
  db: Database,
  projectId: number,
  requestedPlanId: number | undefined
): number {
  if (requestedPlanId === undefined) {
    return nextFreePlanId(db, projectId);
  }
  const conflictingPlan = db
    .prepare('SELECT uuid FROM plan WHERE project_id = ? AND plan_id = ? LIMIT 1')
    .get(projectId, requestedPlanId);
  return conflictingPlan ? nextFreePlanId(db, projectId) : requestedPlanId;
}

function setProjectHighestPlanId(db: Database, projectId: number, planId: number): void {
  db.prepare(
    `UPDATE project SET highest_plan_id = max(highest_plan_id, ?), updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
  ).run(planId, projectId);
}
