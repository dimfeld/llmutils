import type { Database } from 'bun:sqlite';
import { getOctokit } from '../../common/github/octokit.js';
import { normalizeReviewThread } from '../../common/github/pr_status.js';
import { getPrStatusByUrl, upsertPrReviewThread, upsertPrStatusMetadata } from '../db/pr_status.js';

interface PrRef {
  url: string;
  owner: string;
  repo: string;
  number: number;
}

interface MinimalPr {
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headRefOid: string;
  baseRefOid: string;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
}

/** Fetch only the fields needed to discover a stack and prepare its branches. */
export async function refreshDecisionStatuses(db: Database, prs: PrRef[]): Promise<void> {
  if (!prs.length) return;
  for (let offset = 0; offset < prs.length; offset += 30) {
    const batch = prs.slice(offset, offset + 30);
    const variables: Record<string, string | number> = {};
    const declarations: string[] = [];
    const fields = batch.map((pr, index) => {
      variables[`owner${index}`] = pr.owner;
      variables[`repo${index}`] = pr.repo;
      variables[`number${index}`] = pr.number;
      declarations.push(`$owner${index}: String!, $repo${index}: String!, $number${index}: Int!`);
      return `p${index}: repository(owner: $owner${index}, name: $repo${index}) { pullRequest(number: $number${index}) { title state isDraft headRefOid baseRefOid headRefName baseRefName updatedAt } }`;
    });
    const result = await getOctokit().graphql<
      Record<string, { pullRequest: MinimalPr | null } | null>
    >(`query DecisionStatuses(${declarations.join(', ')}) { ${fields.join('\n')} }`, variables);
    for (const [index, pr] of batch.entries()) {
      const item = result[`p${index}`]?.pullRequest;
      if (!item) throw new Error(`Pull request ${pr.url} not found`);
      const state = item.state.toLowerCase();
      const existing = getPrStatusByUrl(db, pr.url);
      if (!existing) {
        upsertPrStatusMetadata(db, {
          prUrl: pr.url,
          owner: pr.owner,
          repo: pr.repo,
          prNumber: pr.number,
          title: item.title,
          state,
          draft: item.isDraft,
          headSha: item.headRefOid,
          baseSha: item.baseRefOid,
          headBranch: item.headRefName,
          baseBranch: item.baseRefName,
          lastFetchedAt: new Date(0).toISOString(),
        });
      } else {
        db.prepare(`UPDATE pr_status SET title = ?, state = CASE WHEN state = 'merged' THEN state ELSE ? END,
          draft = ?, head_sha = ?, base_sha = ?, head_branch = ?, base_branch = ?
          WHERE id = ? AND (pr_updated_at IS NULL OR pr_updated_at <= ?)`).run(
          item.title,
          state,
          item.isDraft ? 1 : 0,
          item.headRefOid,
          item.baseRefOid,
          item.headRefName,
          item.baseRefName,
          existing.status.id,
          item.updatedAt
        );
      }
    }
  }
}

/** Refresh recorded decision and duplicate threads, including threads that were resolved before. */
export async function refreshDecisionThreads(db: Database, prUrls: string[]): Promise<number> {
  if (!prUrls.length) return 0;
  const rows = db
    .prepare(`SELECT DISTINCT i.thread_id, s.id AS status_id FROM pr_fix_item i
    JOIN pr_status s ON s.pr_url = i.pr_url
    WHERE i.pr_url IN (${prUrls.map(() => '?').join(', ')}) AND i.outcome IN ('needs_decision', 'duplicate') AND i.thread_id IS NOT NULL`)
    .all(...prUrls) as Array<{ thread_id: string; status_id: number }>;
  for (let offset = 0; offset < rows.length; offset += 30) {
    const batch = rows.slice(offset, offset + 30);
    const variables: Record<string, string> = {};
    const fields = batch.map((row, index) => {
      variables[`id${index}`] = row.thread_id;
      return `t${index}: node(id: $id${index}) { ... on PullRequestReviewThread { id isResolved isOutdated line originalLine originalStartLine path diffSide startDiffSide startLine subjectType comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { id databaseId body diffHunk state createdAt author { __typename login } } } } }`;
    });
    type ThreadNode = Parameters<typeof normalizeReviewThread>[0];
    const result = await getOctokit().graphql<Record<string, ThreadNode | null>>(
      `query DecisionThreads(${batch.map((_, i) => `$id${i}: ID!`).join(', ')}) { ${fields.join('\n')} }`,
      variables
    );
    const normalized = await Promise.all(
      batch.map(async (row, index) => {
        const thread = result[`t${index}`];
        if (!thread?.id) throw new Error(`Review thread ${row.thread_id} not found`);
        return normalizeReviewThread(thread, {});
      })
    );
    db.transaction(() => {
      for (const [index, thread] of normalized.entries())
        upsertPrReviewThread(db, batch[index].status_id, thread);
    }).immediate();
  }
  return rows.length;
}
