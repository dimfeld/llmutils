import type { TabDescriptor } from './tab_navigation.js';

/** The sub-tabs of Settings. The slug is the path after `settings`; '' is the Project sub-tab. */
const PROJECT_SETTINGS_TAB: TabDescriptor = { label: 'Project', slug: '' };
const SHARED_SETTINGS_TABS: readonly TabDescriptor[] = [
  { label: 'Global', slug: 'global' },
  { label: 'Projects', slug: 'projects' },
  { label: 'Hosts', slug: 'hosts' },
];

/** The Project sub-tab exists only for a numeric project. */
export function settingsTabsForProject(projectId: string): TabDescriptor[] {
  return projectId === 'all'
    ? [...SHARED_SETTINGS_TABS]
    : [PROJECT_SETTINGS_TAB, ...SHARED_SETTINGS_TABS];
}

export function settingsTabUrl(projectId: string, slug: string): string {
  return slug ? `/projects/${projectId}/settings/${slug}` : `/projects/${projectId}/settings`;
}

/** The slug of the active sub-tab for a path like `/projects/1/settings/hosts`. */
export function activeSettingsTab(pathname: string): string {
  return pathname.split('/')[4] ?? '';
}
