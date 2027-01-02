import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import { TestSession, type TestSessionOptions } from '#lib/test-utils/test_session.js';
import { openDatabase } from '$tim/db/database.js';
import {
  archiveAgentConversation,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  listProjectAgentIdentities,
  setAgentConversationChat,
  type AgentConversationRow,
  type AgentIdentityRow,
} from '$tim/db/agent_conversation.js';
import { listUndeliveredAgentRequests } from '$tim/db/agent_request.js';
import {
  getLaunchedChat,
  insertLaunchedChat,
  listChildLaunchedChats,
  markLaunchedChatEnded,
  recordLaunchedChatResult,
  type SessionAccess,
} from '$tim/db/launched_chat.js';
import type { TimConfig } from '$tim/configSchema.js';
import { enqueueManagedLaunch, listQueuedManagedLaunches } from '$tim/db/managed_machine.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { getProjectAgentStatus, setProjectAgentStatus } from '$tim/db/project_agent_status.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import { RunnerClient } from '$tim/runner/client.js';
import type { RunnerToServerMessage } from '$tim/runner/protocol.js';
import { SessionRelay } from '$tim/runner/session_relay.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';

import { AgentConversationService } from './agent_conversations.js';
import { SessionToolService, type SessionToolServiceDeps } from './session_tools.js';
import { projectLabel } from './session_tool_targets.js';

const quietLogger = { log() {}, warn() {}, error() {} };

describe('SessionToolService', () => {
  let tempDir: string;
  let db: Database;
  let server: RunnerTestServer;
  let service: SessionToolService;
  let project: Project;
  let spawn: ReturnType<typeof vi.fn<SpawnDetachedTimProcess>>;
  let nowMs: number | undefined;

  function startService(changes: Partial<SessionToolServiceDeps> = {}): void {
    service = new SessionToolService({
      ...changes,
      db,
      hub: server.hub,
      remoteLaunchClient: server.client,
      manager: server.manager,
      spawn,
      now: () => nowMs ?? Date.now(),
    });
    service.start();
  }

  function setup(options: { launchTimeoutMs?: number } = {}): void {
    server = new RunnerTestServer(db, options);
    startService();
  }

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-session-tools-')));
    db = openDatabase(':memory:');
    spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
    nowMs = undefined;
    project = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' });
    recordWorkspace(db, {
      projectId: project.id,
      taskId: 'primary',
      workspacePath: tempDir,
      workspaceType: 'primary',
    });
  });

  afterEach(async () => {
    service.stop();
    server.stop();
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** A chat that the server started with access to the session tools. */
  function manager(
    chatId: string,
    sessionAccess: SessionAccess = 'children',
    title = chatId
  ): TestSession {
    insertLaunchedChat(db, { chatId, hostId: 'server-node', projectId: project.id, sessionAccess });
    return runningChat(chatId, { title });
  }

  function child(chatId: string, parentChatId: string, options: TestSessionOptions = {}) {
    insertLaunchedChat(db, {
      chatId,
      hostId: options.host?.hostId ?? 'server-node',
      parentChatId,
      title: chatId,
    });
    return runningChat(chatId, options);
  }

  function runningChat(chatId: string, options: TestSessionOptions = {}): TestSession {
    const connectionId = options.host
      ? `${options.host.hostId}:${chatId}-connection`
      : `${chatId}-connection`;
    const session = new TestSession(server.manager, connectionId, { chatId, ...options });
    session.startAgent();
    session.endTurn(`${chatId} is ready`);
    return session;
  }

  async function configureAgentSession(): Promise<void> {
    const git = Bun.spawnSync(['git', 'init', '-q', tempDir]);
    if (git.exitCode !== 0) throw new Error('Could not initialize the test repository');
    await fs.mkdir(path.join(tempDir, '.tim', 'config'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, '.tim', 'config', 'tim.yml'),
      'agentSession:\n  executor: codex-cli\n  model: agent-model\nchat:\n  - executor: claude-code\n    model: chat-model\n'
    );
  }

  describe('permission', () => {
    beforeEach(() => setup());

    test('AS-3: a normal chat gets no grant, and a direct request is refused', async () => {
      const chat = runningChat('normal');
      const result = await chat.request('StartTimSession', { prompt: 'x', directory: tempDir });
      expect(result).toEqual({ ok: false, text: expect.stringContaining('not have permission') });
      expect(chat.receivedTypes()).not.toContain('session_tools_granted');
      expect(spawn).not.toHaveBeenCalled();
      expect(listChildLaunchedChats(db, 'normal')).toEqual([]);
    });

    test('an authorized chat gets the grant one time for each connection', () => {
      const parent = manager('parent');
      const grants = () =>
        parent.receivedTypes().filter((type) => type === 'session_tools_granted').length;
      expect(grants()).toBe(1);
      parent.disconnect();
      parent.connect();
      expect(grants()).toBe(2);

      // A service that starts later grants the sessions that are already connected.
      service.stop();
      startService();
      expect(grants()).toBe(3);
    });

    test('a session on a different host cannot use the chat ID of an authorized chat', async () => {
      server.addHost('laptop', 'Laptop');
      insertLaunchedChat(db, { chatId: 'c1', hostId: 'server-node', sessionAccess: 'all' });
      const impostor = runningChat('c1', { host: { hostId: 'laptop', hostName: 'Laptop' } });
      expect(impostor.receivedTypes()).not.toContain('session_tools_granted');
      expect((await impostor.request('ListTimSessions')).ok).toBe(false);

      // The session list does not show the impostor as the authorized chat.
      const other = manager('other', 'all');
      const list = await other.request('ListTimSessions', { scope: 'all' });
      expect(list.text).toContain('Session ID: laptop:c1-connection');
    });

    test('AS-4: a child can only send messages to its parent', async () => {
      const parent = manager('parent');
      const unrelated = runningChat('unrelated');
      const worker = child('worker', 'parent');

      expect(await worker.request('SendTimSessionMessage', { message: 'A question' })).toEqual({
        ok: true,
        text: 'The message was sent to the session that started this session.',
      });
      expect(parent.inputs).toEqual([
        {
          content: expect.stringMatching(/session "worker"[^]*\n\nA question$/),
          sourceName: 'worker',
        },
      ]);

      const attempts = [
        worker.request('StartTimSession', { prompt: 'x', directory: tempDir }),
        worker.request('SendTimSessionMessage', { sessionId: 'unrelated', message: 'x' }),
        worker.request('ListTimSessions'),
        worker.request('StopTimSession', { sessionId: 'parent' }),
      ];
      expect((await Promise.all(attempts)).map((result) => result.ok)).toEqual(
        Array.from({ length: 4 }, () => false)
      );
      expect(spawn).not.toHaveBeenCalled();
      expect(unrelated.inputs).toEqual([]);
      expect(parent.receivedTypes()).not.toContain('end_session');

      parent.disconnect();
      expect(await worker.request('SendTimSessionMessage', { message: 'x' })).toEqual({
        ok: false,
        text: expect.stringContaining('ended'),
      });
    });

    test('AS-11: the access level controls the target sessions', async () => {
      const limited = manager('limited');
      const full = manager('full', 'all');
      const unrelated = runningChat('unrelated');
      unrelated.endTurn('unrelated result');

      for (const session of [limited, full]) {
        const list = await session.request('ListTimSessions', { scope: 'all' });
        expect(list.text).toContain('Session ID: unrelated');
        const read = await session.request('ReadTimSession', { sessionId: 'unrelated' });
        expect(read.text).toContain('unrelated result');
      }

      const target = { sessionId: 'unrelated' };
      for (const [tool, input] of [
        ['SendTimSessionMessage', { ...target, message: 'hello' }],
        ['StopTimSession', target],
      ] as const) {
        expect(await limited.request(tool, input)).toEqual({
          ok: false,
          text: expect.stringContaining('did not start session unrelated'),
        });
      }
      expect(unrelated.inputs).toEqual([]);
      expect(unrelated.receivedTypes()).not.toContain('end_session');

      const sent = await full.request('SendTimSessionMessage', { ...target, message: 'hello' });
      expect(sent.text).toContain('no automatic message');
      expect(unrelated.inputs).toHaveLength(1);
      // The connection ID is also a session ID.
      expect(
        await full.request('StopTimSession', { sessionId: 'unrelated-connection', force: true })
      ).toMatchObject({ ok: true });
      expect(unrelated.receivedTypes()).toContain('force_end_session');
    });

    test('no access level permits the session itself or a command that is not a chat', async () => {
      const full = manager('full', 'all');
      new TestSession(server.manager, 'agent-run', { command: 'agent' });
      for (const [sessionId, reason] of [
        ['full', 'is this session'],
        ['agent-run', 'Only chat sessions'],
        ['missing', 'not found'],
      ]) {
        expect(await full.request('StopTimSession', { sessionId })).toEqual({
          ok: false,
          text: expect.stringContaining(reason),
        });
      }
    });
  });

  describe('messages and stops', () => {
    beforeEach(() => setup());

    test('a message goes only to a session whose agent started', async () => {
      const parent = manager('parent');
      const send = () =>
        parent.request('SendTimSessionMessage', { sessionId: 'worker', message: 'Continue' });

      insertLaunchedChat(db, { chatId: 'worker', hostId: null, parentChatId: 'parent' });
      expect((await send()).text).toContain('has not started yet');

      const worker = new TestSession(server.manager, 'worker-connection', { chatId: 'worker' });
      // A prompt before the agent start, for example for the workspace.
      worker.prompt('p1', 'Which workspace?');
      expect((await send()).text).toContain('has not started yet');
      worker.answerPrompt('p1');
      expect(worker.inputs).toEqual([]);

      worker.startAgent();
      expect((await send()).text).toContain('You automatically get a message');
      expect(worker.inputs).toEqual([
        { content: expect.stringContaining('Continue'), sourceName: 'parent' },
      ]);

      worker.endTurn('done');
      worker.userInput('A question from the user');
      expect((await send()).text).toContain('possibly get no automatic message');

      worker.disconnect();
      expect(await send()).toEqual({ ok: false, text: expect.stringContaining('ended') });
    });

    test('a session on an offline host is refused', async () => {
      server.addHost('laptop', 'Laptop');
      const parent = manager('parent');
      const worker = child('worker', 'parent', { host: { hostId: 'laptop', hostName: 'Laptop' } });
      server.manager.markHostOffline(worker.connectionId);
      for (const [tool, input] of [
        ['SendTimSessionMessage', { sessionId: 'worker', message: 'x' }],
        ['StopTimSession', { sessionId: 'worker' }],
      ] as const) {
        expect(await parent.request(tool, input)).toEqual({
          ok: false,
          text: expect.stringContaining('offline'),
        });
      }
    });

    test('invalid arguments are refused on the server', async () => {
      const parent = manager('parent');
      const worker = child('worker', 'parent');
      const result = await parent.request('SendTimSessionMessage', {
        sessionId: 'worker',
        message: 'x'.repeat(100_001),
      });
      expect(result).toEqual({
        ok: false,
        text: expect.stringContaining('Invalid SendTimSessionMessage arguments'),
      });
      expect(worker.inputs).toEqual([]);
    });
  });

  describe('list and read', () => {
    beforeEach(() => setup());

    test('AS-10: a long result is cut at the start, and says so', async () => {
      const parent = manager('parent');
      const worker = child('worker', 'parent');
      worker.structured({ type: 'user_terminal_input', content: 'x', source: 'session' });
      worker.endTurn(`${'a'.repeat(60_000)}THE END`);

      const read = (input: Record<string, unknown>) =>
        parent.request('ReadTimSession', { sessionId: 'worker', ...input });
      const normal = (await read({})).text;
      expect(normal).toContain('the last 20000 of 60007 characters');
      expect(normal.endsWith('THE END')).toBe(true);
      expect((await read({ maxCharacters: 7 })).text).toMatch(
        /the last 7 of 60007 characters\.\]\nTHE END$/
      );
      expect((await read({ view: 'recent' })).text).toMatch(/the last 20000 of \d+ characters/);
      expect((await read({ maxCharacters: 50_001 })).ok).toBe(false);
    });

    test('reads the state, the pending prompt, and the result of the earlier turn', async () => {
      const parent = manager('parent');
      const worker = child('worker', 'parent');
      worker.userInput('more');
      worker.prompt('p1', 'Delete the file?');
      const { text } = await parent.request('ReadTimSession', { sessionId: 'worker' });
      expect(text).toContain('State: needs_input');
      expect(text).toContain('Delete the file?');
      expect(text).toContain('A turn is in progress');
      expect(text).toContain('worker is ready');
    });

    test('reads the stored result when the session is not in memory', async () => {
      const parent = manager('parent');
      insertLaunchedChat(db, { chatId: 'old', hostId: null, parentChatId: 'parent' });
      recordLaunchedChatResult(db, 'old', { text: `${'b'.repeat(70_000)}result`, seq: 5 });
      markLaunchedChatEnded(db, 'old');
      const { text } = await parent.request('ReadTimSession', {
        sessionId: 'old',
        maxCharacters: 50_000,
      });
      expect(text).toContain('State: ended');
      expect(text).toContain('the last 50000 of 70006 characters');
      expect(text.endsWith('result')).toBe(true);
    });

    test('lists children by default, also one that has no session yet', async () => {
      const parent = manager('parent');
      runningChat('unrelated');
      expect((await parent.request('ListTimSessions')).text).toBe(
        'This session did not start any sessions.'
      );
      insertLaunchedChat(db, { chatId: 'new', hostId: 'server-node', parentChatId: 'parent' });
      const list = () => parent.request('ListTimSessions').then((result) => result.text);
      expect(await list()).toContain('Session ID: new\n  State: starting');
      expect(await list()).not.toContain('unrelated');
      nowMs = Date.now() + 3 * 60 * 1000;
      expect(await list()).toContain('Session ID: new\n  State: ended');
    });

    test('a long list is cut and gives the total', async () => {
      const parent = manager('parent');
      for (let i = 0; i < 53; i++) {
        insertLaunchedChat(
          db,
          { chatId: `child-${i}`, hostId: null, parentChatId: 'parent' },
          new Date(Date.UTC(2026, 0, 1, 0, i))
        );
      }
      const { text } = await parent.request('ListTimSessions');
      expect(text).toContain('It shows 50 of 53 sessions');
      expect(text.match(/Session ID:/g)).toHaveLength(50);
      expect(text).toContain('Session ID: child-52\n');
      expect(text).not.toContain('Session ID: child-0\n');
    });
  });

  describe('starts', () => {
    beforeEach(() => setup({ launchTimeoutMs: 50 }));

    test('starts a child in the project of the parent', async () => {
      const parent = manager('parent');
      const result = await parent.request('StartTimSession', {
        prompt: 'Check the build',
        title: 'Build check',
      });
      const [row] = listChildLaunchedChats(db, 'parent');
      expect(row).toMatchObject({
        title: 'Build check',
        project_id: project.id,
        host_id: 'server-node',
        session_access: null,
      });
      expect(result.text).toContain(`Session ID: ${row.chat_id}`);
      expect(result.text).toContain('Host: server');
      expect(result.text).toContain('Project: acme/app');

      const { args } = spawn.mock.calls[0][0];
      expect(args[args.indexOf('--session-tools') + 1]).toBe('child');
      expect(args[args.indexOf('--executor') + 1]).toBe('claude-code');
      expect(args[1]).toMatch(
        /trunk branch[^]*An agent in another session started this chat[^]*Check the build$/
      );
      expect(args[1]).not.toContain("The user's first request");
    });

    test.each([
      ['the ID', () => String(project.id)],
      ['the name', () => 'acme/app'],
      ['the repository ID', () => 'github.com__acme__app'],
    ])('finds a project by %s', async (_label, reference) => {
      const parent = manager('parent');
      const result = await parent.request('StartTimSession', {
        prompt: 'x',
        project: reference(),
        host: 'server',
        executor: 'codex',
        model: 'some-model',
      });
      expect(result.text).toContain('Project: acme/app');
      const { args } = spawn.mock.calls[0][0];
      expect(args[args.indexOf('--executor') + 1]).toBe('codex-cli');
      expect(args[args.indexOf('--model') + 1]).toBe('some-model');
    });

    test('an unknown project or host starts nothing', async () => {
      const parent = manager('parent');
      expect(await parent.request('StartTimSession', { prompt: 'x', project: 'unknown' })).toEqual({
        ok: false,
        text: 'Project "unknown" not found. Possible projects: acme/app.',
      });
      expect(await parent.request('StartTimSession', { prompt: 'x', host: 'unknown' })).toEqual({
        ok: false,
        text: 'Host not found: unknown',
      });
      expect(spawn).not.toHaveBeenCalled();
    });

    test('a prompt that is too long with the introduction gives the limit', async () => {
      const parent = manager('parent');
      const result = await parent.request('StartTimSession', { prompt: 'x'.repeat(100_000) });
      expect(result.ok).toBe(false);
      expect(result.text).toContain('the limit is 100000');
      expect(listChildLaunchedChats(db, 'parent')).toEqual([]);
    });

    test('a provider policy queues the child, and the parent can see it', async () => {
      setProjectSetting(db, project.id, HOST_POLICY_SETTING_KEY, {
        mode: 'default',
        provider: 'sprites',
      });
      db.prepare('UPDATE project SET remote_url = ? WHERE id = ?').run(
        'git@github.com:acme/app.git',
        project.id
      );
      service.stop();
      startService({
        config: { managedMachines: { provider: 'sprites' } } as TimConfig,
        managedLaunches: {
          enqueueLaunch: (input) => {
            enqueueManagedLaunch(db, { ...input, provider: 'sprites' });
            return null as never;
          },
        },
      });
      const parentId = crypto.randomUUID();
      const parent = manager(parentId);

      const result = await parent.request('StartTimSession', { prompt: 'x', title: 'Queued' });
      const [launch] = listQueuedManagedLaunches(db, 'sprites');
      expect(result.ok).toBe(true);
      expect(result.text).toContain('The session is queued');
      expect(result.text).toContain(`Session ID: ${launch.request_id}`);
      expect(result.text).toContain('Host: a managed machine');
      expect(launch.request.parentChatId).toBe(parentId);
      expect(spawn).not.toHaveBeenCalled();

      expect((await parent.request('ListTimSessions')).text).toContain(
        `Session ID: ${launch.request_id}`
      );
      const read = await parent.request('ReadTimSession', { sessionId: launch.request_id });
      expect(read).toEqual({ ok: false, text: expect.stringContaining('is queued') });
      expect((await parent.request('ListTimSessionTargets')).text).toContain(
        'Host policy: default Sprites 2'
      );
    });

    test('AS-8: the host policy applies, and no other host is used', async () => {
      server.addHost('laptop', 'Laptop');
      setProjectSetting(db, project.id, HOST_POLICY_SETTING_KEY, {
        mode: 'required',
        hostId: 'laptop',
      });
      const parent = manager('parent');
      for (const host of [{}, { host: 'server' }]) {
        const result = await parent.request('StartTimSession', { prompt: 'x', ...host });
        expect(result.ok).toBe(false);
        expect(result.text).toContain('Laptop');
      }
      expect(spawn).not.toHaveBeenCalled();
      expect(listChildLaunchedChats(db, 'parent')).toEqual([]);

      const targets = (await parent.request('ListTimSessionTargets')).text;
      expect(targets).toContain('- Laptop (ID: laptop, runner): Never connected');
      expect(targets).toContain('Host policy: required Laptop');
      expect(targets).toContain('Can run on: no host');
    });

    test('AS-14: a failed start leaves nothing behind', async () => {
      const parent = manager('parent');
      const missing = path.join(tempDir, 'missing');
      const failed = await parent.request('StartTimSession', { prompt: 'x', directory: missing });
      expect(failed).toEqual({ ok: false, text: expect.stringContaining('does not exist') });
      expect((await parent.request('ListTimSessions')).text).toContain('did not start any');

      const result = await parent.request('StartTimSession', { prompt: 'x', directory: tempDir });
      expect(result.ok).toBe(true);
      expect(result.text).toContain(`Directory: ${tempDir}`);
      expect(listChildLaunchedChats(db, 'parent')).toHaveLength(1);
    });

    test('a start that the host does not confirm gives the session ID', async () => {
      server.addHost('laptop', 'Laptop');
      await server.connect('laptop');
      const parent = manager('parent');
      const result = await parent.request('StartTimSession', {
        prompt: 'x',
        directory: '/work',
        host: 'Laptop',
      });
      const [row] = listChildLaunchedChats(db, 'parent');
      expect(result.ok).toBe(true);
      expect(result.text).toContain('The start is not confirmed');
      expect(result.text).toContain('Do not start it again');
      expect(result.text).toContain(`Session ID: ${row.chat_id}`);
    });
  });

  describe('delegation', () => {
    let agents: AgentConversationService;

    beforeEach(() => {
      setup();
      setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
      agents = new AgentConversationService({
        db,
        config: {} as never,
        manager: server.manager,
        hub: server.hub,
        spawn,
      });
      agents.start();
      service.stop();
      startService({ agentConversations: agents });
    });

    afterEach(() => agents.stop());

    /** The chat of an agent, with the records that the server creates for it. */
    function agentChat(chatId: string, agent: AgentIdentityRow): TestSession {
      const conversation = getOrCreateMainConversation(db, agent.id, {
        title: chatId,
        provider: 'codex',
        model: null,
        workingDirectory: tempDir,
      });
      insertLaunchedChat(db, { chatId, hostId: 'server-node', agentId: agent.id, title: chatId });
      setAgentConversationChat(db, agent.id, conversation.id, chatId);
      return runningChat(chatId, { title: chatId });
    }

    const overseer = () => agentChat('overseer', getOrCreateGlobalAgent(db));
    const request = () => ({ projectUuid: project.uuid, request: 'Check the build' });

    test('the overseer delegates, and sees the request until the reply', async () => {
      const caller = overseer();

      const targets = await caller.request('ListTimSessionTargets');
      expect(targets.text).toContain(`UUID: ${project.uuid}`);
      expect(targets.text).toContain('Project agent: enabled');

      const result = await caller.request('DelegateToTimAgent', request());
      expect(result).toMatchObject({ ok: true, text: expect.stringContaining('Do not poll') });
      const [stored] = listUndeliveredAgentRequests(db);
      expect(result.text).toContain(`Request ID: ${stored.id}`);

      const list = await caller.request('ListTimSessions');
      expect(list.text).toContain(`Request ID: ${stored.id}, project: acme/app, state: open`);
    });

    test('a project agent, a normal chat with all access, and a child cannot delegate', async () => {
      const callers = [
        agentChat('agent', getOrCreateProjectAgent(db, project.uuid)),
        manager('full', 'all'),
        child('worker', 'full'),
      ];

      for (const caller of callers) {
        expect(await caller.request('DelegateToTimAgent', request())).toEqual({
          ok: false,
          text: expect.stringContaining('is not available'),
        });
      }
      expect(listUndeliveredAgentRequests(db)).toEqual([]);
      expect((await callers[0].request('ListTimSessionTargets')).text).not.toContain('UUID');
    });

    test('the overseer starts one chat directly in a project with an enabled agent', async () => {
      server.addHost('laptop', 'Laptop');
      setProjectSetting(db, project.id, HOST_POLICY_SETTING_KEY, {
        mode: 'required',
        hostId: 'server-node',
      });
      const caller = overseer();

      const result = await caller.request('StartTimSession', {
        prompt: 'Check the build',
        project: String(project.id),
      });

      expect(result.ok).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(listChildLaunchedChats(db, 'overseer')).toMatchObject([
        { project_id: project.id, host_id: 'server-node', agent_id: null },
      ]);
      expect(listUndeliveredAgentRequests(db)).toEqual([]);
      expect(listProjectAgentIdentities(db)).toEqual([]);
    });

    test('uses the agent session default and honors an explicit executor and model', async () => {
      await configureAgentSession();
      const caller = overseer();
      expect(
        (await caller.request('StartTimSession', { prompt: 'x', project: project.uuid })).ok
      ).toBe(true);
      expect(
        (
          await caller.request('StartTimSession', {
            prompt: 'y',
            project: project.uuid,
            executor: 'claude',
            model: 'explicit-model',
          })
        ).ok
      ).toBe(true);
      expect(
        (
          await caller.request('StartTimSession', {
            prompt: 'z',
            project: project.uuid,
            executor: 'claude',
          })
        ).ok
      ).toBe(true);
      const first = spawn.mock.calls[0][0].args;
      const second = spawn.mock.calls[1][0].args;
      const third = spawn.mock.calls[2][0].args;
      expect(first[first.indexOf('--executor') + 1]).toBe('codex-cli');
      expect(first[first.indexOf('--model') + 1]).toBe('agent-model');
      expect(second[second.indexOf('--executor') + 1]).toBe('claude-code');
      expect(second[second.indexOf('--model') + 1]).toBe('explicit-model');
      expect(third[third.indexOf('--executor') + 1]).toBe('claude-code');
      expect(third[third.indexOf('--model') + 1]).toBe('chat-model');
    });

    test('chooses executors and efforts for model aliases, and rejects a conflicting executor', async () => {
      await configureAgentSession();
      const caller = overseer();
      const invalid = await caller.request('StartTimSession', {
        prompt: 'x',
        project: project.uuid,
        executor: 'claude',
        model: 'luna',
      });
      expect(invalid).toMatchObject({
        ok: false,
        text: expect.stringContaining('requires the codex-cli executor'),
      });
      expect(spawn).not.toHaveBeenCalled();
      const invalidBatch = await caller.request('StartTimSessions', {
        sessions: [
          { prompt: 'valid', project: project.uuid, model: 'luna' },
          { prompt: 'invalid', project: project.uuid, model: 'luna:persistent' },
        ],
      });
      expect(invalidBatch).toMatchObject({
        ok: false,
        text: expect.stringContaining('Invalid effort'),
      });
      expect(spawn).not.toHaveBeenCalled();
      const result = await caller.request('StartTimSessions', {
        sessions: [
          { prompt: 'x', project: project.uuid, model: 'opus:high' },
          { prompt: 'y', project: project.uuid, model: 'astra:persistent' },
        ],
      });
      expect(result.ok).toBe(true);
      const choices = spawn.mock.calls.map(([launch]) => ({
        executor: launch.args[launch.args.indexOf('--executor') + 1],
        model: launch.args[launch.args.indexOf('--model') + 1],
      }));
      expect(choices).toEqual(
        expect.arrayContaining([
          { executor: 'claude-code', model: 'claude-opus-5-5:high' },
          { executor: 'codex-cli', model: 'gpt-6.3-astra:persistent' },
        ])
      );
    });
  });

  describe('chats of agents', () => {
    let other: Project;

    beforeEach(() => {
      setup();
      other = getOrCreateProject(db, 'github.com__secret__other', { origin: 'created' });
    });

    interface AgentChat {
      session: TestSession;
      agent: AgentIdentityRow;
      conversation: AgentConversationRow;
    }

    /** The chat of an agent, with the records that the server creates for it. */
    function agentChat(chatId: string, agent: AgentIdentityRow): AgentChat {
      const conversation = getOrCreateMainConversation(db, agent.id, {
        title: chatId,
        provider: 'codex',
        model: null,
        workingDirectory: tempDir,
      });
      insertLaunchedChat(db, { chatId, hostId: 'server-node', agentId: agent.id, title: chatId });
      setAgentConversationChat(db, agent.id, conversation.id, chatId);
      return { session: runningChat(chatId, { title: chatId }), agent, conversation };
    }

    const projectAgent = (chatId = 'agent') => {
      setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
      return agentChat(chatId, getOrCreateProjectAgent(db, project.uuid));
    };

    test('uses the agent session default for a project agent but not a normal chat', async () => {
      await configureAgentSession();
      const agent = projectAgent().session;
      const normal = manager('normal');
      expect((await agent.request('StartTimSession', { prompt: 'x' })).ok).toBe(true);
      expect((await normal.request('StartTimSession', { prompt: 'y' })).ok).toBe(true);
      const agentArgs = spawn.mock.calls[0][0].args;
      const normalArgs = spawn.mock.calls[1][0].args;
      expect(agentArgs[agentArgs.indexOf('--executor') + 1]).toBe('codex-cli');
      expect(agentArgs[agentArgs.indexOf('--model') + 1]).toBe('agent-model');
      expect(normalArgs[normalArgs.indexOf('--executor') + 1]).toBe('claude-code');
      expect(normalArgs[normalArgs.indexOf('--model') + 1]).toBe('chat-model');
    });

    test('uses the agent session default for each session in a batch', async () => {
      await configureAgentSession();
      const agent = projectAgent().session;
      const result = await agent.request('StartTimSessions', {
        sessions: [{ prompt: 'x' }, { prompt: 'y', model: 'other-model' }],
      });
      expect(result.ok).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(2);
      const models = spawn.mock.calls.map(
        ([launch]) => launch.args[launch.args.indexOf('--model') + 1]
      );
      expect(models).toEqual(expect.arrayContaining(['agent-model', 'other-model']));
    });

    /** A chat of a project, as `launchChat()` records it, with a prompt and a result. */
    function projectChat(chatId: string, projectId: number | undefined): TestSession {
      insertLaunchedChat(db, { chatId, hostId: 'server-node', projectId, title: chatId });
      const session = runningChat(chatId, { title: chatId });
      session.endTurn(`result of ${chatId}`);
      return session;
    }

    const notFound = (id: string) => ({
      ok: false,
      text: `Session ${id} not found. Use ListTimSessions to see the sessions.`,
    });

    test('AS-1: a project agent cannot see or control the chats of another project', async () => {
      const { session: caller } = projectAgent();
      const own = projectChat('own', project.id);
      const foreign = projectChat('foreign', other.id);
      foreign.prompt('foreign-request', 'foreign question');

      const outputs: string[] = [];
      const run = async (tool: string, input: Record<string, unknown> = {}) => {
        const result = await caller.request(tool as 'ListTimSessions', input);
        outputs.push(result.text);
        return result;
      };

      const targets = await run('ListTimSessionTargets');
      expect(targets.text).toContain('github.com__acme__app');
      expect(targets.text).not.toContain('each directory');
      const list = await run('ListTimSessions', { scope: 'all' });
      expect(list.text).toContain('Session ID: own');
      expect((await run('ReadTimSession', { sessionId: 'agent' })).ok).toBe(true);
      expect((await run('ReadTimSession', { sessionId: 'own' })).text).toContain('result of own');

      for (const sessionId of ['foreign', 'foreign-connection']) {
        for (const view of ['result', 'recent']) {
          expect(await run('ReadTimSession', { sessionId, view })).toEqual(notFound(sessionId));
        }
        expect(await run('SendTimSessionMessage', { sessionId, message: 'x' })).toEqual(
          notFound(sessionId)
        );
        expect(await run('StopTimSession', { sessionId, force: true })).toEqual(
          notFound(sessionId)
        );
      }
      expect(foreign.inputs).toEqual([]);
      expect(foreign.receivedTypes()).not.toContain('end_session');
      expect(foreign.receivedTypes()).not.toContain('force_end_session');
      expect(own.inputs).toEqual([]);
      const all = outputs.join('\n');
      for (const secret of [
        'result of foreign',
        'foreign question',
        'secret',
        'Session ID: foreign',
      ]) {
        expect(all).not.toContain(secret);
      }
    });

    test('AS-2: a project agent cannot start a chat in a directory', async () => {
      const { session: caller } = projectAgent();

      expect(await caller.request('StartTimSession', { prompt: 'x', directory: tempDir })).toEqual({
        ok: false,
        text: expect.stringContaining('not in a directory'),
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(listChildLaunchedChats(db, 'agent')).toEqual([]);
    });

    test('a project agent starts chats only in its own project', async () => {
      const { session: caller } = projectAgent();

      for (const reference of [other.repository_id, String(other.id), 'missing']) {
        const refused = await caller.request('StartTimSession', {
          prompt: 'x',
          project: reference,
        });
        expect(refused).toEqual({
          ok: false,
          text: `This session can only start sessions in its own project: ${projectLabel(project)}.`,
        });
      }
      expect(spawn).not.toHaveBeenCalled();

      for (const input of [{ prompt: 'x' }, { prompt: 'x', project: String(project.id) }]) {
        expect(await caller.request('StartTimSession', input)).toMatchObject({ ok: true });
      }
      expect(listChildLaunchedChats(db, 'agent')).toMatchObject([
        { project_id: project.id, session_access: null, agent_id: null },
        { project_id: project.id },
      ]);
    });

    test('a project agent sets and removes only the status of its own project', async () => {
      const { session: caller } = projectAgent();
      setProjectAgentStatus(db, other.id, 'Other work');

      const set = await caller.request('SetTimProjectAgentStatus', { status: ' Plan #3 ' });
      expect(set.ok).toBe(true);
      expect(getProjectAgentStatus(db, project.id)).toBe('Plan #3');

      for (const input of [
        { status: 'x'.repeat(SESSION_TOOL_LIMITS.statusCharacters + 1) },
        { status: 'x', project: String(other.id) },
      ]) {
        expect((await caller.request('SetTimProjectAgentStatus', input)).ok).toBe(false);
      }
      expect(getProjectAgentStatus(db, project.id)).toBe('Plan #3');

      expect((await caller.request('SetTimProjectAgentStatus', { status: '' })).ok).toBe(true);
      expect(getProjectAgentStatus(db, project.id)).toBeNull();
      expect(getProjectAgentStatus(db, other.id)).toBe('Other work');
    });

    test('the overseer and ordinary chats cannot set a status', async () => {
      const overseer = agentChat('overseer', getOrCreateGlobalAgent(db)).session;

      for (const caller of [overseer, manager('normal', 'all')]) {
        expect(await caller.request('SetTimProjectAgentStatus', { status: 'x' })).toEqual({
          ok: false,
          text: 'Session tool SetTimProjectAgentStatus is not available for this session',
        });
      }
      expect(getProjectAgentStatus(db, project.id)).toBeNull();
    });

    test('the next request fails after the project agent is disabled', async () => {
      const { session: caller } = projectAgent();
      expect((await caller.request('ListTimSessions')).ok).toBe(true);

      setProjectSetting(db, project.id, 'projectAgent', { enabled: false });

      expect((await caller.request('ListTimSessions')).ok).toBe(false);
      expect((await caller.request('StartTimSession', { prompt: 'x' })).ok).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
    });

    test('a project agent controls each chat of its project', async () => {
      const { session: caller } = projectAgent();
      const own = projectChat('own', project.id);
      const target = { sessionId: 'own' };

      expect(
        await caller.request('SendTimSessionMessage', { ...target, message: 'hello' })
      ).toMatchObject({ ok: true });
      expect(own.inputs).toHaveLength(1);
      expect(await caller.request('StopTimSession', target)).toMatchObject({ ok: true });
      expect(own.receivedTypes()).toContain('end_session');
      for (const [tool, input] of [
        ['SendTimSessionMessage', { sessionId: 'agent', message: 'x' }],
        ['StopTimSession', { sessionId: 'agent' }],
      ] as const) {
        expect(await caller.request(tool, input)).toEqual({
          ok: false,
          text: expect.stringContaining('is this session'),
        });
      }
    });

    test('a project that a session only reports gives no access', async () => {
      const { session: caller } = projectAgent();
      projectChat('unowned', undefined);
      // A session without a record. Its reported data names the project of the agent.
      const claim = new TestSession(server.manager, 'claim-connection', {
        chatId: 'claim',
        repositoryId: project.repository_id,
      });
      claim.startAgent();
      claim.endTurn('claimed result');
      expect(server.manager.getStoredSession('claim-connection')?.projectId).toBe(project.id);
      // The record of this chat is for a different host.
      server.addHost('laptop', 'Laptop');
      insertLaunchedChat(db, { chatId: 'moved', hostId: 'laptop', projectId: project.id });
      runningChat('moved');

      const list = await caller.request('ListTimSessions', { scope: 'all' });
      expect(list.text).toBe('There are no other sessions.');
      for (const sessionId of ['unowned', 'claim', 'claim-connection', 'moved-connection']) {
        expect(await caller.request('ReadTimSession', { sessionId })).toEqual(notFound(sessionId));
        expect(await caller.request('StopTimSession', { sessionId })).toEqual(notFound(sessionId));
      }
    });

    test('a queued chat of another project is not visible', async () => {
      // A queued launch needs a UUID as the chat ID of its parent.
      const parent = randomUUID();
      const { session: caller } = projectAgent(parent);
      const enqueue = (requestId: string, projectId: number): void => {
        enqueueManagedLaunch(db, {
          requestId,
          projectId,
          provider: 'sprites',
          target: { kind: 'project_chat' },
          request: { parentChatId: parent, title: requestId },
        });
      };
      enqueue('own-queued', project.id);
      enqueue('foreign-queued', other.id);

      const list = await caller.request('ListTimSessions');
      expect(list.text).toContain('Session ID: own-queued');
      expect(list.text).not.toContain('foreign-queued');
      for (const tool of ['ReadTimSession', 'StopTimSession'] as const) {
        expect((await caller.request(tool, { sessionId: 'own-queued' })).text).toContain(
          'is queued'
        );
        expect(await caller.request(tool, { sessionId: 'foreign-queued' })).toEqual(
          notFound('foreign-queued')
        );
      }
    });

    test('the overseer controls the chats of all projects and starts directory chats', async () => {
      const { session: caller } = agentChat('overseer', getOrCreateGlobalAgent(db));
      const chats = [projectChat('own', project.id), projectChat('foreign', other.id)];

      for (const sessionId of ['own', 'foreign']) {
        expect(
          await caller.request('SendTimSessionMessage', { sessionId, message: 'hello' })
        ).toMatchObject({ ok: true });
        expect(await caller.request('StopTimSession', { sessionId })).toMatchObject({ ok: true });
      }
      expect(chats.map((chat) => chat.inputs.length)).toEqual([1, 1]);
      expect(
        await caller.request('StartTimSession', { prompt: 'x', directory: tempDir })
      ).toMatchObject({ ok: true });
    });

    test.each(['cleared', 'archived', 'rebound', 'deleted'] as const)(
      'the next request fails after the binding is %s',
      async (change) => {
        const { session: caller, agent, conversation } = projectAgent();
        expect(caller.receivedTypes()).toContain('session_tools_granted');
        expect((await caller.request('ListTimSessions')).ok).toBe(true);

        if (change === 'archived') archiveAgentConversation(db, agent.id, conversation.id);
        else if (change === 'deleted') db.prepare('DELETE FROM agent_identity').run();
        else {
          const chatId = change === 'cleared' ? null : 'next';
          setAgentConversationChat(db, agent.id, conversation.id, chatId);
        }

        expect(await caller.request('ListTimSessions')).toEqual({
          ok: false,
          text: expect.stringContaining('not have permission'),
        });
      }
    );

    test('a role or scope that the session sends has no effect', async () => {
      const { session: caller } = projectAgent();
      const foreign = projectChat('foreign', other.id);
      const claims = { role: 'overseer', scope: 'all', agentId: 'x', sessionAccess: 'all' };

      for (const [name, value] of Object.entries(claims)) {
        const refused = await caller.request('ReadTimSession', {
          sessionId: 'foreign',
          [name]: value,
        });
        expect(refused.ok).toBe(false);
        expect(refused.text).not.toContain('result of foreign');
      }
      server.manager.handleWebSocketMessage(caller.connectionId, {
        type: 'session_info',
        sessionId: 'agent-session',
        command: 'chat',
        interactive: false,
        projectChatId: 'agent',
        ...claims,
      } as never);
      expect(await caller.request('ReadTimSession', { sessionId: 'foreign' })).toEqual(
        notFound('foreign')
      );
      expect(foreign.inputs).toEqual([]);
    });
  });

  test('a real child on a runner host exchanges messages with its parent', async () => {
    const originalCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = tempDir;
    setup();
    const token = server.addHost('laptop', 'Laptop');
    setProjectHostLocation(db, {
      projectId: project.id,
      hostId: 'laptop',
      path: tempDir,
      state: 'ready',
    });
    const parent = manager('parent');

    let child: HeadlessAdapter | undefined;
    const runnerDb = openDatabase(':memory:');
    let link: RunnerClient | undefined;
    const send = (message: RunnerToServerMessage): boolean =>
      link?.sendRelayMessage(message as Parameters<RunnerClient['sendRelayMessage']>[0]) ?? false;
    const relay = new SessionRelay({
      send,
      logger: quietLogger,
      discoveryOptions: { watchDebounceMs: 10, reconcileIntervalMs: 50, retryBaseDelayMs: 10 },
    });
    const launches = new RunnerLaunchHandler({
      db: runnerDb,
      send,
      // The process start of the runner creates the session side of a real chat.
      spawn: async ({ args }) => {
        child = new HeadlessAdapter(
          {
            command: 'chat',
            interactive: true,
            projectChatId: args[args.indexOf('--project-chat-id') + 1],
            customTitle: args[args.indexOf('--title') + 1],
          },
          createRecordingAdapter().adapter,
          { serverPort: 0, serverHostname: '127.0.0.1' }
        );
        return { success: true };
      },
    });
    link = new RunnerClient({
      serverUrl: server.url,
      token,
      hostId: 'laptop',
      name: 'Laptop',
      buildReport: () => ({ projects: [], workspaces: [] }),
      onWelcome: () => relay.handleWelcome(),
      onSessionCommand: (message) => relay.handleSessionCommand(message),
      onLaunchRequest: (message) => void launches.handleLaunchRequest(message),
    });

    try {
      await relay.start();
      void link.run();
      await waitUntil(() => server.hub.isOnline('laptop'));

      const started = await parent.request('StartTimSession', {
        prompt: 'Work',
        directory: tempDir,
        host: 'laptop',
        title: 'Remote worker',
      });
      expect(started.text).toContain('Host: Laptop');
      const [row] = listChildLaunchedChats(db, 'parent');
      expect(getLaunchedChat(db, row.chat_id)?.host_id).toBe('laptop');

      const inputs: string[] = [];
      child!.setUserInputHandler((content) => inputs.push(content));
      const timestamp = new Date().toISOString();
      child!.sendStructured({ type: 'agent_session_start', timestamp, executor: 'claude' });
      child!.sendStructured({ type: 'llm_response', timestamp, text: 'Remote result' });
      child!.sendStructured({ type: 'agent_session_end', timestamp, success: true });

      const read = () => parent.request('ReadTimSession', { sessionId: row.chat_id });
      let text = '';
      const deadline = Date.now() + 5000;
      while (!text.includes('Remote result') && Date.now() < deadline) {
        text = (await read()).text;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(text).toContain('Remote result');
      expect(text).toContain('State: idle');

      // The real adapter gets the grant over the relay and can send its request.
      expect(await child!.requestSessionTool('SendTimSessionMessage', { message: 'Hi' })).toContain(
        'was sent'
      );
      expect(parent.inputs).toEqual([
        { content: expect.stringMatching(/Hi$/), sourceName: 'Remote worker' },
      ]);

      await parent.request('SendTimSessionMessage', { sessionId: row.chat_id, message: 'More' });
      await waitUntil(() => inputs.length === 1);
      expect(inputs[0]).toMatch(/More$/);
      // The transcript has the source of the message.
      const messages = () =>
        server.manager
          .getSessionMetadataSnapshot()
          .sessions.filter((session) => session.hostId === 'laptop')
          .flatMap((session) => server.manager.getStoredSession(session.connectionId)!.messages);
      await waitUntil(() =>
        messages().some(
          ({ body }) =>
            body.type === 'structured' &&
            body.message.type === 'user_terminal_input' &&
            body.message.source === 'session' &&
            body.message.sourceName === 'parent'
        )
      );
    } finally {
      link.stop();
      relay.stop();
      await child?.destroy();
      runnerDb.close(false);
      if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = originalCacheHome;
    }
  });
});
