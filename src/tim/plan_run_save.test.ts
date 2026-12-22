import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getDefaultConfig } from './configSchema.js';
import { getMaterializedPlanPath, materializePlan } from './plan_materialize.js';
import { savePlanFileAfterRun, setPlanFieldAfterRun } from './plan_run_save.js';
import { PLAN_DETAILS, PlanRunFixture, replaceInFile } from './plan_run_test_helpers.js';
import { SyncWriteConflictError } from './sync/errors.js';
import { wipeMaterializedPlans } from './workspace/workspace_roundtrip.js';

describe('savePlanFileAfterRun', () => {
  const config = getDefaultConfig();
  let fixture: PlanRunFixture;
  let planFile: string;

  beforeEach(async () => {
    fixture = await PlanRunFixture.create();
    await fixture.createPlan({ id: 6, title: 'Save test', goal: 'goal', status: 'in_progress' });
    planFile = await materializePlan(6, fixture.workspaceDir);
  });

  afterEach(async () => {
    await fixture.destroy();
  });

  test('merges the edits of the file with changes in the database', async () => {
    await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
    await fixture.changePlanElsewhere(6, (plan) => {
      plan.details = plan.details?.replace('First paragraph', 'First paragraph (user)');
      plan.note = 'User note';
      plan.priority = 'urgent';
      plan.status = 'deferred';
    });

    const saved = await savePlanFileAfterRun(6, fixture.workspaceDir, { config });

    expect(saved).toMatchObject({ note: 'User note', priority: 'urgent', status: 'deferred' });
    expect(saved.details).toBe(
      PLAN_DETAILS.replace('First paragraph', 'First paragraph (user)').replace(
        'Third paragraph',
        'Third paragraph (agent)'
      )
    );
    expect(await fixture.readPlan(6)).toEqual(saved);
    expect(await fixture.listUnsavedCopies()).toEqual([]);
  });

  test('a conflict changes nothing in the database and keeps copies of the files', async () => {
    await replaceInFile(planFile, 'Second paragraph', 'Agent paragraph');
    const edited = await fs.readFile(planFile, 'utf8');
    await fixture.changePlanElsewhere(6, (plan) => {
      plan.details = plan.details?.replace('Second paragraph', 'User paragraph');
    });
    const before = await fixture.readPlan(6);

    const error = await savePlanFileAfterRun(6, fixture.workspaceDir, { config }).then(
      () => undefined,
      (err: Error) => err
    );
    expect(await fs.readFile(planFile, 'utf8')).toBe(edited);
    await wipeMaterializedPlans(fixture.workspaceDir);

    const copies = await fixture.listUnsavedCopies();
    expect(copies).toHaveLength(1);
    const copy = path.join(copies[0], '6.plan.md');
    const beforeCopy = path.join(copies[0], '6.before-edits.plan.md');
    expect(await fs.readFile(copy, 'utf8')).toBe(edited);
    expect(await fs.readFile(beforeCopy, 'utf8')).toContain(PLAN_DETAILS);

    expect(error?.cause).toBeInstanceOf(SyncWriteConflictError);
    expect(error?.message).toContain('The details of plan 6 changed in the same place');
    expect(error?.message).toContain(copy);
    expect(error?.message).toContain(beforeCopy);
    expect(error?.message).toContain('tim materialize 6');
    expect(error?.message).toContain('tim sync 6');
    expect(error?.message).not.toContain(planFile);
    expect(await fixture.readPlan(6)).toEqual(before);
  });

  test('an invalid plan file gives an error and is copied', async () => {
    await replaceInFile(planFile, 'status: in_progress', 'status: not-a-status');
    const edited = await fs.readFile(planFile, 'utf8');

    await expect(savePlanFileAfterRun(6, fixture.workspaceDir, { config })).rejects.toThrow(
      'were not saved'
    );

    const [copyDir] = await fixture.listUnsavedCopies();
    expect(await fs.readFile(path.join(copyDir, '6.plan.md'), 'utf8')).toBe(edited);
    expect((await fixture.readPlan(6)).status).toBe('in_progress');
  });

  test('a missing plan file gives an error without a copy', async () => {
    await fs.rm(planFile);

    await expect(savePlanFileAfterRun(6, fixture.workspaceDir, { config })).rejects.toThrow(
      `Materialized plan file not found: ${getMaterializedPlanPath(fixture.workspaceDir, 6)}`
    );
  });

  test('setPlanFieldAfterRun writes only its field and does not change the file', async () => {
    const before = await fixture.readPlan(6);
    const fileBefore = await fs.readFile(planFile, 'utf8');

    await setPlanFieldAfterRun(before.uuid!, 'status', 'needs_attention', config);

    const after = await fixture.readPlan(6);
    expect(after).toEqual({
      ...before,
      status: 'needs_attention',
      updatedAt: after.updatedAt,
      revision: after.revision,
    });
    expect(await fs.readFile(planFile, 'utf8')).toBe(fileBefore);
  });
});
