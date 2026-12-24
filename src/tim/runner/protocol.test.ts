import { describe, expect, test } from 'vitest';

import {
  encodeRunnerMessage,
  isFatalRunnerCloseCode,
  isFatalRunnerErrorCode,
  parseRunnerToServerMessage,
  parseServerToRunnerMessage,
  RELAYED_SESSION_COMMAND_TYPES,
  RUNNER_CLOSE_CODES,
  RUNNER_PROTOCOL_VERSION,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from './protocol.js';

describe('runner protocol', () => {
  test('accepts a hello with and without a revision', () => {
    const hello: RunnerToServerMessage = {
      type: 'hello',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      hostId: 'laptop',
      name: 'Laptop',
      platform: 'linux',
      version: 'abc123456',
    };
    for (const message of [hello, { ...hello, revision: 'a'.repeat(40) }]) {
      expect(parseRunnerToServerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }
  });

  test('parses valid runner messages', () => {
    const messages: RunnerToServerMessage[] = [
      {
        type: 'hello',
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        hostId: 'laptop',
        name: 'Laptop',
        platform: 'darwin',
        version: 'dev',
        channel: 'control',
      },
      { type: 'ping', sentAt: 123 },
      {
        type: 'report',
        requestId: 'r1',
        projects: [{ repositoryId: 'github.com__a__b', remoteUrl: null, gitRoot: '/src/b' }],
        workspaces: [
          {
            repositoryId: 'github.com__a__b',
            path: '/src/b-1',
            name: null,
            branch: 'main',
            workspaceType: 0,
            locked: true,
            disabled: false,
          },
        ],
      },
    ];
    for (const message of messages) {
      expect(parseRunnerToServerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }
  });

  test('parses valid server messages, also from binary data', () => {
    const messages: ServerToRunnerMessage[] = [
      { type: 'welcome', protocolVersion: 1, serverVersion: 'abc', heartbeatIntervalMs: 15000 },
      { type: 'pong', sentAt: 5 },
      { type: 'error', code: 'revoked', message: 'Token revoked' },
      { type: 'request_report' },
    ];
    for (const message of messages) {
      const bytes = new TextEncoder().encode(encodeRunnerMessage(message));
      expect(parseServerToRunnerMessage(bytes)).toEqual({ kind: 'message', message });
    }
  });

  test('reports unknown types without failing', () => {
    expect(parseRunnerToServerMessage('{"type":"session_output","data":1}')).toEqual({
      kind: 'unknown',
      type: 'session_output',
    });
    // A server message type is unknown when the server receives it.
    expect(parseRunnerToServerMessage('{"type":"welcome"}')).toEqual({
      kind: 'unknown',
      type: 'welcome',
    });
    expect(parseServerToRunnerMessage('{"type":"launch"}')).toEqual({
      kind: 'unknown',
      type: 'launch',
    });
  });

  test('rejects invalid messages', () => {
    for (const data of ['not json', '[]', 'null', '{"no":"type"}', '{"type":5}']) {
      expect(parseRunnerToServerMessage(data).kind).toBe('invalid');
    }

    const badHello = parseRunnerToServerMessage('{"type":"hello","protocolVersion":"1"}');
    expect(badHello.kind).toBe('invalid');
    if (badHello.kind === 'invalid') {
      expect(badHello.error).toContain('"hello"');
    }

    expect(
      parseServerToRunnerMessage('{"type":"error","code":"something_else","message":"x"}').kind
    ).toBe('invalid');
    expect(
      parseRunnerToServerMessage(
        JSON.stringify({
          type: 'report',
          projects: [],
          workspaces: [{ repositoryId: 'r', path: '/x', locked: 'yes' }],
        })
      ).kind
    ).toBe('invalid');
  });

  test('parses session relay and image messages', () => {
    const runnerMessages: RunnerToServerMessage[] = [
      { type: 'session_open', sessionId: 's1', startedAt: '2026-01-01T00:00:00.000Z' },
      { type: 'session_open', sessionId: 's2' },
      {
        type: 'session_frame',
        sessionId: 's1',
        frame: { type: 'output', seq: 1, message: { type: 'log', args: ['hi'] } },
      },
      { type: 'session_closed', sessionId: 's1' },
      { type: 'session_sync', sessionIds: ['s1', 's2'] },
      { type: 'session_sync', sessionIds: [] },
      {
        type: 'image_response',
        requestId: 'img-1',
        ok: true,
        mimeType: 'image/png',
        dataBase64: 'aGVsbG8=',
      },
      { type: 'image_response', requestId: 'img-2', ok: false, error: 'Image not found' },
    ];
    for (const message of runnerMessages) {
      expect(parseRunnerToServerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }

    const serverMessages: ServerToRunnerMessage[] = [
      {
        type: 'session_command',
        sessionId: 's1',
        command: { type: 'user_input', content: 'hello' },
      },
      { type: 'image_request', requestId: 'img-1', imageId: 'abc.png' },
    ];
    for (const message of serverMessages) {
      expect(parseServerToRunnerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }
  });

  test('rejects invalid session relay and image messages', () => {
    const invalidRunnerMessages = [
      { type: 'session_open' },
      { type: 'session_open', sessionId: '' },
      { type: 'session_frame', sessionId: 's1' },
      { type: 'session_frame', sessionId: 's1', frame: 'output' },
      { type: 'session_frame', sessionId: 's1', frame: { seq: 1 } },
      { type: 'session_closed' },
      { type: 'session_sync', sessionIds: 's1' },
      { type: 'image_response', ok: true },
      { type: 'image_response', requestId: 'img-1' },
    ];
    for (const message of invalidRunnerMessages) {
      expect(parseRunnerToServerMessage(JSON.stringify(message)).kind).toBe('invalid');
    }

    const invalidServerMessages = [
      { type: 'session_command', sessionId: 's1' },
      { type: 'session_command', sessionId: 's1', command: { type: 5 } },
      { type: 'image_request', imageId: 'abc.png' },
      { type: 'image_request', requestId: 'img-1' },
    ];
    for (const message of invalidServerMessages) {
      expect(parseServerToRunnerMessage(JSON.stringify(message)).kind).toBe('invalid');
    }
  });

  test('parses launch and directory listing messages', () => {
    const runnerMessages: RunnerToServerMessage[] = [
      {
        type: 'launch_result',
        requestId: 'chat-1',
        ok: true,
        earlyExit: false,
        cwd: '/home/me/notes',
      },
      { type: 'launch_result', requestId: 'chat-2', ok: false, error: 'No such directory' },
      {
        type: 'directory_list',
        requestId: 'dir-1',
        ok: true,
        path: '/home/me/',
        entries: ['photos', 'projects'],
      },
      { type: 'directory_list', requestId: 'dir-2', ok: false, error: 'Not found' },
      {
        type: 'directory_info',
        requestId: 'inspect-1',
        ok: true,
        path: '/home/me/app/src',
        exists: true,
        isGitRepository: true,
        gitRoot: '/home/me/app',
        repositoryId: 'github.com__acme__app',
        remoteUrl: 'https://github.com/acme/app.git',
        created: false,
      },
      { type: 'directory_info', requestId: 'inspect-2', ok: false, error: 'Not a directory' },
      { type: 'clone_result', requestId: 'clone-1', ok: true, path: '/home/me/app' },
      { type: 'clone_result', requestId: 'clone-2', ok: false, error: 'No access' },
    ];
    for (const message of runnerMessages) {
      expect(parseRunnerToServerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }

    const serverMessages: ServerToRunnerMessage[] = [
      {
        type: 'launch_request',
        requestId: 'chat-1',
        launch: { kind: 'chat', target: { type: 'directory', path: '/tmp' } },
      },
      { type: 'list_directories', requestId: 'dir-1', path: '~/p' },
      { type: 'inspect_directory', requestId: 'inspect-1', path: '~/notes', create: true },
      { type: 'clone_repository', requestId: 'clone-1', url: 'git@github.com:acme/app.git' },
      { type: 'clone_repository', requestId: 'clone-2', url: 'u', targetPath: '~/app' },
    ];
    for (const message of serverMessages) {
      expect(parseServerToRunnerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }
  });

  test('an invalid launch spec still parses, so the runner can refuse it', () => {
    const parsed = parseServerToRunnerMessage(
      JSON.stringify({ type: 'launch_request', requestId: 'r1', launch: { kind: 'shell' } })
    );
    expect(parsed).toEqual({
      kind: 'message',
      message: { type: 'launch_request', requestId: 'r1', launch: { kind: 'shell' } },
    });
  });

  test('parses the messages of scheduled task runs', () => {
    const runnerMessages: RunnerToServerMessage[] = [
      { type: 'scheduled_task_heartbeat', runId: 7 },
      { type: 'scheduled_task_result', runId: 7, ok: true, output: { summary: 'Done' } },
      { type: 'scheduled_task_result', runId: 7, ok: false, error: 'x', reportedFailure: true },
    ];
    for (const message of runnerMessages) {
      expect(parseRunnerToServerMessage(encodeRunnerMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }
    const ack: ServerToRunnerMessage = { type: 'scheduled_task_result_ack', runId: 7 };
    expect(parseServerToRunnerMessage(encodeRunnerMessage(ack))).toEqual({
      kind: 'message',
      message: ack,
    });
    for (const message of [
      { type: 'scheduled_task_heartbeat' },
      { type: 'scheduled_task_result', runId: '../7', ok: true },
      { type: 'scheduled_task_result', runId: 7 },
    ]) {
      expect(parseRunnerToServerMessage(JSON.stringify(message)).kind).toBe('invalid');
    }
  });

  test('ignores extra fields in setup messages', () => {
    const inspect = { type: 'inspect_directory', requestId: 'r1', path: '/a' };
    expect(parseServerToRunnerMessage(JSON.stringify({ ...inspect, extra: 1 }))).toEqual({
      kind: 'message',
      message: inspect,
    });
    const result = { type: 'clone_result', requestId: 'r1', ok: true, path: '/a' };
    expect(parseRunnerToServerMessage(JSON.stringify({ ...result, extra: 1 }))).toEqual({
      kind: 'message',
      message: result,
    });
  });

  test('rejects launch, directory, and clone messages without a request ID', () => {
    for (const message of [
      { type: 'launch_result', ok: true },
      { type: 'launch_result', requestId: 'r1' },
      { type: 'directory_list', ok: true },
      { type: 'directory_list', requestId: 'r1', ok: true, entries: 'a' },
      { type: 'directory_info', ok: true },
      { type: 'clone_result', ok: true },
    ]) {
      expect(parseRunnerToServerMessage(JSON.stringify(message)).kind).toBe('invalid');
    }
    for (const message of [
      { type: 'launch_request', launch: {} },
      { type: 'launch_request', requestId: '', launch: {} },
      { type: 'list_directories', path: '/' },
      { type: 'list_directories', requestId: 'r1' },
      { type: 'inspect_directory', path: '/' },
      { type: 'clone_repository', url: 'u' },
    ]) {
      expect(parseServerToRunnerMessage(JSON.stringify(message)).kind).toBe('invalid');
    }
  });

  test('parses the launch status messages', () => {
    const request = { type: 'launch_status_request' as const, requestId: 'r1' };
    const status = { type: 'launch_status' as const, requestId: 'r1', status: 'ended' as const };
    expect(parseServerToRunnerMessage(JSON.stringify(request))).toEqual({
      kind: 'message',
      message: request,
    });
    expect(parseRunnerToServerMessage(JSON.stringify(status))).toEqual({
      kind: 'message',
      message: status,
    });
    expect(parseRunnerToServerMessage(JSON.stringify({ ...status, status: 'gone' })).kind).toBe(
      'invalid'
    );
  });

  test('parses the result command messages of scheduled tasks', () => {
    const command = {
      type: 'scheduled_task_result_command',
      requestId: 'r1',
      runId: 5,
      command: 'cat',
      input: '{}\n',
      path: '/home/me/notes',
      taskName: 'Daily',
    };
    expect(parseServerToRunnerMessage(JSON.stringify(command))).toEqual({
      kind: 'message',
      message: command,
    });
    const done = {
      type: 'scheduled_task_result_command_done',
      requestId: 'r1',
      runId: 5,
      exitCode: 0,
      output: 'ok',
      error: null,
    };
    for (const message of [done, { ...done, exitCode: null, output: '', error: 'Too long' }]) {
      expect(parseRunnerToServerMessage(JSON.stringify(message))).toEqual({
        kind: 'message',
        message,
      });
    }
    for (const change of [{ requestId: undefined }, { path: undefined }, { command: '' }]) {
      const message = JSON.stringify({ ...command, ...change });
      expect(parseServerToRunnerMessage(message).kind).toBe('invalid');
    }
    for (const change of [{ requestId: '' }, { exitCode: undefined }, { runId: 0 }]) {
      const message = JSON.stringify({ ...done, ...change });
      expect(parseRunnerToServerMessage(message).kind).toBe('invalid');
    }
  });

  test('relay messages are unknown in the wrong direction', () => {
    expect(parseServerToRunnerMessage('{"type":"session_frame"}')).toEqual({
      kind: 'unknown',
      type: 'session_frame',
    });
    expect(parseRunnerToServerMessage('{"type":"session_command"}')).toEqual({
      kind: 'unknown',
      type: 'session_command',
    });
  });

  test('allows only the session commands that SessionManager sends', () => {
    expect(RELAYED_SESSION_COMMAND_TYPES.has('user_input')).toBe(true);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('pty_input')).toBe(true);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('force_end_session')).toBe(true);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('session_tools_granted')).toBe(true);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('session_tool_response')).toBe(true);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('session_tool_request')).toBe(false);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('output')).toBe(false);
    expect(RELAYED_SESSION_COMMAND_TYPES.has('session_info')).toBe(false);
  });

  test('classifies fatal close and error codes', () => {
    expect(isFatalRunnerCloseCode(RUNNER_CLOSE_CODES.unauthorized)).toBe(true);
    expect(isFatalRunnerCloseCode(RUNNER_CLOSE_CODES.incompatibleVersion)).toBe(true);
    expect(isFatalRunnerCloseCode(RUNNER_CLOSE_CODES.replaced)).toBe(false);
    expect(isFatalRunnerCloseCode(RUNNER_CLOSE_CODES.heartbeatTimeout)).toBe(false);
    expect(isFatalRunnerCloseCode(1006)).toBe(false);

    expect(isFatalRunnerErrorCode('revoked')).toBe(true);
    expect(isFatalRunnerErrorCode('unauthorized')).toBe(true);
    expect(isFatalRunnerErrorCode('incompatible_version')).toBe(true);
    expect(isFatalRunnerErrorCode('bad_message')).toBe(false);
    expect(isFatalRunnerErrorCode('host_id_mismatch')).toBe(false);
  });
});
