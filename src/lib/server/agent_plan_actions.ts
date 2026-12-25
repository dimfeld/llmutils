import { isHttpError } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import type { ManagedMachineProvider } from '$tim/configSchema.js';
import type { ApprovalTarget } from '$tim/db/agent_approval.js';
import { getHost } from '$tim/db/host.js';
import type { ManagedPlanAction } from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

import type { ApprovalAction } from './agent_approvals.js';
import {
  dispatchAgentLaunch,
  findAgentLaunch,
  planTitle,
  type AgentLaunchDeps,
  type AgentLaunchOrigin,
  type AgentLaunchRequest,
} from './agent_launches.js';
import { launchStandardAction } from './plan_launch.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The plan actions that the agents start. The caller of these functions verifies that the agent can
 * use the plans and the conversation. `agent_launches.ts` tracks the launches.
 */

/** One request, without references that can get a different meaning later. It is stored as JSON. */
export interface PlanActionBatch {
  action: ManagedPlanAction;
  planUuids: string[];
  /** The requested host. Null means the host policy of the project selects it. */
  hostId: string | null;
  provider: ManagedMachineProvider | null;
  /** The ID that the agent gave for its request. */
  callerRequestId: string | null;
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
    : batch.hostId
      ? (getHost(db, batch.hostId)?.name ?? batch.hostId)
      : 'Selected by the host policy of the project';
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
  const results = await Promise.all(
    batch.planUuids.map(async (planUuid) => {
      const name = `${batch.action} of plan ${planTitle(deps.db, planUuid)} (UUID: ${planUuid}):`;
      try {
        return `${name}\n${await startPlanAction(deps, batch, planUuid, origin)}`;
      } catch (err) {
        failed++;
        const reason = isHttpError(err) ? err.body.message : (err as Error).message;
        return `${name}\nIt did not start: ${reason}`;
      }
    })
  );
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
    (requestId) =>
      launchStandardAction(batch.action, planUuid, {
        hostId: batch.hostId ?? undefined,
        managed: batch.provider ? { provider: batch.provider, requestId } : undefined,
        requestId,
      }),
    'plan'
  );
}

/** The action of the operation `start_plan_actions`. */
export function createPlanActionBatchAction(
  deps: AgentLaunchDeps
): ApprovalAction<PlanActionBatch> {
  return {
    resolve: async (batch) =>
      batch.planUuids.map((planUuid) => describePlanActionTarget(deps.db, batch, planUuid)),
    execute: async (batch, conversation) => {
      if (!conversation.chat_id) throw new Error('The conversation has no chat that can start it.');
      const { text, failed } = await startPlanActions(deps, batch, {
        conversationId: conversation.id,
        chatId: conversation.chat_id,
      });
      return { success: failed === 0, text };
    },
  };
}
