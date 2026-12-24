import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, deleteHost, recordHostReport, revokeHost } from '$tim/db/host.js';
import { markJobFinished, recordJobStart } from '$tim/db/job.js';
import { upsertPlanInTransaction } from '$tim/db/plan.js';
import { linkPlanToPr } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { acquireWorkspaceLock } from '$tim/db/workspace_lock.js';
import type { RunnerReport } from '$tim/runner/protocol.js';
import { addFixturePr, fixturePrUrl } from '$tim/shepherd_bot/test_fixtures.js';

import {
  clearUncertainLaunch,
  getLaunchConflict,
  LAUNCH_HANDOFF_MS,
  listLaunchReservationsFor,
  refreshLaunchLocks,
  releaseLaunch,
  reserveLaunch,
  resetLaunchLockState,
  settleLaunch,
  watchLaunchSessions,
  type LaunchReservationHost,
  type LaunchTargets,
  type ReserveLaunchInput,
} from './launch_lock.js';
import { getPlanDetail } from './db_queries.js';
import { setRunnerHub, setSessionManager } from './session_context.js';
import { SessionManager } from './session_manager.js';

const LAPTOP: LaunchReservationHost = { hostId: 'laptop', name: 'Laptop', kind: 'runner' };
const DESK: LaunchReservationHost = { hostId: 'desk', name: 'Desk', kind: 'runner' };

describe('launch reservations', () => {
  let db: Database;
  let manager: SessionManager;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    setSessionManager(manager);
    watchLaunchSessions(manager);
    addFixturePr(db, 1);
    addFixturePr(db, 2);
    projectId = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' }).id;
    for (const [planId, uuid] of [
      [1, 'plan-a'],
      [2, 'plan-b'],
    ] as const) {
      upsertPlanInTransaction(db, projectId, { uuid, planId, title: uuid, forceOverwrite: true });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    resetLaunchLockState();
    setSessionManager(null as unknown as SessionManager);
    setRunnerHub(null);
    manager.stop();
    db.close(false);
  });

  function linkPlanAToPr1(): void {
    const row = db
      .prepare<{ id: number }, [string]>('SELECT id FROM pr_status WHERE pr_url = ?')
      .get(fixturePrUrl(1))!;
    linkPlanToPr(db, 'plan-a', row.id);
  }

  function reserve(targets: LaunchTargets, extra: Partial<ReserveLaunchInput> = {}) {
    return reserveLaunch(db, { command: 'agent', ...targets, ...extra });
  }

  function reserved(targets: LaunchTargets, extra: Partial<ReserveLaunchInput> = {}): string {
    const result = reserve(targets, extra);
    if (!result.ok) throw new Error(result.conflict.message);
    return result.reservation.requestId;
  }

  function connectSession(
    connectionId: string,
    info: { planUuid?: string; linkedPrUrl?: string; launchRequestId?: string; command?: string }
  ): void {
    manager.handleWebSocketConnect(connectionId, () => {});
    manager.handleWebSocketMessage(connectionId, {
      type: 'session_info',
      command: 'agent',
      interactive: false,
      ...info,
    });
  }

  function lockWorkspace(planId: number, pid: number = process.pid): void {
    const workspace = recordWorkspace(db, {
      projectId,
      workspacePath: `/work/plan-${planId}`,
      planId: String(planId),
    });
    acquireWorkspaceLock(db, workspace.id, {
      lockType: 'pid',
      pid,
      hostname: 'server',
      command: 'tim agent',
    });
  }

  function report(planUuid: string, path = '/work/app'): RunnerReport {
    return {
      projects: [],
      workspaces: [
        {
          repositoryId: 'github.com__acme__app',
          path,
          name: null,
          branch: null,
          workspaceType: 2,
          locked: true,
          disabled: false,
          activePlan: { planUuid, planId: 1, command: 'agent', since: '2026-01-01T00:00:00Z' },
        },
      ],
    };
  }

  const planA = { planUuids: ['plan-a'] };
  const planB = { planUuids: ['plan-b'] };
  const pr1 = { prUrls: [fixturePrUrl(1)] };
  const pr2 = { prUrls: [fixturePrUrl(2)] };

  describe.each([
    ['plan', planA, pr1],
    ['linked PR', pr1, planA],
  ])('work on the %s', (_name, first, second) => {
    beforeEach(linkPlanAToPr1);

    test('blocks the other side through a reservation', () => {
      reserved(first);
      expect(reserve(second)).toMatchObject({ ok: false, conflict: { state: 'starting' } });
      expect(reserve(planB).ok).toBe(true);
      expect(reserve(pr2).ok).toBe(true);
    });

    test('blocks the other side through a session', () => {
      connectSession(
        'conn-1',
        'planUuids' in first ? { planUuid: 'plan-a' } : { linkedPrUrl: fixturePrUrl(1) }
      );
      expect(reserve(second)).toMatchObject({
        ok: false,
        conflict: { state: 'running', connectionId: 'conn-1', command: 'agent' },
      });
      expect(reserve(planB).ok).toBe(true);

      manager.markHostOffline('conn-1');
      expect(reserve(second).ok).toBe(false);
      manager.handleWebSocketDisconnect('conn-1');
      expect(reserve(second).ok).toBe(true);
    });
  });

  test('a lock on a plan blocks the plan and its linked PR only', () => {
    linkPlanAToPr1();
    lockWorkspace(1);
    for (const targets of [planA, pr1]) {
      expect(reserve(targets)).toMatchObject({
        ok: false,
        conflict: { state: 'workspace_locked', workspacePath: '/work/plan-1' },
      });
    }
    expect(reserve(planB).ok).toBe(true);
    expect(reserve(pr2).ok).toBe(true);
  });

  test('a stale lock does not block', () => {
    lockWorkspace(1, 2 ** 30);
    expect(reserve(planA).ok).toBe(true);
  });

  test('two hosts that race get one reservation', () => {
    reserved(planA, { host: LAPTOP });
    expect(reserve(planA, { host: DESK })).toMatchObject({
      ok: false,
      conflict: { state: 'starting', hostId: 'laptop', hostName: 'Laptop' },
    });
  });

  test('a group with one busy plan reserves nothing', () => {
    reserved(planB);
    expect(reserve({ planUuids: ['plan-a', 'plan-b'] }).ok).toBe(false);
    expect(reserve(planA).ok).toBe(true);
  });

  test('a request has no expiry, and only the session of the launch releases it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestId = reserved(planA);
    vi.setSystemTime(Date.now() + 30_000 + LAUNCH_HANDOFF_MS);
    expect(reserve(planA).ok).toBe(false);

    connectSession('conn-other', { planUuid: 'plan-a', launchRequestId: 'another-launch' });
    manager.handleWebSocketDisconnect('conn-other');
    expect(reserve(planA).ok).toBe(false);

    connectSession('conn-own', { planUuid: 'plan-a', launchRequestId: requestId });
    manager.handleWebSocketDisconnect('conn-own');
    expect(reserve(planA).ok).toBe(true);
  });

  test('a session that names no target keeps the reservation until it does', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestId = reserved(planA);
    connectSession('conn-1', { launchRequestId: requestId });
    settleLaunch(requestId, { ok: true });
    vi.setSystemTime(Date.now() + 10 * LAUNCH_HANDOFF_MS);
    expect(getLaunchConflict(db, planA)).toMatchObject({
      state: 'running',
      connectionId: 'conn-1',
    });

    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: false,
      planUuid: 'plan-a',
      launchRequestId: requestId,
    });
    expect(listLaunchReservationsFor(db, planA)).toEqual([]);
    // The session now protects the plan itself.
    expect(getLaunchConflict(db, planA)).toMatchObject({ connectionId: 'conn-1' });
  });

  test('a session that ends without naming the target releases the reservation', () => {
    const requestId = reserved(planA);
    connectSession('conn-1', { launchRequestId: requestId });
    expect(reserve(planA).ok).toBe(false);
    manager.handleWebSocketDisconnect('conn-1');
    expect(reserve(planA).ok).toBe(true);
  });

  test('a confirmed start without evidence of a run ends after the handoff time', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestId = reserved(planA);
    settleLaunch(requestId, { ok: true });
    vi.setSystemTime(Date.now() + LAUNCH_HANDOFF_MS - 1);
    expect(getLaunchConflict(db, planA)).not.toBeNull();
    vi.setSystemTime(Date.now() + 1);
    expect(getLaunchConflict(db, planA)).toBeNull();
  });

  test('a running job holds a launch without a session, and its end releases it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestId = reserved(planA);
    settleLaunch(requestId, { ok: false, timedOut: true });
    const jobId = recordJobStart(db, {
      projectId,
      jobType: 'rebase',
      launchRequestId: requestId,
    });
    vi.setSystemTime(Date.now() + 10 * LAUNCH_HANDOFF_MS);
    expect(getLaunchConflict(db, planA)).toMatchObject({ state: 'starting' });
    markJobFinished(db, jobId, 'completed');
    expect(getLaunchConflict(db, planA)).toBeNull();
  });

  test.each([{ ok: false }, { ok: true, earlyExit: true }])(
    'the result %o releases the reservation',
    (outcome) => {
      settleLaunch(reserved(planA), outcome);
      expect(reserve(planA).ok).toBe(true);
    }
  );

  test('a timeout stays unknown until the user clears it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestId = reserved(planA, { host: LAPTOP });
    expect(clearUncertainLaunch(db, requestId)).toBe(false);
    settleLaunch(requestId, { ok: false, timedOut: true });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    expect(getLaunchConflict(db, planA)).toMatchObject({ state: 'unknown', requestId });

    expect(clearUncertainLaunch(db, requestId)).toBe(true);
    const newer = reserved(planA, { host: DESK });
    // Late replies for the cleared launch do not change the newer one.
    settleLaunch(requestId, { ok: false }, 'laptop');
    settleLaunch(requestId, { ok: true, earlyExit: true }, 'laptop');
    releaseLaunch(requestId);
    expect(listLaunchReservationsFor(db, planA)).toMatchObject([
      { requestId: newer, state: 'starting' },
    ]);
  });

  test('a result from another host does nothing', () => {
    const requestId = reserved(planA, { host: LAPTOP });
    settleLaunch(requestId, { ok: false }, 'desk');
    expect(reserve(planA).ok).toBe(false);
  });

  test('a restart keeps remote launches as unknown, and a returning session resolves them', () => {
    linkPlanAToPr1();
    const remote = reserved(planA, { host: LAPTOP });
    reserved(planB);
    resetLaunchLockState();

    expect(getLaunchConflict(db, pr1)).toMatchObject({ state: 'unknown', requestId: remote });
    expect(getLaunchConflict(db, planB)).toBeNull();

    connectSession('laptop:s1', { planUuid: 'plan-a', launchRequestId: remote });
    expect(listLaunchReservationsFor(db, planA)).toEqual([]);
    resetLaunchLockState();
    manager.handleWebSocketDisconnect('laptop:s1');
    expect(getLaunchConflict(db, planA)).toBeNull();
  });

  test('a group stays reserved until the session of the launch ends', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requestId = reserved(
      { planUuids: ['plan-a', 'plan-b'] },
      { command: 'agent-multi', holdUntilSessionEnds: true }
    );
    connectSession('conn-epic', { command: 'agent-multi', launchRequestId: requestId });
    settleLaunch(requestId, { ok: true });
    vi.setSystemTime(Date.now() + 10 * LAUNCH_HANDOFF_MS);
    expect(reserve(planB)).toMatchObject({
      ok: false,
      conflict: { state: 'running', connectionId: 'conn-epic' },
    });

    manager.handleWebSocketDisconnect('conn-epic');
    expect(reserve(planB).ok).toBe(true);
  });

  test.each(['done', 'needs_review', 'review_deferred', 'reviewed', 'cancelled', 'deferred'])(
    'a running group does not keep a child with status %s',
    (status) => {
      const requestId = reserved(
        { planUuids: ['plan-a', 'plan-b'] },
        { command: 'agent-multi', holdUntilSessionEnds: true }
      );
      connectSession('conn-epic', { command: 'agent-multi', launchRequestId: requestId });
      linkPlanAToPr1();
      db.prepare('UPDATE plan SET status = ? WHERE uuid = ?').run(status, 'plan-a');

      expect(reserve(planB).ok).toBe(false);
      expect(reserve(planA).ok).toBe(true);
    }
  );

  describe('reports of runner hosts', () => {
    beforeEach(() => {
      createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
      createRunnerHost(db, { hostId: 'desk', name: 'Desk' });
    });

    test('a locked plan of an offline host blocks, until the host is revoked or removed', async () => {
      recordHostReport(db, 'laptop', report('plan-a'));
      recordHostReport(db, 'desk', report('plan-b'));

      const conflict = getLaunchConflict(db, planA);
      expect(conflict).toMatchObject({
        state: 'workspace_locked',
        hostId: 'laptop',
        workspacePath: '/work/app',
        hostOffline: true,
      });
      expect(conflict?.message).toContain('The host is offline');
      expect((await getPlanDetail(db, 'plan-a'))?.hostWorkspaces).toMatchObject([
        { hostId: 'laptop', hostName: 'Laptop', workspacePath: '/work/app', hostOffline: true },
      ]);
      // The same path on the other host is another workspace.
      expect(getLaunchConflict(db, planB)).toMatchObject({ hostId: 'desk' });

      revokeHost(db, 'laptop');
      expect(getLaunchConflict(db, planA)).toBeNull();
      deleteHost(db, 'desk');
      expect(getLaunchConflict(db, planB)).toBeNull();
    });

    test('an online host gives a fresh report before its lock counts', async () => {
      const server = new RunnerTestServer(db);
      try {
        server.addHost('tablet', 'Tablet');
        recordHostReport(db, 'tablet', report('plan-a'));
        const runner = await server.connect('tablet', (message, current) => {
          if (message.type === 'request_report') {
            current.send({ type: 'report', projects: [], workspaces: [] });
          }
        });
        setRunnerHub(server.hub);
        expect(getLaunchConflict(db, planA)).toMatchObject({ hostOffline: false });

        await refreshLaunchLocks(db, planA);
        await waitUntil(() => runner.messages.some((m) => m.type === 'request_report'));
        expect(reserve(planA).ok).toBe(true);
      } finally {
        server.stop();
      }
    });
  });
});
