import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { loadVersionedPlanSnapshots } from '../../lib/server/runner_plan_api.js';
import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { loadProjectData } from '../../lib/test-utils/plan_copy.js';
import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import type { TimConfig } from '../configSchema.js';
import { openDatabase } from '../db/database.js';
import { getPlanByUuid } from '../db/plan.js';
import {
  getPlanCopyProject,
  getPlanCopyTokens,
  increasePlanCopyGeneration,
  setPlanCopyToken,
} from '../db/plan_copy.js';
import { setProjectHostLocation } from '../db/project_host_location.js';
import {
  getOrCreateProject,
  getProjectById,
  getProjectByUuid,
  listProjects,
  type Project,
} from '../db/project.js';
import { getProjectSettings } from '../db/project_settings.js';
import {
  findWorkspacesByProjectId,
  getWorkspaceByPath,
  recordWorkspace,
  type WorkspaceRow,
  type WorkspaceType,
} from '../db/workspace.js';
import { acquireWorkspaceLock, getWorkspaceLock } from '../db/workspace_lock.js';
import type { FetchFunction } from '../runner/server_api.js';
import { planKey } from '../sync/entity_keys.js';
import { mergeSnapshot } from '../sync/snapshots.js';
import { recordSyncTombstone } from '../sync/tombstones.js';
import {
  writePlanAddDependency,
  writePlanAddTag,
  writePlanArtifactAttach,
  writePlanCreate,
  writePlanDelete,
  writePlanPatchTextFromCurrent,
  writePlanRemoveDependency,
  writePlanSetStatus,
  writeProjectDelete,
  writeProjectSettingDelete,
  writeProjectSettingSet,
  writeProjectUpdate,
} from '../sync/write_router.js';
import type { PlanManifestRequest, PlanSnapshotsRequest } from './api_schema.js';
import { PlanServerUnavailableError } from './client.js';
import { attachPlanServer } from './mode.js';
import {
  PlanRefreshInterruptedError,
  refreshPlanData,
  type ProjectRefreshResult,
  type RefreshPlanDataOptions,
} from './refresh.js';

const CONFIG = { nodeId: 'test-node' } as TimConfig;
const APP_ID = 'github.com__acme__app';
const TOOL_ID = 'github.com__acme__tool';

/** All tables with server data or machine-local data that a refresh can write. */
const TABLES = [
  'project',
  'project_setting',
  'plan',
  'plan_task',
  'plan_dependency',
  'plan_tag',
  'plan_artifact',
  'sync_tombstone',
  'workspace',
  'workspace_lock',
  'project_host_location',
  'plan_copy_project',
  'plan_copy_plan',
];

function planUuid(number: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(number).padStart(12, '0')}`;
}

function dump(db: Database): unknown {
  return Object.fromEntries(
    TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
  );
}

type RequestBody = Omit<PlanManifestRequest, 'apiVersion'> &
  Omit<PlanSnapshotsRequest, 'apiVersion'>;

describe('refreshPlanData', () => {
  let tempDir: string;
  let serverDb: Database;
  /** A handle of the copy without a plan server. A write with it changes only the copy. */
  let localDb: Database;
  /** A handle of the same database file with the plan server, as a command on the host has it. */
  let hostDb: Database;
  let server: RunnerTestServer;
  let requests: Array<{ action: string; body: RequestBody }>;
  /** Runs after the server answered, and before the client gets the answer. */
  let afterAnswer: ((action: string) => Promise<void> | void) | null;
  /** Makes a request fail when it returns true. */
  let failRequest: ((action: string) => boolean) | null;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-refresh-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    serverDb = openDatabase(':memory:');
    const localPath = path.join(tempDir, 'copy', 'tim.db');
    localDb = openDatabase(localPath);
    hostDb = openDatabase(localPath);
    server = new RunnerTestServer(serverDb);
    requests = [];
    afterAnswer = null;
    failRequest = null;
    const recordingFetch: FetchFunction = async (url, init) => {
      const action = url.slice(url.lastIndexOf('/') + 1);
      requests.push({ action, body: JSON.parse(init.body as string) as RequestBody });
      if (failRequest?.(action)) throw new Error('Connection lost');
      const response = await fetch(url, init);
      await afterAnswer?.(action);
      return response;
    };
    attachPlanServer(hostDb, server.createPlanClient('laptop', { fetchImpl: recordingFetch }));
  });

  afterEach(async () => {
    server.stop();
    serverDb.close(false);
    localDb.close(false);
    hostDb.close(false);
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function addProject(
    db: Database,
    repositoryId: string,
    name: string | null = null,
    options: { uuid?: string; kind?: 'repository' | 'directory' } = {}
  ): Project {
    const project = getOrCreateProject(db, repositoryId, {
      origin: 'created',
      projectAgent: null,
      name,
      ...options,
    });
    // `getOrCreateProject()` makes a name for a created project. These tests set it exactly.
    db.prepare('UPDATE project SET name = ? WHERE id = ?').run(name, project.id);
    return getProjectById(db, project.id)!;
  }

  function addWorkspace(project: Project, name: string, type?: WorkspaceType): WorkspaceRow {
    return recordWorkspace(localDb, {
      projectId: project.id,
      workspacePath: path.join(tempDir, name),
      workspaceType: type,
    });
  }

  async function addPlan(
    db: Database,
    project: Project,
    number: number,
    input: {
      title?: string;
      details?: string;
      dependencies?: string[];
      numericPlanId?: number;
    } = {}
  ): Promise<string> {
    const uuid = planUuid(number);
    await writePlanCreate(db, CONFIG, {
      projectUuid: project.uuid,
      planUuid: uuid,
      numericPlanId: input.numericPlanId ?? number,
      title: input.title ?? `Plan ${number}`,
      details: input.details ?? 'First text',
      tasks: [{ title: `Task of ${number}`, description: 'Do it', done: false }],
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: [],
      dependencies: input.dependencies ?? [],
    });
    return uuid;
  }

  async function setDetails(
    db: Database,
    project: Project,
    uuid: string,
    details: string
  ): Promise<void> {
    await writePlanPatchTextFromCurrent(db, CONFIG, project.uuid, uuid, 'details', details);
  }

  /** Stores one plan of the server in the copy, like a write of a different process. */
  function storeFromOtherProcess(projectUuid: string, uuid: string): void {
    const project = getProjectByUuid(serverDb, projectUuid)!;
    const { plans } = loadVersionedPlanSnapshots(serverDb, project.id, [uuid]);
    localDb
      .transaction(() => {
        mergeSnapshot(localDb, plans[0].snapshot);
        setPlanCopyToken(localDb, { planUuid: uuid, projectUuid, versionToken: plans[0].version });
        increasePlanCopyGeneration(localDb, projectUuid);
      })
      .immediate();
  }

  function refresh(options: RefreshPlanDataOptions = {}): Promise<ProjectRefreshResult[]> {
    requests = [];
    return refreshPlanData(hostDb, options);
  }

  function requestedPlans(): string[] {
    return requests.flatMap(({ action, body }) =>
      action === 'plan-snapshots' ? body.planUuids : []
    );
  }

  function manifestCount(): number {
    return requests.filter(({ action }) => action === 'plan-manifest').length;
  }

  function expectCopied(project: Project): void {
    expect(loadProjectData(localDb, project.uuid)).toEqual(loadProjectData(serverDb, project.uuid));
    expect(getPlanCopyProject(localDb, project.uuid).last_refreshed_at).not.toBeNull();
  }

  function localProject(uuid: string): Project | null {
    return getProjectByUuid(localDb, uuid);
  }

  test('a database without a plan server is refused', async () => {
    await expect(refreshPlanData(serverDb)).rejects.toThrow('has no plan server');
  });

  describe('projects', () => {
    test('a second refresh without changes writes no project or workspace row', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      addProject(serverDb, TOOL_ID, 'Tool');
      addWorkspace(addProject(localDb, APP_ID, 'Old'), 'app', 'primary');
      const local = addProject(localDb, 'github.com__acme__gone', 'Gone');
      addWorkspace(local, 'gone');
      await refresh();
      expect(localProject(app.uuid)).toMatchObject({ repository_id: APP_ID, name: 'App' });

      const readRows = (): unknown[] =>
        ['project', 'workspace', 'sync_tombstone'].map((table) =>
          localDb.prepare(`SELECT * FROM ${table}`).all()
        );
      // The server can have a lower highest plan ID. The merge keeps the local value.
      localDb.run('UPDATE project SET highest_plan_id = 50');
      const before = readRows();
      await Bun.sleep(5);
      await refresh();
      expect(readRows()).toEqual(before);
    });

    test('equal and exchanged names and repository IDs do not collide', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      const tool = addProject(serverDb, TOOL_ID, 'Tool');
      const fresh = addProject(serverDb, 'github.com__acme__new', 'New');
      addProject(localDb, TOOL_ID, 'tool', { uuid: app.uuid });
      addProject(localDb, APP_ID, 'app', { uuid: tool.uuid });
      const localOnly = addProject(localDb, 'github.com__acme__local', 'NEW');

      await refresh();

      for (const project of [app, tool, fresh]) {
        expect(localProject(project.uuid)).toMatchObject({
          name: project.name,
          repository_id: project.repository_id,
          origin: 'created',
        });
      }
      expect(getProjectById(localDb, localOnly.id)).toMatchObject({
        name: null,
        origin: 'discovered',
      });
      expect(listProjects(localDb)).toHaveLength(4);
    });

    test('two exchanged names of the same projects', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      const tool = addProject(serverDb, TOOL_ID, 'Tool');
      addProject(localDb, APP_ID, 'Tool');
      addProject(localDb, TOOL_ID, 'App');
      await refresh();
      expect(localProject(app.uuid)?.name).toBe('App');
      expect(localProject(tool.uuid)?.name).toBe('Tool');
    });

    test('two local rows for one server project: the row with the UUID gets the workspaces', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      await addPlan(serverDb, app, 1);
      const sameUuid = addProject(localDb, 'github.com__acme__old-name', 'Old', { uuid: app.uuid });
      const sameRepository = addProject(localDb, APP_ID, 'App');
      await addPlan(localDb, sameRepository, 9);
      const workspace = addWorkspace(sameRepository, 'app', 'primary');

      await refresh();

      expect(localProject(app.uuid)).toMatchObject({ id: sameUuid.id, repository_id: APP_ID });
      expect(getWorkspaceByPath(localDb, workspace.workspace_path)).toMatchObject({
        id: workspace.id,
        project_id: sameUuid.id,
        workspace_type: workspace.workspace_type,
      });
      expect(getProjectById(localDb, sameRepository.id)).toMatchObject({
        repository_id: `local__${sameRepository.uuid}`,
        name: null,
        origin: 'discovered',
      });
      expect(getPlanByUuid(localDb, planUuid(9))).toBeNull();
      expectCopied(app);
    });

    test('a project that was deleted and made again on the server gets its new UUID', async () => {
      const oldApp = addProject(serverDb, APP_ID, 'App');
      await addPlan(serverDb, oldApp, 1);
      const local = addProject(localDb, APP_ID);
      const workspace = addWorkspace(local, 'app');
      await refresh();
      expectCopied(oldApp);

      await writeProjectDelete(serverDb, CONFIG, { projectUuid: oldApp.uuid });
      const newApp = addProject(serverDb, APP_ID, 'App');
      await addPlan(serverDb, newApp, 2);
      const results = await refresh();

      expect(results).toMatchObject([{ projectUuid: newApp.uuid, state: 'updated' }]);
      expectCopied(newApp);
      expect(localProject(newApp.uuid)?.id).toBe(local.id);
      expect(getPlanCopyProject(localDb, oldApp.uuid).generation).toBe(0);
      expect(findWorkspacesByProjectId(localDb, local.id)).toMatchObject([{ id: workspace.id }]);
    });

    test('a refresh of one named project does not change the others', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      await addPlan(serverDb, app, 1);
      const tool = addProject(localDb, TOOL_ID, 'Tool');
      await addPlan(localDb, tool, 2);
      addWorkspace(tool, 'tool');
      const before = loadProjectData(localDb, tool.uuid);

      // The project is not in the local database.
      const results = await refresh({ projects: [{ repositoryId: APP_ID }] });
      expect(results).toMatchObject([{ projectUuid: app.uuid, state: 'updated', storedPlans: 1 }]);
      expectCopied(app);
      expect(loadProjectData(localDb, tool.uuid)).toEqual(before);

      expect(await refresh({ projects: [{ projectUuid: app.uuid }] })).toMatchObject([
        { state: 'unchanged' },
      ]);
      expect(manifestCount()).toBe(1);
    });

    test('a project that is not on the server keeps only its machine-local records', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      await addPlan(serverDb, app, 1);
      const localApp = addProject(localDb, APP_ID);
      const tool = addProject(localDb, TOOL_ID, 'Tool');
      await addPlan(localDb, tool, 2);
      await writeProjectSettingSet(localDb, CONFIG, tool.id, 'color', 'red', 'latest');
      for (const [project, name] of [
        [localApp, 'app'],
        [tool, 'tool'],
      ] as const) {
        const workspace = addWorkspace(project, name, 'primary');
        acquireWorkspaceLock(localDb, workspace.id, {
          lockType: 'persistent',
          hostname: 'laptop',
          command: 'test',
        });
        localDb.run('UPDATE project SET last_git_root = ? WHERE id = ?', [
          workspace.workspace_path,
          project.id,
        ]);
      }

      function expectOnlyLocalRecords(project: Project, name: string): void {
        const row = getProjectById(localDb, project.id);
        const workspacePath = path.join(tempDir, name);
        expect(row).toMatchObject({
          name: null,
          origin: 'discovered',
          last_git_root: workspacePath,
        });
        const [workspace] = findWorkspacesByProjectId(localDb, project.id);
        expect(workspace.workspace_path).toBe(workspacePath);
        expect(getWorkspaceLock(localDb, workspace.id)).not.toBeNull();
        expect(getProjectSettings(localDb, project.id)).toEqual({});
        expect(localDb.prepare('SELECT * FROM plan WHERE project_id = ?').all(project.id)).toEqual(
          []
        );
        expect(getPlanCopyProject(localDb, row!.uuid).generation).toBe(0);
      }

      const results = await refresh();
      expect(results).toEqual([
        expect.objectContaining({ projectUuid: app.uuid, state: 'updated', name: 'App' }),
        {
          projectUuid: tool.uuid,
          repositoryId: TOOL_ID,
          name: 'Tool',
          state: 'missing',
          storedPlans: 0,
          deletedPlans: 1,
        },
      ]);
      expectOnlyLocalRecords(tool, 'tool');
      expect(getProjectById(localDb, localApp.id)?.last_git_root).toBe(path.join(tempDir, 'app'));
      expect(listProjects(serverDb)).toHaveLength(1);

      await writeProjectDelete(serverDb, CONFIG, { projectUuid: app.uuid });
      expect(await refresh()).toContainEqual(
        expect.objectContaining({ projectUuid: app.uuid, state: 'missing', deletedPlans: 1 })
      );
      expectOnlyLocalRecords(localApp, 'app');
    });

    test('only the used projects are copied: cwd, a workspace, and a location', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      const tool = addProject(serverDb, TOOL_ID, 'Tool');
      await addPlan(serverDb, app, 1);
      await addPlan(serverDb, tool, 2);
      const checkout = await createCheckout(
        path.join(tempDir, 'app'),
        'https://github.com/acme/app.git'
      );

      const results = await refresh({ cwd: checkout });
      expect(results).toMatchObject([{ projectUuid: app.uuid, storedPlans: 1 }]);
      expectCopied(app);
      expect(localProject(tool.uuid)?.name).toBe('Tool');
      expect(getPlanByUuid(localDb, planUuid(2))).toBeNull();
      expect(JSON.stringify(requests)).not.toContain('local__');
    });
  });

  describe('locations', () => {
    function setLocation(
      project: Project,
      location: string,
      state: 'ready' | 'setting_up' = 'ready'
    ): void {
      setProjectHostLocation(serverDb, {
        projectId: project.id,
        hostId: 'laptop',
        path: location,
        state,
      });
    }

    test('directory projects and repositories without a remote resolve on a new host', async () => {
      const notes = addProject(serverDb, 'local__notes', 'Notes', { kind: 'directory' });
      const repository = addProject(serverDb, 'local__repo', 'Repo');
      await addPlan(serverDb, notes, 1);
      await addPlan(serverDb, repository, 2);
      const notesPath = path.join(tempDir, 'notes');
      await fs.mkdir(notesPath);
      const repositoryPath = await createCheckout(path.join(tempDir, 'repo'));
      const link = path.join(tempDir, 'link');
      await fs.symlink(repositoryPath, link);
      setLocation(notes, notesPath);
      setLocation(repository, link);

      await refresh({ cwd: notesPath });

      expect(manifestCount()).toBe(2);
      for (const [cwd, project] of [
        [notesPath, notes],
        [repositoryPath, repository],
      ] as const) {
        expect(await getRepositoryIdentity({ cwd, db: localDb })).toMatchObject({
          source: 'local',
          projectId: localProject(project.uuid)!.id,
        });
        expectCopied(project);
      }
      expect(JSON.stringify(requests)).not.toContain('local__');

      await refresh({ cwd: notesPath });
      expect(manifestCount()).toBe(1);
    });

    test('a missing directory and a location that is not ready give no workspace', async () => {
      setLocation(addProject(serverDb, APP_ID, 'App'), path.join(tempDir, 'missing'));
      setLocation(addProject(serverDb, TOOL_ID, 'Tool'), tempDir, 'setting_up');
      expect(await refresh()).toEqual([]);
      expect(localDb.prepare('SELECT * FROM workspace').all()).toEqual([]);
    });

    test('a second workspace is standard, and a row of a different local project moves', async () => {
      const app = addProject(serverDb, APP_ID, 'App');
      const tool = addProject(serverDb, TOOL_ID, 'Tool');
      const appPath = path.join(tempDir, 'app-location');
      const toolPath = path.join(tempDir, 'tool-location');
      await fs.mkdir(appPath);
      await fs.mkdir(toolPath);
      setLocation(app, appPath);
      setLocation(tool, toolPath);
      addWorkspace(addProject(localDb, APP_ID), 'app', 'primary');
      const other = addProject(localDb, 'local__other', 'Other', { kind: 'directory' });
      const moved = addWorkspace(other, 'tool-location', 'auto');

      await refresh();

      expect(getWorkspaceByPath(localDb, appPath)).toMatchObject({
        project_id: localProject(app.uuid)!.id,
        workspace_type: 0,
      });
      expect(getWorkspaceByPath(localDb, toolPath)).toMatchObject({
        id: moved.id,
        project_id: localProject(tool.uuid)!.id,
        workspace_type: moved.workspace_type,
      });
    });

    test('a row stays when two server projects have the same location', async () => {
      setLocation(addProject(serverDb, APP_ID, 'App'), tempDir);
      setLocation(addProject(serverDb, TOOL_ID, 'Tool'), tempDir);
      await refresh();
      const before = getWorkspaceByPath(localDb, tempDir);
      await Bun.sleep(5);
      await refresh();
      expect(getWorkspaceByPath(localDb, tempDir)).toEqual(before);
    });
  });

  describe('plans', () => {
    let app: Project;
    let localApp: Project;

    beforeEach(() => {
      app = addProject(serverDb, APP_ID, 'App');
      localApp = addProject(localDb, APP_ID, 'Old App');
      addWorkspace(localApp, 'app', 'primary');
    });

    async function addArtifact(uuid: string): Promise<void> {
      await writePlanArtifactAttach(serverDb, CONFIG, app.uuid, {
        planUuid: uuid,
        filename: 'proof.png',
        mimeType: 'image/png',
        size: 3,
        sha256: 'a'.repeat(64),
      });
    }

    test('the first refresh replaces old plan data and keeps the machine-local data', async () => {
      const planA = await addPlan(serverDb, app, 1);
      const planB = await addPlan(serverDb, app, 2, { dependencies: [planA] });
      await writePlanAddTag(serverDb, CONFIG, app.uuid, { planUuid: planB, tag: 'web' });
      await writeProjectSettingSet(serverDb, CONFIG, app.id, 'color', 'blue', 'latest');
      await addArtifact(planA);

      await addPlan(localDb, localApp, 1, { title: 'Old title', details: 'Old text' });
      // A local-only plan with the numeric ID of a server plan.
      const localOnly = await addPlan(localDb, localApp, 9, { numericPlanId: 2 });
      await writeProjectSettingSet(localDb, CONFIG, localApp.id, 'color', 'red', 'latest');
      await writeProjectSettingSet(localDb, CONFIG, localApp.id, 'abbreviation', 'A', 'latest');
      const note = { severity: 'note', category: 'other', content: 'Look here' };
      localDb.run(
        `UPDATE plan SET base_commit = 'abc', base_change_id = 'xyz', review_issues = ?, revision = 40 WHERE uuid = ?`,
        [JSON.stringify([note]), planA]
      );
      const serverBefore = dump(serverDb);

      const results = await refresh();

      expect(results).toEqual([
        {
          projectUuid: app.uuid,
          repositoryId: APP_ID,
          name: 'App',
          state: 'updated',
          storedPlans: 2,
          deletedPlans: 1,
        },
      ]);
      expect(localProject(app.uuid)?.id).toBe(localApp.id);
      expect(getPlanByUuid(localDb, localOnly)).toBeNull();
      expect(getPlanByUuid(localDb, planA)).toMatchObject({
        base_commit: 'abc',
        base_change_id: 'xyz',
        review_issues: JSON.stringify([note]),
      });
      expect(getProjectSettings(localDb, localApp.id)).toEqual({ color: 'blue' });
      expectCopied(app);
      expect(dump(serverDb)).toEqual(serverBefore);
    });

    test('a later refresh gets only the changes', async () => {
      const [planA, planB, planC, planD, planE] = await Promise.all(
        [1, 2, 3, 4, 5].map((number) => addPlan(serverDb, app, number))
      );
      await writePlanAddDependency(serverDb, CONFIG, app.uuid, {
        planUuid: planD,
        dependsOnPlanUuid: planA,
      });
      await writeProjectSettingSet(serverDb, CONFIG, app.id, 'color', 'blue', 'latest');
      await writeProjectSettingSet(serverDb, CONFIG, app.id, 'abbreviation', 'A', 'latest');
      await refresh();
      expect(requestedPlans()).toHaveLength(5);

      expect(await refresh()).toMatchObject([
        { state: 'unchanged', storedPlans: 0, deletedPlans: 0 },
      ]);
      expect(requests).toHaveLength(1);

      await setDetails(serverDb, app, planA, 'New text');
      await writePlanDelete(serverDb, CONFIG, app.uuid, { planUuid: planB });
      await writePlanAddDependency(serverDb, CONFIG, app.uuid, {
        planUuid: planC,
        dependsOnPlanUuid: planA,
      });
      await writePlanRemoveDependency(serverDb, CONFIG, app.uuid, {
        planUuid: planD,
        dependsOnPlanUuid: planA,
      });
      await writeProjectSettingSet(serverDb, CONFIG, app.id, 'color', 'green', 'latest');
      await writeProjectSettingDelete(serverDb, CONFIG, app.id, 'abbreviation', 'latest');

      expect(await refresh()).toMatchObject([
        { state: 'updated', storedPlans: 3, deletedPlans: 1 },
      ]);
      expect(requestedPlans().toSorted()).toEqual([planA, planC, planD]);
      expectCopied(app);

      await addArtifact(planE);
      await refresh();
      expect(requestedPlans()).toEqual([planE]);
      expectCopied(app);
    });

    test('an old local tombstone does not remove a dependency on a server plan', async () => {
      // The plan that refers to the other plan is merged first.
      await addPlan(serverDb, app, 2);
      await addPlan(serverDb, app, 1, { dependencies: [planUuid(2)] });
      recordSyncTombstone(localDb, {
        entityType: 'plan',
        entityKey: planKey(planUuid(2)),
        projectUuid: localApp.uuid,
        deletionOperationUuid: 'old',
        deletedRevision: null,
        originNodeId: 'laptop',
      });
      await refresh();
      expectCopied(app);
    });

    test('a stopped first refresh continues with the other plans', async () => {
      const plans: string[] = [];
      for (let number = 1; number <= 150; number += 1) {
        plans.push(await addPlan(serverDb, app, number));
      }
      let snapshotRequests = 0;
      failRequest = (action) => action === 'plan-snapshots' && (snapshotRequests += 1) === 2;

      const err = await refresh().catch((error: unknown) => error);
      expect(err).toBeInstanceOf(PlanRefreshInterruptedError);
      expect((err as Error).message).toMatch(/copy .* is not complete.*Connection lost/);
      expect((err as Error).cause).toBeInstanceOf(PlanServerUnavailableError);
      expect(getPlanCopyProject(localDb, app.uuid)).toMatchObject({
        version: null,
        last_refreshed_at: null,
      });
      const storedPlans = [...getPlanCopyTokens(localDb, app.uuid).keys()];
      expect(storedPlans).toHaveLength(100);

      failRequest = null;
      expect(await refresh()).toMatchObject([{ state: 'updated', storedPlans: 50 }]);
      expect([...storedPlans, ...requestedPlans()].toSorted()).toEqual(plans);
      expectCopied(app);
    });

    test('a full refresh replaces local changes that the server version does not show', async () => {
      const planA = await addPlan(serverDb, app, 1);
      const planB = await addPlan(serverDb, app, 2);
      await refresh();
      await setDetails(localDb, localProject(app.uuid)!, planA, 'Local text');
      await writePlanSetStatus(localDb, CONFIG, app.uuid, planA, 'done');
      expect(getPlanByUuid(localDb, planA)!.revision).toBeGreaterThan(
        getPlanByUuid(serverDb, planA)!.revision
      );
      const serverBefore = dump(serverDb);

      await refresh();
      expect(getPlanByUuid(localDb, planA)?.details).toBe('Local text');

      expect(await refresh({ full: true })).toMatchObject([{ state: 'updated', storedPlans: 2 }]);
      expect(requestedPlans().toSorted()).toEqual([planA, planB]);
      expectCopied(app);
      expect(dump(serverDb)).toEqual(serverBefore);
    });

    test('a server that is not available leaves all local tables unchanged', async () => {
      await addPlan(localDb, localApp, 1);
      const before = dump(localDb);
      server.stop();
      const err = await refresh({ cwd: tempDir }).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(PlanServerUnavailableError);
      expect((err as Error).message).toContain(server.url.replace('ws:', 'http:'));
      expect(dump(localDb)).toEqual(before);
    });

    describe('writes to the server', () => {
      function writeDetails(uuid: string, details: string): Promise<unknown> {
        return writePlanPatchTextFromCurrent(hostDb, CONFIG, app.uuid, uuid, 'details', details);
      }

      test('a write to the same plan keeps the machine-local data', async () => {
        const planA = await addPlan(serverDb, app, 1);
        await refresh();
        const note = { severity: 'note', category: 'other', content: 'Look here' };
        localDb.run(
          `UPDATE plan SET base_commit = 'abc', base_change_id = 'xyz', review_issues = ? WHERE uuid = ?`,
          [JSON.stringify([note]), planA]
        );

        await writeDetails(planA, 'New text');

        expect(getPlanByUuid(localDb, planA)).toMatchObject({
          details: 'New text',
          base_commit: 'abc',
          base_change_id: 'xyz',
          review_issues: JSON.stringify([note]),
        });
        expect(getPlanByUuid(serverDb, planA)).toMatchObject({
          details: 'New text',
          base_commit: null,
          base_change_id: null,
          review_issues: '[]',
        });
        expectCopied(app);
      });

      test('a refresh that started before a write does not remove its new plan', async () => {
        await addPlan(serverDb, app, 1);
        await refresh();
        await addPlan(serverDb, app, 3);
        let wrote = false;
        afterAnswer = async (action) => {
          if (action !== 'plan-manifest' || wrote) return;
          wrote = true;
          await addPlan(hostDb, app, 2);
        };
        expect(await refresh()).toMatchObject([{ state: 'updated', deletedPlans: 0 }]);
        expect(manifestCount()).toBe(2);
        expect(getPlanByUuid(localDb, planUuid(2))).not.toBeNull();
        expectCopied(app);
      });

      test('a setting that the server deletes after the write is gone after a refresh', async () => {
        await refresh();
        const { id } = localProject(app.uuid)!;
        await writeProjectSettingSet(hostDb, CONFIG, id, 'color', 'red', 'latest');
        expect(getProjectSettings(localDb, id)).toEqual({ color: 'red' });
        // The server data is now the same as before the write, so its version is also the same.
        await writeProjectSettingDelete(serverDb, CONFIG, app.id, 'color', 'latest');
        await refresh();
        expect(getProjectSettings(localDb, id)).toEqual({});
      });

      test('the next refresh does not get the written plan again', async () => {
        const planA = await addPlan(serverDb, app, 1);
        const planB = await addPlan(serverDb, app, 2);
        await refresh();
        await writeDetails(planA, 'New text');
        await setDetails(serverDb, app, planB, 'Server text');
        await refresh();
        expect(requestedPlans()).toEqual([planB]);
        expectCopied(app);
      });

      test('the first write to a project without a copy stores no version and no refresh time', async () => {
        await addPlan(serverDb, app, 1);
        // The host has only the metadata of the project.
        await refresh({ projects: [] });
        await addPlan(hostDb, app, 2);
        expect(getPlanCopyProject(localDb, app.uuid)).toMatchObject({
          version: null,
          generation: 1,
          last_refreshed_at: null,
        });
        await refresh();
        expect(requestedPlans()).toEqual([planUuid(1)]);
        expectCopied(app);
      });

      test('an old local tombstone does not remove a reference to a plan of the response', async () => {
        const planB = await addPlan(serverDb, app, 2);
        await refresh();
        recordSyncTombstone(localDb, {
          entityType: 'plan',
          entityKey: planKey(planUuid(1)),
          projectUuid: app.uuid,
          deletionOperationUuid: 'old',
          deletedRevision: null,
          originNodeId: 'laptop',
        });
        await writePlanCreate(hostDb, CONFIG, {
          projectUuid: app.uuid,
          planUuid: planUuid(1),
          title: 'Child',
          parentUuid: planB,
          issue: [],
          pullRequest: [],
          docs: [],
          changedFiles: [],
          reviewIssues: [],
          tags: [],
          dependencies: [],
        });
        expectCopied(app);
      });

      test('an older response does not replace a newer plan of a different process', async () => {
        const planA = await addPlan(serverDb, app, 1);
        await refresh();
        afterAnswer = async (action) => {
          if (action !== 'plan-write') return;
          await setDetails(serverDb, app, planA, 'Newer text');
          storeFromOtherProcess(app.uuid, planA);
        };
        await writeDetails(planA, 'New text');
        expect(getPlanByUuid(localDb, planA)?.details).toBe('Newer text');
        expectCopied(app);
      });

      test('a response replaces a local change with a higher revision', async () => {
        const planA = await addPlan(serverDb, app, 1);
        await refresh();
        for (const status of ['in_progress', 'done', 'cancelled'] as const) {
          await writePlanSetStatus(localDb, CONFIG, app.uuid, planA, status);
        }
        await writeDetails(planA, 'New text');
        expect(getPlanByUuid(serverDb, planA)!.revision).toBe(2);
        expect(getPlanByUuid(localDb, planA)).toMatchObject({ status: 'pending', revision: 2 });
        expectCopied(app);
      });

      test('a failure of the merge leaves the copy unchanged and says what to do', async () => {
        const planA = await addPlan(serverDb, app, 1);
        await refresh();
        const before = dump(localDb);
        // The last statement of the merge fails.
        localDb.run(`
          CREATE TRIGGER fail_merge BEFORE UPDATE OF version ON plan_copy_project
          BEGIN SELECT RAISE(ABORT, 'Test failure'); END
        `);
        await expect(writeDetails(planA, 'New text')).rejects.toThrow(
          /^The server saved the change, but the local copy was not updated: Test failure\. Do not do the change again\. Run `tim runner refresh`/
        );
        expect(getPlanByUuid(serverDb, planA)?.details).toBe('New text');
        expect(dump(localDb)).toEqual(before);
      });
    });

    describe('with a different process', () => {
      test('a plan that it stores after the manifest stays', async () => {
        await addPlan(serverDb, app, 1);
        await refresh();
        let newPlan: string | null = null;
        afterAnswer = async (action) => {
          if (action !== 'plan-manifest' || newPlan) return;
          newPlan = planUuid(2);
          await addPlan(serverDb, app, 2);
          storeFromOtherProcess(app.uuid, newPlan);
        };
        await addPlan(serverDb, app, 3);

        expect(await refresh()).toMatchObject([{ state: 'updated', deletedPlans: 0 }]);
        expect(manifestCount()).toBe(2);
        expect(getPlanByUuid(localDb, planUuid(2))).not.toBeNull();
        expectCopied(app);
      });

      test('its data stays when the last pass runs without the generation check', async () => {
        const planA = await addPlan(serverDb, app, 1);
        const removed = await addPlan(serverDb, app, 50);
        await refresh();
        await writePlanDelete(serverDb, CONFIG, app.uuid, { planUuid: removed });
        await setDetails(serverDb, app, planA, 'Version 0');
        let version = 0;
        afterAnswer = async () => {
          // After each answer, plan A is newer than in the answer, and there is a new plan.
          version += 1;
          await setDetails(serverDb, app, planA, `Version ${version}`);
          storeFromOtherProcess(app.uuid, planA);
          storeFromOtherProcess(app.uuid, await addPlan(serverDb, app, 100 + version));
        };

        expect(await refresh()).toMatchObject([{ state: 'partial', deletedPlans: 0 }]);
        // The first manifest, three restarts, and the last pass.
        expect(manifestCount()).toBe(5);
        expect(getPlanByUuid(localDb, planA)?.details).toBe(`Version ${version}`);
        for (let number = 1; number <= version; number += 1) {
          expect(getPlanByUuid(localDb, planUuid(100 + number))).not.toBeNull();
        }
        expect(getPlanByUuid(localDb, removed)).not.toBeNull();
        expect(getPlanCopyProject(localDb, app.uuid)).toMatchObject({
          version: null,
          last_refreshed_at: expect.any(String),
        });

        afterAnswer = null;
        expect(await refresh()).toMatchObject([{ state: 'updated', deletedPlans: 1 }]);
        expectCopied(app);
      });

      test('a project that it stores after the request is not removed', async () => {
        await addPlan(serverDb, app, 1);
        const tool = addProject(localDb, TOOL_ID, 'Tool');
        addWorkspace(tool, 'tool');
        afterAnswer = async (action) => {
          if (action !== 'plan-manifest' || getProjectByUuid(serverDb, tool.uuid)) return;
          const created = addProject(serverDb, TOOL_ID, 'Tool', { uuid: tool.uuid });
          storeFromOtherProcess(tool.uuid, await addPlan(serverDb, created, 2));
        };
        await refresh();
        expect(getPlanByUuid(localDb, planUuid(2))).not.toBeNull();
        expect(localProject(tool.uuid)).toMatchObject({ name: 'Tool', origin: 'created' });
        expect(getPlanCopyProject(localDb, tool.uuid).generation).toBeGreaterThan(0);
      });
    });
  });
});
