import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getTimCacheDir } from './config_paths.js';

/**
 * Images that agents show with the `ShowImage` tool. The tool copies each image into this
 * cache directory under a random ID, so the web UI can still show the image after the agent
 * deletes or changes the original file. Copies older than `SESSION_IMAGE_MAX_AGE_MS` are pruned.
 */

/** Copies older than this are deleted when a new image is stored. */
export const SESSION_IMAGE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

/** Largest image that the tool will copy. */
export const SESSION_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

const SESSION_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

/** Image IDs are `<uuid>.<extension>`. Nothing else is accepted, so an ID can never be a path. */
const SESSION_IMAGE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|gif|webp|avif|bmp|svg)$/;

export function getSessionImageDir(): string {
  return path.join(getTimCacheDir(), 'session-images');
}

export function isValidSessionImageId(imageId: string): boolean {
  return SESSION_IMAGE_ID_PATTERN.test(imageId);
}

/** Returns the MIME type for a supported image file name, or undefined when it is not supported. */
export function getSessionImageMimeType(fileName: string): string | undefined {
  return SESSION_IMAGE_MIME_TYPES[path.extname(fileName).toLowerCase()];
}

export function getSupportedSessionImageExtensions(): string[] {
  return Object.keys(SESSION_IMAGE_MIME_TYPES);
}

/** Absolute path of a stored image, or undefined when the ID is not valid. */
export function resolveSessionImagePath(
  imageId: string,
  imageDir: string = getSessionImageDir()
): string | undefined {
  if (!isValidSessionImageId(imageId)) return undefined;
  return path.join(imageDir, imageId);
}

export interface StoredSessionImage {
  imageId: string;
  storedPath: string;
  sourcePath: string;
  mimeType: string;
  sizeBytes: number;
}

export class SessionImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionImageError';
  }
}

export interface StoreSessionImageOptions {
  imageDir?: string;
  maxBytes?: number;
  maxAgeMs?: number;
  now?: number;
}

/**
 * Copy an image into the session image cache. The source must be an absolute path to a regular
 * file with a supported image extension. Old copies are pruned on a best-effort basis.
 */
export async function storeSessionImage(
  sourcePath: string,
  options: StoreSessionImageOptions = {}
): Promise<StoredSessionImage> {
  if (!path.isAbsolute(sourcePath)) {
    throw new SessionImageError(`The image path must be absolute: ${sourcePath}`);
  }
  const mimeType = getSessionImageMimeType(sourcePath);
  if (mimeType === undefined) {
    throw new SessionImageError(
      `Unsupported image type. Supported extensions: ${getSupportedSessionImageExtensions().join(', ')}`
    );
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(sourcePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new SessionImageError(
      code === 'ENOENT'
        ? `The image file does not exist: ${sourcePath}`
        : `Cannot read the image file ${sourcePath}: ${(error as Error).message}`
    );
  }
  if (!stat.isFile()) {
    throw new SessionImageError(`The image path is not a regular file: ${sourcePath}`);
  }
  const maxBytes = options.maxBytes ?? SESSION_IMAGE_MAX_BYTES;
  if (stat.size > maxBytes) {
    throw new SessionImageError(
      `The image is too large (${stat.size} bytes). The maximum is ${maxBytes} bytes.`
    );
  }

  const imageDir = options.imageDir ?? getSessionImageDir();
  await fs.mkdir(imageDir, { recursive: true });
  await pruneSessionImages({
    imageDir,
    maxAgeMs: options.maxAgeMs,
    now: options.now,
  }).catch(() => {});

  const extension = path.extname(sourcePath).toLowerCase();
  const imageId = `${randomUUID()}${extension}`;
  const storedPath = path.join(imageDir, imageId);
  // COPYFILE_EXCL: never overwrite, although a UUID collision is not expected.
  await fs.copyFile(sourcePath, storedPath, fs.constants.COPYFILE_EXCL);
  const storedStat = await fs.stat(storedPath);

  return {
    imageId,
    storedPath,
    sourcePath,
    mimeType,
    sizeBytes: storedStat.size,
  };
}

/** Delete stored images that are older than `maxAgeMs`. Returns the number of deleted files. */
export async function pruneSessionImages(
  options: { imageDir?: string; maxAgeMs?: number; now?: number } = {}
): Promise<number> {
  const imageDir = options.imageDir ?? getSessionImageDir();
  const maxAgeMs = options.maxAgeMs ?? SESSION_IMAGE_MAX_AGE_MS;
  const cutoff = (options.now ?? Date.now()) - maxAgeMs;

  let entries: string[];
  try {
    entries = await fs.readdir(imageDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }

  let deleted = 0;
  for (const entry of entries) {
    if (!isValidSessionImageId(entry)) continue;
    const filePath = path.join(imageDir, entry);
    try {
      const stat = await fs.lstat(filePath);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        await fs.rm(filePath, { force: true });
        deleted += 1;
      }
    } catch {
      // Another process may have removed it already.
    }
  }
  return deleted;
}
