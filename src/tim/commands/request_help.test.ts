import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { HELP_REQUEST_MAX_CHARACTERS } from '../../common/help_request.js';
import { runWithLogger } from '../../logging/adapter.js';
import type { PromptRequestMessage } from '../../logging/structured_messages.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import { createTunnelAdapter, type TunnelAdapter } from '../../logging/tunnel_client.js';
import {
  createTunnelServer,
  type PromptRequestHandler,
  type TunnelServer,
} from '../../logging/tunnel_server.js';
import { handleRequestHelpCommand, type RequestHelpOptions } from './request_help.js';

describe('tim request-help', () => {
  let directory: string;
  let server: TunnelServer | null = null;
  let client: TunnelAdapter | null = null;

  beforeEach(async () => {
    // A short path, because of the length limit of a socket path.
    await fs.mkdir('/tmp/claude', { recursive: true });
    directory = await fs.mkdtemp('/tmp/claude/rh-');
  });

  afterEach(async () => {
    await client?.destroy();
    server?.close();
    client = null;
    server = null;
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** Run the command as a child of a session that answers its prompts with `answer`. */
  async function run(options: RequestHelpOptions, answer: PromptRequestHandler): Promise<string> {
    const socketPath = path.join(directory, 't.sock');
    server = await runWithLogger(createRecordingAdapter().adapter, () =>
      createTunnelServer(socketPath, { onPromptRequest: answer })
    );
    client = await createTunnelAdapter(socketPath);
    return runWithLogger(client, () => handleRequestHelpCommand(options));
  }

  test('sends the question and returns the answer', async () => {
    const inputFile = path.join(directory, 'question.md');
    await fs.writeFile(inputFile, 'Plan 12 is stuck.');
    let request: PromptRequestMessage | undefined;
    const result = await run(
      { inputFile, input: 'Array or map?', timeout: 1 },
      (message, respond) => {
        request = message;
        respond({ type: 'prompt_response', requestId: message.requestId, value: 'Array.' });
      }
    );

    expect(result).toBe('Array.');
    expect(request).toMatchObject({
      promptType: 'input',
      promptConfig: { message: 'Plan 12 is stuck.\n\nArray or map?', helpRequest: true },
      timeoutMs: 60_000,
    });
  });

  test('fails when the session gives no answer', async () => {
    const noAnswer: PromptRequestHandler = (message, respond) =>
      respond({ type: 'prompt_response', requestId: message.requestId, error: 'Nobody is here' });
    await expect(run({ input: 'Which one?' }, noAnswer)).rejects.toThrow('Nobody is here');
  });

  test('fails after the timeout', async () => {
    await expect(run({ input: 'Which one?', timeout: 0.001 }, () => {})).rejects.toThrow(
      'timed out'
    );
  });

  test('refuses a run outside a session and input that is not valid', async () => {
    const question = { input: 'Which one?' };
    await expect(handleRequestHelpCommand(question)).rejects.toThrow('only inside a tim session');
    await expect(handleRequestHelpCommand({ ...question, timeout: NaN })).rejects.toThrow(
      '--timeout'
    );
    await expect(
      handleRequestHelpCommand({ input: 'x'.repeat(HELP_REQUEST_MAX_CHARACTERS + 1) })
    ).rejects.toThrow('The limit is');
  });
});
