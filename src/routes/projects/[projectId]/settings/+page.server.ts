import { getServerContext } from '$lib/server/init.js';
import { getProjectSettingsWithMetadata } from '$tim/db/project_settings.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  const { db } = await getServerContext();

  if (params.projectId === 'all') {
    // The all-projects settings page lists every project so that the user can show or hide
    // it in the sidebar. A hidden project cannot be reached from the sidebar, so this page is
    // the place to show it again. The project list itself comes from the root layout.
    const rows = db
      .prepare(
        "SELECT project_id, revision FROM project_setting WHERE setting = 'sidebarVisibility'"
      )
      .all() as Array<{ project_id: number; revision: number }>;
    return {
      allProjects: true as const,
      settings: {} as Record<string, unknown>,
      settingMetadata: {} as Record<
        string,
        { revision: number; updatedAt: string | null; updatedByNode: string | null }
      >,
      sidebarVisibilityRevisions: Object.fromEntries(
        rows.map((row) => [String(row.project_id), row.revision])
      ) as Record<string, number>,
    };
  }

  const numericProjectId = Number(params.projectId);
  const settingsWithMetadata = getProjectSettingsWithMetadata(db, numericProjectId);
  const settings = Object.fromEntries(
    Object.entries(settingsWithMetadata).map(([setting, metadata]) => [setting, metadata.value])
  );
  const settingMetadata = Object.fromEntries(
    Object.entries(settingsWithMetadata).map(([setting, metadata]) => [
      setting,
      {
        revision: metadata.revision,
        updatedAt: metadata.updatedAt,
        updatedByNode: metadata.updatedByNode,
      },
    ])
  );

  return {
    allProjects: false as const,
    settings,
    settingMetadata,
    sidebarVisibilityRevisions: {} as Record<string, number>,
  };
};
