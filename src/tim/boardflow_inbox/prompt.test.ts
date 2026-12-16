import { describe, expect, test } from 'vitest';

import type { BoardflowThreadDetail } from '../../common/boardflow/api.js';
import { buildBoardflowInboxPrompt, parseBoardflowInboxOutput } from './prompt.js';

function makeThread(messageCount: number): BoardflowThreadDetail {
  const author = {
    id: 'a_alice',
    type: 'person',
    display_name: 'Alice',
    person: { id: 'u_alice', display_name: 'Alice', handle: 'alice' },
    label: 'Alice',
  };
  return {
    id: 't_q1',
    title: 'How do retries work?',
    url: 'https://board.example.com/threads/t_q1',
    category: 'question',
    author,
    project: null,
    labels: [],
    issue: null,
    created_at: '2026-12-01T00:00:00Z',
    last_activity_at: '2026-12-01T00:00:00Z',
    version: 1,
    messages: Array.from({ length: messageCount }, (_, index) => ({
      id: `m_${index}`,
      thread_id: 't_q1',
      position: index,
      author,
      body: `Message body ${index}`,
      created_at: '2026-12-01T00:00:00Z',
      edited_at: null,
      url: `https://board.example.com/threads/t_q1#m_${index}`,
    })),
    messages_truncated: false,
    relationships: [],
  };
}

describe('buildBoardflowInboxPrompt', () => {
  test('has the instructions of the user and the last draft, but no draft without instructions', () => {
    const context = {
      repository: 'owner/repo',
      trunkRef: 'origin/main',
      thread: makeThread(1),
      items: [],
      previousDraft: 'Yes, we can do it this week.',
    };
    const prompt = buildBoardflowInboxPrompt({ ...context, instructions: ' Offer next week ' });
    expect(prompt).toContain('\nOffer next week\n');
    expect(prompt).toContain('Yes, we can do it this week.');
    expect(buildBoardflowInboxPrompt(context)).not.toContain('Yes, we can do it this week.');
  });

  test('marks the messages of the inbox items as new and keeps only the newest messages', () => {
    const prompt = buildBoardflowInboxPrompt({
      repository: 'owner/repo',
      trunkRef: 'origin/main',
      thread: makeThread(45),
      items: [
        {
          reason: 'mention',
          actor_label: 'Alice',
          excerpt: null,
          board_created_at: '2026-12-01T00:00:00Z',
          message_id: 'm_44',
        },
      ],
    });
    expect(prompt).toContain('Message body 44');
    expect(prompt).toContain('Message body 5');
    expect(prompt).not.toContain('Message body 4\n');
    expect(prompt).toMatch(/5 older messages/);
    const newMarkers = prompt.match(/\[NEW\]/g) ?? [];
    expect(newMarkers).toHaveLength(1);
    expect(prompt).toContain('origin/main');
  });
  test('includes the linked pull requests and the issue key for the branch search', () => {
    const thread = makeThread(1);
    thread.issue = { identifier: 'BF-12', status: 'in_progress' };
    const prompt = buildBoardflowInboxPrompt({
      repository: 'owner/repo',
      trunkRef: 'origin/main',
      thread,
      items: [],
      issuePullRequests: [
        {
          url: 'https://github.com/owner/repo/pull/77',
          state: 'open',
          relation: 'closing',
          source: 'auto',
        },
      ],
    });
    expect(prompt).toContain('https://github.com/owner/repo/pull/77 (open, closing)');
    expect(prompt).toContain('fix-login-bf-12');
  });
});

describe('parseBoardflowInboxOutput', () => {
  test('reads the last fenced JSON block', () => {
    const text = [
      'I looked at the code.',
      '```json',
      '{"summary": "old"}',
      '```',
      'Final:',
      '```json',
      JSON.stringify({
        summary: 'Alice asks about retries.',
        question: 'Do we retry on 503?',
        draftReply: 'Yes, three times with backoff.',
        contextNotes: 'src/http/retry.ts',
        needsReply: true,
      }),
      '```',
    ].join('\n');
    expect(parseBoardflowInboxOutput(text)).toEqual({
      summary: 'Alice asks about retries.',
      question: 'Do we retry on 503?',
      draftReply: 'Yes, three times with backoff.',
      contextNotes: 'src/http/retry.ts',
      needsReply: true,
    });
  });

  test('turns empty text into null and derives needsReply from the draft', () => {
    expect(
      parseBoardflowInboxOutput(
        JSON.stringify({ summary: 'FYI only', question: ' ', draftReply: null, contextNotes: '' })
      )
    ).toEqual({
      summary: 'FYI only',
      question: null,
      draftReply: null,
      contextNotes: null,
      needsReply: false,
    });
    expect(
      parseBoardflowInboxOutput(JSON.stringify({ summary: 's', draftReply: 'Sure' })).needsReply
    ).toBe(true);
  });

  test('throws when there is no valid object', () => {
    expect(() => parseBoardflowInboxOutput('no json here')).toThrow(/valid output object/);
    expect(() => parseBoardflowInboxOutput('{"question": "x"}')).toThrow(/valid output object/);
  });
});
