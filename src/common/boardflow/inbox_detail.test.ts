import { describe, expect, test } from 'vitest';

import { describeBoardflowEventDetail, humanizeBoardflowValue } from './inbox_detail.js';

describe('describeBoardflowEventDetail', () => {
  test('status changes show the old and the new status', () => {
    expect(
      describeBoardflowEventDetail('issue.status_changed', {
        from: 'in_progress',
        to: 'in_review',
        resolution: null,
        resolution_summary: null,
      })
    ).toBe('In progress → In review');
    expect(
      describeBoardflowEventDetail('issue.status_changed', {
        from: 'in_review',
        to: 'resolved',
        resolution: 'fixed',
        resolution_summary: 'Merged in #15',
      })
    ).toBe('In review → Resolved · Resolution: Fixed · Merged in #15');
    expect(describeBoardflowEventDetail('issue.status_changed', { to: 'blocked' })).toBe(
      'Now Blocked'
    );
  });

  test('new and promoted issues show their category, status, and priority', () => {
    expect(
      describeBoardflowEventDetail('issue.created', {
        title: 'Slack Agent does not work',
        category: 'bug',
        status: 'open',
        priority: 'high',
        assignee_person_id: 'u_1',
      })
    ).toBe('New bug issue · Status: Open · Priority: High');
    expect(
      describeBoardflowEventDetail('issue.promoted', { status: 'triage', priority: 'none' })
    ).toBe('Promoted to an issue · Status: Triage');
  });

  test('field changes list each field, and hide internal IDs', () => {
    expect(
      describeBoardflowEventDetail('issue.updated', {
        changes: {
          priority: { from: 'none', to: 'high' },
          assignee_person_id: { from: null, to: 'u_1' },
          title: { from: 'Old title', to: 'New title' },
          description: { from: 'a', to: 'b' },
        },
      })
    ).toBe(
      'Priority: None → High; Assignee changed; Title: Old title → New title; Description changed'
    );
    expect(
      describeBoardflowEventDetail('thread.closed', {
        changes: { state: { from: 'open', to: 'closed' } },
      })
    ).toBe('State: Open → Closed');
    expect(describeBoardflowEventDetail('some.future_event', { changes: {} })).toBeNull();
  });

  test('other events', () => {
    expect(
      describeBoardflowEventDetail('link.added', { url: 'https://x', title: 'owner/repo#15' })
    ).toBe('Link added: owner/repo#15');
    expect(describeBoardflowEventDetail('relationship.added', { type: 'blocked_by' })).toBe(
      'Blocked by relationship added'
    );
    expect(
      describeBoardflowEventDetail('milestone.added', { title: 'Beta', due_date: '2026-12-08' })
    ).toBe('Milestone added: Beta · Due 2026-12-08');
    expect(describeBoardflowEventDetail('thread.created', { category: 'question' })).toBe(
      'New question'
    );
  });

  test('messages and missing data give no detail', () => {
    expect(describeBoardflowEventDetail('message.created', { mentions: [] })).toBeNull();
    expect(describeBoardflowEventDetail(null, {})).toBeNull();
    expect(describeBoardflowEventDetail('issue.status_changed', null)).toBeNull();
    expect(describeBoardflowEventDetail('unknown.event', { foo: 1 })).toBeNull();
  });
});

describe('humanizeBoardflowValue', () => {
  test('turns enum values into words', () => {
    expect(humanizeBoardflowValue('ready_to_release')).toBe('Ready to release');
    expect(humanizeBoardflowValue('open')).toBe('Open');
  });
});
