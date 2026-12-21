import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { getRepositoryIdentity } from '../../assignments/workspace_identifier.js';
import { closeDatabaseForTesting, getDatabase } from '../../db/database.js';
import { addPermission } from '../../db/permission.js';
import { getOrCreateProject, listProjects } from '../../db/project.js';
import { loadSharedPermissions } from './shared_permissions.js';

describe('loadSharedPermissions', () => {
  let tempRoot: string;
  let workDir: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-shared-perms-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    workDir = path.join(tempRoot, 'work');
    await fs.mkdir(workDir);
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  test('returns no permissions and adds no project when no project exists', async () => {
    expect(await loadSharedPermissions(workDir)).toEqual([]);
    expect(listProjects(getDatabase())).toEqual([]);
  });

  test('returns the saved allow rules of an existing project', async () => {
    const db = getDatabase();
    const { repositoryId } = await getRepositoryIdentity({ cwd: workDir });
    const project = getOrCreateProject(db, repositoryId, { origin: 'discovered' });
    addPermission(db, project.id, 'allow', 'Bash(make:*)');

    expect(await loadSharedPermissions(workDir)).toEqual(['Bash(make:*)']);
  });
});
