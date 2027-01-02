import type { Database } from 'bun:sqlite';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import type { HeadlessServerMessage } from '../../logging/headless_protocol.js';
import type { StructuredMessage } from '../../logging/structured_messages.js';
import type { TunnelMessage } from '../../logging/tunnel_protocol.js';
import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { insertLaunchedChat } from '$tim/db/launched_chat.js';
import { getOrCreateProject } from '$tim/db/project.js';
import type { ProcessId, SessionProcessNode } from '../../common/session_process.js';

import { SessionManager, formatTunnelMessage, sessionGroupKey } from './session_manager.js';

describe('lib/server/session_manager', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-session-manager-test-'));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-17T10:00:00.000Z'));

    db = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    manager = new SessionManager(db);
  });

  afterEach(() => {
    manager.stop();
    vi.useRealTimers();
    db.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('formatTunnelMessage passes through all structured message types as structured body', () => {
    const timestamp = '2026-03-17T10:00:00.000Z';
    const messages: StructuredMessage[] = [
      { type: 'agent_session_start', timestamp, executor: 'codex', mode: 'agent', planId: 229 },
      { type: 'agent_session_end', timestamp, success: true, durationMs: 100, turns: 2 },
      { type: 'agent_iteration_start', timestamp, iterationNumber: 1, taskTitle: 'Ship it' },
      { type: 'agent_step_start', timestamp, phase: 'implement', message: 'starting' },
      { type: 'agent_step_end', timestamp, phase: 'implement', success: true, summary: 'done' },
      { type: 'llm_thinking', timestamp, text: 'thinking' },
      { type: 'llm_response', timestamp, text: 'response' },
      {
        type: 'llm_tool_use',
        timestamp,
        toolName: 'search',
        inputSummary: 'query',
        input: { q: 'tim' },
      },
      {
        type: 'llm_tool_result',
        timestamp,
        toolName: 'search',
        resultSummary: 'ok',
        result: { hits: 1 },
      },
      { type: 'llm_status', timestamp, source: 'codex', status: 'running', detail: 'phase' },
      {
        type: 'todo_update',
        timestamp,
        items: [{ label: 'Write tests', status: 'in_progress' }],
        explanation: 'working',
      },
      { type: 'task_completion', timestamp, taskTitle: 'Write tests', planComplete: false },
      { type: 'file_write', timestamp, path: 'src/file.ts', lineCount: 10 },
      { type: 'file_edit', timestamp, path: 'src/file.ts', diff: '+ test' },
      {
        type: 'file_change_summary',
        timestamp,
        changes: [{ path: 'src/file.ts', kind: 'updated' }],
        status: 'completed',
      },
      { type: 'command_exec', timestamp, command: 'bun run test', cwd: '/repo' },
      {
        type: 'command_result',
        timestamp,
        command: 'bun run test',
        cwd: '/repo',
        exitCode: 0,
        stdout: 'ok',
      },
      { type: 'review_start', timestamp, executor: 'codex', planId: 229 },
      {
        type: 'review_result',
        timestamp,
        verdict: 'NEEDS_FIXES',
        issues: [],
        recommendations: [],
        actionItems: [],
      },
      { type: 'workflow_progress', timestamp, message: 'Working', phase: 'tests' },
      { type: 'failure_report', timestamp, summary: 'Failed', problems: 'Broken' },
      {
        type: 'execution_summary',
        timestamp,
        summary: {
          planId: '229',
          planTitle: 'Sessions view',
          planFilePath: 'tasks/229.plan.md',
          startedAt: timestamp,
          durationMs: 123,
          steps: [],
          changedFiles: ['src/a.ts'],
          errors: [],
          metadata: { totalSteps: 1, failedSteps: 0 },
        },
      },
      {
        type: 'token_usage',
        timestamp,
        totalTokens: 50,
        inputTokens: 20,
        outputTokens: 30,
        rateLimits: {
          codex: {
            limitId: 'codex',
            primary: { usedPercent: 1, windowDurationMins: 300 },
          },
        },
      },
      { type: 'input_required', timestamp, prompt: 'Continue?' },
      { type: 'user_terminal_input', timestamp, content: 'y', source: 'terminal' },
      {
        type: 'prompt_request',
        timestamp,
        requestId: 'req-1',
        promptType: 'confirm',
        promptConfig: { message: 'Confirm?' },
        timeoutMs: 5000,
      },
      {
        type: 'prompt_answered',
        timestamp,
        requestId: 'req-1',
        promptType: 'confirm',
        value: true,
        source: 'terminal',
      },
      { type: 'prompt_cancelled', timestamp, requestId: 'req-1' },
      { type: 'plan_discovery', timestamp, planId: 229, title: 'Sessions view' },
      {
        type: 'workspace_info',
        timestamp,
        workspaceId: 'ws-1',
        path: '/tmp/ws',
        planFile: 'tasks/229.plan.md',
      },
    ];

    for (const msg of messages) {
      const result = formatTunnelMessage('conn-1', 1, {
        type: 'structured',
        message: msg,
      });
      expect(result).toMatchObject({
        category: 'structured',
        bodyType: 'structured',
        rawType: msg.type,
        body: {
          type: 'structured',
          message: expect.objectContaining({ type: msg.type }),
        },
      });
      // timestamp and transportSource should be stripped from the payload
      const payload = (result!.body as { type: 'structured'; message: Record<string, unknown> })
        .message;
      expect(payload).not.toHaveProperty('timestamp');
      expect(payload).not.toHaveProperty('transportSource');
      if (msg.type === 'llm_tool_result') {
        expect(payload).toMatchObject({
          resultSummary: 'ok',
          result: { hits: 1 },
        });
      } else if (msg.type === 'token_usage') {
        expect(payload).toMatchObject({
          rateLimits: {
            codex: {
              limitId: 'codex',
              primary: {
                usedPercent: 1,
                windowDurationMins: 300,
              },
            },
          },
        });
      }
    }
  });

  test('formatTunnelMessage handles structured and non-structured tunnel messages', () => {
    vi.setSystemTime(new Date('2026-03-17T10:01:00.000Z'));

    const structured = formatTunnelMessage('conn-1', 1, {
      type: 'structured',
      agentName: 'worker-a',
      message: {
        type: 'token_usage',
        timestamp: '2026-03-17T10:00:59.000Z',
        totalTokens: 100,
        inputTokens: 40,
        outputTokens: 60,
      },
    });
    const stdout = formatTunnelMessage('conn-1', 2, { type: 'stdout', data: 'stream\n' });
    const log = formatTunnelMessage('conn-1', 3, { type: 'log', args: ['hello', 'world'] });
    const warn = formatTunnelMessage('conn-1', 4, { type: 'warn', args: ['careful'] });
    const debug = formatTunnelMessage('conn-1', 5, { type: 'debug', args: ['ignore'] });

    expect(structured).toMatchObject({
      id: 'conn-1:1',
      category: 'structured',
      bodyType: 'structured',
      rawType: 'token_usage',
      agentName: 'worker-a',
      triggersNotification: false,
      body: {
        type: 'structured',
        message: {
          type: 'token_usage',
          totalTokens: 100,
          inputTokens: 40,
          outputTokens: 60,
        },
      },
    });
    expect(stdout).toMatchObject({
      id: 'conn-1:2',
      timestamp: '2026-03-17T10:01:00.000Z',
      category: 'log',
      bodyType: 'monospaced',
      rawType: 'stdout',
      body: {
        type: 'monospaced',
        text: 'stream\n',
      },
    });
    expect(log).toMatchObject({
      category: 'log',
      bodyType: 'text',
      rawType: 'log',
      body: {
        type: 'text',
        text: 'hello world',
      },
    });
    expect(warn).toMatchObject({
      category: 'error',
      bodyType: 'text',
      rawType: 'warn',
      body: {
        type: 'text',
        text: 'careful',
      },
    });
    expect(debug).toBeNull();
  });

  test('formatTunnelMessage carries the lifecycle origin on raw output messages', () => {
    const lifecycleStdout = formatTunnelMessage('conn-1', 6, {
      type: 'stdout',
      data: 'installing deps\n',
      origin: 'lifecycle',
    });
    const lifecycleStderr = formatTunnelMessage('conn-1', 7, {
      type: 'stderr',
      data: 'warning\n',
      origin: 'lifecycle',
    });
    const plainStdout = formatTunnelMessage('conn-1', 8, {
      type: 'stdout',
      data: 'agent output\n',
    });

    expect(lifecycleStdout).toMatchObject({ rawType: 'stdout', origin: 'lifecycle' });
    expect(lifecycleStderr).toMatchObject({ rawType: 'stderr', origin: 'lifecycle' });
    expect(plainStdout?.origin).toBeUndefined();
  });

  test('formatTunnelMessage marks non-tunnel agent_session_end messages as notification-worthy for interactive sessions except opted-out commands', () => {
    const newInteractiveCommandSession = formatTunnelMessage(
      'conn-1',
      1,
      {
        type: 'structured',
        message: {
          type: 'agent_session_end',
          timestamp: '2026-03-17T10:00:59.000Z',
          success: true,
          turns: 1,
        },
      },
      { command: 'new-interactive-command', interactive: true }
    );

    const nonInteractiveSession = formatTunnelMessage(
      'conn-1',
      2,
      {
        type: 'structured',
        message: {
          type: 'agent_session_end',
          timestamp: '2026-03-17T10:00:59.000Z',
          success: true,
          turns: 1,
        },
      },
      { command: 'chat', interactive: false }
    );

    const tunneled = formatTunnelMessage(
      'conn-1',
      3,
      {
        type: 'structured',
        message: {
          type: 'agent_session_end',
          timestamp: '2026-03-17T10:01:00.000Z',
          success: true,
          turns: 1,
          transportSource: 'tunnel',
        },
      },
      { command: 'chat', interactive: true }
    );

    const agentSession = formatTunnelMessage(
      'conn-1',
      4,
      {
        type: 'structured',
        message: {
          type: 'agent_session_end',
          timestamp: '2026-03-17T10:01:01.000Z',
          success: true,
          turns: 1,
        },
      },
      { command: 'agent', interactive: true }
    );

    const reviewGuideSession = formatTunnelMessage(
      'conn-1',
      5,
      {
        type: 'structured',
        message: {
          type: 'agent_session_end',
          timestamp: '2026-03-17T10:01:02.000Z',
          success: true,
          turns: 1,
        },
      },
      { command: 'review-guide', interactive: true }
    );

    expect(newInteractiveCommandSession).toMatchObject({
      rawType: 'agent_session_end',
      triggersNotification: true,
    });
    expect(nonInteractiveSession).toMatchObject({
      rawType: 'agent_session_end',
      triggersNotification: false,
    });
    expect(tunneled).toMatchObject({
      rawType: 'agent_session_end',
      triggersNotification: false,
    });
    expect(agentSession).toMatchObject({
      rawType: 'agent_session_end',
      triggersNotification: false,
    });
    expect(reviewGuideSession).toMatchObject({
      rawType: 'agent_session_end',
      triggersNotification: false,
    });
  });

  test('emits rate-limit updates from camelCase token_usage structured messages', () => {
    const listener = vi.fn();
    manager.subscribe('rate-limit:updated', listener);
    manager.handleWebSocketConnect('conn-1', vi.fn());

    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'token_usage',
          timestamp: '2026-03-17T10:00:59.000Z',
          totalTokens: 1698954,
          inputTokens: 1683626,
          cachedInputTokens: 1579136,
          outputTokens: 15328,
          reasoningTokens: 11327,
          rateLimits: {
            codex: {
              limitId: 'codex',
              primary: { usedPercent: 1, windowDurationMins: 300, resetsInSeconds: 600 },
              secondary: { usedPercent: 1, windowDurationMins: 10080, resetsInSeconds: 7200 },
            },
          },
        },
      },
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      state: {
        entries: [
          expect.objectContaining({
            provider: 'codex',
            label: '5-hour',
            usedPercent: 1,
            windowMinutes: 300,
          }),
          expect.objectContaining({
            provider: 'codex',
            label: '7-day',
            usedPercent: 1,
            windowMinutes: 10080,
          }),
        ],
      },
    });
  });

  test('emitPrUpdate publishes pr:updated event and skips empty prUrls', () => {
    const listener = vi.fn();
    manager.subscribe('pr:updated', listener);

    manager.emitPrUpdate(['https://github.com/example/repo/pull/17'], [12]);

    expect(listener).toHaveBeenCalledWith({
      prUrls: ['https://github.com/example/repo/pull/17'],
      projectIds: [12],
    });

    manager.emitPrUpdate([], [12]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('emitInboxUpdate publishes inbox:updated event and skips empty projectIds', () => {
    const listener = vi.fn();
    manager.subscribe('inbox:updated', listener);

    expect(manager.hasInboxUpdateListeners()).toBe(true);

    manager.emitInboxUpdate([12, 34]);

    expect(listener).toHaveBeenCalledWith({ projectIds: [12, 34] });

    manager.emitInboxUpdate([]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('hasInboxUpdateListeners reflects subscription state', () => {
    expect(manager.hasInboxUpdateListeners()).toBe(false);

    const unsubscribe = manager.subscribe('inbox:updated', vi.fn());
    expect(manager.hasInboxUpdateListeners()).toBe(true);

    unsubscribe();
    expect(manager.hasInboxUpdateListeners()).toBe(false);
  });

  test('formatTunnelMessage passes through unknown structured message types as structured body', () => {
    const message = formatTunnelMessage('conn-1', 9, {
      type: 'structured',
      message: {
        type: 'unexpected_structured_type',
        timestamp: '2026-03-17T10:00:59.000Z',
      } as unknown as StructuredMessage,
    });

    expect(message).toMatchObject({
      id: 'conn-1:9',
      category: 'structured',
      bodyType: 'structured',
      rawType: 'unexpected_structured_type',
      body: {
        type: 'structured',
        message: { type: 'unexpected_structured_type' },
      },
    });
  });

  test('formatTunnelMessage handles malformed structured payloads gracefully', () => {
    const nullMessage = formatTunnelMessage('conn-1', 99, {
      type: 'structured',
      message: null as unknown as StructuredMessage,
    });
    expect(nullMessage).toMatchObject({
      category: 'log',
      bodyType: 'text',
      body: { type: 'text', text: '[malformed structured message]' },
    });

    const undefinedMessage = formatTunnelMessage('conn-1', 100, {
      type: 'structured',
      message: undefined as unknown as StructuredMessage,
    });
    expect(undefinedMessage).toMatchObject({
      category: 'log',
      bodyType: 'text',
      body: { type: 'text', text: '[malformed structured message]' },
    });

    // Array payload should be rejected
    const arrayMessage = formatTunnelMessage('conn-1', 101, {
      type: 'structured',
      message: [] as unknown as StructuredMessage,
    });
    expect(arrayMessage).toMatchObject({
      category: 'log',
      bodyType: 'text',
      body: { type: 'text', text: '[malformed structured message]' },
    });

    // Object without string type should be rejected
    const noTypeMessage = formatTunnelMessage('conn-1', 102, {
      type: 'structured',
      message: { foo: 'bar' } as unknown as StructuredMessage,
    });
    expect(noTypeMessage).toMatchObject({
      category: 'log',
      bodyType: 'text',
      body: { type: 'text', text: '[malformed structured message]' },
    });
  });

  test('formatTunnelMessage includes detailed review issues, suggestions, and follow-up items', () => {
    const message = formatTunnelMessage('conn-1', 10, {
      type: 'structured',
      message: {
        type: 'review_result',
        timestamp: '2026-03-17T10:00:59.000Z',
        verdict: 'NEEDS_FIXES',
        fixInstructions: 'Address the major issues before merging.',
        issues: [
          {
            severity: 'major',
            category: 'correctness',
            content: 'The tool output truncates too aggressively.',
            file: 'src/lib/components/SessionMessage.svelte',
            line: 137,
            suggestion: 'Apply the 40-line threshold used by the console formatter.',
          },
          {
            severity: 'minor',
            category: 'ux',
            content: 'Review results should stay expanded.',
          },
        ],
        recommendations: ['Re-run the web session rendering tests.'],
        actionItems: ['Verify review output stays untruncated in the browser.'],
      },
    });

    expect(message).toMatchObject({
      id: 'conn-1:10',
      category: 'structured',
      bodyType: 'structured',
      rawType: 'review_result',
    });
    expect(message?.body).toEqual({
      type: 'structured',
      message: {
        type: 'review_result',
        verdict: 'NEEDS_FIXES',
        fixInstructions: 'Address the major issues before merging.',
        issues: [
          {
            severity: 'major',
            category: 'correctness',
            content: 'The tool output truncates too aggressively.',
            file: 'src/lib/components/SessionMessage.svelte',
            line: 137,
            suggestion: 'Apply the 40-line threshold used by the console formatter.',
          },
          {
            severity: 'minor',
            category: 'ux',
            content: 'Review results should stay expanded.',
          },
        ],
        recommendations: ['Re-run the web session rendering tests.'],
        actionItems: ['Verify review output stays untruncated in the browser.'],
      },
    });
  });

  test('links a session to a project without a remote by repository ID', () => {
    const local = getOrCreateProject(db, 'local__session-uuid', {
      origin: 'created',
      kind: 'directory',
    });
    const remote = getOrCreateProject(db, 'example.com__acme__repo', {
      origin: 'created',
      remoteUrl: 'https://example.com/acme/repo.git',
    });

    manager.handleWebSocketConnect('conn-local', vi.fn());
    manager.handleWebSocketMessage('conn-local', {
      type: 'session_info',
      command: 'chat',
      interactive: true,
      workspacePath: '/home/user/notes',
      repositoryId: 'local__session-uuid',
    });
    // The repository ID wins over a remote that matches another project.
    manager.handleWebSocketConnect('conn-both', vi.fn());
    manager.handleWebSocketMessage('conn-both', {
      type: 'session_info',
      command: 'chat',
      interactive: true,
      workspacePath: '/home/user/notes-2',
      repositoryId: 'local__session-uuid',
      gitRemote: 'https://example.com/acme/repo.git',
    });
    // An unknown repository ID falls back to the remote.
    manager.handleWebSocketConnect('conn-remote', vi.fn());
    manager.handleWebSocketMessage('conn-remote', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/acme-repo',
      repositoryId: 'example.com__acme__unknown',
      gitRemote: 'https://example.com/acme/repo.git',
    });

    const sessions = new Map(
      manager.getSessionSnapshot().sessions.map((session) => [session.connectionId, session])
    );
    expect(sessions.get('conn-local')?.projectId).toBe(local.id);
    expect(sessions.get('conn-local')?.sessionInfo.repositoryId).toBe('local__session-uuid');
    expect(sessions.get('conn-both')?.projectId).toBe(local.id);
    expect(sessions.get('conn-remote')?.projectId).toBe(remote.id);
  });

  test('uses the project of the launch record for a project agent session', () => {
    const project = getOrCreateProject(db, 'agent-project', { origin: 'created' });
    insertLaunchedChat(db, { chatId: 'agent-chat', hostId: null, projectId: project.id });

    manager.handleWebSocketConnect('conn-agent', vi.fn());
    manager.handleWebSocketMessage('conn-agent', {
      type: 'session_info',
      command: 'chat',
      interactive: true,
      projectChatId: 'agent-chat',
      agentConversation: 'project',
      workspacePath: '/home/user/agent-directory',
    });

    expect(manager.getSessionSnapshot().sessions[0]?.projectId).toBe(project.id);
  });

  test('tracks session lifecycle, emits events, and resolves project ids from git remote', () => {
    const project = getOrCreateProject(db, 'repo-1', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-1.git',
      lastGitRoot: '/tmp/repo-1',
    });
    const onNew = vi.fn();
    const onUpdate = vi.fn();
    const onMessage = vi.fn();
    const onPlanContent = vi.fn();
    const onDisconnect = vi.fn();

    manager.subscribe('session:new', onNew);
    manager.subscribe('session:update', onUpdate);
    manager.subscribe('session:message', onMessage);
    manager.subscribe('session:plan-content', onPlanContent);
    manager.subscribe('session:disconnect', onDisconnect);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      sessionId: 'session-conn-1',
      command: 'agent',
      interactive: true,
      planId: 229,
      planTitle: 'Sessions view',
      linkedPlanId: 230,
      linkedPlanUuid: 'linked-plan-230',
      linkedPlanTitle: 'Linked Session Plan',
      linkedPrUrl: 'https://github.com/example/repo-1/pull/17',
      linkedPrNumber: 17,
      linkedPrTitle: 'Session PR',
      workspacePath: '/tmp/repo-1',
      gitRemote: 'https://example.com/repo-1.git',
      terminalPaneId: '12',
      terminalType: 'wezterm',
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'plan_content',
      content: '# live plan body',
      tasks: [{ title: 'Task', description: 'Do it', done: false }],
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'llm_response',
          timestamp: '2026-03-17T10:00:01.000Z',
          text: 'hello',
        },
      },
    });
    const disconnected = manager.handleWebSocketDisconnect('conn-1');
    const snapshot = manager.getSessionSnapshot();

    expect(onNew).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          connectionId: 'conn-1',
          status: 'active',
          sessionInfo: { command: 'unknown' },
        }),
      })
    );
    expect(onUpdate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        session: expect.objectContaining({
          connectionId: 'conn-1',
          sessionInfo: expect.objectContaining({
            command: 'agent',
            sessionId: 'session-conn-1',
            planId: 229,
            planTitle: 'Sessions view',
            linkedPlanId: 230,
            linkedPlanUuid: 'linked-plan-230',
            linkedPlanTitle: 'Linked Session Plan',
            linkedPrUrl: 'https://github.com/example/repo-1/pull/17',
            linkedPrNumber: 17,
            linkedPrTitle: 'Session PR',
          }),
          projectId: project.id,
          groupKey: 'example.com/repo-1',
        }),
      })
    );
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-1',
        message: expect.objectContaining({
          seq: 1,
          category: 'structured',
          bodyType: 'structured',
        }),
      })
    );
    expect(onPlanContent).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      planContent: '# live plan body',
      planTasks: [{ title: 'Task', description: 'Do it', done: false }],
    });
    expect(onDisconnect).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          connectionId: 'conn-1',
          status: 'offline',
        }),
      })
    );
    expect(disconnected).toMatchObject({
      connectionId: 'conn-1',
      status: 'offline',
      disconnectedAt: '2026-03-17T10:00:00.000Z',
    });
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]).toMatchObject({
      connectionId: 'conn-1',
      projectId: project.id,
      planContent: '# live plan body',
      sessionInfo: expect.objectContaining({
        sessionId: 'session-conn-1',
      }),
      messages: [
        expect.objectContaining({
          seq: 1,
          rawType: 'llm_response',
        }),
      ],
    });
  });

  test('carries process tree snapshots and clears ephemeral process state on disconnect', () => {
    const processTreeEvents = vi.fn();
    manager.subscribe('session:process-tree', processTreeEvents);
    manager.handleWebSocketConnect('conn-tree', vi.fn());

    const rootId = 'root-1' as ProcessId;
    const executorId = 'executor-1' as ProcessId;
    const processTree: SessionProcessNode[] = [
      {
        processId: rootId,
        kind: 'tim',
        label: 'tim agent',
        startedAt: '2026-03-17T10:00:00.000Z',
        state: 'running',
      },
      {
        processId: executorId,
        parentProcessId: rootId,
        ownerProcessId: rootId,
        kind: 'executor',
        label: 'executor',
        pid: 1234,
        startedAt: '2026-03-17T10:00:01.000Z',
        state: 'running',
      },
    ];

    manager.handleWebSocketMessage('conn-tree', {
      type: 'process_tree_snapshot',
      processes: processTree,
    });
    expect(manager.getSessionSnapshot().sessions[0]?.processTree).toEqual(processTree);
    expect(processTreeEvents).toHaveBeenCalledWith({
      connectionId: 'conn-tree',
      processTree,
    });

    const exitedTree = processTree.map((process) =>
      process.processId === executorId ? { ...process, state: 'exited' as const } : process
    );
    manager.handleWebSocketMessage('conn-tree', {
      type: 'process_tree_update',
      processes: exitedTree,
    });
    expect(manager.getSessionSnapshot().sessions[0]?.processTree).toEqual(exitedTree);

    const disconnected = manager.handleWebSocketDisconnect('conn-tree');
    expect(disconnected?.processTree).toEqual([]);
    expect(manager.getSessionSnapshot().sessions[0]?.processTree).toEqual([]);

    // A late lifecycle frame cannot repopulate state after the live session ended.
    manager.handleWebSocketMessage('conn-tree', {
      type: 'process_tree_update',
      processes: processTree,
    });
    expect(manager.getSessionSnapshot().sessions[0]?.processTree).toEqual([]);
  });

  test('routes targeted executor termination and returns offline or timeout results', async () => {
    const sentMessages: HeadlessServerMessage[] = [];
    manager.handleWebSocketConnect('conn-terminate', (message) => {
      sentMessages.push(message);
    });

    const resultPromise = manager.terminateExecutor('conn-terminate', 'executor-1');
    const request = sentMessages.find((message) => message.type === 'terminate_executor');
    expect(request).toMatchObject({
      type: 'terminate_executor',
      executorId: 'executor-1',
      requestId: expect.any(String),
    });
    if (!request || request.type !== 'terminate_executor') {
      throw new Error('The terminate request was not sent');
    }

    manager.handleWebSocketMessage('conn-terminate', {
      type: 'executor_termination_result',
      requestId: request.requestId,
      executorId: request.executorId,
      result: 'stale_target',
      error: 'The executor exited before it could be stopped.',
    });
    await expect(resultPromise).resolves.toEqual({
      executorId: 'executor-1',
      status: 'stale_target',
      message: 'The executor exited before it could be stopped.',
    });

    await expect(manager.terminateExecutor('missing', 'executor-1')).resolves.toEqual({
      executorId: 'executor-1',
      status: 'session_not_found',
    });

    const timeoutPromise = manager.terminateExecutor('conn-terminate', 'executor-2');
    vi.advanceTimersByTime(10_000);
    await expect(timeoutPromise).resolves.toEqual({
      executorId: 'executor-2',
      status: 'request_timeout',
    });
  });

  test('forwards missing, stale, non-executor, routing, and signal results exactly', async () => {
    const outcomes: Array<{
      result:
        | 'unknown_executor'
        | 'not_executor'
        | 'stale_target'
        | 'owner_not_registered'
        | 'owner_not_connected'
        | 'send_failed'
        | 'signal_failed';
      message: string;
    }> = [
      { result: 'unknown_executor', message: 'No such executor.' },
      { result: 'not_executor', message: 'The selected node is not an executor.' },
      { result: 'stale_target', message: 'The process identity changed.' },
      { result: 'owner_not_registered', message: 'The owner is missing.' },
      { result: 'owner_not_connected', message: 'The owner disconnected.' },
      { result: 'send_failed', message: 'The owner channel rejected the request.' },
      { result: 'signal_failed', message: 'SIGTERM failed.' },
    ];

    for (const [index, outcome] of outcomes.entries()) {
      const connectionId = `conn-result-${index}`;
      const sentMessages: HeadlessServerMessage[] = [];
      manager.handleWebSocketConnect(connectionId, (message) => {
        sentMessages.push(message);
      });

      const resultPromise = manager.terminateExecutor(connectionId, `executor-${index}`);
      const request = sentMessages.find((message) => message.type === 'terminate_executor');
      expect(request).toMatchObject({
        type: 'terminate_executor',
        executorId: `executor-${index}`,
        requestId: expect.any(String),
      });
      if (!request || request.type !== 'terminate_executor') {
        throw new Error('The terminate request was not sent');
      }

      manager.handleWebSocketMessage(connectionId, {
        type: 'executor_termination_result',
        requestId: request.requestId,
        executorId: request.executorId,
        result: outcome.result,
        error: outcome.message,
      });

      await expect(resultPromise).resolves.toEqual({
        executorId: `executor-${index}`,
        status: outcome.result,
        message: outcome.message,
      });
    }
  });

  test('resolves pending termination requests when the session disconnects, send fails, or stops', async () => {
    const disconnectSender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-disconnect', disconnectSender);
    const disconnectPromise = manager.terminateExecutor('conn-disconnect', 'executor-disconnect');
    manager.handleWebSocketDisconnect('conn-disconnect');
    await expect(disconnectPromise).resolves.toEqual({
      executorId: 'executor-disconnect',
      status: 'offline',
    });

    const throwingSender = vi.fn<(message: HeadlessServerMessage) => void>(() => {
      throw new Error('socket closed during send');
    });
    manager.handleWebSocketConnect('conn-send-failure', throwingSender);
    const sendFailurePromise = manager.terminateExecutor(
      'conn-send-failure',
      'executor-send-failure'
    );
    await expect(sendFailurePromise).resolves.toEqual({
      executorId: 'executor-send-failure',
      status: 'offline',
    });

    manager.handleWebSocketConnect('conn-stop', vi.fn());
    const stopPromise = manager.terminateExecutor('conn-stop', 'executor-stop');
    manager.stop();
    await expect(stopPromise).resolves.toEqual({
      executorId: 'executor-stop',
      status: 'request_failed',
    });
  });

  test('replaces session metadata and regroups when session_info is re-sent on the same connection', () => {
    const originalProject = getOrCreateProject(db, 'repo-1', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-1.git',
      lastGitRoot: '/tmp/repo-1',
    });
    const updatedProject = getOrCreateProject(db, 'repo-2', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-2.git',
      lastGitRoot: '/tmp/repo-2',
    });
    const onUpdate = vi.fn();

    manager.subscribe('session:update', onUpdate);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 229,
      planTitle: 'Original workspace',
      workspacePath: '/tmp/repo-1',
      gitRemote: 'https://example.com/repo-1.git',
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 229,
      planTitle: 'Updated workspace',
      workspacePath: '/tmp/repo-2',
      gitRemote: 'https://example.com/repo-2.git',
    });

    const session = manager.getSessionSnapshot().sessions[0];

    expect(session).toMatchObject({
      connectionId: 'conn-1',
      projectId: updatedProject.id,
      groupKey: 'example.com/repo-2',
      sessionInfo: {
        command: 'agent',
        interactive: true,
        planId: 229,
        planTitle: 'Updated workspace',
        workspacePath: '/tmp/repo-2',
        gitRemote: 'https://example.com/repo-2.git',
      },
    });
    expect(session.projectId).not.toBe(originalProject.id);
    expect(onUpdate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        session: expect.objectContaining({
          projectId: originalProject.id,
          groupKey: 'example.com/repo-1',
        }),
      })
    );
    expect(onUpdate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        session: expect.objectContaining({
          projectId: updatedProject.id,
          groupKey: 'example.com/repo-2',
          sessionInfo: expect.objectContaining({
            workspacePath: '/tmp/repo-2',
            gitRemote: 'https://example.com/repo-2.git',
          }),
        }),
      })
    );
  });

  test('buffers replayed messages, suppresses replay events, and emits deferred prompts after replay ends', () => {
    const onMessage = vi.fn();
    const onPrompt = vi.fn();
    const onUpdate = vi.fn();

    manager.subscribe('session:message', onMessage);
    manager.subscribe('session:prompt', onPrompt);
    manager.subscribe('session:update', onUpdate);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', { type: 'replay_start' });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'llm_response',
          timestamp: '2026-03-17T10:00:01.000Z',
          text: 'replayed',
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'Continue?' },
        },
      },
    });

    const replaySnapshot = manager.getSessionSnapshot();
    manager.handleWebSocketMessage('conn-1', { type: 'replay_end' });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 3,
      message: {
        type: 'structured',
        message: {
          type: 'llm_response',
          timestamp: '2026-03-17T10:00:03.000Z',
          text: 'live',
        },
      },
    });

    const finalSnapshot = manager.getSessionSnapshot();

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-1',
        message: expect.objectContaining({
          seq: 3,
          body: expect.objectContaining({
            type: 'structured',
            message: expect.objectContaining({ text: 'live' }),
          }),
        }),
      })
    );
    expect(onPrompt).toHaveBeenCalledTimes(1);
    expect(onPrompt).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      prompt: {
        requestId: 'req-1',
        promptType: 'confirm',
        promptConfig: { message: 'Continue?' },
        timeoutMs: undefined,
      },
    });
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdate).toHaveBeenNthCalledWith(2, {
      session: expect.objectContaining({
        connectionId: 'conn-1',
        isReplaying: false,
        messages: [
          expect.objectContaining({ seq: 1 }),
          expect.objectContaining({ seq: 2, rawType: 'prompt_request' }),
        ],
        activePrompts: [],
      }),
    });
    expect(replaySnapshot.sessions[0]).toMatchObject({
      isReplaying: true,
      activePrompts: [],
      messages: [
        expect.objectContaining({ seq: 1 }),
        expect.objectContaining({ seq: 2, rawType: 'prompt_request' }),
      ],
    });
    expect(finalSnapshot.sessions[0]).toMatchObject({
      isReplaying: false,
      activePrompts: [
        {
          requestId: 'req-1',
          promptType: 'confirm',
        },
      ],
      messages: [
        expect.objectContaining({ seq: 1 }),
        expect.objectContaining({ seq: 2 }),
        expect.objectContaining({ seq: 3 }),
      ],
    });
  });

  test('tracks prompt lifecycle and emits prompt-cleared when answered outside replay', () => {
    const onPrompt = vi.fn();
    const onPromptCleared = vi.fn();

    manager.subscribe('session:prompt', onPrompt);
    manager.subscribe('session:prompt-cleared', onPromptCleared);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-2',
          promptType: 'input',
          promptConfig: {
            message: 'Name',
            header: 'Prompt',
            question: 'Enter name',
            validationHint: 'Required',
          },
          timeoutMs: 1000,
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_answered',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-2',
          promptType: 'input',
          value: 'Alice',
          source: 'terminal',
        },
      },
    });

    const session = manager.getSessionSnapshot().sessions[0];

    expect(onPrompt).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      prompt: {
        requestId: 'req-2',
        promptType: 'input',
        promptConfig: {
          message: 'Name',
          header: 'Prompt',
          question: 'Enter name',
          validationHint: 'Required',
        },
        timeoutMs: 1000,
      },
    });
    expect(onPromptCleared).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      requestId: 'req-2',
    });
    expect(session.activePrompts).toEqual([]);
  });

  test('clears active prompt and emits prompt-cleared when prompt is cancelled', () => {
    const onPromptCleared = vi.fn();

    manager.subscribe('session:prompt-cleared', onPromptCleared);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-cancelled',
          promptType: 'confirm',
          promptConfig: { message: 'Continue?' },
          timeoutMs: 1000,
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_cancelled',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-cancelled',
        },
      },
    });

    const session = manager.getSessionSnapshot().sessions[0];

    expect(onPromptCleared).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      requestId: 'req-cancelled',
    });
    expect(session.activePrompts).toEqual([]);
  });

  test('creates and updates notification-only sessions', () => {
    const project = getOrCreateProject(db, 'repo-2', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-2.git',
    });
    const onNew = vi.fn();
    const onUpdate = vi.fn();
    const onMessage = vi.fn();

    manager.subscribe('session:new', onNew);
    manager.subscribe('session:update', onUpdate);
    manager.subscribe('session:message', onMessage);

    const first = manager.handleHttpNotification({
      message: 'First',
      workspacePath: '/tmp/ws',
      gitRemote: 'https://example.com/repo-2.git',
      terminal: { type: 'wezterm', pane_id: '4' },
    });
    vi.setSystemTime(new Date('2026-03-17T10:05:00.000Z'));
    const second = manager.handleHttpNotification({
      message: 'Second',
      workspacePath: '/tmp/ws',
      gitRemote: 'https://example.com/repo-2.git',
    });

    expect(first).toMatchObject({
      connectionId: 'notification:example.com/repo-2:wezterm:4',
      status: 'notification',
      projectId: project.id,
      disconnectedAt: '2026-03-17T10:00:00.000Z',
      sessionInfo: expect.objectContaining({
        command: 'notification',
        workspacePath: '/tmp/ws',
        terminalPaneId: '4',
        terminalType: 'wezterm',
      }),
    });
    expect(second.messages).toHaveLength(2);
    expect(second.messages[1]).toMatchObject({
      seq: 0,
      body: { type: 'text', text: 'Second' },
      rawType: 'log',
    });
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  test('caps active websocket session messages and limits snapshot history', () => {
    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: false,
    });

    for (let seq = 1; seq <= 5_100; seq += 1) {
      manager.handleWebSocketMessage('conn-1', {
        type: 'output',
        seq,
        message: {
          type: 'structured',
          message: {
            type: 'llm_response',
            timestamp: `2026-03-17T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
            text: `message-${seq}`,
          },
        },
      });
    }

    const snapshot = manager.getSessionSnapshot();
    const liveSession = snapshot.sessions.find((item) => item.connectionId === 'conn-1');

    expect(liveSession?.messages).toHaveLength(500);
    expect(liveSession?.messages[0]?.id).toBe('conn-1:4601');
    expect(liveSession?.messages.at(-1)?.id).toBe('conn-1:5100');

    const offline = manager.handleWebSocketDisconnect('conn-1');
    expect(offline?.messages).toHaveLength(500);
    expect(offline?.messages[0]?.rawType).toBe('session_history_pruned');
    expect(offline?.messages.at(-1)?.id).toBe('conn-1:5100');
  });

  test('notification-only sessions use monotonic ids even after message cap trimming', () => {
    for (let index = 0; index < 205; index += 1) {
      manager.handleHttpNotification({
        message: `notification-${index}`,
        workspacePath: '/tmp/notifications',
        gitRemote: 'https://example.com/notifications.git',
      });
    }

    const snapshot = manager.getSessionSnapshot();
    const session = snapshot.sessions.find((item) => item.connectionId.startsWith('notification:'));

    expect(session?.messages).toHaveLength(200);
    expect(new Set(session?.messages.map((message) => message.id)).size).toBe(200);
    expect(session?.messages[0]?.rawType).toBe('session_history_pruned');
    expect(session?.messages[1]?.id).toBe('notification:example.com/notifications:notif-6');
    expect(session?.messages.at(-1)?.id).toBe('notification:example.com/notifications:notif-204');
  });

  test('sessionGroupKey prefers normalized git remote and falls back to workspace path', () => {
    expect(sessionGroupKey('git', '/tmp/ws')).toBe('git');
    expect(sessionGroupKey(undefined, '/tmp/ws')).toBe('|/tmp/ws');
    expect(sessionGroupKey(null, null)).toBe('|');
  });

  test('normalizes equivalent git remotes for project id and group matching', () => {
    const project = getOrCreateProject(db, 'repo-3', {
      origin: 'created',
      remoteUrl: 'git@github.com:tim/notify.git',
      lastGitRoot: '/tmp/repo-3',
    });

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/repo-3',
      gitRemote: 'https://github.com/tim/notify.git',
    });

    const notificationSession = manager.handleHttpNotification({
      message: 'Build queued',
      workspacePath: '/tmp/repo-3',
      gitRemote: 'git@github.com:tim/notify.git',
    });

    expect(notificationSession.connectionId).toBe('notification:github.com/tim/notify');
    expect(notificationSession.status).toBe('notification');
    expect(manager.getSessionSnapshot().sessions).toHaveLength(2);

    const wsSession = manager
      .getSessionSnapshot()
      .sessions.find((s) => s.connectionId === 'conn-1');
    const notifSession = manager
      .getSessionSnapshot()
      .sessions.find((s) => s.connectionId === 'notification:github.com/tim/notify');
    expect(wsSession?.groupKey).toBe('github.com/tim/notify');
    expect(wsSession?.projectId).toBe(project.id);
    expect(notifSession?.groupKey).toBe('github.com/tim/notify');
    expect(notifSession?.projectId).toBe(project.id);
    expect(notifSession?.messages).toHaveLength(1);
  });

  test('dismissSession only removes offline or notification sessions', () => {
    const onDismiss = vi.fn();
    manager.subscribe('session:dismissed', onDismiss);

    manager.handleWebSocketConnect('active', vi.fn());
    manager.handleWebSocketConnect('offline', vi.fn());
    manager.handleWebSocketDisconnect('offline');
    manager.handleHttpNotification({
      message: 'Heads up',
      workspacePath: '/tmp/notify',
      gitRemote: null,
    });

    const activeDismissed = manager.dismissSession('active');
    const offlineDismissed = manager.dismissSession('offline');
    const notificationDismissed = manager.dismissSession('notification:|/tmp/notify');
    const missingDismissed = manager.dismissSession('missing');

    expect(activeDismissed).toBe(false);
    expect(offlineDismissed).toBe(true);
    expect(notificationDismissed).toBe(true);
    expect(missingDismissed).toBe(false);
    expect(onDismiss).toHaveBeenNthCalledWith(1, { connectionId: 'offline' });
    expect(onDismiss).toHaveBeenNthCalledWith(2, {
      connectionId: 'notification:|/tmp/notify',
    });
    expect(manager.getSessionSnapshot().sessions).toHaveLength(1);
    expect(manager.getSessionSnapshot().sessions[0].connectionId).toBe('active');
  });

  test('dismissInactiveSessions removes all offline and notification sessions', () => {
    const onDismiss = vi.fn();
    manager.subscribe('session:dismissed', onDismiss);

    manager.handleWebSocketConnect('active-1', vi.fn());
    manager.handleWebSocketConnect('active-2', vi.fn());
    manager.handleWebSocketConnect('offline-1', vi.fn());
    manager.handleWebSocketDisconnect('offline-1');
    manager.handleWebSocketConnect('offline-2', vi.fn());
    manager.handleWebSocketDisconnect('offline-2');
    manager.handleHttpNotification({
      message: 'Alert',
      workspacePath: '/tmp/n1',
      gitRemote: null,
    });

    expect(manager.getSessionSnapshot().sessions).toHaveLength(5);

    const dismissed = manager.dismissInactiveSessions();

    expect(dismissed).toBe(3);
    expect(onDismiss).toHaveBeenCalledTimes(3);
    expect(manager.getSessionSnapshot().sessions).toHaveLength(2);
    const remaining = manager
      .getSessionSnapshot()
      .sessions.map((s) => s.connectionId)
      .toSorted();
    expect(remaining).toEqual(['active-1', 'active-2']);
  });

  test('dismissInactiveSessions returns 0 when no inactive sessions exist', () => {
    manager.handleWebSocketConnect('active-1', vi.fn());

    const dismissed = manager.dismissInactiveSessions();

    expect(dismissed).toBe(0);
    expect(manager.getSessionSnapshot().sessions).toHaveLength(1);
  });

  test('dismissInactiveSessions returns 0 when no sessions exist', () => {
    const dismissed = manager.dismissInactiveSessions();
    expect(dismissed).toBe(0);
  });

  test('automatically expires review comment sessions after their retention window', () => {
    let nowMs = Date.parse('2026-03-17T10:00:00.000Z');
    const retentionManager = new SessionManager(db, {
      now: () => nowMs,
      autoPruneIntervalMs: 0,
    });

    retentionManager.handleWebSocketConnect('review-comment', vi.fn());
    retentionManager.handleWebSocketMessage('review-comment', {
      type: 'session_info',
      command: 'review-guide-comment',
      interactive: false,
    });
    retentionManager.handleWebSocketMessage('review-comment', {
      type: 'process_tree_snapshot',
      processes: [
        {
          processId: 'retained-root' as ProcessId,
          kind: 'tim',
          label: 'tim review-guide-comment',
          startedAt: '2026-03-17T10:00:00.000Z',
          state: 'running',
        },
      ],
    });
    retentionManager.handleWebSocketDisconnect('review-comment');

    expect(retentionManager.getSessionSnapshot().sessions).toEqual([
      expect.objectContaining({ connectionId: 'review-comment', processTree: [] }),
    ]);

    nowMs += 31 * 60 * 1000;
    const result = retentionManager.pruneSessions();

    expect(result.removed).toBe(1);
    expect(retentionManager.getSessionSnapshot().sessions).toEqual([]);
    retentionManager.stop();
  });

  test('evicts the oldest inactive session when the global count limit is exceeded', () => {
    const retentionManager = new SessionManager(db, {
      retention: {
        maxInactiveSessions: 1,
        maxInactiveBytes: 1024 * 1024,
      },
      autoPruneIntervalMs: 0,
    });

    retentionManager.handleWebSocketConnect('oldest', vi.fn());
    retentionManager.handleWebSocketDisconnect('oldest');
    vi.setSystemTime(new Date('2026-03-17T10:01:00.000Z'));
    retentionManager.handleWebSocketConnect('newest', vi.fn());
    retentionManager.handleWebSocketDisconnect('newest');

    expect(
      retentionManager.getSessionSnapshot().sessions.map((session) => session.connectionId)
    ).toEqual(['newest']);
    retentionManager.stop();
  });

  test('enforces the global inactive byte limit without removing active sessions', () => {
    const retentionManager = new SessionManager(db, {
      retention: {
        maxInactiveSessions: 10,
        maxInactiveBytes: 1,
      },
      autoPruneIntervalMs: 0,
    });

    retentionManager.handleWebSocketConnect('active', vi.fn());
    retentionManager.handleWebSocketConnect('offline', vi.fn());
    retentionManager.handleWebSocketMessage('offline', {
      type: 'output',
      seq: 1,
      message: { type: 'log', args: ['retained output'] },
    });
    retentionManager.handleWebSocketDisconnect('offline');

    expect(
      retentionManager.getSessionSnapshot().sessions.map((session) => session.connectionId)
    ).toEqual(['active']);
    retentionManager.stop();
  });

  test('sendPromptResponse validates active prompt and delegates to the registered sender', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);

    // Set up an active prompt via a prompt_request message
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws',
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:00.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'Continue?' },
        },
      },
    });

    // Wrong requestId should fail
    const wrongId = manager.sendPromptResponse('conn-1', 'wrong-id', true);
    expect(wrongId).toBe('no_prompt');

    // Correct requestId should succeed and clear the prompt
    const sentPrompt = manager.sendPromptResponse('conn-1', 'req-1', { approved: true });
    expect(sentPrompt).toBe('sent');
    expect(manager.getSessionSnapshot().sessions[0].activePrompts).toEqual([]);

    // Sending again after prompt cleared should fail
    const afterClear = manager.sendPromptResponse('conn-1', 'req-1', true);
    expect(afterClear).toBe('no_prompt');

    // Missing session should fail
    const missingPrompt = manager.sendPromptResponse('missing', 'req-2', false);
    expect(missingPrompt).toBe('no_session');

    expect(sender).toHaveBeenCalledWith({
      type: 'prompt_response',
      requestId: 'req-1',
      value: { approved: true },
    });
  });

  test('keeps replayed prompts out of snapshots and rejects prompt responses before replay ends', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws',
    });
    manager.handleWebSocketMessage('conn-1', { type: 'replay_start' });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:00.000Z',
          requestId: 'req-replay',
          promptType: 'confirm',
          promptConfig: { message: 'Continue?' },
        },
      },
    });

    const replaySnapshot = manager.getSessionSnapshot();
    const earlyResponse = manager.sendPromptResponse('conn-1', 'req-replay', true);

    manager.handleWebSocketMessage('conn-1', { type: 'replay_end' });
    const finalSnapshot = manager.getSessionSnapshot();

    expect(replaySnapshot.sessions[0]).toMatchObject({
      isReplaying: true,
      activePrompts: [],
    });
    expect(earlyResponse).toBe('no_prompt');
    // Sender should only have received the initial subscriber status on connect,
    // NOT a prompt_response during replay
    expect(sender).toHaveBeenCalledTimes(1);
    expect(sender).toHaveBeenCalledWith({
      type: 'notification_subscribers_changed',
      hasSubscribers: false,
    });
    expect(finalSnapshot.sessions[0]).toMatchObject({
      isReplaying: false,
      activePrompts: [
        {
          requestId: 'req-replay',
          promptType: 'confirm',
        },
      ],
    });
  });

  test('multiple concurrent prompts accumulate in the activePrompts array', () => {
    const onPrompt = vi.fn();
    manager.subscribe('session:prompt', onPrompt);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-a',
          promptType: 'confirm',
          promptConfig: { message: 'First?' },
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-b',
          promptType: 'input',
          promptConfig: { message: 'Second?' },
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 3,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:03.000Z',
          requestId: 'req-c',
          promptType: 'confirm',
          promptConfig: { message: 'Third?' },
        },
      },
    });

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.activePrompts).toHaveLength(3);
    expect(session.activePrompts.map((p) => p.requestId)).toEqual(['req-a', 'req-b', 'req-c']);
    expect(onPrompt).toHaveBeenCalledTimes(3);
  });

  test('answering one prompt removes only that prompt, others remain', () => {
    const onPromptCleared = vi.fn();
    manager.subscribe('session:prompt-cleared', onPromptCleared);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    // Create two prompts
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'First?' },
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-2',
          promptType: 'input',
          promptConfig: { message: 'Second?' },
        },
      },
    });

    // Answer just the first prompt
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 3,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_answered',
          timestamp: '2026-03-17T10:00:03.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          value: true,
          source: 'terminal',
        },
      },
    });

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.activePrompts).toHaveLength(1);
    expect(session.activePrompts[0].requestId).toBe('req-2');
    expect(onPromptCleared).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      requestId: 'req-1',
    });
  });

  test('cancelling one prompt removes only that prompt, others remain', () => {
    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'First?' },
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-2',
          promptType: 'confirm',
          promptConfig: { message: 'Second?' },
        },
      },
    });

    // Cancel only the first
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 3,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_cancelled',
          timestamp: '2026-03-17T10:00:03.000Z',
          requestId: 'req-1',
        },
      },
    });

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.activePrompts).toHaveLength(1);
    expect(session.activePrompts[0].requestId).toBe('req-2');
  });

  test('sendPromptResponse finds correct prompt by requestId regardless of position', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws',
    });

    // Create three prompts
    for (const id of ['req-1', 'req-2', 'req-3']) {
      manager.handleWebSocketMessage('conn-1', {
        type: 'output',
        seq: parseInt(id.slice(-1)),
        message: {
          type: 'structured',
          message: {
            type: 'prompt_request',
            timestamp: '2026-03-17T10:00:00.000Z',
            requestId: id,
            promptType: 'confirm',
            promptConfig: { message: `Prompt ${id}?` },
          },
        },
      });
    }

    // Answer the middle one
    const result = manager.sendPromptResponse('conn-1', 'req-2', true);
    expect(result).toBe('sent');

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.activePrompts).toHaveLength(2);
    expect(session.activePrompts.map((p) => p.requestId)).toEqual(['req-1', 'req-3']);
  });

  test('disconnect silently clears all active prompts without individual cleared events', () => {
    const onPromptCleared = vi.fn();
    manager.subscribe('session:prompt-cleared', onPromptCleared);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'First?' },
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-2',
          promptType: 'confirm',
          promptConfig: { message: 'Second?' },
        },
      },
    });

    onPromptCleared.mockClear();
    manager.handleWebSocketDisconnect('conn-1');

    // No individual prompt-cleared events on disconnect
    expect(onPromptCleared).not.toHaveBeenCalled();

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.activePrompts).toEqual([]);
  });

  test('replay defers multiple prompts and emits all on replay_end', () => {
    const onPrompt = vi.fn();
    manager.subscribe('session:prompt', onPrompt);

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', { type: 'replay_start' });

    // Two prompts during replay
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:01.000Z',
          requestId: 'req-a',
          promptType: 'confirm',
          promptConfig: { message: 'First?' },
        },
      },
    });
    manager.handleWebSocketMessage('conn-1', {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:02.000Z',
          requestId: 'req-b',
          promptType: 'input',
          promptConfig: { message: 'Second?' },
        },
      },
    });

    // During replay, no prompts emitted and activePrompts is empty in snapshot
    expect(onPrompt).not.toHaveBeenCalled();
    expect(manager.getSessionSnapshot().sessions[0].activePrompts).toEqual([]);

    manager.handleWebSocketMessage('conn-1', { type: 'replay_end' });

    // After replay ends, both prompts emitted and present in activePrompts
    expect(onPrompt).toHaveBeenCalledTimes(2);
    expect(onPrompt).toHaveBeenNthCalledWith(1, {
      connectionId: 'conn-1',
      prompt: expect.objectContaining({ requestId: 'req-a' }),
    });
    expect(onPrompt).toHaveBeenNthCalledWith(2, {
      connectionId: 'conn-1',
      prompt: expect.objectContaining({ requestId: 'req-b' }),
    });

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.activePrompts).toHaveLength(2);
    expect(session.activePrompts.map((p) => p.requestId)).toEqual(['req-a', 'req-b']);
  });

  test('sendUserInput delegates to the registered sender', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);

    const sentInput = manager.sendUserInput('conn-1', 'continue');
    const missingInput = manager.sendUserInput('missing', 'nope');

    expect(sentInput).toBe(true);
    expect(missingInput).toBe(false);
    expect(sender).toHaveBeenCalledWith({
      type: 'user_input',
      content: 'continue',
    });
  });

  test('endSession delegates to the registered sender', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);

    const ended = manager.endSession('conn-1');
    const missing = manager.endSession('missing');

    expect(ended).toBe(true);
    expect(missing).toBe(false);
    expect(sender).toHaveBeenCalledWith({
      type: 'end_session',
    });
  });

  test('forceEndSession delegates to the registered sender', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);

    const ended = manager.forceEndSession('conn-1');
    const missing = manager.forceEndSession('missing');

    expect(ended).toBe(true);
    expect(missing).toBe(false);
    expect(sender).toHaveBeenCalledWith({
      type: 'force_end_session',
    });
  });

  test('renameSession sets the title locally, sends it to the agent, and emits an update', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);
    const onUpdate = vi.fn();
    manager.subscribe('session:update', onUpdate);

    expect(manager.renameSession('conn-1', '  My chat  ')).toBe(true);
    expect(manager.renameSession('missing', 'nope')).toBe(false);

    expect(sender).toHaveBeenCalledWith({ type: 'set_session_title', title: 'My chat' });
    expect(manager.getSessionSnapshot().sessions[0]?.sessionInfo.customTitle).toBe('My chat');
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate.mock.calls[0]?.[0].session.sessionInfo.customTitle).toBe('My chat');

    manager.renameSession('conn-1', '   ');
    expect(sender).toHaveBeenLastCalledWith({ type: 'set_session_title', title: null });
    expect(manager.getSessionSnapshot().sessions[0]?.sessionInfo.customTitle).toBeUndefined();
  });

  test('renameSession works for offline sessions without a sender', () => {
    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketDisconnect('conn-1');

    expect(manager.renameSession('conn-1', 'Old chat')).toBe(true);
    expect(manager.getSessionSnapshot().sessions[0]?.sessionInfo.customTitle).toBe('Old chat');
  });

  test('session_info messages carry the custom title reported by the agent', () => {
    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'chat',
      customTitle: 'Reported title',
    });

    expect(manager.getSessionSnapshot().sessions[0]?.sessionInfo.customTitle).toBe(
      'Reported title'
    );
  });

  test('broadcasts notification subscriber changes to connected agents', () => {
    const senderA = vi.fn<(message: HeadlessServerMessage) => void>();
    const senderB = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', senderA);
    manager.handleWebSocketConnect('conn-2', senderB);

    // Both agents receive initial false on connect
    expect(senderA).toHaveBeenNthCalledWith(1, {
      type: 'notification_subscribers_changed',
      hasSubscribers: false,
    });
    expect(senderB).toHaveBeenNthCalledWith(1, {
      type: 'notification_subscribers_changed',
      hasSubscribers: false,
    });

    manager.registerSSESubscriber();
    manager.registerSSESubscriber();
    manager.unregisterSSESubscriber();
    manager.unregisterSSESubscriber();

    // 0→1 transition broadcasts true
    expect(senderA).toHaveBeenNthCalledWith(2, {
      type: 'notification_subscribers_changed',
      hasSubscribers: true,
    });
    expect(senderB).toHaveBeenNthCalledWith(2, {
      type: 'notification_subscribers_changed',
      hasSubscribers: true,
    });
    // 1→0 transition broadcasts false
    expect(senderA).toHaveBeenNthCalledWith(3, {
      type: 'notification_subscribers_changed',
      hasSubscribers: false,
    });
    expect(senderB).toHaveBeenNthCalledWith(3, {
      type: 'notification_subscribers_changed',
      hasSubscribers: false,
    });
    expect(senderA).toHaveBeenCalledTimes(3);
    expect(senderB).toHaveBeenCalledTimes(3);
  });

  test('sends current notification subscriber status to newly connected agents', () => {
    manager.registerSSESubscriber();

    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);

    expect(sender).toHaveBeenCalledWith({
      type: 'notification_subscribers_changed',
      hasSubscribers: true,
    });
  });

  test('sends false subscriber status on reconnect after subscribers dropped', () => {
    // Agent connects while SSE subscriber exists
    manager.registerSSESubscriber();
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', sender);

    expect(sender).toHaveBeenCalledWith({
      type: 'notification_subscribers_changed',
      hasSubscribers: true,
    });

    // Discovery disconnects, SSE subscriber drops
    manager.handleWebSocketDisconnect('conn-1');
    manager.unregisterSSESubscriber();

    // Agent reconnects - should receive false, not be left with stale true
    const newSender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-1', newSender);

    expect(newSender).toHaveBeenCalledWith({
      type: 'notification_subscribers_changed',
      hasSubscribers: false,
    });
  });

  test('getSessionSnapshot returns sessions sorted by connection time and cloned from internal state', () => {
    manager.handleWebSocketConnect('conn-1', vi.fn());
    vi.setSystemTime(new Date('2026-03-17T10:00:02.000Z'));
    manager.handleWebSocketConnect('conn-2', vi.fn());

    const snapshot = manager.getSessionSnapshot();
    snapshot.sessions[0].sessionInfo.command = 'mutated';
    snapshot.sessions[1].messages.push({
      id: 'fake',
      seq: 999,
      timestamp: '2026-03-17T10:00:03.000Z',
      category: 'log',
      bodyType: 'text',
      body: { type: 'text', text: 'fake' },
      rawType: 'log',
    });

    const freshSnapshot = manager.getSessionSnapshot();

    expect(snapshot.sessions.map((session) => session.connectionId)).toEqual(['conn-1', 'conn-2']);
    expect(freshSnapshot.sessions[0].sessionInfo.command).toBe('unknown');
    expect(freshSnapshot.sessions[1].messages).toHaveLength(0);
  });

  test('uses the stored session start time when a discovered session connects', () => {
    manager.handleWebSocketConnect('discovered-session', vi.fn(), '2026-03-17T09:30:00.000Z');

    expect(manager.getSessionSnapshot().sessions[0]?.connectedAt).toBe('2026-03-17T09:30:00.000Z');
  });

  test('keeps sessionsByPlanUuid in sync when sessions move between plans and are dismissed', () => {
    const indexedSessions = manager as unknown as {
      sessionsByPlanUuid: Map<
        string,
        Array<{
          connectionId: string;
          status: string;
          sessionInfo: { planUuid?: string | null };
        }>
      >;
    };

    manager.handleWebSocketConnect('conn-1', vi.fn());
    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 42,
      planUuid: 'plan-42',
      workspacePath: '/tmp/ws-1',
    });

    expect(
      indexedSessions.sessionsByPlanUuid.get('plan-42')?.map((session) => session.connectionId)
    ).toEqual(['conn-1']);

    manager.handleWebSocketMessage('conn-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 43,
      planUuid: 'plan-43',
      workspacePath: '/tmp/ws-2',
    });

    expect(indexedSessions.sessionsByPlanUuid.get('plan-42')).toBeUndefined();
    expect(
      indexedSessions.sessionsByPlanUuid.get('plan-43')?.map((session) => session.connectionId)
    ).toEqual(['conn-1']);

    manager.handleWebSocketDisconnect('conn-1');
    expect(indexedSessions.sessionsByPlanUuid.get('plan-43')?.[0].status).toBe('offline');

    const dismissed = manager.dismissSession('conn-1');
    expect(dismissed).toBe(true);
    expect(indexedSessions.sessionsByPlanUuid.get('plan-43')).toBeUndefined();
  });

  test('keeps sessionsByPrUrl in sync when sessions move between PRs and are dismissed', () => {
    const indexedSessions = manager as unknown as {
      sessionsByPrUrl: Map<
        string,
        Array<{
          connectionId: string;
          status: string;
          sessionInfo: { linkedPrUrl?: string | null };
        }>
      >;
    };

    manager.handleWebSocketConnect('conn-pr-1', vi.fn());
    manager.handleWebSocketMessage('conn-pr-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: 'https://github.com/owner/repo/pull/10',
      workspacePath: '/tmp/ws-pr-1',
    });

    expect(
      indexedSessions.sessionsByPrUrl
        .get('https://github.com/owner/repo/pull/10')
        ?.map((s) => s.connectionId)
    ).toEqual(['conn-pr-1']);

    // Moving to a different PR URL removes from old index and adds to new
    manager.handleWebSocketMessage('conn-pr-1', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: 'https://github.com/owner/repo/pull/11',
      workspacePath: '/tmp/ws-pr-2',
    });

    expect(
      indexedSessions.sessionsByPrUrl.get('https://github.com/owner/repo/pull/10')
    ).toBeUndefined();
    expect(
      indexedSessions.sessionsByPrUrl
        .get('https://github.com/owner/repo/pull/11')
        ?.map((s) => s.connectionId)
    ).toEqual(['conn-pr-1']);

    // Disconnect keeps session in index but marks it offline
    manager.handleWebSocketDisconnect('conn-pr-1');
    expect(
      indexedSessions.sessionsByPrUrl.get('https://github.com/owner/repo/pull/11')?.[0]?.status
    ).toBe('offline');

    // Dismissal removes from index entirely
    manager.dismissSession('conn-pr-1');
    expect(
      indexedSessions.sessionsByPrUrl.get('https://github.com/owner/repo/pull/11')
    ).toBeUndefined();
  });

  test('hasActiveSessionForPr returns only matching active sessions', () => {
    const prUrl1 = 'https://github.com/owner/repo/pull/20';
    const prUrl2 = 'https://github.com/owner/repo/pull/21';

    manager.handleWebSocketConnect('pr-fix-active', () => {});
    manager.handleWebSocketMessage('pr-fix-active', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: prUrl1,
      workspacePath: '/tmp/ws-pr-fix',
    });

    manager.handleWebSocketConnect('pr-fix-offline', () => {});
    manager.handleWebSocketMessage('pr-fix-offline', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: prUrl1,
      workspacePath: '/tmp/ws-pr-fix-offline',
    });
    manager.handleWebSocketDisconnect('pr-fix-offline');

    manager.handleWebSocketConnect('pr-fix-other', () => {});
    manager.handleWebSocketMessage('pr-fix-other', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: prUrl2,
      workspacePath: '/tmp/ws-pr-fix-other',
    });

    // Active session for pr1 found
    expect(manager.hasActiveSessionForPr(prUrl1)).toEqual({
      active: true,
      connectionId: 'pr-fix-active',
    });
    // Command filter: matching command found
    expect(manager.hasActiveSessionForPr(prUrl1, 'agent')).toEqual({
      active: true,
      connectionId: 'pr-fix-active',
    });
    // Command filter: non-matching command
    expect(manager.hasActiveSessionForPr(prUrl1, 'generate')).toEqual({ active: false });
    // Array of commands
    expect(manager.hasActiveSessionForPr(prUrl1, ['agent', 'generate'])).toEqual({
      active: true,
      connectionId: 'pr-fix-active',
    });
    // Unknown PR URL
    expect(manager.hasActiveSessionForPr('https://github.com/owner/repo/pull/99')).toEqual({
      active: false,
    });
    // Other PR has its own session
    expect(manager.hasActiveSessionForPr(prUrl2)).toEqual({
      active: true,
      connectionId: 'pr-fix-other',
    });
  });

  test('hasActiveSessionForPr finds an active CI fix session', () => {
    const prUrl = 'https://github.com/owner/repo/pull/22';

    manager.handleWebSocketConnect('ci-fix-active', () => {});
    manager.handleWebSocketMessage('ci-fix-active', {
      type: 'session_info',
      command: 'ci-fix',
      interactive: false,
      linkedPrUrl: prUrl,
      workspacePath: '/tmp/ws-ci-fix',
    });

    expect(manager.hasActiveSessionForPr(prUrl)).toEqual({
      active: true,
      connectionId: 'ci-fix-active',
    });
    expect(manager.hasActiveSessionForPr(prUrl, 'ci-fix')).toEqual({
      active: true,
      connectionId: 'ci-fix-active',
    });
  });

  test('hasActiveSessionForPlan returns only matching active sessions', () => {
    manager.handleWebSocketConnect('generate-active', () => {});
    manager.handleWebSocketMessage('generate-active', {
      type: 'session_info',
      command: 'generate',
      interactive: true,
      planId: 42,
      planUuid: 'plan-42',
      workspacePath: '/tmp/ws-generate',
    });

    manager.handleWebSocketConnect('generate-offline', () => {});
    manager.handleWebSocketMessage('generate-offline', {
      type: 'session_info',
      command: 'generate',
      interactive: true,
      planId: 42,
      planUuid: 'plan-42',
      workspacePath: '/tmp/ws-offline',
    });
    manager.handleWebSocketDisconnect('generate-offline');

    manager.handleWebSocketConnect('agent-active', () => {});
    manager.handleWebSocketMessage('agent-active', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 42,
      planUuid: 'plan-42',
      workspacePath: '/tmp/ws-agent',
    });

    manager.handleWebSocketConnect('other-plan', () => {});
    manager.handleWebSocketMessage('other-plan', {
      type: 'session_info',
      command: 'generate',
      interactive: true,
      planId: 99,
      planUuid: 'plan-99',
      workspacePath: '/tmp/ws-other',
    });

    expect(manager.hasActiveSessionForPlan('plan-42', 'generate')).toEqual({
      active: true,
      connectionId: 'generate-active',
    });
    expect(manager.hasActiveSessionForPlan('plan-42', 'agent')).toEqual({
      active: true,
      connectionId: 'agent-active',
    });
    expect(manager.hasActiveSessionForPlan('plan-43', 'generate')).toEqual({ active: false });

    // Array of commands matches any session with a matching command
    expect(manager.hasActiveSessionForPlan('plan-42', ['generate', 'agent'])).toEqual({
      active: true,
      connectionId: 'generate-active',
    });
    expect(manager.hasActiveSessionForPlan('plan-42', ['chat'])).toEqual({ active: false });

    // Undefined command matches any active session on the plan
    expect(manager.hasActiveSessionForPlan('plan-42')).toEqual({
      active: true,
      connectionId: 'generate-active',
    });
  });

  // PTY threading tests (Tasks 1 and 2 from plan 381)
  function createPtySession(connectionId: string): void {
    manager.handleWebSocketConnect(connectionId, vi.fn());
    manager.handleWebSocketMessage(connectionId, {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: `/tmp/${connectionId}`,
    });
  }

  function sendPtyOutput(connectionId: string, data: string): void {
    manager.handleWebSocketMessage(connectionId, {
      type: 'pty_output',
      data,
    });
  }

  function base64Frame(byteLength: number, fill: number): string {
    return Buffer.alloc(byteLength, fill).toString('base64');
  }

  test('session_info with pty:true sets session.pty to true; non-pty session_info leaves pty false', () => {
    manager.handleWebSocketConnect('conn-pty', vi.fn());
    manager.handleWebSocketMessage('conn-pty', {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: '/tmp/ws-pty',
    });

    const ptySession = manager.getSessionSnapshot().sessions[0];
    expect(ptySession.pty).toBe(true);

    manager.handleWebSocketConnect('conn-plain', vi.fn());
    manager.handleWebSocketMessage('conn-plain', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws-plain',
    });

    const plainSession = manager
      .getSessionSnapshot()
      .sessions.find((s) => s.connectionId === 'conn-plain');
    expect(plainSession?.pty).toBe(false);
  });

  test('pty_output for a PTY session is delivered to a registered subscriber and NOT added to session.messages', () => {
    const subscriber = vi.fn<(data: string) => void>();

    manager.handleWebSocketConnect('conn-pty', vi.fn());
    manager.handleWebSocketMessage('conn-pty', {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: '/tmp/ws-pty',
    });

    manager.registerPtySubscriber('conn-pty', subscriber);

    // 'dGVzdA==' is base64 for "test"
    manager.handleWebSocketMessage('conn-pty', {
      type: 'pty_output',
      data: 'dGVzdA==',
    });

    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(subscriber).toHaveBeenCalledWith('dGVzdA==');

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.messages).toHaveLength(0);
  });

  test('pty_output for a non-PTY session is ignored by PTY routing', () => {
    const subscriber = vi.fn<(data: string) => void>();

    manager.handleWebSocketConnect('conn-plain', vi.fn());
    manager.handleWebSocketMessage('conn-plain', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws-plain',
    });

    manager.registerPtySubscriber('conn-plain', subscriber);

    manager.handleWebSocketMessage('conn-plain', {
      type: 'pty_output',
      data: 'dGVzdA==',
    });

    expect(subscriber).not.toHaveBeenCalled();
  });

  test('multiple subscribers for the same connectionId all receive pty_output broadcast', () => {
    const subscriber1 = vi.fn<(data: string) => void>();
    const subscriber2 = vi.fn<(data: string) => void>();
    const subscriber3 = vi.fn<(data: string) => void>();

    manager.handleWebSocketConnect('conn-pty', vi.fn());
    manager.handleWebSocketMessage('conn-pty', {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: '/tmp/ws-pty',
    });

    manager.registerPtySubscriber('conn-pty', subscriber1);
    manager.registerPtySubscriber('conn-pty', subscriber2);
    manager.registerPtySubscriber('conn-pty', subscriber3);

    manager.handleWebSocketMessage('conn-pty', {
      type: 'pty_output',
      data: 'AAAA',
    });

    expect(subscriber1).toHaveBeenCalledTimes(1);
    expect(subscriber1).toHaveBeenCalledWith('AAAA');
    expect(subscriber2).toHaveBeenCalledTimes(1);
    expect(subscriber2).toHaveBeenCalledWith('AAAA');
    expect(subscriber3).toHaveBeenCalledTimes(1);
    expect(subscriber3).toHaveBeenCalledWith('AAAA');

    // Messages are still not added to session.messages
    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.messages).toHaveLength(0);
  });

  test('unsubscribe function from registerPtySubscriber stops delivery to that subscriber', () => {
    const subscriber1 = vi.fn<(data: string) => void>();
    const subscriber2 = vi.fn<(data: string) => void>();

    manager.handleWebSocketConnect('conn-pty', vi.fn());
    manager.handleWebSocketMessage('conn-pty', {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: '/tmp/ws-pty',
    });

    const unsubscribe1 = manager.registerPtySubscriber('conn-pty', subscriber1);
    manager.registerPtySubscriber('conn-pty', subscriber2);

    // Both receive initial output
    manager.handleWebSocketMessage('conn-pty', {
      type: 'pty_output',
      data: 'dGVzdA==',
    });

    expect(subscriber1).toHaveBeenCalledTimes(1);
    expect(subscriber2).toHaveBeenCalledTimes(1);

    // Unsubscribe subscriber1
    unsubscribe1();

    // Only subscriber2 receives subsequent output
    manager.handleWebSocketMessage('conn-pty', {
      type: 'pty_output',
      data: 'AAAA',
    });

    expect(subscriber1).toHaveBeenCalledTimes(1);
    expect(subscriber2).toHaveBeenCalledTimes(2);
    expect(subscriber2).toHaveBeenNthCalledWith(2, 'AAAA');
  });

  test('sendPtyInput sends pty_input message to registered sender and returns false when no sender', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-pty', sender);

    const sent = manager.sendPtyInput('conn-pty', 'dGVzdA==');
    const missing = manager.sendPtyInput('no-such-connection', 'dGVzdA==');

    expect(sent).toBe(true);
    expect(missing).toBe(false);
    expect(sender).toHaveBeenCalledWith({
      type: 'pty_input',
      data: 'dGVzdA==',
    });
    // sender also receives notification_subscribers_changed on connect; filter to pty_input only
    const ptyInputCalls = sender.mock.calls.filter(([msg]) => msg.type === 'pty_input');
    expect(ptyInputCalls).toHaveLength(1);
    expect(ptyInputCalls[0][0]).toEqual({ type: 'pty_input', data: 'dGVzdA==' });
  });

  test('sendPtyResize sends pty_resize message to registered sender and returns false when no sender', () => {
    const sender = vi.fn<(message: HeadlessServerMessage) => void>();
    manager.handleWebSocketConnect('conn-pty', sender);

    const sent = manager.sendPtyResize('conn-pty', 120, 40);
    const missing = manager.sendPtyResize('no-such-connection', 80, 24);

    expect(sent).toBe(true);
    expect(missing).toBe(false);

    const ptyResizeCalls = sender.mock.calls.filter(([msg]) => msg.type === 'pty_resize');
    expect(ptyResizeCalls).toHaveLength(1);
    expect(ptyResizeCalls[0][0]).toEqual({ type: 'pty_resize', cols: 120, rows: 40 });
  });

  test('sendPtyInput and sendPtyResize both return false when connection has no registered sender', () => {
    expect(manager.sendPtyInput('ghost', 'AAAA')).toBe(false);
    expect(manager.sendPtyResize('ghost', 80, 24)).toBe(false);
  });

  test('pty_output messages from multiple connections are routed to their respective subscribers only', () => {
    const subscriberA = vi.fn<(data: string) => void>();
    const subscriberB = vi.fn<(data: string) => void>();

    manager.handleWebSocketConnect('conn-a', vi.fn());
    manager.handleWebSocketMessage('conn-a', {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: '/tmp/ws-a',
    });

    manager.handleWebSocketConnect('conn-b', vi.fn());
    manager.handleWebSocketMessage('conn-b', {
      type: 'session_info',
      command: 'shell',
      interactive: true,
      pty: true,
      workspacePath: '/tmp/ws-b',
    });

    manager.registerPtySubscriber('conn-a', subscriberA);
    manager.registerPtySubscriber('conn-b', subscriberB);

    manager.handleWebSocketMessage('conn-a', {
      type: 'pty_output',
      data: 'dGVzdA==',
    });

    expect(subscriberA).toHaveBeenCalledTimes(1);
    expect(subscriberB).not.toHaveBeenCalled();

    manager.handleWebSocketMessage('conn-b', {
      type: 'pty_output',
      data: 'AAAA',
    });

    expect(subscriberA).toHaveBeenCalledTimes(1);
    expect(subscriberB).toHaveBeenCalledTimes(1);
  });

  test('late-joining PTY subscriber receives cached backlog in order and then live output reaches all viewers', () => {
    const receivedA: string[] = [];
    const receivedB: string[] = [];
    const frame1 = Buffer.from('first frame').toString('base64');
    const frame2 = Buffer.from('second frame').toString('base64');
    const frame3 = Buffer.from('third frame').toString('base64');
    const liveFrame = Buffer.from('live frame').toString('base64');

    createPtySession('conn-pty');
    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      receivedA.push(data);
    });

    sendPtyOutput('conn-pty', frame1);
    sendPtyOutput('conn-pty', frame2);
    sendPtyOutput('conn-pty', frame3);

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      receivedB.push(data);
    });

    expect(receivedA).toEqual([frame1, frame2, frame3]);
    expect(receivedB).toEqual([frame1, frame2, frame3]);

    sendPtyOutput('conn-pty', liveFrame);

    expect(receivedA).toEqual([frame1, frame2, frame3, liveFrame]);
    expect(receivedB).toEqual([frame1, frame2, frame3, liveFrame]);

    const session = manager.getSessionSnapshot().sessions[0];
    expect(session.messages).toHaveLength(0);
  });

  test('PTY output cache survives subscriber churn and replays to a reconnecting viewer', () => {
    const firstViewer: string[] = [];
    const reconnectingViewer: string[] = [];
    const frame1 = Buffer.from('prompt').toString('base64');
    const frame2 = Buffer.from('screen').toString('base64');

    createPtySession('conn-pty');
    const unsubscribe = manager.registerPtySubscriber('conn-pty', (data: string): void => {
      firstViewer.push(data);
    });

    sendPtyOutput('conn-pty', frame1);
    sendPtyOutput('conn-pty', frame2);
    unsubscribe();

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      reconnectingViewer.push(data);
    });

    expect(firstViewer).toEqual([frame1, frame2]);
    expect(reconnectingViewer).toEqual([frame1, frame2]);
  });

  test('PTY backlog replay is delivered before subsequent live frames for a fresh subscriber', () => {
    const received: string[] = [];
    const backlogFrame = Buffer.from('backlog').toString('base64');
    const liveFrame = Buffer.from('live').toString('base64');

    createPtySession('conn-pty');
    sendPtyOutput('conn-pty', backlogFrame);

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      received.push(data);
    });
    sendPtyOutput('conn-pty', liveFrame);

    expect(received).toEqual([backlogFrame, liveFrame]);
  });

  test('PTY output cache evicts oldest frames when decoded byte size exceeds the cap', () => {
    const received: string[] = [];
    const frame1 = base64Frame(128 * 1024, 1);
    const frame2 = base64Frame(128 * 1024, 2);
    const frame3 = base64Frame(128 * 1024, 3);

    createPtySession('conn-pty');
    sendPtyOutput('conn-pty', frame1);
    sendPtyOutput('conn-pty', frame2);
    sendPtyOutput('conn-pty', frame3);

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      received.push(data);
    });

    expect(received).toEqual([frame2, frame3]);
    expect(received).not.toContain(frame1);
  });

  test('PTY output cache is bounded by frame count so a flood of empty frames cannot grow unbounded', () => {
    const received: string[] = [];
    const emptyFrame = ''; // valid base64 payload that decodes to 0 bytes

    createPtySession('conn-pty');
    // Push far more empty frames than the frame-count cap; byteCount stays 0 the
    // whole time, so only the frame-count bound can prevent unbounded growth.
    for (let i = 0; i < 5000; i++) {
      sendPtyOutput('conn-pty', emptyFrame);
    }

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      received.push(data);
    });

    // Replayed backlog must be bounded (well under the number of frames pushed).
    expect(received.length).toBeLessThanOrEqual(4096);
    expect(received.length).toBeGreaterThan(0);
    expect(received.every((frame) => frame === emptyFrame)).toBe(true);
  });

  test('PTY output cache retains a single frame larger than the byte cap so replay is not blank', () => {
    const received: string[] = [];
    // A single frame whose decoded size exceeds the 256KB byte cap.
    const hugeFrame = base64Frame(512 * 1024, 7);

    createPtySession('conn-pty');
    sendPtyOutput('conn-pty', hugeFrame);

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      received.push(data);
    });

    // The most-recent frame must survive eviction so a late joiner sees content.
    expect(received).toEqual([hugeFrame]);
  });

  test('dismissSession clears PTY output cache for removed sessions', () => {
    const beforeDismiss: string[] = [];
    const afterDismiss: string[] = [];
    const frame = Buffer.from('cached before dismiss').toString('base64');

    createPtySession('conn-pty');
    sendPtyOutput('conn-pty', frame);

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      beforeDismiss.push(data);
    });
    expect(beforeDismiss).toEqual([frame]);

    manager.handleWebSocketDisconnect('conn-pty');
    expect(manager.dismissSession('conn-pty')).toBe(true);

    manager.registerPtySubscriber('conn-pty', (data: string): void => {
      afterDismiss.push(data);
    });

    expect(afterDismiss).toEqual([]);
  });
});
