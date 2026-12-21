import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { deriveRepositoryName, parseGitRemoteUrl } from '../../common/git_url_parser.js';
import { createBareRepository, createCheckout } from '../../lib/test-utils/git_remote.js';
import { openDatabase } from '../db/database.js';
import { listProjects } from '../db/project.js';
import type { RunnerToServerMessage } from './protocol.js';
import { RunnerSetupHandler } from './setup_handler.js';

const ORIGIN = 'https://example.com/owner/repo.git';

describe('RunnerSetupHandler', () => {
  let tempDir: string;
  let db: Database;
  let sent: RunnerToServerMessage[];
  let handler: RunnerSetupHandler;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-setup-handler-')));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('HOME', tempDir);
    db = openDatabase(':memory:');
    sent = [];
    handler = new RunnerSetupHandler({
      db,
      send: (message) => {
        sent.push(message);
        return true;
      },
    });
  });

  afterEach(async () => {
    // No request may write a project on the runner.
    expect(listProjects(db)).toEqual([]);
    db.close(false);
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function inspect(target: string, create?: boolean): Promise<RunnerToServerMessage> {
    await handler.handleInspectDirectory({
      type: 'inspect_directory',
      requestId: 'r1',
      path: target,
      ...(create === undefined ? {} : { create }),
    });
    expect(sent).toHaveLength(1);
    return sent.pop()!;
  }

  async function clone(url: string, targetPath?: string): Promise<RunnerToServerMessage> {
    await handler.handleCloneRepository({
      type: 'clone_repository',
      requestId: 'r1',
      url,
      targetPath,
    });
    expect(sent).toHaveLength(1);
    return sent.pop()!;
  }

  describe('inspect_directory', () => {
    test('gives the identity of a checkout, also from a subdirectory and with ~', async () => {
      const checkout = await createCheckout(path.join(tempDir, 'repo'), ORIGIN);
      const subdirectory = path.join(checkout, 'src');
      await fs.mkdir(subdirectory);
      const expected = {
        type: 'directory_info',
        requestId: 'r1',
        ok: true,
        exists: true,
        isGitRepository: true,
        gitRoot: checkout,
        remoteUrl: ORIGIN,
        repositoryId: deriveRepositoryName(parseGitRemoteUrl(ORIGIN)!),
      };
      expect(await inspect('~/repo/')).toEqual({ ...expected, path: checkout });
      expect(await inspect(subdirectory)).toEqual({ ...expected, path: subdirectory });
    });

    test('gives no repository ID for a checkout without a remote', async () => {
      const checkout = await createCheckout(path.join(tempDir, 'local'));
      expect(await inspect(checkout)).toEqual({
        type: 'directory_info',
        requestId: 'r1',
        ok: true,
        path: checkout,
        exists: true,
        isGitRepository: true,
        gitRoot: checkout,
      });
    });

    test('reports a directory without Git', async () => {
      const notes = path.join(tempDir, 'notes');
      await fs.mkdir(notes);
      expect(await inspect(notes)).toEqual({
        type: 'directory_info',
        requestId: 'r1',
        ok: true,
        path: notes,
        exists: true,
        isGitRepository: false,
      });
    });

    test('creates a missing directory only with create', async () => {
      const missing = path.join(tempDir, 'new', 'notes');
      expect(await inspect(missing)).toEqual({
        type: 'directory_info',
        requestId: 'r1',
        ok: true,
        path: missing,
        exists: false,
        isGitRepository: false,
      });
      await expect(fs.stat(missing)).rejects.toThrow('ENOENT');

      expect(await inspect(missing, true)).toMatchObject({
        ok: true,
        path: missing,
        exists: true,
        created: true,
      });
      expect((await fs.stat(missing)).isDirectory()).toBe(true);
    });

    test('gives the identity of the repository that a missing directory is in', async () => {
      const checkout = await createCheckout(path.join(tempDir, 'repo'), ORIGIN);
      const link = path.join(tempDir, 'link');
      await fs.symlink(checkout, link);
      // The existing part of the path is resolved.
      expect(await inspect(path.join(link, 'new', 'notes'))).toEqual({
        type: 'directory_info',
        requestId: 'r1',
        ok: true,
        path: path.join(checkout, 'new', 'notes'),
        exists: false,
        isGitRepository: true,
        gitRoot: checkout,
        remoteUrl: ORIGIN,
        repositoryId: deriveRepositoryName(parseGitRemoteUrl(ORIGIN)!),
      });
      expect(await fs.readdir(checkout)).toEqual(['.git']);
    });

    test('refuses a relative path and a file', async () => {
      expect(await inspect('notes', true)).toMatchObject({
        ok: false,
        error: 'Enter an absolute path.',
      });
      const file = path.join(tempDir, 'file.txt');
      await fs.writeFile(file, '');
      expect(await inspect(file, true)).toMatchObject({
        ok: false,
        error: `Path is not a directory: ${file}`,
      });
    });
  });

  describe('clone_repository', () => {
    test('clones into the given target and into the default target', async () => {
      const bare = await createBareRepository(tempDir, 'widget');
      const target = path.join(tempDir, 'work', 'widget');
      expect(await clone(bare, '~/work/widget')).toEqual({
        type: 'clone_result',
        requestId: 'r1',
        ok: true,
        path: target,
      });
      expect(await fs.readFile(path.join(target, 'README.md'), 'utf8')).toBe('# Test\n');

      const defaultTarget = path.join(tempDir, 'data', 'tim', 'projects', 'widget');
      expect(await clone(bare)).toMatchObject({ ok: true, path: defaultTarget });
      expect(await clone(bare)).toMatchObject({ ok: true, path: `${defaultTarget}-2` });
    });

    test('refuses a target that is not empty or not absolute', async () => {
      const target = path.join(tempDir, 'full');
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, 'keep.txt'), 'keep');
      expect(await clone(ORIGIN, target)).toMatchObject({
        ok: false,
        error: `The clone target exists and is not an empty directory: ${target}`,
      });
      expect(await fs.readdir(target)).toEqual(['keep.txt']);
      expect(await clone(ORIGIN, 'full')).toMatchObject({
        ok: false,
        error: 'Enter an absolute path.',
      });
    });

    test('gives the Git error, and refuses a URL without a repository name', async () => {
      const missing = path.join(tempDir, 'remotes', 'missing.git');
      const failed = await clone(missing);
      expect(failed).toMatchObject({ type: 'clone_result', ok: false });
      expect((failed as { error: string }).error).toContain(`git clone of ${missing} failed: `);
      expect((failed as { error: string }).error).toContain('does not exist');
      expect(await clone('')).toMatchObject({ ok: false, error: 'Cannot parse the Git URL: ' });
    });
  });
});
