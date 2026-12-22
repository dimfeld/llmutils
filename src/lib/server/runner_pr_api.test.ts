import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const githubRefresh = vi.hoisted(() => ({ refreshPrStatus: vi.fn() }));
const logger = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../../common/github/pr_status_service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/github/pr_status_service.js')>()),
  refreshPrStatus: githubRefresh.refreshPrStatus,
}));
vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  warn: logger.warn,
}));

import { openDatabase } from '$tim/db/database.js';
import { linkPlanToPr } from '$tim/db/pr_status.js';
import { listPrFixItems, storePrFixItems } from '$tim/db/pr_fix_item.js';
import type { RunnerApiContext } from './runner_api.js';
import { PlanServerFixture } from '../test-utils/plan_server_fixture.js';
import { addFixturePr, fixtureDecision, fixturePrUrl } from '$tim/shepherd_bot/test_fixtures.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { writePlanPrLinks, writePrFixItems } from './runner_pr_api.js';
import { PLAN_API_VERSION } from '$tim/plan_server/api_schema.js';

describe('runner PR API', () => {
  let server: PlanServerFixture;
  let project: ReturnType<PlanServerFixture['addProject']>;
  let planUuid: string;

  beforeEach(async () => {
    logger.warn.mockClear();
    server = new PlanServerFixture();
    project = server.addProject('github.com__example__repo', 'Fixture repo');
    planUuid = await server.addPlan(project, 17);
    githubRefresh.refreshPrStatus
      .mockReset()
      .mockImplementation(async (db: Database, prUrl: string) => {
        const prNumber = Number(new URL(prUrl).pathname.split('/').at(-1));
        addFixturePr(db, prNumber);
        return getPrStatusByUrl(db, prUrl);
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    server.close();
  });

  async function post(
    action: string,
    body: Record<string, unknown>
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(
      `${server.runner.serverUrl.replace('ws:', 'http:')}/tim-runner/api/${action}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${server.runner.token}` },
        body: JSON.stringify({ apiVersion: PLAN_API_VERSION, ...body }),
      }
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  test('links cached and uncached PRs and makes repeated writes idempotent', async () => {
    addFixturePr(server.db, 1);
    const request = {
      planUuid,
      link: [
        { prUrl: fixturePrUrl(1), source: 'explicit' },
        { prUrl: fixturePrUrl(2), source: 'auto' },
      ],
      unlink: [],
    };

    expect(await post('plan-pr-links', request)).toEqual({ status: 200, body: { ok: true } });
    expect(githubRefresh.refreshPrStatus).toHaveBeenCalledTimes(1);
    expect(githubRefresh.refreshPrStatus).toHaveBeenCalledWith(server.db, fixturePrUrl(2));
    expect(await post('plan-pr-links', request)).toEqual({ status: 200, body: { ok: true } });
    expect(server.db.prepare('SELECT source FROM plan_pr ORDER BY source').all()).toEqual([
      { source: 'auto' },
      { source: 'explicit' },
    ]);
  });

  test('unlink removes the explicit link and keeps the automatic link', async () => {
    const prStatusId = addFixturePr(server.db, 3);
    linkPlanToPr(server.db, planUuid, prStatusId, 'auto');
    linkPlanToPr(server.db, planUuid, prStatusId, 'explicit');

    expect(await post('plan-pr-links', { planUuid, link: [], unlink: [fixturePrUrl(3)] })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(
      server.db.prepare('SELECT source FROM plan_pr WHERE plan_uuid = ?').all(planUuid)
    ).toEqual([{ source: 'auto' }]);
  });

  test('an unknown plan and a GitHub failure write no links', async () => {
    expect(
      await post('plan-pr-links', {
        planUuid: crypto.randomUUID(),
        link: [{ prUrl: fixturePrUrl(4), source: 'explicit' }],
        unlink: [],
      })
    ).toMatchObject({ status: 404, body: { ok: false } });

    githubRefresh.refreshPrStatus.mockRejectedValueOnce(new Error('GitHub is unavailable'));
    expect(
      await post('plan-pr-links', {
        planUuid,
        link: [{ prUrl: fixturePrUrl(4), source: 'explicit' }],
        unlink: [],
      })
    ).toMatchObject({
      status: 503,
      body: { ok: false, error: expect.stringContaining('GitHub is unavailable') },
    });
    expect(server.db.prepare('SELECT * FROM plan_pr').all()).toEqual([]);
  });

  test('state includes cached open stack PRs and fix items', async () => {
    const firstId = addFixturePr(server.db, 5, { base: 'main', head: 'feature-5' });
    addFixturePr(server.db, 6, { base: 'feature-5', head: 'feature-6' });
    linkPlanToPr(server.db, planUuid, firstId);
    storePrFixItems(server.db, fixturePrUrl(5), [fixtureDecision('thread-5')]);

    const { status, body } = await post('pr-state', { prUrls: [fixturePrUrl(5)], planUuids: [] });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      prs: [
        {
          prUrl: fixturePrUrl(5),
          links: [{ planUuid, source: 'explicit' }],
          fixItems: [{ sourceKey: 'thread:thread-5', itemNumber: 1, outcome: 'needs_decision' }],
        },
        { prUrl: fixturePrUrl(6), links: [], fixItems: [] },
      ],
    });
  });

  test('an unknown PR has empty links and fix items', async () => {
    expect(await post('pr-state', { prUrls: [fixturePrUrl(99)], planUuids: [] })).toMatchObject({
      status: 200,
      body: {
        ok: true,
        prs: [{ prUrl: fixturePrUrl(99), links: [], fixItems: [] }],
      },
    });
  });

  test('a plan link write sends the updated PR URLs to the event callback', async () => {
    addFixturePr(server.db, 10);
    const updated: string[][] = [];

    await writePlanPrLinks(
      { db: server.db, onPrsUpdated: (urls) => updated.push(urls) } as RunnerApiContext,
      {
        planUuid,
        link: [{ prUrl: fixturePrUrl(10), source: 'explicit' }],
        unlink: [],
      }
    );

    expect(updated).toEqual([[fixturePrUrl(10)]]);
  });

  test('a missing job UUID stores a null job and the PR update event fires', async () => {
    addFixturePr(server.db, 7);
    const item = fixtureDecision('thread-7');
    const updated: string[][] = [];
    await writePrFixItems(
      { db: server.db, onPrsUpdated: (urls) => updated.push(urls) } as RunnerApiContext,
      {
        prUrl: fixturePrUrl(7),
        items: [
          {
            sourceKey: item.sourceKey,
            itemNumber: item.itemNumber,
            outcome: item.outcome,
            sourceUpdatedAt: item.sourceUpdatedAt,
            fixBranch: item.fixBranch,
            author: item.author,
            path: item.path,
            line: item.line,
            title: item.title,
            originalText: item.originalText,
            action: item.action,
            behaviorChange: item.behaviorChange,
            options: item.options,
            recommendation: item.recommendation,
            context: item.context,
            duplicateOf: item.duplicateOf,
          },
        ],
        updateItems: false,
        jobUuid: crypto.randomUUID(),
      }
    );
    expect(server.db.prepare('SELECT job_id FROM pr_fix_item').get()).toEqual({ job_id: null });
    expect(updated).toEqual([[fixturePrUrl(7)]]);
  });

  test('stores fix items and warns when refreshing the PR cache fails', async () => {
    githubRefresh.refreshPrStatus.mockRejectedValueOnce(new Error('GitHub is unavailable'));
    const item = fixtureDecision('thread-8');
    const { status, body } = await post('pr-fix-items-write', {
      prUrl: fixturePrUrl(8),
      items: [
        {
          sourceKey: item.sourceKey,
          itemNumber: item.itemNumber,
          outcome: item.outcome,
          sourceUpdatedAt: item.sourceUpdatedAt,
          fixBranch: item.fixBranch,
          author: item.author,
          path: item.path,
          line: item.line,
          title: item.title,
          originalText: item.originalText,
          action: item.action,
          behaviorChange: item.behaviorChange,
          options: item.options,
          recommendation: item.recommendation,
          context: item.context,
          duplicateOf: item.duplicateOf,
        },
      ],
      updateItems: false,
    });

    expect({ status, body }).toEqual({ status: 200, body: { ok: true } });
    expect(listPrFixItems(server.db, fixturePrUrl(8))).toMatchObject([
      { title: item.title, outcome: item.outcome },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('GitHub is unavailable'));
  });
});
