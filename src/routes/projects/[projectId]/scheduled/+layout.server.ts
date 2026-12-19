import { redirect } from '@sveltejs/kit';
import type { LayoutServerLoad } from './$types';

/** Scheduled tasks belong to one project, so the all-projects view does not have them. */
export const load: LayoutServerLoad = ({ params }) => {
  if (params.projectId === 'all') {
    redirect(302, '/projects/all/sessions');
  }
};
