import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { PlanServerUnavailableError, type PlanServerClient } from '../plan_server/client.js';
import { attachPlanServer } from '../plan_server/mode.js';
import { openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { listPrFixItems, storePrFixItems } from '../db/pr_fix_item.js';
import {
  addFixturePr,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '../shepherd_bot/test_fixtures.js';
import { recordPrFixItems } from './pr_fix_items.js';

describe('recordPrFixItems with a plan server', () => {
  let server: PlanServerFixture;
  let db: ReturnType<typeof openDatabase>;
  const prUrl = fixturePrUrl(21);

  beforeEach(async () => {
    server = new PlanServerFixture();
    db = openDatabase(':memory:');
    const project = getOrCreateProject(db, 'github.com__example__repo', {
      origin: 'created',
      name: 'Fixture repo',
    });
    await server.adoptLocalData(db);
    addFixturePr(db, 21, { reviewThreads: [unresolvedThread('thread-21')] });
    addFixturePr(server.db, 21, { reviewThreads: [unresolvedThread('thread-21')] });
    void project;
  });

  afterEach(() => {
    db.close(false);
    server.close();
  });

  test('writes to the server before the local database', async () => {
    const entry = {
      sourceKey: 'thread:thread-21',
      itemNumber: 1,
      outcome: 'fixed',
      title: 'Rename the field',
      action: 'Renamed the field',
      fixBranch: 'feature-21',
    };

    await recordPrFixItems(db, prUrl, { items: [entry] });

    expect(listPrFixItems(server.db, prUrl)).toMatchObject([
      { source_key: entry.sourceKey, item_number: 1, outcome: 'fixed', title: entry.title },
    ]);
    expect(listPrFixItems(db, prUrl)).toMatchObject([
      { source_key: entry.sourceKey, item_number: 1, outcome: 'fixed', title: entry.title },
    ]);
  });

  test('stores nothing locally after a failed server write, then succeeds on the same command', async () => {
    attachPlanServer(db, {
      getPrState: async () => ({ ok: true, prs: [] }),
      writePrFixItems: async () => {
        throw new PlanServerUnavailableError('The tim server is unavailable.', {
          mayHaveBeenSaved: false,
        });
      },
    } as PlanServerClient);
    const entry = {
      sourceKey: 'thread:thread-21',
      itemNumber: 1,
      outcome: 'needs_decision',
      title: 'Choose a name',
      originalText: 'Rename this field.',
      options: ['A: Rename it', 'B: Keep it'],
      recommendation: 'A',
      fixBranch: 'feature-21',
    };

    await expect(recordPrFixItems(db, prUrl, { items: [entry] })).rejects.toThrow(
      'No items were recorded on this machine. Run the same command again'
    );
    expect(listPrFixItems(db, prUrl)).toEqual([]);
    expect(listPrFixItems(server.db, prUrl)).toEqual([]);

    server.attach(db);
    await recordPrFixItems(db, prUrl, { items: [entry] });
    expect(listPrFixItems(db, prUrl)).toMatchObject([{ outcome: 'needs_decision' }]);
    expect(listPrFixItems(server.db, prUrl)).toMatchObject([{ outcome: 'needs_decision' }]);
  });

  test('updateItems changes only the named item on the server', async () => {
    storePrFixItems(server.db, prUrl, [
      fixtureDecision('thread-21', { itemNumber: 1, title: 'Old title' }),
      fixtureDecision('thread-21', { itemNumber: 2, title: 'Keep this item' }),
    ]);
    await recordPrFixItems(
      db,
      prUrl,
      {
        items: [
          {
            sourceKey: 'thread:thread-21',
            itemNumber: 1,
            outcome: 'fixed',
            title: 'Updated title',
            action: 'Applied the selected change',
            fixBranch: 'feature-21',
          },
        ],
      },
      { updateItems: true }
    );

    expect(listPrFixItems(server.db, prUrl)).toMatchObject([
      { item_number: 1, title: 'Updated title', outcome: 'fixed' },
      { item_number: 2, title: 'Keep this item', outcome: 'needs_decision' },
    ]);
  });
});
