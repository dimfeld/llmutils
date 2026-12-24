import * as fs from 'node:fs/promises';

import { promptConfirm } from '../../common/input.js';
import { writeStdout } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { generateScheduledTaskTitle } from '../title_generation.js';
import type { ScheduledTaskRow } from '../db/scheduled_task.js';
import { refuseOnRemoteHost } from '../plan_server/mode.js';
import type { ApplyProposalChoices } from '../plan_server/scheduled_task_schema.js';
import type { ScheduledTaskAgentDependencies } from '../scheduled_tasks/agent_run.js';
import { openScheduledTaskBackend } from '../scheduled_tasks/backend.js';
import type { ScheduledTaskProposalDetail } from '../scheduled_tasks/proposal_decisions.js';
import { getProposalTitle } from '../scheduled_tasks/proposals.js';
import type { ScheduledTaskSettings } from '../scheduled_tasks/service.js';
import { executeScheduledTaskRun, getPreparedRun, startManualRun } from './scheduled_task_run.js';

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

export interface ScheduledTaskProposalEditOptions extends ScheduledTaskCommandOptions {
  payload?: string;
  payloadFile?: string;
}

export type ScheduledTaskProposalApplyOptions = ScheduledTaskCommandOptions & ApplyProposalChoices;

function parseId(value: string, name: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid ${name} ID: ${value}`);
  }
  return id;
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
  return parseJson('The output schema', text);
}

function parseJson(name: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${name} is not valid JSON: ${(err as Error).message}`);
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
  const backend = await openScheduledTaskBackend(options.project);
  const name =
    options.name?.trim() ||
    (prompt.trim()
      ? await generateScheduledTaskTitle(prompt, await loadEffectiveConfig())
      : undefined) ||
    'Scheduled task';
  const scheduledTask = await backend.add({
    ...settings,
    prompt,
    name,
    cron: options.cron,
    timezone: options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    enabled: !options.disabled,
  });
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
  const id = parseId(idArg, 'scheduled task');
  const backend = await openScheduledTaskBackend(options.project);
  const changed = await backend.change(id, settings);
  writeStdout(`Changed scheduled task ${changed.id} (${formatNextRun(changed)}).\n`);
}

export async function handleScheduledTaskEnabledCommand(
  idArg: string,
  enabled: boolean,
  options: ScheduledTaskCommandOptions
): Promise<void> {
  const id = parseId(idArg, 'scheduled task');
  const backend = await openScheduledTaskBackend(options.project);
  const changed = await backend.change(id, { enabled });
  writeStdout(
    enabled
      ? `Enabled scheduled task ${changed.id} (${formatNextRun(changed)}).\n`
      : `Disabled scheduled task ${changed.id}.\n`
  );
}

export async function handleScheduledTaskListCommand(
  options: ScheduledTaskReadOptions
): Promise<void> {
  const backend = await openScheduledTaskBackend(options.project);
  const scheduledTasks = await backend.list();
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
  const id = parseId(idArg, 'scheduled task');
  const backend = await openScheduledTaskBackend(options.project);
  const { scheduledTask, runs } = await backend.show(id);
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
  const id = parseId(idArg, 'scheduled task');
  const backend = await openScheduledTaskBackend(options.project);
  const { scheduledTask, undecidedProposalCount: count } = await backend.show(id);
  if (!options.yes) {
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
  await backend.remove(id);
  writeStdout(`Deleted scheduled task ${id}.\n`);
}

/** `dependencies` is replaced in tests. */
export async function handleScheduledTaskRunCommand(
  idArg: string,
  options: ScheduledTaskRunOptions,
  globalOpts: { config?: string } = {},
  dependencies?: ScheduledTaskAgentDependencies
): Promise<void> {
  const id = parseId(idArg, 'scheduled task');
  if (options.runId !== undefined) {
    const db = getDatabase();
    refuseOnRemoteHost(
      db,
      '--run-id is only for the web server. A remote host cannot do a prepared run of the server.'
    );
    const run = getPreparedRun(db, id, parseId(options.runId, 'run'));
    await executeScheduledTaskRun(run, globalOpts.config, dependencies);
    return;
  }
  const backend = await openScheduledTaskBackend(options.project);
  const started = await backend.run(id, (db, scheduledTask) =>
    executeScheduledTaskRun(startManualRun(db, scheduledTask), globalOpts.config, dependencies)
  );
  if (started) {
    const place = started.hostName === null ? 'the server' : started.hostName;
    writeStdout(
      `Started run ${started.runId} on ${place}. See the result with \`tim scheduled-task show ${id}\`.\n`
    );
  }
}

function formatProposalTask(proposal: ScheduledTaskProposalDetail): string {
  return `${proposal.scheduled_task_name} (scheduled task ${proposal.scheduled_task_id}), run ${proposal.run_id}`;
}

export async function handleScheduledTaskProposalListCommand(
  options: ScheduledTaskReadOptions
): Promise<void> {
  const backend = await openScheduledTaskBackend(options.project);
  const proposals = await backend.listProposals();
  if (options.json) {
    writeStdout(`${JSON.stringify(proposals, null, 2)}\n`);
    return;
  }
  if (proposals.length === 0) {
    writeStdout('This project has no undecided proposals.\n');
    return;
  }
  for (const proposal of proposals) {
    const lines = [
      `${String(proposal.id).padStart(5)}  ${proposal.type}  ${proposal.state}  ${getProposalTitle(proposal.type, proposal.payload)}`,
      `       ${formatProposalTask(proposal)}`,
    ];
    if (proposal.error) lines.push(`       Error: ${proposal.error.split('\n')[0]}`);
    writeStdout(`${lines.join('\n')}\n`);
  }
}

export async function handleScheduledTaskProposalShowCommand(
  idArg: string,
  options: ScheduledTaskReadOptions
): Promise<void> {
  const id = parseId(idArg, 'proposal');
  const backend = await openScheduledTaskBackend(options.project);
  const proposal = await backend.showProposal(id);
  if (options.json) {
    writeStdout(`${JSON.stringify(proposal, null, 2)}\n`);
    return;
  }
  const lines = [
    `${proposal.id}: ${getProposalTitle(proposal.type, proposal.payload)}`,
    `Type: ${proposal.type}`,
    `State: ${proposal.state}`,
    `Scheduled task: ${formatProposalTask(proposal)}`,
  ];
  if (proposal.result) lines.push(`Result: ${formatResult(proposal.result)}`);
  if (proposal.error) lines.push(`Error: ${proposal.error}`);
  lines.push('Payload:', JSON.stringify(proposal.payload, null, 2));
  writeStdout(`${lines.join('\n')}\n`);
}

function formatResult({ label, href }: { label: string; href: string | null }): string {
  return href ? `${label} (${href})` : label;
}

export async function handleScheduledTaskProposalEditCommand(
  idArg: string,
  options: ScheduledTaskProposalEditOptions
): Promise<void> {
  const id = parseId(idArg, 'proposal');
  const text = await readTextOption('payload', options.payload, options.payloadFile);
  if (text === undefined) {
    throw new Error('Use --payload or --payload-file to give the payload');
  }
  const payload = parseJson('The payload', text);
  const backend = await openScheduledTaskBackend(options.project);
  await backend.editProposal(id, payload);
  writeStdout(`Changed proposal ${id}.\n`);
}

export async function handleScheduledTaskProposalApplyCommand(
  idArg: string,
  options: ScheduledTaskProposalApplyOptions
): Promise<void> {
  const id = parseId(idArg, 'proposal');
  const { project, executor, model, start } = options;
  const backend = await openScheduledTaskBackend(project);
  const proposal = await backend.applyProposal(id, { executor, model, start });
  writeStdout(`Applied proposal ${id}: ${formatResult(proposal.result!)}.\n`);
  if (proposal.error) writeStdout(`Problem: ${proposal.error}\n`);
}

export async function handleScheduledTaskProposalDismissCommand(
  idArg: string,
  options: ScheduledTaskCommandOptions
): Promise<void> {
  const id = parseId(idArg, 'proposal');
  const backend = await openScheduledTaskBackend(options.project);
  await backend.dismissProposal(id);
  writeStdout(`Dismissed proposal ${id}.\n`);
}
