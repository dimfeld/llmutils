import { describe, expect, test } from 'vitest';
import {
  boardflowIssueUrl,
  isBoardflowUrl,
  parseBoardflowIssueIdentifier,
  parseBoardflowUrl,
} from './identifiers.js';

describe('parseBoardflowUrl', () => {
  test('parses issue URLs and makes the key uppercase', () => {
    expect(parseBoardflowUrl('https://board.deviceflow.com/issues/bf-12')).toEqual({
      identifier: 'BF-12',
      origin: 'https://board.deviceflow.com',
    });
    expect(parseBoardflowUrl('http://localhost:5173/issues/BF-3/')).toEqual({
      identifier: 'BF-3',
      origin: 'http://localhost:5173',
    });
  });

  test('parses thread URLs, also with a message anchor', () => {
    expect(parseBoardflowUrl('https://board.deviceflow.com/threads/t_abc123def456#m_x')).toEqual({
      identifier: 't_abc123def456',
      origin: 'https://board.deviceflow.com',
    });
  });

  test('does not match GitHub, Linear or other URLs', () => {
    expect(parseBoardflowUrl('https://github.com/owner/repo/issues/12')).toBeNull();
    expect(parseBoardflowUrl('https://linear.app/acme/issue/TEAM-12/slug')).toBeNull();
    expect(parseBoardflowUrl('https://board.deviceflow.com/projects/p_abc')).toBeNull();
    expect(parseBoardflowUrl('BF-12')).toBeNull();
    expect(isBoardflowUrl('https://board.deviceflow.com/issues/BF-12')).toBe(true);
  });
});

describe('parseBoardflowIssueIdentifier', () => {
  test.each([
    ['BF-12', 'BF-12'],
    ['bf-12', 'BF-12'],
    ['12', '12'],
    ['#12', '12'],
    ['t_abc123def456', 't_abc123def456'],
    ['dan/fix-login-bf-12', 'BF-12'],
    ['123-fix-login-bf-12', 'BF-12'],
  ])('parses %s', (input, identifier) => {
    expect(parseBoardflowIssueIdentifier(input)?.identifier).toBe(identifier);
  });

  test('keeps the URL for URL input', () => {
    expect(parseBoardflowIssueIdentifier('https://board.deviceflow.com/issues/BF-12')).toEqual({
      identifier: 'BF-12',
      url: 'https://board.deviceflow.com/issues/BF-12',
    });
  });

  test('rejects other trackers and empty input', () => {
    expect(parseBoardflowIssueIdentifier('')).toBeNull();
    expect(parseBoardflowIssueIdentifier('https://github.com/o/r/issues/12')).toBeNull();
    expect(parseBoardflowIssueIdentifier('https://linear.app/acme/issue/TEAM-12')).toBeNull();
    expect(parseBoardflowIssueIdentifier('not an issue')).toBeNull();
  });
});

describe('boardflowIssueUrl', () => {
  test('builds the canonical issue URL', () => {
    expect(boardflowIssueUrl('https://board.deviceflow.com/', 'bf-12')).toBe(
      'https://board.deviceflow.com/issues/BF-12'
    );
  });
});
