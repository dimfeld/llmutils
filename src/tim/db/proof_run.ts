import type { Database } from 'bun:sqlite';

import type { ProofOverallResult } from '../proof/outcome.js';
import { storedProofResultSchema, type StoredProofResult } from '../proof/results_schema.js';

interface ProofRunRow {
  id: number;
  run_id: string;
  plan_uuid: string;
  project_id: number;
  overall: ProofOverallResult;
  result_json: string;
  run_error: string | null;
  checked_commit: string | null;
  base_commit: string | null;
  patch_files_json: string | null;
  created_at: string;
}

/** The stored result of one proof run. The newest run of a plan is the result of the plan. */
export interface ProofRun {
  id: number;
  runId: string;
  planUuid: string;
  projectId: number;
  overall: ProofOverallResult;
  result: StoredProofResult;
  runError: string | null;
  checkedCommit: string | null;
  /** The merge base of the checked commit and the base branch of the plan. */
  baseCommit: string | null;
  /** Map of file path to patch hash. */
  patchFiles: Record<string, string> | null;
  createdAt: string;
}

export interface InsertProofRunInput {
  runId: string;
  planUuid: string;
  projectId: number;
  overall: ProofOverallResult;
  result: StoredProofResult;
  checkedCommit: string | null;
  baseCommit: string | null;
  /** The patch identity between the base commit and the checked commit. */
  patchFiles?: Record<string, string> | null;
}

function toProofRun(row: ProofRunRow): ProofRun {
  return {
    id: row.id,
    runId: row.run_id,
    planUuid: row.plan_uuid,
    projectId: row.project_id,
    overall: row.overall,
    result: storedProofResultSchema.parse(JSON.parse(row.result_json)),
    runError: row.run_error,
    checkedCommit: row.checked_commit,
    baseCommit: row.base_commit,
    patchFiles: row.patch_files_json
      ? (JSON.parse(row.patch_files_json) as Record<string, string>)
      : null,
    createdAt: row.created_at,
  };
}

export function insertProofRun(db: Database, input: InsertProofRunInput): ProofRun {
  const row = db
    .prepare(
      `INSERT INTO proof_run
         (run_id, plan_uuid, project_id, overall, result_json, run_error, checked_commit, base_commit,
          patch_files_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      input.runId,
      input.planUuid,
      input.projectId,
      input.overall,
      JSON.stringify(input.result),
      input.result.runError ?? null,
      input.checkedCommit,
      input.baseCommit,
      input.patchFiles ? JSON.stringify(input.patchFiles) : null
    ) as ProofRunRow;
  return toProofRun(row);
}

/** Replaces the result of a run, for example to add a reason from a fix agent. */
export function updateProofRunResult(
  db: Database,
  run: Pick<ProofRun, 'id'>,
  overall: ProofOverallResult,
  result: StoredProofResult
): ProofRun {
  const row = db
    .prepare('UPDATE proof_run SET overall = ?, result_json = ? WHERE id = ? RETURNING *')
    .get(overall, JSON.stringify(result), run.id) as ProofRunRow | null;
  if (!row) {
    throw new Error(`Proof run ${run.id} does not exist`);
  }
  return toProofRun(row);
}

/** A stored run, or the error when its stored result is not readable. */
export type ProofRunReadResult =
  | { run: ProofRun }
  | { error: string; runId: string; createdAt: string };

function readRow(row: ProofRunRow): ProofRunReadResult {
  try {
    return { run: toProofRun(row) };
  } catch (err) {
    return { error: String(err), runId: row.run_id, createdAt: row.created_at };
  }
}

/** Like getLatestProofRun(), but a row with a broken result does not throw. */
export function readLatestProofRun(db: Database, planUuid: string): ProofRunReadResult | null {
  return readLatestProofRuns(db, [planUuid]).get(planUuid) ?? null;
}

/** The newest run of each plan, by plan UUID. Plans without a run are absent. */
export function readLatestProofRuns(
  db: Database,
  planUuids: readonly string[]
): Map<string, ProofRunReadResult> {
  const unique = [...new Set(planUuids)];
  const results = new Map<string, ProofRunReadResult>();
  if (unique.length === 0) {
    return results;
  }
  const rows = db
    .prepare(
      `SELECT * FROM proof_run
       WHERE plan_uuid IN (${unique.map(() => '?').join(', ')})
       ORDER BY created_at DESC, id DESC`
    )
    .all(...unique) as ProofRunRow[];
  for (const row of rows) {
    if (!results.has(row.plan_uuid)) {
      results.set(row.plan_uuid, readRow(row));
    }
  }
  return results;
}

export function getLatestProofRun(db: Database, planUuid: string): ProofRun | null {
  const row = db
    .prepare(
      'SELECT * FROM proof_run WHERE plan_uuid = ? ORDER BY created_at DESC, id DESC LIMIT 1'
    )
    .get(planUuid) as ProofRunRow | null;
  return row ? toProofRun(row) : null;
}

/** Returns the run of the same plan that came before `run`. */
export function getPreviousProofRun(
  db: Database,
  run: Pick<ProofRun, 'id' | 'planUuid' | 'createdAt'>
): ProofRun | null {
  const row = db
    .prepare(
      `SELECT * FROM proof_run
       WHERE plan_uuid = ? AND (created_at, id) < (?, ?)
       ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(run.planUuid, run.createdAt, run.id) as ProofRunRow | null;
  return row ? toProofRun(row) : null;
}
