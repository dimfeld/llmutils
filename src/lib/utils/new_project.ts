import type { NewProjectDetection } from '$lib/remote/projects.remote.js';

export type NewProjectSource = 'local' | 'git-url' | 'directory';

/** The step 1 inputs of the New Project page. */
export interface NewProjectSourceForm {
  source: NewProjectSource;
  /** The path for the `local` and `directory` sources. */
  path: string;
  url: string;
  /** The optional clone target for the `git-url` source. Empty uses the suggestion. */
  cloneTarget: string;
  createDirectory: boolean;
}

/** The argument of `detectNewProject`. */
export type NewProjectSourceRequest =
  | { source: 'local'; path: string }
  | { source: 'git-url'; url: string; directory?: string }
  | { source: 'directory'; path: string; create: boolean };

export type NewProjectCreateRequest = NewProjectSourceRequest & {
  name?: string;
  description?: string;
};

/** Builds the detect request, or returns null when the required field is empty. */
export function buildDetectRequest(form: NewProjectSourceForm): NewProjectSourceRequest | null {
  switch (form.source) {
    case 'local': {
      const path = form.path.trim();
      return path ? { source: 'local', path } : null;
    }
    case 'git-url': {
      const url = form.url.trim();
      if (!url) {
        return null;
      }
      const directory = form.cloneTarget.trim();
      return directory ? { source: 'git-url', url, directory } : { source: 'git-url', url };
    }
    case 'directory': {
      const path = form.path.trim();
      return path ? { source: 'directory', path, create: form.createDirectory } : null;
    }
  }
}

/**
 * Builds the create request from the request that was detected. For a Git URL the clone target is
 * fixed to the detected target directory, so the create clones where the page said it would.
 */
export function buildCreateRequest(
  detected: NewProjectSourceRequest,
  detection: Pick<NewProjectDetection, 'targetDirectory'>,
  fields: { name: string; description: string }
): NewProjectCreateRequest {
  const base: NewProjectSourceRequest =
    detected.source === 'git-url'
      ? { source: 'git-url', url: detected.url, directory: detection.targetDirectory }
      : detected;
  const name = fields.name.trim();
  const description = fields.description.trim();
  return {
    ...base,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

export interface DetectionRow {
  label: string;
  value: string;
  /** A link for the value, for example to an existing project. */
  href?: string;
}

const ACTION_LABELS: Record<NewProjectDetection['action'], string> = {
  create: 'Create a new project',
  adopt: 'Adopt the discovered project',
  convert: 'Convert the existing project to the remote-based identity',
  refuse: 'Cannot create the project',
};

/** The detected values as label/value rows for the confirm step. */
export function detectionRows(detection: NewProjectDetection): DetectionRow[] {
  const rows: DetectionRow[] = [
    { label: 'Kind', value: detection.kind === 'directory' ? 'Directory' : 'Repository' },
    { label: 'Repository ID', value: detection.repositoryId ?? 'Assigned at create' },
    { label: 'Remote URL', value: detection.remoteUrl ?? 'None' },
  ];
  if (detection.insideGitRepository) {
    rows.push({ label: 'Enclosing repository', value: detection.gitRoot ?? 'Unknown' });
  } else if (detection.kind === 'repository') {
    rows.push({ label: 'Git root', value: detection.gitRoot ?? 'None' });
  }
  rows.push(
    { label: 'Target directory', value: detection.targetDirectory || 'None' },
    { label: 'Path exists', value: detection.pathExists ? 'Yes' : 'No' }
  );
  if (detection.existingProject) {
    const existing = detection.existingProject;
    rows.push({
      label: 'Existing project',
      value: `${existing.displayName} (${existing.origin ?? 'unknown origin'})`,
      href: `/projects/${existing.id}/sessions`,
    });
  }
  if (detection.conflictingProject) {
    const conflict = detection.conflictingProject;
    rows.push({
      label: 'Conflicting project',
      value: `${conflict.displayName} (${conflict.repositoryId})`,
      href: `/projects/${conflict.id}/sessions`,
    });
  }
  rows.push({ label: 'Action', value: ACTION_LABELS[detection.action] });
  return rows;
}

/** True when a `created` project already exists for the location, so the create is refused. */
export function hasExistingCreatedProject(detection: NewProjectDetection): boolean {
  return (
    detection.action === 'refuse' &&
    detection.existingProject?.origin === 'created' &&
    !detection.conflictingProject
  );
}
