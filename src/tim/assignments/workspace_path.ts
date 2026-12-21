// Path helpers for workspace locations. This module has no database or Git dependencies, so
// modules that tests often mock (such as workspace_identifier) are not needed to use it.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Normalizes a path the same way as stored workspace paths: realpath, then resolved. */
export function realpathWorkspacePath(input: string): string {
  const resolved =
    typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(input)
      : fs.realpathSync(input);
  return normalizeWorkspacePath(resolved);
}

/**
 * `getGitRoot()` returns the current directory when it finds no repository, so check for a `.git`
 * (a directory, or a file in worktrees) or `.jj` entry at the root.
 */
export function hasRepositoryMarker(root: string): boolean {
  return fs.existsSync(path.join(root, '.git')) || fs.existsSync(path.join(root, '.jj'));
}

export function normalizeWorkspacePath(input: string): string {
  const normalized = path.resolve(input);
  if (process.platform === 'win32') {
    const withBackslashes = normalized.replace(/\//g, '\\');
    return normalizeDriveLetter(withBackslashes);
  }

  return normalized;
}

function normalizeDriveLetter(p: string): string {
  if (!/^[a-zA-Z]:/.test(p)) {
    return p;
  }
  return p.charAt(0).toUpperCase() + p.slice(1);
}
