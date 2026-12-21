import { redirectIfDirectoryProject } from '$lib/server/directory_project.js';
import { getServerContext } from '$lib/server/init.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
  loadPrFixExecutorOptionsForProject,
  parseRouteProjectId,
} from '$lib/server/plans_browser.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  const { db } = await getServerContext();
  redirectIfDirectoryProject(db, params.projectId);
  const projectId = parseRouteProjectId(params.projectId);
  return {
    chatExecutorOptions: await loadChatExecutorOptionsForProject(db, projectId),
    chatPrompts: await loadChatPromptsForProject(db, projectId),
    prFixExecutorOptions: await loadPrFixExecutorOptionsForProject(db, projectId),
  };
};
