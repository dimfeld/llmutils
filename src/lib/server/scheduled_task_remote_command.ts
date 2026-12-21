import type { Database } from 'bun:sqlite';

import { loadEffectiveConfig, loadGlobalConfigForNotifications } from '$tim/configLoader.js';
import { getProjectById } from '$tim/db/project.js';
import type {
  ScheduledTaskInboxItemInput,
  ScheduledTaskResultCommandOutcome,
  ScheduledTaskRunRow,
} from '$tim/db/scheduled_task.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import {
  buildResultCommandInput,
  buildStartFailure,
  storeResultCommandOutcome,
} from '$tim/scheduled_tasks/result_command.js';
import { getRunName, notifyUser } from '$tim/scheduled_tasks/run_notice.js';

import { LaunchHostError, requireRunnerLocationPath, resolveLaunchHostRow } from './launch_host.js';
import {
  RESULT_COMMAND_OFFLINE_ERROR,
  type RemoteResultCommandClient,
} from './remote_result_command.js';
import type { RunnerHub } from './runner_hub.js';

/** The connection to the runner hosts. Null before the server created it. */
export interface ResultCommandRemote {
  hub: RunnerHub | null;
  resultCommandClient: RemoteResultCommandClient | null;
}

export interface RunCommandTarget {
  hostId: string;
  /** The location of the project on the host. */
  path: string;
}

/**
 * Find where the result command of a run on a runner host can run now. This is always the host that
 * made the result, whatever the host policy is now. Throws `LaunchHostError` for the user.
 */
export function resolveRunCommandTarget(
  db: Database,
  hub: RunnerHub | null,
  run: ScheduledTaskRunRow
): RunCommandTarget {
  const resolved = resolveLaunchHostRow(db, hub, run.host_id);
  if (resolved.kind !== 'runner') {
    throw new Error(`Run ${run.id} is not a run on a runner host`);
  }
  const project = getProjectById(db, run.project_id)!;
  return {
    hostId: resolved.host.host_id,
    path: requireRunnerLocationPath(db, project, resolved.host),
  };
}

/**
 * Run the reserved result command of a run on the runner host of the run, and store how it ended.
 * Like `runResultCommand()`, this returns the inbox item of a failure.
 */
export async function runResultCommandOnHost(
  db: Database,
  remote: ResultCommandRemote,
  run: ScheduledTaskRunRow
): Promise<ScheduledTaskInboxItemInput | undefined> {
  let outcome: ScheduledTaskResultCommandOutcome;
  try {
    outcome = await sendToRunHost(db, remote, run);
  } catch (err) {
    outcome = buildStartFailure(err);
  }
  return storeResultCommandOutcome(db, run, outcome);
}

async function sendToRunHost(
  db: Database,
  { hub, resultCommandClient }: ResultCommandRemote,
  run: ScheduledTaskRunRow
): Promise<ScheduledTaskResultCommandOutcome> {
  const failure = (error: string): ScheduledTaskResultCommandOutcome => ({
    exitCode: null,
    output: '',
    error,
  });
  if (!resultCommandClient) return failure(RESULT_COMMAND_OFFLINE_ERROR);
  let target: RunCommandTarget;
  try {
    target = resolveRunCommandTarget(db, hub, run);
  } catch (err) {
    if (!(err instanceof LaunchHostError)) throw err;
    return failure(err.code === 'host_offline' ? RESULT_COMMAND_OFFLINE_ERROR : err.message);
  }
  const result = await resultCommandClient.sendResultCommand(target.hostId, {
    runId: run.id,
    command: run.result_command!,
    input: buildResultCommandInput(db, run),
    path: target.path,
    taskName: getRunName(db, run),
  });
  return result.ok ? result.outcome : failure(result.error);
}

/** Run the command on the host for the user, and send a notification when it fails. */
export async function runResultCommandOnHostManually(
  db: Database,
  remote: ResultCommandRemote,
  run: ScheduledTaskRunRow
): Promise<void> {
  const notice = await runResultCommandOnHost(db, remote, run);
  if (notice) {
    await notifyForRemoteRun(db, run, notice, notice.summary ?? notice.title);
  }
}

/** Send the notification of a run on a runner host, with the config of the server. */
export async function notifyForRemoteRun(
  db: Database,
  run: ScheduledTaskRunRow,
  notice: ScheduledTaskInboxItemInput,
  errorMessage?: string
): Promise<void> {
  try {
    // The project is possibly only on the runner host.
    const cwd = getPrimaryWorkspacePath(db, run.project_id) ?? undefined;
    const config = cwd
      ? await loadEffectiveConfig(undefined, { cwd, quiet: true })
      : await loadGlobalConfigForNotifications();
    await notifyUser(config, notice, { errorMessage, cwd });
  } catch (err) {
    console.warn(`[scheduled_tasks] Could not send the notification of run ${run.id}`, err);
  }
}
