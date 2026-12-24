// The scheduled task actions of the runner HTTP API. `tim scheduled-task` on a remote host uses
// them, because the server owns the scheduled task tables. See `docs/runner.md`.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import type { Database } from 'bun:sqlite';

import { getHost } from '$tim/db/host.js';
import { getProjectByUuid, type Project } from '$tim/db/project.js';
import {
  getScheduledTaskProposal,
  getScheduledTaskRun,
  listScheduledTasks,
  type ScheduledTaskProposalRow,
} from '$tim/db/scheduled_task.js';
import { isSqliteBusyError } from '$tim/db/sqlite_retry.js';
import type {
  ApplyProposalChoices,
  ScheduledTaskRequestBody as Body,
  ScheduledTaskResponse as Response,
} from '$tim/plan_server/scheduled_task_schema.js';
import { hasBoardflowCredentials } from '$tim/scheduled_tasks/boardflow.js';
import {
  describeProposalInputError,
  dismissProposal,
  editProposal,
  getCurrentPayload,
  listProposalDetails,
  ProposalInputError,
  ProposalNotPendingError,
  requireProjectProposal,
  toProposalDetail,
} from '$tim/scheduled_tasks/proposal_decisions.js';
import {
  addScheduledTask,
  changeScheduledTask,
  getScheduledTaskDetail,
  removeScheduledTask,
  requireProjectScheduledTask,
  ScheduledTaskNotFoundError,
  ScheduledTaskRunActiveError,
  ScheduledTaskSettingsError,
} from '$tim/scheduled_tasks/service.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';
import { applyProposal } from './scheduled_task_proposals.js';
import { getStartRefusal, startScheduledTaskManually } from './scheduled_tasks.js';

function requireProject(db: Database, projectUuid: string): Project {
  const project = getProjectByUuid(db, projectUuid);
  if (!project) throw new RunnerApiError(404, `Project not found: ${projectUuid}`);
  return project;
}

/** Gives each refusal of the services its status. */
async function refuse<T>(action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (err instanceof ScheduledTaskSettingsError) throw new RunnerApiError(400, err.message);
    if (err instanceof ProposalInputError) {
      throw new RunnerApiError(400, describeProposalInputError(err));
    }
    if (err instanceof ScheduledTaskNotFoundError) throw new RunnerApiError(404, err.message);
    if (err instanceof ScheduledTaskRunActiveError || err instanceof ProposalNotPendingError) {
      throw new RunnerApiError(409, err.message);
    }
    throw err;
  }
}

/**
 * For an action that starts a process or changes a different system. The user must see why it
 * failed. The status must not be 502, 503, or 504: the client reads these as an unavailable server.
 */
async function showStartFailure<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    if (
      err instanceof ProposalInputError ||
      err instanceof ProposalNotPendingError ||
      isSqliteBusyError(err)
    ) {
      throw err;
    }
    throw new RunnerApiError(422, err instanceof Error ? err.message : String(err));
  }
}

export function listServerScheduledTasks(
  { db }: RunnerApiContext,
  { projectUuid }: Body<'scheduled-task-list'>
): Response<'scheduled-task-list'> {
  const project = requireProject(db, projectUuid);
  return { ok: true, scheduledTasks: listScheduledTasks(db, project.id) };
}

export function showServerScheduledTask(
  { db }: RunnerApiContext,
  { projectUuid, scheduledTaskId }: Body<'scheduled-task-show'>
): Promise<Response<'scheduled-task-show'>> {
  return refuse(() => {
    const project = requireProject(db, projectUuid);
    const scheduledTask = requireProjectScheduledTask(db, project.id, scheduledTaskId);
    return { ok: true, ...getScheduledTaskDetail(db, scheduledTask) };
  });
}

export function addServerScheduledTask(
  { db }: RunnerApiContext,
  { projectUuid, settings }: Body<'scheduled-task-add'>
): Promise<Response<'scheduled-task-add'>> {
  return refuse(async () => {
    const project = requireProject(db, projectUuid);
    const hasBoardflow = await hasBoardflowCredentials(project.id);
    return {
      ok: true,
      scheduledTask: addScheduledTask(db, project.id, settings, { hasBoardflow }),
    };
  });
}

export function setServerScheduledTask(
  { db }: RunnerApiContext,
  { projectUuid, scheduledTaskId, settings }: Body<'scheduled-task-set'>
): Promise<Response<'scheduled-task-set'>> {
  return refuse(async () => {
    const project = requireProject(db, projectUuid);
    requireProjectScheduledTask(db, project.id, scheduledTaskId);
    const hasBoardflow = await hasBoardflowCredentials(project.id);
    return {
      ok: true,
      scheduledTask: changeScheduledTask(db, scheduledTaskId, settings, { hasBoardflow }),
    };
  });
}

export function removeServerScheduledTask(
  { db, onInboxUpdated }: RunnerApiContext,
  { projectUuid, scheduledTaskId }: Body<'scheduled-task-remove'>
): Promise<Response<'scheduled-task-remove'>> {
  return refuse(() => {
    const project = requireProject(db, projectUuid);
    requireProjectScheduledTask(db, project.id, scheduledTaskId);
    removeScheduledTask(db, scheduledTaskId);
    onInboxUpdated?.(project.id);
    return { ok: true };
  });
}

export function runServerScheduledTask(
  { db }: RunnerApiContext,
  { projectUuid, scheduledTaskId }: Body<'scheduled-task-run'>
): Promise<Response<'scheduled-task-run'>> {
  return refuse(async () => {
    const project = requireProject(db, projectUuid);
    requireProjectScheduledTask(db, project.id, scheduledTaskId);
    const result = await showStartFailure(() => startScheduledTaskManually(db, scheduledTaskId));
    if (result.status !== 'started') throw new RunnerApiError(409, getStartRefusal(result));
    const { host_id: hostId } = getScheduledTaskRun(db, result.runId)!;
    return {
      ok: true,
      runId: result.runId,
      hostName: hostId === null ? null : (getHost(db, hostId)?.name ?? hostId),
    };
  });
}

export function listServerProposals(
  { db }: RunnerApiContext,
  { projectUuid }: Body<'scheduled-task-proposal-list'>
): Response<'scheduled-task-proposal-list'> {
  const project = requireProject(db, projectUuid);
  return { ok: true, proposals: listProposalDetails(db, project.id) };
}

export function showServerProposal(
  { db }: RunnerApiContext,
  { projectUuid, proposalId }: Body<'scheduled-task-proposal-show'>
): Promise<Response<'scheduled-task-proposal-show'>> {
  return refuse(() => {
    const project = requireProject(db, projectUuid);
    const proposal = requireProjectProposal(db, project.id, proposalId);
    return { ok: true, proposal: toProposalDetail(db, proposal) };
  });
}

/**
 * Do something with a proposal, and tell the open pages about it. They must also see a failure,
 * because the proposal then has an error.
 */
function decide(
  { db, onInboxUpdated }: RunnerApiContext,
  { projectUuid, proposalId }: { projectUuid: string; proposalId: number },
  action: (proposal: ScheduledTaskProposalRow) => void | Promise<unknown>
): Promise<Response<'scheduled-task-proposal-show'>> {
  return refuse(async () => {
    const project = requireProject(db, projectUuid);
    const proposal = requireProjectProposal(db, project.id, proposalId);
    try {
      await action(proposal);
    } finally {
      onInboxUpdated?.(project.id);
    }
    return { ok: true, proposal: toProposalDetail(db, getScheduledTaskProposal(db, proposalId)!) };
  });
}

export function editServerProposal(
  context: RunnerApiContext,
  { payload, ...target }: Body<'scheduled-task-proposal-edit'>
): Promise<Response<'scheduled-task-proposal-edit'>> {
  return decide(context, target, (proposal) => editProposal(context.db, proposal, payload));
}

/**
 * The options of the action for the type of the proposal, with their defaults. A choice that does
 * not fit the type is an error.
 */
function toActionOptions(
  { type }: ScheduledTaskProposalRow,
  { executor, model, start }: ApplyProposalChoices
): object {
  const refuseChoices = (choices: Record<string, string | undefined>): void => {
    const name = Object.keys(choices).find((key) => choices[key] !== undefined);
    if (name) {
      throw new ProposalInputError(`--${name} is not an option of a ${type} proposal.`);
    }
  };
  switch (type) {
    case 'chat':
      refuseChoices({ start });
      return { executor: executor ?? 'claude-code', model };
    case 'plan':
      refuseChoices({ executor, model });
      return { start: start ?? 'none' };
    default:
      refuseChoices({ executor, model, start });
      return {};
  }
}

export function applyServerProposal(
  context: RunnerApiContext,
  body: Body<'scheduled-task-proposal-apply'>
): Promise<Response<'scheduled-task-proposal-apply'>> {
  return decide(context, body, (proposal) => {
    const options = toActionOptions(proposal, body);
    return showStartFailure(() =>
      applyProposal(context.db, proposal, { payload: getCurrentPayload(proposal), options })
    );
  });
}

export function dismissServerProposal(
  context: RunnerApiContext,
  target: Body<'scheduled-task-proposal-dismiss'>
): Promise<Response<'scheduled-task-proposal-dismiss'>> {
  return decide(context, target, (proposal) => dismissProposal(context.db, proposal));
}
