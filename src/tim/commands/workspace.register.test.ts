import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Command } from 'commander';

import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { getOrCreateProject, listProjects } from '../db/project.js';
import { findWorkspacesByProjectId } from '../db/workspace.js';
import { attachPlanServer } from '../plan_server/mode.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { handleWorkspaceRegisterCommand } from './workspace.js';
import { log } from '../../logging.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn() };
});

describe('tim workspace register', () => {
  let tempRoot: string;
  let repoDir: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-ws-register-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    repoDir = path.join(tempRoot, 'repo');
    await fs.mkdir(repoDir);
    await $`git init -b main`.cwd(repoDir).quiet();
    await $`git remote add origin https://github.com/example/register-repo.git`
      .cwd(repoDir)
      .quiet();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearAllTimCaches();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  test('creates a created project for a repository with no project', async () => {
    await handleWorkspaceRegisterCommand(repoDir, {}, {} as Command);

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(1);
    expect(projects[0].repository_id).toBe('github.com__example__register-repo');
    expect(projects[0].origin).toBe('created');
  });

  test('promotes a discovered project', async () => {
    const discovered = getOrCreateProject(getDatabase(), 'github.com__example__register-repo', {
      origin: 'discovered',
    });

    await handleWorkspaceRegisterCommand(repoDir, {}, {} as Command);

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(1);
    expect(projects[0].id).toBe(discovered.id);
    expect(projects[0].origin).toBe('created');
  });

  test('a second checkout uses the same project', async () => {
    await handleWorkspaceRegisterCommand(repoDir, {}, {} as Command);
    const [project] = listProjects(getDatabase());
    const secondDir = path.join(tempRoot, 'second');
    await fs.mkdir(secondDir);
    await $`git init -b main`.cwd(secondDir).quiet();
    await $`git remote add origin https://github.com/example/register-repo.git`
      .cwd(secondDir)
      .quiet();

    await handleWorkspaceRegisterCommand(secondDir, {}, {} as Command);

    const projects = listProjects(getDatabase());
    expect(projects.map((row) => row.uuid)).toEqual([project.uuid]);
    expect(
      findWorkspacesByProjectId(getDatabase(), project.id)
        .map((workspace) => workspace.workspace_path)
        .toSorted()
    ).toEqual([repoDir, secondDir]);
  });

  test('registering a primary replaces the existing primary', async () => {
    await handleWorkspaceRegisterCommand(repoDir, { primary: true }, {} as Command);
    const secondDir = path.join(tempRoot, 'second-primary');
    await fs.mkdir(secondDir);
    await $`git init -b main`.cwd(secondDir).quiet();
    await $`git remote add origin https://github.com/example/register-repo.git`
      .cwd(secondDir)
      .quiet();
    await handleWorkspaceRegisterCommand(secondDir, { primary: true }, {} as Command);
    const [project] = listProjects(getDatabase());
    const rows = findWorkspacesByProjectId(getDatabase(), project.id);
    expect(rows.find((row) => row.workspace_path === repoDir)?.workspace_type).toBe(0);
    expect(rows.find((row) => row.workspace_path === secondDir)?.workspace_type).toBe(1);
    expect(log).toHaveBeenCalledWith(`Removed primary designation from workspace: ${repoDir}`);
  });

  describe('on a remote host', () => {
    const repositoryId = 'github.com__example__register-repo';
    let serverDb: Database;
    let server: RunnerTestServer;

    beforeEach(() => {
      serverDb = openDatabase(':memory:');
      server = new RunnerTestServer(serverDb);
      attachPlanServer(getDatabase(), server.createPlanClient('laptop'));
    });

    afterEach(() => {
      server.stop();
      serverDb.close(false);
    });

    function workspacePaths(projectId: number): string[] {
      return findWorkspacesByProjectId(getDatabase(), projectId).map((row) => row.workspace_path);
    }

    test('uses the server project and does not change the server', async () => {
      getOrCreateProject(serverDb, repositoryId, { origin: 'created', name: 'App' });
      const before = listProjects(serverDb);
      await refreshPlanData(getDatabase(), { projects: [{ repositoryId }] });

      await handleWorkspaceRegisterCommand(repoDir, {}, {} as Command);

      expect(listProjects(serverDb)).toEqual(before);
      const [project, ...others] = listProjects(getDatabase());
      expect(others).toEqual([]);
      expect(project.uuid).toBe(before[0].uuid);
      expect(workspacePaths(project.id)).toEqual([repoDir]);
    });

    test('an unknown repository stays local until the server has the project', async () => {
      await handleWorkspaceRegisterCommand(repoDir, {}, {} as Command);
      expect(listProjects(serverDb)).toEqual([]);
      const [local] = listProjects(getDatabase());
      expect(local.origin).toBe('discovered');
      expect(workspacePaths(local.id)).toEqual([repoDir]);

      const created = getOrCreateProject(serverDb, repositoryId, { origin: 'created' });
      await refreshPlanData(getDatabase());
      const [project, ...others] = listProjects(getDatabase());
      expect(others).toEqual([]);
      expect(project.uuid).toBe(created.uuid);
      expect(workspacePaths(project.id)).toEqual([repoDir]);
    });
  });
});
