import { realpathSync } from 'node:fs';

/** Build-time constants injected via the `define` option of the builds (see common/cli_build.ts).
 * Undefined when running from source (bun run src/tim/tim.ts) rather than a build.
 * The web build does not define the build time, which marks a compiled binary. */
declare const __TIM_BUILD_REVISION__: string | undefined;
declare const __TIM_BUILD_TIME__: string | undefined;
/** Only the web build defines this. */
declare const __TIM_BUILD_SOURCE_ROOT__: string | undefined;

/** The full source revision, with `-dirty` for a build with changes that were not committed. */
export function getBuildRevision(): string | null {
  return typeof __TIM_BUILD_REVISION__ !== 'undefined' ? __TIM_BUILD_REVISION__ : null;
}

/** The directory of the sources of a web build. */
export function getBuildSourceRoot(): string | null {
  return typeof __TIM_BUILD_SOURCE_ROOT__ !== 'undefined' ? __TIM_BUILD_SOURCE_ROOT__ : null;
}

/** The short form of the revision, for display. */
export function getBuildSha(): string {
  return getBuildRevision()?.replace(/^([0-9a-f]{9})[0-9a-f]+/, '$1') ?? 'dev';
}

export function getBuildTime(): string | undefined {
  return typeof __TIM_BUILD_TIME__ !== 'undefined' ? __TIM_BUILD_TIME__ : undefined;
}

function withBuildTime(revision: string): string {
  const time = getBuildTime();
  return time ? `${revision} (built ${time})` : revision;
}

export function getVersionString(): string {
  return withBuildTime(getBuildSha());
}

/** For `tim --version`. The server compares the full revision of an installed runner. */
export function getFullVersionString(): string {
  return withBuildTime(getBuildRevision() ?? 'dev');
}

/**
 * Resolves the real (symlink-free) filesystem path of the running `tim` binary.
 * In a compiled build this is `process.execPath` (the standalone executable
 * itself); when running from source via `bun run`, `process.execPath` is the
 * bun runtime, so we resolve the invoked script path instead.
 */
export function getBinaryRealPath(): string | null {
  const target = getBuildTime() !== undefined ? process.execPath : (process.argv[1] ?? null);
  if (!target) {
    return null;
  }
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}
