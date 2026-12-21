import { describe, expect, test } from 'vitest';
import { buildProofPrompt, type BuildProofPromptOptions } from './prompt.js';

function makeOptions(overrides: Partial<BuildProofPromptOptions> = {}): BuildProofPromptOptions {
  return {
    absoluteArtifactsDir: '/repo/.tim/proofs/1',
    artifactsDir: '.tim/proofs/1',
    goal: 'Make drafts easy to restore.',
    details: `## Acceptance Scenarios

### AS-1: Save a draft
A draft is stored.

### AS-2: Restore a draft
A draft is restored.`,
    openFollowUpItems: [
      { title: 'Handle expired drafts', description: 'Show a clear message when a draft expires.' },
    ],
    scenarios: [
      { id: 'AS-1', title: 'Save a draft', text: 'A draft is stored.' },
      { id: 'AS-2', title: 'Restore a draft', text: 'A draft is restored.' },
    ],
    earlierAddedScenarios: [],
    earlierFailures: [],
    baseBranch: 'main',
    baseCommit: null,
    changedFiles: ['src/drafts.ts'],
    instructions: 'Run the app and use a browser.',
    sandboxedShell: false,
    ...overrides,
  };
}

describe('buildProofPrompt', () => {
  test('uses scenarios as the checklist and follow-up items as context', () => {
    const prompt = buildProofPrompt(makeOptions());

    expect(prompt).toContain('- AS-1: Save a draft');
    expect(prompt).toContain('- AS-2: Restore a draft');
    expect(prompt).toContain('### Open follow-up items');
    expect(prompt).toContain(
      'The following items are not done yet. Use them as context; they are not scenarios and do not need their own checks.'
    );
    expect(prompt).toContain('- Handle expired drafts');
    expect(prompt).toContain('  Show a clear message when a draft expires.');
    expect(prompt).not.toContain('### Tasks');
    expect(prompt).not.toMatch(/- \[[ x]\]/);
  });

  test('omits the follow-up section when there are no open items', () => {
    const prompt = buildProofPrompt(makeOptions({ openFollowUpItems: [] }));

    expect(prompt).not.toContain('### Open follow-up items');
    expect(prompt).not.toContain('### Tasks');
    expect(prompt).toContain('- AS-1: Save a draft');
  });

  test('uses goal, plan details, and changed files when there are no scenarios', () => {
    const prompt = buildProofPrompt(makeOptions({ scenarios: [], openFollowUpItems: [] }));

    expect(prompt).toContain(
      'Make your own scenarios from the goal, the plan details, and the changed files'
    );
  });
});
