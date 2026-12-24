import type { Database } from 'bun:sqlite';

import type { TimConfig } from '$tim/configSchema.js';
import type { ManagedLaunch } from '$tim/db/managed_machine.js';
import { getProjectById } from '$tim/db/project.js';
import { getProjectHostPolicy, invalidHostPolicyMessage } from '$tim/projects/host_policy.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';
import { getPlanActionRefusal, loadPlanEligibilityData } from '../plan_eligibility.js';
import { getCloneRefusal } from './clone_refusal.js';

/**
 * Why a managed launch cannot start now, or null. The reason is safe to show. Conditions can change
 * while a launch waits, so the dispatcher asks again before each start.
 */
export function getManagedLaunchRefusal(
  db: Database,
  config: TimConfig,
  launch: Pick<ManagedLaunch, 'provider' | 'project_id' | 'target'>
): string | null {
  if (config.managedMachines?.provider !== launch.provider) {
    return `The managed machine provider ${launch.provider} is not enabled`;
  }
  const project = launch.project_id === null ? null : getProjectById(db, launch.project_id);
  if (!project) return 'The project was removed';
  const cloneRefusal = getCloneRefusal(project);
  if (cloneRefusal) return cloneRefusal;

  const name = project.name || project.repository_id;
  const policy = getProjectHostPolicy(db, project.id);
  if (policy.mode === 'invalid') return invalidHostPolicyMessage(name);
  if (policy.mode === 'required') {
    if (!('provider' in policy)) {
      return `Project ${name} requires a specific host, so it cannot run on a managed machine`;
    }
    const required = MANAGED_PROVIDER_LABELS[policy.provider];
    if (policy.provider !== launch.provider) {
      return `Project ${name} requires the provider ${required}`;
    }
  }
  if (launch.target.kind === 'plan') {
    const plan = loadPlanEligibilityData(db, launch.target.planUuid);
    if (plan?.projectId !== project.id) return `The plan does not exist in project ${name}`;
    if (plan.status === 'cancelled') return 'The plan is cancelled';
    // The config of the machine is not known here. The worker checks it after the preparation.
    return getPlanActionRefusal(launch.target.action, plan);
  }
  return null;
}
