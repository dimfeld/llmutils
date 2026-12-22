import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repoRoot: '',
  runUpdateDocs: vi.fn(),
  runUpdateLessons: vi.fn(),
}));

vi.mock('../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
}));
vi.mock('../plan_repo_root.js', () => ({ resolveRepoRoot: vi.fn(async () => mocks.repoRoot) }));
vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(async () => ({ updateDocs: { mode: 'manual', applyLessons: true } })),
}));
vi.mock('./update-docs.js', () => ({ runUpdateDocs: mocks.runUpdateDocs }));
vi.mock('./update-lessons.js', () => ({ runUpdateLessons: mocks.runUpdateLessons }));

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { getDatabase } from '../db/database.js';
import { PlanRunFixture, replaceInFile } from '../plan_run_test_helpers.js';
import { handleFinishCommand } from './finish.js';

const PLAN_ID = 9;

describe('plan save of tim update-docs', () => {
  let fixture: PlanRunFixture;
  let server: PlanServerFixture | undefined;
  let planUuid: string;
  let planFile: string;

  beforeEach(async () => {
    mocks.runUpdateDocs.mockReset();
    mocks.runUpdateLessons.mockReset().mockResolvedValue(true);
    fixture = await PlanRunFixture.create();
    mocks.repoRoot = fixture.repoRoot;
    planFile = path.join(fixture.repoRoot, '.tim', 'plans', `${PLAN_ID}.plan.md`);
    await fixture.createPlan({
      id: PLAN_ID,
      title: 'Finished plan',
      goal: 'goal',
      status: 'needs_review',
    });
    planUuid = (await fixture.readPlan(PLAN_ID)).uuid!;
  });

  afterEach(async () => {
    server?.close();
    server = undefined;
    await fixture.destroy();
  });

  function finish(): Promise<void> {
    return handleFinishCommand(
      PLAN_ID,
      { nonInteractive: true, terminalInput: false },
      { parent: { opts: () => ({}) } }
    );
  }

  test('keeps a change that was made elsewhere, and the edits of the plan file', async () => {
    mocks.runUpdateDocs.mockImplementation(async () => {
      await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
      await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
        plan.details = plan.details?.replace('First paragraph', 'First paragraph (user)');
      });
    });

    await finish();

    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.details).toContain('First paragraph (user)');
    expect(plan.details).toContain('Third paragraph (agent)');
    expect(plan.docsUpdatedAt).toBeTruthy();
    expect(plan.lessonsAppliedAt).toBeTruthy();
    expect(await Bun.file(planFile).text()).toContain('First paragraph (user)');
  });

  test('a failed docs step does not set its timestamp', async () => {
    mocks.runUpdateDocs.mockRejectedValue(new Error('docs failed'));
    await expect(finish()).rejects.toThrow('documentation update failed');
    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.docsUpdatedAt).toBeFalsy();
    expect(plan.lessonsAppliedAt).toBeTruthy();
  });

  test('on a remote host, keeps a change of the server', async () => {
    server = new PlanServerFixture();
    await server.adoptLocalData(getDatabase());
    mocks.runUpdateDocs.mockImplementation(() =>
      server!.replaceInDetails(planUuid, 'First paragraph', 'First paragraph (user)')
    );

    await finish();

    const plan = server.readPlan(planUuid);
    expect(plan.details).toContain('First paragraph (user)');
    expect(plan.docs_updated_at).toBeTruthy();
    expect(plan.lessons_applied_at).toBeTruthy();
    expect(await Bun.file(planFile).text()).toContain('First paragraph (user)');
  });
});
