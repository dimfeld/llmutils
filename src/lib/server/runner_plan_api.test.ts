import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '$lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, revokeHost } from '$tim/db/host.js';
import { getPlanTasksByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import {
  MAX_PLAN_SNAPSHOTS,
  PLAN_API_VERSION,
  planManifestResponseSchema,
  planSnapshotsResponseSchema,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsResponse,
  type TrackedProjectResult,
} from '$tim/plan_server/api_schema.js';
import { runnerApiBaseUrl } from '$tim/runner/server_api.js';
import { planKey, projectKey, projectSettingKey } from '$tim/sync/entity_keys.js';
import { loadSnapshot } from '$tim/sync/snapshots.js';
import {
  writePlanAddDependency,
  writePlanAddTag,
  writePlanAddTask,
  writePlanArtifactAttach,
  writePlanArtifactHardDelete,
  writePlanArtifactRestore,
  writePlanArtifactSoftDelete,
  writePlanCreate,
  writePlanDelete,
  writePlanMarkTaskDone,
  writePlanPatchTextFromCurrent,
  writePlanRemoveDependency,
  writePlanRemoveTag,
  writePlanSetStatus,
  writeProjectDelete,
  writeProjectSettingDelete,
  writeProjectSettingSet,
  writeProjectUpdate,
} from '$tim/sync/write_router.js';

import { handleRunnerApiRequest } from './runner_api.js';
import { RunnerHub } from './runner_hub.js';

const CONFIG = { nodeId: 'server-node' } as TimConfig;
const REPOSITORY_ID = 'github.com__acme__app';
const PLAN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLAN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PLAN_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_PLAN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UNKNOWN_UUID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ARTIFACT = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

type ChangedProject = Extract<TrackedProjectResult, { status: 'changed' }>;

/** The value after its transfer as JSON, which removes `undefined`. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('plan actions of the runner HTTP API', () => {
  let db: Database;
  let hub: RunnerHub;
  let token: string;
  let project: Project;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
    });
    token = createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' }).token;
    createRunnerHost(db, { name: 'Desktop', hostId: 'desktop' });
    project = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created', name: 'App' });
    // Not in the order of the UUIDs.
    for (const planUuid of [PLAN_C, PLAN_A, PLAN_B]) {
      await createPlan(project.uuid, planUuid);
    }
  });

  afterEach(() => {
    db.close(false);
  });

  function createPlan(projectUuid: string, planUuid: string): Promise<unknown> {
    return writePlanCreate(db, CONFIG, {
      projectUuid,
      planUuid,
      title: `Plan ${planUuid[0]}`,
      details: 'First text',
      tasks: [{ title: 'Task 1', description: 'Do it', done: false }],
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: [],
      dependencies: [],
    });
  }

  async function post(
    action: string,
    body: unknown,
    bearer: string = token
  ): Promise<{ status: number; body: unknown }> {
    const response = await handleRunnerApiRequest(
      new Request(`http://server:8123/tim-runner/api/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      }),
      { db, config: CONFIG, hub }
    );
    return { status: response.status, body: await response.json() };
  }

  async function getManifest(
    trackedProjects: PlanManifestRequest['trackedProjects'],
    bearer: string = token
  ): Promise<PlanManifestResponse> {
    const { status, body } = await post(
      'plan-manifest',
      { apiVersion: PLAN_API_VERSION, trackedProjects },
      bearer
    );
    expect(status).toBe(200);
    const parsed = planManifestResponseSchema.parse(body);
    // The schema must not remove a field.
    expect(parsed).toEqual(body as PlanManifestResponse);
    return parsed;
  }

  /** The complete result of the main project. */
  async function getChanged(knownVersion: string | null = null): Promise<ChangedProject> {
    const { trackedProjects } = await getManifest([{ projectUuid: project.uuid, knownVersion }]);
    expect(trackedProjects).toHaveLength(1);
    const [result] = trackedProjects;
    if (result.status !== 'changed') throw new Error(`Unexpected status ${result.status}`);
    return result;
  }

  async function getSnapshots(
    planUuids: string[],
    projectUuid: string = project.uuid
  ): Promise<PlanSnapshotsResponse> {
    const { status, body } = await post('plan-snapshots', {
      apiVersion: PLAN_API_VERSION,
      projectUuid,
      planUuids,
    });
    expect(status).toBe(200);
    const parsed = planSnapshotsResponseSchema.parse(body);
    expect(parsed).toEqual(body as PlanSnapshotsResponse);
    return parsed;
  }

  function attachArtifact(planUuid: string): Promise<unknown> {
    return writePlanArtifactAttach(db, CONFIG, project.uuid, {
      planUuid,
      artifactUuid: ARTIFACT,
      filename: 'proof.png',
      mimeType: 'image/png',
      size: 3,
      sha256: 'abc',
      message: 'A proof',
    });
  }

  describe('plan-manifest', () => {
    test('gives the complete state for the first request and writes nothing', async () => {
      await writeProjectSettingSet(db, CONFIG, project.id, 'second', { a: [1] }, 'latest');
      await writeProjectSettingSet(db, CONFIG, project.id, 'first', null, 'latest');
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: '/home/me/app',
        state: 'ready',
      });
      const totalChanges = (): unknown => db.prepare('SELECT total_changes() AS n').get();
      const before = totalChanges();

      const manifest = await getManifest([{ repositoryId: REPOSITORY_ID, knownVersion: null }]);

      expect(totalChanges()).toEqual(before);
      expect(manifest).toEqual({
        ok: true,
        projects: [
          {
            project: asJson(loadSnapshot(db, projectKey(project.uuid))),
            location: { path: '/home/me/app', state: 'ready' },
          },
        ],
        trackedProjects: [
          {
            status: 'changed',
            projectUuid: project.uuid,
            version: expect.any(String),
            settings: ['first', 'second'].map((name) =>
              asJson(loadSnapshot(db, projectSettingKey(project.uuid, name)))
            ),
            plans: [PLAN_A, PLAN_B, PLAN_C].map((uuid) => ({ uuid, version: expect.any(String) })),
          },
        ],
      });
    });

    test('a request with the current version gets no settings and no plans', async () => {
      const { version } = await getChanged();
      const { trackedProjects } = await getManifest([
        { projectUuid: project.uuid, knownVersion: version },
      ]);
      expect(trackedProjects).toEqual([
        { status: 'unchanged', projectUuid: project.uuid, version },
      ]);
    });

    test('each change of plan data gives a new token only for the changed plan', async () => {
      const artifact = { planUuid: PLAN_A, artifactUuid: ARTIFACT };
      const dependency = { planUuid: PLAN_A, dependsOnPlanUuid: PLAN_B };
      const tag = { planUuid: PLAN_A, tag: 'api' };
      const taskUuid = getPlanTasksByUuid(db, PLAN_A)[0].uuid!;
      const changes: Array<[string, () => Promise<unknown>]> = [
        [
          'plan text',
          () =>
            writePlanPatchTextFromCurrent(db, CONFIG, project.uuid, PLAN_A, 'details', 'New text'),
        ],
        ['status', () => writePlanSetStatus(db, CONFIG, project.uuid, PLAN_A, 'in_progress')],
        [
          'task add',
          () =>
            writePlanAddTask(db, CONFIG, project.uuid, {
              planUuid: PLAN_A,
              title: 'Task 2',
              description: '',
            }),
        ],
        [
          'task done',
          () =>
            writePlanMarkTaskDone(db, CONFIG, project.uuid, {
              planUuid: PLAN_A,
              taskUuid,
              done: true,
            }),
        ],
        ['dependency add', () => writePlanAddDependency(db, CONFIG, project.uuid, dependency)],
        [
          'dependency remove',
          () => writePlanRemoveDependency(db, CONFIG, project.uuid, dependency),
        ],
        ['tag add', () => writePlanAddTag(db, CONFIG, project.uuid, tag)],
        ['tag remove', () => writePlanRemoveTag(db, CONFIG, project.uuid, tag)],
        ['artifact add', () => attachArtifact(PLAN_A)],
        [
          'artifact soft delete',
          () => writePlanArtifactSoftDelete(db, CONFIG, project.uuid, artifact),
        ],
        ['artifact restore', () => writePlanArtifactRestore(db, CONFIG, project.uuid, artifact)],
        [
          'artifact hard delete',
          () => writePlanArtifactHardDelete(db, CONFIG, project.uuid, artifact),
        ],
      ];

      let previous = await getChanged();
      for (const [name, change] of changes) {
        await change();
        const next = await getChanged(previous.version);
        expect(next.version, name).not.toBe(previous.version);
        const changedUuids = next.plans
          .filter((plan, index) => plan.version !== previous.plans[index].version)
          .map((plan) => plan.uuid);
        expect(changedUuids, name).toEqual([PLAN_A]);
        previous = next;
      }
    });

    test('changes of settings and project metadata do not change plan tokens', async () => {
      await writeProjectSettingSet(db, CONFIG, project.id, 'color', 'red', 'latest');
      let previous = await getChanged();

      await writeProjectSettingSet(db, CONFIG, project.id, 'color', 'green', 'latest');
      let next = await getChanged(previous.version);
      expect(next.settings).toMatchObject([{ setting: 'color', value: 'green', revision: 2 }]);
      expect(next.plans).toEqual(previous.plans);

      // The revision starts at 1 again, so only the value shows the change.
      await writeProjectSettingDelete(db, CONFIG, project.id, 'color', 'latest');
      previous = await getChanged(next.version);
      expect(previous.settings).toEqual([]);
      await writeProjectSettingSet(db, CONFIG, project.id, 'color', 'blue', 'latest');
      next = await getChanged(previous.version);
      expect(next.settings).toMatchObject([{ setting: 'color', value: 'blue', revision: 1 }]);
      expect(next.plans).toEqual(previous.plans);

      await writeProjectUpdate(db, CONFIG, project.uuid, { name: 'New name' });
      const renamed = await getChanged(next.version);
      expect(renamed.version).not.toBe(next.version);
      expect(renamed.plans).toEqual(next.plans);
    });

    test('finds a setting that was removed and set again between two requests', async () => {
      await writeProjectSettingSet(db, CONFIG, project.id, 'color', 'red', 'latest');
      const previous = await getChanged();
      await writeProjectSettingDelete(db, CONFIG, project.id, 'color', 'latest');
      await writeProjectSettingSet(db, CONFIG, project.id, 'color', 'blue', 'latest');

      const next = await getChanged(previous.version);
      expect(next.settings).toMatchObject([{ setting: 'color', value: 'blue', revision: 1 }]);
      expect(next.plans).toEqual(previous.plans);
    });

    test('a deleted plan is not in the list', async () => {
      const { version } = await getChanged();
      await writePlanDelete(db, CONFIG, project.uuid, { planUuid: PLAN_B });
      const { plans } = await getChanged(version);
      expect(plans.map((plan) => plan.uuid)).toEqual([PLAN_A, PLAN_C]);
    });

    test('gives one result for each entry, also for a project that does not exist', async () => {
      const other = getOrCreateProject(db, 'github.com__acme__other', { origin: 'created' });
      const { projects, trackedProjects } = await getManifest([
        { projectUuid: UNKNOWN_UUID, knownVersion: 'old' },
        { repositoryId: other.repository_id, knownVersion: null },
        { projectUuid: project.uuid, knownVersion: null },
        { repositoryId: REPOSITORY_ID, knownVersion: null },
        { repositoryId: 'github.com__acme__unknown', knownVersion: null },
      ]);
      expect(trackedProjects).toEqual([
        { status: 'missing' },
        expect.objectContaining({ status: 'changed', projectUuid: other.uuid, plans: [] }),
        expect.objectContaining({ status: 'changed', projectUuid: project.uuid }),
        expect.objectContaining({ status: 'changed', projectUuid: project.uuid }),
        { status: 'missing' },
      ]);
      expect(projects.map((entry) => entry.project.project.uuid)).toEqual([
        project.uuid,
        other.uuid,
      ]);
    });

    test('gives archived projects always, and discovered projects only when tracked', async () => {
      const archivedAt = '2026-01-01T00:00:00.000Z';
      await writeProjectUpdate(db, CONFIG, project.uuid, { archivedAt });
      const used = getOrCreateProject(db, 'github.com__acme__used', { origin: 'discovered' });
      getOrCreateProject(db, 'github.com__acme__unused', { origin: 'discovered' });

      const untracked = await getManifest([]);
      expect(untracked.trackedProjects).toEqual([]);
      expect(untracked.projects.map((entry) => entry.project.project)).toEqual([
        expect.objectContaining({ uuid: project.uuid, archivedAt }),
      ]);

      const { projects, trackedProjects } = await getManifest([
        { projectUuid: project.uuid, knownVersion: null },
        { projectUuid: used.uuid, knownVersion: null },
      ]);
      expect(projects.map((entry) => entry.project.project)).toEqual([
        expect.objectContaining({ uuid: project.uuid, archivedAt }),
        expect.objectContaining({ uuid: used.uuid, origin: 'discovered' }),
      ]);
      expect(trackedProjects).toMatchObject([
        { status: 'changed', plans: [{ uuid: PLAN_A }, { uuid: PLAN_B }, { uuid: PLAN_C }] },
        { status: 'changed', plans: [] },
      ]);
    });

    test('the location is that of the host of the token', async () => {
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'desktop',
        path: '/home/me/desktop-app',
        state: 'ready',
      });
      expect((await getManifest([])).projects[0].location).toBeNull();

      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: '',
        state: 'setting_up',
      });
      expect((await getManifest([])).projects[0].location).toEqual({
        path: '',
        state: 'setting_up',
      });
    });

    test.each([
      ['both references', { projectUuid: 'a', repositoryId: 'b', knownVersion: null }],
      ['no reference', { knownVersion: null }],
      ['no known version', { projectUuid: 'a' }],
    ])('refuses a tracked project with %s', async (_name, entry) => {
      expect(
        await post('plan-manifest', { apiVersion: PLAN_API_VERSION, trackedProjects: [entry] })
      ).toEqual({
        status: 400,
        body: {
          ok: false,
          error:
            'Invalid request: trackedProjects.0: must have knownVersion, and either projectUuid or repositoryId',
        },
      });
    });
  });

  describe('plan-snapshots', () => {
    test('gives the complete snapshots with the tokens of the manifest', async () => {
      await writePlanAddDependency(db, CONFIG, project.uuid, {
        planUuid: PLAN_A,
        dependsOnPlanUuid: PLAN_B,
      });
      await writePlanAddTag(db, CONFIG, project.uuid, { planUuid: PLAN_A, tag: 'api' });
      await attachArtifact(PLAN_A);

      const manifest = await getChanged();
      const { plans, missingPlanUuids } = await getSnapshots([PLAN_A, PLAN_B]);

      expect(missingPlanUuids).toEqual([]);
      expect(plans).toEqual(
        [PLAN_A, PLAN_B].map((uuid, index) => ({
          version: manifest.plans[index].version,
          snapshot: asJson(loadSnapshot(db, planKey(uuid))),
        }))
      );
      expect(plans[0].snapshot.plan).toMatchObject({
        tasks: [{ title: 'Task 1' }],
        dependencyUuids: [PLAN_B],
        tags: ['api'],
        artifacts: [{ uuid: ARTIFACT, filename: 'proof.png' }],
      });
    });

    test('gives the new data and the new token after a change', async () => {
      const manifest = await getChanged();
      await writePlanPatchTextFromCurrent(db, CONFIG, project.uuid, PLAN_A, 'details', 'New text');

      const { plans } = await getSnapshots([PLAN_A]);
      expect(plans[0].snapshot.plan.details).toBe('New text');
      expect(plans[0].version).not.toBe(manifest.plans[0].version);
      expect(plans[0].version).toBe((await getChanged()).plans[0].version);
    });

    test('lists the plans that the project does not have', async () => {
      const other = getOrCreateProject(db, 'github.com__acme__other', { origin: 'created' });
      await createPlan(other.uuid, OTHER_PLAN);
      await writePlanDelete(db, CONFIG, project.uuid, { planUuid: PLAN_B });

      const { plans, missingPlanUuids } = await getSnapshots([
        PLAN_B,
        PLAN_A,
        UNKNOWN_UUID,
        OTHER_PLAN,
        PLAN_C,
      ]);
      expect(plans.map((plan) => plan.snapshot.plan.uuid)).toEqual([PLAN_A, PLAN_C]);
      expect(missingPlanUuids).toEqual([PLAN_B, UNKNOWN_UUID, OTHER_PLAN]);
    });

    test('all plans of a deleted project are missing', async () => {
      await writeProjectDelete(db, CONFIG, { projectUuid: project.uuid });
      expect(await getSnapshots([PLAN_A, PLAN_B])).toEqual({
        ok: true,
        plans: [],
        missingPlanUuids: [PLAN_A, PLAN_B],
      });
      expect(
        (await getManifest([{ projectUuid: project.uuid, knownVersion: 'old' }])).trackedProjects
      ).toEqual([{ status: 'missing' }]);
    });

    test('does not contain review issues with severity note', async () => {
      const issue = { severity: 'major', category: 'bug', content: 'Wrong value' } as const;
      // No operation can write a note, because notes are local to a machine.
      nonSyncedUpsertPlan(db, project.id, {
        uuid: PLAN_A,
        planId: 50,
        reviewIssues: [issue, { severity: 'note', category: 'guide', content: 'Local note' }],
      });
      const { plans } = await getSnapshots([PLAN_A]);
      expect(plans[0].snapshot.plan.reviewIssues).toEqual([issue]);
    });

    test('refuses an empty list and a list over the limit', async () => {
      const request = { apiVersion: PLAN_API_VERSION, projectUuid: project.uuid };
      for (const planUuids of [[], Array<string>(MAX_PLAN_SNAPSHOTS + 1).fill(PLAN_A)]) {
        expect(await post('plan-snapshots', { ...request, planUuids })).toEqual({
          status: 400,
          body: { ok: false, error: expect.stringContaining('Invalid request: planUuids: ') },
        });
      }
    });
  });

  describe.each(['plan-manifest', 'plan-snapshots'])('request checks of %s', (action) => {
    // The body is valid for no version, so the version check must come first.
    const unknownBody = { newField: true };

    test('refuses a different API version and names the machine to update', async () => {
      const older = PLAN_API_VERSION - 1;
      const newer = PLAN_API_VERSION + 1;
      expect(await post(action, { apiVersion: older, ...unknownBody })).toEqual({
        status: 400,
        body: {
          ok: false,
          error: `The plan API versions are different: the host has version ${older}, and the server has version ${PLAN_API_VERSION}. Update tim on host Laptop.`,
        },
      });
      expect(await post(action, { apiVersion: newer, ...unknownBody })).toEqual({
        status: 400,
        body: {
          ok: false,
          error: `The plan API versions are different: the host has version ${newer}, and the server has version ${PLAN_API_VERSION}. Update tim on the server.`,
        },
      });
    });

    test.each([{}, { apiVersion: '1' }, { apiVersion: 1.5 }])(
      'refuses the invalid version of %j as an invalid request',
      async (version) => {
        expect(await post(action, version)).toEqual({
          status: 400,
          body: { ok: false, error: expect.stringContaining('Invalid request: apiVersion: ') },
        });
      }
    );

    test('refuses a revoked and an unknown token', async () => {
      revokeHost(db, 'laptop');
      const body = {
        apiVersion: PLAN_API_VERSION,
        ...(action === 'plan-manifest'
          ? { trackedProjects: [{ projectUuid: project.uuid, knownVersion: null }] }
          : { projectUuid: project.uuid, planUuids: [PLAN_A] }),
      };
      expect(await post(action, body)).toEqual({
        status: 403,
        body: {
          ok: false,
          error: expect.stringContaining('The token of host Laptop was revoked.'),
        },
      });
      expect(await post(action, body, 'timh_wrong')).toEqual({
        status: 401,
        body: { ok: false, error: expect.stringContaining('The host token is not valid.') },
      });
    });
  });

  describe('compression', () => {
    let server: RunnerTestServer;
    let serverToken: string;

    beforeEach(() => {
      server = new RunnerTestServer(db);
      serverToken = server.addHost('phone');
    });

    afterEach(() => {
      server.stop();
    });

    function fetchPlan(planUuid: string, headers: Record<string, string> = {}): Promise<Response> {
      return fetch(`${runnerApiBaseUrl(server.url)}plan-snapshots`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${serverToken}`, ...headers },
        body: JSON.stringify({
          apiVersion: PLAN_API_VERSION,
          projectUuid: project.uuid,
          planUuids: [planUuid],
        }),
      });
    }

    test('compresses a large response only when the client accepts gzip', async () => {
      const details = 'Größe and text. '.repeat(2000).trim();
      await writePlanPatchTextFromCurrent(db, CONFIG, project.uuid, PLAN_A, 'details', details);
      const expected = { plans: [{ snapshot: { plan: { details } } }] };

      const compressed = await fetchPlan(PLAN_A);
      expect(compressed.headers.get('Content-Encoding')).toBe('gzip');
      expect(compressed.headers.get('Content-Type')).toBe('application/json');
      expect(compressed.headers.get('Vary')).toBe('Accept-Encoding');
      expect(await compressed.json()).toMatchObject(expected);

      const plain = await fetchPlan(PLAN_A, { 'Accept-Encoding': 'identity' });
      expect(plain.headers.get('Content-Encoding')).toBeNull();
      expect(await plain.json()).toMatchObject(expected);
    });

    test('does not compress a small response', async () => {
      const response = await fetchPlan(PLAN_B);
      expect(response.headers.get('Content-Encoding')).toBeNull();
      expect(await response.json()).toMatchObject({ plans: [{ snapshot: { type: 'plan' } }] });
    });
  });
});
