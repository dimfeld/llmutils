// The project preparation on a managed machine: it updates the checkout, selects the workspace of
// the next session, and runs the setup script of the project. See `docs/runner.md`.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as z from 'zod/v4';

import { getRemoteTrunkBranch, remoteBranchExists } from '../../common/git.js';
import { spawnAndLogOutput } from '../../common/process.js';
import { redactSecrets } from '../../common/redact_secrets.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { prepareExistingWorkspace } from '../workspace/workspace_manager.js';
import { setupBranchWorkspace } from '../workspace/workspace_setup.js';
import { WorkspaceLock } from '../workspace/workspace_lock.js';
import { ghLauncherPath } from './managed_github.js';
import { managedSecretValues, readManagedSessionEnv } from './managed_session_env.js';

/** The line of the result on stdout. Other lines are log messages. */
export const PREPARE_RESULT_PREFIX = 'TIM_PREPARE_RESULT:';
const LOG_TAIL_LENGTH = 1500;

const scriptSchema = z.object({ path: z.string(), hash: z.string() });
export type SetupScriptRecord = z.infer<typeof scriptSchema>;

export const prepareResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    workspacePath: z.string(),
    baseBranch: z.string(),
    /** Null when the project has no setup script. */
    script: scriptSchema.nullable(),
    ran: z.boolean(),
  }),
  z.object({ ok: z.literal(false), error: z.string(), scriptStarted: z.boolean() }),
]);
export type PrepareResult = z.infer<typeof prepareResultSchema>;

export interface PrepareProjectOptions {
  /** The main checkout. */
  path: string;
  /** Without it, origin's trunk. */
  base?: string;
  /** The project uses jj on the server. */
  jj?: boolean;
  /** The script of the last successful setup of this machine. */
  previousScript?: SetupScriptRecord;
  /** The `--config` option of tim. */
  configPath?: string;
}

/** Makes a Git checkout a colocated jj repository, if it is not one. */
async function colocateJj(directory: string): Promise<void> {
  const existing = await fs.stat(path.join(directory, '.jj')).catch(() => null);
  if (existing) return;
  const result = await spawnAndLogOutput(['jj', 'git', 'init', '--colocate'], { cwd: directory });
  if (result.exitCode !== 0) {
    throw new Error(`jj could not use the checkout ${directory}: ${result.stderr.trim()}`);
  }
}

/** Resolves the configured script, and refuses a path that leaves the workspace. */
async function resolveSetupScript(workspace: string, script: string): Promise<string> {
  const problem = (reason: string): Error =>
    new Error(`The setup script "${script}" of managedMachineSetupScript ${reason}`);
  if (path.isAbsolute(script)) throw problem('must be a relative path');
  const root = await fs.realpath(workspace);
  let resolved: string;
  try {
    resolved = await fs.realpath(path.resolve(root, script));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    throw problem('does not exist');
  }
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw problem('is outside the repository');
  }
  if (!(await fs.stat(resolved)).isFile()) throw problem('is not a file');
  return resolved;
}

function stateFile(name: string): string {
  const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state');
  return path.join(state, 'tim-runner', name);
}

/** Holds the path of the workspace where the setup script last succeeded. */
const PREPARED_WORKSPACE_FILE = 'prepared-workspace';

async function readPreparedWorkspace(): Promise<string | null> {
  try {
    return await fs.readFile(stateFile(PREPARED_WORKSPACE_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Runs the script with its output in a log file. Throws with the end of the log. */
async function runSetupScript(workspace: string, script: string): Promise<void> {
  const logFile = stateFile('setup-script.log');
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  const env = await readManagedSessionEnv();
  const executable = await fs.access(script, fs.constants.X_OK).then(
    () => true,
    () => false
  );

  const handle = await fs.open(logFile, 'w', 0o600);
  let exitCode: number;
  try {
    exitCode = await Bun.spawn(executable ? [script] : ['bash', script], {
      cwd: workspace,
      env: { ...process.env, ...env.environment, GIT_TERMINAL_PROMPT: '0' },
      stdin: 'ignore',
      stdout: handle.fd,
      stderr: handle.fd,
    }).exited;
  } finally {
    await handle.close();
  }
  if (exitCode !== 0) {
    const output = redactSecrets(await fs.readFile(logFile, 'utf8'), managedSecretValues(env));
    throw new Error(
      `The setup script failed with exit code ${exitCode}. The full log is ${logFile} on the machine. The end of the log:\n${output.trim().slice(-LOG_TAIL_LENGTH)}`
    );
  }
}

async function prepare(
  options: PrepareProjectOptions,
  progress: { scriptStarted: boolean }
): Promise<PrepareResult> {
  const checkout = options.path;
  // Before the first command that looks for jj, because the answer is cached.
  if (options.jj) await colocateJj(checkout);

  // Launches read the project config in the main checkout.
  const trunk = await getRemoteTrunkBranch(checkout);
  const update = await prepareExistingWorkspace(checkout, {
    baseBranch: trunk,
    branchName: trunk,
    createBranch: false,
  });
  if (!update.success) {
    throw new Error(`Could not update the checkout ${checkout}: ${update.error}`);
  }

  const base = options.base ?? trunk;
  if (!(await remoteBranchExists(checkout, base))) {
    throw new Error(`The base branch "${base}" is not on origin. Push it, and try again.`);
  }

  const config = await loadEffectiveConfig(options.configPath, { cwd: checkout, quiet: true });
  const workspace = await setupBranchWorkspace(
    checkout,
    config,
    'tim runner prepare-project',
    base,
    { nonInteractive: true }
  );
  try {
    if (options.jj) await colocateJj(workspace.baseDir);
    const { managedMachineSetupScript: configured } = await loadEffectiveConfig(
      options.configPath,
      { cwd: workspace.baseDir, quiet: true }
    );
    let script: SetupScriptRecord | null = null;
    let ran = false;
    if (configured) {
      const resolved = await resolveSetupScript(workspace.baseDir, configured);
      const hash = createHash('sha256')
        .update(await fs.readFile(resolved))
        .digest('hex');
      script = { path: configured, hash };
      const previous = options.previousScript;
      // The record of the server is for one workspace. A session or a failed preparation can leave
      // a different workspace, where the script did not run.
      ran =
        (await readPreparedWorkspace()) !== workspace.baseDir ||
        previous?.path !== configured ||
        previous.hash !== hash;
      if (ran) {
        progress.scriptStarted = true;
        await fs.rm(stateFile(PREPARED_WORKSPACE_FILE), { force: true });
        await runSetupScript(workspace.baseDir, resolved);
        await fs.writeFile(stateFile(PREPARED_WORKSPACE_FILE), workspace.baseDir);
      }
    }
    return { ok: true, workspacePath: workspace.baseDir, baseBranch: base, script, ran };
  } finally {
    await WorkspaceLock.releaseLock(workspace.baseDir, { force: true });
  }
}

/** Prepares the project. A failure is a result, not an exception. */
export async function prepareProject(options: PrepareProjectOptions): Promise<PrepareResult> {
  const home = os.homedir();
  // The same programs as in the sessions of the runner.
  process.env.PATH = [
    path.dirname(ghLauncherPath(home)),
    path.join(home, '.local/bin'),
    process.env.PATH,
  ].join(path.delimiter);
  process.env.GIT_TERMINAL_PROMPT = '0';

  const progress = { scriptStarted: false };
  try {
    const { environment } = await readManagedSessionEnv(home);
    // The setup commands of the workspace can need them too.
    Object.assign(process.env, environment);
    return await prepare(options, progress);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message, scriptStarted: progress.scriptStarted };
  }
}
