import type { BoardflowPersonRef, BoardflowProject } from './api.js';

export interface FakeBoardflowRequest {
  path: string;
  body: Record<string, unknown>;
  idempotencyKey: string | null;
}

/**
 * A local Boardflow server for tests. The same `Idempotency-Key` and body give the first answer
 * again, and a different body gives an error. The server also stores the answer of a refused
 * request. The description of the real API does not say what the real server does then.
 */
export class FakeBoardflow {
  projects: Array<Pick<BoardflowProject, 'id' | 'name' | 'status'>> = [
    { id: 'p_one', name: 'Project One', status: 'active' },
    { id: 'p_two', name: 'Project Two', status: 'planned' },
  ];
  people: BoardflowPersonRef[] = [
    { id: 'u_one', display_name: 'Person One', handle: 'one' },
    { id: 'u_two', display_name: 'Person Two', handle: 'two' },
  ];
  /** What the server made. A repeated request does not add one. */
  created: FakeBoardflowRequest[] = [];
  /** Do the next write, but answer with an error. */
  loseNextResponse = false;
  /** Refuse the next write with this status, before the check of its key. */
  refuseNext: number | null = null;
  /** The answer of a project update has no link. */
  omitUpdateUrl = false;
  /** All requests fail. */
  isDown = false;

  private readonly answers = new Map<string, { body: string; status: number; answer: object }>();
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(port = 0) {
    this.server = Bun.serve({ port, fetch: (request) => this.handle(request) });
  }

  get url(): string {
    return `http://localhost:${this.server.port}`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.replace('/api/v1', '');
    if (this.isDown) {
      return fail(500, 'internal_error', 'Boardflow is down');
    }
    if (request.method === 'GET' && path === '/people') {
      return Response.json({ data: this.people });
    }
    if (request.method === 'GET' && path === '/projects') {
      // One project for each page.
      const index = Number(searchParams.get('cursor') ?? 0);
      const next = index + 1 < this.projects.length ? String(index + 1) : null;
      return Response.json({ data: this.projects.slice(index, index + 1), next_cursor: next });
    }
    const projectId = /^\/projects\/([^/]+)\/updates$/.exec(path)?.[1];
    if (request.method === 'POST' && (path === '/issues' || projectId)) {
      return this.write(request, path, projectId);
    }
    return fail(404, 'not_found', 'Not found');
  }

  private async write(request: Request, path: string, projectId?: string): Promise<Response> {
    const text = await request.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    if (this.refuseNext !== null) {
      const status = this.refuseNext;
      this.refuseNext = null;
      return fail(status, 'refused', 'Not valid');
    }
    const idempotencyKey = request.headers.get('idempotency-key');
    const earlier = idempotencyKey === null ? undefined : this.answers.get(idempotencyKey);
    if (earlier) {
      return earlier.body === text
        ? Response.json(earlier.answer, { status: earlier.status })
        : fail(422, 'idempotency_key_reused', 'The key was used with a different body');
    }
    const usedProjectId = projectId ?? body.project_id;
    if (usedProjectId && !this.projects.some(({ id }) => id === usedProjectId)) {
      const answer = { error: { code: 'not_found', message: 'Project not found' } };
      if (idempotencyKey !== null) {
        this.answers.set(idempotencyKey, { body: text, status: 404, answer });
      }
      return Response.json(answer, { status: 404 });
    }
    this.created.push({ path, body, idempotencyKey });
    const number = this.created.length;
    const data = projectId
      ? {
          id: `up_${number}`,
          project_id: projectId,
          ...(!this.omitUpdateUrl && { url: `${this.url}/projects/${projectId}#up_${number}` }),
        }
      : {
          id: `t_${number}`,
          issue: { identifier: `BF-${number}` },
          url: `${this.url}/issues/BF-${number}`,
        };
    if (idempotencyKey !== null) {
      this.answers.set(idempotencyKey, { body: text, status: 200, answer: { data } });
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      return fail(502, 'upstream_error', 'The response was lost');
    }
    return Response.json({ data }, { status: 201 });
  }
}

function fail(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}
