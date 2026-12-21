import { redirect } from '@sveltejs/kit';
import { getServerContext } from '$lib/server/init.js';
import { listHosts } from '$tim/db/host.js';
import { listProjectHostLocations } from '$tim/db/project_host_location.js';
import { getProjectSettingsWithMetadata } from '$tim/db/project_settings.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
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

  const primaryWorkspacePath = getPrimaryWorkspacePath(db, numericProjectId);

  const hostPolicy = getProjectHostPolicy(db, numericProjectId);
  const hosts = listHosts(db).map((host) => ({
    hostId: host.host_id,
    name: host.name,
    kind: host.kind,
    revoked: host.revoked_at !== null,
  }));
  const hostLocations = listProjectHostLocations(db, numericProjectId).map((location) => ({
    hostId: location.host_id,
    path: location.path,
    state: location.state,
    error: location.error,
  }));

  // Automatic execution does not run when the policy names a runner host or a removed host.
  const policyHostId = hostPolicy.mode === 'any' ? null : hostPolicy.hostId;
  const policyHost = hosts.find((host) => host.hostId === policyHostId);
  const autoRunServerOnlyHostName =
    policyHost?.kind === 'server' ? null : (policyHost?.name ?? policyHostId);

  return {
    settings,
    settingMetadata,
    primaryWorkspacePath,
    hostPolicy,
    hosts,
    hostLocations,
    autoRunServerOnlyHostName,
  };
};
