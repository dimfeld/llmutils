import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import type { ReviewCommandRequest } from '$common/github/review_command.js';

vi.mock('./plan_actions.js', () => ({
  spawnPrReviewCommandProcess: vi.fn(),
}));
vi.mock('../../tim/configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

import { loadEffectiveConfig } from '../../tim/configLoader.js';
import { openDatabase } from '../../tim/db/database.js';
import { getOrCreateProject } from '../../tim/db/project.js';
import { setProjectSetting } from '../../tim/db/project_settings.js';
import { recordWorkspace } from '../../tim/db/workspace.js';
import {
  getSkipMessages,
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
} from './host_policy.test-helpers.js';
import { spawnPrReviewCommandProcess } from './plan_actions.js';
import { triggerReviewCommands } from './review_command_trigger.js';

const REQUEST: ReviewCommandRequest = {
  owner: 'example',
  repo: 'repo',
  prNumber: 7,
  prUrl: 'https://github.com/example/repo/pull/7',
  trigger: { kind: 'comment', commentId: 9001 },
  requester: 'dana',
  requestedAt: '2026-01-01T12:00:00.000Z',
};

describe('triggerReviewCommands', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, constructGitHubRepositoryId('example', 'repo'), {
      origin: 'created',
    }).id;
    recordWorkspace(db, {
      projectId,
      workspacePath: '/workspaces/primary',
      workspaceType: 'primary',
    });
    setProjectSetting(db, projectId, 'reviewCommand', { enabled: true });
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      githubWebhooks: { reviewCommands: true },
    } as never);
    vi.mocked(spawnPrReviewCommandProcess).mockResolvedValue({ success: true, planId: 7 });
  });

  afterEach(() => {
    vi.clearAllMocks();
    db.close(false);
  });

  test('spawns a review-only process with the trigger comment when enabled', async () => {
    await triggerReviewCommands(db, [REQUEST]);

    expect(spawnPrReviewCommandProcess).toHaveBeenCalledWith(
      7,
      { kind: 'comment', commentId: 9001 },
      '/workspaces/primary'
    );
  });

  test('does not spawn when the global config setting is off or absent', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const config of [{ githubWebhooks: { reviewCommands: false } }, {}]) {
      vi.mocked(loadEffectiveConfig).mockResolvedValue(config as never);
      await triggerReviewCommands(db, [REQUEST]);
    }

    expect(consoleInfo).toHaveBeenCalledWith(
      '[review-command] skipping /tim review comment on https://github.com/example/repo/pull/7: githubWebhooks.reviewCommands is not enabled on this machine'
    );
    consoleInfo.mockRestore();
    expect(spawnPrReviewCommandProcess).not.toHaveBeenCalled();
  });

  test('does not spawn when the project setting is off or absent', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const setting of [{ enabled: false }, null]) {
      setProjectSetting(db, projectId, 'reviewCommand', setting);
      await triggerReviewCommands(db, [REQUEST]);
    }

    expect(consoleInfo).toHaveBeenCalledWith(
      '[review-command] skipping /tim review comment on https://github.com/example/repo/pull/7: the project has not enabled it (run `tim pr review-command enable`)'
    );
    consoleInfo.mockRestore();

    expect(spawnPrReviewCommandProcess).not.toHaveBeenCalled();
  });

  test('does not spawn for unknown projects or projects that are not on the server', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    await triggerReviewCommands(db, [{ ...REQUEST, repo: 'unknown' }]);
    expect(consoleInfo).toHaveBeenCalledWith(
      '[review-command] skipping /tim review comment on https://github.com/example/repo/pull/7: example/unknown is not a known project'
    );

    const emptyId = getOrCreateProject(db, constructGitHubRepositoryId('example', 'empty'), {
      origin: 'created',
    }).id;
    await triggerReviewCommands(db, [{ ...REQUEST, repo: 'empty' }]);
    expect(getSkipMessages(consoleInfo)).toEqual([
      `[review-command] Skipping project ${emptyId}: Project example/empty is not on the server.`,
    ]);
    consoleInfo.mockRestore();

    expect(spawnPrReviewCommandProcess).not.toHaveBeenCalled();
  });

  test('skips a project whose policy names a runner host, with one message', async () => {
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    setRunnerHostPolicy(db, projectId);
    await triggerReviewCommands(db, [REQUEST, { ...REQUEST, prNumber: 8 }]);
    expect(getSkipMessages(consoleInfo)).toEqual([
      `[review-command] Skipping project ${projectId}: Project example/repo ${SERVER_ONLY_MESSAGE}`,
    ]);
    consoleInfo.mockRestore();

    expect(spawnPrReviewCommandProcess).not.toHaveBeenCalled();
  });

  test('one failing request does not stop the others', async () => {
    vi.mocked(spawnPrReviewCommandProcess)
      .mockRejectedValueOnce(new Error('spawn failed'))
      .mockResolvedValueOnce({ success: true, planId: 8 });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await triggerReviewCommands(db, [
      REQUEST,
      { ...REQUEST, prNumber: 8, trigger: { kind: 'label', label: 'tim-review' } },
    ]);

    expect(spawnPrReviewCommandProcess).toHaveBeenLastCalledWith(
      8,
      { kind: 'label', label: 'tim-review' },
      '/workspaces/primary'
    );
    consoleError.mockRestore();
  });
});
