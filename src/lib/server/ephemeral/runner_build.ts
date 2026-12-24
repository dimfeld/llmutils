/** Builds the tim CLI for a managed machine from the sources of the server, and caches it. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as z from 'zod';

import {
  CLAUDE_MCP_ENTRY_POINT,
  CLAUDE_MCP_OUTPUT,
  CLI_ENTRY_POINT,
  CLI_OUTPUT,
  cliBuildConfigs,
  getSourceRevision,
} from '$common/cli_build.js';
import { getTimDataDir } from '$common/config_paths.js';
import { getBuildRevision, getBuildSourceRoot } from '$tim/build_info.js';

const MANIFEST = 'manifest.json';
const ARTIFACT_FILES = [CLI_OUTPUT, CLAUDE_MCP_OUTPUT];
const DIRTY_SUFFIX = '-dirty';

export interface RunnerPlatform {
  os: 'linux';
  cpu: 'x64' | 'arm64';
}

/** The sources that match the running server. */
export interface ServerBuild {
  /** A clean commit. */
  revision: string;
  sourceRoot: string;
}

export interface RunnerArtifact {
  /** Has `tim` and `claude_code/tim_mcp.js`. */
  dir: string;
  revision: string;
  platform: RunnerPlatform;
  /** False when the artifact came from the cache. */
  built: boolean;
}

export interface RunnerArtifactRequest extends ServerBuild {
  platform: RunnerPlatform;
  /** Default: `runner-builds` in the tim data directory. */
  cacheDir?: string;
}

const manifestSchema = z.object({
  revision: z.string(),
  os: z.string(),
  cpu: z.string(),
  files: z.record(z.string(), z.object({ size: z.number(), sha256: z.string() })),
});
type Manifest = z.infer<typeof manifestSchema>;

/**
 * Finds the revision and the sources of the running server. `embedded` has the values of the web
 * build. Both are null when the server runs from source, and then `checkoutRoot` is used.
 */
export async function resolveServerBuild(
  embedded: { revision: string | null; sourceRoot: string | null } = {
    revision: getBuildRevision(),
    sourceRoot: getBuildSourceRoot(),
  },
  checkoutRoot: string = path.resolve(import.meta.dirname, '../../../..')
): Promise<ServerBuild> {
  const sourceRoot = embedded.sourceRoot ?? checkoutRoot;
  const fromSource = embedded.revision === null && embedded.sourceRoot === null;
  const revision = fromSource ? await getSourceRevision(sourceRoot) : embedded.revision;
  const fix = 'Commit the changes, rebuild the web app (bun run build-web), and restart it.';
  if (!revision) {
    throw new Error(
      `The source revision of the server is unknown, so tim cannot make a runner build. The sources at ${sourceRoot} must be a git checkout. ${fix}`
    );
  }
  if (revision.endsWith(DIRTY_SUFFIX)) {
    throw new Error(
      `The server has sources with uncommitted changes (${revision}), so tim cannot make a runner build. ${fix}`
    );
  }
  return { revision, sourceRoot };
}

const pendingArtifacts = new Map<string, Promise<RunnerArtifact>>();

/**
 * Returns the cached artifact, or compiles it. Requests for the same artifact that run at the same
 * time share one build.
 */
export function getRunnerArtifact(request: RunnerArtifactRequest): Promise<RunnerArtifact> {
  const { revision, platform } = request;
  const cacheDir = request.cacheDir ?? path.join(getTimDataDir(), 'runner-builds');
  const dir = path.join(cacheDir, revision, `${platform.os}-${platform.cpu}`);

  let pending = pendingArtifacts.get(dir);
  if (!pending) {
    pending = findOrBuild(dir, request).finally(() => pendingArtifacts.delete(dir));
    pendingArtifacts.set(dir, pending);
  }
  return pending;
}

async function findOrBuild(dir: string, request: RunnerArtifactRequest): Promise<RunnerArtifact> {
  const { revision, platform, sourceRoot } = request;
  const artifact = { dir, revision, platform };
  if (await isValidArtifact(dir, revision, platform)) {
    return { ...artifact, built: false };
  }

  await checkSources(sourceRoot, revision);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  const buildDir = await fs.mkdtemp(`${dir}.tmp-`);
  try {
    await compileRunner(sourceRoot, revision, platform, buildDir);
    // The sources can change while the compiler reads them.
    await checkSources(sourceRoot, revision);
    const manifest: Manifest = { revision, ...platform, files: {} };
    for (const file of ARTIFACT_FILES) {
      manifest.files[file] = await describeFile(path.join(buildDir, file));
    }
    await fs.writeFile(path.join(buildDir, MANIFEST), JSON.stringify(manifest, null, 2));
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(buildDir, dir);
  } finally {
    await fs.rm(buildDir, { recursive: true, force: true });
  }
  return { ...artifact, built: true };
}

async function describeFile(file: string): Promise<{ size: number; sha256: string }> {
  const content = await fs.readFile(file);
  return { size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
}

/** A missing or damaged file makes the artifact invalid. */
async function isValidArtifact(
  dir: string,
  revision: string,
  platform: RunnerPlatform
): Promise<boolean> {
  try {
    const manifest = manifestSchema.parse(
      JSON.parse(await fs.readFile(path.join(dir, MANIFEST), 'utf8'))
    );
    if (
      manifest.revision !== revision ||
      manifest.os !== platform.os ||
      manifest.cpu !== platform.cpu
    ) {
      return false;
    }
    for (const file of ARTIFACT_FILES) {
      const actual = await describeFile(path.join(dir, file));
      const expected = manifest.files[file];
      if (expected?.size !== actual.size || expected.sha256 !== actual.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Fails with the missing prerequisite when the sources cannot make a build of `revision`. */
async function checkSources(sourceRoot: string, revision: string): Promise<void> {
  const fail = (problem: string): never => {
    throw new Error(`tim cannot build the runner: ${problem}`);
  };
  for (const file of [CLI_ENTRY_POINT, CLAUDE_MCP_ENTRY_POINT]) {
    if (!(await Bun.file(path.join(sourceRoot, file)).exists())) {
      fail(
        `the sources are missing (${path.join(sourceRoot, file)}). The server needs the sources that it was built from.`
      );
    }
  }
  const modules = await fs.stat(path.join(sourceRoot, 'node_modules')).catch(() => null);
  if (!modules?.isDirectory()) {
    fail(`the dependencies are not installed. Run "bun install" in ${sourceRoot}.`);
  }
  const actual = await getSourceRevision(sourceRoot);
  if (!actual) {
    fail(`${sourceRoot} is not a git checkout, so its revision is unknown.`);
  } else if (actual.endsWith(DIRTY_SUFFIX)) {
    fail(`the sources at ${sourceRoot} have uncommitted changes. Commit or remove them.`);
  } else if (actual !== revision) {
    fail(
      `the sources at ${sourceRoot} are at revision ${actual}, but the server is at revision ${revision}. Rebuild the web app and restart it, or check out the revision of the server.`
    );
  }
}

/** Compiles `tim` and `claude_code/tim_mcp.js` for the platform into `outDir`. */
export async function compileRunner(
  sourceRoot: string,
  revision: string,
  platform: RunnerPlatform,
  outDir: string
): Promise<void> {
  const configs = cliBuildConfigs({
    sourceRoot,
    outDir,
    revision,
    buildTime: new Date().toISOString(),
    compileTarget: `bun-${platform.os}-${platform.cpu}`,
  });
  // Wait for all builds, so that no build writes after the caller removes the directory.
  const results = await Promise.allSettled(configs.map((config) => Bun.build(config)));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {
    const error = failure.reason as Error & { errors?: unknown[] };
    const messages = (error.errors ?? []).slice(0, 10).map(String);
    throw new Error(
      `The runner build for ${platform.os}-${platform.cpu} failed: ${[error.message, ...messages].join('\n')}`,
      { cause: error }
    );
  }
}
