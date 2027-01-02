import type { NewProjectDetection } from '#lib/remote/projects.remote.js';
import type { HostState, HostView } from '#lib/types/host.js';
import type { HostPolicy } from '$tim/projects/host_policy.js';

export type NewProjectSource = 'local' | 'git-url' | 'directory';

/** A host that the user can choose for a new project. */
export interface NewProjectHost {
  /** Null is the server. */
  hostId: string | null;
  name: string;
  state: HostState;
}

export const HOST_STATE_LABELS: Record<Exclude<HostState, 'online'>, string> = {
  offline: 'Offline',
  never_connected: 'Never connected',
  revoked: 'Revoked',
};

/** The choices of the Host select. The server is always first, also without a host list. */
export function newProjectHosts(
  views: Pick<HostView, 'hostId' | 'name' | 'kind' | 'state'>[]
): NewProjectHost[] {
  const server = views.find((view) => view.kind === 'server');
  return [
    { hostId: null, name: server?.name ?? 'Server', state: 'online' },
    ...views
      .filter((view) => view.kind === 'runner')
      .map(({ hostId, name, state }) => ({ hostId, name, state })),
  ];
}

/** The host policy that the page preselects. A project on the server gets no policy here. */
export function defaultHostPolicy(hostId: string | null): HostPolicy | null {
  return hostId === null ? null : { mode: 'required', hostId };
}

/** The step 1 inputs of the New Project page. */
export interface NewProjectSourceForm {
  /** Null is the server. */
  hostId: string | null;
  source: NewProjectSource;
  /** The path for the `local` and `directory` sources. */
  path: string;
  url: string;
  /** The optional clone target for the `git-url` source. Empty uses the suggestion. */
  cloneTarget: string;
  createDirectory: boolean;
}

type NewProjectSourceInput =
  | { source: 'local'; path: string }
  | { source: 'git-url'; url: string; directory?: string }
  | { source: 'directory'; path: string; create: boolean };

/** The argument of `detectNewProject`. Without `hostId`, the source is on the server. */
export type NewProjectSourceRequest = NewProjectSourceInput & { hostId?: string };

export type NewProjectCreateRequest = NewProjectSourceRequest & {
  name?: string;
  description?: string;
  hostPolicy?: HostPolicy;
};

/** Builds the detect request, or returns null when the required field is empty. */
export function buildDetectRequest(form: NewProjectSourceForm): NewProjectSourceRequest | null {
  const source = buildSourceInput(form);
  return source && form.hostId !== null ? { ...source, hostId: form.hostId } : source;
}

function buildSourceInput(form: NewProjectSourceForm): NewProjectSourceInput | null {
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
 * fixed to the detected target directory, so the create clones where the page said it would. An
 * empty target means that the runner host chooses the directory.
 */
export function buildCreateRequest(
  detected: NewProjectSourceRequest,
  detection: Pick<NewProjectDetection, 'targetDirectory'>,
  fields: {
    name: string;
    description: string;
    projectAgent?: boolean;
    hostPolicy?: HostPolicy | null;
  }
): NewProjectCreateRequest {
  const { hostId } = detected;
  const base: NewProjectSourceInput =
    detected.source === 'git-url'
      ? {
          source: 'git-url',
          url: detected.url,
          ...(detection.targetDirectory ? { directory: detection.targetDirectory } : {}),
        }
      : detected;
  const name = fields.name.trim();
  const description = fields.description.trim();
  return {
    ...base,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(fields.projectAgent === false ? { projectAgent: false } : {}),
    ...(hostId ? { hostId, ...(fields.hostPolicy ? { hostPolicy: fields.hostPolicy } : {}) } : {}),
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
export function detectionRows(
  detection: NewProjectDetection,
  host: Pick<NewProjectHost, 'hostId' | 'name'>
): DetectionRow[] {
  const rows: DetectionRow[] = [
    { label: 'Host', value: host.hostId === null ? `${host.name} (server)` : host.name },
    { label: 'Kind', value: detection.kind === 'directory' ? 'Directory' : 'Repository' },
    { label: 'Repository ID', value: detection.repositoryId ?? 'Assigned at create' },
    { label: 'Remote URL', value: detection.remoteUrl ?? 'None' },
  ];
  const hostChoosesTarget =
    host.hostId !== null && detection.source === 'git-url' && !detection.targetDirectory;
  if (hostChoosesTarget) {
    rows.push({ label: 'Target directory', value: 'Default directory on the host' });
  } else if (detection.insideGitRepository) {
    rows.push({ label: 'Enclosing repository', value: detection.gitRoot ?? 'Unknown' });
  } else if (detection.kind === 'repository') {
    rows.push({ label: 'Git root', value: detection.gitRoot ?? 'None' });
  }
  if (!hostChoosesTarget) {
    rows.push(
      { label: 'Target directory', value: detection.targetDirectory || 'None' },
      { label: 'Path exists', value: detection.pathExists ? 'Yes' : 'No' }
    );
  }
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
