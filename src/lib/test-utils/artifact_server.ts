import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { addArtifactByPlanUuid } from '$tim/artifacts/service.js';
import { setArtifactsRootForTesting } from '$tim/artifacts/storage.js';
import type { PlanArtifact } from '$tim/artifacts/types.js';
import { getDefaultConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import type { PlanServerClient, PlanServerClientOptions } from '$tim/plan_server/client.js';
import { attachPlanServer } from '$tim/plan_server/mode.js';
import { refreshPlanData } from '$tim/plan_server/refresh.js';
import type { FetchFunction } from '$tim/runner/server_api.js';
import { planKey, projectKey } from '$tim/sync/entity_keys.js';
import { loadSnapshot, mergeSnapshot } from '$tim/sync/snapshots.js';

import { RunnerTestServer } from './runner_connection.js';

/** A tim server with its own database and its own storage directory for artifact files. */
export class ArtifactTestServer {
  readonly db: Database = openDatabase(':memory:');
  readonly runner = new RunnerTestServer(this.db);
  /** The method of each request for an artifact file, from all hosts of `connect()`. */
  readonly transfers: string[] = [];
  /** Replaces `fetch` for the requests for artifact files. */
  transferFetch: FetchFunction = fetch;

  constructor(private readonly directory: string) {
    setArtifactsRootForTesting(this.db, this.root);
  }

  get root(): string {
    return path.join(this.directory, 'server-artifacts');
  }

  /** Copies a project and its plans to the server. The server data has the same UUIDs. */
  copyProjectFrom(db: Database, projectUuid: string): void {
    const plans = db
      .prepare(
        'SELECT plan.uuid FROM plan JOIN project ON project.id = plan.project_id WHERE project.uuid = ? ORDER BY plan.plan_id'
      )
      .all(projectUuid) as Array<{ uuid: string }>;
    for (const key of [projectKey(projectUuid), ...plans.map(({ uuid }) => planKey(uuid))]) {
      mergeSnapshot(this.db, loadSnapshot(db, key)!);
    }
  }

  /** Makes `db` a current copy of the project on a remote host. */
  async connect(
    db: Database,
    projectUuid: string,
    options: PlanServerClientOptions = {}
  ): Promise<PlanServerClient> {
    const client = this.runner.createPlanClient('laptop', {
      writeRetry: { totalMs: 1000, retryDelaysMs: [10] },
      transferRetry: { totalMs: 100, retryDelaysMs: [10] },
      ...options,
      fetchImpl: (url, init) => {
        if (!url.includes('/artifact/')) return fetch(url, init);
        this.transfers.push(init.method!);
        return this.transferFetch(url, init);
      },
    });
    attachPlanServer(db, client);
    await refreshPlanData(db, { projects: [{ projectUuid }] });
    return client;
  }

  /** Adds an artifact on the server. Refresh the copy of a host to get the row. */
  async addArtifact(
    planUuid: string,
    filename: string,
    content: string,
    message?: string
  ): Promise<PlanArtifact> {
    const sourcePath = path.join(this.directory, 'server-source');
    await fs.writeFile(sourcePath, content);
    return await addArtifactByPlanUuid({
      db: this.db,
      config: getDefaultConfig(),
      planUuid,
      sourcePath,
      originalFilename: filename,
      message,
    });
  }

  stop(): void {
    this.runner.stop();
    this.db.close(false);
  }
}

/** The files below a directory, in the order of their paths. */
export async function listFiles(root: string): Promise<string[]> {
  const entries = await fs
    .readdir(root, { recursive: true, withFileTypes: true })
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .toSorted();
}
