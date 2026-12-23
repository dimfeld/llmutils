import type { Cookies } from '@sveltejs/kit';
import type { ProjectWithMetadata } from '#lib/server/db_queries.js';

const COOKIE_NAME = 'tim_last_project';

export function setLastProjectId(cookies: Cookies, id: number | string): void {
  try {
    cookies.set(COOKIE_NAME, String(id), {
      path: '/',
      httpOnly: true,
      maxAge: 60 * 60 * 24 * 365,
      sameSite: 'lax',
    });
  } catch (e) {
    // sometimes we call this from a layout load function but the page may have redirected
    if ((e as Error).message.includes('after the response has been')) {
      return;
    }
    throw e;
  }
}

export function getLastProjectId(cookies: Cookies): string | null {
  return cookies.get(COOKIE_NAME) ?? null;
}

export function projectUrl(projectId: number | string, tab: string): string {
  return `/projects/${projectId}/${tab}`;
}

/**
 * Whether a project shows in the sidebar. An archived project never shows. `show` and `hide` are
 * manual choices from the `sidebarVisibility` project setting; `auto` shows projects that the user
 * created and hides projects that tim only discovered.
 */
export function isProjectShownInSidebar(
  project: Pick<ProjectWithMetadata, 'sidebarVisibility' | 'origin' | 'archivedAt'>
): boolean {
  if (project.archivedAt) {
    return false;
  }
  switch (project.sidebarVisibility) {
    case 'show':
      return true;
    case 'hide':
      return false;
    default:
      return project.origin === 'created';
  }
}

/**
 * Returns projects in sidebar display order: featured first, then unfeatured,
 * both filtered by `isProjectShownInSidebar()`.
 * Matches the ordering used by ProjectSidebar.
 */
export function getSidebarOrderedProjects(projects: ProjectWithMetadata[]): ProjectWithMetadata[] {
  const shown = projects.filter(isProjectShownInSidebar);
  const featured = shown.filter((p) => p.featured);
  const unfeatured = shown.filter((p) => !p.featured);
  return [...featured, ...unfeatured];
}

export interface ProjectManagementGroups<T> {
  /** User-created projects that are not archived. */
  active: T[];
  /** Projects that tim only discovered (or that have no origin) and that are not archived. */
  discovered: T[];
  /** Archived projects of any origin. */
  archived: T[];
}

/**
 * Groups projects for the Projects settings page. Each group is sorted by display name. A project
 * with no origin goes to `discovered`, the same as in `isProjectShownInSidebar()`.
 */
export function groupProjectsForManagement<
  T extends Pick<ProjectWithMetadata, 'origin' | 'archivedAt' | 'displayName'>,
>(projects: T[]): ProjectManagementGroups<T> {
  const sorted = [...projects].sort((a, b) =>
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
  );
  return {
    active: sorted.filter((p) => !p.archivedAt && p.origin === 'created'),
    discovered: sorted.filter((p) => !p.archivedAt && p.origin !== 'created'),
    archived: sorted.filter((p) => p.archivedAt),
  };
}

/** Predefined palette of visually distinct colors for project avatars. */
export const PROJECT_COLOR_PALETTE = [
  '#e74c3c', // red
  '#e67e22', // orange
  '#f1c40f', // yellow
  '#2ecc71', // green
  '#1abc9c', // teal
  '#3498db', // blue
  '#2980b9', // dark blue
  '#9b59b6', // purple
  '#8e44ad', // dark purple
  '#e84393', // pink
  '#00cec9', // cyan
  '#6c5ce7', // indigo
] as const;

/**
 * Generate a short abbreviation from a project display name.
 * - Splits on spaces, dashes, underscores, dots, and slashes.
 * - Takes the first letter of the first two words, uppercased.
 * - If only one word, takes the first two characters.
 */
export function getProjectAbbreviation(displayName: string): string {
  const words = displayName.split(/[\s\-_./]+/).filter((w) => w.length > 0);
  if (words.length === 0) return '??';
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * Deterministic color assignment from the palette based on display name hash.
 * Returns a hex color string.
 */
export function getProjectColor(displayName: string): string {
  let hash = 0;
  for (let i = 0; i < displayName.length; i++) {
    hash = (hash * 31 + displayName.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % PROJECT_COLOR_PALETTE.length;
  return PROJECT_COLOR_PALETTE[index];
}

/**
 * Returns 'white' or 'black' depending on which has better contrast against the given hex color.
 * Uses relative luminance calculation per WCAG 2.0.
 */
export function getContrastTextColor(hexColor: string): string {
  const hex = hexColor.replace('#', '');
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;

  // sRGB to linear
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const luminance = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);

  return luminance > 0.179 ? 'black' : 'white';
}
