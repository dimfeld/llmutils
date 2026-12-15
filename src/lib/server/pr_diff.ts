import { createHash } from 'node:crypto';

import { fetchPullRequestCompareDiff } from '$common/github/pr_reviews.js';
import { formatPatchFile, parsePatchFiles, type PatchFile } from '$common/review_guide_patch.js';
import { collectReviewFiles } from '$tim/commands/review_files.js';
import type { ReviewFileRow } from '$tim/db/review_file.js';

const GIT_TIMEOUT_MS = 60_000;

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

async function runGit(gitRoot: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd: gitRoot,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit code ${exitCode}`}`);
  }
  return stdout;
}

async function hasCommit(gitRoot: string, sha: string): Promise<boolean> {
  try {
    await runGit(gitRoot, ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the commits into the object store of the clone. This makes no refs and does not touch the
 * working copy, so it is safe in a clone that is in use, also with jj.
 */
async function ensureCommits(gitRoot: string, shas: string[]): Promise<void> {
  const present = await Promise.all(shas.map((sha) => hasCommit(gitRoot, sha)));
  const missing = shas.filter((_sha, index) => !present[index]);
  if (missing.length === 0) return;
  await runGit(gitRoot, [
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    'origin',
    ...missing,
  ]);
}

function hashPatch(file: PatchFile): string {
  const hash = createHash('sha256');
  hash.update(`${file.changeType}\0${file.oldPath ?? ''}\0`);
  if (file.hunks.length === 0) {
    // Binary and mode changes have no hunks. The header has the blob hashes.
    hash.update(file.headerLines.join('\n'));
  }
  for (const hunk of file.hunks) {
    hash.update(hunk.lines.join('\n'));
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function loadFromGit(
  gitRoot: string,
  baseSha: string,
  headSha: string
): Promise<PrDiffFile[]> {
  await ensureCommits(gitRoot, [baseSha, headSha]);
  const mergeBase = (await runGit(gitRoot, ['merge-base', baseSha, headSha])).trim();
  // Set each option that the user's Git config can change and that has an effect on parsing.
  const diff = await runGit(gitRoot, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--unified=3',
    '--submodule=short',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    mergeBase,
    headSha,
    '--',
  ]);

  const patchFiles = parsePatchFiles(diff);
  const { files } = await collectReviewFiles({
    baseDir: gitRoot,
    baseSha: mergeBase,
    reviewedSha: headSha,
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
