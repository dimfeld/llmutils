// Clone helpers. The web server, the CLI, and `tim runner` all use this module, so it must use
// relative imports only.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { getTimDataDir } from '../../common/config_paths.js';
import { spawnAndLogOutput } from '../../common/process.js';

export function isNonEmptyDirectoryOrFile(target: string): boolean {
  if (!fs.existsSync(target)) {
    return false;
  }
  if (!fs.statSync(target).isDirectory()) {
    return true;
  }
  return fs.readdirSync(target).length > 0;
}

/** `<tim data dir>/projects/<name>`, or `<name>-2`, `<name>-3`, ... when that exists. */
export function defaultCloneTarget(repositoryName: string): string {
  const base = path.join(getTimDataDir(), 'projects', repositoryName);
  let candidate = base;
  for (let suffix = 2; fs.existsSync(candidate); suffix++) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

/** `git clone` failed. The message has the Git error text. */
export class GitCloneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitCloneError';
  }
}

/** Clones `url` into `target` and creates its parent. Throws `GitCloneError` when Git fails. */
export async function cloneRepository(
  url: string,
  target: string,
  options: { env?: Record<string, string> } = {}
): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const result = await spawnAndLogOutput(['git', 'clone', url, target], {
    quiet: true,
    ...(options.env ? { env: options.env } : {}),
  });
  if (result.exitCode !== 0) {
    throw new GitCloneError(
      `git clone of ${url} failed: ${result.stderr.trim() || result.stdout.trim()}`
    );
  }
}
