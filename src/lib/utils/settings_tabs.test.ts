import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, test, vi } from 'vitest';

const { pageState } = vi.hoisted(() => ({
  pageState: { url: new URL('http://localhost/projects/1/settings') },
}));

vi.mock('$app/state', () => ({ page: pageState }));

import SettingsLayout from '../../routes/projects/[projectId]/settings/+layout.svelte';
import { activeSettingsTab, settingsTabsForProject, settingsTabUrl } from './settings_tabs.js';

const children = createRawSnippet(() => ({ render: () => '<p>content</p>' }));

function renderLayout(projectId: string): string {
  return render(SettingsLayout, {
    props: { data: { projectId } as never, children },
  }).body;
}

describe('settings sub-tabs', () => {
  test('a project has Project, Global, Projects, and Hosts', () => {
    expect(settingsTabsForProject('1').map((tab) => tab.label)).toEqual([
      'Project',
      'Global',
      'Projects',
      'Hosts',
    ]);
    expect(settingsTabsForProject('all').map((tab) => tab.label)).toEqual([
      'Global',
      'Projects',
      'Hosts',
    ]);
  });

  test('builds URLs and finds the active sub-tab', () => {
    expect(settingsTabUrl('1', '')).toBe('/projects/1/settings');
    expect(settingsTabUrl('all', 'hosts')).toBe('/projects/all/settings/hosts');
    expect(activeSettingsTab('/projects/1/settings')).toBe('');
    expect(activeSettingsTab('/projects/1/settings/projects')).toBe('projects');
  });

  test('the layout renders the sub-tabs of a project and marks the active one', () => {
    pageState.url = new URL('http://localhost/projects/1/settings/hosts');
    const body = renderLayout('1');
    expect(body).toMatch(/href="\/projects\/1\/settings"[^>]*>\s*Project/);
    expect(body).toMatch(/href="\/projects\/1\/settings\/global"/);
    expect(body).toMatch(/href="\/projects\/1\/settings\/projects"/);
    expect(body).toMatch(/href="\/projects\/1\/settings\/hosts"[^>]*aria-current="page"/);
    expect(body).toContain('<p>content</p>');
  });

  test('the all-projects layout has no Project sub-tab', () => {
    pageState.url = new URL('http://localhost/projects/all/settings/global');
    const body = renderLayout('all');
    expect(body).not.toContain('href="/projects/all/settings"');
    expect(body).toMatch(/href="\/projects\/all\/settings\/global"[^>]*aria-current="page"/);
    expect(body).toContain('href="/projects/all/settings/hosts"');
  });
});
