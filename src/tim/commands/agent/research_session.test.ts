import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
  AgentLaunchHandle,
  AgentProviderLifecycleObserver,
} from '../../agent_messaging/agent_manager_types.js';
import { FakeAgentInputAdapter } from '../../agent_messaging/fake_provider.js';
import { getDefaultConfig } from '../../configSchema.js';

const mocks = vi.hoisted(() => ({
  runClaudeSubprocess: vi.fn(),
  startPersistentCodexAgent: vi.fn(),
  sendStructured: vi.fn(),
}));

vi.mock('../../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../logging.js')>()),
  sendStructured: mocks.sendStructured,
}));
vi.mock('../../executors/claude_code/run_claude_subprocess.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../executors/claude_code/run_claude_subprocess.js')
  >()),
  runClaudeSubprocess: mocks.runClaudeSubprocess,
}));
vi.mock('../../executors/codex_cli/persistent_codex_session.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../executors/codex_cli/persistent_codex_session.js')
  >()),
  startPersistentCodexAgent: mocks.startPersistentCodexAgent,
}));

const { CollaborativeAgentSession } = await import('./collaborative_session.js');

interface FakeProvider {
  readonly handle: AgentLaunchHandle;
  readonly forced: ReturnType<typeof vi.fn>;
}

const providers: FakeProvider[] = [];

/** The provider boundary. Everything above it is real. */
function fakeProvider(executor: 'claude-code' | 'codex-cli'): FakeProvider {
  let observer: AgentProviderLifecycleObserver | undefined;
  const input = new FakeAgentInputAdapter();
  input.markReady();
  const forced = vi.fn(async () => {
    observer?.exit('forced');
    return 'accepted' as const;
  });
  const handle: AgentLaunchHandle = {
    executor,
    processLabel: `${executor} label` as AgentLaunchHandle['processLabel'],
    input,
    ready: Promise.resolve(),
    completion: new Promise(() => {}),
    lifecycle: {
      requestGracefulShutdown: vi.fn(async () => 'accepted' as const),
      requestCloseAfterCurrentTurn: vi.fn(async () => 'accepted' as const),
      requestForcedShutdown: forced,
      subscribe: (next: AgentProviderLifecycleObserver) => {
        observer = next;
        return () => {};
      },
    },
  };
  const provider = { handle, forced };
  providers.push(provider);
  return provider;
}

describe('research session of an agent conversation', () => {
  let directory: string;
  let session: Awaited<ReturnType<typeof CollaborativeAgentSession.create>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    providers.length = 0;
    mocks.runClaudeSubprocess.mockImplementation(async () => fakeProvider('claude-code').handle);
    mocks.startPersistentCodexAgent.mockImplementation(
      async () => fakeProvider('codex-cli').handle
    );
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'research-session-'));
    session = await CollaborativeAgentSession.create({
      orchestratorExecutor: 'codex-cli',
      noninteractive: false,
      research: {
        config: getDefaultConfig(),
        workingDirectory: directory,
        timEnvironment: { context: {} },
      },
    });
  });

  afterEach(async () => {
    await session.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const root = () => ({
    id: session.manager.orchestratorIdentity.id,
    role: 'orchestrator' as const,
  });

  const callCodexTool = (args: Record<string, unknown>) =>
    session.codexDynamicToolProvider.handler({
      threadId: 'thread',
      turnId: 'turn',
      callId: 'call',
      tool: 'StartTimAgent',
      arguments: args,
    });

  const startArguments = (type: string, name: string, executor: string) => ({
    type,
    name,
    executor,
    initialMessage: 'Where is the parser?',
  });

  test('the Codex tools start researchers only', async () => {
    const start = session.codexDynamicToolProvider.definitions.find(
      (definition) => definition.name === 'StartTimAgent'
    )!;
    expect(start.description).toContain('research subagent');
    expect(start.inputSchema).toMatchObject({
      properties: { type: { enum: ['researcher'] } },
    });

    const refused = await callCodexTool(startArguments('implementer', 'worker', 'codex-cli'));
    expect(refused).toMatchObject({
      success: false,
      contentItems: [{ text: expect.stringContaining('Allowed types: researcher') }],
    });
    expect(mocks.startPersistentCodexAgent).not.toHaveBeenCalled();

    const started = await callCodexTool(startArguments('researcher', 'codex-one', 'codex-cli'));
    expect(started).toMatchObject({ success: true });
    expect(mocks.startPersistentCodexAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: directory,
        prompt: expect.stringContaining('Where is the parser?'),
        identity: expect.objectContaining({ type: 'researcher' }),
      })
    );
    expect(session.hasActiveSubagents()).toBe(true);
  });

  test('the Claude tools start read-only researchers only', async () => {
    const context = session.claudeAgentToolContext;
    expect(context.researchOnly).toBe(true);

    await expect(
      context.dispatcher.startAgent(root(), startArguments('reviewer', 'review', 'claude-code'))
    ).rejects.toMatchObject({ code: 'agent_type_not_allowed' });
    expect(mocks.runClaudeSubprocess).not.toHaveBeenCalled();

    await context.dispatcher.startAgent(
      root(),
      startArguments('researcher', 'claude-one', 'claude-code')
    );
    const options = mocks.runClaudeSubprocess.mock.calls[0]![0];
    expect(options.cwd).toBe(directory);
    expect(options.claudeCodeOptions).toMatchObject({
      allowAllTools: false,
      disallowedTools: expect.arrayContaining(['Edit', 'Write', 'NotebookEdit']),
    });
    // Only the messaging tools: no session tools.
    expect(options.claudeCodeOptions.agentToolContext.allowedTools).toEqual(
      new Set(['ListTimAgents', 'SendTimAgentMessage', 'FinishTimAgent'])
    );
    expect(options.claudeCodeOptions.sessionManagementTools).toBeUndefined();
  });

  test('a message of a researcher reaches the root and is reported in the session', async () => {
    const rootInput = new FakeAgentInputAdapter();
    rootInput.markReady();
    session.orchestratorInputAdapter.bind(rootInput);
    await session.manager.startAgent(root(), startArguments('researcher', 'finder', 'codex-cli'));
    const caller = session.manager.getIdentityByName('finder')!;

    await session.manager.sendAgentMessage(
      { id: caller.id, role: 'subagent' },
      { name: 'orchestrator', message: 'It is in parser.ts' }
    );

    await vi.waitFor(() => expect(rootInput.receivedMessages).toHaveLength(1));
    await vi.waitFor(() =>
      expect(mocks.sendStructured).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'user_terminal_input',
          source: 'session',
          sourceName: 'finder',
          content: 'It is in parser.ts',
        })
      )
    );
  });

  test('close stops the researchers at once and reports that none is active', async () => {
    await session.manager.startAgent(root(), startArguments('researcher', 'finder', 'codex-cli'));

    await session.close();

    expect(providers[0]!.forced).toHaveBeenCalled();
    const counts = mocks.sendStructured.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'research_agents')
      .map((message) => message.active);
    expect(counts).toEqual([1, 0]);
  });
});
