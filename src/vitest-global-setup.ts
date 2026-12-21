// Runs once in the Vitest main process, before the workers start.
//
// Each run gets its own TMPDIR, which is removed at the end of the run. This also removes the
// directories that a test forgot to remove, or could not remove because it timed out. A run that
// is killed cannot do its teardown, so a later run removes the old directories of dead processes.

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// Keep this short. Some tests create Unix sockets below it, and socket paths have a length limit.
const RUN_DIR_PREFIX = 'tim-run-';
const RUN_DIR_PATTERN = /^tim-run-(\d+)-/;

// A process that is not visible is not always dead. Codex runs commands in a sandbox that shares the
// temporary directory but has its own PID namespace, so all other runs look dead from there. Thus
// remove a directory only when it is also too old to belong to an active run.
const MIN_DEAD_RUN_DIR_AGE_MS = 24 * 60 * 60 * 1000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function removeDeadRunDirs(parentDir: string): Promise<void> {
  for (const name of await fs.readdir(parentDir)) {
    const match = RUN_DIR_PATTERN.exec(name);
    if (!match || isProcessAlive(Number(match[1]))) continue;

    const runDir = path.join(parentDir, name);
    // A different run can remove the directory at the same time.
    const stats = await fs.stat(runDir).catch(() => null);
    if (!stats || Date.now() - stats.mtimeMs < MIN_DEAD_RUN_DIR_AGE_MS) continue;

    // Ignore failures, for example a directory that belongs to a different user.
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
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
