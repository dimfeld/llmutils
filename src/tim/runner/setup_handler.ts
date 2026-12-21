import type { Database } from 'bun:sqlite';

import { cloneOnThisMachine, inspectHostDirectory } from '../projects/host_directory.js';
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
      const { created, ...info } = await inspectHostDirectory(this.options.db, message);
      reply = { ...base, ok: true, ...info, ...(created ? { created } : {}) };
    } catch (err) {
      reply = { ...base, ok: false, error: errorText(err) };
    }
    this.options.send(reply);
  }

  async handleCloneRepository(message: CloneRepositoryMessage): Promise<void> {
    const base = { type: 'clone_result' as const, requestId: message.requestId };
    let reply: CloneResultMessage;
    try {
      // No user can answer a password prompt on the runner. Without this, Git waits for the terminal.
      const clonePath = await cloneOnThisMachine(message, { env: { GIT_TERMINAL_PROMPT: '0' } });
      reply = { ...base, ok: true, path: clonePath };
    } catch (err) {
      reply = { ...base, ok: false, error: errorText(err) };
    }
    this.options.send(reply);
  }
}
