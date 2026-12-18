import { describe, expect, test } from 'vitest';

import { getPlanSectionText, parsePlanScenarios } from './acceptance_scenarios.js';

describe('parsePlanScenarios', () => {
  test('reads labeled fields, including values on several lines', () => {
    const scenarios = parsePlanScenarios(`## Research

### AS-9: Not in the section

## Acceptance Scenarios

Introduction text.

### AS-1: Dry run writes nothing

Starting state: One order exists.
Action: Start a dry run.
Expected result: The run reports:
- one order
- no writes
Services: Slack, email intake

### as-2 - Bold labels

- **Starting state:** An empty account
- **Action**: Open the page.
- **Expected result:** An empty list shows.

### Notes

Expected result: This is not a scenario.

## Implementation Guide

### AS-3: Not in the section
`);

    expect(scenarios).toEqual([
      {
        id: 'AS-1',
        title: 'Dry run writes nothing',
        text: expect.stringContaining('Starting state: One order exists.'),
        startingState: 'One order exists.',
        action: 'Start a dry run.',
        expected: 'The run reports:\n- one order\n- no writes',
        services: 'Slack, email intake',
      },
      {
        id: 'AS-2',
        title: 'Bold labels',
        text: expect.stringContaining('An empty list shows.'),
        startingState: 'An empty account',
        action: 'Open the page.',
        expected: 'An empty list shows.',
      },
    ]);
  });

  test('ignores headings and labels inside fenced code blocks', () => {
    const scenarios = parsePlanScenarios(`\`\`\`\`markdown
## Acceptance Scenarios
\`\`\`
### AS-8: Example
\`\`\`
\`\`\`\`

## Acceptance Scenarios

### AS-1: Print a template

Expected result: The command prints:
~~~markdown
## Acceptance Scenarios
### AS-7: Example
Services: Example
~~~
`);

    expect(scenarios.map((scenario) => scenario.id)).toEqual(['AS-1']);
    expect(scenarios[0].expected).toContain('### AS-7: Example');
    expect(scenarios[0].services).toBeUndefined();
  });

  test('uses each runbook heading when there are no acceptance scenarios', () => {
    const scenarios = parsePlanScenarios(`## Manual Testing Runbooks (scoped to plan 12)

### Runbook 1: A missing service

1. Run the command.

#### Result

It reports a gap.

### Runbook: Retry

2. Run it again.

## Discovered Issues

### Not a runbook
`);

    expect(scenarios).toEqual([
      {
        id: 'RB-1',
        title: 'Runbook 1: A missing service',
        text: '1. Run the command.\n\n#### Result\n\nIt reports a gap.',
      },
      { id: 'RB-2', title: 'Runbook: Retry', text: '2. Run it again.' },
    ]);
  });

  test('ignores runbooks when the plan has acceptance scenarios', () => {
    const scenarios = parsePlanScenarios(
      '## Manual Testing Runbooks\n\n### Runbook 1\n\n## Acceptance Scenarios\n\n### AS-1: One\n'
    );
    expect(scenarios.map((scenario) => scenario.id)).toEqual(['AS-1']);
  });

  test('returns no scenarios for a plan with neither section', () => {
    expect(parsePlanScenarios('')).toEqual([]);
    expect(parsePlanScenarios('## Research\n\n### AS-1: Title\n')).toEqual([]);
  });
});

test('getPlanSectionText includes subheadings and stops at the next section', () => {
  const details = '## Changes\n\n### First\n\nText\n\n## Current Progress\n\nOther';
  expect(getPlanSectionText(details, 'Changes')).toBe('### First\n\nText');
  expect(getPlanSectionText(details, 'Absent')).toBe('');
});
