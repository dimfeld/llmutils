import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { getPlanDetail } from './db_queries.js';
import { isPlanEligibleForAgent } from './plan_eligibility.js';
import { resolvePlanActionHostId } from './plan_launch.js';

let db: Database;

beforeEach(() => {
  db = openDatabase(':memory:');
});

afterEach(() => {
  db.close(false);
});

describe('agent plan eligibility', () => {
  test('uses runnable and status, not task done counts', async () => {
    const projectId = getOrCreateProject(db, 'plan-launch-eligibility', { origin: 'created' }).id;
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'launch-stub',
      planId: 1,
      title: 'Stub',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'launch-planned',
      planId: 2,
      title: 'Planned',
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'launch-simple',
      planId: 3,
      title: 'Simple',
      simple: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'launch-complete',
      planId: 4,
      title: 'All tasks done',
      status: 'in_progress',
      tasks: [{ title: 'Complete', description: 'Already done', done: true }],
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'launch-needs-review',
      planId: 5,
      title: 'Needs review',
      status: 'needs_review',
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
    });

    expect(isPlanEligibleForAgent(await getPlanDetail(db, 'launch-stub'))).toBe(false);
    expect(isPlanEligibleForAgent(await getPlanDetail(db, 'launch-planned'))).toBe(true);
    expect(isPlanEligibleForAgent(await getPlanDetail(db, 'launch-simple'))).toBe(true);
    expect(isPlanEligibleForAgent(await getPlanDetail(db, 'launch-complete'))).toBe(true);
    expect(isPlanEligibleForAgent(await getPlanDetail(db, 'launch-needs-review'))).toBe(false);
  });
});

describe('plan action host precedence', () => {
  test('uses the plan link before project defaults, but keeps explicit action choices', () => {
    expect(resolvePlanActionHostId('mac-laptop', undefined, false)).toBe('mac-laptop');
    expect(resolvePlanActionHostId('mac-laptop', 'server-node', false)).toBe('server-node');
    expect(resolvePlanActionHostId('mac-laptop', undefined, true)).toBeUndefined();
    expect(resolvePlanActionHostId(null, undefined, false)).toBeUndefined();
  });
});
