import { describe, expect, test } from 'vitest';

import {
  encodeRunnerMessage,
  isFatalRunnerCloseCode,
  isFatalRunnerErrorCode,
  parseRunnerToServerMessage,
  parseServerToRunnerMessage,
  RUNNER_CLOSE_CODES,
  RUNNER_PROTOCOL_VERSION,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from './protocol.js';

describe('runner protocol', () => {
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
