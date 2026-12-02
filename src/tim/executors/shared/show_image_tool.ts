import * as z from 'zod/v4';

import { sendStructured } from '../../../logging.js';
import {
  getSupportedSessionImageExtensions,
  storeSessionImage,
  type StoreSessionImageOptions,
} from '../../../common/session_images.js';

/**
 * The `ShowImage` tool lets an agent show an image file to the user. The image is copied into
 * the tim session image cache (see `common/session_images.ts`) and a `show_image` structured
 * message is sent, which the tim web UI renders inline in the session transcript.
 * The Claude and Codex adapters share this contract.
 */
export const SHOW_IMAGE_TOOL_NAME = 'ShowImage';

export const SHOW_IMAGE_TOOL_DESCRIPTION = `Show an image file to the user in the tim web interface. Use it when a picture helps the user, for example a screenshot of a UI change, a chart, or a diagram. \`path\` must be the absolute path to an image file (${getSupportedSessionImageExtensions().join(', ')}). The image is copied when you call the tool, so later changes to the file do not affect what the user sees. \`caption\` is optional text that is shown with the image.`;

export const showImageToolArgumentsSchema = z
  .object({
    path: z.string().trim().min(1).max(4096).describe('Absolute path to the image file'),
    caption: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe('Optional short text to show with the image'),
  })
  .strict();

export type ShowImageToolArguments = z.infer<typeof showImageToolArgumentsSchema>;

/**
 * Trusted, executor-side handler. It returns the text result for the agent and throws when the
 * image cannot be shown; the error message is model-visible.
 */
export type ShowImageToolHandler = (args: ShowImageToolArguments) => Promise<string>;

/** Default handler: copy the image into the cache and send the `show_image` message. */
export async function showImage(
  args: ShowImageToolArguments,
  options: StoreSessionImageOptions = {}
): Promise<string> {
  const stored = await storeSessionImage(args.path, options);
  sendStructured({
    type: 'show_image',
    timestamp: new Date().toISOString(),
    imageId: stored.imageId,
    sourcePath: stored.sourcePath,
    mimeType: stored.mimeType,
    sizeBytes: stored.sizeBytes,
    ...(args.caption ? { caption: args.caption } : {}),
  });
  return `The image ${stored.sourcePath} is shown to the user.`;
}
