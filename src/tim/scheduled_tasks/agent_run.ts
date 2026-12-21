// The agent part of a run. It runs on the server and on a runner host, so it must use relative
// imports only, and it must not use the scheduled task tables: a runner host has no rows there.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { log, warn } from '../../logging.js';
import type { TimConfig } from '../configSchema.js';
import type { ProjectKind } from '../db/project.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { createExecutor } from '../executors/index.js';
import type { Executor, ExecutorOutput } from '../executors/types.js';
import { TMP_DIR } from '../plan_materialize.js';
import { touchWorkspaceInfo } from '../workspace/workspace_info.js';
import { setupTrunkWorkspace } from '../workspace/workspace_setup.js';
import type { ScheduledTaskAgentInput } from './agent_input.js';
import {
  parseScheduledTaskOutput,
  type ScheduledTaskOutput,
  type ScheduledTaskOutputContract,
  type ScheduledTaskOutputResult,
} from './output.js';
import { buildScheduledTaskCorrectionPrompt, buildScheduledTaskPrompt } from './prompt.js';

/** The parts of a run that tests replace. */
export interface ScheduledTaskAgentDependencies {
  setupWorkspace: typeof setupTrunkWorkspace;
  createExecutor: (
    input: Pick<ScheduledTaskAgentInput, 'executor' | 'model'>,
    baseDir: string,
    config: TimConfig
  ) => Pick<Executor, 'execute'>;
}

const DEFAULT_DEPENDENCIES: ScheduledTaskAgentDependencies = {
  setupWorkspace: setupTrunkWorkspace,
  createExecutor: createAgentExecutor,
};

export interface ScheduledTaskAgentOptions {
  /** The agent of a `directory` project runs in the project directory itself. */
  projectKind: ProjectKind;
  dependencies?: ScheduledTaskAgentDependencies;
}

/** The agent said that it failed, and there is no valid result. */
export class ReportedFailureError extends Error {
  constructor(problems: string) {
    super(`The agent reported a failure: ${problems}`);
    this.name = 'ReportedFailureError';
  }
}

/**
 * Run the agent for a project in `cwd`, and return its valid result, after at most one correction.
 * Throws when there is none.
 */
export async function runScheduledTaskAgent(
  input: ScheduledTaskAgentInput,
  cwd: string,
  config: TimConfig,
  { projectKind, dependencies = DEFAULT_DEPENDENCIES }: ScheduledTaskAgentOptions
): Promise<ScheduledTaskOutput> {
  let baseDir = cwd;
  if (projectKind !== 'directory') {
    baseDir = await dependencies.setupWorkspace(cwd, config, 'tim scheduled-task run', {
      nonInteractive: true,
    });
    try {
      touchWorkspaceInfo(baseDir);
    } catch (err) {
      warn(`Could not update the last used time of the workspace: ${err as Error}`);
    }
  }
  log(`Running the scheduled task "${input.title}" with ${input.executor}`);

  const contract: ScheduledTaskOutputContract = {
    proposalTypes: input.proposalTypes,
    outputSchema: input.outputSchema,
  };
  const { boardflow, lastCompletedRun } = input;
  const resultPath = path.join(baseDir, TMP_DIR, `scheduled-task-result-${input.runId}.json`);
  const execute = async (prompt: string): Promise<ExecutorOutput | void> =>
    dependencies.createExecutor(input, baseDir, config).execute(prompt, {
      planId: `scheduled-task-${input.runId}`,
      planTitle: 'Scheduled task',
      captureOutput: 'result',
      executionMode: 'bare',
    });

  await fs.mkdir(path.dirname(resultPath), { recursive: true });
  await fs.rm(resultPath, { force: true });
  try {
    const firstOutput = await execute(
      buildScheduledTaskPrompt({
        ...contract,
        boardflow,
        prompt: input.prompt,
        resultPath,
        projectKind,
        lastCompletedRun: lastCompletedRun && {
          finished_at: lastCompletedRun.finishedAt,
          summary: lastCompletedRun.summary,
        },
        earlierProposals: input.earlierProposals,
      })
    );
    const first = await readResult(resultPath, contract);
    if (first.ok) {
      // A valid file is the result, also when the last message looks like a failure report. The
      // executors find a line such as "FAILED: test name", which a report about tests can have.
      return first.output;
    }
    throwIfFailed(firstOutput);

    warn(`The result file is not valid:\n${first.errors.join('\n')}\nAsking for one correction.`);
    const secondOutput = await execute(
      buildScheduledTaskCorrectionPrompt({
        ...contract,
        boardflow,
        resultPath,
        errors: first.errors,
        firstOutput: firstOutput?.content ?? '',
      })
    );
    const second = await readResult(resultPath, contract);
    if (second.ok) {
      return second.output;
    }
    throwIfFailed(secondOutput);
    throw new Error(
      `The agent did not write a valid result, also after one correction:\n${second.errors.join('\n')}`
    );
  } finally {
    await fs.rm(resultPath, { force: true });
  }
}

function createAgentExecutor(
  { executor, model }: Pick<ScheduledTaskAgentInput, 'executor' | 'model'>,
  baseDir: string,
  config: TimConfig
): Pick<Executor, 'execute'> {
  // Not `buildExecutorAndLog()`, which exits the process after an error.
  const result = createExecutor(
    executor,
    {},
    {
      baseDir,
      model,
      noninteractive: true,
      timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(config, baseDir),
    },
    config
  );
  if (!('executor' in result) || !result.executor) {
    throw new Error(result.error);
  }
  return result.executor;
}

async function readResult(
  resultPath: string,
  contract: ScheduledTaskOutputContract
): Promise<ScheduledTaskOutputResult> {
  let text: string;
  try {
    text = await fs.readFile(resultPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, errors: ['The result file does not exist'] };
    }
    throw err;
  }
  return parseScheduledTaskOutput(text, contract);
}

function throwIfFailed(output: ExecutorOutput | void): void {
  if (output?.success === false) {
    throw new ReportedFailureError(output.failureDetails?.problems ?? output.content);
  }
}
