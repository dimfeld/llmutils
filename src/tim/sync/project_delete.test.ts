import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import {
  createManagedMachine,
  enqueueManagedLaunch,
  getManagedLaunch,
  getManagedMachine,
} from '../db/managed_machine.js';
import { addPermission } from '../db/permission.js';
import { upsertPlanInTransaction } from '../db/plan.js';
import { getOrCreateProject, type Project } from '../db/project.js';
import { setProjectSetting } from '../db/project_settings.js';
import { linkPlanToPr, upsertPrStatus } from '../db/pr_status.js';
import { createReview } from '../db/review.js';
import { createScheduledTask } from '../db/scheduled_task.js';
import { recordWorkspace } from '../db/workspace.js';
import {
  deleteProjectStateInTransaction,
  formatProjectDeleteSummary,
  getProjectDeleteSummary,
  PROJECT_DELETE_FILES_KEPT_NOTE,
} from './project_delete.js';

describe('project delete summary', () => {
  let db: Database;
  let project: Project;
  let other: Project;

  beforeEach(() => {
    db = openDatabase(':memory:');
    project = getOrCreateProject(db, 'github.com__example__repo', {
      origin: 'created',
      projectAgent: null,
      name: 'Repo',
    });
    other = getOrCreateProject(db, 'github.com__example__other', {
      origin: 'created',
      projectAgent: null,
    });
  });

  afterEach(() => {
    db.close(false);
  });

  function addPrStatus(prNumber: number): number {
    return upsertPrStatus(db, {
      prUrl: `https://github.com/example/repo/pull/${prNumber}`,
      owner: 'example',
      repo: 'repo',
      prNumber,
      state: 'open',
      draft: false,
      lastFetchedAt: new Date().toISOString(),
    }).status.id;
  }

  function seedProject(): { shared: number; reviewShared: number; own: number } {
    const planUuid = crypto.randomUUID();
    upsertPlanInTransaction(db, project.id, {
      uuid: planUuid,
      planId: 1,
      title: 'Plan one',
      tasks: [
        { title: 'Task A', description: 'a' },
        { title: 'Task B', description: 'b' },
      ],
    });
    upsertPlanInTransaction(db, project.id, {
      uuid: crypto.randomUUID(),
      planId: 2,
      title: 'Plan two',
    });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: '/tmp/repo',
      workspaceType: 'primary',
    });
    recordWorkspace(db, { projectId: project.id, workspacePath: '/tmp/repo-2' });
    addPermission(db, project.id, 'allow', 'Bash(ls:*)');
    setProjectSetting(db, project.id, 'color', '#123456');
    setProjectSetting(db, project.id, 'featured', true);
    createScheduledTask(db, project.id, {
      name: 'Daily check',
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
      outputSchema: { type: 'object' },
      proposalTypes: ['chat'],
      notifyWhenEmpty: false,
      resultCommand: null,
      resultCommandMode: 'manual',
      executor: 'claude-code',
      model: null,
      enabled: true,
      nextRunAt: null,
    });

    // `own` is only used by this project. `shared` is also linked to a plan of the other project.
    // `reviewShared` is also used by a review of the other project.
    const own = addPrStatus(1);
    const shared = addPrStatus(2);
    const reviewShared = addPrStatus(3);
    linkPlanToPr(db, planUuid, own);
    linkPlanToPr(db, planUuid, shared);
    linkPlanToPr(db, planUuid, reviewShared);
    const otherPlanUuid = crypto.randomUUID();
    upsertPlanInTransaction(db, other.id, { uuid: otherPlanUuid, planId: 1, title: 'Other' });
    linkPlanToPr(db, otherPlanUuid, shared);
    createReview(db, {
      projectId: other.id,
      prStatusId: reviewShared,
      prUrl: 'https://github.com/example/repo/pull/3',
    });
    createReview(db, {
      projectId: project.id,
      prStatusId: own,
      prUrl: 'https://github.com/example/repo/pull/1',
    });
    return { shared, reviewShared, own };
  }

  test('counts the records of a project', () => {
    seedProject();

    expect(getProjectDeleteSummary(db, project)).toEqual({
      project,
      plans: 2,
      tasks: 2,
      workspaces: 2,
      permissions: 1,
      reviews: 1,
      prStatuses: 1,
      settings: 2,
      scheduledTasks: 1,
      jobs: 0,
      inboxItems: 0,
      proofRuns: 0,
      correctionRuns: 0,
      otherRecords: 0,
      filesKept: true,
    });
  });

  test('managed machine records are not counted, and stay after the delete', () => {
    const machine = createManagedMachine(db, {
      provider: 'sprites',
      resourceName: 'tim-1',
      ownerId: 'server',
      projectId: project.id,
    });
    enqueueManagedLaunch(db, {
      requestId: 'request-1',
      provider: 'sprites',
      projectId: project.id,
      target: { kind: 'project_chat' },
      request: {},
    });

    const summary = deleteProjectStateInTransaction(db, project);

    expect(summary.otherRecords).toBe(0);
    expect(getManagedMachine(db, machine.id)?.project_id).toBeNull();
    expect(getManagedLaunch(db, 'request-1')?.project_id).toBeNull();
  });

  test('the PR status count matches what the delete removes', () => {
    const { shared, reviewShared, own } = seedProject();
    const summary = getProjectDeleteSummary(db, project);

    const result = db.transaction(() => deleteProjectStateInTransaction(db, project))();
    expect(result.prStatuses).toBe(summary.prStatuses);

    const remaining = (
      db.prepare('SELECT id FROM pr_status ORDER BY id').all() as Array<{
        id: number;
      }>
    ).map((row) => row.id);
    expect(remaining).toEqual([shared, reviewShared].sort((a, b) => a - b));
    expect(remaining).not.toContain(own);
  });

  test('a project with no records has zero counts', () => {
    const summary = getProjectDeleteSummary(db, other);
    expect(summary).toMatchObject({
      plans: 0,
      tasks: 0,
      workspaces: 0,
      permissions: 0,
      reviews: 0,
      prStatuses: 0,
      settings: 0,
      scheduledTasks: 0,
      otherRecords: 0,
      filesKept: true,
    });
  });

  test('the formatted summary names the project, lists counts, and says files are kept', () => {
    seedProject();
    const lines = formatProjectDeleteSummary(getProjectDeleteSummary(db, project));

    expect(lines[0]).toBe(`Project ${project.id}: Repo (github.com__example__repo)`);
    expect(lines).toContain('  Plans: 2');
    expect(lines).toContain('  Scheduled tasks: 1');
    expect(lines).toContain('  Project settings: 2');
    expect(lines.at(-1)).toBe(PROJECT_DELETE_FILES_KEPT_NOTE);
    expect(PROJECT_DELETE_FILES_KEPT_NOTE).toContain('not removed');
  });
});
