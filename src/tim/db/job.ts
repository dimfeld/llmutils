import type { Database } from 'bun:sqlite';
import type { HeadlessSessionInfo } from '../../logging/headless_protocol.js';
import { canonicalizePrUrl } from '../../common/github/identifiers.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Lifecycle status of a recorded job.
 *
 * - `running`: the session was started but has not finished yet (or the
 *   process exited without recording an outcome).
 * - `completed`: the session callback returned successfully.
 * - `failed`: the session callback threw.
 */
export type JobStatus = 'running' | 'completed' | 'failed';

/**
 * A row in the `job` table. Each row records one non-tunneled session that was
 * started — generating a review guide, generating proof, running an agent, etc.
 */
export interface JobRow {
  id: number;
  project_id: number | null;
  job_type: string;
  plan_id: number | null;
  plan_uuid: string | null;
  plan_title: string | null;
  pr_url: string | null;
  pr_number: number | null;
  workspace_path: string | null;
  git_remote: string | null;
  status: JobStatus;
  started_at: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
  build_sha: string | null;
  build_time: string | null;
  binary_path: string | null;
  /** The process that runs the job. Null for jobs recorded before this column existed. */
  pid: number | null;
}

export interface RecordJobStartInput {
  projectId?: number | null;
  jobType: string;
  planId?: number | null;
  planUuid?: string | null;
  planTitle?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  workspacePath?: string | null;
  gitRemote?: string | null;
  buildSha?: string | null;
  buildTime?: string | null;
  binaryPath?: string | null;
  pid?: number | null;
}

/**
 * Inserts a `running` job row and returns its id. Callers should later call
 * {@link markJobFinished} to record the outcome.
 */
export function recordJobStart(db: Database, input: RecordJobStartInput): number {
  const canonicalPrUrl =
    input.prUrl == null || input.prUrl.trim() === '' ? null : canonicalizePrUrl(input.prUrl);

  const result = db
    .prepare(
      `
        INSERT INTO job (
          project_id,
          job_type,
          plan_id,
          plan_uuid,
          plan_title,
          pr_url,
          pr_number,
          workspace_path,
          git_remote,
          build_sha,
          build_time,
          binary_path,
          pid,
          status,
          started_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
      `
    )
    .run(
      input.projectId ?? null,
      input.jobType,
      input.planId ?? null,
      input.planUuid ?? null,
      input.planTitle ?? null,
      canonicalPrUrl,
      input.prNumber ?? null,
      input.workspacePath ?? null,
      input.gitRemote ?? null,
      input.buildSha ?? null,
      input.buildTime ?? null,
      input.binaryPath ?? null,
      input.pid ?? null
    );

  return Number(result.lastInsertRowid);
}

/**
 * Records the terminal status for a job and stamps `finished_at`. No-op if the
 * job no longer exists.
 */
export function markJobFinished(
  db: Database,
  jobId: number,
  status: Exclude<JobStatus, 'running'>
): void {
  db.prepare(
    `
      UPDATE job
      SET status = ?, finished_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  ).run(status, jobId);
}

/**
 * A running job without a pid is from a tim version that did not record the pid. Such a job
 * is marked as failed after this long, because its process cannot be checked.
 */
export const LEGACY_RUNNING_JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ReconcileDeadJobsOptions {
  isProcessAlive: (pid: number) => boolean;
  now?: Date;
}

/**
 * Mark `running` jobs as `failed` when their process is gone. The process records the outcome
 * itself, but it cannot do that when it crashes or is killed. A job without a pid is marked
 * as failed when it is older than {@link LEGACY_RUNNING_JOB_MAX_AGE_MS}.
 *
 * Returns the jobs that this call changed, with their new status.
 */
export function reconcileDeadJobs(db: Database, options: ReconcileDeadJobsOptions): JobRow[] {
  const now = options.now ?? new Date();
  const legacyBefore = new Date(now.getTime() - LEGACY_RUNNING_JOB_MAX_AGE_MS).toISOString();
  const running = db
    .prepare(`SELECT id, pid, started_at FROM job WHERE status = 'running'`)
    .all() as Array<Pick<JobRow, 'id' | 'pid' | 'started_at'>>;

  const deadIds = running
    .filter((job) =>
      job.pid === null ? job.started_at < legacyBefore : !options.isProcessAlive(job.pid)
    )
    .map((job) => job.id);
  if (deadIds.length === 0) {
    return [];
  }

  // The status check keeps an outcome that the process recorded after the SELECT.
  const markFailed = db.prepare(
    `
      UPDATE job
      SET status = 'failed', finished_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ? AND status = 'running'
    `
  );
  const changed: JobRow[] = [];
  db.transaction(() => {
    for (const id of deadIds) {
      if (markFailed.run(id).changes > 0) {
        const job = getJobById(db, id);
        if (job) {
          changed.push(job);
        }
      }
    }
  }).immediate();
  return changed;
}

/**
 * Applies target metadata discovered after a headless job starts. Review and PR
 * commands often resolve their exact plan/PR only after the session is already
 * live, but the Activity page reads from the persisted job row.
 */
export function updateJobFromSessionInfo(
  db: Database,
  jobId: number,
  patch: Partial<HeadlessSessionInfo>
): void {
  const fields: string[] = [];
  const values: Array<number | string | null> = [];
  const hasLinkedPrUrl = patch.linkedPrUrl != null && patch.linkedPrUrl.trim() !== '';

  if (patch.planId !== undefined || (!hasLinkedPrUrl && patch.linkedPlanId !== undefined)) {
    fields.push('plan_id = COALESCE(?, plan_id)');
    values.push(patch.planId ?? patch.linkedPlanId ?? null);
  }
  if (patch.planUuid !== undefined || (!hasLinkedPrUrl && patch.linkedPlanUuid !== undefined)) {
    fields.push('plan_uuid = COALESCE(?, plan_uuid)');
    values.push(patch.planUuid ?? patch.linkedPlanUuid ?? null);
  }
  if (patch.planTitle !== undefined || (!hasLinkedPrUrl && patch.linkedPlanTitle !== undefined)) {
    fields.push('plan_title = COALESCE(?, plan_title)');
    values.push(patch.planTitle ?? patch.linkedPlanTitle ?? null);
  }
  if (patch.linkedPrUrl !== undefined) {
    fields.push('pr_url = COALESCE(?, pr_url)');
    values.push(hasLinkedPrUrl ? canonicalizePrUrl(patch.linkedPrUrl!) : null);
  }
  if (patch.linkedPrNumber !== undefined) {
    fields.push('pr_number = COALESCE(?, pr_number)');
    values.push(patch.linkedPrNumber ?? null);
  }
  if (patch.workspacePath !== undefined) {
    fields.push('workspace_path = COALESCE(?, workspace_path)');
    values.push(patch.workspacePath ?? null);
  }
  if (patch.gitRemote !== undefined) {
    fields.push('git_remote = COALESCE(?, git_remote)');
    values.push(patch.gitRemote ?? null);
  }

  if (fields.length === 0) {
    return;
  }

  db.prepare(
    `
      UPDATE job
      SET ${fields.join(', ')}, updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  ).run(...values, jobId);
}

/**
 * Returns recent jobs, most recent first, enriched with the target plan's
 * numeric id/title and any linked PR number/title so the activity view can
 * render labels and build output links without extra round-trips.
 */
export function listRecentJobs(
  db: Database,
  options: { projectId?: number | 'all'; limit?: number } = {}
): JobRow[] {
  const conditions: string[] = [];
  const params: Array<number | string> = [];

  if (options.projectId !== undefined && options.projectId !== 'all') {
    conditions.push('j.project_id = ?');
    params.push(options.projectId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(options.limit ?? 100);

  return db
    .prepare(
      `
        SELECT
          j.id,
          j.project_id,
          j.job_type,
          COALESCE(j.plan_id, p.plan_id) AS plan_id,
          j.plan_uuid,
          COALESCE(j.plan_title, p.title) AS plan_title,
          j.pr_url,
          COALESCE(j.pr_number, ps.pr_number) AS pr_number,
          j.workspace_path,
          j.git_remote,
          j.build_sha,
          j.build_time,
          j.binary_path,
          j.pid,
          j.status,
          j.started_at,
          j.finished_at,
          j.created_at,
          j.updated_at
        FROM job j
        LEFT JOIN plan p ON p.uuid = j.plan_uuid
        LEFT JOIN pr_status ps ON ps.pr_url = j.pr_url
        ${whereClause}
        ORDER BY j.created_at DESC, j.id DESC
        LIMIT ?
      `
    )
    .all(...params) as JobRow[];
}

export function getJobById(db: Database, jobId: number): JobRow | null {
  return (db.prepare('SELECT * FROM job WHERE id = ?').get(jobId) as JobRow | undefined) ?? null;
}

/** Jobs for the given PR URLs that started at or after `sinceIso`, most recent first. */
export function listJobsForPrUrls(
  db: Database,
  prUrls: readonly string[],
  sinceIso: string,
  limit: number
): JobRow[] {
  if (prUrls.length === 0) {
    return [];
  }
  const placeholders = prUrls.map(() => '?').join(', ');
  return db
    .prepare(
      `
        SELECT * FROM job
        WHERE pr_url IN (${placeholders})
          AND started_at >= ?
        ORDER BY started_at DESC, id DESC
        LIMIT ?
      `
    )
    .all(...prUrls, sinceIso, limit) as JobRow[];
}

/** The jobs of one type for a plan that started at or after `sinceIso`, newest first. */
export function listJobsForPlan(
  db: Database,
  planUuid: string,
  jobType: string,
  sinceIso: string
): JobRow[] {
  return db
    .prepare(
      `
        SELECT * FROM job
        WHERE plan_uuid = ? AND job_type = ? AND started_at >= ?
        ORDER BY started_at DESC, id DESC
        LIMIT 100
      `
    )
    .all(planUuid, jobType, sinceIso) as JobRow[];
}

/** The jobs of the given types that are recorded as running for one of the PRs, oldest first. */
export function listRunningJobsForPrUrls(
  db: Database,
  prUrls: readonly string[],
  jobTypes: readonly string[]
): JobRow[] {
  const placeholders = (values: readonly string[]): string => values.map(() => '?').join(', ');
  return db
    .prepare(
      `
        SELECT * FROM job
        WHERE status = 'running'
          AND pr_url IN (${placeholders(prUrls)})
          AND job_type IN (${placeholders(jobTypes)})
        ORDER BY id
      `
    )
    .all(...prUrls, ...jobTypes) as JobRow[];
}

/** The number of jobs of one type for each PR URL that started in the time range. */
export function countJobsByPrUrl(
  db: Database,
  prUrls: readonly string[],
  jobType: string,
  range: { since: Date; until?: Date | null }
): Map<string, number> {
  const until = range.until?.toISOString() ?? null;
  const counts = new Map<string, number>();
  for (const job of listJobsForPrUrls(db, prUrls, range.since.toISOString(), -1)) {
    if (job.pr_url && job.job_type === jobType && (until === null || job.started_at < until)) {
      counts.set(job.pr_url, (counts.get(job.pr_url) ?? 0) + 1);
    }
  }
  return counts;
}
