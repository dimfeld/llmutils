import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { storeSessionImage } from '$common/session_images.js';
import { GET } from './+server.js';

type GetEvent = Parameters<typeof GET>[0];

function callGet(imageId: string, init: RequestInit = {}): ReturnType<typeof GET> {
  return GET({
    params: { imageId },
    request: new Request(`http://localhost/api/session-images/${imageId}`, init),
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
});
