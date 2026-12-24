import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { launchChat } from '#lib/server/chat_launch.js';
import { spawnScheduledTaskRunProcess } from '#lib/server/plan_actions.js';
import { promptConfirm } from '../../common/input.js';
import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { runWithLogger } from '../../logging.js';
import { SilentAdapter } from '../../logging/silent.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPlansByProject } from '../db/plan.js';
import type { Project } from '../db/project.js';
import {
  completeScheduledTaskRun,
  getScheduledTask,
  getScheduledTaskProposal,
  listScheduledTaskRuns,
  listScheduledTasks,
  startScheduledTaskRun,
} from '../db/scheduled_task.js';
import { recordWorkspace } from '../db/workspace.js';
import { stopBackgroundRefresh } from '../plan_server/activation.js';
import { addScheduledTask } from '../scheduled_tasks/service.js';
import { program } from '../tim.js';
import { writeRunnerConfig } from './runner.js';

vi.mock('../../common/input.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/input.js')>()),
  promptConfirm: vi.fn(),
}));
// Only the functions that start a process are replaced.
vi.mock('#lib/server/plan_actions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/server/plan_actions.js')>()),
  spawnScheduledTaskRunProcess: vi.fn(),
}));
vi.mock('#lib/server/chat_launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/server/chat_launch.js')>()),
  launchChat: vi.fn(),
}));

/** Runs the real commands of a remote host against a real server. */
describe('tim scheduled-task on a remote host', () => {
  let tempDir: string;
  let originalCwd: string;
  /** The primary workspace of the project on the server. */
  let serverWorkspace: string;
  let server: PlanServerFixture;
  let project: Project;
  let stdout: string;
  let errors: string[];

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-remote-schedule-')));
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '1');
    vi.stubEnv('BOARD_URL', '');
    server = new PlanServerFixture();
    project = server.addProject('github.com__acme__app', 'App');
    serverWorkspace = path.join(tempDir, 'server-app');
    await fs.mkdir(serverWorkspace);
    recordWorkspace(server.db, {
      projectId: project.id,
      workspacePath: serverWorkspace,
      workspaceType: 'primary',
    });
    const { serverUrl, hostId, token } = server.runner;
    await writeRunnerConfig({ server: serverUrl, hostId, token });
    const checkout = await createCheckout(
      path.join(tempDir, 'app'),
      'https://github.com/acme/app.git'
    );
    await fs.mkdir(path.join(checkout, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(checkout, '.tim', 'config', 'tim.yml'), '{}\n');
    originalCwd = process.cwd();
    process.chdir(checkout);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}: ${errors.join('\n')}`);
    });
    vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args.join(' ')));
    vi.mocked(promptConfirm).mockReset();
    vi.mocked(spawnScheduledTaskRunProcess).mockReset().mockResolvedValue({ success: true });
    vi.mocked(launchChat)
      .mockReset()
      .mockResolvedValue({ chatId: 'chat-1' } as never);
  });

  afterEach(async () => {
    stopBackgroundRefresh();
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    server.close();
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Each `tim` command is a new process, so it does not have the caches of the last one. */
  async function tim(...args: string[]): Promise<string> {
    clearAllTimCaches();
    stdout = '';
    errors = [];
    const adapter = new SilentAdapter();
    adapter.writeStdout = (data): void => void (stdout += data);
    await runWithLogger(adapter, async () => {
      await program.parseAsync(['node', 'tim', 'scheduled-task', ...args]);
    });
    return stdout;
  }

  function hostRows(): unknown[] {
    const db: Database = getDatabase();
    return ['scheduled_task', 'scheduled_task_run', 'scheduled_task_proposal'].flatMap((table) =>
      db.prepare(`SELECT * FROM ${table}`).all()
    );
  }

  const add = ['add', '--name', 'Daily', '--cron', '0 9 * * *', '--prompt', 'Check'];

  function addOnServer(): number {
    return addScheduledTask(server.db, project.id, {
      name: 'Daily',
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
      proposalTypes: ['chat', 'plan'],
    }).id;
  }

  /** A completed run on the server with a chat proposal and a plan proposal. */
  function addProposals(): void {
    startScheduledTaskRun(server.db, { scheduledTaskId: addOnServer(), reason: 'manual' });
    completeScheduledTaskRun(server.db, 1, {
      summary: 'x',
      nothingToReport: false,
      data: null,
      proposals: [
        { type: 'chat', payload: { title: 'Fix it', prompt: 'Fix the test' } },
        { type: 'plan', payload: { title: 'Remove the old format' } },
      ],
    });
  }

  test('adds, lists, shows, changes, and removes scheduled tasks of the server', async () => {
    await fs.writeFile('prompt.md', 'Check the project\n');
    await fs.writeFile('schema.json', '{"type": "object"}');
    expect(await tim('list')).toContain('no scheduled tasks');
    expect(
      await tim(
        'add',
        '--name',
        'Daily',
        '--cron',
        '0 9 * * *',
        '--prompt-file',
        'prompt.md',
        '--schema-file',
        'schema.json',
        '--proposals',
        'chat,plan',
        '--result-command',
        'cat'
      )
    ).toContain('Created scheduled task 1');
    expect(getScheduledTask(server.db, 1)).toMatchObject({
      project_id: project.id,
      prompt: 'Check the project\n',
      output_schema: { type: 'object' },
      proposal_types: ['chat', 'plan'],
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(JSON.parse(await tim('list', '--json'))).toEqual(
      listScheduledTasks(server.db, project.id)
    );

    // An omitted setting does not change, and a `--no-` option removes the value.
    await tim('set', '1', '--name', 'Nightly');
    expect(getScheduledTask(server.db, 1)).toMatchObject({
      name: 'Nightly',
      output_schema: { type: 'object' },
      result_command: 'cat',
      model: 'opus',
    });
    await tim('set', '1', '--no-schema', '--no-result-command', '--no-model', '--no-proposals');
    expect(getScheduledTask(server.db, 1)).toMatchObject({
      name: 'Nightly',
      output_schema: null,
      result_command: null,
      model: null,
      proposal_types: [],
    });

    expect(await tim('disable', '1')).toContain('Disabled scheduled task 1');
    expect(getScheduledTask(server.db, 1)?.enabled).toBe(false);
    expect(await tim('enable', '1')).toContain('Enabled scheduled task 1');

    startScheduledTaskRun(server.db, { scheduledTaskId: 1, reason: 'manual' });
    completeScheduledTaskRun(server.db, 1, {
      summary: 'x',
      nothingToReport: false,
      data: null,
      proposals: [{ type: 'chat', payload: { title: 'Fix it', prompt: 'Fix' } }],
    });
    expect(await tim('show', '1')).toContain('completed');
    expect(JSON.parse(await tim('show', '1', '--json'))).toEqual({
      ...getScheduledTask(server.db, 1),
      runs: listScheduledTaskRuns(server.db, 1),
    });

    vi.mocked(promptConfirm).mockResolvedValueOnce(false);
    expect(await tim('remove', '1')).toContain('was not deleted');
    expect(vi.mocked(promptConfirm).mock.calls[0][0].message).toContain('1 of its proposals');
    expect(await tim('remove', '1', '--yes')).toContain('Deleted scheduled task 1');
    expect(listScheduledTasks(server.db, project.id)).toEqual([]);
    expect(server.server.apiInboxUpdates).toEqual([project.id]);
    expect(hostRows()).toEqual([]);
  });

  test('shows the refusals of the server', async () => {
    await expect(tim(...add, '--timezone', 'Mars/Base')).rejects.toThrow(
      'Unknown time zone: Mars/Base'
    );
    await expect(tim(...add, '--proposals', 'boardflow_issue')).rejects.toThrow(
      'Boardflow has no credentials'
    );
    const other = server.addProject('github.com__acme__other', 'Other');
    const otherId = addScheduledTask(server.db, other.id, {
      name: 'Other',
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
    }).id;
    for (const args of [['show'], ['disable'], ['remove', '--yes'], ['run']]) {
      await expect(tim(args[0], String(otherId), ...args.slice(1))).rejects.toThrow(
        `Scheduled task ${otherId} not found`
      );
    }
    expect(getScheduledTask(server.db, otherId)?.enabled).toBe(true);
    expect(spawnScheduledTaskRunProcess).not.toHaveBeenCalled();
    expect(hostRows()).toEqual([]);
  });

  test('asks the server to start a run', async () => {
    const id = String(addOnServer());
    expect(await tim('run', id)).toBe(
      `Started run 1 on the server. See the result with \`tim scheduled-task show ${id}\`.\n`
    );
    expect(spawnScheduledTaskRunProcess).toHaveBeenCalledExactlyOnceWith(
      { scheduledTaskId: 1, runId: 1 },
      serverWorkspace
    );
    await expect(tim('run', id)).rejects.toThrow('A scheduled task is running in this project');

    server.db.run("UPDATE scheduled_task_run SET status = 'completed'");
    vi.mocked(spawnScheduledTaskRunProcess).mockResolvedValueOnce({
      success: false,
      error: 'tim was not found',
    });
    await expect(tim('run', id)).rejects.toThrow('tim was not found');
    await expect(tim('run', id, '--run-id', '1')).rejects.toThrow('only for the web server');
    expect(hostRows()).toEqual([]);
  });

  test('sends a change one time, and tells what is known about it', async () => {
    await tim('list');
    server.requests.length = 0;
    server.mode = 'down';
    await expect(tim(...add)).rejects.toThrow('The server possibly did the change');
    expect(server.requests.filter((action) => action === 'scheduled-task-add')).toHaveLength(1);

    server.stopServer();
    const failure = tim(...add);
    await expect(failure).rejects.toThrow('Cannot reach the tim server');
    await expect(failure).rejects.toThrow('Nothing changed.');
    await expect(tim('list')).rejects.toThrow('Cannot reach the tim server');
    expect(hostRows()).toEqual([]);
  });

  test('shows, edits, applies, and dismisses proposals of the server', async () => {
    addProposals();
    const list = await tim('proposals');
    expect(list).toContain('chat  pending  Fix it');
    expect(list).toContain('plan  pending  Remove the old format');
    expect(JSON.parse(await tim('proposals', 'list', '--json'))).toHaveLength(2);

    await expect(tim('proposals', 'edit', '1', '--payload', '{"title":"x"}')).rejects.toThrow(
      'prompt:'
    );
    await tim('proposals', 'edit', '1', '--payload', '{"title":"New","prompt":"Fix all"}');
    expect(await tim('proposals', 'show', '1')).toContain('"prompt": "Fix all"');

    await expect(tim('proposals', 'apply', '1', '--start', 'agent')).rejects.toThrow(
      '--start is not an option of a chat proposal'
    );
    await expect(tim('proposals', 'apply', '2', '--model', 'opus')).rejects.toThrow(
      '--model is not an option of a plan proposal'
    );
    vi.mocked(launchChat).mockRejectedValueOnce(new Error('No agent binary'));
    await expect(tim('proposals', 'apply', '1')).rejects.toThrow('No agent binary');
    expect(getScheduledTaskProposal(server.db, 1)).toMatchObject({
      state: 'pending',
      error: 'No agent binary',
    });

    expect(await tim('proposals', 'apply', '1')).toBe(
      `Applied proposal 1: Chat (/projects/${project.id}/sessions/chat/chat-1).\n`
    );
    expect(vi.mocked(launchChat).mock.lastCall?.[0]).toMatchObject({
      executor: 'claude-code',
      initialPrompt: 'Fix all',
      title: 'New',
    });
    await expect(tim('proposals', 'apply', '1')).rejects.toThrow('already applied');

    await tim('proposals', 'dismiss', '2');
    expect(getScheduledTaskProposal(server.db, 2)?.state).toBe('dismissed');
    expect(getPlansByProject(server.db, project.id)).toEqual([]);
    expect(await tim('proposals')).toContain('no undecided proposals');
    expect(server.server.apiInboxUpdates.length).toBeGreaterThanOrEqual(3);
    expect(hostRows()).toEqual([]);
  });

  test('applies a plan proposal without a start', async () => {
    addProposals();
    expect(await tim('proposals', 'apply', '2')).toContain('Applied proposal 2: Plan 1');
    expect(getPlansByProject(server.db, project.id)).toMatchObject([
      { title: 'Remove the old format' },
    ]);
    await expect(tim('proposals', 'show', '9')).rejects.toThrow('Proposal 9 not found');
  });
});
