import { describe, expect, test } from 'vitest';

import { buildTriageItemChatPrompt, type TriageChatItem } from './triage_item_chat.js';

const githubItem: TriageChatItem = {
  source: 'github',
  itemKey: '12',
  url: 'https://github.com/o/r/issues/12',
  title: 'Crash on start',
  details: {},
};

describe('buildTriageItemChatPrompt', () => {
  test('names the GitHub issue and puts the request after the context', () => {
    const prompt = buildTriageItemChatPrompt(githubItem, '  Close it as a duplicate of #9 ');
    expect(prompt).toContain('#12');
    expect(prompt).toContain('https://github.com/o/r/issues/12');
    expect(prompt).toContain('Crash on start');
    expect(prompt).toContain('gh issue');
    expect(prompt.endsWith('Close it as a duplicate of #9')).toBe(true);
    expect(prompt.indexOf('#12')).toBeLessThan(prompt.indexOf('duplicate of #9'));
  });

  test('uses the numeric plan ID for tim commands', () => {
    const prompt = buildTriageItemChatPrompt(
      {
        source: 'tim',
        itemKey: '00000000-0000-4000-8000-000000000007',
        url: null,
        title: 'Ready plan',
        details: { planId: 7 },
      },
      'Defer this'
    );
    expect(prompt).toContain('tim set 7');
    expect(prompt).toContain('00000000-0000-4000-8000-000000000007');
  });

  test('names the Linear issue', () => {
    const prompt = buildTriageItemChatPrompt(
      { source: 'linear', itemKey: 'ENG-5', url: null, title: 'Add export', details: {} },
      'Mark it done'
    );
    expect(prompt).toContain('ENG-5');
    expect(prompt).toContain('LINEAR_API_KEY');
  });

  test('asks the agent to wait for the request when the user typed nothing', () => {
    const withRequest = buildTriageItemChatPrompt(githubItem, 'Close it');
    const empty = buildTriageItemChatPrompt(githubItem, '   ');
    expect(empty).toContain('#12');
    expect(empty).not.toContain('Close it');
    expect(empty).toEqual(buildTriageItemChatPrompt(githubItem, undefined));
    expect(withRequest).not.toEqual(empty);
  });
});
