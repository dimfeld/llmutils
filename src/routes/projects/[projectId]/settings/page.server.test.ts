import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { createRunnerHost, ensureServerHost } from '$tim/db/host.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';

let currentDb: Database;

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: {} as never,
    db: currentDb,
  }),
}));

import { load } from './+page.server.js';
import { load as loadProjectsPage } from './projects/+page.server.js';

describe('projects/[projectId]/settings/+page.server', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-settings-page-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    projectId = getOrCreateProject(currentDb, 'repo-project-settings-page', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-project-settings-page.git',
      lastGitRoot: '/tmp/repo-project-settings-page',
    }).id;
  });

  afterEach(() => {
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('redirects the all-projects context to the Global sub-tab', async () => {
    await expect(load({ params: { projectId: 'all' } } as never)).rejects.toMatchObject({
      status: 307,
      location: '/projects/all/settings/global',
    });
  });

  test('the Projects sub-tab loads sidebarVisibility revisions', async () => {
    setProjectSetting(currentDb, projectId, 'sidebarVisibility', 'hide');
    setProjectSetting(currentDb, projectId, 'sidebarVisibility', 'show');
    setProjectSetting(currentDb, projectId, 'featured', false);

    await expect(loadProjectsPage({ params: { projectId: 'all' } } as never)).resolves.toEqual({
      sidebarVisibilityRevisions: { [String(projectId)]: 2 },
    });
  });

  test('loads project settings for a numeric project id', async () => {
    setProjectSetting(currentDb, projectId, 'featured', false);

    await expect(
      load({
        params: { projectId: String(projectId) },
      } as never)
    ).resolves.toEqual({
      settings: {
        featured: false,
      },
      settingMetadata: {
        featured: {
          revision: 1,
          updatedAt: expect.any(String),
          updatedByNode: null,
        },
      },
      hostPolicy: { mode: 'any' },
      autoRunServerOnlyHostName: null,
    });
  });

  test('loads the host policy', async () => {
    setProjectSetting(currentDb, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    const result = await load({ params: { projectId: String(projectId) } } as never);
    expect(result).toMatchObject({ hostPolicy: { mode: 'required', hostId: 'laptop' } });
  });

  test('gives the policy host that stops automatic execution on the server', async () => {
    ensureServerHost(currentDb, {
      hostId: 'server-node',
      name: 'main',
      platform: 'linux',
      version: 'test',
    });
    createRunnerHost(currentDb, { hostId: 'laptop', name: 'My laptop' });
    for (const [policy, name] of [
      [{ mode: 'any' }, null],
      [{ mode: 'required', hostId: 'server-node' }, null],
      [{ mode: 'default', hostId: 'laptop' }, 'My laptop'],
      [{ mode: 'required', hostId: 'laptop' }, 'My laptop'],
      [{ mode: 'required', hostId: 'removed-host' }, 'removed-host'],
    ] as const) {
      setProjectSetting(currentDb, projectId, 'hostPolicy', policy);
      const result = await load({ params: { projectId: String(projectId) } } as never);
      expect(result).toMatchObject({ autoRunServerOnlyHostName: name });
    }
  });
});
