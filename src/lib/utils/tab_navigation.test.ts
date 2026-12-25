import { describe, expect, test } from 'vitest';
import {
  ALL_PROJECTS_TABS,
  BASE_TABS,
  GIT_ONLY_TAB_SLUGS,
  PROJECT_TABS,
  allProjectsTabSlugs,
  baseTabSlugs,
  isProjectOnlyTab,
  projectTabSlugs,
  resolvePreservedTabForProjectSwitch,
  resolveTabSlugForIndex,
  splitMobileTabs,
  tabForProjectKind,
  tabsForProject,
} from './tab_navigation.js';

const DIRECTORY_TAB_SLUGS = [
  'sessions',
  'active',
  'inbox',
  'plans',
  'activity',
  'settings',
  'scheduled',
];

describe('tab_navigation', () => {
  test('BASE_TABS has Shepherd after Active Work, then Inbox and Plans', () => {
    expect(BASE_TABS.map((t) => t.slug)).toEqual([
      'sessions',
      'active',
      'shepherd',
      'inbox',
      'plans',
      'prs',
      'activity',
    ]);
  });

  test('PROJECT_TABS puts Triage between Shepherd and Inbox, and appends the project-only tabs', () => {
    expect(PROJECT_TABS.map((t) => t.slug)).toEqual([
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

  test('ALL_PROJECTS_TABS appends Settings to the base tabs', () => {
    expect(ALL_PROJECTS_TABS.map((t) => t.slug)).toEqual([...baseTabSlugs, 'settings']);
    expect(isProjectOnlyTab('settings')).toBe(false);
  });

  test('baseTabSlugs is derived from BASE_TABS', () => {
    expect(baseTabSlugs).toEqual(BASE_TABS.map((t) => t.slug));
  });

  test('projectTabSlugs is derived from PROJECT_TABS', () => {
    expect(projectTabSlugs).toEqual(PROJECT_TABS.map((t) => t.slug));
  });

  describe('tabsForProject', () => {
    test('a repository project and a project with no kind have all project tabs', () => {
      expect(tabsForProject('1', 'repository')).toEqual(PROJECT_TABS);
      expect(tabsForProject('1', null)).toEqual(PROJECT_TABS);
      expect(tabsForProject('1')).toEqual(PROJECT_TABS);
    });

    test('a directory project has no Git-only tabs, and keeps the order of the others', () => {
      expect(GIT_ONLY_TAB_SLUGS).toEqual(['shepherd', 'triage', 'prs', 'corrections']);
      expect(tabsForProject('1', 'directory').map((t) => t.slug)).toEqual(DIRECTORY_TAB_SLUGS);
    });

    test('the all-projects context ignores the kind', () => {
      expect(tabsForProject('all', 'directory')).toEqual(ALL_PROJECTS_TABS);
    });
  });

  describe('tabForProjectKind', () => {
    test('keeps the tab for a repository project', () => {
      expect(tabForProjectKind('prs', 'repository')).toBe('prs');
      expect(tabForProjectKind('corrections', null)).toBe('corrections');
    });

    test('opens sessions instead of a Git-only page of a directory project', () => {
      for (const slug of [...GIT_ONLY_TAB_SLUGS, 'import']) {
        expect(tabForProjectKind(slug, 'directory')).toBe('sessions');
      }
      expect(tabForProjectKind('plans', 'directory')).toBe('plans');
      expect(tabForProjectKind('scheduled', 'directory')).toBe('scheduled');
    });
  });

  describe('resolveTabSlugForIndex', () => {
    test('Ctrl+N follows the tab order of a directory project', () => {
      DIRECTORY_TAB_SLUGS.forEach((slug, index) => {
        expect(resolveTabSlugForIndex('1', index + 1, 'directory')).toBe(slug);
      });
      expect(resolveTabSlugForIndex('1', 3, 'directory')).toBe('inbox');
      expect(resolveTabSlugForIndex('1', DIRECTORY_TAB_SLUGS.length + 1, 'directory')).toBe(
        undefined
      );
    });

    test('Ctrl+N of a repository project does not change', () => {
      expect(resolveTabSlugForIndex('1', 3, 'repository')).toBe('shepherd');
      expect(resolveTabSlugForIndex('1', 4, 'repository')).toBe('triage');
    });

    test('Ctrl+3 resolves to the Shepherd tab in every context', () => {
      expect(resolveTabSlugForIndex('1', 3)).toBe('shepherd');
      expect(resolveTabSlugForIndex('all', 3)).toBe('shepherd');
    });

    test('Ctrl+4 resolves to triage for a specific project', () => {
      expect(resolveTabSlugForIndex('1', 4)).toBe('triage');
    });

    test('Ctrl+6 resolves to plans for a specific project', () => {
      expect(resolveTabSlugForIndex('1', 6)).toBe('plans');
    });

    test('Ctrl+5 resolves to plans for the all-projects context', () => {
      expect(resolveTabSlugForIndex('all', 5)).toBe('plans');
    });

    test('Ctrl+4 resolves to the Inbox tab in the all-projects context', () => {
      expect(resolveTabSlugForIndex('all', 4)).toBe('inbox');
    });

    test('Ctrl+5 resolves to the Inbox tab for a specific project', () => {
      expect(resolveTabSlugForIndex('1', 5)).toBe('inbox');
    });

    test('Ctrl+8 resolves to settings in the all-projects context', () => {
      expect(resolveTabSlugForIndex('all', 8)).toBe('settings');
    });

    test('Ctrl+9 resolves to settings for a specific project', () => {
      expect(resolveTabSlugForIndex('1', 9)).toBe('settings');
    });

    test('a project switch leaves the Scheduled tab, which is only for one project', () => {
      expect(isProjectOnlyTab('scheduled')).toBe(true);
      expect(resolvePreservedTabForProjectSwitch('scheduled')).toBe('sessions');
    });

    test('Ctrl+9 is out of range for the all-projects context', () => {
      expect(resolveTabSlugForIndex('all', 9)).toBeUndefined();
    });

    test('index 0 is out of range', () => {
      expect(resolveTabSlugForIndex('1', 0)).toBeUndefined();
    });
  });

  describe('resolvePreservedTabForProjectSwitch', () => {
    test('preserves the Inbox tab across a project switch', () => {
      expect(resolvePreservedTabForProjectSwitch('inbox')).toBe('inbox');
    });

    test('preserves other base tabs across a project switch', () => {
      for (const slug of baseTabSlugs) {
        expect(resolvePreservedTabForProjectSwitch(slug)).toBe(slug);
      }
    });

    test('preserves settings, which every context has', () => {
      expect(resolvePreservedTabForProjectSwitch('settings')).toBe('settings');
    });

    test('falls back to sessions from tabs that only a project has', () => {
      for (const slug of ['triage', 'corrections', 'scheduled']) {
        expect(resolvePreservedTabForProjectSwitch(slug)).toBe('sessions');
      }
    });

    test('falls back to sessions from a Git-only tab when the target is a directory project', () => {
      expect(resolvePreservedTabForProjectSwitch('prs', 'directory')).toBe('sessions');
      expect(resolvePreservedTabForProjectSwitch('shepherd', 'directory')).toBe('sessions');
      expect(resolvePreservedTabForProjectSwitch('prs', 'repository')).toBe('prs');
      expect(resolvePreservedTabForProjectSwitch('inbox', 'directory')).toBe('inbox');
    });

    test('falls back to sessions for an unrecognized tab', () => {
      expect(resolvePreservedTabForProjectSwitch('unknown')).toBe('sessions');
    });
  });
});

describe('splitMobileTabs', () => {
  test('a directory project has no Git-only tabs in the bar or in the More menu', () => {
    const { primary, more } = splitMobileTabs('1', 'directory');
    expect(primary.map((tab) => tab.slug)).toEqual(['sessions', 'active', 'inbox', 'plans']);
    expect(more.map((tab) => tab.slug)).toEqual(['activity', 'settings', 'scheduled']);
  });

  test.each([
    ['1', projectTabSlugs],
    ['all', allProjectsTabSlugs],
  ])('puts each tab of project %s in the bar or in the More menu', (projectId, slugs) => {
    const { primary, more } = splitMobileTabs(projectId);
    expect(primary.map((tab) => tab.slug)).toEqual(['sessions', 'active', 'inbox', 'plans']);
    expect([...primary, ...more].map((tab) => tab.slug).sort()).toEqual([...slugs].sort());
  });
});

describe('project agent tab', () => {
  test('is the last tab of a project with an enabled agent only', () => {
    for (const kind of ['repository', 'directory'] as const) {
      const without = tabsForProject('1', kind);
      expect(tabsForProject('1', kind, true)).toEqual([
        ...without,
        { label: 'Agent', slug: 'agent' },
      ]);
      expect(splitMobileTabs('1', kind, true).more.map((tab) => tab.slug)).toContain('agent');
    }
    expect(tabsForProject('all', null, true)).toEqual(tabsForProject('all'));
    expect(isProjectOnlyTab('agent')).toBe(true);
    expect(resolvePreservedTabForProjectSwitch('agent')).toBe('sessions');
  });
});
