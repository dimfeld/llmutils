import { redirect } from '@sveltejs/kit';
import { redirectIfDirectoryProject } from '#lib/server/directory_project.js';
import { getServerContext } from '#lib/server/init.js';
import {
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
} from '#lib/server/plans_browser.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  if (params.projectId === 'all') {
    redirect(302, '/projects/all/sessions');
  }
  const projectId = Number(params.projectId);
  const { db } = await getServerContext();
  redirectIfDirectoryProject(db, params.projectId);
  return {
    projectId: params.projectId,
    chatExecutorOptions: await loadChatExecutorOptionsForProject(db, projectId),
    chatPrompts: await loadChatPromptsForProject(db, projectId),
    hasPrimaryWorkspace: getPrimaryWorkspacePath(db, projectId) != null,
  };
};
