import { redirectIfDirectoryProject } from '#lib/server/directory_project.js';
import { getServerContext } from '#lib/server/init.js';
import type { LayoutServerLoad } from './$types';

// A directory project has no Git repository, so it has no pull requests.
export const load: LayoutServerLoad = async ({ params }) => {
  const { db } = await getServerContext();
  redirectIfDirectoryProject(db, params.projectId);
};
