// Reads a review guide of this machine as a result record for the tim server.

import type { Database } from 'bun:sqlite';

import { getProjectById } from '../db/project.js';
import { getReviewByUuid, getReviewIssues, type ReviewRow } from '../db/review.js';
import { getReviewFiles } from '../db/review_file.js';
import type { ReviewResultRecord } from '../plan_server/api_schema.js';

/** The server refuses a request of more than 128 MB. */
export const MAX_REVIEW_BYTES = 100 * 1024 * 1024;

/** Null when the review does not exist, for example because a refresh deleted its plan. */
export function readReviewRecord(db: Database, uuid: string): ReviewResultRecord | null {
  return db.transaction((): ReviewResultRecord | null => {
    const review = getReviewByUuid(db, uuid);
    // A manual review is only on the server.
    if (!review || review.kind === 'manual') return null;
    return {
      kind: 'review',
      uuid,
      projectUuid: getProjectById(db, review.project_id)!.uuid,
      planUuid: review.plan_uuid,
      prUrl: review.pr_url,
      branch: review.branch,
      baseBranch: review.base_branch,
      reviewedSha: review.reviewed_sha,
      status: review.status,
      errorMessage: review.error_message,
      createdAt: review.created_at,
      updatedAt: review.updated_at,
      content: readContent(db, review),
    };
  })();
}

/**
 * The issues and the files are saved before the end of the review, so they are complete only when
 * the review ended. A review can end with issues and without a guide text, when only the guide failed.
 */
function readContent(db: Database, review: ReviewRow): ReviewResultRecord['content'] {
  if (review.status !== 'complete' && review.status !== 'error') return null;
  const issues = getReviewIssues(db, review.id);
  if (review.review_guide === null && issues.length === 0) return null;
  return {
    reviewGuide: review.review_guide,
    issues: issues.map((issue) => ({
      severity: issue.severity,
      category: issue.category,
      content: issue.content,
      file: issue.file,
      line: issue.line,
      startLine: issue.start_line,
      suggestion: issue.suggestion,
      source: issue.source,
      side: issue.side,
      annotationKind: issue.annotationKind ?? null,
      resolved: issue.resolved === 1,
    })),
    files: getReviewFiles(db, review.id),
  };
}

/**
 * Returns the record without the file contents when its JSON has more than `maxBytes`. The patches
 * stay. Returns the same object when the record is small enough.
 */
export function limitReviewRecord(
  record: ReviewResultRecord,
  maxBytes: number = MAX_REVIEW_BYTES
): ReviewResultRecord {
  if (!record.content || Buffer.byteLength(JSON.stringify(record), 'utf8') <= maxBytes) {
    return record;
  }
  const files = record.content.files.map((file) => ({
    ...file,
    oldContent: null,
    newContent: null,
  }));
  return { ...record, content: { ...record.content, files } };
}
