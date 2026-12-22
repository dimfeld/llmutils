import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject, getProjectById, type Project } from '../db/project.js';
import { attachStoppedPlanServer } from '../../lib/test-utils/plan_copy.js';
import { updateProjectRepositoryMetadata } from './github_app.js';

describe('updateProjectRepositoryMetadata', () => {
  const SERVER_URL = 'git@github.com:acme/app.git';
  const LOCAL_URL = 'https://github.com/acme/app.git';
  let tempDir: string;
  let project: Project;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-github-app-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    project = getOrCreateProject(getDatabase(), 'github.com__acme__app', {
      origin: 'created',
      remoteUrl: SERVER_URL,
      lastGitRoot: '/old/path',
    });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('writes the remote URL and the Git root', () => {
    updateProjectRepositoryMetadata(project, LOCAL_URL, '/new/path');

    expect(getProjectById(getDatabase(), project.id)).toMatchObject({
      remote_url: LOCAL_URL,
      last_git_root: '/new/path',
    });
  });

  test('writes only the Git root on a remote host', () => {
    attachStoppedPlanServer(getDatabase());

    updateProjectRepositoryMetadata(project, LOCAL_URL, '/new/path');

    expect(getProjectById(getDatabase(), project.id)).toMatchObject({
      remote_url: SERVER_URL,
      last_git_root: '/new/path',
    });
  });
});
