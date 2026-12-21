import { render } from 'svelte/server';
import { describe, expect, test } from 'vitest';

import PlanContentPane from './PlanContentPane.svelte';

describe('PlanContentPane', () => {
  test('shows a Follow-up items section with open and done items', () => {
    const { body } = render(PlanContentPane, {
      props: {
        content: 'Plan body',
        tasks: [
          { title: 'Open follow-up', description: 'Still to do', done: false },
          { title: 'Done follow-up', description: 'Finished', done: true },
        ],
      },
    });

    expect(body).toContain('aria-label="Follow-up items"');
    expect(body).toMatch(/Follow-up items\s*<\/h3>/);
    expect(body).toMatch(/1 open/);
    expect(body).toContain('Open follow-up');
    expect(body).toContain('Done follow-up');
    expect(body).toContain('aria-label="Done"');
    expect(body).not.toMatch(/>\s*Tasks\s*</);
  });

  test('shows no Follow-up items section when the plan has no items', () => {
    const { body } = render(PlanContentPane, {
      props: { content: 'Plan body', tasks: [] },
    });

    expect(body).not.toContain('Follow-up items');
    expect(body).toContain('Plan body');
  });
});
