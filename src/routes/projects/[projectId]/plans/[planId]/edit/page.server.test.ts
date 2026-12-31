import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';

const testContext = vi.hoisted(() => ({
  db: null as Database | null,
}));

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => {
    if (!testContext.db) {
      throw new Error('Test database was not initialized');
    }
    return { db: testContext.db };
  },
}));

import { load } from './+page.server.js';

describe('projects/[projectId]/plans/[planId]/edit/+page.server', () => {
  let db: Database;
  let projectId: number;
  let otherProjectId: number;
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'tim-edit-plan-route-'));
    const configDir = join(projectRoot, '.tim', 'config');
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'tim.yml'), 'tags:\n  allowed: [Web, backend, WEB]\n');
    db = openDatabase(':memory:');
    testContext.db = db;
    projectId = getOrCreateProject(db, 'edit-route-repo', {
      origin: 'created',
      remoteUrl: 'https://example.com/edit-route-repo.git',
      lastGitRoot: projectRoot,
    }).id;
    otherProjectId = getOrCreateProject(db, 'edit-route-other-repo', {
      origin: 'created',
      remoteUrl: 'https://example.com/edit-route-other-repo.git',
      lastGitRoot: '/tmp/edit-route-other-repo',
    }).id;
  });

  afterEach(async () => {
    testContext.db = null;
    db.close(false);
    await rm(projectRoot, { recursive: true, force: true });
  });

  test('loads existing plan metadata through the real detail query path', async () => {
    seedRelatedPlans(db, projectId);
    createRunnerHost(db, { hostId: 'edit-laptop', name: 'Edit laptop' });
    setProjectHostLocation(db, {
      projectId,
      hostId: 'edit-laptop',
      path: '/Users/me/repo',
      state: 'ready',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'target-plan-uuid',
      planId: 42,
      title: 'Edit target',
      goal: 'Current goal',
      note: 'Current note',
      details: 'Current details',
      priority: 'high',
      status: 'in_progress',
      simple: true,
      parentUuid: 'parent-uuid',
      basePlanUuid: 'base-uuid',
      dependencyUuids: ['dependency-uuid'],
      tags: ['backend', 'web'],
      hostId: 'edit-laptop',
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });

    await expect(
      load({
        params: { projectId: String(projectId), planId: 'target-plan-uuid' },
      } as never)
    ).resolves.toEqual({
      planUuid: 'target-plan-uuid',
      planId: 42,
      title: 'Edit target',
      routeProjectId: String(projectId),
      actualProjectId: projectId,
      allowedTags: ['backend', 'web'],
      cancelHref: `/projects/${projectId}/plans/target-plan-uuid`,
      initialValue: {
        title: 'Edit target',
        goal: 'Current goal',
        note: 'Current note',
        details: 'Current details',
        priority: 'high',
        status: 'in_progress',
        hostId: 'edit-laptop',
        simple: true,
        tags: ['backend', 'web'],
        parent: expect.objectContaining({
          uuid: 'parent-uuid',
          projectId,
          planId: 10,
          title: 'Parent plan',
          status: 'pending',
        }),
        basePlan: expect.objectContaining({
          uuid: 'base-uuid',
          projectId,
          planId: 11,
          title: 'Base plan',
          status: 'pending',
        }),
        dependencies: [
          expect.objectContaining({
            uuid: 'dependency-uuid',
            projectId,
            planId: 12,
            title: 'Dependency plan',
            status: 'done',
          }),
        ],
      },
      hostChoices: [
        {
          hostId: 'edit-laptop',
          name: 'Edit laptop',
          kind: 'runner',
          selectable: true,
          reason: 'Never connected',
        },
      ],
    });
  });

  test('does not duplicate dependencies for a child of an unfinished effective-base epic', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'epic-parent-uuid',
      planId: 40,
      title: 'Epic parent',
      status: 'in_progress',
      priority: 'high',
      epic: true,
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'dependency-uuid',
      planId: 41,
      title: 'Dependency plan',
      status: 'done',
      priority: 'medium',
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'target-plan-uuid',
      planId: 42,
      title: 'Epic child',
      status: 'pending',
      priority: 'medium',
      parentUuid: 'epic-parent-uuid',
      dependencyUuids: ['dependency-uuid'],
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });

    const result = await load({
      params: { projectId: String(projectId), planId: 'target-plan-uuid' },
    } as never);

    expect(result.initialValue.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'dependency-uuid',
        projectId,
        planId: 41,
        title: 'Dependency plan',
        status: 'done',
      }),
    ]);
  });

  test('redirects numeric plan ids to the canonical edit route', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'target-plan-uuid',
      planId: 42,
      title: 'Edit target',
      status: 'pending',
      priority: 'medium',
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });

    await expect(
      load({
        params: { projectId: String(projectId), planId: '42' },
      } as never)
    ).rejects.toMatchObject({
      status: 302,
      location: `/projects/${projectId}/plans/target-plan-uuid/edit`,
    });
  });

  test('returns a not-found error when the plan cannot be resolved', async () => {
    await expect(
      load({
        params: { projectId: String(projectId), planId: 'missing-plan' },
      } as never)
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Plan not found' },
    });
  });

  test('keeps all-project navigation while exposing the actual project for writes and pickers', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'target-plan-uuid',
      planId: 42,
      title: 'Edit target',
      status: 'pending',
      priority: 'medium',
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });
    nonSyncedUpsertPlan(db, otherProjectId, {
      uuid: 'other-plan-uuid',
      planId: 42,
      title: 'Other project same number',
      status: 'pending',
      priority: 'medium',
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });

    await expect(
      load({
        params: { projectId: 'all', planId: 'target-plan-uuid' },
      } as never)
    ).resolves.toMatchObject({
      planUuid: 'target-plan-uuid',
      routeProjectId: 'all',
      actualProjectId: projectId,
      allowedTags: ['backend', 'web'],
      cancelHref: '/projects/all/plans/target-plan-uuid',
    });
  });

  test('preserves dangling relationship UUIDs in initial form values', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'target-plan-uuid',
      planId: 42,
      title: 'Edit target',
      status: 'pending',
      priority: 'medium',
      parentUuid: 'dangling-parent-uuid',
      basePlanUuid: 'dangling-base-uuid',
      dependencyUuids: ['dangling-dependency-uuid'],
      sourceCreatedAt: timestamp(),
      sourceUpdatedAt: timestamp(),
    });

    await expect(
      load({
        params: { projectId: 'all', planId: 'target-plan-uuid' },
      } as never)
    ).resolves.toMatchObject({
      initialValue: {
        parent: {
          uuid: 'dangling-parent-uuid',
          projectId,
          planId: null,
          title: null,
          status: null,
          priority: null,
        },
        basePlan: {
          uuid: 'dangling-base-uuid',
          projectId,
          planId: null,
          title: null,
          status: null,
          priority: null,
        },
        dependencies: [
          {
            uuid: 'dangling-dependency-uuid',
            projectId,
            planId: null,
            title: null,
            status: null,
            priority: null,
          },
        ],
      },
    });
  });
});

function seedRelatedPlans(db: Database, projectId: number): void {
  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'parent-uuid',
    planId: 10,
    title: 'Parent plan',
    status: 'pending',
    priority: 'medium',
    sourceCreatedAt: timestamp(),
    sourceUpdatedAt: timestamp(),
  });
  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'base-uuid',
    planId: 11,
    title: 'Base plan',
    status: 'pending',
    priority: 'medium',
    sourceCreatedAt: timestamp(),
    sourceUpdatedAt: timestamp(),
  });
  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'dependency-uuid',
    planId: 12,
    title: 'Dependency plan',
    status: 'done',
    priority: 'low',
    sourceCreatedAt: timestamp(),
    sourceUpdatedAt: timestamp(),
  });
}

function timestamp(): string {
  return new Date('2026-01-01T00:00:00.000Z').toISOString();
}
