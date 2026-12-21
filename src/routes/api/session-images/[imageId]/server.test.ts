import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { storeSessionImage } from '$common/session_images.js';
import type { RemoteSessionRelay } from '$lib/server/remote_sessions.js';
import { setRemoteSessionRelay } from '$lib/server/session_context.js';
import { GET } from './+server.js';

type GetEvent = Parameters<typeof GET>[0];

function callGet(
  imageId: string,
  init: RequestInit = {},
  connectionId?: string
): ReturnType<typeof GET> {
  const url = new URL(`http://localhost/api/session-images/${imageId}`);
  if (connectionId) url.searchParams.set('connectionId', connectionId);
  return GET({
    params: { imageId },
    url,
    request: new Request(url, init),
  } as unknown as GetEvent);
}

async function expectHttpError(promise: Promise<unknown>, status: number): Promise<void> {
  await expect(promise).rejects.toMatchObject({ status });
}

describe('/api/session-images/[imageId] GET', () => {
  let tempDir: string;
  let previousXdgCacheHome: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tim-session-image-route-'));
    previousXdgCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
  });

  afterEach(async () => {
    setRemoteSessionRelay(null);
    if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  test('serves a stored image with safe headers and supports ETag revalidation', async () => {
    const source = path.join(tempDir, 'diagram.svg');
    await fsp.writeFile(source, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const stored = await storeSessionImage(source);

    const response = await callGet(stored.imageId);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect(await response.text()).toContain('<svg');

    const etag = response.headers.get('etag');
    expect(etag).toBeTruthy();
    const cached = await callGet(stored.imageId, { headers: { 'if-none-match': etag! } });
    expect(cached.status).toBe(304);
  });

  test('returns 404 for invalid IDs, path traversal, and missing files', async () => {
    await expectHttpError(callGet('../../etc/passwd'), 404);
    await expectHttpError(callGet('not-an-id.png'), 404);
    await expectHttpError(callGet('0f8fad5b-d9cb-469f-a165-70867728950e.png'), 404);
  });

  test('does not follow a symlink placed in the image directory', async () => {
    const imageDir = path.join(tempDir, 'cache', 'tim', 'session-images');
    await fsp.mkdir(imageDir, { recursive: true });
    const secret = path.join(tempDir, 'secret.png');
    await fsp.writeFile(secret, 'secret');
    const imageId = '0f8fad5b-d9cb-469f-a165-70867728950e.png';
    await fsp.symlink(secret, path.join(imageDir, imageId));

    await expectHttpError(callGet(imageId), 404);
  });

  describe('remote sessions', () => {
    const imageId = '0f8fad5b-d9cb-469f-a165-70867728950e.png';
    let requests: Array<{ connectionId: string; imageId: string }>;

    beforeEach(() => {
      requests = [];
      // The relay itself is tested in remote_sessions.test.ts; here only its result matters.
      setRemoteSessionRelay({
        requestImage: async (connectionId: string, requestedId: string) => {
          requests.push({ connectionId, imageId: requestedId });
          return connectionId === 'laptop:online'
            ? { mimeType: 'image/png', data: Buffer.from('remote-png') }
            : null;
        },
      } as unknown as RemoteSessionRelay);
    });

    test('fetches the image of a remote session through the relay', async () => {
      const response = await callGet(imageId, {}, 'laptop:online');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('content-security-policy')).toContain('sandbox');
      expect(await response.text()).toBe('remote-png');
      expect(requests).toEqual([{ connectionId: 'laptop:online', imageId }]);
    });

    test('returns 404 when the host is offline or the image is missing', async () => {
      await expectHttpError(callGet(imageId, {}, 'laptop:offline'), 404);
    });

    test('returns 404 for a remote session when no relay exists', async () => {
      setRemoteSessionRelay(null);
      await expectHttpError(callGet(imageId, {}, 'laptop:online'), 404);
    });

    test('serves local images from the local cache, also with a local connection ID', async () => {
      const source = path.join(tempDir, 'local.png');
      await fsp.writeFile(source, 'local-png');
      const stored = await storeSessionImage(source);

      const response = await callGet(stored.imageId, {}, 'local-session-uuid');
      expect(await response.text()).toBe('local-png');
      expect(requests).toEqual([]);
    });
  });
});
