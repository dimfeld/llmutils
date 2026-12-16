import { error, redirect } from '@sveltejs/kit';
import { getServerContext } from '$lib/server/init.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import {
  getPlanDetailRouteData,
  loadMediaHostConfiguredForProject,
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
  loadPrFixExecutorOptionsForProject,
  loadDevelopmentWorkflowForProject,
  loadProofConfiguredForProject,
  toPlanDetailView,
  toPlanReviewListItems,
} from '$lib/server/plans_browser.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, url }) => {
  const { db } = await getServerContext();
  const result = await getPlanDetailRouteData(db, params.planId, params.projectId, 'plans', {
    includeDeletedArtifacts: url.searchParams.get('includeDeletedArtifacts') === '1',
  });

  if (!result) {
    error(404, 'Plan not found');
  }

  if (result.redirectTo) {
    redirect(302, result.redirectTo);
  }

  const proofConfigured = await loadProofConfiguredForProject(db, result.planDetail.projectId);
  const mediaHostConfigured = await loadMediaHostConfiguredForProject(
    db,
    result.planDetail.projectId
  );
  const developmentWorkflow = await loadDevelopmentWorkflowForProject(
    db,
    result.planDetail.projectId
  );
  const chatExecutorOptions = await loadChatExecutorOptionsForProject(
    db,
    result.planDetail.projectId
  );
  const chatPrompts = await loadChatPromptsForProject(db, result.planDetail.projectId);
  const prFixExecutorOptions = await loadPrFixExecutorOptionsForProject(
    db,
    result.planDetail.projectId
  );
  const autoRunSetting = parseAutoRunSetting(
    getProjectSetting(db, result.planDetail.projectId, AUTO_RUN_SETTING_KEY)
  );

  return {
    planDetail: toPlanDetailView(result.planDetail),
    reviews: toPlanReviewListItems(result.reviews),
    proofConfigured,
    mediaHostConfigured,
    developmentWorkflow,
    chatExecutorOptions,
    chatPrompts,
    prFixExecutorOptions,
    autoRunEnabled: autoRunSetting?.enabled === true && autoRunSetting.maxConcurrent !== null,
  };
};
