import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ScheduledTaskRunLaunchSpec } from '../launch/launch_request.js';
import type { SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import type { RunnerToServerMessage } from './protocol.js';
import { RunnerScheduledTaskRuns } from './scheduled_task_runs.js';

const MINUTE = 60_000;
const PID = 4242;
const SUCCESS = { ok: true, output: { summary: 'Done', proposals: [] } };

describe('RunnerScheduledTaskRuns', () => {
  let tempDir: string;
  let stateDir: string;
  let sent: RunnerToServerMessage[];
  let connected: boolean;
  let alive: boolean;
  let now: number;
  let killed: number[];
  let spawn: ReturnType<typeof vi.fn<SpawnDetachedTimProcess>>;
  let runs: RunnerScheduledTaskRuns;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-runs-')));
    stateDir = path.join(tempDir, 'state');
    sent = [];
    connected = true;
    alive = true;
    now = Date.now();
    killed = [];
    spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
    runs = createRuns();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function createRuns(): RunnerScheduledTaskRuns {
    return new RunnerScheduledTaskRuns({
      stateDir,
      send: (message) => {
        if (connected) sent.push(message);
        return connected;
      },
      spawn,
      now: () => now,
      isProcessAlive: () => alive,
      killProcess: (pid) => killed.push(pid),
    });
  }

  function spec(runId = 7, directory = tempDir): ScheduledTaskRunLaunchSpec {
    return {
      kind: 'scheduled-task-run',
      runId,
      target: { path: directory, projectKind: 'repository' },
      repositoryId: 'github.com__owner__repo',
      agent: {
        runId,
        projectId: 3,
        title: 'Daily',
        prompt: 'Check',
        executor: 'claude-code',
        proposalTypes: [],
        outputSchema: null,
        lastCompletedRun: null,
        earlierProposals: [],
        boardflow: null,
      },
    };
  }

  const runFile = (name: string, runId = 7): string => path.join(stateDir, String(runId), name);
  const writeOutput = (value: unknown, runId = 7): Promise<void> =>
    fs.writeFile(runFile('output.json', runId), JSON.stringify(value));
  const result = (fields: object, runId = 7): object => ({
    type: 'scheduled_task_result',
    runId,
    ...fields,
  });

  /** The process of the run writes this file, and updates its time while it is active. */
  async function touchPid(runId = 7): Promise<void> {
    await fs.writeFile(runFile('pid', runId), String(PID));
    await fs.utimes(runFile('pid', runId), new Date(now), new Date(now));
  }

  test('starts the command in the directory of the project', async () => {
    expect(await runs.start(spec())).toEqual({ success: true, cwd: tempDir });
    expect(spawn.mock.calls[0][0]).toMatchObject({
      args: [
        'scheduled-task',
        'agent-run',
        '--spec-file',
        runFile('spec.json'),
        '--output',
        runFile('output.json'),
      ],
      cwd: tempDir,
      envOverrides: { TIM_PROJECT_REPOSITORY_ID: 'github.com__owner__repo' },
    });
    expect(JSON.parse(await fs.readFile(runFile('spec.json'), 'utf8'))).toEqual(spec());
  });

  test('a repeated launch does not start a second process, also after a restart', async () => {
    await runs.start(spec());
    expect(await createRuns().start(spec())).toEqual({ success: true, cwd: tempDir });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('refuses an invalid directory before the start', async () => {
    const response = await runs.start(spec(7, path.join(tempDir, 'missing')));
    expect(response.success).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    await expect(fs.readdir(stateDir)).rejects.toThrow('ENOENT');
  });

  test('a failed start leaves nothing, so that the launch result is the only report', async () => {
    spawn.mockImplementationOnce(async () => {
      runs.checkRuns();
      return { success: false, error: 'No tim' };
    });
    expect(await runs.start(spec())).toMatchObject({ success: false, error: 'No tim' });
    runs.checkRuns();
    expect(await fs.readdir(stateDir)).toEqual([]);
    expect(sent).toEqual([]);
  });

  test('sends the result one time, and again after each welcome until the ack', async () => {
    await runs.start(spec());
    await touchPid();
    await writeOutput(SUCCESS);
    alive = false;
    runs.checkRuns();
    now += 10 * MINUTE;
    runs.checkRuns();
    expect(sent).toEqual([result(SUCCESS)]);

    runs.resendPending();
    expect(sent).toEqual([result(SUCCESS), result(SUCCESS)]);

    runs.handleAck(7);
    expect(await fs.readdir(stateDir)).toEqual([]);
    runs.resendPending();
    expect(sent).toHaveLength(2);
  });

  test('a new runner process sends a result from the time without a connection', async () => {
    await runs.start(spec());
    connected = false;
    await writeOutput(SUCCESS);
    runs.checkRuns();
    connected = true;
    createRuns().resendPending();
    expect(sent).toEqual([result(SUCCESS)]);
  });

  test('sends a heartbeat each 30 seconds while the process is active', async () => {
    await runs.start(spec());
    for (let seconds = 0; seconds <= 60; seconds += 5) {
      await touchPid();
      runs.checkRuns();
      now += 5_000;
    }
    const heartbeat = { type: 'scheduled_task_heartbeat', runId: 7 };
    expect(sent).toEqual([heartbeat, heartbeat, heartbeat]);
  });

  test('sends no heartbeat when the process does not update its file', async () => {
    await runs.start(spec());
    await touchPid();
    now += 4 * MINUTE;
    runs.checkRuns();
    expect(sent).toEqual([]);
  });

  test('a process that exits without a result fails the run', async () => {
    await runs.start(spec());
    await touchPid();
    alive = false;
    runs.checkRuns();
    expect(sent).toEqual([result({ ok: false, error: 'The run process exited without a result' })]);
  });

  test('uses an output that the process wrote immediately before its exit', async () => {
    await runs.start(spec());
    await touchPid();
    const late = new RunnerScheduledTaskRuns({
      stateDir,
      send: (message) => Boolean(sent.push(message)),
      now: () => now,
      isProcessAlive: () => {
        writeFileSync(runFile('output.json'), JSON.stringify(SUCCESS));
        return false;
      },
    });
    late.checkRuns();
    expect(sent).toEqual([result(SUCCESS)]);
  });

  test('a process that does not start fails the run, also after a restart', async () => {
    await runs.start(spec());
    now += MINUTE;
    runs.checkRuns();
    expect(sent).toEqual([{ type: 'scheduled_task_heartbeat', runId: 7 }]);
    now += MINUTE + 1;
    createRuns().checkRuns();
    expect(sent[1]).toEqual(result({ ok: false, error: 'The run process did not start' }));
  });

  test('stops a run after 2 hours, and ignores its late output (AS-12)', async () => {
    await runs.start(spec());
    now += 120 * MINUTE + 1;
    await touchPid();
    createRuns().checkRuns();
    const failure = result({ ok: false, error: 'The run took too long and was stopped' });
    expect(killed).toEqual([PID]);
    expect(sent).toEqual([failure]);

    await writeOutput(SUCCESS);
    runs.checkRuns();
    runs.resendPending();
    expect(sent).toEqual([failure, failure]);
  });

  test('does not stop a process that can be a different one now', async () => {
    await runs.start(spec());
    await touchPid();
    now += 121 * MINUTE;
    runs.checkRuns();
    expect(killed).toEqual([]);
    expect(sent).toMatchObject([{ ok: false }]);
  });

  test('an invalid output fails the run, and a bad directory does not stop the others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await fs.mkdir(runFile('output.json', 6), { recursive: true });
    await runs.start(spec());
    await fs.writeFile(runFile('output.json'), '{');
    runs.checkRuns();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject(result({ ok: false }));
    expect((sent[0] as { error: string }).error).toContain('output of the run is not valid');
  });
});
