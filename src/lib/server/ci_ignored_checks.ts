// Relative imports: the CLI reaches the PR shepherd code through the webhook ingest
// orchestrator, and the CLI build does not resolve the SvelteKit path aliases.
import type { Database } from 'bun:sqlite';

import { loadEffectiveConfig } from '../../tim/configLoader.js';
import { listBotEnabledShepherdPrs } from '../../tim/db/pr_shepherd.js';
import { getProjectIdForPrStatus } from '../../tim/shepherd_bot/triggers.js';
import { getPreferredProjectGitRoot } from '../../tim/workspace/workspace_info.js';

/**
 * The project's `ciFix.ignoredChecks` patterns, from the config of its preferred workspace.
 * Returns an empty list when the project has no workspace or the config cannot be loaded.
 */
export async function loadIgnoredCheckPatterns(db: Database, projectId: number): Promise<string[]> {
  const gitRoot = getPreferredProjectGitRoot(db, projectId);
  if (!gitRoot) {
    return [];
  }
  try {
    const config = await loadEffectiveConfig(undefined, { cwd: gitRoot, quiet: true });
    return config.ciFix?.ignoredChecks ?? [];
  } catch (err) {
    console.warn(`[ci_ignored_checks] Failed to load the config for project ${projectId}`, err);
    return [];
  }
}

/** Load the ignored-check patterns for each of the given projects. */
export async function loadIgnoredCheckPatternsByProject(
  db: Database,
  projectIds: Iterable<number>
): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();
  for (const projectId of new Set(projectIds)) {
    result.set(projectId, await loadIgnoredCheckPatterns(db, projectId));
  }
  return result;
}

/** Load the ignored-check patterns for every project that has PRs watched by the shepherd bot. */
export async function loadIgnoredCheckPatternsForBotProjects(
  db: Database
): Promise<Map<number, string[]>> {
  const projectIds = listBotEnabledShepherdPrs(db).flatMap(({ status }) => {
    const projectId = getProjectIdForPrStatus(db, status);
    return projectId === null ? [] : [projectId];
  });
  return loadIgnoredCheckPatternsByProject(db, projectIds);
}
