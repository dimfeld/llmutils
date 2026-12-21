import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import { createRunnerHost, deleteHost } from './host.js';
import {
  listRecentDirectories,
  MAX_RECENT_DIRECTORIES_PER_HOST,
  recordRecentDirectory,
} from './recent_directory.js';

describe('recent_directory', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  function paths(hostId: string, limit?: number): string[] {
    return listRecentDirectories(db, hostId, limit).map((row) => row.path);
  }

  test('lists recorded directories newest first', () => {
    recordRecentDirectory(db, 'laptop', '/a', new Date('2026-01-01T00:00:00Z'));
    recordRecentDirectory(db, 'laptop', '/b', new Date('2026-01-02T00:00:00Z'));
    expect(listRecentDirectories(db, 'laptop')).toEqual([
      { host_id: 'laptop', path: '/b', last_used_at: '2026-01-02T00:00:00.000Z' },
      { host_id: 'laptop', path: '/a', last_used_at: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  test('recording a known path again updates its time and moves it to the top', () => {
    const sameTime = new Date('2026-01-01T00:00:00Z');
    recordRecentDirectory(db, 'laptop', '/a', sameTime);
    recordRecentDirectory(db, 'laptop', '/b', sameTime);
    recordRecentDirectory(db, 'laptop', '/a', sameTime);
    expect(paths('laptop')).toEqual(['/a', '/b']);

    recordRecentDirectory(db, 'laptop', '/b', new Date('2026-02-01T00:00:00Z'));
    expect(listRecentDirectories(db, 'laptop')[0]).toEqual({
      host_id: 'laptop',
      path: '/b',
      last_used_at: '2026-02-01T00:00:00.000Z',
    });
    expect(paths('laptop')).toHaveLength(2);
  });

  test('keeps at most 20 rows per host and applies the list limit', () => {
    for (let i = 0; i < MAX_RECENT_DIRECTORIES_PER_HOST + 5; i++) {
      recordRecentDirectory(db, 'laptop', `/dir${i}`, new Date(Date.UTC(2026, 0, 1, 0, i)));
    }
    const all = paths('laptop', 100);
    expect(all).toHaveLength(MAX_RECENT_DIRECTORIES_PER_HOST);
    expect(all[0]).toBe('/dir24');
    expect(all.at(-1)).toBe('/dir5');
    expect(paths('laptop')).toHaveLength(10);
  });

  test('keeps the directories of each host apart', () => {
    recordRecentDirectory(db, 'laptop', '/laptop-dir');
    recordRecentDirectory(db, 'server', '/server-dir');
    expect(paths('laptop')).toEqual(['/laptop-dir']);
    expect(paths('server')).toEqual(['/server-dir']);
  });

  test('removing a host deletes its directories', () => {
    createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    createRunnerHost(db, { name: 'desktop', hostId: 'desktop' });
    recordRecentDirectory(db, 'laptop', '/a');
    recordRecentDirectory(db, 'desktop', '/b');

    expect(deleteHost(db, 'laptop')).toBe(true);
    expect(paths('laptop')).toEqual([]);
    expect(paths('desktop')).toEqual(['/b']);
  });
});
