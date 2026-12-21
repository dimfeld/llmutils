import { beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { openDatabase } from './database.js';
import { getOrCreateProject } from './project.js';
import {
  deferTriageItem,
  finishTriageBotRun,
  getActiveTriageBotRun,
  getLastTriageBotRunStartedAt,
  getLatestTriageBotRun,
  getTriageDeferredItem,
  getTriageDeferredKeys,
  getTriageIgnoredKeys,
  ignoreTriageItem,
  listTriageCandidates,
  listTriageDeferredItems,
  listTriageIgnoredItems,
  removeTriageCandidate,
  replaceTriageCandidates,
  startTriageBotRun,
  undeferTriageItem,
  unignoreTriageItem,
} from './triage_bot.js';

describe('triage bot DB', () => {
  let db: Database;
  let projectId: number;
  let otherProjectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    otherProjectId = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id;
  });

  test('allows only one running run per project', () => {
    const runId = startTriageBotRun(db, projectId, 'manual');
    expect(runId).not.toBeNull();
    expect(startTriageBotRun(db, projectId, 'manual')).toBeNull();
    // A different project is not blocked.
    expect(startTriageBotRun(db, otherProjectId, 'manual')).not.toBeNull();

    expect(getActiveTriageBotRun(db, projectId)?.id).toBe(runId);
    expect(finishTriageBotRun(db, runId!, 'completed', { summary: 'done' })).toBe(true);
    // A second finish does nothing.
    expect(finishTriageBotRun(db, runId!, 'failed', { error: 'late' })).toBe(false);

    const latest = getLatestTriageBotRun(db, projectId);
    expect(latest).toMatchObject({ status: 'completed', summary: 'done', reason: 'manual' });
    expect(getActiveTriageBotRun(db, projectId)).toBeNull();
    expect(getLastTriageBotRunStartedAt(db, projectId)).toBe(latest?.started_at);
    expect(startTriageBotRun(db, projectId, 'interval')).not.toBeNull();
  });

  test('replaces candidates and ranks them in order', () => {
    const runId = startTriageBotRun(db, projectId, 'manual')!;
    replaceTriageCandidates(db, projectId, runId, [
      { source: 'github', itemKey: '1', url: 'u1', title: 'One', reason: 'r1' },
      { source: 'linear', itemKey: 'ENG-2', url: 'u2', title: 'Two', reason: null },
    ]);
    replaceTriageCandidates(db, otherProjectId, runId, [
      { source: 'github', itemKey: '9', url: null, title: 'Other', reason: null },
    ]);
    expect(listTriageCandidates(db, projectId).map((row) => [row.item_key, row.rank])).toEqual([
      ['1', 1],
      ['ENG-2', 2],
    ]);

    replaceTriageCandidates(db, projectId, runId, [
      {
        source: 'tim',
        itemKey: 'uuid-1',
        url: null,
        title: 'Plan',
        reason: null,
        details: { a: 1 },
      },
    ]);
    const rows = listTriageCandidates(db, projectId);
    expect(rows.map((row) => row.item_key)).toEqual(['uuid-1']);
    expect(JSON.parse(rows[0].details!)).toEqual({ a: 1 });
    expect(listTriageCandidates(db, otherProjectId)).toHaveLength(1);

    removeTriageCandidate(db, projectId, 'tim', 'uuid-1');
    expect(listTriageCandidates(db, projectId)).toEqual([]);
  });

  test('ignored items are hidden from the candidate list until unignored', () => {
    const runId = startTriageBotRun(db, projectId, 'manual')!;
    replaceTriageCandidates(db, projectId, runId, [
      { source: 'github', itemKey: '1', url: 'u1', title: 'One', reason: null },
      { source: 'github', itemKey: '2', url: 'u2', title: 'Two', reason: null },
    ]);

    ignoreTriageItem(db, {
      projectId,
      source: 'github',
      itemKey: '1',
      title: 'One',
      note: 'later',
    });
    expect(listTriageCandidates(db, projectId).map((row) => row.item_key)).toEqual(['2']);
    expect(getTriageIgnoredKeys(db, projectId)).toEqual(new Set(['github:1']));
    expect(getTriageIgnoredKeys(db, otherProjectId).size).toBe(0);

    // Ignoring again updates the note and keeps the title.
    ignoreTriageItem(db, { projectId, source: 'github', itemKey: '1', note: 'never' });
    expect(listTriageIgnoredItems(db, projectId)).toMatchObject([
      { item_key: '1', title: 'One', note: 'never' },
    ]);

    expect(unignoreTriageItem(db, projectId, 'github', '1')).toBe(true);
    expect(unignoreTriageItem(db, projectId, 'github', '1')).toBe(false);
    expect(listTriageCandidates(db, projectId).map((row) => row.item_key)).toEqual(['1', '2']);
  });

  test('deferred items keep their details across runs and are hidden from the candidates', () => {
    const firstRun = startTriageBotRun(db, projectId, 'manual')!;
    replaceTriageCandidates(db, projectId, firstRun, [
      { source: 'github', itemKey: '1', url: 'u1', title: 'One', reason: 'yours' },
      { source: 'github', itemKey: '2', url: 'u2', title: 'Two', reason: null },
    ]);
    deferTriageItem(db, {
      projectId,
      source: 'github',
      itemKey: '1',
      url: 'u1',
      title: 'One',
      reason: 'yours',
      details: { label: '#1', labels: ['bug'] },
      note: 'after the release',
    });
    expect(listTriageCandidates(db, projectId).map((row) => row.item_key)).toEqual(['2']);
    expect(getTriageDeferredKeys(db, projectId)).toEqual(new Set(['github:1']));
    expect(getTriageDeferredKeys(db, otherProjectId).size).toBe(0);

    // A later run replaces the candidates. The deferred item stays, with its own copy.
    finishTriageBotRun(db, firstRun, 'completed');
    const secondRun = startTriageBotRun(db, projectId, 'manual')!;
    replaceTriageCandidates(db, projectId, secondRun, []);
    const row = getTriageDeferredItem(db, projectId, 'github', '1');
    expect(row).toMatchObject({
      url: 'u1',
      title: 'One',
      reason: 'yours',
      note: 'after the release',
    });
    expect(JSON.parse(row!.details!)).toEqual({ label: '#1', labels: ['bug'] });

    expect(undeferTriageItem(db, projectId, 'github', '1')).toBe(true);
    expect(undeferTriageItem(db, projectId, 'github', '1')).toBe(false);
    expect(listTriageDeferredItems(db, projectId)).toEqual([]);
  });

  test('an item is never both ignored and deferred', () => {
    deferTriageItem(db, { projectId, source: 'linear', itemKey: 'ENG-1', url: null, title: 'A' });
    ignoreTriageItem(db, { projectId, source: 'linear', itemKey: 'ENG-1', title: 'A' });
    expect(getTriageDeferredKeys(db, projectId).size).toBe(0);
    expect(getTriageIgnoredKeys(db, projectId)).toEqual(new Set(['linear:ENG-1']));

    deferTriageItem(db, { projectId, source: 'linear', itemKey: 'ENG-1', url: null, title: 'A' });
    expect(getTriageIgnoredKeys(db, projectId).size).toBe(0);
    expect(getTriageDeferredKeys(db, projectId)).toEqual(new Set(['linear:ENG-1']));
  });
});
