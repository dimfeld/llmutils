import { describe, expect, test } from 'vitest';

import type { RankFinding } from './rank.js';
import { getClassVisibility } from './visibility.js';

const DECISION = '2026-12-01T00:00:00.000Z';
const OLD = '2026-11-20T00:00:00.000Z';
const NEW = '2026-12-05T00:00:00.000Z';

let nextId = 1;
function finding(pr: number, createdAt: string, overrides: Partial<RankFinding> = {}): RankFinding {
  return {
    id: nextId++,
    occurrenceKey: `pr${pr}`,
    origin: 'agent',
    severity: 'minor',
    outcome: 'fixed',
    createdAt,
    isFinding: true,
    repeatOfFindingId: null,
    ...overrides,
  };
}

type ClassFields = Parameters<typeof getClassVisibility>[0];
const BASE: ClassFields = {
  state: 'proposed',
  kind: 'mistake',
  permanent: 0,
  decided_at: null,
  completed_at: null,
};
const REJECTED: ClassFields = { ...BASE, state: 'rejected', decided_at: DECISION };
const COMPLETED: ClassFields = { ...BASE, state: 'completed', completed_at: DECISION };

test('a proposed or accepted class keeps its state', () => {
  const findings = [finding(1, NEW), finding(2, NEW)];
  expect(getClassVisibility(BASE, findings).status).toBe('proposed');
  expect(getClassVisibility({ ...BASE, state: 'accepted' }, findings).status).toBe('accepted');
});

describe('a rejected class', () => {
  test('is shown again only with two new PRs', () => {
    const old = [finding(1, OLD), finding(2, OLD)];
    expect(getClassVisibility(REJECTED, old)).toEqual({ status: 'hidden', newEvidence: [] });

    const oneNew = [...old, finding(3, NEW), finding(3, NEW)];
    expect(getClassVisibility(REJECTED, oneNew)).toEqual({
      status: 'hidden',
      newEvidence: ['pr3'],
    });
    expect(getClassVisibility(REJECTED, [...oneNew, finding(4, NEW)])).toEqual({
      status: 'shown-again',
      newEvidence: ['pr3', 'pr4'],
    });
  });

  test('does not count earlier PRs, repeats of old defects, or a finding at the decision time', () => {
    const old = finding(1, OLD);
    const findings = [
      old,
      finding(1, NEW),
      finding(2, NEW, { repeatOfFindingId: old.id }),
      finding(3, DECISION),
      finding(4, NEW),
    ];
    expect(getClassVisibility(REJECTED, findings)).toEqual({
      status: 'hidden',
      newEvidence: ['pr4'],
    });
  });

  test('counts a PR whose earlier findings were not evidence', () => {
    const findings = [finding(1, OLD, { outcome: 'incorrect' }), finding(1, NEW), finding(2, NEW)];
    expect(getClassVisibility(REJECTED, findings).status).toBe('shown-again');
  });

  test('uses the kind that the user rejected', () => {
    const incorrect = [
      finding(1, NEW, { outcome: 'incorrect' }),
      finding(2, NEW, { outcome: 'incorrect' }),
    ];
    expect(getClassVisibility(REJECTED, incorrect).status).toBe('hidden');
    expect(getClassVisibility({ ...REJECTED, kind: 'review-rule' }, incorrect).status).toBe(
      'shown-again'
    );
  });

  test('stays hidden after a permanent rejection', () => {
    const findings = [finding(1, NEW), finding(2, NEW), finding(3, NEW)];
    expect(getClassVisibility({ ...REJECTED, permanent: 1 }, findings).status).toBe('hidden');
  });
});

test('a completed class returns with one new PR', () => {
  const old = [finding(1, OLD), finding(2, OLD)];
  expect(getClassVisibility(COMPLETED, old).status).toBe('hidden');
  expect(getClassVisibility(COMPLETED, [...old, finding(1, NEW)]).status).toBe('hidden');
  expect(getClassVisibility(COMPLETED, [...old, finding(3, NEW)])).toEqual({
    status: 'returned',
    newEvidence: ['pr3'],
  });
});
