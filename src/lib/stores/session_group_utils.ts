interface ParsedSessionGroupKey {
  remote: string;
  /** Set for a path group of a session on a remote host (`|<hostId>|<path>`). */
  hostId: string | null;
  workspacePath: string;
}

/** A host ID followed by `|`. Host IDs never start with `/`, so a local path does not match. */
const REMOTE_PATH_GROUP_PATTERN = /^([a-z0-9][a-z0-9._-]{0,63})\|(.*)$/s;

function parseSessionGroupKey(groupKey: string): ParsedSessionGroupKey {
  const separatorIndex = groupKey.indexOf('|');
  if (separatorIndex === -1) {
    return {
      remote: groupKey,
      hostId: null,
      workspacePath: '',
    };
  }

  const remote = groupKey.slice(0, separatorIndex);
  const rest = groupKey.slice(separatorIndex + 1);
  const hostMatch = remote ? null : REMOTE_PATH_GROUP_PATTERN.exec(rest);
  return {
    remote,
    hostId: hostMatch?.[1] ?? null,
    workspacePath: hostMatch ? hostMatch[2] : rest,
  };
}

export function getSessionGroupKey(projectId: number | null, groupKey: string): string {
  const { remote, hostId, workspacePath } = parseSessionGroupKey(groupKey);
  if (remote) {
    return remote;
  }

  if (projectId == null) {
    return groupKey;
  }

  const workingDirectory = workspacePath || '';
  // Equal paths on two hosts are two groups.
  return hostId ? `${projectId}|${hostId}|${workingDirectory}` : `${projectId}|${workingDirectory}`;
}

function getWorkspacePathFromSessionGroupKey(groupKey: string): string {
  return parseSessionGroupKey(groupKey).workspacePath;
}

function formatSessionWorkspaceLabel(groupKey: string): string {
  const workspacePath = getWorkspacePathFromSessionGroupKey(groupKey);
  if (!workspacePath) return 'Unknown';
  const segments = workspacePath.replace(/\/+$/, '').split('/');
  return segments.slice(-2).join('/');
}

function getRepositoryLabelFromSessionGroupKey(groupKey: string): string {
  const repositoryPart = parseSessionGroupKey(groupKey).remote;
  if (!repositoryPart) {
    return '';
  }

  const withoutScheme = repositoryPart.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const pathPart = withoutScheme;
  const scpParts = pathPart.split(':');
  const normalizedPath =
    scpParts.length > 1
      ? scpParts.slice(1).join(':').replace(/\/+$/, '')
      : pathPart.replace(/\/+$/, '');

  const segments = normalizedPath.split('/').filter(Boolean);
  const last = segments.at(-1);
  if (!last) {
    return '';
  }
  return last.replace(/\.git$/, '');
}

/**
 * The label of a session group. A path group of a remote host gets the host name (or the host
 * ID) in parentheses, so that equal paths on two hosts can be told apart.
 */
export function getSessionGroupLabel(
  groupKey: string,
  projectName?: string,
  hostName?: string | null
): string {
  const label = getBaseSessionGroupLabel(groupKey, projectName);
  const { remote, hostId } = parseSessionGroupKey(groupKey);
  if (remote || !hostId) {
    return label;
  }
  return `${label} (${hostName || hostId})`;
}

function getBaseSessionGroupLabel(groupKey: string, projectName?: string): string {
  const repositoryLabel = getRepositoryLabelFromSessionGroupKey(groupKey);
  const workspaceLabel = formatSessionWorkspaceLabel(groupKey);

  if (projectName) {
    if (repositoryLabel || workspaceLabel === 'Unknown') {
      return projectName;
    }
    return `${projectName} (${workspaceLabel})`;
  }

  if (!repositoryLabel) {
    return workspaceLabel;
  }
  if (workspaceLabel === 'Unknown' || workspaceLabel === repositoryLabel) {
    return repositoryLabel;
  }
  return repositoryLabel;
}
