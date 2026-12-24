import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * - `requested`: the agent run ended, and the server did not start the work yet.
 * - `reviewing`: the guide comment and the review are queued or running.
 * - `fixing`: the review is posted. The fix session waits for its turn, or runs.
 * - `proving`: only the tip PR of a batch, when the plan has a proof result. Proof waits for the
 *   other PRs of the batch, or runs again with at most one fix session.
 * - `prepared`: the fix session ended or was not necessary. Open decisions can exist.
 * - `failed`: the review, the fix session, or the proof step failed. The user can retry.
 * - `ended`: the PR became ready, merged, or closed, or the user removed it from the list.
 */
export type PrDraftPreparationState =
  | 'requested'
  | 'reviewing'
  | 'fixing'
  | 'proving'
  | 'prepared'
  | 'failed'
  | 'ended';

/** The automatic review and fix session of one draft PR. A PR gets at most one preparation. */
export interface PrDraftPreparationRow {
  pr_status_id: number;
  /** From the `pr_status` row. */
  pr_url: string;
  project_id: number;
  plan_uuid: string | null;
  /** The PRs of one agent run have the same batch ID. */
  batch_id: string;
  state: PrDraftPreparationState;
  error: string | null;
  agent_ended_at: string;
  /** How many times the preparation started a review. */
  review_attempts: number;
  /** Set when the fix session starts. Null while the preparation waits for its turn. */
  fix_started_at: string | null;
  /** Set when the proof step starts its run, or fails. Null while it waits or without proof. */
  proof_started_at: string | null;
  prepared_at: string | null;
  /** The host of the agent run that asked for the preparation. Null uses the policy host. */
  host_id: string | null;
  /** The host of the current step. Null before the first step. */
  step_host_id: string | null;
  /** The launch of the current step. Null for a step from an older version. */
  launch_request_id: string | null;
  /** The last time at which the started step was confirmed. Null when no host confirmed it. */
  step_confirmed_at: string | null;
  /** Why the preparation waits. */
  wait_reason: string | null;
  ready_at: string | null;
  merged_at: string | null;
  updated_at: string;
}

export interface RequestPrDraftPreparationsInput {
  prStatusIds: readonly number[];
  projectId: number;
  planUuid: string | null;
  batchId: string;
  agentEndedAt: string;
  /** The origin host. */
  hostId?: string | null;
}

/**
 * Add a `requested` row for each PR in one transaction, so that a reader never sees only a part
 * of the batch. A PR that already has a row keeps it. Returns the number of new rows.
 */
export function requestPrDraftPreparations(
  db: Database,
  input: RequestPrDraftPreparationsInput
): number {
  return db
    .transaction((): number => {
      const insert = db.prepare(`
        INSERT INTO pr_draft_preparation
          (pr_status_id, project_id, plan_uuid, batch_id, agent_ended_at, host_id)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(pr_status_id) DO NOTHING
      `);
      return input.prStatusIds.reduce(
        (count, prStatusId) =>
          count +
          insert.run(
            prStatusId,
            input.projectId,
            input.planUuid,
            input.batchId,
            input.agentEndedAt,
            input.hostId ?? null
          ).changes,
        0
      );
    })
    .immediate();
}

const SELECT_PREPARATION = `
  SELECT preparation.*, status.pr_url
  FROM pr_draft_preparation preparation
  JOIN pr_status status ON status.id = preparation.pr_status_id
`;

export function getPrDraftPreparation(
  db: Database,
  prStatusId: number
): PrDraftPreparationRow | null {
  return db
    .prepare(`${SELECT_PREPARATION} WHERE preparation.pr_status_id = ?`)
    .get(prStatusId) as PrDraftPreparationRow | null;
}

/** All preparations that are not `ended`, the oldest request first. */
export function listActivePrDraftPreparations(db: Database): PrDraftPreparationRow[] {
  return db
    .prepare(
      `${SELECT_PREPARATION} WHERE preparation.state != 'ended'
       ORDER BY preparation.agent_ended_at, preparation.pr_status_id`
    )
    .all() as PrDraftPreparationRow[];
}

export function listPrDraftPreparationsByBatch(
  db: Database,
  batchId: string
): PrDraftPreparationRow[] {
  return db
    .prepare(
      `${SELECT_PREPARATION} WHERE preparation.batch_id = ? ORDER BY preparation.pr_status_id`
    )
    .all(batchId) as PrDraftPreparationRow[];
}

/** The preparations of all projects, also the `ended` ones. */
export function listAllPrDraftPreparations(db: Database): PrDraftPreparationRow[] {
  return db
    .prepare(`${SELECT_PREPARATION} ORDER BY preparation.agent_ended_at, preparation.pr_status_id`)
    .all() as PrDraftPreparationRow[];
}

/**
 * Copy the ready and merge times that tim got from GitHub to the preparations that do not have
 * them, also when the preparation ended. The first times stay. An open PR that is ready without a
 * known time gets `now`.
 */
export function recordPrDraftPreparationTimes(db: Database, now: Date): void {
  db.prepare(
    `
      UPDATE pr_draft_preparation
      SET ready_at = times.ready_at, merged_at = times.merged_at, updated_at = ${SQL_NOW_ISO_UTC}
      FROM (
        SELECT
          preparation.pr_status_id,
          COALESCE(
            preparation.ready_at,
            CASE WHEN status.draft = 0 THEN status.ready_at END,
            CASE WHEN status.draft = 0 AND status.state = 'open' THEN ? END
          ) AS ready_at,
          COALESCE(preparation.merged_at, status.merged_at) AS merged_at
        FROM pr_draft_preparation preparation
        JOIN pr_status status ON status.id = preparation.pr_status_id
      ) times
      WHERE times.pr_status_id = pr_draft_preparation.pr_status_id
        AND (times.ready_at IS NOT pr_draft_preparation.ready_at
          OR times.merged_at IS NOT pr_draft_preparation.merged_at)
    `
  ).run(now.toISOString());
}

export type PrDraftPreparationPatch = Partial<
  Pick<
    PrDraftPreparationRow,
    | 'state'
    | 'error'
    | 'review_attempts'
    | 'fix_started_at'
    | 'proof_started_at'
    | 'prepared_at'
    | 'step_host_id'
    | 'launch_request_id'
    | 'step_confirmed_at'
    | 'wait_reason'
  >
>;

/** Update the given columns of a preparation. */
export function updatePrDraftPreparation(
  db: Database,
  prStatusId: number,
  patch: PrDraftPreparationPatch
): void {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  const fields = [...entries.map(([column]) => `${column} = ?`), `updated_at = ${SQL_NOW_ISO_UTC}`];
  db.prepare(`UPDATE pr_draft_preparation SET ${fields.join(', ')} WHERE pr_status_id = ?`).run(
    ...entries.map(([, value]) => value),
    prStatusId
  );
}
