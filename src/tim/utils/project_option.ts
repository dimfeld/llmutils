import type { Database } from 'bun:sqlite';

import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getProject, getProjectById } from '../db/project.js';

/** Resolve the project from `--project <id>`, or else from the repository of the current directory. */
export async function resolveProjectIdOption(
  db: Database,
  projectArg: string | undefined
): Promise<number> {
  if (projectArg !== undefined) {
    const projectId = Number(projectArg);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error(`Invalid project ID: ${projectArg}`);
    }
    if (!getProjectById(db, projectId)) {
      throw new Error(`Project ${projectId} not found`);
    }
    return projectId;
  }
  const repository = await getRepositoryIdentity();
  const project = getProject(db, repository.repositoryId);
  if (!project) {
    throw new Error(
      `No tim project exists for ${repository.repositoryId}. Use --project <id> to choose one.`
    );
  }
  return project.id;
}
