import { expect, test } from 'vitest';

import { buildBoardflowInboxChatPrompt } from './boardflow_inbox_chat.js';

test('the chat of a review request points to the pull request, not to a thread', () => {
  const prompt = buildBoardflowInboxChatPrompt(
    {
      title: 'Fix login',
      url: 'https://board.example.com/reviews/acme/app/42',
      threadId: null,
      issueIdentifier: null,
      summary: null,
      question: null,
      draftReply: null,
      contextNotes: null,
      pullRequest: {
        repository: 'acme/app',
        number: 42,
        githubUrl: 'https://github.com/Acme/App/pull/42',
      },
    },
    'Is the retry safe?'
  );
  expect(prompt).toContain('gh pr diff 42 --repo acme/app');
  expect(prompt).toContain('Is the retry safe?');
  expect(prompt).not.toContain('board thread');
});
