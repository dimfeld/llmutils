import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { createHash } from 'node:crypto';

import {
  normalizeAuthors,
  type CorrectFinding,
  type FindingOrigin,
  type FindingSource,
} from '../correct/findings.js';
import type { FindingSeverity } from '../correct/comment_parsers.js';
import type { FindingOutcome, FindingOutcomeSource, FindingReply } from '../correct/outcome.js';
import { upsertInboxItem, type UpsertInboxItemInput } from './inbox_item.js';
import { recordProjectEvent } from './project_event.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Durable state for `tim correct`. All of it is local-only (no sync), like the triage bot tables.
 *
 * - `correct_run`: one row for each analysis run, with its stored report.
 * - `correct_finding`: a copy of each collected finding. It stays after the PR cache cleanup, and
 *   it holds the result of the label step.
 * - `correct_class`: groups of findings with the same root mistake, and the user's decisions.
 * - `correct_class_finding`: the class of a finding. A finding is in at most one class.
 */

export type CorrectRunStatus = 'running' | 'completed' | 'failed' | 'interrupted';

export interface CorrectRunRow {
  id: number;
  project_id: number;
  status: CorrectRunStatus;
  /** Why the run started, such as `manual` or `interval`. */
  reason: string | null;
  pid: number | null;
  started_at: string;
  heartbeat_at: string;
  finished_at: string | null;
  /** Start of the time range of the findings. */
  since: string;
  /** End of the time range, or null when the range has no end. */
  until: string | null;
  summary: string | null;
  /** The report as Markdown. */
  report: string | null;
  /** The report as JSON, for other tools. */
  report_data: string | null;
  error: string | null;
}

// ---------------------------------------------------------------------------
// Runs

export interface StartCorrectRunInput {
  projectId: number;
  reason: string;
  since: Date;
  until?: Date | null;
}

/** Create a run. Returns null when the project already has a running run. */
export function startCorrectRun(db: Database, input: StartCorrectRunInput): number | null {
  return db
    .transaction((): number | null => {
      if (getActiveCorrectRun(db, input.projectId)) {
        return null;
      }
      const result = db
        .prepare(
          `INSERT INTO correct_run (project_id, status, reason, since, until)
           VALUES (?, 'running', ?, ?, ?)`
        )
        .run(
          input.projectId,
          input.reason,
          input.since.toISOString(),
          input.until?.toISOString() ?? null
        );
      return Number(result.lastInsertRowid);
    })
    .immediate();
}

export function getCorrectRun(db: Database, runId: number): CorrectRunRow | null {
  return db.prepare('SELECT * FROM correct_run WHERE id = ?').get(runId) as CorrectRunRow | null;
}

export function getActiveCorrectRun(db: Database, projectId: number): CorrectRunRow | null {
  return db
    .prepare(`SELECT * FROM correct_run WHERE project_id = ? AND status = 'running'`)
    .get(projectId) as CorrectRunRow | null;
}

export function getLatestCorrectRun(db: Database, projectId: number): CorrectRunRow | null {
  return db
    .prepare('SELECT * FROM correct_run WHERE project_id = ? ORDER BY id DESC LIMIT 1')
    .get(projectId) as CorrectRunRow | null;
}

export function listRunningCorrectRuns(db: Database): CorrectRunRow[] {
  return db
    .prepare(`SELECT * FROM correct_run WHERE status = 'running' ORDER BY id`)
    .all() as CorrectRunRow[];
}

/**
 * The start time of the last completed run that has no end date and a range of about `days` or
 * more. A shorter run does not count, because it can skip older findings.
 */
export function getLastFullCorrectRunStartedAt(
  db: Database,
  projectId: number,
  days: number
): string | null {
  const row = db
    .prepare(
      `SELECT MAX(started_at) AS started_at FROM correct_run
       WHERE project_id = ? AND status = 'completed' AND until IS NULL
         AND julianday(started_at) - julianday(since) > ? - 1`
    )
    .get(projectId, days) as { started_at: string | null };
  return row.started_at;
}

/** The latest completed run that has a report. */
export function getLatestCorrectReportRun(db: Database, projectId: number): CorrectRunRow | null {
  return db
    .prepare(
      `SELECT * FROM correct_run
       WHERE project_id = ? AND status = 'completed' AND report IS NOT NULL
       ORDER BY id DESC LIMIT 1`
    )
    .get(projectId) as CorrectRunRow | null;
}

/** Show that the run is active. The process of the run also stores its ID. */
export function heartbeatCorrectRun(db: Database, runId: number, pid?: number): void {
  db.prepare(
    `UPDATE correct_run SET heartbeat_at = ${SQL_NOW_ISO_UTC}, pid = COALESCE(?, pid)
     WHERE id = ? AND status = 'running'`
  ).run(pid ?? null, runId);
}

export interface FinishCorrectRunOptions {
  summary?: string | null;
  report?: string | null;
  reportData?: unknown;
  error?: string | null;
}

/** Record the end of a run. Returns false when the run had already finished. */
export function finishCorrectRun(
  db: Database,
  runId: number,
  status: Exclude<CorrectRunStatus, 'running'>,
  options: FinishCorrectRunOptions = {}
): boolean {
  const result = db
    .prepare(
      `
        UPDATE correct_run
        SET status = ?,
            finished_at = ${SQL_NOW_ISO_UTC},
            summary = ?,
            report = ?,
            report_data = ?,
            error = ?
        WHERE id = ? AND status = 'running'
      `
    )
    .run(
      status,
      options.summary ?? null,
      options.report ?? null,
      options.reportData === undefined ? null : JSON.stringify(options.reportData),
      options.error ?? null,
      runId
    );
  return result.changes > 0;
}

export interface CompleteCorrectRunInput {
  summary: string;
  report: string;
  reportData: unknown;
  /** The classes in the report, with the kind that the report gave them. */
  classes: ReadonlyArray<{ classId: number; kind: CorrectClassKind }>;
  /** Tells the user about the report. It is stored only together with the report. */
  inboxItem?: UpsertInboxItemInput;
  /** The new proposals of the run. */
  proposalCount?: number;
}

/** The report events of a run that tells the user about its report. */
function recordCorrectReportEvents(
  db: Database,
  runId: number,
  item: UpsertInboxItemInput,
  proposalCount: number
): void {
  const projectId = item.projectId!;
  const href = `/projects/${projectId}/corrections`;
  const common = {
    projectId,
    objectKey: `correct:${runId}`,
    subject: item.prTitle ?? 'Repeated review mistakes',
    link: href,
    workHref: href,
    workLabel: 'Open corrections',
  } as const;
  recordProjectEvent(db, {
    ...common,
    eventKey: `correct:${runId}:report`,
    category: 'correctReports',
    status: item.summary ?? 'A new report is available',
  });
  if (proposalCount > 0) {
    recordProjectEvent(db, {
      ...common,
      eventKey: `correct:${runId}:proposals`,
      category: 'proposals',
      status: `${proposalCount} new ${proposalCount === 1 ? 'proposal waits' : 'proposals wait'} for a decision`,
    });
  }
}

/**
 * Store the report of a run, and record on each class that it was reported, in one transaction.
 * Returns false, and changes nothing, when the run had already ended.
 */
export function completeCorrectRun(
  db: Database,
  runId: number,
  input: CompleteCorrectRunInput
): boolean {
  return db
    .transaction((): boolean => {
      if (!finishCorrectRun(db, runId, 'completed', input)) {
        return false;
      }
      // The user can decide on a class while the run is active. The decision keeps its kind.
      const update = db.prepare(
        `
          UPDATE correct_class
          SET kind = CASE WHEN state = 'proposed' THEN ? ELSE kind END,
              first_run_id = COALESCE(first_run_id, ?),
              updated_at = ${SQL_NOW_ISO_UTC}
          WHERE id = ?
        `
      );
      for (const { classId, kind } of input.classes) {
        update.run(kind, runId, classId);
      }
      if (input.inboxItem) {
        upsertInboxItem(db, input.inboxItem);
        recordCorrectReportEvents(db, runId, input.inboxItem, input.proposalCount ?? 0);
      }
      return true;
    })
    .immediate();
}

// ---------------------------------------------------------------------------
// Findings

export interface StoredCorrectFinding extends CorrectFinding {
  id: number;
  projectId: number;
  contentHash: string;
  /** The general mistake, from the label step. */
  label: string | null;
  /** False when the comment is not about a mistake. Null until the label step handles the finding. */
  isFinding: boolean | null;
}

interface CorrectFindingRow {
  id: number;
  project_id: number;
  finding_key: string;
  source: FindingSource;
  merged_keys: string;
  occurrence_key: string;
  pr_url: string | null;
  pr_number: number | null;
  pr_author: string | null;
  base_branch: string | null;
  head_branch: string | null;
  plan_uuid: string | null;
  url: string | null;
  path: string | null;
  line: string | null;
  reviewer: string;
  origin: FindingOrigin;
  origin_locked: number;
  severity: FindingSeverity | null;
  category: string | null;
  text: string;
  diff_hunk: string | null;
  replies: string;
  reviewed_sha: string | null;
  fix_sha: string | null;
  outcome: FindingOutcome;
  outcome_reason: string | null;
  outcome_source: FindingOutcomeSource;
  outcome_locked: number;
  content_hash: string;
  label: string | null;
  is_finding: number | null;
  created_at: string;
}

function rowToFinding(row: CorrectFindingRow): StoredCorrectFinding {
  return {
    id: row.id,
    projectId: row.project_id,
    key: row.finding_key,
    source: row.source,
    mergedKeys: JSON.parse(row.merged_keys) as string[],
    occurrenceKey: row.occurrence_key,
    prUrl: row.pr_url,
    prNumber: row.pr_number,
    prAuthor: row.pr_author,
    baseBranch: row.base_branch,
    headBranch: row.head_branch,
    planUuid: row.plan_uuid,
    url: row.url,
    path: row.path,
    line: row.line,
    reviewer: row.reviewer,
    origin: row.origin,
    originLocked: row.origin_locked === 1,
    severity: row.severity,
    category: row.category,
    text: row.text,
    diffHunk: row.diff_hunk,
    replies: JSON.parse(row.replies) as FindingReply[],
    reviewedSha: row.reviewed_sha,
    fixSha: row.fix_sha,
    outcome: row.outcome,
    outcomeReason: row.outcome_reason,
    outcomeSource: row.outcome_source,
    outcomeLocked: row.outcome_locked === 1,
    contentHash: row.content_hash,
    label: row.label,
    isFinding: row.is_finding === null ? null : row.is_finding === 1,
    createdAt: row.created_at,
  };
}

/**
 * The hash of everything that the label step sees or that its result depends on: the comment,
 * the replies, and the rule results. A field that the label prompt uses must be in this hash.
 */
export function correctFindingContentHash(finding: CorrectFinding): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        finding.text,
        finding.path,
        finding.diffHunk,
        finding.reviewer,
        finding.severity,
        finding.category,
        finding.replies.map((reply) => [reply.author, reply.body]),
        finding.origin,
        finding.originLocked,
        finding.outcome,
        finding.outcomeReason,
        finding.outcomeSource,
        finding.outcomeLocked,
      ])
    )
    .digest('hex');
}

/** Columns that do not affect the label. They are updated each time. */
function locationColumns(finding: CorrectFinding): Record<string, SQLQueryBindings> {
  return {
    finding_key: finding.key,
    source: finding.source,
    merged_keys: JSON.stringify(finding.mergedKeys),
    occurrence_key: finding.occurrenceKey,
    pr_url: finding.prUrl,
    pr_number: finding.prNumber,
    pr_author: finding.prAuthor,
    base_branch: finding.baseBranch,
    head_branch: finding.headBranch,
    plan_uuid: finding.planUuid,
    url: finding.url,
    line: finding.line,
    reviewed_sha: finding.reviewedSha,
    fix_sha: finding.fixSha,
  };
}

/** Columns that the content hash covers, and the label results that a new hash clears. */
function contentColumns(
  finding: CorrectFinding,
  contentHash: string
): Record<string, SQLQueryBindings> {
  return {
    path: finding.path,
    reviewer: finding.reviewer,
    origin: finding.origin,
    origin_locked: finding.originLocked ? 1 : 0,
    severity: finding.severity,
    category: finding.category,
    text: finding.text,
    diff_hunk: finding.diffHunk,
    replies: JSON.stringify(finding.replies),
    outcome: finding.outcome,
    outcome_reason: finding.outcomeReason,
    outcome_source: finding.outcomeSource,
    outcome_locked: finding.outcomeLocked ? 1 : 0,
    content_hash: contentHash,
    label: null,
    is_finding: null,
  };
}

export interface UpsertCorrectFindingsResult {
  added: number;
  /** Findings with new content. Their label and the model results are cleared. */
  changed: number;
  unchanged: number;
}

/**
 * Store the result of `collectFindings()`. A finding with equal content keeps its label and the
 * outcome and origin that the model set.
 *
 * A defect can move between sources: a plan entry can become a PR thread, and the thread can
 * disappear from the cache while its review issue stays. `mergedKeys` connects these, so that the
 * defect keeps one row. The row keeps the earliest creation time.
 */
export function upsertCorrectFindings(
  db: Database,
  projectId: number,
  findings: readonly CorrectFinding[]
): UpsertCorrectFindingsResult {
  return db
    .transaction((): UpsertCorrectFindingsResult => {
      const result: UpsertCorrectFindingsResult = { added: 0, changed: 0, unchanged: 0 };
      const stored = db
        .prepare(
          'SELECT id, finding_key, merged_keys, content_hash FROM correct_finding WHERE project_id = ?'
        )
        .all(projectId) as Array<
        Pick<CorrectFindingRow, 'id' | 'finding_key' | 'merged_keys' | 'content_hash'>
      >;
      const byKey = new Map(stored.map((row) => [row.finding_key, row]));
      const collectedKeys = new Set(findings.map((finding) => finding.key));
      const storedElsewhere = new Set(
        stored
          .filter((row) => !collectedKeys.has(row.finding_key))
          .flatMap((row) => JSON.parse(row.merged_keys) as string[])
      );

      for (const finding of findings) {
        if (storedElsewhere.has(finding.key)) {
          // A more complete copy is stored, from a thread that is no longer in the cache.
          result.unchanged++;
          continue;
        }

        // Several findings can have the same merged key, so each stored row is used only once. A
        // row whose own key was collected belongs to that finding.
        const mergedKeys = finding.mergedKeys.filter((key) => !collectedKeys.has(key));
        const [existing, ...superseded] = [finding.key, ...mergedKeys].flatMap((key) => {
          const row = byKey.get(key);
          byKey.delete(key);
          return row ?? [];
        });
        for (const row of superseded) {
          db.prepare('DELETE FROM correct_finding WHERE id = ?').run(row.id);
        }

        const contentHash = correctFindingContentHash(finding);
        if (!existing) {
          insertFinding(db, projectId, finding, contentHash);
          result.added++;
          continue;
        }
        const isEqual = existing.content_hash === contentHash;
        updateFinding(db, existing.id, finding.createdAt, {
          ...locationColumns(finding),
          ...(isEqual ? {} : contentColumns(finding, contentHash)),
        });
        result[isEqual ? 'unchanged' : 'changed']++;
      }
      return result;
    })
    .immediate();
}

function insertFinding(
  db: Database,
  projectId: number,
  finding: CorrectFinding,
  contentHash: string
): void {
  const columns = {
    project_id: projectId,
    ...locationColumns(finding),
    ...contentColumns(finding, contentHash),
    created_at: finding.createdAt,
  };
  const names = Object.keys(columns);
  db.query(
    `INSERT INTO correct_finding (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`
  ).run(...Object.values(columns));
}

function updateFinding(
  db: Database,
  findingId: number,
  createdAt: string,
  columns: Record<string, SQLQueryBindings>
): void {
  const assignments = Object.keys(columns).map((name) => `${name} = ?`);
  db.query(
    `
      UPDATE correct_finding
      SET ${assignments.join(', ')},
          created_at = MIN(created_at, ?),
          updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  ).run(...Object.values(columns), createdAt, findingId);
}

export interface CorrectFindingFilter {
  /** Include findings that were created at or after this time. */
  since?: Date;
  /** Exclude findings that were created at or after this time. */
  until?: Date | null;
  /** PR authors, as for `collectFindings()`. The default includes every author. */
  authors?: readonly string[];
}

/** The stored findings of a project, oldest first. */
export function listCorrectFindings(
  db: Database,
  projectId: number,
  filter: CorrectFindingFilter = {}
): StoredCorrectFinding[] {
  const authors = filter.authors ? normalizeAuthors(filter.authors) : null;
  const rows = db
    .prepare(
      `
        SELECT * FROM correct_finding
        WHERE project_id = $projectId
          AND ($since IS NULL OR created_at >= $since)
          AND ($until IS NULL OR created_at < $until)
          AND ($authors IS NULL
            OR lower(pr_author) IN (SELECT value FROM json_each($authors))
            OR (pr_author IS NULL AND plan_uuid IS NOT NULL))
        ORDER BY created_at, id
      `
    )
    .all({
      $projectId: projectId,
      $since: filter.since?.toISOString() ?? null,
      $until: filter.until?.toISOString() ?? null,
      $authors: authors ? JSON.stringify([...authors]) : null,
    }) as CorrectFindingRow[];
  return rows.map(rowToFinding);
}

export interface CorrectFindingLabelInput {
  findingId: number;
  /** The hash of the content that the model saw. A finding that changed since then is not labeled. */
  contentHash: string;
  label: string | null;
  isFinding: boolean;
  /** Ignored when a rule gave a firm outcome. */
  outcome?: { value: FindingOutcome; reason: string | null };
  /** Ignored when a rule gave a firm origin. */
  origin?: FindingOrigin;
}

/** Store the result of the label step. Returns false when the finding changed or is gone. */
export function setCorrectFindingLabel(db: Database, input: CorrectFindingLabelInput): boolean {
  const result = db
    .prepare(
      `
        UPDATE correct_finding
        SET label = $label,
            is_finding = $isFinding,
            origin = CASE WHEN origin_locked = 1 THEN origin ELSE COALESCE($origin, origin) END,
            outcome = CASE WHEN $outcome IS NULL OR outcome_locked = 1
              THEN outcome ELSE $outcome END,
            outcome_reason = CASE WHEN $outcome IS NULL OR outcome_locked = 1
              THEN outcome_reason ELSE COALESCE($outcomeReason, outcome_reason) END,
            outcome_source = CASE WHEN $outcome IS NULL OR outcome_locked = 1
              THEN outcome_source ELSE 'model' END,
            updated_at = ${SQL_NOW_ISO_UTC}
        WHERE id = $id AND content_hash = $contentHash
      `
    )
    .run({
      $id: input.findingId,
      $contentHash: input.contentHash,
      $label: input.label,
      $isFinding: input.isFinding ? 1 : 0,
      $origin: input.origin ?? null,
      $outcome: input.outcome?.value ?? null,
      $outcomeReason: input.outcome?.reason ?? null,
    });
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Classes

export type CorrectClassKind = 'mistake' | 'review-rule' | 'needs-decision';
/** The ways to prevent a mistake, strongest first. */
export const PREVENTION_LEVELS = ['architecture', 'types', 'lint', 'test', 'docs'] as const;
export type PreventionLevel = (typeof PREVENTION_LEVELS)[number];
export type CorrectClassState = 'proposed' | 'accepted' | 'rejected' | 'completed';

export interface CorrectClassRow {
  id: number;
  project_id: number;
  kind: CorrectClassKind;
  title: string;
  description: string | null;
  state: CorrectClassState;
  /** 1 when the user never wants to see the class again. */
  permanent: number;
  user_context: string | null;
  prevention_level: PreventionLevel | null;
  /** The proposal as JSON. See `StoredProposal`. */
  proposal: string | null;
  plan_uuid: string | null;
  /** The UUID of a plan that an accept started to create. Null when no accept is incomplete. */
  reserved_plan_uuid: string | null;
  decision_reason: string | null;
  decided_at: string | null;
  completed_at: string | null;
  /** The first run that reported the class. Null until a report has it. */
  first_run_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface CorrectClassMember {
  findingId: number;
  classId: number;
  /** The finding that first reported this same defect, on another PR of the stack. */
  repeatOfFindingId: number | null;
}

export function listCorrectClasses(db: Database, projectId: number): CorrectClassRow[] {
  return db
    .prepare('SELECT * FROM correct_class WHERE project_id = ? ORDER BY id')
    .all(projectId) as CorrectClassRow[];
}

export function listCorrectClassMembers(db: Database, projectId: number): CorrectClassMember[] {
  return db
    .prepare(
      `
        SELECT cf.finding_id AS findingId, cf.class_id AS classId,
               cf.repeat_of_finding_id AS repeatOfFindingId
        FROM correct_class_finding cf
        JOIN correct_class c ON c.id = cf.class_id
        WHERE c.project_id = ?
        ORDER BY cf.finding_id
      `
    )
    .all(projectId) as CorrectClassMember[];
}

/**
 * Store the proposal of a class. Returns false when the state of the class changed after the
 * proposal was started, because a decision belongs to the proposal that the user saw.
 */
export function setCorrectClassProposal(
  db: Database,
  classId: number,
  input: { state: CorrectClassState; level: PreventionLevel | null; proposal: unknown }
): boolean {
  const result = db
    .prepare(
      `
        UPDATE correct_class
        SET proposal = ?, prevention_level = ?, updated_at = ${SQL_NOW_ISO_UTC}
        WHERE id = ? AND state = ?
      `
    )
    .run(JSON.stringify(input.proposal), input.level, classId, input.state);
  return result.changes > 0;
}

/**
 * Get the UUID for the plan of a class, before the plan is written. The plan write can go through
 * the sync queue, so it cannot be in the transaction of the class. After a failure, the next call
 * returns the same UUID, so that the plan is not created twice. Returns null when the state changed.
 */
export function reserveCorrectClassPlan(
  db: Database,
  classId: number,
  state: CorrectClassState
): string | null {
  const row = db
    .prepare(
      `
        UPDATE correct_class SET reserved_plan_uuid = COALESCE(reserved_plan_uuid, ?)
        WHERE id = ? AND state = ?
        RETURNING reserved_plan_uuid AS uuid
      `
    )
    .get(crypto.randomUUID(), classId, state) as { uuid: string } | null;
  return row?.uuid ?? null;
}

export type CorrectClassUpdate = Partial<
  Pick<
    CorrectClassRow,
    | 'kind'
    | 'state'
    | 'permanent'
    | 'user_context'
    | 'plan_uuid'
    | 'reserved_plan_uuid'
    | 'decision_reason'
    | 'decided_at'
    | 'completed_at'
  >
>;

/** Change a class. Returns false, and changes nothing, when its state is not `state` now. */
export function updateCorrectClass(
  db: Database,
  classId: number,
  state: CorrectClassState,
  update: CorrectClassUpdate
): boolean {
  const assignments = Object.keys(update).map((name) => `${name} = ?`);
  const result = db
    .query(
      `
        UPDATE correct_class SET ${assignments.join(', ')}, updated_at = ${SQL_NOW_ISO_UTC}
        WHERE id = ? AND state = ?
      `
    )
    .run(...Object.values(update), classId, state);
  return result.changes > 0;
}

export interface CorrectGroupMember {
  findingId: number;
  repeatOfFindingId: number | null;
}

/** The findings to add to an existing class, or to a new class. */
export interface CorrectGroup {
  target: { classId: number } | { title: string; description: string | null };
  members: CorrectGroupMember[];
}

/**
 * Store the result of the cluster step in one transaction. A finding that is already in a class
 * stays there.
 */
export function saveCorrectGroups(
  db: Database,
  projectId: number,
  groups: readonly CorrectGroup[]
): void {
  db.transaction(() => {
    const insertClass = db.prepare(
      'INSERT INTO correct_class (project_id, title, description) VALUES (?, ?, ?)'
    );
    const insertMember = db.prepare(
      `
        INSERT INTO correct_class_finding (finding_id, class_id, repeat_of_finding_id)
        VALUES (?, ?, ?)
        ON CONFLICT(finding_id) DO NOTHING
      `
    );
    for (const { target, members } of groups) {
      const classId =
        'classId' in target
          ? target.classId
          : Number(insertClass.run(projectId, target.title, target.description).lastInsertRowid);
      for (const member of members) {
        insertMember.run(member.findingId, classId, member.repeatOfFindingId);
      }
    }
  }).immediate();
}
