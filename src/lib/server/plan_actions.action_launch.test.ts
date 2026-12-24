// The command that `executeLaunch()` starts for each plan and PR action.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { $ } from 'bun';
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$tim/launch/spawn_process.js', () => ({
  spawnDetachedTimProcess: vi.fn(async () => ({ success: true })),
}));

import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { getRepositoryIdentity } from '$tim/assignments/workspace_identifier.js';
import { openDatabase } from '$tim/db/database.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import type { PlanAction, PrAction } from '$tim/launch/action_spec.js';
import { buildPlanChatPrompt, buildPrChatPrompt } from '$tim/launch/chat_prompts.js';
import { executeLaunch } from '$tim/launch/launch_request.js';
import { spawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { attachPlanServer } from '$tim/plan_server/mode.js';
import { refreshPlanData } from '$tim/plan_server/refresh.js';

const PR_URL = 'https://github.com/acme/app/pull/7';
const PLAN = { planId: 12, planUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const CHILD = { planId: 13, planUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
const REQUEST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

let checkout: string;
let repositoryId: string;

beforeAll(async () => {
  checkout = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-action-launch-')));
  await $`git init -q`.cwd(checkout);
  await $`git remote add origin https://github.com/acme/app.git`.cwd(checkout);
  const db = openDatabase(':memory:');
  repositoryId = (await getRepositoryIdentity({ cwd: checkout, db })).repositoryId;
  db.close(false);
});

afterAll(async () => {
  await fs.rm(checkout, { recursive: true, force: true });
});

function addPlans(db: Database): void {
  const project = getOrCreateProject(db, repositoryId, { origin: 'created', name: 'App' });
  for (const { planId, planUuid } of [PLAN, CHILD]) {
    nonSyncedUpsertPlan(db, project.id, { uuid: planUuid, planId, title: `Plan ${planId}` });
  }
}

function planSpec(action: PlanAction, overrides: object = {}): object {
  return {
    kind: 'plan-action',
    requestId: REQUEST_ID,
    repositoryId,
    target: { path: checkout, projectKind: 'repository' },
    ...PLAN,
    action,
    ...overrides,
  };
}

function prSpec(action: PrAction, overrides: object = {}): object {
  return {
    kind: 'pr-action',
    requestId: REQUEST_ID,
    repositoryId,
    target: { path: checkout, projectKind: 'repository' },
    prUrl: PR_URL,
    prNumber: 7,
    action,
    ...overrides,
  };
}

const spawn = vi.mocked(spawnDetachedTimProcess);

function lastSpawn(): Parameters<typeof spawnDetachedTimProcess>[0] {
  return spawn.mock.calls.at(-1)![0];
}

describe('action launches', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    addPlans(db);
    spawn.mockClear();
  });

  afterEach(() => {
    db.close(false);
  });

  const inWorkspace = ['--auto-workspace', '--no-terminal-input'];

  async function expectProcess(
    spec: object,
    expected: { args: string[]; planId: number | null; env?: Record<string, string> }
  ): Promise<void> {
    expect(await executeLaunch(spec, db, { spawn })).toEqual({ success: true, cwd: checkout });
    const actual = lastSpawn();
    expect(actual.args).toEqual(expected.args);
    expect(actual.cwd).toBe(checkout);
    expect(actual.planId).toBe(expected.planId);
    expect(actual.envOverrides).toEqual({
      ...expected.env,
      TIM_PROJECT_REPOSITORY_ID: repositoryId,
      TIM_LAUNCH_REQUEST_ID: REQUEST_ID,
    });
  }

  const hidePlan = { TIM_HIDE_PLAN_DETAILS: '1' };

  const planCases: Array<[PlanAction, string[], Record<string, string>?]> = [
    [{ type: 'generate' }, ['generate', '12', ...inWorkspace]],
    [{ type: 'agent' }, ['agent', '12', ...inWorkspace]],
    [
      { type: 'agent-multi', children: [CHILD] },
      ['agent-multi', '13', '--epic', '12', '--no-terminal-input', '--non-interactive'],
    ],
    [
      {
        type: 'chat',
        executor: 'claude',
        model: 'opus',
        initialPrompt: 'Why?',
        title: 'Question',
        returnTo: '/back',
      },
      [
        'chat',
        buildPlanChatPrompt(12, 'Why?'),
        '--plan',
        '12',
        '--executor',
        'claude',
        '--auto-workspace',
        '--model',
        'opus',
        '--title',
        'Question',
        '--no-terminal-input',
      ],
      { TIM_SESSION_RETURN_TO: '/back' },
    ],
    // `tim review` has no `--no-terminal-input` option.
    [{ type: 'review' }, ['review', '12', '--auto-workspace', '--save-issues', '--no-autofix']],
    [{ type: 'autoreview' }, ['autoreview', '12', '--no-terminal-input']],
    [
      { type: 'review-guide', guideOnly: true },
      ['review-guide', 'generate', '12', '--auto-workspace', '--guide-only'],
    ],
    [{ type: 'proof' }, ['proof', '12', ...inWorkspace]],
    [{ type: 'proof-fix' }, ['proof', '12', '--fix', '--only-failed', ...inWorkspace]],
    [
      { type: 'draft-preparation-proof' },
      ['proof', '12', '--fix', '--max-fix-rounds', '1', ...inWorkspace],
    ],
    [{ type: 'shell' }, ['shell', '12', '--auto-workspace', '--non-interactive'], hidePlan],
    [{ type: 'rebase' }, ['rebase', '12', ...inWorkspace]],
    [{ type: 'merge' }, ['merge', '12', ...inWorkspace]],
    [{ type: 'update-docs' }, ['update-docs', '12', ...inWorkspace]],
    [{ type: 'pr-create' }, ['pr', 'create', '12', ...inWorkspace]],
    [{ type: 'pr-split' }, ['pr', 'split', '12', ...inWorkspace]],
    [{ type: 'upload-artifacts' }, ['pr', 'upload-artifacts', '12', ...inWorkspace]],
    [
      { type: 'pr-fix', unattended: true, stack: true, executor: 'codex-cli', model: 'm' },
      [
        'pr',
        'fix',
        '12',
        '--unattended',
        '--stack',
        '--executor',
        'codex-cli',
        '--model',
        'm',
        ...inWorkspace,
      ],
    ],
    [{ type: 'ci-fix' }, ['pr', 'fix-ci', '12', ...inWorkspace]],
  ];

  test.each(planCases)('plan action %j', async (action, args, env) => {
    await expectProcess(planSpec(action), { args, planId: 12, env });
  });

  const linkedPr = { TIM_LINKED_PR_URL: PR_URL };

  const prCases: Array<[PrAction, string[], Record<string, string>, number?]> = [
    [
      {
        type: 'chat',
        executor: 'codex',
        initialPrompt: 'Why?',
        headBranch: 'feature',
        prTitle: 'A title',
        issueUrls: ['https://linear.app/acme/issue/A-1'],
        returnTo: '/back',
      },
      [
        'chat',
        buildPrChatPrompt(PR_URL, 'Why?', ['https://linear.app/acme/issue/A-1']),
        '--executor',
        'codex',
        '--auto-workspace',
        '--branch',
        'feature',
        '--pr-number',
        '7',
        '--no-terminal-input',
      ],
      {
        ...hidePlan,
        ...linkedPr,
        TIM_LINKED_PR_NUMBER: '7',
        TIM_LINKED_PR_TITLE: 'A title',
        TIM_SESSION_RETURN_TO: '/back',
      },
    ],
    [
      { type: 'pr-fix', unattended: false },
      ['pr', 'fix', '--pr', PR_URL, ...inWorkspace],
      linkedPr,
    ],
    [{ type: 'ci-fix' }, ['pr', 'fix-ci', '--pr', PR_URL, ...inWorkspace], linkedPr],
    [{ type: 'decide' }, ['pr', 'decide', PR_URL, ...inWorkspace], linkedPr],
    [{ type: 'rebase' }, ['pr', 'rebase', '--pr', PR_URL, ...inWorkspace], linkedPr],
    [
      { type: 'shell' },
      ['shell', '--pr', PR_URL, '--auto-workspace', '--non-interactive'],
      { ...hidePlan, ...linkedPr },
    ],
    [
      { type: 'autoreview' },
      ['autoreview', '--pr', PR_URL, '--no-terminal-input'],
      { ...hidePlan, ...linkedPr },
    ],
    [
      { type: 'review-guide', guideOnly: true },
      ['pr', 'review-guide', '7', '--auto-workspace', '--guide-only'],
      linkedPr,
      7,
    ],
  ];

  test.each(prCases)('PR action %j', async (action, args, env, planId = null) => {
    await expectProcess(prSpec(action), { args, env, planId });
  });

  test('a trusted target is not checked, and gets the database IDs of the decide items', async () => {
    const target = { path: path.join(checkout, 'missing'), projectKind: 'repository' };
    const result = await executeLaunch(
      prSpec(
        { type: 'decide', message: 'yes' },
        { target, repositoryId: 'github.com__acme__other' }
      ),
      db,
      { spawn, trustedTarget: true, decideItemIds: [4, 5] }
    );
    expect(result).toEqual({ success: true, cwd: target.path });
    expect(lastSpawn().args).toContain('--item-ids=4,5');
  });

  test('decide names the items with values that are the same on each machine', async () => {
    const items = [{ prNumber: 7, sourceKey: 'thread:abc', itemNumber: 1 }];
    await executeLaunch(prSpec({ type: 'decide', message: '-1. yes', items }), db, { spawn });
    expect(lastSpawn().args).toEqual([
      'pr',
      'decide',
      PR_URL,
      '--message=-1. yes',
      `--item-refs=${JSON.stringify(items)}`,
      '--auto-workspace',
      '--no-terminal-input',
    ]);
  });

  test.each([
    ['an unknown action', planSpec({ type: 'destroy' } as never)],
    ['a PR action for a plan', planSpec({ type: 'decide' } as never)],
    ['a plan action for a PR', prSpec({ type: 'generate' } as never)],
    ['an option of another action', planSpec({ type: 'agent', guideOnly: true } as never)],
    ['argv in the spec', planSpec({ type: 'agent' }, { args: ['rm'] })],
    ['environment values', prSpec({ type: 'shell' }, { env: { A: 'b' } })],
    ['no children', planSpec({ type: 'agent-multi', children: [] })],
    [
      'a relative path',
      planSpec({ type: 'agent' }, { target: { path: 'app', projectKind: 'repository' } }),
    ],
    ['a PR URL that is not canonical', prSpec({ type: 'shell' }, { prUrl: `${PR_URL}/files` })],
  ])('rejects %s', async (_name, spec) => {
    expect(await executeLaunch(spec, db, { spawn })).toMatchObject({
      success: false,
      error: expect.stringContaining('Invalid launch request'),
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  async function expectRefusal(spec: object, message: string): Promise<void> {
    expect(await executeLaunch(spec, db, { spawn })).toMatchObject({
      success: false,
      error: expect.stringContaining(message),
    });
    expect(spawn).not.toHaveBeenCalled();
  }

  test('refuses a missing directory', async () => {
    const target = { path: path.join(checkout, 'missing'), projectKind: 'repository' };
    await expectRefusal(planSpec({ type: 'agent' }, { target }), 'The directory does not exist');
  });

  test('refuses the checkout of a different project', async () => {
    await expectRefusal(
      planSpec({ type: 'agent' }, { repositoryId: 'github.com__acme__other' }),
      'is not a checkout of project github.com__acme__other'
    );
    await expectRefusal(
      prSpec({ type: 'shell' }, { repositoryId: 'local__abc' }),
      'is not a checkout of project local__abc'
    );
  });

  test('refuses a plan number and UUID that do not agree', async () => {
    await expectRefusal(planSpec({ type: 'agent' }, { planId: 13 }), 'has the number 12');
    await expectRefusal(
      planSpec({ type: 'agent' }, { planUuid: REQUEST_ID }),
      'is a different plan'
    );
    await expectRefusal(
      planSpec({ type: 'agent-multi', children: [{ ...CHILD, planId: 99 }] }),
      'has the number 13'
    );
    await expectRefusal(
      planSpec({ type: 'agent' }, { planId: 50, planUuid: REQUEST_ID }),
      'does not exist on this host'
    );
  });

  test('a remote host refreshes an old copy, and accepts a plan that it does not have', async () => {
    const server = new RunnerTestServer(db);
    const hostDb = openDatabase(':memory:');
    try {
      attachPlanServer(hostDb, server.createPlanClient('laptop'));
      expect(await executeLaunch(planSpec({ type: 'agent' }), hostDb, { spawn })).toMatchObject({
        success: true,
      });

      await refreshPlanData(hostDb, { projects: [{ repositoryId }] });
      db.prepare('UPDATE plan SET plan_id = 20 WHERE uuid = ?').run(PLAN.planUuid);
      expect(getPlanByUuid(hostDb, PLAN.planUuid)?.plan_id).toBe(12);
      expect(
        await executeLaunch(planSpec({ type: 'agent' }, { planId: 20 }), hostDb, { spawn })
      ).toMatchObject({ success: true });
      expect(getPlanByUuid(hostDb, PLAN.planUuid)?.plan_id).toBe(20);

      // A mismatch that the refresh does not remove.
      expect(
        await executeLaunch(planSpec({ type: 'agent' }, { planId: 31 }), hostDb, { spawn })
      ).toMatchObject({ success: false, error: expect.stringContaining('has the number 20') });
    } finally {
      server.stop();
      hostDb.close(false);
    }
  });
});
