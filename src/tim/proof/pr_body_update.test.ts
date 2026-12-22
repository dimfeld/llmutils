import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { getOctokit } from '../../common/github/octokit.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { linkPlanToPrs, upsertPrStatus } from '../db/pr_status.js';
import { getPrStatusContent } from '../db/pr_status_content.js';
import { insertProofRun } from '../db/proof_run.js';
import { getOrCreateProject } from '../db/project.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { setProofBlocks } from './pr_body.js';
import { updateProofResultInPr } from './pr_body_update.js';
import type { StoredProofResult } from './results_schema.js';

vi.mock('../../common/github/octokit.js', () => ({ getOctokit: vi.fn() }));
vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
  warn: vi.fn(),
}));

const PLAN = { uuid: '44444444-4444-4444-8444-444444444444', branch: 'feature/top' };
const RESULT: StoredProofResult = {
  scenarios: [
    {
      id: 'AS-1',
      source: 'acceptance',
      title: 'An order is stored',
      checks: [{ title: 'Order is in the list', state: 'fail' }],
    },
  ],
};

describe('updateProofResultInPr', () => {
  let tempDir: string;
  let projectId: number;
  let bodies: Record<number, string | null>;
  const get = vi.fn(async ({ pull_number }: { pull_number: number }) => ({
    data: { body: bodies[pull_number] },
  }));
  const update = vi.fn(async ({ pull_number, body }: { pull_number: number; body: string }) => {
    bodies[pull_number] = body;
  });

  /** Stores an open PR that is linked to the plan. Returns its ID. */
  function addPr(prNumber: number, headBranch: string, baseBranch: string, state = 'open'): number {
    const db = getDatabase();
    const { id } = upsertPrStatus(db, {
      prUrl: `https://github.com/acme/repo/pull/${prNumber}`,
      owner: 'acme',
      repo: 'repo',
      prNumber,
      state,
      draft: false,
      headBranch,
      baseBranch,
      lastFetchedAt: new Date().toISOString(),
    }).status;
    linkPlanToPrs(db, PLAN.uuid, [id], 'auto');
    return id;
  }

  function storeResult(result: StoredProofResult): void {
    insertProofRun(getDatabase(), {
      runId: crypto.randomUUID(),
      planUuid: PLAN.uuid,
      projectId,
      overall: 'failed',
      result,
      checkedCommit: null,
      baseCommit: null,
    });
  }

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-pr-body-'));
    vi.stubEnv('XDG_CONFIG_HOME', tempDir);
    vi.clearAllMocks();
    bodies = {};
    vi.mocked(getOctokit).mockReturnValue({
      rest: { pulls: { get, update } },
    } as unknown as ReturnType<typeof getOctokit>);
    const db = getDatabase();
    projectId = getOrCreateProject(db, 'proof-pr-body', { origin: 'created' }).id;
    nonSyncedUpsertPlan(db, projectId, { uuid: PLAN.uuid, planId: 1, title: 'Plan' });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('writes the newest result, stores the body, and does not write it again', async () => {
    const id = addPr(1, PLAN.branch, 'main');
    storeResult({ scenarios: [] });
    storeResult(RESULT);
    bodies[1] = 'Summary';

    await updateProofResultInPr(PLAN);
    expect(bodies[1]).toBe(setProofBlocks('Summary', RESULT));
    expect(getPrStatusContent(getDatabase(), id)?.body).toBe(bodies[1]);

    await updateProofResultInPr(PLAN);
    expect(update).toHaveBeenCalledTimes(1);
  });

  test('a PR without a description gets the blocks', async () => {
    addPr(1, PLAN.branch, 'main');
    storeResult(RESULT);
    bodies[1] = null;
    await updateProofResultInPr(PLAN);
    expect(bodies[1]).toBe(setProofBlocks('', RESULT));
  });

  test('in a split stack, only the top PR has the blocks', async () => {
    addPr(1, PLAN.branch, 'feature/middle');
    addPr(2, 'feature/middle', 'feature/low');
    addPr(3, 'feature/low', 'main');
    storeResult(RESULT);
    bodies = { 1: 'Top', 2: setProofBlocks('Middle', RESULT), 3: 'Low' };

    await updateProofResultInPr(PLAN);
    expect(bodies).toEqual({ 1: setProofBlocks('Top', RESULT), 2: 'Middle', 3: 'Low' });
    expect(update).toHaveBeenCalledTimes(2);
  });

  test('sends no request without a structured result', async () => {
    addPr(1, PLAN.branch, 'main');
    await updateProofResultInPr(PLAN);
    expect(getOctokit).not.toHaveBeenCalled();
  });

  test('uses a proof result that only exists on the server', async () => {
    const server = new PlanServerFixture();
    try {
      const prNumber = 1;
      addPr(prNumber, PLAN.branch, 'main');
      await server.adoptLocalData(getDatabase());
      const plan = server.readPlan(PLAN.uuid);
      insertProofRun(server.db, {
        runId: '77777777-7777-4777-8777-777777777777',
        planUuid: PLAN.uuid,
        projectId: plan.project_id,
        overall: 'failed',
        result: RESULT,
        checkedCommit: null,
        baseCommit: null,
      });
      bodies[prNumber] = 'Summary';

      await updateProofResultInPr(PLAN);

      expect(bodies[prNumber]).toBe(setProofBlocks('Summary', RESULT));
    } finally {
      server.close();
    }
  });

  test('sends no request without an open PR', async () => {
    addPr(1, PLAN.branch, 'main', 'merged');
    storeResult(RESULT);
    await updateProofResultInPr(PLAN);
    expect(getOctokit).not.toHaveBeenCalled();
  });

  test('an error gives a warning', async () => {
    addPr(1, PLAN.branch, 'main');
    storeResult(RESULT);
    get.mockRejectedValueOnce(new Error('rate limit'));
    await updateProofResultInPr(PLAN);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rate limit'));
    expect(update).not.toHaveBeenCalled();
  });
});
