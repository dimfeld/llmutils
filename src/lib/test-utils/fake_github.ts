/**
 * A local GitHub for the tests of managed machines: git over HTTPS with `git http-backend`, and a
 * few REST routes. A CONNECT proxy sends every HTTPS connection to it, so the guest programs use
 * the real GitHub URLs and cannot reach the real GitHub.
 */
import { $ } from 'bun';
import * as net from 'node:net';
import * as path from 'node:path';

export interface FakeGitHubRequest {
  host: string;
  method: string;
  path: string;
  /** The token of the request, or null when there is none. */
  token: string | null;
}

export class FakeGitHub {
  readonly requests: FakeGitHubRequest[] = [];
  /** The targets of all CONNECT requests of the proxy. */
  readonly connects: string[] = [];
  private readonly validTokens = new Set<string>();
  private readonly pulls: Array<{ title: string; head: string; base: string }> = [];
  private readonly sockets = new Set<net.Socket>();

  private constructor(
    private readonly repositoriesRoot: string,
    private readonly server: ReturnType<typeof Bun.serve>,
    private readonly proxy: net.Server,
    readonly certificatePath: string
  ) {}

  /** `repositoriesRoot` contains `<owner>/<repo>.git`. */
  static async start(directory: string, repositoriesRoot: string): Promise<FakeGitHub> {
    const certificate = path.join(directory, 'github-cert.pem');
    const key = path.join(directory, 'github-key.pem');
    await $`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout ${key} -out ${certificate} -subj /CN=github.com -addext subjectAltName=DNS:github.com,DNS:api.github.com`.quiet();

    let github: FakeGitHub;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: { cert: Bun.file(certificate), key: Bun.file(key) },
      fetch: (request) => github.handle(request),
    });
    const proxy = net.createServer();
    github = new FakeGitHub(repositoriesRoot, server, proxy, certificate);
    proxy.on('connection', (client) => github.tunnel(client));
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    return github;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${(this.proxy.address() as net.AddressInfo).port}`;
  }

  /** The token becomes valid until the next `expireTokens()`. */
  acceptToken(token: string): void {
    this.validTokens.add(token);
  }

  expireTokens(): void {
    this.validTokens.clear();
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.proxy.close();
    await this.server.stop(true);
  }

  private tunnel(client: net.Socket): void {
    this.sockets.add(client);
    client.on('error', () => client.destroy());
    client.once('data', (head) => {
      this.connects.push(head.toString().split(' ')[1]);
      const upstream = net.connect(this.server.port!, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      this.sockets.add(upstream);
      upstream.on('error', () => client.destroy());
    });
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const host = request.headers.get('Host')?.split(':')[0] ?? '';
    const token = readToken(request.headers.get('Authorization'));
    this.requests.push({ host, method: request.method, path: url.pathname, token });
    if (!token || !this.validTokens.has(token)) {
      return new Response('Bad credentials', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="GitHub"' },
      });
    }
    return host === 'api.github.com' ? this.api(request, url) : this.git(request, url);
  }

  private async api(request: Request, url: URL): Promise<Response> {
    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /repos/acme/app/issues/1') {
      return Response.json({ number: 1, title: 'The issue' });
    }
    if (route === 'POST /repos/acme/app/pulls') {
      this.pulls.push((await request.json()) as (typeof this.pulls)[number]);
      return Response.json({ number: this.pulls.length }, { status: 201 });
    }
    if (route === 'GET /repos/acme/app/pulls') {
      return Response.json(
        this.pulls.map((pull, index) => ({
          number: index + 1,
          title: pull.title,
          head: { ref: pull.head, repo: { id: 1 } },
          base: { ref: pull.base, repo: { id: 1 } },
          html_url: `https://github.com/acme/app/pull/${index + 1}`,
          user: { login: 'tim[bot]' },
        }))
      );
    }
    return new Response('Not found', { status: 404 });
  }

  private async git(request: Request, url: URL): Promise<Response> {
    const backend = Bun.spawn(['git', 'http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_PROJECT_ROOT: this.repositoriesRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        // Permits a push.
        REMOTE_USER: 'x-access-token',
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers.get('Content-Type') ?? '',
        HTTP_CONTENT_ENCODING: request.headers.get('Content-Encoding') ?? '',
        GIT_PROTOCOL: request.headers.get('Git-Protocol') ?? '',
      },
      stdin: new Uint8Array(await request.arrayBuffer()),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
    const headerEnd = output.indexOf('\r\n\r\n');
    const headers = new Headers();
    let status = 200;
    for (const line of output.subarray(0, headerEnd).toString().split('\r\n')) {
      const [name, value] = line.split(/: (.*)/);
      if (name === 'Status') status = Number.parseInt(value, 10);
      else headers.set(name, value);
    }
    return new Response(output.subarray(headerEnd + 4), { status, headers });
  }
}

function readToken(authorization: string | null): string | null {
  const [scheme, value] = authorization?.split(' ') ?? [];
  if (!value) return null;
  if (scheme.toLowerCase() !== 'basic') return value;
  return Buffer.from(value, 'base64').toString().split(':')[1] ?? null;
}
