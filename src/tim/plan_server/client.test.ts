import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { openDatabase } from '../db/database.js';
import { revokeHost } from '../db/host.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject, type Project } from '../db/project.js';
import { createReview, getReviewIssueById, insertReviewIssues } from '../db/review.js';
import type { FetchFunction } from '../runner/server_api.js';
import { SyncWriteConflictError, SyncWriteRejectedError } from '../sync/errors.js';
import { patchPlanTextOperation } from '../sync/operations.js';
import { createBatchEnvelope, type SyncOperationBatchEnvelope } from '../sync/types.js';
import type { ResultRecord, ResultWriteRequest } from './api_schema.js';
import {
  createPlanServerClient,
  PlanServerRefusedError,
  PlanServerUnavailableError,
  type ArtifactFileDownload,
  type PlanServerClient,
  type PlanServerTransferRetry,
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

  test('an abort stops a request and the wait for a retry, and is not an unavailable error', async () => {
    for (const fetchImpl of [
      (_url: string, init: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
      async (): Promise<Response> => new Response('Bad gateway', { status: 502 }),
    ]) {
      const requests = vi.fn(fetchImpl);
      const controller = new AbortController();
      const answer = createClient(requests)
        .getManifest(
          { trackedProjects: [] },
          { retryDelaysMs: [10_000], signal: controller.signal }
        )
        .catch((error: unknown) => error);
      await Bun.sleep(20);
      controller.abort();
      const err = await answer;
      expect(err).toMatchObject({ name: 'AbortError' });
      expect(err).not.toBeInstanceOf(PlanServerUnavailableError);
      expect(requests).toHaveBeenCalledTimes(1);
    }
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

  describe('writeResult', () => {
    const RECORD: ResultRecord = {
      kind: 'job',
      uuid: PLAN,
      projectUuid: null,
      jobType: 'agent',
      planId: null,
      planUuid: null,
      planTitle: null,
      prUrl: null,
      prNumber: null,
      workspacePath: null,
      gitRemote: null,
      buildSha: null,
      buildTime: null,
      binaryPath: null,
      status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
    };
    const unavailable = async (): Promise<Response> => new Response('', { status: 502 });

    test('each attempt has a new time', async () => {
      const bodies: ResultWriteRequest[] = [];
      const client = createClient(async (url, init) => {
        bodies.push(JSON.parse(init.body as string) as ResultWriteRequest);
        return bodies.length === 1 ? unavailable() : fetch(url, init);
      });
      await client.writeResult(RECORD, { retry: { retryDelaysMs: [30] } });
      expect(bodies.map((body) => body.record)).toEqual([RECORD, RECORD]);
      const [first, second] = bodies.map((body) => Date.parse(body.sentAt));
      expect(second - first).toBeGreaterThanOrEqual(25);
    });

    test('the retry can be replaced, also with only one attempt', async () => {
      const requests = vi.fn(unavailable);
      const client = createClient(requests);
      const getWriteError = (retry: Partial<PlanServerWriteRetry>): Promise<unknown> =>
        client.writeResult(RECORD, { retry }).catch((err: unknown) => err);

      const err = await getWriteError({ retryDelaysMs: [] });
      expect(err).toBeInstanceOf(PlanServerUnavailableError);
      expect((err as Error).message).not.toContain('plan');
      expect(requests).toHaveBeenCalledTimes(1);

      await getWriteError({ totalMs: 150, retryDelaysMs: [50] });
      expect(requests.mock.calls.length).toBeGreaterThan(2);
    });

    test('an attempt can continue after the total limit, but no new attempt starts then', async () => {
      const slow = vi.fn<FetchFunction>(async (_url, init) => {
        await Bun.sleep(150);
        init.signal!.throwIfAborted();
        return slow.mock.calls.length === 1 ? Response.json({ ok: true }) : unavailable();
      });
      const client = createClient(slow);
      const retry = { totalMs: 50, timeoutMs: 5000, retryDelaysMs: [1] };
      await client.writeResult(RECORD, { retry: { ...retry, attemptCanExceedTotal: true } });
      await expect(
        client.writeResult(RECORD, { retry: { ...retry, attemptCanExceedTotal: true } })
      ).rejects.toThrow(PlanServerUnavailableError);
      expect(slow).toHaveBeenCalledTimes(2);

      // Without the option, the total limit also stops the attempt.
      slow.mockClear();
      await expect(client.writeResult(RECORD, { retry })).rejects.toThrow(
        PlanServerUnavailableError
      );
      expect(slow).toHaveBeenCalledTimes(1);
    });

    test('an abort stops the request and the wait, and is not an unavailable error', async () => {
      const hanging: FetchFunction = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('Aborted')));
        });
      for (const fetchImpl of [hanging, unavailable]) {
        const requests = vi.fn(fetchImpl);
        const controller = new AbortController();
        const answer = createClient(requests)
          .writeResult(RECORD, { signal: controller.signal, retry: { retryDelaysMs: [10_000] } })
          .catch((err: unknown) => err);
        await Bun.sleep(20);
        controller.abort();
        expect(await answer).toMatchObject({ name: 'AbortError' });
        expect(requests).toHaveBeenCalledTimes(1);
      }
    });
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

  test('a failed resolve names the issue, and says if the change can have been saved', async () => {
    const review = createReview(db, {
      projectId: project.id,
      planUuid: PLAN,
      reviewGuide: '# Guide',
      status: 'complete',
    });
    const [issue] = insertReviewIssues(db, {
      reviewId: review.id,
      issues: [{ severity: 'major', category: 'bug', content: 'Issue' }],
    });
    const getResolveError = async (fetchImpl?: FetchFunction): Promise<Error> => {
      const client = server.createPlanClient('laptop', {
        fetchImpl,
        writeRetry: { retryDelaysMs: [] },
      });
      return client.resolveReviewIssue({ issueId: issue.id, resolved: true }).then(
        () => {
          throw new Error('The request succeeded');
        },
        (err: Error) => err
      );
    };

    const lost = await getResolveError(async (url, init) => {
      await fetch(url, init);
      throw new Error('The socket was closed');
    });
    expect(lost).toMatchObject({ name: 'PlanServerUnavailableError', mayHaveBeenSaved: true });
    expect(lost.message).toMatch(
      new RegExp(
        `The server can have saved the change of review issue ${issue.id}\\. You can safely run the command again\\.$`
      )
    );
    expect(getReviewIssueById(db, issue.id)?.resolved).toBe(1);

    const serverUrl = server.url.replace('ws:', 'http:');
    server.stop();
    const notSent = await getResolveError();
    expect(notSent).toMatchObject({ mayHaveBeenSaved: false });
    expect(notSent.message).toContain(serverUrl);
    expect(notSent.message).toMatch(
      new RegExp(`\\. The change of review issue ${issue.id} was not saved\\.$`)
    );
  });

  describe('the total retry time of plan writes, with a simulated clock', () => {
    let now: number;
    let serverIsBackAt: number;
    let attempts: number;
    let loseFirstAnswer: boolean;

    beforeEach(() => {
      now = 0;
      attempts = 0;
      serverIsBackAt = 0;
      loseFirstAnswer = false;
    });

    function createClockClient(): PlanServerClient {
      return server.createPlanClient('laptop', {
        clock: {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        },
        fetchImpl: async (url, init) => {
          attempts += 1;
          if (now < serverIsBackAt) {
            throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' });
          }
          const response = await fetch(url, init);
          if (loseFirstAnswer) {
            loseFirstAnswer = false;
            throw new Error('The socket was closed');
          }
          return response;
        },
      });
    }

    async function writeTitle(client: PlanServerClient): Promise<unknown> {
      const operation = await patchPlanTextOperation(
        project.uuid,
        { planUuid: PLAN, field: 'title', base: 'Plan', new: 'New title' },
        { originNodeId: 'laptop' }
      );
      const batch = createBatchEnvelope({ originNodeId: 'laptop', operations: [operation] });
      return client.writePlans({ batch }).catch((err: unknown) => err);
    }

    test('a write recovers after two minutes', async () => {
      serverIsBackAt = 2 * 60_000;
      const result = await writeTitle(createClockClient());
      expect(result).toMatchObject({ response: { ok: true } });
      expect(now).toBeGreaterThanOrEqual(serverIsBackAt);
      expect(now).toBeLessThan(serverIsBackAt + 10_000);
      expect(getPlanByUuid(db, PLAN)?.title).toBe('New title');
    });

    test('a response that is lost after the commit gives one applied change', async () => {
      loseFirstAnswer = true;
      const result = await writeTitle(createClockClient());
      expect(result).toMatchObject({ attempts: 2, response: { ok: true } });
      expect(getPlanByUuid(db, PLAN)?.title).toBe('New title');
    });

    test('a refusal stops at once', async () => {
      revokeHost(db, 'laptop');
      const result = await writeTitle(createClockClient());
      expect(result).toBeInstanceOf(PlanServerRefusedError);
      expect(attempts).toBe(1);
      expect(now).toBe(0);
    });

    test('a write fails after five minutes, and is not sent later', async () => {
      serverIsBackAt = Infinity;
      const result = await writeTitle(createClockClient());
      expect(result).toBeInstanceOf(PlanServerUnavailableError);
      expect((result as Error).message).toContain('The change was not saved');
      expect(now).toBeGreaterThan(5 * 60_000 - 10_000);
      expect(now).toBeLessThanOrEqual(5 * 60_000);
      const sent = attempts;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(attempts).toBe(sent);
      expect(getPlanByUuid(db, PLAN)?.title).toBe('Plan');
    });

    test('other writes keep the short retry time', async () => {
      serverIsBackAt = Infinity;
      const client = createClockClient();
      await expect(
        client.resolveReviewIssue({ issueId: 1, resolved: true } as never)
      ).rejects.toThrow(PlanServerUnavailableError);
      expect(now).toBeLessThanOrEqual(30_000);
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

  describe('artifact files', () => {
    const CONTENT = 'content';
    let directory: string;
    let artifact: ArtifactFileDownload;
    let listener: net.Server | undefined;
    let connections: number;

    beforeEach(async () => {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-artifact-client-test-'));
      connections = 0;
      artifact = {
        uuid: UNKNOWN,
        size: CONTENT.length,
        sha256: new Bun.CryptoHasher('sha256').update(CONTENT).digest('hex'),
        storagePath: path.join(directory, 'file.txt'),
      };
    });

    afterEach(async () => {
      listener?.close();
      listener = undefined;
      await fs.rm(directory, { recursive: true, force: true });
    });

    /** A client of a server that sends only a part of the first file, and then calls `onStop`. */
    async function createUnstableClient(
      onStop: (socket: net.Socket) => void,
      transferRetry: Partial<PlanServerTransferRetry>
    ): Promise<PlanServerClient> {
      listener = net.createServer((socket) => {
        socket.on('error', () => undefined);
        socket.once('data', () => {
          connections += 1;
          const head = `HTTP/1.1 200 OK\r\nContent-Length: ${CONTENT.length}\r\nConnection: close\r\n\r\n`;
          if (connections > 1) {
            socket.end(head + CONTENT);
          } else {
            socket.write(head + CONTENT.slice(0, 3), () => setTimeout(() => onStop(socket), 20));
          }
        });
      });
      await new Promise<void>((resolve) => listener!.listen(0, '127.0.0.1', resolve));
      const { port } = listener.address() as net.AddressInfo;
      return createPlanServerClient(
        { serverUrl: `ws://127.0.0.1:${port}`, hostId: 'laptop', token },
        fetch,
        { transferRetry }
      );
    }

    test.each([
      ['closes the connection', (socket: net.Socket): unknown => socket.end()],
      ['resets the connection', (socket: net.Socket): unknown => socket.resetAndDestroy()],
      ['stops sending', (): void => undefined],
    ])('tries a download again when the server %s', async (_name, onStop) => {
      const client = await createUnstableClient(onStop, { timeoutMs: 500, retryDelaysMs: [10] });
      expect(await client.downloadArtifact(artifact)).toBe(true);
      expect(connections).toBe(2);
      expect(await fs.readdir(directory)).toEqual(['file.txt']);
      expect(await fs.readFile(artifact.storagePath, 'utf8')).toBe(CONTENT);
    });

    test('starts no new attempt after the total limit, but does not cut an attempt', async () => {
      const client = await createUnstableClient(() => undefined, {
        totalMs: 100,
        timeoutMs: 300,
        retryDelaysMs: [10],
      });
      const start = performance.now();
      const err = await client.downloadArtifact(artifact).catch((error: unknown) => error as Error);
      expect(performance.now() - start).toBeGreaterThan(250);
      expect(err).toBeInstanceOf(PlanServerUnavailableError);
      expect((err as Error).message).toContain(client.serverUrl);
      expect(connections).toBe(1);
      expect(await fs.readdir(directory)).toEqual([]);
    });

    test('a refusal names the server, and does not contain the token', async () => {
      revokeHost(db, 'laptop');
      let requests = 0;
      const client = createClient((url, init) => {
        requests += 1;
        expect(url).not.toContain(token);
        return fetch(url, init);
      });
      const err = await client.downloadArtifact(artifact).catch((error: unknown) => error as Error);
      expect(err).toMatchObject({ name: 'PlanServerRefusedError', status: 403 });
      const { message } = err as Error;
      expect(message).toContain(client.serverUrl);
      expect(message).toContain('was revoked');
      expect(message).not.toContain(token);
      expect(requests).toBe(1);
    });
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
