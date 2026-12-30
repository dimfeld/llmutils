import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { setProjectSetting } from '../db/project_settings.js';
import { getPlanPreferredHostId, parseTagHostRules } from './tag_host_rules.js';

let db: Database;
let projectId: number;

beforeEach(() => {
  db = openDatabase(':memory:');
  projectId = getOrCreateProject(db, 'tag-host-rules', { origin: 'created' }).id;
  setProjectSetting(db, projectId, 'tagHostRules', [
    { tag: 'gpu', hostId: 'gpu-box' },
    { tag: 'ios', hostId: 'mac' },
  ]);
});

afterEach(() => {
  db.close(false);
});

function preferredHost(tags: string[], hostId?: string): string | undefined {
  const uuid = crypto.randomUUID();
  nonSyncedUpsertPlan(db, projectId, { uuid, planId: 1, title: 'Plan', tags, hostId });
  return getPlanPreferredHostId(db, getPlanByUuid(db, uuid)!);
}

describe('getPlanPreferredHostId', () => {
  test('uses the first matching rule in configured order, not in tag order', () => {
    expect(preferredHost(['ios', 'gpu'])).toBe('gpu-box');
    expect(preferredHost(['ios'])).toBe('mac');
  });

  test('gives no host when no tag matches', () => {
    expect(preferredHost(['docs'])).toBeUndefined();
    expect(preferredHost([])).toBeUndefined();
  });

  test('prefers the linked host of the plan', () => {
    expect(preferredHost(['gpu'], 'laptop')).toBe('laptop');
  });

  test.each([
    [{ mode: 'any' }, 'gpu-box'],
    [{ mode: 'default', hostId: 'laptop' }, 'gpu-box'],
    [{ mode: 'default', provider: 'sprites' }, 'gpu-box'],
    [{ mode: 'required', hostId: 'laptop' }, undefined],
    [{ mode: 'required', provider: 'sprites' }, undefined],
    [{ mode: 'required' }, undefined],
  ])('applies the rules under the host policy %j', (policy, expected) => {
    setProjectSetting(db, projectId, 'hostPolicy', policy);
    expect(preferredHost(['gpu'])).toBe(expected);
  });
});

describe('parseTagHostRules', () => {
  test('normalizes tags like plan tags, and reads an unreadable value as no rules', () => {
    expect(parseTagHostRules([{ tag: ' GPU ', hostId: 'gpu-box' }])).toEqual([
      { tag: 'gpu', hostId: 'gpu-box' },
    ]);
    expect(parseTagHostRules(null)).toEqual([]);
    expect(parseTagHostRules([{ tag: '', hostId: 'gpu-box' }])).toEqual([]);
  });
});
