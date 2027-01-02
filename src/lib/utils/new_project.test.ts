import { describe, expect, test } from 'vitest';

import type { NewProjectDetection } from '#lib/remote/projects.remote.js';
import {
  buildCreateRequest,
  buildDetectRequest,
  defaultHostPolicy,
  detectionRows,
  hasExistingCreatedProject,
  newProjectHosts,
  type NewProjectSourceForm,
} from './new_project.js';

function form(overrides: Partial<NewProjectSourceForm>): NewProjectSourceForm {
  return {
    hostId: null,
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

const SERVER = { hostId: null, name: 'main' };
const LAPTOP = { hostId: 'laptop', name: 'Laptop' };

describe('hosts', () => {
  test('lists the server first, also without a host list', () => {
    expect(newProjectHosts([])).toEqual([{ hostId: null, name: 'Server', state: 'online' }]);
    expect(
      newProjectHosts([
        { ...LAPTOP, kind: 'runner', state: 'offline' },
        { hostId: 'server-node', name: 'main', kind: 'server', state: 'online' },
      ])
    ).toEqual([
      { ...SERVER, state: 'online' },
      { ...LAPTOP, state: 'offline' },
    ]);
  });

  test('a runner host is preselected as the required host, and the server gives no policy', () => {
    expect(defaultHostPolicy('laptop')).toEqual({ mode: 'required', hostId: 'laptop' });
    expect(defaultHostPolicy(null)).toBeNull();
  });
});

describe('buildDetectRequest', () => {
  test('adds the host ID only for a runner host', () => {
    expect(buildDetectRequest(form({ path: '/src/app', hostId: 'laptop' }))).toEqual({
      source: 'local',
      path: '/src/app',
      hostId: 'laptop',
    });
    expect(buildDetectRequest(form({ hostId: 'laptop' }))).toBeNull();
  });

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
  test('sends the project agent choice only for an opt-out', () => {
    const build = (projectAgent: boolean) =>
      buildCreateRequest(
        { source: 'local', path: '/repo' },
        { targetDirectory: '/repo' },
        { name: 'A', description: '', projectAgent }
      );

    expect(build(true)).not.toHaveProperty('projectAgent');
    expect(build(false)).toMatchObject({ projectAgent: false });
  });

  test('pins the Git URL clone target to the detected directory', () => {
    expect(
      buildCreateRequest(
        { source: 'git-url', url: 'u' },
        { targetDirectory: '/data/projects/b' },
        { name: ' B ', description: '' }
      )
    ).toEqual({ source: 'git-url', url: 'u', directory: '/data/projects/b', name: 'B' });
  });

  test('keeps the runner host, adds its policy, and leaves out an empty clone target', () => {
    const hostPolicy = { mode: 'default', hostId: 'laptop' } as const;
    const fields = { name: 'B', description: '', hostPolicy };
    const detected = { source: 'git-url', url: 'u', hostId: 'laptop' } as const;
    expect(buildCreateRequest(detected, { targetDirectory: '' }, fields)).toEqual({
      source: 'git-url',
      url: 'u',
      hostId: 'laptop',
      name: 'B',
      hostPolicy,
    });
    expect(buildCreateRequest(detected, { targetDirectory: '/home/me/b' }, fields)).toMatchObject({
      directory: '/home/me/b',
    });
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
    expect(detectionRows(detection(), SERVER)).toEqual([
      { label: 'Host', value: 'main (server)' },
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
      }),
      SERVER
    );
    expect(rows).toContainEqual({ label: 'Repository ID', value: 'Assigned at create' });
    expect(rows).toContainEqual({ label: 'Path exists', value: 'No' });
    expect(rows.map((row) => row.label)).not.toContain('Git root');
  });

  test('says that a runner host chooses an empty clone target', () => {
    const rows = detectionRows(
      detection({ source: 'git-url', gitRoot: null, targetDirectory: '', pathExists: false }),
      LAPTOP
    );
    expect(rows[0]).toEqual({ label: 'Host', value: 'Laptop' });
    expect(rows).toContainEqual({
      label: 'Target directory',
      value: 'Default directory on the host',
    });
    expect(rows.map((row) => row.label)).not.toContain('Path exists');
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
      }),
      SERVER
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
