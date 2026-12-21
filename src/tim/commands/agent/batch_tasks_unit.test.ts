import { describe, expect, test } from 'vitest';
import { buildPlanIterationInstructions } from './batch_mode.js';
import { getAllIncompleteTasks } from '../../plans/find_next.js';
import type { PlanSchema } from '../../planSchema.js';

function makePlan(tasks: PlanSchema['tasks']): PlanSchema {
  return {
    id: 42,
    title: 'Test Plan',
    goal: 'Test goal',
    status: 'in_progress',
    tasks,
  };
}

describe('buildPlanIterationInstructions', () => {
  test('first iteration of a taskless plan asks for the whole plan and mark-complete', () => {
    const text = buildPlanIterationInstructions(42, [], false);

    expect(text).toContain('Implement the whole plan');
    expect(text).not.toContain('A previous iteration did not finish');
    expect(text).toContain('## Current Progress');
    expect(text).toContain('`tim mark-complete 42`');
    expect(text).toContain('Do not run it when work remains');
    expect(text).not.toContain('Open follow-up items');
    expect(text).not.toContain('tim follow-up done');
    expect(text).not.toContain('logical subset');
    expect(text).not.toMatch(/Task \d+:/);
  });

  test('continuation iteration tells the orchestrator to continue the plan', () => {
    const text = buildPlanIterationInstructions(42, [], true);

    expect(text).toContain('A previous iteration did not finish this plan');
    expect(text).toContain('`## Current Progress`');
    expect(text).not.toContain('Implement the whole plan');
    expect(text).toContain('`tim mark-complete 42`');
  });

  test('lists only open follow-up items by title and indented description', () => {
    const plan = makePlan([
      { title: 'Fix the parser', description: 'Handle empty input\nand whitespace', done: false },
      { title: 'Done item', description: 'Already handled', done: true },
      { title: 'No description item', description: '', done: false },
    ]);

    const text = buildPlanIterationInstructions(42, getAllIncompleteTasks(plan), false);

    expect(text).toContain('Open follow-up items in this plan:');
    expect(text).toContain('- Fix the parser\n  Handle empty input\n  and whitespace');
    expect(text).toContain('- No description item\n');
    expect(text).not.toContain('Done item');
    expect(text).toContain('`tim follow-up done 42 --title "<title>"`');
    expect(text).not.toMatch(/Task \d+:/);
  });
});
