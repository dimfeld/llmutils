import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { createRunnerHost, ensureServerHost } from '../db/host.js';
import { getOrCreateProject } from '../db/project.js';
import {
  getProjectHostPolicy,
  parseHostPolicy,
  validateHostPolicyForWrite,
} from './host_policy.js';
import { writeProjectSettingSet } from '../sync/write_router.js';
import type { TimConfig } from '../configSchema.js';

describe('project host policy', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'Server',
      platform: 'linux',
      version: 'test',
    });
  });

  afterEach(() => db.close(false));

  test('parses valid modes and uses any for missing or malformed values', () => {
    expect(parseHostPolicy({ mode: 'any' })).toEqual({ mode: 'any' });
    expect(parseHostPolicy({ mode: 'default', hostId: 'laptop' })).toEqual({
      mode: 'default',
      hostId: 'laptop',
    });
    expect(parseHostPolicy({ mode: 'required', hostId: 'laptop' })).toEqual({
      mode: 'required',
      hostId: 'laptop',
    });
    expect(parseHostPolicy(undefined)).toEqual({ mode: 'any' });
    expect(parseHostPolicy({ mode: 'required', hostId: '' })).toEqual({ mode: 'any' });
    expect(parseHostPolicy({ mode: 'unknown', hostId: 'laptop' })).toEqual({ mode: 'any' });
  });

  test('reads a policy written through the sync write router', async () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
    await writeProjectSettingSet(
      db,
      {} as TimConfig,
      project.id,
      'hostPolicy',
      { mode: 'default', hostId: 'laptop' },
      0
    );
    expect(getProjectHostPolicy(db, project.id)).toEqual({ mode: 'default', hostId: 'laptop' });
  });

  test('allows server policy and refuses an unknown host', () => {
    validateHostPolicyForWrite(db, { mode: 'required', hostId: 'server-node' });
    expect(() => validateHostPolicyForWrite(db, { mode: 'default', hostId: 'unknown' })).toThrow(
      'Host unknown does not exist'
    );
  });
});
