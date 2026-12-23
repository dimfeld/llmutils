import { isDirectoryProject } from '#lib/server/directory_project.js';
import { getServerContext } from '#lib/server/init.js';
import { getDashboardData } from '#lib/server/plans_browser.js';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ parent }) => {
  const { projectId } = await parent();
  const { db } = await getServerContext();

  return {
    ...(await getDashboardData(db, projectId)),
    // A directory project has no Git repository, so Active Work shows no pull requests.
    showPrs: projectId === 'all' || !isDirectoryProject(db, Number(projectId)),
  };
};
