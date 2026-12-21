import { describe, expect, test } from 'vitest';
import {
  formatSessionWindowTitle,
  projectChatLabel,
  sessionDisplayName,
} from './session_window_title.js';

describe('projectChatLabel', () => {
  test('labels chats with a chat ID as trunk chats', () => {
    expect(projectChatLabel({ projectChatId: 'abc' })).toBe('Trunk Chat');
    expect(formatSessionWindowTitle({ command: 'chat', projectChatId: 'abc' })).toBe('Trunk Chat');
  });

  test('labels trunk chats and directory chats by their kind', () => {
    expect(projectChatLabel({ projectChatId: 'abc', chatKind: 'trunk' })).toBe('Trunk Chat');
    expect(projectChatLabel({ projectChatId: 'abc', chatKind: 'directory' })).toBe('Chat');
    expect(
      formatSessionWindowTitle({ command: 'chat', projectChatId: 'abc', chatKind: 'directory' })
    ).toBe('Chat');
    expect(
      sessionDisplayName({
        command: 'chat',
        projectChatId: 'abc',
        chatKind: 'directory',
        customTitle: 'Notes',
      })
    ).toBe('Notes');
  });

  test('returns null for other sessions', () => {
    expect(projectChatLabel({})).toBeNull();
  });
});

describe('formatSessionWindowTitle', () => {
  test('includes the plan ID and title', () => {
    expect(
      formatSessionWindowTitle({ command: 'chat', planId: 42, planTitle: 'Build feature' })
    ).toBe('#42: Build feature');
  });

  test('includes the PR number and title', () => {
    expect(
      formatSessionWindowTitle({ command: 'chat', linkedPrNumber: 17, linkedPrTitle: 'Fix bug' })
    ).toBe('PR #17: Fix bug');
  });

  test('includes both identifiers when both are available', () => {
    expect(
      formatSessionWindowTitle({
        command: 'review',
        linkedPlanId: 42,
        linkedPlanTitle: 'Build feature',
        linkedPrNumber: 17,
        linkedPrTitle: 'Fix bug',
      })
    ).toBe('#42: Build feature · PR #17: Fix bug');
  });

  test('falls back to the command when no target metadata is available', () => {
    expect(formatSessionWindowTitle({ command: 'chat' })).toBe('chat');
  });
});

describe('custom session titles', () => {
  test('sessionDisplayName prefers the custom title', () => {
    expect(sessionDisplayName({ command: 'chat', customTitle: 'Auth work' })).toBe('Auth work');
    expect(sessionDisplayName({ command: 'chat', projectChatId: 'abc' })).toBe('Trunk Chat');
    expect(sessionDisplayName({ command: 'agent' })).toBe('agent');
  });

  test('formatSessionWindowTitle prefers the custom title over plan and PR', () => {
    expect(
      formatSessionWindowTitle({
        command: 'chat',
        planId: 42,
        planTitle: 'Build feature',
        customTitle: 'Auth work',
      })
    ).toBe('Auth work');
  });
});
