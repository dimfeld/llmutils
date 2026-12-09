import { describe, expect, test } from 'vitest';
import {
  getIssueIdentifier,
  getIssueLinkLabel,
  getLinkedPlanIssueLinks,
  toIssueLinks,
} from './issue_links.js';

describe('issue_links', () => {
  test('getIssueIdentifier finds Linear and GitHub identifiers', () => {
    expect(getIssueIdentifier('https://linear.app/team/issue/abc-123/some-title')).toBe('ABC-123');
    expect(getIssueIdentifier('https://github.com/owner/repo/issues/45')).toBe('#45');
    expect(getIssueIdentifier('https://example.com/something')).toBeNull();
  });

  test('toIssueLinks removes duplicate and empty URLs', () => {
    expect(
      toIssueLinks([
        'https://github.com/owner/repo/issues/1',
        ' https://github.com/owner/repo/issues/1 ',
        '',
      ])
    ).toEqual([{ url: 'https://github.com/owner/repo/issues/1', identifier: '#1' }]);
  });

  test('getLinkedPlanIssueLinks merges the issues of all linked plans', () => {
    expect(
      getLinkedPlanIssueLinks([
        { issueUrls: ['https://linear.app/team/issue/ABC-1'] },
        {},
        { issueUrls: ['https://linear.app/team/issue/ABC-1', 'https://example.com/x'] },
      ])
    ).toEqual([
      { url: 'https://linear.app/team/issue/ABC-1', identifier: 'ABC-1' },
      { url: 'https://example.com/x', identifier: null },
    ]);
  });

  test('getIssueLinkLabel uses the identifier when there is one', () => {
    expect(getIssueLinkLabel({ url: 'x', identifier: 'ABC-1' })).toBe('View ABC-1');
    expect(getIssueLinkLabel({ url: 'x', identifier: null })).toBe('View Issue');
  });
});
