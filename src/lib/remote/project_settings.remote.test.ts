import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand } from '#lib/test-utils/invoke_command.js';
import type { TimConfig } from '$tim/configSchema.js';
import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { getProjectSetting, setProjectSetting } from '$tim/db/project_settings.js';
import { parseProjectAgentSetting } from '$tim/project_agent/settings.js';

let currentDb: Database;
let currentConfig: TimConfig;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: currentConfig,
    db: currentDb,
  }),
}));

import { updateProjectSetting, updateProjectSettings } from './project_settings.remote.js';

describe('project settings remote actions', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-settings-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentConfig = {} as TimConfig;
    projectId = getOrCreateProject(currentDb, 'repo-project-settings-remote', {
      origin: 'created',
      projectAgent: null,
      remoteUrl: 'https://example.com/repo-project-settings-remote.git',
      lastGitRoot: '/tmp/repo-project-settings-remote',
    }).id;
  });

  afterEach(() => {
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('successfully sets a project setting', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'featured',
        value: true,
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'featured')).toBe(true);
  });

  test('refuses an unknown host after a stored default policy without changing it', async () => {
    createRunnerHost(currentDb, { hostId: 'laptop', name: 'Laptop' });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'hostPolicy',
      value: { mode: 'default', hostId: 'laptop' },
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'hostPolicy',
        value: { mode: 'required', hostId: 'missing-host' },
        baseRevision: 1,
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toEqual({
      mode: 'default',
      hostId: 'laptop',
    });
  });

  test('saving any over a stored policy deletes it', async () => {
    createRunnerHost(currentDb, { hostId: 'laptop', name: 'Laptop' });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'hostPolicy',
      value: { mode: 'default', hostId: 'laptop' },
      baseRevision: 0,
    });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'hostPolicy',
      value: { mode: 'any' },
      baseRevision: 1,
    });
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toBeNull();
  });

  test('stores the any host policy as a delete, including when no setting exists', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'hostPolicy',
        value: { mode: 'any' },
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toBeNull();
  });

  test('a settings batch saves a host policy, and an empty string clears it', async () => {
    createRunnerHost(currentDb, { hostId: 'laptop', name: 'Laptop' });
    const save = (value: unknown, baseRevision: number): Promise<unknown> =>
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [{ setting: 'hostPolicy', value, baseRevision }],
      });
    await save({ mode: 'required', hostId: 'laptop' }, 0);
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toEqual({
      mode: 'required',
      hostId: 'laptop',
    });
    await save('', 1);
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toBeNull();
  });

  test('validates every host policy before writing a settings batch', async () => {
    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'featured', value: true, baseRevision: 0 },
          {
            setting: 'hostPolicy',
            value: { mode: 'default', hostId: 'missing-host' },
            baseRevision: 0,
          },
        ],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(getProjectSetting(currentDb, projectId, 'featured')).toBeNull();
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toBeNull();
  });

  test('saves tag host rules with normalized tags, and an empty list clears them', async () => {
    createRunnerHost(currentDb, { hostId: 'laptop', name: 'Laptop' });
    const save = (value: unknown, baseRevision: number): Promise<unknown> =>
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [{ setting: 'tagHostRules', value, baseRevision }],
      });
    await save([{ tag: ' GPU ', hostId: 'laptop' }], 0);
    expect(getProjectSetting(currentDb, projectId, 'tagHostRules')).toEqual([
      { tag: 'gpu', hostId: 'laptop' },
    ]);
    await save([], 1);
    expect(getProjectSetting(currentDb, projectId, 'tagHostRules')).toBeNull();
  });

  test('refuses a tag host rule for an unknown host before writing the batch', async () => {
    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'featured', value: true, baseRevision: 0 },
          {
            setting: 'tagHostRules',
            value: [{ tag: 'gpu', hostId: 'missing-host' }],
            baseRevision: 0,
          },
        ],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(getProjectSetting(currentDb, projectId, 'featured')).toBeNull();
    expect(getProjectSetting(currentDb, projectId, 'tagHostRules')).toBeNull();
  });

  test('saves a triageBot setting with undefined optional fields', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'triageBot',
        value: {
          sources: { tim: true, github: true, linear: false },
          guidance: undefined,
          refreshIntervalHours: null,
          linearTeamKeys: [],
        },
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'triageBot')).toEqual({
      sources: { tim: true, github: true, linear: false },
      refreshIntervalHours: null,
      linearTeamKeys: [],
    });
  });

  test('rejects an invalid triageBot setting', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'triageBot',
        value: { sources: { tim: 'yes' } },
        baseRevision: 0,
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  test('saves the draftPreparation setting and rejects an invalid value', async () => {
    const save = (value: unknown): Promise<unknown> =>
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'draftPreparation',
        value,
        baseRevision: 0,
      });
    await expect(save({ enabled: 'yes' })).rejects.toMatchObject({ status: 400 });
    await save({ enabled: true });
    expect(getProjectSetting(currentDb, projectId, 'draftPreparation')).toEqual({ enabled: true });
  });

  test('stores automatic execution without a node ID, and removes an old one', async () => {
    currentConfig = { nodeId: 'node-a' } as TimConfig;
    setProjectSetting(currentDb, projectId, 'autoRun', {
      enabled: true,
      maxConcurrent: 1,
      runnerNodeId: 'other-node',
    });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'autoRun',
      value: { enabled: true, maxConcurrent: 2, runnerNodeId: 'other-node' },
      baseRevision: 1,
    });

    expect(getProjectSetting(currentDb, projectId, 'autoRun')).toEqual({
      enabled: true,
      maxConcurrent: 2,
    });
  });

  test('successfully updates an existing project setting', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'featured',
      value: true,
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'featured',
        value: false,
        baseRevision: 1,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'featured')).toBe(false);
  });

  test('stale baseRevision conflicts instead of overwriting latest project setting', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'featured',
      value: true,
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'featured',
        value: false,
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringMatching(/featured.*changed/) },
    });

    expect(getProjectSetting(currentDb, projectId, 'featured')).toBe(true);
  });

  test('returns a 404 when the project does not exist', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId: projectId + 999,
        setting: 'featured',
        value: true,
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Project not found' },
    });
  });

  test('rejects undefined values during input validation', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'featured',
        value: undefined,
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      name: 'ValidationError',
      issues: [
        expect.objectContaining({
          message: 'Value must not be undefined',
          path: ['value'],
        }),
      ],
    });
  });

  test('rejects unknown setting names', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'nonexistent',
        value: true,
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: 'Unknown setting: "nonexistent"',
      },
    });
  });

  test('rejects non-boolean values for the featured setting', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'featured',
        value: 'yes',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "featured"'),
      },
    });
  });

  test('sets and clears the sidebarVisibility setting', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'sidebarVisibility',
      value: 'hide',
      baseRevision: 0,
    });
    expect(getProjectSetting(currentDb, projectId, 'sidebarVisibility')).toBe('hide');

    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'sidebarVisibility',
      value: 'show',
      baseRevision: 1,
    });
    expect(getProjectSetting(currentDb, projectId, 'sidebarVisibility')).toBe('show');

    // Automatic is stored as no setting at all.
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'sidebarVisibility',
      value: '',
      baseRevision: 2,
    });
    expect(getProjectSetting(currentDb, projectId, 'sidebarVisibility')).toBeNull();
  });

  test('rejects unknown sidebarVisibility values', async () => {
    for (const value of ['auto', 'maybe', true]) {
      await expect(
        invokeCommand(updateProjectSetting, {
          projectId,
          setting: 'sidebarVisibility',
          value,
          baseRevision: 0,
        })
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(getProjectSetting(currentDb, projectId, 'sidebarVisibility')).toBeNull();
  });

  test('successfully sets an abbreviation setting', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'abbreviation',
        value: 'AB',
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBe('AB');
  });

  test('rejects abbreviation longer than 4 characters', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'abbreviation',
        value: 'ABCDE',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "abbreviation"'),
      },
    });
  });

  test('rejects non-string abbreviation', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'abbreviation',
        value: 123,
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "abbreviation"'),
      },
    });
  });

  test('successfully sets a color setting', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'color',
        value: '#e74c3c',
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'color')).toBe('#e74c3c');
  });

  test('rejects invalid color values', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'color',
        value: '#ffffff',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "color"'),
      },
    });
  });

  test('rejects non-string color values', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'color',
        value: true,
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "color"'),
      },
    });
  });

  test('empty string clears a setting back to default', async () => {
    // Set a color first
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'color',
      value: '#e74c3c',
      baseRevision: 0,
    });
    expect(getProjectSetting(currentDb, projectId, 'color')).toBe('#e74c3c');

    // Clear it with empty string
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'color',
        value: '',
        baseRevision: 1,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'color')).toBeNull();
  });

  test('whitespace-only abbreviation clears to default', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'abbreviation',
      value: 'AB',
      baseRevision: 0,
    });
    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBe('AB');

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'abbreviation',
        value: '   ',
        baseRevision: 1,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBeNull();
  });

  test('trims whitespace from abbreviation before saving', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'abbreviation',
        value: ' AB ',
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBe('AB');
  });

  test('successfully sets a branchPrefix setting', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: 'di/',
        baseRevision: 0,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'branchPrefix')).toBe('di/');
  });

  test('successfully updates an existing branchPrefix', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'branchPrefix',
      value: 'di/',
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: 'feature-',
        baseRevision: 1,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'branchPrefix')).toBe('feature-');
  });

  test('rejects branchPrefix longer than 20 characters', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: 'a-very-long-prefix-that-exceeds',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "branchPrefix"'),
      },
    });
  });

  test('rejects invalid branchPrefix characters', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: 'foo:bar',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "branchPrefix"'),
      },
    });
  });

  test('rejects branchPrefix with SOH control character (\\x01)', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: 'foo\x01bar',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "branchPrefix"'),
      },
    });
  });

  test('rejects branchPrefix with DEL character (\\x7f)', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: 'foo\x7fbar',
        baseRevision: 0,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "branchPrefix"'),
      },
    });
  });

  test('empty string clears branchPrefix to null', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'branchPrefix',
      value: 'di/',
      baseRevision: 0,
    });
    expect(getProjectSetting(currentDb, projectId, 'branchPrefix')).toBe('di/');

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'branchPrefix',
        value: '',
        baseRevision: 1,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'branchPrefix')).toBeNull();
  });

  test('empty string clears abbreviation setting', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'abbreviation',
      value: 'AB',
      baseRevision: 0,
    });
    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBe('AB');

    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'abbreviation',
        value: '',
        baseRevision: 1,
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBeNull();
  });

  test('successfully applies multiple settings in one batch', async () => {
    currentConfig = { nodeId: 'node-b' } as TimConfig;
    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'featured', value: false, baseRevision: 0 },
          { setting: 'abbreviation', value: ' AB ', baseRevision: 0 },
          { setting: 'color', value: '#e74c3c', baseRevision: 0 },
          { setting: 'branchPrefix', value: 'di/', baseRevision: 0 },
          { setting: 'autoRun', value: { enabled: true, maxConcurrent: 3 }, baseRevision: 0 },
        ],
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'featured')).toBe(false);
    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBe('AB');
    expect(getProjectSetting(currentDb, projectId, 'color')).toBe('#e74c3c');
    expect(getProjectSetting(currentDb, projectId, 'branchPrefix')).toBe('di/');
    expect(getProjectSetting(currentDb, projectId, 'autoRun')).toEqual({
      enabled: true,
      maxConcurrent: 3,
    });
  });

  test('stale baseRevision in a batch rolls back other setting changes', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'featured',
      value: true,
      baseRevision: 0,
    });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'color',
      value: '#e74c3c',
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'abbreviation', value: 'AB', baseRevision: 0 },
          { setting: 'featured', value: false, baseRevision: 0 },
          { setting: 'color', value: '', baseRevision: 1 },
        ],
      })
    ).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringMatching(/featured.*changed/) },
    });

    expect(getProjectSetting(currentDb, projectId, 'featured')).toBe(true);
    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBeNull();
    expect(getProjectSetting(currentDb, projectId, 'color')).toBe('#e74c3c');
  });

  test('empty settings array is a no-op and does not error', async () => {
    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [],
      })
    ).resolves.toBeUndefined();
  });

  test('mixed set and delete in one batch both apply', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'color',
      value: '#e74c3c',
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'abbreviation', value: 'AB', baseRevision: 0 },
          // empty string triggers delete
          { setting: 'color', value: '', baseRevision: 1 },
        ],
      })
    ).resolves.toBeUndefined();

    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBe('AB');
    expect(getProjectSetting(currentDb, projectId, 'color')).toBeNull();
  });

  test('mixed set and delete in one batch both roll back when delete has stale revision', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'color',
      value: '#e74c3c',
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'abbreviation', value: 'AB', baseRevision: 0 },
          // stale revision for delete — should conflict and roll back abbreviation too
          { setting: 'color', value: '', baseRevision: 0 },
        ],
      })
    ).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringMatching(/color.*changed/) },
    });

    // Neither setting should have changed
    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBeNull();
    expect(getProjectSetting(currentDb, projectId, 'color')).toBe('#e74c3c');
  });

  test('a save of many settings applies one atomic batch', async () => {
    currentConfig = {
      nodeId: 'project-settings-test',
    } as TimConfig;

    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'featured', value: true, baseRevision: 0 },
          { setting: 'abbreviation', value: 'AB', baseRevision: 0 },
        ],
      })
    ).resolves.toBeUndefined();

    const rows = currentDb
      .prepare(
        `SELECT operation_type, batch_id
         FROM sync_operation
         ORDER BY rowid`
      )
      .all() as Array<{
      operation_type: string;
      batch_id: string | null;
    }>;

    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.batch_id)).size).toBe(1);
    expect(rows.every((row) => row.batch_id !== null)).toBe(true);
  });

  test('rejects a batch before writing any settings when one value is invalid', async () => {
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'featured',
      value: true,
      baseRevision: 0,
    });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'color',
      value: '#e74c3c',
      baseRevision: 0,
    });

    await expect(
      invokeCommand(updateProjectSettings, {
        projectId,
        settings: [
          { setting: 'featured', value: false, baseRevision: 1 },
          { setting: 'abbreviation', value: 'ABCDE', baseRevision: 0 },
          { setting: 'color', value: '', baseRevision: 1 },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message: expect.stringContaining('Invalid value for setting "abbreviation"'),
      },
    });

    expect(getProjectSetting(currentDb, projectId, 'featured')).toBe(true);
    expect(getProjectSetting(currentDb, projectId, 'abbreviation')).toBeNull();
    expect(getProjectSetting(currentDb, projectId, 'color')).toBe('#e74c3c');
  });

  describe('projectAgent', () => {
    const save = (value: unknown, baseRevision: number) =>
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'projectAgent',
        value,
        baseRevision,
      });
    const stored = () => getProjectSetting(currentDb, projectId, 'projectAgent');

    test('stores the setting, refuses an earlier revision, and clears it', async () => {
      await save({ enabled: true, provider: 'claude', model: 'haiku' }, 0);
      await expect(save({ enabled: false }, 0)).rejects.toMatchObject({ status: 409 });
      expect(stored()).toEqual({ enabled: true, provider: 'claude', model: 'haiku' });

      await save('', 1);
      expect(stored()).toBeNull();
    });

    test('refuses a model of the other provider before any write', async () => {
      const value = { enabled: true, provider: 'codex', model: 'opus' };
      const failure = { status: 400, body: { message: 'Not a Codex model: opus' } };

      await expect(save(value, 0)).rejects.toMatchObject(failure);
      await expect(
        invokeCommand(updateProjectSettings, {
          projectId,
          settings: [
            { setting: 'featured', value: false, baseRevision: 0 },
            { setting: 'projectAgent', value, baseRevision: 0 },
          ],
        })
      ).rejects.toMatchObject(failure);

      expect(stored()).toBeNull();
      expect(getProjectSetting(currentDb, projectId, 'featured')).toBeNull();
    });

    test('a project without the setting stays unchanged and disabled', async () => {
      await invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'featured',
        value: true,
        baseRevision: 0,
      });

      expect(stored()).toBeNull();
      expect(parseProjectAgentSetting(stored())).toMatchObject({
        enabled: false,
        provider: 'codex',
        model: 'gpt-6-luna:high',
      });
    });
  });
});
