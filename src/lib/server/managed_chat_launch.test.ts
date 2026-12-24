import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import { createManagedMachine, linkManagedMachineHost } from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';

import { ChatLaunchError, launchChat, type LaunchChatRequest } from './chat_launch.js';
import { listLaunchHosts, MANAGED_HOST_UNAVAILABLE } from './chat_launch_hosts.js';
import { LaunchHostError, selectLaunchHost } from './launch_host.js';
import { cloneOnHost, useExistingDirectory } from './project_host_setup.js';

const CONFIG = { managedMachines: { provider: 'sprites' } } as TimConfig;
const PR = { number: 7, headBranch: 'feature', url: 'https://github.com/o/a/pull/7' };

let db: Database;
let enqueued: unknown[];
let projectId: number;

const addProject = (
  name: string,
  changes: { remoteUrl?: string | null; kind?: 'directory' } = {}
): number =>
  getOrCreateProject(db, `example.test__o__${name}`, {
    origin: 'created',
    remoteUrl:
      changes.remoteUrl === null
        ? undefined
        : (changes.remoteUrl ?? `git@example.test:o/${name}.git`),
    kind: changes.kind,
  }).id;

const launch = (
  request: Partial<LaunchChatRequest>,
  config: TimConfig = CONFIG,
  available = true
) =>
  launchChat(
    { projectId, executor: 'claude', provider: 'sprites', ...request },
    {
      db,
      config,
      hub: null,
      remoteLaunchClient: null,
      managedLaunches: available
        ? {
            enqueueLaunch: (input) => {
              enqueued.push(input);
              return null as never;
            },
          }
        : null,
    }
  );

async function expectRefusal(promise: Promise<unknown>, text: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(ChatLaunchError);
  expect(error).toMatchObject({ status: 400, message: expect.stringContaining(text) });
  expect(enqueued).toEqual([]);
}

beforeEach(() => {
  db = openDatabase(':memory:');
  enqueued = [];
  projectId = addProject('a');
});

afterEach(() => db.close(false));

describe('refusals of a managed chat, before it is queued', () => {
  test.each<[string, () => Partial<LaunchChatRequest>, string]>([
    ['only a directory', () => ({ projectId: undefined, directory: '/tmp' }), 'needs a project'],
    ['a host', () => ({ hostId: 'other' }), 'either a host or a managed machine'],
    ['an unknown project', () => ({ projectId: 999 }), 'does not exist'],
    [
      'a directory project',
      () => ({ projectId: addProject('d', { kind: 'directory', remoteUrl: null }) }),
      'directory project',
    ],
    ['no remote', () => ({ projectId: addProject('n', { remoteUrl: null }) }), 'has no remote'],
    [
      'a remote on the server',
      () => ({ projectId: addProject('s', { remoteUrl: '/srv/repo.git' }) }),
      'path on the server',
    ],
    [
      'a required host',
      () => {
        createRunnerHost(db, { name: 'Fixed', hostId: 'fixed' });
        setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
          mode: 'required',
          hostId: 'fixed',
        });
        return {};
      },
      'requires a specific host',
    ],
    ['a long prompt', () => ({ initialPrompt: 'x'.repeat(99_990) }), 'too long'],
  ])('refuses %s', async (_name, request, text) => {
    await expectRefusal(launch(request()), text);
  });

  test('refuses a provider that is not enabled or not available', async () => {
    await expectRefusal(launch({}, {} as TimConfig), 'is not enabled');
    await expectRefusal(launch({}, CONFIG, false), 'not available');
  });

  test('refuses a pull request or a chat ID without a provider', async () => {
    await expectRefusal(launch({ provider: undefined, pullRequest: PR }), 'only valid');
    await expectRefusal(launch({ provider: undefined, chatId: crypto.randomUUID() }), 'only valid');
  });

  test('queues a valid request with its identity', async () => {
    const chatId = crypto.randomUUID();
    const result = await launch({ chatId, pullRequest: PR, model: 'opus', title: 'T' });
    expect(result).toEqual({ status: 'queued', chatId, hostId: null });
    expect(enqueued).toEqual([
      {
        requestId: chatId,
        projectId,
        target: { kind: 'project_chat', pullRequest: PR },
        request: { executor: 'claude', model: 'opus', title: 'T' },
      },
    ]);
  });
});

describe('the host of a managed machine is reserved', () => {
  beforeEach(() => {
    createRunnerHost(db, { name: 'Managed', hostId: 'managed' });
    const machine = createManagedMachine(db, {
      provider: 'sprites',
      resourceName: 'managed',
      ownerId: 'server',
      projectId,
    });
    linkManagedMachineHost(db, machine.id, 'managed');
  });

  const deps = { hub: null, client: null };
  const reserved = 'is a managed machine';

  test('refuses launches, setup, and project creation', async () => {
    expect(() => selectLaunchHost(db, null, { projectId, requestedHostId: 'managed' })).toThrow(
      LaunchHostError
    );
    await expect(
      useExistingDirectory(db, deps, { projectId, hostId: 'managed', path: '/repo' })
    ).rejects.toThrow(reserved);
    await expect(cloneOnHost(db, deps, { projectId, hostId: 'managed' })).rejects.toThrow(reserved);
  });

  test('is shown as unavailable with the reason', () => {
    const { hosts } = listLaunchHosts(db, () => true, projectId);
    expect(hosts.find((host) => host.hostId === 'managed')).toMatchObject({
      available: false,
      unavailableReason: MANAGED_HOST_UNAVAILABLE,
      projectAvailable: false,
      setupAvailable: false,
    });
  });
});
