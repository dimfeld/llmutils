import { describe, expect, test } from 'vitest';

import { getToolResultImages, summarizeToolResultWithImages } from './tool_result_images.js';

function imageBlock(mediaType: string, data: unknown = 'aGVsbG8='): unknown {
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

describe('tool result images', () => {
  test('extracts images and replaces their data in the summary', () => {
    const data = 'A'.repeat(4096);
    const result = [
      { type: 'text', text: 'Before' },
      imageBlock('image/png', data),
      { type: 'other', value: 1 },
    ];

    expect(getToolResultImages(result)).toEqual([{ mimeType: 'image/png', data }]);
    expect(summarizeToolResultWithImages(result)).toBe(
      'Before\n[image/png, 3 KB]\n{"type":"other","value":1}'
    );
  });

  test.each([
    ['a string', 'text'],
    ['undefined', undefined],
    ['null blocks', [null]],
    ['text only', [{ type: 'text', text: 'hi' }]],
    ['an SVG image', [imageBlock('image/svg+xml')]],
    ['a missing source', [{ type: 'image' }]],
    ['empty data', [imageBlock('image/png', '')]],
    ['data that is not a string', [imageBlock('image/png', 4)]],
    [
      'a URL source',
      [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }],
    ],
  ])('finds no images in %s', (_name, result) => {
    expect(getToolResultImages(result)).toEqual([]);
    expect(summarizeToolResultWithImages(result)).toBeNull();
  });
});
