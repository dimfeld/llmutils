import { describe, expect, test } from 'vitest';

import {
  GENERATED_END_DELIMITER,
  GENERATED_START_DELIMITER,
  findResearchSectionStart,
  updateDetailsWithinDelimiters,
} from './plan_merge.js';

describe('findResearchSectionStart', () => {
  test('returns undefined when details missing or section absent', () => {
    expect(findResearchSectionStart()).toBeUndefined();
    expect(findResearchSectionStart('No research heading')).toBeUndefined();
  });

  test('returns index when research section present', () => {
    const details = '# Intro\n\n## Research\nNotes';
    const index = findResearchSectionStart(details);
    expect(index).toBe(details.indexOf('## Research'));
  });
});

describe('updateDetailsWithinDelimiters', () => {
  const original =
    '# Summary\n\n' +
    `${GENERATED_START_DELIMITER}
Existing generated
${GENERATED_END_DELIMITER}

## Research
- A finding`;

  test('replaces generated block by default', () => {
    const updated = updateDetailsWithinDelimiters('Replacement', original, false);
    expect(updated).toContain('Replacement');
    expect(updated).not.toContain('Existing generated');
    expect(updated).toContain('## Research');
  });

  test('appends when requested', () => {
    const firstUpdate = updateDetailsWithinDelimiters('First update', original, true);
    const secondUpdate = updateDetailsWithinDelimiters('Second update', firstUpdate, true);

    expect(secondUpdate).toContain('Existing generated');
    expect(secondUpdate).toContain('First update');
    expect(secondUpdate).toContain('Second update');
    expect(secondUpdate).toContain('## Research');
  });

  test('creates delimiters when missing while preserving research', () => {
    const withoutDelimiters = '# Summary\n\n## Research\n- Previous notes';
    const updated = updateDetailsWithinDelimiters('Generated block', withoutDelimiters, false);

    expect(updated.indexOf(GENERATED_START_DELIMITER)).toBeLessThan(updated.indexOf('## Research'));
    expect(updated).toContain('Generated block');
    expect(updated).toContain('## Research');
  });
});
