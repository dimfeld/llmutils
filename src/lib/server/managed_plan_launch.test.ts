/** The checks of a plan action for a managed machine before it is in the queue, and its conflicts. */
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import {
  enqueueManagedLaunch,
  getManagedLaunch,
  listManagedMachines,
  listQueuedManagedLaunches,
  updateManagedLaunch,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { linkPlanToPr, upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { PlanAction } from '$tim/launch/action_spec.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';

import type { ManagedLaunchService } from './ephemeral/managed_launch_service.js';
import { getRequiredPlanBranch } from './ephemeral/plan_base_branch.js';
import {
  getLaunchConflict,
  isPlanLaunching,
  isPrLaunching,
  listReservedPlanUuids,
  releaseLaunch,
  reserveLaunch,
  resetLaunchLockState,
} from './launch_lock.js';
import { launchPlanAction, launchStandardAction } from './plan_launch.js';
import { setManagedLaunchService } from './session_context.js';

const PR_URL = 'https://github.com/o/a/pull/7';
const PROVIDER = { provider: 'sprites' as const };

let db: Database;
let config: TimConfig;
let projectId: number;

vi.mock('./init.js', () => ({ getServerContext: async () => ({ db, config }) }));

/** Stores the requests in the real queue table. Nothing takes them. */
function setService(): void {
  setManagedLaunchService({
    enqueueLaunch: (input: Parameters<ManagedLaunchService['enqueueLaunch']>[0]) => {
      enqueueManagedLaunch(db, { ...input, ...PROVIDER });
    },
  } as unknown as ManagedLaunchService);
}

const addProject = (
  name: string,
  options: { remoteUrl?: string; kind?: 'directory' } = {
    remoteUrl: `git@example.test:o/${name}.git`,
  }
): number =>
  getOrCreateProject(db, `example.test__o__${name}`, { origin: 'created', ...options }).id;

type PlanInput = Omit<Parameters<typeof nonSyncedUpsertPlan>[2], 'uuid' | 'planId' | 'title'>;

function addPlan(uuid: string, planId: number, input: PlanInput = {}, project = projectId): void {
  nonSyncedUpsertPlan(db, project, { uuid, planId, title: uuid, simple: true, ...input });
}

function linkPr(planUuid: string, state: 'open' | 'merged' = 'open', prNumber = 7): void {
  const { status } = upsertPrStatus(db, {
    prUrl: `https://github.com/o/a/pull/${prNumber}`,
    owner: 'o',
    repo: 'a',
    prNumber,
    title: 'PR',
    state,
    draft: false,
    lastFetchedAt: new Date().toISOString(),
  });
  linkPlanToPr(db, planUuid, status.id);
}

const queued = () => listQueuedManagedLaunches(db, 'sprites');
const start = (planUuid = 'plan', requestId?: string) =>
  launchStandardAction('agent', planUuid, { managed: { ...PROVIDER, requestId } });

async function expectRefusal(launch: Promise<unknown>, text: string): Promise<void> {
  await expect(launch).rejects.toMatchObject({
    status: 400,
    body: { message: expect.stringContaining(text) },
  });
  expect(queued()).toEqual([]);
  expect(listManagedMachines(db)).toEqual([]);
  expect(getLaunchConflict(db, { planUuids: ['plan'] })).toBeNull();
}

beforeEach(() => {
  resetLaunchLockState();
  db = openDatabase(':memory:');
  config = { managedMachines: { provider: 'sprites' } } as TimConfig;
  projectId = addProject('a');
  addPlan('plan', 1);
  setService();
});

afterEach(() => {
  setManagedLaunchService(null);
  resetLaunchLockState();
  db.close(false);
});

describe('submission', () => {
  test('queues the action with the plan identity, for a project that is not on the server', async () => {
    const before = getPlanByUuid(db, 'plan');
    const result = await start();
    expect(result).toEqual({
      status: 'queued',
      requestId: expect.any(String),
      hostId: null,
      planId: 1,
    });
    expect(queued()).toMatchObject([
      { project_id: projectId, target: { kind: 'plan', planUuid: 'plan', action: 'agent' } },
    ]);
    expect(getPlanByUuid(db, 'plan')).toEqual(before);
    expect(db.prepare('SELECT * FROM workspace').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM project_host_location').all()).toEqual([]);
  });

  test('refuses an unsupported action', async () => {
    const actions: PlanAction[] = [{ type: 'merge' }, { type: 'chat', executor: 'claude' }];
    for (const action of actions) {
      await expectRefusal(
        launchPlanAction({
          commandName: action.type,
          planUuid: 'plan',
          action,
          managed: PROVIDER,
        }),
        `\`tim ${action.type}\` cannot run on a managed machine`
      );
    }
  });

  test('refuses a host together with a provider', async () => {
    await expectRefusal(
      launchStandardAction('agent', 'plan', { hostId: 'laptop', managed: PROVIDER }),
      'Choose either a host'
    );
  });

  test('refuses without the service or the provider', async () => {
    setManagedLaunchService(null);
    await expectRefusal(start(), 'not available on this server');
    setService();
    config = {};
    await expectRefusal(start(), 'is not enabled');
  });

  test.each<['generate' | 'agent' | 'review' | 'proof', PlanInput, string]>([
    ['generate', { status: 'needs_review' }, 'not eligible for generate'],
    ['agent', { simple: false }, 'not eligible for agent'],
    ['agent', { status: 'done' }, 'not eligible for agent'],
    ['agent', { status: 'cancelled' }, 'The plan is cancelled'],
    ['review', { status: 'in_progress' }, 'not eligible for review'],
    ['proof', { status: 'pending' }, 'not eligible for proof'],
  ])('refuses %s for the plan %o', async (action, plan, text) => {
    addPlan('plan', 1, plan);
    await expectRefusal(launchStandardAction(action, 'plan', { managed: PROVIDER }), text);
  });

  test('refuses projects that a machine cannot clone', async () => {
    const cases: Array<[number, string]> = [
      [addProject('local', {}), 'has no remote'],
      [addProject('path', { remoteUrl: '/srv/repo.git' }), 'is a path on the server'],
      [addProject('directory', { kind: 'directory' }), 'is a directory project'],
    ];
    for (const [index, [project, text]] of cases.entries()) {
      addPlan(`other-${index}`, 1, {}, project);
      await expectRefusal(start(`other-${index}`), text);
    }
  });

  test('refuses a project with a required host', async () => {
    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'required',
      hostId: 'laptop',
    });
    await expectRefusal(start(), 'requires a specific host');
  });

  test('proof uses the config of the server checkout, if there is one', async () => {
    addPlan('plan', 1, { status: 'needs_review' });
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-managed-proof-'));
    try {
      recordWorkspace(db, { projectId, workspacePath: directory, workspaceType: 'primary' });
      await expectRefusal(
        launchStandardAction('proof', 'plan', { managed: PROVIDER }),
        'Proof generation is not configured'
      );
      db.prepare('DELETE FROM workspace').run();
      // Only the machine can answer.
      expect(await launchStandardAction('proof', 'plan', { managed: PROVIDER })).toMatchObject({
        status: 'queued',
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test('a repeated request returns the stored launch, and other content is refused', async () => {
    const requestId = crypto.randomUUID();
    const [first, same] = await Promise.all([start('plan', requestId), start('plan', requestId)]);
    expect(same).toEqual(first);
    // The plan is not eligible now, but the launch exists.
    addPlan('plan', 1, { status: 'done' });
    expect(await start('plan', requestId)).toEqual(first);
    expect(queued()).toHaveLength(1);
    await expect(
      launchStandardAction('review', 'plan', { managed: { ...PROVIDER, requestId } })
    ).rejects.toMatchObject({ status: 400 });
    expect(queued()).toHaveLength(1);
  });
});

describe('conflicts', () => {
  test('a waiting launch keeps its plan and linked PR, also after a restart', async () => {
    addPlan('second', 2);
    linkPr('plan');
    await start();
    // A restart forgets the reservations in memory.
    resetLaunchLockState();

    for (const targets of [{ planUuids: ['plan'] }, { prUrls: [PR_URL] }]) {
      expect(reserveLaunch(db, { command: 'agent', ...targets })).toMatchObject({
        ok: false,
        conflict: { state: 'managed_waiting', command: 'agent' },
      });
    }
    // It names the reason, and does not tell the user to clear the launch.
    expect(await launchStandardAction('generate', 'plan', { managed: PROVIDER })).toEqual({
      status: 'already_running',
      message: 'A "agent" launch waits for a managed machine.',
    });
    expect(isPlanLaunching('plan')).toBe(false);
    expect(isPlanLaunching('plan', db)).toBe(true);
    expect(isPrLaunching(PR_URL, db)).toBe(true);
    expect(listReservedPlanUuids(db, 'agent')).toEqual(['plan']);
    expect(getLaunchConflict(db, { planUuids: ['second'] })).toBeNull();
  });

  test('a launch blocks only while it is open', async () => {
    const result = await start();
    if (result.status !== 'queued') throw new Error('Not queued');
    const self = { excludeRequestId: result.requestId };
    expect(getLaunchConflict(db, { planUuids: ['plan'] }, self)).toBeNull();
    updateManagedLaunch(db, result.requestId, { state: 'cancelled' });
    expect(getManagedLaunch(db, result.requestId)!.state).toBe('cancelled');
    expect(getLaunchConflict(db, { planUuids: ['plan'] })).toBeNull();
  });

  test('a reservation of the plan or its PR stops a managed launch', async () => {
    linkPr('plan');
    for (const targets of [{ planUuids: ['plan'] }, { prUrls: [PR_URL] }]) {
      const reserved = reserveLaunch(db, { command: 'rebase', ...targets });
      if (!reserved.ok) throw new Error(reserved.conflict.message);
      expect(await start()).toEqual({ status: 'already_running' });
      expect(queued()).toEqual([]);
      releaseLaunch(reserved.reservation.requestId);
    }
  });
});

describe('the branch that must be on origin', () => {
  const branch = (action: 'agent' | 'review' | 'proof') =>
    getRequiredPlanBranch(db, config, 'plan', action);

  test('review uses the branch of the plan until it is merged', () => {
    expect(branch('review')).toBeUndefined();
    addPlan('plan', 1, { branch: 'own', baseBranch: 'base' });
    expect(branch('review')).toBe('own');
    expect(branch('agent')).toBe('base');
    linkPr('plan', 'merged');
    expect(branch('review')).toBeUndefined();
  });

  test('proof of a plan that needs review uses its branch', () => {
    addPlan('plan', 1, { status: 'needs_review', branch: 'own' });
    expect(branch('proof')).toBe('own');
  });

  test.each([
    ['an epic', { status: 'needs_review', epic: true }],
    ['a done plan', { status: 'done' }],
  ] satisfies Array<[string, PlanInput]>)(
    'review and proof of %s need no branch',
    (_name, input) => {
      addPlan('plan', 1, { ...input, branch: 'own' });
      expect(branch('review')).toBeUndefined();
      expect(branch('proof')).toBeUndefined();
    }
  );

  test('agent uses the unfinished base plan', () => {
    const base = (input: PlanInput): void => addPlan('base', 5, input);
    base({ status: 'pending' });
    addPlan('plan', 1, { basePlanUuid: 'base' });
    expect(branch('agent')).toBeUndefined();
    base({ status: 'in_progress' });
    expect(branch('agent')).toBe('5-base');
    base({ status: 'needs_review', branch: 'recorded' });
    expect(branch('agent')).toBe('recorded');
    linkPr('base', 'merged', 8);
    expect(branch('agent')).toBeUndefined();
  });
});
