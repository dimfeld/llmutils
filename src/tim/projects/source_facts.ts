// What a host and a create request say about the source of a new project. No function here uses a
// database. The web server asks a runner host, and the CLI on a runner machine checks its own
// directories, so this must use relative imports only.

import { deriveRepositoryName, parseGitRemoteUrl } from '../../common/git_url_parser.js';
import type { ProjectKind } from '../db/project.js';
import {
  ProjectCreateRefusedError,
  type ProjectDetection,
  type ProjectSourceInput,
} from './create_project.js';
import type { CloneRequest, HostDirectoryInfo, InspectDirectoryRequest } from './host_directory.js';

/** The machine that has, or gets, the source of a new project. */
export interface SourceHost {
  /** The display name, for messages. */
  name: string;
  /** Throws when the host cannot check the path. */
  inspect: (request: InspectDirectoryRequest) => Promise<HostDirectoryInfo>;
  /** Returns the resolved path of the clone. */
  clone: (request: CloneRequest) => Promise<string>;
}

/** What the host and the request say about a source. The server database is not used for this. */
export interface SourceFacts extends Pick<
  ProjectDetection,
  | 'kind'
  | 'repositoryId'
  | 'remoteUrl'
  | 'gitRoot'
  | 'targetDirectory'
  | 'pathExists'
  | 'insideGitRepository'
> {
  problems: string[];
}

function directoryFacts(info: HostDirectoryInfo, kind: ProjectKind): SourceFacts {
  return {
    kind,
    repositoryId: null,
    remoteUrl: null,
    gitRoot: null,
    targetDirectory: info.path,
    pathExists: info.exists,
    insideGitRepository: false,
    problems: [],
  };
}

/** The facts for the repository that contains an inspected path, or null when there is none. */
function repositoryFacts(info: HostDirectoryInfo): SourceFacts | null {
  if (!info.isGitRepository || !info.gitRoot) return null;
  return {
    kind: 'repository',
    // Without an origin remote there is no ID here. The server assigns a `local__` ID.
    repositoryId: info.repositoryId ?? null,
    remoteUrl: info.repositoryId ? (info.remoteUrl ?? null) : null,
    gitRoot: info.gitRoot,
    targetDirectory: info.gitRoot,
    pathExists: true,
    insideGitRepository: false,
    problems: [],
  };
}

async function readGitUrlFacts(
  host: SourceHost,
  source: Extract<ProjectSourceInput, { source: 'git-url' }>
): Promise<SourceFacts> {
  const url = source.url.trim();
  const directory = source.directory?.trim();
  const parsed = parseGitRemoteUrl(url);
  const facts: SourceFacts = {
    kind: 'repository',
    repositoryId: null,
    remoteUrl: url,
    gitRoot: directory || null,
    // Empty: the host chooses the directory when it clones.
    targetDirectory: directory ?? '',
    pathExists: false,
    insideGitRepository: false,
    problems: [],
  };
  if (!parsed?.repository) {
    facts.problems.push(`Cannot parse the Git URL: ${source.url}`);
    return facts;
  }
  facts.repositoryId = deriveRepositoryName(parsed);
  if (directory) {
    const info = await host.inspect({ path: directory });
    facts.gitRoot = info.path;
    facts.targetDirectory = info.path;
    facts.pathExists = info.exists;
    // The host refuses other directories that are not empty when it clones.
    if (info.exists && info.gitRoot === info.path) {
      facts.problems.push(`The clone target exists and is not an empty directory: ${info.path}`);
    }
  }
  return facts;
}

/** Asks the host about a source. This changes nothing on the host. */
export async function readSourceFacts(
  host: SourceHost,
  source: ProjectSourceInput
): Promise<SourceFacts> {
  if (source.source === 'git-url') return readGitUrlFacts(host, source);

  const info = await host.inspect({ path: source.path });
  const missing = `Path does not exist: ${info.path}`;
  if (source.source === 'local') {
    const facts = (info.exists && repositoryFacts(info)) || directoryFacts(info, 'repository');
    if (!info.exists) {
      facts.problems.push(missing);
    } else if (!facts.gitRoot) {
      facts.problems.push(`${info.path} is not inside a Git or jj repository.`);
    }
    return facts;
  }

  // A path inside a repository uses the repository project, also when the path does not exist.
  const repository = repositoryFacts(info);
  const facts = repository
    ? { ...repository, insideGitRepository: true }
    : directoryFacts(info, 'directory');
  if (!info.exists && !source.create) facts.problems.push(missing);
  return facts;
}

/** Clones the repository or creates the directory, if necessary. Returns the final facts. */
export async function prepareSource(
  host: SourceHost,
  source: ProjectSourceInput,
  facts: SourceFacts
): Promise<SourceFacts> {
  if (source.source === 'git-url') {
    const clonePath = await host.clone({
      url: source.url.trim(),
      targetPath: facts.targetDirectory || undefined,
    });
    const cloned = repositoryFacts(await host.inspect({ path: clonePath }));
    if (cloned?.repositoryId !== facts.repositoryId) {
      throw new ProjectCreateRefusedError(
        `The clone at ${clonePath} has the identity ${cloned?.repositoryId ?? 'unknown'}, not ${facts.repositoryId}.`
      );
    }
    return { ...cloned!, remoteUrl: facts.remoteUrl };
  }

  // Only a `directory` source with `create` gets here with a missing path.
  if (!facts.pathExists) {
    const info = await host.inspect({ path: facts.targetDirectory, create: true });
    if (info.isGitRepository) {
      throw new ProjectCreateRefusedError(
        `The directory ${info.path} on host ${host.name} is now in the repository ${info.gitRoot}. Check the source again.`
      );
    }
    return directoryFacts(info, 'directory');
  }
  return facts;
}
