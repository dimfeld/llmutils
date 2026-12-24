// Preload of each `tim` process of the remote execution tests: a request to a host other than this
// machine never leaves it, so that a test makes no network request. It records the request and
// gives the answer that the test wrote to `github-responses.json`, or status 404.

import * as fs from 'node:fs';
import * as path from 'node:path';

const realFetch = globalThis.fetch;

globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
    return await realFetch(input, init);
  }
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  fs.appendFileSync(
    path.join(process.env.TIM_FAKE_DIR!, 'github.jsonl'),
    `${JSON.stringify({ method, url: url.href })}\n`
  );
  const file = path.join(process.env.TIM_FAKE_DIR!, 'github-responses.json');
  const responses = fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>)
    : {};
  const key = `${method} ${url.pathname}`;
  return key in responses
    ? Response.json(responses[key])
    : Response.json({ message: 'Not Found' }, { status: 404 });
}, realFetch);
