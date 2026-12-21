import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import * as z from 'zod';

import { BoardflowApiError, type BoardflowApi } from '$common/boardflow/api.js';
import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
import { markInboxItemReadByKey, scheduledTaskResultDedupeKey } from '$tim/db/inbox_item.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import {
  applyScheduledTaskProposal,
  claimScheduledTaskProposal,
  dismissScheduledTaskProposal,
  editScheduledTaskProposal,
  getResultCommandState,
  getScheduledTaskProposal,
  getScheduledTaskRun,
  listScheduledTaskRunProposals,
  returnScheduledTaskProposal,
  setScheduledTaskProposalRequest,
  type ScheduledTaskProposalResult,
  type ScheduledTaskProposalRow,
  type ScheduledTaskProposalState,
} from '$tim/db/scheduled_task.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { requireBoardflowApi } from '$tim/scheduled_tasks/boardflow.js';
import {
  parseProposalPayload,
  type ProposalPayload,
  type ProposalType,
} from '$tim/scheduled_tasks/proposals.js';

import { serverLaunchCwdOrThrow } from './launch_host.js';
import { spawnTrunkChatProcess } from './plan_actions.js';
import { launchAgent, launchGenerate } from './plan_launch.js';
import { createPlanFromWeb } from './plan_metadata.js';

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

interface ActionContext<T extends ProposalType, Options> {
  db: Database;
  projectId: number;
  proposal: ScheduledTaskProposalRow;
  payload: ProposalPayload<T>;
  options: Options;
}

interface ActionOutcome {
  result: ScheduledTaskProposalResult;
  /** A problem after the action occurred, such as a plan that exists but did not start. */
  error?: string;
}

interface ProposalAction<T extends ProposalType, Options> {
  /** The choices of the user that are not part of the payload. */
  optionsSchema: z.ZodType<Options>;
  /** Throws only when nothing was made, because the proposal is then pending again. */
  apply: (context: ActionContext<T, Options>) => Promise<ActionOutcome>;
}

function defineAction<T extends ProposalType, Options>(
  _type: T,
  action: ProposalAction<T, Options>
): ProposalAction<T, Options> {
  return action;
}

const noOptionsSchema = z.object({});

/** The answer proves that Boardflow made nothing for this request. */
function isRefusal(err: unknown): err is BoardflowApiError {
  return (
    err instanceof BoardflowApiError &&
    err.status >= 400 &&
    err.status < 500 &&
    ![408, 409, 429].includes(err.status) &&
    err.code !== 'idempotency_key_reused'
  );
}

/**
 * Send a proposal to Boardflow. After a lost response, the next attempt uses the same idempotency
 * key, so that it does not make a second item. After a refusal it uses a new key, because Boardflow
 * can connect the old key to the refused text. But when the refusal says nothing about an earlier
 * lost response, the key of that request stays. The key is stored before the request, so that it also
 * survives a stop of the server.
 */
async function sendToBoardflow<T>(
  { db, projectId, proposal, payload }: ActionContext<ProposalType, unknown>,
  send: (api: BoardflowApi, options: { idempotencyKey: string }) => Promise<T>
): Promise<T> {
  const api = await requireBoardflowApi(projectId);
  const earlier = proposal.open_request;
  const content = JSON.stringify(payload);
  const isSameContent = earlier === null || earlier.content === content;
  const idempotencyKey = earlier?.idempotencyKey ?? randomUUID();
  setScheduledTaskProposalRequest(db, proposal.id, {
    idempotencyKey,
    content: isSameContent ? content : null,
  });
  try {
    return await send(api, { idempotencyKey });
  } catch (err) {
    if (isRefusal(err)) {
      // The refusal of a different text, or of the credentials, says nothing about the earlier request.
      const isAboutEarlier = isSameContent && ![401, 403].includes(err.status);
      setScheduledTaskProposalRequest(db, proposal.id, isAboutEarlier ? null : earlier);
    }
    if (err instanceof BoardflowApiError && err.code === 'idempotency_key_reused') {
      throw new Error(
        'Boardflow already received this proposal with the text from before your last change. ' +
          'Find the item in Boardflow and change it there. Then dismiss this proposal.',
        { cause: err }
      );
    }
    throw err;
  }
}

/** To support a new proposal type, add one entry. `defineAction` connects the options and the schema. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const PROPOSAL_ACTIONS: { [T in ProposalType]: ProposalAction<T, any> } = {
  chat: defineAction('chat', {
    optionsSchema: z.object({
      executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
      model: z.string().min(1).optional(),
    }),
    apply: async ({ db, projectId, payload, options }) => {
      const cwd = getPrimaryWorkspacePath(db, projectId);
      if (!cwd) {
        throw new Error('This project has no primary workspace, so it cannot start a chat.');
      }
      const chatId = randomUUID();
      const started = await spawnTrunkChatProcess(chatId, cwd, options.executor, options.model, {
        initialPrompt: payload.prompt,
        title: payload.title,
      });
      if (!started.success) {
        throw new Error(started.error);
      }
      return { result: { label: 'Chat', href: `/projects/${projectId}/sessions/chat/${chatId}` } };
    },
  }),
  plan: defineAction('plan', {
    optionsSchema: z.object({ start: z.enum(['none', 'generate', 'agent']) }),
    apply: async ({ db, projectId, payload, options: { start } }) => {
      // Refuse before the plan is created. The proposal is then pending again.
      serverLaunchCwdOrThrow(db, projectId);
      const planUuid = randomUUID();
      const errors: string[] = [];
      try {
        await createPlanFromWeb(db, {
          projectId,
          planUuid,
          title: payload.title,
          goal: payload.goal,
          details: payload.details,
          priority: payload.priority,
          // The new plan is not planned, and `agent` needs a runnable plan (planned or simple).
          simple: start === 'agent',
        });
      } catch (err) {
        // An error after the plan was stored must not permit a second plan.
        if (!getPlanByUuid(db, planUuid)) throw err;
        errors.push(extractRemoteErrorMessage(err));
      }
      if (start !== 'none') {
        try {
          await (start === 'agent' ? launchAgent : launchGenerate)(planUuid);
        } catch (err) {
          errors.push(
            `The plan was created, but ${start} did not start: ${extractRemoteErrorMessage(err)}`
          );
        }
      }
      const planId = getPlanByUuid(db, planUuid)?.plan_id;
      return {
        result: {
          label: planId === undefined ? 'Plan' : `Plan ${planId}`,
          href: `/projects/${projectId}/plans/${planUuid}`,
        },
        error: errors.length > 0 ? errors.join('\n') : undefined,
      };
    },
  }),
  boardflow_issue: defineAction('boardflow_issue', {
    optionsSchema: noOptionsSchema,
    apply: async (context) => {
      const { title, body, priority, category, projectId, assigneeId } = context.payload;
      const thread = await sendToBoardflow(context, (api, options) =>
        api.createIssue(
          {
            title,
            body,
            status: 'triage',
            priority,
            category,
            project_id: projectId,
            assignee_person_id: assigneeId,
          },
          options
        )
      );
      return { result: { label: thread.issue?.identifier ?? 'Issue', href: thread.url } };
    },
  }),
  boardflow_project_update: defineAction('boardflow_project_update', {
    optionsSchema: noOptionsSchema,
    apply: async (context) => {
      const { projectId, body, progress } = context.payload;
      if (!projectId) {
        throw new Error('Select the project of this update.');
      }
      const href = await sendToBoardflow(context, async (api, options) => {
        const update = await api.postProjectUpdate(projectId, { body, progress }, options);
        // The API description does not name the fields of this answer.
        return update.url ?? `${api.baseUrl}/projects/${encodeURIComponent(projectId)}`;
      });
      return { result: { label: 'Project update', href } };
    },
  }),
};

/** The payload that the user sees and that an action uses. */
export function getCurrentPayload(proposal: ScheduledTaskProposalRow): ProposalPayload {
  return proposal.edited_payload ?? proposal.original_payload;
}

function requirePending(proposal: ScheduledTaskProposalRow): void {
  if (proposal.state !== 'pending') {
    throw new ProposalNotPendingError(proposal.state);
  }
}

/** Check the text of the editor. Returns null when it is the same as the text of the agent. */
function parseEdit(proposal: ScheduledTaskProposalRow, payload: unknown): ProposalPayload | null {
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

/**
 * Do the action of a proposal with the text of the editor. The claim stores the text in the same
 * step, so that only one action occurs, and it uses this text. When the action fails, the proposal
 * is pending again with the error and the edits, and the error is thrown.
 */
export async function applyProposal(
  db: Database,
  proposal: ScheduledTaskProposalRow,
  input: { payload: unknown; options: unknown }
): Promise<ScheduledTaskProposalRow> {
  requirePending(proposal);
  const edited = parseEdit(proposal, input.payload);
  const action = PROPOSAL_ACTIONS[proposal.type] as unknown as ProposalAction<
    ProposalType,
    unknown
  >;
  const options = action.optionsSchema.safeParse(input.options);
  if (!options.success) {
    throw new ProposalInputError(`The options are not valid: ${z.prettifyError(options.error)}`);
  }

  const claim = claimScheduledTaskProposal(db, proposal.id, edited);
  if (claim.status === 'not_found') {
    throw new Error('The proposal was deleted.');
  }
  if (claim.status !== 'claimed') {
    throw new ProposalNotPendingError(claim.status);
  }

  let outcome: ActionOutcome;
  try {
    outcome = await action.apply({
      db,
      projectId: proposal.project_id,
      proposal: claim.proposal,
      payload: getCurrentPayload(claim.proposal),
      options: options.data,
    });
  } catch (err) {
    const message = extractRemoteErrorMessage(err);
    returnScheduledTaskProposal(db, proposal.id, message);
    throw new Error(message, { cause: err });
  }
  // Not in the `try`: the action occurred, so the proposal must not be pending again.
  applyScheduledTaskProposal(db, proposal.id, outcome.result, outcome.error ?? null);
  markRunRead(db, proposal.run_id);
  return getScheduledTaskProposal(db, proposal.id)!;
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
