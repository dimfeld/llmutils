// What the agent part of a run needs from the server DB. The web server sends it to a runner host
// in a launch spec, so this module must use relative imports only.
import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import { warn } from '../../logging.js';
import {
  getLastCompletedScheduledTaskRun,
  listEarlierScheduledTaskProposals,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { loadBoardflowLists, type BoardflowLists } from './boardflow.js';
import { SCHEDULED_TASK_EXECUTORS } from './executors.js';
import { getProposalTypeDefinition, PROPOSAL_TYPES, type ProposalPayload } from './proposals.js';
import { getRunName } from './run_notice.js';

const RECENT_PROPOSALS_MS = 30 * 24 * 60 * 60 * 1000;

/** The prompt only shows the title of an earlier proposal, so its fields are not checked again. */
const storedPayloadSchema = z.custom<ProposalPayload>(
  (value) => typeof value === 'object' && value !== null
);

/** The host builds the prompt from this, because the prompt has a path in the workspace of the host. */
export const scheduledTaskAgentInputSchema = z.object({
  runId: z.number().int().positive(),
  /** The ID on the server. */
  projectId: z.number().int().positive(),
  /** The name of the scheduled task. */
  title: z.string(),
  /** The prompt that the user wrote. */
  prompt: z.string(),
  executor: z.enum(SCHEDULED_TASK_EXECUTORS),
  /** Absent selects the default model of the executor. */
  model: z.string().min(1).optional(),
  proposalTypes: z.array(z.enum(PROPOSAL_TYPES)),
  /** The JSON Schema for the custom data, or null. */
  outputSchema: z.unknown(),
  lastCompletedRun: z
    .object({ finishedAt: z.string().nullable(), summary: z.string().nullable() })
    .nullable(),
  earlierProposals: z.array(
    z.object({
      type: z.enum(PROPOSAL_TYPES),
      state: z.enum(['pending', 'applying', 'applied', 'dismissed']),
      original_payload: storedPayloadSchema,
      edited_payload: storedPayloadSchema.nullable(),
    })
  ),
  /** Null when they are not necessary, or when the server could not load them. */
  boardflow: z
    .object({
      projects: z.array(
        z.object({ id: z.string(), name: z.string(), status: z.string().optional() })
      ),
      people: z.array(z.object({ id: z.string(), name: z.string() })),
    })
    .nullable(),
});

export type ScheduledTaskAgentInput = z.infer<typeof scheduledTaskAgentInputSchema>;

/** Read everything that the agent part of a run needs. Only the server can do this. */
export async function buildScheduledTaskAgentInput(
  db: Database,
  run: ScheduledTaskRunRow
): Promise<ScheduledTaskAgentInput> {
  const boardflow = await loadPromptLists(run);
  const lastRun = getLastCompletedScheduledTaskRun(db, run.scheduled_task_id);
  return {
    runId: run.id,
    projectId: run.project_id,
    title: getRunName(db, run),
    prompt: run.prompt,
    // The service permits only these executors.
    executor: run.executor as ScheduledTaskAgentInput['executor'],
    ...(run.model !== null && { model: run.model }),
    proposalTypes: run.proposal_types,
    outputSchema: run.output_schema,
    lastCompletedRun: lastRun && { finishedAt: lastRun.finished_at, summary: lastRun.summary },
    earlierProposals: listEarlierScheduledTaskProposals(
      db,
      run.scheduled_task_id,
      new Date(Date.now() - RECENT_PROPOSALS_MS)
    ).map(({ type, state, original_payload, edited_payload }) => ({
      type,
      state,
      original_payload,
      edited_payload,
    })),
    boardflow,
  };
}

/** A run also continues without the lists. The user can then select the project and the person. */
async function loadPromptLists(run: ScheduledTaskRunRow): Promise<BoardflowLists | null> {
  if (!run.proposal_types.some((type) => getProposalTypeDefinition(type).needsBoardflow)) {
    return null;
  }
  try {
    return await loadBoardflowLists(run.project_id);
  } catch (err) {
    warn(
      `The agent gets no lists from Boardflow: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}
