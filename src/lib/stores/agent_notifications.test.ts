import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentUnreadReport, AgentUnreadState } from '#lib/types/agent_conversation.js';
import { closeAllNotifications } from '#lib/utils/browser_notifications.js';

vi.mock('#lib/remote/session_actions.remote.js', () => ({}));

import {
  initAgentNotifications,
  isTurnReportedByAgent,
  setAgentAlertsEnabled,
} from './agent_notifications.js';
import { agentUnread } from './agent_unread.svelte.js';
import { initSessionNotifications } from './session_notifications.js';
import { SessionManager } from './session_state.svelte.js';

class MockNotification {
  static permission: NotificationPermission = 'granted';
  static instances: MockNotification[] = [];

  closed = false;
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(
    readonly title: string,
    readonly options: NotificationOptions
  ) {
    MockNotification.instances.push(this);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

const overseerReport: AgentUnreadReport = {
  conversationId: 'c1',
  projectId: null,
  kind: 'main',
  agentName: 'Overseer',
  href: '/overseer',
  seq: 4,
  preview: 'Sam asks which option to use.',
  trigger: { kind: 'update', sessionHref: null },
};

describe('agent notifications', () => {
  let manager: SessionManager;
  let state: AgentUnreadState;
  let focused: boolean;
  let path: string;
  let navigate: (url: string) => void;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    MockNotification.permission = 'granted';
    MockNotification.instances = [];
    const storage = new Map<string, string>();
    vi.stubGlobal('Notification', MockNotification);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    focused = false;
    path = '/projects/1/sessions';
    vi.stubGlobal('document', { hasFocus: () => focused });
    vi.stubGlobal('window', { focus: vi.fn() });
    vi.stubGlobal('location', {
      get pathname() {
        return path;
      },
      search: '',
    });
    manager = new SessionManager();
    state = { reports: [], reportingChatIds: [] };
    navigate = vi.fn();
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    closeAllNotifications();
    vi.unstubAllGlobals();
  });

  function emit(eventName: string, payload: unknown): void {
    (manager as unknown as { handleSseEvent: (name: string, data: string) => void }).handleSseEvent(
      eventName,
      JSON.stringify(payload)
    );
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** The first load is complete. */
  async function start(): Promise<void> {
    cleanups.push(
      initSessionNotifications(manager, navigate, isTurnReportedByAgent),
      initAgentNotifications(manager, async () => structuredClone(state), navigate)
    );
    await settle();
  }

  async function update(...reports: AgentUnreadReport[]): Promise<void> {
    state.reports = reports;
    emit('agent-conversation:updated', { conversationId: 'c1' });
    await settle();
  }

  const titles = () => MockNotification.instances.map((each) => each.title);

  function connectSession(connectionId: string, projectChatId: string): void {
    emit('session:list', {
      sessions: [
        {
          connectionId,
          sessionInfo: { command: 'chat', interactive: true, projectChatId },
          status: 'active',
          projectId: null,
          planContent: null,
          planTasks: [],
          messages: [],
          activePrompts: [],
          isReplaying: false,
          groupKey: 'g',
          connectedAt: '2026-01-01T00:00:00.000Z',
          disconnectedAt: null,
        },
      ],
    });
    emit('session:sync-complete', {});
  }

  function prompt(connectionId: string, requestId: string): void {
    emit('session:prompt', {
      connectionId,
      prompt: { requestId, promptType: 'confirm', promptConfig: { message: 'Continue?' } },
    });
  }

  function turnEnd(connectionId: string, success = true): void {
    emit('session:message', {
      connectionId,
      message: {
        id: `${connectionId}:${success}`,
        seq: 1,
        timestamp: '2026-01-01T00:00:00.000Z',
        category: 'structured',
        bodyType: 'structured',
        body: {
          type: 'structured',
          message: {
            type: 'agent_session_end',
            success,
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        },
        rawType: 'agent_session_end',
        triggersNotification: true,
      },
    });
  }

  test('alerts one time for a new report, also after a reconnect', async () => {
    await start();
    await update(overseerReport);
    await update(overseerReport);
    emit('session:list', { sessions: [] });
    await settle();

    expect(titles()).toEqual(['Overseer']);
    const [notification] = MockNotification.instances;
    expect(notification.options.body).toBe('Sam asks which option to use.');
    expect(agentUnread.reports).toEqual([overseerReport]);
    notification.onclick!();
    expect(navigate).toHaveBeenCalledWith('/overseer');
  });

  test('does not alert for the reports of the first load', async () => {
    state.reports = [overseerReport];
    await start();
    await update(overseerReport);

    expect(titles()).toEqual([]);
    expect(agentUnread.reports).toHaveLength(1);
  });

  test('closes the alert when the report is read', async () => {
    await start();
    await update(overseerReport);
    await update();

    expect(MockNotification.instances[0].closed).toBe(true);
    expect(agentUnread.reports).toEqual([]);
  });

  test('does not alert while the user views the conversation', async () => {
    await start();
    focused = true;
    path = '/overseer';
    await update(overseerReport);
    expect(titles()).toEqual([]);

    // The Agents subtab of the sessions view shows the same conversation.
    path = '/projects/1/sessions/agents/overseer';
    await update({ ...overseerReport, seq: 5 });
    expect(titles()).toEqual([]);

    // Without focus, the user does not view it.
    focused = false;
    await update({ ...overseerReport, seq: 6 });
    expect(titles()).toEqual(['Overseer']);
  });

  test.each(['denied', 'default'] as const)(
    'keeps the unread report without an alert when permission is %s',
    async (permission) => {
      MockNotification.permission = permission;
      await start();
      await update(overseerReport);

      expect(titles()).toEqual([]);
      expect(agentUnread.reports).toHaveLength(1);
    }
  );

  test('keeps the unread report when Notification is not available', async () => {
    vi.stubGlobal('Notification', undefined);
    Reflect.deleteProperty(globalThis, 'Notification');
    await start();
    await update(overseerReport);

    expect(MockNotification.instances).toEqual([]);
    expect(agentUnread.reports).toHaveLength(1);
  });

  test('the user can turn the alerts off, without a later alert for old reports', async () => {
    await start();
    setAgentAlertsEnabled(false);
    await update(overseerReport);
    setAgentAlertsEnabled(true);
    await update(overseerReport);

    expect(titles()).toEqual([]);
    expect(agentUnread.reports).toHaveLength(1);
  });

  test('a child prompt and its report give one alert', async () => {
    await start();
    connectSession('child', 'child-chat');
    prompt('child', 'p1');
    await update({
      ...overseerReport,
      trigger: { kind: 'needs_input', sessionHref: '/projects/all/sessions/child' },
    });

    expect(titles()).toEqual(['Prompt']);

    // Without a session alert, for example on a focused page, the report alerts.
    focused = true;
    prompt('child', 'p2');
    await update({
      ...overseerReport,
      seq: 8,
      trigger: { kind: 'needs_input', sessionHref: '/projects/all/sessions/child' },
    });
    expect(titles()).toEqual(['Prompt', 'Overseer']);
  });

  test('a session end and its report give one alert', async () => {
    await start();
    connectSession('child', 'child-chat');
    turnEnd('child');
    await update({
      ...overseerReport,
      trigger: { kind: 'turn_ended', sessionHref: '/projects/all/sessions/child' },
    });

    expect(titles()).toEqual(['Notification']);
  });

  test('an escalated event gives one alert, of the overseer report', async () => {
    await start();
    connectSession('agent-connection', 'project-agent-chat');
    // The turn of the project agent is an event turn. It escalates, so it has no unread report.
    state.reportingChatIds = ['project-agent-chat'];
    await update();
    turnEnd('agent-connection');
    await update(overseerReport);

    expect(titles()).toEqual(['Overseer']);
  });

  test('keeps the turn end notification of a failed turn, and with alerts off', async () => {
    state.reportingChatIds = ['agent-chat'];
    await start();
    connectSession('agent-connection', 'agent-chat');
    turnEnd('agent-connection', false);
    setAgentAlertsEnabled(false);
    turnEnd('agent-connection');

    expect(titles()).toEqual(['Notification', 'Notification']);
  });
});
