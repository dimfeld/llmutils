/**
 * Images in tool results, for example when Claude reads a screenshot with the `Read` tool.
 * The web client imports this module, so it must not use Node APIs.
 */

/** Raster types only. SVG is not here because it can contain scripts. */
const TOOL_RESULT_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export interface ToolResultImage {
  mimeType: string;
  /** Base64 image data, without a `data:` prefix. */
  data: string;
}

/** Reads a `{ type: 'image', source: { type: 'base64', media_type, data } }` content block. */
function parseImageBlock(block: unknown): ToolResultImage | null {
  if (typeof block !== 'object' || block === null) return null;
  const { type, source } = block as { type?: unknown; source?: unknown };
  if (type !== 'image' || typeof source !== 'object' || source === null) return null;

  const {
    type: sourceType,
    media_type: mimeType,
    data,
  } = source as { type?: unknown; media_type?: unknown; data?: unknown };
  if (
    sourceType !== 'base64' ||
    typeof mimeType !== 'string' ||
    !TOOL_RESULT_IMAGE_MIME_TYPES.has(mimeType) ||
    typeof data !== 'string' ||
    data.length === 0
  ) {
    return null;
  }
  return { mimeType, data };
}

/** Returns the displayable images in a raw tool result, in order. */
export function getToolResultImages(result: unknown): ToolResultImage[] {
  if (!Array.isArray(result)) return [];
  return result.map(parseImageBlock).filter((image) => image !== null);
}

/**
 * Text for a tool result that contains images, with a short placeholder in place of the base64
 * data. Returns null when the result has no images, so that the caller uses its normal format.
 */
export function summarizeToolResultWithImages(result: unknown): string | null {
  if (!Array.isArray(result) || getToolResultImages(result).length === 0) return null;

  return result
    .map((block: unknown): string => {
      const image = parseImageBlock(block);
      if (image) {
        const sizeKb = Math.max(1, Math.round((image.data.length * 3) / 4 / 1024));
        return `[${image.mimeType}, ${sizeKb} KB]`;
      }
      const text = (block as { text?: unknown } | null)?.text;
      return typeof text === 'string' ? text : JSON.stringify(block);
    })
    .join('\n');
}
