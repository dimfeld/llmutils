import type { Database } from 'bun:sqlite';
import { canonicalizePrUrl } from '../../common/github/identifiers.js';
import { queueResult } from '../results/pending.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

export const REVIEW_STATUSES = ['pending', 'in_progress', 'complete', 'error'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
/** `manual` reviews hold comments from the PR diff tab. The review lists do not include them. */
export type ReviewKind = 'generated' | 'manual';
export const REVIEW_SEVERITIES = ['critical', 'major', 'minor', 'info', 'note'] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
export const REVIEW_ISSUE_SIDES = ['LEFT', 'RIGHT'] as const;
export type ReviewIssueSide = (typeof REVIEW_ISSUE_SIDES)[number];
export const REVIEW_CATEGORIES = [
  'security',
  'performance',
  'bug',
  'style',
  'compliance',
  'testing',
  'other',
] as const;
export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];
export const REVIEW_ISSUE_SOURCES = ['claude-code', 'codex-cli', 'combined'] as const;
export type ReviewIssueSource = (typeof REVIEW_ISSUE_SOURCES)[number];
/** Kind of a review-guide annotation (stored on `note` severity issues). */
export const REVIEW_ANNOTATION_KINDS = [
  'why',
  'behavior-change',
  'verify',
  'question',
  'note',
] as const;
export type ReviewAnnotationKind = (typeof REVIEW_ANNOTATION_KINDS)[number];
export type PrReviewSubmissionEvent = 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';

export interface ReviewRow {
  id: number;
  /** The same on the server and on the remote host that made the review. */
  uuid: string;
  project_id: number;
  pr_status_id: number | null;
  pr_url: string | null;
  branch: string | null;
  base_branch: string | null;
  reviewed_sha: string | null;
  review_guide: string | null;
  status: ReviewStatus;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  plan_uuid: string | null;
  kind?: ReviewKind;
}

export interface ReviewIssueRow {
  id: number;
  review_id: number;
  severity: ReviewSeverity;
  category: ReviewCategory;
  content: string;
  file: string | null;
  line: string | null;
  start_line: string | null;
  suggestion: string | null;
  source: ReviewIssueSource | null;
  side: ReviewIssueSide | null;
  /** Annotation kind for `note` issues extracted from a review guide; null otherwise. */
  annotationKind?: ReviewAnnotationKind | null;
  submittedInPrReviewId: number | null;
  resolved: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface PrReviewSubmissionRow {
  id: number;
  reviewId: number;
  githubReviewId: number | null;
  githubReviewUrl: string | null;
  event: PrReviewSubmissionEvent;
  body: string | null;
  commitSha: string | null;
  submittedBy: string | null;
  submittedAt: string;
  errorMessage: string | null;
}

export interface CreateReviewInput {
  /** Only for a review of a remote host. The default is a new UUID. */
  uuid?: string;
  projectId: number;
  prStatusId?: number | null;
  prUrl?: string | null;
  branch?: string | null;
  planUuid?: string | null;
  baseBranch?: string | null;
  reviewedSha?: string | null;
  reviewGuide?: string | null;
  status?: ReviewStatus;
  errorMessage?: string | null;
  /** Only for a review of a remote host. The default is the current time. */
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateReviewInput {
  status?: ReviewStatus;
  branch?: string | null;
  baseBranch?: string | null;
  reviewedSha?: string | null;
  reviewGuide?: string | null;
  errorMessage?: string | null;
  /** Only for a review of a remote host. The default is the current time. */
  updatedAt?: string;
}

export interface InsertReviewIssueInput {
  severity: ReviewSeverity;
  category: ReviewCategory;
  content: string;
  file?: string | null;
  line?: string | null;
  startLine?: string | null;
  suggestion?: string | null;
  source?: ReviewIssueSource | null;
  side?: ReviewIssueSide | null;
  submittedInPrReviewId?: number | null;
  resolved?: boolean;
  annotationKind?: ReviewAnnotationKind | null;
}

export interface InsertReviewIssuesInput {
  reviewId: number;
  issues: InsertReviewIssueInput[];
}

export interface UpdateReviewIssueInput {
  severity?: ReviewSeverity;
  category?: ReviewCategory;
  content?: string;
  file?: string | null;
  line?: string | null;
  startLine?: string | null;
  suggestion?: string | null;
  source?: ReviewIssueSource | null;
  side?: ReviewIssueSide | null;
  submittedInPrReviewId?: number | null;
  resolved?: boolean;
  annotationKind?: ReviewAnnotationKind | null;
}

export interface CreatePrReviewSubmissionInput {
  reviewId: number;
  githubReviewId?: number | null;
  githubReviewUrl?: string | null;
  event: PrReviewSubmissionEvent;
  body?: string | null;
  commitSha?: string | null;
  submittedBy?: string | null;
  errorMessage?: string | null;
}

interface ReviewIssueDbRow {
  id: number;
  review_id: number;
  severity: ReviewSeverity;
  category: ReviewCategory;
  content: string;
  file: string | null;
  line: string | null;
  start_line: string | null;
  suggestion: string | null;
  source: ReviewIssueSource | null;
  side: ReviewIssueSide | null;
  submitted_in_pr_review_id: number | null;
  annotation_kind?: string | null;
  resolved: 0 | 1;
  created_at: string;
  updated_at: string;
}

interface PrReviewSubmissionDbRow {
  id: number;
  review_id: number;
  github_review_id: number | null;
  github_review_url: string | null;
  event: PrReviewSubmissionEvent;
  body: string | null;
  commit_sha: string | null;
  submitted_by: string | null;
  submitted_at: string;
  error_message: string | null;
}

function assertValidReviewIssueSide(
  side: ReviewIssueSide | null | undefined,
  context: 'insertReviewIssues' | 'updateReviewIssue'
): void {
  if (side == null) {
    return;
  }
  if (side === 'LEFT' || side === 'RIGHT') {
    return;
  }
  throw new Error(`Invalid review_issue.side value in ${context}: ${side as string}`);
}

function assertValidAnnotationKind(
  kind: ReviewAnnotationKind | null | undefined,
  context: 'insertReviewIssues' | 'updateReviewIssue'
): void {
  if (kind == null || REVIEW_ANNOTATION_KINDS.includes(kind)) {
    return;
  }
  throw new Error(`Invalid review_issue.annotation_kind value in ${context}: ${kind as string}`);
}

function getReviewIdForSubmission(db: Database, submissionId: number): number {
  const submission = db
    .prepare('SELECT review_id FROM pr_review_submission WHERE id = ?')
    .get(submissionId) as { review_id: number } | null;
  if (!submission) {
    throw new Error(`PR review submission ${submissionId} does not exist`);
  }
  return submission.review_id;
}

function parseAnnotationKind(value: string | null | undefined): ReviewAnnotationKind | null {
  if (value == null) {
    return null;
  }
  if (!REVIEW_ANNOTATION_KINDS.includes(value as ReviewAnnotationKind)) {
    throw new Error(`Unexpected review_issue.annotation_kind value: ${value}`);
  }
  return value as ReviewAnnotationKind;
}

function rowToReviewIssue(row: ReviewIssueDbRow): ReviewIssueRow {
  if (row.side != null && row.side !== 'LEFT' && row.side !== 'RIGHT') {
    throw new Error(`Unexpected review_issue.side value: ${row.side as string}`);
  }

  return {
    id: row.id,
    review_id: row.review_id,
    severity: row.severity,
    category: row.category,
    content: row.content,
    file: row.file,
    line: row.line,
    start_line: row.start_line,
    suggestion: row.suggestion,
    source: row.source,
    side: row.side,
    annotationKind: parseAnnotationKind(row.annotation_kind),
    submittedInPrReviewId: row.submitted_in_pr_review_id ?? null,
    resolved: row.resolved,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToPrReviewSubmission(row: PrReviewSubmissionDbRow): PrReviewSubmissionRow {
  return {
    id: row.id,
    reviewId: row.review_id,
    githubReviewId: row.github_review_id,
    githubReviewUrl: row.github_review_url,
    event: row.event,
    body: row.body,
    commitSha: row.commit_sha,
    submittedBy: row.submitted_by,
    submittedAt: row.submitted_at,
    errorMessage: row.error_message,
  };
}

/** On a remote host, this and `updateReview()` also queue the review for the server. */
export function createReview(db: Database, input: CreateReviewInput): ReviewRow {
  const createInTransaction = db.transaction((nextInput: CreateReviewInput): ReviewRow => {
    if (nextInput.prUrl != null && nextInput.prUrl.trim() === '') {
      throw new Error('Invalid pull request identifier: PR URL cannot be empty');
    }
    const canonicalPrUrl = nextInput.prUrl == null ? null : canonicalizePrUrl(nextInput.prUrl);
    const result = db
      .prepare(
        `
          INSERT INTO review (
            uuid,
            project_id,
            pr_status_id,
            pr_url,
            branch,
            base_branch,
            reviewed_sha,
            review_guide,
            status,
            error_message,
            plan_uuid,
            created_at,
            updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            COALESCE(?, ${SQL_NOW_ISO_UTC}), COALESCE(?, ${SQL_NOW_ISO_UTC})
          )
        `
      )
      .run(
        nextInput.uuid ?? crypto.randomUUID(),
        nextInput.projectId,
        nextInput.prStatusId ?? null,
        canonicalPrUrl,
        nextInput.branch ?? null,
        nextInput.baseBranch ?? null,
        nextInput.reviewedSha ?? null,
        nextInput.reviewGuide ?? null,
        nextInput.status ?? 'pending',
        nextInput.errorMessage ?? null,
        nextInput.planUuid ?? null,
        nextInput.createdAt ?? null,
        nextInput.updatedAt ?? null
      );

    const review = db
      .prepare('SELECT * FROM review WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as ReviewRow | null;

    if (!review) {
      throw new Error(`Failed to create review for ${nextInput.prUrl ?? nextInput.planUuid}`);
    }

    queueResult(db, 'review', review.uuid);
    return review;
  });

  return createInTransaction.immediate(input);
}

export function updateReview(
  db: Database,
  reviewId: number,
  input: UpdateReviewInput
): ReviewRow | null {
  const updateInTransaction = db.transaction(
    (nextReviewId: number, nextInput: UpdateReviewInput): ReviewRow | null => {
      const fields: string[] = [];
      const values: Array<string | number | null> = [];

      if (nextInput.status !== undefined) {
        fields.push('status = ?');
        values.push(nextInput.status);
      }
      if ('branch' in nextInput) {
        fields.push('branch = ?');
        values.push(nextInput.branch ?? null);
      }
      if ('baseBranch' in nextInput) {
        fields.push('base_branch = ?');
        values.push(nextInput.baseBranch ?? null);
      }
      if ('reviewedSha' in nextInput) {
        fields.push('reviewed_sha = ?');
        values.push(nextInput.reviewedSha ?? null);
      }
      if ('reviewGuide' in nextInput) {
        fields.push('review_guide = ?');
        values.push(nextInput.reviewGuide ?? null);
      }
      if ('errorMessage' in nextInput) {
        fields.push('error_message = ?');
        values.push(nextInput.errorMessage ?? null);
      }

      if (fields.length === 0) {
        return (
          (db.prepare('SELECT * FROM review WHERE id = ?').get(nextReviewId) as ReviewRow | null) ??
          null
        );
      }

      fields.push(`updated_at = COALESCE(?, ${SQL_NOW_ISO_UTC})`);
      values.push(nextInput.updatedAt ?? null);
      db.prepare(`UPDATE review SET ${fields.join(', ')} WHERE id = ?`).run(
        ...values,
        nextReviewId
      );

      const review = getReviewById(db, nextReviewId);
      // A manual review is only on the server.
      if (review && review.kind !== 'manual') queueResult(db, 'review', review.uuid);
      return review;
    }
  );

  return updateInTransaction.immediate(reviewId, input);
}

export function getLatestReviewByPrUrl(
  db: Database,
  prUrl: string,
  options?: { projectId?: number; status?: string }
): ReviewRow | null {
  const canonicalUrl = canonicalizePrUrl(prUrl);
  const conditions = ["kind = 'generated'", 'pr_url = ?'];
  const params: (string | number)[] = [canonicalUrl];

  if (options?.projectId !== undefined) {
    conditions.push('project_id = ?');
    params.push(options.projectId);
  }

  if (options?.status !== undefined) {
    conditions.push('status = ?');
    params.push(options.status);
  }

  const whereClause = conditions.join(' AND ');
  return (
    (db
      .prepare(
        `
          SELECT *
          FROM review
          WHERE ${whereClause}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(...params) as ReviewRow | null) ?? null
  );
}

export function getLatestReviewGuideByPrUrl(
  db: Database,
  prUrl: string,
  options?: { projectId?: number }
): ReviewRow | null {
  const canonicalUrl = canonicalizePrUrl(prUrl);
  const conditions = ['pr_url = ?', 'review_guide IS NOT NULL', "TRIM(review_guide) != ''"];
  const params: (string | number)[] = [canonicalUrl];

  if (options?.projectId !== undefined) {
    conditions.push('project_id = ?');
    params.push(options.projectId);
  }

  return (
    (db
      .prepare(
        `
          SELECT *
          FROM review
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(...params) as ReviewRow | null) ?? null
  );
}

export function getLatestReviewByPlanUuid(
  db: Database,
  planUuid: string,
  options?: { projectId?: number; status?: string }
): ReviewRow | null {
  const conditions = ["kind = 'generated'", 'plan_uuid = ?'];
  const params: (string | number)[] = [planUuid];

  if (options?.projectId !== undefined) {
    conditions.push('project_id = ?');
    params.push(options.projectId);
  }

  if (options?.status !== undefined) {
    conditions.push('status = ?');
    params.push(options.status);
  }

  return (
    (db
      .prepare(
        `
          SELECT *
          FROM review
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(...params) as ReviewRow | null) ?? null
  );
}

export function getLatestReviewGuideByPlanUuid(
  db: Database,
  planUuid: string,
  options?: { projectId?: number }
): ReviewRow | null {
  const conditions = ['plan_uuid = ?', 'review_guide IS NOT NULL', "TRIM(review_guide) != ''"];
  const params: (string | number)[] = [planUuid];

  if (options?.projectId !== undefined) {
    conditions.push('project_id = ?');
    params.push(options.projectId);
  }

  return (
    (db
      .prepare(
        `
          SELECT *
          FROM review
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(...params) as ReviewRow | null) ?? null
  );
}

export interface ManualReviewInput {
  projectId: number;
  prStatusId: number;
  prUrl: string;
  branch: string | null;
  baseBranch: string | null;
  reviewedSha: string;
}

/** Get the manual review of a PR at one head commit, and create it when there is none. */
export function getOrCreateManualReview(db: Database, input: ManualReviewInput): ReviewRow {
  const prUrl = canonicalizePrUrl(input.prUrl);
  db.prepare(
    `
      INSERT INTO review (
        uuid, kind, project_id, pr_status_id, pr_url, branch, base_branch, reviewed_sha, status,
        created_at, updated_at
      ) VALUES (?, 'manual', ?, ?, ?, ?, ?, ?, 'complete', ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
      ON CONFLICT DO NOTHING
    `
  ).run(
    crypto.randomUUID(),
    input.projectId,
    input.prStatusId,
    prUrl,
    input.branch,
    input.baseBranch,
    input.reviewedSha
  );
  return db
    .prepare("SELECT * FROM review WHERE kind = 'manual' AND pr_url = ? AND reviewed_sha = ?")
    .get(prUrl, input.reviewedSha) as ReviewRow;
}

/** Manual reviews of a PR, newest first. */
export function getManualReviews(db: Database, prUrl: string): ReviewRow[] {
  return db
    .prepare("SELECT * FROM review WHERE kind = 'manual' AND pr_url = ? ORDER BY id DESC")
    .all(canonicalizePrUrl(prUrl)) as ReviewRow[];
}

export function getReviewById(db: Database, reviewId: number): ReviewRow | null {
  return (
    (db.prepare('SELECT * FROM review WHERE id = ?').get(reviewId) as ReviewRow | null) ?? null
  );
}

export function getReviewByUuid(db: Database, uuid: string): ReviewRow | null {
  return (db.prepare('SELECT * FROM review WHERE uuid = ?').get(uuid) as ReviewRow | null) ?? null;
}

export function insertReviewIssues(db: Database, input: InsertReviewIssuesInput): ReviewIssueRow[] {
  const insertInTransaction = db.transaction(
    (nextInput: InsertReviewIssuesInput): ReviewIssueRow[] => {
      if (nextInput.issues.length === 0) {
        return [];
      }

      const insertIssue = db.prepare(
        `
          INSERT INTO review_issue (
            review_id,
            severity,
            category,
            content,
            file,
            line,
            start_line,
            suggestion,
            source,
            side,
            submitted_in_pr_review_id,
            resolved,
            annotation_kind,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
        `
      );
      const selectIssueById = db.prepare('SELECT * FROM review_issue WHERE id = ?');

      // SQLite cannot add a CHECK constraint to an existing column with ALTER TABLE ADD COLUMN.
      // Enforce valid side values in write paths until a table rebuild migration is warranted.
      const submissionReviewIdCache = new Map<number, number>();
      const insertedRows: ReviewIssueRow[] = [];

      for (const issue of nextInput.issues) {
        assertValidReviewIssueSide(issue.side, 'insertReviewIssues');
        assertValidAnnotationKind(issue.annotationKind, 'insertReviewIssues');

        const submissionId = issue.submittedInPrReviewId ?? null;
        if (submissionId != null) {
          const submissionReviewId =
            submissionReviewIdCache.get(submissionId) ?? getReviewIdForSubmission(db, submissionId);
          submissionReviewIdCache.set(submissionId, submissionReviewId);
          if (submissionReviewId !== nextInput.reviewId) {
            throw new Error(
              `Issue for review ${nextInput.reviewId} cannot reference submission ${submissionId} from review ${submissionReviewId}`
            );
          }
        }

        const result = insertIssue.run(
          nextInput.reviewId,
          issue.severity,
          issue.category,
          issue.content,
          issue.file ?? null,
          issue.line ?? null,
          issue.startLine ?? null,
          issue.suggestion ?? null,
          issue.source ?? null,
          issue.side ?? null,
          submissionId,
          issue.resolved ? 1 : 0,
          issue.annotationKind ?? null
        );

        const insertedRow = selectIssueById.get(
          Number(result.lastInsertRowid)
        ) as ReviewIssueDbRow | null;
        if (!insertedRow) {
          throw new Error(
            `Failed to fetch inserted review_issue row ${Number(result.lastInsertRowid)}`
          );
        }

        insertedRows.push(rowToReviewIssue(insertedRow));
      }

      return insertedRows;
    }
  );

  return insertInTransaction.immediate(input);
}

export function getReviewIssueById(db: Database, issueId: number): ReviewIssueRow | null {
  const row = db
    .prepare(
      `
        SELECT *
        FROM review_issue
        WHERE id = ?
      `
    )
    .get(issueId) as ReviewIssueDbRow | undefined;

  return row ? rowToReviewIssue(row) : null;
}

export function getReviewIssues(db: Database, reviewId: number): ReviewIssueRow[] {
  const rows = db
    .prepare(
      `
        SELECT *
        FROM review_issue
        WHERE review_id = ?
        ORDER BY id
      `
    )
    .all(reviewId) as ReviewIssueDbRow[];

  return rows.map(rowToReviewIssue);
}

export function updateReviewIssue(
  db: Database,
  issueId: number,
  input: UpdateReviewIssueInput
): ReviewIssueRow | null {
  const updateInTransaction = db.transaction(
    (nextIssueId: number, nextInput: UpdateReviewIssueInput): ReviewIssueRow | null => {
      const fields: string[] = [];
      const values: Array<string | number | null> = [];

      if (nextInput.severity !== undefined) {
        fields.push('severity = ?');
        values.push(nextInput.severity);
      }
      if (nextInput.category !== undefined) {
        fields.push('category = ?');
        values.push(nextInput.category);
      }
      if (nextInput.content !== undefined) {
        fields.push('content = ?');
        values.push(nextInput.content);
      }
      if ('file' in nextInput) {
        fields.push('file = ?');
        values.push(nextInput.file ?? null);
      }
      if ('line' in nextInput) {
        fields.push('line = ?');
        values.push(nextInput.line ?? null);
      }
      if ('startLine' in nextInput) {
        fields.push('start_line = ?');
        values.push(nextInput.startLine ?? null);
      }
      if ('suggestion' in nextInput) {
        fields.push('suggestion = ?');
        values.push(nextInput.suggestion ?? null);
      }
      if ('source' in nextInput) {
        fields.push('source = ?');
        values.push(nextInput.source ?? null);
      }
      if ('annotationKind' in nextInput) {
        assertValidAnnotationKind(nextInput.annotationKind, 'updateReviewIssue');
        fields.push('annotation_kind = ?');
        values.push(nextInput.annotationKind ?? null);
      }
      if ('side' in nextInput) {
        assertValidReviewIssueSide(nextInput.side, 'updateReviewIssue');
        fields.push('side = ?');
        values.push(nextInput.side ?? null);
      }
      if ('submittedInPrReviewId' in nextInput) {
        const existingIssue = db
          .prepare('SELECT review_id FROM review_issue WHERE id = ?')
          .get(nextIssueId) as { review_id: number } | null;
        if (!existingIssue) {
          return null;
        }

        const submissionId = nextInput.submittedInPrReviewId ?? null;
        if (submissionId != null) {
          const submissionReviewId = getReviewIdForSubmission(db, submissionId);
          if (submissionReviewId !== existingIssue.review_id) {
            throw new Error(
              `Issue ${nextIssueId} does not belong to review of submission ${submissionId}`
            );
          }
        }

        fields.push('submitted_in_pr_review_id = ?');
        values.push(submissionId);
      }
      if ('resolved' in nextInput) {
        fields.push('resolved = ?');
        values.push(nextInput.resolved ? 1 : 0);
      }

      if (fields.length === 0) {
        const row = db
          .prepare('SELECT * FROM review_issue WHERE id = ?')
          .get(nextIssueId) as ReviewIssueDbRow | null;
        return row ? rowToReviewIssue(row) : null;
      }

      fields.push(`updated_at = ${SQL_NOW_ISO_UTC}`);
      db.prepare(`UPDATE review_issue SET ${fields.join(', ')} WHERE id = ?`).run(
        ...values,
        nextIssueId
      );

      const row = db
        .prepare('SELECT * FROM review_issue WHERE id = ?')
        .get(nextIssueId) as ReviewIssueDbRow | null;
      return row ? rowToReviewIssue(row) : null;
    }
  );

  return updateInTransaction.immediate(issueId, input);
}

export function createPrReviewSubmission(
  db: Database,
  input: CreatePrReviewSubmissionInput
): PrReviewSubmissionRow {
  const createInTransaction = db.transaction(
    (nextInput: CreatePrReviewSubmissionInput): PrReviewSubmissionRow => {
      const result = db
        .prepare(
          `
            INSERT INTO pr_review_submission (
              review_id,
              github_review_id,
              github_review_url,
              event,
              body,
              commit_sha,
              submitted_by,
              submitted_at,
              error_message
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ${SQL_NOW_ISO_UTC}, ?)
          `
        )
        .run(
          nextInput.reviewId,
          nextInput.githubReviewId ?? null,
          nextInput.githubReviewUrl ?? null,
          nextInput.event,
          nextInput.body ?? null,
          nextInput.commitSha ?? null,
          nextInput.submittedBy ?? null,
          nextInput.errorMessage ?? null
        );

      const row = db
        .prepare('SELECT * FROM pr_review_submission WHERE id = ?')
        .get(Number(result.lastInsertRowid)) as PrReviewSubmissionDbRow | null;

      if (!row) {
        throw new Error(`Failed to create PR review submission for review ${nextInput.reviewId}`);
      }

      return rowToPrReviewSubmission(row);
    }
  );

  return createInTransaction.immediate(input);
}

export function getPrReviewSubmissionsForReview(
  db: Database,
  reviewId: number
): PrReviewSubmissionRow[] {
  const rows = db
    .prepare(
      `
        SELECT *
        FROM pr_review_submission
        WHERE review_id = ?
        ORDER BY submitted_at DESC, id DESC
      `
    )
    .all(reviewId) as PrReviewSubmissionDbRow[];

  return rows.map(rowToPrReviewSubmission);
}

export function markIssuesSubmitted(db: Database, issueIds: number[], submissionId: number): void {
  const markInTransaction = db.transaction(
    (nextIssueIds: number[], nextSubmissionId: number): void => {
      if (nextIssueIds.length === 0) {
        return;
      }

      const submissionReviewId = getReviewIdForSubmission(db, nextSubmissionId);
      const placeholders = nextIssueIds.map(() => '?').join(', ');
      const matchingIssueRows = db
        .prepare(
          `
            SELECT id, submitted_in_pr_review_id
            FROM review_issue
            WHERE id IN (${placeholders}) AND review_id = ?
          `
        )
        .all(...nextIssueIds, submissionReviewId) as Array<{
        id: number;
        submitted_in_pr_review_id: number | null;
      }>;
      const matchingById = new Map(matchingIssueRows.map((row) => [row.id, row]));
      const invalidIssueId = nextIssueIds.find((issueId) => !matchingById.has(issueId));
      if (invalidIssueId !== undefined) {
        throw new Error(
          `Issue ${invalidIssueId} does not belong to review of submission ${nextSubmissionId}`
        );
      }

      const alreadyClaimedId = nextIssueIds.find(
        (issueId) => matchingById.get(issueId)?.submitted_in_pr_review_id != null
      );
      if (alreadyClaimedId !== undefined) {
        throw new Error(
          `Issue ${alreadyClaimedId} was already submitted in a previous review; cannot restamp`
        );
      }

      db.prepare(
        `
          UPDATE review_issue
          SET submitted_in_pr_review_id = ?, updated_at = ${SQL_NOW_ISO_UTC}
          WHERE id IN (${placeholders}) AND submitted_in_pr_review_id IS NULL
        `
      ).run(nextSubmissionId, ...nextIssueIds);
    }
  );

  markInTransaction.immediate(issueIds, submissionId);
}

export interface ReviewWithIssueCounts extends ReviewRow {
  issue_count: number;
  unresolved_count: number;
}

export interface ReviewGuideSummary extends ReviewWithIssueCounts {
  plan_id: number | null;
  plan_title: string | null;
  pr_number: number | null;
  pr_title: string | null;
}

const REVIEW_GUIDE_SUMMARY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function getReviewsByPrUrl(
  db: Database,
  prUrl: string,
  options: { linkedPlanUuids?: string[] } = {}
): ReviewWithIssueCounts[] {
  const canonicalUrl = canonicalizePrUrl(prUrl);
  const linkedPlanUuids = [...new Set(options.linkedPlanUuids ?? [])];
  const linkedPlanPlaceholders = linkedPlanUuids.map(() => '?').join(', ');
  const whereClause =
    linkedPlanUuids.length > 0
      ? `(r.pr_url = ? OR (r.pr_url IS NULL AND r.plan_uuid IN (${linkedPlanPlaceholders})))`
      : 'r.pr_url = ?';

  return db
    .prepare(
      `
        SELECT r.*,
          COUNT(CASE WHEN ri.severity <> 'note' THEN ri.id END) as issue_count,
          COALESCE(SUM(CASE WHEN ri.severity <> 'note' AND ri.resolved = 0 THEN 1 ELSE 0 END), 0) as unresolved_count
        FROM review r
        LEFT JOIN review_issue ri ON ri.review_id = r.id
        WHERE r.kind = 'generated' AND ${whereClause}
        GROUP BY r.id
        ORDER BY r.created_at DESC, r.id DESC
      `
    )
    .all(canonicalUrl, ...linkedPlanUuids) as ReviewWithIssueCounts[];
}

export function getReviewsByPlanUuid(
  db: Database,
  planUuid: string,
  options: { linkedPrUrls?: string[] } = {}
): ReviewWithIssueCounts[] {
  const linkedPrUrls = [...new Set(options.linkedPrUrls ?? [])].map(canonicalizePrUrl);
  const linkedPrPlaceholders = linkedPrUrls.map(() => '?').join(', ');
  const whereClause =
    linkedPrUrls.length > 0
      ? `(r.plan_uuid = ? OR (r.plan_uuid IS NULL AND r.pr_url IN (${linkedPrPlaceholders})))`
      : 'r.plan_uuid = ?';

  return db
    .prepare(
      `
        SELECT r.*,
          COUNT(CASE WHEN ri.severity <> 'note' THEN ri.id END) as issue_count,
          COALESCE(SUM(CASE WHEN ri.severity <> 'note' AND ri.resolved = 0 THEN 1 ELSE 0 END), 0) as unresolved_count
        FROM review r
        LEFT JOIN review_issue ri ON ri.review_id = r.id
        WHERE r.kind = 'generated' AND ${whereClause}
        GROUP BY r.id
        ORDER BY r.created_at DESC, r.id DESC
      `
    )
    .all(planUuid, ...linkedPrUrls) as ReviewWithIssueCounts[];
}

export function listLatestReviewGuideSummaries(
  db: Database,
  options: { projectId?: number | 'all'; limit?: number } = {}
): ReviewGuideSummary[] {
  const generatedAfter = new Date(Date.now() - REVIEW_GUIDE_SUMMARY_WINDOW_MS).toISOString();
  const conditions = [
    'r.review_guide IS NOT NULL',
    "TRIM(r.review_guide) != ''",
    'r.created_at >= ?',
  ];
  const params: Array<number | string> = [generatedAfter];

  if (options.projectId !== undefined && options.projectId !== 'all') {
    conditions.push('r.project_id = ?');
    params.push(options.projectId);
  }

  params.push(options.limit ?? 100);

  return db
    .prepare(
      `
        WITH ranked_reviews AS (
          SELECT
            r.*,
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE('plan:' || r.plan_uuid, 'pr:' || r.pr_url)
              ORDER BY r.created_at DESC, r.id DESC
            ) AS target_rank
          FROM review r
          WHERE ${conditions.join(' AND ')}
            AND (r.plan_uuid IS NOT NULL OR r.pr_url IS NOT NULL)
        )
        SELECT
          r.*,
          p.plan_id AS plan_id,
          p.title AS plan_title,
          ps.pr_number AS pr_number,
          ps.title AS pr_title,
          COUNT(CASE WHEN ri.severity <> 'note' THEN ri.id END) AS issue_count,
          COALESCE(SUM(CASE WHEN ri.severity <> 'note' AND ri.resolved = 0 THEN 1 ELSE 0 END), 0) AS unresolved_count
        FROM ranked_reviews r
        LEFT JOIN plan p ON p.uuid = r.plan_uuid
        LEFT JOIN pr_status ps ON ps.pr_url = r.pr_url
        LEFT JOIN review_issue ri ON ri.review_id = r.id
        WHERE r.target_rank = 1
        GROUP BY r.id
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ?
      `
    )
    .all(...params) as ReviewGuideSummary[];
}

export function getReviewsForProject(
  db: Database,
  projectId: number,
  options?: { latestPerPr?: boolean }
): ReviewRow[] {
  if (options?.latestPerPr) {
    return db
      .prepare(
        `
          SELECT r.*
          FROM review r
          WHERE r.project_id = ?
            AND r.kind = 'generated'
            AND (
              (
                r.pr_url IS NOT NULL
                AND r.id = (
                  SELECT r2.id FROM review r2
                  WHERE r2.pr_url = r.pr_url AND r2.project_id = r.project_id
                    AND r2.kind = 'generated'
                  ORDER BY r2.created_at DESC, r2.id DESC
                  LIMIT 1
                )
              )
              OR (
                r.pr_url IS NULL
                AND r.plan_uuid IS NOT NULL
                AND r.id = (
                  SELECT r2.id FROM review r2
                  WHERE r2.plan_uuid = r.plan_uuid
                    AND r2.pr_url IS NULL
                    AND r2.project_id = r.project_id
                  ORDER BY r2.created_at DESC, r2.id DESC
                  LIMIT 1
                )
              )
            )
          ORDER BY r.created_at DESC, r.id DESC
        `
      )
      .all(projectId) as ReviewRow[];
  }

  return db
    .prepare(
      `
        SELECT *
        FROM review
        WHERE project_id = ? AND kind = 'generated'
        ORDER BY created_at DESC, id DESC
      `
    )
    .all(projectId) as ReviewRow[];
}
