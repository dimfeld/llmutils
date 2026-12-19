import { vi } from 'vitest';

/** Config that sends title requests with the key that `startTitleServer` sets. */
export const TITLE_SERVER_API_KEYS = { 'openai/gpt-6-luna': 'TEST_TITLE_KEY' };

export function titleResponse(title: string): Response {
  return Response.json({
    id: 'resp_1',
    created_at: 0,
    model: 'gpt-6-luna',
    output: [
      {
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        content: [{ type: 'output_text', text: title, annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

export interface TitleServer {
  /** The JSON bodies of the received requests. */
  requests: any[];
  stop: () => Promise<void>;
}

/** Starts a local OpenAI API server for title requests. `stop` also removes all stubbed env vars. */
export function startTitleServer(respond: () => Response): TitleServer {
  const requests: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests.push(await req.json());
      return respond();
    },
  });
  vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${server.port}/v1`);
  vi.stubEnv('TEST_TITLE_KEY', 'test-key');
  return {
    requests,
    stop: async () => {
      vi.unstubAllEnvs();
      await server.stop(true);
    },
  };
}
