import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { clearGitHubTokenCache } from '$common/github/token.js';
import type { DraftPreparationRunner } from '$lib/server/draft_preparation.js';
import { setDraftPreparationRunner } from '$lib/server/session_context.js';
import { invokeCommand } from '$lib/test-utils/invoke_command.js';
import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import {
  getPrDraftPreparation,
  requestPrDraftPreparations,
  updatePrDraftPreparation,
} from '$tim/db/pr_draft_preparation.js';
import { enrollPrShepherd, getPrShepherd } from '$tim/db/pr_shepherd.js';
import { getPrStatusByUrl, upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

const { refreshPrStatus, setPullRequestDraftState, shepherdPrsRefresh } = vi.hoisted(() => ({
  refreshPrStatus: vi.fn(),
  setPullRequestDraftState: vi.fn(),
  shepherdPrsRefresh: vi.fn(),
}));

let currentDb: Database;

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: { githubUsername: 'me' } as never,
    db: currentDb,
  }),
}));

vi.mock('$common/github/pr_status_service.js', async () => {
  const actual = await vi.importActual<typeof import('$common/github/pr_status_service.js')>(
    '$common/github/pr_status_service.js'
  );
  return { ...actual, refreshPrStatus };
});

vi.mock('$common/github/pull_requests.js', async () => {
  const actual = await vi.importActual<typeof import('$common/github/pull_requests.js')>(
    '$common/github/pull_requests.js'
  );
  return { ...actual, setPullRequestDraftState };
});

vi.mock('$lib/remote/project_prs.remote.js', () => ({
  getShepherdPrs: () => ({ refresh: shepherdPrsRefresh }),
  getProjectPrs: () => ({ refresh: vi.fn() }),
}));

describe('pr_shepherd remote functions', () => {
  const originalToken = process.env.GITHUB_TOKEN;
  let tempDir: string;
  let projectId: number;

  function addPr(prNumber: number, options: { author?: string; state?: string } = {}): void {
    upsertPrStatus(currentDb, {
      prUrl: `https://github.com/example/repo/pull/${prNumber}`,
      owner: 'example',
      repo: 'repo',
      prNumber,
      title: `PR ${prNumber}`,
      author: options.author ?? 'me',
      state: options.state ?? 'open',
      draft: true,
      lastFetchedAt: new Date().toISOString(),
    });
  }

  async function markReady(prNumber: number): Promise<{ draft: false }> {
    const { markPrReadyForReview } = await import('./pr_shepherd.remote.js');
    return invokeCommand(markPrReadyForReview, { projectId, prNumber });
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-pr-shepherd-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    projectId = getOrCreateProject(currentDb, 'github.com__example__repo', {
      origin: 'created',
    }).id;
    refreshPrStatus.mockReset();
    setPullRequestDraftState.mockReset();
    shepherdPrsRefresh.mockReset();
    process.env.GITHUB_TOKEN = 'token';
    clearGitHubTokenCache();
  });

  afterEach(() => {
    currentDb.close(false);
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    clearGitHubTokenCache();
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('marks the PR ready on GitHub and refreshes the cached status and the list', async () => {
    addPr(1);
    setPullRequestDraftState.mockResolvedValueOnce(true);

    await expect(markReady(1)).resolves.toEqual({ draft: false });

    expect(setPullRequestDraftState).toHaveBeenCalledWith('example', 'repo', 1, false);
    expect(refreshPrStatus).toHaveBeenCalledWith(
      currentDb,
      'https://github.com/example/repo/pull/1'
    );
    expect(shepherdPrsRefresh).toHaveBeenCalled();
  });

  test('adds the PR to the shepherd list and the shepherd bot', async () => {
    addPr(1);
    setPullRequestDraftState.mockResolvedValueOnce(true);

    await markReady(1);

    const id = getPrStatusByUrl(currentDb, 'https://github.com/example/repo/pull/1')!.status.id;
    const shepherd = getPrShepherd(currentDb, id);
    expect(shepherd?.source).toBe('auto');
    expect(shepherd?.removed_at).toBeNull();
    expect(shepherd?.bot_enabled_at).not.toBeNull();
  });

  test('succeeds and updates the list when only the status refresh fails', async () => {
    addPr(1);
    setPullRequestDraftState.mockResolvedValueOnce(true);
    refreshPrStatus.mockRejectedValueOnce(new Error('rate limited'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(markReady(1)).resolves.toEqual({ draft: false });

    expect(shepherdPrsRefresh).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('reports an error when GitHub refuses the change', async () => {
    addPr(1);
    setPullRequestDraftState.mockResolvedValueOnce(false);

    await expect(markReady(1)).rejects.toMatchObject({ status: 502 });

    expect(refreshPrStatus).not.toHaveBeenCalled();
    expect(shepherdPrsRefresh).not.toHaveBeenCalled();
  });

  test('requires a GitHub token', async () => {
    addPr(1);
    delete process.env.GITHUB_TOKEN;
    clearGitHubTokenCache();

    await expect(markReady(1)).rejects.toMatchObject({ status: 400 });

    expect(setPullRequestDraftState).not.toHaveBeenCalled();
  });

  test('rejects PRs by another author, closed PRs, and unknown PRs', async () => {
    addPr(2, { author: 'someone-else' });
    addPr(3, { state: 'closed' });

    await expect(markReady(2)).rejects.toMatchObject({ status: 400 });
    await expect(markReady(3)).rejects.toMatchObject({ status: 400 });
    await expect(markReady(404)).rejects.toMatchObject({ status: 404 });

    expect(setPullRequestDraftState).not.toHaveBeenCalled();
  });

  test('queues an open draft once and wakes the preparation runner', async () => {
    const url = 'https://github.com/example/repo/pull/1';
    addPr(1);
    addPr(2, { author: 'someone-else' });
    recordWorkspace(currentDb, { projectId, workspacePath: tempDir, workspaceType: 'primary' });
    const pr = getPrStatusByUrl(currentDb, url)!;
    refreshPrStatus.mockResolvedValue(pr);
    const kick = vi.fn();
    setDraftPreparationRunner({ kick } as unknown as DraftPreparationRunner);
    const { prepareDraftPr } = await import('./pr_shepherd.remote.js');
    const prepare = (prNumber: number): Promise<void> =>
      invokeCommand(prepareDraftPr, { projectId, prNumber });

    try {
      await expect(prepare(2)).rejects.toMatchObject({ status: 400 });
      expect(refreshPrStatus).not.toHaveBeenCalled();
      await prepare(1);
      const queued = getPrDraftPreparation(currentDb, pr.status.id);
      expect(queued).toMatchObject({ project_id: projectId, state: 'requested', plan_uuid: null });
      await prepare(1);
      expect(getPrDraftPreparation(currentDb, pr.status.id)).toEqual(queued);
      expect(kick).toHaveBeenCalled();
      expect(shepherdPrsRefresh).toHaveBeenCalled();
    } finally {
      setDraftPreparationRunner(null);
    }
  });

  test('retries a failed draft preparation and wakes the runner', async () => {
    addPr(1);
    const id = getPrStatusByUrl(currentDb, 'https://github.com/example/repo/pull/1')!.status.id;
    enrollPrShepherd(currentDb, id, 'auto');
    requestPrDraftPreparations(currentDb, {
      prStatusIds: [id],
      projectId,
      planUuid: null,
      batchId: 'batch',
      agentEndedAt: new Date().toISOString(),
    });
    const kick = vi.fn();
    setDraftPreparationRunner({ kick } as unknown as DraftPreparationRunner);
    const { retryPrDraftPreparation } = await import('./pr_shepherd.remote.js');
    const retry = (): Promise<void> =>
      invokeCommand(retryPrDraftPreparation, { projectId, prNumber: 1 });

    try {
      await expect(retry()).rejects.toMatchObject({ status: 400 });
      expect(kick).not.toHaveBeenCalled();

      updatePrDraftPreparation(currentDb, id, { state: 'failed', error: 'No review' });
      await retry();
      expect(getPrDraftPreparation(currentDb, id)).toMatchObject({
        state: 'requested',
        error: null,
      });
      expect(kick).toHaveBeenCalledTimes(1);
      expect(shepherdPrsRefresh).toHaveBeenCalled();
    } finally {
      setDraftPreparationRunner(null);
    }
  });
});
