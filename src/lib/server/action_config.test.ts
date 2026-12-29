import type { Database } from 'bun:sqlite';
import { $ } from 'bun';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import { deleteHost } from '$tim/db/host.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import { RUNNER_CAPABILITIES, type ServerToRunnerMessage } from '$tim/runner/protocol.js';

import { getActionConfig } from './action_config.js';

const REPOSITORY_ID = 'github.com__acme__app';

describe('getActionConfig', () => {
  let db: Database;
  let server: RunnerTestServer;
  let tempDir: string;
  let projectId: number;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-action-config-')));
    db = openDatabase(':memory:');
    server = new RunnerTestServer(db);
    projectId = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' }).id;
    for (const hostId of ['laptop', 'desk']) server.addHost(hostId);
  });

  afterEach(async () => {
    server.stop();
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function makeCheckout(name: string, config: string): Promise<string> {
    const directory = path.join(tempDir, name);
    await fs.mkdir(path.join(directory, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(directory, '.tim', 'config', 'tim.yml'), config);
    await $`git init -q ${directory}`;
    await $`git -C ${directory} remote add origin https://github.com/acme/app.git`;
    return directory;
  }

  /** A runner that answers config requests with the real handler. */
  async function connectRunner(hostId: string, directory: string) {
    setProjectHostLocation(db, {
      projectId,
      hostId,
      path: directory,
      state: 'ready',
    });
    let handler: RunnerLaunchHandler | undefined;
    const requests: ServerToRunnerMessage[] = [];
    const runner = await server.connect(hostId, (message, current) => {
      if (message.type !== 'get_action_config') return;
      requests.push(message);
      handler ??= new RunnerLaunchHandler({ db, send: current.send });
      void handler.handleGetActionConfig(message);
    });
    return { runner, requests };
  }

  function get(hostId?: string) {
    return getActionConfig(db, server.hub, server.client, { projectId, hostId });
  }

  test('gives the settings of each host, with only public fields', async () => {
    const laptop = await makeCheckout(
      'laptop',
      [
        'developmentWorkflow: trunk-based',
        'proofGeneration:',
        '  instructions: SECRET-INSTRUCTIONS',
        'updateDocs:',
        '  mode: manual',
        'mediaHost:',
        '  baseUrl: https://secret-media.example.com',
      ].join('\n')
    );
    const desk = await makeCheckout(
      'desk',
      'chat:\n  - executor: codex-cli\n    model: desk-model\n'
    );
    const { requests } = await connectRunner('laptop', laptop);
    await connectRunner('desk', desk);

    const onLaptop = await get('laptop');
    expect(onLaptop.host).toMatchObject({ kind: 'runner', path: laptop });
    expect(onLaptop.config).toMatchObject({
      developmentWorkflow: 'trunk-based',
      proofConfigured: true,
      finish: { updateDocsMode: 'manual' },
    });
    expect(JSON.stringify(onLaptop.config)).not.toMatch(/SECRET|secret-media/);
    expect((await get('desk')).config).toMatchObject({
      developmentWorkflow: 'pr-based',
      proofConfigured: false,
      chatExecutors: [{ executor: 'codex-cli', model: 'desk-model' }],
    });

    // The answer is used again for a short time.
    await get('laptop');
    expect(requests).toHaveLength(1);
  });

  test('refuses a directory of another repository', async () => {
    const other = path.join(tempDir, 'other');
    await $`git init -q ${other}`;
    await connectRunner('laptop', other);
    await expect(get('laptop')).rejects.toThrow('is not a checkout of project');
  });

  test('gives a clear error for an older runner', async () => {
    setProjectHostLocation(db, { projectId, hostId: 'laptop', path: '/x', state: 'ready' });
    await server.connect(
      'laptop',
      undefined,
      RUNNER_CAPABILITIES.filter((capability) => capability !== 'action-config')
    );
    await expect(get('laptop')).rejects.toThrow('Update tim on host laptop');
  });

  test('never falls back to another host', async () => {
    recordWorkspace(db, { projectId, workspacePath: tempDir, workspaceType: 'primary' });

    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'default',
      hostId: 'laptop',
    });
    await expect(get()).rejects.toThrow('Host laptop is offline.');

    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'required',
      hostId: 'laptop',
    });
    await expect(get('desk')).rejects.toThrow('must run on host laptop');

    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode: 'any' });
    deleteHost(db, 'desk');
    await expect(get('desk')).rejects.toThrow('Host desk does not exist.');
  });

  test('uses a linked plan host before a default provider policy', async () => {
    const laptop = await makeCheckout('linked-plan-laptop', 'developmentWorkflow: trunk-based\n');
    await connectRunner('laptop', laptop);
    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'default',
      provider: 'sprites',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'linked-plan',
      planId: 1,
      title: 'Run on laptop',
      hostId: 'laptop',
    });

    const result = await getActionConfig(db, server.hub, server.client, {
      projectId,
      planUuid: 'linked-plan',
    });

    expect(result.host).toMatchObject({ kind: 'runner', path: laptop });
    expect(result.config).toMatchObject({ developmentWorkflow: 'trunk-based' });
  });

  test('reports a policy conflict instead of loading settings from a stale plan host', async () => {
    server.addHost('required-desk', 'Required desk');
    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'required',
      hostId: 'required-desk',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'conflicting-plan',
      planId: 2,
      title: 'Saved on laptop',
      hostId: 'laptop',
    });

    await expect(
      getActionConfig(db, server.hub, server.client, {
        projectId,
        planUuid: 'conflicting-plan',
      })
    ).rejects.toThrow('must run on host Required desk');
  });

  test('refuses a plan UUID from another project', async () => {
    const otherProjectId = getOrCreateProject(db, 'github.com__acme__other', {
      origin: 'created',
    }).id;
    nonSyncedUpsertPlan(db, otherProjectId, {
      uuid: 'foreign-plan',
      planId: 1,
      title: 'Other project plan',
    });

    await expect(
      getActionConfig(db, server.hub, server.client, {
        projectId,
        planUuid: 'foreign-plan',
      })
    ).rejects.toThrow('does not belong to project');
  });
});
