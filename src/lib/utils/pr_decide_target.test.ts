import { describe, expect, test } from 'vitest';

import type { PrDecisionsSummary, StackDecisionsSummary } from '#lib/server/pr_decisions.js';

import { findActiveStackSession, getStackDecideTarget } from './pr_decide_target.js';

function pr(prNumber: number, scopeCount: number): PrDecisionsSummary {
  return {
    prUrl: `https://github.com/o/r/pull/${prNumber}`,
    prNumber,
    title: null,
    branch: `b${prNumber}`,
    decisions: [],
    scopeCount,
    scopePrNumbers: [prNumber],
    stacked: prNumber > 1,
  };
}

function stack(prs: PrDecisionsSummary[]): StackDecisionsSummary {
  return { projectId: 1, stackPrUrls: prs.map((entry) => entry.prUrl), prs };
}

describe('getStackDecideTarget', () => {
  test('picks the PR nearest the tip of a linear stack', () => {
    expect(getStackDecideTarget(stack([pr(1, 1), pr(2, 1), pr(3, 3)]))?.prNumber).toBe(3);
  });

  test('picks the tip also when the PRs above the last decision add no decisions', () => {
    expect(getStackDecideTarget(stack([pr(1, 2), pr(2, 2), pr(3, 2)]))?.prNumber).toBe(3);
  });

  test('picks the branch with the most decisions in a branched stack', () => {
    // 1 <- 2 <- 3 and 1 <- 4: the path to 3 has more decisions than the path to 4.
    expect(getStackDecideTarget(stack([pr(1, 1), pr(2, 2), pr(3, 4), pr(4, 2)]))?.prNumber).toBe(3);
  });

  test('returns null for a stack without PRs', () => {
    expect(getStackDecideTarget(stack([]))).toBeNull();
  });
});

describe('findActiveStackSession', () => {
  test('finds a fix session on any PR of the stack', () => {
    const s = stack([pr(1, 1), pr(2, 2)]);
    const calls: Array<[string, string[]]> = [];
    const result = findActiveStackSession(s, (url, commands) => {
      calls.push([url, commands]);
      return url.endsWith('/2') ? { active: true, connectionId: 'c' } : { active: false };
    });
    expect(result).toEqual({ active: true, connectionId: 'c' });
    expect(calls[0][1]).toContain('pr-decide');
    expect(findActiveStackSession(s, () => ({ active: false }))).toBeUndefined();
  });
});
