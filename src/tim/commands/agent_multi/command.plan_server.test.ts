import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { MultiAgentRunner } from './orchestrator.js';

type RunnerOptions = ConstructorParameters<typeof MultiAgentRunner>[0];

const mocks = vi.hoisted(() => ({
  repoRoot: '',
  run: vi.fn<(options: RunnerOptions) => Promise<void>>(),
}));

vi.mock('../../../common/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../common/git.js')>();
  return {
    ...actual,
    getGitRoot: vi.fn(async (cwd?: string) => (cwd ? actual.getGitRoot(cwd) : mocks.repoRoot)),
  };
});
vi.mock('../../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
}));
vi.mock('./orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orchestrator.js')>()),
  MultiAgentRunner: class {
    constructor(private readonly options: RunnerOptions) {}

    async run(): Promise<{ success: boolean; states: Map<string, never> }> {
      await mocks.run(this.options);
      return { success: true, states: new Map() };
    }
  },
}));

import { PlanServerFixture } from '../../../lib/test-utils/plan_server_fixture.js';
import { getDatabase } from '../../db/database.js';
import { PlanRunFixture } from '../../plan_run_test_helpers.js';
import { handleAgentMultiCommand } from './command.js';

let fixture: PlanRunFixture;
let server: PlanServerFixture;

beforeEach(async () => {
  fixture = await PlanRunFixture.create();
  mocks.repoRoot = fixture.repoRoot;
  server = new PlanServerFixture();
});

afterEach(async () => {
  server.close();
  await fixture.destroy();
});

test('on a remote host, the runner reads the current plan status of the server', async () => {
  await fixture.createPlan({
    id: 3,
    title: 'Child',
    goal: 'goal',
    status: 'pending',
    planGeneratedAt: new Date().toISOString(),
  });
  const planUuid = (await fixture.readPlan(3)).uuid!;
  await server.adoptLocalData(getDatabase());
  mocks.run.mockImplementation(async ({ readPlan }) => {
    await server.setField(planUuid, 'status', 'needs_review');
    expect(await readPlan(planUuid)).toMatchObject({ status: 'needs_review' });
  });

  await handleAgentMultiCommand([3], { maxParallel: 1, nonInteractive: true }, {});

  expect(mocks.run).toHaveBeenCalledTimes(1);
});
