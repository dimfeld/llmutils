import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ params, parent }) => {
  const { projects } = await parent();
  if (params.agent === 'overseer') return { agentProjectId: undefined };

  const project = projects.find((each) => String(each.id) === params.agent);
  if (!project?.agentEnabled) redirect(302, `/projects/${params.projectId}/sessions/agents`);
  return { agentProjectId: project.id };
};
