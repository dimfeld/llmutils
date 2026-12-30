import { test, describe, expect, beforeEach } from 'vitest';
import {
  applyTaskUpdateToList,
  createClaudeMessageFormatter,
  extractStructuredMessagesFromLines,
} from './format.ts';

let formatter = createClaudeMessageFormatter();
const formatJsonMessage = (input: string, model?: string) =>
  formatter.formatJsonMessage(input, model);

function toolUseMessage({
  id,
  name,
  input,
  sessionId = 'test-session',
}: {
  id: string;
  name: string;
  input: unknown;
  sessionId?: string;
}): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id,
          name,
          input,
        },
      ],
    },
    session_id: sessionId,
  });
}

function toolResultMessage({
  toolUseId,
  content,
  isError,
  sessionId = 'test-session',
}: {
  toolUseId: string;
  content: unknown;
  isError?: boolean;
  sessionId?: string;
}): string {
  return JSON.stringify({
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          ...(isError === undefined ? {} : { is_error: isError }),
        },
      ],
    },
    session_id: sessionId,
  });
}

describe('formatJsonMessage', () => {
  beforeEach(() => {
    formatter = createClaudeMessageFormatter();
  });

  test('extractStructuredMessagesFromLines reuses the supplied formatter across a batch', () => {
    const batchFormatter = createClaudeMessageFormatter();
    const lines = [
      toolUseMessage({
        id: 'batch-task-create',
        name: 'TaskCreate',
        input: { subject: 'Batch task' },
        sessionId: 'batch-session',
      }),
      toolResultMessage({
        toolUseId: 'batch-task-create',
        content: 'Task #1 created successfully: Batch task',
        sessionId: 'batch-session',
      }),
    ];

    expect(extractStructuredMessagesFromLines(lines, batchFormatter)).toEqual([
      expect.objectContaining({
        type: 'todo_update',
        items: [{ label: 'Batch task', status: 'pending' }],
      }),
    ]);
  });

  describe('file path extraction', () => {
    test('extracts file_path from Write tool invocation', () => {
      const writeMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: {
                file_path: '/test/file.ts',
                content: 'console.log("hello");\nconsole.log("world");',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(writeMessage);
      expect(result.filePaths).toEqual(['/test/file.ts']);
      expect(result.message).toContain('/test/file.ts');
      expect(result.message).toContain('(2 lines)');
    });

    test('extracts file_path from Edit tool invocation', () => {
      const editMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool2',
              name: 'Edit',
              input: {
                file_path: '/src/utils.ts',
                old_string: 'const x = 1;',
                new_string: 'const x = 2;',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(editMessage);
      expect(result.filePaths).toEqual(['/src/utils.ts']);
      expect(result.message).toContain('/src/utils.ts');
      expect(result.message).toContain('const x = 1');
      expect(result.message).toContain('const x = 2');
    });

    test('extracts file_path from MultiEdit tool invocation', () => {
      const multiEditMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool3',
              name: 'MultiEdit',
              input: {
                file_path: '/components/Button.tsx',
                edits: [
                  {
                    old_string: 'className="btn"',
                    new_string: 'className="btn primary"',
                  },
                ],
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(multiEditMessage);
      expect(result.filePaths).toEqual(['/components/Button.tsx']);
      expect(result.message).toContain('MultiEdit');
    });

    test('returns empty filePaths array for tools without file_path', () => {
      const bashMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool4',
              name: 'Bash',
              input: {
                command: 'ls -la',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(bashMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('Bash');
    });

    test('returns empty object for debug messages', () => {
      const debugMessage = '[DEBUG] Some debug information';
      const result = formatJsonMessage(debugMessage);
      expect(result).toEqual({ type: '' });
    });

    test('returns parse error status for malformed JSON', () => {
      const result = formatJsonMessage('not-json');
      expect(result.type).toBe('parse_error');
      expect(result.structured).toEqual({
        type: 'llm_status',
        status: 'llm.parse_error',
        source: 'claude',
        detail: 'not-json',
        timestamp: expect.any(String),
      });
    });

    test('handles multiple tool invocations with mixed file operations', () => {
      const mixedMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: {
                file_path: '/test/first.ts',
                content: 'export const first = 1;',
              },
            },
            {
              type: 'tool_use',
              id: 'tool2',
              name: 'Bash',
              input: {
                command: 'npm test',
              },
            },
            {
              type: 'tool_use',
              id: 'tool3',
              name: 'Edit',
              input: {
                file_path: '/test/second.ts',
                old_string: 'const old = true;',
                new_string: 'const new = false;',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(mixedMessage);
      expect(result.filePaths).toEqual(['/test/first.ts', '/test/second.ts']);
    });

    test('handles missing file_path in Write tool gracefully', () => {
      const incompleteWriteMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: {
                content: 'some content',
                // missing file_path
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(incompleteWriteMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('Write');
    });

    test('handles missing file_path in Edit tool gracefully', () => {
      const incompleteEditMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool2',
              name: 'Edit',
              input: {
                old_string: 'old',
                new_string: 'new',
                // missing file_path
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(incompleteEditMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('Edit');
    });

    test('handles missing file_path in MultiEdit tool gracefully', () => {
      const incompleteMultiEditMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool3',
              name: 'MultiEdit',
              input: {
                edits: [
                  {
                    old_string: 'old',
                    new_string: 'new',
                  },
                ],
                // missing file_path
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(incompleteMultiEditMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('MultiEdit');
    });

    test('handles null or undefined input gracefully', () => {
      const nullInputMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: null,
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(nullInputMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('Write');
    });

    test('handles empty content array', () => {
      const emptyContentMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(emptyContentMessage);
      expect(result.filePaths).toBeUndefined();
    });

    test('handles string content in message', () => {
      const stringContentMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: ['This is a simple text message'],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(stringContentMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('This is a simple text message');
    });

    test('handles result messages without file paths', () => {
      const resultMessage = JSON.stringify({
        type: 'result',
        subtype: 'success',
        total_cost_usd: 0.05,
        duration_ms: 5000,
        duration_api_ms: 2000,
        is_error: false,
        num_turns: 3,
        result: 'Task completed successfully',
        session_id: 'test-session',
      });

      const result = formatJsonMessage(resultMessage);
      expect(result.filePaths).toBeUndefined();
      expect(result.resultText).toBe('Task completed successfully');
      expect(result.message).toContain('Cost: $0.05');
      expect(result.message).toContain('Turns: 3');
    });

    test('does not set resultText for error_max_turns result messages', () => {
      const resultMessage = JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        total_cost_usd: 0.05,
        duration_ms: 5000,
        duration_api_ms: 2000,
        is_error: true,
        num_turns: 3,
        session_id: 'test-session',
      });

      const result = formatJsonMessage(resultMessage);
      expect(result.resultText).toBeUndefined();
      expect(result.message).toContain('Maximum turns reached');
    });

    test('handles system init messages without file paths', () => {
      const systemMessage = JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'test-session',
        tools: ['Write', 'Edit', 'Read'],
        mcp_servers: [],
      });

      const result = formatJsonMessage(systemMessage, 'opus');
      expect(result.filePaths).toBeUndefined();
      expect(result.message).toContain('Starting');
      expect(result.structured).toEqual(expect.objectContaining({ model: 'opus' }));
    });

    test('extracts relative file paths correctly', () => {
      const relativePathMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: {
                file_path: 'src/relative/path.ts',
                content: 'export const relative = true;',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(relativePathMessage);
      expect(result.filePaths).toEqual(['src/relative/path.ts']);
    });

    test('handles special characters in file paths', () => {
      const specialPathMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Edit',
              input: {
                file_path: '/test/path with spaces/file-name_123.ts',
                old_string: 'old',
                new_string: 'new',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(specialPathMessage);
      expect(result.filePaths).toEqual(['/test/path with spaces/file-name_123.ts']);
    });
  });

  describe('return type structure', () => {
    test('returns object with message and filePaths properties', () => {
      const writeMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: {
                file_path: '/test.ts',
                content: 'test',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(writeMessage);
      expect(typeof result).toBe('object');
      expect(result).toHaveProperty('message');
      expect(result).toHaveProperty('filePaths');
      expect(typeof result.message).toBe('string');
      expect(Array.isArray(result.filePaths)).toBe(true);
    });

    test('returns object with only message property when no file paths', () => {
      const bashMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Bash',
              input: {
                command: 'echo hello',
              },
            },
          ],
        },
        session_id: 'test-session',
      });

      const result = formatJsonMessage(bashMessage);
      expect(typeof result).toBe('object');
      expect(result).toHaveProperty('message');
      expect(result.filePaths).toBeUndefined();
    });

    test('returns empty object for debug messages', () => {
      const result = formatJsonMessage('[DEBUG] debug info');
      expect(result).toEqual({ type: '' });
    });
  });

  describe('system message handling', () => {
    test.each(['hook_started', 'hook_progress', 'dev_intent'])(
      'suppresses %s messages',
      (subtype) => {
        expect(formatJsonMessage(JSON.stringify({ type: 'system', subtype }))).toEqual({
          type: '',
        });
      }
    );

    test('suppresses successful hook responses', () => {
      expect(
        formatJsonMessage(
          JSON.stringify({
            type: 'system',
            subtype: 'hook_response',
            outcome: 'success',
            exit_code: 0,
          })
        )
      ).toEqual({ type: '' });
    });

    test.each([
      { outcome: 'error', exit_code: 0 },
      { outcome: 'success', exit_code: 2 },
      { outcome: 'cancelled' },
    ])('reports failed hook responses: %o', (failure) => {
      const result = formatJsonMessage(
        JSON.stringify({
          type: 'system',
          subtype: 'hook_response',
          hook_name: 'SessionStart:startup',
          stderr: 'Hook error details',
          ...failure,
        })
      );
      expect(result.structured).toEqual(
        expect.objectContaining({
          type: 'workflow_progress',
          phase: 'hook_failed',
          message: expect.stringContaining('SessionStart:startup'),
        })
      );
      expect(result.message).toContain('Hook error details');
    });

    test('handles task_started messages', () => {
      const taskStartedMessage = JSON.stringify({
        type: 'system',
        subtype: 'task_started',
        task_id: 'a6cca53',
        description: 'Research bill-only form and patient MRN',
        task_type: 'local_agent',
        uuid: 'af684846-7e5a-441f-a834-72c716d2cf9a',
        session_id: '6bd8de2f-7245-42c6-a6ce-3370154ce8c3',
      });

      const result = formatJsonMessage(taskStartedMessage);
      expect(result.type).toBe('system');
      expect(result.message).toContain('task_started');
      expect(result.message).toContain('a6cca53');
      expect(result.message).toContain('local_agent');
      expect(result.message).toContain('Research bill-only form and patient MRN');
      expect(result.structured).toEqual(
        expect.objectContaining({
          type: 'workflow_progress',
          phase: 'task_started',
          message: expect.stringContaining('a6cca53'),
        })
      );
    });

    test('handles task_notification messages', () => {
      const taskNotificationMessage = JSON.stringify({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bff49b0',
        status: 'completed',
        output_file: '/private/tmp/claude/tasks/bff49b0.output',
        summary: 'Background command "Final review for Tasks 22 and 27" completed (exit code 0)',
        session_id: 'test-session',
      });

      const result = formatJsonMessage(taskNotificationMessage);
      expect(result.message).toContain('task_notification');
      expect(result.message).toContain('bff49b0');
      expect(result.message).toContain('completed');
      expect(result.message).toContain('Background command');
      expect(result.type).toBe('system');
    });

    test('handles task_progress messages', () => {
      const taskProgressMessage = JSON.stringify({
        type: 'system',
        subtype: 'task_progress',
        task_id: 'a844abe5e7858035c',
        tool_use_id: 'toolu_01AHNx7X8V6tA8WLN4dwbK95',
        description: 'Finding docs/**/*.mdc',
        usage: {
          total_tokens: 21711,
          tool_uses: 3,
          duration_ms: 2255,
        },
        last_tool_name: 'Glob',
        uuid: '0bed459c-eccf-476e-b9e7-2c6f12c33d88',
        session_id: 'd1e8f286-76ce-409c-a337-5bf27cce1002',
      });

      const result = formatJsonMessage(taskProgressMessage);
      expect(result.type).toBe('system');
      expect(result.message).toContain('task_progress');
      expect(result.message).toContain('Task In Progress: Finding docs/**/*.mdc (2255ms)');
      expect(result.structured).toEqual(
        expect.objectContaining({
          type: 'workflow_progress',
          phase: 'task_progress',
          message: 'Task In Progress: Finding docs/**/*.mdc (2255ms)',
        })
      );
    });

    describe('background-activity lifecycle signals', () => {
      test('background_tasks_changed with tasks reports running activity', () => {
        const msg = JSON.stringify({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [{ id: 'task-1' }],
          uuid: '38c4f74f-76a8-4c18-b0dc-41a29144648d',
          session_id: '12d0ac2e-d4dc-49a3-9bb6-3f880bfcc62d',
        });

        expect(formatJsonMessage(msg)).toEqual({
          type: 'system',
          backgroundActivity: {
            kind: 'background_tasks_changed',
            hasRunningTasks: true,
          },
        });
      });

      test('background_tasks_changed with an empty array reports drained activity', () => {
        const msg = JSON.stringify({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [],
          uuid: '38c4f74f-76a8-4c18-b0dc-41a29144648d',
          session_id: '12d0ac2e-d4dc-49a3-9bb6-3f880bfcc62d',
        });

        expect(formatJsonMessage(msg).backgroundActivity).toEqual({
          kind: 'background_tasks_changed',
          hasRunningTasks: false,
        });
      });

      test.each(['task_started', 'task_notification', 'task_progress', 'task_updated'])(
        '%s does not drive background activity tracking',
        (subtype) => {
          const base = {
            type: 'system',
            subtype,
            task_id: 'task-1',
            session_id: 'test-session',
          };
          const message =
            subtype === 'task_started'
              ? { ...base, description: 'Run tests', task_type: 'local_bash', uuid: 'uuid-1' }
              : subtype === 'task_notification'
                ? { ...base, status: 'completed', output_file: '/tmp/output', summary: 'Done' }
                : subtype === 'task_progress'
                  ? {
                      ...base,
                      tool_use_id: 'tool-1',
                      description: 'Running tests',
                      uuid: 'uuid-1',
                    }
                  : { ...base, patch: { status: 'completed', end_time: 1 }, uuid: 'uuid-1' };

          expect(formatJsonMessage(JSON.stringify(message)).backgroundActivity).toBeUndefined();
        }
      );

      test('ScheduleWakeup is formatted as an ordinary tool call without lifecycle state', () => {
        const result = formatJsonMessage(
          toolUseMessage({
            id: 'wakeup-1',
            name: 'ScheduleWakeup',
            input: { delaySeconds: 270, reason: 'Waiting' },
          })
        );

        expect(result.backgroundActivity).toBeUndefined();
        expect(result.structured).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'llm_tool_use',
              toolName: 'ScheduleWakeup',
            }),
          ])
        );
      });
    });

    test('handles status messages with compacting status', () => {
      const statusMessage = JSON.stringify({
        type: 'system',
        subtype: 'status',
        status: 'compacting',
        session_id: 'test-session',
      });

      const result = formatJsonMessage(statusMessage);
      expect(result.message).toContain('Status');
      expect(result.message).toContain('compacting');
      expect(result.type).toBe('system');
    });

    test('ignores status messages with null status', () => {
      const nullStatusMessage = JSON.stringify({
        type: 'system',
        subtype: 'status',
        status: null,
        session_id: 'test-session',
      });

      const result = formatJsonMessage(nullStatusMessage);
      expect(result.type).toBe('');
      expect(result.message).toBeUndefined();
    });

    test('handles compact_boundary messages', () => {
      const compactBoundaryMessage = JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        session_id: 'test-session',
        compact_metadata: {
          trigger: 'auto',
          pre_tokens: 156423,
        },
      });

      const result = formatJsonMessage(compactBoundaryMessage);
      expect(result.message).toContain('Compacting');
      expect(result.message).toContain('auto');
      expect(result.message).toContain('156423 tokens');
      expect(result.type).toBe('system');
    });
  });

  describe('structured payload mapping', () => {
    test('maps successful result to agent_session_end', () => {
      const resultLine = JSON.stringify({
        type: 'result',
        subtype: 'success',
        session_id: 'session-1',
        total_cost_usd: 0.25,
        duration_ms: 1234,
        duration_api_ms: 1000,
        is_error: false,
        num_turns: 7,
        result: 'done',
      });

      const result = formatJsonMessage(resultLine);
      expect(result.structured).toEqual(
        expect.objectContaining({
          type: 'agent_session_end',
          sessionId: 'session-1',
          success: true,
          costUsd: 0.25,
          durationMs: 1234,
          turns: 7,
        })
      );
    });

    test('maps Write tool_use to file_write with line count', () => {
      const message = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool1',
              name: 'Write',
              input: {
                file_path: '/tmp/test.ts',
                content: 'line1\nline2\nline3',
              },
            },
          ],
        },
        session_id: 's',
      });

      const result = formatJsonMessage(message);
      expect(result.filePaths).toEqual(['/tmp/test.ts']);
      expect(Array.isArray(result.structured)).toBe(true);
      expect(result.structured).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'file_write',
            path: '/tmp/test.ts',
            lineCount: 3,
          }),
        ])
      );
    });

    test('keeps base64 image data out of the tool result summary', () => {
      const data = 'A'.repeat(4096);
      const content = [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
      ];
      formatJsonMessage(
        toolUseMessage({ id: 'read-image', name: 'Read', input: { file_path: '/tmp/a.png' } })
      );
      const result = formatJsonMessage(toolResultMessage({ toolUseId: 'read-image', content }));

      expect(result.structured).toEqual([
        expect.objectContaining({
          type: 'llm_tool_result',
          toolName: 'Read',
          resultSummary: '[image/png, 3 KB]',
          result: content,
        }),
      ]);
      expect(result.message).not.toContain(data);
    });

    test('maps Bash tool_result to command_result', () => {
      const message = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool-bash',
              name: 'Bash',
              input: { command: 'pwd' },
            },
            {
              type: 'tool_result',
              tool_use_id: 'tool-bash',
              content: {
                command: 'pwd',
                stdout: '/repo\n',
                stderr: '',
                exit_code: 0,
              },
            },
          ],
        },
        session_id: 's',
      });

      const result = formatJsonMessage(message);
      expect(Array.isArray(result.structured)).toBe(true);
      expect(result.structured).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'command_result',
            command: 'pwd',
            exitCode: 0,
            stdout: '/repo',
          }),
        ])
      );
    });

    test('maps TodoWrite to todo_update with structured items', () => {
      const message = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool-todo',
              name: 'TodoWrite',
              input: {
                todos: [{ id: '1', content: 'Ship fix', status: 'in_progress', priority: 'high' }],
              },
            },
          ],
        },
        session_id: 's',
      });

      const result = formatJsonMessage(message);
      expect(Array.isArray(result.structured)).toBe(true);
      expect(result.structured).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'todo_update',
            source: 'claude',
            items: expect.arrayContaining([
              expect.objectContaining({
                label: 'Ship fix',
                status: 'in_progress',
              }),
            ]),
          }),
        ])
      );
    });

    test('handles malformed TodoWrite todos payload without throwing', () => {
      const message = JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool-todo',
              name: 'TodoWrite',
              input: {
                todos: 'not-an-array',
              },
            },
          ],
        },
        session_id: 's',
      });

      const result = formatJsonMessage(message);
      expect(Array.isArray(result.structured)).toBe(true);
      expect(result.structured).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'llm_tool_use',
            toolName: 'TodoWrite',
          }),
        ])
      );
    });

    describe('Task management tools', () => {
      beforeEach(() => {
        formatter.reset();
      });

      test('applyTaskUpdateToList mutates a known task status', () => {
        const list = new Map([
          ['1', { subject: 'Research', description: 'Read files', status: 'pending' as const }],
        ]);

        expect(applyTaskUpdateToList(list, '1', 'in_progress')).toBe(true);
        expect(list.get('1')?.status).toBe('in_progress');
        expect(applyTaskUpdateToList(list, '2', 'completed')).toBe(false);
      });

      test('TaskCreate tool_use alone emits no structured message', () => {
        const result = formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: {
              subject: 'Research codebase',
              description: 'Explore formatter tests',
            },
          })
        );

        expect(result.structured).toEqual([]);
        expect(result.message).toBeUndefined();
      });

      test('TaskCreate tool_result emits a todo_update with subject and description', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: {
              subject: 'Research codebase',
              description: 'Explore formatter tests',
            },
          })
        );

        const result = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: [
              {
                type: 'text',
                text: 'Task #1 created successfully: Research codebase',
              },
            ],
          })
        );

        expect(result.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            source: 'claude',
            items: [
              {
                label: 'Research codebase',
                detail: 'Explore formatter tests',
                status: 'pending',
              },
            ],
          }),
        ]);
      });

      test('multiple TaskCreate results produce snapshots in creation order', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase', description: 'Explore formatter tests' },
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Task #1 created successfully: Research codebase',
          })
        );
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-2',
            name: 'TaskCreate',
            input: { subject: 'Implement formatter', description: 'Track task state' },
          })
        );

        const result = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-2',
            content: 'Task #2 created successfully: Implement formatter',
          })
        );

        expect(result.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [
              {
                label: 'Research codebase',
                detail: 'Explore formatter tests',
                status: 'pending',
              },
              {
                label: 'Implement formatter',
                detail: 'Track task state',
                status: 'pending',
              },
            ],
          }),
        ]);
      });

      test('TaskUpdate emits full-list snapshots for status transitions', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase', description: 'Explore formatter tests' },
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Task #1 created successfully: Research codebase',
          })
        );

        for (const status of ['in_progress', 'completed', 'blocked']) {
          const result = formatJsonMessage(
            toolUseMessage({
              id: `task-update-${status}`,
              name: 'TaskUpdate',
              input: { taskId: '1', status },
            })
          );

          expect(result.structured).toEqual([
            expect.objectContaining({
              type: 'todo_update',
              items: [
                {
                  label: 'Research codebase',
                  detail: 'Explore formatter tests',
                  status,
                },
              ],
            }),
          ]);

          const toolResult = formatJsonMessage(
            toolResultMessage({
              toolUseId: `task-update-${status}`,
              content: 'Updated task #1 status',
            })
          );
          expect(toolResult.structured).toEqual([]);
          expect(toolResult.message).toBeUndefined();
        }
      });

      test('TaskUpdate for unknown task state falls through to llm_tool_use', () => {
        const beforeCreate = formatJsonMessage(
          toolUseMessage({
            id: 'task-update-missing-session',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'in_progress' },
          })
        );

        expect(beforeCreate.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_use',
            toolName: 'TaskUpdate',
          }),
        ]);

        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase' },
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Task #1 created successfully: Research codebase',
          })
        );

        const unknownTask = formatJsonMessage(
          toolUseMessage({
            id: 'task-update-missing-task',
            name: 'TaskUpdate',
            input: { taskId: '2', status: 'completed' },
          })
        );

        expect(unknownTask.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_use',
            toolName: 'TaskUpdate',
          }),
        ]);

        const unknownTaskResult = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-update-missing-task',
            content: 'Updated task #2 status',
          })
        );

        expect(unknownTaskResult.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_result',
            toolName: 'TaskUpdate',
          }),
        ]);
      });

      test('TaskUpdate error result rolls back the local status and renders the error', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase', description: 'Explore formatter tests' },
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Task #1 created successfully: Research codebase',
          })
        );

        const update = formatJsonMessage(
          toolUseMessage({
            id: 'task-update-error',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'in_progress' },
          })
        );

        expect(update.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [
              {
                label: 'Research codebase',
                detail: 'Explore formatter tests',
                status: 'in_progress',
              },
            ],
          }),
        ]);

        const result = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-update-error',
            content: 'TaskUpdate failed',
            isError: true,
          })
        );

        expect(result.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [
              {
                label: 'Research codebase',
                detail: 'Explore formatter tests',
                status: 'pending',
              },
            ],
          }),
          expect.objectContaining({
            type: 'llm_tool_result',
            toolName: 'TaskUpdate',
          }),
        ]);
      });

      test('failed earlier TaskUpdate does not roll back a later successful TaskUpdate on the same task', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase' },
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Task #1 created successfully: Research codebase',
          })
        );

        formatJsonMessage(
          toolUseMessage({
            id: 'task-update-A',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'in_progress' },
          })
        );
        formatJsonMessage(
          toolUseMessage({
            id: 'task-update-B',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'completed' },
          })
        );

        const errorResult = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-update-A',
            content: 'TaskUpdate A failed',
            isError: true,
          })
        );

        // Update A errored, but B already succeeded locally — do not clobber B's status.
        expect(errorResult.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_result',
            toolName: 'TaskUpdate',
          }),
        ]);

        const successResult = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-update-B',
            content: 'Updated task #1 status',
          })
        );

        expect(successResult.structured).toEqual([]);
      });

      test('TaskCreate error result falls through to llm_tool_result', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase' },
          })
        );

        const result = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'TaskCreate failed',
            isError: true,
          })
        );

        expect(result.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_result',
            toolName: 'TaskCreate',
          }),
        ]);
      });

      test('TaskCreate unparseable result falls through to llm_tool_result', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Research codebase' },
          })
        );

        const result = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Created a task without an assigned id',
          })
        );

        expect(result.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_result',
            toolName: 'TaskCreate',
          }),
        ]);
      });

      test('TaskCreate and TaskUpdate state is isolated by session_id', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'session-a-create',
            name: 'TaskCreate',
            input: { subject: 'Session A task' },
            sessionId: 'session-a',
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'session-a-create',
            content: 'Task #1 created successfully: Session A task',
            sessionId: 'session-a',
          })
        );
        formatJsonMessage(
          toolUseMessage({
            id: 'session-b-create',
            name: 'TaskCreate',
            input: { subject: 'Session B task' },
            sessionId: 'session-b',
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'session-b-create',
            content: 'Task #1 created successfully: Session B task',
            sessionId: 'session-b',
          })
        );

        const sessionAUpdate = formatJsonMessage(
          toolUseMessage({
            id: 'session-a-update',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'completed' },
            sessionId: 'session-a',
          })
        );
        const sessionBUpdate = formatJsonMessage(
          toolUseMessage({
            id: 'session-b-update',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'in_progress' },
            sessionId: 'session-b',
          })
        );

        expect(sessionAUpdate.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [{ label: 'Session A task', status: 'completed' }],
          }),
        ]);
        expect(sessionBUpdate.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [{ label: 'Session B task', status: 'in_progress' }],
          }),
        ]);
      });

      test('reset clears pending creates and session task lists for this formatter only', () => {
        formatJsonMessage(
          toolUseMessage({
            id: 'pending-create',
            name: 'TaskCreate',
            input: { subject: 'Pending task' },
          })
        );
        formatter.reset();

        const pendingResult = formatJsonMessage(
          toolResultMessage({
            toolUseId: 'pending-create',
            content: 'Task #1 created successfully: Pending task',
          })
        );
        expect(pendingResult.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_result',
            toolName: '',
          }),
        ]);

        formatJsonMessage(
          toolUseMessage({
            id: 'task-create-1',
            name: 'TaskCreate',
            input: { subject: 'Tracked task' },
          })
        );
        formatJsonMessage(
          toolResultMessage({
            toolUseId: 'task-create-1',
            content: 'Task #1 created successfully: Tracked task',
          })
        );
        formatter.reset();

        const updateAfterReset = formatJsonMessage(
          toolUseMessage({
            id: 'task-update-after-reset',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'completed' },
          })
        );
        expect(updateAfterReset.structured).toEqual([
          expect.objectContaining({
            type: 'llm_tool_use',
            toolName: 'TaskUpdate',
          }),
        ]);
      });

      test('interleaved formatter instances isolate identical tool and task IDs', () => {
        const formatterA = createClaudeMessageFormatter();
        const formatterB = createClaudeMessageFormatter();

        const sharedSessionId = 'shared-session';
        const sharedToolUseId = 'shared-tool-use';

        formatterA.formatJsonMessage(
          toolUseMessage({
            id: sharedToolUseId,
            name: 'Bash',
            input: { command: 'printf A' },
            sessionId: sharedSessionId,
          })
        );
        formatterB.formatJsonMessage(
          toolUseMessage({
            id: sharedToolUseId,
            name: 'Read',
            input: { file_path: '/tmp/B' },
            sessionId: sharedSessionId,
          })
        );

        const resultA = formatterA.formatJsonMessage(
          toolResultMessage({
            toolUseId: sharedToolUseId,
            content: 'A result',
            sessionId: sharedSessionId,
          })
        );
        const resultB = formatterB.formatJsonMessage(
          toolResultMessage({
            toolUseId: sharedToolUseId,
            content: 'B result',
            sessionId: sharedSessionId,
          })
        );

        expect(resultA.structured).toEqual([
          expect.objectContaining({ type: 'llm_tool_result', toolName: 'Bash' }),
        ]);
        expect(resultB.structured).toEqual([
          expect.objectContaining({ type: 'llm_tool_result', toolName: 'Read' }),
        ]);

        const sharedTaskId = '1';
        const sharedTaskUseId = 'shared-task-create';
        formatterA.formatJsonMessage(
          toolUseMessage({
            id: sharedTaskUseId,
            name: 'TaskCreate',
            input: { subject: 'Task A' },
            sessionId: sharedSessionId,
          })
        );
        formatterB.formatJsonMessage(
          toolUseMessage({
            id: sharedTaskUseId,
            name: 'TaskCreate',
            input: { subject: 'Task B' },
            sessionId: sharedSessionId,
          })
        );

        formatterA.reset();

        const taskBResult = formatterB.formatJsonMessage(
          toolResultMessage({
            toolUseId: sharedTaskUseId,
            content: `Task #${sharedTaskId} created successfully: Task B`,
            sessionId: sharedSessionId,
          })
        );
        const taskAResult = formatterA.formatJsonMessage(
          toolResultMessage({
            toolUseId: sharedTaskUseId,
            content: `Task #${sharedTaskId} created successfully: Task A`,
            sessionId: sharedSessionId,
          })
        );

        expect(taskBResult.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [{ label: 'Task B', status: 'pending' }],
          }),
        ]);
        expect(taskAResult.structured).toEqual([
          expect.objectContaining({ type: 'llm_tool_result', toolName: '' }),
        ]);

        const taskBUpdate = formatterB.formatJsonMessage(
          toolUseMessage({
            id: 'shared-task-update',
            name: 'TaskUpdate',
            input: { taskId: sharedTaskId, status: 'completed' },
            sessionId: sharedSessionId,
          })
        );
        expect(taskBUpdate.structured).toEqual([
          expect.objectContaining({
            type: 'todo_update',
            items: [{ label: 'Task B', status: 'completed' }],
          }),
        ]);
      });
    });

    test('maps tool_progress heartbeat to llm_status', () => {
      const message = JSON.stringify({
        type: 'tool_progress',
        tool_use_id: 'toolu_019ENUbAhtADXBAo848BGB2v-heartbeat-0',
        tool_name: 'Bash',
        parent_tool_use_id: 'toolu_019ENUbAhtADXBAo848BGB2v',
        elapsed_time_seconds: 30,
        heartbeat: true,
        session_id: 'b1f683a3-face-42bd-92b3-59a257bbb3a5',
        uuid: 'b97e7f58-1c1e-4b04-9b3b-1cc5e7557955',
      });

      const result = formatJsonMessage(message);
      expect(result.type).toBe('tool_progress');
      expect(result.structured).toEqual({
        type: 'llm_status',
        timestamp: expect.any(String),
        source: 'claude',
        status: 'Bash still running (30s)',
      });
    });

    test('formats tool_progress elapsed time in minutes and tolerates missing elapsed time', () => {
      const long = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_1',
          tool_name: 'Bash',
          elapsed_time_seconds: 125,
          session_id: 's',
        })
      );
      expect((long.structured as { status: string }).status).toBe('Bash still running (2m 5s)');

      const missing = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_2',
          tool_name: 'Read',
          session_id: 's',
        })
      );
      expect((missing.structured as { status: string }).status).toBe('Read still running');
    });

    test('labels tool_progress with the background task from task_started', () => {
      formatJsonMessage(
        JSON.stringify({
          type: 'system',
          subtype: 'task_started',
          task_id: 'bwgvv5e28',
          tool_use_id: 'toolu_bash1',
          description: 'Type check and lint at stack top',
          task_type: 'local_bash',
          uuid: 'u1',
          session_id: 's',
        })
      );

      const heartbeat = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_bash1-heartbeat-0',
          tool_name: 'Bash',
          parent_tool_use_id: 'toolu_bash1',
          elapsed_time_seconds: 30,
          heartbeat: true,
          session_id: 's',
        })
      );
      expect((heartbeat.structured as { status: string }).status).toBe(
        'Task bwgvv5e28 (Bash) still running (30s): Type check and lint at stack top'
      );

      const withTaskId = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_other',
          tool_name: 'Bash',
          parent_tool_use_id: null,
          elapsed_time_seconds: 60,
          task_id: 'bwgvv5e28',
          session_id: 's',
        })
      );
      expect((withTaskId.structured as { status: string }).status).toBe(
        'Task bwgvv5e28 (Bash) still running (1m 0s): Type check and lint at stack top'
      );
    });

    test.each([
      [
        'task_notification',
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'bdone',
          tool_use_id: 'toolu_done',
          status: 'completed',
          output_file: '',
          summary: '',
          session_id: 's',
        },
      ],
      [
        'terminal task_updated',
        {
          type: 'system',
          subtype: 'task_updated',
          task_id: 'bdone',
          patch: { status: 'completed', end_time: 1771610400000 },
          uuid: 'u3',
          session_id: 's',
        },
      ],
    ])('forgets the task label after %s', (_name, endMessage) => {
      formatJsonMessage(
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_done',
                name: 'Bash',
                input: {
                  command: 'sleep 100',
                  description: 'Wait a while',
                  run_in_background: true,
                },
              },
            ],
          },
          session_id: 's',
        })
      );
      formatJsonMessage(
        JSON.stringify({
          type: 'system',
          subtype: 'task_started',
          task_id: 'bdone',
          tool_use_id: 'toolu_done',
          description: 'Wait a while',
          task_type: 'local_bash',
          uuid: 'u2',
          session_id: 's',
        })
      );
      const ended = formatJsonMessage(JSON.stringify(endMessage));
      expect((ended.structured as { message: string }).message).toBe(
        'Task bdone (Wait a while): completed'
      );

      const late = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_done-heartbeat-0',
          tool_name: 'Bash',
          parent_tool_use_id: 'toolu_done',
          elapsed_time_seconds: 30,
          heartbeat: true,
          session_id: 's',
        })
      );
      expect((late.structured as { status: string }).status).toBe('Bash still running (30s)');
    });

    test('task_updated uses a description changed by the patch', () => {
      formatJsonMessage(
        JSON.stringify({
          type: 'system',
          subtype: 'task_started',
          task_id: 'bmove',
          description: 'Old name',
          task_type: 'local_bash',
          uuid: 'u4',
          session_id: 's',
        })
      );
      const moved = formatJsonMessage(
        JSON.stringify({
          type: 'system',
          subtype: 'task_updated',
          task_id: 'bmove',
          patch: { is_backgrounded: true, description: 'New name' },
          uuid: 'u5',
          session_id: 's',
        })
      );
      expect((moved.structured as { message: string }).message).toBe(
        'Task bmove (New name): moved to background'
      );
    });

    test('labels tool_progress for a foreground tool call with its input description', () => {
      formatJsonMessage(
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_fg',
                name: 'Bash',
                input: { command: 'bun run test', description: 'Run the test suite' },
              },
              {
                type: 'tool_use',
                id: 'toolu_nodesc',
                name: 'Bash',
                input: { command: 'bun run check\necho done' },
              },
            ],
          },
          session_id: 's',
        })
      );

      const described = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_fg-heartbeat-0',
          tool_name: 'Bash',
          parent_tool_use_id: 'toolu_fg',
          elapsed_time_seconds: 30,
          heartbeat: true,
          session_id: 's',
        })
      );
      expect((described.structured as { status: string }).status).toBe(
        'Bash still running (30s): Run the test suite'
      );

      const commandOnly = formatJsonMessage(
        JSON.stringify({
          type: 'tool_progress',
          tool_use_id: 'toolu_nodesc-heartbeat-0',
          tool_name: 'Bash',
          parent_tool_use_id: 'toolu_nodesc',
          elapsed_time_seconds: 30,
          heartbeat: true,
          session_id: 's',
        })
      );
      expect((commandOnly.structured as { status: string }).status).toBe(
        'Bash still running (30s): bun run check'
      );
    });

    test('maps rate_limit_event to llm_status with detail for terminal/gui rendering', () => {
      const resetsAt = 1771610400;
      const expectedReset = new Date(resetsAt * 1000).toISOString();
      const message = JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed_warning',
          resetsAt,
          rateLimitType: 'seven_day',
          utilization: 0.77,
          isUsingOverage: false,
          surpassedThreshold: 0.75,
        },
        uuid: '045982af-eea2-41db-a761-1592a815f4ad',
        session_id: '54763212-5931-4d65-8aff-f01184d95d87',
      });

      const result = formatJsonMessage(message);
      expect(result.type).toBe('rate_limit_event');
      expect(result.structured).toEqual({
        type: 'llm_status',
        timestamp: expect.any(String),
        source: 'claude',
        status: 'Rate limit warning (seven_day)',
        detail: `Utilization: 77%\nThreshold: 75%\nUsing overage: no\nResets at: ${expectedReset}`,
        rateLimitInfo: {
          utilization: 0.77,
          rateLimitType: 'seven_day',
          resetsAt,
          isUsingOverage: false,
          surpassedThreshold: 0.75,
        },
      });
      expect(result.message).toContain('Rate limit warning (seven_day)');
      expect(result.message).toContain('Utilization: 77%');
    });
  });
});

describe('error results and the model of a session', () => {
  const base = { session_id: 's', is_error: true, total_cost_usd: 0, duration_ms: 5 };

  test.each(['error_during_execution', 'error_max_budget_usd'])(
    'ends the turn without success for %s',
    (subtype) => {
      const result = createClaudeMessageFormatter().formatJsonMessage(
        JSON.stringify({ ...base, type: 'result', subtype, num_turns: 2, errors: ['a', 'b'] })
      );

      expect(result.resultInfo).toEqual({ durationMs: 5, turns: 2, success: false });
      expect(result.errorText).toBe('a\nb');
      expect(result.startupFailure).toBeUndefined();
      expect(result.structured).toMatchObject({
        type: 'agent_session_end',
        success: false,
        summary: 'a\nb',
      });
    }
  );

  test('reports no agent session for a process that did not start one', () => {
    const result = createClaudeMessageFormatter().formatJsonMessage(
      JSON.stringify({
        ...base,
        type: 'result',
        subtype: 'error_during_execution',
        num_turns: 0,
        errors: ['No conversation found'],
        startup_failure_reason: 'resume_target_not_found',
      })
    );

    expect(result).toMatchObject({
      type: 'result',
      startupFailure: true,
      errorText: 'No conversation found',
      resultInfo: { success: false },
    });
    expect(result.structured).toBeUndefined();
  });

  test('takes the model of init when the caller gives none', () => {
    const init = JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 's',
      model: 'claude-haiku-5-5',
      tools: [],
      mcp_servers: [],
    });
    const formatter = createClaudeMessageFormatter();

    expect(formatter.formatJsonMessage(init).structured).toMatchObject({
      model: 'claude-haiku-5-5',
    });
    expect(formatter.formatJsonMessage(init, 'haiku').structured).toMatchObject({
      model: 'haiku',
    });
  });
});
