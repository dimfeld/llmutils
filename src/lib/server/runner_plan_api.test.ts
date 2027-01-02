import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { setArtifactsRootForTesting } from '$tim/artifacts/storage.js';
import type { TimConfig } from '$tim/configSchema.js';
import { getArtifactByUuid } from '$tim/db/artifact.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, revokeHost } from '$tim/db/host.js';
import { getPlanByUuid, getPlanTasksByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import {
  getOrCreateProject,
  getProjectByUuid,
  listProjects,
  type Project,
} from '$tim/db/project.js';
import {
  MAX_PLAN_SNAPSHOTS,
  PLAN_API_VERSION,
  planManifestResponseSchema,
  planSnapshotsResponseSchema,
  planWriteErrorSchema,
  planWriteResponseSchema,
  reservePlanIdsResponseSchema,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsResponse,
  type PlanWriteError,
  type PlanWriteRequest,
  type PlanWriteResponse,
  type ReservePlanIdsResponse,
  type TrackedProjectResult,
} from '$tim/plan_server/api_schema.js';
import { runnerApiBaseUrl } from '$tim/runner/server_api.js';
import { applyBatch } from '$tim/sync/apply.js';
import { planKey, projectKey, projectSettingKey } from '$tim/sync/entity_keys.js';
import {
  addPlanTagOperation,
  buildArtifactAttachOperation,
  createPlanOperation,
  deletePlanOperation,
  deleteProjectOperation,
  deleteProjectSettingOperation,
  patchPlanTextOperation,
  promotePlanTaskOperation,
  setPlanScalarOperation,
  setProjectSettingOperation,
  upsertProjectOperation,
} from '$tim/sync/operations.js';
import { loadSnapshot } from '$tim/sync/snapshots.js';
import { createBatchEnvelope, type SyncOperationEnvelope } from '$tim/sync/types.js';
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
  writePlanSetParent,
  writePlanSetScalar,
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
    project = getOrCreateProject(db, REPOSITORY_ID, {
      origin: 'created',
      projectAgent: null,
      name: 'App',
    });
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

    test('gives the project agent setting to a runner', async () => {
      const previous = await getChanged();
      const value = { enabled: true, provider: 'claude', events: { sessions: false } };
      await writeProjectSettingSet(db, CONFIG, project.id, 'projectAgent', value, 'latest');

      const next = await getChanged(previous.version);

      expect(next.settings).toMatchObject([{ setting: 'projectAgent', value }]);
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

  describe('plan-write', () => {
    const LAPTOP = { originNodeId: 'laptop' };
    const NEW_PLAN = '99999999-9999-4999-8999-999999999999';

    function requestBody(
      operations: SyncOperationEnvelope[],
      applyOptions?: PlanWriteRequest['applyOptions']
    ): PlanWriteRequest {
      return {
        apiVersion: PLAN_API_VERSION,
        batch: createBatchEnvelope({ ...LAPTOP, operations }),
        applyOptions,
      };
    }

    async function sendWrite(request: PlanWriteRequest): Promise<PlanWriteResponse> {
      const { status, body } = await post('plan-write', request);
      expect(body).toMatchObject({ ok: true });
      expect(status).toBe(200);
      const parsed = planWriteResponseSchema.parse(body);
      // The schema must not remove a field.
      expect(parsed).toEqual(body as PlanWriteResponse);
      return parsed;
    }

    async function write(
      ...operations: Array<Promise<SyncOperationEnvelope>>
    ): Promise<PlanWriteResponse> {
      return sendWrite(requestBody(await Promise.all(operations)));
    }

    /** Also checks that the refused write changed nothing. */
    async function getWriteError(request: unknown): Promise<{ status: number } & PlanWriteError> {
      const before = dump();
      const { status, body } = await post('plan-write', request);
      expect(dump()).toEqual(before);
      return { status, ...planWriteErrorSchema.parse(body) };
    }

    function dump(): unknown {
      return Object.fromEntries(
        [
          'project',
          'project_setting',
          'plan',
          'plan_task',
          'plan_dependency',
          'plan_tag',
          'plan_artifact',
          'sync_operation',
          'sync_tombstone',
        ].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()])
      );
    }

    function newPlanOperation(
      input: { parentUuid?: string; projectUuid?: string } = {}
    ): Promise<SyncOperationEnvelope> {
      return createPlanOperation(
        {
          projectUuid: project.uuid,
          planUuid: NEW_PLAN,
          title: 'New plan',
          issue: [],
          pullRequest: [],
          docs: [],
          changedFiles: [],
          reviewIssues: [],
          tags: [],
          dependencies: [],
          ...input,
        },
        LAPTOP
      );
    }

    function setStatus(planUuid: string, status: string): Promise<SyncOperationEnvelope> {
      return setPlanScalarOperation(
        project.uuid,
        { planUuid, field: 'status', value: status },
        LAPTOP
      );
    }

    function planUuids({ plans }: PlanWriteResponse): string[] {
      return plans.map(({ snapshot }) => snapshot.plan.uuid).toSorted();
    }

    /** Each plan of the response must be equal to the current data, with the current token. */
    async function expectCurrentPlans(response: PlanWriteResponse): Promise<void> {
      const { plans } = await getSnapshots(planUuids(response));
      expect(response.plans).toHaveLength(plans.length);
      expect(response.plans).toEqual(expect.arrayContaining(plans));
      expect(response.project).toEqual(asJson(loadSnapshot(db, projectKey(project.uuid))) as never);
    }

    test('a create with a parent returns the new plan and the parent', async () => {
      const response = await write(newPlanOperation({ parentUuid: PLAN_A }));
      expect(planUuids(response)).toEqual([NEW_PLAN, PLAN_A]);
      expect(response).toMatchObject({
        results: [{ resolvedNumericPlanId: getPlanByUuid(db, NEW_PLAN)!.plan_id }],
        deletedPlanUuids: [],
        settings: [],
      });
      const parent = response.plans.find(({ snapshot }) => snapshot.plan.uuid === PLAN_A)!;
      expect(parent.snapshot.plan.dependencyUuids).toEqual([NEW_PLAN]);
      await expectCurrentPlans(response);
    });

    test('a deletion returns the deleted UUID and each plan that referred to it', async () => {
      const child = OTHER_PLAN;
      await createPlan(project.uuid, child);
      await writePlanAddDependency(db, CONFIG, project.uuid, {
        planUuid: PLAN_A,
        dependsOnPlanUuid: PLAN_B,
      });
      await writePlanSetScalar(db, CONFIG, project.uuid, {
        planUuid: PLAN_C,
        field: 'base_plan_uuid',
        value: PLAN_B,
      });
      await writePlanSetParent(db, CONFIG, project.uuid, {
        planUuid: child,
        newParentUuid: PLAN_B,
      });

      const response = await write(deletePlanOperation(project.uuid, { planUuid: PLAN_B }, LAPTOP));
      expect(response.deletedPlanUuids).toEqual([PLAN_B]);
      expect(planUuids(response)).toEqual([PLAN_A, PLAN_C, child]);
      expect(JSON.stringify(response.plans)).not.toContain(PLAN_B);
      await expectCurrentPlans(response);
    });

    test('a promotion returns the source plan and the new plan', async () => {
      const response = await write(
        promotePlanTaskOperation(
          project.uuid,
          {
            sourcePlanUuid: PLAN_A,
            taskUuid: getPlanTasksByUuid(db, PLAN_A)[0].uuid!,
            newPlanUuid: NEW_PLAN,
            title: 'Task 1',
            tags: [],
            dependencies: [],
          },
          LAPTOP
        )
      );
      expect(planUuids(response)).toEqual([NEW_PLAN, PLAN_A]);
      await expectCurrentPlans(response);
    });

    test('an operation without an effect returns the named plan', async () => {
      await writePlanSetStatus(db, CONFIG, project.uuid, PLAN_A, 'done');
      expect(planUuids(await write(setStatus(PLAN_A, 'done')))).toEqual([PLAN_A]);

      await writePlanDelete(db, CONFIG, project.uuid, { planUuid: PLAN_B });
      const response = await write(deletePlanOperation(project.uuid, { planUuid: PLAN_B }, LAPTOP));
      expect(response).toMatchObject({ plans: [], deletedPlanUuids: [PLAN_B] });
    });

    test('a second request with the same batch returns the same results and changes nothing', async () => {
      const request = requestBody([
        await newPlanOperation({ parentUuid: PLAN_A }),
        await addPlanTagOperation(project.uuid, { planUuid: NEW_PLAN, tag: 'api' }, LAPTOP),
      ]);
      const first = await sendWrite(request);
      const before = dump();
      const second = await sendWrite(request);
      expect(second.results).toEqual(first.results);
      expect(dump()).toEqual(before);
      // The replay does not know that the parent changed.
      expect(planUuids(second)).toEqual([NEW_PLAN]);
    });

    test('setting writes return the settings that they name', async () => {
      await writeProjectSettingSet(db, CONFIG, project.id, 'other', 1, 'latest');
      const setting = { projectUuid: project.uuid, setting: 'color' };
      const set = await write(setProjectSettingOperation({ ...setting, value: 'red' }, LAPTOP));
      expect(set.settings).toEqual([
        asJson(loadSnapshot(db, projectSettingKey(project.uuid, 'color'))),
      ]);
      expect(set).toMatchObject({ plans: [], settings: [{ value: 'red', revision: 1 }] });

      const deleted = await write(deleteProjectSettingOperation(setting, LAPTOP));
      expect(deleted.settings).toEqual([{ type: 'project_setting', ...setting, deleted: true }]);
    });

    test('an upsert of a project that exists returns the metadata', async () => {
      const response = await write(
        upsertProjectOperation(
          { projectUuid: project.uuid, repositoryId: REPOSITORY_ID, name: 'Renamed' },
          LAPTOP
        )
      );
      expect(response.project.project).toMatchObject({ uuid: project.uuid, name: 'Renamed' });
      expect(getProjectByUuid(db, project.uuid)?.name).toBe('Renamed');
    });

    test('a host cannot write to a project that the server does not have', async () => {
      const operations = [
        await upsertProjectOperation(
          { projectUuid: UNKNOWN_UUID, repositoryId: 'github.com__acme__new', name: 'New' },
          LAPTOP
        ),
        await newPlanOperation({ projectUuid: UNKNOWN_UUID }),
      ];
      for (const operation of operations) {
        expect(await getWriteError(requestBody([operation]))).toMatchObject({
          status: 422,
          error: expect.stringContaining('`tim project create --server`'),
          writeError: { kind: 'rejected', operationUuid: operation.operationUuid },
        });
      }
      expect(listProjects(db)).toHaveLength(1);
    });

    test('a plan of a different project is not in the response', async () => {
      const other = getOrCreateProject(db, 'github.com__acme__other', { origin: 'created' });
      await createPlan(other.uuid, OTHER_PLAN);
      const operation = await deletePlanOperation(project.uuid, { planUuid: OTHER_PLAN }, LAPTOP);
      const { status } = await getWriteError(requestBody([operation]));
      expect(status).toBe(422);
      expect(getPlanByUuid(db, OTHER_PLAN)).not.toBeNull();
    });

    test('a conflict gives status 409 with all fields, and saves nothing', async () => {
      const conflicting = await patchPlanTextOperation(
        project.uuid,
        { planUuid: PLAN_A, field: 'details', base: 'Different text', new: 'New text' },
        LAPTOP
      );
      const result = await getWriteError(
        requestBody([await setStatus(PLAN_A, 'done'), conflicting])
      );
      expect(result).toEqual({
        status: 409,
        ok: false,
        error: expect.stringContaining('The details of plan '),
        writeError: {
          kind: 'conflict',
          operationUuid: conflicting.operationUuid,
          targetKey: planKey(PLAN_A),
          operationType: 'plan.patch_text',
          reason: 'text_merge_failed',
          fieldPath: 'details',
        },
      });
    });

    test('a rejection and an invalid batch give status 422', async () => {
      const unknown = await setStatus(UNKNOWN_UUID, 'done');
      expect(await getWriteError(requestBody([unknown]))).toEqual({
        status: 422,
        ok: false,
        error: expect.stringContaining(UNKNOWN_UUID),
        writeError: {
          kind: 'rejected',
          operationUuid: unknown.operationUuid,
          targetKey: planKey(UNKNOWN_UUID),
        },
      });

      const valid = requestBody([await setStatus(PLAN_A, 'done')]);
      const invalidBatch = { ...(valid.batch as object), operations: [] };
      for (const batch of [invalidBatch, null]) {
        expect(await getWriteError({ ...valid, batch })).toMatchObject({
          status: 422,
          error: expect.stringContaining('Invalid batch: '),
          writeError: { kind: 'validation', issues: [expect.any(Object)] },
        });
      }
    });

    /** Sends the operation after a valid one. `getWriteError()` checks that nothing changed. */
    async function expectRejected(
      operation: SyncOperationEnvelope,
      message: string
    ): Promise<void> {
      expect(
        await getWriteError(requestBody([await setStatus(PLAN_B, 'done'), operation]))
      ).toMatchObject({
        status: 422,
        error: expect.stringContaining(message),
        writeError: {
          kind: 'rejected',
          operationUuid: operation.operationUuid,
          targetKey: operation.targetKey,
        },
      });
    }

    test('a host cannot delete a project', async () => {
      await expectRejected(
        await deleteProjectOperation({ projectUuid: project.uuid }, LAPTOP),
        'on the server'
      );
    });

    test('an attach needs a stored file with the same size', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-api-artifacts-'));
      try {
        setArtifactsRootForTesting(db, root);
        const attach = await buildArtifactAttachOperation(
          {
            projectUuid: project.uuid,
            planUuid: PLAN_A,
            artifactUuid: ARTIFACT,
            filename: 'run-1/proof.PNG',
            mimeType: 'image/png',
            size: 3,
            sha256: 'abc',
          },
          LAPTOP
        );
        const storagePath = path.join(root, project.uuid, PLAN_A, `${ARTIFACT}.png`);
        await expectRejected(attach, 'does not have the file');
        await fs.mkdir(storagePath, { recursive: true });
        await expectRejected(attach, 'does not have the file');
        await fs.rmdir(storagePath);
        await fs.writeFile(storagePath, 'four');
        await expectRejected(attach, 'has 4 bytes on the server, and not 3 bytes');

        await fs.writeFile(storagePath, 'png');
        const request = requestBody([attach]);
        const response = await sendWrite(request);
        expect(planUuids(response)).toEqual([PLAN_A]);
        await expectCurrentPlans(response);
        expect(getArtifactByUuid(db, ARTIFACT)).toMatchObject({ planUuid: PLAN_A, storagePath });

        // A repeated request gets the recorded result, also when the file is not there now.
        await fs.rm(storagePath);
        expect((await sendWrite(request)).results).toEqual(response.results);
        await writePlanArtifactHardDelete(db, CONFIG, project.uuid, {
          planUuid: PLAN_A,
          artifactUuid: ARTIFACT,
        });
        expect((await sendWrite(request)).results).toEqual(response.results);
        expect(getArtifactByUuid(db, ARTIFACT)).toBeUndefined();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    test('a different API version and a revoked token save nothing', async () => {
      const request = requestBody([await setStatus(PLAN_A, 'done')]);
      const before = dump();
      const otherVersion = { ...request, apiVersion: PLAN_API_VERSION + 1 };
      expect((await post('plan-write', otherVersion)).status).toBe(400);
      revokeHost(db, 'laptop');
      expect((await post('plan-write', request)).status).toBe(403);
      expect(dump()).toEqual(before);
    });

    test('the apply options have the same effect as in a local write', async () => {
      const sourceCreatedAt = '2020-01-01T00:00:00.000Z';
      const sourceUpdatedAt = '2020-02-02T00:00:00.000Z';
      const writes = [
        requestBody([await newPlanOperation()], { sourceCreatedAt, sourceUpdatedAt }),
        requestBody([await setStatus(NEW_PLAN, 'done')], { skipUpdatedAt: true }),
        requestBody([await setStatus(NEW_PLAN, 'pending')], {
          sourceCreatedAt: null,
          sourceUpdatedAt: '2020-03-03T00:00:00.000Z',
        }),
      ];
      const localDb = openDatabase(':memory:');
      getOrCreateProject(localDb, REPOSITORY_ID, { origin: 'created', uuid: project.uuid });
      const times = (database: Database): unknown => {
        const row = getPlanByUuid(database, NEW_PLAN)!;
        return [row.created_at, row.updated_at];
      };
      const expectedUpdatedAt = [sourceUpdatedAt, sourceUpdatedAt, '2020-03-03T00:00:00.000Z'];
      for (const [index, request] of writes.entries()) {
        await sendWrite(request);
        applyBatch(localDb, request.batch as never, request.applyOptions);
        expect(times(db)).toEqual([sourceCreatedAt, expectedUpdatedAt[index]]);
        expect(times(localDb)).toEqual(times(db));
      }
      localDb.close(false);
    });

    test('a busy database gives status 503', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-write-'));
      const dbPath = path.join(tempDir, 'tim.db');
      const fileDb = openDatabase(dbPath);
      const otherDb = openDatabase(dbPath);
      try {
        fileDb.run('PRAGMA busy_timeout = 0');
        const fileProject = getOrCreateProject(fileDb, REPOSITORY_ID, { origin: 'created' });
        const fileToken = createRunnerHost(fileDb, { name: 'Laptop', hostId: 'laptop' }).token;
        const fileHub = new RunnerHub(fileDb, {
          serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
        });
        const request = requestBody([await newPlanOperation({ projectUuid: fileProject.uuid })]);
        const send = (): Promise<Response> =>
          handleRunnerApiRequest(
            new Request('http://server:8123/tim-runner/api/plan-write', {
              method: 'POST',
              headers: { Authorization: `Bearer ${fileToken}` },
              body: JSON.stringify(request),
            }),
            { db: fileDb, config: CONFIG, hub: fileHub }
          );

        otherDb.run('BEGIN IMMEDIATE');
        const busy = await send();
        otherDb.run('ROLLBACK');
        expect(busy.status).toBe(503);
        expect(await busy.json()).toEqual({
          ok: false,
          error: 'The database of the server is busy. Try again.',
        });
        expect(getPlanByUuid(fileDb, NEW_PLAN)).toBeNull();
        expect((await send()).status).toBe(200);
      } finally {
        fileDb.close(false);
        otherDb.close(false);
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('reserve-plan-ids', () => {
    function send(projectUuid: string, count: unknown): Promise<{ status: number; body: unknown }> {
      return post('reserve-plan-ids', { apiVersion: PLAN_API_VERSION, projectUuid, count });
    }

    async function reserve(count: number, projectUuid = project.uuid): Promise<number[]> {
      const { status, body } = await send(projectUuid, count);
      expect(status).toBe(200);
      const parsed = reservePlanIdsResponseSchema.parse(body);
      expect(parsed).toEqual(body as ReservePlanIdsResponse);
      return [parsed.startId, parsed.endId];
    }

    function dumpProjects(): unknown {
      return db.prepare('SELECT * FROM project ORDER BY id').all();
    }

    test('the ranges start after the highest plan ID and do not overlap', async () => {
      // A plan can have a higher ID than the counter.
      nonSyncedUpsertPlan(db, project.id, { uuid: OTHER_PLAN, planId: 40, title: 'High' });
      db.prepare('UPDATE project SET highest_plan_id = 5 WHERE id = ?').run(project.id);

      expect(await reserve(1)).toEqual([41, 41]);
      expect(await reserve(3)).toEqual([42, 44]);
      expect(await reserve(1)).toEqual([45, 45]);
      expect(getProjectByUuid(db, project.uuid)?.highest_plan_id).toBe(45);
    });

    test('promotes a discovered project and gives it a name', async () => {
      const discovered = getOrCreateProject(db, 'github.com__acme__tool', {
        origin: 'discovered',
      });
      expect(await reserve(2, discovered.uuid)).toEqual([1, 2]);
      expect(getProjectByUuid(db, discovered.uuid)).toMatchObject({
        id: discovered.id,
        origin: 'created',
        name: 'acme/tool',
        highest_plan_id: 2,
      });
    });

    test('refuses an unknown project and writes nothing', async () => {
      const before = dumpProjects();
      expect(await send(UNKNOWN_UUID, 1)).toEqual({
        status: 404,
        body: { ok: false, error: expect.stringContaining('`tim project create --server`') },
      });
      expect(dumpProjects()).toEqual(before);
    });

    test.each([0, -1, 1.5, 1001, '1'])('refuses the count %j', async (count) => {
      const before = dumpProjects();
      expect(await send(project.uuid, count)).toEqual({
        status: 400,
        body: { ok: false, error: expect.stringContaining('Invalid request: count: ') },
      });
      expect(dumpProjects()).toEqual(before);
    });
  });

  describe.each(['plan-manifest', 'plan-snapshots', 'reserve-plan-ids'])(
    'request checks of %s',
    (action) => {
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
            : action === 'plan-snapshots'
              ? { projectUuid: project.uuid, planUuids: [PLAN_A] }
              : { projectUuid: project.uuid, count: 1 }),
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
    }
  );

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
