import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { TestSession } from '#lib/test-utils/test_session.js';
import { openDatabase } from '$tim/db/database.js';
import { insertLaunchedChat } from '$tim/db/launched_chat.js';

import { SessionManager } from './session_manager.js';

const LAPTOP = { hostId: 'laptop', hostName: 'Laptop' };

let db: Database;
let managers: SessionManager[];

function startServer(): SessionManager {
  const manager = new SessionManager(db, {
    autoPruneIntervalMs: 0,
    getServerHostId: () => 'server-node',
  });
  managers.push(manager);
  return manager;
}

function parentInSnapshot(manager: SessionManager, connectionId: string): string | null {
  const session = manager
    .getSessionSnapshot()
    .sessions.find((candidate) => candidate.connectionId === connectionId);
  if (!session) throw new Error(`No session ${connectionId}`);
  return session.parentChatId;
}

beforeEach(() => {
  db = openDatabase(':memory:');
  managers = [];
  insertLaunchedChat(db, { chatId: 'local', hostId: 'server-node', parentChatId: 'parent' });
  insertLaunchedChat(db, { chatId: 'remote', hostId: 'laptop', parentChatId: 'parent' });
});

afterEach(() => {
  for (const manager of managers) manager.stop();
  db.close(false);
});

test('the browser gets the parent in the update and the snapshot, also after a reconnect and a server restart', () => {
  const manager = startServer();
  const updates: Array<string | null> = [];
  manager.subscribe('session:update', ({ session }) => updates.push(session.parentChatId));

  const session = new TestSession(manager, 'c1', { chatId: 'local' });
  expect(updates.length).toBeGreaterThan(0);
  expect(new Set(updates)).toEqual(new Set(['parent']));
  expect(parentInSnapshot(manager, 'c1')).toBe('parent');

  session.disconnect();
  expect(parentInSnapshot(manager, 'c1')).toBe('parent');
  session.connect();
  expect(parentInSnapshot(manager, 'c1')).toBe('parent');

  session.loseServer();
  const restarted = startServer();
  session.connect(restarted);
  expect(parentInSnapshot(restarted, 'c1')).toBe('parent');
});

test('only a session on the host of the launch gets the parent', () => {
  const manager = startServer();
  new TestSession(manager, 'laptop:c1', { chatId: 'remote', host: LAPTOP });
  new TestSession(manager, 'laptop:c2', { chatId: 'local', host: LAPTOP });
  new TestSession(manager, 'c3', { chatId: 'remote' });
  new TestSession(manager, 'c4', { chatId: 'not-launched' });
  new TestSession(manager, 'c5');

  expect(parentInSnapshot(manager, 'laptop:c1')).toBe('parent');
  for (const id of ['laptop:c2', 'c3', 'c4', 'c5']) {
    expect(parentInSnapshot(manager, id)).toBeNull();
  }
});
