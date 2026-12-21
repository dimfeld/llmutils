import { getServerContext } from '$lib/server/init.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
  const { db } = await getServerContext();
  // This page lists every project so that the user can show or hide it in the sidebar. A hidden
  // project cannot be reached from the sidebar, so this page is the place to show it again. The
  // project list itself comes from the root layout.
  const rows = db
    .prepare("SELECT project_id, revision FROM project_setting WHERE setting = 'sidebarVisibility'")
    .all() as Array<{ project_id: number; revision: number }>;
  return {
    sidebarVisibilityRevisions: Object.fromEntries(
      rows.map((row) => [String(row.project_id), row.revision])
    ) as Record<string, number>,
  };
};
