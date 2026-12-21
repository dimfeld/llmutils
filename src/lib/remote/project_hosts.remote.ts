import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getServerContext } from '$lib/server/init.js';
import {
  cloneOnHost,
  ProjectHostSetupError,
  removeLocation,
  useExistingDirectory,
  type ProjectHostSetupDeps,
} from '$lib/server/project_host_setup.js';
import { listProjectHosts } from '$lib/server/project_hosts.js';
import {
  getRemoteLaunchClient,
  getRunnerHub,
  getSessionManager,
} from '$lib/server/session_context.js';
import type { ProjectHosts, ProjectHostSetupResult } from '$lib/types/project_hosts.js';
import { getProjectById } from '$tim/db/project.js';

import { getChatLaunchOptions } from './chat_launch.remote.js';

const projectIdSchema = z.number().int().positive();
const targetSchema = z.object({ projectId: projectIdSchema, hostId: z.string().min(1) });
const hostPathSchema = z.string().trim().max(4096);

/**
 * The hosts and the locations of a project. The host policy is not here: it is a project setting,
 * and the settings page loads it with its revision.
 */
export const getProjectHosts = query(
  z.object({ projectId: projectIdSchema }),
  async ({ projectId }): Promise<ProjectHosts> => {
    const { db } = await getServerContext();
    const project = getProjectById(db, projectId);
    if (!project) error(404, `Project ${projectId} does not exist.`);
    const hub = getRunnerHub();
    return listProjectHosts(db, (hostId) => hub?.isOnline(hostId) ?? false, project);
  }
);

function setupDeps(): ProjectHostSetupDeps {
  return {
    hub: getRunnerHub(),
    client: getRemoteLaunchClient(),
    onLocationsChanged: (hostId) => getSessionManager().emitHostUpdated(hostId),
  };
}

/** Maps a refusal to a remote error with its message. Other errors do not change. */
function throwRemoteError(err: unknown): never {
  if (err instanceof ProjectHostSetupError) error(err.status, err.message);
  throw err;
}

async function refreshProject(projectId: number): Promise<void> {
  await Promise.all([
    getProjectHosts({ projectId }).refresh(),
    getChatLaunchOptions({ projectId }).refresh(),
  ]);
}

/**
 * Set up a project on a runner host. A clone can run for minutes, and the command waits for it. A
 * failed clone is a result with a `failed` location; a refused setup is an error.
 */
export const setUpProjectOnHost = command(
  z.discriminatedUnion('method', [
    targetSchema.extend({ method: z.literal('clone'), path: hostPathSchema.optional() }),
    targetSchema.extend({
      method: z.literal('existing'),
      path: hostPathSchema.min(1, 'Enter a directory.'),
      create: z.boolean().optional(),
    }),
  ]),
  async (request): Promise<ProjectHostSetupResult> => {
    const { db } = await getServerContext();
    const { projectId, hostId } = request;
    const result = await (
      request.method === 'clone'
        ? cloneOnHost(db, setupDeps(), { projectId, hostId, targetPath: request.path })
        : useExistingDirectory(db, setupDeps(), {
            projectId,
            hostId,
            path: request.path,
            create: request.create,
          })
    ).catch(throwRemoteError);
    await refreshProject(projectId);
    return result;
  }
);

/** Forget the location of a project on a runner host. Files on the host are not deleted. */
export const removeProjectHostLocation = command(
  targetSchema,
  async ({ projectId, hostId }): Promise<void> => {
    const { db } = await getServerContext();
    try {
      removeLocation(db, setupDeps(), { projectId, hostId });
    } catch (err) {
      throwRemoteError(err);
    }
    await refreshProject(projectId);
  }
);
