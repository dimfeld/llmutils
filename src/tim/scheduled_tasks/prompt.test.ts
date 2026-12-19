import { describe, expect, test } from 'vitest';

import { parseScheduledTaskOutput } from './output.js';
import {
  buildScheduledTaskCorrectionPrompt,
  buildScheduledTaskPrompt,
  type ScheduledTaskPromptInput,
} from './prompt.js';
import { PROPOSAL_TYPES } from './proposals.js';

const RESULT_PATH = '/workspace/.tim/tmp/scheduled-task-result-4.json';
const SCHEMA = { type: 'object', properties: { staleBranches: { type: 'array' } } };

function build(overrides: Partial<ScheduledTaskPromptInput> = {}): string {
  return buildScheduledTaskPrompt({
    prompt: 'Find the flaky tests.',
    resultPath: RESULT_PATH,
    proposalTypes: ['chat', 'plan'],
    outputSchema: null,
    lastCompletedRun: null,
    earlierProposals: [],
    ...overrides,
  });
}

describe('buildScheduledTaskPrompt', () => {
  test('starts with the user prompt, and has the path, the rules, and the types', () => {
    const prompt = build();
    expect(prompt.startsWith('Find the flaky tests.\n')).toBe(true);
    expect(prompt).toContain(RESULT_PATH);
    expect(prompt).toContain(
      'Unless the instructions above tell you to do it, do not commit, do not push, and do not change external systems'
    );
    expect(prompt).toContain('Write proposals instead.');
    expect(prompt).toContain('- `chat`: ');
    expect(prompt).toContain('- `plan`: ');
    expect(prompt).toContain('`nothingToReport`');
    expect(prompt).not.toContain('# Earlier runs');
    expect(prompt).not.toContain('JSON Schema');
  });

  test('has an example that is a valid result', () => {
    const contract = { proposalTypes: PROPOSAL_TYPES, outputSchema: null };
    const example = /```json\n([\s\S]*?)\n```/.exec(build(contract))![1];
    expect(parseScheduledTaskOutput(example, contract)).toMatchObject({
      ok: true,
      output: { proposals: PROPOSAL_TYPES.map((type) => ({ type })) },
    });
  });

  test('describes only the permitted types', () => {
    const prompt = build({ proposalTypes: ['chat'] });
    expect(prompt).toContain('"type": "chat"');
    expect(prompt).not.toContain('"type": "plan"');
    expect(prompt).not.toContain('- `plan`: ');

    const withoutTypes = build({ proposalTypes: [] });
    expect(withoutTypes).toContain('This scheduled task permits no proposals.');
    expect(withoutTypes).not.toContain('Write proposals instead.');
  });

  test('has the Boardflow lists only for the Boardflow types', () => {
    const boardflow = {
      projects: [{ id: 'p_one', name: 'Project One', status: 'active' }],
      people: [{ id: 'u_one', name: 'Person One' }],
    };
    const prompt = build({ proposalTypes: ['boardflow_issue'], boardflow });
    expect(prompt).toContain('## Boardflow projects\n\n- `p_one`: Project One (active)');
    expect(prompt).toContain('## Boardflow people\n\n- `u_one`: Person One');
    expect(build({ boardflow })).not.toContain('p_one');
    expect(build({ proposalTypes: ['boardflow_issue'], boardflow: null })).toContain(
      'Omit `projectId` and `assigneeId`.'
    );
  });

  test('has the custom schema', () => {
    const prompt = build({ outputSchema: SCHEMA });
    expect(prompt).toContain('`data` is required');
    expect(prompt).toContain(JSON.stringify(SCHEMA, null, 2));
  });

  test('has the last summary and the earlier proposals', () => {
    const prompt = build({
      lastCompletedRun: { finished_at: '2026-12-18T09:10:00.000Z', summary: 'Two flaky tests' },
      earlierProposals: [
        {
          type: 'chat',
          state: 'pending',
          original_payload: { title: 'Fix A', prompt: 'x' },
          edited_payload: null,
        },
        {
          type: 'plan',
          state: 'applied',
          original_payload: { title: 'Old title' },
          edited_payload: { title: 'New title' },
        },
        {
          type: 'chat',
          state: 'dismissed',
          original_payload: { title: 'Fix C', prompt: 'x' },
          edited_payload: null,
        },
      ],
    });
    expect(prompt).toContain('ended at 2026-12-18T09:10:00.000Z');
    expect(prompt).toContain('Two flaky tests');
    expect(prompt).toContain('Do not repeat them');
    expect(prompt).toContain(
      '- [pending] chat: Fix A\n- [applied] plan: New title\n- [dismissed] chat: Fix C'
    );
  });
});

test('the correction prompt has the path, the errors, the first output, and the format', () => {
  const prompt = buildScheduledTaskCorrectionPrompt({
    resultPath: RESULT_PATH,
    errors: ['summary: Required', 'data: Incorrect'],
    firstOutput: 'Found 3 stale branches',
    proposalTypes: ['chat'],
    outputSchema: SCHEMA,
  });
  expect(prompt).toContain(RESULT_PATH);
  expect(prompt).toContain('- summary: Required\n- data: Incorrect');
  expect(prompt).toContain('Correct only this file.');
  expect(prompt).toContain('<last_message>\nFound 3 stale branches\n</last_message>');
  expect(prompt).toContain('- `chat`: ');
  expect(prompt).toContain(JSON.stringify(SCHEMA, null, 2));
});
