import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { promptConfirm } from '../../common/input.js';
import { FakeBoardflow } from '../../common/boardflow/test_helpers.js';
import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { listRecentInboxItems, type InboxItemRow } from '../db/inbox_item.js';
import { createRunnerHost } from '../db/host.js';
import { getOrCreateProject } from '../db/project.js';
import { setProjectSetting } from '../db/project_settings.js';
import {
  applyScheduledTaskProposal,
  claimScheduledTaskProposal,
  completeScheduledTaskRun,
  dismissScheduledTaskProposal,
  getActiveScheduledTaskRun,
  getResultCommandState,
  getScheduledTask,
  getScheduledTaskRun,
  interruptScheduledTaskRun,
  listUndecidedScheduledTaskProposals,
  listScheduledTaskRunProposals,
  listScheduledTaskRuns,
  listScheduledTasks,
  startScheduledTaskRun,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { recordWorkspace } from '../db/workspace.js';
import type { ExecutorOutput } from '../executors/types.js';
import { HOST_POLICY_SETTING_KEY } from '../projects/host_policy.js';
import { addScheduledTask, type ScheduledTaskSettings } from '../scheduled_tasks/service.js';
import {
  handleScheduledTaskAddCommand,
  handleScheduledTaskEnabledCommand,
  handleScheduledTaskListCommand,
  handleScheduledTaskProposalApplyCommand,
  handleScheduledTaskProposalDismissCommand,
  handleScheduledTaskProposalEditCommand,
  handleScheduledTaskProposalListCommand,
  handleScheduledTaskProposalShowCommand,
  handleScheduledTaskRemoveCommand,
  handleScheduledTaskRunCommand,
  handleScheduledTaskSetCommand,
  handleScheduledTaskShowCommand,
} from './scheduled_task.js';
import { handleScheduledTaskAgentRunCommand } from './scheduled_task_run.js';

vi.mock('../../common/input.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/input.js')>()),
  promptConfirm: vi.fn(),
}));

const CHAT = { type: 'chat', title: 'Fix it', prompt: 'Fix the test' };

describe('tim scheduled-task', () => {
  let tempDir: string;
  let project: string;
  let projectId: number;
  const envNames = [
    'XDG_CONFIG_HOME',
    'BOARD_URL',
    'TIM_NO_SERVER',
    'TIM_NOTIFY_SUPPRESS',
  ] as const;
  let originalEnv: Array<string | undefined>;

  beforeEach(async () => {
    closeDatabaseForTesting();
    originalEnv = envNames.map((name) => process.env[name]);
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-scheduled-task-'));
    process.env.XDG_CONFIG_HOME = tempDir;
    process.env.TIM_NO_SERVER = '1';
    delete process.env.TIM_NOTIFY_SUPPRESS;
    projectId = getOrCreateProject(getDatabase(), 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    project = String(projectId);
    vi.mocked(promptConfirm).mockReset();
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    envNames.forEach((name, index) => {
      const value = originalEnv[index];
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    });
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function capture(command: () => Promise<void>): Promise<string> {
    const { adapter, calls } = createRecordingAdapter();
    await runWithLogger(adapter, command);
    return calls
      .filter((call) => call.method === 'writeStdout')
      .map((call) => call.args.join(''))
      .join('');
  }

  const listJson = async (): Promise<unknown> =>
    JSON.parse(await capture(() => handleScheduledTaskListCommand({ project, json: true })));

  describe('management', () => {
    const required = { name: 'Daily', prompt: 'Check', cron: '0 9 * * *', timezone: 'UTC' };

    test('creates, changes, disables, enables, and deletes a scheduled task', async () => {
      const promptFile = path.join(tempDir, 'prompt.md');
      const schemaFile = path.join(tempDir, 'schema.json');
      await fs.writeFile(promptFile, 'Check the project\n');
      await fs.writeFile(schemaFile, '{"type": "object"}');
      expect(await capture(() => handleScheduledTaskListCommand({ project }))).toContain(
        'no scheduled tasks'
      );

      await capture(() =>
        handleScheduledTaskAddCommand({
          project,
          name: 'Daily',
          cron: '0 9 * * *',
          promptFile,
          schemaFile,
          proposals: 'chat, plan',
          resultCommand: 'cat',
          resultCommandMode: 'manual',
        })
      );
      expect(await listJson()).toMatchObject([
        {
          id: 1,
          prompt: 'Check the project\n',
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          output_schema: { type: 'object' },
          proposal_types: ['chat', 'plan'],
          result_command_mode: 'manual',
          enabled: true,
          next_run_at: expect.any(String),
        },
      ]);

      const changed = await capture(() =>
        handleScheduledTaskSetCommand('1', {
          project,
          cron: '30 6 * * 1',
          timezone: 'UTC',
          schema: false,
          proposals: false,
          resultCommand: false,
          model: false,
        })
      );
      expect(changed).toMatch(/Changed scheduled task 1 \(next run .*T06:30:00.000Z\)/);
      expect(await listJson()).toMatchObject([
        {
          name: 'Daily',
          cron: '30 6 * * 1',
          output_schema: null,
          proposal_types: [],
          result_command: null,
          model: null,
        },
      ]);

      await capture(() => handleScheduledTaskEnabledCommand('1', false, { project }));
      expect(await listJson()).toMatchObject([{ enabled: false, next_run_at: null }]);
      expect(await capture(() => handleScheduledTaskListCommand({ project }))).toBe(
        '    1  Daily\n       30 6 * * 1 (UTC), disabled\n'
      );
      await capture(() => handleScheduledTaskEnabledCommand('1', true, { project }));
      expect(await listJson()).toMatchObject([{ enabled: true, next_run_at: expect.any(String) }]);

      await capture(() => handleScheduledTaskRemoveCommand('1', { project, yes: true }));
      expect(promptConfirm).not.toHaveBeenCalled();
      expect(await listJson()).toEqual([]);
    });

    test('refuses invalid values, and stores nothing', async () => {
      const add = (options: object): Promise<string> =>
        capture(() => handleScheduledTaskAddCommand({ project, ...required, ...options }));
      await expect(add({ cron: 'daily' })).rejects.toThrow('Invalid cron expression "daily"');
      await expect(add({ timezone: 'Mars/Base' })).rejects.toThrow('Unknown time zone: Mars/Base');
      await expect(add({ cron: '0 0 31 2 *' })).rejects.toThrow('never occurs');
      await expect(add({ schema: '{' })).rejects.toThrow('not valid JSON');
      await expect(add({ schema: '{"type": "x"}' })).rejects.toThrow('schema is not valid');
      await expect(add({ prompt: undefined })).rejects.toThrow('--prompt-file');
      await expect(add({ promptFile: 'x' })).rejects.toThrow('only one of --prompt');
      expect(listScheduledTasks(getDatabase(), projectId)).toEqual([]);
    });

    test('offers a Boardflow type only with credentials', async () => {
      const add = (): Promise<string> =>
        capture(() =>
          handleScheduledTaskAddCommand({ project, ...required, proposals: 'boardflow_issue' })
        );
      await expect(add()).rejects.toThrow('Boardflow has no credentials');
      process.env.BOARD_URL = 'http://localhost:1';
      await add();
      delete process.env.BOARD_URL;
      await capture(() => handleScheduledTaskSetCommand('1', { project, name: 'New' }));
      expect(await listJson()).toMatchObject([
        { name: 'New', proposal_types: ['boardflow_issue'] },
      ]);
    });

    test('set needs a setting and a scheduled task of the selected project', async () => {
      await capture(() => handleScheduledTaskAddCommand({ project, ...required }));
      await expect(handleScheduledTaskSetCommand('1', { project })).rejects.toThrow('at least one');
      const other = String(
        getOrCreateProject(getDatabase(), 'github.com__owner__other', { origin: 'created' }).id
      );
      await expect(
        handleScheduledTaskSetCommand('1', { project: other, name: 'x' })
      ).rejects.toThrow(`Scheduled task 1 not found in project ${other}`);
      await expect(handleScheduledTaskShowCommand('x', { project })).rejects.toThrow('Invalid');
    });

    test('show prints the settings and the latest runs', async () => {
      await capture(() => handleScheduledTaskAddCommand({ project, ...required }));
      startScheduledTaskRun(getDatabase(), { scheduledTaskId: 1, reason: 'manual' });
      interruptScheduledTaskRun(getDatabase(), 1, { error: 'It stopped' });
      const output = await capture(() => handleScheduledTaskShowCommand('1', { project }));
      expect(output).toContain('1: Daily\nSchedule: 0 9 * * * (UTC), next run');
      expect(output).toContain('Prompt:\nCheck\n');
      expect(output).toContain('interrupted: It stopped');
      const json = await capture(() =>
        handleScheduledTaskShowCommand('1', { project, json: true })
      );
      expect(JSON.parse(json)).toMatchObject({ id: 1, runs: [{ id: 1, status: 'interrupted' }] });
    });

    test('remove asks for a confirmation', async () => {
      await capture(() => handleScheduledTaskAddCommand({ project, ...required }));
      vi.mocked(promptConfirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const remove = (): Promise<string> =>
        capture(() => handleScheduledTaskRemoveCommand('1', { project }));
      expect(await remove()).toContain('was not deleted');
      expect(listScheduledTasks(getDatabase(), projectId)).toHaveLength(1);
      expect(await remove()).toContain('Deleted');
      expect(listScheduledTasks(getDatabase(), projectId)).toEqual([]);
    });
  });

  test('shows, edits, and dismisses proposals of the local database', async () => {
    const db = getDatabase();
    const { id } = addScheduledTask(db, projectId, {
      name: 'Daily',
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
    });
    const empty = await capture(() => handleScheduledTaskProposalListCommand({ project }));
    expect(empty).toContain('no undecided proposals');
    startScheduledTaskRun(db, { scheduledTaskId: id, reason: 'manual' });
    completeScheduledTaskRun(db, 1, {
      summary: 'x',
      nothingToReport: false,
      data: null,
      proposals: [{ type: 'chat', payload: { title: 'Fix it', prompt: 'Fix the test' } }],
    });
    const show = (): Promise<string> =>
      capture(() => handleScheduledTaskProposalShowCommand('1', { project, json: true }));

    expect(await capture(() => handleScheduledTaskProposalListCommand({ project }))).toBe(
      '    1  chat  pending  Fix it\n       Daily (scheduled task 1), run 1\n'
    );
    await expect(
      handleScheduledTaskProposalEditCommand('1', { project, payload: '{"title":"x"}' })
    ).rejects.toThrow('prompt:');
    await expect(handleScheduledTaskProposalEditCommand('1', { project })).rejects.toThrow(
      '--payload-file'
    );
    const payloadFile = path.join(tempDir, 'payload.json');
    await fs.writeFile(payloadFile, '{"title":"New","prompt":"Fix all"}');
    await capture(() => handleScheduledTaskProposalEditCommand('1', { project, payloadFile }));
    const edited = await show();
    expect(JSON.parse(edited)).toMatchObject({
      state: 'pending',
      payload: { title: 'New', prompt: 'Fix all' },
      original_payload: { title: 'Fix it' },
    });

    await expect(handleScheduledTaskProposalApplyCommand('1', { project })).rejects.toThrow(
      'Only the web server can apply a proposal'
    );
    expect(await show()).toBe(edited);

    const other = String(
      getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id
    );
    await expect(
      handleScheduledTaskProposalDismissCommand('1', { project: other })
    ).rejects.toThrow(`Proposal 1 not found in project ${other}`);
    await capture(() => handleScheduledTaskProposalDismissCommand('1', { project }));
    expect(JSON.parse(await show())).toMatchObject({ state: 'dismissed' });
    expect(listRecentInboxItems(db, {}).filter((item) => item.read_at === null)).toEqual([]);
    await expect(handleScheduledTaskProposalDismissCommand('1', { project })).rejects.toThrow(
      'already dismissed'
    );
  });

  describe('run', () => {
    type Step = (context: { prompt: string; resultPath: string }) => Promise<ExecutorOutput | void>;

    let workspaceDir: string;
    let primaryDir: string;
    let payloadPath: string;
    let prompts: string[];

    beforeEach(async () => {
      workspaceDir = path.join(tempDir, 'workspace');
      primaryDir = path.join(tempDir, 'primary');
      payloadPath = path.join(tempDir, 'payloads');
      await fs.mkdir(workspaceDir);
      await fs.mkdir(primaryDir);
      await fs.writeFile(
        path.join(tempDir, 'tim.yml'),
        JSON.stringify({ notifications: { command: `cat >> '${payloadPath}'` } })
      );
      recordWorkspace(getDatabase(), {
        projectId,
        workspacePath: primaryDir,
        workspaceType: 'primary',
      });
      prompts = [];
    });

    function create(settings: Partial<ScheduledTaskSettings> = {}): number {
      return addScheduledTask(getDatabase(), projectId, {
        name: 'Daily',
        prompt: 'Check the project',
        cron: '0 9 * * *',
        timezone: 'UTC',
        proposalTypes: ['chat', 'plan'],
        ...settings,
      }).id;
    }

    const write =
      (value: unknown, output?: ExecutorOutput): Step =>
      async ({ resultPath }) => {
        await fs.writeFile(resultPath, typeof value === 'string' ? value : JSON.stringify(value));
        return output;
      };

    /** Run with one agent step for each expected session. Returns the latest run. */
    async function run(
      id: number,
      steps: Step[],
      options: { runId?: string } = {}
    ): Promise<ScheduledTaskRunRow> {
      const { adapter } = createRecordingAdapter();
      const remaining = [...steps];
      try {
        await runWithLogger(adapter, () =>
          handleScheduledTaskRunCommand(
            String(id),
            { project, ...options },
            { config: path.join(tempDir, 'tim.yml') },
            {
              setupWorkspace: async (cwd) => {
                expect(cwd).toBe(primaryDir);
                return workspaceDir;
              },
              createExecutor: () => ({
                execute: async (prompt) => {
                  prompts.push(prompt!);
                  const resultPath = /^\/.*scheduled-task-result-\d+\.json$/m.exec(prompt!)![0];
                  expect(resultPath.startsWith(path.join(workspaceDir, '.tim', 'tmp'))).toBe(true);
                  return remaining.shift()!({ prompt: prompt!, resultPath });
                },
              }),
            }
          )
        );
      } finally {
        expect(remaining).toEqual([]);
        expect(await fs.readdir(path.join(workspaceDir, '.tim', 'tmp')).catch(() => [])).toEqual(
          []
        );
        expect(await fs.readdir(primaryDir)).toEqual([]);
      }
      return listScheduledTaskRuns(getDatabase(), id, 1)[0];
    }

    const inbox = (): InboxItemRow[] => listRecentInboxItems(getDatabase(), { projectId });
    const payloads = async (): Promise<unknown[]> =>
      (await fs.readFile(payloadPath, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));

    test('stores the result, the proposals, and the inbox item, and sends a notification', async () => {
      const id = create();
      const nextRunAt = getScheduledTask(getDatabase(), id)?.next_run_at;
      const result = await run(id, [write({ summary: 'Found *one*', proposals: [CHAT], data: 3 })]);
      expect(result).toMatchObject({
        status: 'completed',
        reason: 'manual',
        pid: process.pid,
        summary: 'Found *one*',
        data: 3,
      });
      expect(listScheduledTaskRunProposals(getDatabase(), result.id)).toMatchObject([
        { type: 'chat', state: 'pending', original_payload: { title: 'Fix it' } },
      ]);
      expect(inbox()).toMatchObject([
        { kind: 'scheduled_task_result', pr_title: 'Daily: 1 proposal', summary: 'Found *one*' },
      ]);
      expect(await payloads()).toMatchObject([
        {
          command: 'scheduled-task',
          event: 'scheduled_task_result',
          status: 'success',
          message: 'tim scheduled task: Daily: 1 proposal',
        },
      ]);
      expect(getScheduledTask(getDatabase(), id)?.next_run_at).toBe(nextRunAt);
    });

    test('gives the agent the Boardflow lists, and continues without them', async () => {
      const boardflow = new FakeBoardflow();
      process.env.BOARD_URL = boardflow.url;
      try {
        const { id } = addScheduledTask(
          getDatabase(),
          projectId,
          {
            name: 'Daily',
            prompt: 'Check',
            cron: '@daily',
            timezone: 'UTC',
            proposalTypes: ['boardflow_issue'],
          },
          { hasBoardflow: true }
        );
        const payload = { title: 'A', body: 'B', projectId: 'p_two', assigneeId: 'u_one' };
        const proposal = { type: 'boardflow_issue', ...payload };
        const result = await run(id, [write({ summary: 'x', proposals: [proposal] })]);
        expect(prompts[0]).toContain('- `p_one`: Project One (active)\n- `p_two`: Project Two');
        expect(prompts[0]).toContain('- `u_two`: Person Two');
        expect(listScheduledTaskRunProposals(getDatabase(), result.id)).toMatchObject([
          { type: 'boardflow_issue', original_payload: payload },
        ]);

        boardflow.isDown = true;
        expect((await run(id, [write({ summary: 'x' })])).status).toBe('completed');
        expect(prompts[1]).toContain('The lists of projects and people are not available');
        delete process.env.BOARD_URL;
        expect((await run(id, [write({ summary: 'x' })])).status).toBe('completed');
        expect(prompts[2]).toContain('The lists of projects and people are not available');
        expect(boardflow.created).toEqual([]);
      } finally {
        await boardflow.stop();
      }
    });

    test('starts an automatic command after the result, also for an empty result', async () => {
      const inputPath = path.join(tempDir, 'input.json');
      const id = create({ resultCommand: `cat > '${inputPath}'; pwd` });
      const result = await run(id, [write({ summary: 'Nothing', nothingToReport: true })]);
      expect(result).toMatchObject({
        status: 'completed',
        command_exit_code: 0,
        command_output: `${await fs.realpath(primaryDir)}\n`,
      });
      expect(JSON.parse(await fs.readFile(inputPath, 'utf8'))).toEqual({
        summary: 'Nothing',
        nothingToReport: true,
        proposals: [],
      });
      expect(inbox()).toEqual([]);
      expect(await payloads()).toEqual([]);
    });

    test('a failed automatic command keeps the result, and replaces the inbox item', async () => {
      const id = create({ resultCommand: 'echo "No access" >&2; exit 2' });
      const result = await run(id, [write({ summary: 'Found', proposals: [CHAT] })]);
      expect(result).toMatchObject({ status: 'completed', summary: 'Found', command_exit_code: 2 });
      expect(listUndecidedScheduledTaskProposals(getDatabase(), projectId)).toHaveLength(1);
      const title = 'Daily: the result command failed';
      expect(inbox()).toMatchObject([{ pr_title: title, summary: 'Exit code 2: No access' }]);
      expect(await payloads()).toMatchObject([
        { status: 'error', message: `tim scheduled task: ${title}` },
      ]);
    });

    test('does not start a manual command, or a command of a failed run', async () => {
      const startedPath = path.join(tempDir, 'started');
      const resultCommand = `touch '${startedPath}'`;
      const manual = create({ resultCommand, resultCommandMode: 'manual' });
      const result = await run(manual, [write({ summary: 'x' })]);
      expect(getResultCommandState(result)).toBe('not_started');
      const automatic = create({ name: 'Second', resultCommand });
      await expect(run(automatic, [async () => failure])).rejects.toThrow();
      await expect(fs.stat(startedPath)).rejects.toThrow();
    });

    test('asks for one correction with the errors and the first output', async () => {
      const outputSchema = { type: 'object', required: ['count'] };
      const result = await run(create({ outputSchema }), [
        write({ summary: 'x', data: {} }, { content: 'I counted 4' }),
        write({ summary: 'x', data: { count: 4 } }),
      ]);
      expect(result).toMatchObject({ status: 'completed', data: { count: 4 } });
      expect(prompts[1]).toContain("must have required property 'count'");
      expect(prompts[1]).toContain('I counted 4');
      expect(prompts[1]).not.toContain('Check the project');
    });

    test('fails after the second invalid result', async () => {
      const id = create();
      const nothing: Step = async () => {};
      await expect(run(id, [nothing, nothing])).rejects.toThrow('The result file does not exist');
      await expect(run(id, [write('{'), write({ proposals: [CHAT] })])).rejects.toThrow('summary');
      const [latest] = listScheduledTaskRuns(getDatabase(), id);
      expect(latest).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('also after one correction'),
      });
      expect(listUndecidedScheduledTaskProposals(getDatabase(), projectId)).toEqual([]);
      expect(inbox()).toHaveLength(2);
      expect(await payloads()).toMatchObject([{ status: 'error' }, { status: 'error' }]);
      expect(getScheduledTask(getDatabase(), id)).toMatchObject({
        enabled: true,
        next_run_at: expect.any(String),
      });
    });

    const failure: ExecutorOutput = {
      content: 'FAILED: No access',
      success: false,
      failureDetails: { requirements: '', problems: 'No access' },
    };

    test.each<[string, Step]>([
      ['reports a failure without a result', async () => failure],
      [
        'throws',
        async () => {
          throw new Error('No access');
        },
      ],
    ])('fails without a correction when the agent %s', async (_name, step) => {
      const id = create();
      await expect(run(id, [step])).rejects.toThrow('No access');
      expect(getScheduledTaskRun(getDatabase(), 1)).toMatchObject({ status: 'failed' });
      expect(inbox()).toMatchObject([{ pr_title: 'Daily did not complete' }]);
    });

    test('uses a valid result also when the last message looks like a failure', async () => {
      const result = await run(create(), [write({ summary: 'Tests failed' }, failure)]);
      expect(result).toMatchObject({ status: 'completed', summary: 'Tests failed' });
    });

    test('does not use a result file from an earlier time', async () => {
      const id = create();
      const directory = path.join(workspaceDir, '.tim', 'tmp');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'scheduled-task-result-1.json'), '{"summary":"Old"}');
      const result = await run(id, [async () => {}, write({ summary: 'New' })]);
      expect(result.summary).toBe('New');
    });

    test.each([
      { notifyWhenEmpty: false, output: { nothingToReport: true }, items: 0 },
      { notifyWhenEmpty: true, output: { nothingToReport: true }, items: 1 },
      { notifyWhenEmpty: false, output: { nothingToReport: false }, items: 1 },
      { notifyWhenEmpty: false, output: { nothingToReport: true, proposals: [CHAT] }, items: 1 },
    ])('makes an inbox item by the settings: %j', async ({ notifyWhenEmpty, output, items }) => {
      const result = await run(create({ notifyWhenEmpty }), [write({ summary: 'x', ...output })]);
      expect(result.status).toBe('completed');
      expect(inbox()).toHaveLength(items);
      expect(await payloads()).toHaveLength(items);
    });

    test('tells the agent about the last run and the earlier proposals', async () => {
      const db = getDatabase();
      const id = create();
      const titled = (title: string): object => ({ ...CHAT, title });
      await run(id, [
        write({
          summary: 'First summary',
          proposals: [titled('Pending'), titled('Applied'), titled('Dismissed')],
        }),
      ]);
      const [pending, applied, dismissed] = listUndecidedScheduledTaskProposals(db, projectId);
      claimScheduledTaskProposal(db, applied.id);
      applyScheduledTaskProposal(db, applied.id, { label: 'Chat', href: null });
      dismissScheduledTaskProposal(db, dismissed.id);

      await run(id, [write({ summary: 'Second' })]);
      expect(prompts[1]).toContain('First summary');
      expect(prompts[1]).toContain('Do not repeat them');
      expect(prompts[1]).toContain(
        '- [pending] chat: Pending\n- [applied] chat: Applied\n- [dismissed] chat: Dismissed'
      );
      expect(listUndecidedScheduledTaskProposals(db, projectId)).toEqual([pending]);
    });

    test('uses the run of the web server, with the settings from its start', async () => {
      const db = getDatabase();
      const id = create({ notifyWhenEmpty: true });
      startScheduledTaskRun(db, { scheduledTaskId: id, reason: 'schedule' });
      await handleScheduledTaskSetCommand(String(id), {
        project,
        prompt: 'New prompt',
        notifyWhenEmpty: false,
      });
      const result = await run(id, [write({ summary: 'x', nothingToReport: true })], {
        runId: '1',
      });
      expect(result).toMatchObject({ id: 1, reason: 'schedule', status: 'completed' });
      expect(prompts[0]).toContain('Check the project');
      expect(inbox()).toHaveLength(1);

      await expect(run(id, [], { runId: '1' })).rejects.toThrow('Run 1 is already completed');
      await expect(run(id, [], { runId: '9' })).rejects.toThrow('Run 9 not found');
    });

    test.each<[string, Step]>([
      ['completes', write({ summary: 'Late', proposals: [CHAT] })],
      [
        'fails',
        async () => {
          throw new Error('Late');
        },
      ],
    ])('changes nothing when the run was interrupted before the agent %s', async (_name, step) => {
      const id = create();
      const interrupted: Step = async (context) => {
        interruptScheduledTaskRun(getDatabase(), 1, { error: 'Too long' });
        return step(context);
      };
      await run(id, [interrupted]).catch((err: Error) => expect(err.message).toBe('Late'));
      expect(getScheduledTaskRun(getDatabase(), 1)).toMatchObject({
        status: 'interrupted',
        error: 'Too long',
        summary: null,
      });
      expect(listScheduledTaskRunProposals(getDatabase(), 1)).toEqual([]);
      expect(inbox()).toEqual([]);
      expect(await payloads()).toEqual([]);
    });

    test('refuses a manual run while a different run is active', async () => {
      const db = getDatabase();
      const first = create();
      const second = create({ name: 'Second' });
      startScheduledTaskRun(db, { scheduledTaskId: first, reason: 'schedule' });
      await expect(run(second, [])).rejects.toThrow(
        'Run 1 of the scheduled task "Daily" is active in this project'
      );
      expect(getActiveScheduledTaskRun(db, projectId)?.id).toBe(1);

      // A run whose process died does not block the project.
      db.run("UPDATE scheduled_task_run SET heartbeat_at = '2020-01-01T00:00:00.000Z'");
      expect((await run(second, [write({ summary: 'x' })])).status).toBe('completed');
      expect(getScheduledTaskRun(db, 1)?.status).toBe('interrupted');
    });

    test('a failure before the agent starts also ends the run with an inbox item', async () => {
      const db = getDatabase();
      const id = create();
      startScheduledTaskRun(db, { scheduledTaskId: id, reason: 'schedule' });
      await fs.writeFile(path.join(tempDir, 'tim.yml'), 'notifications: 5');
      await expect(run(id, [], { runId: '1' })).rejects.toThrow();
      expect(getScheduledTaskRun(db, 1)?.status).toBe('failed');
      expect(inbox()).toHaveLength(1);
    });

    test('refuses a project that runs on a runner host, and makes no run (AS-11)', async () => {
      const db = getDatabase();
      createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
      setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
        mode: 'required',
        hostId: 'laptop',
      });
      const id = create();
      await expect(run(id, [])).rejects.toThrow(
        'Project owner/repo runs on host Laptop. Use Run now in the web interface.'
      );
      expect(listScheduledTaskRuns(db, id)).toEqual([]);
    });

    test('needs a primary workspace, and makes no run without one', async () => {
      const id = create();
      getDatabase().run('DELETE FROM workspace');
      await expect(run(id, [])).rejects.toThrow('does not have a primary workspace');
      expect(listScheduledTaskRuns(getDatabase(), id)).toEqual([]);
    });
  });

  describe('agent-run', () => {
    let projectDir: string;
    let specFile: string;
    let output: string;
    let agentCalls: number;

    beforeEach(async () => {
      projectDir = path.join(tempDir, 'notes');
      const runDir = path.join(tempDir, 'run');
      specFile = path.join(runDir, 'spec.json');
      output = path.join(runDir, 'output.json');
      agentCalls = 0;
      await fs.mkdir(projectDir);
      await fs.mkdir(runDir);
    });

    /** The run is not in the database of this host. */
    async function agentRun(
      agent: object,
      execute: (resultPath: string) => Promise<ExecutorOutput | void>
    ): Promise<unknown> {
      await fs.writeFile(
        specFile,
        JSON.stringify({
          kind: 'scheduled-task-run',
          runId: 812,
          target: { path: projectDir, projectKind: 'directory' },
          repositoryId: 'local__notes',
          agent: {
            runId: 812,
            projectId: 999,
            title: 'Daily',
            prompt: 'Check',
            executor: 'claude-code',
            proposalTypes: ['chat'],
            outputSchema: null,
            lastCompletedRun: null,
            earlierProposals: [],
            boardflow: null,
            ...agent,
          },
        })
      );
      await capture(() =>
        handleScheduledTaskAgentRunCommand(
          { specFile, output },
          {
            setupWorkspace: async () => {
              throw new Error('A directory project has no trunk workspace');
            },
            createExecutor: (_input, baseDir) => ({
              execute: async () => {
                agentCalls++;
                expect(baseDir).toBe(projectDir);
                return await execute(path.join(baseDir, '.tim/tmp/scheduled-task-result-812.json'));
              },
            }),
          }
        )
      );
      return JSON.parse(await fs.readFile(output, 'utf8'));
    }

    test('writes the result in the form of the result file, and its process ID', async () => {
      const file = { summary: 'Done', proposals: [CHAT] };
      expect(
        await agentRun({}, (resultPath) => fs.writeFile(resultPath, JSON.stringify(file)))
      ).toEqual({ ok: true, output: expect.objectContaining(file) });
      expect(await fs.readFile(path.join(tempDir, 'run', 'pid'), 'utf8')).toBe(String(process.pid));
    });

    test('writes the failure', async () => {
      expect(
        await agentRun({}, async () => {
          throw new Error('No executor');
        })
      ).toEqual({ ok: false, error: 'No executor' });
      expect(
        await agentRun({}, async () => ({
          content: 'FAILED: no access',
          success: false,
          failureDetails: { problems: 'No access' },
        }))
      ).toEqual({
        ok: false,
        error: expect.stringContaining('No access'),
        reportedFailure: true,
      });
    });

    test('refuses an invalid spec before the agent starts', async () => {
      await expect(agentRun({ executor: 'bash' }, async () => {})).rejects.toThrow(
        `The spec file ${specFile} is not valid`
      );
      expect(agentCalls).toBe(0);
      await expect(fs.stat(output)).rejects.toThrow('ENOENT');
    });
  });
});
