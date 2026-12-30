import { redirect } from '@sveltejs/kit';
import { getServerContext } from '#lib/server/init.js';
import { loadChatExecutorOptionsForProject } from '#lib/server/plans_browser.js';
import { agentModelChoices } from '#lib/utils/agent_model_choice.js';
import { getProjectSettingsWithMetadata } from '$tim/db/project_settings.js';
import { getPlanTagsByProject } from '$tim/db/plan.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';
import { getProjectTagHostRules } from '$tim/projects/tag_host_rules.js';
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

  // The page loads the hosts and the locations with the `getProjectHosts` query.
  const hostPolicy = getProjectHostPolicy(db, numericProjectId);

  const knownTags = [
    ...new Set(getPlanTagsByProject(db, numericProjectId).map(({ tag }) => tag)),
  ].toSorted();

  return {
    agentModelOptions: agentModelChoices(
      await loadChatExecutorOptionsForProject(db, numericProjectId)
    ),
    settings,
    settingMetadata,
    hostPolicy,
    tagHostRules: getProjectTagHostRules(db, numericProjectId),
    knownTags,
  };
};
