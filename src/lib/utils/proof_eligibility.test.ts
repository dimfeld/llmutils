import { describe, expect, test } from 'vitest';

import type { ProofResultSummary } from '$tim/proof/summary.js';
import {
  canFixProofFailures,
  isPlanEligibleForProofWithConfigured,
  isProofConfigured,
  isPlanProofReady,
} from './proof_eligibility.js';

describe('isProofConfigured', () => {
  test('returns false when projectConfig is null/undefined', () => {
    expect(isProofConfigured(null)).toBe(false);
    expect(isProofConfigured(undefined)).toBe(false);
  });

  test('returns false when proofGeneration is absent', () => {
    expect(isProofConfigured({})).toBe(false);
  });

  test('returns false when instructions is missing or empty', () => {
    expect(isProofConfigured({ proofGeneration: {} })).toBe(false);
    expect(isProofConfigured({ proofGeneration: { instructions: '' } })).toBe(false);
    expect(isProofConfigured({ proofGeneration: { instructions: '   ' } })).toBe(false);
  });

  test('returns true when instructions is a non-empty string', () => {
    expect(isProofConfigured({ proofGeneration: { instructions: 'do the thing' } })).toBe(true);
  });
});

describe('isPlanProofReady', () => {
  test('returns false when plan status is not work-complete', () => {
    expect(isPlanProofReady({ status: 'pending' })).toBe(false);
    expect(isPlanProofReady({ status: 'in_progress' })).toBe(false);
  });

  test('returns true for each work-complete status', () => {
    expect(isPlanProofReady({ status: 'needs_review' })).toBe(true);
    expect(isPlanProofReady({ status: 'review_deferred' })).toBe(true);
    expect(isPlanProofReady({ status: 'reviewed' })).toBe(true);
    expect(isPlanProofReady({ status: 'done' })).toBe(true);
  });

  test('returns false when plan is null or undefined', () => {
    expect(isPlanProofReady(null)).toBe(false);
    expect(isPlanProofReady(undefined)).toBe(false);
  });

  test('an epic is ready when a child has a work-complete status', () => {
    expect(
      isPlanProofReady({ status: 'pending', epic: true, children: [{ status: 'needs_review' }] })
    ).toBe(true);
    expect(
      isPlanProofReady({
        status: 'pending',
        epic: true,
        children: [{ status: 'in_progress' }, { status: 'review_deferred' }],
      })
    ).toBe(true);
    expect(
      isPlanProofReady({
        status: 'pending',
        epic: true,
        children: [{ status: 'in_progress' }, { status: 'cancelled' }],
      })
    ).toBe(false);
    expect(isPlanProofReady({ status: 'done', epic: false })).toBe(true);
    expect(isPlanProofReady({ status: 'pending', epic: true })).toBe(false);
  });
});

describe('isPlanEligibleForProofWithConfigured', () => {
  test('uses a boolean configuration state without requiring a config object', () => {
    const readyPlan = { status: 'done' };

    expect(isPlanEligibleForProofWithConfigured(readyPlan, true)).toBe(true);
    expect(isPlanEligibleForProofWithConfigured(readyPlan, false)).toBe(false);
  });
});

describe('proof eligibility with a project config', () => {
  const isPlanEligibleForProof = (
    plan: Parameters<typeof isPlanEligibleForProofWithConfigured>[0],
    config: Parameters<typeof isProofConfigured>[0]
  ): boolean => isPlanEligibleForProofWithConfigured(plan, isProofConfigured(config));
  const configured = { proofGeneration: { instructions: 'capture screenshots' } };

  test('returns false when no proofGeneration config', () => {
    expect(isPlanEligibleForProof({ status: 'done' }, undefined)).toBe(false);
    expect(isPlanEligibleForProof({ status: 'needs_review' }, {})).toBe(false);
  });

  test('returns false when configured but plan has no completed work', () => {
    expect(isPlanEligibleForProof({ status: 'pending' }, configured)).toBe(false);
  });

  test('returns true when configured and status is needs_review', () => {
    expect(isPlanEligibleForProof({ status: 'needs_review' }, configured)).toBe(true);
  });

  test('returns true when configured and status is done', () => {
    expect(isPlanEligibleForProof({ status: 'done' }, configured)).toBe(true);
  });

  test('returns true when configured and status is review_deferred', () => {
    expect(isPlanEligibleForProof({ status: 'review_deferred' }, configured)).toBe(true);
  });

  test('returns false for an in-progress plan even when it has done follow-up items', () => {
    expect(isPlanEligibleForProof({ status: 'in_progress' }, configured)).toBe(false);
  });

  test('returns false when configured but instructions is empty string', () => {
    expect(
      isPlanEligibleForProof({ status: 'done' }, { proofGeneration: { instructions: '' } })
    ).toBe(false);
  });

  test('returns false when plan is null or undefined', () => {
    expect(isPlanEligibleForProof(null, configured)).toBe(false);
    expect(isPlanEligibleForProof(undefined, configured)).toBe(false);
  });
});

describe('canFixProofFailures', () => {
  const summary = (fixableFailures: number): ProofResultSummary => ({
    kind: 'result',
    runId: 'run-1',
    overall: 'failed',
    counts: { pass: 0, fail: 1, not_verified: 0, outdated: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    fixSessions: 0,
    fixableFailures,
    manualChecks: 0,
    openFailures: 0,
    openGaps: 0,
  });
  const plan = { status: 'needs_review' };

  test('requires an eligible plan, proof configuration, and a fixable failure', () => {
    expect(canFixProofFailures(plan, true, summary(1))).toBe(true);
    expect(canFixProofFailures(plan, false, summary(1))).toBe(false);
    expect(canFixProofFailures({ status: 'pending' }, true, summary(1))).toBe(false);
    expect(canFixProofFailures(plan, true, summary(0))).toBe(false);
    expect(canFixProofFailures(plan, true, { kind: 'old_artifacts' })).toBe(false);
    expect(canFixProofFailures(plan, true, null)).toBe(false);
  });
});
