import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runWithLogger } from '../../../logging/adapter.js';
import { createRecordingAdapter } from '../../../logging/test_helpers.js';
import type { ShowImageMessage } from '../../../logging/structured_messages.js';
import { showImage, showImageToolArgumentsSchema } from './show_image_tool.js';
import { createShowImageToolProvider } from '../codex_cli/show_image_dynamic_tool.js';

describe('ShowImage tool', () => {
  let tempDir: string;
  let imageDir: string;
  let source: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-show-image-'));
    imageDir = path.join(tempDir, 'images');
    source = path.join(tempDir, 'chart.webp');
    await fs.writeFile(source, 'webp-bytes');
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('copies the image and sends a show_image message', async () => {
    const { adapter, calls } = createRecordingAdapter();

    const result = await runWithLogger(adapter, () =>
      showImage({ path: source, caption: 'Weekly chart' }, { imageDir })
    );

    expect(result).toContain(source);
    const messages = calls
      .filter((call) => call.method === 'sendStructured')
      .map((call) => call.args[0] as ShowImageMessage);
    expect(messages).toHaveLength(1);
    const message = messages[0]!;
    expect(message).toMatchObject({
      type: 'show_image',
      sourcePath: source,
      mimeType: 'image/webp',
      sizeBytes: 'webp-bytes'.length,
      caption: 'Weekly chart',
    });
    expect(await fs.readFile(path.join(imageDir, message.imageId), 'utf8')).toBe('webp-bytes');
  });

  test('sends no message when the image cannot be stored', async () => {
    const { adapter, calls } = createRecordingAdapter();
    await expect(
      runWithLogger(adapter, () => showImage({ path: path.join(tempDir, 'x.png') }, { imageDir }))
    ).rejects.toThrow(/does not exist/);
    expect(calls.filter((call) => call.method === 'sendStructured')).toEqual([]);
  });

  test('argument schema rejects unknown fields and empty paths', () => {
    expect(showImageToolArgumentsSchema.safeParse({ path: '/a.png' }).success).toBe(true);
    expect(showImageToolArgumentsSchema.safeParse({ path: '  ' }).success).toBe(false);
    expect(showImageToolArgumentsSchema.safeParse({ path: '/a.png', x: 1 }).success).toBe(false);
  });

  describe('Codex dynamic tool provider', () => {
    test('defines ShowImage and routes calls to the handler', async () => {
      const { adapter, calls } = createRecordingAdapter();
      const provider = createShowImageToolProvider((args) => showImage(args, { imageDir }));

      expect(provider.definitions.map((definition) => definition.name)).toEqual(['ShowImage']);

      const result = await runWithLogger(adapter, () =>
        provider.handler({
          threadId: 't',
          turnId: 'u',
          callId: 'c',
          tool: 'ShowImage',
          arguments: { path: source },
        })
      );
      expect(result.success).toBe(true);
      expect(calls.some((call) => call.method === 'sendStructured')).toBe(true);
    });

    test('returns model-visible failures for bad arguments and handler errors', async () => {
      const provider = createShowImageToolProvider((args) => showImage(args, { imageDir }));
      const base = { threadId: 't', turnId: 'u', callId: 'c', tool: 'ShowImage' };

      const invalid = await provider.handler({ ...base, arguments: { nope: true } });
      expect(invalid.success).toBe(false);

      const missing = await provider.handler({
        ...base,
        arguments: { path: path.join(tempDir, 'missing.png') },
      });
      expect(missing.success).toBe(false);
      expect(JSON.stringify(missing.contentItems)).toContain('does not exist');

      const unknown = await provider.handler({ ...base, tool: 'Other', arguments: {} });
      expect(unknown.success).toBe(false);
    });
  });
});
