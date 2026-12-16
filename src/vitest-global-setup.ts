// Runs once in the Vitest main process, before the workers start.
//
// Each run gets its own TMPDIR, which is removed at the end of the run. This also removes the
// directories that a test forgot to remove, or could not remove because it timed out. A run that
// is killed cannot do its teardown, so the next run removes the directory of each dead process.

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// Keep this short. Some tests create Unix sockets below it, and socket paths have a length limit.
const RUN_DIR_PREFIX = 'tim-run-';
const RUN_DIR_PATTERN = /^tim-run-(\d+)-/;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function removeDeadRunDirs(parentDir: string): Promise<void> {
  for (const name of await fs.readdir(parentDir)) {
    const match = RUN_DIR_PATTERN.exec(name);
    if (match && !isProcessAlive(Number(match[1]))) {
      // Ignore failures, for example a directory that belongs to a different user.
      await fs.rm(path.join(parentDir, name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const originalTmpdir = process.env.TMPDIR;
  const parentDir = os.tmpdir();
  await removeDeadRunDirs(parentDir);

  const runDir = await fs.mkdtemp(path.join(parentDir, `${RUN_DIR_PREFIX}${process.pid}-`));
  process.env.TMPDIR = runDir;

  return async () => {
    if (originalTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = originalTmpdir;
    }
    await fs.rm(runDir, { recursive: true, force: true });
  };
}
