import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../logging.js', () => ({
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../logging/tunnel_client.js', () => ({
  isTunnelActive: vi.fn(),
}));

vi.mock('../../common/git.js', () => ({
  getGitRoot: vi.fn(),
  getUsingJj: vi.fn(),
}));

vi.mock('../../common/github/app_auth.js', () => ({
  getGitHubAppInstallationTokenForOwner: vi.fn(),
}));

vi.mock('../../common/github/identifiers.js', () => ({
  parsePrOrIssueNumber: vi.fn(),
}));

vi.mock('../../common/github/pull_requests.js', () => ({
  addIssueCommentReaction: vi.fn(),
  findPullRequestCommentByMarker: vi.fn(),
  parseOwnerRepoFromRepositoryId: vi.fn(),
  postPullRequestComment: vi.fn(),
  removeIssueLabel: vi.fn(),
  updatePullRequestComment: vi.fn(),
}));

vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

vi.mock('../db/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/database.js')>()),
  getDatabase: vi.fn(),
}));

vi.mock('../db/pr_status.js', () => ({
  getLinkedPlansByPrUrl: vi.fn(),
}));

vi.mock('../db/project_settings.js', () => ({
  getProjectSetting: vi.fn(),
}));

vi.mock('./review_guide_auto_review.js', () => ({
  runAutomaticPrReview: vi.fn(),
}));

vi.mock('../executors/index.js', async () => {
  const actual =
    await vi.importActual<typeof import('../executors/index.js')>('../executors/index.js');
  return {
    ...actual,
    buildExecutorAndLog: vi.fn(),
  };
});

vi.mock('../assignments/workspace_identifier.js', () => ({
  getRepositoryIdentity: vi.fn(),
}));

vi.mock('../workspace/workspace_auto_selector.js', () => ({
  WorkspaceAutoSelector: class {},
}));

vi.mock('../workspace/workspace_lock.js', () => ({
  WorkspaceLock: {
    acquireLock: vi.fn(),
    setupCleanupHandlers: vi.fn(),
  },
}));

vi.mock('../headless.js', () => ({
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: { callback: () => Promise<void> }) =>
    options.callback()
  ),
  updateHeadlessSessionInfo: vi.fn(),
}));

vi.mock('../utils/pr_context_gathering.js', () => ({
  gatherPrContext: vi.fn(),
  checkoutPrBranch: vi.fn(),
  resolvePrUrl: vi.fn(),
}));

vi.mock('./review_workflow.js', () => ({
  loadCustomReviewInstructions: vi.fn(),
  resolveProjectContextForRepo: vi.fn(),
}));

import { getGitRoot, getUsingJj } from '../../common/git.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { getGitHubAppInstallationTokenForOwner } from '../../common/github/app_auth.js';
import { parsePrOrIssueNumber } from '../../common/github/identifiers.js';
import {
  addIssueCommentReaction,
  findPullRequestCommentByMarker,
  parseOwnerRepoFromRepositoryId,
  postPullRequestComment,
  removeIssueLabel,
  updatePullRequestComment,
} from '../../common/github/pull_requests.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase, openDatabase } from '../db/database.js';
import {
  createPrReviewGuideRun,
  getPrReviewGuideRun,
  type PrReviewGuideRunRow,
} from '../db/pr_review_guide_run.js';
import { getLinkedPlansByPrUrl } from '../db/pr_status.js';
import { getProjectSetting } from '../db/project_settings.js';
import { withReviewQueue } from './review_queue.js';
import { runAutomaticPrReview } from './review_guide_auto_review.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { gatherPrContext, checkoutPrBranch, resolvePrUrl } from '../utils/pr_context_gathering.js';
import { loadCustomReviewInstructions, resolveProjectContextForRepo } from './review_workflow.js';
import {
  buildGuideCommentBody,
  formatAutoReviewStatus,
  handlePrReviewGuideCommentCommand,
} from './review_guide_comment.js';

const mockGetGitRoot = vi.mocked(getGitRoot);
const mockGetUsingJj = vi.mocked(getUsingJj);
const mockLog = vi.mocked(log);
const mockWarn = vi.mocked(warn);
const mockIsTunnelActive = vi.mocked(isTunnelActive);
const mockGetGitHubAppInstallationTokenForOwner = vi.mocked(getGitHubAppInstallationTokenForOwner);
const mockParsePrOrIssueNumber = vi.mocked(parsePrOrIssueNumber);
const mockAddIssueCommentReaction = vi.mocked(addIssueCommentReaction);
const mockRemoveIssueLabel = vi.mocked(removeIssueLabel);
const mockFindPullRequestCommentByMarker = vi.mocked(findPullRequestCommentByMarker);
const mockParseOwnerRepoFromRepositoryId = vi.mocked(parseOwnerRepoFromRepositoryId);
const mockPostPullRequestComment = vi.mocked(postPullRequestComment);
const mockUpdatePullRequestComment = vi.mocked(updatePullRequestComment);
const mockLoadEffectiveConfig = vi.mocked(loadEffectiveConfig);
const mockGetDatabase = vi.mocked(getDatabase);
const mockGetLinkedPlansByPrUrl = vi.mocked(getLinkedPlansByPrUrl);
const mockGetProjectSetting = vi.mocked(getProjectSetting);
const mockRunAutomaticPrReview = vi.mocked(runAutomaticPrReview);
const mockBuildExecutorAndLog = vi.mocked(buildExecutorAndLog);
const mockGetRepositoryIdentity = vi.mocked(getRepositoryIdentity);
const mockRunWithHeadlessAdapterIfEnabled = vi.mocked(runWithHeadlessAdapterIfEnabled);
const mockUpdateHeadlessSessionInfo = vi.mocked(updateHeadlessSessionInfo);
const mockGatherPrContext = vi.mocked(gatherPrContext);
const mockCheckoutPrBranch = vi.mocked(checkoutPrBranch);
const mockResolvePrUrl = vi.mocked(resolvePrUrl);
const mockLoadCustomReviewInstructions = vi.mocked(loadCustomReviewInstructions);
const mockResolveProjectContextForRepo = vi.mocked(resolveProjectContextForRepo);

function makeCommand(config?: string) {
  return {
    parent: {
      opts: () => ({ config }),
    },
  } as any;
}

describe('review_guide_comment', () => {
  let tempDir: string;
  let db: Database;
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  let mergeBaseSha: string;
  let mainTipSha: string;
  let capturedPrompt = '';
  let spawnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async (): Promise<void> => {
    vi.clearAllMocks();
    capturedPrompt = '';
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-guide-comment-'));
    process.env.XDG_CONFIG_HOME = tempDir;
    await $`git init -q --initial-branch=main`.cwd(tempDir);
    await $`git config user.email test@example.com`.cwd(tempDir);
    await $`git config user.name Test`.cwd(tempDir);
    await $`git -c commit.gpgsign=false commit -qm base --allow-empty`.cwd(tempDir);
    mergeBaseSha = (await $`git rev-parse HEAD`.cwd(tempDir).text()).trim();
    await $`git checkout -qb feature/review-guide`.cwd(tempDir);
    await fs.writeFile(path.join(tempDir, 'feature.ts'), 'export const feature = true;\n');
    await $`git add feature.ts`.cwd(tempDir);
    await $`git -c commit.gpgsign=false commit -qm feature`.cwd(tempDir);
    const headSha = (await $`git rev-parse HEAD`.cwd(tempDir).text()).trim();
    await $`git checkout -q main`.cwd(tempDir);
    await fs.writeFile(path.join(tempDir, 'main-only.ts'), 'export const mainOnly = true;\n');
    await $`git add main-only.ts`.cwd(tempDir);
    await $`git -c commit.gpgsign=false commit -qm "Advance main"`.cwd(tempDir);
    mainTipSha = (await $`git rev-parse HEAD`.cwd(tempDir).text()).trim();
    await $`git update-ref refs/remotes/origin/main ${mainTipSha}`.cwd(tempDir);

    db = openDatabase(':memory:');
    mockGetDatabase.mockReturnValue(db);
    mockGetGitRoot.mockResolvedValue(tempDir);
    mockGetUsingJj.mockResolvedValue(true);
    mockIsTunnelActive.mockReturnValue(false);
    mockResolvePrUrl.mockResolvedValue('https://github.com/acme/repo/pull/42');
    mockParsePrOrIssueNumber.mockResolvedValue({ owner: 'acme', repo: 'repo', number: 42 });
    mockGetGitHubAppInstallationTokenForOwner.mockResolvedValue('app-installation-token');
    mockLoadEffectiveConfig.mockResolvedValue({
      terminalInput: true,
      review: {},
      githubWebhooks: { reviewGuideComments: true },
      executors: {},
    } as any);
    mockGatherPrContext.mockResolvedValue({
      prStatus: {
        id: 99,
        title: 'PR title',
        author: 'alice',
      },
      prUrl: 'https://github.com/acme/repo/pull/42',
      prNumber: 42,
      owner: 'acme',
      repo: 'repo',
      baseBranch: 'main',
      baseSha: mainTipSha,
      headBranch: 'feature/review-guide',
      headSha,
    } as any);
    mockGetLinkedPlansByPrUrl.mockReturnValue(new Map());
    mockResolveProjectContextForRepo.mockResolvedValue({ repoRoot: tempDir, projectId: 7 });
    mockGetProjectSetting.mockReturnValue({ enabled: true });
    mockRunAutomaticPrReview.mockResolvedValue({
      reviewId: 1,
      issueCount: 0,
      githubReviewUrl: null,
      inlineCount: 0,
      appendedCount: 0,
    });
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: 'github:acme/repo',
    } as any);
    mockParseOwnerRepoFromRepositoryId.mockReturnValue({ owner: 'acme', repo: 'repo' });
    mockFindPullRequestCommentByMarker.mockResolvedValue(null);
    mockAddIssueCommentReaction.mockResolvedValue(undefined);
    mockCheckoutPrBranch.mockImplementation(async (): Promise<string> => {
      await $`git checkout -q --detach feature/review-guide`.cwd(tempDir);
      return (await $`git rev-parse HEAD`.cwd(tempDir).text()).trim();
    });
    mockLoadCustomReviewInstructions.mockResolvedValue('');
    mockPostPullRequestComment.mockResolvedValue({ id: 123, htmlUrl: 'https://comment/123' });
    mockUpdatePullRequestComment.mockResolvedValue({ id: 123, htmlUrl: 'https://comment/123' });
    spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue({
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('2 files changed, 45 insertions(+)\n'));
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      exited: Promise.resolve(0),
    } as any);
    mockBuildExecutorAndLog.mockReturnValue({
      execute: vi.fn(async (prompt: string) => {
        capturedPrompt = prompt;
        const match = prompt.match(/Write the finished markdown comment .* to:\n`([^`]+)`/);
        if (!match) {
          throw new Error('Prompt did not include an output path');
        }
        await fs.mkdir(path.dirname(match[1]), { recursive: true });
        await fs.writeFile(match[1], '## Review Guide\n\nGenerated guide.\n', 'utf8');
      }),
    } as any);
  });

  afterEach(async (): Promise<void> => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    spawnSpy.mockRestore();
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('uses the merge base for the prompt and jj stats when the PR is behind main', async (): Promise<void> => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', force: true },
      makeCommand()
    );

    expect(mockCheckoutPrBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: 'feature/review-guide',
        baseBranch: 'main',
        prNumber: 42,
        cwd: tempDir,
      })
    );
    expect(mockGetUsingJj).toHaveBeenCalledWith(tempDir);
    expect(spawnSpy).toHaveBeenCalledWith(
      [
        'jj',
        'diff',
        '--stat',
        '-f',
        mergeBaseSha,
        'all() ~ (glob:"**/*.spec.*" | glob:"**/*.test.*" | prefix-glob:"**/*_test_*" | prefix-glob:"**/*_fixture*")',
      ],
      expect.objectContaining({ cwd: tempDir })
    );
    expect(mockGetGitHubAppInstallationTokenForOwner).toHaveBeenCalledWith('acme');
    expect(mockFindPullRequestCommentByMarker).toHaveBeenCalledWith(
      'acme',
      'repo',
      42,
      '<!-- tim:pr-review-guide -->',
      { authToken: 'app-installation-token' }
    );
    expect(mockPostPullRequestComment).toHaveBeenCalledWith(
      'acme',
      'repo',
      42,
      expect.stringContaining('Generated guide.'),
      { authToken: 'app-installation-token' }
    );
    expect(mockLog).toHaveBeenCalledWith('## Review Guide\n\nGenerated guide.');
    expect(capturedPrompt).toContain('Repository is git-based');
    expect(capturedPrompt).toContain(`git diff '${mergeBaseSha}' HEAD`);
    expect(capturedPrompt).toContain(`- Base SHA: ${mergeBaseSha}`);
    expect(capturedPrompt).not.toContain(mainTipSha);
    expect(capturedPrompt).not.toContain('git merge-base');
    expect(capturedPrompt).toContain('Precomputed non-test change stats');
    expect(capturedPrompt).toContain('2 files changed, 45 insertions(+)');
    expect(capturedPrompt).toContain('### Non-test change stats');
    expect(capturedPrompt).not.toContain('Repository is jj-based');
    expect(capturedPrompt).not.toContain('jj diff');
  });

  test('uses the merge base in Git workspaces when the PR is behind main', async (): Promise<void> => {
    mockGetUsingJj.mockResolvedValue(false);

    await handlePrReviewGuideCommentCommand('42', { dryRun: true }, makeCommand());

    expect(capturedPrompt).toContain(`git diff '${mergeBaseSha}' HEAD`);
    expect(capturedPrompt).not.toContain(mainTipSha);
    expect(spawnSpy).not.toHaveBeenCalled();
    const changedFiles = (
      await $`git diff ${mergeBaseSha} HEAD --name-only`.cwd(tempDir).text()
    ).trim();
    expect(changedFiles).toBe('feature.ts');
  });

  test('stops before generation when the merge base cannot be resolved', async (): Promise<void> => {
    await $`git update-ref -d refs/remotes/origin/main`.cwd(tempDir);

    await expect(handlePrReviewGuideCommentCommand('42', {}, makeCommand())).rejects.toThrow(
      'Failed to resolve PR review guide comment merge base from origin/main'
    );

    expect(mockBuildExecutorAndLog).not.toHaveBeenCalled();
    expect(mockPostPullRequestComment).not.toHaveBeenCalled();
    expect(mockUpdatePullRequestComment).not.toHaveBeenCalled();
  });

  test('wraps comment generation in a headless review-guide session with PR metadata', async () => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', force: true },
      makeCommand()
    );

    expect(mockRunWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        command: 'review-guide-comment',
        interactive: true,
      })
    );
    expect(mockUpdateHeadlessSessionInfo).toHaveBeenCalledWith({
      linkedPrUrl: 'https://github.com/acme/repo/pull/42',
      linkedPrNumber: 42,
      linkedPrTitle: 'PR title',
      linkedPlanId: undefined,
      linkedPlanUuid: undefined,
      linkedPlanTitle: undefined,
    });
  });

  test('does not create a headless adapter when tunnel mode is active', async () => {
    mockIsTunnelActive.mockReturnValue(true);

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', force: true },
      makeCommand()
    );

    expect(mockRunWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        command: 'review-guide-comment',
        interactive: true,
      })
    );
  });

  test('dry run logs the guide without posting', async () => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', dryRun: true },
      makeCommand()
    );

    expect(mockFindPullRequestCommentByMarker).not.toHaveBeenCalled();
    expect(mockPostPullRequestComment).not.toHaveBeenCalled();
    expect(mockUpdatePullRequestComment).not.toHaveBeenCalled();
    expect(mockLog).toHaveBeenCalledWith('## Review Guide\n\nGenerated guide.');
    expect(mockLog).toHaveBeenCalledWith('Dry run: not posting review guide comment.');
  });

  test.each([false, true])(
    'passes the provider to all executors with reviewOnly=%s',
    async (reviewOnly: boolean): Promise<void> => {
      const originalProvider = process.env.TIM_CODEX_MODEL_PROVIDER;
      mockLoadEffectiveConfig.mockResolvedValue({
        reviewGuideComments: { modelProvider: 'custom-provider' },
        environment: { OTHER_VALUE: 'kept' },
      });
      await handlePrReviewGuideCommentCommand(
        '42',
        { dryRun: true, postReview: true, reviewOnly },
        makeCommand()
      );
      const environment = {
        OTHER_VALUE: 'kept',
        TIM_CODEX_MODEL_PROVIDER: { value: 'custom-provider', precedence: 'override-dotenv' },
      };
      expect(mockRunAutomaticPrReview).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ environment }),
        })
      );
      if (!reviewOnly) {
        expect(mockBuildExecutorAndLog).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            timEnvironment: expect.objectContaining({ environment }),
          }),
          expect.objectContaining({ environment }),
          expect.any(Object)
        );
      }
      expect(process.env.TIM_CODEX_MODEL_PROVIDER).toBe(originalProvider);
    }
  );

  test('manual generation does not require githubWebhooks.reviewGuideComments', async () => {
    mockLoadEffectiveConfig.mockResolvedValue({
      terminalInput: true,
      review: {},
      executors: {},
    } as any);

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', force: true },
      makeCommand()
    );

    expect(mockGatherPrContext).toHaveBeenCalled();
    expect(mockPostPullRequestComment).toHaveBeenCalledWith(
      'acme',
      'repo',
      42,
      expect.stringContaining('Generated guide.'),
      { authToken: 'app-installation-token' }
    );
    expect(mockLog).toHaveBeenCalledWith('## Review Guide\n\nGenerated guide.');
  });

  test('force updates the existing guide comment with a timestamp footer', async () => {
    mockFindPullRequestCommentByMarker.mockResolvedValue({
      id: 456,
      htmlUrl: 'https://comment/456',
    });

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', force: true },
      makeCommand()
    );

    expect(mockPostPullRequestComment).not.toHaveBeenCalled();
    expect(mockUpdatePullRequestComment).toHaveBeenCalledWith(
      'acme',
      'repo',
      456,
      expect.stringContaining('Generated guide.'),
      { authToken: 'app-installation-token' }
    );
    const body = mockUpdatePullRequestComment.mock.calls[0]?.[3] ?? '';
    expect(body).toContain('<!-- tim:pr-review-guide -->');
    expect(body).toMatch(/<sub>Updated at \d{4}-\d{2}-\d{2}T/);
    expect(mockLog).toHaveBeenCalledWith(
      'Updated review guide comment for https://github.com/acme/repo/pull/42: https://comment/123'
    );
  });
  test('does not post a review when the project setting does not enable it', async () => {
    await handlePrReviewGuideCommentCommand('42', { executor: 'codex-cli' }, makeCommand());

    expect(mockGetProjectSetting).toHaveBeenCalledWith(db, 7, 'reviewGuideComment');
    expect(mockRunAutomaticPrReview).not.toHaveBeenCalled();
    expect(mockPostPullRequestComment).toHaveBeenCalled();
  });

  test('posts a review alongside the comment when the project setting enables it', async () => {
    mockGetProjectSetting.mockReturnValue({ enabled: true, postReview: true });

    await handlePrReviewGuideCommentCommand('42', { executor: 'codex-cli' }, makeCommand());

    const headSha = (await $`git rev-parse HEAD`.cwd(tempDir).text()).trim();
    expect(mockRunAutomaticPrReview).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 7,
        prStatusId: 99,
        baseDir: tempDir,
        baseSha: mergeBaseSha,
        reviewedSha: headSha,
        authToken: 'app-installation-token',
        metadata: expect.objectContaining({ prUrl: 'https://github.com/acme/repo/pull/42' }),
      })
    );
    expect(mockPostPullRequestComment).toHaveBeenCalled();
  });

  test('the --no-post-review option overrides the project setting', async () => {
    mockGetProjectSetting.mockReturnValue({ enabled: true, postReview: true });

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', postReview: false },
      makeCommand()
    );

    expect(mockRunAutomaticPrReview).not.toHaveBeenCalled();
  });

  test('passes dry run through to the automatic review', async () => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', dryRun: true, postReview: true },
      makeCommand()
    );

    expect(mockRunAutomaticPrReview).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true })
    );
    expect(mockPostPullRequestComment).not.toHaveBeenCalled();
  });

  describe('run records and existing parts', () => {
    const PR_URL = 'https://github.com/acme/repo/pull/42';

    function listRuns(): PrReviewGuideRunRow[] {
      return db
        .query<PrReviewGuideRunRow, []>('SELECT * FROM pr_review_guide_run ORDER BY id')
        .all();
    }

    function addRun(
      guideStatus: PrReviewGuideRunRow['guide_status'],
      reviewStatus: PrReviewGuideRunRow['review_status'],
      pid: number | null = null
    ): number {
      return createPrReviewGuideRun(db, { prUrl: PR_URL, guideStatus, reviewStatus, pid }).id;
    }

    function setGuideOnGitHub(): void {
      mockFindPullRequestCommentByMarker.mockResolvedValue({ id: 456, htmlUrl: 'https://c/456' });
    }

    test('writes the row before the checkout and updates it at each change', async () => {
      const states: Record<string, unknown> = {};
      const record = (name: string): void => {
        const { guide_status, review_status, pid } = listRuns()[0];
        states[name] = [guide_status, review_status, pid];
      };
      const checkout = mockCheckoutPrBranch.getMockImplementation()!;
      mockCheckoutPrBranch.mockImplementation(async (...args) => {
        record('checkout');
        return checkout(...args);
      });
      mockRunAutomaticPrReview.mockImplementation(async () => {
        await vi.waitFor(() => expect(listRuns()[0].guide_status).toBe('posted'));
        record('review');
        return {
          reviewId: 1,
          issueCount: 0,
          githubReviewUrl: null,
          inlineCount: 0,
          appendedCount: 0,
        };
      });
      mockPostPullRequestComment.mockImplementation(async () => {
        states.guide = listRuns()[0].guide_status;
        return { id: 123, htmlUrl: null };
      });

      await handlePrReviewGuideCommentCommand('42', { postReview: true }, makeCommand());
      record('end');

      expect(states).toEqual({
        checkout: ['queued', 'queued', process.pid],
        guide: 'running',
        review: ['posted', 'running', process.pid],
        end: ['posted', 'posted', process.pid],
      });
      expect(listRuns()).toHaveLength(1);
    });

    test('takes over the row from --run-id and does not count it as an existing part', async () => {
      const runId = addRun('queued', 'queued');

      await handlePrReviewGuideCommentCommand('42', { runId }, makeCommand());

      expect(mockPostPullRequestComment).toHaveBeenCalledTimes(1);
      // The row wants the review, although the project setting does not.
      expect(mockRunAutomaticPrReview).toHaveBeenCalledTimes(1);
      expect(listRuns()).toEqual([
        expect.objectContaining({
          id: runId,
          pid: process.pid,
          guide_status: 'posted',
          review_status: 'posted',
        }),
      ]);
    });

    test('makes a new row when the --run-id row does not exist', async () => {
      await handlePrReviewGuideCommentCommand('42', { runId: 999 }, makeCommand());

      expect(listRuns()).toEqual([
        expect.objectContaining({ guide_status: 'posted', review_status: null, pid: process.pid }),
      ]);
    });

    test('a dry run writes no row', async () => {
      await handlePrReviewGuideCommentCommand(
        '42',
        { dryRun: true, postReview: true },
        makeCommand()
      );
      expect(listRuns()).toEqual([]);
    });

    test('a failure of only the guide keeps the posted review', async () => {
      mockPostPullRequestComment.mockRejectedValue(new Error('comment exploded'));

      await expect(
        handlePrReviewGuideCommentCommand('42', { postReview: true }, makeCommand())
      ).rejects.toThrow('comment exploded');

      expect(listRuns()[0]).toMatchObject({
        guide_status: 'failed',
        review_status: 'posted',
        error: 'comment exploded',
      });
    });

    test('a failure of only the review keeps the posted guide', async () => {
      mockRunAutomaticPrReview.mockRejectedValue(new Error('review exploded'));

      await expect(
        handlePrReviewGuideCommentCommand('42', { postReview: true }, makeCommand())
      ).rejects.toThrow('review exploded');

      expect(listRuns()[0]).toMatchObject({ guide_status: 'posted', review_status: 'failed' });
    });

    test('a checkout failure marks all wanted parts as failed', async () => {
      mockCheckoutPrBranch.mockRejectedValue(new Error('checkout exploded'));

      await expect(
        handlePrReviewGuideCommentCommand('42', { postReview: true }, makeCommand())
      ).rejects.toThrow('checkout exploded');

      expect(listRuns()[0]).toMatchObject({
        guide_status: 'failed',
        review_status: 'failed',
        error: 'checkout exploded',
      });
    });

    test('the error of the review has priority when both parts fail', async () => {
      mockPostPullRequestComment.mockRejectedValue(new Error('comment exploded'));
      mockRunAutomaticPrReview.mockRejectedValue(new Error('review exploded'));

      await expect(
        handlePrReviewGuideCommentCommand('42', { postReview: true }, makeCommand())
      ).rejects.toThrow('comment exploded');

      expect(listRuns()[0]).toMatchObject({
        guide_status: 'failed',
        review_status: 'failed',
        error: 'review exploded',
      });
    });

    test('a missing App token marks the --run-id row as failed', async () => {
      mockGetGitHubAppInstallationTokenForOwner.mockResolvedValue(null as never);
      const runId = addRun(null, 'queued');

      await expect(
        handlePrReviewGuideCommentCommand('42', { runId, reviewOnly: true }, makeCommand())
      ).rejects.toThrow('GitHub App installation token is not configured');

      expect(getPrReviewGuideRun(db, runId)).toMatchObject({
        guide_status: null,
        review_status: 'failed',
        error: expect.stringContaining('GitHub App installation token is not configured'),
      });
    });

    test.each([
      { name: 'the project setting', postReview: undefined },
      { name: '--post-review', postReview: true },
    ])(
      'runs only the review when GitHub has the guide and $name wants a review',
      async ({ postReview }) => {
        mockGetProjectSetting.mockReturnValue({ enabled: true, postReview: true });
        setGuideOnGitHub();

        await handlePrReviewGuideCommentCommand('42', { postReview }, makeCommand());

        expect(mockRunAutomaticPrReview).toHaveBeenCalledTimes(1);
        expect(mockBuildExecutorAndLog).not.toHaveBeenCalled();
        expect(mockPostPullRequestComment).not.toHaveBeenCalled();
        expect(mockUpdatePullRequestComment).not.toHaveBeenCalled();
        expect(listRuns()[0]).toMatchObject({ guide_status: 'posted', review_status: 'posted' });
      }
    );

    test('runs only the guide when the review exists', async () => {
      mockGetProjectSetting.mockReturnValue({ enabled: true, postReview: true });
      addRun(null, 'posted');

      await handlePrReviewGuideCommentCommand('42', {}, makeCommand());

      expect(mockPostPullRequestComment).toHaveBeenCalledTimes(1);
      expect(mockRunAutomaticPrReview).not.toHaveBeenCalled();
      expect(listRuns()[1]).toMatchObject({ guide_status: 'posted', review_status: null });
    });

    test('stops before the checkout when both exist, and does not leave its row queued', async () => {
      setGuideOnGitHub();
      addRun(null, 'running', process.pid);
      const runId = addRun('queued', 'queued');

      await handlePrReviewGuideCommentCommand('42', { runId }, makeCommand());

      expect(mockCheckoutPrBranch).not.toHaveBeenCalled();
      expect(getPrReviewGuideRun(db, runId)).toMatchObject({
        guide_status: 'posted',
        review_status: null,
      });
    });

    test('skips a guide that another live run generates', async () => {
      addRun('running', null, process.pid);

      await handlePrReviewGuideCommentCommand('42', {}, makeCommand());

      expect(mockCheckoutPrBranch).not.toHaveBeenCalled();
      expect(listRuns()).toHaveLength(1);
    });

    test('posts the guide again when a run posted it but GitHub does not have it', async () => {
      addRun('posted', null);

      await handlePrReviewGuideCommentCommand('42', {}, makeCommand());

      expect(mockPostPullRequestComment).toHaveBeenCalledTimes(1);
    });

    test.each([
      { name: '--review-only', options: { reviewOnly: true }, guideUpdates: 0 },
      { name: '--post-review', options: { postReview: true }, guideUpdates: 0 },
      { name: '--force', options: { force: true }, guideUpdates: 1 },
    ])('$name makes a new review when one exists', async ({ options, guideUpdates }) => {
      mockGetProjectSetting.mockReturnValue({ enabled: true, postReview: true });
      setGuideOnGitHub();
      addRun('posted', 'posted');

      await handlePrReviewGuideCommentCommand('42', options, makeCommand());

      expect(mockRunAutomaticPrReview).toHaveBeenCalledTimes(1);
      expect(mockBuildExecutorAndLog).toHaveBeenCalledTimes(guideUpdates);
      expect(listRuns()[1]).toMatchObject({ review_status: 'posted' });
    });
  });

  test('still posts the comment when the review fails, then reports the review error', async () => {
    mockRunAutomaticPrReview.mockRejectedValue(new Error('review exploded'));

    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { executor: 'codex-cli', postReview: true },
        makeCommand()
      )
    ).rejects.toThrow('review exploded');

    expect(mockPostPullRequestComment).toHaveBeenCalled();
  });

  test('reports the comment error and warns about the review when both fail', async () => {
    mockRunAutomaticPrReview.mockRejectedValue(new Error('review exploded'));
    mockPostPullRequestComment.mockRejectedValue(new Error('comment exploded'));

    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { executor: 'codex-cli', postReview: true },
        makeCommand()
      )
    ).rejects.toThrow('comment exploded');

    expect(mockWarn).toHaveBeenCalledWith('Automatic review failed: review exploded');
  });
  test('posts an in-progress status line, then edits it when the review is posted', async () => {
    let finishReview: () => void = () => {};
    mockRunAutomaticPrReview.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishReview = () =>
            resolve({
              reviewId: 1,
              issueCount: 3,
              githubReviewUrl: 'https://review/1',
              inlineCount: 2,
              appendedCount: 1,
            });
        })
    );
    // The review finishes only after the comment is posted.
    mockPostPullRequestComment.mockImplementation(async () => {
      finishReview();
      return { id: 123, htmlUrl: 'https://comment/123' };
    });

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', postReview: true },
      makeCommand()
    );

    const postedBody = mockPostPullRequestComment.mock.calls[0]?.[3] ?? '';
    expect(postedBody).toContain('> ⏳ An automated review is in progress.');
    expect(postedBody).toContain('Generated guide.');

    expect(mockUpdatePullRequestComment).toHaveBeenCalledTimes(1);
    const [owner, repo, commentId, updatedBody, auth] =
      mockUpdatePullRequestComment.mock.calls[0] ?? [];
    expect([owner, repo, commentId, auth]).toEqual([
      'acme',
      'repo',
      123,
      { authToken: 'app-installation-token' },
    ]);
    expect(updatedBody).toBe(
      '<!-- tim:pr-review-guide -->\n> 🔎 The automated review found 3 issues. [View the review](https://review/1).\n\n## Review Guide\n\nGenerated guide.\n'
    );
  });

  test('posts the guide while queued and updates the status when a slot opens', async (): Promise<void> => {
    let release: () => void = (): void => {};
    let entered: () => void = (): void => {};
    const active = new Promise<void>((resolve): void => {
      entered = resolve;
    });
    const blocker = withReviewQueue({
      concurrency: 1,
      run: async (): Promise<void> => {
        entered();
        await new Promise<void>((resolve): void => {
          release = resolve;
        });
      },
    });
    await active;
    mockLoadEffectiveConfig.mockResolvedValue({
      reviewGuideComments: { reviewConcurrency: 1 },
    } as any);
    let finishReview: () => void = (): void => {};
    mockRunAutomaticPrReview.mockImplementation(
      () =>
        new Promise((resolve): void => {
          finishReview = (): void => {
            resolve({
              reviewId: 1,
              issueCount: 0,
              githubReviewUrl: null,
              inlineCount: 0,
              appendedCount: 0,
            });
          };
        })
    );
    const command = handlePrReviewGuideCommentCommand('42', { postReview: true }, makeCommand());
    try {
      await vi.waitFor((): void => {
        expect(mockPostPullRequestComment).toHaveBeenCalledTimes(1);
      });
      expect(mockPostPullRequestComment.mock.calls[0][3]).toContain(
        'The automated review is queued.'
      );
      expect(mockRunAutomaticPrReview).not.toHaveBeenCalled();
      release();
      await vi.waitFor(
        (): void => {
          expect(mockUpdatePullRequestComment.mock.calls[0]?.[3]).toContain(
            'An automated review is in progress.'
          );
        },
        { timeout: 3000 }
      );
      finishReview();
      await command;
      expect(mockUpdatePullRequestComment.mock.calls.at(-1)?.[3]).toContain(
        'The automated review found no issues.'
      );
    } finally {
      release();
      const timer = setInterval((): void => {
        finishReview();
      }, 5);
      await Promise.allSettled([blocker, command]);
      clearInterval(timer);
    }
  });

  test('posts the final status directly when the review finishes first', async () => {
    mockRunAutomaticPrReview.mockResolvedValue({
      reviewId: 1,
      issueCount: 0,
      githubReviewUrl: 'https://review/1',
      inlineCount: 0,
      appendedCount: 0,
    });

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', postReview: true },
      makeCommand()
    );

    const postedBody = mockPostPullRequestComment.mock.calls[0]?.[3] ?? '';
    expect(postedBody).toContain(
      '> ✅ The automated review found no issues. [View the review](https://review/1).'
    );
    expect(mockUpdatePullRequestComment).not.toHaveBeenCalled();
  });

  test('marks the review as failed in the comment when the review fails', async () => {
    let failReview: () => void = () => {};
    mockRunAutomaticPrReview.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failReview = () => reject(new Error('review exploded'));
        })
    );
    mockPostPullRequestComment.mockImplementation(async () => {
      failReview();
      return { id: 123, htmlUrl: 'https://comment/123' };
    });

    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { executor: 'codex-cli', postReview: true },
        makeCommand()
      )
    ).rejects.toThrow('review exploded');

    expect(mockUpdatePullRequestComment.mock.calls[0]?.[3]).toContain(
      '> ⚠️ The automated review failed.'
    );
  });

  test('a status edit failure is only a warning', async () => {
    let finishReview: () => void = () => {};
    mockRunAutomaticPrReview.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishReview = () =>
            resolve({
              reviewId: 1,
              issueCount: 1,
              githubReviewUrl: null,
              inlineCount: 1,
              appendedCount: 0,
            });
        })
    );
    mockPostPullRequestComment.mockImplementation(async () => {
      finishReview();
      return { id: 123, htmlUrl: 'https://comment/123' };
    });
    mockUpdatePullRequestComment.mockRejectedValue(new Error('edit failed'));

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', postReview: true },
      makeCommand()
    );

    expect(mockWarn).toHaveBeenCalledWith(
      'Failed to update the review status in the guide comment: edit failed'
    );
  });

  test('has no status line when no review runs', async () => {
    await handlePrReviewGuideCommentCommand('42', { executor: 'codex-cli' }, makeCommand());

    expect(mockPostPullRequestComment.mock.calls[0]?.[3]).toBe(
      '<!-- tim:pr-review-guide -->\n## Review Guide\n\nGenerated guide.\n'
    );
  });
  test('review-only mode posts only a review and never touches the guide comment', async () => {
    mockFindPullRequestCommentByMarker.mockResolvedValue({ id: 456, htmlUrl: 'https://c/456' });

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', reviewOnly: true, triggerCommentId: 777 },
      makeCommand()
    );

    expect(mockFindPullRequestCommentByMarker).not.toHaveBeenCalled();
    expect(mockBuildExecutorAndLog).not.toHaveBeenCalled();
    expect(mockPostPullRequestComment).not.toHaveBeenCalled();
    expect(mockUpdatePullRequestComment).not.toHaveBeenCalled();
    expect(mockGetProjectSetting).not.toHaveBeenCalled();
    expect(mockRunAutomaticPrReview).toHaveBeenCalledWith(
      expect.objectContaining({
        baseSha: mergeBaseSha,
        authToken: 'app-installation-token',
        metadata: expect.objectContaining({ prNumber: 42 }),
      })
    );
    expect(mockAddIssueCommentReaction).toHaveBeenCalledTimes(1);
    expect(mockAddIssueCommentReaction).toHaveBeenCalledWith('acme', 'repo', 777, 'eyes', {
      authToken: 'app-installation-token',
    });
  });

  test('review-only mode adds a confused reaction when the review fails', async () => {
    mockRunAutomaticPrReview.mockRejectedValue(new Error('review exploded'));

    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { executor: 'codex-cli', reviewOnly: true, triggerCommentId: 777 },
        makeCommand()
      )
    ).rejects.toThrow('review exploded');

    expect(mockAddIssueCommentReaction.mock.calls.map((call) => call[3])).toEqual([
      'eyes',
      'confused',
    ]);
  });

  test('a failed reaction is only a warning', async () => {
    mockAddIssueCommentReaction.mockRejectedValue(new Error('no permission'));

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', reviewOnly: true, triggerCommentId: 777 },
      makeCommand()
    );

    expect(mockWarn).toHaveBeenCalledWith(
      'Failed to add a eyes reaction to comment 777: no permission'
    );
    expect(mockRunAutomaticPrReview).toHaveBeenCalled();
  });

  test('review-only mode without a trigger comment adds no reactions', async () => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', reviewOnly: true },
      makeCommand()
    );

    expect(mockAddIssueCommentReaction).not.toHaveBeenCalled();
    expect(mockRunAutomaticPrReview).toHaveBeenCalled();
  });

  test('review-only mode removes the trigger label after the review is posted', async () => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', reviewOnly: true, triggerLabel: 'tim-review' },
      makeCommand()
    );

    expect(mockRunAutomaticPrReview).toHaveBeenCalled();
    expect(mockAddIssueCommentReaction).not.toHaveBeenCalled();
    expect(mockRemoveIssueLabel).toHaveBeenCalledWith('acme', 'repo', 42, 'tim-review', {
      authToken: 'app-installation-token',
    });
  });

  test('review-only mode keeps the trigger label when the review fails or is a dry run', async () => {
    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', reviewOnly: true, triggerLabel: 'tim-review', dryRun: true },
      makeCommand()
    );
    mockRunAutomaticPrReview.mockRejectedValue(new Error('review exploded'));
    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { executor: 'codex-cli', reviewOnly: true, triggerLabel: 'tim-review' },
        makeCommand()
      )
    ).rejects.toThrow('review exploded');

    expect(mockRemoveIssueLabel).not.toHaveBeenCalled();
  });

  test('a failed label removal is only a warning', async () => {
    mockRemoveIssueLabel.mockRejectedValue(new Error('label not found'));

    await handlePrReviewGuideCommentCommand(
      '42',
      { executor: 'codex-cli', reviewOnly: true, triggerLabel: 'tim-review' },
      makeCommand()
    );

    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to remove the tim-review label from')
    );
  });

  test('rejects conflicting and invalid review-only options before any work', async () => {
    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { reviewOnly: true, postReview: false },
        makeCommand()
      )
    ).rejects.toThrow('--review-only cannot be used with --no-post-review.');
    await expect(
      handlePrReviewGuideCommentCommand(
        '42',
        { reviewOnly: true, triggerCommentId: Number.NaN },
        makeCommand()
      )
    ).rejects.toThrow('--trigger-comment-id must be a positive integer.');
    await expect(
      handlePrReviewGuideCommentCommand('42', { triggerLabel: 'tim-review' }, makeCommand())
    ).rejects.toThrow('--trigger-label requires --review-only.');

    expect(mockGatherPrContext).not.toHaveBeenCalled();
  });
});

describe('guide comment review status', () => {
  test('formats each review state', () => {
    expect(formatAutoReviewStatus({ kind: 'failed' })).toBe('⚠️ The automated review failed.');
    expect(
      formatAutoReviewStatus({
        kind: 'posted',
        result: {
          reviewId: 1,
          issueCount: 1,
          githubReviewUrl: null,
          inlineCount: 1,
          appendedCount: 0,
        },
      })
    ).toBe('🔎 The automated review found 1 issue.');
  });

  test('keeps the Updated at footer below the guide', () => {
    expect(
      buildGuideCommentBody({
        guide: 'Guide',
        reviewStatus: 'Status',
        updatedAt: '2026-10-09T00:00:00.000Z',
      })
    ).toBe(
      '<!-- tim:pr-review-guide -->\n> Status\n\nGuide\n\n---\n<sub>Updated at 2026-10-09T00:00:00.000Z</sub>\n'
    );
  });
});
