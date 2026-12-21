import { beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { openDatabase } from '../db/database.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { prepareTriageBotPrompt } from './triage_bot.js';

describe('prepareTriageBotPrompt', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  test('returns no prompt when no items exist', async () => {
    const result = await prepareTriageBotPrompt(db, projectId, {
      sources: { tim: true, github: false, linear: false },
    });
    expect(result.prompt).toBeNull();
    expect(result.collected.items).toEqual([]);
  });

  test('builds the prompt from the items and reports failed sources', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: '00000000-0000-4000-8000-000000000001',
      planId: 1,
      title: 'Ready plan',
      status: 'pending',
    });
    const result = await prepareTriageBotPrompt(
      db,
      projectId,
      { sources: { tim: true, github: true, linear: false } },
      {
        fetchers: {
          github: async () => {
            throw new Error('no token');
          },
        },
      }
    );
    expect(result.sourceErrors).toEqual(['Could not load github items: no token']);
    expect(result.prompt).toContain('tim:00000000-0000-4000-8000-000000000001');
    expect(result.prompt).toContain('owner/repo');
  });
});
