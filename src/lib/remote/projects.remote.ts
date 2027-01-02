import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getProjectDisplayName } from '$common/project_display.js';
import { AdminError } from '#lib/server/admin_error.js';
import { getServerContext } from '#lib/server/init.js';
import {
  adoptDiscoveredProject,
  changeProjectArchived,
  changeProjectMetadata,
  createProjectFromRequest,
  detectProject,
  removeProject,
  summarizeProjectDeletion,
} from '#lib/server/project_admin.js';
import { getProjectHostSetupDeps } from '#lib/server/project_host_setup.js';
import { getProjectNameUsername, type Project } from '$tim/db/project.js';
import type { DetectedProjectSummary, ProjectDetection } from '$tim/projects/create_project.js';
import { hostPolicySchema } from '$tim/projects/host_policy.js';
import type { ProjectDeleteSummary } from '$tim/sync/project_delete.js';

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
    /** False disables the agent of a new or adopted project. */
    projectAgent: z.boolean().optional(),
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

/** Turns a refusal into its HTTP error. */
async function withAdminErrors<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AdminError) error(err.status, err.message);
    throw err;
  }
}

/** Finds what a create would do. This writes nothing on the server or on the host. */
export const detectNewProject = command(
  detectProjectSchema,
  async ({ hostId, ...source }): Promise<NewProjectDetection> => {
    const { db } = await getServerContext();
    const detection = await withAdminErrors(() =>
      detectProject(db, getProjectHostSetupDeps(), { hostId, source })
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
  async ({
    hostId,
    hostPolicy,
    name,
    description,
    projectAgent,
    ...source
  }): Promise<CreatedProjectSummary> => {
    const { db, config } = await getServerContext();
    const result = await withAdminErrors(() =>
      createProjectFromRequest(db, config, getProjectHostSetupDeps(), {
        source,
        hostId,
        name,
        description,
        projectAgent,
        hostPolicy,
      })
    );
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

/** Changes the name and/or the description. An empty description clears it. */
export const updateProjectMetadata = command(
  updateProjectMetadataSchema,
  async ({ projectId, name, description }): Promise<ManagedProjectSummary> => {
    const { db, config } = await getServerContext();
    return toManagedSummary(
      await withAdminErrors(() =>
        changeProjectMetadata(db, config, projectId, { name, description })
      )
    );
  }
);

export const archiveProject = command(
  projectIdSchema,
  async ({ projectId }): Promise<ManagedProjectSummary> => {
    const { db, config } = await getServerContext();
    return toManagedSummary(
      await withAdminErrors(() => changeProjectArchived(db, config, projectId, true))
    );
  }
);

export const unarchiveProject = command(
  projectIdSchema,
  async ({ projectId }): Promise<ManagedProjectSummary> => {
    const { db, config } = await getServerContext();
    return toManagedSummary(
      await withAdminErrors(() => changeProjectArchived(db, config, projectId, false))
    );
  }
);

/** Makes a discovered project user-created. A project that is already user-created is refused. */
export const adoptProject = command(
  adoptProjectSchema,
  async ({ projectId, name }): Promise<ManagedProjectSummary> => {
    const { db, config } = await getServerContext();
    return toManagedSummary(
      await withAdminErrors(() => adoptDiscoveredProject(db, config, projectId, name))
    );
  }
);

/** The records that a delete of the project removes. Files on disk are always kept. */
export const getProjectDeleteSummary = query(
  projectIdSchema,
  async ({ projectId }): Promise<WebProjectDeleteSummary> => {
    const { db } = await getServerContext();
    const { project, ...counts } = await withAdminErrors(() =>
      summarizeProjectDeletion(db, projectId)
    );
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
    const { db, config } = await getServerContext();
    await withAdminErrors(() => removeProject(db, config, projectId));
    return { projectId };
  }
);
