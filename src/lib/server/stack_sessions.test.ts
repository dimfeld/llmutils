import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { addFixturePr, fixturePrUrl } from '$tim/shepherd_bot/test_fixtures.js';

import { resetLaunchLockState, setPrLaunchLock } from './launch_lock.js';
import { getStackActivity, isStackBusy, stackUrlsForPr } from './stack_sessions.js';

describe('stack sessions', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    addFixturePr(db, 1);
    addFixturePr(db, 2, { base: 'feature-1' });
    addFixturePr(db, 3);
  });

  afterEach(() => {
    resetLaunchLockState();
    db.close(false);
  });

  function urlsOf(prNumber: number): string[] {
    return stackUrlsForPr(db, getPrStatusByUrl(db, fixturePrUrl(prNumber))!.status);
  }

  /** A session manager with one active session. */
  function managerWith(
    prUrl: string,
    command: string
  ): NonNullable<Parameters<typeof getStackActivity>[1]> {
    return {
      hasActiveSessionForPr: (url, commands) =>
        url === prUrl && (commands ?? []).includes(command)
          ? { active: true, connectionId: 'conn-1' }
          : { active: false },
    };
  }

  test('gives the PRs of the open stack', () => {
    expect(urlsOf(1)).toEqual([fixturePrUrl(1), fixturePrUrl(2)]);
    expect(urlsOf(3)).toEqual([fixturePrUrl(3)]);
    addFixturePr(db, 3, { state: 'merged' });
    expect(urlsOf(3)).toEqual([fixturePrUrl(3)]);
  });

  test.each(['pr-decide', 'pr-fix', 'ci-fix', 'pr-rebase', 'autoreview'])(
    'a running %s session makes the whole stack busy',
    (command) => {
      const manager = managerWith(fixturePrUrl(2), command);
      expect(getStackActivity(urlsOf(1), manager)).toEqual({ busy: true, connectionId: 'conn-1' });
      expect(isStackBusy(urlsOf(3), manager)).toBe(false);
    }
  );

  test('a chat does not make the stack busy', () => {
    expect(isStackBusy(urlsOf(1), managerWith(fixturePrUrl(2), 'chat'))).toBe(false);
  });

  test('a starting session makes the stack busy, but has no connection', () => {
    setPrLaunchLock(fixturePrUrl(2));
    expect(getStackActivity(urlsOf(1), null)).toEqual({ busy: true });
    expect(isStackBusy(urlsOf(3), null)).toBe(false);
  });
});
