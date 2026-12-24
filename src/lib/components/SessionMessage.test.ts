import { render } from 'svelte/server';
import { describe, expect, test } from 'vitest';

import type { DisplayMessage, StructuredMessagePayload } from '#lib/types/session.js';

import SessionMessage from './SessionMessage.svelte';

function createMessage(
  overrides: Partial<DisplayMessage> & Pick<DisplayMessage, 'bodyType' | 'body'>
): DisplayMessage {
  return {
    id: 'msg-1',
    seq: 1,
    timestamp: '2026-03-17T10:00:00.000Z',
    category: 'log',
    rawType: 'llm_response',
    ...overrides,
  } as DisplayMessage;
}

function createStructuredMessage(
  structuredMessage: StructuredMessagePayload,
  overrides?: Partial<DisplayMessage>
): DisplayMessage {
  return createMessage({
    category: 'structured',
    bodyType: 'structured',
    rawType: structuredMessage.type,
    body: { type: 'structured', message: structuredMessage },
    ...overrides,
  });
}

describe('SessionMessage', () => {
  test('renders the source agent name', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage(
          { type: 'llm_response', text: 'Response' },
          { agentName: 'worker-a' }
        ),
      },
    });

    expect(body.indexOf('worker-a')).toBeGreaterThan(body.indexOf('10:00:00'));
    expect(body).toContain('aria-label="Message source: worker-a"');
  });

  test('names the session that sent an input, and does not mark input from the user', () => {
    const show = (message: StructuredMessagePayload): string =>
      render(SessionMessage, { props: { message: createStructuredMessage(message) } }).body;
    const input = { type: 'user_terminal_input', content: 'Hello' } as const;

    expect(show({ ...input, source: 'session', sourceName: 'Lead chat' })).toContain(
      'From session: Lead chat'
    );
    expect(show({ ...input, source: 'session' })).toContain('From session: Another session');
    for (const message of [input, { ...input, source: 'gui' as const }]) {
      expect(show(message)).toContain('Hello');
      expect(show(message)).not.toContain('From session');
    }
  });

  test('does not truncate llmOutput messages (structured)', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({ type: 'llm_response', text }),
      },
    });

    expect(body).toContain('line 50');
    expect(body).not.toContain('Show more');
  });

  test('uses the 40-line threshold for tool use key-value entries (structured)', () => {
    const input = Array.from({ length: 41 }, (_, i) => `input line ${i + 1}`).join('\n');
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_tool_use',
          toolName: 'search_query',
          toolUseId: 'tu-1',
          input,
        }),
      },
    });

    expect(body).toContain('Show more');
    expect(body).toContain('input line 40');
    expect(body).not.toContain('input line 41');
  });

  test('uses the 40-line threshold for command output (structured)', () => {
    const stdout = Array.from({ length: 41 }, (_, i) => `output ${i + 1}`).join('\n');
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'command_result',
          command: 'ls',
          exitCode: 0,
          stdout,
        }),
      },
    });

    expect(body).toContain('Show more');
    // The command_result formatter outputs "$ ls\n\nexit 0\n\nstdout:\n..." so the line count
    // includes the header lines. The stdout content starts after those lines.
    expect(body).not.toContain('output 41');
  });

  test('renders structured todo updates through the existing todo list renderer', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'todo_update',
          explanation: 'Working through tasks',
          items: [
            { label: 'Done task', status: 'completed', detail: 'Completed task details' },
            { label: 'Padded detail task', status: 'pending', detail: '  Padded details  ' },
            { label: 'Current task', status: 'in_progress' },
            { label: 'Blank detail task', status: 'pending', detail: '   ' },
          ],
        }),
      },
    });

    expect(body).toContain('Working through tasks');
    expect(body).toContain('Done task');
    expect(body).toContain('Completed task details');
    expect(body).toContain('Padded detail task');
    expect(body).toContain('>Padded details</div>');
    expect(body).not.toContain('>  Padded details  </div>');
    expect(body).toContain('text-xs text-muted-foreground');
    expect(body).toContain('Current task');
    expect(body).toContain('Blank detail task');
    expect(body).not.toContain('>   </div>');
  });

  test('renders todo items without detail as a plain label (backward compat with TodoWrite)', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'todo_update',
          items: [
            { label: 'First task', status: 'pending' },
            { label: 'Second task', status: 'completed' },
          ],
        }),
      },
    });

    expect(body).toContain('First task');
    expect(body).toContain('Second task');
    // No detail div should appear when no item has detail
    expect(body).not.toContain('text-xs text-muted-foreground');
  });

  test('renders structured file change summaries through the existing file changes renderer', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'file_change_summary',
          status: 'completed',
          changes: [
            { path: 'src/lib/components/SessionMessage.svelte', kind: 'updated' },
            { path: 'src/lib/components/ReviewResultDisplay.svelte', kind: 'added' },
          ],
        }),
      },
    });

    expect(body).toContain('completed');
    expect(body).toContain('src/lib/components/SessionMessage.svelte');
    expect(body).toContain('src/lib/components/ReviewResultDisplay.svelte');
  });

  test('renders images in a tool result and does not show their base64 data as text', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_tool_result',
          toolName: 'Read',
          resultSummary: '- type: image\n  source:\n    type: base64\n    data: aGVsbG8=',
          result: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
            },
          ],
        }),
      },
    });

    expect(body).toContain('src="data:image/png;base64,aGVsbG8="');
    expect(body).toContain('Read: [image/png, 1 KB]');
    expect(body.split('aGVsbG8=')).toHaveLength(2);
  });

  test('renders review_result with ReviewResultDisplay', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'review_result',
          verdict: 'NEEDS_FIXES',
          issues: [
            {
              severity: 'critical',
              category: 'bug',
              content: 'Null pointer dereference',
              file: 'src/main.ts',
              line: '42',
              suggestion: 'Add null check',
            },
            {
              severity: 'minor',
              category: 'style',
              content: 'Inconsistent naming',
              file: 'src/utils.ts',
              line: '10',
              suggestion: 'Use camelCase',
            },
          ],
          recommendations: ['Add more tests'],
          actionItems: ['Fix the critical bug'],
        }),
      },
    });

    // Verify rich rendering elements
    expect(body).toContain('NEEDS FIXES');
    expect(body).toContain('Null pointer dereference');
    expect(body).toContain('src/main.ts');
    expect(body).toContain('42');
    expect(body).toContain('Add null check');
    expect(body).toContain('Critical');
    expect(body).toContain('Minor');
    expect(body).toContain('Add more tests');
    expect(body).toContain('Fix the critical bug');
    // Should NOT contain "Show more" — review results are not truncated
    expect(body).not.toContain('Show more');
  });

  test('renders review_result with ACCEPTABLE verdict', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'review_result',
          verdict: 'ACCEPTABLE',
          issues: [],
          recommendations: [],
          actionItems: [],
        }),
      },
    });

    expect(body).toContain('ACCEPTABLE');
  });

  test('renders execution_summary with overview, steps, and errors without a file list', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'execution_summary',
          summary: {
            planId: '253',
            planTitle: 'Structured messages',
            planFilePath: 'tasks/253.plan.md',
            startedAt: '2026-03-17T10:00:00.000Z',
            endedAt: '2026-03-17T10:01:00.000Z',
            durationMs: 60_000,
            steps: [
              {
                title: 'Step 1',
                executor: 'claude_code',
                success: true,
                durationMs: 1_500,
                output: { content: 'final message' },
              },
            ],
            changedFiles: ['src/a.ts', 'src/b.ts'],
            errors: ['First error'],
            metadata: { totalSteps: 1, failedSteps: 0 },
          },
        }),
      },
    });

    expect(body).toContain('Execution Summary: Structured messages');
    expect(body).toContain('Plan ID:');
    expect(body).toContain('253');
    expect(body).toContain('Step Results');
    expect(body).toContain('Step 1');
    expect(body).toContain('final message');
    expect(body).toContain('Files Changed');
    expect(body).not.toContain('File Changes');
    expect(body).not.toContain('src/a.ts');
    expect(body).not.toContain('src/b.ts');
    expect(body).toContain('Errors');
    expect(body).toContain('First error');
  });

  test('renders plain text messages', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createMessage({
          category: 'log',
          bodyType: 'text',
          body: { type: 'text', text: 'Hello world' },
        }),
      },
    });

    expect(body).toContain('Hello world');
  });

  test('renders monospaced messages', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createMessage({
          category: 'log',
          bodyType: 'monospaced',
          body: { type: 'monospaced', text: 'some output' },
        }),
      },
    });

    expect(body).toContain('some output');
  });

  test('renders structured key-value messages through the existing key value renderer', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_tool_use',
          toolName: 'search_query',
          inputSummary: 'Find plan',
          input: { query: 'plan 253' },
        }),
      },
    });

    expect(body).toContain('Tool:');
    expect(body).toContain('search_query');
    expect(body).toContain('Summary:');
    expect(body).toContain('Find plan');
    expect(body).toContain('Input:');
    expect(body).toContain('"query": "plan 253"');
  });

  test('renders tim agent tool calls with labels for their known arguments', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_tool_use',
          toolName: 'tim.StartTimAgent',
          input: {
            name: 'worker-a',
            type: 'implementer',
            executor: 'codex-cli',
            initialMessage: 'Implement the session viewer change.',
          },
        }),
      },
    });

    expect(body).toContain('Start agent');
    expect(body).toContain('worker-a');
    expect(body).toContain('implementer');
    expect(body).toContain('codex-cli');
    expect(body).toContain('Assignment:');
  });

  test('renders tim agent tool results using the known response fields', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_tool_result',
          toolName: 'SendTimAgentMessage',
          result: {
            status: 'completed',
            success: true,
            contentItems: [
              {
                type: 'inputText',
                text: '{"name":"worker-a","messageId":"msg-4","delivery":"queued"}',
              },
            ],
          },
          resultSummary: 'Status: completed',
        }),
      },
    });

    expect(body).toContain('Send agent message');
    expect(body).toContain('To:');
    expect(body).toContain('worker-a');
    expect(body).toContain('Delivery:');
    expect(body).toContain('queued');
    expect(body).toContain('Message ID:');
    expect(body).toContain('msg-4');
  });

  test('renders tim agent results from MCP text content', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_tool_result',
          toolName: 'mcp__tim__FinishTimAgent',
          result: [{ type: 'text', text: '{"state":"finishing"}' }],
          resultSummary: 'Finished assignment.',
        }),
      },
    });

    expect(body).toContain('Finish assignment');
    expect(body).toContain('State:');
    expect(body).toContain('finishing');
  });

  test('renders an injected skill message as a short line, not a user message', () => {
    const { body } = render(SessionMessage, {
      props: {
        message: createStructuredMessage({
          type: 'llm_response',
          text: 'Base directory for this skill: /home/user/.claude/skills/using-tim\n\nLong skill text',
          isUserRequest: true,
        }),
      },
    });

    expect(body).toContain('Loaded skill: using-tim');
    expect(body).not.toContain('Long skill text');
    expect(body).not.toContain('rounded-tr-md');
  });
});
