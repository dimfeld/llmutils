import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  // The all-projects context has no project agent.
  if (params.projectId === 'all') {
    redirect(302, '/projects/all/sessions');
  }
  return {};
};
