import { describe, expect, test } from 'vitest';
import { findTaskByTitle, type Task } from './task_operations.js';

describe('task_operations utilities', () => {
  describe('findTaskByTitle', () => {
    const tasks: Task[] = [
      { title: 'Improve logging', description: 'Add structured logs', done: false },
      { title: 'Write Tests', description: 'Add coverage', done: false },
      { title: 'Refactor API layer', description: 'Simplify handlers', done: true },
    ];

    test('returns index for exact match', () => {
      expect(findTaskByTitle(tasks, 'Write Tests')).toBe(1);
    });

    test('returns index for partial match case-insensitively', () => {
      expect(findTaskByTitle(tasks, 'api')).toBe(2);
      expect(findTaskByTitle(tasks, 'LOG')).toBe(0);
    });

    test('returns -1 when no match', () => {
      expect(findTaskByTitle(tasks, 'security')).toBe(-1);
    });
  });
});
