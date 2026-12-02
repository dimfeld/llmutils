import { describe, expect, test } from 'vitest';
import {
  configForIssueSpec,
  detectIssueTrackerFromUrl,
  getBoardflowIssuePrefix,
  getProjectIssueTrackerTypes,
  projectUsesIssueTracker,
  resolveIssueTrackerTypeForSpec,
} from './routing.js';

describe('getProjectIssueTrackerTypes', () => {
  test('defaults to GitHub', () => {
    expect(getProjectIssueTrackerTypes({})).toEqual(['github']);
  });

  test('puts the default first and removes duplicates', () => {
    expect(
      getProjectIssueTrackerTypes({
        issueTracker: 'linear',
        additionalIssueTrackers: ['boardflow', 'linear'],
      })
    ).toEqual(['linear', 'boardflow']);
    expect(projectUsesIssueTracker({ additionalIssueTrackers: ['linear'] }, 'linear')).toBe(true);
    expect(projectUsesIssueTracker({ issueTracker: 'linear' }, 'boardflow')).toBe(false);
  });
});

describe('getBoardflowIssuePrefix', () => {
  test('uses BF unless the config sets a prefix', () => {
    expect(getBoardflowIssuePrefix({})).toBe('BF');
    expect(getBoardflowIssuePrefix({ boardflow: { issuePrefix: 'dev' } })).toBe('DEV');
  });
});

describe('detectIssueTrackerFromUrl', () => {
  test.each([
    ['https://board.deviceflow.com/issues/BF-12', 'boardflow'],
    ['https://board.deviceflow.com/threads/t_abc123def456', 'boardflow'],
    ['https://linear.app/acme/issue/DF-123/some-slug', 'linear'],
    ['https://github.com/owner/repo/issues/42', 'github'],
    ['BF-12', null],
    ['https://example.com/page', null],
  ])('%s -> %s', (spec, tracker) => {
    expect(detectIssueTrackerFromUrl(spec)).toBe(tracker);
  });
});

describe('resolveIssueTrackerTypeForSpec', () => {
  const linearAndBoardflow = {
    issueTracker: 'linear' as const,
    additionalIssueTrackers: ['boardflow' as const],
  };
  const boardflowAndLinear = {
    issueTracker: 'boardflow' as const,
    additionalIssueTrackers: ['linear' as const],
  };

  test('a URL goes to the tracker that owns it, whatever the config says', () => {
    expect(resolveIssueTrackerTypeForSpec('https://board.deviceflow.com/issues/BF-1', {})).toBe(
      'boardflow'
    );
    expect(
      resolveIssueTrackerTypeForSpec('https://linear.app/acme/issue/DF-1', {
        issueTracker: 'boardflow',
      })
    ).toBe('linear');
  });

  test('a key with the Boardflow prefix goes to Boardflow when the project uses it', () => {
    expect(resolveIssueTrackerTypeForSpec('BF-12', linearAndBoardflow)).toBe('boardflow');
    expect(resolveIssueTrackerTypeForSpec('bf-12', linearAndBoardflow)).toBe('boardflow');
    expect(resolveIssueTrackerTypeForSpec('123-fix-login-bf-12', linearAndBoardflow)).toBe(
      'boardflow'
    );
    // Without Boardflow in the project, a BF key is a Linear key.
    expect(resolveIssueTrackerTypeForSpec('BF-12', { issueTracker: 'linear' })).toBe('linear');
  });

  test('another key goes to Linear when the project uses Linear', () => {
    expect(resolveIssueTrackerTypeForSpec('DF-123', linearAndBoardflow)).toBe('linear');
    expect(resolveIssueTrackerTypeForSpec('DF-123', boardflowAndLinear)).toBe('linear');
    expect(resolveIssueTrackerTypeForSpec('feature-df-123', boardflowAndLinear)).toBe('linear');
  });

  test('a custom Boardflow prefix is respected', () => {
    const config = { ...linearAndBoardflow, boardflow: { issuePrefix: 'DEV' } };
    expect(resolveIssueTrackerTypeForSpec('DEV-4', config)).toBe('boardflow');
    expect(resolveIssueTrackerTypeForSpec('BF-4', config)).toBe('linear');
  });

  test('numbers and other input go to the default tracker', () => {
    expect(resolveIssueTrackerTypeForSpec('12', boardflowAndLinear)).toBe('boardflow');
    expect(resolveIssueTrackerTypeForSpec('12', linearAndBoardflow)).toBe('linear');
    expect(
      resolveIssueTrackerTypeForSpec('42', {
        issueTracker: 'github',
        additionalIssueTrackers: ['boardflow'],
      })
    ).toBe('github');
    expect(
      resolveIssueTrackerTypeForSpec('t_abc123def456', {
        issueTracker: 'boardflow',
      })
    ).toBe('boardflow');
  });
});

describe('configForIssueSpec', () => {
  test('returns the same config for the default tracker and a changed copy for another', () => {
    const config = {
      issueTracker: 'linear' as const,
      additionalIssueTrackers: ['boardflow' as const],
    };
    expect(configForIssueSpec('DF-1', config)).toBe(config);
    expect(configForIssueSpec('BF-1', config)).toEqual({ ...config, issueTracker: 'boardflow' });
    expect(config.issueTracker).toBe('linear');
  });
});
