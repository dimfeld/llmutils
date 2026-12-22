import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createCheckout } from '../lib/test-utils/git_remote.js';
import { PlanServerFixture } from '../lib/test-utils/plan_server_fixture.js';
import { waitUntil } from '../lib/test-utils/runner_connection.js';
import { HeadlessAdapter } from '../logging/headless_adapter.js';
import { warn } from '../logging.js';
import { clearAllTimCaches } from '../testing.js';
import { closeDatabaseForTesting, getDatabase } from './db/database.js';
import { getOrCreateProject, getProject } from './db/project.js';
import { createReview, getReviewByUuid } from './db/review.js';
import { listRecentJobs, type JobRow } from './db/job.js';
import {
  runWithHeadlessAdapterIfEnabled,
  updateHeadlessSessionInfo,
  type HeadlessCommand,
} from './headless.js';
import { listPendingShepherdBotTriggers } from './db/shepherd_bot.js';
import { listPendingResults } from './results/pending.js';
import { sendPendingResults } from './results/send.js';
import { addWatchedFixturePr, fixturePrUrl } from './shepherd_bot/test_fixtures.js';

vi.mock('../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../logging.js')>()),
  warn: vi.fn(),
}));

describe('the job of a command on a remote host', () => {
  let server: PlanServerFixture;
  let tempDir: string;
  let originalCwd: string;
  /** The jobs on the server when the session closed. */
  let jobsAtClose: JobRow[] | undefined;

  beforeEach(async () => {
    vi.mocked(warn).mockClear();
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-headless-results-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('TIM_NO_SERVER', '');
    originalCwd = process.cwd();
    process.chdir(
      await createCheckout(path.join(tempDir, 'app'), 'https://github.com/acme/app.git')
    );
    server = new PlanServerFixture();
    getOrCreateProject(getDatabase(), 'github.com__acme__app', { origin: 'created', name: 'App' });
    jobsAtClose = undefined;
    const { destroy } = HeadlessAdapter.prototype;
    vi.spyOn(HeadlessAdapter.prototype, 'destroy').mockImplementation(
      function (this: HeadlessAdapter) {
        jobsAtClose = listRecentJobs(server.db);
        return destroy.call(this);
      }
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    closeDatabaseForTesting();
    clearAllTimCaches();
    vi.unstubAllEnvs();
    server.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function run<T>(callback: () => Promise<T>, command: HeadlessCommand = 'agent'): Promise<T> {
    return runWithHeadlessAdapterIfEnabled({
      enabled: true,
      command,
      interactive: false,
      callback,
    });
  }

  // AS-1
  test('the server has the job while it runs, and its final status before the session closes', async () => {
    await server.adoptLocalData(getDatabase());
    const result = await run(async () => {
      await waitUntil(() => listRecentJobs(server.db)[0]?.status === 'running');
      updateHeadlessSessionInfo({ planTitle: 'New title' });
      await waitUntil(() => listRecentJobs(server.db)[0].plan_title === 'New title');
      return 'done';
    });
    expect(result).toBe('done');
    expect(jobsAtClose).toMatchObject([{ status: 'completed', host_id: 'laptop' }]);
    expect(jobsAtClose![0].project_id).not.toBeNull();

    await expect(
      run(async () => {
        throw new Error('boom');
      }, 'proof')
    ).rejects.toThrow('boom');
    expect(jobsAtClose!.map(({ job_type, status }) => [job_type, status])).toEqual([
      ['proof', 'failed'],
      ['agent', 'completed'],
    ]);
    expect(listPendingResults(getDatabase())).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  // AS-4: the first command.
  test('without the server, there is one warning, and the result of the command stays', async () => {
    server.attach(getDatabase());
    server.mode = 'down';
    expect(await run(async () => 'done')).toBe('done');
    expect(vi.mocked(warn).mock.calls).toEqual([
      [expect.stringMatching(/They are saved on this machine, and tim sends them later/)],
    ]);
    await expect(
      run(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(warn).toHaveBeenCalledTimes(2);

    const local = listRecentJobs(getDatabase());
    server.mode = 'normal';
    await Bun.sleep(50);
    expect(await sendPendingResults(getDatabase())).toMatchObject({ sent: 2, pending: 0 });
    const stored = listRecentJobs(server.db);
    expect(stored.map((job) => job.status).toSorted()).toEqual(['completed', 'failed']);
    for (const job of stored) {
      const { finished_at } = local.find(({ uuid }) => uuid === job.uuid)!;
      // Both machines have the same clock here.
      expect(Math.abs(Date.parse(job.finished_at!) - Date.parse(finished_at!))).toBeLessThan(40);
    }
  });

  test('an error of the send does not replace the result', async () => {
    server.attach(getDatabase());
    const result = await run(async () => {
      getDatabase().run('DROP TABLE pending_result');
      return 'done';
    });
    expect(result).toBe('done');
    expect(jobsAtClose).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('a review guide without a job is sent too', async () => {
    vi.stubEnv('TIM_NO_SERVER', '1');
    const db = getDatabase();
    await server.adoptLocalData(db);
    const { id: projectId } = getProject(db, 'github.com__acme__app')!;
    let uuid = '';
    await run(async () => {
      uuid = createReview(db, { projectId, prUrl: fixturePrUrl(1), status: 'complete' }).uuid;
    }, 'review-guide');
    expect(jobsAtClose).toEqual([]);
    expect(getReviewByUuid(server.db, uuid)).toMatchObject({ status: 'complete' });
  });

  test('a command that records no job does not send', async () => {
    server.attach(getDatabase());
    await run(async () => undefined, 'chat');
    expect(server.requests).toEqual([]);
  });

  function runFixSession(): Promise<void> {
    return runWithHeadlessAdapterIfEnabled({
      enabled: true,
      command: 'pr-fix',
      interactive: false,
      sessionInfo: { linkedPrUrl: fixturePrUrl(1), linkedPrNumber: 1 },
      callback: async () => undefined,
    });
  }

  // AS-3 of plan 497
  test('the end of a fix session adds a trigger on the server and not on the host', async () => {
    const db = getDatabase();
    // The bot of the host also watches the PR, so a trigger there is possible.
    const hostProjectId = addWatchedFixturePr(db, 1);
    await server.adoptLocalData(db);
    const serverProjectId = addWatchedFixturePr(server.db, 1);

    await runFixSession();

    expect(jobsAtClose).toMatchObject([{ job_type: 'pr-fix', status: 'completed' }]);
    expect(listPendingShepherdBotTriggers(server.db, serverProjectId)).toMatchObject([
      { kind: 'session_ended', pr_url: fixturePrUrl(1) },
    ]);
    expect(listPendingShepherdBotTriggers(db, hostProjectId)).toEqual([]);
  });

  // AS-7 of plan 497
  test('without a plan server, the command adds the trigger to the local database', async () => {
    const projectId = addWatchedFixturePr(getDatabase(), 1);
    await runFixSession();
    const triggers = listPendingShepherdBotTriggers(getDatabase(), projectId);
    expect(triggers.map(({ details }) => JSON.parse(details!))).toMatchObject([
      { command: 'pr-fix', outcome: 'completed' },
    ]);
  });

  // AS-8
  test('without a plan server, there is only the local job', async () => {
    await run(async () => undefined);
    expect(listRecentJobs(getDatabase())).toMatchObject([{ status: 'completed', host_id: null }]);
    expect(listPendingResults(getDatabase())).toEqual([]);
    expect(server.requests).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
