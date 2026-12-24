// The launch directory and the launch error. The web server and `tim runner` both use this module,
// so it must use relative imports only.

import fs from 'node:fs';
import path from 'node:path';

import { expandLeadingTilde } from './paths.js';

/** A launch that cannot run on this machine. The message is shown to the user. */
export class LaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchError';
  }
}

/** Check that a path is an absolute, existing directory. Throws `LaunchError`. */
export function resolveLaunchDirectory(inputPath: string): string {
  const directory = expandLeadingTilde(inputPath.trim());
  if (!path.isAbsolute(directory)) {
    throw new LaunchError(`The directory must be an absolute path: ${inputPath}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LaunchError(`The directory does not exist: ${directory}`);
    }
    throw new LaunchError(`Cannot read the directory ${directory}: ${(err as Error).message}`);
  }
  if (!stat.isDirectory()) {
    throw new LaunchError(`The path is not a directory: ${directory}`);
  }
  return path.resolve(directory);
}
