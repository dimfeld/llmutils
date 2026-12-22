import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import { createRunnerHost, deleteHost } from './host.js';
import {
  claimEndNotice,
  claimTurnNotice,
  clearLaunchedChatEnded,
  deleteLaunchedChat,
  getLaunchedChat,
  insertLaunchedChat,
  LAUNCHED_CHAT_RETENTION_MS,
  listChildLaunchedChats,
  markLaunchedChatEnded,
  recordLaunchedChatResult,
  claimPromptNotice,
  listRunningLaunchedChats,
  restoreEndNotice,
  restorePromptNotice,
  restoreTurnNotice,
  type SessionAccess,
} from './launched_chat.js';
import { getOrCreateProject } from './project.js';

describe('launched_chat', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  test('stores the parent, host, project, title, and access level', () => {
    const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
    insertLaunchedChat(
      db,
      {
        chatId: 'chat',
        parentChatId: 'parent',
        hostId: 'laptop',
        projectId: project.id,
        title: 'Notes',
        sessionAccess: 'children',
      },
      new Date('2026-01-01T00:00:00Z')
    );
    expect(getLaunchedChat(db, 'chat')).toEqual({
      chat_id: 'chat',
      parent_chat_id: 'parent',
      host_id: 'laptop',
      project_id: project.id,
      title: 'Notes',
      session_access: 'children',
      created_at: '2026-01-01T00:00:00.000Z',
      ended_at: null,
      last_result: null,
      last_result_characters: null,
      last_result_seq: null,
      notified_seq: 0,
      notified_prompts: [],
      end_notified: 0,
    });

    db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
    expect(getLaunchedChat(db, 'chat')?.project_id).toBeNull();
    deleteLaunchedChat(db, 'chat');
    expect(getLaunchedChat(db, 'chat')).toBeNull();
  });

  test('refuses an unknown access level', () => {
    expect(() =>
      insertLaunchedChat(db, {
        chatId: 'chat',
        hostId: null,
        sessionAccess: 'everything' as SessionAccess,
      })
    ).toThrow('Invalid session access level: everything');
    expect(getLaunchedChat(db, 'chat')).toBeNull();
  });

  test('lists only the children of a parent, oldest first', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    insertLaunchedChat(db, { chatId: 'z-first', parentChatId: 'parent', hostId: null }, now);
    insertLaunchedChat(db, { chatId: 'a-second', parentChatId: 'parent', hostId: null }, now);
    insertLaunchedChat(db, { chatId: 'other', parentChatId: 'other-parent', hostId: null }, now);
    insertLaunchedChat(db, { chatId: 'parent', hostId: null, sessionAccess: 'all' }, now);
    expect(listChildLaunchedChats(db, 'parent').map((row) => row.chat_id)).toEqual([
      'z-first',
      'a-second',
    ]);
  });

  test('an insert deletes only the rows that ended before the retention time', () => {
    const now = new Date('2026-03-01T00:00:00Z');
    const cutoff = now.getTime() - LAUNCHED_CHAT_RETENTION_MS;
    const created = new Date('2025-01-01T00:00:00Z');
    for (const chatId of ['old', 'at-limit', 'running']) {
      insertLaunchedChat(db, { chatId, hostId: null }, created);
    }
    markLaunchedChatEnded(db, 'old', new Date(cutoff - 1));
    markLaunchedChatEnded(db, 'at-limit', new Date(cutoff));

    insertLaunchedChat(db, { chatId: 'new', hostId: null }, now);
    expect(getLaunchedChat(db, 'old')).toBeNull();
    expect(getLaunchedChat(db, 'at-limit')).not.toBeNull();
    expect(getLaunchedChat(db, 'running')).not.toBeNull();
  });

  test('rows stay when their host is removed', () => {
    createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    insertLaunchedChat(db, { chatId: 'chat', hostId: 'laptop' });
    deleteHost(db, 'laptop');
    expect(getLaunchedChat(db, 'chat')?.host_id).toBe('laptop');
  });

  test('keeps the newest result', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    recordLaunchedChatResult(db, 'chat', { text: 'second', seq: 20 });
    recordLaunchedChatResult(db, 'chat', { text: 'first', seq: 10 });
    expect(getLaunchedChat(db, 'chat')).toMatchObject({
      last_result: 'second',
      last_result_characters: 6,
      last_result_seq: 20,
    });

    recordLaunchedChatResult(db, 'chat', { text: `${'x'.repeat(60_000)}end`, seq: 30 });
    const row = getLaunchedChat(db, 'chat');
    expect(row?.last_result).toHaveLength(50_000);
    expect(row?.last_result?.endsWith('end')).toBe(true);
    expect(row?.last_result_characters).toBe(60_003);
  });

  test('a prompt notice is claimed one time for each request ID and can be restored', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(claimPromptNotice(db, 'chat', 'p1')).toBe(true);
    expect(claimPromptNotice(db, 'chat', 'p2')).toBe(true);
    expect(claimPromptNotice(db, 'chat', 'p1')).toBe(false);
    restorePromptNotice(db, 'chat', 'p1');
    expect(getLaunchedChat(db, 'chat')?.notified_prompts).toEqual(['p2']);
    expect(claimPromptNotice(db, 'chat', 'p1')).toBe(true);
    expect(claimPromptNotice(db, 'missing', 'p1')).toBe(false);
  });

  test('lists the chats that did not end', () => {
    insertLaunchedChat(db, { chatId: 'ended', hostId: null });
    insertLaunchedChat(db, { chatId: 'running', hostId: 'laptop' });
    markLaunchedChatEnded(db, 'ended');
    expect(listRunningLaunchedChats(db).map((row) => row.chat_id)).toEqual(['running']);
  });

  test('a turn notice is claimed one time and can be restored', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(claimTurnNotice(db, 'chat', 10)).toBe(true);
    expect(claimTurnNotice(db, 'chat', 10)).toBe(false);
    expect(claimTurnNotice(db, 'chat', 9)).toBe(false);
    expect(claimTurnNotice(db, 'missing', 10)).toBe(false);

    expect(restoreTurnNotice(db, 'chat', 10, 0)).toBe(true);
    expect(claimTurnNotice(db, 'chat', 10)).toBe(true);

    // A newer claim is not undone by the failure of an older send.
    expect(claimTurnNotice(db, 'chat', 20)).toBe(true);
    expect(restoreTurnNotice(db, 'chat', 10, 0)).toBe(false);
    expect(getLaunchedChat(db, 'chat')?.notified_seq).toBe(20);
  });

  test('an end notice needs a recorded end and is claimed one time', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(claimEndNotice(db, 'chat')).toBe(false);

    const endedAt = new Date('2026-01-02T00:00:00Z');
    expect(markLaunchedChatEnded(db, 'chat', endedAt)).toBe(true);
    expect(markLaunchedChatEnded(db, 'chat')).toBe(false);
    expect(getLaunchedChat(db, 'chat')?.ended_at).toBe(endedAt.toISOString());

    expect(claimEndNotice(db, 'chat')).toBe(true);
    expect(claimEndNotice(db, 'chat')).toBe(false);
    restoreEndNotice(db, 'chat');
    expect(claimEndNotice(db, 'chat')).toBe(true);
  });

  test('a chat that connects again can end again with a new notice', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(clearLaunchedChatEnded(db, 'chat')).toBe(false);
    markLaunchedChatEnded(db, 'chat');
    claimEndNotice(db, 'chat');

    expect(clearLaunchedChatEnded(db, 'chat')).toBe(true);
    expect(getLaunchedChat(db, 'chat')).toMatchObject({ ended_at: null, end_notified: 0 });
    markLaunchedChatEnded(db, 'chat');
    expect(claimEndNotice(db, 'chat')).toBe(true);
  });
});
