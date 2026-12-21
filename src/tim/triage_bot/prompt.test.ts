import { describe, expect, test } from 'vitest';

import {
  buildTriageBotPrompt,
  buildTriageCandidates,
  MAX_TRIAGE_RECOMMENDATIONS,
  parseTriageBotOutput,
} from './prompt.js';
import type { TriageItem } from './sources.js';

function item(source: TriageItem['source'], key: string): TriageItem {
  return {
    source,
    key,
    label: key,
    url: source === 'tim' ? null : `https://example.com/${key}`,
    title: `Title ${key}`,
    bodyPreview: 'body',
    labels: ['bug'],
    assignees: [],
    assignedToMe: false,
    author: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    priority: null,
    extra: { planId: 3 },
  };
}

describe('parseTriageBotOutput', () => {
  test('parses a bare object and a fenced object after other text', () => {
    const output = { summary: 's', recommendations: [{ id: 'github:1', reason: 'r' }] };
    expect(parseTriageBotOutput(JSON.stringify(output))).toEqual(output);
    expect(
      parseTriageBotOutput(`Here it is:\n\`\`\`json\n${JSON.stringify(output)}\n\`\`\``)
    ).toEqual(output);
  });

  test('throws when the output has no valid object', () => {
    expect(() => parseTriageBotOutput('no json')).toThrow(/valid output/);
    expect(() => parseTriageBotOutput('{"summary": "s"}')).toThrow(/valid output/);
  });
});

describe('buildTriageCandidates', () => {
  test('keeps the order, and drops unknown and repeated IDs', () => {
    const items = [item('github', '1'), item('linear', 'ENG-1'), item('tim', 'uuid')];
    const { candidates, unknownIds } = buildTriageCandidates(
      {
        summary: '',
        recommendations: [
          { id: 'linear:ENG-1', reason: 'first' },
          { id: 'github:404', reason: 'missing' },
          { id: ' tim:uuid ', reason: 'second' },
          { id: 'linear:ENG-1', reason: 'again' },
        ],
      },
      items
    );
    expect(unknownIds).toEqual(['github:404']);
    expect(candidates.map((candidate) => [candidate.itemKey, candidate.reason])).toEqual([
      ['ENG-1', 'first'],
      ['uuid', 'second'],
    ]);
    expect(candidates[1].details).toMatchObject({ planId: 3, labels: ['bug'] });
  });

  test('stops at the maximum number of recommendations', () => {
    const items = Array.from({ length: MAX_TRIAGE_RECOMMENDATIONS + 5 }, (_, index) =>
      item('github', String(index))
    );
    const { candidates } = buildTriageCandidates(
      {
        summary: '',
        recommendations: items.map((entry) => ({ id: `github:${entry.key}`, reason: '' })),
      },
      items
    );
    expect(candidates).toHaveLength(MAX_TRIAGE_RECOMMENDATIONS);
  });
});

describe('buildTriageBotPrompt', () => {
  test('includes the items, the guidance, ignored notes, and source errors', () => {
    const prompt = buildTriageBotPrompt({
      repository: 'owner/repo',
      now: new Date('2026-03-01T00:00:00Z'),
      setting: {
        sources: { tim: true, github: true, linear: true },
        guidance: 'Prefer performance work.',
      },
      items: [item('tim', 'uuid-1'), item('github', '7')],
      errors: [{ source: 'linear', message: 'bad key' }],
      previousCandidates: [],
      ignoredItems: [
        {
          project_id: 1,
          source: 'github',
          item_key: '3',
          url: null,
          title: 'Old thing',
          note: 'not mine',
          created_at: '',
        },
      ],
    });
    expect(prompt).toContain('`tim:uuid-1`');
    expect(prompt).toContain('`github:7`');
    expect(prompt).toContain('Prefer performance work.');
    expect(prompt).toContain('not mine');
    expect(prompt).toContain('bad key');
    expect(prompt).toContain('`planned: false` means the plan is not planned yet');
    expect(prompt).toContain('A plan with `simple: true` can start the agent without planning.');
  });
});
