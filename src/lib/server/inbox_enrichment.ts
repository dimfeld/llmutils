import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import {
  correctionsHref,
  planHref,
  prHref,
  scheduledTaskRunHref,
  shepherdHref,
  type ObjectHref,
} from '#lib/server/object_hrefs.js';
import {
  getScheduledTaskRunId,
  type InboxItemKind,
  type InboxItemRow,
} from '$tim/db/inbox_item.js';
import {
  getLinkedPlansByPrUrl,
  listExistingPrStatusProjectNumbers,
  type LinkedPlanSummary,
} from '$tim/db/pr_status.js';

export type InboxActionType = 'review-guide' | 'pr-fix' | 'ci-fix' | 'pr-rebase' | 'github';

export interface InboxActionDescriptor {
  type: InboxActionType | null;
  projectId: number | null;
  prNumber: number | null;
  planUuid?: string;
}

export interface EnrichedInboxItem extends InboxItemRow {
  viewHref: ObjectHref | null;
  planHref: string | null;
  action: InboxActionDescriptor;
}

function getActionType(kind: InboxItemKind): InboxActionType | null {
  switch (kind) {
    case 'review_requested':
      return 'review-guide';
    case 'pr_comment':
      return 'pr-fix';
    case 'review_thread_reply':
      return null;
    case 'ci_failure':
      return 'ci-fix';
    case 'merge_queue_removed':
    case 'pr_ready_to_merge':
      return 'github';
    case 'pr_conflicts':
      return 'pr-rebase';
    case 'pr_merged':
    case 'pr_approved':
    case 'shepherd_bot':
    case 'pr_draft_prepared':
    case 'correct_report':
    case 'scheduled_task_result':
      return null;
    default:
      return null;
  }
}

function getLinkedPlansForItem(
  linkedPlansByPrUrl: Map<string, LinkedPlanSummary[]>,
  prUrl: string | null
): LinkedPlanSummary[] {
  if (prUrl === null) {
    return [];
  }
  const canonicalPrUrl = tryCanonicalizePrUrl(prUrl);
  return (
    (canonicalPrUrl ? linkedPlansByPrUrl.get(canonicalPrUrl) : undefined) ??
    linkedPlansByPrUrl.get(prUrl) ??
    []
  );
}

function getViewHref(row: InboxItemRow, hasLocalPr: boolean): ObjectHref | null {
  const runId = getScheduledTaskRunId(row);
  if (runId !== null && row.project_id !== null) {
    return scheduledTaskRunHref(row.project_id, runId);
  }
  if (row.kind === 'correct_report') {
    return correctionsHref(row.project_id);
  }
  if (row.kind === 'pr_draft_prepared' && row.project_id !== null) {
    return shepherdHref(row.project_id);
  }
  return hasLocalPr
    ? prHref(row.project_id, row.pr_number, row.pr_url)
    : prHref(null, null, row.pr_url);
}

/**
 * Adds object links and launch metadata to inbox rows without requiring a
 * SvelteKit request context. This is also the shared enrichment path for the
 * toolbar and the full inbox page.
 */
export function enrichInboxItems(db: Database, rows: InboxItemRow[]): EnrichedInboxItem[] {
  const linkedPlansByPrUrl = getLinkedPlansByPrUrl(
    db,
    rows.flatMap((row) => row.pr_url ?? [])
  );
  const existingPrKeys = new Set(
    listExistingPrStatusProjectNumbers(
      db,
      rows.flatMap((row) =>
        row.project_id !== null && row.pr_number !== null
          ? [{ projectId: row.project_id, prNumber: row.pr_number }]
          : []
      )
    ).map((pair) => `${pair.projectId}:${pair.prNumber}`)
  );

  return rows.map((row) => {
    const linkedPlans = getLinkedPlansForItem(linkedPlansByPrUrl, row.pr_url);
    const planUuid = linkedPlans.length === 1 ? linkedPlans[0]?.planUuid : undefined;
    const hasLocalPr =
      row.project_id !== null &&
      row.pr_number !== null &&
      existingPrKeys.has(`${row.project_id}:${row.pr_number}`);

    return {
      ...row,
      viewHref: getViewHref(row, hasLocalPr),
      planHref: planHref(row.project_id, planUuid ?? null),
      action: {
        type: getActionType(row.kind),
        projectId: row.project_id,
        prNumber: row.pr_number,
        ...(planUuid ? { planUuid } : {}),
      },
    };
  });
}
