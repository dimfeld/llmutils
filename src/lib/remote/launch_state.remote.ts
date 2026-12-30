import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getActionConfig } from '#lib/server/action_config.js';
import { listLaunchHosts } from '#lib/server/chat_launch_hosts.js';
import { getServerContext } from '#lib/server/init.js';
import {
  clearUncertainLaunch as clearReservation,
  getLaunchConflict,
  listLaunchReservationsFor,
  refreshLaunchLocks,
  type LaunchTargets,
} from '#lib/server/launch_lock.js';
import { LaunchHostError } from '#lib/server/launch_host.js';
import {
  getManagedLaunchService,
  getRemoteLaunchClient,
  getRunnerHub,
} from '#lib/server/session_context.js';
import { MANAGED_MACHINE_PROVIDERS } from '$tim/configSchema.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';
import { getPlanPreferredHostId } from '$tim/projects/tag_host_rules.js';

const actionHostSchema = z.object({
  projectId: z.number().int().positive(),
  planUuid: z.string().min(1).optional(),
  /** Omit for the host that the project policy selects. */
  hostId: z.string().min(1).nullable().optional(),
  /** A managed machine provider as the target, instead of a host. */
  provider: z.enum(MANAGED_MACHINE_PROVIDERS).optional(),
});

/**
 * The hosts of a project for an action, and the action settings of the selected host. When that
 * host cannot be used, `config` is null and `error` gives the reason. There is no fallback to
 * another host.
 */
export const getActionHostOptions = query(
  actionHostSchema,
  async ({ projectId, planUuid, hostId, provider }) => {
    const { db, config: serverConfig } = await getServerContext();
    const plan = planUuid ? getPlanByUuid(db, planUuid) : null;
    if (planUuid && (!plan || plan.project_id !== projectId)) error(404, 'Plan not found');
    const hub = getRunnerHub();
    const options = listLaunchHosts(db, (id) => hub?.isOnline(id) ?? false, projectId, {
      config: serverConfig,
      serviceAvailable: Boolean(getManagedLaunchService()),
    });
    const planHostId = !provider && plan ? getPlanPreferredHostId(db, plan) : undefined;
    const requiredPolicy = options.policy?.mode === 'required' ? options.policy : null;
    const preselected = planHostId
      ? { kind: 'host' as const, hostId: planHostId }
      : options.preselected;
    const preselectedHostId = preselected?.kind === 'host' ? preselected.hostId : null;
    const selectedHostId = requiredPolicy ? preselectedHostId : (hostId ?? preselectedHostId);
    try {
      const { config } = await getActionConfig(db, hub, getRemoteLaunchClient(), {
        projectId,
        planUuid,
        hostId,
        provider,
      });
      return { ...options, preselected, selectedHostId, config, error: null };
    } catch (err) {
      if (!(err instanceof LaunchHostError)) console.warn('[web-ui] No action settings', err);
      const message = err instanceof Error ? err.message : String(err);
      return { ...options, preselected, selectedHostId, config: null, error: message };
    }
  }
);

const launchTargetSchema = z.union([
  z.object({ planUuid: z.string().min(1) }),
  z.object({ projectId: z.number().int().positive(), prNumber: z.number().int().positive() }),
]);

/** What blocks a new launch of a plan or a PR now, with the launch reservations of its work. */
export const getLaunchState = query(launchTargetSchema, async (target) => {
  const { db } = await getServerContext();
  let targets: LaunchTargets;
  if ('planUuid' in target) {
    if (!getPlanByUuid(db, target.planUuid)) error(404, 'Plan not found');
    targets = { planUuids: [target.planUuid] };
  } else {
    const pr = getPrStatusByProjectAndNumber(db, target.projectId, target.prNumber);
    if (!pr) error(404, 'PR not found');
    targets = { prUrls: [pr.status.pr_url] };
  }
  await refreshLaunchLocks(db, targets);
  return {
    conflict: getLaunchConflict(db, targets),
    reservations: listLaunchReservationsFor(db, targets),
  };
});

/** Free a launch with an unknown state, after the user checked the host. */
export const clearUncertainLaunch = command(
  z.object({ requestId: z.string().min(1) }),
  async ({ requestId }) => {
    const { db } = await getServerContext();
    if (!clearReservation(db, requestId)) {
      error(409, 'This launch cannot be cleared. It does not exist, or its state is known.');
    }
    return { cleared: true };
  }
);
