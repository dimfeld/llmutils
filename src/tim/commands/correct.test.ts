import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import type { CorrectModels } from '../correct/run.js';
import {
  finishCorrectRun,
  getCorrectRun,
  heartbeatCorrectRun,
  listCorrectFindings,
  startCorrectRun,
} from '../db/correct.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { countTotalInboxItems } from '../db/inbox_item.js';
import { upsertPrStatus } from '../db/pr_status.js';
import { getOrCreateProject } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import {
  handleCorrectListCommand,
  handleCorrectReportCommand,
  handleCorrectRunCommand,
  handleCorrectShowCommand,
  parseSince,
  type CorrectRunCommandOptions,
} from './correct.js';

test('parseSince reads ages and dates', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  expect(parseSince('30d', now).toISOString()).toBe('2026-11-17T12:00:00.000Z');
  expect(parseSince('2w', now).toISOString()).toBe('2026-12-03T12:00:00.000Z');
  expect(parseSince('12h', now).toISOString()).toBe('2026-12-17T00:00:00.000Z');
  expect(parseSince('2026-11-01', now).toISOString()).toBe('2026-11-01T00:00:00.000Z');
  for (const value of ['', '30', 'soon', '2026-99-99']) {
    expect(() => parseSince(value, now)).toThrow('Invalid --since');
  }
});

describe('tim correct run', () => {
  let tempDir: string;
  let configPath: string;
  let projectId: number;
  const originalConfigHome = process.env.XDG_CONFIG_HOME;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-correct-'));
    process.env.XDG_CONFIG_HOME = tempDir;
    configPath = path.join(tempDir, 'tim.yml');
    await fs.writeFile(configPath, 'githubUsername: dimfeld\n');

    const db = getDatabase();
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    const createdAt = new Date().toISOString();
    for (const [prNumber, author] of [
      [1, 'dimfeld'],
      [2, 'alice'],
    ] as const) {
      upsertPrStatus(db, {
        prUrl: `https://github.com/owner/repo/pull/${prNumber}`,
        owner: 'owner',
        repo: 'repo',
        prNumber,
        author,
        state: 'open',
        draft: false,
        lastFetchedAt: createdAt,
        reviewThreads: ['chatgpt-codex-connector[bot]', 'bob'].map((reviewer, index) => ({
          threadId: `T${prNumber}-${index}`,
          path: 'src/a.ts',
          isResolved: true,
          isOutdated: false,
          comments: [
            { commentId: `c${prNumber}-${index}`, author: reviewer, body: 'Bad.', createdAt },
            {
              commentId: `r${prNumber}-${index}`,
              author,
              body: index === 0 ? 'Fixed in abc1234' : 'Why?',
              createdAt,
            },
          ],
        })),
      });
    }
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    if (originalConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalConfigHome;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function run(options: CorrectRunCommandOptions): Promise<string> {
    const { adapter, calls } = createRecordingAdapter();
    await runWithLogger(adapter, () =>
      handleCorrectRunCommand({ project: String(projectId), ...options }, { config: configPath })
    );
    return stripVTControlCharacters(
      calls
        .filter((call) => call.method === 'log')
        .map((call) => call.args.join(' '))
        .join('\n')
    );
  }

  test('stores the findings and prints the counts', async () => {
    const output = await run({ collectOnly: true });
    expect(output).toContain('2 findings in 1 PRs or plans');
    expect(output).toContain('Source\n      2  thread');
    expect(output).toContain('Reviewer\n      1  bob\n      1  chatgpt-codex-connector[bot]');
    expect(output).toContain('Origin\n      1  agent\n      1  human');
    expect(output).toContain('Outcome\n      1  fixed\n      1  unknown');
    expect(output).toContain('Stored: 2 new, 0 changed, 0 unchanged');
    expect(listCorrectFindings(getDatabase(), projectId)).toHaveLength(2);

    expect(await run({ collectOnly: true, author: ['dimfeld', 'alice'] })).toContain(
      'Stored: 2 new, 0 changed, 2 unchanged'
    );
  });

  test('--collect-only cannot print the report data', async () => {
    await expect(run({ collectOnly: true, json: true })).rejects.toThrow('--collect-only');
  });

  describe('the analysis', () => {
    const originalNoServer = process.env.TIM_NO_SERVER;
    let prompts: string[];

    beforeEach(async () => {
      process.env.TIM_NO_SERVER = '1';
      prompts = [];
      await fs.writeFile(configPath, 'correct:\n  authors: [all]\n');
      const workspacePath = path.join(tempDir, 'workspace');
      await fs.mkdir(workspacePath);
      await $`git init`.cwd(workspacePath).quiet();
      recordWorkspace(getDatabase(), { projectId, workspacePath, workspaceType: 'primary' });
    });

    afterEach(() => {
      if (originalNoServer === undefined) {
        delete process.env.TIM_NO_SERVER;
      } else {
        process.env.TIM_NO_SERVER = originalNoServer;
      }
      vi.restoreAllMocks();
    });

    /** Models that put all findings in one class. */
    function createModels(overrides: Partial<CorrectModels> = {}): CorrectModels {
      const ids = (): number[] =>
        listCorrectFindings(getDatabase(), projectId).map((finding) => finding.id);
      const answer = (prompt: string, output: object): string => {
        prompts.push(prompt);
        return JSON.stringify(output);
      };
      return {
        label: async (prompt) =>
          answer(prompt, {
            findings: ids().map((id) => ({ id, isFinding: true, label: 'Bad code' })),
          }),
        cluster: async (prompt) =>
          answer(prompt, { newClasses: [{ title: 'Bad code', findings: ids() }] }),
        propose: () => async (prompt) =>
          answer(prompt, {
            level: 'architecture',
            reason: 'One function is sufficient.',
            change: 'Add the function.',
            currentViolations: 0,
            exampleFindingId: ids()[0],
          }),
        ...overrides,
      };
    }

    interface Output {
      stdout: string;
      log: string;
      warnings: string[];
    }

    async function capture(callback: () => Promise<void>): Promise<Output> {
      const { adapter, calls } = createRecordingAdapter();
      await runWithLogger(adapter, callback);
      const text = (method: string): string[] =>
        calls.filter((call) => call.method === method).map((call) => call.args.join(' '));
      return {
        stdout: text('writeStdout').join(''),
        log: text('log').join('\n'),
        warnings: text('warn'),
      };
    }

    function analyze(
      options: CorrectRunCommandOptions = {},
      models: CorrectModels = createModels()
    ): Promise<Output> {
      return capture(() =>
        handleCorrectRunCommand(
          { project: String(projectId), ...options },
          { config: configPath },
          () => models
        )
      );
    }

    const read = (
      handler: (options: { project: string; json?: boolean }) => Promise<void>,
      json = false
    ): Promise<string> =>
      capture(() => handler({ project: String(projectId), json })).then((output) => output.stdout);

    test('makes, stores, and prints a report, and uses the results again', async () => {
      const { log, warnings } = await analyze();
      expect(warnings).toEqual([]);
      const run = getCorrectRun(getDatabase(), 1)!;
      expect(run).toMatchObject({ status: 'completed', reason: 'manual', pid: process.pid });
      expect(run.report).toContain('### Bad code');
      expect(run.report).toContain('**Proposed prevention:** architecture');
      expect(log).toContain(run.report);

      expect(await read((options) => handleCorrectReportCommand(undefined, options))).toBe(
        run.report
      );
      expect(
        JSON.parse(await read((options) => handleCorrectReportCommand('1', options), true))
      ).toEqual(JSON.parse(run.report_data!));

      expect(prompts).toHaveLength(3);
      await analyze();
      expect(prompts).toHaveLength(3);
      expect(getCorrectRun(getDatabase(), 2)?.report).toContain('architecture');
    });

    test('--limit limits the new proposals', async () => {
      await analyze({ limit: '0' });
      expect(prompts).toHaveLength(2);
      expect(getCorrectRun(getDatabase(), 1)?.report).toContain('at most 0 new proposals');
      await expect(analyze({ limit: 'many' })).rejects.toThrow('Invalid --limit');
    });

    test('--json writes only the report data on stdout', async () => {
      const progress = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { stdout, log } = await analyze({ json: true });
      expect(JSON.parse(stdout)).toEqual(JSON.parse(getCorrectRun(getDatabase(), 1)!.report_data!));
      expect(log).toBe('');
      expect(progress.mock.calls.flat().join('\n')).toContain('Labels: 0 used again');
    });

    test('stores the error of a failed run, and keeps the latest report', async () => {
      await analyze();
      // Without classes, the next run groups the findings again.
      getDatabase().prepare('DELETE FROM correct_class').run();
      const cluster = async (): Promise<string> => {
        throw new Error('model stopped');
      };
      await expect(analyze({}, createModels({ cluster }))).rejects.toThrow('model stopped');
      expect(getCorrectRun(getDatabase(), 2)).toMatchObject({
        status: 'failed',
        error: 'model stopped',
        report: null,
      });
      expect(await read((options) => handleCorrectReportCommand(undefined, options))).toContain(
        'Run 1,'
      );
      await expect(read((options) => handleCorrectReportCommand('2', options))).rejects.toThrow(
        'Run 2 has no report. Its status is failed: model stopped'
      );
    });

    test('a failure does not change a run that was ended by a different process', async () => {
      const cluster = async (): Promise<string> => {
        finishCorrectRun(getDatabase(), 1, 'interrupted');
        throw new Error('stopped');
      };
      await expect(analyze({}, createModels({ cluster }))).rejects.toThrow('stopped');
      expect(getCorrectRun(getDatabase(), 1)).toMatchObject({ status: 'interrupted', error: null });
    });

    test('refuses a second active run, but not after its process stopped', async () => {
      const db = getDatabase();
      startCorrectRun(db, { projectId, reason: 'manual', since: new Date() });
      heartbeatCorrectRun(db, 1, process.pid);
      await expect(analyze()).rejects.toThrow('Run 1 is already active');
      expect(getCorrectRun(db, 1)?.status).toBe('running');

      const stopped = Bun.spawn(['true']);
      await stopped.exited;
      heartbeatCorrectRun(db, 1, stopped.pid);
      expect((await analyze()).warnings).toEqual([expect.stringContaining('interrupted')]);
      expect(getCorrectRun(db, 1)?.status).toBe('interrupted');
      expect(getCorrectRun(db, 2)?.status).toBe('completed');
    });

    test('a run of the web server blocks others only while its process can still start', async () => {
      const db = getDatabase();
      startCorrectRun(db, { projectId, reason: 'manual', since: new Date() });
      await expect(analyze()).rejects.toThrow('Run 1 is already active');

      const heartbeat = new Date(Date.now() - 4 * 60 * 1000).toISOString();
      db.prepare('UPDATE correct_run SET heartbeat_at = ?').run(heartbeat);
      await analyze();
      expect(getCorrectRun(db, 1)?.status).toBe('interrupted');
      expect(getCorrectRun(db, 2)?.status).toBe('completed');
    });

    test('--run-id uses the time range and the reason of a run that exists', async () => {
      const db = getDatabase();
      const since = new Date(Date.now() + 60_000);
      const runId = startCorrectRun(db, { projectId, reason: 'interval', since })!;
      await analyze({ project: undefined, runId: String(runId) });
      const run = getCorrectRun(db, runId)!;
      expect(run).toMatchObject({ status: 'completed', reason: 'interval', pid: process.pid });
      expect(run.report).toContain('0 findings');

      await expect(analyze({ runId: '1' })).rejects.toThrow('Run 1 is already completed');
      await expect(analyze({ runId: '99' })).rejects.toThrow('Run 99 not found');
      await expect(analyze({ runId: 'x' })).rejects.toThrow('Invalid run ID');
    });

    describe('the notification of a scheduled run', () => {
      const originalSuppress = process.env.TIM_NOTIFY_SUPPRESS;
      let payloadPath: string;

      beforeEach(() => {
        delete process.env.TIM_NOTIFY_SUPPRESS;
        payloadPath = path.join(tempDir, 'payloads');
      });

      afterEach(() => {
        if (originalSuppress !== undefined) {
          process.env.TIM_NOTIFY_SUPPRESS = originalSuppress;
        }
      });

      async function analyzeScheduled(command: string, models?: CorrectModels): Promise<Output> {
        await fs.writeFile(
          configPath,
          JSON.stringify({ correct: { authors: ['all'] }, notifications: { command } })
        );
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const runId = startCorrectRun(getDatabase(), { projectId, reason: 'interval', since })!;
        return analyze({ project: undefined, runId: String(runId) }, models);
      }

      const inboxCount = (): number => countTotalInboxItems(getDatabase(), { projectId });

      test('is sent once for a new class', async () => {
        const command = `cat >> '${payloadPath}'`;
        await analyzeScheduled(command);
        await analyzeScheduled(command);

        const payloads = (await fs.readFile(payloadPath, 'utf8')).trim().split('\n');
        expect(payloads.map((line) => JSON.parse(line))).toMatchObject([
          {
            command: 'correct',
            event: 'correct_report',
            status: 'success',
            message: 'tim correct: owner/repo: Repeated review mistakes: 1 new',
          },
        ]);
        expect(inboxCount()).toBe(1);
      });

      test('cannot make the run fail', async () => {
        const { warnings } = await analyzeScheduled('exit 3');
        expect(warnings).toEqual([expect.stringContaining('exit code 3')]);
        expect(getCorrectRun(getDatabase(), 1)).toMatchObject({ status: 'completed', error: null });
        expect(inboxCount()).toBe(1);
      });

      test('is not sent for a manual run or a failed run', async () => {
        const command = `cat >> '${payloadPath}'`;
        const cluster = async (): Promise<string> => {
          throw new Error('model stopped');
        };
        await expect(analyzeScheduled(command, createModels({ cluster }))).rejects.toThrow(
          'model stopped'
        );
        await analyze();
        expect(getCorrectRun(getDatabase(), 2)).toMatchObject({
          status: 'completed',
          reason: 'manual',
        });
        await expect(fs.access(payloadPath)).rejects.toThrow('ENOENT');
        expect(inboxCount()).toBe(0);
      });
    });

    test('list shows the open classes, and --all shows every class', async () => {
      const list = (all: boolean, json = false): Promise<string> =>
        read(
          (options) => handleCorrectListCommand({ ...options, all }, { config: configPath }),
          json
        );
      expect(await list(false)).toContain('No class waits for a decision');

      await analyze();
      expect(await list(false)).toBe(
        '    1  Bad code\n       proposed, mistake, 2 PRs, architecture\n'
      );
      expect(JSON.parse(await list(false, true))).toMatchObject([
        { classId: 1, status: 'proposed', prCount: 2, hasProposal: true },
      ]);

      getDatabase()
        .prepare(
          `UPDATE correct_class SET state = 'rejected', decision_reason = 'No',
             decided_at = '2100-01-01T00:00:00.000Z'`
        )
        .run();
      expect(await list(false)).toContain('No class waits for a decision');
      expect(await list(true)).toContain(
        'rejected, mistake, 2 PRs, architecture\n       Reason: No'
      );
    });

    test('show gives a class with all its findings and its proposal', async () => {
      await analyze();
      const show = (id: string, json = false): Promise<string> =>
        read((options) => handleCorrectShowCommand(id, options, { config: configPath }), json);
      const output = await show('1');
      expect(output).toContain('# Bad code');
      expect(output).toContain('**Proposed prevention:** architecture');
      expect(output).not.toContain('out of date');
      expect(JSON.parse(await show('1', true))).toMatchObject({
        classId: 1,
        isNew: false,
        findings: Array.from({ length: 4 }, () => ({ path: 'src/a.ts' })),
      });

      getDatabase().prepare(`UPDATE correct_class SET user_context = 'Only here'`).run();
      expect(await show('1')).toContain('out of date');
      await expect(show('9')).rejects.toThrow(`Class 9 not found in project ${projectId}`);
      await expect(show('x')).rejects.toThrow('Invalid class ID');
    });

    test('does not show the results of a different project', async () => {
      await analyze();
      const project = String(
        getOrCreateProject(getDatabase(), 'github.com__owner__other', { origin: 'created' }).id
      );
      const global = { config: configPath };
      await expect(handleCorrectShowCommand('1', { project }, global)).rejects.toThrow('not found');
      await expect(handleCorrectReportCommand('1', { project })).rejects.toThrow('Run 1 not found');
      await expect(handleCorrectReportCommand(undefined, { project })).rejects.toThrow(
        'has no report'
      );
    });
  });
});
