import { render } from 'svelte/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { SessionData } from '#lib/types/session.js';

const sessionManager = {
  dismissSession: vi.fn(),
  hasSessionAttention: vi.fn(),
};

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessionManager,
}));

const { getPlanOpenFollowUpCount } = vi.hoisted(() => ({
  getPlanOpenFollowUpCount: vi.fn(),
}));

vi.mock('#lib/remote/plan_task_counts.remote.js', () => ({
  getPlanOpenFollowUpCount: (...args: unknown[]) => getPlanOpenFollowUpCount(...args),
}));

import SessionRow from './SessionRow.svelte';

function createSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    connectionId: overrides.connectionId ?? 'conn-1',
    sessionInfo: {
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws',
      ...overrides.sessionInfo,
    },
    status: overrides.status ?? 'active',
    hostId: overrides.hostId ?? null,
    hostName: overrides.hostName ?? null,
    projectId: overrides.projectId ?? null,
    planContent: overrides.planContent ?? null,
    planTasks: overrides.planTasks ?? [],
    processTree: overrides.processTree ?? [],
    messages: overrides.messages ?? [],
    activePrompts: overrides.activePrompts ?? [],
    isReplaying: overrides.isReplaying ?? false,
    groupKey: overrides.groupKey ?? '/tmp/ws',
    connectedAt: overrides.connectedAt ?? '2026-03-18T10:00:00.000Z',
    disconnectedAt: overrides.disconnectedAt ?? null,
  };
}

describe('SessionRow', () => {
  test('indents a child session and always shows its host', () => {
    const renderRow = (session: SessionData, nestingLevel?: number): string =>
      render(SessionRow, { props: { session, href: '/s', nestingLevel } }).body;
    const host = /data-testid="session-host-badge"[^>]*>([^<]*)</;

    const normal = renderRow(createSession());
    expect(normal).not.toContain('margin-left');
    expect(normal).not.toMatch(host);

    const local = renderRow(createSession(), 1);
    expect(local).toContain('margin-left: 1rem');
    expect(local.match(host)?.[1]).toBe('Server');

    const remote = renderRow(createSession({ hostId: 'h1', hostName: 'Laptop' }), 2);
    expect(remote).toContain('margin-left: 2rem');
    expect(remote.match(host)?.[1]).toBe('Laptop');
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-18T10:05:00.000Z'));
    sessionManager.dismissSession.mockReset();
    getPlanOpenFollowUpCount.mockReset();
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });
    sessionManager.hasSessionAttention.mockReset();
    sessionManager.hasSessionAttention.mockImplementation(
      (session: SessionData) =>
        session.activePrompts.length > 0 || session.status === 'notification'
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('shows relative time from the latest notification message when present', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          connectedAt: '2026-03-18T10:00:00.000Z',
          messages: [
            {
              id: 'msg-1',
              seq: 1,
              timestamp: '2026-03-18T10:04:00.000Z',
              category: 'log',
              bodyType: 'text',
              body: { type: 'text', text: 'Notification text' },
              rawType: 'log',
              triggersNotification: true,
            },
          ],
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('5m | 1 minute ago');
    expect(body).not.toContain('5 minutes ago');
  });

  test('shows elapsed time since the session started alongside the latest update time', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          connectedAt: '2026-03-18T04:05:00.000Z',
          messages: [
            {
              id: 'msg-1',
              seq: 1,
              timestamp: '2026-03-18T10:04:30.000Z',
              category: 'log',
              bodyType: 'text',
              body: { type: 'text', text: 'Recent update' },
              rawType: 'log',
              triggersNotification: false,
            },
          ],
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('6h | just now');
  });

  test('uses the most recent message time when no notification message exists', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          connectedAt: '2026-03-18T10:00:00.000Z',
          messages: [
            {
              id: 'msg-1',
              seq: 1,
              timestamp: '2026-03-18T10:04:00.000Z',
              category: 'log',
              bodyType: 'text',
              body: { type: 'text', text: 'Regular log' },
              rawType: 'log',
              triggersNotification: false,
            },
          ],
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('1 minute ago');
  });

  test('shows an attention dot for active prompts', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          activePrompts: [
            {
              requestId: 'prompt-1',
              promptType: 'confirm',
              promptConfig: { message: 'Continue?' },
            },
          ],
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('aria-label="Needs attention"');
  });

  test('shows an attention dot for notification sessions', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          status: 'notification',
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('aria-label="Needs attention"');
  });

  test('does not show an attention dot when the session manager says it was acknowledged', async () => {
    sessionManager.hasSessionAttention.mockReturnValueOnce(false);
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          status: 'notification',
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).not.toContain('aria-label="Needs attention"');
  });

  test('does not show an attention dot for regular active sessions', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession(),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).not.toContain('aria-label="Needs attention"');
  });

  test('shows plan identity when plan info is present', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          sessionInfo: {
            command: 'agent',
            planId: 55,
            planTitle: 'Add feature',
            workspacePath: '/tmp/ws',
          },
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('#55');
    expect(body).toContain('Add feature');
    expect(body).not.toContain('PR #');
  });

  describe('open follow-ups badge', () => {
    const planSessionInfo = {
      command: 'agent',
      planId: 55,
      planUuid: 'plan-55',
      planTitle: 'Add feature',
      workspacePath: '/tmp/ws',
    } as const;

    test('counts open items from the live plan tasks', async () => {
      getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 5 } });
      const { body } = await render(SessionRow, {
        props: {
          session: createSession({
            sessionInfo: planSessionInfo,
            planTasks: [
              { title: 'A', description: '', done: false },
              { title: 'B', description: '', done: true },
              { title: 'C', description: '', done: false },
            ],
          }),
          href: '/projects/1/sessions/conn-1',
        },
      });

      expect(body).toContain('2');
      expect(body).toContain('open follow-ups');
      expect(body).not.toContain('2/3');
      expect(getPlanOpenFollowUpCount).not.toHaveBeenCalled();
    });

    test('shows no badge when every live item is done', async () => {
      getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 1 } });
      const { body } = await render(SessionRow, {
        props: {
          session: createSession({
            sessionInfo: planSessionInfo,
            planTasks: [{ title: 'A', description: '', done: true }],
          }),
          href: '/projects/1/sessions/conn-1',
        },
      });

      expect(body).not.toContain('open follow-up');
    });

    test('uses the query result when the session has no live plan tasks', async () => {
      getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 1 } });
      const { body } = await render(SessionRow, {
        props: {
          session: createSession({ sessionInfo: planSessionInfo }),
          href: '/projects/1/sessions/conn-1',
        },
      });

      expect(body).toContain('open follow-up');
      expect(body).not.toContain('open follow-ups');
      expect(getPlanOpenFollowUpCount).toHaveBeenCalledWith({ planUuid: 'plan-55' });
    });

    test('shows no badge when the query reports no open items', async () => {
      const { body } = await render(SessionRow, {
        props: {
          session: createSession({ sessionInfo: planSessionInfo }),
          href: '/projects/1/sessions/conn-1',
        },
      });

      expect(body).not.toContain('open follow-up');
    });
  });

  test('shows PR identity for a no-plan PR fix session', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          sessionInfo: {
            command: 'pr-fix',
            linkedPrNumber: 7,
            linkedPrTitle: 'Fix the thing',
            workspacePath: '/tmp/ws',
          },
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('PR #7');
    expect(body).toContain('Fix the thing');
    expect(body).not.toContain('Add feature');
  });

  test('shows PR number when prNumber is set and no planTitle', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          sessionInfo: {
            command: 'pr-fix',
            linkedPrNumber: 12,
            linkedPrTitle: null,
            workspacePath: '/tmp/ws',
          },
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('PR #12');
  });

  test('shows PR identity for a no-plan CI fix session', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({
          sessionInfo: {
            command: 'ci-fix',
            linkedPrNumber: 13,
            linkedPrTitle: 'Fix CI failures',
            workspacePath: '/tmp/ws',
          },
        }),
        href: '/projects/1/sessions/conn-1',
      },
    });

    expect(body).toContain('PR #13');
    expect(body).toContain('Fix CI failures');
    expect(body).toMatch(/>\s*Fix CI\s*<\/span>/);
    expect(body).not.toMatch(/>\s*ci-fix\s*<\/span>/);
  });

  test('shows a host badge only for remote sessions', async () => {
    const remote = await render(SessionRow, {
      props: {
        session: createSession({
          connectionId: 'laptop:s1',
          hostId: 'laptop',
          hostName: 'My Laptop',
        }),
        href: '/projects/1/sessions/laptop:s1',
      },
    });
    expect(remote.body).toContain('data-testid="session-host-badge"');
    expect(remote.body).toContain('My Laptop');

    const noName = await render(SessionRow, {
      props: {
        session: createSession({ connectionId: 'laptop:s1', hostId: 'laptop' }),
        href: '/projects/1/sessions/laptop:s1',
      },
    });
    expect(noName.body).toContain('>laptop</span');

    const local = await render(SessionRow, {
      props: { session: createSession(), href: '/projects/1/sessions/conn-1' },
    });
    expect(local.body).not.toContain('session-host-badge');
  });

  test('shows the host offline state without a dismiss button', async () => {
    const { body } = await render(SessionRow, {
      props: {
        session: createSession({ status: 'host_offline', hostId: 'laptop', hostName: 'Laptop' }),
        href: '/projects/1/sessions/laptop:s1',
      },
    });
    expect(body).toContain('Host offline');
    expect(body).toContain('bg-amber-400');
    expect(body).not.toContain('Dismiss');

    const ended = await render(SessionRow, {
      props: { session: createSession({ status: 'offline' }), href: '/projects/1/sessions/c' },
    });
    expect(ended.body).toContain('Dismiss');
    expect(ended.body).not.toContain('Host offline');
  });
});
