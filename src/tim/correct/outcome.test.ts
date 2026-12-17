import { describe, expect, test } from 'vitest';

import { REVIEWFLOW_LOGIN } from './comment_parsers.js';
import { determineOutcome, type FindingReply } from './outcome.js';

const reply = (body: string, author = 'dimfeld'): FindingReply => ({
  author,
  body,
  createdAt: '2026-12-01T00:00:00Z',
});
const FIXED = reply('✅ **Fixed.** Confirmed.', REVIEWFLOW_LOGIN);
const ACCEPTED = reply('✅ **Accepted.** This is a reasonable choice.', REVIEWFLOW_LOGIN);
const NOT_RESOLVED = reply('💬 **Not resolved yet.** One part is open.', REVIEWFLOW_LOGIN);

describe('determineOutcome', () => {
  test('a Fixed verdict is firm, and supplies the commit of the author reply', () => {
    expect(
      determineOutcome([reply('AI Response: Removed the field in d78f0248.'), FIXED], {
        state: 'rejected',
        reason: 'No',
      })
    ).toEqual({
      outcome: 'fixed',
      outcomeReason: null,
      outcomeSource: 'rule',
      outcomeLocked: true,
      fixSha: 'd78f0248',
    });
  });

  test('a reply with a fix commit gives fixed, before the plan disposition', () => {
    expect(
      determineOutcome([reply('Fixed in `25449216c9`: done')], {
        state: 'non-blocking',
        reason: 'Later',
      })
    ).toMatchObject({ outcome: 'fixed', outcomeLocked: true, fixSha: '25449216c9' });
  });

  test.each(['Not fixed in 25449216c9', 'Fixed in the next PR', 'Fixed.'])(
    'the reply %j is not a fix commit',
    (body) => {
      expect(determineOutcome([reply(body)], null)).toMatchObject({
        outcome: 'unknown',
        outcomeSource: 'none',
        outcomeLocked: false,
      });
    }
  );

  test('a verdict that a person writes is not a verdict', () => {
    expect(determineOutcome([reply('✅ **Fixed.** Done.')], null).outcome).toBe('unknown');
  });

  test('only the last verdict counts, and a later fix commit replaces Not resolved yet', () => {
    const claim = reply('Fixed in 1234567a');
    expect(determineOutcome([claim, NOT_RESOLVED], null).outcome).toBe('unknown');
    expect(determineOutcome([claim, NOT_RESOLVED, FIXED], null).outcome).toBe('fixed');
    expect(determineOutcome([claim, NOT_RESOLVED, reply('Fixed in abcdef12')], null)).toMatchObject(
      { outcome: 'fixed', fixSha: 'abcdef12' }
    );
  });

  test('an Accepted verdict is a provisional declined with the reason of the author', () => {
    expect(determineOutcome([reply('We keep the alias.'), ACCEPTED], null)).toEqual({
      outcome: 'declined',
      outcomeReason: 'We keep the alias.',
      outcomeSource: 'rule',
      outcomeLocked: false,
      fixSha: null,
    });
  });

  test('maps the plan dispositions', () => {
    expect(determineOutcome([], { state: 'non-blocking', reason: 'Later' })).toMatchObject({
      outcome: 'deferred',
      outcomeReason: 'Later',
      outcomeLocked: true,
    });
    expect(determineOutcome([], { state: 'rejected', reason: 'By design' })).toMatchObject({
      outcome: 'declined',
      outcomeReason: 'By design',
      outcomeLocked: false,
    });
  });

  test.each(['Duplicate of issue 10', 'This duplicates issue 12 exactly.'])(
    'the rejection %j gives unknown',
    (reason) => {
      expect(determineOutcome([], { state: 'rejected', reason })).toMatchObject({
        outcome: 'unknown',
        outcomeReason: reason,
        outcomeLocked: true,
      });
    }
  );
});
