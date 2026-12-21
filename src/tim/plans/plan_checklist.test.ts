import { describe, expect, test } from 'vitest';
import {
  formatPlanChecklistForPrompt,
  getAcceptanceChecklist,
  getOpenFollowUpItems,
} from './plan_checklist.js';

describe('plan checklist', () => {
  test('formats acceptance scenarios and open follow-up items', () => {
    const plan = {
      details: `## Acceptance Scenarios

### AS-1: Save a draft
The draft is stored.

### AS-2: Restore a draft
The draft is restored.`,
      tasks: [
        { title: 'Add save support', description: 'Write the draft to storage.', done: false },
        { title: 'Remove old format', description: 'Already finished.', done: true },
      ],
    };

    expect(getAcceptanceChecklist(plan)).toEqual([
      { id: 'AS-1', title: 'Save a draft' },
      { id: 'AS-2', title: 'Restore a draft' },
    ]);
    expect(getOpenFollowUpItems(plan)).toEqual([
      { title: 'Add save support', description: 'Write the draft to storage.' },
    ]);
    expect(formatPlanChecklistForPrompt(plan)).toEqual([
      '**Acceptance Scenarios:**',
      '- AS-1: Save a draft',
      '- AS-2: Restore a draft',
      'The full text of each scenario is in the plan details. The changes must satisfy each scenario.',
      '',
      '**Open Follow-up Items:**',
      '- Add save support',
      '  Write the draft to storage.',
    ]);
  });

  test('omits scenarios when plan details have none', () => {
    expect(getAcceptanceChecklist({ details: 'Plan details without scenarios.' })).toEqual([]);
    expect(
      formatPlanChecklistForPrompt({
        details: 'Plan details without scenarios.',
        tasks: [{ title: 'Keep this item', done: false }],
      })
    ).toEqual(['**Open Follow-up Items:**', '- Keep this item']);
  });

  test('uses runbook IDs when a plan has manual testing runbooks', () => {
    const details = `## Manual Testing Runbooks

### Open the dashboard
Confirm the dashboard loads.

### Save a setting
Change a setting and reload.`;
    expect(getAcceptanceChecklist({ details })).toEqual([
      { id: 'RB-1', title: 'Open the dashboard' },
      { id: 'RB-2', title: 'Save a setting' },
    ]);
  });

  test('leaves out done follow-up items and omits empty checklist sections', () => {
    const plan = {
      details: 'No scenarios.',
      tasks: [{ title: 'Finished item', done: true }],
    };
    expect(getOpenFollowUpItems(plan)).toEqual([]);
    expect(formatPlanChecklistForPrompt(plan)).toEqual([]);
  });
});
