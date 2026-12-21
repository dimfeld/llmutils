import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getProjectDisplayName } from '$common/project_display.js';
import { getServerContext } from '$lib/server/init.js';
import { getProjectNameUsername } from '$tim/db/project.js';
import {
  createProject as createProjectOnServer,
  detectProjectSource,
  ProjectCreateRefusedError,
  type DetectedProjectSummary,
  type ProjectDetection,
} from '$tim/projects/create_project.js';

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

const createProjectSchema = z.intersection(
  projectSourceSchema,
  z.object({ name: optionalTrimmed, description: optionalTrimmed })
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

/** Finds what a create would do. This writes nothing. */
export const detectNewProject = command(
  projectSourceSchema,
  async (input): Promise<NewProjectDetection> => {
    const { db } = await getServerContext();
    const detection = await detectProjectSource(db, input);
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
  async (input): Promise<CreatedProjectSummary> => {
    const { db, config } = await getServerContext();
    try {
      const result = await createProjectOnServer(db, config, input);
      return {
        projectId: result.project.id,
        displayName: getProjectDisplayName(result.project, getProjectNameUsername()),
        action: result.action,
      };
    } catch (err) {
      if (err instanceof ProjectCreateRefusedError) {
        error(400, err.message);
      }
      throw err;
    }
  }
);
