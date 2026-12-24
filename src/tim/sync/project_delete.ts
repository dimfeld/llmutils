import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { getProjectDisplayName } from '../../common/project_display.js';
import type { Project } from '../db/project.js';

export interface ProjectDeleteSummary {
  project: Project;
  plans: number;
  tasks: number;
  workspaces: number;
  permissions: number;
  reviews: number;
  /** `pr_status` rows that the delete removes: those that no other project references. */
  prStatuses: number;
  settings: number;
  scheduledTasks: number;
  jobs: number;
  /** tim inbox items and Boardflow inbox items. */
  inboxItems: number;
  proofRuns: number;
  correctionRuns: number;
  /**
   * Other per-project records: task runs, proposals, findings, triage and shepherd records, agent
   * conversations, and so on.
   */
  otherRecords: number;
  /** A delete removes only database records. Files on disk are always kept. */
  filesKept: true;
}

/**
 * Per-project tables that `otherRecords` counts. Each has a `project_id` column. `managed_machine`
 * and `managed_launch` are not here: a delete keeps their rows and only clears `project_id`.
 */
const OTHER_RECORD_TABLES = [
  'scheduled_task_run',
  'scheduled_task_proposal',
  'boardflow_inbox_thread',
  'boardflow_kb_run',
  'correct_finding',
  'correct_class',
  'proof_manual_check',
  'triage_bot_run',
  'triage_candidate',
  'triage_ignored_item',
  'triage_deferred_item',
  'shepherd_bot_project',
  'shepherd_bot_run',
  'shepherd_bot_trigger',
  'shepherd_bot_action',
  'github_app_project_installation',
  'pr_draft_preparation',
] as const;

export const PROJECT_DELETE_FILES_KEPT_NOTE =
  'Files on disk (checkouts, plan files, and project directories) are not removed.';

function countRows(db: Database, sql: string, ...params: SQLQueryBindings[]): number {
  const row = db.prepare(sql).get(...params) as { count: number } | null;
  return row?.count ?? 0;
}

function countProjectRows(db: Database, table: string, projectId: number): number {
  return countRows(db, `SELECT COUNT(*) AS count FROM ${table} WHERE project_id = ?`, projectId);
}

/** Agent conversations have no `project_id`. They belong to the agent identity of the project. */
function countAgentConversations(db: Database, projectId: number): number {
  return countRows(
    db,
    `
      SELECT COUNT(*) AS count
      FROM agent_conversation
      JOIN agent_identity ON agent_identity.id = agent_conversation.agent_id
      JOIN project ON project.uuid = agent_identity.project_uuid
      WHERE project.id = ?
    `,
    projectId
  );
}

/** IDs of the `pr_status` rows that the plans of the project link to. */
function getProjectPrStatusIds(db: Database, projectId: number): number[] {
  return (
    db
      .prepare(
        `
          SELECT DISTINCT plan_pr.pr_status_id
          FROM plan_pr
          JOIN plan ON plan.uuid = plan_pr.plan_uuid
          WHERE plan.project_id = ?
        `
      )
      .all(projectId) as Array<{ pr_status_id: number }>
  ).map((row) => row.pr_status_id);
}

/**
 * Counts the `pr_status` rows that a delete of the project removes: the ones that the project's
 * plans link to and that no plan or review of another project references. This is the same rule as
 * `deleteOrphanedPrStatuses`.
 */
function countPrStatusesToDelete(db: Database, projectId: number): number {
  return countRows(
    db,
    `
      SELECT COUNT(DISTINCT plan_pr.pr_status_id) AS count
      FROM plan_pr
      JOIN plan ON plan.uuid = plan_pr.plan_uuid
      WHERE plan.project_id = ?1
        AND NOT EXISTS (
          SELECT 1
          FROM plan_pr AS other_pr
          JOIN plan AS other_plan ON other_plan.uuid = other_pr.plan_uuid
          WHERE other_pr.pr_status_id = plan_pr.pr_status_id
            AND other_plan.project_id <> ?1
        )
        AND NOT EXISTS (
          SELECT 1
          FROM review
          WHERE review.pr_status_id = plan_pr.pr_status_id
            AND review.project_id <> ?1
        )
    `,
    projectId
  );
}

export function getProjectDeleteSummary(db: Database, project: Project): ProjectDeleteSummary {
  return {
    project,
    plans: countProjectRows(db, 'plan', project.id),
    tasks: countRows(
      db,
      `
        SELECT COUNT(*) AS count
        FROM plan_task
        JOIN plan ON plan.uuid = plan_task.plan_uuid
        WHERE plan.project_id = ?
      `,
      project.id
    ),
    workspaces: countProjectRows(db, 'workspace', project.id),
    permissions: countProjectRows(db, 'permission', project.id),
    reviews: countProjectRows(db, 'review', project.id),
    prStatuses: countPrStatusesToDelete(db, project.id),
    settings: countProjectRows(db, 'project_setting', project.id),
    scheduledTasks: countProjectRows(db, 'scheduled_task', project.id),
    jobs: countProjectRows(db, 'job', project.id),
    inboxItems:
      countProjectRows(db, 'inbox_item', project.id) +
      countProjectRows(db, 'boardflow_inbox_item', project.id),
    proofRuns: countProjectRows(db, 'proof_run', project.id),
    correctionRuns: countProjectRows(db, 'correct_run', project.id),
    otherRecords: OTHER_RECORD_TABLES.reduce(
      (total, table) => total + countProjectRows(db, table, project.id),
      countAgentConversations(db, project.id)
    ),
    filesKept: true,
  };
}

/** The lines that describe a delete to the user. The CLI prints them; the web can show them. */
export function formatProjectDeleteSummary(summary: ProjectDeleteSummary): string[] {
  const { project } = summary;
  const counts: Array<[string, number]> = [
    ['Plans', summary.plans],
    ['Tasks', summary.tasks],
    ['Workspace records', summary.workspaces],
    ['Permissions', summary.permissions],
    ['Reviews', summary.reviews],
    ['PR statuses', summary.prStatuses],
    ['Project settings', summary.settings],
    ['Scheduled tasks', summary.scheduledTasks],
    ['Jobs', summary.jobs],
    ['Inbox items', summary.inboxItems],
    ['Proof runs', summary.proofRuns],
    ['Correction runs', summary.correctionRuns],
    ['Other records', summary.otherRecords],
  ];
  return [
    `Project ${project.id}: ${getProjectDisplayName(project)} (${project.repository_id})`,
    'The delete removes these database records:',
    ...counts.map(([label, count]) => `  ${label}: ${count}`),
    PROJECT_DELETE_FILES_KEPT_NOTE,
  ];
}

export function deleteProjectStateInTransaction(
  db: Database,
  project: Project
): ProjectDeleteSummary {
  const summary = getProjectDeleteSummary(db, project);
  const prStatusIds = getProjectPrStatusIds(db, project.id);

  db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
  summary.prStatuses = deleteOrphanedPrStatuses(db, prStatusIds);
  return summary;
}

function deleteOrphanedPrStatuses(db: Database, prStatusIds: number[]): number {
  let deleted = 0;
  const deletePrStatus = db.prepare(`
    DELETE FROM pr_status
    WHERE id = ?
      AND NOT EXISTS (
        SELECT 1
        FROM plan_pr
        WHERE plan_pr.pr_status_id = pr_status.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM review
        WHERE review.pr_status_id = pr_status.id
      )
  `);

  for (const prStatusId of prStatusIds) {
    deleted += deletePrStatus.run(prStatusId).changes;
  }

  return deleted;
}
