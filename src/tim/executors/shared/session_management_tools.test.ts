import { mkdtemp, rm } from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runWithLogger } from '../../../logging.js';
import { HeadlessAdapter } from '../../../logging/headless_adapter.js';
import { SESSION_TOOLS_NOT_GRANTED_ERROR } from '../../../logging/session_tool_requests.js';
import { createRecordingAdapter } from '../../../logging/test_helpers.js';
import { chatLaunchSpecSchema } from '../../launch/launch_request.js';
import {
  closeClaudeMcpParentServer,
  createClaudeMcpParentServer,
} from '../claude_code/claude_mcp_parent_server.js';
import { cleanupForTests, createClaudeMcpServer, setParentSocket } from '../claude_code/tim_mcp.js';
import { createSessionManagementToolProvider } from '../codex_cli/session_management_dynamic_tools.js';
import { END_SESSION_TOOL_NAME } from './end_session_tool.js';
import { createSessionManagementTools } from './session_management_handler.js';
import {
  getSessionManagementToolJsonSchema,
  getSessionManagementTools,
  runSessionManagementTool,
  SESSION_MANAGEMENT_TOOL_NAMES,
  SESSION_TOOL_LIMITS,
} from './session_management_tools.js';

describe('session management tools', () => {
  test('only the overseer can delegate, and a child has only the message to its parent', () => {
    const managerNames = getSessionManagementTools('manager').map((tool) => tool.name);
    expect(managerNames).toEqual(
      SESSION_MANAGEMENT_TOOL_NAMES.filter(
        (name) =>
          name !== 'StartTimSessions' &&
          name !== 'DelegateToTimAgent' &&
          name !== 'EscalateTimEvent' &&
          name !== 'SetTimProjectAgentStatus' &&
          name !== 'AnswerTimHelpRequest' &&
          !/Tim(Plan|PlanAction|PrStatus|PrAction|Pr|Action|Project|Host|Inbox|InboxRead|ScheduledTask|BoardflowItem)s?$/.test(
            name
          )
      )
    );
    const agentNames = getSessionManagementTools('agent').map((tool) => tool.name);
    expect(agentNames).toEqual(
      SESSION_MANAGEMENT_TOOL_NAMES.filter(
        (name) => name !== 'DelegateToTimAgent' && !/Tim(Project|Host)s?$/.test(name)
      )
    );
    expect(agentNames.at(-1)).toBe('EscalateTimEvent');
    const overseer = { toolSet: 'overseer' } as const;
    expect(getSessionManagementTools(overseer.toolSet).map((tool) => tool.name)).toEqual([
      // Without SetTimProjectAgentStatus and EscalateTimEvent.
      ...agentNames.slice(0, -2),
      'DelegateToTimAgent',
      'ListTimProjects',
      'CreateTimProject',
      'UpdateTimProject',
      'DeleteTimProject',
      'ListTimHosts',
      'AddTimHost',
      'RevokeTimHost',
      'RemoveTimHost',
    ]);
    // Both providers take their definitions from the set.
    const handler = async (): Promise<string> => '';
    expect(
      createSessionManagementToolProvider({ ...overseer, handler }).definitions.map(
        (tool) => tool.name
      )
    ).toEqual(
      SESSION_MANAGEMENT_TOOL_NAMES.filter(
        (name) => name !== 'EscalateTimEvent' && name !== 'SetTimProjectAgentStatus'
      )
    );
    expect(SESSION_MANAGEMENT_TOOL_NAMES).not.toContain(END_SESSION_TOOL_NAME);

    const childTools = getSessionManagementTools('child');
    expect(childTools.map((tool) => tool.name)).toEqual(['SendTimSessionMessage']);
    expect(getSessionManagementToolJsonSchema(childTools[0])).toMatchObject({
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
      additionalProperties: false,
    });
  });

  test('the prompt limit is the limit of the launch spec', () => {
    const spec = {
      kind: 'chat',
      target: { type: 'directory', path: '/tmp' },
      chatId: '11111111-1111-4111-8111-111111111111',
      executor: 'claude',
    };
    const prompt = 'x'.repeat(SESSION_TOOL_LIMITS.messageCharacters);
    expect(chatLaunchSpecSchema.safeParse({ ...spec, prompt }).success).toBe(true);
    expect(chatLaunchSpecSchema.safeParse({ ...spec, prompt: `${prompt}x` }).success).toBe(false);
  });

  test('runs a valid request, and refuses other tools and arguments', async () => {
    const handler = vi.fn(async (tool: string) => `ran ${tool}`);
    const manager = { toolSet: 'manager', handler } as const;
    const child = { toolSet: 'child', handler } as const;
    const agent = { toolSet: 'agent', handler } as const;

    await expect(
      runSessionManagementTool(manager, 'StartTimSession', { prompt: 'Hi', host: ' laptop ' })
    ).resolves.toBe('ran StartTimSession');
    expect(handler).toHaveBeenLastCalledWith('StartTimSession', { prompt: 'Hi', host: 'laptop' });
    await expect(
      runSessionManagementTool(child, 'SendTimSessionMessage', { message: 'Done' })
    ).resolves.toBe('ran SendTimSessionMessage');
    expect(handler).toHaveBeenCalledTimes(2);

    const refused: Array<[Parameters<typeof runSessionManagementTool>, string]> = [
      [[undefined, 'ListTimSessions', {}], 'is not available'],
      [[child, 'StartTimSession', { prompt: 'Hi' }], 'is not available'],
      [[child, 'SendTimSessionMessage', { sessionId: 'x', message: 'Hi' }], 'Invalid'],
      [[manager, 'SendTimSessionMessage', { message: 'Hi' }], 'Invalid'],
      [[manager, 'StartTimSession', { prompt: '  ' }], 'must not be empty'],
      [
        [manager, 'DelegateToTimAgent', { projectUuid: crypto.randomUUID(), request: 'x' }],
        'is not available',
      ],
      [
        [
          { toolSet: 'overseer', handler },
          'DelegateToTimAgent',
          { projectUuid: 'x', request: 'x' },
        ],
        'Invalid',
      ],
      [[manager, 'StartTimSession', { prompt: 'Hi', sessionAccess: 'all' }], 'Invalid'],
      [[manager, 'StartTimSessions', { sessions: [{ prompt: 'Hi' }] }], 'is not available'],
      [[agent, 'StartTimSessions', { sessions: [] }], 'Invalid'],
      [[agent, 'StartTimSessions', { sessions: Array(21).fill({ prompt: 'Hi' }) }], 'Invalid'],
      [[agent, 'StartTimSessions', { sessions: [{ prompt: 'Hi', approved: true }] }], 'Invalid'],
      [[manager, 'ReadTimSession', { sessionId: 'x', maxCharacters: 50_001 }], 'Invalid'],
    ];
    for (const [args, message] of refused) {
      await expect(runSessionManagementTool(...args)).rejects.toThrow(message);
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  describe('default handler', () => {
    const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
    let cacheDir: string;

    beforeEach(async () => {
      cacheDir = await mkdtemp(path.join(os.tmpdir(), 'tim-session-management-test-'));
      process.env.XDG_CACHE_HOME = cacheDir;
    });

    afterEach(async () => {
      if (originalXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = originalXdgCacheHome;
      await rm(cacheDir, { recursive: true, force: true });
    });

    test('is absent without a tool set', () => {
      expect(createSessionManagementTools(undefined)).toBeUndefined();
    });

    test('sends the request over the connection of the current session', async () => {
      const tools = createSessionManagementTools('manager');
      const { adapter: wrapped } = createRecordingAdapter();
      await expect(
        runWithLogger(wrapped, () => runSessionManagementTool(tools, 'ListTimSessions', {}))
      ).rejects.toThrow('only in a session that the tim server can connect to');

      const adapter = new HeadlessAdapter({ command: 'chat' }, wrapped, {
        serverPort: 0,
        sessionToolTimeouts: { grantWaitMs: 10 },
      });
      try {
        await expect(
          runWithLogger(adapter, () => runSessionManagementTool(tools, 'ListTimSessions', {}))
        ).rejects.toThrow(SESSION_TOOLS_NOT_GRANTED_ERROR);
      } finally {
        await adapter.destroy();
      }
    });
  });

  describe('provider adapters', () => {
    const valid = { prompt: 'Hi', project: 'app' };
    const extras = [
      { agentId: 'a' },
      { role: 'overseer' },
      { sessionAccess: 'all' },
      { scope: 'project' },
    ];

    test('Codex passes a valid start and refuses extra fields', async () => {
      const handler = vi.fn(async () => 'started');
      const provider = createSessionManagementToolProvider({ toolSet: 'manager', handler });
      const call = (args: Record<string, string>) =>
        provider.handler({
          threadId: 'thread',
          turnId: 'turn',
          callId: 'call',
          tool: 'StartTimSession',
          arguments: args,
        });

      expect(await call(valid)).toMatchObject({ success: true });
      for (const extra of extras) {
        expect(await call({ ...valid, ...extra })).toMatchObject({ success: false });
      }
      expect(handler.mock.calls).toEqual([['StartTimSession', valid]]);
    });

    test('Claude passes a valid start and refuses extra fields', async () => {
      const handler = vi.fn(async () => 'started');
      const child = createClaudeMcpServer({
        interactiveApprovalEnabled: false,
        sessionToolSet: 'manager',
      });
      const directory = await mkdtemp(path.join(os.tmpdir(), 'tim-session-adapter-test-'));
      const socketPath = path.join(directory, 'parent.sock');
      const resources = await createClaudeMcpParentServer(socketPath, {
        allowedToolsMap: new Map(),
        interactiveApprovalEnabled: false,
        sessionManagementTools: { toolSet: 'manager', handler },
        handlePermissionRequest: async () => {},
      });
      const socket = net.createConnection(socketPath);
      try {
        await new Promise<void>((resolve) => socket.once('connect', resolve));
        setParentSocket(socket);
        const start = child.toolExecutors.get('StartTimSession')!;

        await expect(start(valid)).resolves.toEqual({
          content: [{ type: 'text', text: 'started' }],
        });
        for (const extra of extras) {
          await expect(start({ ...valid, ...extra })).resolves.toMatchObject({ isError: true });
        }
        expect(handler.mock.calls).toEqual([['StartTimSession', valid]]);
      } finally {
        socket.destroy();
        cleanupForTests();
        await closeClaudeMcpParentServer(resources);
        await rm(directory, { recursive: true, force: true });
      }
    });
  });
});
