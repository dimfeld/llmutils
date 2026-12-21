import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { listDirectories, MAX_DIRECTORY_ENTRIES } from './list_directories.js';

describe('tim/launch/list_directories', () => {
  let tempDir: string;
  const originalHome = process.env.HOME;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-list-dirs-test-')));
    await fs.mkdir(path.join(tempDir, 'projects'));
    await fs.mkdir(path.join(tempDir, 'photos'));
    await fs.mkdir(path.join(tempDir, 'music'));
    await fs.mkdir(path.join(tempDir, '.config'));
    await fs.writeFile(path.join(tempDir, 'profile.txt'), 'x');
  });

  afterEach(async () => {
    process.env.HOME = originalHome;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('lists the subdirectories that start with the partial segment', async () => {
    expect(await listDirectories(`${tempDir}/p`)).toEqual({
      ok: true,
      path: `${tempDir}/`,
      entries: ['photos', 'projects'],
    });
  });

  test('lists all visible subdirectories after a trailing slash, without files', async () => {
    expect(await listDirectories(`${tempDir}/`)).toEqual({
      ok: true,
      path: `${tempDir}/`,
      entries: ['music', 'photos', 'projects'],
    });
  });

  test('shows dot-directories only when the segment starts with a dot', async () => {
    const result = await listDirectories(`${tempDir}/.`);
    expect(result).toEqual({ ok: true, path: `${tempDir}/`, entries: ['.config'] });
  });

  test('includes symlinks to directories but not broken symlinks or symlinks to files', async () => {
    await fs.symlink(path.join(tempDir, 'projects'), path.join(tempDir, 'proj-link'));
    await fs.symlink(path.join(tempDir, 'profile.txt'), path.join(tempDir, 'prof-link'));
    await fs.symlink(path.join(tempDir, 'missing'), path.join(tempDir, 'pr-broken'));

    const result = await listDirectories(`${tempDir}/pr`);
    expect(result).toEqual({ ok: true, path: `${tempDir}/`, entries: ['proj-link', 'projects'] });
  });

  test('expands a leading ~', async () => {
    process.env.HOME = tempDir;
    expect(await listDirectories('~/p')).toEqual({
      ok: true,
      path: `${tempDir}/`,
      entries: ['photos', 'projects'],
    });
    expect(await listDirectories('~')).toMatchObject({ ok: true, path: `${tempDir}/` });
  });

  test('returns an error for a missing parent or a relative path', async () => {
    const missing = await listDirectories(`${tempDir}/missing/sub`);
    expect(missing.ok).toBe(false);
    expect(!missing.ok && missing.error).toContain(`${tempDir}/missing`);

    expect(await listDirectories('relative/path')).toEqual({
      ok: false,
      error: 'Enter an absolute path.',
    });
    expect(await listDirectories('nothing')).toEqual({
      ok: false,
      error: 'Enter an absolute path.',
    });
  });

  test(`returns at most ${MAX_DIRECTORY_ENTRIES} entries`, async () => {
    const many = path.join(tempDir, 'many');
    await fs.mkdir(many);
    await Promise.all(
      Array.from({ length: MAX_DIRECTORY_ENTRIES + 5 }, (_, i) =>
        fs.mkdir(path.join(many, `d${String(i).padStart(3, '0')}`))
      )
    );

    const result = await listDirectories(`${many}/`);
    expect(result.ok && result.entries).toHaveLength(MAX_DIRECTORY_ENTRIES);
    expect(result.ok && result.entries[0]).toBe('d000');
  });
});
