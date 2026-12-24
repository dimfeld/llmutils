import { parseGitRemoteUrl } from '../../../common/git_url_parser.js';
import type { Project } from '$tim/db/project.js';
import { isLocalRepositoryId } from '$tim/db/project_location.js';

/** A remote that is a path on the server cannot give a clone to a different machine. */
function isServerPath(remoteUrl: string): boolean {
  const parsed = parseGitRemoteUrl(remoteUrl);
  return !parsed || parsed.protocol === 'file';
}

/** Why a managed machine cannot get the project, or null when it can clone it. */
export function getCloneRefusal(project: Project): string | null {
  const refuse = (reason: string): string =>
    `Project ${project.name || project.repository_id} ${reason}`;
  if (project.kind === 'directory') {
    return refuse('is a directory project, so a managed machine cannot get it');
  }
  if (isLocalRepositoryId(project.repository_id) || !project.remote_url) {
    return refuse('has no remote, so a managed machine cannot clone it');
  }
  if (isServerPath(project.remote_url)) {
    return refuse(
      'has a remote that is a path on the server, so a managed machine cannot clone it'
    );
  }
  return null;
}
