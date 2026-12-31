import { loadAllowedPlanTags } from '#lib/server/plans_browser.js';
import { redirect } from '@sveltejs/kit';
import { getServerContext } from '#lib/server/init.js';
import { listPlanHostChoices } from '#lib/server/plan_host_options.js';
import { getRunnerHub } from '#lib/server/session_context.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ parent }) => {
  const { projectId } = await parent();

  if (projectId === 'all') {
    redirect(302, `/projects/all/plans`);
  }

  const numericProjectId = Number(projectId);
  if (!Number.isFinite(numericProjectId)) {
    redirect(302, `/projects/all/plans`);
  }

  const { db } = await getServerContext();
  const hub = getRunnerHub();

  return {
    numericProjectId,
    allowedTags: await loadAllowedPlanTags(db, numericProjectId),
    hostChoices: listPlanHostChoices(
      db,
      numericProjectId,
      (hostId) => hub?.isOnline(hostId) ?? false
    ),
  };
};
