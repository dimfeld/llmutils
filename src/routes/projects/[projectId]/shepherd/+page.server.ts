import { resolveGitHubToken } from '$common/github/token.js';
import { getServerContext } from '$lib/server/init.js';
import {
  loadPrFixExecutorOptionsForProject,
  parseRouteProjectId,
} from '$lib/server/plans_browser.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  const { db } = await getServerContext();
  return {
    prFixExecutorOptions: await loadPrFixExecutorOptionsForProject(
      db,
      parseRouteProjectId(params.projectId)
    ),
    tokenConfigured: !!resolveGitHubToken(),
  };
};
