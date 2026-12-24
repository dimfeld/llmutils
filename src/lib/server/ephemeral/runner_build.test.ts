import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { commitAll, createSourceRepo } from '$common/cli_build.test-helpers.js';
import {
  compileRunner,
  getRunnerArtifact,
  resolveServerBuild,
  type RunnerArtifact,
  type RunnerPlatform,
} from './runner_build.js';

const platform: RunnerPlatform = { os: 'linux', cpu: process.arch === 'arm64' ? 'arm64' : 'x64' };

let directory: string;
let sourceRoot: string;
let cacheDir: string;
let revision: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-build-'));
  sourceRoot = path.join(directory, 'source');
  cacheDir = path.join(directory, 'cache');
  revision = await createSourceRepo(sourceRoot);
});

afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

function get(wanted = revision): Promise<RunnerArtifact> {
  return getRunnerArtifact({ revision: wanted, sourceRoot, cacheDir, platform });
}

function run(executable: string): string {
  return execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim();
}

/** The directory names below the cache directory of a revision. */
async function cached(wanted = revision): Promise<string[]> {
  return fs.readdir(path.join(cacheDir, wanted)).catch(() => []);
}

describe('resolveServerBuild', () => {
  const fromSource = { revision: null, sourceRoot: null };

  test('uses the revision of a clean checkout when the server runs from source', async () => {
    expect(await resolveServerBuild(fromSource, sourceRoot)).toEqual({ revision, sourceRoot });
  });

  test('uses the embedded values of a web build', async () => {
    const embedded = { revision: 'abc123', sourceRoot: '/built/here' };
    expect(await resolveServerBuild(embedded, sourceRoot)).toEqual(embedded);
  });

  test('rejects dirty and unknown revisions', async () => {
    await expect(
      resolveServerBuild({ revision: 'abc-dirty', sourceRoot }, sourceRoot)
    ).rejects.toThrow(/uncommitted changes.*rebuild the web app/);
    // A web build without a revision must not take the current revision of the sources.
    await expect(resolveServerBuild({ revision: null, sourceRoot }, sourceRoot)).rejects.toThrow(
      /revision of the server is unknown/
    );
    await expect(resolveServerBuild(fromSource, directory)).rejects.toThrow(/unknown/);
    await fs.writeFile(path.join(sourceRoot, 'src/new.ts'), '');
    await expect(resolveServerBuild(fromSource, sourceRoot)).rejects.toThrow(/uncommitted/);
  });
});

// Other systems must download a Bun runtime to compile for Linux.
describe.skipIf(process.platform !== 'linux')('getRunnerArtifact', { timeout: 60_000 }, () => {
  test('builds once, then uses the cache without the sources', async () => {
    const first = await get();
    expect(first).toEqual({
      dir: path.join(cacheDir, revision, `linux-${platform.cpu}`),
      revision,
      platform,
      built: true,
    });
    expect(run(path.join(first.dir, 'tim'))).toBe(`${revision} (built in a test)`);
    expect(await fs.readFile(path.join(first.dir, 'claude_code/tim_mcp.js'), 'utf8')).toContain(
      'mcp'
    );

    await fs.rm(sourceRoot, { recursive: true });
    expect(await get()).toEqual({ ...first, built: false });
    expect(await cached()).toEqual([`linux-${platform.cpu}`]);
  });

  test('builds a new revision', async () => {
    await get();
    const next = commitAll(sourceRoot);
    const artifact = await get(next);
    expect(artifact.built).toBe(true);
    expect(run(path.join(artifact.dir, 'tim'))).toContain(next);
  });

  test.each([
    ['a damaged executable', 'tim', (text: string) => `${text}x`],
    ['a damaged side file', 'claude_code/tim_mcp.js', () => 'broken'],
    ['a different manifest', 'manifest.json', (text: string) => text.replace('"linux"', '"other"')],
  ])('does not use an artifact with %s', async (_name, file, damage) => {
    const { dir } = await get();
    const target = path.join(dir, file);
    await fs.writeFile(target, damage(await fs.readFile(target, 'latin1')), 'latin1');

    expect((await get()).built).toBe(true);
    expect(run(path.join(dir, 'tim'))).toContain(revision);

    await fs.writeFile(target, damage(await fs.readFile(target, 'latin1')), 'latin1');
    await fs.rm(sourceRoot, { recursive: true });
    await expect(get()).rejects.toThrow('the sources are missing');
  });

  test('names the missing prerequisite', async () => {
    const modules = path.join(sourceRoot, 'node_modules');
    await fs.rmdir(modules);
    await expect(get()).rejects.toThrow('dependencies are not installed');
    await fs.mkdir(modules);

    await fs.writeFile(path.join(sourceRoot, 'src/new.ts'), '');
    await expect(get()).rejects.toThrow('uncommitted changes');

    const next = commitAll(sourceRoot);
    await expect(get()).rejects.toThrow(
      `are at revision ${next}, but the server is at revision ${revision}`
    );
    expect(await cached()).toEqual([]);
  });

  test('a failed compilation leaves no artifact', async () => {
    await fs.writeFile(path.join(sourceRoot, 'src/tim/tim.ts'), "import './missing_module.js';\n");
    const broken = commitAll(sourceRoot);
    await expect(get(broken)).rejects.toThrow(
      /runner build for linux-.* failed[\s\S]*missing_module/
    );
    expect(await cached(broken)).toEqual([]);
  });

  test('simultaneous requests share one build', async () => {
    const [first, second] = await Promise.all([get(), get()]);
    expect(second).toBe(first);
    expect(first.built).toBe(true);
  });
});

test.skipIf(!process.env.SLOW_TESTS || process.platform !== 'linux')(
  'compiles the real CLI, which prints the full revision',
  { timeout: 120_000 },
  async () => {
    const checkout = path.resolve(import.meta.dirname, '../../../..');
    const fakeRevision = '0123456789abcdef0123456789abcdef01234567';
    const outDir = path.join(directory, 'real');
    await compileRunner(checkout, fakeRevision, platform, outDir);

    expect(run(path.join(outDir, 'tim'))).toMatch(new RegExp(`^${fakeRevision} \\(built .+\\)$`));
    expect((await fs.stat(path.join(outDir, 'claude_code/tim_mcp.js'))).size).toBeGreaterThan(0);
  }
);
