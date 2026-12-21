import { redirect } from '@sveltejs/kit';
import { getServerContext } from '$lib/server/init.js';
import { getProjectSettingsWithMetadata } from '$tim/db/project_settings.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  // The all-projects context has no project settings. Its first sub-tab is Global.
  if (params.projectId === 'all') {
    redirect(307, '/projects/all/settings/global');
  }

  const { db } = await getServerContext();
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

  const primaryWorkspacePath = getPrimaryWorkspacePath(db, numericProjectId);

  return { settings, settingMetadata, primaryWorkspacePath };
};
