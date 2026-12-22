import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { waitUntil } from '../../lib/test-utils/runner_connection.js';
import { warn } from '../../logging.js';
import { openDatabase } from '../db/database.js';
import {
  getJobById,
  getJobByUuid,
  listRecentJobs,
  markJobFinished,
  recordJobStart,
  updateJobFromSessionInfo,
} from '../db/job.js';
import { createPlanServerClient } from '../plan_server/client.js';
import { attachPlanServer } from '../plan_server/mode.js';
import { getPendingResult, listPendingResults } from './pending.js';
import { sendPendingResults, sendResultsInBackground } from './send.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  warn: vi.fn(),
}));

describe('the send of pending results', () => {
  let server: PlanServerFixture;
  let db: Database;

  beforeEach(() => {
    vi.mocked(warn).mockClear();
    server = new PlanServerFixture();
    db = openDatabase(':memory:');
    server.attach(db);
  });

  afterEach(() => {
    db.close(false);
    server.close();
  });

  function startJob(title = 'Title'): { id: number; uuid: string } {
    const id = recordJobStart(db, { jobType: 'agent', planTitle: title, pid: process.pid });
    return { id, uuid: getJobById(db, id)!.uuid };
  }

  /** Makes a job that the server refuses, because it belongs to the server. */
  function startRefusedJob(): string {
    const { uuid } = startJob('Refused');
    const id = recordJobStart(server.db, { jobType: 'proof' });
    server.db.run('UPDATE job SET uuid = ? WHERE id = ?', [uuid, id]);
    return uuid;
  }

  function warnings(): string[] {
    return vi.mocked(warn).mock.calls.map((call) => call.join(' '));
  }

  test('sends the start and the end of a job', async () => {
    const { id, uuid } = startJob();
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
    expect(getJobByUuid(server.db, uuid)).toMatchObject({ status: 'running', host_id: 'laptop' });
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 0 });
    markJobFinished(db, id, 'failed');
    await sendResultsInBackground(db);
    expect(getJobByUuid(server.db, uuid)?.status).toBe('failed');
    expect(listPendingResults(db)).toEqual([]);
    // The server never has a pending result.
    expect(listPendingResults(server.db)).toEqual([]);
    expect(server.requests).toEqual(['result-write', 'result-write']);
  });

  test('without a plan server, there is no request', async () => {
    const local = openDatabase(':memory:');
    recordJobStart(local, { jobType: 'agent' });
    expect(await sendPendingResults(local)).toEqual({ sent: 0, pending: 0, refused: 0 });
    await sendResultsInBackground(local);
    local.close(false);
    expect(server.requests).toEqual([]);
  });

  test('a change during a send stays pending', async () => {
    const { id, uuid } = startJob();
    server.beforeRequest = () => {
      server.beforeRequest = null;
      updateJobFromSessionInfo(db, id, { planTitle: 'New title' });
    };
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 1, refused: 0 });
    expect(getJobByUuid(server.db, uuid)?.plan_title).toBe('Title');
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
    expect(getJobByUuid(server.db, uuid)?.plan_title).toBe('New title');
  });

  test('a background call during a send starts one more send', async () => {
    const { id, uuid } = startJob();
    let current = 0;
    let highest = 0;
    server.beforeRequest = async () => {
      current += 1;
      highest = Math.max(highest, current);
      await Bun.sleep(30);
      current -= 1;
    };
    void sendResultsInBackground(db);
    await waitUntil(() => server.requests.length === 1);
    updateJobFromSessionInfo(db, id, { planTitle: 'New title' });
    const calls = [1, 2, 3].map(() => sendResultsInBackground(db));
    await Promise.all(calls);
    expect(getJobByUuid(server.db, uuid)?.plan_title).toBe('New title');
    expect(server.requests).toHaveLength(2);
    expect(highest).toBe(1);
  });

  test('a server that is down keeps the entries, without a warning, until a later send', async () => {
    const jobs = [startJob(), startJob()];
    server.mode = 'down';
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 2, refused: 0 });
    // It stops at the first record, but tries that record again.
    expect(server.requests.length).toBeGreaterThan(1);
    server.requests.length = 0;
    expect(await sendPendingResults(db, { retry: false })).toMatchObject({ pending: 2 });
    await sendResultsInBackground(db);
    expect(server.requests).toHaveLength(2);
    expect(listPendingResults(db).map((entry) => entry.last_error)).toEqual([null, null]);
    expect(warnings()).toEqual([]);

    server.mode = 'normal';
    expect(await sendPendingResults(db)).toEqual({ sent: 2, pending: 0, refused: 0 });
    for (const { uuid } of jobs) expect(getJobByUuid(server.db, uuid)).not.toBeNull();
  });

  test('a refused record gives one warning and does not stop the next one', async () => {
    const refused = startRefusedJob();
    const { uuid } = startJob();
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 1 });
    expect(getJobByUuid(server.db, uuid)).not.toBeNull();
    expect(getPendingResult(db, 'job', refused)?.last_error).toContain('different machine');
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 1 });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(refused);

    server.db.run('DELETE FROM job WHERE uuid = ?', [refused]);
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
  });

  test('a lost answer and a second send make one row', async () => {
    let lost = 0;
    attachPlanServer(
      db,
      createPlanServerClient(server.runner, async (url, init) => {
        const response = await fetch(url, init);
        if (lost++ === 0) throw new Error('Connection lost');
        return response;
      })
    );
    const { uuid } = startJob();
    expect(await sendPendingResults(db, { retry: false })).toMatchObject({ pending: 1 });
    const stored = getJobByUuid(server.db, uuid)!;
    expect(await sendPendingResults(db)).toMatchObject({ sent: 1 });
    expect(listRecentJobs(server.db)).toHaveLength(1);
    expect(getJobByUuid(server.db, uuid)).toMatchObject({
      id: stored.id,
      started_at: stored.started_at,
    });
  });

  test('an entry without a local row is deleted', async () => {
    startJob();
    db.run('DELETE FROM job');
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 0 });
    expect(listPendingResults(db)).toEqual([]);
    expect(server.requests).toEqual([]);
  });

  test('`kinds` limits the send', async () => {
    startJob();
    expect(await sendPendingResults(db, { kinds: [] })).toEqual({
      sent: 0,
      pending: 0,
      refused: 0,
    });
    expect(await sendPendingResults(db, { kinds: ['job'] })).toMatchObject({ sent: 1 });
  });

  test('an abort keeps the entry, without a warning or an error', async () => {
    const { uuid } = startJob();
    server.mode = 'hang';
    const controller = new AbortController();
    const send = sendPendingResults(db, { signal: controller.signal });
    await waitUntil(() => server.requests.length === 1);
    controller.abort();
    expect(await send).toEqual({ sent: 0, pending: 1, refused: 0 });
    expect(getPendingResult(db, 'job', uuid)).toMatchObject({ version: 1, last_error: null });
    expect(warnings()).toEqual([]);
  });

  test('a send with a result does not wait for a background send, and is not stopped by it', async () => {
    const { id, uuid } = startJob();
    server.mode = 'hang';
    const controller = new AbortController();
    const background = sendResultsInBackground(db, { signal: controller.signal });
    await waitUntil(() => server.requests.length === 1);
    markJobFinished(db, id, 'completed');
    server.mode = 'normal';
    const send = sendPendingResults(db);
    controller.abort();
    expect(await send).toEqual({ sent: 1, pending: 0, refused: 0 });
    await background;
    expect(getJobByUuid(server.db, uuid)?.status).toBe('completed');
  });

  test('a background send never rejects, also when the database is closed', async () => {
    startJob();
    server.beforeRequest = () => db.close(false);
    await sendResultsInBackground(db);
    await sendResultsInBackground(db);
    expect(warnings()).toEqual([]);
  });
});
