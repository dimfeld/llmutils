import { getServerContext } from '$lib/server/init.js';
import type { PageServerLoad } from './$types';
import { getReviewDetailData } from './review_data.server.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
  parseRouteProjectId,
} from '$lib/server/plans_browser.js';

export const load: PageServerLoad = async ({ params }) => {
  const { db, config } = await getServerContext();
  const reviewDetail = await getReviewDetailData(db, params, config);
  const projectId = parseRouteProjectId(params.projectId);
  return {
    ...reviewDetail,
    chatExecutorOptions: await loadChatExecutorOptionsForProject(db, projectId),
    chatPrompts: await loadChatPromptsForProject(db, projectId),
  };
};
