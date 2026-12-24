/** Installs the tim CLI that matches the server on a managed machine. */
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

import { CLAUDE_MCP_OUTPUT, CLI_OUTPUT } from '$common/cli_build.js';
import {
  getRunnerArtifact,
  resolveServerBuild,
  type RunnerPlatform,
  type ServerBuild,
} from './runner_build.js';
import type { SpritesAdapter } from './sprites_adapter.js';
import type { SpriteCommandResult } from './sprites_client.js';

/** The first start of a large executable can be slow. */
const VERSION_TIMEOUT_MS = 2 * 60_000;
const STDERR_EXCERPT_LENGTH = 500;

/**
 * Arguments: staging directory, installation directory, link. Each step replaces its target
 * completely, so a failure keeps a previous installation usable.
 */
const ACTIVATE_SCRIPT = `set -eu
staging=$1 dir=$2 link=$3
mkdir -p "$dir/claude_code" "$(dirname "$link")"
mv -f "$staging/${CLAUDE_MCP_OUTPUT}" "$dir/${CLAUDE_MCP_OUTPUT}"
mv -f "$staging/${CLI_OUTPUT}" "$dir/${CLI_OUTPUT}"
rm -rf "$staging"
ln -s "$dir/${CLI_OUTPUT}" "$link.$$"
mv -f "$link.$$" "$link"`;

export type RunnerMachine = Pick<SpritesAdapter, 'runCommand' | 'uploadFile'>;

export interface InstallRunnerOptions {
  /** Default: the build of the running server. */
  source?: ServerBuild;
  cacheDir?: string;
}

export interface RunnerInstallation {
  revision: string;
  platform: RunnerPlatform;
  executablePath: string;
  /** False when the artifact came from the cache. */
  built: boolean;
}

/**
 * Builds or reuses the CLI for the machine, uploads it, checks its revision, and then points
 * `~/.local/bin/tim` at it. The machine must be awake.
 */
export async function installRunner(
  adapter: RunnerMachine,
  machineId: string,
  options: InstallRunnerOptions = {}
): Promise<RunnerInstallation> {
  const { platform, home } = await probeMachine(adapter, machineId);
  const source = options.source ?? (await resolveServerBuild());
  const artifact = await getRunnerArtifact({ ...source, platform, cacheDir: options.cacheDir });
  const { revision } = artifact;

  const directory = path.posix.join(home, '.local/share/tim-runner', revision);
  const staging = `${directory}.staging-${randomBytes(4).toString('hex')}`;
  try {
    for (const [file, mode] of [
      [CLAUDE_MCP_OUTPUT, 0o644],
      [CLI_OUTPUT, 0o755],
    ] as const) {
      await adapter.uploadFile(
        machineId,
        path.posix.join(staging, file),
        Bun.file(path.join(artifact.dir, file)),
        mode
      );
    }
    await checkVersion(adapter, machineId, path.posix.join(staging, CLI_OUTPUT), revision);
    const link = path.posix.join(home, '.local/bin/tim');
    const activation = await adapter.runCommand(machineId, {
      argv: ['/bin/sh', '-c', ACTIVATE_SCRIPT, 'tim-activate', staging, directory, link],
    });
    requireSuccess(activation, 'tim could not activate the runner installation');
  } catch (error) {
    // Cleanup is best effort. The first error is the important one.
    await adapter.runCommand(machineId, { argv: ['rm', '-rf', staging] }).catch(() => {});
    throw error;
  }

  return {
    revision,
    platform,
    executablePath: path.posix.join(directory, CLI_OUTPUT),
    built: artifact.built,
  };
}

function requireSuccess(result: SpriteCommandResult, problem: string): void {
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim().slice(-STDERR_EXCERPT_LENGTH);
    throw new Error(`${problem} (exit code ${result.exitCode}): ${stderr}`);
  }
}

async function probeMachine(
  adapter: RunnerMachine,
  machineId: string
): Promise<{ platform: RunnerPlatform; home: string }> {
  const result = await adapter.runCommand(machineId, {
    argv: ['/bin/sh', '-c', 'uname -s && uname -m && printf "%s\\n" "$HOME"'],
  });
  requireSuccess(result, 'tim could not examine the machine');
  const [system, machine, home] = result.stdout.split('\n');
  const cpu =
    machine === 'x86_64' ? 'x64' : machine === 'aarch64' || machine === 'arm64' ? 'arm64' : null;
  if (system !== 'Linux' || !cpu) {
    throw new Error(
      `tim cannot install a runner on this platform (${system} ${machine}). It supports Linux on x86_64 and arm64.`
    );
  }
  if (!home?.startsWith('/')) {
    throw new Error('tim cannot install a runner: the machine has no HOME directory');
  }
  return { platform: { os: 'linux', cpu }, home };
}

async function checkVersion(
  adapter: RunnerMachine,
  machineId: string,
  executable: string,
  revision: string
): Promise<void> {
  // Bash gives an exit code when the file cannot start. Some shells run such a file as a script.
  const result = await adapter.runCommand(machineId, {
    argv: ['/bin/bash', '-c', '"$1" --version', 'tim-version', executable],
    timeoutMs: VERSION_TIMEOUT_MS,
  });
  requireSuccess(result, 'The uploaded tim executable did not start');
  const actual = result.stdout.trim().split(' ')[0];
  if (actual !== revision) {
    throw new Error(
      `The uploaded tim has the wrong version (exit code ${result.exitCode}): expected revision ${revision}, got "${actual.slice(0, 100)}". ${result.stderr.trim().slice(-STDERR_EXCERPT_LENGTH)}`
    );
  }
}
