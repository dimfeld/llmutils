import { debugLog } from '../../../logging.js';
import { getRepositoryIdentity } from '../../assignments/workspace_identifier.js';
import { getDatabase } from '../../db/database.js';
import { getPermissions } from '../../db/permission.js';
import { getProject } from '../../db/project.js';

/**
 * Loads the allow rules that were saved for the project of the repository at `cwd`, for
 * sharing approvals between worktrees. This only reads: when no project exists, there are
 * no saved rules.
 */
export async function loadSharedPermissions(cwd?: string): Promise<string[]> {
  try {
    const identity = await getRepositoryIdentity(cwd ? { cwd } : undefined);
    const db = getDatabase();
    const project = getProject(db, identity.repositoryId);
    return project ? getPermissions(db, project.id).allow : [];
  } catch (err) {
    debugLog('Could not load shared permissions:', err);
    return [];
  }
}
