import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { ArtifactTestServer, listFiles } from '../../lib/test-utils/artifact_server.js';
import { getDefaultConfig } from '../configSchema.js';
import { getArtifactByUuid, listArtifactsForPlan } from '../db/artifact.js';
import { openDatabase } from '../db/database.js';
import { upsertPlanInTransaction } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { PlanServerRefusedError, PlanServerUnavailableError } from '../plan_server/client.js';
import { getPlanServer } from '../plan_server/mode.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { writePlanArtifactAttach } from '../sync/write_router.js';
import { ArtifactVerificationError } from './errors.js';
import {
  addArtifactByPlanUuid,
  ensureArtifactFile,
  hardDeleteArtifact,
  ORPHAN_SAFETY_WINDOW_MS,
  purgeArtifacts,
  restoreArtifact,
  softDeleteArtifact,
} from './service.js';
import { artifactFileExists, resolveArtifactPath, setArtifactsRootForTesting } from './storage.js';
import type { PlanArtifact } from './types.js';

const PLAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const config = getDefaultConfig();

describe('artifacts on a remote host', () => {
  let tempDir: string;
  let hostRoot: string;
  let server: ArtifactTestServer;
  let hostDb: Database;
  let projectUuid: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-remote-artifact-test-'));
    server = new ArtifactTestServer(tempDir);
    const project = getOrCreateProject(server.db, 'github.com__acme__app', { origin: 'created' });
    projectUuid = project.uuid;
    upsertPlanInTransaction(server.db, project.id, { uuid: PLAN, planId: 1, title: 'Plan' });

    hostRoot = path.join(tempDir, 'host-artifacts');
    hostDb = openDatabase(':memory:');
    setArtifactsRootForTesting(hostDb, hostRoot);
    await server.connect(hostDb, projectUuid);
  });

  afterEach(async () => {
    server.stop();
    hostDb.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function add(
    content: string,
    { source = 'notes.txt', originalFilename }: { source?: string; originalFilename?: string } = {}
  ): Promise<PlanArtifact> {
    const sourcePath = path.join(tempDir, source);
    await fs.writeFile(sourcePath, content);
    return await addArtifactByPlanUuid({
      db: hostDb,
      config,
      planUuid: PLAN,
      sourcePath,
      originalFilename,
    });
  }

  async function refresh(): Promise<void> {
    await refreshPlanData(hostDb, { projects: [{ projectUuid }] });
  }

  /** Adds an artifact on the server, and returns the row of the host. */
  async function addOnServer(content: string): Promise<PlanArtifact> {
    const { uuid } = await server.addArtifact(PLAN, 'server.txt', content);
    await refresh();
    return getArtifactByUuid(hostDb, uuid)!;
  }

  function serverRow({ uuid }: PlanArtifact): PlanArtifact {
    return getArtifactByUuid(server.db, uuid)!;
  }

  function expectNoRows(): void {
    for (const db of [server.db, hostDb]) {
      expect(listArtifactsForPlan(db, PLAN, { includeDeleted: true })).toEqual([]);
    }
  }

  async function setAge(filePath: string, ageMs: number): Promise<void> {
    const time = new Date(Date.now() - ageMs);
    await fs.utimes(filePath, time, time);
  }

  describe('add', () => {
    test('stores the same content on the two machines', async () => {
      const artifact = await add('content of the host');
      const onServer = serverRow(artifact);
      expect(artifact.storagePath).toBe(
        path.join(hostRoot, projectUuid, PLAN, `${artifact.uuid}.txt`)
      );
      expect(onServer).toEqual({
        ...artifact,
        storagePath: path.join(server.root, projectUuid, PLAN, `${artifact.uuid}.txt`),
      });
      for (const { storagePath } of [artifact, onServer]) {
        expect(await fs.readFile(storagePath, 'utf8')).toBe('content of the host');
      }
      expect(server.transfers).toEqual(['PUT']);
    });

    test.each([
      { source: 'capture.tmp', originalFilename: 'run-1/Report.MD', extension: '.md' },
      { source: 'capture.tmp', originalFilename: 'LICENSE', extension: '' },
      { source: 'notes.v1 final é', originalFilename: undefined, extension: '.v1 final é' },
    ])(
      'uses the extension of the filename: $source as $originalFilename',
      async ({ source, originalFilename, extension }) => {
        const artifact = await add('text', { source, originalFilename });
        for (const row of [artifact, serverRow(artifact)]) {
          expect(path.basename(row.storagePath)).toBe(`${artifact.uuid}${extension}`);
          expect(await fs.readFile(row.storagePath, 'utf8')).toBe('text');
        }
      }
    );

    test('an empty file works', async () => {
      const artifact = await add('');
      expect(await artifactFileExists(serverRow(artifact).storagePath)).toBe(true);
    });

    test('a connection that breaks during the upload leaves nothing', async () => {
      server.transferFetch = (url, init) =>
        fetch(url, {
          ...init,
          body: new ReadableStream({
            async start(controller): Promise<void> {
              controller.enqueue(new Uint8Array(3));
              await Bun.sleep(20);
              controller.error(new Error('The network is down'));
            },
          }),
        });
      const error = await add('content').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(PlanServerUnavailableError);
      expect((error as Error).message).toContain(getPlanServer(hostDb)!.serverUrl);
      expect(server.transfers.length).toBeGreaterThan(1);
      expectNoRows();
      expect(await listFiles(hostRoot)).toEqual([]);
      await expect.poll(() => listFiles(server.root)).toEqual([]);
    });

    test('damaged content is refused without a new attempt, and leaves nothing', async () => {
      server.transferFetch = (url, init) => fetch(url, { ...init, body: 'CONTENT' });
      const error = await add('content').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(PlanServerRefusedError);
      expect((error as Error).message).toMatch(/refused .*SHA-256/);
      expect(server.transfers).toEqual(['PUT']);
      expectNoRows();
      expect(await listFiles(tempDir)).toEqual([path.join(tempDir, 'notes.txt')]);
    });

    test('after a refused attach, only the server file stays, until a later purge', async () => {
      server.transferFetch = async (url, init) => {
        const response = await fetch(url, init);
        const [file] = await listFiles(server.root);
        await fs.appendFile(file, ' and more');
        return response;
      };
      await expect(add('content')).rejects.toThrow('has 16 bytes on the server, and not 7 bytes');
      expectNoRows();
      expect(await listFiles(hostRoot)).toEqual([]);

      const [file] = await listFiles(server.root);
      const purge = async (): Promise<number> =>
        (await purgeArtifacts({ db: server.db, config })).orphanFilesRemoved;
      await setAge(file, ORPHAN_SAFETY_WINDOW_MS - 60_000);
      expect(await purge()).toBe(0);
      await setAge(file, ORPHAN_SAFETY_WINDOW_MS + 60_000);
      expect(await purge()).toBe(1);
      expect(await listFiles(server.root)).toEqual([]);
    });
  });

  test('a server purge keeps a file that waits for its attach', async () => {
    const uuid = crypto.randomUUID();
    const content = 'waits';
    const file = {
      size: content.length,
      sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex'),
    };
    const hostPath = resolveArtifactPath(projectUuid, PLAN, uuid, '.txt', hostDb);
    const serverPath = resolveArtifactPath(projectUuid, PLAN, uuid, '.txt', server.db);
    await fs.mkdir(path.dirname(hostPath), { recursive: true });
    await fs.writeFile(hostPath, content);
    await getPlanServer(hostDb)!.uploadArtifact({
      ...file,
      uuid,
      projectUuid,
      planUuid: PLAN,
      extension: '.txt',
      storagePath: hostPath,
    });
    await setAge(serverPath, 10 * 60_000);
    const oldOrphan = path.join(path.dirname(serverPath), `${crypto.randomUUID()}.txt`);
    await fs.writeFile(oldOrphan, 'old');
    await setAge(oldOrphan, 3 * 60 * 60_000);

    expect(await purgeArtifacts({ db: server.db, config })).toMatchObject({
      orphanFilesRemoved: 1,
    });
    await writePlanArtifactAttach(hostDb, config, projectUuid, {
      ...file,
      planUuid: PLAN,
      artifactUuid: uuid,
      filename: 'notes.txt',
      mimeType: 'text/plain',
    });
    expect(await listFiles(server.root)).toEqual([serverPath]);
    expect(getArtifactByUuid(server.db, uuid)?.storagePath).toBe(serverPath);
  });

  describe('ensureArtifactFile', () => {
    test('downloads a file one time, and then works without the server', async () => {
      const artifact = await addOnServer('content of the server');
      expect(await listFiles(hostRoot)).toEqual([]);
      expect(await ensureArtifactFile(artifact, { db: hostDb })).toBe(true);
      expect(await fs.readFile(artifact.storagePath, 'utf8')).toBe('content of the server');
      expect(server.transfers).toEqual(['GET']);

      server.runner.stop();
      expect(await ensureArtifactFile(artifact, { db: hostDb })).toBe(true);
      expect(server.transfers).toEqual(['GET']);
    });

    test('replaces a local file with a wrong size', async () => {
      const artifact = await addOnServer('complete');
      await fs.mkdir(path.dirname(artifact.storagePath), { recursive: true });
      await fs.writeFile(artifact.storagePath, 'comp');
      expect(await ensureArtifactFile(artifact, { db: hostDb })).toBe(true);
      expect(await fs.readFile(artifact.storagePath, 'utf8')).toBe('complete');
    });

    test('damaged content gives an error without a new attempt, and no file', async () => {
      const artifact = await addOnServer('content');
      await fs.writeFile(serverRow(artifact).storagePath, 'CONTENT');
      const error = await ensureArtifactFile(artifact, { db: hostDb }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ArtifactVerificationError);
      expect((error as Error).message).toContain(getPlanServer(hostDb)!.serverUrl);
      expect(server.transfers).toEqual(['GET']);
      expect(await listFiles(hostRoot)).toEqual([]);
    });

    test('returns false when the server does not have the file', async () => {
      const artifact = await addOnServer('content');
      await fs.rm(serverRow(artifact).storagePath);
      expect(await ensureArtifactFile(artifact, { db: hostDb })).toBe(false);
    });

    test('gives an error when the server is stopped', async () => {
      const artifact = await addOnServer('content');
      server.runner.stop();
      await expect(ensureArtifactFile(artifact, { db: hostDb })).rejects.toThrow(
        PlanServerUnavailableError
      );
    });

    test('makes no request without a plan server', async () => {
      const artifact = serverRow(await addOnServer('content'));
      expect(await ensureArtifactFile(artifact, { db: server.db })).toBe(true);
      await fs.rm(artifact.storagePath);
      expect(await ensureArtifactFile(artifact, { db: server.db })).toBe(false);
      expect(server.transfers).toEqual([]);
    });
  });

  describe('deletion', () => {
    test('a hard delete on the host removes the row and the file on the two machines', async () => {
      const artifact = await add('content');
      expect(await hardDeleteArtifact(artifact.uuid, { db: hostDb, config })).toEqual({
        changed: true,
      });
      expectNoRows();
      await expect.poll(() => listFiles(server.root)).toEqual([]);
      expect(await listFiles(hostRoot)).toEqual([]);
    });

    test('a hard delete on the server removes the cached file at the next refresh', async () => {
      const artifact = await addOnServer('content');
      await ensureArtifactFile(artifact, { db: hostDb });
      await hardDeleteArtifact(artifact.uuid, { db: server.db, config });
      expect(await artifactFileExists(artifact.storagePath)).toBe(true);
      await refresh();
      expectNoRows();
      await expect.poll(() => listFiles(hostRoot)).toEqual([]);
      expect(await listFiles(server.root)).toEqual([]);
    });

    test('a soft delete keeps the files, and a restore needs no transfer', async () => {
      const artifact = await add('content');
      const files = [artifact.storagePath, serverRow(artifact).storagePath];
      await softDeleteArtifact(artifact.uuid, { db: hostDb, config });
      expect(serverRow(artifact).deletedAt).not.toBeNull();
      for (const file of files) expect(await artifactFileExists(file)).toBe(true);
      const { artifact: restored } = await restoreArtifact(artifact.uuid, { db: hostDb, config });
      expect(await ensureArtifactFile(restored, { db: hostDb })).toBe(true);
      expect(server.transfers).toEqual(['PUT']);
    });
  });
});
