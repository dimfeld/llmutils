import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  clearHostPolicy,
  setRunnerHostPolicy,
  TEST_RUNNER_HOST_ID,
} from '$lib/server/host_policy.test-helpers.js';
import { RunnerTestServer, waitUntil, type TestRunner } from '$lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import { listRecentInboxItems } from '$tim/db/inbox_item.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import {
  getScheduledTask,
  getScheduledTaskRun,
  listScheduledTaskRunProposals,
  listScheduledTaskRuns,
} from '$tim/db/scheduled_task.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import type { ServerToRunnerMessage } from '$tim/runner/protocol.js';
import { RunnerScheduledTaskRuns } from '$tim/runner/scheduled_task_runs.js';
import { addScheduledTask, type ScheduledTaskSettings } from '$tim/scheduled_tasks/service.js';

import { RemoteScheduledTaskRuns } from './scheduled_task_remote_runs.js';
import {
  ScheduledTaskRunner,
  startScheduledTaskManually,
  type ScheduledTaskRemote,
  type ScheduledTaskSpawn,
} from './scheduled_tasks.js';

const MINUTE_MS = 60_000;
const OUTPUT = {
  summary: 'Two problems',
  proposals: [{ type: 'chat', title: 'Fix it', prompt: 'Fix the test' }],
};

describe('scheduled task runs on a runner host', () => {
  let tempDir: string;
  let db: Database;
  let server: RunnerTestServer;
  let remote: ScheduledTaskRemote;
  let projectId: number;
  let now: Date;
  let inboxChanges: number[];
  const envNames = ['XDG_CONFIG_HOME', 'TIM_NOTIFY_SUPPRESS', 'TIM_LOAD_GLOBAL_CONFIG'] as const;
  let originalEnv: Array<string | undefined>;
  const spawn = vi.fn<ScheduledTaskSpawn>(async () => ({ success: true }));

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-remote-runs-')));
    originalEnv = envNames.map((name) => process.env[name]);
    process.env.XDG_CONFIG_HOME = tempDir;
    delete process.env.TIM_NOTIFY_SUPPRESS;
    delete process.env.TIM_LOAD_GLOBAL_CONFIG;
    await fs.mkdir(path.join(tempDir, 'tim'));
    await fs.writeFile(
      path.join(tempDir, 'tim', 'config.yml'),
      JSON.stringify({ notifications: { command: `cat >> '${path.join(tempDir, 'notices')}'` } })
    );
    db = openDatabase(':memory:');
    server = new RunnerTestServer(db);
    server.hub.setScheduledTaskHandler(
      new RemoteScheduledTaskRuns(db, server.hub, {
        onInboxChange: (id) => inboxChanges.push(id),
      })
    );
    remote = { hub: server.hub, remoteLaunchClient: server.client };
    server.addHost(TEST_RUNNER_HOST_ID, 'Laptop');
    server.addHost('desk', 'Desk');
    // The server does not have this project.
    projectId = getOrCreateProject(db, 'local__notes', { origin: 'created', kind: 'directory' }).id;
    setRunnerHostPolicy(db, projectId);
    setProjectHostLocation(db, {
      projectId,
      hostId: TEST_RUNNER_HOST_ID,
      path: tempDir,
      state: 'ready',
    });
    now = new Date(Date.now() + 25 * 60 * MINUTE_MS);
    inboxChanges = [];
    spawn.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.stop();
    db.close(false);
    envNames.forEach((name, index) => {
      const value = originalEnv[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function create(settings: Partial<ScheduledTaskSettings> = {}): number {
    return addScheduledTask(db, projectId, {
      name: 'Daily',
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
      proposalTypes: ['chat'],
      ...settings,
    }).id;
  }

  const createRunner = (): ScheduledTaskRunner =>
    new ScheduledTaskRunner(db, { spawn, remote, now: () => now });

  /** The runner of the laptop, which can start each run. */
  const connect = (
    answer: { ok: boolean; error?: string } | null = { ok: true }
  ): Promise<TestRunner> =>
    server.connect(TEST_RUNNER_HOST_ID, (message, runner) => {
      if (message.type === 'launch_request' && answer) {
        runner.send({ type: 'launch_result', requestId: message.requestId, ...answer });
      }
    });

  const received = (runner: TestRunner, type: ServerToRunnerMessage['type']): number =>
    runner.messages.filter((message) => message.type === type).length;

  async function startRun(scheduledTaskId: number): Promise<number> {
    const result = await startScheduledTaskManually(db, scheduledTaskId, spawn, remote);
    if (result.status !== 'started') throw new Error(result.status);
    return result.runId;
  }

  /** Send a result, and wait until the server confirms it. */
  async function sendResult(
    runner: TestRunner,
    runId: number,
    fields: { ok: boolean; output?: unknown; error?: string }
  ): Promise<void> {
    const before = received(runner, 'scheduled_task_result_ack');
    runner.send({ type: 'scheduled_task_result', runId, ...fields });
    await waitUntil(() => received(runner, 'scheduled_task_result_ack') > before);
  }

  const inboxTitles = (): Array<string | null> =>
    listRecentInboxItems(db, { projectId }).map((item) => item.pr_title);
  const notices = async (): Promise<string> =>
    fs.readFile(path.join(tempDir, 'notices'), 'utf8').catch(() => '');

  test('sends a due run to the host, and stores its result (AS-1)', async () => {
    const id = create({ resultCommand: 'cat', resultCommandMode: 'automatic' });
    const laptop = await connect();
    await createRunner().tick();

    const run = listScheduledTaskRuns(db, id)[0];
    expect(run).toMatchObject({ status: 'running', host_id: TEST_RUNNER_HOST_ID, pid: null });
    const request = laptop.messages.find((message) => message.type === 'launch_request');
    expect(request).toMatchObject({
      requestId: `scheduled-task-run-${run.id}`,
      launch: {
        kind: 'scheduled-task-run',
        runId: run.id,
        target: { path: tempDir, projectKind: 'directory' },
        repositoryId: 'local__notes',
        agent: { projectId, title: 'Daily', prompt: 'Check', proposalTypes: ['chat'] },
      },
    });
    expect(spawn).not.toHaveBeenCalled();

    await sendResult(laptop, run.id, { ok: true, output: OUTPUT });
    expect(getScheduledTaskRun(db, run.id)).toMatchObject({
      status: 'completed',
      summary: 'Two problems',
      command_started_at: null,
    });
    expect(listScheduledTaskRunProposals(db, run.id)).toMatchObject([
      { type: 'chat', original_payload: { title: 'Fix it', prompt: 'Fix the test' } },
    ]);
    expect(inboxTitles()).toEqual(['Daily: 1 proposal']);
    expect(inboxChanges).toEqual([projectId]);
    await expect.poll(notices, { timeout: 5_000 }).toContain('Daily: 1 proposal');

    // The host sends it again when it did not get the answer.
    await sendResult(laptop, run.id, { ok: true, output: OUTPUT });
    expect(listScheduledTaskRunProposals(db, run.id)).toHaveLength(1);
    expect(inboxTitles()).toHaveLength(1);
    expect(inboxChanges).toEqual([projectId]);
  });

  test('a scheduled task stays due while its host is offline (AS-3)', async () => {
    const id = create();
    const due = getScheduledTask(db, id)!.next_run_at;
    const runner = createRunner();
    await runner.tick();
    await runner.tick();
    expect(listScheduledTaskRuns(db, id)).toEqual([]);
    expect(getScheduledTask(db, id)!.next_run_at).toBe(due);
    expect(inboxTitles()).toEqual([]);
    const skips = vi
      .mocked(console.info)
      .mock.calls.filter(([text]) => String(text).includes('stays due'));
    expect(skips).toEqual([[expect.stringContaining('Host Laptop is offline.')]]);

    const laptop = await connect();
    await runner.tick();
    expect(listScheduledTaskRuns(db, id)).toHaveLength(1);
    expect(received(laptop, 'launch_request')).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('Run now needs the host and the project on it (AS-4)', async () => {
    const id = create();
    expect(await startScheduledTaskManually(db, id, spawn, remote)).toEqual({
      status: 'host_unavailable',
      code: 'host_offline',
      message: 'Host Laptop is offline.',
    });
    await connect();
    db.run('DELETE FROM project_host_location');
    expect(await startScheduledTaskManually(db, id, spawn, remote)).toMatchObject({
      status: 'host_unavailable',
      code: 'project_not_on_host',
    });
    expect(listScheduledTaskRuns(db, id)).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('a project without a policy runs on the server (AS-10)', async () => {
    clearHostPolicy(db, projectId);
    recordWorkspace(db, { projectId, workspacePath: '/work/notes', workspaceType: 'primary' });
    const laptop = await connect();
    const runId = await startRun(create());
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId }),
      '/work/notes'
    );
    expect(getScheduledTaskRun(db, runId)!.host_id).toBeNull();
    expect(received(laptop, 'launch_request')).toBe(0);
  });

  test('an invalid schedule gives one failed run and no launch', async () => {
    const id = create();
    db.run("UPDATE scheduled_task SET timezone = 'Mars/Base'");
    const laptop = await connect();
    const runner = createRunner();
    await runner.tick();
    await runner.tick();
    expect(listScheduledTaskRuns(db, id)).toMatchObject([
      { status: 'failed', error: expect.stringContaining('Could not calculate the next time') },
    ]);
    expect(received(laptop, 'launch_request')).toBe(0);
  });

  test('a launch that the host refuses fails the run', async () => {
    const id = create();
    await connect({ ok: false, error: 'No directory' });
    await expect(startRun(id)).rejects.toThrow('Host Laptop: No directory');
    expect(listScheduledTaskRuns(db, id)).toMatchObject([
      { status: 'failed', error: 'Host Laptop: No directory' },
    ]);
    expect(inboxTitles()).toEqual(['Daily did not complete']);
  });

  test('a launch that fails after the result does not change the end of the run', async () => {
    const id = create();
    const laptop = await connect(null);
    const start = startRun(id);
    start.catch(() => {});
    await waitUntil(() => received(laptop, 'launch_request') === 1);
    const runId = listScheduledTaskRuns(db, id)[0].id;
    await sendResult(laptop, runId, { ok: true, output: OUTPUT });
    const requestId = `scheduled-task-run-${runId}`;
    laptop.send({ type: 'launch_result', requestId, ok: false, error: 'Too late' });
    await expect(start).rejects.toThrow('Too late');
    expect(getScheduledTaskRun(db, runId)!.status).toBe('completed');
    expect(inboxTitles()).toEqual(['Daily: 1 proposal']);
  });

  test('a run without heartbeats for 3 minutes is interrupted, and stays so (AS-6)', async () => {
    const laptop = await connect();
    const runId = await startRun(create());
    const runner = createRunner();
    const makeOld = (): void => {
      const old = new Date(Date.now() - 4 * MINUTE_MS).toISOString();
      db.prepare('UPDATE scheduled_task_run SET started_at = ?, heartbeat_at = ?').run(old, old);
    };
    now = new Date();
    makeOld();
    laptop.send({ type: 'scheduled_task_heartbeat', runId });
    await waitUntil(
      () => Date.parse(getScheduledTaskRun(db, runId)!.heartbeat_at!) > Date.now() - MINUTE_MS
    );
    now = new Date();
    await runner.tick();
    expect(getScheduledTaskRun(db, runId)).toMatchObject({ status: 'running', pid: null });

    makeOld();
    await runner.tick();
    expect(getScheduledTaskRun(db, runId)!.status).toBe('interrupted');
    expect(inboxTitles()).toEqual(['Daily did not complete']);

    await sendResult(laptop, runId, { ok: true, output: OUTPUT });
    expect(getScheduledTaskRun(db, runId)!.status).toBe('interrupted');
    expect(listScheduledTaskRunProposals(db, runId)).toEqual([]);
  });

  test('a failed agent and an invalid result fail the run (AS-7)', async () => {
    const laptop = await connect();
    const id = create();
    const first = await startRun(id);
    await sendResult(laptop, first, { ok: false, error: 'No valid result file' });
    expect(getScheduledTaskRun(db, first)).toMatchObject({
      status: 'failed',
      error: 'No valid result file',
    });
    const second = await startRun(id);
    const output = { summary: 'x', proposals: [{ type: 'plan', title: 'x' }] };
    await sendResult(laptop, second, { ok: true, output });
    expect(getScheduledTaskRun(db, second)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('"plan" is not permitted'),
    });
    expect(listScheduledTaskRunProposals(db, second)).toEqual([]);
    expect(inboxTitles()).toHaveLength(2);
  });

  test('confirms and ignores the messages of a different host', async () => {
    await connect();
    const runId = await startRun(create());
    const before = getScheduledTaskRun(db, runId);
    const desk = await server.connect('desk');
    desk.send({ type: 'scheduled_task_heartbeat', runId });
    await sendResult(desk, runId, { ok: true, output: OUTPUT });
    await sendResult(desk, 999, { ok: true, output: OUTPUT });
    expect(getScheduledTaskRun(db, runId)).toEqual(before);
    expect(inboxChanges).toEqual([]);
  });

  test('does not confirm a result that it could not store', async () => {
    const laptop = await connect();
    const runId = await startRun(create());
    db.run('ALTER TABLE inbox_item RENAME TO inbox_item_away');
    laptop.send({ type: 'scheduled_task_result', runId, ok: true, output: OUTPUT });
    await waitUntil(() =>
      vi.mocked(console.warn).mock.calls.some(([text]) => String(text).includes('Could not handle'))
    );
    expect(received(laptop, 'scheduled_task_result_ack')).toBe(0);
    db.run('ALTER TABLE inbox_item_away RENAME TO inbox_item');

    // The connection is still open.
    await sendResult(laptop, runId, { ok: true, output: OUTPUT });
    expect(getScheduledTaskRun(db, runId)!.status).toBe('completed');
  });

  test('a real runner delivers a result from the time without a connection (AS-5)', async () => {
    let connection: TestRunner | null = null;
    let outputPath = '';
    const stateDir = path.join(tempDir, 'state');
    const runs = new RunnerScheduledTaskRuns({
      stateDir,
      send: (message) => connection?.send(message) ?? false,
      spawn: async ({ args }) => {
        outputPath = args[args.indexOf('--output') + 1];
        return { success: true };
      },
    });
    const launchHandler = new RunnerLaunchHandler({
      db,
      send: (message) => connection?.send(message) ?? false,
      startScheduledTaskRun: (spec) => runs.start(spec),
    });
    const connectReal = (): Promise<TestRunner> =>
      server.connect(TEST_RUNNER_HOST_ID, (message, runner) => {
        connection = runner;
        if (message.type === 'welcome') runs.resendPending();
        if (message.type === 'launch_request') void launchHandler.handleLaunchRequest(message);
        if (message.type === 'scheduled_task_result_ack') runs.handleAck(message.runId);
      });

    const first = await connectReal();
    const runId = await startRun(create());
    await first.close();
    await fs.writeFile(outputPath, JSON.stringify({ ok: true, output: OUTPUT }));
    runs.checkRuns();
    expect(getScheduledTaskRun(db, runId)!.status).toBe('running');

    const second = await connectReal();
    await waitUntil(() => received(second, 'scheduled_task_result_ack') === 1);
    expect(getScheduledTaskRun(db, runId)!.status).toBe('completed');
    expect(listScheduledTaskRunProposals(db, runId)).toHaveLength(1);
    expect(inboxTitles()).toHaveLength(1);
    await expect.poll(() => fs.readdir(stateDir)).toEqual([]);
  });
});
