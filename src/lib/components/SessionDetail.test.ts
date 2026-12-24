import { render } from 'svelte/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { SessionData } from '#lib/types/session.js';

const { sessionManager, uiState, sessionWindows } = vi.hoisted(() => ({
  sessionManager: {
    initialized: true,
    sessions: new Map<string, SessionData>(),
    selectSession: vi.fn(),
    endSession: vi.fn(),
    forceEndSession: vi.fn(),
    acknowledgeSessionAttention: vi.fn(),
  },
  uiState: {
    getSessionState: vi.fn(() => ({
      planPaneCollapsed: false,
      messageDraft: '',
    })),
    setSessionState: vi.fn(),
  },
  sessionWindows: { open: vi.fn() },
}));

const { getPlanAttentionState } = vi.hoisted(() => ({
  getPlanAttentionState: vi.fn(),
}));

const { getPlanOpenFollowUpCount } = vi.hoisted(() => ({
  getPlanOpenFollowUpCount: vi.fn(),
}));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  afterNavigate: vi.fn(),
}));

vi.mock('$app/state', () => ({
  get page() {
    return { params: { projectId: '3' } };
  },
}));

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessionManager,
}));

vi.mock('#lib/stores/ui_state.svelte.js', () => ({
  useUIState: () => uiState,
}));

vi.mock('#lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => sessionWindows,
}));

vi.mock('#lib/remote/plan_task_counts.remote.js', () => ({
  getPlanOpenFollowUpCount: (...args: unknown[]) => getPlanOpenFollowUpCount(...args),
}));

vi.mock('#lib/remote/plan_attention_state.remote.js', () => ({
  getPlanAttentionState: (...args: unknown[]) => getPlanAttentionState(...args),
}));
import SessionDetail from './SessionDetailTooltipWrapper.svelte';

function createSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    connectionId: overrides.connectionId ?? 'conn-1',
    sessionInfo: {
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/workspaces/test',
      ...overrides.sessionInfo,
    },
    status: overrides.status ?? 'active',
    hostId: overrides.hostId ?? null,
    hostName: overrides.hostName ?? null,
    projectId: overrides.projectId ?? 3,
    planContent: overrides.planContent ?? null,
    planTasks: overrides.planTasks ?? [],
    processTree: overrides.processTree ?? [],
    messages: overrides.messages ?? [],
    activePrompts: overrides.activePrompts ?? [],
    isReplaying: overrides.isReplaying ?? false,
    groupKey: overrides.groupKey ?? 'github.com/tim/test',
    connectedAt: overrides.connectedAt ?? '2026-03-25T10:00:00.000Z',
    disconnectedAt: overrides.disconnectedAt ?? null,
  };
}

describe('SessionDetail', () => {
  beforeEach(() => {
    sessionManager.endSession.mockReset();
    sessionManager.forceEndSession.mockReset();
    uiState.getSessionState.mockReset();
    uiState.getSessionState.mockReturnValue({
      planPaneCollapsed: false,
      messageDraft: '',
      showLifecycleOutput: false,
    });
    uiState.setSessionState.mockReset();
    getPlanAttentionState.mockReset();
    getPlanAttentionState.mockReturnValue({ current: null });
    getPlanOpenFollowUpCount.mockReset();
    getPlanOpenFollowUpCount.mockReturnValue({ current: null });
  });

  test('renders status dot with role="img" and aria-label for active session', async () => {
    const session = createSession({ status: 'active' });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('role="img"');
    expect(body).toContain('aria-label="Active"');
  });

  test('shows a tooltip on the pop out into a window button', async () => {
    const session = createSession();
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('aria-label="Pop out into a window"');
    expect(body).toContain('Pop out into a window');
  });

  test('renders status dot with aria-label for offline session', async () => {
    const session = createSession({ status: 'offline' });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('aria-label="Offline"');
  });

  test('renders end-session trigger button for interactive active sessions', async () => {
    const session = createSession({ status: 'active' });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('End Session');
    // Confirmation dialog should NOT be present initially
    expect(body).not.toContain('role="alertdialog"');
    expect(body).not.toContain('End this running session?');
  });

  test('does not show end-session button for offline sessions', async () => {
    const session = createSession({ status: 'offline' });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('End Session');
  });

  test('shows a loading state in the process section for an active session with no tree yet', async () => {
    const session = createSession({ status: 'active', processTree: [] });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Loading processes');
    expect(body).toContain('role="status"');
    expect(body).not.toContain('role="tree"');
  });

  test('does not render a process section for an offline session with no tracked processes', async () => {
    const session = createSession({ status: 'offline', processTree: [] });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('Loading processes');
    expect(body).not.toContain('No active processes');
    expect(body).not.toContain('role="tree"');
  });

  test('does not render a process section for a notification session with no tracked processes', async () => {
    const session = createSession({ status: 'notification', processTree: [] });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('Loading processes');
    expect(body).not.toContain('No active processes');
    expect(body).not.toContain('role="tree"');
  });

  test('collapses the process list by default and shows the live process count', async () => {
    const session = createSession({
      status: 'active',
      processTree: [
        {
          processId: 'tim1',
          kind: 'tim',
          label: 'root agent',
          startedAt: '2026-03-25T10:00:00.000Z',
          state: 'running',
        },
        {
          processId: 'exec-old',
          parentProcessId: 'tim1',
          kind: 'executor',
          label: 'finished executor',
          startedAt: '2026-03-25T10:00:00.000Z',
          state: 'exited',
        },
      ],
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Processes');
    expect(body).toContain('(1)');
    expect(body).toContain('aria-expanded="false"');
    expect(body).not.toContain('role="tree"');
    expect(body).not.toContain('root agent');
  });

  test('renders the process tree section alongside, but distinct from, End Session controls', async () => {
    uiState.getSessionState.mockReturnValue({
      planPaneCollapsed: false,
      messageDraft: '',
      showLifecycleOutput: false,
      processListExpanded: true,
    });
    const session = createSession({
      status: 'active',
      processTree: [
        {
          processId: 'tim1',
          kind: 'tim',
          label: 'root agent',
          startedAt: '2026-03-25T10:00:00.000Z',
          state: 'running',
        },
        {
          processId: 'exec1',
          parentProcessId: 'tim1',
          kind: 'executor',
          label: 'claude streaming',
          startedAt: '2026-03-25T10:00:00.000Z',
          state: 'running',
        },
      ],
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('role="tree"');
    expect(body).toContain('aria-label="Session processes"');
    expect(body).toContain('root agent');
    expect(body).toContain('claude streaming');
    // The executor's Terminate action is a distinct control from the
    // session-wide End Session button and must not be confused with it.
    expect(body).toContain('Terminate claude streaming');
    expect(body).toContain('End Session');
    expect(body).not.toContain('Terminate root agent');
  });

  test('does not render exited processes for offline sessions', async () => {
    const session = createSession({
      status: 'offline',
      processTree: [
        {
          processId: 'exec1',
          kind: 'executor',
          label: 'claude streaming',
          startedAt: '2026-03-25T10:00:00.000Z',
          state: 'exited',
          exitCode: 0,
        },
      ],
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('role="tree"');
    expect(body).not.toContain('claude streaming');
    expect(body).not.toContain('End Session');
    expect(body).not.toContain('Terminate claude streaming');
  });

  test('renders message input with aria-label when session has active freeform prompt', async () => {
    const session = createSession({
      status: 'active',
      activePrompts: [
        {
          requestId: 'prompt-1',
          promptType: 'freeform',
          promptConfig: {
            message: 'Enter something',
          },
        },
      ],
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('aria-label="Send input to session"');
  });

  test('renders message input with aria-label for sessions with no active prompt', async () => {
    const session = createSession({ status: 'active' });
    const { body } = await render(SessionDetail, { props: { session } });

    // Input area should still be present for interactive active sessions
    expect(body).toContain('aria-label="Send input to session"');
  });

  function lifecycleMessage(seq: number, text: string): SessionData['messages'][number] {
    return {
      id: `conn-1:${seq}`,
      seq,
      timestamp: '2026-03-25T10:00:00.000Z',
      category: 'log',
      bodyType: 'monospaced',
      body: { type: 'monospaced', text },
      rawType: 'stdout',
      origin: 'lifecycle',
    };
  }

  function plainMessage(seq: number, text: string): SessionData['messages'][number] {
    return {
      id: `conn-1:${seq}`,
      seq,
      timestamp: '2026-03-25T10:00:00.000Z',
      category: 'log',
      bodyType: 'monospaced',
      body: { type: 'monospaced', text },
      rawType: 'stdout',
    };
  }

  test('hides lifecycle command output by default and shows visibility options', async () => {
    const session = createSession({
      messages: [
        plainMessage(1, 'agent-visible-output'),
        lifecycleMessage(2, 'lifecycle-hidden-output'),
      ],
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('agent-visible-output');
    expect(body).not.toContain('lifecycle-hidden-output');
    expect(body).toContain('Message visibility');
  });

  test('renders lifecycle command output when the toggle is enabled', async () => {
    uiState.getSessionState.mockReturnValue({
      planPaneCollapsed: false,
      messageDraft: '',
      showLifecycleOutput: true,
    });
    const session = createSession({
      messages: [
        plainMessage(1, 'agent-visible-output'),
        lifecycleMessage(2, 'lifecycle-shown-output'),
      ],
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('agent-visible-output');
    expect(body).toContain('lifecycle-shown-output');
    expect(body).toContain('Message visibility');
  });

  test('shows visibility options when there is no lifecycle output', async () => {
    const session = createSession({ messages: [plainMessage(1, 'agent-visible-output')] });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Message visibility');
  });

  test('hides tool calls by default and keeps Tim agent calls visible', async () => {
    const session = createSession({
      messages: ['Bash', 'mcp__tim__SendTimAgentMessage'].map((toolName, seq) => ({
        id: `tool-${seq}`,
        seq,
        timestamp: '2026-03-25T10:00:00.000Z',
        category: 'structured' as const,
        bodyType: 'structured' as const,
        body: {
          type: 'structured' as const,
          message: { type: 'llm_tool_use' as const, toolName, inputSummary: 'tool details' },
        },
        rawType: 'llm_tool_use',
      })),
    });
    const hidden = await render(SessionDetail, { props: { session } });
    expect(hidden.body).not.toContain('Bash');
    expect(hidden.body).toContain('1 tool call hidden');
    expect(hidden.body).toContain('Send agent message');
    uiState.getSessionState.mockReturnValue({
      planPaneCollapsed: false,
      messageDraft: '',
      showToolCalls: true,
    });
    const shown = await render(SessionDetail, { props: { session } });
    expect(shown.body).toContain('Bash');
    expect(shown.body).not.toContain('tool call hidden');
    expect(shown.body).toContain('Send agent message');
  });

  test('shows the open follow-ups badge next to the plan link', async () => {
    const session = createSession({
      sessionInfo: { planId: 302, planUuid: 'plan-302', planTitle: 'Badge plan' },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 2 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Badge plan');
    expect(body).toContain('open follow-ups');
    expect(body).not.toMatch(/\d+\/\d+<\/span>/);
  });

  test('shows no open follow-ups badge when no items are open', async () => {
    const session = createSession({
      sessionInfo: { planId: 302, planUuid: 'plan-302', planTitle: 'Badge plan' },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Badge plan');
    expect(body).not.toContain('open follow-up');
  });

  test('renders a Run Agent button for offline ready plans with incomplete tasks', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: {
        planId: 302,
        planUuid: 'plan-302',
      },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'ready',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 2 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Run Agent');
  });

  test('renders a Run Agent button for offline in-progress plans with incomplete tasks', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: {
        planId: 302,
        planUuid: 'plan-302',
      },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'in_progress',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 2 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Run Agent');
  });

  test('renders Run Agent for an offline in-progress plan whose legacy tasks are all done', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: { planId: 302, planUuid: 'plan-302' },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'in_progress',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Run Agent');
  });

  test('does not render Run Agent for an offline needs_review plan', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: { planId: 310, planUuid: 'plan-310' },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'needs_review',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('Run Agent');
  });

  test('does not render Run Agent for an offline epic', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: { planId: 311, planUuid: 'plan-311' },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'in_progress',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: true,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('Run Agent');
  });

  test('renders Run Agent for an offline planned taskless plan', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: { planId: 303, planUuid: 'plan-303' },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'ready',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Run Agent');
  });

  test('does not render Run Agent for an offline taskless stub', async () => {
    const session = createSession({
      status: 'offline',
      sessionInfo: { planId: 304, planUuid: 'plan-304' },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'pending',
        runnable: false,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('Run Agent');
  });

  test('renders the plan split pane with placeholder when the session has a plan but no content yet', async () => {
    const session = createSession({
      sessionInfo: {
        planId: 302,
      },
      planContent: null,
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Waiting for plan content...');
    expect(body).toContain('flex-col lg:flex-row');
    expect(body).toContain('lg:w-1/2');
    expect(body).toContain('aria-label="Hide plan pane"');
  });

  test('shows the transcript and hides the plan on narrow screens by default', async () => {
    const session = createSession({
      sessionInfo: {
        planId: 302,
      },
      planContent: '## Current Plan',
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('aria-label="Visible pane"');
    expect(body).toMatch(/aria-pressed="true"[^>]*>\s*Transcript/);
    expect(body).toContain('min-h-0 min-w-0 flex-col lg:flex lg:w-1/2 flex');
    expect(body).toContain('min-h-0 min-w-0 lg:block lg:w-1/2 lg:border-r hidden');
  });

  test('shows the plan and hides the transcript on narrow screens when the plan pane is selected', async () => {
    uiState.getSessionState.mockReturnValue({
      planPaneCollapsed: false,
      messageDraft: '',
      showLifecycleOutput: false,
      narrowScreenPane: 'plan',
    });
    const session = createSession({
      sessionInfo: {
        planId: 302,
      },
      planContent: '## Current Plan',
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toMatch(/aria-pressed="true"[^>]*>\s*Plan/);
    expect(body).toContain('min-h-0 min-w-0 flex-col lg:flex lg:w-1/2 hidden');
    expect(body).toContain('min-h-0 min-w-0 lg:block lg:w-1/2 lg:border-r block');
  });

  test('renders a linked pull request in the session header', async () => {
    const session = createSession({
      sessionInfo: {
        linkedPrNumber: 42,
        linkedPrUrl: 'https://github.com/acme/repo/pull/42',
        linkedPrTitle: 'Review target',
      },
    });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('href="/projects/3/prs/42"');
    expect(body).toContain('PR #42');
    expect(body).toContain('Review target');
  });

  test('renders a linked plan without opening the plan split pane', async () => {
    const session = createSession({
      sessionInfo: {
        linkedPlanId: 302,
        linkedPlanUuid: 'plan-302',
        linkedPlanTitle: 'Linked plan',
      },
      planContent: null,
    });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('href="/projects/3/plans/plan-302"');
    expect(body).toContain('#302');
    expect(body).toContain('Linked plan');
    expect(body).not.toContain('Waiting for plan content...');
    expect(body).not.toContain('Hide plan pane');
  });

  test('renders streamed plan content when the session has a plan', async () => {
    const session = createSession({
      sessionInfo: {
        planId: 302,
      },
      planContent: '## Current Plan\n\n- Task 1',
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('aria-label="Plan content"');
    expect(body).toContain('<h2 id="current-plan">Current Plan</h2>');
    expect(body).toContain('Task 1');
    expect(body).not.toContain('Waiting for plan content...');
  });

  test('does not render the plan split pane when the session has no plan id', async () => {
    const session = createSession({
      sessionInfo: {
        planId: undefined,
      },
      planContent: '## Should not be shown in a plan pane',
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('class="flex min-h-0 flex-1 flex-row"');
    expect(body).not.toContain('class="w-1/2 min-w-0 border-r border-border"');
    expect(body).not.toContain('Waiting for plan content...');
    expect(body).not.toContain('Hide plan pane');
  });

  test('renders messages full width when the stored UI state collapses the plan pane', async () => {
    uiState.getSessionState.mockReturnValue({
      planPaneCollapsed: true,
      messageDraft: '',
    });
    const session = createSession({
      sessionInfo: {
        planId: 302,
      },
      planContent: '## Current Plan\n\n- Task 1',
    });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('lg:flex-row');
    expect(body).not.toContain('aria-label="Visible pane"');
    expect(body).not.toContain('Waiting for plan content...');
    expect(body).toContain('aria-label="Show plan pane"');
    expect(body).toContain('No messages yet');
  });

  test('shows the host and the host offline state of a remote session, without controls', async () => {
    const session = createSession({
      connectionId: 'laptop:s1',
      status: 'host_offline',
      hostId: 'laptop',
      hostName: 'My Laptop',
    });
    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('aria-label="Host offline"');
    expect(body).toContain('data-testid="session-detail-host"');
    expect(body).toContain('on My Laptop');
    expect(body).not.toContain('End Session');
    expect(body).not.toContain('aria-label="Send input to session"');
  });

  test('does not show a host for local sessions', async () => {
    const { body } = await render(SessionDetail, { props: { session: createSession() } });
    expect(body).not.toContain('session-detail-host');
  });

  test('renders Run Agent for a session of a runner host', async () => {
    const session = createSession({
      connectionId: 'laptop:s1',
      status: 'offline',
      hostId: 'laptop',
      hostName: 'Laptop',
      sessionInfo: { planId: 302, planUuid: 'plan-302' },
    });
    getPlanAttentionState.mockReturnValue({
      current: {
        displayStatus: 'ready',
        runnable: true,
        reviewIssueCount: 0,
        canUpdateDocs: false,
        hasPr: false,
        epic: false,
        developmentWorkflow: 'pr-based',
      },
    });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 2 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).toContain('Run Agent');
  });

  test('does not render Run Agent for a plan that the server does not have', async () => {
    const session = createSession({
      status: 'offline',
      hostId: 'laptop',
      hostName: 'Laptop',
      sessionInfo: { planId: 302, planUuid: 'plan-302' },
    });
    getPlanAttentionState.mockReturnValue({ current: null });
    getPlanOpenFollowUpCount.mockReturnValue({ current: { open: 0 } });

    const { body } = await render(SessionDetail, { props: { session } });

    expect(body).not.toContain('Run Agent');
  });

  describe('parent and child sessions', () => {
    const parent: SessionData = {
      ...createSession({ connectionId: 'laptop:parent', projectId: 7 }),
      sessionInfo: { command: 'chat', projectChatId: 'parent-chat', customTitle: 'Lead chat' },
    };
    const child = (connectionId: string, overrides: Partial<SessionData> = {}): SessionData => ({
      ...createSession({ connectionId, ...overrides }),
      projectId: overrides.projectId ?? null,
      sessionInfo: { command: 'chat', customTitle: `Title ${connectionId}` },
      parentChatId: 'parent-chat',
    });
    const show = (session: SessionData, others: SessionData[]): string => {
      sessionManager.sessions = new Map(
        [session, ...others].map((entry) => [entry.connectionId, entry])
      );
      return render(SessionDetail, { props: { session } }).body;
    };

    afterEach(() => {
      sessionManager.sessions = new Map();
    });

    test('a child links to its parent in the project of the parent', () => {
      const body = show(child('c1'), [parent]);
      expect(body).toContain('Started by');
      expect(body).toMatch(
        /href="\/projects\/7\/sessions\/laptop%3Aparent"[^>]*>(<!--.*?-->)*Lead chat/
      );
      expect(body).not.toContain('Started sessions');
    });

    test('a child whose parent is not in the list has no link', () => {
      const body = show(child('c1'), []);
      expect(body).toContain('a session that is not in the list');
      expect(body).not.toContain('/sessions/laptop');
    });

    test('a parent lists its children with state and link', () => {
      const text = show(parent, [
        child('c1', { projectId: 9 }),
        child('c2', { status: 'offline' }),
        child('c3', { status: 'host_offline' }),
        child('c4', {
          activePrompts: [
            { requestId: 'r', promptType: 'confirm', promptConfig: { message: 'Continue?' } },
          ],
        }),
        { ...child('c5'), parentChatId: null },
      ]);
      expect(text).toContain('href="/projects/9/sessions/c1"');
      expect(text).toContain('href="/projects/all/sessions/c2"');
      const plain = text
        .replace(/<!--.*?-->/g, '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ');
      expect(plain).toContain('Title c1 (Active)');
      expect(plain).toContain('Title c2 (Ended)');
      expect(plain).toContain('Title c3 (Host offline)');
      expect(plain).toContain('Title c4 (Needs input)');
      expect(plain).not.toContain('Title c5');
      expect(plain).not.toContain('Started by');
    });

    test('a session without relations shows neither', () => {
      const body = show(createSession(), [parent, child('c1')]);
      expect(body).not.toContain('Started by');
      expect(body).not.toContain('Started sessions');
    });
  });
});
