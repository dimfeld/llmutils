import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  getSessionImageMimeType,
  isValidSessionImageId,
  pruneSessionImages,
  resolveSessionImagePath,
  SessionImageError,
  storeSessionImage,
} from './session_images.js';

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const VALID_ID = '0f8fad5b-d9cb-469f-a165-70867728950e.png';

describe('session images', () => {
  let tempDir: string;
  let imageDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-session-images-'));
    imageDir = path.join(tempDir, 'cache', 'session-images');
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('copies an image into the cache under a generated ID', async () => {
    const source = path.join(tempDir, 'Screenshot.PNG');
    await fs.writeFile(source, PNG_BYTES);

    const stored = await storeSessionImage(source, { imageDir });

    expect(isValidSessionImageId(stored.imageId)).toBe(true);
    expect(stored.imageId.endsWith('.png')).toBe(true);
    expect(stored).toMatchObject({
      sourcePath: source,
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.length,
      storedPath: path.join(imageDir, stored.imageId),
    });

    // The copy is independent of the original file.
    await fs.rm(source);
    expect(await fs.readFile(stored.storedPath)).toEqual(PNG_BYTES);
    expect(resolveSessionImagePath(stored.imageId, imageDir)).toBe(stored.storedPath);
  });

  test('rejects relative, missing, unsupported, directory, and oversized inputs', async () => {
    await expect(storeSessionImage('shot.png', { imageDir })).rejects.toThrow(/absolute/);
    await expect(
      storeSessionImage(path.join(tempDir, 'missing.png'), { imageDir })
    ).rejects.toThrow(/does not exist/);

    const textFile = path.join(tempDir, 'notes.txt');
    await fs.writeFile(textFile, 'hello');
    await expect(storeSessionImage(textFile, { imageDir })).rejects.toThrow(/Unsupported/);

    const dirWithImageName = path.join(tempDir, 'folder.png');
    await fs.mkdir(dirWithImageName);
    await expect(storeSessionImage(dirWithImageName, { imageDir })).rejects.toThrow(
      /not a regular file/
    );

    const big = path.join(tempDir, 'big.png');
    await fs.writeFile(big, Buffer.alloc(100));
    await expect(storeSessionImage(big, { imageDir, maxBytes: 99 })).rejects.toBeInstanceOf(
      SessionImageError
    );

    // Validation runs before anything is written, so the cache directory was never created.
    await expect(fs.access(imageDir)).rejects.toThrow();
  });

  test('prunes only stored images older than the maximum age', async () => {
    await fs.mkdir(imageDir, { recursive: true });
    const oldId = '1f8fad5b-d9cb-469f-a165-70867728950e.jpg';
    const freshId = VALID_ID;
    await fs.writeFile(path.join(imageDir, oldId), 'old');
    await fs.writeFile(path.join(imageDir, freshId), 'fresh');
    await fs.writeFile(path.join(imageDir, 'unrelated.txt'), 'keep');

    const now = Date.now();
    const threeDaysAgo = new Date(now - 3 * 24 * 60 * 60 * 1000);
    await fs.utimes(path.join(imageDir, oldId), threeDaysAgo, threeDaysAgo);
    await fs.utimes(path.join(imageDir, 'unrelated.txt'), threeDaysAgo, threeDaysAgo);

    expect(await pruneSessionImages({ imageDir, now })).toBe(1);
    expect((await fs.readdir(imageDir)).sort()).toEqual([freshId, 'unrelated.txt'].sort());
  });

  test('storing an image prunes old copies', async () => {
    await fs.mkdir(imageDir, { recursive: true });
    const oldId = '2f8fad5b-d9cb-469f-a165-70867728950e.gif';
    await fs.writeFile(path.join(imageDir, oldId), 'old');
    const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await fs.utimes(path.join(imageDir, oldId), longAgo, longAgo);

    const source = path.join(tempDir, 'new.png');
    await fs.writeFile(source, PNG_BYTES);
    const stored = await storeSessionImage(source, { imageDir });

    expect(await fs.readdir(imageDir)).toEqual([stored.imageId]);
  });

  test('pruning a missing directory is a no-op', async () => {
    await expect(pruneSessionImages({ imageDir: path.join(tempDir, 'none') })).resolves.toBe(0);
  });

  test('accepts only generated image IDs', () => {
    expect(isValidSessionImageId(VALID_ID)).toBe(true);
    for (const bad of [
      '../secret.png',
      `${VALID_ID}/x`,
      VALID_ID.replace('.png', '.txt'),
      VALID_ID.toUpperCase(),
      'abc.png',
      '',
    ]) {
      expect(isValidSessionImageId(bad)).toBe(false);
      expect(resolveSessionImagePath(bad, imageDir)).toBeUndefined();
    }
    expect(getSessionImageMimeType('a.JPEG')).toBe('image/jpeg');
    expect(getSessionImageMimeType('a.svg')).toBe('image/svg+xml');
    expect(getSessionImageMimeType('a.pdf')).toBeUndefined();
  });
});
