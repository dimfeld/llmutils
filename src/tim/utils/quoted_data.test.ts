import { expect, test } from 'vitest';

import { formatDataBlock, formatQuotedBlock } from './quoted_data.js';

test('the fence of a quoted block is longer than each fence in the text', () => {
  expect(formatQuotedBlock('a\n````\nb', 'diff')).toBe('`````diff\na\n````\nb\n`````');
});

test('a data block has one JSON value on each line', () => {
  expect(formatDataBlock([{ text: 'a\n```\nb' }, { text: 'c' }])).toBe(
    '````jsonl\n{"text":"a\\n```\\nb"}\n{"text":"c"}\n````'
  );
});
