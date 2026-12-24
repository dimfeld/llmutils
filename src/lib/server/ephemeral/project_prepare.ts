/**
 * Prepares an enrolled managed machine for the sessions of its project: tools, credentials, the
 * checkout, and the setup script. See `docs/runner.md`.
 */
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { parseGitRemoteUrl } from '../../../common/git_url_parser.js';
import type { TimConfig } from '$tim/configSchema.js';
import {
  clearManagedMachineSetup,
  getManagedMachine,
  recordManagedMachineSetup,
  setManagedMachineError,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getProjectById } from '$tim/db/project.js';
import { isLocalRepositoryId } from '$tim/db/project_location.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import {
  PREPARE_RESULT_PREFIX,
  prepareResultSchema,
  type PrepareResult,
} from '$tim/runner/project_prepare.js';
import {
  checkDirectory,
  saveLocation,
  validateSetup,
  withSetupLock,
  type ProjectHostSetupDeps,
  type SetupContext,
} from '../project_host_setup.js';
import {
  readAgentSupply,
  supplyAgentCredentials,
  type CredentialMachine,
  type ManagedExecutor,
} from './agent_credentials.js';
import { redactSecrets, stderrExcerpt } from './guest_command.js';
import { provisionTools, type ToolOptions } from './tool_install.js';

/** The longest time that the provider permits for a command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000;

export interface PrepareManagedMachineInput {
  db: Database;
  config: TimConfig;
  adapter: CredentialMachine;
  deps: ProjectHostSetupDeps;
  machineId: string;
  /** The installed tim, from `installRunner()`. */
  executablePath: string;
  /** The agents that need their credentials. */
  executors: ManagedExecutor[];
  /** A branch on origin. Without it, origin's trunk. */
  baseBranch?: string;
  /** Only for tests. */
  tools?: ToolOptions;
}

export interface PreparedProject {
  machineId: string;
  /** The main checkout on the machine, which is the project location of the host. */
  checkoutPath: string;
  workspacePath: string;
  baseBranch: string;
  /** True when the setup script ran in this call. */
  ranSetupScript: boolean;
}

interface Target {
  machine: ManagedMachine;
  projectId: number;
  hostId: string;
}

const activePreparations = new Map<string, Promise<PreparedProject>>();

/**
 * Prepares a machine after `enrollRunner()`. It can be repeated. Calls for the same machine share
 * one run. The host location of the project is `ready` only after all steps. This does not change
 * the phase of the machine.
 */
export function prepareManagedMachine(input: PrepareManagedMachineInput): Promise<PreparedProject> {
  let active = activePreparations.get(input.machineId);
  if (!active) {
    active = run(input).finally(() => activePreparations.delete(input.machineId));
    activePreparations.set(input.machineId, active);
  }
  return active;
}

/** A remote that is a path on the server cannot give a clone to a different machine. */
function isServerPath(remoteUrl: string): boolean {
  const parsed = parseGitRemoteUrl(remoteUrl);
  return !parsed || parsed.protocol === 'file';
}

/** The checks that need no guest action. */
function validate({ db, machineId }: PrepareManagedMachineInput): Target {
  const machine = getManagedMachine(db, machineId);
  if (!machine) throw new Error(`Managed machine not found: ${machineId}`);
  if (machine.phase === 'destroying' || machine.phase === 'destroyed') {
    throw new Error(`Managed machine ${machineId} is ${machine.phase}, so it cannot be prepared`);
  }
  const project = machine.project_id === null ? null : getProjectById(db, machine.project_id);
  if (!project) throw new Error(`Managed machine ${machineId} has no project`);
  if (!machine.host_id) throw new Error(`Managed machine ${machineId} has no host. Enroll it.`);
  const refuse = (reason: string): Error =>
    new Error(`Project ${project.name || project.repository_id} ${reason}`);
  if (project.kind === 'directory') {
    throw refuse('is a directory project, so a managed machine cannot get it');
  }
  if (isLocalRepositoryId(project.repository_id) || !project.remote_url) {
    throw refuse('has no remote, so a managed machine cannot clone it');
  }
  if (isServerPath(project.remote_url)) {
    throw refuse('has a remote that is a path on the server, so a managed machine cannot clone it');
  }
  return { machine, projectId: project.id, hostId: machine.host_id };
}

/** True when the checkout of the server uses jj. */
async function usesJj(db: Database, projectId: number): Promise<boolean> {
  const primary = getPrimaryWorkspacePath(db, projectId);
  if (!primary) return false;
  return fs.stat(path.join(primary, '.jj')).then(
    (stats) => stats.isDirectory(),
    () => false
  );
}

async function run(input: PrepareManagedMachineInput): Promise<PreparedProject> {
  const { db, deps, machineId } = input;
  const target = validate(input);
  /** The secrets of this run, for the redaction of errors. */
  const secrets: string[] = [];
  try {
    const context = validateSetup(db, deps, target);
    const prepared = await withSetupLock(target, () => prepare(input, target, context, secrets));
    setManagedMachineError(db, machineId, null);
    return prepared;
  } catch (error) {
    const original = error instanceof Error ? error : new Error(String(error));
    const message = redactSecrets(original.message, secrets);
    setManagedMachineError(db, machineId, message);
    // A cause or the original message can contain a secret.
    throw message === original.message && !original.cause ? original : new Error(message);
  }
}

async function prepare(
  input: PrepareManagedMachineInput,
  { projectId, hostId }: Target,
  context: SetupContext,
  secrets: string[]
): Promise<PreparedProject> {
  const { db, config, adapter, deps, machineId, executablePath } = input;
  let checkoutPath = getProjectHostLocation(db, projectId, hostId)?.path ?? '';
  saveLocation(db, deps, context, { path: checkoutPath, state: 'setting_up' });

  try {
    const supply = await readAgentSupply(config, input.executors);
    secrets.push(...supply.secrets);
    const jj = await usesJj(db, projectId);
    await provisionTools(adapter, machineId, { ...input.tools, executablePath, jj });
    await supplyAgentCredentials(adapter, machineId, supply);

    const found = checkoutPath
      ? await context.client.requestDirectoryInfo(hostId, { path: checkoutPath, create: false })
      : null;
    if (found && !found.ok) {
      throw new Error(`Host ${context.host.name}: ${found.error}`);
    }
    if (found?.info.exists) {
      // A wrong repository is an error. It is never removed or replaced.
      checkoutPath = checkDirectory(context, found.info).path;
    } else {
      // The new checkout has no result of an earlier setup.
      clearManagedMachineSetup(db, machineId);
      const clone = await context.client.requestClone(hostId, {
        url: context.project.remote_url!,
        targetPath: checkoutPath || undefined,
      });
      if (!clone.ok) throw new Error(`Host ${context.host.name}: ${clone.error}`);
      checkoutPath = clone.path;
    }
    saveLocation(db, deps, context, { path: checkoutPath, state: 'setting_up' });

    const result = await runGuestPreparation(input, checkoutPath, jj, secrets);
    saveLocation(db, deps, context, { path: checkoutPath, state: 'ready' });
    return {
      machineId,
      checkoutPath,
      workspacePath: result.workspacePath,
      baseBranch: result.baseBranch,
      ranSetupScript: result.ran,
    };
  } catch (error) {
    const message = redactSecrets((error as Error).message, secrets);
    saveLocation(db, deps, context, { path: checkoutPath, state: 'failed', error: message });
    throw error;
  }
}

/** Reads the last result line, so that other output does not matter. */
function parseResult(stdout: string): PrepareResult | null {
  const line = stdout.split('\n').findLast((entry) => entry.startsWith(PREPARE_RESULT_PREFIX));
  if (!line) return null;
  try {
    return prepareResultSchema.parse(JSON.parse(line.slice(PREPARE_RESULT_PREFIX.length)));
  } catch {
    return null;
  }
}

/** Runs `tim runner prepare-project`, and records the setup script of the machine. */
async function runGuestPreparation(
  { db, adapter, machineId, executablePath, baseBranch }: PrepareManagedMachineInput,
  checkoutPath: string,
  jj: boolean,
  secrets: readonly string[]
): Promise<Extract<PrepareResult, { ok: true }>> {
  const machine = getManagedMachine(db, machineId)!;
  const argv = [executablePath, 'runner', 'prepare-project', '--json', `--path=${checkoutPath}`];
  if (baseBranch) argv.push(`--base=${baseBranch}`);
  if (jj) argv.push('--jj');
  if (machine.setup_script_path && machine.setup_script_hash) {
    argv.push(
      `--previous-script=${machine.setup_script_path}`,
      `--previous-hash=${machine.setup_script_hash}`
    );
  }

  let result: PrepareResult | null = null;
  try {
    const output = await adapter.runCommand(machineId, { argv, timeoutMs: PREPARE_TIMEOUT_MS });
    result = parseResult(output.stdout);
    if (!result) {
      throw new Error(
        `The project preparation gave no result on the machine (exit code ${output.exitCode}): ${stderrExcerpt(output, secrets)}`
      );
    }
  } finally {
    // Without a result, the script can have started. It must run again.
    if (!result || (!result.ok && result.scriptStarted)) clearManagedMachineSetup(db, machineId);
  }
  if (!result.ok) throw new Error(result.error);
  if (result.script) {
    recordManagedMachineSetup(db, machineId, result.script);
  } else {
    clearManagedMachineSetup(db, machineId);
  }
  return result;
}
