import type { Database } from 'bun:sqlite';

export type ProofManualCheckKind = 'checked' | 'accepted';

interface ProofManualCheckRow {
  id: number;
  plan_uuid: string;
  project_id: number;
  scenario_id: string;
  check_title: string;
  kind: ProofManualCheckKind;
  note: string;
  run_id: string;
  scenario_checked_by_run_id: string | null;
  head_commit: string | null;
  base_commit: string | null;
  patch_files_json: string | null;
  created_at: string;
}

/**
 * A gap that the user checked by hand (`checked`), or a failure that the user accepted
 * (`accepted`). It applies only while the stored result and the code did not change. See
 * `src/tim/proof/manual_checks.ts`.
 */
export interface ProofManualCheck {
  id: number;
  planUuid: string;
  projectId: number;
  scenarioId: string;
  checkTitle: string;
  kind: ProofManualCheckKind;
  note: string;
  /** The proof run of the result that the user saw. */
  runId: string;
  /** The `checkedByRunId` of the scenario at that time. */
  scenarioCheckedByRunId: string | null;
  /** The code that the user checked: the head commit, its merge base, and the patch map. */
  headCommit: string | null;
  baseCommit: string | null;
  patchFiles: Record<string, string> | null;
  createdAt: string;
}

export type UpsertProofManualCheckInput = Omit<ProofManualCheck, 'id' | 'createdAt'>;
export type StoredProofManualCheckInput = Omit<ProofManualCheck, 'id' | 'projectId'>;

function toManualCheck(row: ProofManualCheckRow): ProofManualCheck {
  return {
    id: row.id,
    planUuid: row.plan_uuid,
    projectId: row.project_id,
    scenarioId: row.scenario_id,
    checkTitle: row.check_title,
    kind: row.kind,
    note: row.note,
    runId: row.run_id,
    scenarioCheckedByRunId: row.scenario_checked_by_run_id,
    headCommit: row.head_commit,
    baseCommit: row.base_commit,
    patchFiles: row.patch_files_json
      ? (JSON.parse(row.patch_files_json) as Record<string, string>)
      : null,
    createdAt: row.created_at,
  };
}

/** Adds a manual check, or replaces the earlier one for the same plan, scenario, and check. */
export function upsertProofManualCheck(
  db: Database,
  input: UpsertProofManualCheckInput
): ProofManualCheck {
  const row = db
    .prepare(
      `INSERT INTO proof_manual_check
         (plan_uuid, project_id, scenario_id, check_title, kind, note, run_id,
          scenario_checked_by_run_id, head_commit, base_commit, patch_files_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (plan_uuid, scenario_id, check_title) DO UPDATE SET
         project_id = excluded.project_id,
         kind = excluded.kind,
         note = excluded.note,
         run_id = excluded.run_id,
         scenario_checked_by_run_id = excluded.scenario_checked_by_run_id,
         head_commit = excluded.head_commit,
         base_commit = excluded.base_commit,
         patch_files_json = excluded.patch_files_json,
         created_at = excluded.created_at
       RETURNING *`
    )
    .get(
      input.planUuid,
      input.projectId,
      input.scenarioId,
      input.checkTitle,
      input.kind,
      input.note,
      input.runId,
      input.scenarioCheckedByRunId,
      input.headCommit,
      input.baseCommit,
      input.patchFiles ? JSON.stringify(input.patchFiles) : null
    ) as ProofManualCheckRow;
  return toManualCheck(row);
}

/** Returns true when a row was deleted. */
export function deleteProofManualCheck(
  db: Database,
  planUuid: string,
  scenarioId: string,
  checkTitle: string
): boolean {
  const result = db
    .prepare(
      'DELETE FROM proof_manual_check WHERE plan_uuid = ? AND scenario_id = ? AND check_title = ?'
    )
    .run(planUuid, scenarioId, checkTitle);
  return result.changes > 0;
}

export function listProofManualChecks(db: Database, planUuid: string): ProofManualCheck[] {
  const rows = db
    .prepare('SELECT * FROM proof_manual_check WHERE plan_uuid = ? ORDER BY created_at, id')
    .all(planUuid) as ProofManualCheckRow[];
  return rows.map(toManualCheck);
}

/** Replaces the local copy of the server's manual checks without queuing a result write. */
export function replaceProofManualChecks(
  db: Database,
  planUuid: string,
  projectId: number,
  checks: readonly StoredProofManualCheckInput[]
): void {
  db.prepare('DELETE FROM proof_manual_check WHERE plan_uuid = ?').run(planUuid);
  const insert = db.prepare(
    `INSERT INTO proof_manual_check
       (plan_uuid, project_id, scenario_id, check_title, kind, note, run_id,
        scenario_checked_by_run_id, head_commit, base_commit, patch_files_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const check of checks) {
    insert.run(
      planUuid,
      projectId,
      check.scenarioId,
      check.checkTitle,
      check.kind,
      check.note,
      check.runId,
      check.scenarioCheckedByRunId,
      check.headCommit,
      check.baseCommit,
      check.patchFiles ? JSON.stringify(check.patchFiles) : null,
      check.createdAt
    );
  }
}
