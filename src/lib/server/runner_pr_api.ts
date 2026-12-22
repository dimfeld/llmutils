// The PR link and fix item actions of the runner HTTP API. PR status itself stays a local cache.

import { canonicalizePrUrl } from '$common/github/identifiers.js';
import { refreshPrStatus } from '$common/github/pr_status_service.js';
import { getJobByUuid } from '$tim/db/job.js';
import { listPrFixItems, parsePrFixSourceKey, storePrFixItems } from '$tim/db/pr_fix_item.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getPrStatusByUrl, type PlanPrSource } from '$tim/db/pr_status.js';
import { findOpenStackForPr } from '$tim/shepherd_bot/stack.js';
import type {
  PlanPrLinksRequest,
  PlanPrLinksResponse,
  PrFixItemsWriteRequest,
  PrFixItemsWriteResponse,
  PrStateRequest,
  PrStateResponse,
} from '$tim/plan_server/api_schema.js';
import { warn } from '../../logging.js';
import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

function parsePullRequestUrls(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function normalizePrUrl(prUrl: string): string {
  try {
    return canonicalizePrUrl(prUrl);
  } catch (err) {
    throw new RunnerApiError(400, err instanceof Error ? err.message : String(err));
  }
}

/** Adds or removes plan links. Fetches missing PRs before it changes any links. */
export async function writePlanPrLinks(
  context: RunnerApiContext,
  request: PlanPrLinksRequest
): Promise<PlanPrLinksResponse> {
  const { db } = context;
  const plan = getPlanByUuid(db, request.planUuid);
  if (!plan) throw new RunnerApiError(404, `Plan ${request.planUuid} was not found.`);

  const links = request.link.map((link) => ({ ...link, prUrl: normalizePrUrl(link.prUrl) }));
  const unlinks = [...new Set(request.unlink.map(normalizePrUrl))];
  const prUrls = [...new Set([...links.map((link) => link.prUrl), ...unlinks])];

  for (const prUrl of prUrls) {
    if (getPrStatusByUrl(db, prUrl)) continue;
    try {
      await refreshPrStatus(db, prUrl);
    } catch (err) {
      throw new RunnerApiError(
        503,
        `Could not get pull request ${prUrl} from GitHub: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  db.transaction(() => {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, ?)'
    );
    const unlink = db.prepare(
      "DELETE FROM plan_pr WHERE plan_uuid = ? AND pr_status_id = ? AND source = 'explicit'"
    );
    for (const link of links) {
      const pr = getPrStatusByUrl(db, link.prUrl);
      if (pr) insert.run(request.planUuid, pr.status.id, link.source);
    }
    for (const prUrl of unlinks) {
      const pr = getPrStatusByUrl(db, prUrl);
      if (pr) unlink.run(request.planUuid, pr.status.id);
    }
  }).immediate();

  context.onPrsUpdated?.(prUrls);
  return { ok: true };
}

/** Gets link and fix item state for the requested PRs, plans, and cached open stacks. */
export function getPrState({ db }: RunnerApiContext, request: PrStateRequest): PrStateResponse {
  const prUrls = new Set(request.prUrls.map(normalizePrUrl));
  for (const planUuid of request.planUuids) {
    const plan = getPlanByUuid(db, planUuid);
    if (!plan) continue;
    for (const prUrl of parsePullRequestUrls(plan.pull_request)) prUrls.add(normalizePrUrl(prUrl));
    const linked = db
      .prepare(
        `SELECT ps.pr_url FROM plan_pr pp
         INNER JOIN pr_status ps ON ps.id = pp.pr_status_id
         WHERE pp.plan_uuid = ?`
      )
      .all(planUuid) as Array<{ pr_url: string }>;
    for (const row of linked) prUrls.add(row.pr_url);
  }

  for (const prUrl of prUrls) {
    const detail = getPrStatusByUrl(db, prUrl);
    if (!detail) continue;
    for (const entry of findOpenStackForPr(db, detail.status)) {
      prUrls.add(entry.pr.status.pr_url);
    }
  }

  const prs = [...prUrls].map((prUrl) => {
    const detail = getPrStatusByUrl(db, prUrl);
    const linkRows = detail
      ? (db
          .prepare(
            `SELECT plan_uuid, source FROM plan_pr WHERE pr_status_id = ? ORDER BY plan_uuid, source`
          )
          .all(detail.status.id) as Array<{ plan_uuid: string; source: PlanPrSource }>)
      : [];
    const fixItems = listPrFixItems(db, prUrl).map(({ job_id: _jobId, ...item }) => ({
      sourceKey: item.source_key,
      itemNumber: item.item_number,
      outcome: item.outcome,
      sourceUpdatedAt: item.source_updated_at,
      fixBranch: item.fix_branch,
      author: item.author,
      path: item.path,
      line: item.line,
      title: item.title,
      originalText: item.original_text,
      action: item.action,
      behaviorChange: item.behavior_change,
      options: item.options,
      recommendation: item.recommendation,
      context: item.context,
      duplicateOf: item.duplicate_of,
      createdAt: item.created_at,
      updatedAt: item.updated_at,
    }));
    return {
      prUrl,
      links: linkRows.map(({ plan_uuid, source }) => ({ planUuid: plan_uuid, source })),
      fixItems,
    };
  });
  return { ok: true, prs };
}

/** Stores checked fix items. A failed GitHub refresh does not lose the recorded decision. */
export async function writePrFixItems(
  context: RunnerApiContext,
  request: PrFixItemsWriteRequest
): Promise<PrFixItemsWriteResponse> {
  const { db } = context;
  const prUrl = normalizePrUrl(request.prUrl);
  const detail = getPrStatusByUrl(db, prUrl, { includeReviewThreads: true });
  const missingThread = request.items.some((item) => {
    const source = parsePrFixSourceKey(item.sourceKey);
    return (
      source?.kind === 'thread' &&
      !detail?.reviewThreads?.some((thread) => thread.thread.thread_id === source.threadId)
    );
  });

  if (!detail || missingThread) {
    try {
      await refreshPrStatus(db, prUrl);
    } catch (err) {
      warn(
        `Could not refresh ${prUrl} before storing PR fix items: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const jobId = request.jobUuid ? (getJobByUuid(db, request.jobUuid)?.id ?? null) : null;
  storePrFixItems(
    db,
    prUrl,
    request.items.map((item) => ({ ...item, jobId })),
    { updateItems: request.updateItems }
  );
  context.onPrsUpdated?.([prUrl]);
  return { ok: true };
}
