import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { TimConfig } from '../configSchema.js';
import { adoptProject } from '../projects/project_management.js';
import { writeProjectUpdate } from '../sync/write_router.js';
import { openDatabase } from './database.js';
import { getOrCreateProject, getProjectById, type Project } from './project.js';
import { getProjectSetting, setProjectSetting } from './project_settings.js';

const config = { nodeId: 'test-node' } as TimConfig;
const REPOSITORY_ID = 'github.com__acme__app';

describe('the project agent of a new project', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  const stored = (project: Project): unknown => getProjectSetting(db, project.id, 'projectAgent');

  test('a new created project stores an enabled agent, or the opt-out', () => {
    const project = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' });
    const optOut = getOrCreateProject(db, 'github.com__acme__other', {
      origin: 'created',
      projectAgent: false,
    });

    expect(stored(project)).toEqual({ enabled: true });
    expect(stored(optOut)).toEqual({ enabled: false });
  });

  test('an import of existing projects and a discovered project store nothing', () => {
    const imported = getOrCreateProject(db, REPOSITORY_ID, {
      origin: 'created',
      projectAgent: null,
    });
    const discovered = getOrCreateProject(db, 'github.com__acme__other', { origin: 'discovered' });

    expect(stored(imported)).toBeNull();
    expect(stored(discovered)).toBeNull();
  });

  test('an existing created project does not change', () => {
    const project = getOrCreateProject(db, REPOSITORY_ID, {
      origin: 'created',
      projectAgent: null,
    });

    getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' });

    expect(stored(project)).toBeNull();
  });

  test('a project row without an origin does not get the default', () => {
    const project = getOrCreateProject(db, REPOSITORY_ID, { origin: 'discovered' });
    db.prepare('UPDATE project SET origin = NULL WHERE id = ?').run(project.id);

    getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' });

    expect(stored(project)).toBeNull();
  });

  describe('promotion of a discovered project', () => {
    let project: Project;

    beforeEach(() => {
      project = getOrCreateProject(db, REPOSITORY_ID, { origin: 'discovered' });
    });

    const promotions: Array<[string, () => Promise<unknown>]> = [
      ['a plan write', async () => getOrCreateProject(db, REPOSITORY_ID, { origin: 'created' })],
      [
        'a project update',
        () => writeProjectUpdate(db, config, project.uuid, { origin: 'created' }),
      ],
      ['an adoption', () => adoptProject(db, config, project)],
    ];

    test.each(promotions)('%s enables the agent', async (_name, promote) => {
      await promote();

      expect(getProjectById(db, project.id)!.origin).toBe('created');
      expect(stored(project)).toEqual({ enabled: true });
    });

    test.each(promotions)('%s keeps a stored setting', async (_name, promote) => {
      setProjectSetting(db, project.id, 'projectAgent', { enabled: false, provider: 'claude' });

      await promote();

      expect(stored(project)).toEqual({ enabled: false, provider: 'claude' });
    });

    test('an adoption can opt out', async () => {
      await adoptProject(db, config, project, { projectAgent: false });

      expect(stored(project)).toEqual({ enabled: false });
    });
  });

  test('a metadata change of a discovered project stores nothing', async () => {
    const project = getOrCreateProject(db, REPOSITORY_ID, { origin: 'discovered' });

    await writeProjectUpdate(db, config, project.uuid, { description: 'Text' });

    expect(stored(project)).toBeNull();
  });
});
