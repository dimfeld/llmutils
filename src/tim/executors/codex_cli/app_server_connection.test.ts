import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  AppServerRequestError,
  CodexAppServerConnection,
  TIM_CODEX_APP_SERVER_SOCKET,
} from './app_server_connection';
import { CodexDynamicToolsCompatibilityError } from './app_server_dynamic_tools.js';
import {
  runWithSessionProcessOwner,
  SessionProcessOwner,
} from '../../../common/session_process_control.js';
import {
  SessionProcessRegistry,
  SessionProcessRegistryLifecycleSink,
  toProcessId,
} from '../../../common/session_process.js';

interface MockServerPaths {
  rootDir: string;
  spawnLogPath: string;
  requestLogPath: string;
  clientResponseLogPath: string;
}

function buildSpawnEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  const firstPathEntry = extra.PATH?.split(':')[0];
  const result = {
    ...env,
    ...extra,
    ...(firstPathEntry ? { TIM_PATH: path.join(firstPathEntry, 'tim') } : {}),
  };
  if (!(TIM_CODEX_APP_SERVER_SOCKET in extra)) {
    result[TIM_CODEX_APP_SERVER_SOCKET] = '';
  }
  return result;
}

async function readJsonLines(filePath: string): Promise<any[]> {
  const content = await fs.readFile(filePath, 'utf-8');
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

async function waitFor<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    }),
  ]);
}

async function waitForCondition(
  condition: () => Promise<boolean>,
  timeoutMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupMockCodexServer(): Promise<MockServerPaths> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'app-server-conn-test-'));
  const serverPath = path.join(rootDir, 'mock_app_server.js');
  const codexPath = path.join(rootDir, 'codex');
  const spawnLogPath = path.join(rootDir, 'spawn-log.txt');
  const requestLogPath = path.join(rootDir, 'request-log.jsonl');
  const clientResponseLogPath = path.join(rootDir, 'client-response-log.jsonl');

  await fs.writeFile(spawnLogPath, '');
  await fs.writeFile(requestLogPath, '');
  await fs.writeFile(clientResponseLogPath, '');

  await fs.writeFile(
    serverPath,
    `#!/usr/bin/env bun
import * as fs from 'node:fs';

const mode = process.env.MOCK_MODE || '';
const requestLogPath = process.env.MOCK_REQUEST_LOG;
const clientResponseLogPath = process.env.MOCK_CLIENT_RESPONSE_LOG;

if (mode === 'ignore-sigterm') {
  process.on('SIGTERM', () => {});
}

function append(path, payload) {
  if (!path) return;
  fs.appendFileSync(path, JSON.stringify(payload) + '\\n');
}

const listenArgIndex = process.argv.indexOf('--listen');
const listenValue = listenArgIndex >= 0 ? process.argv[listenArgIndex + 1] : undefined;
const socketPath = listenValue?.startsWith('unix://') ? listenValue.slice('unix://'.length) : undefined;

if (!socketPath) {
  throw new Error('Expected --listen unix://SOCKET_PATH');
}

function handleMessage(send, line) {
  if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (typeof message.method === 'string') {
      append(requestLogPath, message);

      if (message.id === undefined) {
        return;
      }

      if (message.method === 'initialize') {
        if (
          mode === 'reject-initialize' ||
          (mode === 'reject-initialize-capability' && message.params?.capabilities?.experimentalApi)
        ) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32602, message: 'experimentalApi is not supported' },
          });
          return;
        }
        send({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
        return;
      }

      if (message.method === 'thread/start') {
        if (mode === 'reject-dynamic-tools' && message.params?.dynamicTools) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32602, message: 'dynamicTools is not supported' },
          });
          return;
        }
        if (mode === 'notification-and-server-request') {
          send({ jsonrpc: '2.0', method: 'thread/started', params: { threadId: 'thread-notify' } });
          send({
            jsonrpc: '2.0',
            id: 900,
            method: 'item/commandExecution/requestApproval',
            params: { command: 'git status' },
          });
        }
        if (mode === 'permissions-server-request') {
          send({
            jsonrpc: '2.0',
            id: 902,
            method: 'item/permissions/requestApproval',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              itemId: 'call-1',
              reason: 'Select a workspace root',
              permissions: {
                fileSystem: {
                  write: ['/repo', '/shared'],
                },
              },
            },
          });
        }
        if (mode === 'mixed-owned-thread-events') {
          send({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: { threadId: 'external-thread', item: { type: 'agentMessage', text: 'wrong' } },
          });
          send({
            jsonrpc: '2.0',
            id: 903,
            method: 'item/permissions/requestApproval',
            params: {
              threadId: 'external-thread',
              turnId: 'turn-external',
              itemId: 'call-external',
              permissions: {
                fileSystem: {
                  write: ['/external'],
                },
              },
            },
          });
        }
        if (mode === 'delayed-server-request') {
          send({
            jsonrpc: '2.0',
            id: 901,
            method: 'item/commandExecution/requestApproval',
            params: { command: 'npm test' },
          });
        }
        if (mode === 'dynamic-server-request') {
          send({
            jsonrpc: '2.0',
            id: 905,
            method: 'item/tool/call',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              callId: 'call-1',
              tool: 'ListTimAgents',
              arguments: {},
            },
          });
        }

        const response =
          mode === 'v2-result-shapes'
            ? { jsonrpc: '2.0', id: message.id, result: { thread: { id: 'thread-1' } } }
            : { jsonrpc: '2.0', id: message.id, result: { threadId: 'thread-1' } };
        if (mode === 'out-of-order') {
          setTimeout(() => send(response), 30);
        } else {
          send(response);
        }
        if (mode === 'mixed-owned-thread-events') {
          setTimeout(() => {
            send({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: { threadId: 'thread-1', item: { type: 'agentMessage', text: 'right' } },
            });
            send({
              jsonrpc: '2.0',
              id: 904,
              method: 'item/permissions/requestApproval',
              params: {
                threadId: 'thread-1',
                turnId: 'turn-1',
                itemId: 'call-1',
                permissions: {
                  fileSystem: {
                    write: ['/repo'],
                  },
                },
              },
            });
          }, 10);
        }
        return;
      }

      if (message.method === 'thread/resume') {
        const { threadId } = message.params;
        if (threadId === 'missing-thread') {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32600, message: 'no rollout found for thread id ' + threadId },
          });
          return;
        }
        const returnedId = threadId === 'swapped-thread' ? 'other-thread' : threadId;
        // A notification of the resumed thread can arrive before the response.
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: { threadId, item: { type: 'contextCompaction', id: 'compaction-1' } },
        });
        send({ jsonrpc: '2.0', id: message.id, result: { thread: { id: returnedId } } });
        return;
      }

      if (message.method === 'turn/start') {
        const response =
          mode === 'v2-result-shapes'
            ? { jsonrpc: '2.0', id: message.id, result: { turn: { id: 'turn-1' } } }
            : { jsonrpc: '2.0', id: message.id, result: { turnId: 'turn-1' } };
        if (mode === 'out-of-order') {
          setTimeout(() => send(response), 5);
        } else {
          send(response);
        }
        return;
      }

      if (message.method === 'turn/steer') {
        if (mode === 'no-turn-steer-response') {
          return;
        }
        if (mode === 'error-turn-steer') {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32001, message: 'turn steer denied' },
          });
          return;
        }
        if (mode === 'exit-before-response') {
          setTimeout(() => process.exit(77), 20);
          return;
        }
        send({ jsonrpc: '2.0', id: message.id, result: { turnId: 'turn-steer-1' } });
        return;
      }

      if (message.method === 'turn/interrupt') {
        send({ jsonrpc: '2.0', id: message.id, result: {} });
        return;
      }

      if (message.method === 'account/rateLimits/read') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            rateLimits: {
              primary: {
                usedPercent: 25,
                windowDurationMins: 15,
                resetsAt: 1730947200,
              },
              secondary: null,
            },
          },
        });
        return;
      }

      send({ jsonrpc: '2.0', id: message.id, result: {} });
      return;
    }

    if (message.id !== undefined) {
      append(clientResponseLogPath, message);
    }
}

const server = Bun.serve({
  unix: socketPath,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response('Expected websocket upgrade', { status: 426 });
  },
  websocket: {
    message(ws, message) {
      handleMessage((payload) => ws.send(JSON.stringify(payload)), String(message));
    },
  },
});
`
  );
  await fs.chmod(serverPath, 0o755);

  await fs.writeFile(
    codexPath,
    `#!/bin/sh
{
  printf 'args:'
  for arg do
    printf '\\t%s' "$arg"
  done
  printf '\\nTIM_CODEX_APP_SERVER_SOCKET=%s\\n' "$TIM_CODEX_APP_SERVER_SOCKET"
} >> "${spawnLogPath}"
exec bun "${serverPath}" "$@"
`
  );
  await fs.chmod(codexPath, 0o755);

  return { rootDir, spawnLogPath, requestLogPath, clientResponseLogPath };
}

async function setupExternalSocketServer(socketPath: string): Promise<Bun.Server> {
  const server = Bun.serve({
    unix: socketPath,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response('Expected websocket upgrade', { status: 426 });
    },
    websocket: {
      message(ws, rawMessage) {
        const message = JSON.parse(String(rawMessage));
        if (message.id === undefined) {
          return;
        }
        if (message.method === 'initialize') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } }));
        } else if (message.method === 'thread/start') {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { threadId: 'external-thread' },
            })
          );
        } else {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
        }
      },
    },
  });
  return server;
}

describe('CodexAppServerConnection', () => {
  let mockServer: MockServerPaths;
  const originalPath = process.env.PATH;
  const originalCloseTimeout = process.env.TIM_CODEX_APP_SERVER_CLOSE_TIMEOUT_MS;
  const originalForceCloseTimeout = process.env.TIM_CODEX_APP_SERVER_FORCE_CLOSE_TIMEOUT_MS;

  beforeEach(async () => {
    mockServer = await setupMockCodexServer();
    process.env.PATH = `${mockServer.rootDir}:${originalPath ?? ''}`;
    process.env.TIM_CODEX_APP_SERVER_CLOSE_TIMEOUT_MS = '50';
    process.env.TIM_CODEX_APP_SERVER_FORCE_CLOSE_TIMEOUT_MS = '50';
  });

  afterEach(async () => {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    if (originalCloseTimeout === undefined) {
      delete process.env.TIM_CODEX_APP_SERVER_CLOSE_TIMEOUT_MS;
    } else {
      process.env.TIM_CODEX_APP_SERVER_CLOSE_TIMEOUT_MS = originalCloseTimeout;
    }
    if (originalForceCloseTimeout === undefined) {
      delete process.env.TIM_CODEX_APP_SERVER_FORCE_CLOSE_TIMEOUT_MS;
    } else {
      process.env.TIM_CODEX_APP_SERVER_FORCE_CLOSE_TIMEOUT_MS = originalForceCloseTimeout;
    }
    await fs.rm(mockServer.rootDir, { recursive: true, force: true });
  });

  test('serializes initialize/initialized/thread-start and performs handshake', async () => {
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
    });

    expect(connection.isAlive).toBe(true);
    const threadResult = await connection.threadStart({ cwd: '/repo/path', model: 'gpt-5' });
    expect(threadResult).toEqual(expect.objectContaining({ threadId: 'thread-1' }));

    const spawnLog = await fs.readFile(mockServer.spawnLogPath, 'utf8');
    expect(spawnLog).toContain('args:\tapp-server\t--listen\tunix://');
    expect(spawnLog).toMatch(/TIM_CODEX_APP_SERVER_SOCKET=.+codex\.sock/);

    const messages = await readJsonLines(mockServer.requestLogPath);
    expect(messages[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'tim',
          title: 'tim',
          version: '1.0.0',
        },
      },
    });
    expect(messages[1]).toEqual(
      expect.objectContaining({
        jsonrpc: '2.0',
        method: 'initialized',
      })
    );
    expect(messages[2]).toEqual({
      jsonrpc: '2.0',
      id: 2,
      method: 'thread/start',
      params: { cwd: '/repo/path', model: 'gpt-5' },
    });

    await connection.close();
  });

  describe('threadResume', () => {
    async function connect(notifications: unknown[] = []): Promise<CodexAppServerConnection> {
      return await CodexAppServerConnection.create({
        cwd: mockServer.rootDir,
        env: buildSpawnEnv({
          PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
          MOCK_REQUEST_LOG: mockServer.requestLogPath,
          MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
        }),
        onNotification: (method, params) => notifications.push({ method, params }),
      });
    }

    test('resumes the thread and receives its notifications, such as a compaction', async () => {
      const notifications: unknown[] = [];
      const connection = await connect(notifications);
      const params = {
        threadId: 'saved-thread',
        cwd: '/dir',
        sandbox: 'workspace-write' as const,
        approvalPolicy: 'on-request',
        developerInstructions: 'instructions',
        excludeTurns: true,
      };

      const result = await connection.threadResume(params);
      await waitForCondition(async () => notifications.length === 1, 2000, 'the compaction');

      expect(result.threadId).toBe('saved-thread');
      expect(notifications).toEqual([
        {
          method: 'item/completed',
          params: {
            threadId: 'saved-thread',
            item: { type: 'contextCompaction', id: 'compaction-1' },
          },
        },
      ]);
      const requests = await readJsonLines(mockServer.requestLogPath);
      expect(requests.filter((request) => request.method === 'thread/resume')).toEqual([
        expect.objectContaining({ params }),
      ]);
      await connection.close();
    });

    test('rejects a missing thread with the cause from Codex', async () => {
      const connection = await connect();

      await expect(connection.threadResume({ threadId: 'missing-thread' })).rejects.toThrow(
        'no rollout found for thread id missing-thread'
      );
      await connection.close();
    });

    test('rejects a different thread', async () => {
      const connection = await connect();

      await expect(connection.threadResume({ threadId: 'swapped-thread' })).rejects.toThrow(
        'thread/resume returned thread other-thread instead of swapped-thread'
      );
      await connection.close();
    });
  });

  test('opts into experimental dynamic tools only when requested', async () => {
    const dynamicTools = [
      {
        type: 'function' as const,
        name: 'ListTimAgents',
        description: 'List agents.',
        inputSchema: { type: 'object', additionalProperties: false },
      },
      {
        type: 'function' as const,
        name: 'FinishTimAgent',
        description: 'Finish work.',
        inputSchema: { type: 'object', additionalProperties: false },
      },
    ];
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      experimentalApi: true,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
      }),
    });

    await connection.threadStart({ cwd: '/repo/path', dynamicTools });

    const messages = await readJsonLines(mockServer.requestLogPath);
    expect(messages[0]?.params).toEqual({
      clientInfo: {
        name: 'tim',
        title: 'tim',
        version: '1.0.0',
      },
      capabilities: { experimentalApi: true },
    });
    expect(messages[2]?.params).toEqual({ cwd: '/repo/path', dynamicTools });

    await connection.close();
  });

  test('wraps initialization rejection for experimental dynamic tools and closes the connection', async () => {
    await expect(
      CodexAppServerConnection.create({
        cwd: mockServer.rootDir,
        experimentalApi: true,
        env: buildSpawnEnv({
          PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
          MOCK_MODE: 'reject-initialize-capability',
          MOCK_REQUEST_LOG: mockServer.requestLogPath,
        }),
      })
    ).rejects.toMatchObject({
      name: 'CodexDynamicToolsCompatibilityError',
      message: expect.stringContaining('does not support experimental dynamic tools'),
      cause: expect.objectContaining({ message: expect.stringContaining('experimentalApi') }),
    });
  });

  test('preserves app-server spawn failures when dynamic tools are requested', async () => {
    const failure = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      experimentalApi: true,
      env: buildSpawnEnv({
        PATH: path.join(mockServer.rootDir, 'missing-codex-bin'),
        MOCK_MODE: 'unused',
      }),
    }).catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(CodexDynamicToolsCompatibilityError);
    expect(failure).toMatchObject({ code: 'ENOENT' });
  });

  test('preserves inherited app-server socket failures when dynamic tools are requested', async () => {
    const missingSocketPath = path.join(mockServer.rootDir, 'missing', 'codex.sock');
    const failure = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      experimentalApi: true,
      env: buildSpawnEnv({ [TIM_CODEX_APP_SERVER_SOCKET]: missingSocketPath }),
    }).catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(CodexDynamicToolsCompatibilityError);
    expect(failure).toMatchObject({ code: 'ENOENT' });
  }, 7_000);

  test('preserves ordinary initialization errors when experimental tools are not requested', async () => {
    await expect(
      CodexAppServerConnection.create({
        cwd: mockServer.rootDir,
        env: buildSpawnEnv({
          PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
          MOCK_MODE: 'reject-initialize',
          MOCK_REQUEST_LOG: mockServer.requestLogPath,
        }),
      })
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('experimentalApi is not supported'),
    });
  });

  test('connects to inherited app-server socket without spawning codex', async () => {
    const socketDir = await fs.mkdtemp(path.join(os.tmpdir(), 'app-server-inherited-'));
    const socketPath = path.join(socketDir, 'codex.sock');
    const server = await setupExternalSocketServer(socketPath);
    const spawnSpy = vi.spyOn(Bun, 'spawn');

    try {
      const connection = await CodexAppServerConnection.create({
        cwd: mockServer.rootDir,
        env: buildSpawnEnv({
          PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
          [TIM_CODEX_APP_SERVER_SOCKET]: socketPath,
        }),
      });

      const threadResult = await connection.threadStart({});
      expect(threadResult.threadId).toBe('external-thread');
      expect(connection.pid).toBeUndefined();
      expect(spawnSpy).not.toHaveBeenCalled();

      await connection.close();
    } finally {
      spawnSpy.mockRestore();
      server.stop(true);
      await fs.rm(socketDir, { recursive: true, force: true });
    }
  });

  test('privateOwner ignores an inherited socket and starts a labeled private server', async () => {
    const inheritedSocketDir = await fs.mkdtemp(path.join(os.tmpdir(), 'app-server-private-'));
    const inheritedSocketPath = path.join(inheritedSocketDir, 'inherited.sock');
    const inheritedServer = await setupExternalSocketServer(inheritedSocketPath);
    const registry = new SessionProcessRegistry({ sessionId: 'private-owner-session' });
    const ownerProcessId = toProcessId('private-owner-process');
    if (!ownerProcessId) throw new Error('Invalid private-owner process ID');
    registry.register({ processId: ownerProcessId, kind: 'tim', label: 'private owner' });
    const owner = new SessionProcessOwner({
      sessionId: 'private-owner-session',
      ownerProcessId,
      lifecycleSink: new SessionProcessRegistryLifecycleSink(registry),
    });

    try {
      const connection = await runWithSessionProcessOwner(owner, () =>
        CodexAppServerConnection.create({
          cwd: mockServer.rootDir,
          privateOwner: true,
          sessionProcessLabel: 'Codex app-server (private-worker)',
          env: buildSpawnEnv({
            PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
            [TIM_CODEX_APP_SERVER_SOCKET]: inheritedSocketPath,
            MOCK_REQUEST_LOG: mockServer.requestLogPath,
          }),
        })
      );

      expect(connection.pid).toEqual(expect.any(Number));
      expect((await connection.threadStart({})).threadId).toBe('thread-1');
      expect(await fs.readFile(mockServer.spawnLogPath, 'utf8')).toContain(
        'args:\tapp-server\t--listen\tunix://'
      );
      const appServerNode = registry
        .getSnapshot()
        .find((node) => node.label === 'Codex app-server (private-worker)');
      expect(appServerNode).toMatchObject({
        kind: 'executor',
        control: 'both',
        state: 'running',
        pid: expect.any(Number),
      });
      await connection.close();
      expect(registry.get(appServerNode!.processId)).toMatchObject({ state: 'exited' });
    } finally {
      owner.dispose();
      inheritedServer.stop(true);
      await fs.rm(inheritedSocketDir, { recursive: true, force: true });
    }
  });

  test('correlates out-of-order responses by id', async () => {
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'out-of-order',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
    });

    const [threadResult, turnResult] = await Promise.all([
      connection.threadStart({}),
      connection.turnStart({
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'hello' }],
      }),
    ]);

    expect(threadResult.threadId).toBe('thread-1');
    expect(turnResult.turnId).toBe('turn-1');

    await connection.close();
  });

  test('normalizes v2 thread/turn result shapes to threadId/turnId', async () => {
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'v2-result-shapes',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
    });

    const threadResult = await connection.threadStart({});
    const turnResult = await connection.turnStart({
      threadId: threadResult.threadId,
      input: [{ type: 'text', text: 'hello' }],
    });

    expect(threadResult.threadId).toBe('thread-1');
    expect(turnResult.turnId).toBe('turn-1');

    await connection.close();
  });

  test('rejects request promises when response is an error', async () => {
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'error-turn-steer',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
    });

    await expect(
      connection.turnSteer({
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'continue' }],
      })
    ).rejects.toBeInstanceOf(AppServerRequestError);
    await expect(
      connection.turnSteer({
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'continue' }],
      })
    ).rejects.toMatchObject({
      code: -32001,
      message: expect.stringContaining('turn steer denied'),
    });
    await expect(
      connection.turnSteer({
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'continue' }],
      })
    ).rejects.toMatchObject({
      message: expect.stringContaining('request method=turn/steer'),
    });

    await connection.close();
  });

  test('dispatches notifications and server requests and sends server-request responses', async () => {
    const notifications: Array<{ method: string; params: unknown }> = [];
    const serverRequests: Array<{ method: string; id: number; params: unknown }> = [];
    let resolveNotification: (() => void) | undefined;
    let resolveServerRequest: (() => void) | undefined;
    const notificationSeen = new Promise<void>((resolve) => {
      resolveNotification = resolve;
    });
    const serverRequestSeen = new Promise<void>((resolve) => {
      resolveServerRequest = resolve;
    });

    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'notification-and-server-request',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onNotification: (method, params) => {
        notifications.push({ method, params });
        if (method === 'thread/started') {
          resolveNotification?.();
        }
      },
      onServerRequest: async (method, id, params) => {
        serverRequests.push({ method, id, params });
        if (method === 'item/commandExecution/requestApproval' && id === 900) {
          resolveServerRequest?.();
        }
        return { decision: 'accept' };
      },
    });

    await connection.threadStart({});
    await waitFor(notificationSeen, 1_000, 'thread/started notification');
    await waitFor(serverRequestSeen, 1_000, 'approval server request');

    expect(notifications).toContainEqual(
      expect.objectContaining({
        method: 'thread/started',
      })
    );
    expect(serverRequests).toContainEqual(
      expect.objectContaining({
        method: 'item/commandExecution/requestApproval',
        id: 900,
      })
    );

    await waitForCondition(
      async () => {
        const lines = await readJsonLines(mockServer.clientResponseLogPath);
        return lines.some((line) => line.id === 900 && line.result?.decision === 'accept');
      },
      1_000,
      'approval response write'
    );

    const clientResponses = await readJsonLines(mockServer.clientResponseLogPath);
    expect(clientResponses).toContainEqual(
      expect.objectContaining({
        id: 900,
        result: { decision: 'accept' },
      })
    );

    await connection.close();
  });

  test('waits for pending thread ownership before dispatching dynamic tool requests', async () => {
    const serverRequests: Array<{ method: string; id: number; params: unknown }> = [];
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'dynamic-server-request',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onServerRequest: async (method, id, params) => {
        serverRequests.push({ method, id, params });
        return {
          contentItems: [{ type: 'inputText', text: 'list result' }],
          success: true,
        };
      },
    });

    await connection.threadStart({});
    await waitForCondition(
      async () => {
        const lines = await readJsonLines(mockServer.clientResponseLogPath);
        return lines.some(
          (line) =>
            line.id === 905 &&
            line.result?.success === true &&
            line.result?.contentItems?.[0]?.text === 'list result'
        );
      },
      1_000,
      'dynamic tool response'
    );

    expect(serverRequests).toEqual([
      expect.objectContaining({ method: 'item/tool/call', id: 905 }),
    ]);
    await connection.close();
  });

  test('forwards permission approval request results without reshaping them', async () => {
    const serverRequests: Array<{ method: string; id: number; params: unknown }> = [];
    let resolveServerRequest: (() => void) | undefined;
    const serverRequestSeen = new Promise<void>((resolve) => {
      resolveServerRequest = resolve;
    });

    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'permissions-server-request',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onServerRequest: async (method, id, params) => {
        serverRequests.push({ method, id, params });
        if (method === 'item/permissions/requestApproval' && id === 902) {
          resolveServerRequest?.();
        }
        return {
          scope: 'session',
          permissions: {
            fileSystem: {
              write: ['/repo'],
            },
          },
        };
      },
    });

    await connection.threadStart({});
    await waitFor(serverRequestSeen, 1_000, 'permissions approval server request');

    expect(serverRequests).toContainEqual(
      expect.objectContaining({
        method: 'item/permissions/requestApproval',
        id: 902,
      })
    );

    await waitForCondition(
      async () => {
        const lines = await readJsonLines(mockServer.clientResponseLogPath);
        return lines.some(
          (line) =>
            line.id === 902 &&
            line.result?.scope === 'session' &&
            Array.isArray(line.result?.permissions?.fileSystem?.write)
        );
      },
      1_000,
      'permissions approval response write'
    );

    const clientResponses = await readJsonLines(mockServer.clientResponseLogPath);
    expect(clientResponses).toContainEqual(
      expect.objectContaining({
        id: 902,
        result: {
          scope: 'session',
          permissions: {
            fileSystem: {
              write: ['/repo'],
            },
          },
        },
      })
    );

    await connection.close();
  });

  test('ignores notifications and server requests for threads it did not create', async () => {
    const notifications: Array<{ method: string; params: unknown }> = [];
    const serverRequests: Array<{ method: string; id: number; params: unknown }> = [];

    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'mixed-owned-thread-events',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onNotification: (method, params) => {
        notifications.push({ method, params });
      },
      onServerRequest: async (method, id, params) => {
        serverRequests.push({ method, id, params });
        return { decision: 'accept' };
      },
    });

    await connection.threadStart({});
    await waitForCondition(
      async () => {
        const lines = await readJsonLines(mockServer.clientResponseLogPath);
        return (
          lines.some((line) => line.id === 903 && line.error?.message?.includes('unowned')) &&
          lines.some((line) => line.id === 904 && line.result?.decision === 'accept')
        );
      },
      1_000,
      'owned and unowned server-request responses'
    );

    expect(notifications).toEqual([
      {
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          item: { type: 'agentMessage', text: 'right' },
        },
      },
    ]);
    expect(serverRequests).toEqual([
      expect.objectContaining({
        method: 'item/permissions/requestApproval',
        id: 904,
        params: expect.objectContaining({ threadId: 'thread-1' }),
      }),
    ]);

    const clientResponses = await readJsonLines(mockServer.clientResponseLogPath);
    expect(clientResponses).toContainEqual(
      expect.objectContaining({
        id: 903,
        error: expect.objectContaining({
          message: expect.stringContaining('unowned thread: external-thread'),
        }),
      })
    );

    await connection.close();
  });

  test('rejects pending requests when subprocess exits unexpectedly', async () => {
    const exits: Array<{ exitCode: number; signal?: NodeJS.Signals }> = [];
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'exit-before-response',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onExit: (info) => {
        exits.push(info);
      },
    });

    const pending = connection.turnSteer({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'continue' }],
    });

    await expect(pending).rejects.toThrow(/connection closed/i);
    await waitForCondition(async () => exits.length > 0, 1_000, 'app-server process exit callback');
    expect(exits).toEqual([{ exitCode: 77, signal: undefined }]);
    expect(connection.isAlive).toBe(false);

    await connection.close();
  });

  test('close rejects pending requests without waiting for socket shutdown', async () => {
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'no-turn-steer-response',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
    });

    const pending = connection.turnSteer({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'continue' }],
    });
    const pendingRejection = expect(pending).rejects.toThrow(/connection closed/i);
    await waitForCondition(
      async () => {
        const lines = await readJsonLines(mockServer.requestLogPath);
        return lines.some((line) => line.method === 'turn/steer');
      },
      1_000,
      'turn/steer request'
    );

    await expect(connection.close()).resolves.toBeUndefined();
    await pendingRejection;
  });

  test('close force-kills spawned app-server when graceful shutdown stalls', async () => {
    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'ignore-sigterm',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
    });

    await expect(connection.close()).resolves.toBeUndefined();
    expect(connection.isAlive).toBe(false);
  });

  test('turns account/rateLimits/read responses into updated notifications', async () => {
    const notifications: Array<{ method: string; params: unknown }> = [];

    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onNotification: (method, params) => {
        notifications.push({ method, params });
      },
    });

    await connection.threadStart({});
    await expect(connection.readRateLimits()).resolves.toEqual(
      expect.objectContaining({
        rateLimits: expect.objectContaining({
          primary: expect.objectContaining({
            usedPercent: 25,
          }),
        }),
      })
    );

    expect(notifications).toContainEqual(
      expect.objectContaining({
        method: 'account/rateLimits/updated',
        params: expect.objectContaining({
          rateLimits: expect.objectContaining({
            primary: expect.objectContaining({
              usedPercent: 25,
            }),
          }),
        }),
      })
    );

    await connection.close();
  });

  test('does not write server-request responses after close during async approval', async () => {
    let resolveApproval: (() => void) | undefined;
    const approvalStarted = new Promise<void>((resolve) => {
      resolveApproval = resolve;
    });

    const connection = await CodexAppServerConnection.create({
      cwd: mockServer.rootDir,
      env: buildSpawnEnv({
        PATH: `${mockServer.rootDir}:${process.env.PATH ?? ''}`,
        MOCK_MODE: 'delayed-server-request',
        MOCK_REQUEST_LOG: mockServer.requestLogPath,
        MOCK_CLIENT_RESPONSE_LOG: mockServer.clientResponseLogPath,
      }),
      onServerRequest: async () => {
        await approvalStarted;
        return { decision: 'accept' };
      },
    });

    await connection.threadStart({});
    await Bun.sleep(25);
    await connection.close();
    resolveApproval?.();

    await Bun.sleep(25);
    const responses = await readJsonLines(mockServer.clientResponseLogPath);
    expect(responses.some((line) => line.id === 901)).toBe(false);
  });
});
