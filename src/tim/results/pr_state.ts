// Gets the PR links and fix items owned by the plan server before a remote PR command reads them.

import type { Database } from 'bun:sqlite';

import { canonicalizePrUrl } from '../../common/github/identifiers.js';
import { refreshPrStatus } from '../../common/github/pr_status_service.js';
import { warn } from '../../logging.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import type { PlanPrLinksRequest, PrStateResponse } from '../plan_server/api_schema.js';
import { PlanServerRefusedError } from '../plan_server/client.js';
import { getPlanServer } from '../plan_server/mode.js';

const warnedUnavailable = new WeakMap<Database, boolean>();

function warnUnavailableOnce(db: Database, error: unknown): void {
  if (warnedUnavailable.get(db)) return;
  warnedUnavailable.set(db, true);
  const message = error instanceof Error ? error.message : String(error);
  warn(`Could not get PR data from the tim server: ${message}. Using local PR data.`);
}

export interface RefreshPrStateOptions {
  prUrls: string[];
  planUuids: string[];
}

/** Gets server-owned links and fix items for the PRs and open stacks named by the request. */
export async function refreshPrState(
  db: Database,
  { prUrls, planUuids }: RefreshPrStateOptions
): Promise<void> {
  const server = getPlanServer(db);
  if (!server) return;

  let state: PrStateResponse;
  try {
    const requestedPrUrls = new Set(prUrls.map(canonicalizePrUrl));
    for (const planUuid of planUuids) {
      const rows = db
        .prepare(
          `SELECT ps.pr_url FROM plan_pr pp
           INNER JOIN pr_status ps ON ps.id = pp.pr_status_id
           WHERE pp.plan_uuid = ?`
        )
        .all(planUuid) as Array<{ pr_url: string }>;
      for (const row of rows) requestedPrUrls.add(row.pr_url);
    }
    state = await server.getPrState({ prUrls: [...requestedPrUrls], planUuids });
    warnedUnavailable.set(db, false);
  } catch (err) {
    if (err instanceof PlanServerRefusedError) throw err;
    warnUnavailableOnce(db, err);
    return;
  }

  const failedStatusRefresh = new Set<string>();
  for (const pr of state.prs) {
    if (getPrStatusByUrl(db, pr.prUrl)) continue;
    try {
      await refreshPrStatus(db, pr.prUrl);
    } catch (err) {
      failedStatusRefresh.add(pr.prUrl);
      warn(
        `Could not refresh ${pr.prUrl} from GitHub. Its plan links were not copied: ${String(err)}`
      );
    }
  }

  for (const pr of state.prs) {
    const canonicalPrUrl = canonicalizePrUrl(pr.prUrl);
    const status = getPrStatusByUrl(db, canonicalPrUrl);
    db.transaction(() => {
      if (status && !failedStatusRefresh.has(pr.prUrl)) {
        db.prepare('DELETE FROM plan_pr WHERE pr_status_id = ?').run(status.status.id);
        const insertLink = db.prepare(
          'INSERT OR IGNORE INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, ?)'
        );
        const hasPlan = db.prepare('SELECT 1 FROM plan WHERE uuid = ?');
        for (const link of pr.links) {
          if (hasPlan.get(link.planUuid)) {
            insertLink.run(link.planUuid, status.status.id, link.source);
          }
        }
      }
      replaceFixItems(db, canonicalPrUrl, pr.fixItems);
    }).immediate();
  }
}

/** Sends the server request first, then applies the same link changes to the local database. */
export async function savePlanPrLinks(
  db: Database,
  planUuid: string,
  { link, unlink }: Pick<PlanPrLinksRequest, 'link' | 'unlink'>
): Promise<void> {
  const server = getPlanServer(db);
  if (server) await server.writePlanPrLinks({ planUuid, link, unlink });

  const normalizedLinks = link.map((entry) => ({
    ...entry,
    prUrl: canonicalizePrUrl(entry.prUrl),
  }));
  const normalizedUnlinks = unlink.map(canonicalizePrUrl);
  for (const prUrl of normalizedLinks.map((entry) => entry.prUrl)) {
    if (!getPrStatusByUrl(db, prUrl)) await refreshPrStatus(db, prUrl);
  }

  db.transaction(() => {
    const insertLink = db.prepare(
      'INSERT OR IGNORE INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, ?)'
    );
    const unlinkExplicit = db.prepare(
      "DELETE FROM plan_pr WHERE plan_uuid = ? AND pr_status_id = ? AND source = 'explicit'"
    );
    for (const entry of normalizedLinks) {
      const status = getPrStatusByUrl(db, entry.prUrl);
      if (status) insertLink.run(planUuid, status.status.id, entry.source);
    }
    for (const prUrl of normalizedUnlinks) {
      const status = getPrStatusByUrl(db, prUrl);
      if (status) unlinkExplicit.run(planUuid, status.status.id);
    }
  }).immediate();
}

interface PrFixItemSnapshot {
  sourceKey: string;
  itemNumber: number;
  outcome: string;
  sourceUpdatedAt: string | null;
  fixBranch: string;
  author: string | null;
  path: string | null;
  line: number | null;
  title: string;
  originalText: string | null;
  action: string | null;
  behaviorChange: boolean;
  options: string[];
  recommendation: string | null;
  context: string | null;
  duplicateOf: string | null;
  createdAt: string;
  updatedAt: string;
}

function replaceFixItems(db: Database, prUrl: string, items: PrFixItemSnapshot[]): void {
  const existing = db
    .prepare('SELECT source_key, item_number, job_id FROM pr_fix_item WHERE pr_url = ?')
    .all(prUrl) as Array<{ source_key: string; item_number: number; job_id: number | null }>;
  const jobIds = new Map(
    existing.map((item) => [`${item.source_key}\0${item.item_number}`, item.job_id])
  );
  db.prepare('DELETE FROM pr_fix_item WHERE pr_url = ?').run(prUrl);
  const insert = db.prepare(`
    INSERT INTO pr_fix_item (
      pr_url, source_key, item_number, job_id, outcome, source_updated_at, thread_id,
      fix_branch, author, path, line, title, original_text, action, behavior_change, options,
      recommendation, context, duplicate_of, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const item of items) {
    const key = `${item.sourceKey}\0${item.itemNumber}`;
    const threadId = item.sourceKey.startsWith('thread:')
      ? item.sourceKey.slice('thread:'.length)
      : null;
    insert.run(
      prUrl,
      item.sourceKey,
      item.itemNumber,
      jobIds.get(key) ?? null,
      item.outcome,
      item.sourceUpdatedAt,
      threadId,
      item.fixBranch,
      item.author,
      item.path,
      item.line,
      item.title,
      item.originalText,
      item.action,
      item.behaviorChange ? 1 : 0,
      item.options.length > 0 ? JSON.stringify(item.options) : null,
      item.recommendation,
      item.context,
      item.duplicateOf,
      item.createdAt,
      item.updatedAt
    );
  }
}
