import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { Database } from 'bun:sqlite';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';

import { listPlanHostChoices } from './plan_host_options.js';

describe('listPlanHostChoices', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'plan-host-options', { origin: 'created' }).id;
  });

  afterEach(() => {
    db.close(false);
  });

  test('keeps a registered offline host selectable when the project is ready there', () => {
    createRunnerHost(db, { hostId: 'offline-laptop', name: 'Offline laptop' });
    setProjectHostLocation(db, {
      projectId,
      hostId: 'offline-laptop',
      path: '/Users/me/repo',
      state: 'ready',
    });

    expect(listPlanHostChoices(db, projectId, () => false)).toContainEqual({
      hostId: 'offline-laptop',
      name: 'Offline laptop',
      kind: 'runner',
      selectable: true,
      reason: 'Never connected',
    });
  });

  test('allows a registered host before its project location is ready', () => {
    createRunnerHost(db, { hostId: 'new-laptop', name: 'New laptop' });

    expect(listPlanHostChoices(db, projectId, () => false)).toContainEqual({
      hostId: 'new-laptop',
      name: 'New laptop',
      kind: 'runner',
      selectable: true,
      reason: 'Never connected',
    });
  });

  test('marks a link that conflicts with a required policy as unavailable', () => {
    createRunnerHost(db, { hostId: 'policy-host', name: 'Policy host' });
    createRunnerHost(db, { hostId: 'linked-host', name: 'Linked host' });
    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'required',
      hostId: 'policy-host',
    });
    setProjectHostLocation(db, {
      projectId,
      hostId: 'linked-host',
      path: '/Users/me/repo',
      state: 'ready',
    });

    expect(listPlanHostChoices(db, projectId, () => true)).toContainEqual({
      hostId: 'linked-host',
      name: 'Linked host',
      kind: 'runner',
      selectable: false,
      reason: 'Project requires host Policy host',
    });
  });

  test('keeps a saved missing host visible so the user can clear it', () => {
    expect(listPlanHostChoices(db, projectId, () => false, 'removed-host')).toContainEqual({
      hostId: 'removed-host',
      name: 'removed-host',
      kind: 'runner',
      selectable: false,
      reason: 'Host does not exist',
    });
  });
});
