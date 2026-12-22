import { afterEach, describe, expect, test, vi } from 'vitest';
import * as net from 'node:net';
import * as fs from 'node:fs/promises';
import { setupPermissionsMcp, validateClaudeAgentToolContext } from './permissions_mcp_setup.js';
import {
  CLAUDE_AGENT_TOOL_NAMES,
  CLAUDE_MCP_SERVER_NAME,
  CLAUDE_ORCHESTRATOR_TOOL_NAMES,
  CLAUDE_SUBAGENT_TOOL_NAMES,
  createClaudeAgentToolDispatcher,
  type ClaudeAgentToolName,
  type ClaudeAgentToolContext,
} from './claude_mcp_protocol.js';
import type { AgentManager } from '../../agent_messaging/agent_manager.js';
import { END_SESSION_TOOL_NAME, END_SESSION_TOOL_RESULT_TEXT } from '../shared/end_session_tool.js';
import { SHOW_IMAGE_TOOL_NAME } from '../shared/show_image_tool.js';
import type { AgentId, AgentName } from '../../agent_messaging/agent_names.js';

type TestSocket = {
  readonly socket: net.Socket;
  readonly responses: Promise<Record<string, unknown>[]>;
};

function identity(role: 'orchestrator' | 'subagent'): ClaudeAgentToolContext['caller'] {
  return role === 'orchestrator'
    ? {
        id: 'orchestrator-id' as AgentId,
        name: 'orchestrator' as AgentName,
        role: 'orchestrator' as const,
        executor: 'claude-code' as const,
      }
    : {
        id: 'subagent-id' as AgentId,
        name: 'worker-a' as AgentName,
        role: 'subagent' as const,
        type: 'tester' as const,
        executor: 'claude-code' as const,
      };
}

async function connectAndSend(socketPath: string, requests: unknown[]): Promise<TestSocket> {
  const socket = net.createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  const responses = new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const values: Record<string, unknown>[] = [];
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP responses')), 5000);
    socket.on('data', (data) => {
      buffer += data.toString();
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) values.push(JSON.parse(line) as Record<string, unknown>);
        newline = buffer.indexOf('\n');
      }
      if (values.length === requests.length) {
        clearTimeout(timer);
        resolve(values);
      }
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  for (const request of requests) socket.write(`${JSON.stringify(request)}\n`);
  return { socket, responses };
}

async function connectRawAndCollect(
  socketPath: string,
  writes: string[],
  responseCount: number
): Promise<TestSocket> {
  const socket = net.createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  const responses = new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const values: Record<string, unknown>[] = [];
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP responses')), 5000);
    socket.on('data', (data) => {
      buffer += data.toString();
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) values.push(JSON.parse(line) as Record<string, unknown>);
        newline = buffer.indexOf('\n');
      }
      if (values.length === responseCount) {
        clearTimeout(timer);
        resolve(values);
      }
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  for (const write of writes) socket.write(write);
  return { socket, responses };
}

describe('Claude MCP parent agent-tool router', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  test('dispatches a valid orchestrator request with trusted caller data', async () => {
    const dispatcher = {
      startAgent: vi.fn(async () => ({
        name: 'worker-a',
        id: 'worker-id',
        type: 'tester',
        executor: 'claude-code',
        state: 'starting',
      })),
      listAgents: vi.fn(async () => ({ agents: [] })),
      sendAgentMessage: vi.fn(async () => ({
        name: 'worker-a',
        messageId: 'message-id',
        delivery: 'queued',
      })),
      stopAgent: vi.fn(async () => ({ name: 'worker-a', mode: 'forced', state: 'stopping' })),
      finishAgent: vi.fn(async () => ({ state: 'finishing' })),
    };
    const context: ClaudeAgentToolContext = {
      caller: identity('orchestrator'),
      allowedTools: new Set(CLAUDE_ORCHESTRATOR_TOOL_NAMES),
      dispatcher,
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      agentToolContext: context,
    });
    cleanups.push(result.cleanup);

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'agent_tool_request',
        requestId: 'start-1',
        tool_name: 'StartTimAgent',
        input: { type: 'tester', executor: 'claude-code', initialMessage: 'test this' },
      },
    ]);
    const responses = await client.responses;

    expect(responses).toEqual([
      {
        type: 'agent_tool_response',
        requestId: 'start-1',
        success: true,
        result: {
          name: 'worker-a',
          id: 'worker-id',
          type: 'tester',
          executor: 'claude-code',
          state: 'starting',
        },
      },
    ]);
    expect(dispatcher.startAgent).toHaveBeenCalledWith(
      { id: 'orchestrator-id', role: 'orchestrator' },
      { type: 'tester', executor: 'claude-code', initialMessage: 'test this' }
    );
    expect(dispatcher.startAgent.mock.calls[0]?.[1]).not.toHaveProperty('source');
    client.socket.destroy();
  });

  test('routes a real Unix-socket request through the AgentManager adapter', async () => {
    const manager = {
      startAgent: vi.fn().mockResolvedValue({
        name: 'worker-a',
        id: 'worker-id',
        type: 'tester',
        executor: 'claude-code',
        state: 'starting',
      }),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      sendAgentMessage: vi.fn().mockResolvedValue({
        name: 'worker-a',
        messageId: 'message-id',
        delivery: 'steered',
      }),
      stopAgent: vi.fn().mockResolvedValue({
        name: 'worker-a',
        mode: 'graceful-requested',
        state: 'stopping',
      }),
      finishAgent: vi.fn().mockResolvedValue({ state: 'finishing' }),
    } as unknown as Pick<
      AgentManager,
      'startAgent' | 'listAgents' | 'sendAgentMessage' | 'stopAgent' | 'finishAgent'
    >;
    const context: ClaudeAgentToolContext = {
      caller: identity('orchestrator'),
      allowedTools: new Set(CLAUDE_ORCHESTRATOR_TOOL_NAMES),
      dispatcher: createClaudeAgentToolDispatcher(manager),
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      agentToolContext: context,
    });
    cleanups.push(result.cleanup);

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'agent_tool_request',
        requestId: 'adapter-list',
        tool_name: 'ListTimAgents',
        input: {},
      },
      {
        type: 'agent_tool_request',
        requestId: 'adapter-send',
        tool_name: 'SendTimAgentMessage',
        input: { name: 'worker-a', message: 'hello' },
      },
    ]);
    const responses = await client.responses;
    const responseById = new Map(responses.map((response) => [response.requestId, response]));

    expect(responseById.get('adapter-list')).toMatchObject({
      type: 'agent_tool_response',
      requestId: 'adapter-list',
      success: true,
      result: { agents: [] },
    });
    expect(responseById.get('adapter-send')).toMatchObject({
      type: 'agent_tool_response',
      requestId: 'adapter-send',
      success: true,
      result: { name: 'worker-a', delivery: 'steered' },
    });
    expect(manager.listAgents).toHaveBeenCalledOnce();
    expect(manager.sendAgentMessage).toHaveBeenCalledWith(
      { id: 'orchestrator-id', role: 'orchestrator' },
      { name: 'worker-a', message: 'hello' }
    );
    client.socket.destroy();
  });

  test('rejects fabricated orchestrator tools on a subagent-bound socket', async () => {
    const dispatcher = {
      startAgent: vi.fn(),
      listAgents: vi.fn(async () => ({ agents: [] })),
      sendAgentMessage: vi.fn(async () => ({
        name: 'orchestrator',
        messageId: 'message-id',
        delivery: 'steered',
      })),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(async () => ({ state: 'finishing' })),
    };
    const context: ClaudeAgentToolContext = {
      caller: identity('subagent'),
      allowedTools: new Set(CLAUDE_SUBAGENT_TOOL_NAMES),
      dispatcher,
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      agentToolContext: context,
    });
    cleanups.push(result.cleanup);

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'agent_tool_request',
        requestId: 'forged-stop',
        tool_name: 'StopTimAgent',
        input: { name: 'worker-a', force: true },
      },
      {
        type: 'agent_tool_request',
        requestId: 'forged-start',
        tool_name: 'StartTimAgent',
        input: { type: 'tester', executor: 'claude-code', initialMessage: 'nope' },
      },
    ]);
    const responses = await client.responses;

    expect(responses).toEqual([
      {
        type: 'agent_tool_response',
        requestId: 'forged-stop',
        success: false,
        error: 'Agent tool StopTimAgent is not allowed for this caller',
      },
      {
        type: 'agent_tool_response',
        requestId: 'forged-start',
        success: false,
        error: 'Agent tool StartTimAgent is not allowed for this caller',
      },
    ]);
    expect(dispatcher.stopAgent).not.toHaveBeenCalled();
    expect(dispatcher.startAgent).not.toHaveBeenCalled();
    client.socket.destroy();
  });

  test.each([
    {
      role: 'orchestrator' as const,
      allowedTools: CLAUDE_ORCHESTRATOR_TOOL_NAMES,
      forbiddenTools: ['FinishTimAgent'] as const,
    },
    {
      role: 'subagent' as const,
      allowedTools: CLAUDE_SUBAGENT_TOOL_NAMES,
      forbiddenTools: ['StartTimAgent', 'StopTimAgent'] as const,
    },
  ])(
    '$role receives exactly its role-authorized tool set',
    async ({ role, allowedTools, forbiddenTools }) => {
      const dispatcher = {
        startAgent: vi.fn(async () => ({
          name: 'worker-a',
          id: 'worker-id',
          type: 'tester',
          executor: 'claude-code',
          state: 'starting',
        })),
        listAgents: vi.fn(async () => ({ agents: [] })),
        sendAgentMessage: vi.fn(async () => ({
          name: 'worker-a',
          messageId: 'message-id',
          delivery: 'queued',
        })),
        stopAgent: vi.fn(async () => ({ name: 'worker-a', mode: 'forced', state: 'stopping' })),
        finishAgent: vi.fn(async () => ({ state: 'finishing' })),
      };
      const context: ClaudeAgentToolContext = {
        caller: identity(role),
        allowedTools: new Set(allowedTools),
        dispatcher,
      };
      const result = await setupPermissionsMcp({
        allowedTools: [],
        interactiveApprovalEnabled: false,
        agentToolContext: context,
      });
      cleanups.push(result.cleanup);

      const inputs: Record<ClaudeAgentToolName, unknown> = {
        StartTimAgent: { type: 'tester', executor: 'claude-code', initialMessage: 'start' },
        ListTimAgents: {},
        SendTimAgentMessage: { name: 'orchestrator', message: 'hello' },
        StopTimAgent: { name: 'worker-a' },
        FinishTimAgent: { message: 'done' },
      };
      const client = await connectAndSend(
        pathFor(result),
        CLAUDE_AGENT_TOOL_NAMES.map((toolName) => ({
          type: 'agent_tool_request',
          requestId: `role-${toolName}`,
          tool_name: toolName,
          input: inputs[toolName],
        }))
      );
      const responses = await client.responses;
      const responseById = new Map(responses.map((response) => [response.requestId, response]));

      expect(responses).toHaveLength(CLAUDE_AGENT_TOOL_NAMES.length);
      for (const toolName of allowedTools) {
        expect(responseById.get(`role-${toolName}`)).toMatchObject({
          type: 'agent_tool_response',
          requestId: `role-${toolName}`,
          success: true,
        });
      }
      for (const toolName of forbiddenTools) {
        expect(responseById.get(`role-${toolName}`)).toEqual({
          type: 'agent_tool_response',
          requestId: `role-${toolName}`,
          success: false,
          error: `Agent tool ${toolName} is not allowed for this caller`,
        });
      }
      for (const toolName of forbiddenTools) {
        const method = {
          StartTimAgent: dispatcher.startAgent,
          StopTimAgent: dispatcher.stopAgent,
          FinishTimAgent: dispatcher.finishAgent,
        }[toolName];
        expect(method).not.toHaveBeenCalled();
      }
      client.socket.destroy();
    }
  );

  test.each([
    {
      role: 'orchestrator' as const,
      forbiddenTool: 'FinishTimAgent' as const,
    },
    {
      role: 'subagent' as const,
      forbiddenTool: 'StartTimAgent' as const,
    },
  ])('$role context rejects a role-forbidden allowed tool', ({ role, forbiddenTool }) => {
    const context: ClaudeAgentToolContext = {
      caller: identity(role),
      allowedTools: new Set([forbiddenTool]),
      dispatcher: {
        startAgent: vi.fn(),
        listAgents: vi.fn(),
        sendAgentMessage: vi.fn(),
        stopAgent: vi.fn(),
        finishAgent: vi.fn(),
      },
    };

    expect(() => validateClaudeAgentToolContext(context)).toThrow(
      `Claude agent tool ${forbiddenTool} is not allowed for ${role} callers`
    );
  });

  test('returns manager errors without changing the permission path', async () => {
    const dispatcher = {
      startAgent: vi.fn(),
      listAgents: vi.fn(async () => ({ agents: [] })),
      sendAgentMessage: vi.fn(async () => {
        throw new Error('AgentManager rejected SendTimAgentMessage');
      }),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
    };
    const context: ClaudeAgentToolContext = {
      caller: identity('orchestrator'),
      allowedTools: new Set(CLAUDE_ORCHESTRATOR_TOOL_NAMES),
      dispatcher,
    };
    const coordinator = {
      enqueue: vi.fn(),
      cancelRequester: vi.fn(),
      dispose: vi.fn(),
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      agentToolContext: context,
      permissionPromptCoordinator: coordinator,
    });
    cleanups.push(result.cleanup);

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'agent_tool_request',
        requestId: 'manager-error',
        tool_name: 'SendTimAgentMessage',
        input: { name: 'worker-a', message: 'hello' },
      },
      {
        type: 'permission_request',
        requestId: 'permission-denied',
        tool_name: 'Read',
        input: {},
      },
    ]);
    const responses = await client.responses;
    const responseById = new Map(responses.map((response) => [response.requestId, response]));

    expect(responseById.get('manager-error')).toEqual({
      type: 'agent_tool_response',
      requestId: 'manager-error',
      success: false,
      error: 'AgentManager rejected SendTimAgentMessage',
    });
    expect(responseById.get('permission-denied')).toEqual({
      type: 'permission_response',
      requestId: 'permission-denied',
      approved: false,
    });
    expect(dispatcher.sendAgentMessage).toHaveBeenCalledWith(
      { id: 'orchestrator-id', role: 'orchestrator' },
      { name: 'worker-a', message: 'hello' }
    );
    expect(coordinator.enqueue).not.toHaveBeenCalled();
    client.socket.destroy();
  });

  test('interleaves an auto-approved permission request with an agent-tool request', async () => {
    const dispatcher = {
      startAgent: vi.fn(),
      listAgents: vi.fn(async () => ({ agents: [] })),
      sendAgentMessage: vi.fn(),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
    };
    const context: ClaudeAgentToolContext = {
      caller: identity('orchestrator'),
      allowedTools: new Set(CLAUDE_ORCHESTRATOR_TOOL_NAMES),
      dispatcher,
    };
    const result = await setupPermissionsMcp({
      allowedTools: ['Read'],
      interactiveApprovalEnabled: true,
      agentToolContext: context,
    });
    cleanups.push(result.cleanup);

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'agent_tool_request',
        requestId: 'interleave-agent',
        tool_name: 'ListTimAgents',
        input: {},
      },
      {
        type: 'permission_request',
        requestId: 'interleave-permission',
        tool_name: 'Read',
        input: {},
      },
    ]);
    const responses = await client.responses;
    const responseById = new Map(responses.map((response) => [response.requestId, response]));

    expect(responseById.get('interleave-agent')).toEqual({
      type: 'agent_tool_response',
      requestId: 'interleave-agent',
      success: true,
      result: { agents: [] },
    });
    expect(responseById.get('interleave-permission')).toEqual({
      type: 'permission_response',
      requestId: 'interleave-permission',
      approved: true,
    });
    expect(dispatcher.listAgents).toHaveBeenCalledOnce();
    client.socket.destroy();
  });

  test('ignores malformed and oversized frames without dispatching them', async () => {
    const dispatcher = {
      startAgent: vi.fn(),
      listAgents: vi.fn(async () => ({ agents: [] })),
      sendAgentMessage: vi.fn(async () => ({
        name: 'worker-a',
        messageId: 'message-id',
        delivery: 'queued',
      })),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
    };
    const context: ClaudeAgentToolContext = {
      caller: identity('orchestrator'),
      allowedTools: new Set(CLAUDE_ORCHESTRATOR_TOOL_NAMES),
      dispatcher,
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      agentToolContext: context,
    });
    cleanups.push(result.cleanup);

    const client = await connectRawAndCollect(
      pathFor(result),
      [
        '{not-json}\n',
        `${'x'.repeat(1024 * 1024 + 1)}\n`,
        `${JSON.stringify({
          type: 'agent_tool_request',
          requestId: 'valid-after-invalid',
          tool_name: 'ListTimAgents',
          input: {},
        })}\n`,
      ],
      1
    );
    const responses = await client.responses;

    expect(responses).toEqual([
      {
        type: 'agent_tool_response',
        requestId: 'valid-after-invalid',
        success: true,
        result: { agents: [] },
      },
    ]);
    expect(dispatcher.listAgents).toHaveBeenCalledTimes(1);
    client.socket.destroy();
  });

  test('returns a correlated error for an oversized request and keeps the socket usable', async () => {
    const dispatcher = {
      startAgent: vi.fn(),
      listAgents: vi.fn(async () => ({ agents: [] })),
      sendAgentMessage: vi.fn(),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
    };
    const context: ClaudeAgentToolContext = {
      caller: identity('orchestrator'),
      allowedTools: new Set(CLAUDE_ORCHESTRATOR_TOOL_NAMES),
      dispatcher,
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      agentToolContext: context,
    });
    cleanups.push(result.cleanup);

    const oversized = JSON.stringify({
      requestId: 'oversized-agent',
      type: 'agent_tool_request',
      tool_name: 'SendTimAgentMessage',
      input: { name: 'orchestrator', message: 'x'.repeat(1024 * 1024) },
    });
    const client = await connectRawAndCollect(
      pathFor(result),
      [
        `${oversized}\n`,
        `${JSON.stringify({
          requestId: 'after-oversized',
          type: 'agent_tool_request',
          tool_name: 'ListTimAgents',
          input: {},
        })}\n`,
      ],
      2
    );
    const responses = await client.responses;

    expect(responses).toContainEqual({
      type: 'agent_tool_response',
      requestId: 'oversized-agent',
      success: false,
      error: 'Claude MCP request exceeded the maximum JSON line size',
    });
    expect(responses).toContainEqual({
      type: 'agent_tool_response',
      requestId: 'after-oversized',
      success: true,
      result: { agents: [] },
    });
    expect(dispatcher.listAgents).toHaveBeenCalledOnce();
    client.socket.destroy();
  });

  test('denies an oversized permission request and keeps the bridge usable', async () => {
    const result = await setupPermissionsMcp({
      allowedTools: ['Read'],
      interactiveApprovalEnabled: true,
    });
    cleanups.push(result.cleanup);

    const oversized = JSON.stringify({
      requestId: 'oversized-permission',
      type: 'permission_request',
      tool_name: 'Read',
      input: { payload: 'x'.repeat(1024 * 1024) },
    });
    const client = await connectRawAndCollect(
      pathFor(result),
      [
        `${oversized}\n`,
        `${JSON.stringify({
          requestId: 'permission-after-oversized',
          type: 'permission_request',
          tool_name: 'Read',
          input: {},
        })}\n`,
      ],
      2
    );
    const responses = await client.responses;

    expect(responses).toContainEqual({
      type: 'permission_response',
      requestId: 'oversized-permission',
      approved: false,
    });
    expect(responses).toContainEqual({
      type: 'permission_response',
      requestId: 'permission-after-oversized',
      approved: true,
    });
    client.socket.destroy();
  });

  test('makes cleanup idempotent and cancels an open requester once', async () => {
    const cancelled: string[] = [];
    const coordinator = {
      enqueue: vi.fn(),
      cancelRequester: vi.fn((token: string) => cancelled.push(token)),
      dispose: vi.fn(),
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      permissionPromptCoordinator: coordinator,
    });

    const socket = net.createConnection(pathFor(result));
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const closeSpy = vi.spyOn(result.socketServer, 'close');

    await Promise.all([result.cleanup(), result.cleanup()]);

    expect(cancelled).toHaveLength(1);
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(result.socketServer.listening).toBe(false);
    if (!socket.destroyed) {
      await new Promise<void>((resolve) => socket.once('close', resolve));
    }
    expect(socket.destroyed).toBe(true);
    await expect(fs.access(result.tempDir)).rejects.toThrow();
    socket.destroy();
  });

  test('releases sockets, server, and temp files when requester cancellation throws', async () => {
    const coordinator = {
      enqueue: vi.fn(),
      cancelRequester: vi.fn(() => {
        throw new Error('cancel failed');
      }),
      dispose: vi.fn(),
    };
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      permissionPromptCoordinator: coordinator,
    });

    const socket = net.createConnection(pathFor(result));
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });

    await expect(result.cleanup()).rejects.toThrow('cancel failed');

    expect(result.socketServer.listening).toBe(false);
    if (!socket.destroyed) {
      await new Promise<void>((resolve) => socket.once('close', resolve));
    }
    expect(socket.destroyed).toBe(true);
    await expect(fs.access(result.tempDir)).rejects.toThrow();
  });

  test('cancels each requester token when its client socket exits', async () => {
    const cancelled: string[] = [];
    const coordinator = {
      enqueue: vi.fn(async <T>(request: { run: (signal: AbortSignal) => Promise<T> }) =>
        request.run(new AbortController().signal)
      ),
      cancelRequester: vi.fn((token: string) => cancelled.push(token)),
      dispose: vi.fn(),
    };
    const result = await setupPermissionsMcp({
      allowedTools: ['Read'],
      permissionPromptCoordinator: coordinator,
    });
    cleanups.push(result.cleanup);

    const first = net.createConnection(pathFor(result));
    const second = net.createConnection(pathFor(result));
    await Promise.all(
      [first, second].map(
        (socket) =>
          new Promise<void>((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
          })
      )
    );
    first.end();
    second.end();
    await waitFor(() => cancelled.length === 2);

    expect(cancelled).toHaveLength(2);
    expect(new Set(cancelled).size).toBe(2);
  });
});

describe('Claude MCP parent session-tool router', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function readChildManifest(tempDir: string): Promise<unknown> {
    const config = JSON.parse(await fs.readFile(`${tempDir}/mcp-config.json`, 'utf8')) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    const manifest = config.mcpServers[CLAUDE_MCP_SERVER_NAME]?.args[3];
    return manifest === undefined ? undefined : JSON.parse(manifest);
  }

  test('routes a valid EndTimSession request to the trusted handler', async () => {
    const endSessionHandler = vi.fn();
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      endSessionHandler,
    });
    cleanups.push(result.cleanup);

    expect(await readChildManifest(result.tempDir)).toMatchObject({
      interactiveApprovalEnabled: false,
      agentToolNames: [],
      endSessionToolEnabled: true,
    });

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'session_tool_request',
        requestId: 'end-1',
        tool_name: END_SESSION_TOOL_NAME,
        input: { reason: 'All fixes are pushed' },
      },
      {
        type: 'session_tool_request',
        requestId: 'end-invalid',
        tool_name: END_SESSION_TOOL_NAME,
        input: { reason: 'ok', extra: true },
      },
    ]);
    const responses = await client.responses;
    const responseById = new Map(responses.map((response) => [response.requestId, response]));

    expect(responseById.get('end-1')).toEqual({
      type: 'session_tool_response',
      requestId: 'end-1',
      success: true,
      result: END_SESSION_TOOL_RESULT_TEXT,
    });
    expect(responseById.get('end-invalid')).toMatchObject({
      type: 'session_tool_response',
      requestId: 'end-invalid',
      success: false,
    });
    expect(endSessionHandler).toHaveBeenCalledOnce();
    expect(endSessionHandler).toHaveBeenCalledWith({ reason: 'All fixes are pushed' });
    client.socket.destroy();
  });

  test('returns an error when no end-session handler is configured', async () => {
    const result = await setupPermissionsMcp({
      allowedTools: ['Read'],
      interactiveApprovalEnabled: true,
    });
    cleanups.push(result.cleanup);

    expect(await readChildManifest(result.tempDir)).toBeUndefined();

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'session_tool_request',
        requestId: 'end-unconfigured',
        tool_name: END_SESSION_TOOL_NAME,
        input: { reason: 'done' },
      },
    ]);
    const [response] = await client.responses;
    expect(response).toMatchObject({
      type: 'session_tool_response',
      requestId: 'end-unconfigured',
      success: false,
    });
    expect(response?.error).toContain(END_SESSION_TOOL_NAME);
    client.socket.destroy();
  });

  test('returns handler failures and oversized frames as correlated errors', async () => {
    const endSessionHandler = vi.fn(() => {
      throw new Error('session already closed');
    });
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      endSessionHandler,
    });
    cleanups.push(result.cleanup);

    const oversized = JSON.stringify({
      requestId: 'end-oversized',
      type: 'session_tool_request',
      tool_name: END_SESSION_TOOL_NAME,
      input: { reason: 'x'.repeat(1024 * 1024) },
    });
    const client = await connectRawAndCollect(
      pathFor(result),
      [
        `${oversized}\n`,
        `${JSON.stringify({
          type: 'session_tool_request',
          requestId: 'end-throws',
          tool_name: END_SESSION_TOOL_NAME,
          input: { reason: 'done' },
        })}\n`,
      ],
      2
    );
    const responses = await client.responses;

    expect(responses).toContainEqual({
      type: 'session_tool_response',
      requestId: 'end-oversized',
      success: false,
      error: 'Claude MCP request exceeded the maximum JSON line size',
    });
    expect(responses).toContainEqual({
      type: 'session_tool_response',
      requestId: 'end-throws',
      success: false,
      error: 'session already closed',
    });
    expect(endSessionHandler).toHaveBeenCalledOnce();
    client.socket.destroy();
  });
});

describe('Claude MCP parent ShowImage router', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function readChildManifest(tempDir: string): Promise<unknown> {
    const config = JSON.parse(await fs.readFile(`${tempDir}/mcp-config.json`, 'utf8')) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    const manifest = config.mcpServers[CLAUDE_MCP_SERVER_NAME]?.args[3];
    return manifest === undefined ? undefined : JSON.parse(manifest);
  }

  test('routes valid ShowImage requests to the trusted handler and rejects bad arguments', async () => {
    const showImageHandler = vi.fn(async (args: { path: string }) => `shown ${args.path}`);
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      showImageHandler,
    });
    cleanups.push(result.cleanup);

    const manifest = await readChildManifest(result.tempDir);
    expect(manifest).toMatchObject({ showImageToolEnabled: true });
    expect(manifest).not.toHaveProperty('endSessionToolEnabled');

    const client = await connectAndSend(pathFor(result), [
      {
        type: 'session_tool_request',
        requestId: 'img-1',
        tool_name: SHOW_IMAGE_TOOL_NAME,
        input: { path: '/tmp/shot.png', caption: 'Login page' },
      },
      {
        type: 'session_tool_request',
        requestId: 'img-invalid',
        tool_name: SHOW_IMAGE_TOOL_NAME,
        input: { path: '/tmp/shot.png', extra: true },
      },
      {
        type: 'session_tool_request',
        requestId: 'end-unconfigured',
        tool_name: END_SESSION_TOOL_NAME,
        input: { reason: 'done' },
      },
    ]);
    const responseById = new Map(
      (await client.responses).map((response) => [response.requestId, response])
    );

    expect(responseById.get('img-1')).toEqual({
      type: 'session_tool_response',
      requestId: 'img-1',
      success: true,
      result: 'shown /tmp/shot.png',
    });
    expect(responseById.get('img-invalid')).toMatchObject({ success: false });
    // Installing ShowImage alone does not enable EndTimSession.
    expect(responseById.get('end-unconfigured')).toMatchObject({ success: false });
    expect(showImageHandler).toHaveBeenCalledOnce();
    expect(showImageHandler).toHaveBeenCalledWith({
      path: '/tmp/shot.png',
      caption: 'Login page',
    });
    client.socket.destroy();
  });

  test('a child tool set runs only the message tool, without a session ID', async () => {
    const handler = vi.fn(async () => 'sent');
    const result = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      sessionManagementTools: { toolSet: 'child', handler },
    });
    cleanups.push(result.cleanup);
    expect(await readChildManifest(result.tempDir)).toEqual({
      interactiveApprovalEnabled: false,
      agentToolNames: [],
      sessionToolSet: 'child',
    });

    const request = (requestId: string, tool_name: string, input: unknown) => ({
      type: 'session_tool_request',
      requestId,
      tool_name,
      input,
    });
    const client = await connectAndSend(pathFor(result), [
      request('message', 'SendTimSessionMessage', { message: 'Done' }),
      request('other-target', 'SendTimSessionMessage', { sessionId: 'x', message: 'Hi' }),
      request('start', 'StartTimSession', { prompt: 'Hi' }),
      request('unknown', 'DeleteTimSession', {}),
    ]);
    const responseById = new Map(
      (await client.responses).map((response) => [response.requestId, response])
    );
    client.socket.destroy();
    expect(responseById.get('message')).toMatchObject({ success: true, result: 'sent' });
    expect(responseById.get('other-target')?.error).toContain('Invalid SendTimSessionMessage');
    expect(responseById.get('start')?.error).toContain('StartTimSession is not available');
    expect(responseById.get('unknown')).toMatchObject({ success: false });
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith('SendTimSessionMessage', { message: 'Done' });
  });

  test('returns handler errors and the unconfigured case as correlated errors', async () => {
    const withHandler = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      showImageHandler: async () => {
        throw new Error('The image file does not exist: /tmp/missing.png');
      },
    });
    cleanups.push(withHandler.cleanup);
    const withoutHandler = await setupPermissionsMcp({
      allowedTools: [],
      interactiveApprovalEnabled: false,
      endSessionHandler: vi.fn(),
    });
    cleanups.push(withoutHandler.cleanup);

    const failing = await connectAndSend(pathFor(withHandler), [
      {
        type: 'session_tool_request',
        requestId: 'img-missing',
        tool_name: SHOW_IMAGE_TOOL_NAME,
        input: { path: '/tmp/missing.png' },
      },
    ]);
    expect((await failing.responses)[0]).toEqual({
      type: 'session_tool_response',
      requestId: 'img-missing',
      success: false,
      error: 'The image file does not exist: /tmp/missing.png',
    });
    failing.socket.destroy();

    const unconfigured = await connectAndSend(pathFor(withoutHandler), [
      {
        type: 'session_tool_request',
        requestId: 'img-unconfigured',
        tool_name: SHOW_IMAGE_TOOL_NAME,
        input: { path: '/tmp/shot.png' },
      },
    ]);
    const [response] = await unconfigured.responses;
    expect(response).toMatchObject({ requestId: 'img-unconfigured', success: false });
    expect(response?.error).toContain(SHOW_IMAGE_TOOL_NAME);
    unconfigured.socket.destroy();
  });
});

function pathFor(result: { readonly tempDir: string }): string {
  return `${result.tempDir}/permissions.sock`;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  if (!predicate()) throw new Error('Timed out waiting for test condition');
}
