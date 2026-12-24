import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { createRunnerHost, ensureServerHost } from '../db/host.js';
import { getOrCreateProject } from '../db/project.js';
import {
  formatHostPolicy,
  getProjectHostPolicy,
  getServerRunBlock,
  parseHostPolicy,
  resolveHostPolicyInput,
  setProjectHostPolicy,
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

  test('parses old settings unchanged, and any only for a missing setting', () => {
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
    expect(parseHostPolicy(null)).toEqual({ mode: 'any' });
    expect(parseHostPolicy({ mode: 'default', provider: 'sprites' })).toEqual({
      mode: 'default',
      provider: 'sprites',
    });
  });

  test.each([
    { mode: 'required', hostId: '' },
    { mode: 'unknown', hostId: 'laptop' },
    { mode: 'required' },
    { mode: 'required', hostId: 'laptop', provider: 'sprites' },
    { mode: 'required', provider: 'other' },
    'required',
  ])('reads %o as invalid, not as any', (value) => {
    expect(parseHostPolicy(value)).toEqual({ mode: 'invalid' });
  });

  test('builds, stores, and describes a provider policy', async () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    const policy = resolveHostPolicyInput(db, 'required', undefined, 'sprites');
    expect(policy).toEqual({ mode: 'required', provider: 'sprites' });
    // No provider is enabled in this config. The write is permitted.
    await setProjectHostPolicy(db, {} as TimConfig, project.id, policy);
    expect(getProjectHostPolicy(db, project.id)).toEqual(policy);
    expect(formatHostPolicy(db, policy)).toBe('required: Sprites 2 (provider sprites)');
    expect(formatHostPolicy(db, { mode: 'invalid' })).toContain('invalid');
    expect(getServerRunBlock(db, project.id)).toEqual({ kind: 'provider', label: 'Sprites 2' });
  });

  test('refuses wrong provider input', () => {
    expect(() => resolveHostPolicyInput(db, 'default', 'server-node', 'sprites')).toThrow(
      'a host or a provider, not both'
    );
    expect(() => resolveHostPolicyInput(db, 'any', undefined, 'sprites')).toThrow(
      'does not take a host or a provider'
    );
    expect(() => resolveHostPolicyInput(db, 'default', undefined, 'other')).toThrow(
      'Unknown provider "other"'
    );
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
