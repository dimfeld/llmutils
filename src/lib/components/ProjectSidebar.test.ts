import { render } from 'svelte/server';
import { describe, expect, test, vi } from 'vitest';

import type { ProjectWithMetadata } from '$lib/server/db_queries.js';

const { pageState } = vi.hoisted(() => ({
  pageState: {
    url: new URL('http://localhost/projects/1/sessions'),
  },
}));

vi.mock('$app/state', () => ({
  page: pageState,
}));

vi.mock('$app/paths', () => ({
  resolve: (path: string) => path,
}));

vi.mock('$lib/stores/project.svelte.js', () => ({
  projectUrl: (id: string | number, slug: string) => `/projects/${id}/${slug}`,
  getProjectAbbreviation: (name: string) => name.slice(0, 2).toUpperCase(),
  getProjectColor: (name: string) => {
    // Return different colors for different names so tests can distinguish
    if (name === 'test-repo') return '#3498db';
    if (name === 'llmutils') return '#e74c3c';
    return '#2ecc71';
  },
  getContrastTextColor: () => 'white',
  PROJECT_COLOR_PALETTE: ['#3498db', '#e74c3c', '#2ecc71'],
  getSidebarOrderedProjects: (projects: any[]) => projects,
}));

import ProjectSidebar from './ProjectSidebar.svelte';

function makeProject(overrides: Partial<ProjectWithMetadata> = {}): ProjectWithMetadata {
  return {
    id: 1,
    repository_id: 'test-repo',
    remote_url: null,
    last_git_root: null,
    external_config_path: null,
    external_tasks_dir: null,
    remote_label: null,
    highest_plan_id: 0,
    created_at: '2025-01-01',
    updated_at: '2025-01-01',
    planCount: 5,
    activePlanCount: 2,
    statusCounts: {
      pending: 1,
      in_progress: 1,
      needs_review: 0,
      review_deferred: 0,
      done: 2,
      cancelled: 1,
      deferred: 0,
    },
    featured: true,
    name: null,
    description: null,
    kind: 'repository',
    origin: 'created',
    archived_at: null,
    archivedAt: null,
    sidebarVisibility: 'auto',
    ...overrides,
    displayName: overrides.displayName ?? overrides.repository_id ?? 'test-repo',
  };
}

describe('ProjectSidebar', () => {
  test('links a directory project to its sessions from a Git-only tab', () => {
    pageState.url = new URL('http://localhost/projects/1/prs');

    const { body } = render(ProjectSidebar, {
      props: {
        projects: [
          makeProject({ id: 1, repository_id: 'repo-project' }),
          makeProject({ id: 2, repository_id: 'local__notes', kind: 'directory' }),
        ],
        selectedProjectId: '1',
      },
    });

    expect(body).toContain('href="/projects/1/prs"');
    expect(body).toContain('href="/projects/2/sessions"');
    expect(body).not.toContain('href="/projects/2/prs"');
  });

  test('always renders the compact project rail with avatar links and a featured divider', () => {
    pageState.url = new URL('http://localhost/projects/1/sessions');

    const { body } = render(ProjectSidebar, {
      props: {
        projects: [
          makeProject({ id: 1, repository_id: 'featured-project', featured: true }),
          makeProject({
            id: 2,
            repository_id: 'hidden-project',
            featured: false,
            abbreviation: 'HP',
            color: '#e74c3c',
          }),
        ],
        selectedProjectId: '1',
      },
    });

    expect(body).toContain('class="flex w-12 shrink-0 flex-col');
    expect(body).not.toContain('Expand sidebar');
    expect(body).toContain('href="/projects/all/sessions"');
    expect(body).toContain('>ALL<');
    expect(body).toContain('href="/projects/1/sessions"');
    expect(body).toContain('>FE<');
    expect(body).toContain('href="/projects/2/sessions"');
    expect(body).toContain('>HP<');
    expect(body).toContain('background-color: #e74c3c;');
    expect(body).toContain('aria-label="hidden-project"');
    expect(body).toContain('class="my-1 w-6 border-t border-border"');
    expect(body).not.toContain('>Other Projects<');
  });

  test('uses the sessions tab for the all-projects link when the current tab is project-only', () => {
    pageState.url = new URL('http://localhost/projects/1/corrections');

    const { body } = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: '1',
      },
    });

    expect(body).toMatch(/href="\/projects\/all\/sessions"[^>]*aria-label="All Projects"/);
    expect(body).not.toMatch(/href="\/projects\/all\/corrections"[^>]*aria-label="All Projects"/);
  });

  test('keeps the settings tab for the all-projects link', () => {
    pageState.url = new URL('http://localhost/projects/1/settings');

    const { body } = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: '1',
      },
    });

    expect(body).toMatch(/href="\/projects\/all\/settings"[^>]*aria-label="All Projects"/);
  });

  test('links to the show and hide projects page and marks it current there', () => {
    pageState.url = new URL('http://localhost/projects/1/plans');
    const onProject = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: '1',
      },
    }).body;
    expect(onProject).toMatch(
      /href="\/projects\/all\/settings\/projects"[^>]*aria-label="Show and hide projects">/
    );

    pageState.url = new URL('http://localhost/projects/all/settings/hosts');
    const onHostsPage = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: 'all',
      },
    }).body;
    expect(onHostsPage).not.toMatch(/aria-label="Show and hide projects" aria-current="page"/);

    pageState.url = new URL('http://localhost/projects/all/settings/projects');
    const onManagePage = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: 'all',
      },
    }).body;
    expect(onManagePage).toMatch(/aria-label="Show and hide projects" aria-current="page"/);
  });

  test('links to the New Project page and selects no project there', () => {
    pageState.url = new URL('http://localhost/projects/1/plans');
    const onProject = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: '1',
      },
    }).body;
    expect(onProject).toMatch(/href="\/projects\/new"[^>]*aria-label="New project">/);

    pageState.url = new URL('http://localhost/projects/new');
    const onNewPage = render(ProjectSidebar, {
      props: {
        projects: [makeProject({ id: 1, repository_id: 'featured-project', featured: true })],
        selectedProjectId: 'new',
      },
    }).body;
    expect(onNewPage).toMatch(/aria-label="New project" aria-current="page"/);
    expect(onNewPage.match(/aria-current="page"/g)).toHaveLength(1);
    // The project links open the Sessions tab.
    expect(onNewPage).toMatch(/href="\/projects\/1\/sessions"[^>]*aria-label="featured-project"/);
  });

  test('collapsed avatar uses the stored display name', () => {
    pageState.url = new URL('http://localhost/projects/1/sessions');
    const { body } = render(ProjectSidebar, {
      props: {
        projects: [
          makeProject({
            id: 1,
            repository_id: 'github.com__alice__llmutils',
            displayName: 'llmutils',
            featured: true,
          }),
        ],
        selectedProjectId: '1',
      },
    });

    // getProjectAbbreviation('llmutils') returns 'LL', not 'AL' from the repository ID.
    expect(body).toContain('>LL<');
    expect(body).not.toContain('>AL<');
    // Color should be based on 'llmutils' display name, not 'alice/llmutils'
    expect(body).toContain('background-color: #e74c3c;');
  });
});
