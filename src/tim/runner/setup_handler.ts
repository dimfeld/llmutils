import type { Database } from 'bun:sqlite';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { parseGitRemoteUrl } from '../../common/git_url_parser.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { realpathWorkspacePath } from '../assignments/workspace_path.js';
import { expandLeadingTilde } from '../launch/paths.js';
import {
  cloneRepository,
  defaultCloneTarget,
  isNonEmptyDirectoryOrFile,
} from '../projects/clone_repository.js';
import type {
  CloneRepositoryMessage,
  CloneResultMessage,
  DirectoryInfoMessage,
  InspectDirectoryMessage,
  RunnerToServerMessage,
} from './protocol.js';

export interface RunnerSetupHandlerOptions {
  /** Only read, to find the repository identity. The handler never writes project rows. */
  db: Database;
  /** Sends a message to the server. Returns false when the connection is not ready. */
  send: (message: RunnerToServerMessage) => boolean;
}

/** Expands a leading `~` and refuses a path that is not absolute. */
function resolveHostPath(input: string): string {
  const expanded = expandLeadingTilde(input.trim());
  if (!path.isAbsolute(expanded)) {
    throw new Error('Enter an absolute path.');
  }
  return path.resolve(expanded);
}

async function statOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.stat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Answers `inspect_directory` and `clone_repository` messages on the runner host. The requests have
 * no project, so the server can also use them for a project that does not exist yet.
 */
export class RunnerSetupHandler {
  constructor(private readonly options: RunnerSetupHandlerOptions) {}

  async handleInspectDirectory(message: InspectDirectoryMessage): Promise<void> {
    const base = { type: 'directory_info' as const, requestId: message.requestId };
    let reply: DirectoryInfoMessage;
    try {
      reply = { ...base, ok: true, ...(await this.inspect(message)) };
    } catch (err) {
      reply = { ...base, ok: false, error: errorText(err) };
    }
    this.options.send(reply);
  }

  async handleCloneRepository(message: CloneRepositoryMessage): Promise<void> {
    const base = { type: 'clone_result' as const, requestId: message.requestId };
    let reply: CloneResultMessage;
    try {
      reply = { ...base, ok: true, path: await this.clone(message) };
    } catch (err) {
      reply = { ...base, ok: false, error: errorText(err) };
    }
    this.options.send(reply);
  }

  private async inspect(
    message: InspectDirectoryMessage
  ): Promise<Omit<DirectoryInfoMessage, 'type' | 'requestId' | 'ok'>> {
    const target = resolveHostPath(message.path);
    const stats = await statOrNull(target);
    if (stats && !stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${target}`);
    }
    if (!stats) {
      if (!message.create) {
        return { path: target, exists: false };
      }
      await fs.mkdir(target, { recursive: true });
    }

    const identity = await getRepositoryIdentity({ cwd: target, db: this.options.db });
    return {
      path: realpathWorkspacePath(target),
      exists: true,
      isGitRepository: identity.isGitRepository,
      ...(identity.isGitRepository ? { gitRoot: identity.gitRoot } : {}),
      ...(identity.remoteUrl ? { remoteUrl: identity.remoteUrl } : {}),
      // Other IDs are only valid on this machine, so the server cannot compare them.
      ...(identity.source === 'remote' ? { repositoryId: identity.repositoryId } : {}),
      ...(stats ? {} : { created: true }),
    };
  }

  private async clone(message: CloneRepositoryMessage): Promise<string> {
    const url = message.url.trim();
    const repository = parseGitRemoteUrl(url)?.repository;
    if (!repository) {
      throw new Error(`Cannot parse the Git URL: ${url}`);
    }
    const target = message.targetPath
      ? resolveHostPath(message.targetPath)
      : defaultCloneTarget(repository);
    if (isNonEmptyDirectoryOrFile(target)) {
      throw new Error(`The clone target exists and is not an empty directory: ${target}`);
    }
    // No user can answer a password prompt on the runner. Without this, Git waits for the terminal.
    await cloneRepository(url, target, { env: { GIT_TERMINAL_PROMPT: '0' } });
    return realpathWorkspacePath(target);
  }
}
