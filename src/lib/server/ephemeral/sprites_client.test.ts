import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { FAKE_TOKEN, FakeSprites } from './fake_sprites.test-helpers.js';
import { SpritesApiError, SpritesClient } from './sprites_client.js';

let sprites: FakeSprites;
let client: SpritesClient;

beforeEach(() => {
  sprites = new FakeSprites();
  sprites.add({ name: 'one' });
  client = new SpritesClient({ token: FAKE_TOKEN, baseUrl: sprites.url });
});

afterEach(() => sprites.stop());

async function failureOf(promise: Promise<unknown>): Promise<SpritesApiError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(SpritesApiError);
  // This includes the stack, the cause, and the properties.
  expect(Bun.inspect(error)).not.toMatch(/provider-text|sprites-secret-token|command-secret/);
  return error as SpritesApiError;
}

describe('SpritesClient requests', () => {
  test('sends the version and keeps the token out of the URL', async () => {
    expect(await client.get('one')).toMatchObject({ name: 'one', status: 'running' });
    expect(await client.get('two')).toBeNull();
    const [request] = sprites.requests;
    expect(request.headers.get('Sprites-Api-Version')).toBe('2026-12-01');
    expect(request.headers.get('Authorization')).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(request.url).not.toContain(FAKE_TOKEN);
  });

  test('lists all pages', async () => {
    sprites.pageSize = 2;
    for (const name of ['a-1', 'a-2', 'a-3', 'a-4', 'a-5']) sprites.add({ name });
    const { organization, sprites: listed } = await client.list('a-');
    expect(organization).toBe('my-org');
    expect(listed.map(({ name }) => name)).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5']);
    expect(sprites.requests).toHaveLength(3);
  });

  test.each([
    [401, 'authentication'],
    [403, 'authentication'],
    [429, 'other'],
    [502, 'uncertain'],
  ])('classifies the HTTP status %i as %s', async (status, kind) => {
    const body = JSON.stringify({ error: 'provider-text', code: 'some_code' });
    sprites.answerNext = { kind: 'GET /', status, body };
    expect(await failureOf(client.get('one'))).toMatchObject({
      message: `The Sprites operation "get" failed: HTTP status ${status}, code some_code`,
      kind,
      status,
      code: 'some_code',
    });
  });

  test('drops a code that is text, and does not follow a redirect', async () => {
    const body = JSON.stringify({ error: { code: 'provider-text here' } });
    sprites.answerNext = { kind: 'GET /', status: 400, body };
    expect((await failureOf(client.get('one'))).code).toBeUndefined();

    await using redirect = Bun.serve({ port: 0, fetch: () => Response.redirect(sprites.url) });
    const requests = sprites.requests.length;
    const other = new SpritesClient({
      token: FAKE_TOKEN,
      baseUrl: `http://localhost:${redirect.port}`,
    });
    expect((await failureOf(other.get('one'))).kind).toBe('uncertain');
    expect(sprites.requests).toHaveLength(requests);
  });

  test('a lost or invalid response is uncertain', async () => {
    const impatient = new SpritesClient({
      token: FAKE_TOKEN,
      baseUrl: sprites.url,
      operationTimeoutMs: 200,
    });
    sprites.loseResponseOf = 'DELETE /';
    expect((await failureOf(impatient.delete('one'))).kind).toBe('uncertain');
    sprites.answerNext = { kind: 'GET /', status: 200, body: '{"id":' };
    expect((await failureOf(client.get('one'))).kind).toBe('uncertain');
  });
});

describe('SpritesClient.exec', () => {
  test('returns the output and the exit code, and sends the environment in the body', async () => {
    const script = 'printf %s "$SECRET"; echo problem >&2; exit 3';
    const result = await client.exec('one', {
      argv: ['/bin/sh', '-c', script],
      env: { SECRET: 'command-secret' },
      timeoutMs: 5000,
    });
    expect(result).toEqual({
      exitCode: 3,
      stdout: 'command-secret',
      stderr: 'problem\n',
      truncated: false,
    });
    expect(sprites.requests[0].url).not.toContain('command-secret');
    expect(sprites.requests[0].body).toMatchObject({ timeout_ms: 5000, stream: false });
  });

  test('an error event fails although the HTTP status is 200', async () => {
    const event = { type: 'error', error: { code: 'exec_timeout', message: 'provider-text' } };
    sprites.answerNext = {
      kind: 'POST /exec',
      status: 200,
      body: `{"type":"exec_status"}\n${JSON.stringify(event)}\n`,
    };
    const command = { argv: ['true'], env: { SECRET: 'command-secret' } };
    expect(await failureOf(client.exec('one', command))).toMatchObject({
      kind: 'other',
      code: 'exec_timeout',
    });
  });

  test.each(['{"type":"exec_status"}\n', '{"type":"exec_status"}\n{"type":"exec","exit_st'])(
    'a stream without its final event is uncertain, and the command is not sent again: %j',
    async (body) => {
      sprites.answerNext = { kind: 'POST /exec', status: 200, body };
      const error = await failureOf(client.exec('one', { argv: ['true'] }));
      expect(error.kind).toBe('uncertain');
      expect(sprites.requests).toHaveLength(1);
    }
  );
});

// The fixture runs the real upload script on this machine.
describe('SpritesClient.upload', () => {
  let directory: string;
  let target: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-sprites-upload-'));
    target = path.join(directory, "new dir/it's $HOME");
  });

  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  test('writes content of many chunks, with the mode', async () => {
    const content = new Uint8Array(6 * 1024 * 1024 + 7).map((_, index) => index % 251);
    await client.upload('one', target, content, 0o755);
    expect(Buffer.compare(await fs.readFile(target), content)).toBe(0);
    expect((await fs.stat(target)).mode & 0o777).toBe(0o755);

    const source = path.join(directory, 'source');
    await fs.writeFile(source, 'replacement');
    await client.upload('one', target, Bun.file(source));
    expect(await fs.readFile(target, 'utf-8')).toBe('replacement');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o644);

    await client.upload('one', target, new Uint8Array());
    expect((await fs.stat(target)).size).toBe(0);
    expect(await fs.readdir(path.dirname(target))).toEqual([path.basename(target)]);
  });

  test('a dropped connection is uncertain and does not change the target', async () => {
    target = path.join(directory, 'target');
    await fs.writeFile(target, 'old');
    sprites.dropUploadAfter = 300_000;
    const error = await failureOf(client.upload('one', target, new Uint8Array(1_000_000)));
    expect(error.kind).toBe('uncertain');
    await expect.poll(() => fs.readdir(directory)).toEqual(['target']);
    expect(await fs.readFile(target, 'utf-8')).toBe('old');
  });

  test('reports a failed write, a refused connection, and bad input', async () => {
    const content = new TextEncoder().encode('command-secret');
    expect(await failureOf(client.upload('one', directory, content))).toMatchObject({
      kind: 'other',
      message: expect.stringContaining('exit code 1'),
    });
    sprites.answerNext = { kind: 'GET /exec', status: 403, body: '' };
    expect(await failureOf(client.upload('one', target, content))).toMatchObject({
      kind: 'authentication',
      status: 403,
    });

    const requests = sprites.requests.length;
    await expect(client.upload('one', 'relative', content)).rejects.toThrow('not absolute');
    const missing = Bun.file(path.join(directory, 'missing'));
    await expect(client.upload('one', target, missing)).rejects.toThrow('local file is missing');
    expect(sprites.requests).toHaveLength(requests);
  });
});
