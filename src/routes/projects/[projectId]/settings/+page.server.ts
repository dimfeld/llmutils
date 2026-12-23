import { redirect } from '@sveltejs/kit';
import { getServerContext } from '#lib/server/init.js';
import { getHost } from '$tim/db/host.js';
import { getProjectSettingsWithMetadata } from '$tim/db/project_settings.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';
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

  // Automatic execution does not run when the policy names a runner host or a removed host.
  const policyHostId = hostPolicy.mode === 'any' ? null : hostPolicy.hostId;
  const policyHost = policyHostId ? getHost(db, policyHostId) : null;
  const autoRunServerOnlyHostName =
    policyHost?.kind === 'server' ? null : (policyHost?.name ?? policyHostId);

  return {
    settings,
    settingMetadata,
    hostPolicy,
    autoRunServerOnlyHostName,
  };
};
