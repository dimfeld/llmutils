import { command, query } from '$app/server';
import { error, isHttpError } from '@sveltejs/kit';
import * as z from 'zod';

import { getProjectDisplayName } from '$common/project_display.js';
import { getServerContext } from '$lib/server/init.js';
import { LaunchHostError, resolveLaunchHostRow } from '$lib/server/launch_host.js';
import { createProjectOnHost, detectProjectOnHost } from '$lib/server/project_host_create.js';
import { getProjectHostSetupDeps } from '$lib/server/project_host_setup.js';
import { getProjectById, getProjectNameUsername, type Project } from '$tim/db/project.js';
import {
  createProject as createProjectOnServer,
  detectProjectSource,
  ProjectCreateRefusedError,
  type DetectedProjectSummary,
  type ProjectDetection,
} from '$tim/projects/create_project.js';
import { hostPolicySchema } from '$tim/projects/host_policy.js';
import {
  adoptProject as adoptProjectOnServer,
  deleteProject as deleteProjectOnServer,
  setProjectArchived,
  updateProjectMetadata as updateProjectMetadataOnServer,
} from '$tim/projects/project_management.js';
import {
  getProjectDeleteSummary as getProjectDeleteSummaryOnServer,
  type ProjectDeleteSummary,
} from '$tim/sync/project_delete.js';

const projectSourceSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('local'), path: z.string().trim().min(1) }),
  z.object({
    source: z.literal('git-url'),
    url: z.string().trim().min(1),
    directory: z
      .string()
      .trim()
      .optional()
      .transform((value) => value || undefined),
  }),
  z.object({
    source: z.literal('directory'),
    path: z.string().trim().min(1),
    create: z.boolean().optional(),
  }),
]);

const optionalTrimmed = z
  .string()
  .trim()
  .optional()
  .transform((value) => value || undefined);

/** An absent or empty host ID means the server. */
const detectProjectSchema = z.intersection(
  projectSourceSchema,
  z.object({ hostId: optionalTrimmed })
);

const createProjectSchema = z.intersection(
  detectProjectSchema,
  z.object({
    name: optionalTrimmed,
    description: optionalTrimmed,
    /** Only for a runner host. The default is `required` with that host. */
    hostPolicy: hostPolicySchema.optional(),
  })
);

export interface NewProjectExistingProject extends DetectedProjectSummary {
  displayName: string;
}

/** The detection result for the New Project page. */
export interface NewProjectDetection extends Omit<
  ProjectDetection,
  'existingProject' | 'conflictingProject'
> {
  existingProject: NewProjectExistingProject | null;
  conflictingProject: NewProjectExistingProject | null;
}

export interface CreatedProjectSummary {
  projectId: number;
  displayName: string;
  action: 'create' | 'adopt' | 'convert';
}

function withDisplayName(
  summary: DetectedProjectSummary | null,
  username: string
): NewProjectExistingProject | null {
  if (!summary) {
    return null;
  }
  return {
    ...summary,
    displayName: getProjectDisplayName(
      { name: summary.name, repository_id: summary.repositoryId },
      username
    ),
  };
}

/** Runs a detection or a create, and turns its refusals into 400 errors with the reason. */
async function withCreateRefusals<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ProjectCreateRefusedError || err instanceof LaunchHostError) {
      error(400, err.message);
    }
    throw err;
  }
}

/** Finds what a create would do. This writes nothing on the server or on the host. */
export const detectNewProject = command(
  detectProjectSchema,
  async ({ hostId, ...source }): Promise<NewProjectDetection> => {
    const { db } = await getServerContext();
    const deps = getProjectHostSetupDeps();
    const detection = await withCreateRefusals(async () =>
      resolveLaunchHostRow(db, deps.hub, hostId).kind === 'server'
        ? detectProjectSource(db, source)
        : detectProjectOnHost(db, deps, { hostId: hostId!, source })
    );
    const username = getProjectNameUsername();
    return {
      ...detection,
      existingProject: withDisplayName(detection.existingProject, username),
      conflictingProject: withDisplayName(detection.conflictingProject, username),
    };
  }
);

/** Creates (or adopts or converts) a project. Refusals become 400 errors with the reason. */
export const createProject = command(
  createProjectSchema,
  async ({ hostId, hostPolicy, name, description, ...source }): Promise<CreatedProjectSummary> => {
    const { db, config } = await getServerContext();
    const deps = getProjectHostSetupDeps();
    const result = await withCreateRefusals(async () => {
      if (resolveLaunchHostRow(db, deps.hub, hostId).kind === 'server') {
        if (hostPolicy) {
          throw new ProjectCreateRefusedError(
            'A host policy can be set here only for a project on a runner host.'
          );
        }
        return createProjectOnServer(db, config, { ...source, name, description });
      }
      return createProjectOnHost(db, config, deps, {
        hostId: hostId!,
        source,
        name,
        description,
        hostPolicy: hostPolicy ?? { mode: 'required', hostId: hostId! },
      });
    });
    return {
      projectId: result.project.id,
      displayName: getProjectDisplayName(result.project, getProjectNameUsername()),
      action: result.action,
    };
  }
);

const projectIdSchema = z.object({ projectId: z.number().int().positive() });

const updateProjectMetadataSchema = z.object({
  projectId: z.number().int().positive(),
  name: z.string().trim().optional(),
  description: z.string().trim().optional(),
});

const adoptProjectSchema = z.object({
  projectId: z.number().int().positive(),
  name: optionalTrimmed,
});

/** The project fields that the management actions return to the web client. */
export interface ManagedProjectSummary {
  projectId: number;
  displayName: string;
  name: string | null;
  description: string | null;
  origin: Project['origin'];
  archivedAt: string | null;
}

/** The delete summary for the web client: the counts, without the full project row. */
export interface WebProjectDeleteSummary extends Omit<ProjectDeleteSummary, 'project'> {
  projectId: number;
  displayName: string;
  repositoryId: string;
}

async function requireProject(projectId: number): Promise<{
  project: Project;
  context: Awaited<ReturnType<typeof getServerContext>>;
}> {
  const context = await getServerContext();
  const project = getProjectById(context.db, projectId);
  if (!project) {
    error(404, `Project ${projectId} does not exist`);
  }
  return { project, context };
}

function toManagedSummary(project: Project): ManagedProjectSummary {
  return {
    projectId: project.id,
    displayName: getProjectDisplayName(project, getProjectNameUsername()),
    name: project.name,
    description: project.description,
    origin: project.origin,
    archivedAt: project.archived_at,
  };
}

/** Runs a service call and turns its refusals (plain `Error`s with a user message) into 400s. */
async function withServiceRefusals<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Error && !isHttpError(err)) {
      error(400, err.message);
    }
    throw err;
  }
}

/** Changes the name and/or the description. An empty description clears it. */
export const updateProjectMetadata = command(
  updateProjectMetadataSchema,
  async ({ projectId, name, description }): Promise<ManagedProjectSummary> => {
    if (name !== undefined && !name) {
      error(400, 'The project name must not be empty.');
    }
    const { project, context } = await requireProject(projectId);
    const updated = await withServiceRefusals(() =>
      updateProjectMetadataOnServer(context.db, context.config, project, { name, description })
    );
    return toManagedSummary(updated);
  }
);

export const archiveProject = command(
  projectIdSchema,
  async ({ projectId }): Promise<ManagedProjectSummary> => {
    const { project, context } = await requireProject(projectId);
    return toManagedSummary(await setProjectArchived(context.db, context.config, project, true));
  }
);

export const unarchiveProject = command(
  projectIdSchema,
  async ({ projectId }): Promise<ManagedProjectSummary> => {
    const { project, context } = await requireProject(projectId);
    return toManagedSummary(await setProjectArchived(context.db, context.config, project, false));
  }
);

/** Makes a discovered project user-created. A project that is already user-created is refused. */
export const adoptProject = command(
  adoptProjectSchema,
  async ({ projectId, name }): Promise<ManagedProjectSummary> => {
    const { project, context } = await requireProject(projectId);
    if (project.origin === 'created') {
      error(409, 'The project is already user-created.');
    }
    const updated = await withServiceRefusals(() =>
      adoptProjectOnServer(context.db, context.config, project, { name })
    );
    return toManagedSummary(updated);
  }
);

/** The records that a delete of the project removes. Files on disk are always kept. */
export const getProjectDeleteSummary = query(
  projectIdSchema,
  async ({ projectId }): Promise<WebProjectDeleteSummary> => {
    const { project, context } = await requireProject(projectId);
    const { project: _project, ...counts } = getProjectDeleteSummaryOnServer(context.db, project);
    return {
      ...counts,
      projectId: project.id,
      displayName: getProjectDisplayName(project, getProjectNameUsername()),
      repositoryId: project.repository_id,
    };
  }
);

/** Deletes the project and all of its database records. Files on disk are kept. */
export const deleteProject = command(
  projectIdSchema,
  async ({ projectId }): Promise<{ projectId: number }> => {
    const { project, context } = await requireProject(projectId);
    await deleteProjectOnServer(context.db, context.config, project);
    return { projectId };
  }
);
