import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { CleanupRegistry } from '../../common/cleanup_registry.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import {
  completeScheduledTaskRun,
  failScheduledTaskRun,
  getActiveScheduledTaskRun,
  getLastCompletedScheduledTaskRun,
  getScheduledTask,
  getScheduledTaskRun,
  heartbeatScheduledTaskRun,
  listEarlierScheduledTaskProposals,
  startScheduledTaskRun,
  type ScheduledTaskInboxItemInput,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { createExecutor } from '../executors/index.js';
import type { Executor, ExecutorOutput } from '../executors/types.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { TMP_DIR } from '../plan_materialize.js';
import { getDeadRunReason } from '../run_liveness.js';
import { loadBoardflowLists, type BoardflowLists } from '../scheduled_tasks/boardflow.js';
import {
  parseScheduledTaskOutput,
  type ScheduledTaskOutput,
  type ScheduledTaskOutputContract,
  type ScheduledTaskOutputResult,
} from '../scheduled_tasks/output.js';
import {
  buildScheduledTaskCorrectionPrompt,
  buildScheduledTaskPrompt,
} from '../scheduled_tasks/prompt.js';
import { getProposalTypeDefinition } from '../scheduled_tasks/proposals.js';
import { runResultCommand } from '../scheduled_tasks/result_command.js';
import {
  buildErrorNotice,
  buildResultNotice,
  interruptRunWithNotice,
  notifyUser,
} from '../scheduled_tasks/run_notice.js';
import { getScheduledTaskRunPath } from '../scheduled_tasks/run_path.js';
import { touchWorkspaceInfo } from '../workspace/workspace_info.js';
import { setupTrunkWorkspace } from '../workspace/workspace_setup.js';

const HEARTBEAT_INTERVAL_MS = 30_000;
const RECENT_PROPOSALS_MS = 30 * 24 * 60 * 60 * 1000;

/** The parts of a run that tests replace. */
export interface ScheduledTaskRunDependencies {
  setupWorkspace: typeof setupTrunkWorkspace;
  createExecutor: (
    run: ScheduledTaskRunRow,
    baseDir: string,
    config: TimConfig
  ) => Pick<Executor, 'execute'>;
}

const DEFAULT_DEPENDENCIES: ScheduledTaskRunDependencies = {
  setupWorkspace: setupTrunkWorkspace,
  createExecutor: createRunExecutor,
};

function createRunExecutor(
  run: ScheduledTaskRunRow,
  baseDir: string,
  config: TimConfig
): Pick<Executor, 'execute'> {
  // Not `buildExecutorAndLog()`, which exits the process after an error.
  const result = createExecutor(
    run.executor,
    {},
    {
      baseDir,
      model: run.model ?? undefined,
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

/** Use the run that the web server made for this scheduled task. */
export function getPreparedRun(
  db: Database,
  scheduledTaskId: number,
  runId: number
): ScheduledTaskRunRow {
  const run = getScheduledTaskRun(db, runId);
  if (!run || run.scheduled_task_id !== scheduledTaskId) {
    throw new Error(`Run ${runId} not found for scheduled task ${scheduledTaskId}`);
  }
  if (run.status !== 'running') {
    throw new Error(`Run ${runId} is already ${run.status}`);
  }
  return run;
}

/** Create a manual run. Throws when a different run is active in the project. */
export function startManualRun(db: Database, scheduledTask: ScheduledTaskRow): ScheduledTaskRunRow {
  const projectId = scheduledTask.project_id;
  if (!getPrimaryWorkspacePath(db, projectId)) {
    throw new Error(`Project ${projectId} does not have a primary workspace`);
  }
  const active = getActiveScheduledTaskRun(db, projectId);
  const deadReason = active && getDeadRunReason(active);
  if (active && deadReason) {
    // The process was stopped before it could record the end of the run.
    warn(`Run ${active.id} stopped before it completed. It is now marked as interrupted.`);
    interruptRunWithNotice(db, active, deadReason);
  }
  const result = startScheduledTaskRun(db, {
    scheduledTaskId: scheduledTask.id,
    reason: 'manual',
  });
  if (result.status === 'run_active') {
    const { id, started_at: startedAt, scheduled_task_id: activeTaskId } = result.activeRun;
    const name = getScheduledTask(db, activeTaskId)?.name;
    throw new Error(
      `Run ${id} of the scheduled task "${name}" is active in this project. It started at ${startedAt}.`
    );
  }
  return result.run;
}

/** Run the agent of a run row that is active, and record how the run ends. */
export async function executeScheduledTaskRun(
  run: ScheduledTaskRunRow,
  configPath?: string,
  dependencies: ScheduledTaskRunDependencies = DEFAULT_DEPENDENCIES
): Promise<void> {
  const db = getDatabase();
  // A signal stops the process without the `catch` block.
  const unregisterCleanup = CleanupRegistry.getInstance().register(() => {
    interruptRunWithNotice(db, run, 'The run process was stopped');
  });
  const heartbeat = setInterval(() => {
    try {
      heartbeatScheduledTaskRun(db, run.id);
    } catch (err) {
      warn(`Heartbeat failed for run ${run.id}: ${err as Error}`);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  let config: TimConfig | undefined;
  try {
    heartbeatScheduledTaskRun(db, run.id, process.pid);
    const cwd = getPrimaryWorkspacePath(db, run.project_id);
    if (!cwd) {
      throw new Error('The project does not have a primary workspace');
    }
    config = await loadEffectiveConfig(configPath, { cwd });
    const end = await runSession(db, run, cwd, config, dependencies);
    // After the session has ended. In the session, an open web page stops the notification command.
    // A failed command replaces the inbox item of the result, so there is only one notification.
    if (end.commandNotice) {
      const { summary, title } = end.commandNotice;
      await notifyUser(config, end.commandNotice, { errorMessage: summary ?? title });
    } else if (end.notice) {
      await notifyUser(config, end.notice);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const notice = await failRun(db, run, error);
    if (notice && config) {
      await notifyUser(config, notice, { errorMessage: error });
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
    unregisterCleanup();
  }
}

interface SessionEnd {
  /** The stored inbox item of the result. */
  notice?: ScheduledTaskInboxItemInput;
  /** The stored inbox item of a result command that failed. */
  commandNotice?: ScheduledTaskInboxItemInput;
}

async function runSession(
  db: Database,
  run: ScheduledTaskRunRow,
  cwd: string,
  config: TimConfig,
  { setupWorkspace, createExecutor: createAgent }: ScheduledTaskRunDependencies
): Promise<SessionEnd> {
  return runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'scheduled-task',
    interactive: false,
    sessionInfo: {
      customTitle: getScheduledTask(db, run.scheduled_task_id)?.name,
      returnTo: getScheduledTaskRunPath(run.project_id, run.id),
    },
    callback: async () => {
      const baseDir = await setupWorkspace(cwd, config, 'tim scheduled-task run', {
        nonInteractive: true,
      });
      try {
        touchWorkspaceInfo(baseDir);
      } catch (err) {
        warn(`Could not update the last used time of the workspace: ${err as Error}`);
      }

      log(`Running scheduled task ${run.scheduled_task_id} with ${run.executor}`);
      const output = await runAgent(db, run, baseDir, () => createAgent(run, baseDir, config));
      const inboxItem = buildResultNotice(db, run, output);
      const hasCommand = run.result_command !== null && run.result_command_mode === 'automatic';
      const commandPid = hasCommand ? process.pid : undefined;
      const isStored = await retryOnSqliteBusy(
        () => completeScheduledTaskRun(db, run.id, { ...output, inboxItem, commandPid }),
        { label: `complete scheduled task run ${run.id}` }
      );
      if (!isStored) {
        warn(`Run ${run.id} had already ended, so its result was not stored.`);
        return {};
      }
      log(`\n${output.summary}\n\nRun ${run.id} completed`);
      if (!hasCommand) {
        return { notice: inboxItem };
      }
      log(`Running the result command: ${run.result_command}`);
      const commandNotice = await runResultCommand(
        db,
        getScheduledTaskRun(db, run.id) ?? run,
        config,
        { showOutput: true }
      );
      return { notice: inboxItem, commandNotice };
    },
  });
}

/** Get a valid result from the agent, with at most one correction. */
async function runAgent(
  db: Database,
  run: ScheduledTaskRunRow,
  baseDir: string,
  createAgent: () => Pick<Executor, 'execute'>
): Promise<ScheduledTaskOutput> {
  const contract: ScheduledTaskOutputContract = {
    proposalTypes: run.proposal_types,
    outputSchema: run.output_schema,
  };
  const resultPath = path.join(baseDir, TMP_DIR, `scheduled-task-result-${run.id}.json`);
  const execute = async (prompt: string): Promise<ExecutorOutput | void> =>
    createAgent().execute(prompt, {
      planId: `scheduled-task-${run.id}`,
      planTitle: 'Scheduled task',
      captureOutput: 'result',
      executionMode: 'bare',
    });

  const boardflow = await loadPromptLists(run);

  await fs.mkdir(path.dirname(resultPath), { recursive: true });
  await fs.rm(resultPath, { force: true });
  try {
    const firstOutput = await execute(
      buildScheduledTaskPrompt({
        ...contract,
        boardflow,
        prompt: run.prompt,
        resultPath,
        lastCompletedRun: getLastCompletedScheduledTaskRun(db, run.scheduled_task_id),
        earlierProposals: listEarlierScheduledTaskProposals(
          db,
          run.scheduled_task_id,
          new Date(Date.now() - RECENT_PROPOSALS_MS)
        ),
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

/** A run also continues without the lists. The user can then select the project and the person. */
async function loadPromptLists(run: ScheduledTaskRunRow): Promise<BoardflowLists | null> {
  if (!run.proposal_types.some((type) => getProposalTypeDefinition(type).needsBoardflow)) {
    return null;
  }
  try {
    return await loadBoardflowLists(run.project_id);
  } catch (err) {
    warn(
      `The agent gets no lists from Boardflow: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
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
    throw new Error(
      `The agent reported a failure: ${output.failureDetails?.problems ?? output.content}`
    );
  }
}

/** Returns the stored inbox item, or undefined when the run had already ended. */
async function failRun(
  db: Database,
  run: ScheduledTaskRunRow,
  error: string
): Promise<ScheduledTaskInboxItemInput | undefined> {
  try {
    const inboxItem = buildErrorNotice(db, run, error);
    const isStored = await retryOnSqliteBusy(
      () => failScheduledTaskRun(db, run.id, { error, inboxItem }),
      { label: `fail scheduled task run ${run.id}` }
    );
    return isStored ? inboxItem : undefined;
  } catch (err) {
    // Keep the original error. The web server interrupts a run whose process is gone.
    warn(`Could not mark run ${run.id} as failed: ${err as Error}`);
    return undefined;
  }
}
