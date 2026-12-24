import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { commitAll, createSourceRepo } from '$common/cli_build.test-helpers.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import {
  FAKE_ORGANIZATION,
  FAKE_TOKEN,
  FakeSprites,
  type FakeSprite,
} from './fake_sprites.test-helpers.js';
import { getRunnerArtifact, type RunnerPlatform } from './runner_build.js';
import { installRunner, type RunnerInstallation } from './runner_install.js';
import { SpritesAdapter } from './sprites_adapter.js';
import { SpritesClient } from './sprites_client.js';

const cpu: RunnerPlatform['cpu'] = process.arch === 'arm64' ? 'arm64' : 'x64';
const platform: RunnerPlatform = { os: 'linux', cpu };

interface Machine {
  id: string;
  home: string;
  sprite: FakeSprite;
}

let directory: string;
let sourceRoot: string;
let cacheDir: string;
let revision: string;
let db: Database;
let projectId: number;
let sprites: FakeSprites;
let adapter: SpritesAdapter;

async function createMachine(): Promise<Machine> {
  const { id, resource_name } = adapter.registerMachine(projectId);
  await adapter.createMachine(id);
  const sprite = sprites.sprites.get(resource_name)!;
  const home = await fs.mkdtemp(path.join(directory, 'home-'));
  sprite.env = { HOME: home };
  return { id, home, sprite };
}

function install(machine: Machine, wanted = revision): Promise<RunnerInstallation> {
  return installRunner(adapter, machine.id, {
    source: { revision: wanted, sourceRoot },
    cacheDir,
  });
}

/** Makes `uname` of the machine give these values. */
async function fakeUname(machine: Machine, system: string, hardware: string): Promise<void> {
  const bin = await fs.mkdtemp(path.join(directory, 'bin-'));
  await fs.writeFile(
    path.join(bin, 'uname'),
    `#!/bin/sh\nif [ "$1" = -s ]; then echo ${system}; else echo ${hardware}; fi\n`,
    { mode: 0o755 }
  );
  machine.sprite.env = { HOME: machine.home, PATH: `${bin}:${process.env.PATH}` };
}

/** Changes the cached executable, and keeps the artifact valid. */
async function replaceCachedTim(wanted: string, content: Buffer): Promise<void> {
  const { dir } = await getRunnerArtifact({ revision: wanted, sourceRoot, cacheDir, platform });
  await fs.writeFile(path.join(dir, 'tim'), content);
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
    files: Record<string, { size: number; sha256: string }>;
  };
  manifest.files.tim = {
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
}

function runLink(machine: Machine, argument: string): string {
  const link = path.join(machine.home, '.local/bin/tim');
  return execFileSync(link, [argument], { encoding: 'utf8' }).trim();
}

/** The number of file uploads. The provider API uses a WebSocket (a GET) for them. */
function uploads(): number {
  return sprites.requests.filter(({ method, path }) => method === 'GET' && path.endsWith('/exec'))
    .length;
}

async function installedRevisions(machine: Machine): Promise<string[]> {
  return fs.readdir(path.join(machine.home, '.local/share/tim-runner')).catch(() => []);
}

// The fake provider runs the guest commands on this machine.
describe.skipIf(process.platform !== 'linux')('installRunner', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-install-'));
    sourceRoot = path.join(directory, 'source');
    cacheDir = path.join(directory, 'cache');
    revision = await createSourceRepo(sourceRoot);
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    sprites = new FakeSprites();
    adapter = new SpritesAdapter({
      db,
      ownerId: 'server',
      organization: FAKE_ORGANIZATION,
      client: new SpritesClient({ token: FAKE_TOKEN, baseUrl: sprites.url }),
    });
  });

  afterEach(async () => {
    await sprites.stop();
    db.close(false);
    await fs.rm(directory, { recursive: true, force: true });
  });

  test('compiles once for two machines of the same architecture', async () => {
    const first = await createMachine();
    const second = await createMachine();

    const installed = await install(first);
    expect(installed).toEqual({
      revision,
      platform,
      executablePath: path.join(first.home, '.local/share/tim-runner', revision, 'tim'),
      built: true,
    });
    expect(await install(second)).toMatchObject({ revision, built: false });

    for (const machine of [first, second]) {
      expect(runLink(machine, '--version')).toBe(`${revision} (built in a test)`);
      // The executable finds its side file when it starts through the link.
      expect(runLink(machine, 'side-file')).toBe('true');
      expect(await installedRevisions(machine)).toEqual([revision]);
    }
    expect((await fs.stat(installed.executablePath)).mode & 0o777).toBe(0o755);
    // A repeated installation also succeeds.
    await install(first);
    expect(runLink(first, '--version')).toContain(revision);
  });

  test.each([
    ['Darwin', 'arm64'],
    ['Linux', 'riscv64'],
  ])('refuses the platform %s %s before a build', async (system, hardware) => {
    const machine = await createMachine();
    await fakeUname(machine, system, hardware);
    await expect(install(machine)).rejects.toThrow(`this platform (${system} ${hardware})`);
    await expect(fs.stat(cacheDir)).rejects.toThrow();
    expect(uploads()).toBe(0);
  });

  test('does not upload an artifact of another CPU when there are no sources', async () => {
    const machine = await createMachine();
    await install(machine);
    await fs.rm(sourceRoot, { recursive: true });
    await fakeUname(machine, 'Linux', cpu === 'x64' ? 'aarch64' : 'x86_64');
    const before = uploads();

    await expect(install(machine)).rejects.toThrow('the sources are missing');
    expect(uploads()).toBe(before);
  });

  test('keeps the previous installation after a failed one', async () => {
    const machine = await createMachine();
    await install(machine);

    const next = commitAll(sourceRoot);
    const { dir } = await getRunnerArtifact({ revision: next, sourceRoot, cacheDir, platform });
    const executable = await fs.readFile(path.join(dir, 'tim'));
    // An ELF file for an unknown machine cannot start.
    executable.writeUInt16LE(0xffff, 18);
    await replaceCachedTim(next, executable);

    await expect(install(machine, next)).rejects.toThrow(
      /did not start \(exit code 126\): .*(cannot execute|Exec format)/
    );
    expect(await installedRevisions(machine)).toEqual([revision]);
    expect(runLink(machine, '--version')).toContain(revision);

    await replaceCachedTim(next, Buffer.from('#!/bin/sh\necho 1234abc\n'));
    await expect(install(machine, next)).rejects.toThrow(
      `wrong version (exit code 0): expected revision ${next}, got "1234abc"`
    );
    expect(await installedRevisions(machine)).toEqual([revision]);
    expect(runLink(machine, '--version')).toContain(revision);
  });

  test('refuses a machine that is asleep', async () => {
    const machine = await createMachine();
    machine.sprite.status = 'suspended';
    await expect(install(machine)).rejects.toThrow('Wake the machine first');
  });
});
