import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { getChildPlansForEpic, getPlanDetail, type FinishConfig } from '#lib/server/db_queries.js';
import { isLocalReturnPath } from '#lib/utils/local_return_path.js';
import { getServerContext } from '#lib/server/init.js';
import { queuePlanForAutoRun } from '#lib/server/plan_metadata.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import { requireServerLaunchCwd } from '#lib/server/launch_host.js';
import { clearLaunchLock, isPlanLaunching, setLaunchLock } from '#lib/server/launch_lock.js';
import {
  launchAgent,
  launchGenerate,
  launchTimCommand,
  type PlanDetail,
  type PlanDetailResult,
} from '#lib/server/plan_launch.js';
import {
  type SpawnProcessResult,
  spawnAgentMultiProcess,
  spawnChatProcess,
  spawnUpdateDocsProcess,
  spawnRebaseProcess,
  spawnMergeProcess,
  spawnPrCreateProcess,
  spawnPrStackProcess,
  spawnPlanReviewGuideProcess,
  spawnReviewProcess,
  spawnProofFixProcess,
  spawnProofProcess,
  spawnUploadArtifactsProcess,
  spawnAutoreviewProcess,
  spawnShellProcess,
} from '#lib/server/plan_actions.js';
import { isPlanEligibleForMerge } from '#lib/utils/merge_eligibility.js';
import {
  hasFixableProofFailures,
  isPlanEligibleForProof,
  isProofConfigured,
} from '#lib/utils/proof_eligibility.js';
import { loadProofStatus } from '#lib/server/proof_currency.js';
import { hasUploadableArtifacts } from '#lib/utils/artifact_upload_eligibility.js';
import { isMediaHostConfigured } from '$tim/configSchema.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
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
import { getProjectUuidForId, writePlanSetStatus } from '$tim/sync/write_router.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';
import { TIM_SESSION_RETURN_TO_ENV } from '$tim/headless.js';

const startGenerateSchema = z.object({
  planUuid: z.string().min(1),
});

function isPlanEligibleForChat(plan: PlanDetail): plan is PlanDetailResult {
  return plan != null;
}

async function loadProjectFinishConfig(db: Database, projectId: number): Promise<FinishConfig> {
  const cwd = getPreferredProjectGitRoot(db, projectId);
  if (!cwd) {
    // Without a known git root, we can't resolve the repo-level config.
    // Default conservatively: assume docs/lessons may be needed so the UI
    // never silently skips required finalization work.
    return { updateDocsMode: 'after-completion', applyLessons: true };
  }
  const config = await loadEffectiveConfig(undefined, { cwd });
  return {
    updateDocsMode: config.updateDocs?.mode,
    applyLessons: config.updateDocs?.applyLessons,
  };
}

export const startGenerate = command(startGenerateSchema, async ({ planUuid }) => {
  return launchGenerate(planUuid);
});

const startAgentSchema = z.object({
  planUuid: z.string().min(1),
});

export const startAgent = command(startAgentSchema, async ({ planUuid }) => launchAgent(planUuid));

export const queueOrStartAgent = command(startAgentSchema, async ({ planUuid }) => {
  const { db } = await getServerContext();
  const plan = getPlanByUuid(db, planUuid);
  if (
    plan &&
    parseAutoRunSetting(getProjectSetting(db, plan.project_id, AUTO_RUN_SETTING_KEY))?.enabled
  ) {
    await queuePlanForAutoRun(db, { projectId: plan.project_id, planUuid });
    return { status: 'queued' as const, planId: plan.plan_id };
  }
  return launchAgent(planUuid);
});

const startAgentMultiSchema = z.object({
  epicPlanUuid: z.string().min(1),
  childUuids: z.array(z.string().min(1)).min(1),
});

export const startAgentMulti = command(
  startAgentMultiSchema,
  async ({ epicPlanUuid, childUuids }) => {
    const { db } = await getServerContext();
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

    const children = getChildPlansForEpic(db, epic.uuid);
    const childrenByUuid = new Map(children.map((child) => [child.uuid, child]));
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

    const allPlans = getAgentMultiPlansForProject(db, epic.projectId);
    const validation = validateSelection(selectedPlans, {
      allPlans,
      epicUuid: epic.uuid,
    });
    if (!validation.ok) {
      error(400, validation.message);
    }

    const activeSession = getSessionManager().hasActiveSessionForPlan(epic.uuid);
    if (activeSession.active) {
      console.info(
        `[web-ui] Not starting tim agent-multi for epic ${epic.planId}; session ${
          activeSession.connectionId ?? 'unknown'
        } is already running`
      );
      return {
        status: 'already_running' as const,
        connectionId: activeSession.connectionId,
      };
    }

    if (isPlanLaunching(epic.uuid)) {
      console.info(
        `[web-ui] Not starting tim agent-multi for epic ${epic.planId}; launch is already in progress`
      );
      return {
        status: 'already_running' as const,
      };
    }

    for (const child of selectedPlans) {
      const childActiveSession = getSessionManager().hasActiveSessionForPlan(child.uuid);
      if (childActiveSession.active) {
        console.info(
          `[web-ui] Not starting tim agent-multi for epic ${epic.planId}; child plan ${
            child.planId
          } has session ${childActiveSession.connectionId ?? 'unknown'} already running`
        );
        return {
          status: 'already_running' as const,
          connectionId: childActiveSession.connectionId,
        };
      }

      if (isPlanLaunching(child.uuid)) {
        console.info(
          `[web-ui] Not starting tim agent-multi for epic ${epic.planId}; child plan ${child.planId} launch is already in progress`
        );
        return {
          status: 'already_running' as const,
        };
      }
    }

    const primaryWorkspacePath = requireServerLaunchCwd(db, epic.projectId);

    const planIds = selectedPlans.map((plan) => plan.planId);
    console.info(
      `[web-ui] Starting tim agent-multi for epic ${epic.planId} with plans ${planIds.join(
        ', '
      )} in ${primaryWorkspacePath}`
    );
    const lockedPlanUuids = [epic.uuid, ...selectedPlans.map((plan) => plan.uuid)];
    for (const planUuid of lockedPlanUuids) {
      setLaunchLock(planUuid);
    }
    let result: SpawnProcessResult;
    try {
      result = await spawnAgentMultiProcess(epic.planId, planIds, primaryWorkspacePath);
    } catch (err) {
      for (const planUuid of lockedPlanUuids) {
        clearLaunchLock(planUuid);
      }
      throw err;
    }
    if (!result.success) {
      console.error(
        `[web-ui] tim agent-multi for epic ${epic.planId} failed to start`,
        result.error
      );
      for (const planUuid of lockedPlanUuids) {
        clearLaunchLock(planUuid);
      }
      error(500, result.error);
    }
    if (result.earlyExit) {
      for (const planUuid of lockedPlanUuids) {
        clearLaunchLock(planUuid);
      }
    }

    return {
      status: 'started' as const,
      planId: epic.planId,
      planIds,
    };
  }
);

const startChatSchema = z.object({
  planUuid: z.string().min(1),
  executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
  model: z.string().min(1).optional(),
  initialPrompt: z.string().max(100_000).optional(),
  returnTo: z.string().refine(isLocalReturnPath, 'Must be a local path').optional(),
  title: z.string().trim().max(200).optional(),
});

export const startChat = command(
  startChatSchema,
  async ({ planUuid, executor, model, returnTo, initialPrompt, title }) => {
    return launchTimCommand(
      'chat',
      planUuid,
      isPlanEligibleForChat,
      'Plan is not eligible for chat',
      (planId, cwd) => {
        if (title) {
          const sessionEnv = returnTo ? { [TIM_SESSION_RETURN_TO_ENV]: returnTo } : undefined;
          return spawnChatProcess(planId, cwd, executor, model, sessionEnv, initialPrompt, title);
        }
        if (returnTo || initialPrompt) {
          const sessionEnv = returnTo ? { [TIM_SESSION_RETURN_TO_ENV]: returnTo } : undefined;
          return spawnChatProcess(planId, cwd, executor, model, sessionEnv, initialPrompt);
        }
        if (model === undefined) {
          return spawnChatProcess(planId, cwd, executor);
        }
        return spawnChatProcess(planId, cwd, executor, model);
      }
    );
  }
);

const REBASE_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);

function isPlanEligibleForRebase(plan: PlanDetail): plan is PlanDetailResult {
  return plan != null && REBASE_ELIGIBLE_STATUSES.has(plan.status);
}

const startRebaseSchema = z.object({
  planUuid: z.string().min(1),
});

export const startRebase = command(startRebaseSchema, async ({ planUuid }) => {
  return launchTimCommand(
    'rebase',
    planUuid,
    isPlanEligibleForRebase,
    'Plan is not eligible for rebase',
    spawnRebaseProcess
  );
});

const startMergeSchema = z.object({
  planUuid: z.string().min(1),
});

export const startMerge = command(startMergeSchema, async ({ planUuid }) => {
  const { db } = await getServerContext();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    error(404, 'Plan not found');
  }

  const cwd = getPreferredProjectGitRoot(db, planRow.project_id);
  const projectConfig = cwd ? await loadEffectiveConfig(undefined, { cwd }) : undefined;
  if (projectConfig?.developmentWorkflow !== 'trunk-based') {
    error(400, 'Merge to main is available only for trunk-based projects');
  }

  return launchTimCommand(
    'merge',
    planUuid,
    (plan): plan is PlanDetailResult =>
      isPlanEligibleForMerge(plan, projectConfig.developmentWorkflow),
    'Plan is not eligible for merge',
    spawnMergeProcess
  );
});

function isPlanEligibleForReview(plan: PlanDetail): plan is PlanDetailResult {
  return plan != null && plan.status === 'needs_review';
}

const startReviewSchema = z.object({
  planUuid: z.string().min(1),
});

export const startReview = command(startReviewSchema, async ({ planUuid }) => {
  return launchTimCommand(
    'review',
    planUuid,
    isPlanEligibleForReview,
    'Plan is not eligible for review',
    spawnReviewProcess
  );
});

const startAutoreviewSchema = z.object({
  planUuid: z.string().min(1),
});

export const startAutoreview = command(startAutoreviewSchema, async ({ planUuid }) => {
  return launchTimCommand(
    'autoreview',
    planUuid,
    isPlanEligibleForChat,
    'Plan is not eligible for autoreview',
    spawnAutoreviewProcess
  );
});

const startShellSchema = z.object({
  planUuid: z.string().min(1),
});

export const startShell = command(startShellSchema, async ({ planUuid }) => {
  return launchTimCommand(
    'shell',
    planUuid,
    isPlanEligibleForChat,
    'Plan is not eligible for shell',
    spawnShellProcess
  );
});

const startPlanReviewGuideSchema = z.object({
  projectId: z.number().int(),
  planId: z.number().int(),
  guideOnly: z.boolean().optional(),
});

export const startPlanReviewGuide = command(
  startPlanReviewGuideSchema,
  async ({ projectId, planId, guideOnly }) => {
    const { db } = await getServerContext();

    const planRow = getPlanByPlanId(db, projectId, planId);
    if (!planRow) {
      error(404, 'Plan not found in project');
    }

    return launchTimCommand(
      'review-guide',
      planRow.uuid,
      isPlanEligibleForChat,
      'Plan is not eligible for review guide',
      (planId, cwd) => spawnPlanReviewGuideProcess(planId, cwd, { guideOnly }),
      undefined,
      (plan) => {
        const existingReviews = getReviewsByPlanUuid(db, plan.uuid);
        if (existingReviews.some((r) => r.status === 'pending' || r.status === 'in_progress')) {
          error(409, 'A review guide is already in progress for this plan');
        }
      }
    );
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

const startUpdateDocsSchema = z.object({
  planUuid: z.string().min(1),
});

export const startUpdateDocs = command(startUpdateDocsSchema, async ({ planUuid }) => {
  const { db } = await getServerContext();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    error(404, 'Plan not found');
  }
  const finishConfig = await loadProjectFinishConfig(db, planRow.project_id);

  return launchTimCommand(
    'update-docs',
    planUuid,
    isPlanEligibleForFinish,
    'Plan is not eligible for finish',
    (planId, cwd) => spawnUpdateDocsProcess(planId, cwd),
    finishConfig
  );
});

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

const startProofSchema = z.object({
  planUuid: z.string().min(1),
});

export const startProof = command(startProofSchema, async ({ planUuid }) => {
  const { db } = await getServerContext();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    error(404, 'Plan not found');
  }

  const cwd = getPreferredProjectGitRoot(db, planRow.project_id);
  const projectConfig = cwd ? await loadEffectiveConfig(undefined, { cwd }) : undefined;
  if (!isProofConfigured(projectConfig)) {
    error(400, 'Proof generation is not configured for this project');
  }

  return launchTimCommand(
    'proof',
    planUuid,
    (plan): plan is PlanDetailResult => isPlanEligibleForProof(plan, projectConfig),
    'Plan is not eligible for proof generation',
    spawnProofProcess
  );
});

const startProofFixSchema = z.object({
  planUuid: z.string().min(1),
});

/** Starts a fix session for the stored proof failures, and then proof for the failed scenarios. */
export const startProofFix = command(startProofFixSchema, async ({ planUuid }) => {
  const { db } = await getServerContext();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    error(404, 'Plan not found');
  }

  const cwd = getPreferredProjectGitRoot(db, planRow.project_id);
  const projectConfig = cwd ? await loadEffectiveConfig(undefined, { cwd }) : undefined;
  if (!isProofConfigured(projectConfig)) {
    error(400, 'Proof generation is not configured for this project');
  }
  // A failure that the user accepted by hand does not start a fix session.
  const proof = await loadProofStatus(db, { planUuid });
  if (!hasFixableProofFailures(proof)) {
    error(400, 'The plan has no stored proof failures that a fix session can work on');
  }

  return launchTimCommand(
    'proof --fix',
    planUuid,
    (plan): plan is PlanDetailResult => isPlanEligibleForProof(plan, projectConfig),
    'Plan is not eligible for proof generation',
    spawnProofFixProcess
  );
});

const startUploadArtifactsSchema = z.object({
  planUuid: z.string().min(1),
});

export const startUploadArtifacts = command(startUploadArtifactsSchema, async ({ planUuid }) => {
  const { db } = await getServerContext();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    error(404, 'Plan not found');
  }

  const cwd = getPreferredProjectGitRoot(db, planRow.project_id);
  const projectConfig = cwd ? await loadEffectiveConfig(undefined, { cwd }) : undefined;
  if (!isMediaHostConfigured(projectConfig)) {
    error(400, 'Media host is not configured for this project');
  }

  return launchTimCommand(
    'pr upload-artifacts',
    planUuid,
    (plan): plan is PlanDetailResult =>
      hasUploadableArtifacts(plan) && (plan?.pullRequests?.length ?? 0) > 0,
    'Plan must have at least one artifact and a linked PR to upload artifacts',
    spawnUploadArtifactsProcess
  );
});

const CREATE_PR_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);

function isPlanEligibleForCreatePr(plan: PlanDetail): plan is PlanDetailResult {
  if (plan == null) return false;
  if (!CREATE_PR_ELIGIBLE_STATUSES.has(plan.status)) return false;
  if (plan.epic) return false;
  if (plan.prStatuses.length > 0 || plan.pullRequests.length > 0) return false;
  return true;
}

const startCreatePrSchema = z.object({
  planUuid: z.string().min(1),
});

export const startCreatePr = command(startCreatePrSchema, async ({ planUuid }) => {
  return launchTimCommand(
    'pr create',
    planUuid,
    isPlanEligibleForCreatePr,
    'Plan is not eligible for PR creation',
    spawnPrCreateProcess
  );
});

const PR_STACK_ELIGIBLE_STATUSES = new Set(['in_progress', 'needs_review', 'reviewed', 'done']);

function isPlanEligibleForPrStack(plan: PlanDetail): plan is PlanDetailResult {
  if (plan == null) return false;
  if (!PR_STACK_ELIGIBLE_STATUSES.has(plan.status)) return false;
  if (plan.epic || plan.branch == null) return false;
  return plan.prStatuses.length > 0 || plan.pullRequests.length > 0;
}

const startPrStackSchema = z.object({
  planUuid: z.string().min(1),
});

export const startPrStack = command(startPrStackSchema, async ({ planUuid }) => {
  return launchTimCommand(
    'pr split',
    planUuid,
    isPlanEligibleForPrStack,
    'Plan is not eligible for a PR split',
    spawnPrStackProcess
  );
});
