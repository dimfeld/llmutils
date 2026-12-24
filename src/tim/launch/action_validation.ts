// Checks on the launch host that the directory and the plans of an action spec are the ones that the
// server means. The web server and `tim runner` both use this module, so it must use relative
// imports only.

import type { Database } from 'bun:sqlite';

import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getPlanByPlanId, getPlanByUuid } from '../db/plan.js';
import { getProject, getProjectById } from '../db/project.js';
import { LOCAL_REPOSITORY_ID_PREFIX } from '../db/project_location.js';
import { getPlanServer } from '../plan_server/mode.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import type { ActionLaunchSpec, PlanIdentity } from './action_spec.js';
import { LaunchError } from './launch_directory.js';

/**
 * A repository project must be in a Git or jj repository with the same identity. A directory
 * project has no identity to check.
 */
export async function assertDirectoryOfProject(
  spec: Pick<ActionLaunchSpec, 'repositoryId' | 'target'>,
  cwd: string,
  db: Database
): Promise<void> {
  if (spec.target.projectKind === 'directory') return;
  const identity = await getRepositoryIdentity({ cwd, db });
  if (!identity.isGitRepository) {
    throw new LaunchError(`The directory is not a Git repository: ${cwd}`);
  }
  // A project without a remote has an ID that only the server knows.
  const matches = spec.repositoryId.startsWith(LOCAL_REPOSITORY_ID_PREFIX)
    ? identity.source !== 'remote'
    : identity.source === 'remote' && identity.repositoryId === spec.repositoryId;
  if (!matches) {
    const found = identity.source === 'unregistered' ? 'no remote' : identity.repositoryId;
    throw new LaunchError(
      `The directory ${cwd} is not a checkout of project ${spec.repositoryId}. It has ${found}.`
    );
  }
}

/** Describes how the local data disagrees with the plan of the spec, or null when it agrees. */
function findPlanMismatch(
  db: Database,
  repositoryId: string,
  { planId, planUuid }: PlanIdentity
): string | null {
  const plan = getPlanByUuid(db, planUuid);
  if (plan) {
    const actual = getProjectById(db, plan.project_id)?.repository_id;
    if (actual !== repositoryId) {
      return `Plan ${planId} (${planUuid}) belongs to project ${actual}, not ${repositoryId}.`;
    }
    return plan.plan_id === planId
      ? null
      : `Plan ${planUuid} has the number ${plan.plan_id} on this host, not ${planId}.`;
  }
  const project = getProject(db, repositoryId);
  const other = project && getPlanByPlanId(db, project.id, planId);
  return other
    ? `Plan ${planId} on this host is a different plan (${other.uuid}), not ${planUuid}.`
    : null;
}

/**
 * On a remote host, the local copy can be old or not have the plan yet: the command refreshes it
 * when it starts. So a missing plan is accepted there, and a mismatch is checked again after a
 * refresh.
 */
async function assertPlanIdentity(
  db: Database,
  repositoryId: string,
  plan: PlanIdentity
): Promise<void> {
  const server = getPlanServer(db);
  let mismatch = findPlanMismatch(db, repositoryId, plan);
  if (mismatch && server) {
    try {
      await refreshPlanData(db, { projects: [{ repositoryId }] });
      mismatch = findPlanMismatch(db, repositoryId, plan);
    } catch (err) {
      mismatch = `${mismatch} The refresh from the server failed: ${(err as Error).message}`;
    }
  }
  if (mismatch) throw new LaunchError(mismatch);
  if (!server && !getPlanByUuid(db, plan.planUuid)) {
    throw new LaunchError(`Plan ${plan.planId} (${plan.planUuid}) does not exist on this host.`);
  }
}

/** Throws `LaunchError` when the action must not start in this directory. */
export async function validateActionLaunch(
  spec: ActionLaunchSpec,
  cwd: string,
  db: Database
): Promise<void> {
  await assertDirectoryOfProject(spec, cwd, db);
  if (spec.kind !== 'plan-action') return;
  const plans: PlanIdentity[] = [{ planId: spec.planId, planUuid: spec.planUuid }];
  if (spec.action.type === 'agent-multi') plans.push(...spec.action.children);
  for (const plan of plans) {
    await assertPlanIdentity(db, spec.repositoryId, plan);
  }
}
