import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { openDatabase } from '../db/database.js';
import { revokeHost } from '../db/host.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject, type Project } from '../db/project.js';
import type { FetchFunction } from '../runner/server_api.js';
import { SyncWriteConflictError, SyncWriteRejectedError } from '../sync/errors.js';
import { patchPlanTextOperation } from '../sync/operations.js';
import { createBatchEnvelope, type SyncOperationBatchEnvelope } from '../sync/types.js';
import {
  createPlanServerClient,
  PlanServerRefusedError,
  PlanServerUnavailableError,
  type PlanServerClient,
  type PlanServerWriteRetry,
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

  describe('writePlans', () => {
    /** The normal time limits, so that a slow machine gives no second attempt. */
    const QUICK_RETRY: Partial<PlanServerWriteRetry> = { retryDelaysMs: [10] };
    /** Only for tests in which all attempts fail. The first attempt has time to get to the server. */
    const FAILING_RETRY: Partial<PlanServerWriteRetry> = { totalMs: 1500, retryDelaysMs: [200] };
    let requests: number;

    beforeEach(() => {
      requests = 0;
    });

    function createWriteClient(
      fetchImpl: FetchFunction = fetch,
      writeRetry: Partial<PlanServerWriteRetry> = QUICK_RETRY
    ): PlanServerClient {
      return server.createPlanClient('laptop', {
        writeRetry,
        fetchImpl: (url, init) => {
          requests += 1;
          return fetchImpl(url, init);
        },
      });
    }

    async function titleBatch(title: string, base = 'Plan'): Promise<SyncOperationBatchEnvelope> {
      const operation = await patchPlanTextOperation(
        project.uuid,
        { planUuid: PLAN, field: 'title', base, new: title },
        { originNodeId: 'laptop' }
      );
      return createBatchEnvelope({ originNodeId: 'laptop', operations: [operation] });
    }

    async function getWriteError(
      client: PlanServerClient,
      batch: SyncOperationBatchEnvelope
    ): Promise<Error> {
      return client.writePlans({ batch }).then(
        () => {
          throw new Error('The write succeeded');
        },
        (err: Error) => err
      );
    }

    const refusedFetch: FetchFunction = async () => {
      throw Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' });
    };
    /** The server does the request, but the client does not get the answer. */
    const lostAnswerFetch: FetchFunction = async (url, init) => {
      await fetch(url, init);
      throw Object.assign(new Error('The socket was closed'), { code: 'ECONNRESET' });
    };

    test('returns the answer and the number of attempts', async () => {
      const answer = await createWriteClient().writePlans({ batch: await titleBatch('New') });
      expect(answer.attempts).toBe(1);
      expect(answer.response.plans).toMatchObject([{ snapshot: { plan: { title: 'New' } } }]);
    });

    test('succeeds when the server is available again before the limit', async () => {
      let failures = 2;
      const client = createWriteClient((url, init) =>
        failures-- > 0 ? refusedFetch(url, init) : fetch(url, init)
      );
      expect((await client.writePlans({ batch: await titleBatch('New') })).attempts).toBe(3);
      expect(getPlanByUuid(db, PLAN)?.title).toBe('New');
    });

    test('a closed port gives an error that says that the change was not saved', async () => {
      const client = createWriteClient(fetch, FAILING_RETRY);
      const serverUrl = client.serverUrl;
      server.stop();
      const err = await getWriteError(client, await titleBatch('New'));
      expect(err).toBeInstanceOf(PlanServerUnavailableError);
      expect(err).toMatchObject({ mayHaveBeenSaved: false });
      expect(err.message).toContain(`Cannot reach the tim server at ${serverUrl}: `);
      expect(err.message).toMatch(
        /\. The change was not saved, and the local copy did not change\.$/
      );
      expect(requests).toBeGreaterThan(1);
    });

    test('an unknown host name was not saved', async () => {
      const client = createPlanServerClient(
        { serverUrl: 'ws://tim-server.invalid', hostId: 'laptop', token },
        fetch,
        { writeRetry: { retryDelaysMs: [] } }
      );
      expect(await getWriteError(client, await titleBatch('New'))).toMatchObject({
        mayHaveBeenSaved: false,
      });
    });

    test('a lost answer gives an error that says that the server can have saved the change', async () => {
      const err = await getWriteError(
        createWriteClient(lostAnswerFetch, FAILING_RETRY),
        await titleBatch('New')
      );
      expect(err).toBeInstanceOf(PlanServerUnavailableError);
      expect(err).toMatchObject({ mayHaveBeenSaved: true });
      // On a slow machine, the last attempt can stop at the total limit.
      expect(err.message).toMatch(
        /(The socket was closed|The operation timed out)\. The server can have saved the change\. .* Check the plan on the server/
      );
      expect(requests).toBeGreaterThan(1);
      expect(getPlanByUuid(db, PLAN)).toMatchObject({ title: 'New', revision: 2 });
    });

    test('later failures do not remove the information about a lost answer', async () => {
      const lostThen = (
        later: FetchFunction,
        writeRetry?: Partial<PlanServerWriteRetry>
      ): PlanServerClient => {
        requests = 0;
        return createWriteClient(
          (url, init) => (requests === 1 ? lostAnswerFetch(url, init) : later(url, init)),
          writeRetry
        );
      };
      expect(
        await getWriteError(lostThen(refusedFetch, FAILING_RETRY), await titleBatch('New'))
      ).toMatchObject({
        mayHaveBeenSaved: true,
        message: expect.stringMatching(
          /Unable to connect\. The server can have saved the change\./
        ),
      });

      const revoked = lostThen((url, init) => {
        revokeHost(db, 'laptop');
        return fetch(url, init);
      });
      const err = await getWriteError(revoked, await titleBatch('Newer', 'New'));
      expect(err).toBeInstanceOf(PlanServerRefusedError);
      expect(err.message).toMatch(/was revoked\. .* The server can have saved the change\./);
      expect(requests).toBe(2);
    });

    test.each([
      [502, true],
      [503, false],
      [504, true],
    ])('status %i: the change can have been saved: %s', async (status, mayHaveBeenSaved) => {
      const client = createWriteClient(async () => new Response('', { status }), FAILING_RETRY);
      expect(await getWriteError(client, await titleBatch('New'))).toMatchObject({
        name: 'PlanServerUnavailableError',
        mayHaveBeenSaved,
      });
    });

    test('an unexpected answer with status 200 is not tried again', async () => {
      const client = createWriteClient(async (url, init) => {
        await fetch(url, init);
        return Response.json({ ok: true, results: 'other' });
      });
      const err = await getWriteError(client, await titleBatch('New'));
      expect(err.message).toMatch(/unexpected answer .* The server can have saved the change\./);
      expect(requests).toBe(1);
    });

    test('a conflict, a rejection, and a revoked token are not tried again', async () => {
      const client = createWriteClient();
      const conflict = await getWriteError(client, await titleBatch('New', 'Other base'));
      expect(conflict).toBeInstanceOf(SyncWriteConflictError);
      expect(conflict).toMatchObject({ reason: 'text_merge_failed', fieldPath: 'title' });

      const operation = await patchPlanTextOperation(
        project.uuid,
        { planUuid: UNKNOWN, field: 'title', base: '', new: 'New' },
        { originNodeId: 'laptop' }
      );
      const rejection = await getWriteError(
        client,
        createBatchEnvelope({ originNodeId: 'laptop', operations: [operation] })
      );
      expect(rejection).toBeInstanceOf(SyncWriteRejectedError);

      revokeHost(db, 'laptop');
      const revoked = await getWriteError(client, await titleBatch('New'));
      expect(revoked).toBeInstanceOf(PlanServerRefusedError);
      expect(revoked.message).toMatch(/^The token of host Laptop was revoked\./);
      expect(revoked.message).not.toContain('can have saved');
      expect(requests).toBe(3);
    });

    test('a refusal with status 409 and without a write error is not a conflict', async () => {
      const client = createWriteClient(async () =>
        Response.json({ ok: false, error: 'A setup is in progress.' }, { status: 409 })
      );
      expect(await getWriteError(client, await titleBatch('New'))).toMatchObject({
        name: 'PlanServerRefusedError',
        status: 409,
        message: 'A setup is in progress.',
      });
    });

    test('the total time stays in the limit when each attempt has a timeout', async () => {
      const client = createWriteClient(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
          }),
        { totalMs: 1500, timeoutMs: 1000, retryDelaysMs: [10] }
      );
      const start = performance.now();
      const err = await getWriteError(client, await titleBatch('New'));
      const elapsed = performance.now() - start;
      expect(err).toMatchObject({ mayHaveBeenSaved: true });
      // One complete attempt, and one that stops at the total limit. Two complete attempts would
      // need more than 2000 ms.
      expect(requests).toBe(2);
      expect(elapsed).toBeGreaterThan(1400);
      expect(elapsed).toBeLessThan(1950);
    });
  });

  test('a failed reservation names the server and says that no plan was created', async () => {
    const client = server.createPlanClient('laptop', {
      writeRetry: { totalMs: 1500, retryDelaysMs: [200] },
    });
    expect(
      await createClient().reservePlanIds({ projectUuid: project.uuid, count: 2 })
    ).toMatchObject({
      startId: 2,
      endId: 3,
    });
    server.stop();
    const err = await client
      .reservePlanIds({ projectUuid: project.uuid, count: 1 })
      .catch((error: unknown) => error as Error);
    expect(err).toBeInstanceOf(PlanServerUnavailableError);
    const { message } = err as Error;
    expect(message).toContain(`Cannot reach the tim server at ${client.serverUrl}`);
    expect(message).toMatch(/tim got no ID for the new plan, so it did not create the plan\.$/);
    expect(message).not.toContain('can have saved');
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
