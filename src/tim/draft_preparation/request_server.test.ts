import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  refreshPrStatus: vi.fn(),
  detectExistingPrUrl: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../db/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/database.js')>()),
  getDatabase: () => mocks.db,
}));
vi.mock('../../common/github/pr_status_service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/github/pr_status_service.js')>()),
  refreshPrStatus: mocks.refreshPrStatus,
}));
vi.mock('../commands/create_pr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/create_pr.js')>()),
  detectExistingPrUrl: mocks.detectExistingPrUrl,
}));
vi.mock('../assignments/workspace_identifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../assignments/workspace_identifier.js')>()),
  getRepositoryIdentity: async () => ({ repositoryId: 'github.com__example__repo' }),
}));
vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: mocks.log,
  warn: mocks.warn,
}));

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { handlePrPrepareCommand } from '../commands/pr.js';
import { openDatabase } from '../db/database.js';
import { listActivePrDraftPreparations } from '../db/pr_draft_preparation.js';
import { enrollPrShepherd, removePrShepherd } from '../db/pr_shepherd.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import { getOrCreateProject, type Project } from '../db/project.js';
import { setProjectSetting } from '../db/project_settings.js';
import { insertProofRun, readLatestProofRun } from '../db/proof_run.js';
import { recordWorkspace } from '../db/workspace.js';
import { getPlanServer } from '../plan_server/mode.js';
import { listPendingResults } from '../results/pending.js';
import { addFixturePr, fixturePrUrl } from '../shepherd_bot/test_fixtures.js';
import { requestDraftPreparation } from './request.js';
import { DRAFT_PREPARATION_SETTING_KEY } from './settings.js';

const HOST_RUN_ID = '5b0f4a3e-7c0d-4a1e-9b8a-2f6d1c9e7a10';

describe('draft preparation from a remote host', () => {
  let server: PlanServerFixture;
  let host: Database;
  let project: Project;
  let hostProjectId: number;
  let planUuid: string;
  /** The PRs on GitHub. A refresh on the server stores them. */
  let github: Map<number, Parameters<typeof addFixturePr>[2]>;

  beforeEach(async () => {
    server = new PlanServerFixture();
    project = server.addProject('github.com__example__repo', 'Fixture repo');
    planUuid = await server.addPlan(project, 17);
    recordWorkspace(server.db, {
      projectId: project.id,
      workspacePath: '/server/repo',
      workspaceType: 'primary',
    });
    host = openDatabase(':memory:');
    mocks.db = host;
    hostProjectId = getOrCreateProject(host, project.repository_id, {
      origin: 'created',
      uuid: project.uuid,
    }).id;
    await server.adoptLocalData(host);
    setSetting(true);

    github = new Map();
    mocks.log.mockReset();
    mocks.warn.mockReset();
    mocks.detectExistingPrUrl.mockReset().mockResolvedValue(null);
    mocks.refreshPrStatus.mockReset().mockImplementation(async (db: Database, prUrl: string) => {
      const prNumber = Number(prUrl.split('/').at(-1));
      if (!github.has(prNumber)) throw new Error(`PR ${prNumber} not found`);
      addFixturePr(db, prNumber, github.get(prNumber));
      return getPrStatusByUrl(db, prUrl);
    });
  });

  afterEach(() => {
    host.close(false);
    server.close();
  });

  function setSetting(enabled: boolean): void {
    setProjectSetting(server.db, project.id, DRAFT_PREPARATION_SETTING_KEY, { enabled });
    setProjectSetting(host, hostProjectId, DRAFT_PREPARATION_SETTING_KEY, { enabled });
  }

  async function agentRun(prNumbers: number[]): Promise<void> {
    await requestDraftPreparation({
      plan: { uuid: planUuid, status: 'needs_review', branch: 'plan-branch' },
      prUrls: prNumbers.map(fixturePrUrl),
      baseDir: '/workspace',
    });
  }

  function queueProofRun(): void {
    insertProofRun(host, {
      runId: HOST_RUN_ID,
      planUuid,
      projectId: hostProjectId,
      overall: 'passed',
      result: { scenarios: [] },
      checkedCommit: null,
      baseCommit: null,
    });
  }

  function send(prNumbers: number[], options: { manual?: boolean; plan?: string | null } = {}) {
    return getPlanServer(host)!.requestDraftPreparation({
      projectUuid: project.uuid,
      prUrls: prNumbers.map(fixturePrUrl),
      planUuid: options.plan === undefined ? planUuid : options.plan,
      manual: options.manual ?? false,
    });
  }

  function expectNoHostRows(): void {
    expect(listActivePrDraftPreparations(host)).toEqual([]);
  }

  function messages(mock: typeof mocks.log): string {
    return mock.mock.calls.map((call) => call.join(' ')).join('\n');
  }

  test('an agent run sends its proof result first, and only the server gets the rows', async () => {
    github.set(1, { draft: true });
    github.set(2, { draft: true });
    queueProofRun();
    let proofRunAtRequest: unknown;
    server.beforeRequest = (action) => {
      if (action === 'draft-preparation') {
        proofRunAtRequest = readLatestProofRun(server.db, planUuid);
      }
    };

    await agentRun([1, 2]);

    expect(proofRunAtRequest).toMatchObject({ run: { runId: HOST_RUN_ID } });
    const rows = listActivePrDraftPreparations(server.db);
    expect(rows.map((row) => row.pr_url)).toEqual([1, 2].map(fixturePrUrl));
    expect(rows.map((row) => row.plan_uuid)).toEqual([planUuid, planUuid]);
    expect(new Set(rows.map((row) => row.batch_id)).size).toBe(1);
    expectNoHostRows();
    expect(messages(mocks.log)).toContain('Requested the draft preparation of 2 pull requests.');
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  test('a pending result that the server refuses does not stop the request', async () => {
    github.set(1, { draft: true });
    // The server has this run ID for a different plan, so it refuses the run of the host.
    insertProofRun(server.db, {
      runId: HOST_RUN_ID,
      planUuid: await server.addPlan(project, 18),
      projectId: project.id,
      overall: 'passed',
      result: { scenarios: [] },
      checkedCommit: null,
      baseCommit: null,
    });
    queueProofRun();

    await agentRun([1]);

    expect(messages(mocks.warn)).toContain('belongs to a different plan');
    expect(listPendingResults(host)).toHaveLength(1);
    expect(listActivePrDraftPreparations(server.db)).toHaveLength(1);
    expect(messages(mocks.log)).toContain('Requested the draft preparation of 1 pull request.');
  });

  test.each([
    ['with', true],
    ['without', false],
  ])('a server that is down, %s pending results, only gives a warning', async (_name, pending) => {
    github.set(1, { draft: true });
    if (pending) queueProofRun();
    server.mode = 'down';

    await agentRun([1]);

    expect(messages(mocks.warn)).toContain('draft preparation');
    expect(messages(mocks.warn)).toContain(`tim pr prepare ${fixturePrUrl(1)}`);
    expect(messages(mocks.log)).not.toContain('Requested');
    expect(server.requests.includes('draft-preparation')).toBe(!pending);
    expect(listActivePrDraftPreparations(server.db)).toEqual([]);
    expectNoHostRows();
  });

  test('the server uses its own setting, and repeated requests add no row', async () => {
    github.set(1, { draft: true });
    setSetting(false);
    expect(await send([1])).toMatchObject({ count: 0 });
    expect(listActivePrDraftPreparations(server.db)).toEqual([]);

    expect(await send([1], { manual: true, plan: null })).toEqual({
      ok: true,
      count: 1,
      hasServerLocation: true,
    });
    expect(await send([1], { manual: true, plan: null })).toMatchObject({ count: 0 });
    expect(listActivePrDraftPreparations(server.db)).toHaveLength(1);
  });

  test('refuses a removed PR, an unknown project or plan, and a GitHub error', async () => {
    github.set(1, { draft: true });
    const removedId = addFixturePr(server.db, 1, { draft: true });
    enrollPrShepherd(server.db, removedId, 'manual');
    removePrShepherd(server.db, removedId);

    await expect(send([1], { manual: true })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('removed from Shepherd'),
    });
    await expect(send([1], { plan: 'no-such-plan' })).rejects.toMatchObject({ status: 404 });
    await expect(
      getPlanServer(host)!.requestDraftPreparation({
        projectUuid: 'no-such-project',
        prUrls: [fixturePrUrl(1)],
        planUuid: null,
        manual: true,
      })
    ).rejects.toMatchObject({ status: 404 });
    await expect(send([2])).rejects.toThrow('PR 2 not found');
    expect(listActivePrDraftPreparations(server.db)).toEqual([]);
  });

  test('tim pr prepare queues on the server, and tells a repeat and a missing location', async () => {
    github.set(1, { draft: true });
    server.db.run('DELETE FROM workspace');
    setSetting(false);

    await handlePrPrepareCommand(fixturePrUrl(1), {});
    expect(messages(mocks.log)).toContain(`Queued draft preparation for ${fixturePrUrl(1)}.`);
    expect(messages(mocks.log)).toContain('only after the project has a location');

    await handlePrPrepareCommand(fixturePrUrl(1), {});
    expect(messages(mocks.log)).toContain('Draft preparation already exists');
    expect(listActivePrDraftPreparations(server.db)).toHaveLength(1);
    expectNoHostRows();
  });

  test('tim pr prepare fails with the error of the server', async () => {
    github.set(1, { draft: false });
    await expect(handlePrPrepareCommand(fixturePrUrl(1), {})).rejects.toThrow(
      'Preparation requires an open draft PR'
    );

    server.mode = 'down';
    await expect(handlePrPrepareCommand(fixturePrUrl(1), {})).rejects.toThrow('is not available');
    expect(mocks.log).not.toHaveBeenCalled();
    expectNoHostRows();
  });
});
