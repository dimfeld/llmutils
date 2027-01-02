import { isHttpError } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import type { ManagedMachineProvider } from '$tim/configSchema.js';
import type { ApprovalTarget } from '$tim/db/agent_approval.js';
import { getHost } from '$tim/db/host.js';
import type { ManagedPlanAction } from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

import type { ApprovalAction } from './agent_approvals.js';
import {
  dispatchAgentLaunch,
  findAgentLaunch,
  planTitle,
  type AgentLaunchDeps,
  type AgentLaunchOrigin,
  type AgentLaunchRequest,
} from './agent_launches.js';
import { getPlanDetail } from './db_queries.js';
import { getPlanMergeRefusal, launchMerge, launchStandardAction } from './plan_launch.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The plan actions that the agents start. The caller of these functions verifies that the agent can
 * use the plans and the conversation. `agent_launches.ts` tracks the launches.
 */

/** `merge` is not a managed action: a managed machine does not run it. */
export type AgentPlanAction = ManagedPlanAction | 'merge';

/** One request, without references that can get a different meaning later. It is stored as JSON. */
export interface PlanActionBatch {
  action: AgentPlanAction;
  planUuids: string[];
  /** The requested host. Null means the host policy of the project selects it. */
  hostId: string | null;
  provider: ManagedMachineProvider | null;
  /** The ID that the agent gave for its request. */
  callerRequestId: string | null;
}

function hostLabel(db: Database, hostId: string | null): string {
  if (!hostId) return 'Selected by the host policy of the project';
  return getHost(db, hostId)?.name ?? hostId;
}

/** What an approval card shows for the launch of one plan. */
export function describePlanActionTarget(
  db: Database,
  batch: PlanActionBatch,
  planUuid: string
): ApprovalTarget {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) throw new Error(`Plan ${planUuid} does not exist any more.`);
  const host = batch.provider
    ? `A managed machine of ${MANAGED_PROVIDER_LABELS[batch.provider]}`
    : hostLabel(db, batch.hostId);
  return {
    projectId: plan.project_id,
    title: `${batch.action}: ${planTitle(db, planUuid)}`,
    details: [
      { label: 'Project', value: projectLabel(getProjectById(db, plan.project_id)!) },
      { label: 'Action', value: batch.action },
      { label: 'Host', value: host },
      { label: 'Status', value: plan.status },
      { label: 'UUID', value: planUuid },
    ],
  };
}

/** What an approval card shows for the merge of one plan. Throws when the plan cannot be merged. */
async function describePlanMergeTarget(
  db: Database,
  batch: PlanActionBatch,
  planUuid: string
): Promise<ApprovalTarget> {
  const plan = await getPlanDetail(db, planUuid);
  if (!plan) throw new Error(`Plan ${planUuid} does not exist any more.`);
  const name = planTitle(db, planUuid);
  const gitRoot = getPreferredProjectGitRoot(db, plan.projectId);
  const config = gitRoot ? await loadEffectiveConfig(undefined, { cwd: gitRoot }) : null;
  // Without a checkout on the server, only the selected host has the config. The launch checks the
  // workflow there.
  const refusal = getPlanMergeRefusal(plan, config ? config.developmentWorkflow : 'trunk-based');
  if (refusal !== null) {
    throw new Error(
      `Plan ${name} cannot be merged. ${refusal}. Its status is "${plan.status}". A plan must be needs_review, reviewed, or done, and for an epic each child plan must be.`
    );
  }
  const alsoMerged = plan.epic
    ? 'The unmerged child plans of this epic, and the unmerged plans of their stacks'
    : plan.basePlan
      ? 'The unmerged plans of the stack below this plan'
      : null;
  return {
    projectId: plan.projectId,
    title: `merge: ${name}`,
    details: [
      { label: 'Project', value: projectLabel(getProjectById(db, plan.projectId)!) },
      { label: 'Status', value: plan.status },
      { label: 'Branch', value: plan.branch ?? 'The default branch of the plan' },
      { label: 'Host', value: hostLabel(db, batch.hostId) },
      { label: 'UUID', value: planUuid },
      ...(alsoMerged ? [{ label: 'Also merges', value: alsoMerged }] : []),
    ],
  };
}

function launchRequest(db: Database, batch: PlanActionBatch, planUuid: string): AgentLaunchRequest {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) throw new Error('The plan does not exist any more.');
  return {
    project_id: plan.project_id,
    plan_uuid: planUuid,
    pr_number: null,
    pr_url: null,
    action: batch.action,
    caller_request_id: batch.callerRequestId,
    host_id: batch.hostId,
  };
}

/** True when the request for this plan starts nothing new. */
export function isPlanLaunchKnown(
  deps: AgentLaunchDeps,
  conversationId: string,
  batch: PlanActionBatch,
  planUuid: string
): boolean {
  return findAgentLaunch(deps, conversationId, launchRequest(deps.db, batch, planUuid)) !== null;
}

/** Start the action for each plan one time. A failure does not stop or hide the others. */
export async function startPlanActions(
  deps: AgentLaunchDeps,
  batch: PlanActionBatch,
  origin: AgentLaunchOrigin
): Promise<{ text: string; failed: number }> {
  let failed = 0;
  const start = async (planUuid: string): Promise<string> => {
    const name = `${batch.action} of plan ${planTitle(deps.db, planUuid)} (UUID: ${planUuid}):`;
    try {
      return `${name}\n${await startPlanAction(deps, batch, planUuid, origin)}`;
    } catch (err) {
      failed++;
      const reason = isHttpError(err) ? err.body.message : (err as Error).message;
      return `${name}\nIt did not start: ${reason}`;
    }
  };
  let results: string[];
  if (batch.action === 'merge') {
    // Merges change the same trunk, so tim starts them one at a time, in the given order.
    results = [];
    for (const planUuid of batch.planUuids) results.push(await start(planUuid));
  } else {
    results = await Promise.all(batch.planUuids.map(start));
  }
  return { text: results.join('\n\n'), failed };
}

async function startPlanAction(
  deps: AgentLaunchDeps,
  batch: PlanActionBatch,
  planUuid: string,
  origin: AgentLaunchOrigin
): Promise<string> {
  return dispatchAgentLaunch(
    deps,
    origin,
    launchRequest(deps.db, batch, planUuid),
    (requestId) => {
      const hostId = batch.hostId ?? undefined;
      if (batch.action === 'merge') return launchMerge(planUuid, { hostId, requestId });
      return launchStandardAction(batch.action, planUuid, {
        hostId,
        managed: batch.provider ? { provider: batch.provider, requestId } : undefined,
        requestId,
      });
    },
    'plan'
  );
}

function executePlanActions(deps: AgentLaunchDeps): ApprovalAction<PlanActionBatch>['execute'] {
  return async (batch, conversation) => {
    if (!conversation.chat_id) throw new Error('The conversation has no chat that can start it.');
    const { text, failed } = await startPlanActions(deps, batch, {
      conversationId: conversation.id,
      chatId: conversation.chat_id,
    });
    return { success: failed === 0, text };
  };
}

/** The action of the operation `start_plan_actions`. */
export function createPlanActionBatchAction(
  deps: AgentLaunchDeps
): ApprovalAction<PlanActionBatch> {
  return {
    resolve: async (batch) =>
      batch.planUuids.map((planUuid) => describePlanActionTarget(deps.db, batch, planUuid)),
    execute: executePlanActions(deps),
  };
}

/** The action of the operation `merge_plan`. Its batch has the action `merge`. */
export function createPlanMergeAction(deps: AgentLaunchDeps): ApprovalAction<PlanActionBatch> {
  return {
    resolve: (batch) =>
      Promise.all(
        batch.planUuids.map((planUuid) => describePlanMergeTarget(deps.db, batch, planUuid))
      ),
    execute: executePlanActions(deps),
  };
}
