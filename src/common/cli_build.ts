/**
 * Build settings that `build.ts`, `vite.config.ts`, and the runner build of the web server share.
 * Vite loads this file for its config, so use only relative and `node:` imports here.
 */
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The files that can change the result of a build. */
const BUILD_INPUTS = [
  'src',
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'tsconfig*.json',
  'build.ts',
  'vite.config.ts',
  'patches',
];

/** The two entry points that a tim CLI installation needs, relative to the source root. */
export const CLI_ENTRY_POINT = 'src/tim/tim.ts';
export const CLAUDE_MCP_ENTRY_POINT = 'src/tim/executors/claude_code/tim_mcp.ts';
/** The path of the built files, relative to the output directory. */
export const CLI_OUTPUT = 'tim';
export const CLAUDE_MCP_OUTPUT = 'claude_code/tim_mcp.js';

/**
 * Returns the full commit SHA of HEAD, with `-dirty` when a build input has a change that is not
 * committed. Returns null when `sourceRoot` is not the root of a git checkout.
 */
export async function getSourceRevision(sourceRoot: string): Promise<string | null> {
  const git = async (...args: string[]): Promise<string> =>
    // Without optional locks, `status` does not fight with jj or git for the index.
    (
      await execFileAsync('git', ['--no-optional-locks', '-C', sourceRoot, ...args], {
        maxBuffer: 16 * 1024 * 1024,
      })
    ).stdout.trim();

  try {
    // A directory inside a different checkout must not get the revision of that checkout.
    if ((await git('rev-parse', '--show-prefix')) !== '') return null;
    const sha = await git('rev-parse', '--verify', 'HEAD');
    const changes = await git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      ...BUILD_INPUTS
    );
    return changes ? `${sha}-dirty` : sha;
  } catch {
    return null;
  }
}

export interface BuildInfo {
  revision: string;
  buildTime: string;
}

/** The Bun settings of all binaries and bundles that `bun run build` makes. */
export function bunBuildSettings({ revision, buildTime }: BuildInfo) {
  return {
    target: 'bun',
    minify: true,
    format: 'esm',
    sourcemap: 'linked',
    external: ['effect', '@valibot/to-json-schema', 'sury'],
    define: {
      __TIM_BUILD_REVISION__: JSON.stringify(revision),
      __TIM_BUILD_TIME__: JSON.stringify(buildTime),
    },
  } satisfies Partial<Bun.BuildConfig>;
}

export interface CliBuildOptions extends BuildInfo {
  sourceRoot: string;
  outDir: string;
  /** Omit it to compile for this machine. */
  compileTarget?: Bun.Build.CompileTarget;
}

/** The configs for `Bun.build` that make the tim CLI: the executable and the Claude MCP script. */
export function cliBuildConfigs(options: CliBuildOptions): Bun.BuildConfig[] {
  const { sourceRoot, outDir, compileTarget } = options;
  const settings = bunBuildSettings(options);
  return [
    {
      ...settings,
      entrypoints: [path.join(sourceRoot, CLI_ENTRY_POINT)],
      outdir: outDir,
      compile: compileTarget ?? true,
    },
    {
      ...settings,
      entrypoints: [path.join(sourceRoot, CLAUDE_MCP_ENTRY_POINT)],
      outdir: path.join(outDir, path.dirname(CLAUDE_MCP_OUTPUT)),
    },
  ];
}

/**
 * The `define` values of the web build. It must not define `__TIM_BUILD_TIME__`, because that marks
 * the process as a compiled tim binary, and the web server runs with `bun`.
 */
export async function webBuildDefines(sourceRoot: string): Promise<Record<string, string>> {
  const revision = await getSourceRevision(sourceRoot);
  return {
    __TIM_BUILD_SOURCE_ROOT__: JSON.stringify(sourceRoot),
    ...(revision ? { __TIM_BUILD_REVISION__: JSON.stringify(revision) } : {}),
  };
}
