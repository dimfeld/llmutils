import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { loadProjectState, loadVersionedPlanSnapshots } from '../../lib/server/runner_plan_api.js';
import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { log, warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { revokeHost } from '../db/host.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject, getProjectByUuid, listProjects, type Project } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import { getJobById, getJobByUuid, recordJobStart } from '../db/job.js';
import { attachPlanServer } from '../plan_server/mode.js';
import type { PlanSnapshotsRequest } from '../plan_server/api_schema.js';
import { program } from '../tim.js';
import { handleRunnerRefreshCommand, writeRunnerConfig } from './runner.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn() };
});

const APP_ID = 'github.com__acme__app';
const REPLACE_TEXT =
  'This replaces the local plan data on this machine with the data of the server.';
const command = { opts: () => ({}) };

function planUuid(number: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(number).padStart(12, '0')}`;
}

function projectData(db: Database, projectUuid: string): unknown {
  const project = getProjectByUuid(db, projectUuid);
  if (!project) return null;
  const { project: metadata, settings, planVersions } = loadProjectState(db, project);
  const plans = loadVersionedPlanSnapshots(db, project.id, [...planVersions.keys()]);
  // The config loader stores the remote URL of the checkout in the local project row.
  const { remoteUrl: _remoteUrl, remoteLabel: _remoteLabel, ...shared } = metadata.project;
  return { shared, settings, plans };
}

function loggedText(): string {
  return vi
    .mocked(log)
    .mock.calls.map((call) => call.join(' '))
    .join('\n');
}

test('`tim runner refresh` has --full, and its help says that it replaces local data', () => {
  const refresh = program.commands
    .find((entry) => entry.name() === 'runner')
    ?.commands.find((entry) => entry.name() === 'refresh');
  expect(refresh?.description()).toContain('Replace the local plan data on this machine');
  expect(refresh?.description()).toContain('Local plan changes are lost');
  expect(refresh?.options.map((option) => option.long)).toEqual(['--full']);
});

describe('handleRunnerRefreshCommand', () => {
  let tempDir: string;
  let serverDb: Database;
  let server: RunnerTestServer;
  let app: Project;
  let originalCwd: string;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.mocked(log).mockClear();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-refresh-')));
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '1');
    vi.stubEnv('TIM_RUNNER_SERVER_URL', '');
    vi.stubEnv('TIM_RUNNER_TOKEN', '');
    serverDb = openDatabase(':memory:');
    server = new RunnerTestServer(serverDb);
    await writeRunnerConfig({
      server: server.url,
      hostId: 'laptop',
      token: server.addHost('laptop', 'Laptop'),
    });
    app = getOrCreateProject(serverDb, APP_ID, { origin: 'created', name: 'App' });
    for (const number of [1, 2]) addPlan(serverDb, app, number, 'Server title');
    originalCwd = process.cwd();
    process.chdir(
      await createCheckout(path.join(tempDir, 'app'), 'https://github.com/acme/app.git')
    );
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.unstubAllGlobals();
    server.stop();
    serverDb.close(false);
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function addPlan(db: Database, project: Project, number: number, title: string): void {
    nonSyncedUpsertPlan(db, project.id, { uuid: planUuid(number), planId: number, title });
  }

  function expectCopied(): void {
    expect(projectData(getDatabase(), app.uuid)).toEqual(projectData(serverDb, app.uuid));
  }

  test('copies the plan data and shows the result of each project', async () => {
    const local = getOrCreateProject(getDatabase(), APP_ID, { origin: 'created' });
    addPlan(getDatabase(), local, 1, 'Old title');
    addPlan(getDatabase(), local, 9, 'Only on the laptop');
    const gone = getOrCreateProject(getDatabase(), 'github.com__acme__gone', {
      origin: 'created',
      name: 'Gone',
    });
    addPlan(getDatabase(), gone, 7, 'Not on the server');
    recordWorkspace(getDatabase(), {
      projectId: gone.id,
      workspacePath: path.join(tempDir, 'gone'),
    });

    await handleRunnerRefreshCommand({}, command);

    expectCopied();
    const [firstLine] = vi.mocked(log).mock.calls[0];
    expect(firstLine).toContain(server.url);
    expect(firstLine).toContain(REPLACE_TEXT);
    expect(loggedText()).toContain('App: stored 2 plans, deleted 1 plan');
    expect(loggedText()).toMatch(
      /Gone: not on the server\. Its local plans were removed \(deleted 1 plan\)\..*`tim project create --server`/
    );
    expect(listProjects(serverDb)).toHaveLength(1);

    vi.mocked(log).mockClear();
    await handleRunnerRefreshCommand({}, command);
    expect(loggedText()).toContain('App: no changes');
  });

  test('first sends the results, and shows how many were sent', async () => {
    const db = getDatabase();
    attachPlanServer(db, server.createPlanClient('laptop'));
    const uuids = [1, 2].map(() => getJobById(db, recordJobStart(db, { jobType: 'agent' }))!.uuid);
    // The server refuses the second job, because it has its own job with this UUID.
    const own = recordJobStart(serverDb, { jobType: 'proof' });
    serverDb.run('UPDATE job SET uuid = ? WHERE id = ?', [uuids[1], own]);

    await handleRunnerRefreshCommand({}, command);
    expect(loggedText()).toContain('Results of this machine: 1 sent, 0 pending, 1 refused.');
    expect(getJobByUuid(serverDb, uuids[0])).toMatchObject({ host_id: 'laptop' });
    expect(vi.mocked(warn).mock.calls.flat().join('\n')).toContain(
      `job ${uuids[1]} to the tim server: Job ${uuids[1]} belongs to a different machine`
    );
    expectCopied();
  });

  test('without the server, the results stay pending and the refresh gives its error', async () => {
    const db = getDatabase();
    attachPlanServer(db, server.createPlanClient('laptop'));
    recordJobStart(db, { jobType: 'agent' });
    server.stop();
    await expect(handleRunnerRefreshCommand({}, command)).rejects.toThrow(
      'Cannot reach the tim server'
    );
    expect(loggedText()).toContain('Results of this machine: 0 sent, 1 pending, 0 refused.');
  });

  test('--full gets all plans again and removes local changes', async () => {
    await handleRunnerRefreshCommand({}, command);
    getDatabase().run("UPDATE plan SET title = 'Local title'");
    await handleRunnerRefreshCommand({ full: true }, command);
    expect(loggedText()).toContain('App: stored 2 plans, deleted 0 plans');
    expectCopied();
  });

  test('a refresh that stops says that the copy is not complete, and the next one continues', async () => {
    for (let number = 3; number <= 120; number += 1) addPlan(serverDb, app, number, 'Server title');
    const realFetch = globalThis.fetch;
    const requestedPlans: string[][] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit): Promise<Response> => {
      if (url.endsWith('/plan-snapshots')) {
        const body = JSON.parse(init.body as string) as PlanSnapshotsRequest;
        requestedPlans.push(body.planUuids);
        if (requestedPlans.length === 2) throw new Error('Connection lost');
      }
      return realFetch(url, init);
    });

    await expect(handleRunnerRefreshCommand({}, command)).rejects.toThrow(
      /copy of the plan data is not complete\..*Connection lost\nRun `tim runner refresh` again/
    );
    await handleRunnerRefreshCommand({}, command);
    expect(requestedPlans.map((plans) => plans.length)).toEqual([100, 20, 20]);
    expect(requestedPlans[2]).toEqual(requestedPlans[1]);
    expectCopied();
  });

  describe('without access to the server', () => {
    async function expectRefused(message: string | RegExp): Promise<void> {
      const local = getOrCreateProject(getDatabase(), APP_ID, { origin: 'created' });
      addPlan(getDatabase(), local, 9, 'Only on the laptop');
      const before = projectData(getDatabase(), local.uuid);
      const err = await handleRunnerRefreshCommand({}, command).catch((error: unknown) => error);
      expect((err as Error).message).toMatch(message);
      expect((err as Error).message).not.toContain('not complete');
      expect(projectData(getDatabase(), local.uuid)).toEqual(before);
    }

    test('no runner config shows the configure command', async () => {
      await fs.rm(path.join(tempDir, 'config', 'tim', 'config.yml'));
      clearAllTimCaches();
      await expectRefused(/tim runner configure --server <url>/);
    });

    test('a stopped server is named', async () => {
      server.stop();
      await expectRefused(
        new RegExp(`Cannot reach the tim server at ${server.url.replace('ws:', 'http:')}`)
      );
    });

    test('a revoked token gives the message of the server', async () => {
      revokeHost(serverDb, 'laptop');
      await expectRefused(/^The token of host Laptop was revoked\./);
    });
  });
});
