import { describe, expect, test } from 'vitest';

import type { NewProjectDetection } from '$lib/remote/projects.remote.js';
import {
  buildCreateRequest,
  buildDetectRequest,
  detectionRows,
  hasExistingCreatedProject,
  type NewProjectSourceForm,
} from './new_project.js';

function form(overrides: Partial<NewProjectSourceForm>): NewProjectSourceForm {
  return {
    source: 'local',
    path: '',
    url: '',
    cloneTarget: '',
    createDirectory: false,
    ...overrides,
  };
}

function detection(overrides: Partial<NewProjectDetection> = {}): NewProjectDetection {
  return {
    source: 'local',
    kind: 'repository',
    repositoryId: 'github.com__acme__app',
    remoteUrl: 'git@github.com:acme/app.git',
    gitRoot: '/src/app',
    targetDirectory: '/src/app',
    pathExists: true,
    insideGitRepository: false,
    suggestedName: 'acme/app',
    existingProject: null,
    action: 'create',
    conflictingProject: null,
    problems: [],
    ...overrides,
  };
}

describe('buildDetectRequest', () => {
  test('builds a request for each source and trims the values', () => {
    expect(buildDetectRequest(form({ source: 'local', path: ' /src/app ' }))).toEqual({
      source: 'local',
      path: '/src/app',
    });
    expect(buildDetectRequest(form({ source: 'git-url', url: ' git@x:a/b.git ' }))).toEqual({
      source: 'git-url',
      url: 'git@x:a/b.git',
    });
    expect(
      buildDetectRequest(form({ source: 'git-url', url: 'u', cloneTarget: ' /clones/b ' }))
    ).toEqual({ source: 'git-url', url: 'u', directory: '/clones/b' });
    expect(
      buildDetectRequest(form({ source: 'directory', path: '/notes', createDirectory: true }))
    ).toEqual({ source: 'directory', path: '/notes', create: true });
  });

  test('returns null when the required field is empty', () => {
    expect(buildDetectRequest(form({ source: 'local', path: '  ' }))).toBeNull();
    expect(buildDetectRequest(form({ source: 'git-url', path: '/x' }))).toBeNull();
    expect(buildDetectRequest(form({ source: 'directory', url: 'u' }))).toBeNull();
  });
});

describe('buildCreateRequest', () => {
  test('pins the Git URL clone target to the detected directory', () => {
    expect(
      buildCreateRequest(
        { source: 'git-url', url: 'u' },
        { targetDirectory: '/data/projects/b' },
        { name: ' B ', description: '' }
      )
    ).toEqual({ source: 'git-url', url: 'u', directory: '/data/projects/b', name: 'B' });
  });

  test('keeps the detected request and leaves out empty fields', () => {
    expect(
      buildCreateRequest(
        { source: 'directory', path: '/notes', create: true },
        { targetDirectory: '/notes' },
        { name: '  ', description: ' Notes ' }
      )
    ).toEqual({ source: 'directory', path: '/notes', create: true, description: 'Notes' });
  });
});

describe('detectionRows', () => {
  test('shows the repository values and the action', () => {
    expect(detectionRows(detection())).toEqual([
      { label: 'Kind', value: 'Repository' },
      { label: 'Repository ID', value: 'github.com__acme__app' },
      { label: 'Remote URL', value: 'git@github.com:acme/app.git' },
      { label: 'Git root', value: '/src/app' },
      { label: 'Target directory', value: '/src/app' },
      { label: 'Path exists', value: 'Yes' },
      { label: 'Action', value: 'Create a new project' },
    ]);
  });

  test('shows a directory with an ID assigned at create', () => {
    const rows = detectionRows(
      detection({
        kind: 'directory',
        repositoryId: null,
        remoteUrl: null,
        gitRoot: null,
        targetDirectory: '/notes',
        pathExists: false,
      })
    );
    expect(rows).toContainEqual({ label: 'Repository ID', value: 'Assigned at create' });
    expect(rows).toContainEqual({ label: 'Path exists', value: 'No' });
    expect(rows.map((row) => row.label)).not.toContain('Git root');
  });

  test('shows the enclosing repository and the existing project with a link', () => {
    const rows = detectionRows(
      detection({
        source: 'directory',
        insideGitRepository: true,
        action: 'adopt',
        existingProject: {
          id: 4,
          uuid: 'u',
          repositoryId: 'github.com__acme__app',
          name: null,
          origin: 'discovered',
          displayName: 'acme/app',
        },
      })
    );
    expect(rows).toContainEqual({ label: 'Enclosing repository', value: '/src/app' });
    expect(rows).toContainEqual({
      label: 'Existing project',
      value: 'acme/app (discovered)',
      href: '/projects/4/sessions',
    });
    expect(rows.at(-1)).toEqual({ label: 'Action', value: 'Adopt the discovered project' });
  });
});

describe('hasExistingCreatedProject', () => {
  const existing = {
    id: 2,
    uuid: 'u',
    repositoryId: 'r',
    name: 'App',
    displayName: 'App',
  };

  test('is true only for a refusal because of a created project', () => {
    expect(
      hasExistingCreatedProject(
        detection({
          action: 'refuse',
          problems: ['exists'],
          existingProject: { ...existing, origin: 'created' },
        })
      )
    ).toBe(true);
    expect(
      hasExistingCreatedProject(
        detection({ action: 'adopt', existingProject: { ...existing, origin: 'discovered' } })
      )
    ).toBe(false);
  });
});
