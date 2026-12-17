import { describe, expect, test } from 'vitest';

import { parsePlanScenarios } from './proof/acceptance_scenarios.js';
import { generatePlanDetailsInstructions, generateResearchOutputInstructions } from './prompt.js';

describe('acceptance scenario instructions', () => {
  test.each([
    ['research workflow', generateResearchOutputInstructions()],
    ['simple workflow', generatePlanDetailsInstructions({ includeMarkdownFormat: false })],
  ])('the %s gives an example that the parser accepts', (_name, prompt) => {
    const example = /```markdown\n([\s\S]*?)\n```/.exec(prompt)?.[1] ?? '';

    expect(parsePlanScenarios(example)).toEqual([
      {
        id: 'AS-1',
        title: 'A viewer cannot archive a project',
        text: expect.stringContaining('Starting state:'),
        startingState: 'An organization has one active project and a member with the viewer role.',
        action:
          'The viewer tries to archive the project, in the web interface and through the API.',
        expected:
          'tim refuses both attempts and says that the viewer does not have permission.\nThe project stays active, and no archive event is recorded.',
        services: 'None',
      },
    ]);
    expect(prompt).not.toContain('Manual Testing Runbooks');
    expect(prompt).toContain('Do not include click paths, selectors, commands, or exact page text');
    expect(prompt).toContain('For a bug fix, include a scenario that reproduces the bug.');
  });
});
