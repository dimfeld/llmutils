import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { IssueTrackerClient } from '../../common/issue_tracker/types.js';
import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { clearAllTimCaches } from '../../testing.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { handleAddCommand } from '../commands/add.js';
import {
  reserveImportedPlanStartId,
  writeImportedPlansToDbTransactionally,
} from '../commands/import/import_helpers.js';
import { importSingleIssue } from '../commands/import/import.js';
import { handlePromoteCommand } from '../commands/promote.js';
import { getDefaultConfig } from '../configSchema.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { getPlanByUuid, getPlansByProject } from '../db/plan.js';
import { getPlanCopyProject } from '../db/plan_copy.js';
import {
  getOrCreateProject,
  getProject,
  getProjectByUuid,
  listProjects,
  type Project,
} from '../db/project.js';
import { setProjectHostLocation } from '../db/project_host_location.js';
import { getWorkspaceByPath } from '../db/workspace.js';
import { resolveOrCreateProjectContext } from '../plan_materialize.js';
import type { PlanSchema } from '../planSchema.js';
import { createPlanStub, writeNewPlan } from '../plans/new_plan.js';
import { writePlanCreate, writePlanPatchTextFromCurrent } from '../sync/write_router.js';
import { createPlanTool } from '../tools/create_plan.js';
import { createCleanupPlan } from '../utils/cleanup_plan_creator.js';
import { PlanServerUnavailableError } from './client.js';
import { attachPlanServer } from './mode.js';
import { reservePlanIds, resolveProjectForPlanWrite } from './project.js';
import { refreshPlanData } from './refresh.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn() };
});

// The import asks which parts of the issue it must use.
vi.mock('@inquirer/prompts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inquirer/prompts')>();
  return { ...actual, checkbox: vi.fn(async () => [0]) };
});

const ORIGIN = 'https://github.com/acme/app.git';
const APP_ID = 'github.com__acme__app';
const CONFIG = getDefaultConfig();
const addCommand = { parent: { opts: (): { config?: string } => ({}) } };

describe('plan creation with a plan server', () => {
  let tempDir: string;
  let repo: string;
  let originalCwd: string;
  let serverDb: Database;
  let server: RunnerTestServer;
  /** The database of the commands. It is the copy on the host `laptop`. */
  let db: Database;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-project-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    repo = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
    await fs.mkdir(path.join(repo, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(repo, '.tim', 'config', 'tim.yml'), '{}\n');
    originalCwd = process.cwd();
    process.chdir(repo);
    serverDb = openDatabase(':memory:');
    server = new RunnerTestServer(serverDb);
    db = getDatabase();
    attachPlanServer(db, server.createPlanClient('laptop'));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    server.stop();
    serverDb.close(false);
    closeDatabaseForTesting();
    clearAllTimCaches();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function addServerProject(
    options: Partial<Parameters<typeof getOrCreateProject>[2]> = {},
    repositoryId = APP_ID
  ): Project {
    return getOrCreateProject(serverDb, repositoryId, { origin: 'created', ...options });
  }

  async function addServerPlan(project: Project, numericPlanId: number): Promise<string> {
    const planUuid = crypto.randomUUID();
    await writePlanCreate(serverDb, CONFIG, {
      projectUuid: project.uuid,
      planUuid,
      numericPlanId,
      title: `Plan ${numericPlanId}`,
      details: 'First text',
      tasks: [{ title: 'Task 1', description: 'Do it', done: false }],
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: [],
      dependencies: [],
    });
    return planUuid;
  }

  /** The projects and plans of the two machines. */
  function dump(): unknown {
    return [serverDb, db].map((database) =>
      ['project', 'plan', 'plan_task'].map((table) =>
        database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
      )
    );
  }

  function identity(cwd = repo): ReturnType<typeof getRepositoryIdentity> {
    return getRepositoryIdentity({ cwd, db });
  }

  function add(title: string, options: Parameters<typeof handleAddCommand>[1] = {}): Promise<void> {
    return handleAddCommand([title], options, addCommand);
  }

  function refreshApp(): Promise<unknown> {
    return refreshPlanData(db, { projects: [{ repositoryId: APP_ID }] });
  }

  async function expectNotOnServer(run: () => Promise<unknown>, label: string): Promise<void> {
    const before = dump();
    const err = await run().catch((error: unknown) => error as Error);
    expect(err).toBeInstanceOf(Error);
    const { message } = err as Error;
    for (const text of [label, '`tim project create --server`', '`tim project location add`']) {
      expect(message).toContain(text);
    }
    expect(dump()).toEqual(before);
  }

  describe('resolveProjectForPlanWrite and reservePlanIds', () => {
    test('two hosts that reserve at the same time get different IDs', async () => {
      const project = addServerProject();
      await addServerPlan(project, 7);
      const otherDb = openDatabase(':memory:');
      attachPlanServer(otherDb, server.createPlanClient('desktop'));
      try {
        const repository = await identity();
        const ranges = await Promise.all(
          [db, otherDb, db, otherDb].map((host) => reservePlanIds(host, repository, 0, 2))
        );
        const ids = ranges.flatMap(({ startId, endId }) => [startId, endId]);
        expect(ids.toSorted((a, b) => a - b)).toEqual([8, 9, 10, 11, 12, 13, 14, 15]);
      } finally {
        otherDb.close(false);
      }
    });

    test('a project that is only on the server is found after a refresh', async () => {
      const project = addServerProject();
      const planUuid = await addServerPlan(project, 1);
      expect((await resolveProjectForPlanWrite(db, await identity())).uuid).toBe(project.uuid);
      expect(getPlanByUuid(db, planUuid)?.plan_id).toBe(1);
    });

    test('a copy without a complete refresh is refreshed first', async () => {
      const project = addServerProject();
      const planUuid = await addServerPlan(project, 1);
      // This gets the metadata of all projects, but the plans of none.
      await refreshPlanData(db, { projects: [] });
      expect(getProject(db, APP_ID)?.uuid).toBe(project.uuid);
      expect(getPlanCopyProject(db, project.uuid).last_refreshed_at).toBeNull();

      await resolveProjectForPlanWrite(db, await identity());
      expect(getPlanByUuid(db, planUuid)).not.toBeNull();
    });

    test('a project that is not on the server is refused, also with a local record', async () => {
      const repository = await identity();
      await expectNotOnServer(() => resolveProjectForPlanWrite(db, repository), APP_ID);
      expect(listProjects(db)).toEqual([]);

      getOrCreateProject(db, APP_ID, { origin: 'discovered' });
      await expectNotOnServer(() => resolveProjectForPlanWrite(db, repository), APP_ID);
      await expectNotOnServer(() => reservePlanIds(db, repository, 0), APP_ID);
    });

    test('a stopped server gives an unavailable error', async () => {
      addServerProject();
      const repository = await identity();
      server.stop();
      await expect(resolveProjectForPlanWrite(db, repository)).rejects.toThrow(
        PlanServerUnavailableError
      );
    });

    test('an unregistered directory finds the project with a location on this host', async () => {
      const notes = path.join(tempDir, 'notes');
      await fs.mkdir(notes);
      const uuid = crypto.randomUUID();
      const project = addServerProject({ kind: 'directory', uuid }, `local__${uuid}`);
      const planUuid = await addServerPlan(project, 1);
      const repository = await identity(notes);
      expect(repository.source).toBe('unregistered');
      // The metadata of all projects, so that the next refresh changes nothing.
      await refreshPlanData(db, { projects: [] });
      await expectNotOnServer(() => resolveProjectForPlanWrite(db, repository), notes);

      setProjectHostLocation(serverDb, {
        projectId: project.id,
        hostId: 'laptop',
        path: notes,
        state: 'ready',
      });
      expect((await resolveProjectForPlanWrite(db, repository)).uuid).toBe(uuid);
      expect(getPlanByUuid(db, planUuid)).not.toBeNull();
      expect(listProjects(db)).toHaveLength(1);
      // The context of a creator must not keep the old identity.
      const context = await resolveOrCreateProjectContext(notes, repository);
      expect(context.repository).toMatchObject({ source: 'local', repositoryId: `local__${uuid}` });
    });

    test('without a plan server, the project is created and the IDs are local', async () => {
      const localDb = openDatabase(':memory:');
      try {
        const repository = await identity();
        const project = await resolveProjectForPlanWrite(localDb, repository);
        expect(project).toMatchObject({ repository_id: APP_ID, origin: 'created' });
        expect(await reservePlanIds(localDb, repository, 4, 2)).toEqual({ startId: 5, endId: 6 });
        expect(listProjects(serverDb)).toEqual([]);
      } finally {
        localDb.close(false);
      }
    });
  });

  describe('creators', () => {
    const issueTracker = {
      fetchIssue: async () => ({
        issue: {
          id: '5',
          number: 5,
          title: 'Imported issue',
          htmlUrl: 'https://github.com/acme/app/issues/5',
          state: 'open',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        comments: [],
      }),
    } as unknown as IssueTrackerClient;

    const creators: Array<[string, () => Promise<unknown>]> = [
      ['tim add', () => add('New')],
      ['tim add with a parent', () => add('New', { parent: 1 })],
      [
        'the create-plan tool',
        () => createPlanTool({ title: 'New', parent: 1 }, { config: CONFIG, gitRoot: repo }),
      ],
      ['tim promote', () => handlePromoteCommand(['1.1'], {})],
      ['the import of an issue', () => importSingleIssue('5', repo, issueTracker, {}, new Map())],
      [
        'an import batch',
        async () => {
          const id = await reserveImportedPlanStartId(repo, 1);
          const plan: PlanSchema = { id, title: 'New', status: 'pending', tasks: [] };
          await writeImportedPlansToDbTransactionally(repo, [{ plan, filePath: null }]);
        },
      ],
      [
        'a cleanup plan',
        () =>
          createCleanupPlan(1, [
            { id: 'issue-1', severity: 'major', category: 'bug', content: 'Fix it' },
          ]),
      ],
      [
        'createPlanStub() with writeNewPlan()',
        async () => {
          const projectContext = await resolveOrCreateProjectContext(repo);
          const plan = await createPlanStub(db, projectContext, { title: 'New' });
          await writeNewPlan(plan, { config: CONFIG, repoRoot: repo, projectContext });
        },
      ],
    ];

    test.each(creators)('%s uses an ID of the server with an old copy', async (_name, create) => {
      const project = addServerProject();
      const first = await addServerPlan(project, 1);
      await refreshApp();
      const earlier = [first, await addServerPlan(project, 2), await addServerPlan(project, 3)];

      await create();

      const created = getPlansByProject(serverDb, project.id).filter(
        ({ uuid }) => !earlier.includes(uuid)
      );
      expect(created).toHaveLength(1);
      // The engine would also correct a duplicate ID. Only a reservation increases the counter once.
      expect(created[0].plan_id).toBe(4);
      expect(getProjectByUuid(serverDb, project.uuid)?.highest_plan_id).toBe(4);
      expect(getPlanByUuid(db, created[0].uuid)?.plan_id).toBe(4);
    });

    test.each(creators)('%s changes nothing without a server project', async (_name, create) => {
      await expectNotOnServer(create, APP_ID);
      expect(listProjects(serverDb)).toEqual([]);
    });

    test('a cleanup plan does not revert a newer state of the parent', async () => {
      const project = addServerProject();
      const parent = await addServerPlan(project, 1);
      await refreshApp();
      await writePlanPatchTextFromCurrent(
        serverDb,
        CONFIG,
        project.uuid,
        parent,
        'details',
        'New text from the server'
      );
      await createCleanupPlan(1, [
        { id: 'issue-1', severity: 'major', category: 'bug', content: 'Fix it' },
      ]);
      expect(getPlanByUuid(serverDb, parent)?.details).toBe('New text from the server');
      expect(getPlanByUuid(db, parent)?.details).toBe('New text from the server');
    });

    test('with a stopped server, no plan is created', async () => {
      const project = addServerProject();
      await addServerPlan(project, 1);
      await refreshApp();
      const before = dump();
      attachPlanServer(
        db,
        server.createPlanClient('laptop', { writeRetry: { totalMs: 300, retryDelaysMs: [50] } })
      );
      server.stop();
      const serverUrl = server.url.replace('ws:', 'http:');
      for (const create of [
        (): Promise<unknown> => add('New'),
        (): Promise<unknown> =>
          createCleanupPlan(1, [
            { id: 'issue-1', severity: 'major', category: 'bug', content: 'Fix it' },
          ]),
      ]) {
        const err = await create().catch((error: unknown) => error as Error);
        expect(err).toBeInstanceOf(PlanServerUnavailableError);
        expect((err as Error).message).toContain(serverUrl);
        expect((err as Error).message).toContain('it did not create the plan');
      }
      expect(dump()).toEqual(before);
    });

    test('the first plan promotes a discovered project of the server', async () => {
      const discovered = addServerProject({ origin: 'discovered' });
      expect(discovered.name).toBeNull();
      await add('First');
      for (const database of [serverDb, db]) {
        expect(getProjectByUuid(database, discovered.uuid)).toMatchObject({
          origin: 'created',
          name: 'acme/app',
        });
        expect(listProjects(database)).toHaveLength(1);
      }
    });

    test('a plan in a new directory project leaves one project on the host', async () => {
      const notes = path.join(tempDir, 'notes');
      await fs.mkdir(notes);
      process.chdir(notes);
      const uuid = crypto.randomUUID();
      const project = addServerProject({ kind: 'directory', uuid }, `local__${uuid}`);
      setProjectHostLocation(serverDb, {
        projectId: project.id,
        hostId: 'laptop',
        path: notes,
        state: 'ready',
      });
      await add('Note');
      expect(getPlansByProject(serverDb, project.id)).toMatchObject([{ plan_id: 1 }]);
      expect(listProjects(db).map((row) => row.uuid)).toEqual([uuid]);
      expect(getWorkspaceByPath(db, notes)).not.toBeNull();
    });
  });
});
