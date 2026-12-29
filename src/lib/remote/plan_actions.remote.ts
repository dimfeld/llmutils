import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { getChildPlansForEpic, getPlanDetail } from '#lib/server/db_queries.js';
import { isLocalReturnPath } from '#lib/utils/local_return_path.js';
import { getServerContext } from '#lib/server/init.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import { queuePlanForAutoRun } from '#lib/server/plan_metadata.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import { launchAction } from '#lib/server/action_launch.js';
import {
  launchPlanAction,
  launchStandardAction,
  type ManagedCapableLaunchResult,
  type PlanDetail,
  type PlanDetailResult,
} from '#lib/server/plan_launch.js';
import { isPlanEligibleForMerge } from '#lib/utils/merge_eligibility.js';
import {
  hasFixableProofFailures,
  isPlanEligibleForProofWithConfigured,
} from '#lib/utils/proof_eligibility.js';
import { loadProofStatus } from '#lib/server/proof_currency.js';
import { hasUploadableArtifacts } from '#lib/utils/artifact_upload_eligibility.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { MANAGED_MACHINE_PROVIDERS } from '$tim/configSchema.js';
import type { ManagedPlanAction } from '$tim/db/managed_machine.js';
import { getAgentMultiPlansForProject } from '$tim/commands/agent_multi/plan_loader.js';
import { getPlanByPlanId, getPlanByUuid } from '$tim/db/plan.js';
import { validateSelection, type AgentMultiPlan } from '$tim/commands/agent_multi/orchestrator.js';
import { getReviewsByPlanUuid } from '$tim/db/review.js';
import { checkAndMarkParentDone } from '$tim/plans/parent_cascade.js';
import {
  hasOpenFollowUpItems,
  isEpicWithoutOpenFollowUpItems,
  isWorkComplete,
} from '$tim/plans/plan_state_utils.js';
import {
  addPlanSetScalarToBatch,
  beginSyncBatch,
  getProjectUuidForId,
  writePlanSetStatus,
} from '$tim/sync/write_router.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

// Strict, so that an action cannot drop a provider and start on a host.
const planLaunchSchema = z.strictObject({
  planUuid: z.string().min(1),
  /** Omit for the host that the project policy selects. */
  hostId: z.string().min(1).optional(),
});

function isPlanEligibleForChat(plan: PlanDetail): plan is PlanDetailResult {
  return plan != null;
}

const managedLaunchSchema = planLaunchSchema
  .extend({
    /**
     * Run the action on a managed machine of this provider. The result is then `queued`, and
     * `getManagedLaunchStatus` gives the status.
     */
    provider: z.enum(MANAGED_MACHINE_PROVIDERS).optional(),
    /** Makes a repeated request idempotent. Only with `provider`. */
    requestId: z.uuid().optional(),
  })
  .refine(({ provider, requestId }) => provider || requestId === undefined, {
    message: 'A request ID is only valid for a managed machine',
  });

function launchStandard(
  type: ManagedPlanAction,
  { planUuid, hostId, provider, requestId }: z.infer<typeof managedLaunchSchema>
): Promise<ManagedCapableLaunchResult> {
  return launchStandardAction(type, planUuid, {
    hostId,
    managed: provider && { provider, requestId },
  });
}

export const startGenerate = command(managedLaunchSchema, async (request) =>
  launchStandard('generate', request)
);

export const startAgent = command(managedLaunchSchema, async (request) =>
  launchStandard('agent', request)
);

/**
 * With auto-run on, the plan goes into the auto-run queue, and the host choice of the page has no
 * effect. That `queued` result has no `requestId`. A `queued` result with a `requestId` is a launch
 * that waits for a managed machine.
 */
export const queueOrStartAgent = command(managedLaunchSchema, async (request) => {
  const { planUuid } = request;
  const { db } = await getServerContext();
  const plan = getPlanByUuid(db, planUuid);
  if (
    plan &&
    parseAutoRunSetting(getProjectSetting(db, plan.project_id, AUTO_RUN_SETTING_KEY))?.enabled
  ) {
    await queuePlanForAutoRun(db, { projectId: plan.project_id, planUuid });
    return { status: 'queued' as const, planId: plan.plan_id };
  }
  return launchStandard('agent', request);
});

const startAgentMultiSchema = z.object({
  epicPlanUuid: z.string().min(1),
  childUuids: z.array(z.string().min(1)).min(1),
  hostId: z.string().min(1).optional(),
});

/** Checks the selection of an epic run. Gives the epic and the selected child plans. */
async function loadAgentMultiSelection(
  db: Database,
  epicPlanUuid: string,
  childUuids: string[]
): Promise<{ epic: PlanDetailResult; children: AgentMultiPlan[] }> {
  const epic = await getPlanDetail(db, epicPlanUuid);

  if (!epic) {
    error(404, 'Epic plan not found');
  }

  if (!epic.epic) {
    error(400, 'Plan is not an epic');
  }

  const duplicateChildUuid = childUuids.find(
    (childUuid, index) => childUuids.indexOf(childUuid) !== index
  );
  if (duplicateChildUuid) {
    error(400, `Child plan ${duplicateChildUuid} was selected more than once`);
  }

  const childrenByUuid = new Map(
    getChildPlansForEpic(db, epic.uuid).map((child) => [child.uuid, child])
  );
  const selectedPlans: AgentMultiPlan[] = [];

  for (const childUuid of childUuids) {
    const child = childrenByUuid.get(childUuid);
    if (!child) {
      error(400, `Child plan ${childUuid} does not belong to epic ${epic.planId}`);
    }
    if (!child.planned && !child.simple) {
      error(400, `Child plan ${child.planId} is not planned`);
    }
    if (isWorkComplete(child) || child.status === 'deferred') {
      error(400, `Child plan ${child.planId} is not eligible for agent-multi`);
    }
    selectedPlans.push(child);
  }

  const validation = validateSelection(selectedPlans, {
    allPlans: getAgentMultiPlansForProject(db, epic.projectId),
    epicUuid: epic.uuid,
  });
  if (!validation.ok) {
    error(400, validation.message);
  }

  return { epic, children: selectedPlans };
}

export const startAgentMulti = command(
  startAgentMultiSchema,
  async ({ epicPlanUuid, childUuids, hostId }) => {
    const { db, config } = await getServerContext();
    let selection = await loadAgentMultiSelection(db, epicPlanUuid, childUuids);

    const autoRun = parseAutoRunSetting(
      getProjectSetting(db, selection.epic.projectId, AUTO_RUN_SETTING_KEY)
    );
    if (autoRun?.enabled) {
      const pendingPlans = selection.children.filter((child) => child.status === 'pending');
      const batch = await beginSyncBatch(db, config, {
        precondition: () => {
          for (const child of pendingPlans) {
            if (getPlanByUuid(db, child.uuid)?.status !== 'pending') {
              error(409, `Plan ${child.planId} is no longer pending. Refresh and try again.`);
            }
          }
        },
      });
      const projectUuid = getProjectUuidForId(db, selection.epic.projectId);
      for (const child of pendingPlans) {
        const row = getPlanByUuid(db, child.uuid);
        if (!row) error(404, `Child plan ${child.planId} not found`);
        addPlanSetScalarToBatch(batch, projectUuid, {
          planUuid: child.uuid,
          field: 'status',
          value: 'queued',
          baseRevision: row.revision,
        });
      }
      await batch.commit();
      return {
        status: 'queued' as const,
        planId: selection.epic.planId,
        planIds: pendingPlans.map((plan) => plan.planId),
      };
    }

    const result = await launchAction({
      db,
      commandName: 'agent-multi',
      projectId: selection.epic.projectId,
      hostId,
      targets: () => ({
        planUuids: [selection.epic.uuid, ...selection.children.map((plan) => plan.uuid)],
      }),
      // Child runs that did not start yet have no session, so the group stays reserved.
      holdUntilSessionEnds: true,
      checkEligibility: async () => {
        selection = await loadAgentMultiSelection(db, epicPlanUuid, childUuids);
      },
      buildSpec: (launch) => ({
        kind: 'plan-action',
        ...launch,
        planId: selection.epic.planId,
        planUuid: selection.epic.uuid,
        action: {
          type: 'agent-multi',
          children: selection.children.map((plan) => ({
            planId: plan.planId,
            planUuid: plan.uuid,
          })),
        },
      }),
    });

    return result.status === 'started'
      ? {
          ...result,
          planId: selection.epic.planId,
          planIds: selection.children.map((plan) => plan.planId),
        }
      : result;
  }
);

const startChatSchema = planLaunchSchema.extend({
  executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
  model: z.string().min(1).optional(),
  initialPrompt: z.string().max(100_000).optional(),
  returnTo: z.string().max(2000).refine(isLocalReturnPath, 'Must be a local path').optional(),
  title: z.string().trim().max(200).optional(),
});

export const startChat = command(
  startChatSchema,
  async ({ planUuid, hostId, executor, model, returnTo, initialPrompt, title }) =>
    launchPlanAction({
      commandName: 'chat',
      planUuid,
      hostId,
      action: {
        type: 'chat',
        executor,
        ...(model !== undefined ? { model } : {}),
        ...(initialPrompt ? { initialPrompt } : {}),
        ...(title ? { title } : {}),
        ...(returnTo ? { returnTo } : {}),
      },
      isEligible: isPlanEligibleForChat,
      eligibilityError: 'Plan is not eligible for chat',
    })
);

const REBASE_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);

function isPlanEligibleForRebase(plan: PlanDetail): plan is PlanDetailResult {
  return plan != null && REBASE_ELIGIBLE_STATUSES.has(plan.status);
}

export const startRebase = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'rebase',
    planUuid,
    hostId,
    action: { type: 'rebase' },
    isEligible: isPlanEligibleForRebase,
    eligibilityError: 'Plan is not eligible for rebase',
  })
);

export const startMerge = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'merge',
    planUuid,
    hostId,
    action: { type: 'merge' },
    needsConfig: true,
    gate: (config) => {
      if (config?.developmentWorkflow !== 'trunk-based') {
        error(400, 'Merge to main is available only for trunk-based projects');
      }
    },
    isEligible: (plan, config): plan is PlanDetailResult =>
      isPlanEligibleForMerge(plan, config?.developmentWorkflow),
    eligibilityError: 'Plan is not eligible for merge',
  })
);

export const startReview = command(managedLaunchSchema, async (request) =>
  launchStandard('review', request)
);

export const startAutoreview = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'autoreview',
    planUuid,
    hostId,
    action: { type: 'autoreview' },
    isEligible: isPlanEligibleForChat,
    eligibilityError: 'Plan is not eligible for autoreview',
  })
);

export const startShell = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'shell',
    planUuid,
    hostId,
    action: { type: 'shell' },
    isEligible: isPlanEligibleForChat,
    eligibilityError: 'Plan is not eligible for shell',
  })
);

const startPlanReviewGuideSchema = z.object({
  projectId: z.number().int(),
  planId: z.number().int(),
  guideOnly: z.boolean().optional(),
  hostId: z.string().min(1).optional(),
});

export const startPlanReviewGuide = command(
  startPlanReviewGuideSchema,
  async ({ projectId, planId, guideOnly, hostId }) => {
    const { db } = await getServerContext();

    const planRow = getPlanByPlanId(db, projectId, planId);
    if (!planRow) {
      error(404, 'Plan not found in project');
    }

    return launchPlanAction({
      commandName: 'review-guide',
      planUuid: planRow.uuid,
      hostId,
      action: { type: 'review-guide', ...(guideOnly !== undefined ? { guideOnly } : {}) },
      isEligible: isPlanEligibleForChat,
      eligibilityError: 'Plan is not eligible for review guide',
      beforeSpawn: (plan) => {
        const existingReviews = getReviewsByPlanUuid(db, plan.uuid);
        if (existingReviews.some((r) => r.status === 'pending' || r.status === 'in_progress')) {
          error(409, 'A review guide is already in progress for this plan');
        }
      },
    });
  }
);

function isPlanEligibleForFinish(plan: PlanDetail): plan is PlanDetailResult {
  if (plan == null) return false;
  if (isEpicWithoutOpenFollowUpItems(plan)) return false;
  if (hasOpenFollowUpItems(plan)) return false;
  if (plan.status === 'needs_review') return true;
  if (plan.status === 'done') {
    // Use the server-computed canUpdateDocs which accounts for config
    return plan.canUpdateDocs;
  }
  return false;
}

export const startUpdateDocs = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'update-docs',
    planUuid,
    hostId,
    action: { type: 'update-docs' },
    // The finish rules of the selected host decide.
    needsConfig: true,
    isEligible: isPlanEligibleForFinish,
    eligibilityError: 'Plan is not eligible for finish',
  })
);

const finishPlanQuickSchema = z.object({
  planUuid: z.string().min(1),
});

/**
 * Finish a plan without spawning a process — just sets status to done.
 * Intentionally bypasses optional finish executor work when the user chooses Finish directly.
 */
export const finishPlanQuick = command(finishPlanQuickSchema, async ({ planUuid }) => {
  const { db, config } = await getServerContext();
  const plan = await getPlanDetail(db, planUuid);

  if (!plan) {
    error(404, 'Plan not found');
  }

  if (!isEpicWithoutOpenFollowUpItems(plan)) {
    if (hasOpenFollowUpItems(plan)) {
      error(400, 'Plan has open follow-up items');
    }
    if (plan.status !== 'needs_review' && plan.status !== 'done') {
      error(400, 'Plan is not eligible for finish');
    }
  }

  const cwd = getPreferredProjectGitRoot(db, plan.projectId);
  const effectiveConfig = cwd ? await loadEffectiveConfig(undefined, { cwd }) : {};
  const planRow = getPlanByUuid(db, planUuid)!;
  await writePlanSetStatus(
    db,
    config,
    getProjectUuidForId(db, plan.projectId),
    planUuid,
    'done',
    planRow.revision
  );

  if (plan.parent?.planId) {
    await checkAndMarkParentDone(plan.parent.planId, effectiveConfig, {
      db,
      projectId: plan.projectId,
    });
  }

  return { status: 'done' as const };
});

function assertProofConfigured(config: ActionConfig | undefined): void {
  if (!config?.proofConfigured) {
    error(400, 'Proof generation is not configured for this project');
  }
}

function isEligibleForProofOnHost(
  plan: PlanDetail,
  config: ActionConfig | undefined
): plan is PlanDetailResult {
  return isPlanEligibleForProofWithConfigured(plan, config?.proofConfigured === true);
}

export const startProof = command(managedLaunchSchema, async (request) =>
  launchStandard('proof', request)
);

/** Starts a fix session for the stored proof failures, and then proof for the failed scenarios. */
export const startProofFix = command(planLaunchSchema, async ({ planUuid, hostId }) => {
  const { db } = await getServerContext();
  return launchPlanAction({
    commandName: 'proof --fix',
    planUuid,
    hostId,
    action: { type: 'proof-fix' },
    needsConfig: true,
    gate: async (config) => {
      assertProofConfigured(config);
      // A failure that the user accepted by hand does not start a fix session.
      const proof = await loadProofStatus(db, { planUuid });
      if (!hasFixableProofFailures(proof)) {
        error(400, 'The plan has no stored proof failures that a fix session can work on');
      }
    },
    isEligible: isEligibleForProofOnHost,
    eligibilityError: 'Plan is not eligible for proof generation',
  });
});

export const startUploadArtifacts = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'pr upload-artifacts',
    planUuid,
    hostId,
    action: { type: 'upload-artifacts' },
    needsConfig: true,
    gate: (config) => {
      if (!config?.mediaUploadConfigured) {
        error(400, 'Media host is not configured for this project');
      }
    },
    isEligible: (plan): plan is PlanDetailResult =>
      hasUploadableArtifacts(plan) && (plan?.pullRequests?.length ?? 0) > 0,
    eligibilityError: 'Plan must have at least one artifact and a linked PR to upload artifacts',
  })
);

const CREATE_PR_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);

function isPlanEligibleForCreatePr(plan: PlanDetail): plan is PlanDetailResult {
  if (plan == null) return false;
  if (!CREATE_PR_ELIGIBLE_STATUSES.has(plan.status)) return false;
  if (plan.epic) return false;
  if (plan.prStatuses.length > 0 || plan.pullRequests.length > 0) return false;
  return true;
}

export const startCreatePr = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'pr create',
    planUuid,
    hostId,
    action: { type: 'pr-create' },
    isEligible: isPlanEligibleForCreatePr,
    eligibilityError: 'Plan is not eligible for PR creation',
  })
);

const PR_STACK_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);

function isPlanEligibleForPrStack(plan: PlanDetail): plan is PlanDetailResult {
  if (plan == null) return false;
  if (!PR_STACK_ELIGIBLE_STATUSES.has(plan.status)) return false;
  if (plan.epic || plan.branch == null) return false;
  return plan.prStatuses.length > 0 || plan.pullRequests.length > 0;
}

export const startPrStack = command(planLaunchSchema, async ({ planUuid, hostId }) =>
  launchPlanAction({
    commandName: 'pr split',
    planUuid,
    hostId,
    action: { type: 'pr-split' },
    isEligible: isPlanEligibleForPrStack,
    eligibilityError: 'Plan is not eligible for a PR split',
  })
);
