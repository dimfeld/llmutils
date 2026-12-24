/**
 * The launch rules of a project policy that names a managed machine provider, or that cannot be
 * read, for each family of launches. A refusal stores no managed launch and no managed machine.
 */
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { clearConfigCache, loadEffectiveConfig } from '$tim/configLoader.js';
import type { TimConfig } from '$tim/configSchema.js';
import { startManualRun } from '$tim/commands/scheduled_task_run.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, ensureServerHost } from '$tim/db/host.js';
import {
  createManagedMachine,
  enqueueManagedLaunch,
  linkManagedMachineHost,
  listManagedMachines,
  listQueuedManagedLaunches,
} from '$tim/db/managed_machine.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { getScheduledTask, listScheduledTaskRuns } from '$tim/db/scheduled_task.js';
import { addScheduledTask } from '$tim/scheduled_tasks/service.js';

import { getActionConfig } from './action_config.js';
import { launchChat, type ChatLaunchDeps, type LaunchChatRequest } from './chat_launch.js';
import { listLaunchHosts } from './chat_launch_hosts.js';
import { selectDraftStepHost } from './draft_step_host.js';
import { getManagedLaunchRefusal } from './ephemeral/launch_eligibility.js';
import type { ManagedLaunchService } from './ephemeral/managed_launch_service.js';
import { setInvalidHostPolicy, setProviderHostPolicy } from './host_policy.test-helpers.js';
import { resolveServerLaunchCwd, selectLaunchHost } from './launch_host.js';
import { resetLaunchLockState } from './launch_lock.js';
import { launchPlanAction, launchStandardAction } from './plan_launch.js';
import { startScheduledTaskManually } from './scheduled_tasks.js';
import { setManagedLaunchService } from './session_context.js';

const SERVER_HOST_ID = 'server-node';
const ENABLED = { managedMachines: { provider: 'sprites' } } as TimConfig;

let db: Database;
let config: TimConfig;
let projectId: number;
let tempDir: string;
let spawn: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<{ success: true }>>>;

vi.mock('./init.js', () => ({ getServerContext: async () => ({ db, config }) }));

const service = {
  enqueueLaunch: (input: Parameters<ManagedLaunchService['enqueueLaunch']>[0]) => {
    enqueueManagedLaunch(db, { ...input, provider: 'sprites' });
  },
} as unknown as ManagedLaunchService;

const deps = (changes: Partial<ChatLaunchDeps> = {}): ChatLaunchDeps => ({
  db,
  config,
  hub: null,
  remoteLaunchClient: null,
  spawn,
  managedLaunches: service,
  ...changes,
});

const chat = (request: Partial<LaunchChatRequest> = {}, changes: Partial<ChatLaunchDeps> = {}) =>
  launchChat({ projectId, executor: 'claude', ...request }, deps(changes));

const queued = () => listQueuedManagedLaunches(db, 'sprites');

function expectNothingStored(): void {
  expect(db.prepare('SELECT * FROM managed_launch').all()).toEqual([]);
  expect(listManagedMachines(db)).toEqual([]);
  expect(spawn).not.toHaveBeenCalled();
}

async function expectRefusal(launch: Promise<unknown>, text: string): Promise<void> {
  const error = await launch.then(
    () => null,
    (reason: unknown) => reason as { message?: string; body?: { message: string } }
  );
  expect(error?.body?.message ?? error?.message).toContain(text);
  expectNothingStored();
}

beforeEach(async () => {
  resetLaunchLockState();
  tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-provider-policy-')));
  db = openDatabase(':memory:');
  config = ENABLED;
  spawn = vi.fn(async () => ({ success: true as const }));
  ensureServerHost(db, {
    hostId: SERVER_HOST_ID,
    name: 'Server',
    platform: 'linux',
    version: 'test',
  });
  createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
  projectId = getOrCreateProject(db, 'example.test__o__a', {
    origin: 'created',
    remoteUrl: 'git@example.test:o/a.git',
  }).id;
  recordWorkspace(db, { projectId, workspacePath: tempDir, workspaceType: 'primary' });
  nonSyncedUpsertPlan(db, projectId, { uuid: 'plan', planId: 1, title: 'Plan', simple: true });
  setManagedLaunchService(service);
});

afterEach(async () => {
  setManagedLaunchService(null);
  resetLaunchLockState();
  db.close(false);
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('a provider policy without a host choice', () => {
  test.each(['default', 'required'] as const)(
    '%s queues a project chat and a plan action',
    async (mode) => {
      setProviderHostPolicy(db, projectId, mode);
      expect(await chat()).toMatchObject({ status: 'queued', hostId: null });
      expect(await launchStandardAction('agent', 'plan')).toMatchObject({
        status: 'queued',
        requestId: expect.any(String),
        planId: 1,
      });
      expect(queued()).toMatchObject([
        { provider: 'sprites', target: { kind: 'project_chat' } },
        { provider: 'sprites', target: { kind: 'plan', action: 'agent' } },
      ]);
      expect(spawn).not.toHaveBeenCalled();
    }
  );

  test('refuses an operation that managed machines do not support', async () => {
    setProviderHostPolicy(db, projectId, 'default');
    await expectRefusal(
      launchPlanAction({ commandName: 'rebase', planUuid: 'plan', action: { type: 'rebase' } }),
      'runs on managed machines of Sprites 2. This operation cannot run on a managed machine. Choose a host.'
    );
    setProviderHostPolicy(db, projectId, 'required');
    await expect(
      launchPlanAction({ commandName: 'rebase', planUuid: 'plan', action: { type: 'rebase' } })
    ).rejects.toMatchObject({
      body: { message: expect.not.stringContaining('Choose a host') },
    });
  });

  test('refuses a disabled provider, a missing service, and a project without a clone', async () => {
    setProviderHostPolicy(db, projectId);
    config = {};
    await expectRefusal(chat(), 'is not enabled');
    await expectRefusal(launchStandardAction('agent', 'plan'), 'is not enabled');
    config = ENABLED;
    setManagedLaunchService(null);
    await expectRefusal(chat({}, { managedLaunches: null }), 'not available on this server');
    await expectRefusal(launchStandardAction('agent', 'plan'), 'not available on this server');
    setManagedLaunchService(service);

    const local = getOrCreateProject(db, 'local__a', { origin: 'created' }).id;
    const directory = getOrCreateProject(db, 'local__notes', {
      origin: 'created',
      kind: 'directory',
    }).id;
    setProviderHostPolicy(db, local);
    setProviderHostPolicy(db, directory);
    await expectRefusal(chat({ projectId: local }), 'has no remote');
    await expectRefusal(chat({ projectId: directory }), 'directory project');
  });

  test('names the missing prerequisite when the service does not run', async () => {
    // Without an enabled provider, or for a project that cannot be cloned, there is no service.
    setManagedLaunchService(null);
    const noService = { managedLaunches: null };
    setProviderHostPolicy(db, projectId);
    config = {};
    await expectRefusal(chat({}, noService), 'provider sprites is not enabled');
    await expectRefusal(launchStandardAction('agent', 'plan'), 'provider sprites is not enabled');
    config = ENABLED;
    const local = getOrCreateProject(db, 'local__a', { origin: 'created' }).id;
    setProviderHostPolicy(db, local);
    nonSyncedUpsertPlan(db, local, { uuid: 'local-plan', planId: 1, title: 'P', simple: true });
    recordWorkspace(db, {
      projectId: local,
      workspacePath: path.join(tempDir, 'local'),
      workspaceType: 'primary',
    });
    await expectRefusal(chat({ projectId: local }, noService), 'has no remote');
    await expectRefusal(launchStandardAction('agent', 'local-plan'), 'has no remote');
  });

  test('refuses server-only launches and draft preparation', () => {
    setProviderHostPolicy(db, projectId, 'default');
    expect(resolveServerLaunchCwd(db, projectId)).toEqual({
      ok: false,
      reason: expect.stringContaining('runs on managed machines of Sprites 2'),
    });
    expect(selectDraftStepHost(db, null, projectId, null)).toMatchObject({
      ready: false,
      reason: expect.stringContaining('managed machines'),
    });
    expectNothingStored();
  });

  test('refuses scheduled tasks, also from the server CLI, and writes no run', async () => {
    const taskId = addScheduledTask(db, projectId, {
      name: 'Daily',
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
    }).id;
    setProviderHostPolicy(db, projectId, 'default');
    const result = await startScheduledTaskManually(db, taskId, spawn, {
      hub: null,
      remoteLaunchClient: null,
      resultCommandClient: null,
    });
    expect(result).toMatchObject({ status: 'host_unavailable', code: 'provider_unsupported' });
    expect(() => startManualRun(db, getScheduledTask(db, taskId)!)).toThrow(
      'runs on managed machines of Sprites 2'
    );
    setInvalidHostPolicy(db, projectId);
    expect(() => startManualRun(db, getScheduledTask(db, taskId)!)).toThrow(
      'Set the host policy again'
    );
    expect(listScheduledTaskRuns(db, taskId)).toEqual([]);
    expectNothingStored();
  });

  test('takes the action settings from the server checkout', async () => {
    setProviderHostPolicy(db, projectId);
    const result = await getActionConfig(db, null, null, { projectId });
    expect(result).toMatchObject({ host: null, config: { proofConfigured: false } });
    db.prepare('DELETE FROM workspace').run();
    expect(await getActionConfig(db, null, null, { projectId })).toEqual({
      host: null,
      config: null,
    });
  });
});

describe('an explicit host under a provider policy', () => {
  test('default permits the server and continues a run on its host', async () => {
    setProviderHostPolicy(db, projectId, 'default');
    expect(await chat({ hostId: SERVER_HOST_ID })).toMatchObject({
      status: 'started',
      hostId: SERVER_HOST_ID,
    });
    expect(selectDraftStepHost(db, null, projectId, SERVER_HOST_ID)).toMatchObject({
      ready: true,
      hostName: 'server',
    });
    expect(queued()).toEqual([]);
  });

  test('default keeps the host of a managed machine reserved', () => {
    setProviderHostPolicy(db, projectId, 'default');
    const machine = createManagedMachine(db, {
      provider: 'sprites',
      ownerId: 'server',
      projectId,
      resourceName: 'managed',
    });
    createRunnerHost(db, { hostId: 'managed', name: 'Managed' });
    linkManagedMachineHost(db, machine.id, 'managed');
    expect(selectDraftStepHost(db, null, projectId, 'managed')).toMatchObject({ ready: false });
  });

  test.each([SERVER_HOST_ID, 'laptop'])('required refuses the host %s', async (hostId) => {
    setProviderHostPolicy(db, projectId);
    const text = 'must run on a managed machine of Sprites 2';
    await expectRefusal(chat({ hostId }), text);
    await expectRefusal(launchStandardAction('agent', 'plan', { hostId }), text);
    await expectRefusal(
      launchPlanAction({
        commandName: 'rebase',
        planUuid: 'plan',
        hostId,
        action: { type: 'rebase' },
      }),
      text
    );
  });
});

describe('an invalid policy', () => {
  test('refuses each launch family and asks to set it again', async () => {
    setInvalidHostPolicy(db, projectId);
    const text = 'Set the host policy again';
    await expectRefusal(chat(), text);
    await expectRefusal(chat({ hostId: SERVER_HOST_ID }), text);
    await expectRefusal(chat({ provider: 'sprites' }), text);
    await expectRefusal(launchStandardAction('agent', 'plan'), text);
    await expectRefusal(
      launchStandardAction('agent', 'plan', { managed: { provider: 'sprites' } }),
      text
    );
    expect(resolveServerLaunchCwd(db, projectId)).toMatchObject({ ok: false });
    expect(() => selectLaunchHost(db, null, { projectId })).toThrow(text);
    expect(selectDraftStepHost(db, null, projectId, SERVER_HOST_ID)).toMatchObject({
      ready: false,
      reason: expect.stringContaining(text),
    });
  });
});

describe('the eligibility of a managed launch', () => {
  const refusal = () =>
    getManagedLaunchRefusal(db, config, {
      provider: 'sprites',
      project_id: projectId,
      target: { kind: 'project_chat' },
    });

  test('permits any, default, and the required provider', () => {
    expect(refusal()).toBeNull();
    setProviderHostPolicy(db, projectId, 'default');
    expect(refusal()).toBeNull();
    setProviderHostPolicy(db, projectId, 'required');
    expect(refusal()).toBeNull();
    setInvalidHostPolicy(db, projectId);
    expect(refusal()).toContain('Set the host policy again');
  });
});

describe('the launch choices of the client', () => {
  const list = (serviceAvailable = true) =>
    listLaunchHosts(db, () => true, projectId, { config, serviceAvailable });

  test('offers the enabled provider with its limits, and preselects the policy', () => {
    expect(list()).toMatchObject({
      preselected: { kind: 'host', hostId: SERVER_HOST_ID },
      providers: [
        {
          provider: 'sprites',
          label: 'Sprites 2',
          projectAvailable: true,
          limits: { idleMinutes: 5, sleepRetentionHours: 24, maxActiveMachines: 3 },
        },
      ],
    });
    setProviderHostPolicy(db, projectId);
    const options = list();
    expect(options.preselected).toEqual({ kind: 'provider', provider: 'sprites' });
    expect(options.hosts.map((host) => host.projectUnavailableReason)).toEqual([
      'Project requires Sprites 2',
      'Project requires Sprites 2',
    ]);
  });

  test('gives the reason, and offers a disabled provider only when the policy names it', () => {
    expect(list(false).providers[0]).toMatchObject({
      projectAvailable: false,
      unavailableReason: 'Managed launches are not available on this server',
    });
    config = {};
    expect(list().providers).toEqual([]);
    setProviderHostPolicy(db, projectId, 'default');
    expect(list().providers).toMatchObject([
      { projectAvailable: false, unavailableReason: expect.stringContaining('not enabled') },
    ]);
  });
});

describe('a repository cannot change the managed machine settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    clearConfigCache();
  });

  test.each(['tim.yml', 'tim.local.yml'])(
    'AS-8: %s cannot enable a provider, and the launch is refused',
    async (file) => {
      vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
      vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', undefined);
      const configDir = path.join(tempDir, '.rmfilter', 'config');
      await fs.mkdir(configDir, { recursive: true });
      const repoSettings = [
        'managedMachines:',
        '  provider: sprites',
        '  providers:',
        '    sprites:',
        '      token: { env: REPO_TOKEN }',
        '      maxActiveMachines: 100',
        '',
      ].join('\n');
      await fs.writeFile(path.join(configDir, 'tim.yml'), file === 'tim.yml' ? repoSettings : '{}');
      if (file !== 'tim.yml') await fs.writeFile(path.join(configDir, file), repoSettings);
      clearConfigCache();
      config = await loadEffectiveConfig(undefined, { cwd: tempDir, quiet: true });

      expect(config.managedMachines).toBeUndefined();
      setProviderHostPolicy(db, projectId);
      await expectRefusal(chat(), 'is not enabled');
      await expectRefusal(launchStandardAction('agent', 'plan'), 'is not enabled');
      await expectRefusal(chat({ provider: 'sprites' }), 'is not enabled');
    }
  );
});
