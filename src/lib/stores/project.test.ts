import { describe, expect, test } from 'vitest';

import type { ProjectWithMetadata } from '$lib/server/db_queries.js';
import {
  getSidebarOrderedProjects,
  groupProjectsForManagement,
  isProjectShownInSidebar,
  getProjectAbbreviation,
  getContrastTextColor,
  getProjectColor,
  PROJECT_COLOR_PALETTE,
} from './project.svelte.js';

describe('sidebar visibility', () => {
  function project(
    id: number,
    origin: ProjectWithMetadata['origin'],
    sidebarVisibility: ProjectWithMetadata['sidebarVisibility'],
    options: { featured?: boolean; archivedAt?: string | null; planCount?: number } = {}
  ): ProjectWithMetadata {
    return {
      id,
      origin,
      sidebarVisibility,
      featured: options.featured ?? true,
      archivedAt: options.archivedAt ?? null,
      planCount: options.planCount ?? 0,
    } as ProjectWithMetadata;
  }

  test('auto shows created projects and hides discovered ones, independent of plans', () => {
    expect(isProjectShownInSidebar(project(1, 'created', 'auto'))).toBe(true);
    expect(isProjectShownInSidebar(project(1, 'discovered', 'auto', { planCount: 3 }))).toBe(false);
  });

  test('show and hide override the origin', () => {
    expect(isProjectShownInSidebar(project(1, 'discovered', 'show'))).toBe(true);
    expect(isProjectShownInSidebar(project(1, 'created', 'hide', { planCount: 5 }))).toBe(false);
  });

  test('an archived project is hidden even with show', () => {
    expect(
      isProjectShownInSidebar(
        project(1, 'created', 'show', { archivedAt: '2026-01-01T00:00:00.000Z', planCount: 2 })
      )
    ).toBe(false);
  });

  test('orders shown projects featured first and drops hidden ones', () => {
    const projects = [
      project(1, 'created', 'auto', { featured: false }),
      project(2, 'discovered', 'auto'),
      project(3, 'discovered', 'show'),
      project(4, 'created', 'hide'),
      project(5, 'created', 'auto'),
      project(6, 'created', 'show', { archivedAt: '2026-01-01T00:00:00.000Z' }),
    ];
    expect(getSidebarOrderedProjects(projects).map((p) => p.id)).toEqual([3, 5, 1]);
  });
});

describe('getProjectAbbreviation', () => {
  test('two words separated by space', () => {
    expect(getProjectAbbreviation('My Project')).toBe('MP');
  });

  test('words separated by dashes', () => {
    expect(getProjectAbbreviation('widget-factory')).toBe('WF');
  });

  test('words separated by underscores', () => {
    expect(getProjectAbbreviation('hello_world')).toBe('HW');
  });

  test('words separated by dots', () => {
    expect(getProjectAbbreviation('com.example')).toBe('CE');
  });

  test('owner/repo format treats owner as first word', () => {
    expect(getProjectAbbreviation('acme/widget-factory')).toBe('AW');
  });

  test('owner and dotted repo names still use the first two words overall', () => {
    expect(getProjectAbbreviation('acme/widget.factory')).toBe('AW');
  });

  test('single word takes first two characters', () => {
    expect(getProjectAbbreviation('llmutils')).toBe('LL');
  });

  test('single short word', () => {
    expect(getProjectAbbreviation('ab')).toBe('AB');
  });

  test('single character returns a single-character abbreviation', () => {
    expect(getProjectAbbreviation('a')).toBe('A');
  });

  test('uppercases the result', () => {
    expect(getProjectAbbreviation('foo bar')).toBe('FB');
  });

  test('handles multiple separators', () => {
    expect(getProjectAbbreviation('my-cool_project thing')).toBe('MC');
  });

  test('empty string returns ??', () => {
    expect(getProjectAbbreviation('')).toBe('??');
  });

  test('ignores repeated separators', () => {
    expect(getProjectAbbreviation('alpha__beta--gamma')).toBe('AB');
  });
});

describe('getProjectColor', () => {
  test('returns a hex color string', () => {
    const color = getProjectColor('test-project');
    expect(color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  test('is deterministic', () => {
    const a = getProjectColor('my-project');
    const b = getProjectColor('my-project');
    expect(a).toBe(b);
  });

  test('returns a value from the palette', () => {
    const color = getProjectColor('some-project');
    expect(PROJECT_COLOR_PALETTE).toContain(color);
  });

  test('different names can produce different colors', () => {
    const colors = new Set<string>();
    const names = [
      'alpha',
      'beta',
      'gamma',
      'delta',
      'epsilon',
      'zeta',
      'eta',
      'theta',
      'iota',
      'kappa',
    ];
    for (const name of names) {
      colors.add(getProjectColor(name));
    }
    // With 10 names and 12 palette entries, we should get at least a few distinct colors
    expect(colors.size).toBeGreaterThan(1);
  });

  test('spreads a varied set of project names across the palette', () => {
    const colors = new Set(
      Array.from({ length: PROJECT_COLOR_PALETTE.length * 3 }, (_, index) =>
        getProjectColor(`project-${index}`)
      )
    );

    expect(colors.size).toBeGreaterThanOrEqual(PROJECT_COLOR_PALETTE.length - 2);
  });
});

describe('getContrastTextColor', () => {
  test('returns white for dark colors', () => {
    expect(getContrastTextColor('#000000')).toBe('white');
    expect(getContrastTextColor('#8e44ad')).toBe('white'); // dark purple
    expect(getContrastTextColor('#9b59b6')).toBe('white'); // purple
    expect(getContrastTextColor('#6c5ce7')).toBe('white'); // indigo
  });

  test('returns black for light colors', () => {
    expect(getContrastTextColor('#ffffff')).toBe('black');
    expect(getContrastTextColor('#f1c40f')).toBe('black'); // yellow
    expect(getContrastTextColor('#2ecc71')).toBe('black'); // green
    expect(getContrastTextColor('#e74c3c')).toBe('black'); // red (luminance ~0.22)
  });

  test('every palette color produces a readable result', () => {
    for (const color of PROJECT_COLOR_PALETTE) {
      const textColor = getContrastTextColor(color);
      expect(['white', 'black']).toContain(textColor);
    }
  });
});

describe('groupProjectsForManagement', () => {
  function project(
    displayName: string,
    origin: ProjectWithMetadata['origin'],
    archivedAt: string | null = null
  ): Pick<ProjectWithMetadata, 'displayName' | 'origin' | 'archivedAt'> {
    return { displayName, origin, archivedAt };
  }

  test('puts each state in the right section', () => {
    const created = project('Created', 'created');
    const discovered = project('Discovered', 'discovered');
    const noOrigin = project('No origin', null);
    const archivedCreated = project('Archived created', 'created', '2026-12-01T00:00:00.000Z');
    const archivedDiscovered = project('Archived found', 'discovered', '2026-12-01T00:00:00.000Z');

    const groups = groupProjectsForManagement([
      created,
      discovered,
      noOrigin,
      archivedCreated,
      archivedDiscovered,
    ]);

    expect(groups.active).toEqual([created]);
    expect(groups.discovered).toEqual([discovered, noOrigin]);
    expect(groups.archived).toEqual([archivedCreated, archivedDiscovered]);
  });

  test('sorts each section by display name, ignoring case', () => {
    const groups = groupProjectsForManagement([
      project('zeta', 'created'),
      project('Alpha', 'created'),
      project('beta', 'created'),
      project('Old b', 'discovered', '2026-01-01'),
      project('old A', 'created', '2026-01-01'),
    ]);

    expect(groups.active.map((p) => p.displayName)).toEqual(['Alpha', 'beta', 'zeta']);
    expect(groups.archived.map((p) => p.displayName)).toEqual(['old A', 'Old b']);
    expect(groups.discovered).toEqual([]);
  });
});
