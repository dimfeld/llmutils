import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { TimConfig } from '../configSchema.js';
import { openDatabase } from '../db/database.js';
import { getPlansByProject, upsertPlanInTransaction } from '../db/plan.js';
import { getOrCreateProject, getProjectById, type Project } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import { formatProjectDeleteSummary } from '../sync/project_delete.js';
import { writeProjectSettingSet } from '../sync/write_router.js';
import {
  adoptProject,
  deleteProject,
  resolveProjectReference,
  setProjectArchived,
  updateProjectMetadata,
} from './project_management.js';

const config = { nodeId: 'test-node' } as TimConfig;

describe('project management services', () => {
  let db: Database;
  let notes: Project;
  let work: Project;

  beforeEach(() => {
    db = openDatabase(':memory:');
    notes = getOrCreateProject(db, 'github.com__example__notes', {
      origin: 'created',
      name: 'Notes',
    });
    work = getOrCreateProject(db, 'github.com__example__work', {
      origin: 'created',
      projectAgent: null,
      name: 'Work',
    });
    upsertPlanInTransaction(db, work.id, { uuid: crypto.randomUUID(), planId: 1, title: 'A plan' });
  });

  afterEach(() => {
    db.close(false);
  });

  function projectRows(): unknown[] {
    return db.prepare('SELECT * FROM project ORDER BY id').all();
  }

  describe('resolveProjectReference', () => {
    test('finds a project by ID, UUID, repository ID, and name in any letter case', () => {
      expect(resolveProjectReference(db, String(work.id))?.id).toBe(work.id);
      expect(resolveProjectReference(db, work.uuid)?.id).toBe(work.id);
      expect(resolveProjectReference(db, 'github.com__example__work')?.id).toBe(work.id);
      expect(resolveProjectReference(db, 'wOrK')?.id).toBe(work.id);
      expect(resolveProjectReference(db, 'NOTES')?.id).toBe(notes.id);
    });

    test('falls back to the name when a numeric reference is not a project ID', async () => {
      const renamed = await updateProjectMetadata(db, config, notes, { name: '2024' });
      expect(resolveProjectReference(db, '2024')?.id).toBe(renamed.id);
    });

    test('returns null for an unknown reference', () => {
      expect(resolveProjectReference(db, 'missing')).toBeNull();
      expect(resolveProjectReference(db, '999')).toBeNull();
      expect(resolveProjectReference(db, '  ')).toBeNull();
    });
  });

  describe('updateProjectMetadata', () => {
    test('renames a project and keeps its identity and plans', async () => {
      const updated = await updateProjectMetadata(db, config, work, {
        name: '  Day Job  ',
        description: 'Things for work',
      });

      expect(updated).toMatchObject({
        id: work.id,
        uuid: work.uuid,
        repository_id: work.repository_id,
        name: 'Day Job',
        description: 'Things for work',
      });
      expect(getPlansByProject(db, work.id)).toHaveLength(1);
      expect(resolveProjectReference(db, 'day job')?.id).toBe(work.id);
    });

    test('an empty description clears it', async () => {
      const withDescription = await updateProjectMetadata(db, config, work, {
        description: 'Something',
      });
      expect(withDescription.description).toBe('Something');

      const cleared = await updateProjectMetadata(db, config, withDescription, {
        description: '   ',
      });
      expect(cleared.description).toBeNull();
      expect(cleared.name).toBe('Work');
    });

    test('refuses a name that another project uses, in any letter case', async () => {
      const before = projectRows();
      await expect(updateProjectMetadata(db, config, work, { name: 'notes' })).rejects.toThrow(
        'Project name "notes" is already in use by project "Notes"'
      );
      expect(projectRows()).toEqual(before);
    });

    test('refuses an empty name and does not change the description either', async () => {
      const before = projectRows();
      await expect(
        updateProjectMetadata(db, config, work, { name: '  ', description: 'new' })
      ).rejects.toThrow('must not be empty');
      expect(projectRows()).toEqual(before);
    });

    test('allows a change of letter case on the same project', async () => {
      const updated = await updateProjectMetadata(db, config, work, { name: 'WORK' });
      expect(updated.name).toBe('WORK');
    });
  });

  describe('setProjectArchived', () => {
    test('archives once, keeps the first time, and unarchives', async () => {
      const archived = await setProjectArchived(db, config, work, true);
      expect(archived.archived_at).toEqual(expect.any(String));

      const again = await setProjectArchived(db, config, archived, true);
      expect(again.archived_at).toBe(archived.archived_at);

      const unarchived = await setProjectArchived(db, config, again, false);
      expect(unarchived.archived_at).toBeNull();
      expect(getPlansByProject(db, work.id)).toHaveLength(1);
    });
  });

  describe('adoptProject', () => {
    test('sets the origin and gives a default name with a suffix when it is in use', async () => {
      getOrCreateProject(db, 'github.com__someone__tool', {
        origin: 'created',
        name: 'someone/tool',
      });
      const discovered = getOrCreateProject(db, 'gitlab.com__someone__tool', {
        origin: 'discovered',
      });
      expect(discovered.name).toBeNull();

      const adopted = await adoptProject(db, config, discovered);
      expect(adopted).toMatchObject({ origin: 'created', name: 'someone/tool 2' });
    });

    test('uses the folder name for a local project', async () => {
      const discovered = getOrCreateProject(db, `local__${crypto.randomUUID()}`, {
        origin: 'discovered',
      });
      recordWorkspace(db, {
        projectId: discovered.id,
        workspacePath: '/tmp/some/notes-dir',
        workspaceType: 'primary',
      });

      const adopted = await adoptProject(db, config, discovered);
      expect(adopted.name).toBe('notes-dir');
    });

    test('uses a given name and keeps the archive state', async () => {
      const discovered = getOrCreateProject(db, 'github.com__example__misc', {
        origin: 'discovered',
      });
      const archived = await setProjectArchived(db, config, discovered, true);

      const adopted = await adoptProject(db, config, archived, { name: 'Misc' });
      expect(adopted).toMatchObject({
        origin: 'created',
        name: 'Misc',
        archived_at: archived.archived_at,
      });
    });

    test('refuses a given name that is in use and keeps the project discovered', async () => {
      const discovered = getOrCreateProject(db, 'github.com__example__misc', {
        origin: 'discovered',
      });
      const before = projectRows();

      await expect(adoptProject(db, config, discovered, { name: 'WORK' })).rejects.toThrow(
        'already in use'
      );
      expect(projectRows()).toEqual(before);
      expect(getProjectById(db, discovered.id)?.origin).toBe('discovered');
    });

    test('does nothing for a created project', async () => {
      const before = projectRows();
      const result = await adoptProject(db, config, work, { name: 'Other' });
      expect(result).toEqual(work);
      expect(projectRows()).toEqual(before);
    });
  });

  describe('deleteProject', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-delete-'));
    });

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    test('removes the database records and keeps files on disk', async () => {
      const projectDir = path.join(tempDir, 'work');
      await fs.mkdir(path.join(projectDir, '.tim', 'plans'), { recursive: true });
      const planFile = path.join(projectDir, '.tim', 'plans', '1.plan.md');
      await fs.writeFile(planFile, '# plan\n');
      recordWorkspace(db, {
        projectId: work.id,
        workspacePath: projectDir,
        workspaceType: 'primary',
      });
      await writeProjectSettingSet(db, config, work.id, 'color', '#123456', 'latest');

      const summary = await deleteProject(db, config, work);

      expect(summary).toMatchObject({ plans: 1, workspaces: 1, settings: 1, filesKept: true });
      expect(getProjectById(db, work.id)).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS count FROM plan').get()).toEqual({ count: 0 });
      expect(db.prepare('SELECT COUNT(*) AS count FROM workspace').get()).toEqual({ count: 0 });
      expect(await fs.readFile(planFile, 'utf8')).toBe('# plan\n');
      expect(formatProjectDeleteSummary(summary).join('\n')).toContain(
        'Files on disk (checkouts, plan files, and project directories) are not removed.'
      );
      // The other project is not touched.
      expect(getProjectById(db, notes.id)).not.toBeNull();
    });
  });
});
