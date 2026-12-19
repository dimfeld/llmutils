import { describe, expect, test } from 'vitest';

import {
  getOutputSchemaError,
  parseScheduledTaskOutput,
  type ScheduledTaskOutputContract,
} from './output.js';
import {
  PROPOSAL_TYPES,
  PROPOSAL_TYPE_REGISTRY,
  parseProposalPayload,
  type ProposalType,
} from './proposals.js';

const CONTRACT = { proposalTypes: PROPOSAL_TYPES, outputSchema: null };
const SCHEMA = {
  type: 'object',
  properties: { count: { type: 'number' } },
  required: ['count'],
};

function getErrors(value: unknown, contract: ScheduledTaskOutputContract): string[] {
  const result = parseScheduledTaskOutput(JSON.stringify(value), contract);
  return result.ok ? [] : result.errors;
}

describe('parseScheduledTaskOutput', () => {
  test('accepts a result with only a summary', () => {
    expect(parseScheduledTaskOutput('{"summary": "All good"}', CONTRACT)).toEqual({
      ok: true,
      output: { summary: 'All good', nothingToReport: false, proposals: [], data: undefined },
    });
  });

  test('accepts all the fields', () => {
    const chat = { title: 'Fix', prompt: 'Fix it' };
    const plan = { title: 'Plan', priority: 'high' };
    const value = {
      summary: 'Text',
      nothingToReport: true,
      proposals: [
        { type: 'chat', ...chat },
        { type: 'plan', ...plan },
      ],
      data: [1, 2],
    };
    expect(parseScheduledTaskOutput(JSON.stringify(value), CONTRACT)).toEqual({
      ok: true,
      output: {
        summary: 'Text',
        nothingToReport: true,
        proposals: [
          { type: 'chat', payload: chat },
          { type: 'plan', payload: plan },
        ],
        data: [1, 2],
      },
    });
  });

  test.each([
    ['{', 'The file is not valid JSON'],
    ['[]', 'The file must contain one JSON object'],
    ['{}', 'summary: '],
    ['{"summary": " "}', 'summary: This field must not be empty'],
    ['{"summary": "x", "nothingToReport": "no"}', 'nothingToReport: '],
    ['{"summary": "x", "proposals": {}}', 'proposals: '],
    ['{"summary": "x", "proposals": ["a"]}', 'proposals.0: '],
    ['{"summary": "x", "count": 1}', 'count'],
  ])('refuses %s', (text, message) => {
    expect(parseScheduledTaskOutput(text, CONTRACT)).toEqual({
      ok: false,
      errors: [expect.stringContaining(message)],
    });
  });

  test('refuses a type that the scheduled task does not permit', () => {
    const value = {
      summary: 'x',
      proposals: [{ type: 'plan', title: 'A' }, { type: 'email' }, { title: 'No type' }],
    };
    expect(getErrors(value, { proposalTypes: ['chat'], outputSchema: null })).toEqual([
      'proposals.0.type: "plan" is not permitted. Permitted types: chat',
      'proposals.1.type: "email" is not permitted. Permitted types: chat',
      expect.stringContaining('proposals.2.type: '),
    ]);
    expect(getErrors(value, { proposalTypes: [], outputSchema: null })[0]).toContain(
      'Permitted types: none'
    );
  });

  test('checks the data against the schema of the scheduled task', () => {
    const contract = { proposalTypes: [], outputSchema: SCHEMA };
    expect(getErrors({ summary: 'x', data: { count: 1 } }, contract)).toEqual([]);
    expect(getErrors({ summary: 'x' }, contract)).toEqual([
      expect.stringContaining('data: This field is required'),
    ]);
    expect(getErrors({ summary: 'x', data: { count: 'a' } }, contract)).toEqual([
      expect.stringContaining('data/count must be number'),
    ]);
  });

  test('reports all the errors together', () => {
    const value = {
      proposals: [
        { type: 'chat', title: 'A' },
        { type: 'plan', title: '', priority: 'top' },
      ],
      data: {},
    };
    expect(getErrors(value, { proposalTypes: PROPOSAL_TYPES, outputSchema: SCHEMA })).toEqual([
      expect.stringContaining('summary: '),
      expect.stringContaining('proposals.0: prompt: '),
      'proposals.1: title: This field must not be empty',
      expect.stringContaining('proposals.1: priority: '),
      expect.stringContaining("must have required property 'count'"),
    ]);
  });
});

test('getOutputSchemaError finds schemas that cannot be used', () => {
  expect(getOutputSchemaError(SCHEMA)).toBeNull();
  expect(getOutputSchemaError('text')).toBe('The output schema must be a JSON object');
  expect(getOutputSchemaError([])).toBe('The output schema must be a JSON object');
  expect(getOutputSchemaError({ type: 'number-ish' })).toContain('The output schema is not valid');
});

test.each(PROPOSAL_TYPES)('the example of the %s type is valid', (type) => {
  const { example } = PROPOSAL_TYPE_REGISTRY[type];
  expect(parseProposalPayload(type, example)).toEqual({
    ok: true,
    proposal: { type, payload: example },
  });
});

test.each<[ProposalType, object, string | undefined]>([
  ['boardflow_issue', { title: 'A', body: 'B' }, undefined],
  ['boardflow_issue', { title: 'A' }, 'body'],
  ['boardflow_issue', { title: 'a'.repeat(301), body: 'B' }, 'title'],
  ['boardflow_issue', { title: 'A', body: 'b'.repeat(65_537) }, 'body'],
  ['boardflow_issue', { title: 'A', body: 'B', priority: 'maybe' }, 'priority'],
  ['boardflow_issue', { title: 'A', body: 'B', category: 'other' }, 'category'],
  ['boardflow_project_update', { body: 'B' }, undefined],
  ['boardflow_project_update', { projectId: 'p', body: 'B', progress: 0 }, undefined],
  ['boardflow_project_update', { projectId: 'p', body: 'B', progress: 100 }, undefined],
  ['boardflow_project_update', { projectId: 'p', body: 'B', progress: 101 }, 'progress'],
  ['boardflow_project_update', { projectId: 'p', body: 'B', progress: 1.5 }, 'progress'],
])('checks the limits of %s (case %#)', (type, payload, field) => {
  const result = parseProposalPayload(type, payload);
  expect(result.ok ? undefined : result.firstError.field).toBe(field);
});
