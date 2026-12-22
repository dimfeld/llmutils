import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { getTimDataDir } from '../../common/config_paths.js';
import { MAX_ARTIFACT_BYTES } from './constants.js';
import { ArtifactTooLargeError, ArtifactVerificationError } from './errors.js';

export interface StoredArtifactFile {
  size: number;
  sha256: string;
  mimeType: string;
  storagePath: string;
  filename: string;
  ext: string;
}

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.log': 'text/plain',
  '.m4v': 'video/x-m4v',
  '.md': 'text/markdown',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
};

/** A test has the server and a remote host in one process, so each database can have its own root. */
const testArtifactsRoots = new WeakMap<Database, string>();

export function setArtifactsRootForTesting(db: Database, root: string): void {
  testArtifactsRoots.set(db, root);
}

export function getArtifactsRoot(db?: Database): string {
  return (db && testArtifactsRoots.get(db)) ?? path.join(getTimDataDir(), 'artifacts');
}

/** The extension of a stored file. Use the filename of the artifact, not of its source file. */
export function getArtifactExtension(filename: string): string {
  return path.extname(filename).toLowerCase();
}

export function resolveArtifactPath(
  projectUuid: string,
  planUuid: string,
  artifactUuid: string,
  ext: string,
  db?: Database
): string {
  return path.join(getArtifactsRoot(db), projectUuid, planUuid, `${artifactUuid}${ext}`);
}

function mimeTypeForExtension(ext: string): string {
  return MIME_TYPES_BY_EXTENSION[ext] ?? 'application/octet-stream';
}

/**
 * Copies a file to the storage directory. `artifactFilename` is the filename of the artifact, when
 * it is not the name of the source file. It gives the extension of the stored file, and the source
 * file gives the MIME type.
 */
export async function storeArtifactFile(
  sourcePath: string,
  projectUuid: string,
  planUuid: string,
  artifactUuid: string,
  artifactFilename?: string,
  db?: Database
): Promise<StoredArtifactFile> {
  const resolvedSourcePath = path.resolve(process.cwd(), sourcePath);
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolvedSourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Artifact source file does not exist: ${resolvedSourcePath}`, {
        cause: error,
      });
    }
    throw error;
  }

  if (!stat.isFile()) {
    throw new Error(`Artifact source path is not a regular file: ${resolvedSourcePath}`);
  }
  if (stat.size > MAX_ARTIFACT_BYTES) {
    throw new ArtifactTooLargeError(stat.size);
  }

  const filename = path.basename(resolvedSourcePath);
  const ext = getArtifactExtension(artifactFilename ?? filename);
  const storagePath = resolveArtifactPath(projectUuid, planUuid, artifactUuid, ext, db);
  await fsp.mkdir(path.dirname(storagePath), { recursive: true });

  const hash = createHash('sha256');
  let size = 0;
  const hashAndLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_ARTIFACT_BYTES) {
        callback(new ArtifactTooLargeError(size));
        return;
      }

      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      fs.createReadStream(resolvedSourcePath),
      hashAndLimit,
      fs.createWriteStream(storagePath)
    );
  } catch (error) {
    await removeArtifactFile(storagePath);
    throw error;
  }

  return {
    size,
    sha256: hash.digest('hex'),
    mimeType: mimeTypeForExtension(getArtifactExtension(filename)),
    storagePath,
    filename,
    ext,
  };
}

/**
 * Writes a transferred file to its storage path. The file gets its final name only after the size
 * and the SHA-256 are correct. After an error, there is no new file, and an existing file does not
 * change. Throws `ArtifactVerificationError` for wrong content.
 */
export async function writeVerifiedArtifactFile(
  body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  storagePath: string,
  expected: { size: number; sha256: string }
): Promise<void> {
  const directory = path.dirname(storagePath);
  await fsp.mkdir(directory, { recursive: true });
  // The name has no artifact UUID, so the orphan purge removes the file of a stopped process.
  const temporaryPath = path.join(directory, `.tmp-${randomUUID()}`);

  const maxBytes = Math.min(expected.size, MAX_ARTIFACT_BYTES);
  const hash = createHash('sha256');
  let size = 0;
  const hashAndLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(new ArtifactVerificationError(`The file has more than ${maxBytes} bytes.`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(body, hashAndLimit, fs.createWriteStream(temporaryPath, { flags: 'wx' }));
    if (size !== expected.size) {
      throw new ArtifactVerificationError(
        `The file has ${size} bytes, but the expected size is ${expected.size} bytes.`
      );
    }
    if (hash.digest('hex') !== expected.sha256) {
      throw new ArtifactVerificationError('The SHA-256 of the file is not correct.');
    }
    await fsp.rename(temporaryPath, storagePath);
  } catch (error) {
    await removeArtifactFile(temporaryPath);
    throw error;
  }
}

export async function removeArtifactFile(storagePath: string): Promise<void> {
  try {
    await fsp.unlink(storagePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

/** The size of a stored file, or null when there is no regular file at the path. */
export async function artifactFileSize(storagePath: string): Promise<number | null> {
  try {
    const stat = await fsp.stat(storagePath);
    return stat.isFile() ? stat.size : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/** The same as `artifactFileSize()`, for code in a database transaction. */
export function artifactFileSizeSync(storagePath: string): number | null {
  const stat = fs.statSync(storagePath, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.size : null;
}

export async function artifactFileExists(storagePath: string): Promise<boolean> {
  return (await artifactFileSize(storagePath)) !== null;
}
