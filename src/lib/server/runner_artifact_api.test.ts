import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ArtifactTestServer, listFiles } from '#lib/test-utils/artifact_server.js';
import { MAX_ARTIFACT_BYTES } from '$tim/artifacts/constants.js';
import { hardDeleteArtifact, softDeleteArtifact } from '$tim/artifacts/service.js';
import { resolveArtifactPath } from '$tim/artifacts/storage.js';
import { getDefaultConfig } from '$tim/configSchema.js';
import { revokeHost } from '$tim/db/host.js';
import { upsertPlanInTransaction } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { ARTIFACT_UPLOAD_HEADERS } from '$tim/plan_server/api_schema.js';
import { runnerApiBaseUrl } from '$tim/runner/server_api.js';

const PLAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_PLAN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ARTIFACT = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const CONTENT = 'the content';

function sha256(content: string): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex');
}

describe('artifact files of the runner HTTP API', () => {
  let tempDir: string;
  let server: ArtifactTestServer;
  let token: string;
  let projectUuid: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-artifact-api-test-'));
    server = new ArtifactTestServer(tempDir);
    token = server.runner.addHost('laptop');
    const project = getOrCreateProject(server.db, 'github.com__acme__app', { origin: 'created' });
    const other = getOrCreateProject(server.db, 'github.com__acme__other', { origin: 'created' });
    projectUuid = project.uuid;
    upsertPlanInTransaction(server.db, project.id, { uuid: PLAN, planId: 1, title: 'Plan' });
    upsertPlanInTransaction(server.db, other.id, { uuid: OTHER_PLAN, planId: 1, title: 'Other' });
  });

  afterEach(async () => {
    server.stop();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function request(
    method: string,
    {
      uuid = ARTIFACT,
      authorization = `Bearer ${token}`,
      headers = {},
      body,
    }: {
      uuid?: string;
      authorization?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {}
  ): Promise<Response> {
    return fetch(`${runnerApiBaseUrl(server.runner.url)}artifact/${uuid}`, {
      method,
      headers: { ...(authorization ? { Authorization: authorization } : {}), ...headers },
      body,
    });
  }

  function uploadHeaders(
    changes: Partial<Record<keyof typeof ARTIFACT_UPLOAD_HEADERS, string>> = {},
    content: string = CONTENT
  ): Record<string, string> {
    const values = {
      projectUuid,
      planUuid: PLAN,
      extension: '.txt',
      size: String(content.length),
      sha256: sha256(content),
      ...changes,
    };
    return Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        ARTIFACT_UPLOAD_HEADERS[key as keyof typeof values],
        value,
      ])
    );
  }

  async function expectRefused(response: Response, status: number, error: string): Promise<void> {
    expect(await response.json()).toEqual({ ok: false, error: expect.stringContaining(error) });
    expect(response.status).toBe(status);
  }

  test('an upload stores the file, also when it is repeated', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request('PUT', { headers: uploadHeaders(), body: CONTENT });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    const storagePath = resolveArtifactPath(projectUuid, PLAN, ARTIFACT, '.txt', server.db);
    expect(await listFiles(server.root)).toEqual([storagePath]);
    expect(await fs.readFile(storagePath, 'utf8')).toBe(CONTENT);
  });

  test('a download gives the file, also of a soft-deleted artifact', async () => {
    const { uuid, storagePath } = await server.addArtifact(PLAN, 'notes.txt', CONTENT);
    await softDeleteArtifact(uuid, { db: server.db, config: getDefaultConfig() });
    const response = await request('GET', { uuid });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(CONTENT);

    await fs.rm(storagePath);
    await expectRefused(await request('GET', { uuid }), 404, 'does not have the file');
    await expectRefused(await request('GET'), 404, 'Artifact not found');
  });

  test('a missing, unknown, or revoked token gives no access', async () => {
    const { uuid } = await server.addArtifact(PLAN, 'notes.txt', CONTENT);
    const files = await listFiles(server.root);
    const upload = { headers: uploadHeaders(), body: CONTENT };
    for (const authorization of ['', 'Bearer unknown']) {
      await expectRefused(await request('GET', { uuid, authorization }), 401, 'not valid');
      await expectRefused(await request('PUT', { ...upload, authorization }), 401, 'not valid');
    }
    revokeHost(server.db, 'laptop');
    await expectRefused(await request('GET', { uuid }), 403, 'was revoked');
    await expectRefused(await request('PUT', upload), 403, 'was revoked');
    expect(await listFiles(server.root)).toEqual(files);
  });

  test('other methods are refused', async () => {
    const response = await request('POST', { body: '{}' });
    expect(response.headers.get('Allow')).toBe('GET, PUT');
    await expectRefused(response, 405, 'Use GET or PUT');
  });

  test('invalid values are refused before a directory is made', async () => {
    const invalidUuids = ['x', '..%2F..%2Fx', `${ARTIFACT}%2F..%2Fx`];
    for (const uuid of invalidUuids) {
      const upload = { uuid, headers: uploadHeaders(), body: CONTENT };
      await expectRefused(await request('PUT', upload), 400, 'artifactUuid');
      await expectRefused(await request('GET', { uuid }), 400, 'artifactUuid');
    }
    const cases: Array<[Parameters<typeof uploadHeaders>[0], number, string]> = [
      [{ projectUuid: '../x' }, 400, 'projectUuid'],
      [{ planUuid: '..' }, 400, 'planUuid'],
      ...['../x', '/x', './x', '.a\\b', '.a.b', 'txt', '.TXT', '.a\n', `.${'a'.repeat(101)}`].map(
        (extension): [Parameters<typeof uploadHeaders>[0], number, string] => [
          { extension: encodeURIComponent(extension) },
          400,
          'extension',
        ]
      ),
      [{ extension: '%' }, 400, 'extension'],
      [{ size: '-1' }, 400, 'size'],
      [{ size: '1.5' }, 400, 'size'],
      [{ size: String(MAX_ARTIFACT_BYTES + 1) }, 413, 'too large'],
      [{ sha256: 'abc' }, 400, 'sha256'],
      [{ sha256: sha256(CONTENT).toUpperCase() }, 400, 'sha256'],
      [{ planUuid: OTHER_PLAN }, 404, 'has no plan'],
      [{ projectUuid: ARTIFACT }, 404, 'has no plan'],
    ];
    for (const [changes, status, error] of cases) {
      const response = await request('PUT', { headers: uploadHeaders(changes), body: CONTENT });
      await expectRefused(response, status, error);
    }
    await expectRefused(await request('PUT', { body: CONTENT }), 400, 'sha256');
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  test('content that does not agree with its size or SHA-256 is refused', async () => {
    for (const body of ['the CONTENT', 'the', 'the content and more']) {
      const response = await request('PUT', { headers: uploadHeaders(), body });
      expect(response.status).toBe(400);
    }
    expect(await listFiles(server.root)).toEqual([]);
  });

  test('a large file is refused before the server reads it', async () => {
    const body = 'x'.repeat(5 * 1024 * 1024);
    const headers = uploadHeaders({ planUuid: OTHER_PLAN }, body);
    await expectRefused(await request('PUT', { headers, body }), 404, 'has no plan');
  });

  test('an upload cannot change an attached artifact or bring back a deleted one', async () => {
    const { uuid, storagePath } = await server.addArtifact(PLAN, 'notes.txt', CONTENT);
    const other = 'The CONTENT';
    await expectRefused(
      await request('PUT', { uuid, headers: uploadHeaders({}, other), body: other }),
      409,
      'already exists'
    );
    // The same content, with a different extension, goes to the path of the artifact.
    const same = { uuid, headers: uploadHeaders({ extension: '.md' }), body: CONTENT };
    expect((await request('PUT', same)).status).toBe(200);
    expect(await listFiles(server.root)).toEqual([storagePath]);
    expect(await fs.readFile(storagePath, 'utf8')).toBe(CONTENT);

    await hardDeleteArtifact(uuid, { db: server.db, config: getDefaultConfig() });
    await expectRefused(
      await request('PUT', { uuid, headers: uploadHeaders(), body: CONTENT }),
      409,
      'permanently deleted'
    );
    expect(await listFiles(server.root)).toEqual([]);
  });

  test('a client that disconnects during an upload leaves no file', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { hostname, port } = new URL(server.runner.url);
    const headers = { Authorization: `Bearer ${token}`, ...uploadHeaders() };
    const socket = net.connect(Number(port), hostname);
    socket.write(
      [
        `PUT /tim-runner/api/artifact/${ARTIFACT} HTTP/1.1`,
        `Host: ${hostname}`,
        `Content-Length: ${CONTENT.length}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '',
        CONTENT.slice(0, 5),
      ].join('\r\n')
    );
    // The temporary file shows that the server reads the body.
    await expect.poll(async () => (await listFiles(server.root)).length).toBe(1);
    socket.destroy();
    await expect.poll(() => listFiles(server.root)).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
