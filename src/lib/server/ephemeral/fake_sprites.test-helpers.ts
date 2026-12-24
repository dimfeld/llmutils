import type { ServerWebSocket, Subprocess } from 'bun';

export interface FakeSprite {
  id: string;
  name: string;
  organization: string;
  labels: string[];
  status: string;
  backend: string;
  /** More environment variables of its commands, such as `HOME`. */
  env?: Record<string, string>;
}

export interface FakeRequest {
  method: string;
  /** The path after `/v1/sprites`, without the query. */
  path: string;
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

interface ExecSocketData {
  argv: string[];
  received: number;
  process?: Subprocess<'pipe', 'ignore', 'ignore'>;
}

export const FAKE_TOKEN = 'sprites-secret-token';
export const FAKE_ORGANIZATION = 'my-org';
/** All provider errors have this text. It must not get into our errors. */
export const PROVIDER_TEXT = `provider-text ${FAKE_TOKEN}`;

/**
 * A local Sprites service for tests. It keeps the state of the Sprites, and commands and uploads
 * run as real processes on this machine.
 */
export class FakeSprites {
  readonly sprites = new Map<string, FakeSprite>();
  readonly requests: FakeRequest[] = [];
  /** Names of the Sprites that have a keep-awake lease, with the end of the lease. */
  readonly leases = new Map<string, number>();
  /** The organization of the token. */
  organization: string | null = FAKE_ORGANIZATION;
  backend = 'sprites_2';
  pageSize = 500;
  /** Does the next request of this kind (such as `POST /exec`), but never answers it. */
  loseResponseOf: string | null = null;
  /** Gives this answer for the next request of this kind, and does nothing else. */
  answerNext: { kind: string; status: number; body: string } | null = null;
  /** Another call creates the same Sprite immediately before the next creation. */
  createdByOtherCall = false;
  /** The status after a suspension. */
  suspendStatus = 'suspended';
  /** The number of GET requests that still show `running` after a suspension. */
  suspendDelay = 0;
  /** The next start boots from the files, because the saved memory is lost. */
  memoryLost = false;
  /** Drops an upload connection after this number of content bytes. */
  dropUploadAfter: number | null = null;

  /** The environment of the commands of each new Sprite. */
  defaultEnv?: Record<string, string>;
  /** Replaces `defaultEnv`, for Sprites that need their own files. */
  newSpriteEnv?: (name: string) => Record<string, string>;

  private nextId = 1;
  private readonly server: Bun.Server<ExecSocketData>;

  constructor() {
    this.server = Bun.serve<ExecSocketData>({
      port: 0,
      idleTimeout: 0,
      fetch: (request, server) => this.handle(request, server),
      websocket: {
        open: (socket) => this.openExec(socket),
        message: (socket, message) => this.receiveInput(socket, message),
      },
    });
  }

  get url(): string {
    return `http://localhost:${this.server.port}`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  add(sprite: Partial<FakeSprite> & { name: string }): FakeSprite {
    const added = {
      id: `sprite-${this.nextId++}`,
      organization: FAKE_ORGANIZATION,
      labels: [],
      status: 'running',
      backend: this.backend,
      env: this.newSpriteEnv?.(sprite.name) ?? this.defaultEnv,
      ...sprite,
    };
    this.sprites.set(added.name, added);
    return added;
  }

  /** The requests that can change something, as `METHOD /path` with `*` for the name. */
  get writes(): string[] {
    return this.requests
      .filter(({ method, path }) => method !== 'GET' || path.endsWith('/exec'))
      .map(({ method, path }) => `${method} ${path.replace(/^\/[^/]+/, '/*')}`);
  }

  private async handle(
    request: Request,
    server: Bun.Server<ExecSocketData>
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const path = url.pathname.replace('/v1/sprites', '');
    const text = await request.text();
    this.requests.push({
      method: request.method,
      path,
      url: request.url,
      headers: request.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    });
    if (request.headers.get('Authorization') !== `Bearer ${FAKE_TOKEN}`) {
      return fail(401, 'unauthorized');
    }
    if (request.headers.get('Sprites-Api-Version') !== '2026-12-01') {
      return fail(400, 'missing_version');
    }

    const [, name = '', action = ''] = path.split('/');
    const kind = `${request.method} /${action}`;
    if (this.answerNext?.kind === kind) {
      const { status, body } = this.answerNext;
      this.answerNext = null;
      return new Response(body, { status });
    }
    if (kind === 'GET /exec') {
      const argv = url.searchParams.getAll('cmd');
      server.upgrade(request, { data: { argv, received: 0 } });
      return undefined;
    }

    const response = await this.answer(kind, name, url.searchParams);
    if (this.loseResponseOf === kind) {
      this.loseResponseOf = null;
      return new Promise<Response>(() => {});
    }
    return response;
  }

  private async answer(kind: string, name: string, query: URLSearchParams): Promise<Response> {
    const body = this.requests.at(-1)!.body;
    if (!name) {
      return kind === 'POST /' ? this.create(body) : this.list(query);
    }
    const sprite = this.sprites.get(name);
    if (!sprite || sprite.organization !== this.organization) {
      return fail(404, 'not_found');
    }
    const from = { suspended: 'suspended', warm: 'warm_stopped', cold: 'stopped' }[sprite.status];
    switch (kind) {
      case 'GET /':
        if (sprite.status === this.suspendStatus && this.suspendDelay > 0) {
          this.suspendDelay--;
          return Response.json({ ...sprite, status: 'running' });
        }
        return Response.json(sprite);
      case 'DELETE /':
        this.sprites.delete(name);
        return new Response(null, { status: 204 });
      case 'POST /keep-awake': {
        const end = Date.now() + (body.duration_ms as number);
        this.leases.set(name, end);
        return Response.json(lease(end));
      }
      case 'DELETE /keep-awake':
        this.leases.delete(name);
        return Response.json(lease(null));
      case 'POST /suspend':
        sprite.status = this.suspendStatus;
        return events({ type: 'sprite_status', accepted: 'suspend' }, { type: 'sprite_stopped' });
      case 'POST /start': {
        const boots = !from || from === 'stopped' || this.memoryLost;
        sprite.status = 'running';
        return events(
          { type: 'sprite_status', accepted: 'start' },
          { type: boots ? 'vm' : 'sprite_resumed', from: from ?? 'running', status: 'running' }
        );
      }
      case 'POST /exec': {
        const process = Bun.spawn(body.argv as string[], {
          env: {
            PATH: Bun.env.PATH,
            ...sprite.env,
            ...(body.env as Record<string, string> | undefined),
          },
          stderr: 'pipe',
        });
        const [stdout, stderr] = await Promise.all([
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
        ]);
        const exit_status = await process.exited;
        return events({ type: 'exec_status' }, { type: 'exec', exit_status, stdout, stderr });
      }
      default:
        return fail(404, 'not_found');
    }
  }

  private create(body: Record<string, unknown>): Response {
    const name = body.name as string;
    if (this.createdByOtherCall) {
      this.createdByOtherCall = false;
      this.add({ name, labels: body.labels as string[] });
    }
    if (this.sprites.has(name)) {
      return fail(409, 'already_exists');
    }
    return Response.json(this.add({ name, labels: body.labels as string[] }), { status: 201 });
  }

  private list(query: URLSearchParams): Response {
    const matches = [...this.sprites.values()].filter(
      ({ name, organization }) =>
        organization === this.organization && name.startsWith(query.get('prefix') ?? '')
    );
    const start = Number(query.get('continuation_token') ?? 0);
    const end = start + this.pageSize;
    const has_more = end < matches.length;
    return Response.json({
      sprites: matches.slice(start, end),
      has_more,
      next_continuation_token: has_more ? String(end) : null,
      org: { name: this.organization, running_limit: 10, warm_limit: 10 },
    });
  }

  private openExec(socket: ServerWebSocket<ExecSocketData>): void {
    const process = Bun.spawn(socket.data.argv, {
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    socket.data.process = process;
    void process.exited.then((exitCode) => {
      socket.sendBinary(new Uint8Array([0x03, exitCode]));
      socket.close(1000);
    });
    socket.send(JSON.stringify({ type: 'session_info', session_id: '1' }));
  }

  private receiveInput(socket: ServerWebSocket<ExecSocketData>, message: string | Buffer): void {
    const { data } = socket;
    const stdin = data.process!.stdin;
    if (typeof message === 'string') return;
    if (message[0] === 0x04) {
      ignoreClosedInput(() => stdin.end());
      return;
    }
    data.received += message.length - 1;
    ignoreClosedInput(() => stdin.write(message.subarray(1)));
    if (this.dropUploadAfter !== null && data.received >= this.dropUploadAfter) {
      socket.close(1011);
      ignoreClosedInput(() => stdin.end());
    }
  }
}

/** The command can end before it reads all of its input. */
function ignoreClosedInput(action: () => unknown): void {
  void (async () => action())().catch(() => {});
}

function fail(status: number, code: string): Response {
  return Response.json(
    { error: { code, message: PROVIDER_TEXT, details: {}, request_id: null } },
    { status }
  );
}

function events(...items: object[]): Response {
  return new Response(items.map((item) => `${JSON.stringify(item)}\n`).join(''));
}

function lease(end: number | null): object {
  return {
    auto_idle: true,
    idle_timeout_ms: 30_000,
    keep_awake_until_ms: end,
    max_keep_awake_ms: 3_600_000,
  };
}
