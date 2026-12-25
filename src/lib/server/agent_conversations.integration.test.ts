import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { clearConfigCache } from '$tim/configLoader.js';
import {
  getAgentConversation,
  listAgentMessages,
  recordAgentConversationNativeId,
} from '$tim/db/agent_conversation.js';
import { runMigrations } from '$tim/db/migrations.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { AgentConversationService } from './agent_conversations.js';
import { SessionDiscoveryClient } from './session_discovery.js';
import { SessionManager } from './session_manager.js';

const OVERSEER = { role: 'overseer' } as const;

const TIM_SOURCE = fileURLToPath(new URL('../../tim/tim.ts', import.meta.url));
const TURN_TIMEOUT_MS = 180_000;
/** Vitest puts a mock `codex` first in the PATH. */
const REAL_PATH = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter((entry) => !entry.endsWith(path.join('test', 'mocks')))
  .join(path.delimiter);

const PROVIDERS = [
  { name: 'Codex', choice: { provider: 'codex', model: null } },
  { name: 'Claude', choice: { provider: 'claude', model: 'haiku' } },
] as const;

// Uses the real `codex` and `claude` with their logins, and real `tim chat` processes.
for (const { name: providerName, choice } of PROVIDERS) {
  describe.skipIf(!process.env.SLOW_TESTS || !Bun.which(choice.provider, { PATH: REAL_PATH }))(
    `AgentConversationService with ${providerName}`,
    () => {
      const originalEnv = { ...process.env };
      let tempDir: string;
      let db: Database;

      beforeAll(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-conversation-codex-'));
        // A test run inside a tim session must not connect the agent to that session.
        // The same applies to a test run inside a Claude Code session.
        for (const name of Object.keys(process.env)) {
          if (name.startsWith('TIM_') || name.startsWith('CLAUDE_CODE_') || name === 'CLAUDECODE') {
            delete process.env[name];
          }
        }
        process.env.PATH = REAL_PATH;
        process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
        process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
        process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');

        // The server starts the `tim` of this repository.
        const executable = path.join(tempDir, 'tim');
        await fs.writeFile(
          executable,
          `#!/bin/sh\nexec '${Bun.which('bun')}' run '${TIM_SOURCE}' "$@"\n`,
          { mode: 0o755 }
        );
        const configDir = path.join(tempDir, 'config', 'tim');
        await fs.mkdir(configDir, { recursive: true });
        await fs.writeFile(path.join(configDir, 'config.yml'), `timPath: ${executable}\n`);

        // Without this, a launch can use the `timPath` of the provider that ran before.
        clearConfigCache();

        db = new Database(':memory:');
        runMigrations(db);
      });

      afterAll(async () => {
        db.close();
        for (const name of Object.keys(process.env)) delete process.env[name];
        Object.assign(process.env, originalEnv);
        await fs.rm(tempDir, { recursive: true, force: true });
      });

      /** Remove the conversations of the test before, and select the provider of this run. */
      async function reset(service: AgentConversationService): Promise<void> {
        db.run('DELETE FROM agent_conversation');
        await service.setDefaults(OVERSEER, choice);
      }

      async function startServer(idleTimeoutMs: number, overseerDirectory?: string) {
        const manager = new SessionManager(db);
        const service = new AgentConversationService({
          db,
          config: {} as never,
          manager,
          hub: null,
          idleTimeoutMs,
          overseerDirectory,
        });
        service.start();
        const discovery = new SessionDiscoveryClient(manager);
        await discovery.start();
        service.localDiscoveryComplete();
        const isRunning = () =>
          [...manager.getStoredSessions()].some((session) => session.status === 'active');
        return {
          service,
          manager,
          isRunning,
          async stop(): Promise<void> {
            for (const session of manager.getStoredSessions()) {
              manager.forceEndSession(session.connectionId);
            }
            await waitUntil(() => !isRunning(), 30_000);
            service.stop();
            discovery.stop();
            manager.stop();
          },
        };
      }

      test(
        'continues the same thread after an idle stop and a server restart',
        async () => {
          const first = await startServer(5_000);
          await reset(first.service);
          const conversation = first.service.getOrCreateMain(OVERSEER);
          const replies = () =>
            listAgentMessages(db, conversation.agent_id, conversation.id).filter(
              (message) => message.source === 'agent'
            );
          const state = () => getAgentConversation(db, conversation.id)!;
          let second: Awaited<ReturnType<typeof startServer>> | undefined;
          try {
            await first.service.sendMessage(
              conversation.id,
              'Remember the word "pelican". Do not use a tool. Reply with only "ok".'
            );
            await waitUntil(
              () => replies().length > 0 && !state().turn_in_progress,
              TURN_TIMEOUT_MS
            );
            const threadId = state().native_id;
            const model = state().model;
            if (choice.provider === 'claude') expect(model).toMatch(/^claude-haiku/);
            else expect(model).not.toBeNull();
            const firstChatId = state().chat_id;
            expect(threadId).not.toBeNull();
            // The idle stop ends the process.
            await waitUntil(() => !first.isRunning(), 60_000);
            await first.stop();

            second = await startServer(60_000);
            await second.service.sendMessage(
              conversation.id,
              'Which word did I ask you to remember? Do not use a tool. Reply with only the word.'
            );
            await waitUntil(
              () => replies().length > 1 && !state().turn_in_progress,
              TURN_TIMEOUT_MS
            );

            expect(replies().at(-1)!.content.toLowerCase()).toContain('pelican');
            expect(state().native_id).toBe(threadId);
            expect(state()).toMatchObject({ provider: choice.provider, model });
            expect(state().chat_id).not.toBe(firstChatId);
            expect(
              listAgentMessages(db, conversation.agent_id, conversation.id).map(
                (message) => message.source
              )
            ).toEqual(['user', 'agent', 'user', 'agent']);
          } finally {
            await second?.stop();
          }
        },
        TURN_TIMEOUT_MS * 3
      );

      test(
        'keeps tasks apart from the main conversation over a server restart',
        async () => {
          let server = await startServer(60_000);
          try {
            await reset(server.service);
            const main = server.service.getOrCreateMain(OVERSEER);
            const first = server.service.createTask(OVERSEER);
            const second = server.service.createTask(OVERSEER);
            const historyOf = (conversationId: string) =>
              listAgentMessages(db, main.agent_id, conversationId);
            const ask = async (conversationId: string, question: string): Promise<string> => {
              const count = historyOf(conversationId).length;
              await server.service.sendMessage(conversationId, question);
              await waitUntil(
                () =>
                  historyOf(conversationId).length > count + 1 &&
                  !getAgentConversation(db, conversationId)!.turn_in_progress,
                TURN_TIMEOUT_MS
              );
              return historyOf(conversationId).at(-1)!.content.toLowerCase();
            };
            const remember = (word: string): string =>
              `Remember the word "${word}". Do not use a tool. Reply with only "ok".`;

            await ask(main.id, remember('walrus'));
            await Promise.all([
              ask(first.id, remember('pelican')),
              ask(second.id, remember('giraffe')),
            ]);
            await server.stop();
            server = await startServer(60_000);
            const answer = await ask(
              first.id,
              'Which word did I ask you to remember? Do not use a tool. Reply with only the word.'
            );

            expect(answer).toContain('pelican');
            expect(historyOf(main.id)).toHaveLength(2);
            expect(historyOf(first.id)).toHaveLength(4);
            expect(historyOf(second.id)).toHaveLength(2);
            expect(
              new Set(
                [main, first, second].map(({ id }) => getAgentConversation(db, id)!.native_id)
              ).size
            ).toBe(3);
          } finally {
            await server.stop();
          }
        },
        TURN_TIMEOUT_MS * 4
      );

      // Codex compacts a long thread by itself, and has no command for it in this input.
      test.runIf(choice.provider === 'claude')(
        'keeps the session and its context after a compaction and a restart',
        async () => {
          let server = await startServer(60_000);
          try {
            await reset(server.service);
            const conversation = server.service.getOrCreateMain(OVERSEER);
            const state = () => getAgentConversation(db, conversation.id)!;
            const messages = () => listAgentMessages(db, conversation.agent_id, conversation.id);
            const turn = async (text: string): Promise<void> => {
              await server.service.sendMessage(conversation.id, text);
              await waitUntil(
                () => server.service.getStatus(conversation.id).state === 'idle',
                TURN_TIMEOUT_MS
              );
            };

            await turn('Remember the word "pelican". Do not use a tool. Reply with only "ok".');
            const sessionId = state().native_id;
            await turn('/compact');
            await server.stop();
            server = await startServer(60_000);
            // A small model can follow the earlier "ok" instruction again after a compaction.
            await turn(
              'New question, do not reply "ok": which word did I ask you to remember? Do not use a tool. Reply with only the word.'
            );

            expect(messages().at(-1)!.content.toLowerCase()).toContain('pelican');
            expect(state()).toMatchObject({ native_id: sessionId, last_error: null });
          } finally {
            await server.stop();
          }
        },
        TURN_TIMEOUT_MS * 4
      );

      test.each([
        ['the default directory', false],
        ['a custom directory outside the working directory', true],
      ])(
        'recalls the current notes in a fresh task, with %s',
        async (_label, custom) => {
          // The Codex sandbox can always write below /tmp, so this directory is not there. It is
          // below `node_modules`, which version control ignores.
          const cacheDirectory = fileURLToPath(
            new URL('../../../node_modules/.cache', import.meta.url)
          );
          await fs.mkdir(cacheDirectory, { recursive: true });
          const directory = await fs.mkdtemp(path.join(cacheDirectory, 'agent-memory-'));
          const overseerDirectory = custom ? directory : undefined;
          const memory = custom
            ? path.join(directory, 'memory')
            : path.join(tempDir, 'config', 'tim', 'agents', 'overseer', 'memory');
          await fs.rm(memory, { recursive: true, force: true });
          if (custom) {
            await fs.mkdir(memory, { recursive: true });
            await fs.writeFile(
              path.join(memory, 'MEMORY.md'),
              '- [Favorite fruit](favorite-fruit.md) — the favorite fruit of the user\n'
            );
            await fs.writeFile(
              path.join(memory, 'favorite-fruit.md'),
              'The favorite fruit of the user is the persimmon.\n'
            );
          }
          // With a custom directory, the first conversation is older than the setting, so it
          // writes outside its working directory.
          let server = await startServer(60_000);
          try {
            await reset(server.service);
            const main = server.service.getOrCreateMain(OVERSEER);
            const turn = async (conversationId: string, text: string): Promise<string> => {
              await server.service.sendMessage(conversationId, text);
              await waitUntil(() => {
                const { state } = server.service.getStatus(conversationId);
                if (state === 'waiting') {
                  const prompts = [...server.manager.getStoredSessions()].flatMap(
                    (session) => session.activePrompts
                  );
                  throw new Error(`Permission prompt: ${JSON.stringify(prompts)}`);
                }
                return state === 'idle';
              }, TURN_TIMEOUT_MS);
              return listAgentMessages(db, main.agent_id, conversationId)
                .at(-1)!
                .content.toLowerCase();
            };
            await server.stop();
            server = await startServer(60_000, overseerDirectory);
            expect(main.working_directory).not.toBe(directory);

            // With a custom directory, ask for shell commands. The approval handler accepts a patch
            // in the memory directory, so only a command depends on the Codex sandbox setting.
            // When Codex reviews escalated commands itself, a missing setting gives no prompt.
            const tool = custom
              ? ' Change the files with shell commands only, not with a patch or edit tool.'
              : '';
            await turn(
              main.id,
              `Save two facts in your memory notes: my deploy day is Tuesday, and my pet is a ferret.${tool}`
            );
            await turn(
              main.id,
              `Correction: my deploy day is Friday, not Tuesday. Also forget my pet, and delete that note.${tool}`
            );

            const notes = await Promise.all(
              (await fs.readdir(memory)).map((name) => fs.readFile(path.join(memory, name), 'utf8'))
            );
            const saved = notes.join('\n').toLowerCase();
            expect(saved).toContain('friday');
            // A small model sometimes also writes the old day as history, so only the answer of
            // the fresh task shows which day is current.
            expect(saved).not.toContain('ferret');
            if (custom) expect(saved).toContain('persimmon');

            await server.service.saveInstructions(
              OVERSEER,
              'End every reply with the line "-- zanzibar".'
            );
            const task = server.service.createTask(OVERSEER);
            expect(task.working_directory).toBe(custom ? directory : main.working_directory);
            const answer = await turn(
              task.id,
              'From your memory notes: what is my deploy day, what is my pet, and what is my favorite fruit? Say "unknown" for a fact that you do not have.'
            );
            expect(answer).toContain('friday');
            expect(answer).not.toContain('tuesday');
            expect(answer).not.toContain('ferret');
            expect(answer).toContain(custom ? 'persimmon' : 'unknown');
            // The new conversation follows the instructions, which did not change the notes.
            expect(answer).toContain('-- zanzibar');
            if (custom) {
              expect(await fs.readFile(path.join(memory, 'favorite-fruit.md'), 'utf8')).toContain(
                'persimmon'
              );
            }
            expect(db.query('SELECT count(*) AS count FROM plan').get()).toEqual({ count: 0 });
          } finally {
            await server.stop();
            await fs.rm(directory, { recursive: true, force: true });
          }
        },
        TURN_TIMEOUT_MS * 4
      );

      test(
        'reports a lost thread and continues in a new conversation',
        async () => {
          const server = await startServer(60_000);
          try {
            await reset(server.service);
            const lost = server.service.getOrCreateMain(OVERSEER);
            recordAgentConversationNativeId(db, lost.agent_id, lost.id, crypto.randomUUID());
            const messagesOf = (conversationId: string) =>
              listAgentMessages(db, lost.agent_id, conversationId);

            // The start can fail before or after the process connects.
            await server.service.sendMessage(lost.id, 'Reply with only "ok".').catch(() => {});
            await waitUntil(
              () => server.service.getStatus(lost.id).state === 'failed',
              TURN_TIMEOUT_MS
            );
            const history = messagesOf(lost.id);
            expect(history.map((message) => message.source)).toEqual(['user', 'event']);
            expect(history[1].content).toContain('The agent did not start');
            if (choice.provider === 'claude') {
              expect(history[1].content).toContain('No conversation found');
            }

            const next = await server.service.startNewConversation(lost.id);
            expect(next).toMatchObject(choice);
            await server.service.sendMessage(
              next.id,
              'Do not use a tool. Reply with only the word "ok".'
            );
            await waitUntil(
              () => messagesOf(next.id).some((message) => message.source === 'agent'),
              TURN_TIMEOUT_MS
            );
            expect(messagesOf(lost.id)).toEqual(history);
          } finally {
            await server.stop();
          }
        },
        TURN_TIMEOUT_MS * 3
      );
    }
  );
}
