import { describe, expect, test, vi } from 'vitest';
import { planSchema } from './planSchema.js';
import { generatePlanFileContent, preparePlanForWrite, readPlanFile } from './plans.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

describe('planSchema follow-up items', () => {
  test('defaults omitted tasks to an empty array for reads and writes', async () => {
    expect(planSchema.parse({ id: 1 }).tasks).toEqual([]);
    expect(preparePlanForWrite({ id: 1 }).tasks).toEqual([]);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-no-tasks-'));
    try {
      const planPath = path.join(tempDir, '1.plan.md');
      await fs.writeFile(planPath, '---\nid: 1\ntitle: No follow-ups\n---\n\nPlan details\n');
      const plan = await readPlanFile(planPath);
      expect(plan.tasks).toEqual([]);
      await fs.writeFile(planPath, generatePlanFileContent(plan));
      expect((await readPlanFile(planPath)).tasks).toEqual([]);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('preserves follow-up items and rejects invalid task values', () => {
    const tasks = [{ title: 'Follow up', description: 'Check the result', done: false }];
    expect(planSchema.parse({ id: 1, tasks }).tasks).toEqual(tasks);
    expect(planSchema.safeParse({ id: 1, tasks: null }).success).toBe(false);
  });
});

describe('planSchema tags', () => {
  test('accepts valid tag arrays', () => {
    const plan = {
      id: 1,
      title: 'Tagged Plan',
      goal: 'Test goal',
      note: 'Internal note',
      details: 'Details',
      tasks: [],
      tags: ['frontend', 'bug'],
    };

    const parsed = planSchema.parse(plan);
    expect(parsed.tags).toEqual(['frontend', 'bug']);
  });

  test('rejects non-string tag entries', () => {
    const plan = {
      id: 2,
      title: 'Invalid Tags Plan',
      goal: 'Test goal',
      note: 'Internal note',
      details: 'Details',
      tasks: [],
      tags: ['frontend', 123],
    } as any;

    expect(() => planSchema.parse(plan)).toThrow();
  });

  test('defaults to empty tags when missing', () => {
    const plan = {
      id: 3,
      title: 'No Tags Plan',
      goal: 'Test goal',
      note: 'Internal note',
      details: 'Details',
      tasks: [],
    };

    const parsed = planSchema.parse(plan);
    expect(parsed.tags === undefined || parsed.tags.length === 0).toBe(true);
  });
});

describe('planSchema finalization timestamps', () => {
  test('accepts valid finalization datetime strings', () => {
    const plan = {
      id: 10,
      title: 'Finalization Plan',
      goal: 'Test goal',
      note: 'Internal note',
      tasks: [],
      docsUpdatedAt: '2026-03-01T10:00:00.000Z',
      lessonsAppliedAt: '2026-03-02T12:00:00.000Z',
      structuralReviewAt: '2026-03-03T14:00:00.000Z',
    };

    const parsed = planSchema.parse(plan);
    expect(parsed.docsUpdatedAt).toBe('2026-03-01T10:00:00.000Z');
    expect(parsed.lessonsAppliedAt).toBe('2026-03-02T12:00:00.000Z');
    expect(parsed.structuralReviewAt).toBe('2026-03-03T14:00:00.000Z');
  });

  test('allows docsUpdatedAt and lessonsAppliedAt to be omitted', () => {
    const plan = {
      id: 11,
      title: 'No Timestamps',
      goal: 'Test goal',
      note: 'Internal note',
      tasks: [],
    };

    const parsed = planSchema.parse(plan);
    expect(parsed.docsUpdatedAt).toBeUndefined();
    expect(parsed.lessonsAppliedAt).toBeUndefined();
    expect(parsed.structuralReviewAt).toBeUndefined();
  });

  test('rejects invalid datetime format for docsUpdatedAt', () => {
    const plan = {
      id: 12,
      title: 'Bad Timestamp',
      goal: 'Test goal',
      note: 'Internal note',
      tasks: [],
      docsUpdatedAt: 'not-a-date',
    };

    expect(() => planSchema.parse(plan)).toThrow();
  });

  test('rejects invalid datetime format for lessonsAppliedAt', () => {
    const plan = {
      id: 13,
      title: 'Bad Timestamp',
      goal: 'Test goal',
      note: 'Internal note',
      tasks: [],
      lessonsAppliedAt: '2026-13-01',
    };

    expect(() => planSchema.parse(plan)).toThrow();
  });

  test('rejects invalid datetime format for structuralReviewAt', () => {
    const plan = {
      id: 14,
      title: 'Bad Timestamp',
      goal: 'Test goal',
      note: 'Internal note',
      tasks: [],
      structuralReviewAt: '2026-13-01',
    };

    expect(() => planSchema.parse(plan)).toThrow();
  });
});

describe('planSchema basePlan', () => {
  test('accepts and preserves basePlan through file serialization', async () => {
    const plan = planSchema.parse({
      id: 42,
      title: 'Stacked sibling plan',
      goal: 'Stack this plan on another plan branch',
      details: 'Implementation details',
      tasks: [],
      basePlan: 41,
    });

    expect(plan.basePlan).toBe(41);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-schema-base-plan-'));
    try {
      const planPath = path.join(tempDir, '42.plan.md');
      await fs.writeFile(planPath, generatePlanFileContent(plan), 'utf8');

      const roundTripped = await readPlanFile(planPath);
      expect(roundTripped.basePlan).toBe(41);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
