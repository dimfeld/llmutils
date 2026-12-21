import { describe, expect, test } from 'vitest';
import {
  getCompletionStatus,
  isPlanPending,
  isPlanInProgress,
  isPlanDone,
  isPlanCancelled,
  isPlanDeferred,
  isPlanActionable,
  isPlanComplete,
  isWorkComplete,
  isWorkCompleteStatus,
  getStatusDisplayName,
  isReopenableCompletedStatus,
  isValidPlanStatus,
  normalizePlanStatus,
  isPlanPlanned,
  isPlanRunnable,
  isPlannedFromParts,
  isRunnableFromParts,
  isPlanRowPlanned,
  isPlanRowRunnable,
  hasOpenFollowUpItems,
  isEpicWithoutOpenFollowUpItems,
} from './plan_state_utils.js';
import type { PlanSchema } from '../planSchema.js';

describe('plan state utilities', () => {
  describe('planned and runnable state', () => {
    test('plan helpers use the timestamp and legacy task fallback', () => {
      expect(isPlanPlanned({ planGeneratedAt: '2026-01-01T00:00:00.000Z', tasks: [] })).toBe(true);
      expect(isPlanPlanned({ tasks: [{ title: 'Legacy task', done: false }] })).toBe(true);
      expect(isPlanPlanned({ tasks: [] })).toBe(false);
      expect(isPlanPlanned({ planGeneratedAt: '', tasks: [] })).toBe(false);
    });

    test('simple plans are runnable without being planned', () => {
      expect(isPlanRunnable({ tasks: [], simple: true })).toBe(true);
      expect(isPlanPlanned({ tasks: [], simple: true })).toBe(false);
      expect(
        isPlanRunnable({
          planGeneratedAt: '2026-01-01T00:00:00.000Z',
          tasks: [],
          simple: false,
        })
      ).toBe(true);
      expect(
        isPlanRunnable({ tasks: [{ title: 'Legacy task', done: false }], simple: false })
      ).toBe(true);
      expect(isPlanRunnable({ tasks: [], simple: false })).toBe(false);
    });

    test('parts helpers use the timestamp and legacy task fallback', () => {
      expect(isPlannedFromParts('2026-01-01T00:00:00.000Z', 0)).toBe(true);
      expect(isPlannedFromParts(null, 1)).toBe(true);
      expect(isPlannedFromParts(undefined, 0)).toBe(false);
      expect(isPlannedFromParts('', 0)).toBe(false);
      expect(isRunnableFromParts('2026-01-01T00:00:00.000Z', 0, false)).toBe(true);
      expect(isRunnableFromParts(null, 1, false)).toBe(true);
      expect(isRunnableFromParts(undefined, 0, true)).toBe(true);
      expect(isRunnableFromParts(undefined, 0, false)).toBe(false);
    });

    test('row helpers use the timestamp and legacy task fallback', () => {
      expect(isPlanRowPlanned({ plan_generated_at: '2026-01-01T00:00:00.000Z' }, 0)).toBe(true);
      expect(isPlanRowPlanned({ plan_generated_at: null }, 1)).toBe(true);
      expect(isPlanRowPlanned({ plan_generated_at: null }, 0)).toBe(false);
      expect(
        isPlanRowRunnable({ plan_generated_at: '2026-01-01T00:00:00.000Z', simple: 0 }, 0)
      ).toBe(true);
      expect(isPlanRowRunnable({ plan_generated_at: null, simple: 0 }, 1)).toBe(true);
      expect(isPlanRowRunnable({ plan_generated_at: null, simple: 1 }, 0)).toBe(true);
      expect(isPlanRowRunnable({ plan_generated_at: null, simple: 0 }, 0)).toBe(false);
    });
  });

  describe('isPlanPending', () => {
    test('returns true for pending status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'pending',
        tasks: [],
      };
      expect(isPlanPending(plan)).toBe(true);
    });

    test('returns true when status is not set (defaults to pending)', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        tasks: [],
      };
      expect(isPlanPending(plan)).toBe(true);
    });

    test('returns false for other statuses', () => {
      const statuses = ['in_progress', 'done', 'cancelled', 'deferred'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanPending(plan)).toBe(false);
      }
    });
  });

  describe('isPlanInProgress', () => {
    test('returns true for in_progress status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'in_progress',
        tasks: [],
      };
      expect(isPlanInProgress(plan)).toBe(true);
    });

    test('returns false for other statuses', () => {
      const statuses = ['pending', 'done', 'cancelled', 'deferred'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanInProgress(plan)).toBe(false);
      }
    });

    test('returns false when status is not set', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        tasks: [],
      };
      expect(isPlanInProgress(plan)).toBe(false);
    });
  });

  describe('isPlanDone', () => {
    test('returns true for done status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'done',
        tasks: [],
      };
      expect(isPlanDone(plan)).toBe(true);
    });

    test('returns false for other statuses', () => {
      const statuses = ['pending', 'in_progress', 'cancelled', 'deferred'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanDone(plan)).toBe(false);
      }
    });
  });

  describe('isPlanCancelled', () => {
    test('returns true for cancelled status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'cancelled',
        tasks: [],
      };
      expect(isPlanCancelled(plan)).toBe(true);
    });

    test('returns false for other statuses', () => {
      const statuses = ['pending', 'in_progress', 'done', 'deferred'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanCancelled(plan)).toBe(false);
      }
    });
  });

  describe('isPlanDeferred', () => {
    test('returns true for deferred status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'deferred',
        tasks: [],
      };
      expect(isPlanDeferred(plan)).toBe(true);
    });

    test('returns false for other statuses', () => {
      const statuses = ['pending', 'in_progress', 'done', 'cancelled'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanDeferred(plan)).toBe(false);
      }
    });
  });

  describe('isPlanActionable', () => {
    test('returns true for pending status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'pending',
        tasks: [],
      };
      expect(isPlanActionable(plan)).toBe(true);
    });

    test('returns true for in_progress status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'in_progress',
        tasks: [],
      };
      expect(isPlanActionable(plan)).toBe(true);
    });

    test('returns true when status is not set (defaults to pending)', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        tasks: [],
      };
      expect(isPlanActionable(plan)).toBe(true);
    });

    test('returns false for complete statuses', () => {
      const statuses = ['done', 'cancelled', 'deferred'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanActionable(plan)).toBe(false);
      }
    });
  });

  describe('isPlanComplete', () => {
    test('returns true for done status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'done',
        tasks: [],
      };
      expect(isPlanComplete(plan)).toBe(true);
    });

    test('returns true for cancelled status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'cancelled',
        tasks: [],
      };
      expect(isPlanComplete(plan)).toBe(true);
    });

    test('returns true for deferred status', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        status: 'deferred',
        tasks: [],
      };
      expect(isPlanComplete(plan)).toBe(true);
    });

    test('returns false for non-complete statuses', () => {
      const statuses = [
        'pending',
        'in_progress',
        'needs_attention',
        'needs_review',
        'review_deferred',
        'reviewed',
      ] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isPlanComplete(plan)).toBe(false);
      }
    });

    test('returns false when status is not set (defaults to pending)', () => {
      const plan: PlanSchema = {
        id: 1,
        goal: 'Test goal',
        tasks: [],
      };
      expect(isPlanComplete(plan)).toBe(false);
    });
  });

  describe('isWorkComplete', () => {
    test('returns true for work-complete statuses', () => {
      const statuses = [
        'done',
        'cancelled',
        'needs_review',
        'review_deferred',
        'reviewed',
      ] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isWorkComplete(plan)).toBe(true);
      }
    });

    test('returns false for active statuses', () => {
      const statuses = ['pending', 'in_progress', 'needs_attention', 'deferred'] as const;
      for (const status of statuses) {
        const plan: PlanSchema = {
          id: 1,
          goal: 'Test goal',
          status,
          tasks: [],
        };
        expect(isWorkComplete(plan)).toBe(false);
      }
    });
  });

  describe('isWorkCompleteStatus', () => {
    test('returns true for work-complete status strings', () => {
      const statuses = [
        'done',
        'cancelled',
        'needs_review',
        'review_deferred',
        'reviewed',
      ] as const;
      for (const status of statuses) {
        expect(isWorkCompleteStatus(status)).toBe(true);
      }
    });

    test('returns false for incomplete or unknown status strings', () => {
      const statuses = [
        'pending',
        'in_progress',
        'needs_attention',
        'deferred',
        '',
        'claimed',
        null,
        undefined,
      ] as const;
      for (const status of statuses) {
        expect(isWorkCompleteStatus(status)).toBe(false);
      }
    });
  });

  describe('open follow-up items', () => {
    const doneItem = { title: 'a', description: '', done: true };
    const openItem = { title: 'b', description: '', done: false };

    test('hasOpenFollowUpItems is false for an empty list', () => {
      expect(hasOpenFollowUpItems({ tasks: [] })).toBe(false);
      expect(hasOpenFollowUpItems({})).toBe(false);
    });

    test('hasOpenFollowUpItems is false when all items are done', () => {
      expect(hasOpenFollowUpItems({ tasks: [doneItem, doneItem] })).toBe(false);
    });

    test('hasOpenFollowUpItems is true when one item is open', () => {
      expect(hasOpenFollowUpItems({ tasks: [doneItem, openItem] })).toBe(true);
    });

    test('isEpicWithoutOpenFollowUpItems is true for an epic with no items', () => {
      expect(isEpicWithoutOpenFollowUpItems({ epic: true, tasks: [] })).toBe(true);
    });

    test('isEpicWithoutOpenFollowUpItems is true for an epic with only done items', () => {
      expect(isEpicWithoutOpenFollowUpItems({ epic: true, tasks: [doneItem] })).toBe(true);
    });

    test('isEpicWithoutOpenFollowUpItems is false for an epic with an open item', () => {
      expect(isEpicWithoutOpenFollowUpItems({ epic: true, tasks: [doneItem, openItem] })).toBe(
        false
      );
    });

    test('isEpicWithoutOpenFollowUpItems is false for a plan that is not an epic', () => {
      expect(isEpicWithoutOpenFollowUpItems({ epic: false, tasks: [] })).toBe(false);
      expect(isEpicWithoutOpenFollowUpItems({ tasks: [] })).toBe(false);
    });
  });

  describe('isReopenableCompletedStatus', () => {
    test.each(['done', 'needs_review', 'review_deferred', 'reviewed'] as const)(
      'returns true for %s',
      (status) => {
        expect(isReopenableCompletedStatus(status)).toBe(true);
      }
    );

    test.each(['cancelled', 'deferred', 'pending', 'in_progress', null, undefined] as const)(
      'returns false for %s',
      (status) => {
        expect(isReopenableCompletedStatus(status)).toBe(false);
      }
    );
  });

  describe('getCompletionStatus', () => {
    test('defaults to needs_review', () => {
      expect(getCompletionStatus({})).toBe('needs_review');
    });

    test('returns configured auto-complete status', () => {
      expect(getCompletionStatus({ planAutocompleteStatus: 'done' })).toBe('done');
      expect(getCompletionStatus({ planAutocompleteStatus: 'needs_review' })).toBe('needs_review');
    });
  });

  describe('getStatusDisplayName', () => {
    test('returns correct display names for all statuses', () => {
      expect(getStatusDisplayName('pending')).toBe('Pending');
      expect(getStatusDisplayName('in_progress')).toBe('In Progress');
      expect(getStatusDisplayName('done')).toBe('Done');
      expect(getStatusDisplayName('cancelled')).toBe('Cancelled');
      expect(getStatusDisplayName('deferred')).toBe('Deferred');
      expect(getStatusDisplayName('needs_review')).toBe('Needs Review');
      expect(getStatusDisplayName('review_deferred')).toBe('Review deferred');
      expect(getStatusDisplayName('reviewed')).toBe('Reviewed');
    });

    test('returns Pending for undefined status', () => {
      expect(getStatusDisplayName(undefined)).toBe('Pending');
    });
  });

  describe('isValidPlanStatus', () => {
    test('returns true for all valid statuses', () => {
      const validStatuses = [
        'pending',
        'in_progress',
        'needs_attention',
        'done',
        'cancelled',
        'deferred',
        'needs_review',
        'review_deferred',
        'reviewed',
      ];
      for (const status of validStatuses) {
        expect(isValidPlanStatus(status)).toBe(true);
      }
    });

    test('returns false for invalid statuses', () => {
      const invalidStatuses = ['', 'completed', 'active', 'unknown', 'PENDING', 'InProgress'];
      for (const status of invalidStatuses) {
        expect(isValidPlanStatus(status)).toBe(false);
      }
    });
  });

  describe('normalizePlanStatus', () => {
    test('returns undefined for null/empty status', () => {
      expect(normalizePlanStatus(null)).toBeUndefined();
      expect(normalizePlanStatus('')).toBeUndefined();
    });

    test('returns status for valid values', () => {
      expect(normalizePlanStatus('pending')).toBe('pending');
      expect(normalizePlanStatus('in_progress')).toBe('in_progress');
      expect(normalizePlanStatus('needs_review')).toBe('needs_review');
      expect(normalizePlanStatus('reviewed')).toBe('reviewed');
    });

    test('returns undefined for invalid values', () => {
      expect(normalizePlanStatus('claimed')).toBeUndefined();
    });
  });
});
