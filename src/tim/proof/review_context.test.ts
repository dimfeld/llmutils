import { expect, test } from 'vitest';

import type { StoredProofResult } from './results_schema.js';
import { buildProofReviewContext } from './review_context.js';

test('has the parts of the result that a reviewer uses, without evidence files', () => {
  const evidence = ['AS-1/shot.png', 'AS-1/run.log'];
  const result: StoredProofResult = {
    scenarios: [
      {
        id: 'AS-1',
        source: 'acceptance',
        title: 'Reply',
        expected: 'A reply is sent.',
        checks: [
          {
            title: 'Reply is sent',
            state: 'fail',
            observed: 'No reply.',
            reproduction: 'Send a message.',
            notDefectReason: 'The bot is off.',
            evidence,
          },
          {
            title: 'Message is stored',
            state: 'pass',
            observed: 'The row exists.',
            simulated: ['Slack API'],
            evidence,
          },
        ],
      },
      {
        id: 'AS-2',
        source: 'acceptance',
        title: 'Channel',
        checks: [
          {
            title: 'Channel is found',
            state: 'not_verified',
            reason: 'external_service',
            service: 'Slack',
            unblock: 'Connect Slack.',
            evidence,
          },
          { title: 'Old name', state: 'outdated', decision: 'The name changed.' },
        ],
      },
    ],
    fixedFailures: [
      {
        scenarioId: 'AS-3',
        scenarioTitle: 'Email',
        check: { title: 'Email is sent', state: 'fail', observed: 'No email.' },
        failedRunId: 'run-1',
        fixedRunId: 'run-2',
      },
    ],
  };
  const text = buildProofReviewContext({ result, createdAt: '2026-12-17T10:00:00.000Z' });

  expect(text.startsWith('# Proof result: Failed\n')).toBe(true);
  for (const part of [
    '2026-12-17T10:00:00.000Z',
    'The severity rules do not change.',
    'not automatically a finding',
    '> Send a message.',
    '> The bot is off.',
    'External service: Slack',
    'Connect Slack.',
    'The name changed.',
    '- AS-3: Email — Email is sent',
    '- AS-1: Reply — Message is stored (simulated: Slack API)',
  ]) {
    expect(text).toContain(part);
  }
  for (const part of ['shot.png', 'run.log', 'The row exists.', 'No email.']) {
    expect(text).not.toContain(part);
  }
});

test('buildProofReviewContext states if the result is current or stale', () => {
  const run = { result: { scenarios: [] }, createdAt: '2026-12-17T10:00:00.000Z' };
  expect(
    buildProofReviewContext(run, {
      state: 'current',
      changedFiles: [],
      baseMoved: 0,
      reason: '',
    })
  ).toContain('It is current');
  const stale = buildProofReviewContext(run, {
    state: 'stale',
    changedFiles: ['src/a.ts'],
    baseMoved: null,
    reason: '',
  });
  expect(stale).toContain('It is stale: these files changed after proof: `src/a.ts`.');
  expect(
    buildProofReviewContext(run, {
      state: 'unknown',
      changedFiles: [],
      baseMoved: null,
      reason: '',
    })
  ).toContain('and the code can be newer');
});

test('lists the manual checks of the user with their notes', () => {
  const createdAt = '2026-12-17T10:00:00.000Z';
  const result: StoredProofResult = {
    scenarios: [
      {
        id: 'AS-1',
        source: 'acceptance',
        title: 'Reply',
        checks: [
          {
            title: 'Reply is sent',
            state: 'fail',
            observed: 'No reply.',
            manualCheck: { kind: 'accepted', note: 'The bot is off on purpose.', createdAt },
          },
          {
            title: 'Channel is found',
            state: 'not_verified',
            reason: 'external_service',
            manualCheck: { kind: 'checked', note: 'I opened the channel.', createdAt },
          },
        ],
      },
    ],
  };
  const text = buildProofReviewContext({ result, createdAt });

  expect(text).toContain('# Proof result: Accepted by hand');
  expect(text).toContain('## Manual checks');
  expect(text).toContain(
    'AS-1: Reply — Reply is sent: the user accepted this failure by hand. Note: The bot is off on purpose.'
  );
  expect(text).toContain(
    'AS-1: Reply — Channel is found: the user checked this gap by hand. Note: I opened the channel.'
  );
});
