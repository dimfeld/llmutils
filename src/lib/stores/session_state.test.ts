import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { SessionData } from '#lib/types/session.js';

vi.mock('#lib/remote/session_actions.remote.js', () => ({
  dismissInactiveSessions: vi.fn(),
  dismissSession: vi.fn(),
  endExecutor: vi.fn(),
  endSession: vi.fn(),
  forceEndSession: vi.fn(),
  sendSessionPromptResponse: vi.fn(),
  sendSessionUserInput: vi.fn(),
  terminateExecutor: vi.fn(),
}));

import {
  dismissInactiveSessions,
  dismissSession,
  endExecutor,
  endSession,
  forceEndSession,
  sendSessionPromptResponse,
  sendSessionUserInput,
  terminateExecutor,
} from '#lib/remote/session_actions.remote.js';
import { SessionManager } from './session_state.svelte.js';
import { getSessionGroupKey, getSessionGroupLabel } from './session_group_utils.js';

beforeEach(() => {
  vi.clearAllMocks();
});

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

describe('getSessionGroupKey', () => {
  test('uses git remote alone when it is available', () => {
    expect(
      getSessionGroupKey(42, 'https://example.com/repo.git|/Users/dimfeld/Projects/example')
    ).toBe('https://example.com/repo.git');
  });

  test('uses raw remote when project is unknown and remote is available', () => {
    expect(getSessionGroupKey(null, 'https://example.com/repo.git|/tmp/project')).toBe(
      'https://example.com/repo.git'
    );
  });

  test('falls back to project id plus workspace when no remote is available', () => {
    expect(getSessionGroupKey(7, '|/tmp/project')).toBe('7|/tmp/project');
  });

  test('falls back to raw key when both project and remote are unavailable', () => {
    expect(getSessionGroupKey(null, '|/tmp/project')).toBe('|/tmp/project');
  });

  test('labels a known project by project only when remote is available', () => {
    expect(
      getSessionGroupLabel(
        'https://example.com/repo.git|/Users/dimfeld/Projects/example',
        'my-project'
      )
    ).toBe('my-project');
  });

  test('labels an unknown project by repository name when remote is available', () => {
    expect(
      getSessionGroupLabel('https://example.com/repo.git|/Users/dimfeld/Projects/example')
    ).toBe('repo');
  });

  test('labels a known project with workspace path when no remote is available', () => {
    expect(getSessionGroupLabel('|/Users/dimfeld/Projects/example', 'my-project')).toBe(
      'my-project (Projects/example)'
    );
  });

  test('labels a workspace-only group by workspace path', () => {
    expect(getSessionGroupLabel('|/Users/dimfeld/Projects/example')).toBe('Projects/example');
  });

  test('keeps path groups of two hosts apart and labels them with the host', () => {
    expect(getSessionGroupKey(null, '|laptop|/src/app')).toBe('|laptop|/src/app');
    expect(getSessionGroupKey(7, '|laptop|/src/app')).toBe('7|laptop|/src/app');
    expect(getSessionGroupKey(7, '|/src/app')).toBe('7|/src/app');
    expect(getSessionGroupLabel('|laptop|/src/app', undefined, 'My Laptop')).toBe(
      'src/app (My Laptop)'
    );
    expect(getSessionGroupLabel('|laptop|/src/app')).toBe('src/app (laptop)');
    expect(getSessionGroupLabel('|laptop|/src/app', 'proj', 'Laptop')).toBe(
      'proj (src/app) (Laptop)'
    );
    // Git remote groups and local path groups have no host label.
    expect(getSessionGroupLabel('github.com/a/repo|', undefined, 'Laptop')).toBe('repo');
    expect(getSessionGroupLabel('|/src/app', undefined, 'Laptop')).toBe('src/app');
  });
});

describe('SessionManager.sessionGroups', () => {
  test('hides agent conversations by default and can show them', () => {
    const manager = new SessionManager();
    manager.sessions.set(
      'overseer',
      createSession({
        connectionId: 'overseer',
        sessionInfo: { command: 'chat', agentConversation: 'overseer' },
      })
    );
    manager.sessions.set(
      'project',
      createSession({
        connectionId: 'project',
        sessionInfo: { command: 'chat', agentConversation: 'project' },
      })
    );
    manager.sessions.set('ordinary', createSession({ connectionId: 'ordinary' }));
    expect(
      manager.sessionGroups.flatMap((group) =>
        group.sessions.map((session) => session.connectionId)
      )
    ).toEqual(['ordinary']);
    manager.showAgentSessions = true;
    expect(
      manager.sessionGroups.flatMap((group) =>
        group.sessions.map((session) => session.connectionId)
      )
    ).toEqual(expect.arrayContaining(['overseer', 'project', 'ordinary']));
  });
  test('puts equal paths on two hosts in two groups, and one remote across hosts in one', () => {
    const manager = new SessionManager();
    const add = (connectionId: string, groupKey: string, hostId: string | null): void => {
      manager.sessions.set(
        connectionId,
        createSession({
          connectionId,
          groupKey,
          hostId,
          hostName: hostId ? `${hostId} host` : null,
          sessionInfo: { command: 'agent', interactive: true, workspacePath: '/src/app' },
        })
      );
    };
    add('local', '|/src/app', null);
    add('laptop:s1', '|laptop|/src/app', 'laptop');
    add('desktop:s1', '|desktop|/src/app', 'desktop');
    add('laptop:s2', 'github.com/a/repo', 'laptop');
    add('desktop:s2', 'github.com/a/repo', 'desktop');

    const groups = manager.sessionGroups.map((group) => ({
      label: group.label,
      sessions: group.sessions.map((session) => session.connectionId).sort(),
    }));
    expect(groups).toHaveLength(4);
    expect(groups).toContainEqual({ label: 'src/app', sessions: ['local'] });
    expect(groups).toContainEqual({ label: 'src/app (laptop host)', sessions: ['laptop:s1'] });
    expect(groups).toContainEqual({ label: 'src/app (desktop host)', sessions: ['desktop:s1'] });
    expect(groups).toContainEqual({ label: 'repo', sessions: ['desktop:s2', 'laptop:s2'] });
  });

  test('puts a child of another project in the group of its parent, and back after a dismiss', () => {
    const manager = new SessionManager();
    manager.setProjects([
      { id: 1, displayName: 'z parent' },
      { id: 2, displayName: 'a child' },
    ]);
    manager.currentProjectId = '2';
    const add = (connectionId: string, projectId: number, parentChatId: string | null): void => {
      manager.sessions.set(connectionId, {
        ...createSession({
          connectionId,
          projectId,
          groupKey: `github.com/a/${projectId}`,
          sessionInfo: { command: 'chat', projectChatId: `${connectionId}-chat` },
        }),
        parentChatId,
      });
    };
    const rows = (): Array<[string, string[]]> =>
      manager.sessionGroups.map((group) => [
        group.label,
        group.sessions.map((session) => session.connectionId),
      ]);
    add('parent', 1, null);
    add('child', 2, 'parent-chat');
    expect(rows()).toEqual([['z parent', ['parent', 'child']]]);
    expect(manager.sessionGroups[0].nestingLevels).toEqual(new Map([['child', 1]]));

    // The current project stays first when it has a session of its own.
    add('other', 2, null);
    expect(rows()).toEqual([
      ['a child', ['other']],
      ['z parent', ['parent', 'child']],
    ]);

    manager.sessions.delete('parent');
    expect(rows().flatMap(([label, ids]) => [label, ids.sort()])).toEqual([
      'a child',
      ['child', 'other'],
    ]);
  });

  test('groups sessions from the same remote together across workspaces', () => {
    const manager = new SessionManager();

    manager.sessions.set(
      'conn-1',
      createSession({
        connectionId: 'conn-1',
        projectId: 42,
        groupKey: 'https://example.com/repo.git|/tmp/worktree-a',
        sessionInfo: {
          command: 'agent',
          interactive: true,
          workspacePath: '/tmp/worktree-a',
        },
      })
    );
    manager.sessions.set(
      'conn-2',
      createSession({
        connectionId: 'conn-2',
        projectId: 42,
        groupKey: 'https://example.com/repo.git|/tmp/worktree-b',
        sessionInfo: {
          command: 'agent',
          interactive: true,
          workspacePath: '/tmp/worktree-b',
        },
      })
    );

    manager.setProjects([{ id: 42, displayName: 'example/repo' }]);

    expect(manager.sessionGroups).toHaveLength(1);
    expect(manager.sessionGroups[0]).toMatchObject({
      groupKey: 'https://example.com/repo.git',
      label: 'example/repo',
    });
    expect(manager.sessionGroups[0].sessions.map((session) => session.connectionId)).toEqual([
      'conn-1',
      'conn-2',
    ]);
  });

  test('sorts agent sessions, then one-off sessions, below other active sessions', () => {
    const manager = new SessionManager();
    const add = (
      connectionId: string,
      command: string,
      connectedAt: string,
      status: SessionData['status'] = 'active'
    ): void => {
      manager.sessions.set(
        connectionId,
        createSession({
          connectionId,
          status,
          connectedAt,
          sessionInfo: { command, interactive: false, workspacePath: '/tmp/ws' },
        })
      );
    };
    add('shepherd', 'shepherd-bot', '2026-03-18T12:00:00.000Z');
    add('guide', 'review-guide', '2026-03-18T11:30:00.000Z');
    add('guide-comment', 'review-guide-comment', '2026-03-18T11:00:00.000Z');
    add('old-agent', 'agent', '2026-03-18T08:00:00.000Z');
    add('chat', 'chat', '2026-03-18T09:00:00.000Z');
    add('generate', 'generate', '2026-03-18T07:30:00.000Z');
    add('multi', 'agent-multi', '2026-03-18T10:00:00.000Z');
    add('offline-agent', 'agent', '2026-03-18T13:00:00.000Z', 'offline');
    add('offline-guide', 'review-guide', '2026-03-18T07:00:00.000Z', 'offline');

    expect(manager.sessionGroups[0].sessions.map((session) => session.connectionId)).toEqual([
      'chat',
      'generate',
      'multi',
      'old-agent',
      'shepherd',
      'guide',
      'guide-comment',
      'offline-agent',
      'offline-guide',
    ]);
  });

  test('sorts inactive sessions below active sessions', () => {
    const manager = new SessionManager();
    manager.sessions.set(
      'old-active',
      createSession({ connectionId: 'old-active', connectedAt: '2026-03-18T08:00:00.000Z' })
    );
    manager.sessions.set(
      'new-offline',
      createSession({
        connectionId: 'new-offline',
        status: 'offline',
        connectedAt: '2026-03-18T12:00:00.000Z',
      })
    );
    manager.sessions.set(
      'new-active',
      createSession({ connectionId: 'new-active', connectedAt: '2026-03-18T11:00:00.000Z' })
    );
    manager.sessions.set(
      'notification',
      createSession({
        connectionId: 'notification',
        status: 'notification',
        connectedAt: '2026-03-18T09:00:00.000Z',
      })
    );
    manager.sessions.set(
      'old-offline',
      createSession({
        connectionId: 'old-offline',
        status: 'offline',
        connectedAt: '2026-03-18T07:00:00.000Z',
      })
    );

    const order = (): string[] =>
      manager.sessionGroups[0].sessions.map((session) => session.connectionId);
    expect(order()).toEqual([
      'new-active',
      'notification',
      'old-active',
      'new-offline',
      'old-offline',
    ]);

    // When an active session becomes inactive, it moves below the active sessions.
    const session = manager.sessions.get('new-active')!;
    manager.sessions.set('new-active', { ...session, status: 'offline' });
    expect(order()).toEqual([
      'notification',
      'old-active',
      'new-offline',
      'new-active',
      'old-offline',
    ]);
  });
});

describe('SessionManager.openSession', () => {
  test('subscribes once and applies the opened session transcript', () => {
    const listeners = new Map<string, (event: MessageEvent) => void>();
    const close = vi.fn();
    const eventSource = vi.fn().mockImplementation(function (url: string): EventSource {
      return {
        url,
        addEventListener: (name: string, listener: (event: MessageEvent) => void): void => {
          listeners.set(name, listener);
        },
        close,
      } as unknown as EventSource;
    });
    vi.stubGlobal('EventSource', eventSource);
    try {
      const manager = new SessionManager();
      manager.sessions.set('conn-1', createSession());
      manager.openSession('conn-1');
      manager.openSession('conn-1');
      expect(eventSource).toHaveBeenCalledTimes(1);
      expect(eventSource).toHaveBeenCalledWith('/api/sessions/events?connectionId=conn-1');

      const message = {
        id: 'message-1',
        seq: 1,
        timestamp: '2026-03-18T10:01:00.000Z',
        category: 'log',
        bodyType: 'text',
        body: { type: 'text', text: 'hello' },
        rawType: 'log',
      };
      listeners.get('session:transcript')?.({
        data: JSON.stringify({
          session: createSession({ messages: [message] as SessionData['messages'] }),
        }),
      } as MessageEvent);
      expect(manager.sessions.get('conn-1')?.messages).toEqual([message]);
      manager.disconnect();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('SessionManager transcript streams', () => {
  function stubEventSource(): {
    sources: Array<{ url: string; close: ReturnType<typeof vi.fn> }>;
  } {
    const sources: Array<{ url: string; close: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal(
      'EventSource',
      vi.fn().mockImplementation(function (url: string): EventSource {
        const source = { url, close: vi.fn(), addEventListener: vi.fn() };
        sources.push(source);
        return source as unknown as EventSource;
      })
    );
    return { sources };
  }

  test('closes the stream only after every opener releases it', () => {
    const { sources } = stubEventSource();
    try {
      const manager = new SessionManager();
      manager.sessions.set('conn-1', createSession());
      const releaseA = manager.openSession('conn-1');
      const releaseB = manager.openSession('conn-1');
      expect(sources).toHaveLength(1);

      releaseA();
      releaseA();
      expect(sources[0].close).not.toHaveBeenCalled();
      expect(manager.hasOpenTranscript('conn-1')).toBe(true);

      releaseB();
      expect(sources[0].close).toHaveBeenCalledTimes(1);
      expect(manager.hasOpenTranscript('conn-1')).toBe(false);

      // Opening again after release starts a new stream.
      manager.openSession('conn-1')();
      expect(sources).toHaveLength(2);
      expect(sources[1].close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('a release from before a dismissal does not close the reopened stream', () => {
    const { sources } = stubEventSource();
    try {
      const manager = new SessionManager();
      manager.connect();
      const main = sources[0] as unknown as { addEventListener: ReturnType<typeof vi.fn> };
      const dismissedListener = main.addEventListener.mock.calls.find(
        ([name]) => name === 'session:dismissed'
      )?.[1] as (event: MessageEvent) => void;

      manager.sessions.set('conn-1', createSession());
      const staleRelease = manager.openSession('conn-1');
      dismissedListener({ data: JSON.stringify({ connectionId: 'conn-1' }) } as MessageEvent);
      expect(sources[1].close).toHaveBeenCalledTimes(1);

      manager.sessions.set('conn-1', createSession());
      manager.openSession('conn-1');
      staleRelease();
      expect(sources[2].close).not.toHaveBeenCalled();
      expect(manager.hasOpenTranscript('conn-1')).toBe(true);
      manager.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('ignores main-stream activity for sessions with an open transcript', () => {
    const { sources } = stubEventSource();
    try {
      const manager = new SessionManager();
      manager.connect();
      const main = sources[0] as unknown as { addEventListener: ReturnType<typeof vi.fn> };
      const activityListener = main.addEventListener.mock.calls.find(
        ([name]) => name === 'session:activity'
      )?.[1] as (event: MessageEvent) => void;

      const open = createSession({ connectionId: 'conn-open' });
      const closed = createSession({ connectionId: 'conn-closed' });
      manager.sessions.set(open.connectionId, open);
      manager.sessions.set(closed.connectionId, closed);
      manager.openSession(open.connectionId);

      for (const connectionId of [open.connectionId, closed.connectionId]) {
        activityListener({
          data: JSON.stringify({ connectionId, timestamp: '2026-03-18T10:05:00.000Z' }),
        } as MessageEvent);
      }

      expect(manager.sessions.get(open.connectionId)).toBe(open);
      expect(manager.sessions.get(closed.connectionId)?.lastMessageAt).toBe(
        '2026-03-18T10:05:00.000Z'
      );
      manager.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('SessionManager.needsAttention', () => {
  test('the Sessions tab counts only visible sessions in its project', () => {
    const manager = new SessionManager();
    manager['handleSseEvent'](
      'session:new',
      JSON.stringify({
        session: createSession({
          connectionId: 'overseer',
          status: 'notification',
          sessionInfo: { command: 'chat', agentConversation: 'overseer' },
        }),
      })
    );

    expect(manager.hasVisibleSessionAttention(null)).toBe(false);
    expect(manager.needsAttention).toBe(false);
    manager.showAgentSessions = true;
    expect(manager.hasVisibleSessionAttention(null)).toBe(true);
    expect(manager.needsAttention).toBe(true);
    expect(manager.hasVisibleSessionAttention(1)).toBe(false);
    manager.showAgentSessions = false;
    expect(manager.needsAttention).toBe(false);
    manager.sessions.set(
      'project',
      createSession({
        connectionId: 'project',
        projectId: 1,
        sessionInfo: { command: 'chat', agentConversation: 'project' },
        activePrompts: [
          { requestId: 'prompt-1', promptType: 'confirm', promptConfig: { message: 'Continue?' } },
        ],
      })
    );
    expect(manager.hasVisibleSessionAttention(null)).toBe(false);
    expect(manager.needsAttention).toBe(false);
    expect(manager.hasVisibleSessionAttention(1)).toBe(false);
    manager.showAgentSessions = true;
    expect(manager.hasVisibleSessionAttention(null)).toBe(true);
    expect(manager.needsAttention).toBe(true);
    expect(manager.hasVisibleSessionAttention(1)).toBe(true);
    expect(manager.hasVisibleSessionAttention(2)).toBe(false);
    manager.sessions.delete('project');
    manager.acknowledgeSessionAttention('overseer');
    manager.showAgentSessions = true;
    expect(manager.hasVisibleSessionAttention(null)).toBe(false);
    expect(manager.needsAttention).toBe(false);
  });

  test('returns false when there are no sessions', () => {
    const manager = new SessionManager();

    expect(manager.needsAttention).toBe(false);
  });

  test('returns true when a session has an active prompt', () => {
    const manager = new SessionManager();
    manager.sessions.set(
      'conn-1',
      createSession({
        activePrompts: [
          {
            requestId: 'prompt-1',
            promptType: 'confirm',
            promptConfig: { message: 'Continue?' },
          },
        ],
      })
    );

    expect(manager.needsAttention).toBe(true);
  });

  test('returns true when a session is an unhandled notification', () => {
    const manager = new SessionManager();
    manager['handleSseEvent'](
      'session:new',
      JSON.stringify({
        session: createSession({
          status: 'notification',
        }),
      })
    );

    expect(manager.needsAttention).toBe(true);
  });

  test('returns false after acknowledging a notification session', () => {
    const manager = new SessionManager();
    manager['handleSseEvent'](
      'session:new',
      JSON.stringify({
        session: createSession({
          status: 'notification',
        }),
      })
    );

    expect(manager.needsAttention).toBe(true);
    manager.acknowledgeSessionAttention('conn-1');

    expect(manager.needsAttention).toBe(false);
  });

  test('returns true again when a new notification message arrives after acknowledgement', () => {
    const manager = new SessionManager();
    manager['handleSseEvent'](
      'session:new',
      JSON.stringify({
        session: createSession({
          status: 'notification',
        }),
      })
    );

    expect(manager.needsAttention).toBe(true);

    manager.acknowledgeSessionAttention('conn-1');

    expect(manager.needsAttention).toBe(false);

    manager['handleSseEvent'](
      'session:message',
      JSON.stringify({
        connectionId: 'conn-1',
        message: {
          id: 'msg-1',
          seq: 1,
          timestamp: '2026-03-17T10:00:00.000Z',
          category: 'log',
          bodyType: 'text',
          body: { type: 'text', text: 'new notification' },
          rawType: 'log',
          triggersNotification: true,
        },
      })
    );

    expect(manager.needsAttention).toBe(true);
  });

  test('returns true for an active session when a notification-worthy message arrives', () => {
    const manager = new SessionManager();
    manager.sessions.set('conn-1', createSession({ status: 'active' }));

    expect(manager.needsAttention).toBe(false);

    manager['handleSseEvent'](
      'session:message',
      JSON.stringify({
        connectionId: 'conn-1',
        message: {
          id: 'msg-1',
          seq: 1,
          timestamp: '2026-03-17T10:00:00.000Z',
          category: 'log',
          bodyType: 'text',
          body: { type: 'text', text: 'turn done' },
          rawType: 'log',
          triggersNotification: true,
        },
      })
    );

    expect(manager.needsAttention).toBe(true);

    manager.acknowledgeSessionAttention('conn-1');

    expect(manager.needsAttention).toBe(false);
  });
});

describe('SessionManager remote action wrappers', () => {
  test('sendPromptResponse forwards the remote payload and returns true on success', async () => {
    const manager = new SessionManager();

    await expect(manager.sendPromptResponse('conn-1', 'req-1', { ok: true })).resolves.toBe(true);
    expect(vi.mocked(sendSessionPromptResponse)).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      requestId: 'req-1',
      value: { ok: true },
    });
  });

  test('sendPromptResponse returns false when the remote command throws', async () => {
    const manager = new SessionManager();
    vi.mocked(sendSessionPromptResponse).mockRejectedValueOnce(new Error('boom'));

    await expect(manager.sendPromptResponse('conn-1', 'req-1', true)).resolves.toBe(false);
  });

  test('sendUserInput forwards the remote payload and returns true on success', async () => {
    const manager = new SessionManager();

    await expect(manager.sendUserInput('conn-2', 'continue')).resolves.toBe(true);
    expect(vi.mocked(sendSessionUserInput)).toHaveBeenCalledWith({
      connectionId: 'conn-2',
      content: 'continue',
    });
  });

  test('sendUserInput returns false when the remote command throws', async () => {
    const manager = new SessionManager();
    vi.mocked(sendSessionUserInput).mockRejectedValueOnce(new Error('boom'));

    await expect(manager.sendUserInput('conn-2', 'continue')).resolves.toBe(false);
  });

  test('terminateExecutor forwards the opaque node ID and returns the remote result', async () => {
    const manager = new SessionManager();
    vi.mocked(terminateExecutor).mockResolvedValueOnce({
      executorId: 'executor-1',
      status: 'terminated',
    });

    await expect(manager.terminateExecutor('conn-exec', 'executor-1')).resolves.toEqual({
      executorId: 'executor-1',
      status: 'terminated',
    });
    expect(vi.mocked(terminateExecutor)).toHaveBeenCalledWith({
      connectionId: 'conn-exec',
      executorId: 'executor-1',
    });
  });

  test('terminateExecutor returns a clear request failure when the remote command throws', async () => {
    const manager = new SessionManager();
    vi.mocked(terminateExecutor).mockRejectedValueOnce(new Error('routing failed'));

    await expect(manager.terminateExecutor('conn-exec', 'executor-1')).resolves.toEqual({
      executorId: 'executor-1',
      status: 'request_failed',
      message: 'routing failed',
    });
  });

  test('endExecutor forwards the opaque node ID and returns the remote result', async () => {
    const manager = new SessionManager();
    vi.mocked(endExecutor).mockResolvedValueOnce({
      executorId: 'executor-1',
      status: 'ended',
    });

    await expect(manager.endExecutor('conn-exec', 'executor-1')).resolves.toEqual({
      executorId: 'executor-1',
      status: 'ended',
    });
    expect(vi.mocked(endExecutor)).toHaveBeenCalledWith({
      connectionId: 'conn-exec',
      executorId: 'executor-1',
    });
  });

  test('dismissSession forwards the remote payload, returns true, and clears unread notifications on success', async () => {
    const manager = new SessionManager();
    manager['unreadNotifications'].set('conn-3', true);

    await expect(manager.dismissSession('conn-3')).resolves.toBe(true);

    expect(vi.mocked(dismissSession)).toHaveBeenCalledWith({
      connectionId: 'conn-3',
    });
    expect(manager['unreadNotifications'].has('conn-3')).toBe(false);
  });

  test('dismissSession returns false and keeps unread notifications when the remote command throws', async () => {
    const manager = new SessionManager();
    manager['unreadNotifications'].set('conn-4', true);
    vi.mocked(dismissSession).mockRejectedValueOnce(new Error('boom'));

    await expect(manager.dismissSession('conn-4')).resolves.toBe(false);

    expect(manager['unreadNotifications'].has('conn-4')).toBe(true);
  });

  test('endSession forwards the remote payload and returns true on success', async () => {
    const manager = new SessionManager();

    await expect(manager.endSession('conn-end')).resolves.toBe(true);
    expect(vi.mocked(endSession)).toHaveBeenCalledWith({
      connectionId: 'conn-end',
    });
  });

  test('endSession returns false when the remote command throws', async () => {
    const manager = new SessionManager();
    vi.mocked(endSession).mockRejectedValueOnce(new Error('boom'));

    await expect(manager.endSession('conn-end')).resolves.toBe(false);
  });

  test('forceEndSession forwards the remote payload and returns true on success', async () => {
    const manager = new SessionManager();

    await expect(manager.forceEndSession('conn-force-end')).resolves.toBe(true);
    expect(vi.mocked(forceEndSession)).toHaveBeenCalledWith({
      connectionId: 'conn-force-end',
    });
  });

  test('forceEndSession returns false when the remote command throws', async () => {
    const manager = new SessionManager();
    vi.mocked(forceEndSession).mockRejectedValueOnce(new Error('boom'));

    await expect(manager.forceEndSession('conn-force-end')).resolves.toBe(false);
  });

  test('dismissInactiveSessions calls the remote command and returns true on success', async () => {
    const manager = new SessionManager();

    await expect(manager.dismissInactiveSessions()).resolves.toBe(true);
    expect(vi.mocked(dismissInactiveSessions)).toHaveBeenCalledWith();
  });

  test('dismissInactiveSessions returns false when the remote command throws', async () => {
    const manager = new SessionManager();
    vi.mocked(dismissInactiveSessions).mockRejectedValueOnce(new Error('boom'));

    await expect(manager.dismissInactiveSessions()).resolves.toBe(false);
  });
});

describe('SessionManager.lastSelectedSessionId (per-project)', () => {
  test('selectSession sets both selectedSessionId and per-project lastSelectedSessionId', () => {
    const manager = new SessionManager();
    manager.sessions.set('abc', createSession({ connectionId: 'abc' }));
    manager.selectSession('abc', '1');

    expect(manager.selectedSessionId).toBe('abc');
    expect(manager.getLastSelectedSessionId('1')).toBe('abc');
  });

  test('selectSession(null) clears selectedSessionId but preserves per-project lastSelectedSessionId', () => {
    const manager = new SessionManager();
    manager.sessions.set('abc', createSession({ connectionId: 'abc' }));
    manager.selectSession('abc', '1');
    manager.selectSession(null);

    expect(manager.selectedSessionId).toBeNull();
    expect(manager.getLastSelectedSessionId('1')).toBe('abc');
  });

  test('selectSession updates per-project lastSelectedSessionId to the latest non-null value', () => {
    const manager = new SessionManager();
    manager.sessions.set('abc', createSession({ connectionId: 'abc' }));
    manager.sessions.set('def', createSession({ connectionId: 'def' }));
    manager.selectSession('abc', '1');
    manager.selectSession(null);
    manager.selectSession('def', '1');

    expect(manager.getLastSelectedSessionId('1')).toBe('def');
  });

  test('selectSession without routeProjectId does not update lastSelectedSessionIds', () => {
    const manager = new SessionManager();
    manager.sessions.set('abc', createSession({ connectionId: 'abc' }));
    manager.selectSession('abc');

    expect(manager.getLastSelectedSessionId('1')).toBeNull();
    expect(manager.getLastSelectedSessionId('all')).toBeNull();
  });

  test('selectSession does not store nonexistent session ids', () => {
    const manager = new SessionManager();
    manager.selectSession('nonexistent', '1');

    expect(manager.selectedSessionId).toBe('nonexistent');
    expect(manager.getLastSelectedSessionId('1')).toBeNull();
  });

  test('per-project isolation: selecting in one project does not affect another', () => {
    const manager = new SessionManager();
    manager.sessions.set('abc', createSession({ connectionId: 'abc' }));
    manager.sessions.set('def', createSession({ connectionId: 'def' }));
    manager.sessions.set('ghi', createSession({ connectionId: 'ghi' }));
    manager.selectSession('abc', '1');
    manager.selectSession('def', '2');

    expect(manager.getLastSelectedSessionId('1')).toBe('abc');
    expect(manager.getLastSelectedSessionId('2')).toBe('def');

    manager.selectSession('ghi', '1');
    expect(manager.getLastSelectedSessionId('1')).toBe('ghi');
    expect(manager.getLastSelectedSessionId('2')).toBe('def');
  });

  test('dismissing the last-selected session falls back to the most recently connected remaining session', () => {
    const manager = new SessionManager();

    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [
          createSession({
            connectionId: 'old',
            connectedAt: '2026-03-18T09:00:00.000Z',
          }),
          createSession({
            connectionId: 'new',
            connectedAt: '2026-03-18T11:00:00.000Z',
          }),
        ],
      })
    );

    manager.selectSession('old', '1');
    expect(manager.getLastSelectedSessionId('1')).toBe('old');

    manager['handleSseEvent']('session:dismissed', JSON.stringify({ connectionId: 'old' }));

    expect(manager.getLastSelectedSessionId('1')).toBe('new');
  });

  test('dismissing the only remaining session removes the per-project entry', () => {
    const manager = new SessionManager();

    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [createSession({ connectionId: 'only' })],
      })
    );

    manager.selectSession('only', '1');

    manager['handleSseEvent']('session:dismissed', JSON.stringify({ connectionId: 'only' }));

    expect(manager.getLastSelectedSessionId('1')).toBeNull();
  });

  test('dismissing a session updates all projects that reference it', () => {
    const manager = new SessionManager();

    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [
          createSession({ connectionId: 'shared', connectedAt: '2026-03-18T09:00:00.000Z' }),
          createSession({ connectionId: 'other', connectedAt: '2026-03-18T11:00:00.000Z' }),
        ],
      })
    );

    // Both project routes reference the same session
    manager.selectSession('shared', '1');
    manager.selectSession('shared', 'all');
    manager.selectSession('other', '2');

    manager['handleSseEvent']('session:dismissed', JSON.stringify({ connectionId: 'shared' }));

    // Both project 1 and 'all' should fall back to 'other'
    expect(manager.getLastSelectedSessionId('1')).toBe('other');
    expect(manager.getLastSelectedSessionId('all')).toBe('other');
    // Project 2 is unaffected
    expect(manager.getLastSelectedSessionId('2')).toBe('other');
  });

  test('session:list event falls back when lastSelectedSessionId is not in refreshed list', () => {
    const manager = new SessionManager();

    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [
          createSession({ connectionId: 'a', connectedAt: '2026-03-18T09:00:00.000Z' }),
          createSession({ connectionId: 'b', connectedAt: '2026-03-18T11:00:00.000Z' }),
        ],
      })
    );

    manager.selectSession('a', '1');
    expect(manager.getLastSelectedSessionId('1')).toBe('a');

    // Reconnect with only session b
    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [createSession({ connectionId: 'b', connectedAt: '2026-03-18T11:00:00.000Z' })],
      })
    );

    expect(manager.getLastSelectedSessionId('1')).toBe('b');
  });

  test('session:list preserves lastSelectedSessionId when it is still in the refreshed list', () => {
    const manager = new SessionManager();

    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [
          createSession({ connectionId: 'a', connectedAt: '2026-03-18T09:00:00.000Z' }),
          createSession({ connectionId: 'b', connectedAt: '2026-03-18T11:00:00.000Z' }),
        ],
      })
    );

    manager.selectSession('a', '1');

    manager['handleSseEvent'](
      'session:list',
      JSON.stringify({
        sessions: [
          createSession({ connectionId: 'a', connectedAt: '2026-03-18T09:00:00.000Z' }),
          createSession({ connectionId: 'c', connectedAt: '2026-03-18T12:00:00.000Z' }),
        ],
      })
    );

    expect(manager.getLastSelectedSessionId('1')).toBe('a');
  });

  test('findMostRecentSessionId returns null when sessions map is empty', () => {
    const manager = new SessionManager();

    expect(manager['findMostRecentSessionId']()).toBeNull();
  });
});
