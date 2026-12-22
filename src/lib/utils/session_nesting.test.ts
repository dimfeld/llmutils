import { describe, expect, test } from 'vitest';

import type { SessionData, SessionGroup, SessionStatus } from '$lib/types/session.js';

import { findParentSession, listChildSessions, nestChildSessions } from './session_nesting.js';

/** A session whose chat ID is its connection ID, unless `chatId` is set. */
function session(
  connectionId: string,
  parentChatId: string | null = null,
  options: { chatId?: string; status?: SessionStatus; hostId?: string } = {}
): SessionData {
  return {
    connectionId,
    sessionInfo: { command: 'chat', projectChatId: options.chatId ?? connectionId },
    pty: false,
    status: options.status ?? 'active',
    hostId: options.hostId ?? null,
    hostName: null,
    parentChatId,
    projectId: null,
    planContent: null,
    planTasks: [],
    processTree: [],
    messages: [],
    activePrompts: [],
    isReplaying: false,
    groupKey: '',
    connectedAt: '2026-01-01T00:00:00.000Z',
    disconnectedAt: null,
  };
}

function group(groupKey: string, ...sessions: SessionData[]): SessionGroup {
  return { groupKey, label: groupKey, projectId: null, sessions, nestingLevels: new Map() };
}

/** Each group with its sessions. A `>` shows each nesting level. */
function nest(...groups: SessionGroup[]): Record<string, string[]> {
  const result = nestChildSessions(groups, (a, b) => a.connectionId.localeCompare(b.connectionId));
  return Object.fromEntries(
    result.map(({ groupKey, sessions, nestingLevels }) => [
      groupKey,
      sessions.map((s) => '>'.repeat(nestingLevels.get(s.connectionId) ?? 0) + s.connectionId),
    ])
  );
}

describe('nestChildSessions', () => {
  test('puts children directly below their parent, with their own children', () => {
    expect(
      nest(
        group('a', session('c2', 'p'), session('p'), session('x'), session('c1', 'p')),
        group('b', session('g', 'c1'))
      )
    ).toEqual({ a: ['p', '>c1', '>>g', '>c2', 'x'] });
  });

  test('moves a child from another project and host, and removes only an empty group', () => {
    expect(
      nest(
        group('a', session('p')),
        group('b', session('c1', 'p', { hostId: 'laptop' })),
        group('c', session('c2', 'p'), session('x'))
      )
    ).toEqual({ a: ['p', '>c1', '>c2'], c: ['x'] });
  });

  test('a child without its parent in the list stays in its own group', () => {
    // The user dismissed the parent, or it was never in the list.
    expect(nest(group('a', session('x')), group('b', session('c', 'dismissed')))).toEqual({
      a: ['x'],
      b: ['c'],
    });
  });

  test('uses the running session when a chat ID also has an ended one', () => {
    const ended = session('old', null, { chatId: 'p', status: 'offline' });
    const running = session('new', null, { chatId: 'p' });
    expect(nest(group('a', ended, running, session('c', 'p')))).toEqual({
      a: ['old', 'new', '>c'],
    });
  });

  test('a cycle loses no session', () => {
    expect(
      nest(
        group('a', session('one', 'two'), session('self', 'self')),
        group('b', session('two', 'one'), session('below', 'two'), session('x'))
      )
    ).toEqual({ a: ['one', '>two', '>>below', 'self'], b: ['x'] });
  });
});

test('finds the parent and the children of a session', () => {
  const parent = session('p');
  const child = session('c', 'p');
  const noChatId: SessionData = { ...session('n'), sessionInfo: { command: 'agent' } };
  const all = [child, noChatId, parent];
  expect(findParentSession(child, all)).toBe(parent);
  expect(findParentSession(child, [child])).toBeNull();
  expect(findParentSession(parent, all)).toBeNull();
  expect(listChildSessions(parent, all)).toEqual([child]);
  expect(listChildSessions(noChatId, all)).toEqual([]);
});
