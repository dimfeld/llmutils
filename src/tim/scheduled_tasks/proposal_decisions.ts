import type { Database } from 'bun:sqlite';

import { markInboxItemReadByKey, scheduledTaskResultDedupeKey } from '../db/inbox_item.js';
import {
  dismissScheduledTaskProposal,
  editScheduledTaskProposal,
  getResultCommandState,
  getScheduledTask,
  getScheduledTaskProposal,
  getScheduledTaskRun,
  listScheduledTaskRunProposals,
  listUndecidedScheduledTaskProposals,
  type ScheduledTaskProposalRow,
  type ScheduledTaskProposalState,
} from '../db/scheduled_task.js';
import { parseProposalPayload, type ProposalPayload } from './proposals.js';
import { ScheduledTaskNotFoundError } from './service.js';

/**
 * The parts of the proposals that need no web server: read, edit, and dismiss. The web server, the
 * runner API, and the CLI use them. The actions of `apply` are in the web server.
 */

/** The payload or the options from the user are not valid. Nothing was changed. */
export class ProposalInputError extends Error {
  constructor(
    message: string,
    /** The field of the payload that has the problem. */
    readonly field?: string
  ) {
    super(message);
    this.name = 'ProposalInputError';
  }
}

/** The text of the error for a user who does not see the fields of an editor. */
export function describeProposalInputError({ field, message }: ProposalInputError): string {
  return field ? `${field}: ${message}` : message;
}

/** Another action has the proposal, or the user decided before. Nothing was changed. */
export class ProposalNotPendingError extends Error {
  constructor(state: ScheduledTaskProposalState) {
    super(
      state === 'applying'
        ? 'This proposal is being applied now.'
        : `This proposal was already ${state}.`
    );
    this.name = 'ProposalNotPendingError';
  }
}

/** A proposal with its current text and its scheduled task. */
export interface ScheduledTaskProposalDetail extends ScheduledTaskProposalRow {
  /** The text of the agent with the stored edits of the user. */
  payload: ProposalPayload;
  scheduled_task_id: number;
  scheduled_task_name: string;
}

/** The payload that the user sees and that an action uses. */
export function getCurrentPayload(proposal: ScheduledTaskProposalRow): ProposalPayload {
  return proposal.edited_payload ?? proposal.original_payload;
}

export function toProposalDetail(
  db: Database,
  proposal: ScheduledTaskProposalRow
): ScheduledTaskProposalDetail {
  const { scheduled_task_id: scheduledTaskId } = getScheduledTaskRun(db, proposal.run_id)!;
  return {
    ...proposal,
    payload: getCurrentPayload(proposal),
    scheduled_task_id: scheduledTaskId,
    scheduled_task_name: getScheduledTask(db, scheduledTaskId)!.name,
  };
}

/** The proposals of a project that the user did not decide on. The newest run is first. */
export function listProposalDetails(
  db: Database,
  projectId: number
): ScheduledTaskProposalDetail[] {
  return listUndecidedScheduledTaskProposals(db, projectId).map((proposal) =>
    toProposalDetail(db, proposal)
  );
}

/** A proposal of a different project is not found. */
export function requireProjectProposal(
  db: Database,
  projectId: number,
  proposalId: number
): ScheduledTaskProposalRow {
  const proposal = getScheduledTaskProposal(db, proposalId);
  if (proposal?.project_id !== projectId) {
    throw new ScheduledTaskNotFoundError(
      `Proposal ${proposalId} not found in project ${projectId}`
    );
  }
  return proposal;
}

export function requirePending(proposal: ScheduledTaskProposalRow): void {
  if (proposal.state !== 'pending') {
    throw new ProposalNotPendingError(proposal.state);
  }
}

/** Check the text of the editor. Returns null when it is the same as the text of the agent. */
export function parseEdit(
  proposal: ScheduledTaskProposalRow,
  payload: unknown
): ProposalPayload | null {
  const parsed = parseProposalPayload(proposal.type, payload);
  if (!parsed.ok) {
    throw new ProposalInputError(parsed.firstError.message, parsed.firstError.field);
  }
  const edited = parsed.proposal.payload;
  return Bun.deepEquals(edited, proposal.original_payload) ? null : edited;
}

/** Throws when the proposal is not pending, or when the payload is not valid. */
export function editProposal(
  db: Database,
  proposal: ScheduledTaskProposalRow,
  payload: unknown
): void {
  requirePending(proposal);
  if (!editScheduledTaskProposal(db, proposal.id, parseEdit(proposal, payload))) {
    requirePending(getScheduledTaskProposal(db, proposal.id) ?? proposal);
  }
}

/** Throws when the proposal is not pending. */
export function dismissProposal(db: Database, proposal: ScheduledTaskProposalRow): void {
  if (!dismissScheduledTaskProposal(db, proposal.id)) {
    requirePending(getScheduledTaskProposal(db, proposal.id) ?? proposal);
  }
  markRunRead(db, proposal.run_id);
}

/**
 * The user handled the notification of a run after the decision on its last proposal. A failure of
 * the result command is different news, so it stays unread.
 */
export function markRunRead(db: Database, runId: number): void {
  const run = getScheduledTaskRun(db, runId);
  if (!run || getResultCommandState(run) === 'failed') {
    return;
  }
  const isDecided = listScheduledTaskRunProposals(db, runId).every(
    ({ state }) => state === 'applied' || state === 'dismissed'
  );
  if (isDecided) {
    markInboxItemReadByKey(db, scheduledTaskResultDedupeKey(runId));
  }
}
