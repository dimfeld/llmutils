import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { closeDatabaseForTesting } from '../db/database.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import {
  RESULT_COMMAND_OUTPUT_LIMIT,
  type ResultCommandOptions,
} from '../scheduled_tasks/result_command.js';
import type { RunnerToServerMessage, ScheduledTaskResultCommandMessage } from './protocol.js';
import { RunnerResultCommandHandler } from './result_command_handler.js';

describe('RunnerResultCommandHandler', () => {
  let tempDir: string;
  let projectDir: string;
  let sent: RunnerToServerMessage[];

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-command-handler-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    projectDir = path.join(tempDir, 'project');
    await fs.mkdir(path.join(projectDir, '.tim', 'config'), { recursive: true });
    Bun.spawnSync(['git', 'init', '-q'], { cwd: projectDir });
    sent = [];
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const createHandler = (commandOptions?: ResultCommandOptions): RunnerResultCommandHandler =>
    new RunnerResultCommandHandler({
      send: (message) => {
        sent.push(message);
        return true;
      },
      commandOptions,
    });

  const request = (command: string, cwd = projectDir): ScheduledTaskResultCommandMessage => ({
    type: 'scheduled_task_result_command',
    requestId: 'r1',
    runId: 7,
    command,
    input: '{"summary":"Done"}\n',
    path: cwd,
    taskName: 'Daily',
  });

  const done = (fields: object): object => ({
    type: 'scheduled_task_result_command_done',
    requestId: 'r1',
    runId: 7,
    exitCode: null,
    output: '',
    error: null,
    ...fields,
  });

  test('runs the command in the project, with the environment of its config', async () => {
    await fs.writeFile(
      path.join(projectDir, '.tim', 'config', 'tim.yml'),
      JSON.stringify({ environment: { TEAM: 'blue' } })
    );
    await createHandler().handleResultCommand(
      request('cat; pwd; echo "$TIM_SCHEDULED_TASK_NAME/$TIM_SCHEDULED_TASK_RUN_ID/$TEAM"')
    );
    expect(sent).toEqual([
      done({ exitCode: 0, output: `{"summary":"Done"}\n${projectDir}\nDaily/7/blue\n` }),
    ]);
  });

  test('reports a failed command, and the end of a long output', async () => {
    const handler = createHandler();
    await handler.handleResultCommand(request('echo problem >&2; exit 2'));
    expect(sent).toEqual([done({ exitCode: 2, output: 'problem\n' })]);

    await handler.handleResultCommand(
      request(`head -c ${RESULT_COMMAND_OUTPUT_LIMIT * 2} /dev/zero | tr '\\0' a; echo END`)
    );
    const { output } = sent[1] as { output: string };
    expect(output).toHaveLength(RESULT_COMMAND_OUTPUT_LIMIT);
    expect(output.endsWith('aEND\n')).toBe(true);
  });

  test('reports a command that cannot start, and one that takes too long', async () => {
    const handler = createHandler({ timeLimitMs: 200, killDelayMs: 200 });
    const missing = path.join(tempDir, 'missing');
    await handler.handleResultCommand(request('true', missing));
    await handler.handleResultCommand(request('true', 'project'));
    await handler.handleResultCommand(request('sleep 60'));
    expect(sent).toEqual([
      done({ error: `The command could not start: The directory does not exist: ${missing}` }),
      done({ error: expect.stringContaining('must be an absolute path') }),
      done({ error: 'The command did not end in 0.2 seconds, so tim stopped it' }),
    ]);
  });

  test('a stop of the runner stops the command and its children', async () => {
    const handler = createHandler();
    const ended = handler.handleResultCommand(
      request("sh -c 'echo $$ > child.pid; sleep 60'; echo after")
    );
    const pidPath = path.join(projectDir, 'child.pid');
    await expect.poll(() => fs.readFile(pidPath, 'utf8').catch(() => '')).toMatch(/\d+\n/);
    handler.stop();
    await ended;
    const child = Number(await fs.readFile(pidPath, 'utf8'));
    await expect.poll(() => isProcessAlive(child)).toBe(false);
    expect(sent).toEqual([done({ exitCode: expect.any(Number) })]);
  });
});
