import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import {
  deleteProofManualCheck,
  listProofManualChecks,
  upsertProofManualCheck,
} from '../db/proof_manual_check.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject, getProjectById } from '../db/project.js';
import { getLatestProofRun, insertProofRun } from '../db/proof_run.js';
import { deletePendingResult, listPendingResults } from './pending.js';
import { refreshProofState } from './proof_state.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  warn: vi.fn(),
}));

const PLAN_UUID = '11111111-1111-4111-8111-111111111111';
const RUN_SERVER = '22222222-2222-4222-8222-222222222222';
const RUN_OLD = '33333333-3333-4333-8333-333333333333';
const RUN_NEW = '44444444-4444-4444-8444-444444444444';
const RUN_CONFLICT = '55555555-5555-4555-8555-555555555555';
const RUN_LOCAL = '66666666-6666-4666-8666-666666666666';

describe('refreshProofState', () => {
  let tempDir: string;
  let server: PlanServerFixture;
  let projectId: number;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.clearAllMocks();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-state-'));
    vi.stubEnv('XDG_CONFIG_HOME', tempDir);
    vi.stubEnv('XDG_DATA_HOME', tempDir);
    const db = getDatabase();
    projectId = getOrCreateProject(db, 'github.com__acme__proof-state', {
      origin: 'created',
      name: 'Proof state',
    }).id;
    nonSyncedUpsertPlan(db, projectId, { uuid: PLAN_UUID, planId: 1, title: 'Proof plan' });
    server = new PlanServerFixture();
    await server.adoptLocalData(db);
  });

  afterEach(async () => {
    server.close();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function insertRun(
    db: ReturnType<typeof getDatabase>,
    runId: string,
    planUuid = PLAN_UUID,
    overall: 'failed' | 'passed' = 'failed',
    runError: string | null = null
  ): void {
    insertProofRun(db, {
      runId,
      planUuid,
      projectId: getPlanByUuid(db, planUuid)?.project_id ?? projectId,
      overall,
      result: { scenarios: [], ...(runError ? { runError } : {}) },
      checkedCommit: 'head',
      baseCommit: 'base',
      patchFiles: { 'src/proof.ts': 'patch-hash' },
    });
  }

  function manualCheck(db: ReturnType<typeof getDatabase>, note: string): void {
    upsertProofManualCheck(db, {
      planUuid: PLAN_UUID,
      projectId: getPlanByUuid(db, PLAN_UUID)?.project_id ?? projectId,
      scenarioId: 'AS-1',
      checkTitle: 'Known failure',
      kind: 'accepted',
      note,
      runId: RUN_SERVER,
      scenarioCheckedByRunId: null,
      headCommit: 'head',
      baseCommit: 'base',
      patchFiles: null,
    });
  }

  test('stores the server run and checks without adding pending results, and keeps the run ID', async () => {
    const db = getDatabase();
    const serverPlan = server.readPlan(PLAN_UUID);
    const serverProject = getProjectById(server.db, serverPlan.project_id)!;
    insertRun(server.db, RUN_SERVER, PLAN_UUID, 'failed', 'server error');
    server.db
      .prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?')
      .run('2026-01-01T00:00:00.000Z', RUN_SERVER);
    upsertProofManualCheck(server.db, {
      planUuid: PLAN_UUID,
      projectId: serverProject.id,
      scenarioId: 'AS-1',
      checkTitle: 'Known failure',
      kind: 'accepted',
      note: 'Accepted on the server',
      runId: RUN_SERVER,
      scenarioCheckedByRunId: null,
      headCommit: 'head',
      baseCommit: 'base',
      patchFiles: null,
    });
    server.db
      .prepare('UPDATE proof_manual_check SET created_at = ? WHERE plan_uuid = ?')
      .run('2026-01-02T00:00:00.000Z', PLAN_UUID);

    await refreshProofState(PLAN_UUID);

    const local = getLatestProofRun(db, PLAN_UUID)!;
    expect(local).toMatchObject({
      runId: RUN_SERVER,
      overall: 'failed',
      runError: 'server error',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const id = local.id;
    expect(listProofManualChecks(db, PLAN_UUID)).toMatchObject([
      { note: 'Accepted on the server', createdAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(listPendingResults(db)).toEqual([]);

    deleteProofManualCheck(server.db, PLAN_UUID, 'AS-1', 'Known failure');
    await refreshProofState(PLAN_UUID);
    expect(listProofManualChecks(db, PLAN_UUID)).toEqual([]);
    expect(getLatestProofRun(db, PLAN_UUID)?.id).toBe(id);
    expect(listPendingResults(db)).toEqual([]);
  });

  test('corrects the time of an old sent run when the host clock is ahead', async () => {
    const db = getDatabase();
    insertRun(server.db, RUN_OLD);
    insertRun(server.db, RUN_NEW, PLAN_UUID, 'passed');
    server.db
      .prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?')
      .run('2026-12-21T10:00:00.000Z', RUN_OLD);
    server.db
      .prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?')
      .run('2026-12-21T10:30:00.000Z', RUN_NEW);

    insertRun(db, RUN_OLD);
    const pending = listPendingResults(db)[0]!;
    deletePendingResult(db, pending);
    db.prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?').run(
      '2026-12-21T11:00:00.000Z',
      RUN_OLD
    );

    await refreshProofState(PLAN_UUID);

    expect(getLatestProofRun(db, PLAN_UUID)?.runId).toBe(RUN_NEW);
    expect(db.prepare('SELECT created_at FROM proof_run WHERE run_id = ?').get(RUN_OLD)).toEqual({
      created_at: '2026-12-21T10:00:00.000Z',
    });
  });

  test('keeps a refused pending run and still refreshes manual checks', async () => {
    const db = getDatabase();
    insertRun(server.db, RUN_CONFLICT, PLAN_UUID, 'passed');
    insertRun(db, RUN_CONFLICT, PLAN_UUID, 'failed', 'keep local content');
    db.prepare('UPDATE project SET uuid = ? WHERE id = ?').run('unregistered-project', projectId);
    manualCheck(server.db, 'Fresh server acceptance');

    await refreshProofState(PLAN_UUID);

    expect(getLatestProofRun(db, PLAN_UUID)?.result.runError).toBe('keep local content');
    expect(
      db.prepare('SELECT result_json FROM proof_run WHERE run_id = ?').get(RUN_CONFLICT)
    ).toEqual({ result_json: JSON.stringify({ scenarios: [], runError: 'keep local content' }) });
    expect(listPendingResults(db)).toMatchObject([{ record_uuid: RUN_CONFLICT }]);
    expect(listProofManualChecks(db, PLAN_UUID)).toMatchObject([
      { note: 'Fresh server acceptance' },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('warns once while the server is down and keeps local data', async () => {
    const db = getDatabase();
    insertRun(db, RUN_LOCAL, PLAN_UUID, 'failed', 'local result');
    const before = getLatestProofRun(db, PLAN_UUID);
    server.mode = 'down';

    await refreshProofState(PLAN_UUID);
    await refreshProofState(PLAN_UUID);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(getLatestProofRun(db, PLAN_UUID)).toEqual(before);
  });

  test('does not send a request without a plan server', async () => {
    closeDatabaseForTesting();
    const db = getDatabase();
    nonSyncedUpsertPlan(db, projectId, { uuid: PLAN_UUID, planId: 1, title: 'Proof plan' });
    server.requests.length = 0;

    await refreshProofState(PLAN_UUID);

    expect(server.requests).toEqual([]);
  });
});
