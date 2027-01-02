import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  createTaskConversation,
  getAgentConversation,
  getAgentDefaults,
  getOrCreateMainConversation,
  getOrCreateGlobalAgent,
  getOrCreateProjectAgent,
  listAgentConversations,
  listAgentMessages,
  listProjectAgentIdentities,
  type AgentConversationRow,
} from '$tim/db/agent_conversation.js';
import { resolveAgentScope } from '$tim/db/agent_scope.js';
import { getLaunchedChat, insertLaunchedChat } from '$tim/db/launched_chat.js';
import {
  cancelManagedLaunch,
  enqueueManagedLaunch,
  getManagedLaunch,
} from '$tim/db/managed_machine.js';
import { runMigrations } from '$tim/db/migrations.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import {
  getProjectSetting,
  getProjectSettingWithMetadata,
  setProjectSetting,
} from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';
import { removeSessionInfoFile, writeSessionInfoFile } from '$tim/session_server/runtime_dir.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession, type TestSessionOptions } from '../test-utils/test_session.js';
import {
  AgentConversationService,
  type AgentConversationServiceDeps,
} from './agent_conversations.js';
import { SessionManager } from './session_manager.js';
import {
  estimateDisplayMessageBytes,
  getInactiveSessionRetentionPolicy,
} from './session_retention.js';

const OVERSEER = { role: 'overseer' } as const;

/** An agent process that the injected spawn "starts": it connects and begins its first turn. */
interface Launch {
  options: SpawnDetachedTimProcessOptions;
  chatId: string;
  prompt: string;
  resumeThread: string | undefined;
  agent: TestSession;
}

describe('AgentConversationService', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let launches: Launch[];
  /** What a process does when the server asks it to end. */
  let onEndRequest: 'exit' | 'ignore';
  let connectionCount: number;
  /** The model that each provider reports for its thread. */
  let reportedModels: Record<string, string | undefined>;
  const managers: SessionManager[] = [];
  const services: AgentConversationService[] = [];
  const processes: Array<ReturnType<typeof Bun.spawn>> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-conversations-test-'));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    runMigrations(db);
    launches = [];
    onEndRequest = 'exit';
    connectionCount = 0;
    reportedModels = { codex: undefined, claude: undefined };
    startServer();
  });

  afterEach(async () => {
    for (const each of services.splice(0)) each.stop();
    for (const each of managers.splice(0)) each.stop();
    for (const proc of processes.splice(0)) {
      proc.kill();
      await proc.exited;
      removeSessionInfoFile(proc.pid);
    }
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    process.env.XDG_CACHE_HOME = originalEnv.XDG_CACHE_HOME;
    process.env.XDG_DATA_HOME = originalEnv.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = originalEnv.XDG_CONFIG_HOME;
    if (originalEnv.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    if (originalEnv.XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
    if (originalEnv.XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME;
  });

  function agentSession(chatId: string, options: TestSessionOptions = {}): TestSession {
    return new TestSession(manager, `connection-${++connectionCount}`, {
      chatId,
      onReceive: (message, session) => {
        if (message.type === 'end_session' && onEndRequest === 'exit') session.disconnect();
      },
      ...options,
    });
  }

  function argument(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  }

  async function spawnAgent(options: SpawnDetachedTimProcessOptions) {
    const chatId = argument(options.args, '--project-chat-id')!;
    const resumeThread = argument(options.args, '--resume-thread');
    const prompt = options.args.at(-1)!;
    const agent = agentSession(chatId);
    agent.structured({ type: 'user_terminal_input', content: prompt });
    const executor = argument(options.args, '--executor') === 'claude' ? 'claude' : 'codex';
    const id = resumeThread ?? `thread-${launches.length + 1}`;
    agent.structured({
      type: 'agent_session_start',
      executor,
      ...(executor === 'claude' ? { sessionId: id } : { threadId: id }),
      model: reportedModels[executor],
    });
    launches.push({ options, chatId, prompt, resumeThread, agent });
    return { success: true as const };
  }

  /** A new server: a new session manager and a new service. */
  function startServer(
    deps: Partial<AgentConversationServiceDeps> = {},
    options: { discovered?: boolean } = {}
  ): void {
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    managers.push(manager);
    service = new AgentConversationService({
      db,
      config: {} as never,
      manager,
      hub: null,
      spawn: spawnAgent,
      pollMs: 5,
      recheckMs: 20,
      readyTimeoutMs: 500,
      stopTimeoutMs: 200,
      ...deps,
    });
    services.push(service);
    service.start();
    if (options.discovered !== false) service.localDiscoveryComplete();
  }

  function restartServer(
    deps: Partial<AgentConversationServiceDeps> = {},
    options: { discovered?: boolean } = {}
  ): void {
    service.stop();
    for (const launch of launches) launch.agent.loseServer();
    startServer(deps, options);
  }

  function changeDeps(deps: Partial<AgentConversationServiceDeps>): void {
    service.stop();
    startServer(deps);
  }

  /** A process that runs, with the session info file that a chat writes. */
  function liveProcess(chatId: string): () => Promise<void> {
    const proc = Bun.spawn(['sleep', '60']);
    processes.push(proc);
    writeSessionInfoFile({
      sessionId: `session-${proc.pid}`,
      pid: proc.pid,
      port: 1,
      command: 'chat',
      projectChatId: chatId,
      startedAt: new Date().toISOString(),
    });
    return async () => {
      proc.kill();
      await proc.exited;
    };
  }

  const current = (conversation: AgentConversationRow) =>
    getAgentConversation(db, conversation.id)!;
  const messages = (conversation: AgentConversationRow) =>
    listAgentMessages(db, conversation.agent_id, conversation.id).map(
      (message) => [message.source, message.content] as const
    );
  const events = (conversation: AgentConversationRow) =>
    messages(conversation).filter(([source]) => source === 'event');
  const endRequests = (agent: TestSession) =>
    agent.receivedTypes().filter((type) => type === 'end_session').length;

  /** An overseer whose first turn is complete. */
  async function startedOverseer(): Promise<AgentConversationRow> {
    const conversation = service.getOrCreateMain(OVERSEER);
    await service.sendMessage(conversation.id, 'first question');
    launches[0].agent.endTurn('first answer');
    return conversation;
  }

  test('starts the overseer on the first message, without a project or terminal', async () => {
    const conversation = service.getOrCreateMain(OVERSEER);
    expect(service.getOrCreateMain(OVERSEER).id).toBe(conversation.id);
    expect(launches).toHaveLength(0);
    const directory = path.join(tempDir, 'config', 'tim', 'agents', 'overseer');
    expect(conversation.working_directory).toBe(directory);
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);

    await service.sendMessage(conversation.id, '-v is a message');

    expect(launches).toHaveLength(1);
    const { options, chatId, agent } = launches[0];
    expect(options.cwd).toBe(directory);
    expect(options.args).toEqual([
      'chat',
      '--executor',
      'codex',
      '--project-chat-id',
      chatId,
      '--title',
      'Overseer',
      '--session-tools',
      'overseer',
      '--no-terminal-input',
      '--agent-conversation',
      'overseer',
      '--agent-memory-directory',
      path.join(directory, 'memory'),
      '--agent-instructions-file',
      path.join(directory, 'INSTRUCTIONS.md'),
      '--project-agents-directory',
      path.join(tempDir, 'config', 'tim', 'agents', 'projects'),
      '--',
      '-v is a message',
    ]);
    expect(getLaunchedChat(db, chatId)).toMatchObject({
      agent_id: conversation.agent_id,
      session_access: null,
      parent_chat_id: null,
    });
    expect(resolveAgentScope(db, getLaunchedChat(db, chatId)!)).toEqual({ kind: 'all' });
    // A thread without a turn cannot be resumed.
    expect(current(conversation)).toMatchObject({ chat_id: chatId, native_id: null });
    expect(current(conversation).turn_in_progress).toBe(1);

    agent.structured({ type: 'llm_response', text: 'the answer' });
    agent.endTurn();

    expect(current(conversation)).toMatchObject({ native_id: 'thread-1', turn_in_progress: 0 });
    expect(messages(conversation)).toEqual([
      ['user', '-v is a message'],
      ['agent', 'the answer'],
    ]);
  });

  test('refuses an empty or long message', async () => {
    const conversation = service.getOrCreateMain(OVERSEER);
    await expect(service.sendMessage(conversation.id, '  ')).rejects.toThrow('needs text');
    await expect(
      service.sendMessage(conversation.id, 'x'.repeat(SESSION_TOOL_LIMITS.messageCharacters + 1))
    ).rejects.toThrow('at most');
    expect(launches).toHaveLength(0);
    expect(messages(conversation)).toEqual([]);
  });

  describe('providers and models', () => {
    const CODEX = { provider: 'codex', model: null } as const;

    /** Send the first message of a conversation and complete its turn. */
    async function firstTurn(conversation: AgentConversationRow): Promise<Launch> {
      await service.sendMessage(conversation.id, 'question');
      const launched = launches.at(-1)!;
      launched.agent.endTurn('answer');
      return launched;
    }

    const flag = (launched: Launch, name: string) => argument(launched.options.args, name);

    test('uses Codex with its default model when no default is set', async () => {
      const conversation = service.getOrCreateMain(OVERSEER);
      expect(conversation).toMatchObject(CODEX);
      expect(service.createTask(OVERSEER)).toMatchObject(CODEX);

      const launched = await firstTurn(conversation);

      expect(flag(launched, '--executor')).toBe('codex');
      expect(launched.options.args).not.toContain('--model');
      // Codex reported no model, so the selected one stays.
      expect(current(conversation)).toMatchObject({ native_id: 'thread-1', model: null });
    });

    test('resumes with the stored provider, ID, and model after the defaults changed', async () => {
      reportedModels.claude = 'claude-opus-5-6';
      await service.setDefaults(OVERSEER, { provider: 'claude', model: 'opus:high' });
      const conversation = service.getOrCreateMain(OVERSEER);

      const first = await firstTurn(conversation);
      expect(flag(first, '--executor')).toBe('claude');
      expect(flag(first, '--model')).toBe('opus:high');
      expect(current(conversation)).toMatchObject({
        native_id: 'thread-1',
        model: 'claude-opus-5-6:high',
      });

      await service.setDefaults(OVERSEER, { provider: 'codex', model: 'gpt-6' });
      expect(current(conversation).provider).toBe('claude');
      first.agent.disconnect();
      restartServer();
      reportedModels.claude = 'claude-something-newer';
      const second = await firstTurn(current(conversation));

      expect(flag(second, '--executor')).toBe('claude');
      expect(second.resumeThread).toBe('thread-1');
      expect(flag(second, '--model')).toBe('claude-opus-5-6:high');
      expect(current(conversation).model).toBe('claude-opus-5-6:high');
    });

    test('stores the model that Codex reports', async () => {
      reportedModels.codex = 'gpt-6.2-sol';
      const conversation = service.getOrCreateMain(OVERSEER);

      await firstTurn(conversation);

      expect(current(conversation).model).toBe('gpt-6.2-sol');
    });

    test('runs conversations of both providers beside each other', async () => {
      const codex = service.getOrCreateMain(OVERSEER);
      const claude = service.createTask(OVERSEER, { provider: 'claude', model: ' haiku ' });
      // A choice is for that conversation only.
      const plain = service.createTask(OVERSEER);
      expect(claude).toMatchObject({ provider: 'claude', model: 'haiku' });
      expect(plain).toMatchObject(CODEX);

      const first = await firstTurn(codex);
      const second = await firstTurn(claude);

      expect([flag(first, '--executor'), flag(second, '--executor')]).toEqual(['codex', 'claude']);
      expect(current(codex).native_id).toBe('thread-1');
      expect(current(claude).native_id).toBe('thread-2');
    });

    test('gives the new defaults only to a main conversation that did not start', async () => {
      const conversation = service.getOrCreateMain(OVERSEER);
      const task = service.createTask(OVERSEER);

      await service.setDefaults(OVERSEER, { provider: 'claude', model: '' });
      expect(current(conversation)).toMatchObject({ provider: 'claude', model: null });
      expect(current(task)).toMatchObject(CODEX);
      expect(service.createTask(OVERSEER)).toMatchObject({ provider: 'claude', model: null });

      await firstTurn(current(conversation));
      await service.setDefaults(OVERSEER, { provider: 'codex', model: 'spark' });

      expect(current(conversation).provider).toBe('claude');
      expect(service.createTask(OVERSEER)).toMatchObject({
        provider: 'codex',
        model: 'gpt-5.3-codex-spark',
      });
    });

    test.each(['main', 'task'])(
      'keeps the history and the choice after a failed Claude resume of a %s conversation',
      async (kind) => {
        const choice = { provider: 'claude', model: 'sonnet' } as const;
        const create = () => service.createTask(OVERSEER, choice);
        await service.setDefaults(OVERSEER, choice);
        const conversation = kind === 'main' ? service.getOrCreateMain(OVERSEER) : create();
        await service.setDefaults(OVERSEER, CODEX);
        if (kind === 'main') {
          db.run("UPDATE agent_conversation SET provider = 'claude', model = 'sonnet'");
        }
        (await firstTurn(conversation)).agent.disconnect();
        changeDeps({
          spawn: async () => ({
            success: false,
            error: 'Could not resume Claude session thread-1: No conversation found',
          }),
        });

        await expect(service.sendMessage(conversation.id, 'again')).rejects.toThrow(
          'No conversation found'
        );
        expect(current(conversation)).toMatchObject({ ...choice, native_id: 'thread-1' });
        const history = messages(conversation);
        expect(history.at(-1)).toEqual([
          'event',
          'The agent did not start: Could not resume Claude session thread-1: No conversation found',
        ]);

        const same = await service.startNewConversation(conversation.id);
        expect(same).toMatchObject({ ...choice, kind, native_id: null });
        expect(messages(conversation)).toEqual(history);

        // The replacement fails too, and the user selects the other provider.
        await expect(service.sendMessage(same.id, 'again')).rejects.toThrow();
        const other = await service.startNewConversation(same.id, CODEX);
        expect(other).toMatchObject({ ...CODEX, kind });
        expect(current(same)).toMatchObject(choice);
      }
    );

    test.each([
      [{ provider: 'claude', model: 'gpt-6' }, 'Not a Claude model'],
      [{ provider: 'claude', model: 'opus:huge' }, 'Invalid Claude model reasoning effort'],
      [{ provider: 'codex', model: 'opus' }, 'Not a Codex model'],
      [{ provider: 'codex', model: 'gpt-6:huge' }, 'Invalid Codex model reasoning effort'],
      [{ provider: 'gemini', model: null }, 'Invalid agent provider'],
    ])('refuses the choice %o before a write', async (choice, message) => {
      const conversation = service.getOrCreateMain(OVERSEER);
      const invalid = choice as Parameters<typeof service.setDefaults>[1];

      await expect(service.setDefaults(OVERSEER, invalid)).rejects.toThrow(message);
      expect(() => service.createTask(OVERSEER, invalid)).toThrow(message);
      await expect(service.startNewConversation(conversation.id, invalid)).rejects.toThrow(message);

      expect(listAgentConversations(db, conversation.agent_id)).toHaveLength(1);
      expect(current(conversation)).toMatchObject(CODEX);
      expect(getAgentDefaults(db, conversation.agent_id)).toEqual(CODEX);
    });
  });

  test('uses one process for two messages at the same time, and keeps their order', async () => {
    const conversation = service.getOrCreateMain(OVERSEER);

    await Promise.all([
      service.sendMessage(conversation.id, 'one'),
      service.sendMessage(conversation.id, 'two'),
    ]);

    expect(launches).toHaveLength(1);
    expect(launches[0].prompt).toBe('one');
    expect(
      launches[0].agent.received.flatMap((message) =>
        message.type === 'user_input' ? [message.content] : []
      )
    ).toEqual(['two']);
    expect(messages(conversation)).toEqual([
      ['user', 'one'],
      ['user', 'two'],
    ]);
  });

  test('waits for the local discovery before it starts a process', async () => {
    service.stop();
    startServer({}, { discovered: false });
    const conversation = service.getOrCreateMain(OVERSEER);

    const sent = service.sendMessage(conversation.id, 'early');
    await Bun.sleep(50);
    expect(launches).toHaveLength(0);
    service.localDiscoveryComplete();
    await sent;

    expect(launches).toHaveLength(1);
  });

  test('stores input of the Sessions page one time, and notices as events', async () => {
    const conversation = await startedOverseer();
    const { agent } = launches[0];

    agent.userInput('typed in the browser');
    agent.structured({
      type: 'user_terminal_input',
      content: 'a child ended',
      source: 'session',
      sourceName: 'child',
    });
    agent.connect();

    expect(messages(conversation)).toEqual([
      ['user', 'first question'],
      ['agent', 'first answer'],
      ['user', 'typed in the browser'],
      ['event', 'a child ended'],
    ]);
  });

  test('does not store the output of nested agents', async () => {
    const conversation = await startedOverseer();

    launches[0].agent.nestedResponse('from a named agent', { agentName: 'implementer' });
    launches[0].agent.nestedResponse('from a subagent', 'child process');

    expect(messages(conversation)).toHaveLength(2);
  });

  test('stores a replay after a reconnect without duplicates', async () => {
    const conversation = await startedOverseer();
    await service.sendMessage(conversation.id, 'second question');
    launches[0].agent.endTurn('second answer');
    const before = messages(conversation);

    launches[0].agent.connect();
    launches[0].agent.connect();

    expect(before).toHaveLength(4);
    expect(messages(conversation)).toEqual(before);
  });

  test('is not affected when a browser disconnects', async () => {
    const conversation = await startedOverseer();
    manager.registerSSESubscriber();
    manager.unregisterSSESubscriber();

    await service.sendMessage(conversation.id, 'still there?');

    expect(launches).toHaveLength(1);
    expect(endRequests(launches[0].agent)).toBe(0);
  });

  test('finds a live process after a restart and stores the missed reply one time', async () => {
    const conversation = await startedOverseer();
    const { agent, chatId } = launches[0];
    await service.sendMessage(conversation.id, 'second question');
    liveProcess(chatId);
    restartServer();
    agent.endTurn('missed answer');

    const sent = service.sendMessage(conversation.id, 'third question');
    await Bun.sleep(50);
    agent.connect(manager);
    await sent;

    expect(launches).toHaveLength(1);
    expect(messages(conversation)).toEqual([
      ['user', 'first question'],
      ['agent', 'first answer'],
      ['user', 'second question'],
      ['agent', 'missed answer'],
      ['user', 'third question'],
    ]);
  });

  test('does not start a second process while a launch can still connect', async () => {
    const conversation = await startedOverseer();
    changeDeps({
      readyTimeoutMs: 60,
      spawn: async (options) => {
        launches.push({ options } as Launch);
        return { success: true };
      },
    });
    launches[0].agent.disconnect();
    await service.sendMessage(conversation.id, 'starts slowly');

    await expect(service.sendMessage(conversation.id, 'too early')).rejects.toThrow(
      'did not become ready'
    );

    expect(launches).toHaveLength(2);
    expect(messages(conversation).slice(-2)).toEqual([
      ['user', 'too early'],
      ['event', 'The message was not delivered. The agent process did not become ready for input.'],
    ]);
  });

  test('reports an interrupted turn one time, and does not repeat it', async () => {
    const conversation = await startedOverseer();
    await service.sendMessage(conversation.id, 'long task');
    launches[0].agent.structured({ type: 'llm_tool_use', toolName: 'shell' });

    restartServer();
    await waitUntil(() => events(conversation).length === 1);
    restartServer();
    await Bun.sleep(50);

    expect(events(conversation)).toEqual([
      ['event', 'The last turn was interrupted. tim did not repeat it.'],
    ]);
    expect(current(conversation).turn_in_progress).toBe(0);
    expect(launches).toHaveLength(1);

    await service.sendMessage(conversation.id, 'new text');

    expect(launches).toHaveLength(2);
    expect(launches[1]).toMatchObject({ prompt: 'new text', resumeThread: 'thread-1' });
  });

  test('reports the end of a process during a turn', async () => {
    const conversation = await startedOverseer();
    await service.sendMessage(conversation.id, 'long task');

    launches[0].agent.disconnect();
    await waitUntil(() => events(conversation).length === 1);

    expect(events(conversation)[0][1]).toContain('interrupted');
  });

  test('reports a turn without success one time', async () => {
    const conversation = await startedOverseer();
    await service.sendMessage(conversation.id, 'break');
    const { agent } = launches[0];

    agent.fail('model overloaded');
    agent.structured({ type: 'agent_session_end', success: false });
    agent.connect();
    await service.sendMessage(conversation.id, 'break again');
    agent.structured({ type: 'agent_session_end', success: false });

    expect(events(conversation)).toEqual([
      ['event', 'The turn ended without success. Last error: model overloaded'],
      ['event', 'The turn ended without success.'],
    ]);
    expect(current(conversation).turn_in_progress).toBe(0);
  });

  test('records a failed delivery and does not send it again', async () => {
    const conversation = await startedOverseer();
    launches[0].agent.loseServer();

    await expect(service.sendMessage(conversation.id, 'lost')).rejects.toThrow(
      'connection to the agent process failed'
    );

    expect(messages(conversation).slice(-2)).toEqual([
      ['user', 'lost'],
      ['event', 'The message was not delivered. The connection to the agent process failed.'],
    ]);
    expect(current(conversation).turn_in_progress).toBe(0);
    expect(launches).toHaveLength(1);
  });

  test('stops an idle process, and resumes the thread on the next message', async () => {
    changeDeps({ idleTimeoutMs: 100 });
    const conversation = await startedOverseer();
    const first = launches[0];

    await waitUntil(() => first.agent.receivedTypes().includes('end_session'));
    await service.sendMessage(conversation.id, 'follow up');

    expect(endRequests(first.agent)).toBe(1);
    expect(launches).toHaveLength(2);
    expect(launches[1].resumeThread).toBe('thread-1');
    expect(launches[1].chatId).not.toBe(first.chatId);
    expect(current(conversation).native_id).toBe('thread-1');
    expect(events(conversation)).toEqual([]);
  });

  test('restarts the idle time when a new input arrives', async () => {
    changeDeps({ idleTimeoutMs: 300 });
    const conversation = await startedOverseer();
    const { agent } = launches[0];

    await Bun.sleep(200);
    await service.sendMessage(conversation.id, 'wait');
    agent.endTurn('ok');
    await Bun.sleep(200);

    expect(endRequests(agent)).toBe(0);
    await waitUntil(() => endRequests(agent) === 1);
  });

  test('keeps the idle time of the last message over a restart', async () => {
    const conversation = await startedOverseer();
    const { agent } = launches[0];
    await Bun.sleep(150);

    restartServer({ idleTimeoutMs: 100 });
    agent.connect(manager);

    // The replayed messages are older than the idle time, so the stop needs no new wait.
    await waitUntil(() => endRequests(agent) === 1, 80);
    expect(events(conversation)).toEqual([]);
  });

  test('does not stop a process while a turn runs', async () => {
    changeDeps({ idleTimeoutMs: 60 });
    const conversation = service.getOrCreateMain(OVERSEER);
    await service.sendMessage(conversation.id, 'work');
    const { agent } = launches[0];

    await Bun.sleep(150);
    expect(endRequests(agent)).toBe(0);
    agent.endTurn('done');

    await waitUntil(() => endRequests(agent) === 1);
  });

  test('does not stop a process while a prompt is open', async () => {
    changeDeps({ idleTimeoutMs: 60 });
    await startedOverseer();
    const { agent } = launches[0];
    agent.prompt('request-1', 'Allow?');

    await Bun.sleep(150);
    expect(endRequests(agent)).toBe(0);
    agent.answerPrompt('request-1');

    await waitUntil(() => endRequests(agent) === 1);
  });

  test('does not stop a process while a child session works', async () => {
    changeDeps({ idleTimeoutMs: 60 });
    await startedOverseer();
    const { agent, chatId } = launches[0];
    insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: chatId, hostId: null });
    const child = agentSession('child-chat');
    child.startAgent();

    await Bun.sleep(150);
    expect(endRequests(agent)).toBe(0);
    child.endTurn('child done');

    await waitUntil(() => endRequests(agent) === 1);
  });

  test('delivers a message that arrives during the stop to a new process', async () => {
    onEndRequest = 'ignore';
    changeDeps({ idleTimeoutMs: 60, stopTimeoutMs: 2_000 });
    const conversation = await startedOverseer();
    const { agent } = launches[0];
    await waitUntil(() => endRequests(agent) === 1);

    const sent = service.sendMessage(conversation.id, 'during stop');
    await Bun.sleep(50);
    expect(launches).toHaveLength(1);
    agent.disconnect();
    await sent;

    expect(agent.receivedTypes()).not.toContain('user_input');
    expect(launches).toHaveLength(2);
    expect(launches[1].prompt).toBe('during stop');
  });

  test('does not start a new process when the old one does not end', async () => {
    onEndRequest = 'ignore';
    changeDeps({ idleTimeoutMs: 60, stopTimeoutMs: 40, readyTimeoutMs: 100 });
    const conversation = await startedOverseer();
    const { agent } = launches[0];
    await waitUntil(() => agent.receivedTypes().includes('force_end_session'));

    await expect(service.sendMessage(conversation.id, 'hello')).rejects.toThrow(
      'did not become ready'
    );

    expect(launches).toHaveLength(1);
    expect(agent.receivedTypes()).not.toContain('user_input');
  });

  test('waits for the process to be gone after the session is offline', async () => {
    changeDeps({ idleTimeoutMs: 60, stopTimeoutMs: 2_000 });
    const conversation = await startedOverseer();
    const { agent, chatId } = launches[0];
    const exit = liveProcess(chatId);
    await waitUntil(() => endRequests(agent) === 1);

    const sent = service.sendMessage(conversation.id, 'next');
    await Bun.sleep(50);
    expect(launches).toHaveLength(1);
    await exit();
    await sent;

    expect(launches).toHaveLength(2);
  });

  test('keeps the thread and reports a failed resume, without a new thread', async () => {
    const conversation = await startedOverseer();
    const oldChatId = launches[0].chatId;
    insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: oldChatId, hostId: null });
    launches[0].agent.disconnect();
    let failedChatId = '';
    changeDeps({
      spawn: async (options) => {
        failedChatId = argument(options.args, '--project-chat-id')!;
        expect(argument(options.args, '--resume-thread')).toBe('thread-1');
        return { success: false, error: 'Could not resume Codex thread thread-1: no rollout' };
      },
    });

    await expect(service.sendMessage(conversation.id, 'again')).rejects.toThrow('no rollout');

    expect(current(conversation)).toMatchObject({
      native_id: 'thread-1',
      chat_id: oldChatId,
      turn_in_progress: 0,
    });
    expect(getLaunchedChat(db, failedChatId)).toBeNull();
    expect(getLaunchedChat(db, 'child-chat')?.parent_chat_id).toBe(oldChatId);
    expect(messages(conversation).slice(-2)).toEqual([
      ['user', 'again'],
      ['event', 'The agent did not start: Could not resume Codex thread thread-1: no rollout'],
    ]);
  });

  test('reports the error of a process that fails after its start', async () => {
    const conversation = await startedOverseer();
    launches[0].agent.disconnect();
    let failed: TestSession;
    changeDeps({
      spawn: async (options) => {
        failed = agentSession(argument(options.args, '--project-chat-id')!);
        failed.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
        return { success: true };
      },
    });
    await service.sendMessage(conversation.id, 'again');

    failed!.fail('Could not resume Codex thread thread-1: no rollout');
    failed!.disconnect();
    await waitUntil(() => events(conversation).length === 1);
    await Bun.sleep(50);

    expect(events(conversation)).toEqual([
      ['event', 'The agent did not start: Could not resume Codex thread thread-1: no rollout'],
    ]);
    expect(current(conversation).native_id).toBe('thread-1');
  });

  test('moves the child sessions to the new process', async () => {
    const conversation = await startedOverseer();
    const oldChatId = launches[0].chatId;
    insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: oldChatId, hostId: null });
    launches[0].agent.disconnect();

    await service.sendMessage(conversation.id, 'again');

    expect(getLaunchedChat(db, 'child-chat')?.parent_chat_id).toBe(launches[1].chatId);
  });

  test('stops after 30 idle minutes by default, and then resumes the thread', async () => {
    vi.useFakeTimers();
    try {
      const conversation = await startedOverseer();
      const { agent } = launches[0];

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1);
      expect(endRequests(agent)).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(endRequests(agent)).toBe(1);
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(endRequests(agent)).toBe(1);

      await service.sendMessage(conversation.id, 'again');

      expect(launches).toHaveLength(2);
      expect(launches[1].resumeThread).toBe('thread-1');
      expect(current(conversation).native_id).toBe('thread-1');
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Adds a response that fills the retention limit of an ended chat, so that the trim at the
   * disconnect removes the start message of the agent.
   */
  function fillTranscript(agent: TestSession, endsTurn: boolean): void {
    const stored = manager.getStoredSession(agent.connectionId)!.messages;
    const size = (rawType: string) =>
      estimateDisplayMessageBytes(stored.find((message) => message.rawType === rawType)!);
    const limit = getInactiveSessionRetentionPolicy('chat', 'offline').maxBytes;
    const overhead = size('llm_response') - 'first answer'.length;
    const kept = size('agent_session_start') + (endsTurn ? size('agent_session_end') : 0);
    agent.respond('x'.repeat(limit - kept - overhead - 60));
    if (endsTurn) agent.endTurn();
  }

  const hasStartMessage = (agent: TestSession): boolean =>
    manager
      .getStoredSession(agent.connectionId)!
      .messages.some((message) => message.rawType === 'agent_session_start');

  test('adds no event for an idle stop when the transcript lost its start', async () => {
    changeDeps({ idleTimeoutMs: 100 });
    const conversation = await startedOverseer();
    const { agent } = launches[0];
    fillTranscript(agent, true);

    await waitUntil(() => endRequests(agent) === 1);
    await Bun.sleep(50);

    expect(hasStartMessage(agent)).toBe(false);
    expect(events(conversation)).toEqual([]);
  });

  test('reports an interrupted turn when the transcript lost its start', async () => {
    const conversation = await startedOverseer();
    const { agent } = launches[0];
    await service.sendMessage(conversation.id, 'second question');
    fillTranscript(agent, false);

    agent.disconnect();
    await waitUntil(() => events(conversation).length === 1);
    await Bun.sleep(50);

    expect(hasStartMessage(agent)).toBe(false);
    expect(events(conversation)).toEqual([
      ['event', 'The last turn was interrupted. tim did not repeat it.'],
    ]);
  });

  /** A chat that the agent asked for, which waits for a managed machine. */
  function queueChild(parentChatId: string): { requestId: string; enqueue: () => void } {
    const projectId = getOrCreateProject(db, 'repo-queued-child', { origin: 'created' }).id;
    const requestId = crypto.randomUUID();
    const enqueue = (): void => {
      enqueueManagedLaunch(db, {
        requestId,
        provider: 'sprites',
        projectId,
        target: { kind: 'project_chat' },
        request: { parentChatId },
      });
    };
    enqueue();
    return { requestId, enqueue };
  }

  const parentOfLaunch = (requestId: string) =>
    getManagedLaunch(db, requestId)!.request.parentChatId;

  test('gives a queued child to the new process, and back when the start fails', async () => {
    const conversation = await startedOverseer();
    const oldChatId = launches[0].chatId;
    const child = queueChild(oldChatId);
    launches[0].agent.disconnect();
    let parentDuringStart: string | undefined;
    changeDeps({
      spawn: async () => {
        parentDuringStart = parentOfLaunch(child.requestId);
        return { success: false, error: 'no start' };
      },
    });

    await expect(service.sendMessage(conversation.id, 'again')).rejects.toThrow('no start');
    expect(parentDuringStart).not.toBe(oldChatId);
    expect(parentOfLaunch(child.requestId)).toBe(oldChatId);

    changeDeps({});
    await service.sendMessage(conversation.id, 'once more');
    expect(parentOfLaunch(child.requestId)).toBe(launches[1].chatId);
    // A repeat of the first request is still the same request.
    expect(child.enqueue).not.toThrow();
  });

  test('does not stop a process while a child waits for a managed machine', async () => {
    changeDeps({ idleTimeoutMs: 60 });
    await startedOverseer();
    const { agent, chatId } = launches[0];
    const child = queueChild(chatId);

    await Bun.sleep(150);
    expect(endRequests(agent)).toBe(0);
    cancelManagedLaunch(db, child.requestId);

    await waitUntil(() => endRequests(agent) === 1);
  });

  test('does not end the agent processes when it stops', async () => {
    changeDeps({ idleTimeoutMs: 60 });
    await startedOverseer();

    service.stop();
    await Bun.sleep(150);

    expect(endRequests(launches[0].agent)).toBe(0);
  });

  const state = (conversation: AgentConversationRow) => service.getStatus(conversation.id).state;

  /** Records the conversation ID of each update event. */
  function watchUpdates(): string[] {
    const updates: string[] = [];
    manager.subscribe('agent-conversation:updated', ({ conversationId }) =>
      updates.push(conversationId)
    );
    return updates;
  }

  /** A failed conversation whose resume did not work. It has one child session. */
  async function failedResume(): Promise<{
    conversation: AgentConversationRow;
    oldChatId: string;
  }> {
    const conversation = await startedOverseer();
    const oldChatId = launches[0].chatId;
    insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: oldChatId, hostId: null });
    launches[0].agent.disconnect();
    changeDeps({ spawn: async () => ({ success: false, error: 'no rollout' }) });
    await expect(service.sendMessage(conversation.id, 'resume')).rejects.toThrow('no rollout');
    return { conversation, oldChatId };
  }

  test('reports the states of a conversation with its live connection', async () => {
    const conversation = service.getOrCreateMain(OVERSEER);
    expect(service.getStatus(conversation.id)).toEqual({ state: 'asleep', connectionId: null });

    await service.sendMessage(conversation.id, 'question');
    const { agent } = launches[0];
    expect(service.getStatus(conversation.id)).toEqual({
      state: 'working',
      connectionId: agent.connectionId,
    });
    agent.prompt('request-1', 'Allow?');
    expect(state(conversation)).toBe('waiting');
    agent.answerPrompt('request-1');
    agent.endTurn('answer');
    expect(state(conversation)).toBe('idle');

    await service.sendMessage(conversation.id, 'break');
    agent.endTurn(undefined, false);
    expect(state(conversation)).toBe('failed');
    await service.sendMessage(conversation.id, 'try again');
    expect(state(conversation)).toBe('working');
    agent.endTurn('better');

    agent.disconnect();
    expect(service.getStatus(conversation.id)).toEqual({ state: 'asleep', connectionId: null });
  });

  test('reports starting from the send until the agent starts', async () => {
    const spawned = Promise.withResolvers<{ success: true }>();
    changeDeps({ spawn: () => spawned.promise });
    const conversation = service.getOrCreateMain(OVERSEER);

    const sent = service.sendMessage(conversation.id, 'question');
    expect(state(conversation)).toBe('starting');
    spawned.resolve({ success: true });
    await sent;

    // The process did not connect yet.
    expect(state(conversation)).toBe('starting');
  });

  test('does not report a bound conversation as failed before the local discovery', async () => {
    const conversation = await startedOverseer();
    service.stop();
    launches[0].agent.loseServer();
    startServer({}, { discovered: false });

    expect(state(conversation)).toBe('starting');

    service.localDiscoveryComplete();
    await waitUntil(() => state(conversation) === 'asleep');
  });

  test('emits an update for a new message and for a new state, not for each output', async () => {
    const updates = watchUpdates();
    const conversation = await startedOverseer();
    await service.sendMessage(conversation.id, 'work');
    const { agent } = launches[0];
    expect(updates.length).toBeGreaterThan(0);
    updates.length = 0;

    agent.structured({ type: 'llm_tool_use', toolName: 'shell' });
    agent.structured({ type: 'llm_tool_use', toolName: 'shell' });
    expect(updates).toEqual([]);

    agent.prompt('request-1', 'Allow?');
    expect(updates).toEqual([conversation.id]);
    agent.answerPrompt('request-1');
    updates.length = 0;
    agent.respond('progress');
    expect(updates).toEqual([conversation.id]);
    updates.length = 0;
    agent.endTurn();
    expect(updates).toEqual([conversation.id]);
  });

  test('starts a new conversation after a failed resume, and keeps the history', async () => {
    const { conversation, oldChatId } = await failedResume();
    expect(service.getStatus(conversation.id)).toEqual({ state: 'failed', connectionId: null });
    const history = messages(conversation);
    const updates = watchUpdates();

    const next = await service.startNewConversation(conversation.id);

    expect(updates).toContain(next.id);
    expect(next.id).not.toBe(conversation.id);
    expect(next).toMatchObject({ native_id: null, chat_id: null, last_error: null });
    expect(service.getOrCreateMain(OVERSEER).id).toBe(next.id);
    expect(current(conversation).archived_at).not.toBeNull();
    expect(messages(conversation)).toEqual(history);
    expect(messages(next)).toEqual([]);
    expect(state(next)).toBe('asleep');
    // A second request for the same conversation makes no third one.
    expect((await service.startNewConversation(conversation.id)).id).toBe(next.id);
    await expect(service.sendMessage(conversation.id, 'old')).rejects.toThrow('archived');
    expect(messages(conversation)).toEqual(history);

    changeDeps({});
    await service.sendMessage(next.id, 'fresh start');

    expect(launches).toHaveLength(2);
    expect(launches[1].resumeThread).toBeUndefined();
    expect(getLaunchedChat(db, 'child-chat')?.parent_chat_id).toBe(launches[1].chatId);
    expect(current(next).chat_id).not.toBe(oldChatId);
  });

  test('gives the children back when the new conversation does not start', async () => {
    const { conversation, oldChatId } = await failedResume();
    const next = await service.startNewConversation(conversation.id);

    await expect(service.sendMessage(next.id, 'fails too')).rejects.toThrow('no rollout');

    expect(getLaunchedChat(db, 'child-chat')?.parent_chat_id).toBe(oldChatId);
    expect(current(next)).toMatchObject({ chat_id: null, native_id: null });
    expect(state(next)).toBe('failed');

    // The children are still found through the conversation before.
    const third = await service.startNewConversation(next.id);
    changeDeps({});
    await service.sendMessage(third.id, 'works');
    expect(getLaunchedChat(db, 'child-chat')?.parent_chat_id).toBe(launches[1].chatId);
  });

  test('ends a live process before it starts a new conversation', async () => {
    const conversation = await startedOverseer();
    await service.sendMessage(conversation.id, 'break');
    const { agent } = launches[0];
    agent.endTurn(undefined, false);

    const next = await service.startNewConversation(conversation.id);

    expect(endRequests(agent)).toBe(1);
    expect(next.id).not.toBe(conversation.id);
    expect(events(conversation)).toEqual([['event', 'The turn ended without success.']]);
  });

  test('can leave a process that does not end', async () => {
    onEndRequest = 'ignore';
    changeDeps({ idleTimeoutMs: 60, stopTimeoutMs: 40 });
    const conversation = await startedOverseer();
    const { agent } = launches[0];
    await waitUntil(() => state(conversation) === 'failed');

    const next = await service.startNewConversation(conversation.id);
    await service.sendMessage(next.id, 'hello');

    expect(agent.receivedTypes()).not.toContain('user_input');
    expect(launches).toHaveLength(2);
    expect(launches[1].resumeThread).toBeUndefined();
  });

  test('refuses a new conversation without a failure', async () => {
    const conversation = await startedOverseer();

    await expect(service.startNewConversation(conversation.id)).rejects.toThrow(
      'only after a failure'
    );

    expect(current(conversation).archived_at).toBeNull();
    expect(endRequests(launches[0].agent)).toBe(0);
  });

  test('does not stop a process while a research subagent is active', async () => {
    changeDeps({ idleTimeoutMs: 60 });
    await startedOverseer();
    const { agent } = launches[0];
    agent.structured({ type: 'research_agents', active: 2 });

    await Bun.sleep(150);
    expect(endRequests(agent)).toBe(0);
    agent.structured({ type: 'research_agents', active: 1 });
    await Bun.sleep(150);
    expect(endRequests(agent)).toBe(0);
    const ended = Date.now();
    agent.structured({ type: 'research_agents', active: 0 });

    await waitUntil(() => endRequests(agent) === 1);
    // The end of the research is activity, so the idle time starts again.
    expect(Date.now() - ended).toBeGreaterThanOrEqual(50);
  });

  describe('task conversations', () => {
    const launchOf = (prompt: string): Launch => launches.find((each) => each.prompt === prompt)!;
    const parentOf = (chatId: string) => getLaunchedChat(db, chatId)?.parent_chat_id;

    /** A task whose first turn is complete. */
    async function startedTask(question: string): Promise<AgentConversationRow> {
      const task = service.createTask(OVERSEER);
      await service.sendMessage(task.id, question);
      launchOf(question).agent.endTurn(`answer to ${question}`);
      return task;
    }

    test('keeps each exchange in its own conversation, also when replies cross', async () => {
      const main = await startedOverseer();
      const first = service.createTask(OVERSEER);
      const second = service.createTask(OVERSEER);
      expect(launches).toHaveLength(1);
      expect(first).toMatchObject({
        kind: 'task',
        title: 'New task',
        working_directory: main.working_directory,
      });

      await Promise.all([
        service.sendMessage(first.id, 'one'),
        service.sendMessage(second.id, 'two'),
      ]);
      expect([state(first), state(second)]).toEqual(['working', 'working']);
      launchOf('two').agent.endTurn('second reply');
      expect([state(first), state(second)]).toEqual(['working', 'idle']);
      launchOf('one').agent.endTurn('first reply');

      expect(service.getOrCreateMain(OVERSEER).id).toBe(main.id);
      expect(messages(main)).toEqual([
        ['user', 'first question'],
        ['agent', 'first answer'],
      ]);
      expect(messages(first)).toEqual([
        ['user', 'one'],
        ['agent', 'first reply'],
      ]);
      expect(messages(second)).toEqual([
        ['user', 'two'],
        ['agent', 'second reply'],
      ]);
      expect(current(first).native_id).not.toBe(current(second).native_id);
    });

    test('resumes the own thread of a task after a restart', async () => {
      await startedOverseer();
      const first = await startedTask('one');
      await startedTask('two');
      const threadId = current(first).native_id;

      restartServer();
      await service.sendMessage(first.id, 'again');

      expect(threadId).not.toBeNull();
      expect(launchOf('again').resumeThread).toBe(threadId);
      expect(messages(first).slice(-1)).toEqual([['user', 'again']]);
    });

    test('records a research result in the conversation that asked for it', async () => {
      changeDeps({ idleTimeoutMs: 60 });
      const main = await startedOverseer();
      const task = await startedTask('look it up');
      const { agent } = launchOf('look it up');
      agent.structured({ type: 'research_agents', active: 1 });
      // The user looks at the main conversation while the research of the task runs.
      await service.sendMessage(main.id, 'something else');

      agent.structured({
        type: 'user_terminal_input',
        content: 'Final result: in parser.ts',
        source: 'session',
        sourceName: 'finder',
      });
      agent.structured({ type: 'research_agents', active: 0 });
      agent.endTurn('The parser is in parser.ts.');

      await waitUntil(() => messages(task).at(-1)?.[1] === 'The parser is in parser.ts.');
      expect(messages(task).slice(-2)).toEqual([
        ['event', 'Final result: in parser.ts'],
        ['agent', 'The parser is in parser.ts.'],
      ]);
      expect(JSON.stringify(messages(main))).not.toContain('parser');
    });

    test('stops an idle task and leaves a working one', async () => {
      changeDeps({ idleTimeoutMs: 40 });
      const busy = service.createTask(OVERSEER);
      await service.sendMessage(busy.id, 'long work');
      const idle = await startedTask('short work');

      await waitUntil(() => state(idle) === 'asleep');

      expect(endRequests(launchOf('short work').agent)).toBe(1);
      expect(endRequests(launchOf('long work').agent)).toBe(0);
      expect(state(busy)).toBe('working');
    });

    test('takes the title from the first message, before the process starts', async () => {
      const main = await startedOverseer();
      const task = service.createTask(OVERSEER);
      const long = `\n  Fix the ${'very '.repeat(20)}slow test  \nMore details`;

      await service.sendMessage(task.id, long);

      const { title } = current(task);
      expect(title).toMatch(/^Fix the very .*…$/);
      expect(title.length).toBeLessThanOrEqual(61);
      expect(argument(launches[1].options.args, '--title')).toBe(title);
      expect(getLaunchedChat(db, launches[1].chatId)?.title).toBe(title);
      await service.sendMessage(task.id, 'Another subject');
      expect(current(task).title).toBe(title);
      await service.sendMessage(main.id, 'Not a title');
      expect(current(main).title).toBe('Overseer');
    });

    test('gives a new task no children of the main or of archived conversations', async () => {
      const main = await startedOverseer();
      insertLaunchedChat(db, {
        chatId: 'child-chat',
        parentChatId: launches[0].chatId,
        hostId: null,
      });
      launches[0].agent.disconnect();
      db.run("UPDATE agent_conversation SET archived_at = '2026-01-01' WHERE id = ?", [main.id]);

      await startedTask('one');

      expect(parentOf('child-chat')).toBe(launches[0].chatId);
    });

    test('replaces a failed task, which keeps its children, and only that task', async () => {
      const main = await startedOverseer();
      const other = await startedTask('other');
      const task = await startedTask('broken');
      const { agent, chatId } = launchOf('broken');
      insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: chatId, hostId: null });
      await service.sendMessage(task.id, 'break');
      agent.endTurn(undefined, false);
      const before = [current(main), current(other)];
      const history = messages(task);

      const next = await service.startNewConversation(task.id);

      expect(next).toMatchObject({
        kind: 'task',
        title: 'broken',
        provider: 'codex',
        model: null,
        working_directory: task.working_directory,
        replaces_id: task.id,
        native_id: null,
      });
      expect(current(task).archived_at).not.toBeNull();
      expect(messages(task)).toEqual(history);
      expect([current(main), current(other)]).toEqual(before);
      expect((await service.startNewConversation(task.id)).id).toBe(next.id);
      expect(listAgentConversations(db, main.agent_id)).toHaveLength(4);

      await service.sendMessage(next.id, 'fresh');

      expect(launchOf('fresh').resumeThread).toBeUndefined();
      expect(parentOf('child-chat')).toBe(launchOf('fresh').chatId);
    });

    test('refuses a task of a disabled project agent', async () => {
      const project = getOrCreateProject(db, 'github.com/acme/app', {
        origin: 'created',
        projectAgent: null,
      });
      const task = createTaskConversation(db, getOrCreateProjectAgent(db, project.uuid).id, {
        title: 'New task',
        provider: 'codex',
        model: null,
        workingDirectory: tempDir,
      });

      await expect(service.sendMessage(task.id, 'hello')).rejects.toThrow('is disabled');
      await expect(service.startNewConversation(task.id)).rejects.toThrow('is disabled');
      expect(launches).toHaveLength(0);
    });
  });

  describe('memory', () => {
    const memoryArgument = (launch: Launch) =>
      argument(launch.options.args, '--agent-memory-directory');

    test('keeps the saved instructions for a new server', async () => {
      await service.saveInstructions(OVERSEER, 'Answer briefly.');
      restartServer();
      expect(await service.loadInstructions(OVERSEER)).toBe('Answer briefly.');
    });

    test('gives a process the instructions file of the configured directory', async () => {
      const main = service.getOrCreateMain(OVERSEER);
      const directory = path.join(tempDir, 'custom');
      changeDeps({ overseerDirectory: directory });
      await service.saveInstructions(OVERSEER, 'Answer briefly.');

      await service.sendMessage(main.id, 'question');

      const file = argument(launches[0].options.args, '--agent-instructions-file');
      expect(file).toBe(path.join(directory, 'INSTRUCTIONS.md'));
      expect(fs.readFileSync(file!, 'utf8')).toBe('Answer briefly.');
    });

    test('gives each kind of new conversation the configured directory', async () => {
      const directory = path.join(tempDir, 'custom');
      changeDeps({ overseerDirectory: directory });
      const main = service.getOrCreateMain(OVERSEER);
      const task = service.createTask(OVERSEER);
      expect(main.working_directory).toBe(directory);
      expect(task.working_directory).toBe(directory);

      for (const conversation of [main, task]) {
        await service.sendMessage(conversation.id, 'question');
        const launch = launches.at(-1)!;
        expect(launch.options.cwd).toBe(directory);
        expect(memoryArgument(launch)).toBe(path.join(directory, 'memory'));
        launch.agent.structured({
          type: 'agent_session_end',
          success: false,
          turn: { id: 't', status: 'failed' },
        });
        launch.agent.disconnect();
        await waitUntil(() => service.getStatus(conversation.id).state === 'failed');
      }
    });

    test('keeps the directory of an earlier conversation, and gives it the current memory', async () => {
      const main = service.getOrCreateMain(OVERSEER);
      const task = service.createTask(OVERSEER);
      const earlier = main.working_directory;
      const directory = path.join(tempDir, 'custom');
      changeDeps({ overseerDirectory: directory });

      await service.sendMessage(main.id, 'question');
      expect(launches[0].options.cwd).toBe(earlier);
      expect(memoryArgument(launches[0])).toBe(path.join(directory, 'memory'));
      expect(current(task).working_directory).toBe(earlier);

      // New tasks, and replacements of both kinds, use the configured directory.
      expect(service.createTask(OVERSEER).working_directory).toBe(directory);
      for (const conversation of [main, task]) {
        if (conversation === task) await service.sendMessage(task.id, 'question');
        const launch = launches.at(-1)!;
        launch.agent.structured({
          type: 'agent_session_end',
          success: false,
          turn: { id: 't', status: 'failed' },
        });
        launch.agent.disconnect();
        await waitUntil(() => service.getStatus(conversation.id).state === 'failed');
        const next = await service.startNewConversation(conversation.id);
        expect(next.working_directory).toBe(directory);
      }
    });

    test('creates a deleted memory again for a launch, and keeps existing notes', async () => {
      const main = service.getOrCreateMain(OVERSEER);
      const memory = path.join(main.working_directory, 'memory');
      await service.sendMessage(main.id, 'question');
      fs.writeFileSync(path.join(memory, 'color.md'), 'blue');
      fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'the index');
      const task = service.createTask(OVERSEER);
      await service.sendMessage(task.id, 'question');

      expect(fs.readFileSync(path.join(memory, 'color.md'), 'utf8')).toBe('blue');
      expect(fs.readFileSync(path.join(memory, 'MEMORY.md'), 'utf8')).toBe('the index');

      fs.rmSync(memory, { recursive: true });
      const next = service.createTask(OVERSEER);
      await service.sendMessage(next.id, 'question');

      expect(fs.readFileSync(path.join(memory, 'MEMORY.md'), 'utf8')).toBe('# Memory\n');
      // Notes are files only. They do not go into plan data.
      expect(db.query('SELECT count(*) AS count FROM plan').get()).toEqual({ count: 0 });
    });
  });

  describe('project agents', () => {
    let app: Project;
    let checkout: string;

    beforeEach(() => {
      app = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      checkout = addCheckout(app, 'app');
      enable(app);
    });

    const ownerOf = (project: Project) => ({ role: 'project', projectUuid: project.uuid }) as const;
    const directoryOf = (project: Project) =>
      path.join(tempDir, 'config', 'tim', 'agents', 'projects', project.uuid);

    function addCheckout(project: Project, name: string): string {
      const directory = path.join(tempDir, name);
      fs.mkdirSync(directory);
      recordWorkspace(db, {
        projectId: project.id,
        taskId: name,
        workspacePath: directory,
        workspaceType: 'primary',
      });
      return directory;
    }

    function enable(project: Project, setting: Record<string, unknown> = {}): void {
      setProjectSetting(db, project.id, 'projectAgent', { enabled: true, ...setting });
    }

    /** The setting changes, and the server applies it now. */
    function disable(project: Project = app): void {
      setProjectSetting(db, project.id, 'projectAgent', { enabled: false });
      service.reconcile();
    }

    const flag = (launch: Launch, name: string) => argument(launch.options.args, name);
    const lastError = (conversation: AgentConversationRow) => current(conversation).last_error;
    const DISABLED_EVENT = [
      'event',
      'The agent was disabled during a turn. tim did not repeat it.',
    ] as const;

    async function startedProjectAgent(): Promise<AgentConversationRow> {
      const main = service.getOrCreateMain(ownerOf(app));
      await service.sendMessage(main.id, 'first question');
      launches.at(-1)!.agent.endTurn('first answer');
      return main;
    }

    test('starts in the checkout, with the memory in the directory of the agent', async () => {
      const main = service.getOrCreateMain(ownerOf(app));
      expect(main).toMatchObject({
        title: 'github.com/acme/app agent',
        working_directory: checkout,
      });
      expect(service.getOrCreateMain(ownerOf(app)).id).toBe(main.id);
      expect(service.createTask(ownerOf(app)).working_directory).toBe(checkout);

      await service.sendMessage(main.id, 'question');

      const [launch] = launches;
      expect(launch.options.cwd).toBe(checkout);
      expect(flag(launch, '--agent-conversation')).toBe('project');
      expect(flag(launch, '--agent-memory-directory')).toBe(path.join(directoryOf(app), 'memory'));
      expect(flag(launch, '--agent-instructions-file')).toBe(
        path.join(directoryOf(app), 'INSTRUCTIONS.md')
      );
      expect(launch.options.args).not.toContain('--allow-all-tools');
      expect(fs.readdirSync(checkout)).toEqual([]);
      const row = getLaunchedChat(db, launch.chatId)!;
      expect(row).toMatchObject({ agent_id: main.agent_id, project_id: app.id });
      expect(resolveAgentScope(db, row)).toEqual({ kind: 'project', projectId: app.id });
    });

    test('uses its own directory without a checkout on this server', () => {
      const remoteOnly = getOrCreateProject(db, 'github.com/acme/remote', { origin: 'created' });
      const removed = getOrCreateProject(db, 'github.com/acme/removed', { origin: 'created' });
      fs.rmdirSync(addCheckout(removed, 'removed'));
      for (const project of [remoteOnly, removed]) {
        enable(project);
        const main = service.getOrCreateMain(ownerOf(project));
        expect(main.working_directory).toBe(directoryOf(project));
        expect(fs.statSync(directoryOf(project)).mode & 0o777).toBe(0o700);
      }
      expect(fs.existsSync(path.join(tempDir, 'removed'))).toBe(false);
    });

    test('uses the directory of a directory project', () => {
      const notes = getOrCreateProject(db, 'directory:notes', {
        origin: 'created',
        kind: 'directory',
      });
      const directory = addCheckout(notes, 'notes');
      enable(notes);

      expect(service.getOrCreateMain(ownerOf(notes)).working_directory).toBe(directory);
    });

    test('does not create a missing checkout, and a new conversation resolves again', async () => {
      const main = await startedProjectAgent();
      launches[0].agent.disconnect();
      fs.rmdirSync(checkout);

      await expect(service.sendMessage(main.id, 'again')).rejects.toThrow('does not exist');

      expect(fs.existsSync(checkout)).toBe(false);
      expect(launches).toHaveLength(1);
      expect(service.getStatus(main.id).state).toBe('failed');
      const next = await service.startNewConversation(main.id);
      expect(next.working_directory).toBe(directoryOf(app));
    });

    test('keeps identity, memory, and instructions apart for two projects', async () => {
      const other = getOrCreateProject(db, 'github.com/acme/other', { origin: 'created' });
      enable(other);
      await service.saveInstructions(ownerOf(app), 'Use tables.');

      const first = service.getOrCreateMain(ownerOf(app));
      const second = service.getOrCreateMain(ownerOf(other));
      await service.sendMessage(first.id, 'one');
      await service.sendMessage(second.id, 'two');

      expect(first.agent_id).not.toBe(second.agent_id);
      expect(flag(launches[0], '--agent-memory-directory')).not.toBe(
        flag(launches[1], '--agent-memory-directory')
      );
      expect(await service.loadInstructions(ownerOf(app))).toBe('Use tables.');
      expect(await service.loadInstructions(ownerOf(other))).toBe('');
      expect(await service.loadInstructions(OVERSEER)).toBe('');
    });

    test('takes the defaults from the project setting, and keeps started conversations', async () => {
      const main = await startedProjectAgent();
      enable(app, { provider: 'claude', model: 'haiku', events: { sessions: false } });

      const task = service.createTask(ownerOf(app));
      const chosen = service.createTask(ownerOf(app), { provider: 'codex', model: null });

      expect(task).toMatchObject({ provider: 'claude', model: 'haiku' });
      expect(chosen).toMatchObject({ provider: 'codex', model: null });
      expect(service.getOrCreateMain(ownerOf(app))).toMatchObject({
        id: main.id,
        provider: 'codex',
        model: 'gpt-6-luna:high',
      });
      expect(getAgentDefaults(db, main.agent_id)).toEqual({ provider: 'claude', model: 'haiku' });
    });

    test('saves defaults to the setting, and refuses an earlier revision', async () => {
      enable(app, { events: { sessions: false } });
      const main = service.getOrCreateMain(ownerOf(app));
      const revision = getProjectSettingWithMetadata(db, app.id, 'projectAgent')!.revision;

      await service.setDefaults(ownerOf(app), { provider: 'claude', model: null }, revision);

      expect(getProjectSetting(db, app.id, 'projectAgent')).toEqual({
        enabled: true,
        provider: 'claude',
        model: null,
        events: { sessions: false },
      });
      // The main conversation did not start.
      expect(current(main).provider).toBe('claude');
      await expect(
        service.setDefaults(ownerOf(app), { provider: 'codex', model: null }, revision)
      ).rejects.toThrow();
      expect(current(main).provider).toBe('claude');
    });

    test('a start of the overseer leaves the project notes, and starts no project agent', async () => {
      const memory = path.join(directoryOf(app), 'memory');
      fs.mkdirSync(memory, { recursive: true });
      fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'the index');

      await startedOverseer();

      expect(fs.readdirSync(memory)).toEqual(['MEMORY.md']);
      expect(fs.readFileSync(path.join(memory, 'MEMORY.md'), 'utf8')).toBe('the index');
      expect(launches).toHaveLength(1);
      expect(listProjectAgentIdentities(db)).toEqual([]);
    });

    test('refuses all work of a disabled agent, and leaves the overseer', async () => {
      const main = await startedProjectAgent();
      const overseer = await startedOverseer();
      disable();

      await expect(service.sendMessage(main.id, 'more')).rejects.toThrow('is disabled');
      await expect(service.startNewConversation(main.id)).rejects.toThrow('is disabled');
      await expect(
        service.setDefaults(ownerOf(app), { provider: 'claude', model: null })
      ).rejects.toThrow('is disabled');
      expect(() => service.createTask(ownerOf(app))).toThrow('is disabled');
      expect(resolveAgentScope(db, getLaunchedChat(db, launches[0].chatId)!)).toBeNull();

      await service.sendMessage(overseer.id, 'still here');
      expect(endRequests(launches[1].agent)).toBe(0);
    });

    test('stops the idle main and task processes, and resumes them after a re-enable', async () => {
      const main = await startedProjectAgent();
      const task = service.createTask(ownerOf(app));
      await service.sendMessage(task.id, 'task question');
      launches[1].agent.endTurn('task answer');
      const history = messages(main);
      const threadId = current(main).native_id;
      const { chatId } = launches[0];
      fs.writeFileSync(path.join(directoryOf(app), 'memory', 'color.md'), 'blue');
      insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: chatId, hostId: null });
      const child = agentSession('child-chat');
      child.startAgent();

      disable();

      await waitUntil(() => state(main) === 'asleep' && state(task) === 'asleep');
      expect(launches.map((launch) => endRequests(launch.agent))).toEqual([1, 1]);
      expect(endRequests(child)).toBe(0);
      expect(messages(main)).toEqual(history);
      expect(lastError(main)).toBeNull();
      expect(current(main)).toMatchObject({ chat_id: chatId, archived_at: null });

      enable(app);
      await service.sendMessage(main.id, 'again');

      const resumed = launches.at(-1)!;
      expect(resumed.resumeThread).toBe(threadId);
      expect(flag(resumed, '--agent-memory-directory')).toBe(path.join(directoryOf(app), 'memory'));
      expect(fs.readFileSync(path.join(directoryOf(app), 'memory', 'color.md'), 'utf8')).toBe(
        'blue'
      );
      expect(getLaunchedChat(db, 'child-chat')?.parent_chat_id).toBe(resumed.chatId);
      expect(events(main)).toEqual([]);
    });

    test('stops a process during a turn with an open prompt, without a failure', async () => {
      const main = await startedProjectAgent();
      await service.sendMessage(main.id, 'long work');
      const { agent, chatId } = launches[0];
      agent.prompt('request-1', 'Allow?');
      insertLaunchedChat(db, { chatId: 'child-chat', parentChatId: chatId, hostId: null });
      agentSession('child-chat').startAgent();

      disable();

      await waitUntil(() => state(main) === 'asleep');
      expect(endRequests(agent)).toBe(1);
      expect(events(main)).toEqual([DISABLED_EVENT]);
      expect(lastError(main)).toBeNull();
      expect(current(main).turn_in_progress).toBe(0);
      service.reconcile();
      enable(app);
      await service.sendMessage(main.id, 'again');
      expect(events(main)).toEqual([DISABLED_EVENT]);
    });

    test('stops a process with active research', async () => {
      const main = await startedProjectAgent();
      const { agent } = launches[0];
      agent.structured({ type: 'research_agents', active: 1 });

      disable();

      await waitUntil(() => state(main) === 'asleep');
      expect(endRequests(agent)).toBe(1);
      expect(events(main)).toEqual([]);
    });

    test('stops a process that connects after the disable', async () => {
      const spawned: string[] = [];
      changeDeps({
        spawn: async (options) => {
          spawned.push(argument(options.args, '--project-chat-id')!);
          return { success: true };
        },
      });
      const main = service.getOrCreateMain(ownerOf(app));
      await service.sendMessage(main.id, 'question');

      disable();
      await Bun.sleep(50);
      const agent = agentSession(spawned[0]);
      agent.startAgent();

      await waitUntil(() => state(main) === 'asleep');
      expect(endRequests(agent)).toBe(1);
      expect(events(main)).toEqual([DISABLED_EVENT]);
      expect(lastError(main)).toBeNull();
    });

    test('fails a waiting message promptly, and starts no process for it', async () => {
      let spawned = 0;
      changeDeps({
        readyTimeoutMs: 60_000,
        spawn: async () => {
          spawned++;
          return { success: true };
        },
      });
      const main = service.getOrCreateMain(ownerOf(app));
      await service.sendMessage(main.id, 'question');
      const waiting = service.sendMessage(main.id, 'second');
      await Bun.sleep(30);

      disable();

      await expect(waiting).rejects.toThrow('is disabled');
      expect(spawned).toBe(1);
      expect(messages(main)).toEqual([['user', 'question']]);
    });

    test('stops a process that still runs when the server starts', async () => {
      const main = await startedProjectAgent();
      const { agent, chatId } = launches[0];
      const exit = liveProcess(chatId);
      setProjectSetting(db, app.id, 'projectAgent', { enabled: false });

      restartServer();
      onEndRequest = 'ignore';
      agent.connect(manager);

      await waitUntil(() => endRequests(agent) === 1);
      await exit();
      agent.disconnect();
      await waitUntil(() => state(main) === 'asleep');
      expect(lastError(main)).toBeNull();
    });

    test('finds a change of the setting by itself', async () => {
      changeDeps({ reconcileMs: 20 });
      const main = await startedProjectAgent();
      const updates = watchUpdates();

      setProjectSetting(db, app.id, 'projectAgent', { enabled: false });

      await waitUntil(() => endRequests(launches[0].agent) === 1);
      expect(updates).toContain(main.id);
    });
  });
});
