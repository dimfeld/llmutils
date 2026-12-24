import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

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
      function reset(service: AgentConversationService): void {
        db.run('DELETE FROM agent_conversation');
        service.setOverseerDefaults(choice);
      }

      async function startServer(idleTimeoutMs: number) {
        const manager = new SessionManager(db);
        const service = new AgentConversationService({ db, manager, hub: null, idleTimeoutMs });
        service.start();
        const discovery = new SessionDiscoveryClient(manager);
        await discovery.start();
        service.localDiscoveryComplete();
        const isRunning = () =>
          [...manager.getStoredSessions()].some((session) => session.status === 'active');
        return {
          service,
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
          reset(first.service);
          const conversation = first.service.getOrCreateOverseer();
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
            reset(server.service);
            const main = server.service.getOrCreateOverseer();
            const first = server.service.createOverseerTask();
            const second = server.service.createOverseerTask();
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
            reset(server.service);
            const conversation = server.service.getOrCreateOverseer();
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
            await turn(
              'Which word did I ask you to remember? Do not use a tool. Reply with only the word.'
            );

            expect(messages().at(-1)!.content.toLowerCase()).toContain('pelican');
            expect(state()).toMatchObject({ native_id: sessionId, last_error: null });
          } finally {
            await server.stop();
          }
        },
        TURN_TIMEOUT_MS * 4
      );

      test(
        'reports a lost thread and continues in a new conversation',
        async () => {
          const server = await startServer(60_000);
          try {
            reset(server.service);
            const lost = server.service.getOrCreateOverseer();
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
