import { describe, expect, test } from 'vitest';
import { deriveProjectNameFromRepositoryId, getProjectDisplayName } from './project_display.js';

describe('deriveProjectNameFromRepositoryId', () => {
  test('uses owner/repo from a remote-based ID', () => {
    expect(deriveProjectNameFromRepositoryId('github.com__acme__widgets')).toBe('acme/widgets');
  });

  test('removes the owner when it is the current user', () => {
    expect(deriveProjectNameFromRepositoryId('github.com__alice__widgets', 'alice')).toBe(
      'widgets'
    );
    expect(deriveProjectNameFromRepositoryId('github.com__acme__widgets', 'alice')).toBe(
      'acme/widgets'
    );
  });

  test('returns an ID without a separator unchanged', () => {
    expect(deriveProjectNameFromRepositoryId('Downloads', 'alice')).toBe('Downloads');
  });

  test('returns Unknown for an empty or null ID', () => {
    expect(deriveProjectNameFromRepositoryId(null)).toBe('Unknown');
    expect(deriveProjectNameFromRepositoryId('')).toBe('Unknown');
    expect(deriveProjectNameFromRepositoryId('____')).toBe('Unknown');
  });
});

describe('getProjectDisplayName', () => {
  test('prefers the stored name', () => {
    expect(
      getProjectDisplayName({ name: 'My Project', repository_id: 'github.com__alice__widgets' })
    ).toBe('My Project');
  });

  test('falls back to the derived name', () => {
    expect(
      getProjectDisplayName({ name: null, repository_id: 'github.com__alice__widgets' }, 'alice')
    ).toBe('widgets');
    expect(getProjectDisplayName({ name: null, repository_id: null })).toBe('Unknown');
  });
});
