import * as fs from 'node:fs';
import { Readable } from 'node:stream';

import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { getSessionImageMimeType, resolveSessionImagePath } from '$common/session_images.js';

/**
 * Serves images that agents showed with the `ShowImage` tool. Only files in the session image
 * cache can be served, and only by their generated `<uuid>.<ext>` ID.
 */
export const GET: RequestHandler = async ({ params, request }) => {
  const imagePath = resolveSessionImagePath(params.imageId);
  const mimeType = getSessionImageMimeType(params.imageId);
  if (imagePath === undefined || mimeType === undefined) {
    error(404, 'Image not found');
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(imagePath);
  } catch {
    error(404, 'Image not found');
  }
  if (!stat.isFile()) {
    error(404, 'Image not found');
  }

  // Image IDs are random and the files never change, so size + mtime is a stable ETag.
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag } });
  }

  const stream = Readable.toWeb(
    fs.createReadStream(imagePath)
  ) as unknown as ReadableStream<Uint8Array>;
  return new Response(stream, {
    headers: {
      'Content-Type': mimeType,
      'Content-Length': String(stat.size),
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      // SVG files can contain scripts. Do not let them run when the image is opened directly.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'Cache-Control': 'private, max-age=86400, immutable',
      ETag: etag,
    },
  });
};
