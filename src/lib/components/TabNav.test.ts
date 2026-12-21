import { render } from 'svelte/server';
import { describe, expect, test, vi } from 'vitest';

vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/projects/1/sessions'),
    params: { projectId: '1' },
  },
}));

vi.mock('$lib/stores/project.svelte.js', () => ({
  projectUrl: (id: string | number, slug: string) => `/projects/${id}/${slug}`,
}));

import TabNav from './TabNav.svelte';

function dotCountForTab(body: string, slug: string): number {
  const start = body.indexOf(`href="/projects/1/${slug}"`);
  const end = body.indexOf('</a>', start);
  return (body.slice(start, end).match(/rounded-full bg-blue-400/g) ?? []).length;
}

describe('TabNav', () => {
  test('a directory project has no Git-only tabs', () => {
    const { body } = render(TabNav, { props: { projectId: '1', projectKind: 'directory' } });
    for (const slug of ['prs', 'shepherd', 'triage', 'corrections']) {
      expect(body).not.toContain(`href="/projects/1/${slug}"`);
    }
    expect(body).toContain('href="/projects/1/sessions"');
    expect(body).toContain('href="/projects/1/scheduled"');

    const repository = render(TabNav, { props: { projectId: '1', projectKind: 'repository' } });
    expect(repository.body).toContain('href="/projects/1/prs"');
  });

  test('shows a dot on the Inbox tab only when showInboxDot is set', () => {
    const withDot = render(TabNav, { props: { projectId: '1', showInboxDot: true } }).body;
    expect(dotCountForTab(withDot, 'inbox')).toBe(1);
    expect(dotCountForTab(withDot, 'sessions')).toBe(0);

    const withoutDot = render(TabNav, { props: { projectId: '1' } }).body;
    expect(dotCountForTab(withoutDot, 'inbox')).toBe(0);
  });

  test('renders the settings tab for project-specific navigation', () => {
    const { body } = render(TabNav, {
      props: {
        projectId: '1',
      },
    });

    expect(body).toContain('href="/projects/1/settings"');
  });

  test('renders the settings tab for the all-projects view', () => {
    const { body } = render(TabNav, {
      props: {
        projectId: 'all',
      },
    });

    expect(body).toContain('href="/projects/all/settings"');
  });

  test('always renders the standard project tabs', () => {
    const { body } = render(TabNav, {
      props: {
        projectId: '1',
      },
    });

    expect(body).toContain('href="/projects/1/sessions"');
    expect(body).toContain('href="/projects/1/active"');
    expect(body).toContain('href="/projects/1/prs"');
    expect(body).toContain('href="/projects/1/plans"');
  });

  test('renders tabs in the expected keyboard shortcut order', () => {
    const { body } = render(TabNav, {
      props: {
        projectId: '1',
      },
    });

    expect(body).toContain('href="/projects/1/inbox"');
    expect(body).toContain('title="Inbox"');

    const tabSlugs = [...body.matchAll(/href="\/projects\/1\/([^"]+)"/g)].map(
      (match: RegExpMatchArray): string => match[1]
    );
    expect(tabSlugs).toEqual([
      'sessions',
      'active',
      'shepherd',
      'triage',
      'inbox',
      'plans',
      'prs',
      'activity',
      'settings',
      'corrections',
      'scheduled',
    ]);
  });

  test('renders the Inbox tab for the all-projects view', () => {
    const { body } = render(TabNav, {
      props: {
        projectId: 'all',
      },
    });

    expect(body).toContain('href="/projects/all/inbox"');
  });

  test('renders an attention dot on the Sessions tab when requested', () => {
    const { body } = render(TabNav, {
      props: {
        projectId: '1',
        showSessionsAttentionDot: true,
      },
    });

    expect(body).toContain('bg-blue-400');
  });
});
