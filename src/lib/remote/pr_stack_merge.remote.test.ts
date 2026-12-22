import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { clearGitHubTokenCache } from '$common/github/token.js';
import type { StackMergeInfo, StackMergePrInfo } from '$common/github/stack_merge.js';
import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { invokeCommand, invokeQuery } from '$lib/test-utils/invoke_command.js';

let currentDb: Database;

const {
  refreshPrStatusFromApi,
  fetchStackMergeInfo,
  isBranchHeadOfOpenPr,
  startAsyncMerge,
  getAsyncMergeResult,
  enableAutoMerge,
  disableAutoMerge,
  writeNativePrStack,
  mockSessionManager,
} = vi.hoisted(() => ({
  refreshPrStatusFromApi: vi.fn(),
  fetchStackMergeInfo: vi.fn(),
  isBranchHeadOfOpenPr: vi.fn(),
  startAsyncMerge: vi.fn(),
  getAsyncMergeResult: vi.fn(),
  enableAutoMerge: vi.fn(),
  disableAutoMerge: vi.fn(),
  writeNativePrStack: vi.fn(),
  mockSessionManager: { emitPrUpdate: vi.fn(), hasPrUpdateListeners: vi.fn(() => true) },
}));

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {} as never, db: currentDb }),
}));

vi.mock('$common/github/pr_status_service.js', () => ({
  refreshPrStatus: refreshPrStatusFromApi,
}));

// The GitHub calls are replaced. The guard and refresh logic in the remote functions is real.
vi.mock('$common/github/stack_merge.js', () => ({
  fetchStackMergeInfo,
  isBranchHeadOfOpenPr,
  startAsyncMerge,
  getAsyncMergeResult,
  enableAutoMerge,
  disableAutoMerge,
  writeNativePrStack,
}));

vi.mock('$lib/server/session_context.js', () => ({
  getSessionManager: () => mockSessionManager,
}));

function githubPr(number: number, overrides: Partial<StackMergePrInfo> = {}): StackMergePrInfo {
  return {
    id: `PR_${number}`,
    number,
    title: `PR ${number}`,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-${number}`,
    baseRefName: number === 1 ? 'main' : `branch-${number - 1}`,
    headRefOid: String(number).repeat(40).slice(0, 40),
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    checkState: 'SUCCESS',
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    autoMerge: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    nativeStack: null,
    ...overrides,
  };
}

function info(prs: StackMergePrInfo[], native: boolean): StackMergeInfo {
  return {
    allowedMergeMethods: ['SQUASH'],
    defaultMergeMethod: 'SQUASH',
    prs,
    nativeStack: native
      ? {
          number: 1,
          size: prs.length,
          baseRefName: 'main',
          entries: prs.map((pr, index) => ({ position: index + 1, pr })),
        }
      : null,
  };
}

describe('pr_stack_merge remote functions', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-pr-stack-merge-remote-test-'));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GITHUB_TOKEN = 'token';
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    projectId = getOrCreateProject(currentDb, 'github.com__example__repo', {
      origin: 'created',
    }).id;
    for (const prNumber of [1, 2]) {
      upsertPrStatus(currentDb, {
        prUrl: `https://github.com/example/repo/pull/${prNumber}`,
        owner: 'example',
        repo: 'repo',
        prNumber,
        title: `PR ${prNumber}`,
        state: 'open',
        draft: false,
        lastFetchedAt: new Date().toISOString(),
      });
    }
    refreshPrStatusFromApi.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.GITHUB_TOKEN;
    clearGitHubTokenCache();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('getStackMergeInfo loads the cached PRs from GitHub', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(1), githubPr(2)], true));
    const { getStackMergeInfo } = await import('./pr_stack_merge.remote.js');

    const result = await invokeQuery(getStackMergeInfo, { projectId, prNumbers: [1, 2] });

    expect(result.nativeStack?.number).toBe(1);
    expect(fetchStackMergeInfo).toHaveBeenCalledWith('example', 'repo', [1, 2]);
  });

  test('getStackMergeInfo rejects a PR that is not cached', async () => {
    const { getStackMergeInfo } = await import('./pr_stack_merge.remote.js');

    await expect(
      invokeQuery(getStackMergeInfo, { projectId, prNumbers: [1, 42] })
    ).rejects.toMatchObject({ status: 404 });
    expect(fetchStackMergeInfo).not.toHaveBeenCalled();
  });

  test('creates a native stack from a valid open chain and refreshes its PRs', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(1), githubPr(2)], false));
    const { updateStackMembership } = await import('./pr_stack_merge.remote.js');

    await invokeCommand(updateStackMembership, {
      projectId,
      prNumbers: [1, 2],
      stackNumber: null,
      selectedPrNumbers: [1, 2],
    });

    expect(writeNativePrStack).toHaveBeenCalledWith('example', 'repo', null, [1, 2]);
    expect(refreshPrStatusFromApi).toHaveBeenCalledTimes(2);
  });

  test('appends only PRs above the existing native tip', async () => {
    const first = githubPr(1);
    fetchStackMergeInfo.mockResolvedValue({
      ...info([first], true),
      prs: [first, githubPr(2)],
    });
    const { updateStackMembership } = await import('./pr_stack_merge.remote.js');

    await invokeCommand(updateStackMembership, {
      projectId,
      prNumbers: [1, 2],
      stackNumber: 1,
      selectedPrNumbers: [2],
    });

    expect(writeNativePrStack).toHaveBeenCalledWith('example', 'repo', 1, [2]);
  });

  test('rejects a stale selection before updating GitHub', async () => {
    fetchStackMergeInfo.mockResolvedValue(
      info([githubPr(1), githubPr(2, { state: 'CLOSED' })], false)
    );
    const { updateStackMembership } = await import('./pr_stack_merge.remote.js');

    await expect(
      invokeCommand(updateStackMembership, {
        projectId,
        prNumbers: [1, 2],
        stackNumber: null,
        selectedPrNumbers: [1, 2],
      })
    ).rejects.toMatchObject({ status: 409 });

    expect(writeNativePrStack).not.toHaveBeenCalled();
  });

  test('startStackMerge merges the top PR of a native stack with its head SHA', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(2, { nativeStack: null })], true));
    startAsyncMerge.mockResolvedValue({ status: 'pending', uuid: 'abc', message: null, sha: null });
    const { startStackMerge } = await import('./pr_stack_merge.remote.js');

    const result = await invokeCommand(startStackMerge, {
      projectId,
      prNumber: 2,
      refreshPrNumbers: [1, 2],
      mergeMethod: 'SQUASH',
    });

    expect(result).toEqual({ status: 'pending', uuid: 'abc', message: null, sha: null });
    expect(isBranchHeadOfOpenPr).not.toHaveBeenCalled();
    expect(startAsyncMerge).toHaveBeenCalledWith('example', 'repo', 2, {
      mergeMethod: 'SQUASH',
      expectedHeadSha: githubPr(2).headRefOid,
    });
    // A pending merge does not refresh the cache yet.
    expect(refreshPrStatusFromApi).not.toHaveBeenCalled();
  });

  test('startStackMerge refuses a PR stacked on another open PR outside a native stack', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(2)], false));
    isBranchHeadOfOpenPr.mockResolvedValue(true);
    const { startStackMerge } = await import('./pr_stack_merge.remote.js');

    await expect(
      invokeCommand(startStackMerge, { projectId, prNumber: 2, refreshPrNumbers: [] })
    ).rejects.toMatchObject({ status: 400 });
    expect(isBranchHeadOfOpenPr).toHaveBeenCalledWith('example', 'repo', 'branch-1');
    expect(startAsyncMerge).not.toHaveBeenCalled();
  });

  test('startStackMerge merges the bottom PR of an inferred stack', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(1)], false));
    isBranchHeadOfOpenPr.mockResolvedValue(false);
    startAsyncMerge.mockResolvedValue({ status: 'merged', uuid: null, message: null, sha: 'x' });
    const { startStackMerge } = await import('./pr_stack_merge.remote.js');

    const result = await invokeCommand(startStackMerge, {
      projectId,
      prNumber: 1,
      refreshPrNumbers: [1],
    });

    expect(result.status).toBe('merged');
    expect(refreshPrStatusFromApi).toHaveBeenCalledWith(
      currentDb,
      'https://github.com/example/repo/pull/1'
    );
    expect(mockSessionManager.emitPrUpdate).toHaveBeenCalledWith(
      ['https://github.com/example/repo/pull/1'],
      [projectId]
    );
  });

  test('startStackMerge refuses a PR that is not open on GitHub', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(1, { state: 'MERGED' })], false));
    const { startStackMerge } = await import('./pr_stack_merge.remote.js');

    await expect(
      invokeCommand(startStackMerge, { projectId, prNumber: 1, refreshPrNumbers: [] })
    ).rejects.toMatchObject({ status: 400 });
    expect(startAsyncMerge).not.toHaveBeenCalled();
  });

  test('getStackMergeResult refreshes every covered PR when the merge is final', async () => {
    getAsyncMergeResult.mockResolvedValue({
      status: 'enqueued',
      uuid: 'abc',
      message: null,
      sha: null,
    });
    const { getStackMergeResult } = await import('./pr_stack_merge.remote.js');

    const result = await invokeCommand(getStackMergeResult, {
      projectId,
      prNumber: 2,
      refreshPrNumbers: [1, 2],
      uuid: 'abc',
    });

    expect(result.status).toBe('enqueued');
    expect(getAsyncMergeResult).toHaveBeenCalledWith('example', 'repo', 2, 'abc');
    expect(refreshPrStatusFromApi).toHaveBeenCalledTimes(2);
  });

  test('setStackAutoMerge turns on stack auto-merge for a native stack', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(2)], true));
    const { setStackAutoMerge } = await import('./pr_stack_merge.remote.js');

    await invokeCommand(setStackAutoMerge, {
      projectId,
      prNumber: 2,
      refreshPrNumbers: [1, 2],
      enabled: true,
      mergeMethod: 'SQUASH',
    });

    expect(enableAutoMerge).toHaveBeenCalledWith('PR_2', {
      mergeMethod: 'SQUASH',
      includeStack: true,
      expectedHeadOid: githubPr(2).headRefOid,
    });
  });

  test('setStackAutoMerge refuses auto-merge on a PR stacked outside a native stack', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(2)], false));
    isBranchHeadOfOpenPr.mockResolvedValue(true);
    const { setStackAutoMerge } = await import('./pr_stack_merge.remote.js');

    await expect(
      invokeCommand(setStackAutoMerge, {
        projectId,
        prNumber: 2,
        refreshPrNumbers: [],
        enabled: true,
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(enableAutoMerge).not.toHaveBeenCalled();
  });

  test('setStackAutoMerge turns off the stack request', async () => {
    fetchStackMergeInfo.mockResolvedValue(info([githubPr(2)], true));
    const { setStackAutoMerge } = await import('./pr_stack_merge.remote.js');

    await invokeCommand(setStackAutoMerge, {
      projectId,
      prNumber: 2,
      refreshPrNumbers: [],
      enabled: false,
    });

    expect(disableAutoMerge).toHaveBeenCalledWith('PR_2', { includeStack: true });
  });

  test('commands need a GitHub token', async () => {
    delete process.env.GITHUB_TOKEN;
    clearGitHubTokenCache();
    const { startStackMerge } = await import('./pr_stack_merge.remote.js');

    await expect(
      invokeCommand(startStackMerge, { projectId, prNumber: 1, refreshPrNumbers: [] })
    ).rejects.toMatchObject({ status: 400 });
  });
});
