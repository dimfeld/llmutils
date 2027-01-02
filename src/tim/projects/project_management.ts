import type { Database } from 'bun:sqlite';
import * as path from 'node:path';

import { deriveProjectNameFromRepositoryId } from '../../common/project_display.js';
import type { TimConfig } from '../configSchema.js';
import {
  getProject,
  getProjectById,
  getProjectByName,
  getProjectByUuid,
  getProjectNameUsername,
  pickUniqueProjectName,
  type Project,
} from '../db/project.js';
import { isLocalRepositoryId } from '../db/project_location.js';
import { getProjectSetting } from '../db/project_settings.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { PROJECT_AGENT_SETTING_KEY } from '../project_agent/settings.js';
import { getProjectDeleteSummary, type ProjectDeleteSummary } from '../sync/project_delete.js';
import {
  writeProjectDelete,
  writeProjectSettingSet,
  writeProjectUpdate,
  type ProjectUpdateFields,
} from '../sync/write_router.js';
import { describeProjectForMessage } from './create_project.js';

// Project management services. The CLI and the web interface both call them, so they return data
// and throw errors with user-readable messages. They never print or prompt.

/**
 * Finds a project by a user-given reference: numeric ID, then UUID, then repository ID, then name
 * (case-insensitive). Never creates a project.
 */
export function resolveProjectReference(db: Database, ref: string): Project | null {
  const trimmed = ref.trim();
  if (!trimmed) {
    return null;
  }

  const numericId = Number(trimmed);
  if (Number.isInteger(numericId) && String(numericId) === trimmed) {
    const byId = getProjectById(db, numericId);
    if (byId) {
      return byId;
    }
  }

  return getProjectByUuid(db, trimmed) ?? getProject(db, trimmed) ?? getProjectByName(db, trimmed);
}

/** Returns the trimmed name, or throws when it is empty or another project uses it. */
export function validateNewProjectName(db: Database, project: Project, name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('The project name must not be empty.');
  }
  const other = getProjectByName(db, trimmed);
  if (other && other.id !== project.id) {
    throw new Error(
      `Project name "${trimmed}" is already in use by project ${describeProjectForMessage(other)}.`
    );
  }
  return trimmed;
}

function reloadProject(db: Database, project: Project): Project {
  const updated = getProjectById(db, project.id);
  if (!updated) {
    throw new Error(`Project ${describeProjectForMessage(project)} no longer exists.`);
  }
  return updated;
}

async function applyProjectUpdate(
  db: Database,
  config: TimConfig,
  project: Project,
  fields: ProjectUpdateFields
): Promise<Project> {
  if (Object.keys(fields).length > 0) {
    await writeProjectUpdate(db, config, project.uuid, fields);
  }
  return reloadProject(db, project);
}

export interface ProjectMetadataInput {
  name?: string;
  /** An empty or whitespace-only description clears it. */
  description?: string | null;
}

/**
 * Changes the name and the description of a project. Only the changed fields are written. The
 * repository ID, UUID, and plans stay the same.
 */
export async function updateProjectMetadata(
  db: Database,
  config: TimConfig,
  project: Project,
  input: ProjectMetadataInput
): Promise<Project> {
  const fields: ProjectUpdateFields = {};

  if (input.name !== undefined) {
    const name = validateNewProjectName(db, project, input.name);
    if (name !== project.name) {
      fields.name = name;
    }
  }

  if (input.description !== undefined) {
    const description = input.description?.trim() || null;
    if (description !== project.description) {
      fields.description = description;
    }
  }

  return applyProjectUpdate(db, config, project, fields);
}

/**
 * Archives or unarchives a project. Archiving an archived project keeps its first archive time.
 */
export async function setProjectArchived(
  db: Database,
  config: TimConfig,
  project: Project,
  archived: boolean
): Promise<Project> {
  const fields: ProjectUpdateFields = {};
  if (archived && !project.archived_at) {
    fields.archivedAt = new Date().toISOString();
  } else if (!archived && project.archived_at) {
    fields.archivedAt = null;
  }
  return applyProjectUpdate(db, config, project, fields);
}

/** The base name for a project with no name: the derived name, or the folder name for `local__` IDs. */
function defaultProjectBaseName(db: Database, project: Project): string {
  if (!isLocalRepositoryId(project.repository_id)) {
    return deriveProjectNameFromRepositoryId(project.repository_id, getProjectNameUsername());
  }
  const location = getPrimaryWorkspacePath(db, project.id) ?? project.last_git_root;
  return (location && path.basename(location)) || 'project';
}

export interface AdoptProjectInput {
  /** The name to use. When absent, a project with no name gets a unique default name. */
  name?: string;
  /** False disables the agent. A stored setting of the project stays. */
  projectAgent?: boolean;
}

/**
 * Makes a discovered project user-created. A project with no name gets the given name, or else a
 * default name (with ` 2`, ` 3`, ... when it is in use). A given name is also applied to a project
 * that already has a name. Adopting a created project changes nothing. The archive state stays.
 */
export async function adoptProject(
  db: Database,
  config: TimConfig,
  project: Project,
  input: AdoptProjectInput = {}
): Promise<Project> {
  if (project.origin === 'created') {
    return project;
  }

  const fields: ProjectUpdateFields = { origin: 'created' };
  if (input.name !== undefined) {
    const name = validateNewProjectName(db, project, input.name);
    if (name !== project.name) {
      fields.name = name;
    }
  } else if (!project.name) {
    fields.name = pickUniqueProjectName(db, defaultProjectBaseName(db, project), project.id);
  }

  // The promotion enables an agent with no setting, so the opt-out goes first.
  if (
    input.projectAgent === false &&
    getProjectSetting(db, project.id, PROJECT_AGENT_SETTING_KEY) === null
  ) {
    await writeProjectSettingSet(
      db,
      config,
      project.id,
      PROJECT_AGENT_SETTING_KEY,
      { enabled: false },
      'latest'
    );
  }

  return applyProjectUpdate(db, config, project, fields);
}

/**
 * Deletes a project and all of its database records. Files on disk (checkouts, plan files, project
 * directories) are never touched. Returns the summary from before the delete.
 */
export async function deleteProject(
  db: Database,
  config: TimConfig,
  project: Project
): Promise<ProjectDeleteSummary> {
  const summary = getProjectDeleteSummary(db, project);
  await writeProjectDelete(db, config, { projectUuid: project.uuid });
  return summary;
}
