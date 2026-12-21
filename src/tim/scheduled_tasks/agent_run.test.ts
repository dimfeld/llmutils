import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import type { ProjectKind } from '../db/project.js';
import type { ExecutorOutput } from '../executors/types.js';
import type { ScheduledTaskAgentInput } from './agent_input.js';
import { ReportedFailureError, runScheduledTaskAgent } from './agent_run.js';
import type { ScheduledTaskOutput } from './output.js';

const INPUT: ScheduledTaskAgentInput = {
  runId: 7,
  projectId: 3,
  title: 'Daily',
  prompt: 'Check the project',
  executor: 'claude-code',
  proposalTypes: ['chat'],
  outputSchema: null,
  lastCompletedRun: { finishedAt: '2026-01-01T00:00:00.000Z', summary: 'All is well' },
  earlierProposals: [],
  boardflow: null,
};

const VALID = { summary: 'Done', proposals: [{ type: 'chat', title: 'Fix it', prompt: 'Fix' }] };

describe('runScheduledTaskAgent', () => {
  let projectDir: string;
  let workspaceDir: string;
  let prompts: string[];
  const setupWorkspace = vi.fn(async () => workspaceDir);

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-agent-run-project-'));
    workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-agent-run-workspace-'));
    prompts = [];
    setupWorkspace.mockClear();
  });

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(workspaceDir, { recursive: true, force: true });
  });

  /** Each step is the result file that one agent session writes, and its last message. */
  async function run(
    steps: Array<{ file?: unknown; output?: ExecutorOutput }>,
    projectKind: ProjectKind = 'repository'
  ): Promise<ScheduledTaskOutput> {
    const remaining = [...steps];
    const agentDir = projectKind === 'directory' ? projectDir : workspaceDir;
    try {
      return await runWithLogger(createRecordingAdapter().adapter, () =>
        runScheduledTaskAgent(
          INPUT,
          projectDir,
          {},
          {
            projectKind,
            dependencies: {
              setupWorkspace,
              createExecutor: (_input, baseDir) => ({
                execute: async (prompt) => {
                  expect(baseDir).toBe(agentDir);
                  prompts.push(prompt!);
                  const { file, output } = remaining.shift()!;
                  const resultPath = path.join(agentDir, '.tim/tmp/scheduled-task-result-7.json');
                  expect(prompt).toContain(resultPath);
                  if (file !== undefined) await fs.writeFile(resultPath, JSON.stringify(file));
                  return output;
                },
              }),
            },
          }
        )
      );
    } finally {
      expect(remaining).toEqual([]);
      expect(await fs.readdir(path.join(agentDir, '.tim/tmp'))).toEqual([]);
    }
  }

  test('returns a valid result from a trunk workspace', async () => {
    expect(await run([{ file: VALID }])).toMatchObject({ summary: 'Done' });
    expect(setupWorkspace).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain('Check the project');
    expect(prompts[0]).toContain('All is well');
  });

  test('asks for one correction', async () => {
    const result = await run([
      { file: { summary: 5 }, output: { content: 'My first text' } },
      { file: VALID },
    ]);
    expect(result.summary).toBe('Done');
    expect(prompts[1]).toContain('My first text');
  });

  test('fails when the correction is not valid', async () => {
    await expect(run([{ file: { summary: 5 } }, {}])).rejects.toThrow('also after one correction');
  });

  test('a reported failure gets no correction', async () => {
    const output: ExecutorOutput = {
      content: 'FAILED: no access',
      success: false,
      failureDetails: { problems: 'No access' },
    };
    const promise = run([{ output }]);
    await expect(promise).rejects.toThrow(ReportedFailureError);
    await expect(promise).rejects.toThrow('No access');
  });

  test('runs in the directory of a directory project', async () => {
    expect(await run([{ file: VALID }], 'directory')).toMatchObject({ summary: 'Done' });
    expect(setupWorkspace).not.toHaveBeenCalled();
    expect(prompts[0]).toContain('the directory of the project');
    expect(prompts[0]).not.toContain('a checkout of the trunk branch');
  });
});
