import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import type { LaunchedChatRow } from '$tim/db/launched_chat.js';
import { TestSession } from '$lib/test-utils/test_session.js';

import { SessionManager } from './session_manager.js';
import {
  cutTextStart,
  deriveSessionState,
  LAUNCHED_CHAT_START_LIMIT_MS,
  readTurnHistory,
  type SessionToolState,
} from './session_tool_state.js';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

describe('session state for the session tools', () => {
  let db: Database;
  let manager: SessionManager;
  let session: TestSession;

  beforeEach(() => {
    db = openDatabase(':memory:');
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    session = new TestSession(manager, 'session-1', { chatId: 'chat-1' });
  });

  afterEach(() => {
    manager.stop();
    db.close(false);
  });

  function state(): SessionToolState {
    return deriveSessionState({
      session: manager.getStoredSession('session-1'),
      row: null,
      hostOnline: true,
      nowMs: NOW,
    });
  }

  function turns() {
    return readTurnHistory(manager.getStoredSession('session-1')!.messages);
  }

  test('follows a chat from its start to its end', () => {
    session.structured({ type: 'user_terminal_input', content: 'initial prompt' });
    expect(state()).toBe('starting');
    session.structured({ type: 'agent_session_start', executor: 'claude' });
    expect(state()).toBe('working');
    session.prompt('p1', 'Continue?');
    expect(state()).toBe('needs_input');
    session.answerPrompt('p1');
    session.endTurn('done');
    // Codex reports the token usage after the turn.
    session.structured({ type: 'token_usage', inputTokens: 1 });
    expect(state()).toBe('idle');
    session.userInput('more');
    expect(state()).toBe('working');
    session.disconnect();
    expect(state()).toBe('ended');
  });

  test('a nested tim command does not end the turn', () => {
    session.startAgent();
    session.structured({ type: 'agent_session_end', success: true, transportSource: 'tunnel' });
    expect(state()).toBe('working');
    expect(turns().completed).toEqual([]);
  });

  test('a command that is not a chat works until it ends', () => {
    session = new TestSession(manager, 'session-1', { command: 'agent' });
    expect(state()).toBe('working');
    manager.markHostOffline('session-1');
    expect(state()).toBe('host_offline');
  });

  test('uses the record when there is no session', () => {
    const row = { created_at: new Date(NOW).toISOString(), ended_at: null } as LaunchedChatRow;
    const derive = (changes: Partial<LaunchedChatRow>, hostOnline: boolean, ageMs: number) =>
      deriveSessionState({
        session: null,
        row: { ...row, ...changes },
        hostOnline,
        nowMs: NOW + ageMs,
      });
    expect(derive({}, true, 1000)).toBe('starting');
    expect(derive({}, false, 1000)).toBe('host_offline');
    expect(derive({}, true, LAUNCHED_CHAT_START_LIMIT_MS)).toBe('ended');
    expect(derive({ ended_at: row.created_at }, false, 1000)).toBe('ended');
  });

  test('the first input decides who started a turn', () => {
    session.startAgent();
    session.userInput('extra');
    session.endTurn('one');
    session.userInput('question');
    session.structured({ type: 'user_terminal_input', content: 'x', source: 'session' });
    session.endTurn('two');
    // No new input: Claude continues with the message that it queued.
    session.endTurn('three');

    expect(turns().completed.map(({ result, startedByUser }) => [result, startedByUser])).toEqual([
      ['one', false],
      ['two', true],
      ['three', false],
    ]);
  });

  test('cuts the start of a text and gives both counts', () => {
    expect(cutTextStart('short', 5)).toBe('short');
    expect(cutTextStart('0123456789', 4)).toBe(
      '[The text is cut at the start. This is the last 4 of 10 characters.]\n6789'
    );
    expect(cutTextStart('6789', 10, 100)).toContain('the last 4 of 100 characters');
    expect(cutTextStart('a😀b', 2)).toContain('the last 1 of 4 characters.]\nb');
  });
});
