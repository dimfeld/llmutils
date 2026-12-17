import { expect, test } from 'vitest';
import * as z from 'zod/v4';

import { parseJsonOutput } from './json_output.js';

const schema = z.object({ value: z.number() });

test('finds the object alone, in a fence, and inside other text', () => {
  for (const text of [
    '{"value": 1}',
    'First {"a": 2}.\n```json\n{"value": 1}\n```\nDone.',
    'Result: {"value": 1} done',
  ]) {
    expect(parseJsonOutput(text, schema, 'The agent')).toEqual({ value: 1 });
  }
});

test('names the agent when there is no valid object', () => {
  expect(() => parseJsonOutput('{"value": "x"}', schema, 'The agent')).toThrow(
    /^The agent did not return a valid output object/
  );
});
