import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { removeDeadRunDirs } from './vitest-global-setup.js';

describe('removeDeadRunDirs', () => {
  let parentDir: string;
  let deadPid: number;

  beforeEach(async () => {
    parentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'run-dirs-'));
    // This process has exited when spawnSync returns.
    deadPid = spawnSync('true').pid;
  });

  afterEach(async () => {
    await fs.rm(parentDir, { recursive: true, force: true });
  });

  async function makeDir(name: string, ageHours: number): Promise<void> {
    const dir = path.join(parentDir, name);
    await fs.mkdir(dir);
    const time = new Date(Date.now() - ageHours * 60 * 60 * 1000);
    await fs.utimes(dir, time, time);
  }

  test('removes an old directory of a dead process', async () => {
    await makeDir(`tim-run-${deadPid}-old`, 25);
    await removeDeadRunDirs(parentDir);
    expect(await fs.readdir(parentDir)).toEqual([]);
  });

  test('keeps a recent directory whose process is not visible', async () => {
    await makeDir(`tim-run-${deadPid}-recent`, 1);
    await removeDeadRunDirs(parentDir);
    expect(await fs.readdir(parentDir)).toEqual([`tim-run-${deadPid}-recent`]);
  });

  test('keeps old directories of active processes and other tools', async () => {
    const names = [`tim-run-${process.pid}-active`, 'tim-run-prompt-schema-test-x'].sort();
    for (const name of names) await makeDir(name, 25);
    await removeDeadRunDirs(parentDir);
    expect((await fs.readdir(parentDir)).sort()).toEqual(names);
  });
});
