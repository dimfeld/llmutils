import * as fs from 'node:fs';
import { Readable } from 'node:stream';

import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

import { getSessionImageMimeType, resolveSessionImagePath } from '$common/session_images.js';
import { parseRemoteConnectionId } from '#lib/server/remote_sessions.js';
import { getRemoteSessionRelay } from '#lib/server/session_context.js';

/** Response headers for an image. */
function imageHeaders(mimeType: string, size: number): Record<string, string> {
  return {
    'Content-Type': mimeType,
    'Content-Length': String(size),
    'Content-Disposition': 'inline',
    'X-Content-Type-Options': 'nosniff',
    // SVG files can contain scripts. Do not let them run when the image is opened directly.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Cache-Control': 'private, max-age=86400, immutable',
  };
}

/**
 * Serves images that agents showed with the `ShowImage` tool. Only files in the session image
 * cache can be served, and only by their generated `<uuid>.<ext>` ID. With the `connectionId` of
 * a remote session, the image is fetched from the runner of the session's host.
 */
export const GET: RequestHandler = async ({ params, request, url }) => {
  const imagePath = resolveSessionImagePath(params.imageId);
  const mimeType = getSessionImageMimeType(params.imageId);
  if (imagePath === undefined || mimeType === undefined) {
    error(404, 'Image not found');
  }

  const connectionId = url.searchParams.get('connectionId');
  if (connectionId && parseRemoteConnectionId(connectionId)) {
    const image = await getRemoteSessionRelay()?.requestImage(connectionId, params.imageId);
    if (!image) {
      error(404, 'Image not found');
    }
    // Use the type of the image ID, as for local images, not the type that the runner sent.
    return new Response(new Uint8Array(image.data), {
      headers: imageHeaders(mimeType, image.data.byteLength),
    });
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
    headers: { ...imageHeaders(mimeType, stat.size), ETag: etag },
  });
};
