import type { Database } from 'bun:sqlite';
import type * as z from 'zod/v4';

import type { TimConfig } from '$tim/configSchema.js';
import type { AgentScope } from '$tim/db/agent_scope.js';
import {
  getPlanByPlanId,
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlansByParentUuid,
  getPlansByProject,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
  type PlanRow,
} from '$tim/db/plan.js';
import { getProjectById, listProjects, type Project } from '$tim/db/project.js';
import {
  SESSION_TOOL_LIMITS,
  type createPlanArgumentsSchema,
  type getPlanArgumentsSchema,
  type listReadyPlansArgumentsSchema,
  type searchPlansArgumentsSchema,
  type updatePlanArgumentsSchema,
} from '$tim/executors/shared/session_management_tools.js';
import { isPlanPlanned } from '$tim/plans/plan_state_utils.js';
import { loadProjectPlans } from '$tim/plans_db.js';
import { filterAndSortReadyPlans } from '$tim/ready_plans.js';
import { writePlanDelete } from '$tim/sync/write_router.js';

import type { ApprovalAction } from './agent_approvals.js';
import { createPlanFromWeb, updatePlanMetadataFromWeb } from './plan_metadata.js';
import {
  findProjectReference,
  listAvailableProjects,
  projectLabel,
  resolveProjectReference,
} from './session_tool_targets.js';

/**
 * The plan tools of the agents. The overseer uses the plans of all projects, and a project agent
 * only the plans of its project. A plan outside the scope is the same as a plan that does not exist.
 */
export class AgentPlanTools {
  constructor(
    private readonly db: Database,
    private readonly scope: AgentScope
  ) {}

  search(args: z.infer<typeof searchPlansArgumentsSchema>): string {
    const query = args.query?.toLowerCase() ?? '';
    const matches = this.selectProjects(args.project).flatMap((project) =>
      getPlansByProject(this.db, project.id)
        .filter(
          (plan) =>
            (!args.status || plan.status === args.status) &&
            [plan.title, plan.goal, plan.details].some((text) =>
              (text ?? '').toLowerCase().includes(query)
            )
        )
        .map((plan) => ({ project, plan }))
    );
    matches.sort((a, b) => b.plan.updated_at.localeCompare(a.plan.updated_at));
    return formatList(
      matches.map(({ project, plan }) => formatPlanLine(project, plan)),
      'No plan matches.'
    );
  }

  listReady(args: z.infer<typeof listReadyPlansArgumentsSchema>): string {
    const lines = this.selectProjects(args.project).flatMap((project) => {
      const { plans } = loadProjectPlans(this.db, project.id);
      return filterAndSortReadyPlans(plans).map((plan) => {
        const row = getPlanByUuid(this.db, plan.uuid!)!;
        const guide = isPlanPlanned(plan) ? '' : ', needs a guide';
        return `${formatPlanLine(project, row)}${guide}`;
      });
    });
    return formatList(lines, 'No plan is ready.');
  }

  get(args: z.infer<typeof getPlanArgumentsSchema>): string {
    const plan = this.resolvePlan(args.plan, args.project);
    const project = getProjectById(this.db, plan.project_id)!;
    const describe = (uuid: string | null): string => {
      const other = uuid ? getPlanByUuid(this.db, uuid) : null;
      return other
        ? `#${other.plan_id} ${other.title ?? ''} [${other.status}] (UUID: ${other.uuid})`
        : 'none';
    };
    const list = (uuids: string[]): string[] =>
      uuids.length === 0 ? ['none'] : uuids.map((uuid) => `- ${describe(uuid)}`);
    const tasks = getPlanTasksByUuid(this.db, plan.uuid);
    return [
      `Plan #${plan.plan_id}: ${plan.title ?? ''}`,
      `Project: ${projectLabel(project)} (ID: ${project.id})`,
      `UUID: ${plan.uuid}`,
      `Revision: ${plan.revision}`,
      `Updated: ${plan.updated_at}`,
      `Status: ${plan.status}`,
      `Priority: ${plan.priority ?? 'none'}`,
      `Epic: ${plan.epic ? 'yes' : 'no'}`,
      `Simple: ${plan.simple ? 'yes' : 'no'}`,
      `Has a guide: ${plan.plan_generated_at || tasks.length > 0 ? 'yes' : 'no'}`,
      `Tags: ${
        getPlanTagsByUuid(this.db, plan.uuid)
          .map((row) => row.tag)
          .join(', ') || 'none'
      }`,
      `Parent: ${describe(plan.parent_uuid)}`,
      `Base plan: ${describe(plan.base_plan_uuid)}`,
      'Dependencies:',
      ...list(getPlanDependenciesByUuid(this.db, plan.uuid).map((row) => row.depends_on_uuid)),
      'Child plans:',
      ...list(getPlansByParentUuid(this.db, plan.project_id, plan.uuid).map((row) => row.uuid)),
      'Tasks:',
      ...(tasks.length === 0
        ? ['none']
        : tasks.map((task) => `- [${task.done ? 'x' : ' '}] ${task.title}\n  ${task.description}`)),
      '',
      'Goal:',
      plan.goal || 'none',
      '',
      'Note:',
      plan.note || 'none',
      '',
      'Details:',
      plan.details || 'none',
    ].join('\n');
  }

  async create(args: z.infer<typeof createPlanArgumentsSchema>): Promise<string> {
    const project = this.requireProject(args.project);
    const { project: _project, parent, dependencies, ...fields } = args;
    const { planUuid } = await createPlanFromWeb(this.db, {
      ...fields,
      projectId: project.id,
      parentUuid: parent === undefined ? undefined : this.resolveInProject(project, parent).uuid,
      dependencyUuids: dependencies?.map((ref) => this.resolveInProject(project, ref).uuid),
    });
    const plan = getPlanByUuid(this.db, planUuid)!;
    return `The plan was created.\n${formatPlanLine(project, plan)}\n  Revision: ${plan.revision}`;
  }

  async update(args: z.infer<typeof updatePlanArgumentsSchema>): Promise<string> {
    const {
      plan: reference,
      project: projectReference,
      revision,
      parent,
      dependencies,
      ...fields
    } = args;
    const plan = this.resolvePlan(reference, projectReference);
    const project = getProjectById(this.db, plan.project_id)!;
    await updatePlanMetadataFromWeb(this.db, {
      ...fields,
      projectId: project.id,
      planUuid: plan.uuid,
      baseRevision: revision,
      parentUuid:
        parent === undefined || parent === null
          ? parent
          : this.resolveInProject(project, parent).uuid,
      dependencyUuids: dependencies?.map((ref) => this.resolveInProject(project, ref).uuid),
    });
    const updated = getPlanByUuid(this.db, plan.uuid)!;
    return `The plan was updated.\n${formatPlanLine(project, updated)}\n  Revision: ${updated.revision}`;
  }

  /** The plan of a UUID or number, in the scope of the agent. */
  resolvePlan(reference: string | number, projectReference?: string): PlanRow {
    const project =
      this.scope.kind === 'project' || projectReference
        ? this.requireProject(projectReference)
        : null;
    if (project) return this.resolveInProject(project, reference);

    const number = planNumber(reference);
    if (number === null) {
      const plan = getPlanByUuid(this.db, String(reference));
      if (!plan) throw new Error(`Plan ${reference} not found.`);
      return plan;
    }
    const matches = listProjects(this.db).flatMap((candidate) => {
      const plan = getPlanByPlanId(this.db, candidate.id, number);
      return plan ? [{ project: candidate, plan }] : [];
    });
    if (matches.length === 0) throw new Error(`Plan ${number} not found.`);
    if (matches.length > 1) {
      throw new Error(
        [
          `Plan number ${number} is in more than one project. Give \`project\` or the UUID:`,
          ...matches.map((match) => formatPlanLine(match.project, match.plan)),
        ].join('\n')
      );
    }
    return matches[0].plan;
  }

  private resolveInProject(project: Project, reference: string | number): PlanRow {
    const number = planNumber(reference);
    const plan =
      number === null
        ? getPlanByUuid(this.db, String(reference))
        : getPlanByPlanId(this.db, project.id, number);
    if (plan?.project_id !== project.id) {
      throw new Error(`Plan ${reference} not found in project ${projectLabel(project)}.`);
    }
    return plan;
  }

  /** The named project. A project agent has only its own project, also without a name. */
  private requireProject(reference: string | undefined): Project {
    if (this.scope.kind === 'all') {
      if (!reference) throw new Error('Give `project`.');
      return resolveProjectReference(this.db, reference);
    }
    const own = getProjectById(this.db, this.scope.projectId)!;
    // The error does not name other projects.
    if (reference && findProjectReference(this.db, reference)?.id !== own.id) {
      throw new Error(
        `This session can only use the plans of its own project: ${projectLabel(own)}.`
      );
    }
    return own;
  }

  /** The projects of a search: the named one, or each project in the scope. */
  private selectProjects(reference: string | undefined): Project[] {
    return this.scope.kind === 'all' && !reference
      ? listAvailableProjects(this.db)
      : [this.requireProject(reference)];
  }
}

function planNumber(reference: string | number): number | null {
  const match = /^#?(\d+)$/.exec(String(reference));
  return match ? Number(match[1]) : null;
}

function formatPlanLine(project: Project, plan: PlanRow): string {
  return `- #${plan.plan_id} ${plan.title ?? ''} [${plan.status}, ${plan.priority ?? 'no priority'}] project: ${projectLabel(project)}, UUID: ${plan.uuid}`;
}

function formatList(lines: string[], empty: string): string {
  if (lines.length === 0) return empty;
  const shown = lines.slice(0, SESSION_TOOL_LIMITS.listedPlans);
  const header =
    shown.length < lines.length
      ? `The list is cut. It shows ${shown.length} of ${lines.length} plans:`
      : `${lines.length} ${lines.length === 1 ? 'plan' : 'plans'}:`;
  return [header, ...shown].join('\n');
}

/** The payload of the operation `delete_plan`. */
export interface PlanDeletion {
  planUuid: string;
}

/** The action of the operation `delete_plan`. */
export function createPlanDeleteAction(
  db: Database,
  config: TimConfig
): ApprovalAction<PlanDeletion> {
  const requirePlan = (uuid: string): { plan: PlanRow; project: Project } => {
    const plan = getPlanByUuid(db, uuid);
    if (!plan) throw new Error('The plan does not exist any more.');
    return { plan, project: getProjectById(db, plan.project_id)! };
  };
  return {
    resolve: async ({ planUuid }) => {
      const { plan, project } = requirePlan(planUuid);
      return [
        {
          projectId: project.id,
          title: `#${plan.plan_id} ${plan.title ?? ''}`,
          details: [
            { label: 'Project', value: projectLabel(project) },
            { label: 'Status', value: plan.status },
            { label: 'UUID', value: plan.uuid },
            { label: 'Revision', value: String(plan.revision) },
          ],
        },
      ];
    },
    execute: async ({ planUuid }) => {
      const { plan, project } = requirePlan(planUuid);
      await writePlanDelete(db, config, project.uuid, {
        planUuid,
        baseRevision: plan.revision,
      });
      return {
        success: true,
        text: `Plan #${plan.plan_id} of project ${projectLabel(project)} was deleted.`,
      };
    },
  };
}
