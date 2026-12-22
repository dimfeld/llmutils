import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { linkPlanToPr, unlinkPlanFromPr } from '../db/pr_status.js';
import { recordJobStart } from '../db/job.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { listPrFixItems, storePrFixItems } from '../db/pr_fix_item.js';
import { addFixturePr, fixtureDecision, fixturePrUrl } from '../shepherd_bot/test_fixtures.js';
import { refreshPrState, savePlanPrLinks } from './pr_state.js';

describe('refreshPrState', () => {
  let server: PlanServerFixture;
  let db: ReturnType<typeof openDatabase>;
  const planA = '11111111-1111-4111-8111-111111111111';
  const planB = '22222222-2222-4222-8222-222222222222';

  beforeEach(async () => {
    server = new PlanServerFixture();
    db = openDatabase(':memory:');
    const project = getOrCreateProject(db, 'github.com__example__repo', {
      origin: 'created',
      name: 'Fixture repo',
    });
    nonSyncedUpsertPlan(db, project.id, { uuid: planA, planId: 1, title: 'Plan A' });
    nonSyncedUpsertPlan(db, project.id, { uuid: planB, planId: 2, title: 'Plan B' });
    await server.adoptLocalData(db);
  });

  afterEach(() => {
    db.close(false);
    server.close();
    vi.restoreAllMocks();
  });

  function links(prUrl: string, database = db): Array<{ plan_uuid: string; source: string }> {
    return database
      .prepare(
        `SELECT pp.plan_uuid, pp.source FROM plan_pr pp
         INNER JOIN pr_status ps ON ps.id = pp.pr_status_id
         WHERE ps.pr_url = ? ORDER BY pp.plan_uuid, pp.source`
      )
      .all(prUrl) as Array<{ plan_uuid: string; source: string }>;
  }

  test('writes create, explicit, unlink, and automatic split links through the server client', async () => {
    const originalPr = fixturePrUrl(15);
    const slicePr = fixturePrUrl(16);
    for (const prUrl of [originalPr, slicePr]) {
      const prNumber = Number(prUrl.split('/').at(-1));
      addFixturePr(db, prNumber);
      addFixturePr(server.db, prNumber);
    }

    // A newly created PR and a manually linked PR use the same explicit server action.
    await savePlanPrLinks(db, planA, {
      link: [{ prUrl: originalPr, source: 'explicit' }],
      unlink: [],
    });
    expect(links(originalPr, server.db)).toEqual([{ plan_uuid: planA, source: 'explicit' }]);

    // The host sends every PR of a split stack as automatic links in one request.
    await savePlanPrLinks(db, planA, {
      link: [originalPr, slicePr].map((prUrl) => ({ prUrl, source: 'auto' as const })),
      unlink: [],
    });
    expect(links(originalPr, server.db)).toEqual([
      { plan_uuid: planA, source: 'auto' },
      { plan_uuid: planA, source: 'explicit' },
    ]);
    expect(links(slicePr, server.db)).toEqual([{ plan_uuid: planA, source: 'auto' }]);

    await savePlanPrLinks(db, planA, { link: [], unlink: [originalPr] });
    expect(links(originalPr, server.db)).toEqual([{ plan_uuid: planA, source: 'auto' }]);
    expect(server.requests.filter((action) => action === 'plan-pr-links')).toHaveLength(3);
  });

  test('copies links and fix items, removes stale items, and keeps timestamps and local job IDs', async () => {
    const prUrl = fixturePrUrl(11);
    const localPrId = addFixturePr(db, 11);
    const serverPrId = addFixturePr(server.db, 11);
    linkPlanToPr(db, planA, localPrId);
    linkPlanToPr(server.db, planA, serverPrId);
    linkPlanToPr(server.db, planB, serverPrId, 'auto');

    const serverItem = fixtureDecision('server-thread');
    storePrFixItems(server.db, prUrl, [serverItem]);
    server.db
      .prepare('UPDATE pr_fix_item SET created_at = ?, updated_at = ? WHERE pr_url = ?')
      .run('2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z', prUrl);
    const localJobId = recordJobStart(db, { jobType: 'pr-fix' });
    storePrFixItems(db, prUrl, [
      fixtureDecision('server-thread', { jobId: localJobId }),
      fixtureDecision('local-thread'),
    ]);

    await refreshPrState(db, { prUrls: [], planUuids: [planA] });

    expect(links(prUrl)).toEqual([
      { plan_uuid: planA, source: 'explicit' },
      { plan_uuid: planB, source: 'auto' },
    ]);
    expect(listPrFixItems(db, prUrl)).toMatchObject([
      {
        source_key: 'thread:server-thread',
        job_id: localJobId,
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
      },
    ]);
  });

  test('refreshes by plan URL and removes a server-unlinked PR while keeping other plan links', async () => {
    const prUrl = fixturePrUrl(12);
    const localPrId = addFixturePr(db, 12);
    const serverPrId = addFixturePr(server.db, 12);
    linkPlanToPr(db, planA, localPrId);
    linkPlanToPr(db, planB, localPrId, 'auto');
    linkPlanToPr(server.db, planA, serverPrId);
    linkPlanToPr(server.db, planB, serverPrId, 'auto');
    unlinkPlanFromPr(server.db, planA, serverPrId);

    await refreshPrState(db, { prUrls: [], planUuids: [planA] });

    expect(links(prUrl)).toEqual([{ plan_uuid: planB, source: 'auto' }]);
    expect(server.requests).toContain('pr-state');
  });

  test('ignores a server link to a plan that is not in the local copy', async () => {
    const prUrl = fixturePrUrl(13);
    const localPrId = addFixturePr(db, 13);
    const serverPrId = addFixturePr(server.db, 13);
    linkPlanToPr(db, planA, localPrId);
    const otherServerPlan = await server.addPlan(
      server.addProject('github.com__example__repo', 'Fixture repo'),
      99
    );
    linkPlanToPr(server.db, otherServerPlan, serverPrId);

    await expect(refreshPrState(db, { prUrls: [prUrl], planUuids: [] })).resolves.toBeUndefined();
    expect(links(prUrl)).toEqual([]);
  });

  test('keeps local rows when the server is unavailable', async () => {
    const prUrl = fixturePrUrl(14);
    const localPrId = addFixturePr(db, 14);
    linkPlanToPr(db, planA, localPrId);
    const localItem = fixtureDecision('local-thread');
    storePrFixItems(db, prUrl, [localItem]);
    const before = { links: links(prUrl), items: listPrFixItems(db, prUrl) };
    server.mode = 'down';

    await refreshPrState(db, { prUrls: [prUrl], planUuids: [planA] });

    expect({ links: links(prUrl), items: listPrFixItems(db, prUrl) }).toEqual(before);
  });
});
