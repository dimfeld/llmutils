// Where `tim scheduled-task` reads and changes its data: in the local database, or on a remote host
// on the server, which owns the scheduled task tables. A remote host never uses its local tables.

import type { Database } from 'bun:sqlite';

import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getDatabase } from '../db/database.js';
import { getProjectById } from '../db/project.js';
import { listScheduledTasks, type ScheduledTaskRow } from '../db/scheduled_task.js';
import type { PlanServerClient } from '../plan_server/client.js';
import { getPlanServer } from '../plan_server/mode.js';
import { resolveProjectForPlanWrite } from '../plan_server/project.js';
import type { ApplyProposalChoices } from '../plan_server/scheduled_task_schema.js';
import { resolveProjectIdOption } from '../utils/project_option.js';
import { hasBoardflowCredentials } from './boardflow.js';
import {
  describeProposalInputError,
  dismissProposal,
  editProposal,
  listProposalDetails,
  ProposalInputError,
  requireProjectProposal,
  toProposalDetail,
  type ScheduledTaskProposalDetail,
} from './proposal_decisions.js';
import {
  addScheduledTask,
  changeScheduledTask,
  getScheduledTaskDetail,
  removeScheduledTask,
  requireProjectScheduledTask,
  type ScheduledTaskDetail,
  type ScheduledTaskSettings,
} from './service.js';

/** A run that the server started. The command does not wait for its end. */
export interface StartedServerRun {
  runId: number;
  /** The runner host of the run, or null for the server. */
  hostName: string | null;
}

/** The scheduled tasks of one project. A scheduled task of a different project is not found. */
export interface ScheduledTaskBackend {
  list(): Promise<ScheduledTaskRow[]>;
  show(scheduledTaskId: number): Promise<ScheduledTaskDetail>;
  add(settings: ScheduledTaskSettings): Promise<ScheduledTaskRow>;
  change(
    scheduledTaskId: number,
    settings: Partial<ScheduledTaskSettings>
  ): Promise<ScheduledTaskRow>;
  remove(scheduledTaskId: number): Promise<void>;
  /**
   * Run a scheduled task now. With the local database, `runHere` does the run in this process, and
   * the result is null. On a remote host, the server starts the run, and `runHere` is not used.
   */
  run(
    scheduledTaskId: number,
    runHere: (db: Database, scheduledTask: ScheduledTaskRow) => Promise<void>
  ): Promise<StartedServerRun | null>;
  listProposals(): Promise<ScheduledTaskProposalDetail[]>;
  showProposal(proposalId: number): Promise<ScheduledTaskProposalDetail>;
  editProposal(proposalId: number, payload: unknown): Promise<void>;
  applyProposal(
    proposalId: number,
    choices: ApplyProposalChoices
  ): Promise<ScheduledTaskProposalDetail>;
  dismissProposal(proposalId: number): Promise<void>;
}

function createLocalBackend(db: Database, projectId: number): ScheduledTaskBackend {
  const requireTask = (id: number): ScheduledTaskRow =>
    requireProjectScheduledTask(db, projectId, id);

  return {
    list: async () => listScheduledTasks(db, projectId),
    show: async (id) => getScheduledTaskDetail(db, requireTask(id)),
    add: async (settings) =>
      addScheduledTask(db, projectId, settings, {
        hasBoardflow: await hasBoardflowCredentials(projectId),
      }),
    change: async (id, settings) => {
      requireTask(id);
      return changeScheduledTask(db, id, settings, {
        hasBoardflow: await hasBoardflowCredentials(projectId),
      });
    },
    remove: async (id) => removeScheduledTask(db, requireTask(id).id),
    run: async (id, runHere) => {
      await runHere(db, requireTask(id));
      return null;
    },
    listProposals: async () => listProposalDetails(db, projectId),
    showProposal: async (id) => toProposalDetail(db, requireProjectProposal(db, projectId, id)),
    editProposal: async (id, payload) => {
      try {
        editProposal(db, requireProjectProposal(db, projectId, id), payload);
      } catch (err) {
        if (!(err instanceof ProposalInputError)) throw err;
        throw new Error(describeProposalInputError(err), { cause: err });
      }
    },
    applyProposal: async () => {
      throw new Error(
        'Only the web server can apply a proposal. Use the Inbox page of the web interface.'
      );
    },
    dismissProposal: async (id) => {
      dismissProposal(db, requireProjectProposal(db, projectId, id));
    },
  };
}

function createServerBackend(server: PlanServerClient, projectUuid: string): ScheduledTaskBackend {
  return {
    list: async () =>
      (await server.requestScheduledTask('scheduled-task-list', { projectUuid })).scheduledTasks,
    show: (scheduledTaskId) =>
      server.requestScheduledTask('scheduled-task-show', { projectUuid, scheduledTaskId }),
    add: async (settings) =>
      (
        await server.requestScheduledTask('scheduled-task-add', {
          projectUuid,
          // The server checks the values. The request has no settings that are undefined.
          settings: {
            ...settings,
            proposalTypes: settings.proposalTypes && [...settings.proposalTypes],
          },
        })
      ).scheduledTask,
    change: async (scheduledTaskId, settings) =>
      (
        await server.requestScheduledTask('scheduled-task-set', {
          projectUuid,
          scheduledTaskId,
          settings: {
            ...settings,
            proposalTypes: settings.proposalTypes && [...settings.proposalTypes],
          },
        })
      ).scheduledTask,
    remove: async (scheduledTaskId) => {
      await server.requestScheduledTask('scheduled-task-remove', { projectUuid, scheduledTaskId });
    },
    run: (scheduledTaskId) =>
      server.requestScheduledTask('scheduled-task-run', { projectUuid, scheduledTaskId }),
    listProposals: async () =>
      (await server.requestScheduledTask('scheduled-task-proposal-list', { projectUuid }))
        .proposals,
    showProposal: async (proposalId) =>
      (
        await server.requestScheduledTask('scheduled-task-proposal-show', {
          projectUuid,
          proposalId,
        })
      ).proposal,
    editProposal: async (proposalId, payload) => {
      await server.requestScheduledTask('scheduled-task-proposal-edit', {
        projectUuid,
        proposalId,
        payload,
      });
    },
    applyProposal: async (proposalId, choices) =>
      (
        await server.requestScheduledTask('scheduled-task-proposal-apply', {
          projectUuid,
          proposalId,
          ...choices,
        })
      ).proposal,
    dismissProposal: async (proposalId) => {
      await server.requestScheduledTask('scheduled-task-proposal-dismiss', {
        projectUuid,
        proposalId,
      });
    },
  };
}

/** The server knows a project by its UUID. */
async function resolveServerProjectUuid(
  db: Database,
  projectArg: string | undefined
): Promise<string> {
  if (projectArg !== undefined) {
    return getProjectById(db, await resolveProjectIdOption(db, projectArg))!.uuid;
  }
  // This also finds a directory project and a repository without a remote.
  const identity = await getRepositoryIdentity({ cwd: process.cwd(), db });
  return (await resolveProjectForPlanWrite(db, identity)).uuid;
}

/** The backend for the project of `--project <id>`, or else of the current directory. */
export async function openScheduledTaskBackend(
  projectArg: string | undefined
): Promise<ScheduledTaskBackend> {
  const db = getDatabase();
  const server = getPlanServer(db);
  return server
    ? createServerBackend(server, await resolveServerProjectUuid(db, projectArg))
    : createLocalBackend(db, await resolveProjectIdOption(db, projectArg));
}
