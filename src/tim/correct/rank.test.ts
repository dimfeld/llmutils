import { describe, expect, test } from 'vitest';

import {
  classifyKind,
  defectsAfter,
  defectsInRange,
  evidencePrs,
  rankClasses,
  type RankedClass,
  type RankFinding,
} from './rank.js';

const RANGE = { since: new Date('2026-11-01T00:00:00Z') };
const BEFORE = '2026-10-01T00:00:00.000Z';

let nextId = 1;
function finding(pr: number | string, overrides: Partial<RankFinding> = {}): RankFinding {
  return {
    id: nextId++,
    occurrenceKey: typeof pr === 'number' ? `pr${pr}` : pr,
    origin: 'agent',
    severity: 'minor',
    outcome: 'fixed',
    createdAt: '2026-12-01T00:00:00.000Z',
    isFinding: true,
    repeatOfFindingId: null,
    ...overrides,
  };
}

function rank(findings: RankFinding[], fixSessions: Record<string, number> = {}): RankedClass {
  return rankClasses([{ id: 1, findings }], RANGE, new Map(Object.entries(fixSessions)))[0];
}

describe('evidence', () => {
  test('two bots on one PR count once, and one PR is not enough for a report', () => {
    expect(rank([finding(1), finding(1)])).toMatchObject({
      kind: 'mistake',
      evidence: ['pr1'],
      reportable: false,
    });
    expect(rank([finding(1), finding(1), finding(2)])).toMatchObject({
      evidence: ['pr1', 'pr2'],
      reportable: true,
    });
  });

  test('a repeat in a stack counts once, and the same mistake in different code counts twice', () => {
    const original = finding(1);
    expect(rank([original, finding(2, { repeatOfFindingId: original.id })])).toMatchObject({
      evidence: ['pr1'],
      reportable: false,
      findingIds: [original.id, expect.any(Number)],
    });
    expect(rank([original, finding(2)]).evidence).toEqual(['pr1', 'pr2']);
  });

  test('a plan without a PR is an occurrence', () => {
    expect(rank([finding('plan:a'), finding(1)])).toMatchObject({
      occurrences: ['plan:a', 'pr1'],
      reportable: true,
    });
  });

  test('incorrect and declined findings do not count for a mistake class', () => {
    expect(
      rank([
        finding(1),
        finding(2, { outcome: 'incorrect' }),
        finding(3, { outcome: 'declined' }),
        finding(4, { outcome: 'deferred' }),
        finding(5, { outcome: 'unknown' }),
      ])
    ).toMatchObject({
      kind: 'mistake',
      occurrences: ['pr1', 'pr4', 'pr5'],
      evidence: ['pr1', 'pr4', 'pr5'],
      incorrectPrs: ['pr2'],
      declinedPrs: ['pr3'],
    });
  });

  test('uses only the time range, and ignores comments that are not findings', () => {
    const result = rank([
      finding(1, { createdAt: BEFORE }),
      finding(2, { createdAt: RANGE.since.toISOString() }),
      finding(3, { isFinding: false }),
    ]);
    expect(result.evidence).toEqual(['pr2']);
    const until = new Date('2026-12-01T00:00:00Z');
    expect(defectsInRange([finding(1)], { ...RANGE, until })).toEqual([]);
  });

  test('a repeat counts when its original is outside the range', () => {
    const original = finding(1, { createdAt: BEFORE });
    const repeats = [2, 3].map((pr) => finding(pr, { repeatOfFindingId: original.id }));
    expect(rank([original, ...repeats]).evidence).toEqual(['pr2']);
  });

  test('a defect has one outcome and one PR when its reports have different outcomes', () => {
    const original = finding(1, { outcome: 'declined' });
    const repeat = finding(2, { outcome: 'fixed', repeatOfFindingId: original.id });
    expect(rank([original, repeat])).toMatchObject({ occurrences: ['pr2'], declinedPrs: [] });
  });

  test('only defects that were first reported after a time are new', () => {
    const after = new Date('2026-11-15T00:00:00Z');
    const old = finding(1, { createdAt: BEFORE });
    const findings = [
      old,
      finding(2, { repeatOfFindingId: old.id }),
      finding(3, { createdAt: after.toISOString() }),
      finding(4),
    ];
    expect(evidencePrs(defectsAfter(findings, after), 'mistake')).toEqual(['pr4']);
  });
});

describe('class kind', () => {
  const kindOf = (counts: Partial<Record<RankFinding['outcome'], number>>): string =>
    classifyKind(
      defectsInRange(
        Object.entries(counts).flatMap(([outcome, count]) =>
          Array.from({ length: count }, (_, index) =>
            finding(index, { outcome: outcome as RankFinding['outcome'] })
          )
        ),
        RANGE
      )
    );

  test.each([
    [{ incorrect: 3, fixed: 2 }, 'review-rule'],
    [{ incorrect: 1, unknown: 4 }, 'review-rule'],
    [{ incorrect: 4 }, 'mistake'],
    [{ incorrect: 5, fixed: 4 }, 'mistake'],
    [{ unknown: 6 }, 'mistake'],
    [{ declined: 1, fixed: 3 }, 'mistake'],
    [{ declined: 2, fixed: 9 }, 'needs-decision'],
    // Both rules match, so it is a review rule.
    [{ incorrect: 3, declined: 2 }, 'review-rule'],
  ] as const)('%j gives %s', (counts, kind) => {
    expect(kindOf(counts)).toBe(kind);
  });

  test('each kind uses its own evidence', () => {
    const incorrect = [1, 1, 2, 3].map((pr) => finding(pr, { outcome: 'incorrect' }));
    expect(rank([...incorrect, finding(4)])).toMatchObject({
      kind: 'review-rule',
      evidence: ['pr1', 'pr2', 'pr3'],
    });
    const declined = [1, 2].map((pr) => finding(pr, { outcome: 'declined' }));
    expect(rank([...declined, finding(3), finding(4, { outcome: 'incorrect' })])).toMatchObject({
      kind: 'needs-decision',
      occurrences: ['pr3'],
      evidence: ['pr1', 'pr2', 'pr3'],
    });
  });
});

describe('ranking', () => {
  test('adds the highest severity of each evidence PR', () => {
    expect(
      rank([
        finding(1, { severity: 'critical' }),
        finding(1, { severity: 'major' }),
        finding(2, { severity: 'major' }),
        finding(3, { severity: 'minor' }),
        finding(4, { severity: 'info' }),
        finding(5, { severity: null }),
        // Not evidence for a mistake class.
        finding(6, { severity: 'critical', outcome: 'incorrect' }),
      ]).score
    ).toBe(8 + 4 + 1 + 0 + 1);
  });

  test('multiplies the weight of a PR with a human finding', () => {
    expect(rank([finding(1, { origin: 'human', severity: null })]).score).toBe(4);
    expect(
      rank([finding(1, { origin: 'human', severity: null }), finding(1, { severity: 'major' })])
        .score
    ).toBe(8);
  });

  test('marks a class that only people reported', () => {
    const human = finding(1, { origin: 'human' });
    expect(rank([human]).missedByReviewBots).toBe(true);
    expect(rank([human, finding(2)]).missedByReviewBots).toBe(false);
    expect(rank([]).missedByReviewBots).toBe(false);
  });

  test('sorts by score, then occurrences, then fix sessions', () => {
    const order = rankClasses(
      [
        { id: 1, findings: [finding(1, { severity: 'major' })] },
        { id: 2, findings: [finding(2, { severity: 'major' })] },
        { id: 3, findings: [1, 2, 3, 4].map((pr) => finding(pr)) },
        { id: 4, findings: [finding(5, { origin: 'human', severity: 'major' })] },
      ],
      RANGE,
      new Map([['pr2', 3]])
    );
    expect(order.map((item) => [item.classId, item.score, item.fixSessions])).toEqual([
      [4, 8, 0],
      [3, 4, 3],
      [2, 4, 3],
      [1, 4, 0],
    ]);
  });
});

test('a decided class keeps its kind when the new findings are too few to show it', () => {
  const findings = [finding(1, { outcome: 'incorrect' }), finding(2, { outcome: 'incorrect' })];
  expect(rank(findings)).toMatchObject({ kind: 'mistake', evidence: [] });
  expect(
    rankClasses([{ id: 1, kind: 'review-rule', findings }], RANGE, new Map())[0]
  ).toMatchObject({ kind: 'review-rule', evidence: ['pr1', 'pr2'], reportable: true });
});
