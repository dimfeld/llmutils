// Directory autocomplete for the new-chat dialog. The web server and `tim runner` both use this
// module, so it must use relative imports only.

import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { expandLeadingTilde } from './paths.js';

export const MAX_DIRECTORY_ENTRIES = 200;

export type ListDirectoriesResult =
  | {
      ok: true;
      /** The resolved parent directory, with a trailing slash. */
      path: string;
      /** Names of the matching subdirectories, sorted. */
      entries: string[];
    }
  | { ok: false; error: string };

async function isDirectory(fullPath: string): Promise<boolean> {
  try {
    return (await fs.stat(fullPath)).isDirectory();
  } catch {
    // A broken symlink or an entry that disappeared is not a directory.
    return false;
  }
}

/**
 * List the subdirectories that complete the text in a directory field. The text up to the last `/`
 * is the parent directory, and the rest is the start of the name. Dot-directories show only when
 * the partial name starts with `.`.
 */
export async function listDirectories(input: string): Promise<ListDirectoriesResult> {
  const expanded = expandLeadingTilde(input.trim() === '~' ? '~/' : input.trim());
  const slashIndex = expanded.lastIndexOf('/');
  if (slashIndex < 0) {
    return { ok: false, error: 'Enter an absolute path.' };
  }
  const parentText = expanded.slice(0, slashIndex + 1);
  const segment = expanded.slice(slashIndex + 1);
  if (!path.isAbsolute(parentText)) {
    return { ok: false, error: 'Enter an absolute path.' };
  }

  const parent = path.resolve(parentText);
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(parent, { withFileTypes: true });
  } catch (err) {
    return { ok: false, error: `Cannot read ${parent}: ${(err as Error).message}` };
  }

  const showHidden = segment.startsWith('.');
  const candidates = dirents.filter(
    (dirent) =>
      dirent.name.startsWith(segment) &&
      (showHidden || !dirent.name.startsWith('.')) &&
      (dirent.isDirectory() || dirent.isSymbolicLink())
  );

  const matches: string[] = [];
  for (const dirent of candidates) {
    if (dirent.isDirectory() || (await isDirectory(path.join(parent, dirent.name)))) {
      matches.push(dirent.name);
    }
  }
  matches.sort((a, b) => a.localeCompare(b));

  return {
    ok: true,
    path: parent.endsWith('/') ? parent : `${parent}/`,
    entries: matches.slice(0, MAX_DIRECTORY_ENTRIES),
  };
}
