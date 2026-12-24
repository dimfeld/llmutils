import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import { LaunchHostError } from '#lib/server/launch_host.js';
import { applyProposal } from '#lib/server/scheduled_task_proposals.js';
import {
  getStartRefusal,
  startResultCommandManually,
  startScheduledTaskManually,
} from '#lib/server/scheduled_tasks.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { getProjectDisplayName } from '$common/project_display.js';
import { getHost } from '$tim/db/host.js';
import { getProjectById, getProjectNameUsername } from '$tim/db/project.js';
import {
  countUndecidedScheduledTaskProposals,
  getActiveScheduledTaskRun,
  getResultCommandState,
  getScheduledTask,
  getScheduledTaskProposal,
  getScheduledTaskRun,
  listScheduledTaskRunProposals,
  listScheduledTaskRuns,
  listScheduledTasks,
  listUndecidedScheduledTaskProposals,
  type ResultCommandMode,
  type ResultCommandState,
  type ScheduledTaskProposalResult,
  type ScheduledTaskProposalRow,
  type ScheduledTaskProposalState,
  type ScheduledTaskRow,
  type ScheduledTaskRunReason,
  type ScheduledTaskRunRow,
  type ScheduledTaskRunStatus,
} from '$tim/db/scheduled_task.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { getServerRunBlock } from '$tim/projects/host_policy.js';
import { generateScheduledTaskTitle } from '$tim/title_generation.js';
import {
  hasBoardflowCredentials,
  loadBoardflowLists,
  type BoardflowLists,
} from '$tim/scheduled_tasks/boardflow.js';
import {
  dismissProposal,
  editProposal,
  getCurrentPayload,
  markRunRead,
  ProposalInputError,
  ProposalNotPendingError,
} from '$tim/scheduled_tasks/proposal_decisions.js';
import type { ProposalPayload, ProposalType } from '$tim/scheduled_tasks/proposals.js';
import { getNextRunTimes, ScheduleError } from '$tim/scheduled_tasks/schedule.js';
import {
  addScheduledTask,
  changeScheduledTask,
  removeScheduledTask,
  ScheduledTaskRunActiveError,
  ScheduledTaskSettingsError,
  setScheduledTaskEnabled,
} from '$tim/scheduled_tasks/service.js';

const PREVIEW_COUNT = 3;

const projectSchema = z.object({ projectId: z.number().int().positive() });
const scheduledTaskSchema = projectSchema.extend({
  scheduledTaskId: z.number().int().positive(),
});

const proposalSchema = projectSchema.extend({ proposalId: z.number().int().positive() });
/** The same text as in the URL of the inbox. */
const proposalScopeSchema = z.object({ projectId: z.string().regex(/^(\d+|all)$/) });

/** Only the types of the values. The service checks the values and has the text of the errors. */
const settingsSchema = z.object({
  name: z.string(),
  prompt: z.string(),
  cron: z.string(),
  timezone: z.string(),
  outputSchema: z.unknown(),
  proposalTypes: z.array(z.string()),
  notifyWhenEmpty: z.boolean(),
  resultCommand: z.string().nullable(),
  resultCommandMode: z.string(),
  executor: z.string(),
  model: z.string().nullable(),
});

export type ScheduledTaskFormSettings = z.infer<typeof settingsSchema>;

/** The body of the error when a setting or a field of a proposal is not valid. */
export interface ScheduledTaskErrorBody {
  message: string;
  field?: string;
}

/** A run in a list. It does not have the result. */
export interface ScheduledTaskRunSummary {
  id: number;
  status: ScheduledTaskRunStatus;
  reason: ScheduledTaskRunReason;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface ScheduledTaskSummary {
  id: number;
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  outputSchema: unknown;
  proposalTypes: ProposalType[];
  notifyWhenEmpty: boolean;
  resultCommand: string | null;
  resultCommandMode: ResultCommandMode;
  executor: string;
  model: string | null;
  enabled: boolean;
  /** Null when it is off, or when it has no next time. */
  nextRunAt: string | null;
  lastRun: ScheduledTaskRunSummary | null;
  /** The proposals that the user did not decide on. */
  pendingProposalCount: number;
}

export interface ScheduledTaskOverview {
  hasPrimaryWorkspace: boolean;
  /** The name of the runner host where the project runs, or null for the server. */
  runnerHost: string | null;
  /** Why the policy permits no scheduled task run at all, or null. */
  policyProblem: string | null;
  /** Without credentials, the user cannot select the Boardflow proposal types. */
  hasBoardflow: boolean;
  /** The active run of the project. Only one scheduled task can run at a time. */
  activeRun: { id: number; scheduledTaskId: number } | null;
  scheduledTasks: ScheduledTaskSummary[];
}

export interface ScheduledTaskResultCommandView {
  command: string;
  mode: ResultCommandMode;
  state: ResultCommandState;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  /** The end of the output. */
  output: string | null;
  /** Why the command has no usual end, such as a time limit. */
  error: string | null;
}

export interface ScheduledTaskRunDetail extends ScheduledTaskRunSummary {
  scheduledTaskId: number;
  scheduledTaskName: string;
  /** The name of the runner host of the run, or null for the server. */
  hostName: string | null;
  summary: string | null;
  nothingToReport: boolean;
  /** The custom data, or null. */
  data: unknown;
  /** Also the proposals that the user decided on. */
  proposals: ScheduledTaskProposalView[];
  /** Null when the run has no result command. */
  resultCommand: ScheduledTaskResultCommandView | null;
}

export interface ScheduledTaskProposalView {
  id: number;
  projectId: number;
  type: ProposalType;
  /** The text of the agent with the stored edits of the user. */
  payload: ProposalPayload;
  state: ScheduledTaskProposalState;
  /** What an applied proposal made. */
  result: ScheduledTaskProposalResult | null;
  /** Why the last action failed. An applied proposal can also have a problem. */
  error: string | null;
}

/** The proposals of one run that wait for a decision. */
export interface ScheduledTaskProposalGroup {
  runId: number;
  projectId: number;
  projectName: string;
  scheduledTaskName: string;
  startedAt: string;
  summary: string | null;
  proposals: ScheduledTaskProposalView[];
  resultCommand: ScheduledTaskResultCommandView | null;
}

export type BoardflowListsResult =
  | ({ status: 'ok' } & BoardflowLists)
  | { status: 'no_credentials' };

export type SchedulePreview =
  | { status: 'ok'; times: string[] }
  | { status: 'invalid'; field: 'cron' | 'timezone'; message: string };

export type RunScheduledTaskResult = { runId: number };

function toRunSummary(run: ScheduledTaskRunRow): ScheduledTaskRunSummary {
  return {
    id: run.id,
    status: run.status,
    reason: run.reason,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    error: run.error,
  };
}

function toSummary(db: Database, row: ScheduledTaskRow): ScheduledTaskSummary {
  const lastRun = listScheduledTaskRuns(db, row.id, 1).at(0);
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    cron: row.cron,
    timezone: row.timezone,
    outputSchema: row.output_schema,
    proposalTypes: row.proposal_types,
    notifyWhenEmpty: row.notify_when_empty,
    resultCommand: row.result_command,
    resultCommandMode: row.result_command_mode,
    executor: row.executor,
    model: row.model,
    enabled: row.enabled,
    nextRunAt: row.next_run_at,
    lastRun: lastRun ? toRunSummary(lastRun) : null,
    pendingProposalCount: countUndecidedScheduledTaskProposals(db, row.id),
  };
}

function toProposalView(proposal: ScheduledTaskProposalRow): ScheduledTaskProposalView {
  return {
    id: proposal.id,
    projectId: proposal.project_id,
    type: proposal.type,
    payload: getCurrentPayload(proposal),
    state: proposal.state,
    result: proposal.result,
    error: proposal.error,
  };
}

function toResultCommandView(run: ScheduledTaskRunRow): ScheduledTaskResultCommandView | null {
  const state = getResultCommandState(run);
  return (
    state && {
      command: run.result_command!,
      mode: run.result_command_mode,
      state,
      startedAt: run.command_started_at,
      finishedAt: run.command_finished_at,
      exitCode: run.command_exit_code,
      output: run.command_output,
      error: run.command_error,
    }
  );
}

async function requireProject(projectId: number): Promise<Database> {
  const { db } = await getServerContext();
  if (!getProjectById(db, projectId)) {
    error(404, 'Project not found');
  }
  return db;
}

async function requireScheduledTask(projectId: number, scheduledTaskId: number): Promise<Database> {
  const db = await requireProject(projectId);
  if (getScheduledTask(db, scheduledTaskId)?.project_id !== projectId) {
    error(404, 'Scheduled task not found');
  }
  return db;
}

/** Do a change, and give the user a readable reason when the service refuses it. */
function change<T>(action: () => T): T {
  try {
    return action();
  } catch (err) {
    if (err instanceof ScheduledTaskSettingsError) {
      const body: ScheduledTaskErrorBody = { message: err.message, field: err.field };
      error(400, body);
    }
    if (err instanceof ScheduledTaskRunActiveError) {
      error(409, err.message);
    }
    throw err;
  }
}

export const getScheduledTasks = query(
  projectSchema,
  async ({ projectId }): Promise<ScheduledTaskOverview> => {
    const db = await requireProject(projectId);
    const activeRun = getActiveScheduledTaskRun(db, projectId);
    const block = getServerRunBlock(db, projectId);
    return {
      hasPrimaryWorkspace: getPrimaryWorkspacePath(db, projectId) !== null,
      runnerHost: block?.kind === 'host' ? block.name : null,
      policyProblem:
        block?.kind === 'provider'
          ? `This project runs on managed machines of ${block.label}. A scheduled task cannot run there.`
          : block?.kind === 'invalid'
            ? 'The host policy of this project is not valid. Set the host policy again.'
            : null,
      hasBoardflow: await hasBoardflowCredentials(projectId),
      activeRun: activeRun && { id: activeRun.id, scheduledTaskId: activeRun.scheduled_task_id },
      scheduledTasks: listScheduledTasks(db, projectId).map((row) => toSummary(db, row)),
    };
  }
);

/** The newest runs of a scheduled task. */
export const getScheduledTaskRuns = query(
  scheduledTaskSchema,
  async ({ projectId, scheduledTaskId }): Promise<ScheduledTaskRunSummary[]> => {
    const db = await requireScheduledTask(projectId, scheduledTaskId);
    return listScheduledTaskRuns(db, scheduledTaskId).map(toRunSummary);
  }
);

/** Null when the project does not have the run. tim deletes old runs. */
export const getScheduledTaskRunDetail = query(
  projectSchema.extend({ runId: z.number().int() }),
  async ({ projectId, runId }): Promise<ScheduledTaskRunDetail | null> => {
    const db = await requireProject(projectId);
    const run = getScheduledTaskRun(db, runId);
    if (run?.project_id !== projectId) {
      return null;
    }
    return {
      ...toRunSummary(run),
      scheduledTaskId: run.scheduled_task_id,
      scheduledTaskName: getScheduledTask(db, run.scheduled_task_id)!.name,
      // The user can remove a host, but its runs stay.
      hostName: run.host_id && (getHost(db, run.host_id)?.name ?? run.host_id),
      summary: run.summary,
      nothingToReport: run.nothing_to_report,
      data: run.data,
      proposals: listScheduledTaskRunProposals(db, run.id).map(toProposalView),
      resultCommand: toResultCommandView(run),
    };
  }
);

/** The projects and people for the editors of the Boardflow proposals. */
export const getBoardflowLists = query(
  projectSchema,
  async ({ projectId }): Promise<BoardflowListsResult> => {
    await requireProject(projectId);
    if (!(await hasBoardflowCredentials(projectId))) {
      return { status: 'no_credentials' };
    }
    try {
      return { status: 'ok', ...(await loadBoardflowLists(projectId)) };
    } catch (err) {
      error(502, err instanceof Error ? err.message : String(err));
    }
  }
);

/** The next times of a schedule that the user types. An invalid schedule is a usual result. */
export const previewSchedule = query(
  z.object({ cron: z.string(), timezone: z.string() }),
  ({ cron, timezone }): SchedulePreview => {
    try {
      // The service also trims the values.
      const schedule = { cron: cron.trim(), timezone: timezone.trim() };
      const times = getNextRunTimes(schedule, PREVIEW_COUNT);
      return { status: 'ok', times: times.map((time) => time.toISOString()) };
    } catch (err) {
      if (!(err instanceof ScheduleError)) throw err;
      const field = err.code === 'unknown_timezone' ? 'timezone' : 'cron';
      return { status: 'invalid', field, message: err.message };
    }
  }
);

// The page refreshes its queries after each command, also after a failed one, because a start that
// fails makes a failed run.

export const createScheduledTask = command(
  projectSchema.extend({ settings: settingsSchema }),
  async ({ projectId, settings }): Promise<void> => {
    const db = await requireProject(projectId);
    const hasBoardflow = await hasBoardflowCredentials(projectId);
    const { config } = await getServerContext();
    const name =
      settings.name.trim() ||
      (await generateScheduledTaskTitle(settings.prompt, config)) ||
      'Scheduled task';
    change(() => addScheduledTask(db, projectId, { ...settings, name }, { hasBoardflow }));
  }
);

export const updateScheduledTask = command(
  scheduledTaskSchema.extend({ settings: settingsSchema }),
  async ({ projectId, scheduledTaskId, settings }): Promise<void> => {
    const db = await requireScheduledTask(projectId, scheduledTaskId);
    const hasBoardflow = await hasBoardflowCredentials(projectId);
    change(() => changeScheduledTask(db, scheduledTaskId, settings, { hasBoardflow }));
  }
);

export const toggleScheduledTask = command(
  scheduledTaskSchema.extend({ enabled: z.boolean() }),
  async ({ projectId, scheduledTaskId, enabled }): Promise<void> => {
    const db = await requireScheduledTask(projectId, scheduledTaskId);
    change(() => setScheduledTaskEnabled(db, scheduledTaskId, enabled));
  }
);

export const runScheduledTask = command(
  scheduledTaskSchema,
  async ({ projectId, scheduledTaskId }): Promise<RunScheduledTaskResult> => {
    const db = await requireScheduledTask(projectId, scheduledTaskId);
    let result: Awaited<ReturnType<typeof startScheduledTaskManually>>;
    try {
      result = await startScheduledTaskManually(db, scheduledTaskId);
    } catch (err) {
      error(500, err instanceof Error ? err.message : String(err));
    }
    if (result.status !== 'started') {
      error(409, getStartRefusal(result));
    }
    return { runId: result.runId };
  }
);

/** Delete a scheduled task with its runs, its proposals, and its inbox items. */
export const deleteScheduledTask = command(
  scheduledTaskSchema,
  async ({ projectId, scheduledTaskId }): Promise<void> => {
    const db = await requireScheduledTask(projectId, scheduledTaskId);
    change(() => removeScheduledTask(db, scheduledTaskId));
    emitInboxUpdate(projectId);
  }
);

/** The proposals that wait for a decision, in groups by run. The newest run is first. */
export const getScheduledTaskProposals = query(
  proposalScopeSchema,
  async ({ projectId: scope }): Promise<ScheduledTaskProposalGroup[]> => {
    const { db } = await getServerContext();
    const groups = new Map<number, ScheduledTaskProposalGroup>();
    const projectId = scope === 'all' ? scope : Number(scope);
    for (const proposal of listUndecidedScheduledTaskProposals(db, projectId)) {
      let group = groups.get(proposal.run_id);
      if (!group) {
        const run = getScheduledTaskRun(db, proposal.run_id)!;
        const project = getProjectById(db, run.project_id)!;
        group = {
          runId: run.id,
          projectId: run.project_id,
          projectName: getProjectDisplayName(project, getProjectNameUsername()),
          scheduledTaskName: getScheduledTask(db, run.scheduled_task_id)!.name,
          startedAt: run.started_at,
          summary: run.summary,
          proposals: [],
          resultCommand: toResultCommandView(run),
        };
        groups.set(run.id, group);
      }
      group.proposals.push(toProposalView(proposal));
    }
    return [...groups.values()];
  }
);

async function requireProposal(
  projectId: number,
  proposalId: number
): Promise<{ db: Database; proposal: ScheduledTaskProposalRow }> {
  const db = await requireProject(projectId);
  const proposal = getScheduledTaskProposal(db, proposalId);
  if (proposal?.project_id !== projectId) {
    error(404, 'Proposal not found');
  }
  return { db, proposal };
}

/** Refresh all the queries that show a run with its proposals and its result command. */
async function refreshRun(projectId: number, runId: number): Promise<void> {
  await Promise.all([
    getScheduledTaskProposals({ projectId: 'all' }).refresh(),
    getScheduledTaskProposals({ projectId: String(projectId) }).refresh(),
    getScheduledTaskRunDetail({ projectId, runId }).refresh(),
  ]);
}

/**
 * Do something with a proposal, and tell the open pages about it. They must also see a failure,
 * because the proposal then has an error.
 */
async function decide<T>(
  { projectId, proposalId }: z.infer<typeof proposalSchema>,
  action: (db: Database, proposal: ScheduledTaskProposalRow) => T | Promise<T>
): Promise<T> {
  const { db, proposal } = await requireProposal(projectId, proposalId);
  let result: T;
  try {
    result = await action(db, proposal);
  } catch (err) {
    emitInboxUpdate(projectId);
    if (err instanceof ProposalInputError) {
      const body: ScheduledTaskErrorBody = { message: err.message, field: err.field };
      error(400, body);
    }
    if (err instanceof ProposalNotPendingError) {
      error(409, err.message);
    }
    error(500, err instanceof Error ? err.message : String(err));
  }
  await refreshRun(projectId, proposal.run_id);
  emitInboxUpdate(projectId);
  return result;
}

/** Store the text that the user typed. */
export const editScheduledTaskProposal = command(
  proposalSchema.extend({ payload: z.unknown() }),
  ({ payload, ...target }): Promise<void> =>
    decide(target, (db, proposal) => editProposal(db, proposal, payload))
);

/** Store the text of the editor, and do the action of the proposal with it. */
export const applyScheduledTaskProposal = command(
  proposalSchema.extend({ payload: z.unknown(), options: z.unknown() }),
  ({ payload, options, ...target }): Promise<ScheduledTaskProposalView> =>
    decide(target, async (db, proposal) =>
      toProposalView(await applyProposal(db, proposal, { payload, options }))
    )
);

export const dismissScheduledTaskProposal = command(
  proposalSchema,
  (target): Promise<void> => decide(target, dismissProposal)
);

/**
 * Start the result command of a run. This does not wait for its end: the open pages get an event
 * then.
 */
export const runScheduledTaskResultCommand = command(
  projectSchema.extend({ runId: z.number().int() }),
  async ({ projectId, runId }): Promise<void> => {
    const db = await requireProject(projectId);
    if (getScheduledTaskRun(db, runId)?.project_id !== projectId) {
      error(404, 'Run not found');
    }
    let started: ReturnType<typeof startResultCommandManually>;
    try {
      started = startResultCommandManually(db, runId);
    } catch (err) {
      if (err instanceof LaunchHostError) error(409, err.message);
      throw err;
    }
    if (!started) {
      error(409, 'The result command cannot start now. It is possibly running.');
    }
    void started.ended
      .then(() => {
        const run = getScheduledTaskRun(db, runId);
        if (run && getResultCommandState(run) === 'succeeded') {
          // The notification can be about an earlier failure of the command.
          markRunRead(db, runId);
        }
      })
      .catch((err: unknown) => console.warn(`The result command of run ${runId} failed`, err))
      .finally(() => emitInboxUpdate(projectId));
    await refreshRun(projectId, runId);
    emitInboxUpdate(projectId);
  }
);

function emitInboxUpdate(projectId: number): void {
  try {
    getSessionManager().emitInboxUpdate([projectId]);
  } catch {
    // The session manager may not be initialized in tests or during startup.
  }
}
