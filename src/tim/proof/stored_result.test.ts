import { describe, expect, test } from 'vitest';

import { getProofOverallResult } from './outcome.js';
import { storedProofResultSchema } from './results_schema.js';
import { buildStoredProofResult } from './stored_result.js';

const PLAN = `## Acceptance Scenarios

### AS-1: Save an order

Action: Save the order.
Expected result: The order is stored.
Services: None

### AS-2: Notify the channel

Action: Submit the order.
Expected result: Slack shows a message.
Services: Slack

## Changes Made During Implementation

- AS-2: Notifications go to
  email, and not to Slack.

## Current Progress

Slack was removed.
`;

const RUNBOOK_PLAN = `## Manual Testing Runbooks

### Runbook 1: Save an order

1. Save the order. Expected: it is stored.
`;

const RUN_ID = 'run-1';
const pass = { title: 'Check', state: 'pass', observed: 'It worked.' };

function scenario(id: string, checks: unknown[], fields: Record<string, unknown> = {}) {
  return {
    id,
    source: 'acceptance',
    title: `Agent title ${id}`,
    expected: `Agent expectation ${id}`,
    checks,
    ...fields,
  };
}

function build(scenarios: unknown[], planDetails = PLAN, executorError?: string) {
  return buildStoredProofResult({
    agentFileText: JSON.stringify({ scenarios }),
    planDetails,
    runId: RUN_ID,
    executorError,
  });
}

describe('buildStoredProofResult', () => {
  test('takes the title and expected result of an acceptance scenario from the plan', () => {
    const result = build([
      scenario('as-1', [pass], { source: 'added', steps: ['Run the command.'] }),
      scenario('AS-2', [pass]),
    ]);

    expect(result.scenarios).toEqual([
      {
        id: 'AS-1',
        source: 'acceptance',
        title: 'Save an order',
        expected: 'The order is stored.',
        steps: ['Run the command.'],
        checks: [pass],
        checkedByRunId: RUN_ID,
      },
      {
        id: 'AS-2',
        source: 'acceptance',
        title: 'Notify the channel',
        expected: 'Slack shows a message.',
        checks: [pass],
        checkedByRunId: RUN_ID,
      },
    ]);
    expect(getProofOverallResult(result)).toBe('passed');
    expect(storedProofResultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
  });

  test('adds absent scenarios and scenarios without checks as not attempted', () => {
    const result = build([scenario('AS-1', []), scenario('EXTRA-1', [])]);

    expect(result.scenarios.map((entry) => [entry.id, entry.checks])).toEqual([
      ['AS-1', [expect.objectContaining({ state: 'not_verified', reason: 'not_attempted' })]],
      ['AS-2', [expect.objectContaining({ state: 'not_verified', reason: 'not_attempted' })]],
      ['EXTRA-1', [expect.objectContaining({ state: 'not_verified', reason: 'not_attempted' })]],
    ]);
    expect(getProofOverallResult(result)).toBe('not_verified');
  });

  test('marks a scenario with an unknown acceptance ID as added', () => {
    const result = build([scenario('AS-9', [pass])]);
    expect(result.scenarios.at(-1)).toMatchObject({
      id: 'AS-9',
      source: 'added',
      title: 'Agent title AS-9',
      expected: 'Agent expectation AS-9',
    });
  });

  test('keeps a failure when the file repeats a scenario ID', () => {
    const result = build([
      scenario('AS-1', [{ title: 'Broken', state: 'fail', reproduction: 'Save it.' }]),
      scenario('AS-1', [pass]),
    ]);
    expect(result.scenarios[0].checks.map((check) => check.state)).toEqual(['fail', 'pass']);
  });

  test('keeps gaps, stand-ins, and evidence, and accepts null for unused fields', () => {
    const result = build([
      scenario('AS-2', [
        { ...pass, simulated: ['Slack API'], evidence: ['AS-2/log.txt'], reason: null },
        {
          title: 'Real workspace',
          state: 'not_verified',
          reason: 'external_service',
          service: 'Slack',
          unblock: 'Connect a Slack workspace.',
        },
        { title: 'Parent commit', state: 'not_verified', reason: 'inconclusive' },
      ]),
    ]);
    expect(result.scenarios[1].checks).toEqual([
      { ...pass, simulated: ['Slack API'], evidence: ['AS-2/log.txt'] },
      {
        title: 'Real workspace',
        state: 'not_verified',
        reason: 'external_service',
        service: 'Slack',
        unblock: 'Connect a Slack workspace.',
      },
      { title: 'Parent commit', state: 'not_verified', reason: 'inconclusive' },
    ]);
    expect(getProofOverallResult(result)).toBe('passed_with_gaps');
  });

  test('keeps a failure without a reproduction, and makes a gap without a reason inconclusive', () => {
    const result = build([
      scenario('AS-1', [{ title: 'Broken', state: 'fail' }]),
      scenario('AS-2', [{ title: 'Gap', state: 'not_verified' }]),
    ]);
    expect(result.validationError).toBeUndefined();
    expect(result.scenarios[0].checks).toEqual([{ title: 'Broken', state: 'fail' }]);
    expect(result.scenarios[1].checks).toEqual([
      { title: 'Gap', state: 'not_verified', reason: 'inconclusive' },
    ]);
    expect(getProofOverallResult(result)).toBe('failed');
  });

  test('gives the run ID only to scenarios with a finished check', () => {
    const notAttempted = { title: 'Later', state: 'not_verified', reason: 'not_attempted' };
    const result = build([
      scenario('AS-1', [notAttempted]),
      scenario('AS-2', [
        notAttempted,
        { title: 'Gap', state: 'not_verified', reason: 'environment' },
      ]),
    ]);
    expect(result.scenarios.map((entry) => entry.checkedByRunId)).toEqual([undefined, RUN_ID]);
  });

  test('accepts an outdated check only when the plan records its decision', () => {
    const outdated = { title: 'Message', state: 'outdated' };
    const result = build([
      scenario('AS-2', [
        { ...outdated, decision: 'Notifications go to email,  and not to Slack.' },
        { ...outdated, decision: 'Slack was removed.' },
        { ...outdated, decision: '  ' },
        outdated,
      ]),
    ]);

    const checks = result.scenarios[1].checks;
    expect(checks.map((check) => check.state)).toEqual(['outdated', 'fail', 'fail', 'fail']);
    expect(checks[0].stateChange).toBeUndefined();
    expect(checks[1].stateChange).toEqual({
      from: 'outdated',
      explanation: expect.stringContaining('its decision quote is not in'),
    });
    expect(checks[2].stateChange?.explanation).toContain('did not quote a decision');
    expect(checks[3].stateChange?.explanation).toContain('did not quote a decision');
    expect(getProofOverallResult(result)).toBe('failed');
  });

  test.each([
    ['absent', undefined, 'did not write results.json'],
    ['not JSON', '{"scenarios": [', 'not valid JSON'],
    ['a different shape', '{"results": []}', 'scenarios'],
    [
      'a file with an unknown state',
      JSON.stringify({ scenarios: [scenario('AS-1', [{ title: 'Check', state: 'mixed' }])] }),
      'state',
    ],
  ])('gives only gaps when the file is %s', (_name, agentFileText, message) => {
    const result = buildStoredProofResult({
      agentFileText,
      planDetails: PLAN,
      runId: RUN_ID,
    });

    expect(result.validationError).toContain(message);
    expect(result.scenarios).toEqual([
      {
        id: 'AS-1',
        source: 'acceptance',
        title: 'Save an order',
        expected: 'The order is stored.',
        checks: [expect.objectContaining({ state: 'not_verified', reason: 'environment' })],
      },
      {
        id: 'AS-2',
        source: 'acceptance',
        title: 'Notify the channel',
        expected: 'Slack shows a message.',
        checks: [expect.objectContaining({ state: 'not_verified', reason: 'environment' })],
      },
    ]);
    expect(getProofOverallResult(result)).toBe('not_verified');
  });

  test('an executor error keeps failures and never gives a pass', () => {
    const passes = build([scenario('AS-1', [pass]), scenario('AS-2', [pass])], PLAN, 'Stopped');
    expect(passes.runError).toBe('Stopped');
    expect(getProofOverallResult(passes)).toBe('not_verified');

    const failure = build(
      [scenario('AS-1', [{ title: 'Broken', state: 'fail', reproduction: 'Save it.' }])],
      PLAN,
      'Stopped'
    );
    expect(failure.scenarios[0].checks[0].state).toBe('fail');
    expect(getProofOverallResult(failure)).toBe('failed');
  });

  test('uses the runbook title and the expected result of the agent', () => {
    const result = build([scenario('RB-1', [pass])], RUNBOOK_PLAN);
    expect(result.scenarios).toEqual([
      {
        id: 'RB-1',
        source: 'acceptance',
        title: 'Runbook 1: Save an order',
        expected: 'Agent expectation RB-1',
        checks: [pass],
        checkedByRunId: RUN_ID,
      },
    ]);
  });

  test('a plan with neither section has only added scenarios', () => {
    const result = build([scenario('EXTRA-1', [pass], { source: 'added' })], '## Research');
    expect(result.scenarios.map((entry) => [entry.id, entry.source])).toEqual([
      ['EXTRA-1', 'added'],
    ]);
    expect(getProofOverallResult(result)).toBe('passed');

    const absent = buildStoredProofResult({
      agentFileText: undefined,
      planDetails: '',
      runId: RUN_ID,
    });
    expect(absent.scenarios).toEqual([]);
    expect(getProofOverallResult(absent)).toBe('not_verified');
  });
});
