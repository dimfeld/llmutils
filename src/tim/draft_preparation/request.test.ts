import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  refreshPrStatus: vi.fn(),
  detectExistingPrUrl: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../db/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/database.js')>()),
  getDatabase: () => mocks.db,
}));
vi.mock('../../common/github/pr_status_service.js', () => ({
  refreshPrStatus: mocks.refreshPrStatus,
}));
vi.mock('../commands/create_pr.js', () => ({
  detectExistingPrUrl: mocks.detectExistingPrUrl,
}));
vi.mock('../assignments/workspace_identifier.js', () => ({
  getRepositoryIdentity: async () => ({ repositoryId: 'github.com__example__repo' }),
}));
vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
  warn: mocks.warn,
}));

import { openDatabase } from '../db/database.js';
import {
  listActivePrDraftPreparations,
  updatePrDraftPreparation,
} from '../db/pr_draft_preparation.js';
import { enrollPrShepherd, removePrShepherd } from '../db/pr_shepherd.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import { getOrCreateProject } from '../db/project.js';
import { setProjectSetting } from '../db/project_settings.js';
import { addFixturePr, fixturePrUrl } from '../shepherd_bot/test_fixtures.js';
import {
  requestDraftPreparation,
  requestManualDraftPreparation,
  type RequestDraftPreparationOptions,
} from './request.js';
import { DRAFT_PREPARATION_SETTING_KEY, isDraftPreparationEnabled } from './settings.js';

describe('requestDraftPreparation', () => {
  let db: Database;
  let projectId: number;
  /** The PRs on GitHub. A refresh stores them. */
  let github: Map<number, Parameters<typeof addFixturePr>[2]>;

  beforeEach(() => {
    db = openDatabase(':memory:');
    mocks.db = db;
    projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    setProjectSetting(db, projectId, DRAFT_PREPARATION_SETTING_KEY, { enabled: true });
    github = new Map();
    mocks.warn.mockReset();
    mocks.detectExistingPrUrl.mockReset();
    mocks.detectExistingPrUrl.mockResolvedValue(null);
    mocks.refreshPrStatus.mockReset();
    mocks.refreshPrStatus.mockImplementation(async (_db: Database, prUrl: string) => {
      const prNumber = Number(prUrl.split('/').at(-1));
      if (!github.has(prNumber)) {
        throw new Error(`PR ${prNumber} not found`);
      }
      addFixturePr(db, prNumber, github.get(prNumber));
      return getPrStatusByUrl(db, prUrl);
    });
  });

  afterEach(() => {
    db.close(false);
  });

  async function request(
    prNumbers: number[] | null,
    status: RequestDraftPreparationOptions['plan']['status'] = 'needs_review'
  ): Promise<void> {
    await requestDraftPreparation({
      plan: { uuid: 'plan-uuid', status, branch: 'plan-branch' },
      prUrls: prNumbers?.map(fixturePrUrl) ?? null,
      baseDir: '/workspace',
    });
  }

  function requestedUrls(): string[] {
    return listActivePrDraftPreparations(db).map((row) => row.pr_url);
  }

  test('adds a single draft PR', async () => {
    github.set(1, { draft: true });
    await request([1], 'done');
    expect(listActivePrDraftPreparations(db)).toEqual([
      expect.objectContaining({
        pr_url: fixturePrUrl(1),
        project_id: projectId,
        plan_uuid: 'plan-uuid',
        state: 'requested',
        review_attempts: 0,
        fix_started_at: null,
      }),
    ]);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  test('does nothing when the setting is off', async () => {
    github.set(1, { draft: true });
    setProjectSetting(db, projectId, DRAFT_PREPARATION_SETTING_KEY, { enabled: false });
    await request([1]);
    expect(requestedUrls()).toEqual([]);
    expect(mocks.refreshPrStatus).not.toHaveBeenCalled();
  });

  test('does nothing when the plan is not complete', async () => {
    github.set(1, { draft: true });
    await request([1], 'in_progress');
    expect(requestedUrls()).toEqual([]);
  });

  test('adds all PRs of a split with one batch ID and the new base branch', async () => {
    addFixturePr(db, 1, { draft: true, head: 'plan-branch' });
    github.set(1, { draft: true, head: 'plan-branch', base: 'slice-1' });
    github.set(2, { draft: true, head: 'slice-1' });
    await request([1, 2]);

    expect(requestedUrls()).toEqual([1, 2].map(fixturePrUrl));
    expect(new Set(listActivePrDraftPreparations(db).map((row) => row.batch_id)).size).toBe(1);
    expect(getPrStatusByUrl(db, fixturePrUrl(1))?.status.base_branch).toBe('slice-1');
  });

  test('skips PRs that are ready, closed, or removed from the shepherd list', async () => {
    github.set(1, { draft: false });
    github.set(2, { draft: true, state: 'closed' });
    github.set(3, { draft: true });
    github.set(4, { draft: true });
    const removedId = addFixturePr(db, 3, { draft: true });
    enrollPrShepherd(db, removedId, 'manual');
    removePrShepherd(db, removedId);

    await request([1, 2, 3, 4]);
    expect(requestedUrls()).toEqual([fixturePrUrl(4)]);
  });

  test('does not change an existing row', async () => {
    github.set(1, { draft: true });
    await request([1]);
    const [first] = listActivePrDraftPreparations(db);
    updatePrDraftPreparation(db, first.pr_status_id, { state: 'prepared' });

    await request([1]);
    expect(listActivePrDraftPreparations(db)).toEqual([
      expect.objectContaining({ state: 'prepared', batch_id: first.batch_id }),
    ]);
  });

  test('finds the PR of the plan branch when the run has none', async () => {
    github.set(7, { draft: true });
    mocks.detectExistingPrUrl.mockResolvedValue(fixturePrUrl(7));
    await request(null);
    expect(mocks.detectExistingPrUrl).toHaveBeenCalledWith('plan-branch', '/workspace');
    expect(requestedUrls()).toEqual([fixturePrUrl(7)]);
  });

  test('a failure only writes a warning, and adds no part of the batch', async () => {
    github.set(1, { draft: true });
    await request([1, 2]);
    expect(requestedUrls()).toEqual([]);
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('PR 2 not found'));
  });

  test('queues a manual draft without automatic preparation or a plan, only once', async () => {
    setProjectSetting(db, projectId, DRAFT_PREPARATION_SETTING_KEY, { enabled: false });
    github.set(1, { draft: true });

    expect(await requestManualDraftPreparation(db, projectId, fixturePrUrl(1))).toBe(true);
    expect(await requestManualDraftPreparation(db, projectId, fixturePrUrl(1))).toBe(false);
    expect(listActivePrDraftPreparations(db)).toEqual([
      expect.objectContaining({ pr_url: fixturePrUrl(1), plan_uuid: null, state: 'requested' }),
    ]);
  });

  test('rejects a manual request for a PR that is ready for review', async () => {
    github.set(1, { draft: false });
    await expect(requestManualDraftPreparation(db, projectId, fixturePrUrl(1))).rejects.toThrow(
      'Preparation requires an open draft PR'
    );
    expect(requestedUrls()).toEqual([]);
  });

  test('the setting is off by default and when it is invalid', () => {
    expect(isDraftPreparationEnabled(null)).toBe(false);
    expect(isDraftPreparationEnabled({ enabled: 'yes' })).toBe(false);
  });
});
