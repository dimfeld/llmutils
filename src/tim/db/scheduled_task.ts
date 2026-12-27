import { createHash } from 'node:crypto';
import type { Database, SQLQueryBindings } from 'bun:sqlite';

import type { ScheduledTaskOutput } from '../scheduled_tasks/output.js';
import type { Proposal, ProposalPayload, ProposalType } from '../scheduled_tasks/proposals.js';
import { getScheduledTaskRunPath } from '../scheduled_tasks/run_path.js';
import { scheduledTaskResultDedupeKey, upsertInboxItem } from './inbox_item.js';
import { recordProjectEvent } from './project_event.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Durable state for scheduled tasks. All of it is local-only (no sync), so a scheduled task runs
 * only on the node where the user made it.
 *
 * - `scheduled_task`: the definitions, with the next time.
 * - `scheduled_task_run`: one row for each run, with a copy of the settings and with the result.
 * - `scheduled_task_proposal`: the proposals of the runs, and what the user decided.
 *
 * The row types have the column names, but their JSON and boolean columns are decoded.
 */

export const RESULT_COMMAND_MODES = ['automatic', 'manual'] as const;
export type ResultCommandMode = (typeof RESULT_COMMAND_MODES)[number];

/** The settings that a run copies from its scheduled task. */
interface RunSettingsRow {
  prompt: string;
  /** The JSON Schema for the custom data, or null. */
  output_schema: unknown;
  /** The proposal types that the agent can use. */
  proposal_types: ProposalType[];
  /** Make an inbox item also for a run that has nothing to report. */
  notify_when_empty: boolean;
  result_command: string | null;
  result_command_mode: ResultCommandMode;
  executor: string;
  /** Null selects the default model of the executor. */
  model: string | null;
}

export interface ScheduledTaskRow extends RunSettingsRow {
  id: number;
  project_id: number;
  name: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export type ScheduledTaskRunStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export type ScheduledTaskRunReason = 'schedule' | 'manual';

export interface ScheduledTaskRunRow extends RunSettingsRow {
  id: number;
  scheduled_task_id: number;
  project_id: number;
  status: ScheduledTaskRunStatus;
  reason: ScheduledTaskRunReason;
  /** The runner host of the run. Null is the server. */
  host_id: string | null;
  /** Always null for a run on a runner host, because the ID is valid only on that machine. */
  pid: number | null;
  started_at: string;
  heartbeat_at: string;
  finished_at: string | null;
  summary: string | null;
  nothing_to_report: boolean;
  /** The custom data, or null. */
  data: unknown;
  error: string | null;
  /** The process that runs the result command. It is a tim process, and not the command. */
  command_pid: number | null;
  /** The last start of the result command. Null when it never started. */
  command_started_at: string | null;
  command_finished_at: string | null;
  /** Null also when the command did not start, or did not end. */
  command_exit_code: number | null;
  /** The end of the output. */
  command_output: string | null;
  /** Why the command has no usual end, such as a time limit. */
  command_error: string | null;
}

export type ResultCommandState = 'not_started' | 'running' | 'succeeded' | 'failed';

/** The state of the result command of a run, or null when the run has no command. */
export function getResultCommandState(run: ScheduledTaskRunRow): ResultCommandState | null {
  if (run.result_command === null) {
    return null;
  }
  if (run.command_started_at === null) {
    return 'not_started';
  }
  if (run.command_finished_at === null) {
    return 'running';
  }
  return run.command_exit_code === 0 && run.command_error === null ? 'succeeded' : 'failed';
}

export type ScheduledTaskProposalState = 'pending' | 'applying' | 'applied' | 'dismissed';

/** What an applied proposal made. */
export interface ScheduledTaskProposalResult {
  label: string;
  href: string | null;
}

/** A request to a different system that possibly made something, because its answer is not known. */
export interface ScheduledTaskOpenRequest {
  idempotencyKey: string;
  /** What the request sent. Null when there were requests with different contents. */
  content: string | null;
}

export interface ScheduledTaskProposalRow {
  id: number;
  run_id: number;
  project_id: number;
  type: ProposalType;
  /** The payload from the agent. It does not change. */
  original_payload: ProposalPayload;
  /** The payload with the edits of the user, or null when the user did not change it. */
  edited_payload: ProposalPayload | null;
  state: ScheduledTaskProposalState;
  result: ScheduledTaskProposalResult | null;
  /** Why the last action failed. An applied proposal can also have a problem to show. */
  error: string | null;
  /** The next attempt must use its key. Null when the next attempt can use a new key. */
  open_request: ScheduledTaskOpenRequest | null;
  /** When the current or the last action started. Null when the proposal is pending. */
  claimed_at: string | null;
  /** When the proposal was applied or dismissed. */
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

type RawRow = Record<string, SQLQueryBindings>;

function parseJson(value: SQLQueryBindings): unknown {
  return value === null ? null : JSON.parse(value as string);
}

function toJson(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function decodeSettings(row: RawRow): RawRow {
  return {
    ...row,
    output_schema: parseJson(row.output_schema),
    proposal_types: parseJson(row.proposal_types),
    notify_when_empty: row.notify_when_empty === 1,
  } as RawRow;
}

function toScheduledTask(row: RawRow): ScheduledTaskRow {
  return { ...decodeSettings(row), enabled: row.enabled === 1 } as unknown as ScheduledTaskRow;
}

function toRun(row: RawRow): ScheduledTaskRunRow {
  return {
    ...decodeSettings(row),
    nothing_to_report: row.nothing_to_report === 1,
    data: parseJson(row.data),
  } as unknown as ScheduledTaskRunRow;
}

function toProposal(row: RawRow): ScheduledTaskProposalRow {
  return {
    ...row,
    original_payload: parseJson(row.original_payload),
    edited_payload: parseJson(row.edited_payload),
    result: parseJson(row.result),
    open_request: parseJson(row.open_request),
  } as unknown as ScheduledTaskProposalRow;
}

function getOne<T>(
  db: Database,
  decode: (row: RawRow) => T,
  sql: string,
  ...parameters: SQLQueryBindings[]
): T | null {
  const row = db.prepare(sql).get(...parameters) as RawRow | null;
  return row && decode(row);
}

function getAll<T>(
  db: Database,
  decode: (row: RawRow) => T,
  sql: string,
  ...parameters: SQLQueryBindings[]
): T[] {
  return (db.prepare(sql).all(...parameters) as RawRow[]).map(decode);
}

// ---------------------------------------------------------------------------
// Definitions

export interface ScheduledTaskInput {
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  outputSchema: unknown;
  proposalTypes: readonly ProposalType[];
  notifyWhenEmpty: boolean;
  resultCommand: string | null;
  resultCommandMode: ResultCommandMode;
  executor: string;
  model: string | null;
  enabled: boolean;
  nextRunAt: Date | null;
}

/** The column and the stored value of each input field. */
const SCHEDULED_TASK_COLUMNS: {
  [K in keyof ScheduledTaskInput]: [
    column: string,
    encode: (value: ScheduledTaskInput[K]) => SQLQueryBindings,
  ];
} = {
  name: ['name', (value) => value],
  prompt: ['prompt', (value) => value],
  cron: ['cron', (value) => value],
  timezone: ['timezone', (value) => value],
  outputSchema: ['output_schema', toJson],
  proposalTypes: ['proposal_types', toJson],
  notifyWhenEmpty: ['notify_when_empty', Number],
  resultCommand: ['result_command', (value) => value],
  resultCommandMode: ['result_command_mode', (value) => value],
  executor: ['executor', (value) => value],
  model: ['model', (value) => value],
  enabled: ['enabled', Number],
  nextRunAt: ['next_run_at', (value) => value?.toISOString() ?? null],
};

function encodeScheduledTask(input: Partial<ScheduledTaskInput>): Map<string, SQLQueryBindings> {
  const columns = new Map<string, SQLQueryBindings>();
  for (const key of Object.keys(SCHEDULED_TASK_COLUMNS) as Array<keyof ScheduledTaskInput>) {
    if (input[key] !== undefined) {
      const [column, encode] = SCHEDULED_TASK_COLUMNS[key];
      columns.set(column, (encode as (value: unknown) => SQLQueryBindings)(input[key]));
    }
  }
  return columns;
}

export function createScheduledTask(
  db: Database,
  projectId: number,
  input: ScheduledTaskInput
): ScheduledTaskRow {
  const columns = encodeScheduledTask(input);
  return getOne(
    db,
    toScheduledTask,
    `INSERT INTO scheduled_task (project_id, ${[...columns.keys()].join(', ')})
     VALUES (?, ${[...columns].map(() => '?').join(', ')})
     RETURNING *`,
    projectId,
    ...columns.values()
  )!;
}

/** Change the given fields. Returns null when the scheduled task does not exist. */
export function updateScheduledTask(
  db: Database,
  scheduledTaskId: number,
  input: Partial<ScheduledTaskInput>
): ScheduledTaskRow | null {
  const columns = encodeScheduledTask(input);
  return getOne(
    db,
    toScheduledTask,
    `UPDATE scheduled_task
     SET ${[...columns.keys()].map((column) => `${column} = ?, `).join('')}
         updated_at = ${SQL_NOW_ISO_UTC}
     WHERE id = ?
     RETURNING *`,
    ...columns.values(),
    scheduledTaskId
  );
}

export function getScheduledTask(db: Database, scheduledTaskId: number): ScheduledTaskRow | null {
  return getOne(db, toScheduledTask, 'SELECT * FROM scheduled_task WHERE id = ?', scheduledTaskId);
}

export function listScheduledTasks(db: Database, projectId: number): ScheduledTaskRow[] {
  return getAll(
    db,
    toScheduledTask,
    'SELECT * FROM scheduled_task WHERE project_id = ? ORDER BY id',
    projectId
  );
}

/** The enabled scheduled tasks of all projects whose time has come, longest wait first. */
export function listDueScheduledTasks(db: Database, now: Date): ScheduledTaskRow[] {
  return getAll(
    db,
    toScheduledTask,
    `SELECT * FROM scheduled_task
     WHERE enabled = 1 AND next_run_at <= ?
     ORDER BY next_run_at, id`,
    now.toISOString()
  );
}

/**
 * Delete a scheduled task with its runs, its proposals, and its inbox items, which would have links
 * to missing runs. Returns false when it does not exist.
 */
export function deleteScheduledTask(db: Database, scheduledTaskId: number): boolean {
  return db
    .transaction((): boolean => {
      const runs = db
        .prepare('SELECT id FROM scheduled_task_run WHERE scheduled_task_id = ?')
        .all(scheduledTaskId) as Array<{ id: number }>;
      const deleteItem = db.prepare('DELETE FROM inbox_item WHERE dedupe_key = ?');
      for (const { id } of runs) {
        deleteItem.run(scheduledTaskResultDedupeKey(id));
      }
      // `changes` also counts some cascaded rows, but it is 0 when there is no scheduled task.
      return db.prepare('DELETE FROM scheduled_task WHERE id = ?').run(scheduledTaskId).changes > 0;
    })
    .immediate();
}

// ---------------------------------------------------------------------------
// Runs

export interface StartScheduledTaskRunInput {
  scheduledTaskId: number;
  reason: ScheduledTaskRunReason;
  /** Stored in the same transaction as the run. If omitted, the next time does not change. */
  nextRunAt?: Date | null;
  /** The runner host that does the run. If omitted, the server does it. */
  hostId?: string;
}

export type StartScheduledTaskRunResult =
  | { status: 'started'; run: ScheduledTaskRunRow }
  /** Another run is active in the project. Nothing was changed. */
  | { status: 'run_active'; activeRun: ScheduledTaskRunRow };

/** Create a run with a copy of the current settings. Throws when the scheduled task is missing. */
export function startScheduledTaskRun(
  db: Database,
  input: StartScheduledTaskRunInput
): StartScheduledTaskRunResult {
  return db
    .transaction((): StartScheduledTaskRunResult => {
      const scheduledTask = getScheduledTask(db, input.scheduledTaskId);
      if (!scheduledTask) {
        throw new Error(`Scheduled task ${input.scheduledTaskId} does not exist`);
      }
      const activeRun = getActiveScheduledTaskRun(db, scheduledTask.project_id);
      if (activeRun) {
        return { status: 'run_active', activeRun };
      }
      const settings = `prompt, output_schema, proposal_types, notify_when_empty, result_command,
        result_command_mode, executor, model`;
      const run = getOne(
        db,
        toRun,
        `INSERT INTO scheduled_task_run (scheduled_task_id, project_id, reason, host_id, ${settings})
         SELECT id, project_id, ?, ?, ${settings} FROM scheduled_task WHERE id = ?
         RETURNING *`,
        input.reason,
        input.hostId ?? null,
        scheduledTask.id
      )!;
      if (input.nextRunAt !== undefined) {
        updateScheduledTask(db, scheduledTask.id, { nextRunAt: input.nextRunAt });
      }
      return { status: 'started', run };
    })
    .immediate();
}

export function getScheduledTaskRun(db: Database, runId: number): ScheduledTaskRunRow | null {
  return getOne(db, toRun, 'SELECT * FROM scheduled_task_run WHERE id = ?', runId);
}

export function getActiveScheduledTaskRun(
  db: Database,
  projectId: number
): ScheduledTaskRunRow | null {
  return getOne(
    db,
    toRun,
    `SELECT * FROM scheduled_task_run WHERE project_id = ? AND status = 'running'`,
    projectId
  );
}

/** The active runs of all projects. */
export function listRunningScheduledTaskRuns(db: Database): ScheduledTaskRunRow[] {
  return getAll(db, toRun, `SELECT * FROM scheduled_task_run WHERE status = 'running' ORDER BY id`);
}

/** The runs of all projects that were made after the given run, oldest first. */
export function listScheduledTaskRunsAfter(db: Database, runId: number): ScheduledTaskRunRow[] {
  return getAll(db, toRun, 'SELECT * FROM scheduled_task_run WHERE id > ? ORDER BY id', runId);
}

export function getLatestScheduledTaskRunId(db: Database): number {
  const row = db.prepare('SELECT MAX(id) AS id FROM scheduled_task_run').get() as {
    id: number | null;
  };
  return row.id ?? 0;
}

/** The runs of a scheduled task, newest first. */
export function listScheduledTaskRuns(
  db: Database,
  scheduledTaskId: number,
  limit = 50
): ScheduledTaskRunRow[] {
  return getAll(
    db,
    toRun,
    'SELECT * FROM scheduled_task_run WHERE scheduled_task_id = ? ORDER BY id DESC LIMIT ?',
    scheduledTaskId,
    limit
  );
}

export function getLastCompletedScheduledTaskRun(
  db: Database,
  scheduledTaskId: number
): ScheduledTaskRunRow | null {
  return getOne(
    db,
    toRun,
    `SELECT * FROM scheduled_task_run
     WHERE scheduled_task_id = ? AND status = 'completed'
     ORDER BY id DESC LIMIT 1`,
    scheduledTaskId
  );
}

/** Show that the run is active. The process of the run also stores its ID. */
export function heartbeatScheduledTaskRun(db: Database, runId: number, pid?: number): void {
  db.prepare(
    `UPDATE scheduled_task_run
     SET heartbeat_at = ${SQL_NOW_ISO_UTC}, pid = COALESCE(?, pid)
     WHERE id = ? AND status = 'running'`
  ).run(pid ?? null, runId);
}

export interface ScheduledTaskInboxItemInput {
  title: string;
  summary: string | null;
}

/** A report event of a run. `key` identifies the change among the events of the run. */
function recordRunEvent(
  db: Database,
  run: Pick<ScheduledTaskRunRow, 'id' | 'project_id'>,
  event: {
    key: string;
    category: 'scheduledTasks' | 'proposals';
    subject: string;
    status: string;
  }
): void {
  const href = getScheduledTaskRunPath(run.project_id, run.id);
  recordProjectEvent(db, {
    eventKey: `scheduled:${run.id}:${event.key}`,
    projectId: run.project_id,
    category: event.category,
    objectKey: `scheduled:${run.id}`,
    subject: event.subject,
    status: event.status,
    link: href,
    workHref: href,
    workLabel: 'Open result',
  });
}

/** Make the inbox item of a run, or show it again as unread when it exists. */
export function upsertScheduledTaskInboxItem(
  db: Database,
  run: Pick<ScheduledTaskRunRow, 'id' | 'project_id'>,
  item: ScheduledTaskInboxItemInput
): void {
  const status = item.summary ? `${item.title}: ${item.summary}` : item.title;
  recordRunEvent(db, run, {
    // The same content again is the same event.
    key: createHash('sha256').update(status).digest('hex').slice(0, 16),
    category: 'scheduledTasks',
    subject: item.title,
    status,
  });
  upsertInboxItem(db, {
    projectId: run.project_id,
    kind: 'scheduled_task_result',
    dedupeKey: scheduledTaskResultDedupeKey(run.id),
    prTitle: item.title,
    summary: item.summary,
  });
}

/** End a run that is still active. The transaction also includes `afterUpdate` and the inbox item. */
function endRun(
  db: Database,
  runId: number,
  columns: Record<string, SQLQueryBindings>,
  inboxItem: ScheduledTaskInboxItemInput | undefined,
  afterUpdate?: (run: ScheduledTaskRunRow) => void
): boolean {
  return db
    .transaction((): boolean => {
      const run = getOne(
        db,
        toRun,
        `UPDATE scheduled_task_run
         SET ${Object.keys(columns)
           .map((column) => `${column} = ?`)
           .join(', ')},
             finished_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND status = 'running'
         RETURNING *`,
        ...Object.values(columns),
        runId
      );
      if (!run) {
        return false;
      }
      afterUpdate?.(run);
      if (inboxItem) {
        upsertScheduledTaskInboxItem(db, run, inboxItem);
      }
      return true;
    })
    .immediate();
}

export interface CompleteScheduledTaskRunInput extends ScheduledTaskOutput {
  inboxItem?: ScheduledTaskInboxItemInput;
  /**
   * The process that starts the result command immediately after this. The command is then `running`
   * from the start, so that a page does not see a completed run without it.
   */
  commandPid?: number;
}

/**
 * Store the result, the proposals, and the inbox item of a run in one transaction. Returns false,
 * and changes nothing, when the run had already ended.
 */
export function completeScheduledTaskRun(
  db: Database,
  runId: number,
  input: CompleteScheduledTaskRunInput
): boolean {
  return endRun(
    db,
    runId,
    {
      status: 'completed',
      summary: input.summary,
      nothing_to_report: input.nothingToReport ? 1 : 0,
      data: toJson(input.data),
      ...(input.commandPid !== undefined && {
        command_pid: input.commandPid,
        command_started_at: new Date().toISOString(),
      }),
    },
    input.inboxItem,
    (run) => {
      const insert = db.prepare(
        `INSERT INTO scheduled_task_proposal (run_id, project_id, type, original_payload)
         VALUES (?, ?, ?, ?)`
      );
      for (const proposal of input.proposals) {
        insert.run(run.id, run.project_id, proposal.type, JSON.stringify(proposal.payload));
      }
      const count = input.proposals.length;
      if (count > 0) {
        const text = `${count} ${count === 1 ? 'proposal waits' : 'proposals wait'} for a decision`;
        recordRunEvent(db, run, {
          key: 'proposals',
          category: 'proposals',
          subject: `Scheduled task run ${run.id}`,
          status: text,
        });
      }
    }
  );
}

export interface EndScheduledTaskRunInput {
  error: string;
  inboxItem?: ScheduledTaskInboxItemInput;
}

/** Returns false, and changes nothing, when the run had already ended. */
export function failScheduledTaskRun(
  db: Database,
  runId: number,
  input: EndScheduledTaskRunInput
): boolean {
  return endRun(db, runId, { status: 'failed', error: input.error }, input.inboxItem);
}

/** Record that the process of a run is gone. Returns false when the run had already ended. */
export function interruptScheduledTaskRun(
  db: Database,
  runId: number,
  input: EndScheduledTaskRunInput
): boolean {
  return endRun(db, runId, { status: 'interrupted', error: input.error }, input.inboxItem);
}

/**
 * Reserve the result command of a completed run for one execution, and remove the result of the
 * last one. Returns null when the command is running, or when the run has no result or no command.
 */
export function startScheduledTaskResultCommand(
  db: Database,
  runId: number,
  pid: number
): ScheduledTaskRunRow | null {
  return getOne(
    db,
    toRun,
    `UPDATE scheduled_task_run
     SET command_pid = ?, command_started_at = ${SQL_NOW_ISO_UTC}, command_finished_at = NULL,
         command_exit_code = NULL, command_output = NULL, command_error = NULL
     WHERE id = ? AND status = 'completed' AND result_command IS NOT NULL
       AND (command_started_at IS NULL OR command_finished_at IS NOT NULL)
     RETURNING *`,
    pid,
    runId
  );
}

/** The completed runs of all projects whose result command is running. */
export function listRunningScheduledTaskResultCommands(db: Database): ScheduledTaskRunRow[] {
  return getAll(
    db,
    toRun,
    `SELECT * FROM scheduled_task_run
     WHERE command_started_at IS NOT NULL AND command_finished_at IS NULL ORDER BY id`
  );
}

export interface ScheduledTaskResultCommandOutcome {
  exitCode: number | null;
  output: string;
  error: string | null;
}

/**
 * Store how the result command ended, and the inbox item of a failure. `run` is the row from the
 * start of the command. Returns false, and changes nothing, when that execution had already ended.
 */
export function finishScheduledTaskResultCommand(
  db: Database,
  run: ScheduledTaskRunRow,
  outcome: ScheduledTaskResultCommandOutcome,
  inboxItem?: ScheduledTaskInboxItemInput
): boolean {
  return db
    .transaction((): boolean => {
      const { changes } = db
        .prepare(
          `UPDATE scheduled_task_run
           SET command_finished_at = ${SQL_NOW_ISO_UTC}, command_exit_code = ?, command_output = ?,
               command_error = ?
           WHERE id = ? AND command_started_at = ? AND command_finished_at IS NULL`
        )
        .run(outcome.exitCode, outcome.output, outcome.error, run.id, run.command_started_at);
      if (changes > 0 && inboxItem) {
        upsertScheduledTaskInboxItem(db, run, inboxItem);
      }
      return changes > 0;
    })
    .immediate();
}

/**
 * Delete the runs that ended before the given time, with their proposals. A run stays when one of
 * its proposals is not decided. Returns the number of deleted runs.
 */
export function deleteOldScheduledTaskRuns(db: Database, endedBefore: Date): number {
  return db
    .prepare(
      `DELETE FROM scheduled_task_run
       WHERE status != 'running' AND finished_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM scheduled_task_proposal p
           WHERE p.run_id = scheduled_task_run.id AND p.state IN ('pending', 'applying')
         )
       RETURNING id`
    )
    .all(endedBefore.toISOString()).length;
}

// ---------------------------------------------------------------------------
// Proposals

export function getScheduledTaskProposal(
  db: Database,
  proposalId: number
): ScheduledTaskProposalRow | null {
  return getOne(db, toProposal, 'SELECT * FROM scheduled_task_proposal WHERE id = ?', proposalId);
}

export function listScheduledTaskRunProposals(
  db: Database,
  runId: number
): ScheduledTaskProposalRow[] {
  return getAll(
    db,
    toProposal,
    'SELECT * FROM scheduled_task_proposal WHERE run_id = ? ORDER BY id',
    runId
  );
}

/**
 * The proposals of one project or of all projects that the user did not decide on, also when their
 * action is active. The newest run is first.
 */
export function listUndecidedScheduledTaskProposals(
  db: Database,
  projectId: number | 'all'
): ScheduledTaskProposalRow[] {
  const id = projectId === 'all' ? null : projectId;
  return getAll(
    db,
    toProposal,
    `SELECT * FROM scheduled_task_proposal
     WHERE state IN ('pending', 'applying') AND (?1 IS NULL OR project_id = ?1)
     ORDER BY run_id DESC, id`,
    id
  );
}

/** The proposals that the next run must not repeat: not decided, or decided at or after a time. */
export function listEarlierScheduledTaskProposals(
  db: Database,
  scheduledTaskId: number,
  decidedSince: Date
): ScheduledTaskProposalRow[] {
  return getAll(
    db,
    toProposal,
    `SELECT p.* FROM scheduled_task_proposal p
     JOIN scheduled_task_run r ON r.id = p.run_id
     WHERE r.scheduled_task_id = ?
       AND (p.state IN ('pending', 'applying') OR p.decided_at >= ?)
     ORDER BY p.id`,
    scheduledTaskId,
    decidedSince.toISOString()
  );
}

/** The number of proposals that the user did not decide on. A delete would remove them. */
export function countUndecidedScheduledTaskProposals(
  db: Database,
  scheduledTaskId: number
): number {
  const { count } = db
    .prepare(
      `SELECT COUNT(*) AS count FROM scheduled_task_proposal p
       JOIN scheduled_task_run r ON r.id = p.run_id
       WHERE r.scheduled_task_id = ? AND p.state IN ('pending', 'applying')`
    )
    .get(scheduledTaskId) as { count: number };
  return count;
}

export type ClaimScheduledTaskProposalResult =
  | { status: 'claimed'; proposal: ScheduledTaskProposalRow }
  /** Another action has the proposal, or the user decided before. */
  | { status: Exclude<ScheduledTaskProposalState, 'pending'>; proposal: ScheduledTaskProposalRow }
  | { status: 'not_found' };

/**
 * Reserve a pending proposal for one action. Do this before the action starts. `editedPayload` is
 * stored in the same step, so that the action uses what the user sees. If omitted, the stored edits
 * stay.
 */
export function claimScheduledTaskProposal(
  db: Database,
  proposalId: number,
  editedPayload?: Proposal['payload'] | null
): ClaimScheduledTaskProposalResult {
  return db
    .transaction((): ClaimScheduledTaskProposalResult => {
      const claimed = getOne(
        db,
        toProposal,
        `UPDATE scheduled_task_proposal
         SET state = 'applying', claimed_at = ${SQL_NOW_ISO_UTC}, error = NULL,
             edited_payload = CASE WHEN ? THEN ? ELSE edited_payload END,
             updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'pending'
         RETURNING *`,
        editedPayload !== undefined,
        toJson(editedPayload),
        proposalId
      );
      if (claimed) {
        return { status: 'claimed', proposal: claimed };
      }
      const proposal = getScheduledTaskProposal(db, proposalId);
      return proposal
        ? {
            status: proposal.state as Exclude<ScheduledTaskProposalState, 'pending'>,
            proposal,
          }
        : { status: 'not_found' };
    })
    .immediate();
}

/**
 * Store the edits of the user, or remove them with null. Returns false when the proposal is not
 * pending.
 */
export function editScheduledTaskProposal(
  db: Database,
  proposalId: number,
  payload: Proposal['payload'] | null
): boolean {
  return (
    db
      .prepare(
        `UPDATE scheduled_task_proposal
         SET edited_payload = ?, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'pending'`
      )
      .run(toJson(payload), proposalId).changes > 0
  );
}

/**
 * Record that the action of a claimed proposal occurred. `error` is for a problem after the action,
 * such as a plan that exists but did not start. Returns false when the proposal is not claimed.
 */
export function applyScheduledTaskProposal(
  db: Database,
  proposalId: number,
  result: ScheduledTaskProposalResult,
  error: string | null = null
): boolean {
  return (
    db
      .prepare(
        `UPDATE scheduled_task_proposal
         SET state = 'applied', result = ?, error = ?, decided_at = ${SQL_NOW_ISO_UTC},
             updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'applying'`
      )
      .run(JSON.stringify(result), error, proposalId).changes > 0
  );
}

export function setScheduledTaskProposalRequest(
  db: Database,
  proposalId: number,
  request: ScheduledTaskOpenRequest | null
): void {
  db.prepare('UPDATE scheduled_task_proposal SET open_request = ? WHERE id = ?').run(
    toJson(request),
    proposalId
  );
}

/** Make a claimed proposal pending again after its action failed. The edits stay. */
export function returnScheduledTaskProposal(
  db: Database,
  proposalId: number,
  error: string
): boolean {
  return (
    db
      .prepare(
        `UPDATE scheduled_task_proposal
         SET state = 'pending', claimed_at = NULL, error = ?, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'applying'`
      )
      .run(error, proposalId).changes > 0
  );
}

/** Returns false when the proposal is not pending. */
export function dismissScheduledTaskProposal(db: Database, proposalId: number): boolean {
  return (
    db
      .prepare(
        `UPDATE scheduled_task_proposal
         SET state = 'dismissed', decided_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'pending'`
      )
      .run(proposalId).changes > 0
  );
}

/**
 * Make proposals pending again when their action started before the given time and did not end.
 * Returns the changed proposals.
 */
export function returnStuckScheduledTaskProposals(
  db: Database,
  claimedBefore: Date,
  error: string
): ScheduledTaskProposalRow[] {
  return getAll(
    db,
    toProposal,
    `UPDATE scheduled_task_proposal
     SET state = 'pending', claimed_at = NULL, error = ?, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE state = 'applying' AND claimed_at < ?
     RETURNING *`,
    error,
    claimedBefore.toISOString()
  );
}
