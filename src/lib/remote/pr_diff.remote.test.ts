import type { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand, invokeQuery } from '$lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { upsertPrStatus } from '$tim/db/pr_status.js';
import {
  createPrReviewSubmission,
  getLatestReviewByPrUrl,
  getReviewsByPrUrl,
  getReviewsForProject,
  insertReviewIssues,
  markIssuesSubmitted,
} from '$tim/db/review.js';

let currentDb: Database;
let currentConfig: { githubUsername?: string } = {};
const { compareCommits } = vi.hoisted(() => ({ compareCommits: vi.fn() }));

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({ config: currentConfig as never, db: currentDb }),
}));

vi.mock('$common/github/octokit.js', () => ({
  getOctokit: () => ({ rest: { repos: { compareCommitsWithBasehead: compareCommits } } }),
}));

import {
  getPrDiff,
  getPrDiffTarget,
  getPrDraftReviews,
  openPrDraftReview,
  setPrFileViewed,
} from './pr_diff.remote.js';

const PR_URL = 'https://github.com/example/repo/pull/42';

describe('pr_diff remote functions', () => {
  let tempDir: string;
  let origin: string;
  let clone: string;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString()
      .trim();
  }

  async function commit(files: Record<string, string | Uint8Array | null>): Promise<string> {
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(origin, name);
      if (content == null) {
        await fs.rm(target);
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
    }
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'change');
    return git(origin, 'rev-parse', 'HEAD');
  }

  function storePr(baseSha: string | null, headSha: string): void {
    upsertPrStatus(currentDb, {
      prUrl: PR_URL,
      owner: 'example',
      repo: 'repo',
      prNumber: 42,
      title: 'Change',
      state: 'open',
      draft: false,
      headSha,
      baseSha,
      baseBranch: 'main',
      headBranch: 'feature',
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  function storeProject(gitRoot: string): void {
    getOrCreateProject(currentDb, 'github.com__example__repo', {
      origin: 'created',
      lastGitRoot: gitRoot,
    });
  }

  const longFile = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);

  beforeEach(async () => {
    compareCommits.mockReset();
    currentConfig = {};
    currentDb = openDatabase(':memory:');
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-pr-diff-test-')));
    origin = path.join(tempDir, 'origin');
    clone = path.join(tempDir, 'clone');
    await fs.mkdir(origin);
    git(origin, 'init', '-q', '-b', 'main');
    git(origin, 'config', 'user.email', 'test@test.com');
    git(origin, 'config', 'user.name', 'Test User');
    // GitHub permits a fetch by commit id.
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    await commit({
      'a.ts': `${longFile.join('\n')}\n`,
      'old-name.ts': `${longFile.map((line) => `const ${line}`).join('\n')}\n`,
      'gone.ts': 'bye\n',
    });
    git(tempDir, 'clone', '-q', origin, clone);
  });

  afterEach(async () => {
    currentDb.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('reads the diff from the local clone and fetches missing commits without refs', async () => {
    git(origin, 'checkout', '-q', '-b', 'feature');
    const head = await commit({
      'a.ts': `${longFile.with(19, 'changed').join('\n')}\n`,
      'old-name.ts': null,
      'new-name.ts': `${longFile.map((line) => `const ${line}`).join('\n')}\nextra\n`,
      'gone.ts': null,
      'added.ts': 'hello\n',
      'image.bin': new Uint8Array([0, 1, 2, 0]),
    });
    // The base branch moved after the PR started. Its new commit is not part of the PR diff.
    git(origin, 'checkout', '-q', 'main');
    const base = await commit({ 'unrelated.ts': 'x\n' });
    storePr(base, head);
    storeProject(clone);
    const refsBefore = git(clone, 'for-each-ref');

    const diff = await invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: head });

    expect(
      Object.fromEntries(diff.files.map((file) => [file.path, [file.changeType, file.oldPath]]))
    ).toEqual({
      'a.ts': ['modified', null],
      'added.ts': ['added', null],
      'gone.ts': ['deleted', null],
      'image.bin': ['added', null],
      'new-name.ts': ['renamed', 'old-name.ts'],
    });
    const modified = diff.files.find((file) => file.path === 'a.ts')!;
    expect(modified.patch).toContain('-line 20\n+changed\n');
    expect(modified.oldContent).toBe(`${longFile.join('\n')}\n`);
    expect(modified.newContent).toBe(`${longFile.with(19, 'changed').join('\n')}\n`);
    expect(diff.files.find((file) => file.path === 'image.bin')!.patch).toBeNull();
    expect(compareCommits).not.toHaveBeenCalled();
    expect(git(clone, 'for-each-ref')).toBe(refsBefore);
    expect(git(clone, 'status', '--porcelain')).toBe('');
  });

  test('uses the GitHub compare API when there is no usable clone', async () => {
    const base = 'a'.repeat(40);
    const head = 'b'.repeat(40);
    storePr(base, head);
    storeProject(clone);
    compareCommits.mockResolvedValue({
      data: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n',
    });
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const diff = await invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: head });

    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]).toMatchObject({ path: 'a.ts', oldContent: null, newContent: null });
    expect(compareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'example', repo: 'repo', basehead: `${base}...${head}` })
    );
    consoleWarn.mockRestore();
  });

  test('reports an error when neither source has the diff', async () => {
    const head = 'b'.repeat(40);
    storePr(null, head);
    compareCommits.mockRejectedValue(new Error('Not Found'));

    await expect(invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: head })).rejects.toMatchObject({
      status: 502,
      body: { message: 'Could not load the diff from GitHub: Not Found' },
    });
  });

  test('finds the head commit and the author for a PR URL', async () => {
    currentConfig = { githubUsername: 'Alice' };
    expect(await invokeQuery(getPrDiffTarget, { prUrl: PR_URL })).toBeNull();

    const headSha = 'a'.repeat(40);
    const pr = {
      prUrl: PR_URL,
      owner: 'example',
      repo: 'repo',
      prNumber: 42,
      title: 'Change',
      state: 'open',
      draft: false,
      headSha,
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
    } as const;
    upsertPrStatus(currentDb, { ...pr, author: 'alice' });
    expect(await invokeQuery(getPrDiffTarget, { prUrl: `${PR_URL}/files` })).toEqual({
      prUrl: PR_URL,
      headSha,
      username: 'Alice',
      isOwnPr: true,
    });

    upsertPrStatus(currentDb, { ...pr, author: 'bob' });
    expect((await invokeQuery(getPrDiffTarget, { prUrl: PR_URL }))?.isOwnPr).toBe(false);
  });

  test('rejects a PR that is not in the database', async () => {
    await expect(
      invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: 'b'.repeat(40) })
    ).rejects.toMatchObject({ status: 404 });
  });

  test('keeps one draft review for each commit, out of the lists of generated reviews', async () => {
    const [first, second] = ['b'.repeat(40), 'c'.repeat(40)];
    storePr('a'.repeat(40), first);
    storeProject(clone);

    const { reviewId } = await invokeCommand(openPrDraftReview, { prUrl: PR_URL, headSha: first });
    const again = await invokeCommand(openPrDraftReview, { prUrl: PR_URL, headSha: first });
    const other = await invokeCommand(openPrDraftReview, { prUrl: PR_URL, headSha: second });
    expect(again.reviewId).toBe(reviewId);
    expect(other.reviewId).not.toBe(reviewId);

    // An empty draft is not shown.
    expect(await invokeQuery(getPrDraftReviews, { prUrl: PR_URL })).toEqual([]);

    const [sent, unsent] = insertReviewIssues(currentDb, {
      reviewId,
      issues: ['sent', 'unsent'].map((content) => ({
        severity: 'minor' as const,
        category: 'other' as const,
        content,
        file: 'a.ts',
        line: '1',
        side: 'RIGHT' as const,
      })),
    });
    const submission = createPrReviewSubmission(currentDb, { reviewId, event: 'COMMENT' });
    markIssuesSubmitted(currentDb, [sent.id], submission.id);

    expect(await invokeQuery(getPrDraftReviews, { prUrl: PR_URL })).toEqual([
      { reviewId, headSha: first, comments: [expect.objectContaining({ id: unsent.id })] },
    ]);

    expect(getReviewsByPrUrl(currentDb, PR_URL)).toEqual([]);
    expect(getLatestReviewByPrUrl(currentDb, PR_URL, { status: 'complete' })).toBeNull();
    const project = getOrCreateProject(currentDb, 'github.com__example__repo', {
      origin: 'created',
    });
    expect(getReviewsForProject(currentDb, project.id)).toEqual([]);
    expect(getReviewsForProject(currentDb, project.id, { latestPerPr: true })).toEqual([]);
  });

  test('does not start a draft review for a repository without a project', async () => {
    storePr(null, 'b'.repeat(40));
    await expect(
      invokeCommand(openPrDraftReview, { prUrl: PR_URL, headSha: 'b'.repeat(40) })
    ).rejects.toMatchObject({ status: 404 });
  });

  test('keeps a viewed mark until the patch of the file changes', async () => {
    const base = git(origin, 'rev-parse', 'HEAD');
    const first = await commit({ 'a.ts': 'one\n', 'gone.ts': 'changed\n' });
    storePr(base, first);
    storeProject(clone);

    const before = await invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: first });
    expect(before.viewedPaths).toEqual([]);
    for (const file of before.files) {
      await invokeCommand(setPrFileViewed, {
        prUrl: PR_URL,
        path: file.path,
        patchHash: file.patchHash,
        viewed: true,
      });
    }
    const marked = await invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: first });
    expect(marked.viewedPaths.toSorted()).toEqual(['a.ts', 'gone.ts']);

    const second = await commit({ 'a.ts': 'two\n' });
    const after = await invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: second });
    expect(after.viewedPaths).toEqual(['gone.ts']);

    const gone = after.files.find((file) => file.path === 'gone.ts')!;
    await invokeCommand(setPrFileViewed, {
      prUrl: PR_URL,
      path: gone.path,
      patchHash: gone.patchHash,
      viewed: false,
    });
    const cleared = await invokeQuery(getPrDiff, { prUrl: PR_URL, headSha: second });
    expect(cleared.viewedPaths).toEqual([]);
  });
});
