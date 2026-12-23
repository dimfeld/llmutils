import type { Database } from 'bun:sqlite';
import { isRedirect } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {} as never, db: currentDb }),
}));

import { getIssueTrackerStatus } from '#lib/server/issue_import.js';
import { load as loadActiveLayout } from './active/+layout.server.js';
import { load as loadActivePr } from './active/pr/[prNumber]/+page.server.js';
import { load as loadCorrections } from './corrections/+page.server.js';
import { load as loadImport } from './import/+page.server.js';
import { load as loadPrsLayout } from './prs/+layout.server.js';
import { load as loadShepherd } from './shepherd/+page.server.js';
import { load as loadTriage } from './triage/+page.server.js';

type RouteLoad = (projectId: string) => Promise<unknown>;

function loadEvent(projectId: string): never {
  return {
    params: { projectId, prNumber: '12' },
    parent: async () => ({ projectId }),
    url: new URL(`http://localhost/projects/${projectId}`),
  } as never;
}

const GIT_ONLY_LOADS: Array<[string, RouteLoad]> = [
  ['prs layout', (id) => loadPrsLayout(loadEvent(id)) as Promise<unknown>],
  ['active/pr', (id) => loadActivePr(loadEvent(id))],
  ['shepherd', (id) => loadShepherd(loadEvent(id))],
  ['triage', (id) => loadTriage(loadEvent(id))],
  ['corrections', (id) => loadCorrections(loadEvent(id))],
  ['import', (id) => loadImport(loadEvent(id))],
];

describe('Git-only project routes', () => {
  let repositoryProjectId: number;
  let directoryProjectId: number;

  beforeEach(() => {
    currentDb = openDatabase(':memory:');
    repositoryProjectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    directoryProjectId = getOrCreateProject(currentDb, 'local__notes', {
      origin: 'created',
      kind: 'directory',
      name: 'Notes',
    }).id;
    recordWorkspace(currentDb, {
      projectId: directoryProjectId,
      workspacePath: '/work/notes',
      workspaceType: 'primary',
    });
  });

  afterEach(() => {
    currentDb.close(false);
  });

  test.each(GIT_ONLY_LOADS)(
    '%s redirects a directory project to its sessions',
    async (_name, load) => {
      await expect(load(String(directoryProjectId))).rejects.toMatchObject({
        status: 302,
        location: `/projects/${directoryProjectId}/sessions`,
      });
    }
  );

  test.each(GIT_ONLY_LOADS)(
    '%s does not redirect a repository project to sessions',
    async (_name, load) => {
      try {
        await load(String(repositoryProjectId));
      } catch (err) {
        // Import Issue redirects to the plans page when no issue tracker is set up.
        if (!isRedirect(err)) throw err;
        expect(err.location).toBe(`/projects/${repositoryProjectId}/plans`);
      }
    }
  );

  test('Active Work does not show pull requests for a directory project', async () => {
    const directoryData = await loadActiveLayout(loadEvent(String(directoryProjectId)));
    expect(directoryData).toMatchObject({ showPrs: false });

    const repositoryData = await loadActiveLayout(loadEvent(String(repositoryProjectId)));
    expect(repositoryData).toMatchObject({ showPrs: true });

    const allData = await loadActiveLayout(loadEvent('all'));
    expect(allData).toMatchObject({ showPrs: true });
  });

  test('a directory project has no Import Issue entry point', async () => {
    await expect(getIssueTrackerStatus(currentDb, directoryProjectId)).resolves.toMatchObject({
      available: false,
    });
  });
});
