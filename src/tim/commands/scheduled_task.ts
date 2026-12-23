import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';

import { promptConfirm } from '../../common/input.js';
import { writeStdout } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { generateScheduledTaskTitle } from '../title_generation.js';
import {
  countUndecidedScheduledTaskProposals,
  getScheduledTask,
  listScheduledTaskRuns,
  listScheduledTasks,
  type ScheduledTaskRow,
} from '../db/scheduled_task.js';
import type { ScheduledTaskAgentDependencies } from '../scheduled_tasks/agent_run.js';
import { hasBoardflowCredentials } from '../scheduled_tasks/boardflow.js';
import {
  addScheduledTask,
  changeScheduledTask,
  removeScheduledTask,
  setScheduledTaskEnabled,
  type ScheduledTaskSettings,
} from '../scheduled_tasks/service.js';
import { resolveProjectIdOption } from '../utils/project_option.js';
import { executeScheduledTaskRun, getPreparedRun, startManualRun } from './scheduled_task_run.js';

const SHOWN_RUNS = 10;

export interface ScheduledTaskCommandOptions {
  project?: string;
}

/** Commander sets an option to `false` for its `--no-` form, which removes the value. */
export interface ScheduledTaskSettingsOptions extends ScheduledTaskCommandOptions {
  name?: string;
  prompt?: string;
  promptFile?: string;
  cron?: string;
  timezone?: string;
  schema?: string | false;
  schemaFile?: string;
  proposals?: string | false;
  notifyWhenEmpty?: boolean;
  resultCommand?: string | false;
  resultCommandMode?: string;
  executor?: string;
  model?: string | false;
}

export interface ScheduledTaskAddOptions extends ScheduledTaskSettingsOptions {
  cron: string;
  disabled?: boolean;
}

export interface ScheduledTaskReadOptions extends ScheduledTaskCommandOptions {
  json?: boolean;
}

export interface ScheduledTaskRunOptions extends ScheduledTaskCommandOptions {
  /** A run row that the web server created. */
  runId?: string;
}

function parseId(value: string, name: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid ${name} ID: ${value}`);
  }
  return id;
}

/** A scheduled task of a different project is not found. `--project` selects that project. */
async function loadScheduledTask(
  idArg: string,
  options: ScheduledTaskCommandOptions
): Promise<{ db: Database; scheduledTask: ScheduledTaskRow }> {
  const id = parseId(idArg, 'scheduled task');
  const db = getDatabase();
  const projectId = await resolveProjectIdOption(db, options.project);
  const scheduledTask = getScheduledTask(db, id);
  if (scheduledTask?.project_id !== projectId) {
    throw new Error(`Scheduled task ${id} not found in project ${projectId}`);
  }
  return { db, scheduledTask: scheduledTask };
}

/** Read the text of an option that also has a file form. */
async function readTextOption(
  name: string,
  text: string | undefined,
  filePath: string | undefined
): Promise<string | undefined> {
  if (text !== undefined && filePath !== undefined) {
    throw new Error(`Use only one of --${name} and --${name}-file`);
  }
  return filePath === undefined ? text : await fs.readFile(filePath, 'utf8');
}

async function readSchema(options: ScheduledTaskSettingsOptions): Promise<unknown> {
  if (options.schema === false) {
    return null;
  }
  const text = await readTextOption('schema', options.schema, options.schemaFile);
  if (text === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`The output schema is not valid JSON: ${(err as Error).message}`);
  }
}

async function readSettings(
  options: ScheduledTaskSettingsOptions
): Promise<Partial<ScheduledTaskSettings>> {
  return {
    name: options.name,
    prompt: await readTextOption('prompt', options.prompt, options.promptFile),
    cron: options.cron,
    timezone: options.timezone,
    outputSchema: await readSchema(options),
    proposalTypes:
      options.proposals === false
        ? []
        : options.proposals
            ?.split(',')
            .map((type) => type.trim())
            .filter(Boolean),
    notifyWhenEmpty: options.notifyWhenEmpty,
    resultCommand: options.resultCommand === false ? null : options.resultCommand,
    resultCommandMode: options.resultCommandMode,
    executor: options.executor,
    model: options.model === false ? null : options.model,
  };
}

function formatNextRun({ enabled, next_run_at: nextRunAt }: ScheduledTaskRow): string {
  return enabled ? `next run ${nextRunAt ?? 'unknown'}` : 'disabled';
}

export async function handleScheduledTaskAddCommand(
  options: ScheduledTaskAddOptions
): Promise<void> {
  const { prompt, ...settings } = await readSettings(options);
  if (prompt === undefined) {
    throw new Error('Use --prompt or --prompt-file to give the prompt');
  }
  const db = getDatabase();
  const projectId = await resolveProjectIdOption(db, options.project);
  const name =
    options.name?.trim() ||
    (prompt.trim()
      ? await generateScheduledTaskTitle(prompt, await loadEffectiveConfig())
      : undefined) ||
    'Scheduled task';
  const scheduledTask = addScheduledTask(
    db,
    projectId,
    {
      ...settings,
      prompt,
      name,
      cron: options.cron,
      timezone: options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      enabled: !options.disabled,
    },
    { hasBoardflow: await hasBoardflowCredentials(projectId) }
  );
  writeStdout(
    `Created scheduled task ${scheduledTask.id} (${scheduledTask.timezone}, ${formatNextRun(scheduledTask)}).\n`
  );
}

export async function handleScheduledTaskSetCommand(
  idArg: string,
  options: ScheduledTaskSettingsOptions
): Promise<void> {
  const settings = await readSettings(options);
  if (Object.values(settings).every((value) => value === undefined)) {
    throw new Error('Give at least one setting to change');
  }
  const { db, scheduledTask } = await loadScheduledTask(idArg, options);
  const changed = changeScheduledTask(db, scheduledTask.id, settings, {
    hasBoardflow: await hasBoardflowCredentials(scheduledTask.project_id),
  });
  writeStdout(`Changed scheduled task ${changed.id} (${formatNextRun(changed)}).\n`);
}

export async function handleScheduledTaskEnabledCommand(
  idArg: string,
  enabled: boolean,
  options: ScheduledTaskCommandOptions
): Promise<void> {
  const { db, scheduledTask } = await loadScheduledTask(idArg, options);
  const changed = setScheduledTaskEnabled(db, scheduledTask.id, enabled);
  writeStdout(
    enabled
      ? `Enabled scheduled task ${changed.id} (${formatNextRun(changed)}).\n`
      : `Disabled scheduled task ${changed.id}.\n`
  );
}

export async function handleScheduledTaskListCommand(
  options: ScheduledTaskReadOptions
): Promise<void> {
  const db = getDatabase();
  const scheduledTasks = listScheduledTasks(db, await resolveProjectIdOption(db, options.project));
  if (options.json) {
    writeStdout(`${JSON.stringify(scheduledTasks, null, 2)}\n`);
    return;
  }
  if (scheduledTasks.length === 0) {
    writeStdout('This project has no scheduled tasks.\n');
    return;
  }
  for (const item of scheduledTasks) {
    writeStdout(
      `${String(item.id).padStart(5)}  ${item.name}\n       ${item.cron} (${item.timezone}), ${formatNextRun(item)}\n`
    );
  }
}

export async function handleScheduledTaskShowCommand(
  idArg: string,
  options: ScheduledTaskReadOptions
): Promise<void> {
  const { db, scheduledTask } = await loadScheduledTask(idArg, options);
  const runs = listScheduledTaskRuns(db, scheduledTask.id, SHOWN_RUNS);
  if (options.json) {
    writeStdout(`${JSON.stringify({ ...scheduledTask, runs }, null, 2)}\n`);
    return;
  }
  const lines = [
    `${scheduledTask.id}: ${scheduledTask.name}`,
    `Schedule: ${scheduledTask.cron} (${scheduledTask.timezone}), ${formatNextRun(scheduledTask)}`,
    `Executor: ${scheduledTask.executor}, model: ${scheduledTask.model ?? 'default'}`,
    `Proposal types: ${scheduledTask.proposal_types.join(', ') || 'none'}`,
    `Notify when empty: ${scheduledTask.notify_when_empty ? 'yes' : 'no'}`,
  ];
  if (scheduledTask.result_command) {
    lines.push(
      `Result command (${scheduledTask.result_command_mode}): ${scheduledTask.result_command}`
    );
  }
  if (scheduledTask.output_schema !== null) {
    lines.push('Output schema:', JSON.stringify(scheduledTask.output_schema, null, 2));
  }
  lines.push('', 'Prompt:', scheduledTask.prompt.trimEnd(), '', 'Latest runs:');
  lines.push(
    ...(runs.length > 0
      ? runs.map((run) => `  ${run.id}  ${run.started_at}  ${run.status}${formatRunText(run)}`)
      : ['  none'])
  );
  writeStdout(`${lines.join('\n')}\n`);
}

function formatRunText({ error }: { error: string | null }): string {
  return error ? `: ${error.split('\n')[0]}` : '';
}

export async function handleScheduledTaskRemoveCommand(
  idArg: string,
  options: ScheduledTaskCommandOptions & { yes?: boolean }
): Promise<void> {
  const { db, scheduledTask } = await loadScheduledTask(idArg, options);
  if (!options.yes) {
    const count = countUndecidedScheduledTaskProposals(db, scheduledTask.id);
    const confirmed = await promptConfirm({
      message: `Delete the scheduled task "${scheduledTask.name}" and all its runs?${
        count > 0 ? ` You did not decide on ${count} of its proposals.` : ''
      }`,
      default: false,
    });
    if (!confirmed) {
      writeStdout('The scheduled task was not deleted.\n');
      return;
    }
  }
  removeScheduledTask(db, scheduledTask.id);
  writeStdout(`Deleted scheduled task ${scheduledTask.id}.\n`);
}

/** `dependencies` is replaced in tests. */
export async function handleScheduledTaskRunCommand(
  idArg: string,
  options: ScheduledTaskRunOptions,
  globalOpts: { config?: string } = {},
  dependencies?: ScheduledTaskAgentDependencies
): Promise<void> {
  let run;
  if (options.runId !== undefined) {
    run = getPreparedRun(
      getDatabase(),
      parseId(idArg, 'scheduled task'),
      parseId(options.runId, 'run')
    );
  } else {
    const { db, scheduledTask } = await loadScheduledTask(idArg, options);
    run = startManualRun(db, scheduledTask);
  }
  await executeScheduledTaskRun(run, globalOpts.config, dependencies);
}
