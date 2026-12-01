import { getServerContext } from '$lib/server/init.js';
import type { PageServerLoad } from './$types';
import { getReviewDetailData } from './review_data.server.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
} from '$lib/server/plans_browser.js';

export const load: PageServerLoad = async ({ params }) => {
  const { db, config } = await getServerContext();
  const reviewDetail = await getReviewDetailData(db, params, config);
  return {
    ...reviewDetail,
    chatExecutorOptions: await loadChatExecutorOptionsForProject(db, Number(params.projectId)),
    chatPrompts: await loadChatPromptsForProject(db, Number(params.projectId)),
  };
};
