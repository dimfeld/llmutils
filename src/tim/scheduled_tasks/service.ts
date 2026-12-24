import type { Database } from 'bun:sqlite';

import {
  createScheduledTask,
  deleteScheduledTask,
  countUndecidedScheduledTaskProposals,
  getActiveScheduledTaskRun,
  getScheduledTask,
  listScheduledTaskRuns,
  RESULT_COMMAND_MODES,
  updateScheduledTask,
  type ResultCommandMode,
  type ScheduledTaskInput,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { getDeadRunReason } from '../run_liveness.js';
import {
  DEFAULT_SCHEDULED_TASK_EXECUTOR,
  getDefaultModel,
  SCHEDULED_TASK_EXECUTORS,
} from './executors.js';
import { getOutputSchemaError } from './output.js';
import {
  getProposalTypeDefinition,
  isProposalType,
  PROPOSAL_TYPES,
  type ProposalType,
} from './proposals.js';
import { getNextRunAt, ScheduleError } from './schedule.js';

/**
 * Create, change, and delete scheduled tasks. The CLI and the web interface both use these
 * functions, so that they refuse the same values with the same text.
 */

/** The settings that a user selects. The service validates the values. */
export interface ScheduledTaskSettings {
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  /** A JSON Schema object, or null for no schema. */
  outputSchema?: unknown;
  proposalTypes?: readonly string[];
  notifyWhenEmpty?: boolean;
  resultCommand?: string | null;
  resultCommandMode?: string;
  executor?: string;
  /** If omitted, a new executor gets its default model. */
  model?: string | null;
  enabled?: boolean;
}

/** A value from the user is not valid. `field` is the setting that has it. */
export class ScheduledTaskSettingsError extends Error {
  constructor(
    readonly field: keyof ScheduledTaskSettings,
    message: string
  ) {
    super(message);
    this.name = 'ScheduledTaskSettingsError';
  }
}

/** The project does not have the scheduled task or the proposal. */
export class ScheduledTaskNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduledTaskNotFoundError';
  }
}

/** A scheduled task of a different project is not found. */
export function requireProjectScheduledTask(
  db: Database,
  projectId: number,
  scheduledTaskId: number
): ScheduledTaskRow {
  const scheduledTask = getScheduledTask(db, scheduledTaskId);
  if (scheduledTask?.project_id !== projectId) {
    throw new ScheduledTaskNotFoundError(
      `Scheduled task ${scheduledTaskId} not found in project ${projectId}`
    );
  }
  return scheduledTask;
}

const SHOWN_RUNS = 10;

/** A scheduled task with the information that `tim scheduled-task` shows. */
export interface ScheduledTaskDetail {
  scheduledTask: ScheduledTaskRow;
  /** The latest runs. */
  runs: ScheduledTaskRunRow[];
  /** A delete would remove these proposals. */
  undecidedProposalCount: number;
}

export function getScheduledTaskDetail(
  db: Database,
  scheduledTask: ScheduledTaskRow
): ScheduledTaskDetail {
  return {
    scheduledTask,
    runs: listScheduledTaskRuns(db, scheduledTask.id, SHOWN_RUNS),
    undecidedProposalCount: countUndecidedScheduledTaskProposals(db, scheduledTask.id),
  };
}

/** The user must wait until the run ends. */
export class ScheduledTaskRunActiveError extends Error {
  constructor(name: string, runId: number) {
    super(
      `The scheduled task "${name}" has an active run (${runId}). Delete it after the run ends.`
    );
    this.name = 'ScheduledTaskRunActiveError';
  }
}

export interface ScheduledTaskServiceOptions {
  now?: Date;
  /**
   * Boardflow has credentials. Without this, the service refuses a new Boardflow proposal type. A
   * type that the scheduled task already has can stay.
   */
  hasBoardflow?: boolean;
}

type ValidSettings = Omit<ScheduledTaskInput, 'nextRunAt'>;

function checkBoardflowTypes(
  types: readonly ProposalType[] = [],
  currentTypes: readonly ProposalType[],
  { hasBoardflow = false }: ScheduledTaskServiceOptions
): void {
  const refused = types.find(
    (type) => getProposalTypeDefinition(type).needsBoardflow && !currentTypes.includes(type)
  );
  if (refused && !hasBoardflow) {
    throw new ScheduledTaskSettingsError(
      'proposalTypes',
      `The proposal type ${refused} needs Boardflow, and Boardflow has no credentials.`
    );
  }
}

/** Check the given settings. A setting that is undefined stays undefined. */
function validateSettings(settings: Partial<ScheduledTaskSettings>): Partial<ValidSettings> {
  const { name, prompt, outputSchema, proposalTypes, resultCommandMode, executor } = settings;
  if (name !== undefined && !name.trim()) {
    throw new ScheduledTaskSettingsError('name', 'The name must not be empty');
  }
  if (prompt !== undefined && !prompt.trim()) {
    throw new ScheduledTaskSettingsError('prompt', 'The prompt must not be empty');
  }
  if (outputSchema !== undefined && outputSchema !== null) {
    const error = getOutputSchemaError(outputSchema);
    if (error) {
      throw new ScheduledTaskSettingsError('outputSchema', error);
    }
  }
  const unknownType = proposalTypes?.find((type) => !isProposalType(type));
  if (unknownType !== undefined) {
    throw new ScheduledTaskSettingsError(
      'proposalTypes',
      `Unknown proposal type: ${unknownType}. Use ${PROPOSAL_TYPES.join(', ')}.`
    );
  }
  if (
    resultCommandMode !== undefined &&
    !(RESULT_COMMAND_MODES as readonly string[]).includes(resultCommandMode)
  ) {
    throw new ScheduledTaskSettingsError(
      'resultCommandMode',
      `Unknown result command mode: ${resultCommandMode}. Use ${RESULT_COMMAND_MODES.join(' or ')}.`
    );
  }
  if (
    executor !== undefined &&
    !(SCHEDULED_TASK_EXECUTORS as readonly string[]).includes(executor)
  ) {
    throw new ScheduledTaskSettingsError(
      'executor',
      `Unknown executor: ${executor}. Use ${SCHEDULED_TASK_EXECUTORS.join(' or ')}.`
    );
  }
  return {
    name: name?.trim(),
    prompt,
    cron: settings.cron?.trim(),
    timezone: settings.timezone?.trim(),
    outputSchema,
    proposalTypes: proposalTypes && [...new Set(proposalTypes.filter(isProposalType))],
    notifyWhenEmpty: settings.notifyWhenEmpty,
    resultCommand: trimOptional(settings.resultCommand),
    resultCommandMode: resultCommandMode as ResultCommandMode | undefined,
    executor,
    model: trimOptional(settings.model),
    enabled: settings.enabled,
  };
}

/** An empty text means no value. */
function trimOptional(value: string | null | undefined): string | null | undefined {
  return value === undefined ? undefined : value?.trim() || null;
}

/** The next time of a valid schedule, also when the scheduled task is off. */
function getValidNextRunAt(cron: string, timezone: string, now: Date): Date {
  try {
    return getNextRunAt({ cron, timezone }, now);
  } catch (err) {
    if (err instanceof ScheduleError) {
      throw new ScheduledTaskSettingsError(
        err.code === 'unknown_timezone' ? 'timezone' : 'cron',
        err.message
      );
    }
    throw err;
  }
}

/** Throws a `ScheduledTaskSettingsError`, and stores nothing, when a setting is not valid. */
export function addScheduledTask(
  db: Database,
  projectId: number,
  settings: ScheduledTaskSettings,
  options: ScheduledTaskServiceOptions = {}
): ScheduledTaskRow {
  const valid = validateSettings(settings) as Partial<ValidSettings> &
    Pick<ValidSettings, 'name' | 'prompt' | 'cron' | 'timezone'>;
  checkBoardflowTypes(valid.proposalTypes, [], options);
  const nextRunAt = getValidNextRunAt(valid.cron, valid.timezone, options.now ?? new Date());
  const executor = valid.executor ?? DEFAULT_SCHEDULED_TASK_EXECUTOR;
  const enabled = valid.enabled ?? true;
  return createScheduledTask(db, projectId, {
    name: valid.name,
    prompt: valid.prompt,
    cron: valid.cron,
    timezone: valid.timezone,
    outputSchema: valid.outputSchema ?? null,
    proposalTypes: valid.proposalTypes ?? [],
    notifyWhenEmpty: valid.notifyWhenEmpty ?? false,
    resultCommand: valid.resultCommand ?? null,
    resultCommandMode: valid.resultCommandMode ?? 'automatic',
    executor,
    model: valid.model === undefined ? getDefaultModel(executor) : valid.model,
    enabled,
    nextRunAt: enabled ? nextRunAt : null,
  });
}

/**
 * Change the given settings. The next time changes only with the schedule, the time zone, or the
 * enabled state, so that a different edit does not skip a time that is due.
 */
export function changeScheduledTask(
  db: Database,
  scheduledTaskId: number,
  settings: Partial<ScheduledTaskSettings>,
  options: ScheduledTaskServiceOptions = {}
): ScheduledTaskRow {
  const changes: Partial<ScheduledTaskInput> = validateSettings(settings);
  return db
    .transaction((): ScheduledTaskRow => {
      const current = requireScheduledTask(db, scheduledTaskId);
      checkBoardflowTypes(changes.proposalTypes, current.proposal_types, options);
      const { cron = current.cron, timezone = current.timezone } = changes;
      const { enabled = current.enabled, executor = current.executor } = changes;
      const isNewSchedule = cron !== current.cron || timezone !== current.timezone;
      if (isNewSchedule || enabled !== current.enabled) {
        const nextRunAt = getValidNextRunAt(cron, timezone, options.now ?? new Date());
        changes.nextRunAt = enabled ? nextRunAt : null;
      }
      if (executor !== current.executor && changes.model === undefined) {
        // The model of one executor does not exist in the other one.
        changes.model = getDefaultModel(executor);
      }
      return updateScheduledTask(db, scheduledTaskId, changes)!;
    })
    .immediate();
}

export function setScheduledTaskEnabled(
  db: Database,
  scheduledTaskId: number,
  enabled: boolean,
  now: Date = new Date()
): ScheduledTaskRow {
  return changeScheduledTask(db, scheduledTaskId, { enabled }, { now });
}

/**
 * Delete a scheduled task with its runs and its proposals. Throws a
 * `ScheduledTaskRunActiveError` when one of its runs is active. A run whose process is dead does not
 * count.
 */
export function removeScheduledTask(
  db: Database,
  scheduledTaskId: number,
  now: Date = new Date()
): void {
  db.transaction((): void => {
    const { name, project_id: projectId } = requireScheduledTask(db, scheduledTaskId);
    const run = getActiveScheduledTaskRun(db, projectId);
    if (run?.scheduled_task_id === scheduledTaskId && getDeadRunReason(run, now) === null) {
      throw new ScheduledTaskRunActiveError(name, run.id);
    }
    deleteScheduledTask(db, scheduledTaskId);
  }).immediate();
}

function requireScheduledTask(db: Database, scheduledTaskId: number): ScheduledTaskRow {
  const scheduledTask = getScheduledTask(db, scheduledTaskId);
  if (!scheduledTask) {
    throw new Error(`Scheduled task ${scheduledTaskId} not found`);
  }
  return scheduledTask;
}
