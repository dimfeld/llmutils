// Project names for display. This module is shared by the CLI, the database layer, and the web
// client, so it must not import Node modules.

/**
 * The name that tim derived from a repository ID before projects had a stored name.
 * `host__owner__repo` gives `owner/repo`, or only `repo` when the owner is `currentUsername`.
 * An ID with no `__` separator is returned unchanged.
 */
export function deriveProjectNameFromRepositoryId(
  repositoryId: string | null,
  currentUsername?: string | null
): string {
  if (!repositoryId) return 'Unknown';

  const parts = repositoryId.split('__').filter(Boolean);
  if (parts.length === 0) return 'Unknown';

  const nameParts = parts.slice(-2).join('/').split('/').filter(Boolean);
  if (nameParts.length === 2 && currentUsername && nameParts[0] === currentUsername) {
    return nameParts[1];
  }

  return nameParts.join('/');
}

/** The stored project name, or the name derived from the repository ID when there is none. */
export function getProjectDisplayName(
  project: { name: string | null; repository_id: string | null },
  currentUsername?: string | null
): string {
  return project.name ?? deriveProjectNameFromRepositoryId(project.repository_id, currentUsername);
}
