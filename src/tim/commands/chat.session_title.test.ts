import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../logging/tunnel_client.js', () => ({
  isTunnelActive: vi.fn(() => false),
}));

vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
  DEFAULT_EXECUTOR: 'claude-code',
}));

import { getLoggerAdapter, runWithLogger, type LoggerAdapter } from '../../logging/adapter.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { listSessionInfoFiles } from '../session_server/runtime_dir.js';
import { titleResponse } from '../test_title_server.js';
import { buildPlanChatPrompt, buildTrunkChatPrompt } from '../launch/chat_prompts.js';
import { handleChatCommand, type ChatCommandOptions } from './chat.js';

const quietAdapter: LoggerAdapter = {
  log: () => {},
  error: () => {},
  warn: () => {},
  writeStdout: () => {},
  writeStderr: () => {},
  debugLog: () => {},
  sendStructured: () => {},
};

/** Runs real title generation and a real headless session against a local OpenAI API server. */
describe('tim chat headless session', () => {
  let tempDir: string;
  let server: ReturnType<typeof Bun.serve>;
  let requests: { authorization: string | null; body: any; signal: AbortSignal }[];
  let respond: () => Response | Promise<Response>;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-chat-title-'));
    requests = [];
    respond = () => titleResponse('"Fix login redirect"\n');
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        requests.push({
          authorization: req.headers.get('authorization'),
          body: await req.json(),
          signal: req.signal,
        });
        return respond();
      },
    });

    vi.stubEnv('XDG_CACHE_HOME', tempDir);
    vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${server.port}/v1`);
    vi.stubEnv('TEST_TITLE_KEY', 'test-key');
    vi.stubEnv('TIM_SERVER_PORT', undefined);
    vi.stubEnv('TIM_NO_SERVER', undefined);
    vi.mocked(isTunnelActive).mockReturnValue(false);
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      terminalInput: false,
      modelApiKeys: { 'openai/gpt-6-luna': 'TEST_TITLE_KEY' },
    } as any);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.stop(true);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Runs a chat whose executor is `execute`. Returns the headless adapter of the session. */
  async function runChat(
    prompt: string | undefined,
    options: ChatCommandOptions,
    execute: (adapter: HeadlessAdapter) => Promise<void>
  ): Promise<HeadlessAdapter> {
    let adapter: HeadlessAdapter | undefined;
    vi.mocked(buildExecutorAndLog).mockReturnValue({
      execute: async () => {
        adapter = getLoggerAdapter() as HeadlessAdapter;
        await execute(adapter);
      },
    } as any);
    await runWithLogger(quietAdapter, () =>
      handleChatCommand(prompt, { nonInteractive: true, ...options }, {})
    );
    return adapter!;
  }

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  test.each<[string, string | undefined, string[]]>([
    ['logs the initial prompt as user input', 'Fix the\nlogin page', ['Fix the\nlogin page']],
    ['logs no user input without a prompt', undefined, []],
    ['logs no user input for a blank prompt', '  \n', []],
  ])('%s before the executor starts', async (_name, prompt, expected) => {
    const sendSpy = vi.spyOn(HeadlessAdapter.prototype, 'sendStructured');
    try {
      let userInput: string[] | undefined;
      await runChat(prompt, { title: 'My chat' }, async () => {
        userInput = sendSpy.mock.calls.flatMap(([message]) =>
          message.type === 'user_terminal_input' ? [message.content] : []
        );
      });
      expect(userInput).toEqual(expected);
    } finally {
      sendSpy.mockRestore();
    }
  });

  test('titles the session from the prompt', async () => {
    const prompt = `The login page redirects to the wrong URL. ${'x'.repeat(10_000)}`;
    const adapter = await runChat(prompt, {}, async (adapter) => {
      await vi.waitFor(() => expect(adapter.customTitle).toBeDefined());
    });

    expect(adapter.customTitle).toBe('Fix login redirect');
    expect(requests).toHaveLength(1);
    expect(requests[0].authorization).toBe('Bearer test-key');
    expect(requests[0].body).toMatchObject({
      model: 'gpt-6-luna',
      reasoning: { effort: 'low' },
      store: false,
    });
    expect(requests[0].body).not.toHaveProperty('temperature');
    const input = JSON.stringify(requests[0].body.input);
    expect(input).toContain('The login page redirects to the wrong URL.');
    expect(input.length).toBeLessThan(6000);
  });

  test.each([buildTrunkChatPrompt(), buildPlanChatPrompt(12), undefined])(
    'waits for the first user message before titling a chat with prompt %s',
    async (prompt) => {
      const adapter = await runChat(prompt, {}, async (adapter) => {
        await settle();
        expect(requests).toHaveLength(0);
        expect(adapter.customTitle).toBeUndefined();
        const sendInput = (content: string, source?: string): void => {
          (adapter as any).handleServerMessage('test', { type: 'user_input', content, source });
        };
        sendInput('agent notice', 'session');
        sendInput('  ');
        expect(requests).toHaveLength(0);
        sendInput('Fix the login page');
        sendInput('Another message');
        await vi.waitFor(() => expect(adapter.customTitle).toBeDefined());
      });
      expect(adapter.customTitle).toBe('Fix login redirect');
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0].body.input)).toContain('Fix the login page');
    }
  );

  test('titles an empty chat from terminal input', async () => {
    const adapter = await runChat(undefined, {}, async (adapter) => {
      adapter.sendStructured({
        type: 'user_terminal_input',
        content: 'Fix the login page',
        source: 'terminal',
        timestamp: new Date().toISOString(),
      });
      await vi.waitFor(() => expect(adapter.customTitle).toBeDefined());
    });
    expect(adapter.customTitle).toBe('Fix login redirect');
    expect(requests).toHaveLength(1);
  });

  test.each<[string, string | undefined, ChatCommandOptions, string | undefined]>([
    ['a title is given', 'hello', { title: 'My chat' }, 'My chat'],
    ['there is no prompt', undefined, {}, undefined],
  ])('does not generate a title when %s', async (_name, prompt, options, expected) => {
    const adapter = await runChat(prompt, options, settle);

    expect(requests).toHaveLength(0);
    expect(adapter.customTitle).toBe(expected);
  });

  test('does not generate a title when there is no headless session', async () => {
    vi.mocked(isTunnelActive).mockReturnValue(true);
    await runChat('hello', {}, settle);

    expect(requests).toHaveLength(0);
  });

  test('keeps a title that the user sets during the generation', async () => {
    const response = Promise.withResolvers<Response>();
    respond = () => response.promise;
    const adapter = await runChat('hello', {}, async (adapter) => {
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      adapter.updateSessionInfo({ customTitle: 'User title' });
      response.resolve(titleResponse('Generated title'));
      await settle();
    });

    expect(adapter.customTitle).toBe('User title');
  });

  test('a failed generation does not fail the chat', async () => {
    respond = () => Response.json({ error: { message: 'bad key' } }, { status: 401 });
    const adapter = await runChat('hello', {}, async () => {
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      await settle();
    });

    expect(adapter.customTitle).toBeUndefined();
  });

  test.each([false, true])(
    'cancels the generation when the chat ends (executor fails: %s)',
    async (fails) => {
      const response = Promise.withResolvers<Response>();
      respond = () => response.promise;
      const updateSpy = vi.spyOn(HeadlessAdapter.prototype, 'updateSessionInfo');
      try {
        const chat = runChat('hello', {}, async () => {
          await vi.waitFor(() => expect(requests).toHaveLength(1));
          if (fails) {
            throw new Error('executor failed');
          }
        });
        await (fails ? expect(chat).rejects.toThrow('executor failed') : chat);

        await vi.waitFor(() => expect(requests[0].signal.aborted).toBe(true));
        response.resolve(titleResponse('Too late'));
        await settle();
        expect(updateSpy).not.toHaveBeenCalled();
        expect(listSessionInfoFiles()).toEqual([]);
      } finally {
        updateSpy.mockRestore();
      }
    }
  );
});
