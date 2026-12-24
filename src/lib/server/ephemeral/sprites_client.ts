import * as z from 'zod';

const DEFAULT_BASE_URL = 'https://api.sprites.dev';
/** Without this version header, the API uses Sprites 1. */
const API_VERSION = '2026-12-01';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Creation, start, and suspension can take minutes. */
const DEFAULT_OPERATION_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

const LIST_PAGE_SIZE = 500;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const UPLOAD_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const UPLOAD_DRAIN_POLL_MS = 5;

// The frame types of the exec WebSocket.
const FRAME_STDIN = 0x00;
const FRAME_EXIT = 0x03;
const FRAME_STDIN_END = 0x04;

/**
 * Arguments: target path, size in bytes, octal mode. The target changes only after all bytes
 * arrived, because a lost connection also ends the input.
 */
const UPLOAD_SCRIPT = `set -eu
target=$1 size=$2 mode=$3
[ ! -d "$target" ]
mkdir -p "$(dirname "$target")"
tmp=$(mktemp "$target.XXXXXX")
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$tmp"
[ "$(wc -c < "$tmp")" -eq "$size" ]
chmod "$mode" "$tmp"
mv -f "$tmp" "$target"`;

const spriteSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  organization: z.string(),
  labels: z.array(z.string()),
  status: z
    .enum(['running', 'suspended', 'warm', 'cold', 'deleting', 'error', 'unknown'])
    .catch('unknown'),
  backend: z.string().nullish(),
});
export type Sprite = z.infer<typeof spriteSchema>;

const listSchema = z.looseObject({
  sprites: z.array(spriteSchema),
  has_more: z.boolean(),
  next_continuation_token: z.string().nullable(),
  org: z.looseObject({ name: z.string().nullable() }),
});

const leaseSchema = z.looseObject({ keep_awake_until_ms: z.number() });

const execResultSchema = z.looseObject({
  type: z.literal('exec'),
  exit_status: z.number().int(),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  truncated: z.boolean().default(false),
});

const startResultSchema = z.looseObject({
  type: z.enum(['sprite_resumed', 'vm']),
  from: z.string().optional(),
});
export type SpriteStartResult = z.infer<typeof startResultSchema>;

const stopResultSchema = z.looseObject({ type: z.literal('sprite_stopped') });

/** The API has errors with the code in `error`, and errors with the code beside `error`. */
const errorBodySchema = z.looseObject({
  code: z.string().optional().catch(undefined),
  error: z.looseObject({ code: z.string().optional() }).optional().catch(undefined),
});

/**
 * - `authentication`: the provider refused the token (401 or 403).
 * - `uncertain`: no usable answer. The provider may have done the operation.
 * - `other`: the operation failed.
 */
export type SpritesErrorKind = 'authentication' | 'uncertain' | 'other';

export interface SpritesErrorDetails {
  kind: SpritesErrorKind;
  /** Our own text. It must not contain text from the provider. */
  reason?: string;
  status?: number;
  /** A provider code. A value that does not look like a code is dropped. */
  code?: string;
}

/**
 * The message is safe to show to users: it has no provider text, URL, command, environment value,
 * output, or token.
 */
export class SpritesApiError extends Error {
  readonly operation: string;
  readonly kind: SpritesErrorKind;
  readonly status?: number;
  readonly code?: string;

  constructor(operation: string, details: SpritesErrorDetails) {
    const code = details.code && /^[a-z0-9_]+$/.test(details.code) ? details.code : undefined;
    const parts = [
      details.reason,
      details.status === undefined ? undefined : `HTTP status ${details.status}`,
      code === undefined ? undefined : `code ${code}`,
    ].filter((part) => part !== undefined);
    super(`The Sprites operation "${operation}" failed: ${parts.join(', ')}`);
    this.name = 'SpritesApiError';
    this.operation = operation;
    this.kind = details.kind;
    this.status = details.status;
    this.code = code;
  }
}

function kindOfStatus(status: number): SpritesErrorKind {
  if (status === 401 || status === 403) return 'authentication';
  return status >= 500 ? 'uncertain' : 'other';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorCode(body: unknown): string | undefined {
  const parsed = errorBodySchema.safeParse(body).data;
  return parsed?.error?.code ?? parsed?.code;
}

/** An answer that we cannot use does not show whether the provider did the operation. */
function parseResponse<T>(operation: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new SpritesApiError(operation, {
      kind: 'uncertain',
      reason: 'the response is incomplete or not valid',
    });
  }
  return parsed.data;
}

export interface SpritesClientOptions {
  token: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
  /** For creation, start, and suspension. */
  operationTimeoutMs?: number;
  uploadTimeoutMs?: number;
}

export interface CreateSpriteInput {
  name: string;
  labels: string[];
  config: { auto_idle: 'suspend'; ephemeral_disk: boolean };
  url_settings: { auth: 'sprite' };
}

export interface SpriteCommand {
  argv: string[];
  /** Put secrets here, and not in `argv`. */
  env?: Record<string, string>;
  dir?: string;
  user?: string;
  /** The provider stops the command after this time. Default 30 seconds, maximum 10 minutes. */
  timeoutMs?: number;
  /** The limit for each of stdout and stderr. The provider default is 1 MiB. */
  maxOutputBytes?: number;
}

export interface SpriteCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The provider removed output that was more than the limit. */
  truncated: boolean;
}

interface RequestOptions {
  body?: unknown;
  timeoutMs?: number;
}

/**
 * A client for the Sprites 2 API. It never repeats a request. All failures of a request are
 * {@link SpritesApiError}.
 */
export class SpritesClient {
  private readonly headers: Record<string, string>;
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly operationTimeoutMs: number;
  private readonly uploadTimeoutMs: number;

  constructor(options: SpritesClientOptions) {
    this.headers = {
      Authorization: `Bearer ${options.token}`,
      'Sprites-Api-Version': API_VERSION,
    };
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  }

  async create(input: CreateSpriteInput): Promise<Sprite> {
    const text = await this.request('create', 'POST', '/v1/sprites', {
      body: input,
      timeoutMs: this.operationTimeoutMs,
    });
    return parseResponse('create', spriteSchema, parseJson(text));
  }

  /** Null means that the token cannot see the Sprite. It does not show that it does not exist. */
  async get(name: string): Promise<Sprite | null> {
    let text: string;
    try {
      text = await this.request('get', 'GET', spritePath(name));
    } catch (error) {
      if (error instanceof SpritesApiError && error.status === 404) return null;
      throw error;
    }
    return parseResponse('get', spriteSchema, parseJson(text));
  }

  /** Lists all pages. `organization` is the organization of the token, if the provider gives it. */
  async list(prefix: string): Promise<{ organization: string | null; sprites: Sprite[] }> {
    const sprites: Sprite[] = [];
    let continuationToken: string | null = null;
    while (true) {
      const query = new URLSearchParams({ prefix, max_results: String(LIST_PAGE_SIZE) });
      if (continuationToken) query.set('continuation_token', continuationToken);
      const text = await this.request('list', 'GET', `/v1/sprites?${query}`);
      const page = parseResponse('list', listSchema, parseJson(text));
      sprites.push(...page.sprites);
      if (!page.has_more) {
        return { organization: page.org.name, sprites };
      }
      if (!page.next_continuation_token) {
        throw new SpritesApiError('list', { kind: 'other', reason: 'a page has no next token' });
      }
      continuationToken = page.next_continuation_token;
    }
  }

  async delete(name: string): Promise<void> {
    await this.request('delete', 'DELETE', spritePath(name), {
      timeoutMs: this.operationTimeoutMs,
    });
  }

  /** Runs a command. A non-zero exit code is a result, and not an error. */
  async exec(name: string, command: SpriteCommand): Promise<SpriteCommandResult> {
    const timeoutMs = command.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const result = await this.requestEvents(
      'exec',
      `${spritePath(name)}/exec`,
      {
        body: {
          argv: command.argv,
          env: command.env,
          dir: command.dir,
          user: command.user,
          timeout_ms: timeoutMs,
          max_output_bytes: command.maxOutputBytes,
          stream: false,
        },
        // The provider must end the command before we stop waiting.
        timeoutMs: timeoutMs + this.requestTimeoutMs,
      },
      execResultSchema
    );
    return {
      exitCode: result.exit_status,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
    };
  }

  /** Holds the Sprite awake, and replaces an earlier lease. Returns the end in Unix milliseconds. */
  async keepAwake(name: string, durationMs: number): Promise<number> {
    const text = await this.request('keep-awake', 'POST', `${spritePath(name)}/keep-awake`, {
      body: { duration_ms: durationMs },
    });
    return parseResponse('keep-awake', leaseSchema, parseJson(text)).keep_awake_until_ms;
  }

  async releaseKeepAwake(name: string): Promise<void> {
    await this.request('release keep-awake', 'DELETE', `${spritePath(name)}/keep-awake`);
  }

  async start(name: string): Promise<SpriteStartResult> {
    return this.requestEvents(
      'start',
      `${spritePath(name)}/start`,
      { timeoutMs: this.operationTimeoutMs },
      startResultSchema
    );
  }

  async suspend(name: string): Promise<void> {
    await this.requestEvents(
      'suspend',
      `${spritePath(name)}/suspend`,
      { timeoutMs: this.operationTimeoutMs },
      stopResultSchema
    );
  }

  /**
   * Writes a file. The target is either complete or not changed. Only the path, the size, and the
   * mode are in the URL.
   */
  async upload(
    name: string,
    remotePath: string,
    content: Uint8Array<ArrayBuffer> | Blob,
    mode = 0o644
  ): Promise<void> {
    const operation = 'upload';
    if (!remotePath.startsWith('/')) {
      throw new SpritesApiError(operation, {
        kind: 'other',
        reason: 'the remote path is not absolute',
      });
    }
    const blob = content instanceof Blob ? content : new Blob([content]);
    // Bun reads a missing file as an empty file.
    if ('exists' in blob && !(await (blob as Bun.BunFile).exists())) {
      throw new SpritesApiError(operation, { kind: 'other', reason: 'the local file is missing' });
    }

    const url = new URL(`${this.baseUrl}${spritePath(name)}/exec`);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    const args = [remotePath, String(blob.size), mode.toString(8)];
    for (const argument of ['/bin/sh', '-c', UPLOAD_SCRIPT, 'tim-upload', ...args]) {
      url.searchParams.append('cmd', argument);
    }
    const exitCode = await this.runWithInput(operation, url.href, blob);
    if (exitCode !== 0) {
      throw new SpritesApiError(operation, {
        kind: 'other',
        reason: `the write command ended with exit code ${exitCode}`,
      });
    }
  }

  /** Runs the command of an exec WebSocket URL with `input` as its stdin. Returns the exit code. */
  private async runWithInput(operation: string, url: string, input: Blob): Promise<number> {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    const fail = (reason: string, kind: SpritesErrorKind = 'uncertain', status?: number): void =>
      reject(new SpritesApiError(operation, { kind, reason, status }));

    let socket: WebSocket;
    try {
      // Bun accepts headers here, but the DOM type does not have them.
      socket = new (WebSocket as unknown as new (
        url: string,
        init: { headers: Record<string, string> }
      ) => WebSocket)(url, { headers: this.headers });
    } catch {
      throw new SpritesApiError(operation, { kind: 'other', reason: 'could not connect' });
    }
    socket.binaryType = 'arraybuffer';

    let sending = false;
    socket.onmessage = (event: MessageEvent<string | ArrayBuffer>): void => {
      if (typeof event.data === 'string') {
        const message = parseJson(event.data) as { type?: unknown } | null | undefined;
        if (message?.type === 'session_info' && !sending) {
          sending = true;
          sendInput(socket, input).catch(() => fail('could not send the content'));
        }
        return;
      }
      const frame = new Uint8Array(event.data);
      if (frame[0] === FRAME_EXIT && frame.length === 2) {
        resolve(frame[1]);
      }
    };
    socket.onerror = (event: Event): void => {
      // Bun gives the status of a refused connection only in this message.
      const status = /status code: (\d{3})$/.exec((event as ErrorEvent).message ?? '')?.[1];
      if (status) {
        fail('the connection was refused', kindOfStatus(Number(status)), Number(status));
      }
    };
    socket.onclose = (): void => fail('the connection closed before the command ended');

    const timer = setTimeout(() => fail('there was no answer in time'), this.uploadTimeoutMs);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      socket.close();
    }
  }

  /** Sends a request and reads the full response. */
  private async request(
    operation: string,
    method: string,
    path: string,
    { body, timeoutMs = this.requestTimeoutMs }: RequestOptions = {}
  ): Promise<string> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers:
          body === undefined
            ? this.headers
            : { ...this.headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        // The signal is the only limit. Bun otherwise stops a quiet request after 5 minutes.
        timeout: false,
      } as RequestInit);
      text = await response.text();
    } catch {
      // The cause can contain the URL or a header, so it is not attached.
      throw new SpritesApiError(operation, {
        kind: 'uncertain',
        reason: 'there was no complete response',
      });
    }
    if (!response.ok) {
      throw new SpritesApiError(operation, {
        kind: kindOfStatus(response.status),
        status: response.status,
        code: errorCode(parseJson(text)),
      });
    }
    return text;
  }

  /** Sends a request with an NDJSON response, and returns its final event. */
  private async requestEvents<T>(
    operation: string,
    path: string,
    options: RequestOptions,
    finalEvent: z.ZodType<T>
  ): Promise<T> {
    const text = await this.request(operation, 'POST', path, options);
    const events = text
      .split('\n')
      .filter((line) => line.trim())
      .map(parseJson);
    // An error can arrive after the HTTP status 200.
    const failure = events.find((event) => (event as { type?: unknown } | null)?.type === 'error');
    if (failure !== undefined) {
      throw new SpritesApiError(operation, {
        kind: 'other',
        reason: 'the provider reported an error',
        code: errorCode(failure),
      });
    }
    return parseResponse(operation, finalEvent, events.at(-1));
  }
}

function spritePath(name: string): string {
  return `/v1/sprites/${encodeURIComponent(name)}`;
}

/** Sends the content as stdin frames, and then the end of stdin. */
async function sendInput(socket: WebSocket, input: Blob): Promise<void> {
  for (let offset = 0; offset < input.size; offset += UPLOAD_CHUNK_BYTES) {
    const chunk = await input.slice(offset, offset + UPLOAD_CHUNK_BYTES).arrayBuffer();
    while (
      socket.readyState === WebSocket.OPEN &&
      socket.bufferedAmount > UPLOAD_MAX_BUFFERED_BYTES
    ) {
      await Bun.sleep(UPLOAD_DRAIN_POLL_MS);
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    const frame = new Uint8Array(chunk.byteLength + 1);
    frame[0] = FRAME_STDIN;
    frame.set(new Uint8Array(chunk), 1);
    socket.send(frame);
  }
  socket.send(new Uint8Array([FRAME_STDIN_END]));
}
