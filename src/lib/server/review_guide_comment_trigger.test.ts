import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY } from '$common/github/review_guide_comment_setting.js';
import type { ReadyForReviewPr } from '$common/github/webhook_ingest.js';

vi.mock('./plan_actions.js', () => ({
  spawnPrReviewGuideCommentProcess: vi.fn(),
}));
vi.mock('../../tim/configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

import { loadEffectiveConfig } from '../../tim/configLoader.js';
import { openDatabase } from '../../tim/db/database.js';
import {
  createPrReviewGuideRun,
  getExistingReviewParts,
  getPrReviewGuideRun,
  type PrReviewGuideRunRow,
} from '../../tim/db/pr_review_guide_run.js';
import { upsertPrStatus } from '../../tim/db/pr_status.js';
import { getOrCreateProject } from '../../tim/db/project.js';
import { setProjectSetting } from '../../tim/db/project_settings.js';
import { recordWorkspace } from '../../tim/db/workspace.js';
import {
  getSkipMessages,
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
} from './host_policy.test-helpers.js';
import { spawnPrReviewGuideCommentProcess } from './plan_actions.js';
import {
  startMissingReviewParts,
  triggerReviewGuideComments,
} from './review_guide_comment_trigger.js';

const READY_PR: ReadyForReviewPr = {
  owner: 'example',
  repo: 'repo',
  prNumber: 7,
  prUrl: 'https://github.com/example/repo/pull/7',
  readyForReviewAt: '2026-01-01T12:00:00.000Z',
};
const WORKSPACE = '/workspaces/primary';
const mockSpawn = vi.mocked(spawnPrReviewGuideCommentProcess);

describe('review_guide_comment_trigger', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, constructGitHubRepositoryId('example', 'repo'), {
      origin: 'created',
    }).id;
    recordWorkspace(db, { projectId, workspacePath: WORKSPACE, workspaceType: 'primary' });
    setSetting({ enabled: true, postReview: true });
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      githubWebhooks: { reviewGuideComments: true },
    } as never);
    mockSpawn.mockResolvedValue({ success: true, planId: 7 });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockSpawn.mockReset();
    db.close(false);
  });

  function setSetting(value: { enabled: boolean; postReview?: boolean }): void {
    setProjectSetting(db, projectId, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY, value);
  }

  function addPosted(parts: { guide?: boolean; review?: boolean }): PrReviewGuideRunRow {
    return createPrReviewGuideRun(db, {
      prUrl: READY_PR.prUrl,
      guideStatus: parts.guide ? 'posted' : null,
      reviewStatus: parts.review ? 'posted' : null,
    });
  }

  function setPrHead(headSha: string): void {
    upsertPrStatus(db, {
      prUrl: READY_PR.prUrl,
      owner: 'example',
      repo: 'repo',
      prNumber: 7,
      title: 'PR',
      state: 'open',
      draft: false,
      headSha,
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  describe('triggerReviewGuideComments', () => {
    test('starts both parts when none exists, with a run row made before the start', async () => {
      let rowAtSpawn: PrReviewGuideRunRow | null = null;
      mockSpawn.mockImplementation(async (_prNumber, _cwd, options) => {
        rowAtSpawn = getPrReviewGuideRun(db, options.runId);
        return { success: true, planId: 7 };
      });

      await triggerReviewGuideComments(db, [READY_PR]);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(mockSpawn).toHaveBeenCalledWith(7, WORKSPACE, {
        runId: expect.any(Number),
        parts: { guide: true, review: true },
      });
      expect(rowAtSpawn).toMatchObject({
        pr_url: READY_PR.prUrl,
        guide_status: 'queued',
        review_status: 'queued',
        pid: null,
      });
    });

    test('starts no process when both exist, also after the patch changed', async () => {
      setPrHead('sha-at-review');
      addPosted({ guide: true, review: true });
      setPrHead('sha-after-fixes');

      await triggerReviewGuideComments(db, [READY_PR]);

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(console.info).toHaveBeenCalledWith(
        expect.stringContaining('The guide comment and the review already exist')
      );
    });

    test.each([
      { existing: { guide: true }, missing: { guide: false, review: true } },
      { existing: { review: true }, missing: { guide: true, review: false } },
    ])('starts only the missing part when $existing exists', async ({ existing, missing }) => {
      addPosted(existing);

      await triggerReviewGuideComments(db, [READY_PR]);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const options = mockSpawn.mock.calls[0][2];
      expect(options.parts).toEqual(missing);
      expect(getPrReviewGuideRun(db, options.runId)).toMatchObject({
        guide_status: missing.guide ? 'queued' : null,
        review_status: missing.review ? 'queued' : null,
      });
    });

    test('does not want a review when postReview is off', async () => {
      setSetting({ enabled: true, postReview: false });

      await triggerReviewGuideComments(db, [READY_PR]);
      expect(mockSpawn.mock.calls.map((call) => call[2].parts)).toEqual([
        { guide: true, review: false },
      ]);

      // The guide is queued now, and nothing else is wanted.
      await triggerReviewGuideComments(db, [READY_PR]);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['the global config setting is disabled', { reviewGuideComments: false }],
      ['the global config setting is absent', undefined],
      [
        'the ready event is before the side-effect cutoff',
        { reviewGuideComments: true, ignoreSideEffectsBefore: '2026-01-01T12:00:01.000Z' },
      ],
    ])('does not spawn when %s', async (_name, githubWebhooks) => {
      vi.mocked(loadEffectiveConfig).mockResolvedValue({ githubWebhooks } as never);

      await triggerReviewGuideComments(db, [READY_PR]);

      expect(mockSpawn).not.toHaveBeenCalled();
    });

    test('skips a project whose policy names a runner host, with one message', async () => {
      setRunnerHostPolicy(db, projectId);

      await triggerReviewGuideComments(db, [
        READY_PR,
        { ...READY_PR, prNumber: 8, prUrl: 'https://github.com/example/repo/pull/8' },
      ]);

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(getExistingReviewParts(db, READY_PR.prUrl)).toEqual({ guide: false, review: false });
      expect(getSkipMessages(vi.mocked(console.info))).toEqual([
        expect.stringContaining(SERVER_ONLY_MESSAGE),
      ]);
    });

    test('does not spawn when the project setting is disabled', async () => {
      setSetting({ enabled: false, postReview: true });
      await triggerReviewGuideComments(db, [READY_PR]);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    test('does not spawn for an unknown project or one without settings or a workspace', async () => {
      getOrCreateProject(db, constructGitHubRepositoryId('example', 'no-workspace'), {
        origin: 'created',
      });
      const noSettingId = getOrCreateProject(
        db,
        constructGitHubRepositoryId('example', 'no-setting'),
        { origin: 'created' }
      ).id;
      recordWorkspace(db, {
        projectId: noSettingId,
        workspacePath: '/workspaces/no-setting',
        workspaceType: 'primary',
      });

      await triggerReviewGuideComments(
        db,
        ['unknown', 'no-workspace', 'no-setting'].map((repo) => ({
          ...READY_PR,
          repo,
          prUrl: `https://github.com/example/${repo}/pull/7`,
        }))
      );

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
    });
  });

  describe('startMissingReviewParts', () => {
    test('reports the started run, and then that there is nothing to do', async () => {
      const wanted = { guide: false, review: true };
      const result = await startMissingReviewParts(db, READY_PR, WORKSPACE, wanted);

      expect(result).toEqual({ status: 'started', runId: expect.any(Number), parts: wanted });
      expect(await startMissingReviewParts(db, READY_PR, WORKSPACE, wanted)).toEqual({
        status: 'nothing_to_do',
      });
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    test.each([
      [
        'fails',
        async (): Promise<{ success: false; error: string }> => ({ success: false, error: 'boom' }),
      ],
      [
        'throws',
        async (): Promise<never> => {
          throw new Error('boom');
        },
      ],
    ])(
      'marks the run as failed when the start %s, so that a retry starts',
      async (_name, spawn) => {
        mockSpawn.mockImplementationOnce(spawn);
        const wanted = { guide: true, review: true };

        const result = await startMissingReviewParts(db, READY_PR, WORKSPACE, wanted);

        expect(result).toEqual({ status: 'failed', runId: expect.any(Number), error: 'boom' });
        const runId = result.status === 'failed' ? result.runId : -1;
        expect(getPrReviewGuideRun(db, runId)).toMatchObject({
          guide_status: 'failed',
          review_status: 'failed',
          error: 'boom',
        });
        expect(await startMissingReviewParts(db, READY_PR, WORKSPACE, wanted)).toMatchObject({
          status: 'started',
        });
      }
    );
  });
});
