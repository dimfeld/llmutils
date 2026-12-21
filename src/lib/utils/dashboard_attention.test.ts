import { describe, expect, test } from 'vitest';
import type { SessionData } from '$lib/types/session.js';
import {
  deriveActiveEpics,
  deriveAttentionItems,
  deriveRunningNowSessions,
  deriveReadyToStartPlans,
  indexSessionsByPlanUuid,
  type ActionablePr,
  type DashboardPlan,
} from './dashboard_attention.js';

function makePlan(overrides: Partial<DashboardPlan> & { uuid: string }): DashboardPlan {
  return {
    projectId: 1,
    planId: 100,
    title: 'Test Plan',
    status: 'in_progress',
    displayStatus: 'in_progress',
    priority: 'medium',
    epic: false,
    canUpdateDocs: false,
    hasPr: false,
    depsFullyResolved: true,
    taskCounts: { done: 0, total: 0 },
    reviewIssueCount: 0,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionData> & { connectionId: string }): SessionData {
  return {
    sessionInfo: {
      command: 'agent',
    },
    status: 'active',
    projectId: 1,
    planContent: null,
    planTasks: [],
    processTree: [],
    messages: [],
    activePrompts: [],
    isReplaying: false,
    groupKey: 'group',
    connectedAt: '2026-01-01T00:00:00Z',
    disconnectedAt: null,
    ...overrides,
  };
}

function makeActionablePr(overrides: Partial<ActionablePr> & { prUrl: string }): ActionablePr {
  return {
    prNumber: 42,
    title: 'Fix stuff',
    owner: 'org',
    repo: 'repo',
    author: 'user',
    actionReason: 'ready_to_merge',
    checkStatus: 'passing',
    linkedPlanId: null,
    linkedPlanUuid: null,
    linkedPlanTitle: null,
    projectId: 1,
    additions: null,
    deletions: null,
    changedFiles: null,
    reviewRequestedAt: null,
    ...overrides,
  };
}

function planIndex(sessions: SessionData[]): Map<string, SessionData[]> {
  return indexSessionsByPlanUuid(sessions);
}

describe('deriveAttentionItems', () => {
  test('shows needs_attention without a session', () => {
    const plan = makePlan({
      uuid: 'failed-plan',
      status: 'needs_attention',
      displayStatus: 'needs_attention',
    });
    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toMatchObject([
      { planUuid: 'failed-plan', reasons: [{ type: 'needs_attention' }] },
    ]);
  });

  test('returns empty when no plans or sessions', () => {
    const result = deriveAttentionItems([], planIndex([]), []);
    expect(result.planItems).toEqual([]);
    expect(result.stackedPlanItems).toEqual([]);
    expect(result.reviewedPlanItems).toEqual([]);
    expect(result.ownedPrItems).toEqual([]);
    expect(result.prReviewItems).toEqual([]);
  });

  test('does not include plans that have an active session, even if waiting for input', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
      activePrompts: [
        {
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'Continue?' },
        },
      ],
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    expect(result.planItems).toEqual([]);
  });

  test('detects needs_review status', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'needs_review' });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].reasons).toEqual([{ type: 'needs_review' }]);
  });

  test('returns reviewed status separately', () => {
    const plan = makePlan({ uuid: 'plan-reviewed', displayStatus: 'reviewed' });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toEqual([]);
    expect(result.reviewedPlanItems).toHaveLength(1);
    expect(result.reviewedPlanItems[0]).toEqual(
      expect.objectContaining({
        planUuid: 'plan-reviewed',
        reasons: [{ type: 'reviewed' }],
      })
    );
  });

  test('returns stacked needs_review plans separately', () => {
    const plan = makePlan({
      uuid: 'plan-stacked',
      displayStatus: 'needs_review',
      depsFullyResolved: false,
    });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toEqual([]);
    expect(result.stackedPlanItems).toHaveLength(1);
    expect(result.stackedPlanItems[0]).toEqual(
      expect.objectContaining({
        depsFullyResolved: false,
        reasons: [{ type: 'needs_review' }],
      })
    );
  });

  test('keeps stacked needs_review plans out of directly actionable plan items', () => {
    const stacked = makePlan({
      uuid: 'stacked',
      displayStatus: 'needs_review',
      depsFullyResolved: false,
    });
    const actionable = makePlan({
      uuid: 'actionable',
      displayStatus: 'needs_review',
      depsFullyResolved: true,
    });

    const result = deriveAttentionItems([stacked, actionable], planIndex([]), []);
    expect(result.planItems.map((item) => item.planUuid)).toEqual(['actionable']);
    expect(result.stackedPlanItems.map((item) => item.planUuid)).toEqual(['stacked']);
  });

  test('preserves epic flag on plan attention items', () => {
    const plan = makePlan({
      uuid: 'plan-1',
      displayStatus: 'needs_review',
      epic: true,
    });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].epic).toBe(true);
  });

  test('detects agent_finished from offline session + in_progress plan', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const session = makeSession({
      connectionId: 'sess-1',
      status: 'offline',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].reasons).toEqual([{ type: 'agent_finished' }]);
  });

  test('detects agent_finished from an offline CI fix session', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const session = makeSession({
      connectionId: 'ci-fix-1',
      status: 'offline',
      sessionInfo: { command: 'ci-fix', planUuid: 'plan-1' },
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].reasons).toEqual([{ type: 'agent_finished' }]);
  });

  test('does not flag agent_finished for offline session when plan is not in_progress', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'needs_review' });
    const session = makeSession({
      connectionId: 'sess-1',
      status: 'offline',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    expect(result.planItems).toHaveLength(1);
    // Should have needs_review but NOT agent_finished
    expect(result.planItems[0].reasons).toEqual([{ type: 'needs_review' }]);
  });

  test('excludes plans with active sessions even when offline agent finished reason exists', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const activeSession = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
      activePrompts: [
        {
          requestId: 'req-1',
          promptType: 'input',
          promptConfig: { message: 'Enter value' },
        },
      ],
    });
    const offlineSession = makeSession({
      connectionId: 'sess-2',
      status: 'offline',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    const result = deriveAttentionItems([plan], planIndex([activeSession, offlineSession]), []);
    expect(result.planItems).toEqual([]);
  });

  test('still includes plan needing review when no active session exists', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'needs_review' });
    const session = makeSession({
      connectionId: 'sess-1',
      status: 'offline',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0]).toEqual(
      expect.objectContaining({
        planUuid: 'plan-1',
        reasons: [{ type: 'needs_review' }],
      })
    );
  });

  test('only adds agent_finished once even with multiple offline sessions', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const sessions = [
      makeSession({
        connectionId: 'sess-1',
        status: 'offline',
        sessionInfo: { command: 'agent', planUuid: 'plan-1' },
      }),
      makeSession({
        connectionId: 'sess-2',
        status: 'offline',
        sessionInfo: { command: 'agent', planUuid: 'plan-1' },
      }),
    ];

    const result = deriveAttentionItems([plan], planIndex(sessions), []);
    const agentFinished = result.planItems[0].reasons.filter((r) => r.type === 'agent_finished');
    expect(agentFinished).toHaveLength(1);
  });

  test('does not flag agent_finished for offline non-agent session', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const session = makeSession({
      connectionId: 'sess-1',
      status: 'offline',
      sessionInfo: { command: 'show', planUuid: 'plan-1' },
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    // Non-agent commands like 'show' should not trigger agent_finished
    expect(result.planItems).toEqual([]);
  });

  test('ignores plans with no attention reasons', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    // No sessions linked, no needs_review, no offline sessions
    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toEqual([]);
  });

  test('ignores active sessions without a prompt', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
      activePrompts: [],
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    expect(result.planItems).toEqual([]);
  });

  test('puts owned PRs in ownedPrItems', () => {
    const pr = makeActionablePr({
      prUrl: 'https://github.com/org/repo/pull/42',
      actionReason: 'open',
    });

    const result = deriveAttentionItems([], planIndex([]), [pr]);
    expect(result.ownedPrItems).toHaveLength(1);
    expect(result.ownedPrItems[0]).toEqual({ kind: 'pr', actionablePr: pr });
    expect(result.prReviewItems).toHaveLength(0);
  });

  test('puts review-requested PRs in prReviewItems', () => {
    const reviewRequestedPr = makeActionablePr({
      prUrl: 'https://github.com/org/repo/pull/99',
      prNumber: 99,
      actionReason: 'review_requested',
    });
    const otherPr = makeActionablePr({
      prUrl: 'https://github.com/org/repo/pull/42',
      prNumber: 42,
      actionReason: 'ready_to_merge',
    });

    const result = deriveAttentionItems([], planIndex([]), [otherPr, reviewRequestedPr]);
    expect(result.prReviewItems.map((item) => item.actionablePr.actionReason)).toEqual([
      'review_requested',
    ]);
    expect(result.ownedPrItems.map((item) => item.actionablePr.actionReason)).toEqual([
      'ready_to_merge',
    ]);
  });

  test('sorts review-requested PRs by review request time, oldest first', () => {
    const makeReviewPr = (prNumber: number, reviewRequestedAt: string | null): ActionablePr =>
      makeActionablePr({
        prUrl: `https://github.com/org/repo/pull/${prNumber}`,
        prNumber,
        actionReason: 'review_requested',
        reviewRequestedAt,
      });

    const result = deriveAttentionItems([], planIndex([]), [
      makeReviewPr(1, '2026-03-01T00:00:00Z'),
      makeReviewPr(2, null),
      makeReviewPr(3, '2026-01-01T00:00:00Z'),
      makeReviewPr(4, '2026-02-01T00:00:00Z'),
      makeReviewPr(5, null),
    ]);

    expect(result.prReviewItems.map((item) => item.actionablePr.prNumber)).toEqual([3, 4, 1, 2, 5]);
  });

  test('propagates canUpdateDocs', () => {
    const plan = makePlan({
      uuid: 'plan-finish',
      displayStatus: 'needs_review',
      canUpdateDocs: true,
    });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0]).toEqual(
      expect.objectContaining({
        planUuid: 'plan-finish',
        canUpdateDocs: true,
      })
    );
  });

  test('propagates hasPr when the server projection found PR data', () => {
    const plan = makePlan({
      uuid: 'plan-has-pr',
      displayStatus: 'needs_review',
      hasPr: true,
    });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].hasPr).toBe(true);
  });

  test('propagates hasPr false when the server projection found no PR data', () => {
    const plan = makePlan({
      uuid: 'plan-no-pr',
      displayStatus: 'needs_review',
      hasPr: false,
    });

    const result = deriveAttentionItems([plan], planIndex([]), []);
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].hasPr).toBe(false);
  });

  test('handles sessions without planUuid gracefully', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'needs_review' });
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'agent' },
      // No planUuid
    });

    const result = deriveAttentionItems([plan], planIndex([session]), []);
    // Plan should still show needs_review, session should be ignored for plan matching
    expect(result.planItems).toHaveLength(1);
    expect(result.planItems[0].reasons).toEqual([{ type: 'needs_review' }]);
  });
});

describe('deriveRunningNowSessions', () => {
  test('returns empty for no sessions', () => {
    expect(deriveRunningNowSessions([], 'all')).toEqual([]);
  });

  test('returns active non-interactive work sessions from the explicit allowlist', () => {
    const sessions = [
      makeSession({
        connectionId: 'agent-1',
        sessionInfo: { command: 'agent', planUuid: 'plan-1', planTitle: 'My Plan' },
      }),
      makeSession({
        connectionId: 'gen-1',
        sessionInfo: { command: 'generate', planUuid: 'plan-2' },
      }),
      makeSession({
        connectionId: 'chat-1',
        sessionInfo: { command: 'chat' },
      }),
      makeSession({
        connectionId: 'pr-fix-1',
        sessionInfo: { command: 'pr-fix' },
      }),
      makeSession({
        connectionId: 'ci-fix-1',
        sessionInfo: { command: 'ci-fix' },
      }),
    ];

    const result = deriveRunningNowSessions(sessions, 'all');
    expect(result.map((session) => session.connectionId)).toEqual([
      'agent-1',
      'gen-1',
      'chat-1',
      'pr-fix-1',
      'ci-fix-1',
    ]);
  });

  test('returns active interactive sessions by default', () => {
    const sessions = [
      makeSession({
        connectionId: 'autoreview-1',
        sessionInfo: { command: 'autoreview', interactive: true, planUuid: 'plan-1' },
      }),
      makeSession({
        connectionId: 'future-1',
        sessionInfo: { command: 'future-interactive-command', interactive: true },
      }),
    ];

    const result = deriveRunningNowSessions(sessions, 'all');
    expect(result.map((session) => session.command)).toEqual([
      'autoreview',
      'future-interactive-command',
    ]);
  });

  test('excludes offline sessions', () => {
    const session = makeSession({
      connectionId: 'sess-1',
      status: 'offline',
      sessionInfo: { command: 'agent' },
    });

    expect(deriveRunningNowSessions([session], 'all')).toEqual([]);
  });

  test('excludes non-interactive commands outside the explicit allowlist', () => {
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'show' },
    });

    expect(deriveRunningNowSessions([session], 'all')).toEqual([]);
  });

  test('excludes interactive utility commands from running now', () => {
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'review-guide', interactive: true },
    });

    expect(deriveRunningNowSessions([session], 'all')).toEqual([]);
  });

  test('filters by project when projectId is numeric', () => {
    const sessions = [
      makeSession({ connectionId: 'sess-1', projectId: 1 }),
      makeSession({ connectionId: 'sess-2', projectId: 2 }),
    ];

    const result = deriveRunningNowSessions(sessions, '1');
    expect(result).toHaveLength(1);
    expect(result[0].connectionId).toBe('sess-1');
  });

  test('includes all projects when projectId is "all"', () => {
    const sessions = [
      makeSession({ connectionId: 'sess-1', projectId: 1 }),
      makeSession({ connectionId: 'sess-2', projectId: 2 }),
    ];

    const result = deriveRunningNowSessions(sessions, 'all');
    expect(result).toHaveLength(2);
  });

  test('sorts by connectedAt descending (most recent first)', () => {
    const sessions = [
      makeSession({ connectionId: 'older', connectedAt: '2026-01-01T00:00:00Z' }),
      makeSession({ connectionId: 'newer', connectedAt: '2026-01-02T00:00:00Z' }),
    ];

    const result = deriveRunningNowSessions(sessions, 'all');
    expect(result[0].connectionId).toBe('newer');
    expect(result[1].connectionId).toBe('older');
  });

  test('maps session fields correctly', () => {
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: {
        command: 'agent',
        planUuid: 'uuid-1',
        planId: 42,
        planTitle: 'A Plan',
        workspacePath: '/workspace',
      },
      connectedAt: '2026-01-01T12:00:00Z',
      projectId: 3,
    });

    const result = deriveRunningNowSessions([session], 'all');
    expect(result[0]).toEqual({
      connectionId: 'sess-1',
      planUuid: 'uuid-1',
      planId: 42,
      planTitle: 'A Plan',
      prUrl: null,
      prNumber: null,
      prTitle: null,
      workspacePath: '/workspace',
      command: 'agent',
      connectedAt: '2026-01-01T12:00:00Z',
      projectId: 3,
    });
  });

  test('maps PR identity for no-plan PR fix sessions', () => {
    const session = makeSession({
      connectionId: 'pr-fix-1',
      sessionInfo: {
        command: 'pr-fix',
        linkedPrUrl: 'https://github.com/owner/repo/pull/7',
        linkedPrNumber: 7,
        linkedPrTitle: 'Fix the thing',
        workspacePath: '/workspace',
      },
      connectedAt: '2026-01-01T12:00:00Z',
      projectId: 3,
    });

    const result = deriveRunningNowSessions([session], 'all');
    expect(result[0]).toEqual({
      connectionId: 'pr-fix-1',
      planUuid: null,
      planId: null,
      planTitle: null,
      prUrl: 'https://github.com/owner/repo/pull/7',
      prNumber: 7,
      prTitle: 'Fix the thing',
      workspacePath: '/workspace',
      command: 'pr-fix',
      connectedAt: '2026-01-01T12:00:00Z',
      projectId: 3,
    });
  });

  test('maps PR identity for no-plan CI fix sessions', () => {
    const session = makeSession({
      connectionId: 'ci-fix-1',
      sessionInfo: {
        command: 'ci-fix',
        linkedPrUrl: 'https://github.com/owner/repo/pull/8',
        linkedPrNumber: 8,
        linkedPrTitle: 'Fix CI failures',
        workspacePath: '/workspace',
      },
      connectedAt: '2026-01-01T12:00:00Z',
      projectId: 3,
    });

    const result = deriveRunningNowSessions([session], 'all');
    expect(result[0]).toEqual(
      expect.objectContaining({
        connectionId: 'ci-fix-1',
        prUrl: 'https://github.com/owner/repo/pull/8',
        prNumber: 8,
        prTitle: 'Fix CI failures',
        command: 'ci-fix',
      })
    );
  });
});

describe('deriveReadyToStartPlans', () => {
  test('returns empty for no plans', () => {
    expect(deriveReadyToStartPlans([], [])).toEqual([]);
  });

  test('returns plans with displayStatus ready', () => {
    const plans = [
      makePlan({ uuid: 'ready-1', displayStatus: 'ready' }),
      makePlan({ uuid: 'in-progress-1', displayStatus: 'in_progress' }),
    ];

    const result = deriveReadyToStartPlans(plans, []);
    expect(result.map((plan) => plan.uuid)).toEqual(['ready-1', 'in-progress-1']);
  });

  test('excludes epics', () => {
    const plan = makePlan({ uuid: 'epic-1', displayStatus: 'ready', epic: true });

    expect(deriveReadyToStartPlans([plan], [])).toEqual([]);
  });

  test('excludes plans with active sessions', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'ready' });
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    expect(deriveReadyToStartPlans([plan], [session])).toEqual([]);
  });

  test('includes in_progress plans without active sessions', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });

    const result = deriveReadyToStartPlans([plan], []);
    expect(result).toHaveLength(1);
    expect(result[0].uuid).toBe('plan-1');
  });

  test('excludes blocked plans even when raw status is in_progress', () => {
    const plan = makePlan({
      uuid: 'plan-1',
      status: 'in_progress',
      displayStatus: 'blocked',
    });

    const result = deriveReadyToStartPlans([plan], []);
    expect(result).toEqual([]);
  });

  test('excludes in_progress plans with active sessions', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'in_progress' });
    const session = makeSession({
      connectionId: 'sess-1',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    expect(deriveReadyToStartPlans([plan], [session])).toEqual([]);
  });

  test('includes plans with offline sessions (agent done, plan reset to ready)', () => {
    const plan = makePlan({ uuid: 'plan-1', displayStatus: 'ready' });
    const session = makeSession({
      connectionId: 'sess-1',
      status: 'offline',
      sessionInfo: { command: 'agent', planUuid: 'plan-1' },
    });

    const result = deriveReadyToStartPlans([plan], [session]);
    expect(result).toHaveLength(1);
  });

  test('sorts by priority descending', () => {
    const plans = [
      makePlan({ uuid: 'low', displayStatus: 'ready', priority: 'low' }),
      makePlan({ uuid: 'urgent', displayStatus: 'ready', priority: 'urgent' }),
      makePlan({ uuid: 'medium', displayStatus: 'ready', priority: 'medium' }),
    ];

    const result = deriveReadyToStartPlans(plans, []);
    expect(result.map((p) => p.uuid)).toEqual(['urgent', 'medium', 'low']);
  });

  test('plans with no priority sort last', () => {
    const plans = [
      makePlan({ uuid: 'none', displayStatus: 'ready', priority: null }),
      makePlan({ uuid: 'low', displayStatus: 'ready', priority: 'low' }),
    ];

    const result = deriveReadyToStartPlans(plans, []);
    expect(result.map((p) => p.uuid)).toEqual(['low', 'none']);
  });
});

describe('deriveActiveEpics', () => {
  test('returns epics in active work states', () => {
    const plans = [
      makePlan({ uuid: 'epic-progress', planId: 1, epic: true, displayStatus: 'in_progress' }),
      makePlan({ uuid: 'epic-review', planId: 2, epic: true, displayStatus: 'needs_review' }),
      makePlan({ uuid: 'epic-reviewed', planId: 3, epic: true, displayStatus: 'reviewed' }),
      makePlan({ uuid: 'epic-ready', planId: 4, epic: true, displayStatus: 'ready' }),
      makePlan({ uuid: 'plan-progress', planId: 5, displayStatus: 'in_progress' }),
    ];

    expect(deriveActiveEpics(plans, []).map((plan) => plan.uuid)).toEqual([
      'epic-progress',
      'epic-review',
      'epic-reviewed',
    ]);
  });

  test('excludes epics that are in the Needs Attention section', () => {
    const plans = [
      makePlan({ uuid: 'epic-1', planId: 1, epic: true, displayStatus: 'needs_review' }),
      makePlan({ uuid: 'epic-2', planId: 2, epic: true, displayStatus: 'in_progress' }),
    ];
    const attention = deriveAttentionItems(plans, new Map(), []);
    expect(attention.planItems.map((item) => item.planUuid)).toEqual(['epic-1']);

    expect(deriveActiveEpics(plans, attention.planItems).map((plan) => plan.uuid)).toEqual([
      'epic-2',
    ]);
  });

  test('includes epics that have a running session', () => {
    const plans = [makePlan({ uuid: 'epic-1', epic: true, displayStatus: 'needs_attention' })];
    const sessions = [
      makeSession({
        connectionId: 'sess-1',
        sessionInfo: { command: 'agent', planUuid: 'epic-1' },
      }),
    ];
    const attention = deriveAttentionItems(plans, planIndex(sessions), []);
    expect(attention.planItems).toEqual([]);

    expect(deriveActiveEpics(plans, attention.planItems).map((plan) => plan.uuid)).toEqual([
      'epic-1',
    ]);
  });

  test('sorts by priority, then plan ID', () => {
    const plans = [
      makePlan({ uuid: 'low', planId: 1, epic: true, priority: 'low' }),
      makePlan({ uuid: 'high-b', planId: 3, epic: true, priority: 'high' }),
      makePlan({ uuid: 'high-a', planId: 2, epic: true, priority: 'high' }),
    ];

    expect(deriveActiveEpics(plans, []).map((plan) => plan.uuid)).toEqual([
      'high-a',
      'high-b',
      'low',
    ]);
  });
});
