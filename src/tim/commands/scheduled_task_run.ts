import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as z from 'zod/v4';

import { CleanupRegistry } from '../../common/cleanup_registry.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { error as logError, log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import {
  completeScheduledTaskRun,
  failScheduledTaskRun,
  getActiveScheduledTaskRun,
  getScheduledTask,
  getScheduledTaskRun,
  heartbeatScheduledTaskRun,
  startScheduledTaskRun,
  type ScheduledTaskInboxItemInput,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { getProjectById } from '../db/project.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import {
  scheduledTaskRunLaunchSpecSchema,
  type ScheduledTaskRunLaunchSpec,
} from '../launch/launch_request.js';
import { getServerRunBlock, invalidHostPolicyMessage } from '../projects/host_policy.js';
import { getDeadRunReason } from '../run_liveness.js';
import {
  readFileIfExists,
  RUN_FILES,
  writeFileAtomically,
  type ScheduledTaskRunOutcome,
} from '../runner/scheduled_task_run_files.js';
import { buildScheduledTaskAgentInput } from '../scheduled_tasks/agent_input.js';
import {
  ReportedFailureError,
  runScheduledTaskAgent,
  type ScheduledTaskAgentDependencies,
} from '../scheduled_tasks/agent_run.js';
import { toResultFileContent } from '../scheduled_tasks/output.js';
import { runResultCommand } from '../scheduled_tasks/result_command.js';
import {
  buildErrorNotice,
  buildResultNotice,
  interruptRunWithNotice,
  notifyUser,
} from '../scheduled_tasks/run_notice.js';
import { getScheduledTaskRunPath } from '../scheduled_tasks/run_path.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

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
  const block = getServerRunBlock(db, projectId);
  if (block) {
    const project = getProjectById(db, projectId);
    const name = project?.name || project?.repository_id || String(projectId);
    if (block.kind === 'invalid') throw new Error(invalidHostPolicyMessage(name));
    if (block.kind === 'provider') {
      throw new Error(
        `Project ${name} runs on managed machines of ${block.label}. A scheduled task cannot run there.`
      );
    }
    // Only the web server has the connection to the runner hosts.
    throw new Error(
      `Project ${name} runs on host ${block.name}. Use Run now in the web interface.`
    );
  }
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
  dependencies?: ScheduledTaskAgentDependencies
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
  dependencies: ScheduledTaskAgentDependencies | undefined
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
      const input = await buildScheduledTaskAgentInput(db, run);
      const output = await runScheduledTaskAgent(input, cwd, config, {
        projectKind: 'repository',
        dependencies,
      });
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

export interface ScheduledTaskAgentRunOptions {
  specFile: string;
  output: string;
}

/**
 * The process of a run on a runner host. It does only the agent part, and writes how it ended to
 * the output file for `tim runner`. The server has all the data of the run, so this must not use the
 * scheduled task tables. `dependencies` is replaced in tests.
 */
export async function handleScheduledTaskAgentRunCommand(
  options: ScheduledTaskAgentRunOptions,
  dependencies?: ScheduledTaskAgentDependencies
): Promise<void> {
  const spec = await readRunSpec(options.specFile);
  const runDir = path.dirname(options.output);
  const pidPath = path.join(runDir, RUN_FILES.pid);
  writeFileAtomically(pidPath, String(process.pid));
  const heartbeat = setInterval(() => void updateRunFiles(runDir, pidPath), HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  try {
    const outcome = await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'scheduled-task',
      interactive: false,
      sessionInfo: {
        customTitle: spec.agent.title,
        returnTo: getScheduledTaskRunPath(spec.agent.projectId, spec.runId),
      },
      callback: () => runAgentForServer(spec, dependencies),
    });
    writeFileAtomically(options.output, JSON.stringify(outcome));
  } finally {
    clearInterval(heartbeat);
  }
}

async function readRunSpec(specFile: string): Promise<ScheduledTaskRunLaunchSpec> {
  const text = await fs.readFile(specFile, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`The spec file ${specFile} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = scheduledTaskRunLaunchSpecSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`The spec file ${specFile} is not valid: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** An error is a usual end of the run. The runner sends it to the server. */
async function runAgentForServer(
  { target, agent }: ScheduledTaskRunLaunchSpec,
  dependencies: ScheduledTaskAgentDependencies | undefined
): Promise<ScheduledTaskRunOutcome> {
  try {
    const config = await loadEffectiveConfig(undefined, { cwd: target.path });
    const output = await runScheduledTaskAgent(agent, target.path, config, {
      projectKind: target.projectKind,
      dependencies,
    });
    log(`\n${output.summary}\n\nRun ${agent.runId} completed`);
    return { ok: true, output: toResultFileContent(output) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logError(`Run ${agent.runId} failed: ${message}`);
    return {
      ok: false,
      error: message,
      ...(err instanceof ReportedFailureError && { reportedFailure: true }),
    };
  }
}

/**
 * Show the runner that this process is active. When the runner already ended the run, for example
 * after the computer was asleep for hours, nobody wants the result, so stop the agent.
 */
async function updateRunFiles(runDir: string, pidPath: string): Promise<void> {
  try {
    if (readFileIfExists(path.join(runDir, RUN_FILES.result)) === null) {
      const now = new Date();
      await fs.utimes(pidPath, now, now);
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      warn(`Heartbeat failed: ${err as Error}`);
      return;
    }
    // The server confirmed the end, and the runner deleted the files.
  }
  warn('The runner already ended this run, so the agent stops now.');
  stopOwnProcessGroup();
}

/** Stop this process with its agent. The daemon launcher made this process a group leader. */
function stopOwnProcessGroup(): void {
  try {
    process.kill(-process.pid, 'SIGTERM');
  } catch {
    // Not a group leader, for example when the user started the command in a terminal.
    process.kill(process.pid, 'SIGTERM');
  }
}
