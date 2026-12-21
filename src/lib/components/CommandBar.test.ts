import { render } from 'svelte/server';
import { describe, expect, test, vi } from 'vitest';

import type { SessionData } from '$lib/types/session.js';

const { goto, sessionManager } = vi.hoisted(() => ({
  goto: vi.fn(),
  sessionManager: {
    sessions: new Map<string, SessionData>(),
    projectsById: new Map<number, { name: string }>(),
  },
}));

vi.mock('$app/navigation', () => ({
  goto,
}));

vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessionManager,
}));

vi.mock('$lib/remote/command_bar_search.remote.js', () => ({
  searchCommandBar: vi.fn(async () => ({ plans: [], prs: [] })),
}));

import CommandBar from './CommandBar.svelte';
import {
  detectImportIdentifierFromClipboard,
  filterSessions,
  formatStatus,
  getNavigationItems,
} from './command_bar_utils.js';

function createSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    connectionId: overrides.connectionId ?? 'conn-1',
    sessionInfo: {
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/workspace',
      ...overrides.sessionInfo,
    },
    status: overrides.status ?? 'active',
    projectId: overrides.projectId ?? 3,
    planContent: overrides.planContent ?? null,
    planTasks: overrides.planTasks ?? [],
    processTree: overrides.processTree ?? [],
    messages: overrides.messages ?? [],
    activePrompt: overrides.activePrompt ?? null,
    isReplaying: overrides.isReplaying ?? false,
    groupKey: overrides.groupKey ?? 'github.com__example__repo',
    connectedAt: overrides.connectedAt ?? '2026-04-05T10:00:00.000Z',
    disconnectedAt: overrides.disconnectedAt ?? null,
  };
}

describe('CommandBar', () => {
  test('renders the command bar dialog shell', async () => {
    const { body } = await render(CommandBar, {
      props: {
        open: true,
        projectId: '3',
        allProjects: false,
      },
    });

    expect(body).toContain('Command Bar');
    expect(body).toContain('Search for pages, plans, PRs, and sessions');
  });
});

describe('command_bar_utils', () => {
  test('returns the full navigation set for an empty scoped query', () => {
    expect(getNavigationItems('3', '').map((item) => item.slug)).toEqual([
      'sessions',
      'active',
      'prs',
      'reviews',
      'plans',
      'plans/new',
      'shepherd',
      'import',
      'triage',
      'corrections',
      'scheduled',
      'settings',
    ]);
  });

  test('filters navigation items by label and keywords', () => {
    expect(getNavigationItems('3', 'active').map((item) => item.slug)).toEqual(['active']);
    expect(getNavigationItems('3', 'github').map((item) => item.slug)).toEqual(['prs']);
    expect(getNavigationItems('3', 'import').map((item) => item.slug)).toEqual(['import']);
    expect(getNavigationItems('3', 'clipboard').map((item) => item.slug)).toEqual(['import']);
    expect(getNavigationItems('3', 'new plan').map((item) => item.slug)).toEqual(['plans/new']);
    expect(getNavigationItems('3', 'shep').map((item) => item.slug)).toEqual(['shepherd']);
  });

  test('omits project-scoped navigation items when projectId is all', () => {
    // Settings is in every context. In the all-projects context it opens the Global sub-tab.
    expect(getNavigationItems('all', '').map((item) => item.slug)).toContain('settings');
    expect(getNavigationItems('all', '').map((item) => item.slug)).not.toContain('import');
    expect(getNavigationItems('all', '').map((item) => item.slug)).not.toContain('plans/new');
    expect(getNavigationItems('all', '').map((item) => item.slug)).not.toContain('triage');
    expect(getNavigationItems('all', '').map((item) => item.slug)).not.toContain('corrections');
    expect(getNavigationItems('all', '').map((item) => item.slug)).not.toContain('scheduled');
  });

  test('detects clipboard values that look like import identifiers', () => {
    expect(detectImportIdentifierFromClipboard('TEAM-123')).toBe('TEAM-123');
    expect(detectImportIdentifierFromClipboard('feature-team-123')).toBe('feature-team-123');
    expect(detectImportIdentifierFromClipboard('owner/repo#123')).toBe('owner/repo#123');
    expect(detectImportIdentifierFromClipboard('https://github.com/owner/repo/issues/42')).toBe(
      'https://github.com/owner/repo/issues/42'
    );
    expect(detectImportIdentifierFromClipboard('https://linear.app/team/issue/TEAM-7')).toBe(
      'https://linear.app/team/issue/TEAM-7'
    );
    expect(detectImportIdentifierFromClipboard('https://board.deviceflow.com/issues/BF-12')).toBe(
      'https://board.deviceflow.com/issues/BF-12'
    );
    expect(
      detectImportIdentifierFromClipboard('https://board.deviceflow.com/threads/t_abc123def456')
    ).toBe('https://board.deviceflow.com/threads/t_abc123def456');
    expect(detectImportIdentifierFromClipboard('not an identifier')).toBeNull();
  });

  test('filters sessions to active matching items in scope', () => {
    const sessions = [
      createSession({
        connectionId: 'match-plan',
        projectId: 3,
        sessionInfo: { command: 'agent', planTitle: 'Command bar work', planId: 309 },
      }),
      createSession({
        connectionId: 'offline-match',
        status: 'offline',
        projectId: 3,
        sessionInfo: { command: 'agent', planTitle: 'Command bar work', planId: 310 },
      }),
      createSession({
        connectionId: 'wrong-project',
        projectId: 5,
        sessionInfo: { command: 'agent', planTitle: 'Command bar work', planId: 311 },
      }),
      createSession({
        connectionId: 'notification-session',
        status: 'notification' as SessionData['status'],
        projectId: 3,
        sessionInfo: { command: 'agent', planTitle: 'Command bar work', planId: 313 },
      }),
    ];

    // Matches by plan title, excludes offline and wrong-project sessions
    expect(filterSessions(sessions, 'command bar', '3', false).map((s) => s.connectionId)).toEqual([
      'match-plan',
    ]);
    // Does NOT match by command text - only plan title and plan ID
    expect(filterSessions(sessions, 'agent', '3', false).map((s) => s.connectionId)).toEqual([]);
    // Matches by exact plan ID in all-projects mode
    expect(filterSessions(sessions, '311', '3', true).map((s) => s.connectionId)).toEqual([
      'wrong-project',
    ]);
    // Notification sessions are excluded (only active status allowed), but cross-project matches included in allProjects
    expect(filterSessions(sessions, 'command bar', '3', true).map((s) => s.connectionId)).toEqual([
      'match-plan',
      'wrong-project',
    ]);
  });

  test('formats snake case statuses for display', () => {
    expect(formatStatus('in_progress')).toBe('In Progress');
    expect(formatStatus('needs_review')).toBe('Needs Review');
  });
});
