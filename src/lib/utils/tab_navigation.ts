export interface TabDescriptor {
  label: string;
  slug: string;
}

export const BASE_TABS: readonly TabDescriptor[] = [
  { label: 'Sessions', slug: 'sessions' },
  { label: 'Active Work', slug: 'active' },
  { label: 'Shepherd', slug: 'shepherd' },
  { label: 'Inbox', slug: 'inbox' },
  { label: 'Plans', slug: 'plans' },
  { label: 'Pull Requests', slug: 'prs' },
  { label: 'Activity', slug: 'activity' },
] as const;

const SETTINGS_TAB: TabDescriptor = { label: 'Settings', slug: 'settings' };
/**
 * Numeric projects only. Corrections and Scheduled are last, so that the Ctrl+N shortcuts of the
 * other tabs do not change.
 */
const CORRECTIONS_TAB: TabDescriptor = { label: 'Corrections', slug: 'corrections' };
const SCHEDULED_TAB: TabDescriptor = { label: 'Scheduled', slug: 'scheduled' };
/** Numeric projects only. It goes between Shepherd and Inbox. */
const TRIAGE_TAB: TabDescriptor = { label: 'Triage', slug: 'triage' };

function withTriageAfterShepherd(tabs: readonly TabDescriptor[]): TabDescriptor[] {
  const index = tabs.findIndex((tab) => tab.slug === 'shepherd');
  return [...tabs.slice(0, index + 1), TRIAGE_TAB, ...tabs.slice(index + 1)];
}

/**
 * The tabs of a numeric project. Because Triage is only here, the Ctrl+N shortcuts after
 * Shepherd are one higher than in the all-projects context.
 */
export const PROJECT_TABS: readonly TabDescriptor[] = [
  ...withTriageAfterShepherd(BASE_TABS),
  SETTINGS_TAB,
  CORRECTIONS_TAB,
  SCHEDULED_TAB,
];

/**
 * The tabs of the all-projects context. Settings is last, so that the Ctrl+N shortcuts of the
 * other tabs do not change. Its sub-tabs there are Global, Projects, and Hosts.
 */
export const ALL_PROJECTS_TABS: readonly TabDescriptor[] = [...BASE_TABS, SETTINGS_TAB];

export const baseTabSlugs = BASE_TABS.map((t) => t.slug);
export const projectTabSlugs = PROJECT_TABS.map((t) => t.slug);
export const allProjectsTabSlugs = ALL_PROJECTS_TABS.map((t) => t.slug);

/** The tabs of a project context: `all` or a numeric project ID. */
export function tabsForProject(projectId: string): readonly TabDescriptor[] {
  return projectId === 'all' ? ALL_PROJECTS_TABS : PROJECT_TABS;
}

/** True for a tab that the all-projects context does not have. */
export function isProjectOnlyTab(slug: string): boolean {
  return projectTabSlugs.includes(slug) && !allProjectsTabSlugs.includes(slug);
}

/**
 * Resolves the tab slug that Ctrl+`tabIndex` should navigate to for the given project
 * context. Returns undefined when the index is out of range.
 */
export function resolveTabSlugForIndex(projectId: string, tabIndex: number): string | undefined {
  return tabsForProject(projectId)[tabIndex - 1]?.slug;
}

/**
 * Resolves which tab should remain active after a Ctrl+Shift+N project switch.
 * Falls back to 'sessions' when the current tab is not in every context (for example
 * Corrections). Settings is in every context: `/projects/all/settings` opens its Global
 * sub-tab, and the settings of a project open its Project sub-tab.
 */
export function resolvePreservedTabForProjectSwitch(currentTab: string): string {
  return allProjectsTabSlugs.includes(currentTab) ? currentTab : 'sessions';
}

/** The tabs in the bottom bar of a small screen. The other tabs go in its More menu. */
const MOBILE_PRIMARY_SLUGS: readonly string[] = ['sessions', 'active', 'inbox', 'plans'];

export function splitMobileTabs(projectId: string): {
  primary: TabDescriptor[];
  more: TabDescriptor[];
} {
  const tabs = tabsForProject(projectId);
  return {
    primary: tabs.filter((tab) => MOBILE_PRIMARY_SLUGS.includes(tab.slug)),
    more: tabs.filter((tab) => !MOBILE_PRIMARY_SLUGS.includes(tab.slug)),
  };
}
