import type { Database } from 'bun:sqlite';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { getPlanByUuid, type PlanRow } from '$tim/db/plan.js';
import { getOrCreateProject, getProjectById, listProjects, type Project } from '$tim/db/project.js';
import { createPlanServerClient } from '$tim/plan_server/client.js';
import { attachPlanServer } from '$tim/plan_server/mode.js';
import { refreshPlanData } from '$tim/plan_server/refresh.js';
import type { CompleteRunnerConfig } from '$tim/runner/config.js';
import { planKey, projectKey } from '$tim/sync/entity_keys.js';
import { loadSnapshot, mergeSnapshot } from '$tim/sync/snapshots.js';
import type { SyncPlanSetScalarPayload } from '$tim/sync/types.js';
import {
  writePlanCreate,
  writePlanPatchTextFromCurrent,
  writePlanSetScalar,
} from '$tim/sync/write_router.js';
import { RunnerTestServer } from './runner_connection.js';

const SERVER_CONFIG = { nodeId: 'server-node' } as TimConfig;

/**
 * A real tim server with its own database, and a proxy in front of it. The proxy records the
 * requests and can stop answering, so it also controls a client that the code under test makes.
 */
export class PlanServerFixture {
  readonly db: Database = openDatabase(':memory:');
  readonly server = new RunnerTestServer(this.db);
  /** The API action of each request, for example `plan-manifest`. */
  readonly requests: string[] = [];
  /** `hang`: the server accepts a request but does not answer. `down`: it is not available. */
  mode: 'normal' | 'hang' | 'down' = 'normal';
  /** Runs before the server gets a request. */
  beforeRequest: ((action: string) => Promise<void> | void) | null = null;
  readonly runner: CompleteRunnerConfig;
  private readonly proxy: ReturnType<typeof Bun.serve>;

  constructor() {
    const target = this.server.url.replace('ws:', 'http:');
    this.proxy = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        const action = pathname.slice(pathname.lastIndexOf('/') + 1);
        this.requests.push(action);
        await this.beforeRequest?.(action);
        if (this.mode === 'hang') return new Promise<Response>(() => undefined);
        if (this.mode === 'down') return new Response('Down', { status: 502 });
        const answer = await fetch(target + pathname, {
          method: request.method,
          headers: request.headers,
          body: await request.arrayBuffer(),
        });
        return new Response(await answer.arrayBuffer(), {
          status: answer.status,
          headers: { 'Content-Type': answer.headers.get('Content-Type') ?? 'text/plain' },
        });
      },
    });
    this.runner = {
      serverUrl: `ws://127.0.0.1:${this.proxy.port}`,
      hostId: 'laptop',
      token: this.server.addHost('laptop', 'Laptop'),
    };
  }

  /** The number of refreshes, when each refresh needs one manifest. */
  get manifestCount(): number {
    return this.requests.filter((action) => action === 'plan-manifest').length;
  }

  /** Makes `db` the database of a remote host of this server. Writes try again only for a short time. */
  attach(db: Database): void {
    attachPlanServer(
      db,
      createPlanServerClient(this.runner, fetch, {
        writeRetry: { totalMs: 300, retryDelaysMs: [50] },
      })
    );
  }

  /** Copies the projects and plans of `db` to the server, and then makes `db` a current copy. */
  async adoptLocalData(db: Database): Promise<void> {
    const projects = listProjects(db);
    const planUuids = db.prepare('SELECT uuid FROM plan ORDER BY plan_id').all() as {
      uuid: string;
    }[];
    const keys = [
      ...projects.map(({ uuid }) => projectKey(uuid)),
      ...planUuids.map(({ uuid }) => planKey(uuid)),
    ];
    for (const key of keys) mergeSnapshot(this.db, loadSnapshot(db, key)!);
    this.attach(db);
    await refreshPlanData(db, { projects: projects.map(({ uuid }) => ({ projectUuid: uuid })) });
    this.requests.length = 0;
  }

  addProject(repositoryId: string, name: string): Project {
    return getOrCreateProject(this.db, repositoryId, { origin: 'created', name });
  }

  /** Adds a plan on the server. Returns its UUID. */
  async addPlan(
    project: Project,
    planId: number,
    input: { title?: string; details?: string } = {}
  ): Promise<string> {
    const planUuid = crypto.randomUUID();
    await writePlanCreate(this.db, SERVER_CONFIG, {
      projectUuid: project.uuid,
      planUuid,
      numericPlanId: planId,
      title: input.title ?? `Plan ${planId}`,
      details: input.details ?? 'First text',
      tasks: [],
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: [],
      dependencies: [],
    });
    return planUuid;
  }

  readPlan(planUuid: string): PlanRow {
    const plan = getPlanByUuid(this.db, planUuid);
    if (!plan) throw new Error(`The server does not have plan ${planUuid}`);
    return plan;
  }

  private projectUuidOf(planUuid: string): string {
    return getProjectById(this.db, this.readPlan(planUuid).project_id)!.uuid;
  }

  /** Changes a text field on the server, as a user of the web interface does. */
  async setText(
    planUuid: string,
    field: Parameters<typeof writePlanPatchTextFromCurrent>[4],
    value: string
  ): Promise<void> {
    const projectUuid = this.projectUuidOf(planUuid);
    await writePlanPatchTextFromCurrent(
      this.db,
      SERVER_CONFIG,
      projectUuid,
      planUuid,
      field,
      value
    );
  }

  async replaceInDetails(planUuid: string, oldText: string, newText: string): Promise<void> {
    const details = this.readPlan(planUuid).details ?? '';
    if (!details.includes(oldText)) throw new Error(`The details do not have the text: ${oldText}`);
    await this.setText(planUuid, 'details', details.replace(oldText, newText));
  }

  async setField(
    planUuid: string,
    field: SyncPlanSetScalarPayload['field'],
    value: SyncPlanSetScalarPayload['value']
  ): Promise<void> {
    await writePlanSetScalar(this.db, SERVER_CONFIG, this.projectUuidOf(planUuid), {
      planUuid,
      field,
      value,
    });
  }

  /** Stops the server. A connection to it is then refused. */
  stopServer(): void {
    void this.proxy.stop(true);
  }

  close(): void {
    this.stopServer();
    this.server.stop();
    this.db.close(false);
  }
}
