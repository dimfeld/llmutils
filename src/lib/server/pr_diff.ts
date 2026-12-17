import { fetchPullRequestCompareDiff } from '$common/github/pr_reviews.js';
import { ensureCommits, hashPatch, readPatchFiles, runGit } from '$common/patch_identity.js';
import { formatPatchFile, parsePatchFiles, type PatchFile } from '$common/review_guide_patch.js';
import { collectReviewFiles } from '$tim/commands/review_files.js';
import type { ReviewFileRow } from '$tim/db/review_file.js';

export interface PrDiffFile extends ReviewFileRow {
  /** Hash of the changed code, without line numbers. Viewed marks use it. */
  patchHash: string;
}

export interface LoadPrDiffOptions {
  /** A local clone of the PR repository, or null when there is none. */
  gitRoot: string | null;
  owner: string;
  repo: string;
  /** The head commit of the base branch. The diff starts at its merge base with the PR head. */
  baseSha: string | null;
  baseBranch: string | null;
  headSha: string;
}

async function loadFromGit(
  gitRoot: string,
  baseSha: string,
  headSha: string
): Promise<PrDiffFile[]> {
  await ensureCommits(gitRoot, [baseSha, headSha]);
  const mergeBase = (await runGit(gitRoot, ['merge-base', baseSha, headSha])).trim();
  return await loadDiffFiles(gitRoot, mergeBase, headSha);
}

/**
 * The changed files between two commits or trees, with their contents. The objects must be in the
 * clone.
 */
export async function loadDiffFiles(
  gitRoot: string,
  from: string,
  to: string
): Promise<PrDiffFile[]> {
  const patchFiles = await readPatchFiles(gitRoot, from, to);
  const { files } = await collectReviewFiles({
    baseDir: gitRoot,
    baseSha: from,
    reviewedSha: to,
    patchFiles,
    contextRequests: [],
  });
  const contents = new Map(files.map((file) => [file.path, file]));
  return patchFiles.map((file) => {
    // The patch of an added or deleted file already has all of its lines.
    const stored =
      file.changeType === 'modified' || file.changeType === 'renamed'
        ? contents.get(file.path)
        : undefined;
    return toDiffFile(file, stored?.oldContent ?? null, stored?.newContent ?? null);
  });
}

function toDiffFile(
  file: PatchFile,
  oldContent: string | null,
  newContent: string | null
): PrDiffFile {
  return {
    path: file.path,
    oldPath: file.oldPath,
    kind: 'changed',
    changeType: file.changeType,
    patch: file.hunks.length > 0 ? formatPatchFile(file) : null,
    oldContent,
    newContent,
    patchHash: hashPatch(file),
  };
}

/**
 * Load the changed files of a PR. The local clone is the first choice, because it has no size
 * limits and gives full file contents, which lets the viewer expand unchanged lines. Without a
 * usable clone, the diff comes from the GitHub compare API and has no file contents.
 */
export async function loadPrDiff(options: LoadPrDiffOptions): Promise<PrDiffFile[]> {
  const { gitRoot, owner, repo, baseSha, baseBranch, headSha } = options;
  let gitError: unknown = null;
  if (gitRoot && baseSha) {
    try {
      return await loadFromGit(gitRoot, baseSha, headSha);
    } catch (err) {
      gitError = err;
      console.warn(`[pr_diff] Could not read the diff for ${owner}/${repo} from ${gitRoot}:`, err);
    }
  }

  const base = baseSha ?? baseBranch;
  if (!base) {
    throw new Error('The base commit of this PR is not known. Refresh the PR data.');
  }
  try {
    const diff = await fetchPullRequestCompareDiff({
      owner,
      repo,
      baseBranch: base,
      commitSha: headSha,
    });
    return parsePatchFiles(diff).map((file) => toDiffFile(file, null, null));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const gitMessage = gitError instanceof Error ? ` Local clone: ${gitError.message}` : '';
    throw new Error(`Could not load the diff from GitHub: ${message}${gitMessage}`);
  }
}
