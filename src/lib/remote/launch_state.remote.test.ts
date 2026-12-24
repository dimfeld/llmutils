import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { upsertPlanInTransaction } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';

import { reserveLaunch, resetLaunchLockState, settleLaunch } from '#lib/server/launch_lock.js';
import { clearUncertainLaunch, getLaunchState } from './launch_state.remote.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ db: currentDb, config: {} }),
}));

describe('launch state remote functions', () => {
  beforeEach(() => {
    currentDb = openDatabase(':memory:');
    const projectId = getOrCreateProject(currentDb, 'github.com__acme__app', {
      origin: 'created',
    }).id;
    upsertPlanInTransaction(currentDb, projectId, {
      uuid: 'plan-a',
      planId: 1,
      title: 'A',
      forceOverwrite: true,
    });
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  test('shows an unknown launch and clears it', async () => {
    const reservation = reserveLaunch(currentDb, { command: 'agent', planUuids: ['plan-a'] });
    if (!reservation.ok) throw new Error(reservation.conflict.message);
    const { requestId } = reservation.reservation;

    await expect(invokeCommand(clearUncertainLaunch, { requestId })).rejects.toMatchObject({
      status: 409,
    });
    settleLaunch(requestId, { ok: false, timedOut: true });
    await expect(invokeQuery(getLaunchState, { planUuid: 'plan-a' })).resolves.toMatchObject({
      conflict: { state: 'unknown', requestId },
      reservations: [{ requestId, state: 'unknown' }],
    });

    await expect(invokeCommand(clearUncertainLaunch, { requestId })).resolves.toEqual({
      cleared: true,
    });
    await expect(invokeQuery(getLaunchState, { planUuid: 'plan-a' })).resolves.toEqual({
      conflict: null,
      reservations: [],
    });
  });
});
