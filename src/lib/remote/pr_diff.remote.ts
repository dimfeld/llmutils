import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { getServerContext } from '$lib/server/init.js';
import { loadPrDiff, type PrDiffFile } from '$lib/server/pr_diff.js';
import { getPrStatusByUrl, type PrStatusRow } from '$tim/db/pr_status.js';
import { getPrViewedFiles, setPrFileViewed as storePrFileViewed } from '$tim/db/pr_viewed_file.js';
import { getProject } from '$tim/db/project.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

export interface PrDiff {
  headSha: string;
  files: PrDiffFile[];
  /** Files marked as viewed that did not change after that. */
  viewedPaths: string[];
}

function requirePrStatus(db: Database, prUrl: string): PrStatusRow {
  const canonicalPrUrl = tryCanonicalizePrUrl(prUrl);
  const status = canonicalPrUrl ? getPrStatusByUrl(db, canonicalPrUrl)?.status : null;
  if (!status) {
    error(404, 'Pull request not found');
  }
  return status;
}

const prDiffSchema = z.object({
  prUrl: z.string().url(),
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/),
});

/** The full diff of a PR at one head commit. */
export const getPrDiff = query(prDiffSchema, async ({ prUrl, headSha }): Promise<PrDiff> => {
  const { db } = await getServerContext();
  const status = requirePrStatus(db, prUrl);
  const project = getProject(db, constructGitHubRepositoryId(status.owner, status.repo));

  let files: PrDiffFile[];
  try {
    files = await loadPrDiff({
      gitRoot: project ? getPreferredProjectGitRoot(db, project.id) : null,
      owner: status.owner,
      repo: status.repo,
      baseSha: status.base_sha,
      baseBranch: status.base_branch,
      headSha,
    });
  } catch (err) {
    error(502, err instanceof Error ? err.message : String(err));
  }

  const viewed = getPrViewedFiles(db, status.id);
  return {
    headSha,
    files,
    viewedPaths: files
      .filter((file) => viewed.get(file.path) === file.patchHash)
      .map((file) => file.path),
  };
});

const viewedFileSchema = z.object({
  prUrl: z.string().url(),
  path: z.string().min(1).max(4096),
  patchHash: z.string().min(1).max(128),
  viewed: z.boolean(),
});

export const setPrFileViewed = command(
  viewedFileSchema,
  async ({ prUrl, path, patchHash, viewed }) => {
    const { db } = await getServerContext();
    const status = requirePrStatus(db, prUrl);
    storePrFileViewed(db, { prStatusId: status.id, path, patchHash, viewed });
    return { viewed };
  }
);
