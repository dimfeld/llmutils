import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { openDatabase } from '../db/database.js';
import { revokeHost } from '../db/host.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject, type Project } from '../db/project.js';
import type { FetchFunction } from '../runner/server_api.js';
import {
  createPlanServerClient,
  PlanServerRefusedError,
  PlanServerUnavailableError,
  type PlanServerClient,
} from './client.js';
import { attachPlanServer, getPlanServer } from './mode.js';

const PLAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNKNOWN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

describe('createPlanServerClient', () => {
  let db: Database;
  let server: RunnerTestServer;
  let token: string;
  let project: Project;

  beforeEach(() => {
    db = openDatabase(':memory:');
    server = new RunnerTestServer(db);
    token = server.addHost('laptop', 'Laptop');
    project = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created', name: 'App' });
    nonSyncedUpsertPlan(db, project.id, { uuid: PLAN, planId: 1, title: 'Plan' });
  });

  afterEach(() => {
    server.stop();
    db.close(false);
  });

  function createClient(fetchImpl?: FetchFunction): PlanServerClient {
    return createPlanServerClient({ serverUrl: server.url, hostId: 'laptop', token }, fetchImpl);
  }

  async function getError(client: PlanServerClient, timeoutMs?: number): Promise<unknown> {
    return client.getManifest({ trackedProjects: [] }, { timeoutMs }).catch((err: unknown) => err);
  }

  test('gets a manifest and plan snapshots', async () => {
    const client = createClient();
    expect(client.serverUrl).toBe(server.url.replace('ws:', 'http:'));
    const manifest = await client.getManifest({
      trackedProjects: [{ projectUuid: project.uuid, knownVersion: null }],
    });
    expect(manifest.projects).toMatchObject([{ project: { project: { name: 'App' } } }]);
    expect(manifest.trackedProjects).toMatchObject([
      { status: 'changed', plans: [{ uuid: PLAN }] },
    ]);

    const snapshots = await client.getSnapshots({
      projectUuid: project.uuid,
      planUuids: [PLAN, UNKNOWN],
    });
    expect(snapshots.plans).toMatchObject([{ snapshot: { plan: { uuid: PLAN, title: 'Plan' } } }]);
    expect(snapshots.missingPlanUuids).toEqual([UNKNOWN]);
  });

  test('a revoked token gives the message and the status of the server, without a retry', async () => {
    revokeHost(db, 'laptop');
    let requests = 0;
    const client = createClient((url, init) => {
      requests += 1;
      return fetch(url, init);
    });
    const err = await client
      .getManifest({ trackedProjects: [] }, { retryDelaysMs: [1, 1] })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(PlanServerRefusedError);
    expect(err).toMatchObject({
      status: 403,
      message: expect.stringMatching(/^The token of host Laptop was revoked\./),
    });
    expect(requests).toBe(1);
  });

  test('a closed port, a timeout, and status 503 are unavailable errors that name the server', async () => {
    const serverUrl = server.url.replace('ws:', 'http:');
    const slow = createClient(async (url, init) => {
      await Bun.sleep(30);
      return fetch(url, init);
    });
    const starting = createClient(async () =>
      Response.json({ ok: false, error: 'The runner API is not available.' }, { status: 503 })
    );
    const proxy = createClient(async () => new Response('Bad gateway', { status: 502 }));
    const errors = [await getError(slow, 5), await getError(starting), await getError(proxy)];
    server.stop();
    errors.push(await getError(createClient()));

    for (const err of errors) {
      expect(err).toBeInstanceOf(PlanServerUnavailableError);
      expect((err as Error).message).toContain(serverUrl);
    }
    expect((errors[1] as Error).message).toContain('The runner API is not available.');
  });

  test('retries only as often as there are delays', async () => {
    let failures = 1;
    let requests = 0;
    const client = createClient(async (url, init) => {
      requests += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error('Connection lost');
      }
      return fetch(url, init);
    });
    await expect(
      client.getManifest({ trackedProjects: [] }, { retryDelaysMs: [1] })
    ).resolves.toMatchObject({ ok: true });
    expect(requests).toBe(2);

    failures = 5;
    requests = 0;
    await expect(
      client.getManifest({ trackedProjects: [] }, { retryDelaysMs: [1, 1] })
    ).rejects.toThrow('Connection lost');
    expect(requests).toBe(3);
  });

  test('an attached client belongs to one database handle', () => {
    const other = openDatabase(':memory:');
    const client = createClient();
    attachPlanServer(other, client);
    expect(getPlanServer(other)).toBe(client);
    expect(getPlanServer(db)).toBeNull();
    other.close(false);
  });
});
